const { randomInt } = require('crypto');

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const EMPTY_ROOM_TTL_MS = 10 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;

function makeRoomCode() {
  return Array.from({ length: CODE_LENGTH }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');
}

function normalizeRoomCode(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

class Room {
  constructor(code, sourceUrl) {
    this.code = code;
    this.sourceUrl = sourceUrl;
    /** socket.id -> clientId (stable across reconnects and page reloads) */
    this.members = new Map();
    /** Socket currently allowed to control playback. */
    this.hostId = null;
    /** clientId the host role belongs to; never sent to other clients. */
    this.hostClientId = null;
    this.hostTimer = null;
    this.emptySince = Date.now();
    this.state = { status: 'paused', currentTime: 0, updatedAt: Date.now() };
  }

  setState(status, currentTime) {
    const time = Number(currentTime);

    this.state = {
      status: status === 'playing' ? 'playing' : 'paused',
      currentTime: Number.isFinite(time) ? Math.max(0, time) : this.state.currentTime,
      updatedAt: Date.now(),
    };
  }

  /** Stops the clock at the current position, e.g. when everybody has left. */
  freeze() {
    const { status, currentTime, updatedAt } = this.state;
    const elapsed = status === 'playing' ? (Date.now() - updatedAt) / 1000 : 0;
    this.setState('paused', currentTime + elapsed);
  }

  toPayload() {
    return {
      code: this.code,
      sourceUrl: this.sourceUrl,
      hostId: this.hostId,
      state: this.state,
      members: this.members.size,
    };
  }
}

class RoomStore {
  constructor() {
    this.rooms = new Map();
    // Empty rooms are kept for a while so that a page reload does not destroy them.
    setInterval(() => this.sweep(), SWEEP_INTERVAL_MS).unref();
  }

  get size() {
    return this.rooms.size;
  }

  get(code) {
    return this.rooms.get(code);
  }

  create(sourceUrl) {
    let code = makeRoomCode();

    while (this.rooms.has(code)) {
      code = makeRoomCode();
    }

    const room = new Room(code, sourceUrl);
    this.rooms.set(code, room);
    return room;
  }

  sweep(now = Date.now()) {
    for (const [code, room] of this.rooms) {
      if (room.members.size === 0 && now - room.emptySince > EMPTY_ROOM_TTL_MS) {
        clearTimeout(room.hostTimer);
        this.rooms.delete(code);
      }
    }
  }
}

module.exports = { RoomStore, normalizeRoomCode };
