# SyncStream

Watch synchronized video together with a shared `.m3u8` link.

## Features

- Create a room with a `.m3u8` URL
- Join a room by code or link
- The host controls play/pause/seek, everybody else follows
- No database, no accounts, no chat, no profiles

## Run locally

Requires Node.js 18.17 or newer.

```bash
npm install
npm start      # or: npm run dev (restarts on changes)
npm test
```

Then open http://localhost:3000

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `ALLOW_PRIVATE_HOSTS` | off | Set to `1` to allow streams from localhost and the local network |

## How sync works

- The server stores the last host position and the time it was received.
- Clients measure their offset from the server clock, so a wrong local clock does not matter.
- Small drift is fixed by changing playback speed by 5%, large drift by seeking.
- While the host is buffering, the room waits.

## Notes

- Rooms are stored in memory only. Restarting the server clears all rooms.
- Empty rooms are removed after 10 minutes.
- If the host disappears for more than 10 seconds, the next viewer becomes the host.
- All video traffic goes through the server (`/proxy/*`), which has no authentication.
