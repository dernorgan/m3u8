# WatchTogether

A simple synchronized `.m3u8` video room using Node.js and WebSockets.

## Run

```bash
npm install
npm start
```

Then open:

- http://localhost:3000/

## Features

- Create a room by entering an `.m3u8` URL
- Get a unique room link
- Join the room from another browser/device
- Host controls playback for all viewers
- WebSocket synchronization for play, pause, seek, and playback speed
- Late joiners start at the current position; small drift is corrected smoothly
- Automatic reconnect after a connection loss
- Local in-memory room state without a database

## Notes

- The server keeps room state in memory only. An empty room is paused and removed after 5 minutes.
- When the host leaves, the next participant in join order becomes the host.
- The `.m3u8` stream is loaded directly in the browser with `hls.js`.
- The server is not proxying video data.
