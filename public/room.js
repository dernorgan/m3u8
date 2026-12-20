const DRIFT_IGNORE_S = 0.1; // close enough, play at normal speed
const DRIFT_SEEK_S = 1.5; // too far to catch up by speeding up, jump instead
const CATCH_UP_RATE = 0.1;
const HOST_DRIFT_REPORT_S = 0.5;
const SEEK_COOLDOWN_MS = 5000;
const SYNC_INTERVAL_MS = 1000;
const CLOCK_PING_INTERVAL_MS = 15000;
const CLOCK_SAMPLES = 8;
const MAX_RECONNECT_DELAY_MS = 10000;
const MAX_HLS_RECOVERIES = 5;

const roomId = window.location.pathname.split('/').filter(Boolean).pop();
const roomTitle = document.getElementById('room-title');
const roomStatus = document.getElementById('room-status');
const video = document.getElementById('video');
const startButton = document.getElementById('start-button');
const copyRoomLinkButton = document.getElementById('copy-room-link');

roomTitle.textContent = `Room ${roomId}`;

// --- Status line -----------------------------------------------------------

const status = {
  error: '',
  connected: false,
  everConnected: false,
  loading: 'Loading video…',
  locallyPaused: false,
  clientsCount: 0,
};

function describeStatus() {
  if (status.error) {
    return { text: status.error, tone: 'error' };
  }
  if (!status.connected) {
    return { text: status.everConnected ? 'Connection lost. Reconnecting…' : 'Connecting…' };
  }
  if (status.loading) {
    return { text: status.loading };
  }

  const watching = `Watching: ${status.clientsCount}`;
  if (isHost) {
    return { text: `You are the host. You control playback. ${watching}`, tone: 'is-host' };
  }
  if (status.locallyPaused) {
    return { text: 'Paused only for you. Press play to rejoin the others.', tone: 'is-viewer' };
  }
  return { text: `Viewer mode. The host controls playback. ${watching}`, tone: 'is-viewer' };
}

function setStatus(changes) {
  Object.assign(status, changes);
  const { text, tone } = describeStatus();
  // The status is a live region: do not re-announce unchanged text.
  if (roomStatus.textContent !== text) {
    roomStatus.textContent = text;
  }
  roomStatus.className = tone ? `status ${tone}` : 'status';
}

// --- Server clock ----------------------------------------------------------

// Device clocks may differ by minutes, so all math is done in server time.
let clockOffset = null;
let clockSamples = [];

const serverNow = () => Date.now() + (clockOffset ?? 0);

function addClockSample({ sentAt, serverTime }) {
  const now = Date.now();
  const roundTrip = now - sentAt;
  clockSamples.push({ roundTrip, offset: serverTime - (sentAt + roundTrip / 2) });
  clockSamples = clockSamples.slice(-CLOCK_SAMPLES);
  // The fastest round trip has the smallest possible error.
  clockOffset = clockSamples.reduce((a, b) => (b.roundTrip < a.roundTrip ? b : a)).offset;
}

// --- Playback sync ---------------------------------------------------------

let clientId = null;
let isHost = false;
// Last known shared playback: `position` was correct at server time `updatedAt`.
let playback = null;
// Whether this player has caught up with the room. Until then a host must not
// publish its own position, or it would reset the room to 0:00 on page load.
let aligned = false;
let autoplayBlocked = false;
let lastSeekAt = 0;

function expectedPosition() {
  const elapsed = playback.playing ? ((serverNow() - playback.updatedAt) / 1000) * playback.rate : 0;
  const position = Math.max(0, playback.position + elapsed);
  return Number.isFinite(video.duration) ? Math.min(position, video.duration) : position;
}

function setRate(rate) {
  if (video.playbackRate !== rate) {
    video.playbackRate = rate;
  }
}

function seekTo(position) {
  lastSeekAt = Date.now();
  video.currentTime = position;
}

async function startPlayback() {
  try {
    await video.play();
    aligned = true;
  } catch (error) {
    if (error.name === 'NotAllowedError') {
      autoplayBlocked = true;
      startButton.hidden = false;
    }
  }
}

// Brings this player to the shared state. `force` skips the seek cooldown.
function followRoom(force = false) {
  if (!playback || video.readyState < HTMLMediaElement.HAVE_METADATA) {
    return;
  }
  if (status.locallyPaused || autoplayBlocked || (video.seeking && !force)) {
    return;
  }

  const target = expectedPosition();
  const drift = target - video.currentTime;
  // Without a cooldown, a slow connection would seek, fall behind and seek forever.
  const maySeek = force || Date.now() - lastSeekAt > SEEK_COOLDOWN_MS;

  if (!playback.playing) {
    setRate(playback.rate);
    if (!video.paused) {
      video.pause();
    }
    if (Math.abs(drift) > 0.05 && maySeek) {
      seekTo(target);
    }
    aligned = true;
    return;
  }

  if (Math.abs(drift) > DRIFT_SEEK_S && maySeek) {
    setRate(playback.rate);
    seekTo(target);
  } else if (Math.abs(drift) > DRIFT_IGNORE_S && !isHost) {
    setRate(playback.rate * (1 + Math.sign(drift) * CATCH_UP_RATE));
  } else {
    setRate(playback.rate);
  }

  // play() on a finished video would restart it from the beginning.
  const isFinished = Number.isFinite(video.duration) && target >= video.duration - 0.1;
  if (isFinished) {
    aligned = true;
  } else if (video.paused) {
    startPlayback();
  } else {
    aligned = true; // e.g. a viewer who has just become the host
  }
}

// The host's player is the source of truth: tell the room what it is doing.
function publishPlayback() {
  if (!isHost || !aligned) {
    return;
  }

  playback = {
    position: video.currentTime,
    playing: !video.paused && !video.ended,
    rate: video.playbackRate,
    updatedAt: serverNow(),
  };
  const { position, playing, rate } = playback;
  send({ type: 'playback', position, playing, rate });
}

function syncTick() {
  if (!playback) {
    return;
  }
  if (!isHost || !aligned) {
    followRoom();
    return;
  }

  // The host may have stalled on buffering; pull the room back to it.
  const isSteady = !video.seeking && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
  if (isSteady && Math.abs(expectedPosition() - video.currentTime) > HOST_DRIFT_REPORT_S) {
    publishPlayback();
  }
}

// --- Player ----------------------------------------------------------------

let hls = null;
let currentVideoUrl = '';

function loadVideo(videoUrl) {
  if (currentVideoUrl === videoUrl) {
    return;
  }
  currentVideoUrl = videoUrl;
  setStatus({ loading: 'Loading video…', error: '' });

  if (window.Hls?.isSupported()) {
    startHls(videoUrl);
  } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = videoUrl;
  } else {
    setStatus({ error: 'This browser does not support HLS playback, or the player failed to load.' });
  }
}

function startHls(videoUrl) {
  hls = new Hls({ backBufferLength: 30, capLevelToPlayerSize: true });

  let recoveries = 0;
  hls.on(Hls.Events.FRAG_BUFFERED, () => {
    recoveries = 0;
  });

  // hls.js retries non-fatal errors on its own.
  hls.on(Hls.Events.ERROR, (_, data) => {
    if (!data.fatal) {
      return;
    }
    console.error('[hls]', data.details, data);

    const isRecoverable =
      data.type === Hls.ErrorTypes.NETWORK_ERROR || data.type === Hls.ErrorTypes.MEDIA_ERROR;
    if (!isRecoverable || recoveries >= MAX_HLS_RECOVERIES) {
      hls.destroy();
      setStatus({ error: 'Video failed to load. Check the URL or CORS settings.' });
      return;
    }

    recoveries += 1;
    setStatus({ loading: 'Video stream error. Retrying…' });

    if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      aligned = false; // the media element is reset
      hls.recoverMediaError();
      return;
    }
    setTimeout(() => {
      if (video.readyState === HTMLMediaElement.HAVE_NOTHING) {
        hls.loadSource(videoUrl);
      } else {
        hls.startLoad();
      }
    }, 1000 * recoveries);
  });

  hls.loadSource(videoUrl);
  hls.attachMedia(video);
}

video.addEventListener('loadedmetadata', () => followRoom(true));
video.addEventListener('canplay', () => setStatus({ loading: '' }));
video.addEventListener('playing', () => setStatus({ loading: '' }));
video.addEventListener('waiting', () => setStatus({ loading: 'Buffering video…' }));

video.addEventListener('error', () => {
  // With hls.js, media errors go through its own recovery.
  if (!hls) {
    setStatus({ error: `Video playback error: ${video.error?.message || 'unknown error'}` });
  }
});

video.addEventListener('play', () => {
  autoplayBlocked = false;
  startButton.hidden = true;
  setStatus({ locallyPaused: false });

  if (isHost && aligned) {
    publishPlayback();
  } else {
    followRoom(true);
  }
});

video.addEventListener('pause', () => {
  if (!video.paused) {
    return; // already playing again, the event is stale
  }
  if (isHost) {
    publishPlayback();
  } else if (playback?.playing && !video.ended) {
    setStatus({ locallyPaused: true });
  }
});

video.addEventListener('seeked', () => {
  if (isHost) {
    publishPlayback();
  }
});

video.addEventListener('ratechange', publishPlayback);

startButton.addEventListener('click', () => {
  autoplayBlocked = false;
  startButton.hidden = true;
  followRoom(true);
});

// --- Connection ------------------------------------------------------------

let socket = null;
let reconnectAttempts = 0;
let justConnected = false;

function send(payload) {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

const pingClock = () => send({ type: 'ping', sentAt: Date.now() });

function handleState(message) {
  clockOffset ??= message.serverTime - Date.now();

  const wasHost = isHost;
  const wasPlaying = playback?.playing;
  isHost = message.hostId === clientId;

  // An established host is ahead of the server, so it ignores the server's copy.
  const keepOwnPlayback = wasHost && isHost && aligned;
  if (!keepOwnPlayback) {
    playback = {
      position: message.position,
      playing: message.playing,
      rate: message.rate,
      updatedAt: message.serverTime,
    };
    if (isHost) {
      aligned = false;
    }
  }

  const hostResumed = playback.playing && !wasPlaying;
  const locallyPaused = status.locallyPaused && !isHost && !hostResumed;
  setStatus({ clientsCount: message.clientsCount, locallyPaused });

  if (!keepOwnPlayback) {
    followRoom(true);
  } else if (justConnected) {
    publishPlayback(); // catch the room up on what happened while offline
  }
  justConnected = false;
}

const messageHandlers = {
  welcome(message) {
    clientId = message.clientId;
    justConnected = true;
    roomTitle.textContent = `Room ${message.roomId}`;
    loadVideo(message.videoUrl);
  },
  state: handleState,
  pong: addClockSample,
};

function connect() {
  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
  socket = new WebSocket(
    `${protocol}://${window.location.host}/ws?roomId=${encodeURIComponent(roomId)}`,
  );

  socket.addEventListener('open', () => {
    reconnectAttempts = 0;
    clockSamples = [];
    setStatus({ connected: true, everConnected: true });
    // A few quick samples give a good clock estimate right away.
    for (let i = 0; i < 4; i += 1) {
      setTimeout(pingClock, i * 300);
    }
  });

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    messageHandlers[message.type]?.(message);
  });

  socket.addEventListener('close', (event) => {
    setStatus({ connected: false });

    if (event.code === 1008) {
      hls?.destroy();
      setStatus({ error: 'Room not found or no longer available.' });
      return;
    }

    const delay = Math.min(1000 * 2 ** reconnectAttempts, MAX_RECONNECT_DELAY_MS);
    reconnectAttempts += 1;
    setTimeout(connect, delay);
  });
}

// --- Page ------------------------------------------------------------------

copyRoomLinkButton.addEventListener('click', async () => {
  const shareLink = window.location.href;

  try {
    await navigator.clipboard.writeText(shareLink);
    copyRoomLinkButton.textContent = 'Copied';
    setTimeout(() => {
      copyRoomLinkButton.textContent = 'Copy room link';
    }, 1200);
  } catch {
    window.prompt('Copy this room link:', shareLink);
  }
});

connect();
setInterval(syncTick, SYNC_INTERVAL_MS);
setInterval(pingClock, CLOCK_PING_INTERVAL_MS);
