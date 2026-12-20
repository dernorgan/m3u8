/* global Hls, io */

/** Drift (seconds) above which a viewer jumps to the host position. */
const HARD_SEEK_DRIFT = 1.5;
/** Drift above which playback speed is adjusted until the viewer catches up. */
const SOFT_SYNC_DRIFT = 0.15;
const CATCH_UP_RATE = 0.05;
/** Gives the player time to buffer after a jump before jumping again. */
const HARD_SEEK_COOLDOWN_MS = 3000;
const PAUSED_DRIFT = 0.3;

const TICK_MS = 1000;
const HOST_HEARTBEAT_MS = 5000;
const HOST_DRIFT = 0.5;

const CLOCK_SAMPLES = 5;
const CLOCK_SYNC_INTERVAL_MS = 60 * 1000;
const MAX_HLS_RECOVERIES = 5;

const $ = (id) => document.getElementById(id);

const ui = {
  tabs: [...document.querySelectorAll('.tab')],
  panels: [...document.querySelectorAll('.tab-content')],
  createForm: $('create-form'),
  joinForm: $('join-form'),
  formMessage: $('form-message'),
  roomPanel: $('room-panel'),
  roomCode: $('room-code-label'),
  copyLink: $('copy-room-link'),
  startWatching: $('start-watching'),
  status: $('status-text'),
  role: $('role-label'),
  members: $('member-count'),
};
const video = $('video');

const state = {
  socket: null,
  hls: null,
  roomCode: '',
  isHost: false,
  /** Last playback state received from the server, or sent to it by the host. */
  playback: null,
  /** False until the initial room position has been applied to the player. */
  ready: false,
  clockOffset: 0,
  lastSentAt: 0,
  lastHardSeekAt: 0,
};

const clientId = getClientId();

/* Interface */

function switchTab(name) {
  ui.tabs.forEach((tab) => {
    const isActive = tab.dataset.tab === name;
    tab.classList.toggle('active', isActive);
    tab.setAttribute('aria-selected', String(isActive));
  });
  ui.panels.forEach((panel) => {
    panel.hidden = panel.id !== `${name}-panel`;
  });
  showFormMessage('');
}

function showFormMessage(text) {
  ui.formMessage.textContent = text;
  ui.formMessage.hidden = !text;
}

function setStatus(text) {
  ui.status.textContent = text;
}

function renderRoom({ code, members }) {
  ui.roomCode.textContent = code;
  ui.members.textContent = `${members} ${members === 1 ? 'person' : 'people'}`;
  ui.role.textContent = state.isHost ? 'You control playback' : 'Host controls playback';
}

/* Clock */

/** Identifies this tab, so the host keeps the role after a reload or reconnect. */
function getClientId() {
  const createId = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(36)).join('');

  try {
    const id = sessionStorage.getItem('clientId') || createId();
    sessionStorage.setItem('clientId', id);
    return id;
  } catch {
    return createId();
  }
}

/** Client clocks may be wrong by minutes, so all math uses the server clock. */
async function syncClock() {
  if (!state.socket.connected) {
    return;
  }

  let best = null;

  for (let i = 0; i < CLOCK_SAMPLES; i += 1) {
    try {
      const startedAt = performance.now();
      const serverTime = await state.socket.timeout(3000).emitWithAck('time:sync');
      const roundTrip = performance.now() - startedAt;

      if (!best || roundTrip < best.roundTrip) {
        best = { roundTrip, offset: serverTime + roundTrip / 2 - Date.now() };
      }
    } catch {
      break;
    }
  }

  if (best) {
    state.clockOffset = best.offset;
  }
}

function serverNow() {
  return Date.now() + state.clockOffset;
}

function getExpectedTime({ status, currentTime, updatedAt }) {
  const elapsed = status === 'playing' ? Math.max(0, serverNow() - updatedAt) / 1000 : 0;
  const time = currentTime + elapsed;
  return Number.isFinite(video.duration) ? Math.min(time, video.duration) : time;
}

/* Playback sync */

async function play() {
  try {
    await video.play();
    ui.startWatching.hidden = true;
  } catch (error) {
    // Browsers block playback with sound until the user interacts with the page.
    if (error.name === 'NotAllowedError') {
      ui.startWatching.hidden = false;
    }
  }
}

function setPlaybackRate(rate) {
  if (video.playbackRate !== rate) {
    video.playbackRate = rate;
  }
}

function hardSeek(time) {
  state.lastHardSeekAt = Date.now();
  setPlaybackRate(1);
  video.currentTime = time;
}

/** Brings the local player to the state dictated by the room. */
function followRoom() {
  const { playback } = state;

  if (!playback || video.readyState < HTMLMediaElement.HAVE_METADATA) {
    return;
  }

  const expected = getExpectedTime(playback);
  const drift = expected - video.currentTime;

  if (playback.status === 'paused') {
    ui.startWatching.hidden = true;
    setPlaybackRate(1);

    if (!video.paused) {
      video.pause();
    }
    if (Math.abs(drift) > PAUSED_DRIFT) {
      hardSeek(expected);
    }
    return;
  }

  const isWaitingForClick = !ui.startWatching.hidden;
  const isFinished = video.ended && Math.abs(drift) < HARD_SEEK_DRIFT;

  if (isWaitingForClick || isFinished) {
    return;
  }

  if (Math.abs(drift) > HARD_SEEK_DRIFT) {
    if (!video.seeking && Date.now() - state.lastHardSeekAt > HARD_SEEK_COOLDOWN_MS) {
      hardSeek(expected);
    }
  } else if (Math.abs(drift) > SOFT_SYNC_DRIFT) {
    setPlaybackRate(1 + Math.sign(drift) * CATCH_UP_RATE);
  } else {
    setPlaybackRate(1);
  }

  if (video.paused) {
    play();
  }
}

function applyInitialState() {
  if (state.ready || !state.playback || video.readyState < HTMLMediaElement.HAVE_METADATA) {
    return;
  }

  state.lastHardSeekAt = 0;
  followRoom();
  state.ready = true;
}

function getLocalPlayback() {
  // While the host is buffering, the room waits for it.
  const isPlaying = !video.paused && !video.ended && video.readyState > HTMLMediaElement.HAVE_CURRENT_DATA;

  return {
    status: isPlaying ? 'playing' : 'paused',
    currentTime: video.currentTime,
    updatedAt: serverNow(),
  };
}

function sendPlayback() {
  if (!state.isHost || !state.ready || !state.socket.connected) {
    return;
  }

  state.playback = getLocalPlayback();
  state.lastSentAt = Date.now();
  state.socket.emit('room:state:update', state.playback);
  renderPlaybackStatus();
}

function renderPlaybackStatus() {
  setStatus(state.playback.status === 'playing' ? 'Playing' : 'Paused');
}

function tick() {
  if (!state.roomCode || !state.ready) {
    return;
  }

  if (!state.isHost) {
    followRoom();
    return;
  }

  const local = getLocalPlayback();
  const hasChanged =
    local.status !== state.playback.status ||
    Math.abs(getExpectedTime(state.playback) - local.currentTime) > HOST_DRIFT;
  const isHeartbeatDue = local.status === 'playing' && Date.now() - state.lastSentAt > HOST_HEARTBEAT_MS;

  if (hasChanged || isHeartbeatDue) {
    sendPlayback();
  }
}

/* Connection */

function joinSocketRoom() {
  state.socket.emit('join-room', { roomCode: state.roomCode, clientId });
}

function handleRoomState(payload, { isJoin = false } = {}) {
  if (payload?.code !== state.roomCode) {
    return;
  }

  const wasHost = state.isHost;
  state.isHost = payload.hostId === state.socket.id;
  renderRoom(payload);

  if (state.isHost && state.ready) {
    // The host's own player is the source of truth, also after a reconnect.
    if (isJoin || !wasHost) {
      setPlaybackRate(1);
      sendPlayback();
    }
    return;
  }

  state.playback = payload.state;
  renderPlaybackStatus();

  if (state.ready) {
    followRoom();
  } else {
    applyInitialState();
  }
}

function connect() {
  if (state.socket) {
    if (state.socket.connected) {
      joinSocketRoom();
    }
    return;
  }

  state.socket = io();
  state.socket.on('connect', async () => {
    await syncClock();
    joinSocketRoom();
  });
  state.socket.on('disconnect', () => setStatus('Connection lost. Reconnecting…'));
  state.socket.on('room:joined', (payload) => handleRoomState(payload, { isJoin: true }));
  state.socket.on('room:state', (payload) => handleRoomState(payload));
  state.socket.on('room:error', ({ message }) => setStatus(message));

  setInterval(tick, TICK_MS);
  setInterval(syncClock, CLOCK_SYNC_INTERVAL_MS);
}

/* Video source */

function handleHlsErrors(hls) {
  let recoveries = 0;

  hls.on(Hls.Events.FRAG_BUFFERED, () => {
    recoveries = 0;
  });

  hls.on(Hls.Events.ERROR, (_, data) => {
    if (!data.fatal) {
      return;
    }

    recoveries += 1;
    const canRecover = recoveries <= MAX_HLS_RECOVERIES;

    if (canRecover && data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      hls.recoverMediaError();
    } else if (canRecover && data.type === Hls.ErrorTypes.NETWORK_ERROR && hls.levels.length > 0) {
      setTimeout(() => state.hls === hls && hls.startLoad(), 1000 * recoveries);
    } else {
      setStatus('Unable to load this .m3u8 video.');
    }
  });
}

function loadSource(sourceUrl, startPosition) {
  state.hls?.destroy();
  state.hls = null;

  const url = `/proxy/manifest?url=${encodeURIComponent(sourceUrl)}`;

  if (window.Hls?.isSupported()) {
    state.hls = new Hls({
      backBufferLength: 90,
      // Late joiners start downloading from the room position, not from zero.
      startPosition: startPosition > 0 ? startPosition : -1,
    });
    handleHlsErrors(state.hls);
    state.hls.loadSource(url);
    state.hls.attachMedia(video);
  } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = url;
  } else {
    setStatus('This browser does not support HLS streams.');
  }
}

/* Rooms */

async function postJson(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(data.error || 'Something went wrong. Please try again.');
  }

  return data;
}

function getRoomLink() {
  return `${window.location.origin}/?room=${state.roomCode}`;
}

function openRoom(room) {
  Object.assign(state, { roomCode: room.code, isHost: false, playback: null, ready: false });

  ui.roomPanel.hidden = false;
  ui.startWatching.hidden = true;
  renderRoom(room);
  setStatus('Connecting…');
  window.history.replaceState(null, '', getRoomLink());

  loadSource(room.sourceUrl, getExpectedTime(room.state));
  connect();
}

async function enterRoom(form, url, body) {
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  showFormMessage('');

  try {
    const { room } = await postJson(url, body);
    openRoom(room);
  } catch (error) {
    showFormMessage(error instanceof TypeError ? 'Server is unavailable. Please try again.' : error.message);
  } finally {
    button.disabled = false;
  }
}

function joinRoom(roomCode) {
  return enterRoom(ui.joinForm, '/api/rooms/join', { roomCode });
}

async function copyRoomLink() {
  const link = getRoomLink();

  try {
    await navigator.clipboard.writeText(link);
    setStatus('Room link copied');
  } catch {
    // The clipboard API is only available over HTTPS and on localhost.
    window.prompt('Copy the room link:', link);
  }
}

/* Events */

ui.tabs.forEach((tab) => tab.addEventListener('click', () => switchTab(tab.dataset.tab)));

ui.createForm.addEventListener('submit', (event) => {
  event.preventDefault();
  enterRoom(ui.createForm, '/api/rooms', { sourceUrl: ui.createForm.elements.sourceUrl.value.trim() });
});

ui.joinForm.addEventListener('submit', (event) => {
  event.preventDefault();
  joinRoom(ui.joinForm.elements.roomCode.value.trim());
});

ui.copyLink.addEventListener('click', copyRoomLink);

ui.startWatching.addEventListener('click', () => {
  ui.startWatching.hidden = true;

  if (state.isHost) {
    play();
  } else {
    followRoom();
  }
});

video.addEventListener('loadedmetadata', applyInitialState);
['playing', 'pause', 'seeked', 'waiting', 'ended'].forEach((name) => video.addEventListener(name, sendPlayback));

const invitedRoom = new URLSearchParams(window.location.search).get('room');

if (invitedRoom) {
  switchTab('join');
  ui.joinForm.elements.roomCode.value = invitedRoom;
  joinRoom(invitedRoom);
}
