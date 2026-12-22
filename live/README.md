# tap-IN LIVE — Discord-style shared listening

A complete website (PC + mobile web) and Android app for listening together.
The **admin shares a specific music folder from their PC or phone**; listeners
join by opening the admin's invite link — **no account, no login** — and hear
the same track, in sync. **Listeners can
control the music only if the admin allows it** — room-wide switch or
per-person “DJ” grant, enforced on the server.

Separate edition under `live/`; the original, PULSE and BRICKS editions and
their offline data are untouched.

## How it works

1. Admin creates a room → gets a shareable invite link (`/?room=CODE`).
   Listeners open the link, enter just a display name (remembered on their
   device, so later links join instantly), and they're in. No sign-up.
2. Admin taps **📁 Share music folder** and picks the folder where their music
   lives (PC: Chrome/Edge folder picker; Android app: system folder picker,
   permission remembered across restarts). Only the catalog — names and
   sizes — is sent to the server. **Files stay on the admin's device.**
3. Anyone picks a track (admin, or a listener the admin allowed). The admin
   device automatically uploads just that one track; the server holds it
   temporarily in memory and streams it to everyone with byte-range support.
   The next queued track is pre-sent so “next” starts instantly. The embedded
   album picture (MP3 ID3 APIC, FLAC PICTURE, M4A covr, Ogg/Opus) is
   extracted on upload and shown on the stage, player and library rows for
   admin and listeners alike; tracks without one keep the letter artwork.
4. Playback state (track, play/pause, position, seek, next/prev, queue) is
   shared over server-sent events with clock-sync + drift correction, so all
   devices stay together. Chat, presence and member roles are live too.
5. **Voice chat for admin and listeners**, two ways to speak: **tap to
   mute/unmute** (mic stays live) or **hold to speak** (mic live only while
   held). WebRTC peer-to-peer mesh with the server relaying signaling only
   (TURN relay fallback via `/api/ice`; override with `TURN_URLS` /
   `TURN_USERNAME` / `TURN_CREDENTIAL`, or `DISABLE_PUBLIC_TURN=1`);
   speaking members get a green ring and the music ducks while anyone talks.
   Headphones recommended to avoid echo.
6. Extras: floating **reactions**, real **title/artist/album/duration from
   file tags**, **queue voting** (most-voted plays next) and **skip voting**,
   **shuffle + repeat + crossfade**, **multiple folders/playlists** with
   folder filter chips and search across all, **recently played**, per-listener
   **themes**, **admin transfer** (also automatic when the admin leaves), and
   **keep-alive + auto-rejoin**: clients ping the server so free hosting does
   not sleep mid-room, and after a restart the admin recreates the room with
   the same invite code while listeners rejoin automatically.

Discord-inspired layout: server rail, channel sidebar (`#music-stage`,
`#library`, `#queue`, `#chat`, `#members`), members column with roles, and a
persistent bottom player. Fully responsive with a mobile bottom nav.
Visual design follows the **shadcn/ui** design system (ui.shadcn.com) — zinc
dark tokens, and its button/input/card/badge/avatar/switch/slider/sidebar
component styles, applied in plain CSS since this edition is dependency-free
vanilla JS rather than React/Tailwind.

## Run it (PC website)

Requires Node ≥ 20. No dependencies to install.

```sh
cd live
npm start          # http://localhost:3000
npm test           # end-to-end permission/streaming tests
```

- **Same Wi-Fi:** listeners open `http://<admin-PC-IP>:3000` and enter the code.
- **Internet (Render, free):** a Blueprint is included at the repo root
  (`render.yaml`). After pushing to GitHub, open
  `https://render.com/deploy?repo=https://github.com/adikrish44/tap-IN`,
  sign in to Render with GitHub, and click **Deploy Blueprint**. You get a
  `https://tapin-live-….onrender.com` URL — the admin shares the room's
  invite link from inside the app and listeners tap straight in.
  Free tier notes: 512 MB RAM (audio cache is capped via `MAX_ROOM_MEDIA_MB`),
  sleeps after ~15 min idle (first visit then takes ~1 min to wake; rooms are
  in-memory, so a sleep ends existing rooms), and limited monthly bandwidth —
  fine for friends, upgrade if it gets popular. Any other Node/Docker host
  (Railway, Fly.io, a VPS…) works too via `live/Dockerfile`.

## Android app

Same web UI wrapped with Capacitor, plus a native `MusicFolder` plugin
(`live/android/`) using Android's Storage Access Framework for real folder
access and direct file streaming (no copies, no base64).

Build the APK without Android Studio: GitHub **Actions → Build tap-IN LIVE
Android APK** → download the `tapin-live-android-debug-apk` artifact →
install `app-debug.apk` (debug build for personal testing, not Play Store).

In the app, open **Server settings** on the first screen and enter your
deployed server URL once (e.g. `https://your-server.example.com`), or your
PC's LAN address (`http://192.168.x.x:3000`) for home use.

## Permissions (admin-controlled)

| Setting | Default |
|---|---|
| Listeners can control music (play/pause/seek/next/pick track) | **Off** |
| Listeners can add to queue | On |
| Listeners can chat | On |
| Per-member “Allow DJ” grant | Off (overrides room switch) |

## Limits, stated plainly

- A server must be running (your PC on LAN, or deployed). The Android app
  alone can't host a room for other networks.
- The admin device must stay online with the folder shared; if it goes away,
  new tracks can't be sent (already-sent tracks keep playing).
- Tracks up to 100 MB each; ~400 MB cached per room; rooms expire after 12 h idle.
- Sync is tight (sub-second to ~2 s correction), not sample-accurate.
- Only share music you own or have permission to stream to your listeners.
- Invite codes are the only access control — treat rooms as private-but-casual,
  don't post codes publicly.

## Structure

- `server/index.js` — dependency-free Node server: rooms, permissions,
  catalog, on-demand upload, byte-range streaming, SSE sync, chat.
- `web/` — Discord-style UI (PC + mobile + PWA), folder picking, audio sync.
- `android/` — Capacitor native folder plugin + MainActivity.
- `tests/live.test.js` — permission, upload, streaming and rejoin tests.
- `.github/workflows/android-live-apk.yml` — debug APK build.
