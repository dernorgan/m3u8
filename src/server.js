const http = require('http');
const path = require('path');
const compression = require('compression');
const express = require('express');
const { Server } = require('socket.io');

const { RoomStore, normalizeRoomCode } = require('./roomStore');
const { normalizeSourceUrl } = require('./sourceUrl');
const { registerHlsProxy } = require('./hlsProxy');
const { registerSocket } = require('./socket');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

function createServer(options = {}) {
  const app = express();
  const server = http.createServer(app);
  const io = new Server(server, { serveClient: false });
  const store = new RoomStore();

  app.disable('x-powered-by');
  app.use(compression()); // text only: video segments are skipped by content type
  app.use(express.json({ limit: '16kb' }));
  app.use(express.static(PUBLIC_DIR));

  app.get('/api/health', (_, res) => {
    res.json({ ok: true, rooms: store.size });
  });

  app.post('/api/rooms', (req, res) => {
    const sourceUrl = normalizeSourceUrl(req.body?.sourceUrl);

    if (!sourceUrl.toLowerCase().includes('.m3u8')) {
      return res.status(400).json({ error: 'Please enter a valid .m3u8 URL.' });
    }

    return res.status(201).json({ room: store.create(sourceUrl).toPayload() });
  });

  app.post('/api/rooms/join', (req, res) => {
    const room = store.get(normalizeRoomCode(req.body?.roomCode));

    if (!room) {
      return res.status(404).json({ error: 'Room not found.' });
    }

    return res.json({ room: room.toPayload() });
  });

  registerHlsProxy(app, options);
  registerSocket(io, store, options);

  app.get('*', (_, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  return { app, server, io, store };
}

module.exports = { createServer };
