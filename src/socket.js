const { normalizeRoomCode } = require('./roomStore');

/** How long the host role is reserved for a host that dropped off. */
const HOST_GRACE_MS = 10 * 1000;

function registerSocket(io, store, { hostGraceMs = HOST_GRACE_MS } = {}) {
  function broadcast(room) {
    io.to(room.code).emit('room:state', room.toPayload());
  }

  function setHost(room, socketId) {
    clearTimeout(room.hostTimer);
    room.hostTimer = null;
    room.hostId = socketId;
    room.hostClientId = room.members.get(socketId) ?? null;
  }

  function join(socket, room, clientId) {
    room.members.set(socket.id, clientId);
    room.emptySince = null;
    socket.data.room = room;
    socket.join(room.code);

    if (!room.hostClientId || room.hostClientId === clientId) {
      setHost(room, socket.id);
    }
  }

  function leave(socket) {
    const room = socket.data.room;

    if (!room) {
      return;
    }

    socket.data.room = null;
    socket.leave(room.code);
    room.members.delete(socket.id);

    if (room.hostId === socket.id) {
      room.hostId = null;
      clearTimeout(room.hostTimer);
      room.hostTimer = setTimeout(() => {
        const [nextHostId = null] = room.members.keys();
        setHost(room, nextHostId);
        broadcast(room);
      }, hostGraceMs);
      room.hostTimer.unref();
    }

    if (room.members.size === 0) {
      room.emptySince = Date.now();
      room.freeze();
    } else {
      broadcast(room);
    }
  }

  io.on('connection', (socket) => {
    // Lets clients estimate the offset between their clock and the server clock.
    socket.on('time:sync', (reply) => {
      if (typeof reply === 'function') {
        reply(Date.now());
      }
    });

    socket.on('join-room', (message) => {
      const room = store.get(normalizeRoomCode(message?.roomCode));

      if (!room) {
        socket.emit('room:error', { message: 'Room not found.' });
        return;
      }

      const { clientId } = message;

      if (socket.data.room !== room) {
        leave(socket);
      }

      join(socket, room, typeof clientId === 'string' && clientId ? clientId.slice(0, 64) : socket.id);
      socket.emit('room:joined', room.toPayload());
      socket.to(room.code).emit('room:state', room.toPayload());
    });

    socket.on('room:state:update', (message) => {
      const { room } = socket.data;

      if (!message || !room || room.hostId !== socket.id) {
        return;
      }

      room.setState(message.status, message.currentTime);
      socket.to(room.code).emit('room:state', room.toPayload());
    });

    socket.on('disconnect', () => leave(socket));
  });
}

module.exports = { registerSocket };
