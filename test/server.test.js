const assert = require('node:assert/strict');
const http = require('node:http');
const { after, before, test } = require('node:test');
const { io: connect } = require('socket.io-client');

const { isPrivateAddress, rewriteManifest } = require('../src/hlsProxy');
const { createServer } = require('../src/server');

const SEGMENT = Buffer.from('0123456789');
const GRACE_MS = 150;
const sockets = [];
let upstream;
let upstreamUrl;
let app;
let locked;
let baseUrl;
let lockedUrl;

const listen = (server) =>
  new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
const next = (socket, event) => new Promise((resolve) => socket.once(event, resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const proxied = (kind, url, base = baseUrl) => `${base}/proxy/${kind}?url=${encodeURIComponent(url)}`;

async function createRoom() {
  const response = await fetch(`${baseUrl}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceUrl: 'https://example.com/a.m3u8' }),
  });
  assert.equal(response.status, 201);
  return (await response.json()).room;
}

async function join(roomCode, clientId) {
  const socket = connect(baseUrl, { forceNew: true, transports: ['websocket'] });
  sockets.push(socket);
  socket.emit('join-room', { roomCode, clientId });
  return { socket, room: await next(socket, 'room:joined') };
}

before(async () => {
  upstream = http.createServer((req, res) => {
    if (req.url === '/moved.m3u8') {
      res.writeHead(302, { Location: '/vod/index.m3u8' }).end();
    } else if (req.url === '/vod/index.m3u8') {
      res.end('#EXTM3U\n#EXTINF:4,\nseg.ts\n');
    } else if (req.url === '/page.m3u8') {
      res.end('<html></html>');
    } else if (req.url === '/vod/seg.ts') {
      const range = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
      const body = range ? SEGMENT.subarray(Number(range[1]), Number(range[2]) + 1) : SEGMENT;
      res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/mp2t', 'Content-Length': body.length });
      res.end(body);
    } else {
      res.writeHead(404).end('nope');
    }
  });
  upstreamUrl = await listen(upstream);
  app = createServer({ allowPrivateHosts: true, hostGraceMs: GRACE_MS });
  locked = createServer({ allowPrivateHosts: false });
  baseUrl = await listen(app.server);
  lockedUrl = await listen(locked.server);
});

after(() => {
  sockets.forEach((socket) => socket.close());
  [app, locked].forEach(({ io }) => io.close());
  upstream.close();
  upstream.closeAllConnections();
  setTimeout(() => process.exit(), 200).unref();
});

test('rewrites relative, absolute and attribute URIs', () => {
  const p = (kind, url) => `/proxy/${kind}?url=${encodeURIComponent(url)}`;
  const result = rewriteManifest(
    [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,URI="audio/en.m3u8",NAME="en"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1',
      'low/index.m3u8?t=1',
      '#EXT-X-KEY:METHOD=AES-128,URI="/key?id=1"',
      '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key"',
      '#EXTINF:4,',
      'https://cdn.test/no-extension',
    ].join('\r\n'),
    'https://a.test/vod/master.m3u8',
  ).split('\n');

  assert.equal(result[1], `#EXT-X-MEDIA:TYPE=AUDIO,URI="${p('manifest', 'https://a.test/vod/audio/en.m3u8')}",NAME="en"`);
  assert.equal(result[3], p('manifest', 'https://a.test/vod/low/index.m3u8?t=1'));
  assert.equal(result[4], `#EXT-X-KEY:METHOD=AES-128,URI="${p('stream', 'https://a.test/key?id=1')}"`);
  assert.equal(result[5], '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key"');
  assert.equal(result[7], p('stream', 'https://cdn.test/no-extension'));
});

test('proxies manifests after redirects, segments and ranges', async () => {
  const manifest = await (await fetch(proxied('manifest', `${upstreamUrl}/moved.m3u8`))).text();
  assert.ok(manifest.includes(encodeURIComponent(`${upstreamUrl}/vod/seg.ts`)));

  const full = await fetch(proxied('stream', `${upstreamUrl}/vod/seg.ts`));
  assert.equal(full.status, 200);
  assert.equal(await full.text(), '0123456789');

  const part = await fetch(proxied('stream', `${upstreamUrl}/vod/seg.ts`), { headers: { Range: 'bytes=2-4' } });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), '234');
});

test('reports proxy errors', async () => {
  assert.equal((await fetch(`${baseUrl}/proxy/stream?url=file:///etc/passwd`)).status, 400);
  assert.equal((await fetch(proxied('stream', `${upstreamUrl}/missing`))).status, 404);
  assert.equal((await fetch(proxied('manifest', `${upstreamUrl}/page.m3u8`))).status, 502);
});

test('blocks private hosts by default', async () => {
  const { port } = new URL(upstreamUrl);

  for (const host of ['127.0.0.1', 'localhost', '[::1]', '[::ffff:127.0.0.1]', '2130706433']) {
    const response = await fetch(proxied('stream', `http://${host}:${port}/vod/seg.ts`, lockedUrl));
    assert.equal(response.status, 403, host);
  }

  assert.equal(isPrivateAddress('192.168.1.1'), true);
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.equal(isPrivateAddress('2606:4700::1111'), false);
});

test('only the host controls playback', async () => {
  const { code } = await createRoom();
  const host = await join(code, 'host');
  const guest = await join(code, 'guest');
  assert.equal(guest.room.hostId, host.socket.id);
  assert.equal(guest.room.members, 2);

  guest.socket.emit('room:state:update', { status: 'playing', currentTime: 99 });
  await sleep(50);
  const update = next(guest.socket, 'room:state');
  host.socket.emit('room:state:update', { status: 'playing', currentTime: 12 });
  const { state } = await update;
  assert.equal(state.currentTime, 12);
  assert.equal(state.status, 'playing');
});

test('host keeps the role after a reload, otherwise it is passed on', async () => {
  const { code } = await createRoom();
  const host = await join(code, 'host');
  const guest = await join(code, 'guest');

  host.socket.close();
  await next(guest.socket, 'room:state');
  const returned = await join(code, 'host');
  assert.equal(returned.room.hostId, returned.socket.id);
  await sleep(GRACE_MS * 1.5);
  assert.equal(app.store.get(code).hostId, returned.socket.id);

  returned.socket.close();
  await sleep(GRACE_MS * 2);
  assert.equal(app.store.get(code).hostId, guest.socket.id);
});

test('empty rooms survive a reload and expire later', async () => {
  const { code } = await createRoom();
  const { socket } = await join(code, 'host');
  socket.close();
  await sleep(50);
  app.store.sweep();
  assert.ok(app.store.get(code));
  app.store.sweep(Date.now() + 60 * 60 * 1000);
  assert.equal(app.store.get(code), undefined);
});

test('malformed socket messages do not crash the server', async () => {
  const { code } = await createRoom();
  const { socket } = await join(code, 'host');
  ['join-room', 'room:state:update', 'time:sync'].forEach((event) => {
    socket.emit(event);
    socket.emit(event, null);
    socket.emit(event, 42);
  });
  await sleep(50);
  assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200);
});
