const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');
const { randomUUID } = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY_BYTES = 16 * 1024;
const MAX_WS_MESSAGE_BYTES = 4 * 1024;
const HEARTBEAT_INTERVAL_MS = 30_000;
// An empty room survives this long, so a page refresh does not destroy it.
const EMPTY_ROOM_TTL_MS = 5 * 60_000;

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
};
const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.json', '.svg']);

const gzip = promisify(zlib.gzip);

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

// --- Rooms -----------------------------------------------------------------

const rooms = new Map();

function createRoom(videoUrl) {
  let id;
  do {
    id = randomUUID().slice(0, 6).toUpperCase();
  } while (rooms.has(id));

  const room = {
    id,
    videoUrl,
    // Playback clock: `position` was correct at server time `updatedAt`.
    position: 0,
    playing: false,
    rate: 1,
    updatedAt: Date.now(),
    hostId: null,
    clients: new Map(), // clientId -> WebSocket, in join order
    cleanupTimer: null,
  };

  rooms.set(id, room);
  scheduleRoomCleanup(room);
  return room;
}

function getRoom(id) {
  return rooms.get(String(id || '').toUpperCase());
}

function scheduleRoomCleanup(room) {
  clearTimeout(room.cleanupTimer);
  room.cleanupTimer = setTimeout(() => rooms.delete(room.id), EMPTY_ROOM_TTL_MS);
  room.cleanupTimer.unref();
}

function currentPosition(room, now = Date.now()) {
  return room.playing
    ? room.position + ((now - room.updatedAt) / 1000) * room.rate
    : room.position;
}

function roomState(room) {
  const now = Date.now();
  return {
    type: 'state',
    position: currentPosition(room, now),
    playing: room.playing,
    rate: room.rate,
    serverTime: now,
    hostId: room.hostId,
    clientsCount: room.clients.size,
  };
}

function send(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastState(room, exceptClientId = null) {
  const message = JSON.stringify(roomState(room));
  for (const [clientId, ws] of room.clients) {
    if (clientId !== exceptClientId && ws.readyState === WebSocket.OPEN) {
      ws.send(message);
    }
  }
}

function joinRoom(room, clientId, ws) {
  clearTimeout(room.cleanupTimer);
  if (room.clients.size === 0) {
    // The clock was frozen while nobody was watching.
    room.updatedAt = Date.now();
  }
  room.clients.set(clientId, ws);
  room.hostId ??= clientId;
}

function leaveRoom(room, clientId) {
  room.clients.delete(clientId);

  if (room.hostId === clientId) {
    room.hostId = room.clients.keys().next().value ?? null;
  }

  if (room.clients.size === 0) {
    room.position = currentPosition(room);
    room.updatedAt = Date.now();
    scheduleRoomCleanup(room);
    return;
  }

  broadcastState(room);
}

function updatePlayback(room, clientId, { position, playing, rate }) {
  const isValid =
    clientId === room.hostId &&
    Number.isFinite(position) &&
    position >= 0 &&
    typeof playing === 'boolean' &&
    Number.isFinite(rate) &&
    rate > 0 &&
    rate <= 16;

  if (!isValid) {
    return;
  }

  Object.assign(room, { position, playing, rate, updatedAt: Date.now() });
  // The host already is in this state; echoing it back could undo a newer action.
  broadcastState(room, clientId);
}

// --- WebSocket -------------------------------------------------------------

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_MESSAGE_BYTES });

wss.on('connection', (ws, roomId) => {
  // Without a listener, a protocol error from one client would crash the process.
  ws.on('error', () => ws.terminate());

  const room = getRoom(roomId);
  if (!room) {
    ws.close(1008, 'Room not found');
    return;
  }

  const clientId = randomUUID();
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (rawMessage) => {
    let message;
    try {
      message = JSON.parse(rawMessage.toString());
    } catch {
      return;
    }

    if (message?.type === 'playback') {
      updatePlayback(room, clientId, message);
    } else if (message?.type === 'ping') {
      send(ws, { type: 'pong', sentAt: message.sentAt, serverTime: Date.now() });
    }
  });

  ws.on('close', () => leaveRoom(room, clientId));

  joinRoom(room, clientId, ws);
  send(ws, { type: 'welcome', clientId, roomId: room.id, videoUrl: room.videoUrl });
  broadcastState(room);
});

// Drops half-open connections, so a vanished host does not keep control forever.
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_INTERVAL_MS).unref();

// --- HTTP ------------------------------------------------------------------

function parseUrl(req) {
  try {
    // Concatenation keeps paths such as "//host" from being read as another origin.
    return new URL(`http://localhost${req.url}`);
  } catch {
    throw new HttpError(400, 'Bad request');
  }
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Request body is too large.');
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

function isValidVideoUrl(value) {
  try {
    return /^https?:$/.test(new URL(value).protocol) && /\.m3u8(?:[?#]|$)/i.test(value);
  } catch {
    return false;
  }
}

function buildBaseUrl(req) {
  const protocol = req.headers['x-forwarded-proto']?.split(',')[0].trim() || 'http';
  return `${protocol}://${req.headers.host || `localhost:${PORT}`}`;
}

async function handleCreateRoom(req, res) {
  const body = await readJsonBody(req);
  const videoUrl = String(body?.videoUrl || '').trim();

  if (!isValidVideoUrl(videoUrl)) {
    throw new HttpError(400, 'A valid .m3u8 URL is required.');
  }

  const room = createRoom(videoUrl);
  sendJson(res, 201, { roomId: room.id, joinUrl: `${buildBaseUrl(req)}/room/${room.id}` });
}

function handleGetRoom(res, roomId) {
  const room = getRoom(roomId);
  if (!room) {
    throw new HttpError(404, 'Room not found.');
  }

  sendJson(res, 200, {
    id: room.id,
    videoUrl: room.videoUrl,
    position: currentPosition(room),
    playing: room.playing,
    hostId: room.hostId,
    clientsCount: room.clients.size,
  });
}

function resolvePublicFile(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, 'Bad request');
  }

  const filePath = path.join(PUBLIC_DIR, decoded);
  if (decoded.includes('\0') || !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    throw new HttpError(403, 'Forbidden');
  }
  return filePath;
}

const fileCache = new Map();

// Files are re-read only after they change on disk.
async function loadFile(filePath) {
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    throw new HttpError(404, 'Not found');
  }
  if (!stat.isFile()) {
    throw new HttpError(404, 'Not found');
  }

  const etag = `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
  const cached = fileCache.get(filePath);
  if (cached?.etag === etag) {
    return cached;
  }

  const raw = await fs.promises.readFile(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const file = {
    etag,
    raw,
    gzipped: COMPRESSIBLE.has(ext) ? await gzip(raw) : null,
    contentType: CONTENT_TYPES[ext] || 'application/octet-stream',
  };
  fileCache.set(filePath, file);
  return file;
}

async function serveFile(req, res, filePath) {
  const file = await loadFile(filePath);
  const headers = {
    'Content-Type': file.contentType,
    'Cache-Control': 'no-cache', // cache, but revalidate with the ETag
    ETag: file.etag,
    Vary: 'Accept-Encoding',
    'X-Content-Type-Options': 'nosniff',
  };

  if (req.headers['if-none-match'] === file.etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  let body = file.raw;
  if (file.gzipped && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    body = file.gzipped;
    headers['Content-Encoding'] = 'gzip';
  }

  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

async function handleRequest(req, res) {
  const { pathname } = parseUrl(req);

  if (req.method === 'POST' && pathname === '/api/rooms') {
    return handleCreateRoom(req, res);
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new HttpError(405, 'Method not allowed');
  }

  if (pathname === '/health') {
    return sendJson(res, 200, { ok: true });
  }

  if (pathname.startsWith('/api/rooms/')) {
    return handleGetRoom(res, pathname.split('/')[3]);
  }

  if (pathname === '/room' || pathname === '/room/') {
    res.writeHead(302, { Location: '/' });
    return res.end();
  }

  if (pathname === '/') {
    return serveFile(req, res, path.join(PUBLIC_DIR, 'index.html'));
  }

  if (pathname.startsWith('/room/')) {
    return serveFile(req, res, path.join(PUBLIC_DIR, 'room.html'));
  }

  return serveFile(req, res, resolvePublicFile(pathname));
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((error) => {
    const statusCode = error instanceof HttpError ? error.statusCode : 500;
    if (statusCode === 500) {
      console.error('[server]', error);
    }
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (!req.complete) {
      // The rest of the body will not be read, so the connection cannot be reused.
      res.setHeader('Connection', 'close');
    }
    sendJson(res, statusCode, {
      error: statusCode === 500 ? 'Internal server error' : error.message,
    });
  });
});

server.on('upgrade', (req, socket, head) => {
  let url;
  try {
    url = parseUrl(req);
  } catch {
    socket.destroy();
    return;
  }

  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, url.searchParams.get('roomId'));
  });
});

server.listen(PORT, () => {
  console.log(`WatchTogether server listening on http://localhost:${PORT}`);
});
