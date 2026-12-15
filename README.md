# VoiceMesh

Peer-to-peer group voice chat with a tiny WebSocket signaling server. Rooms are
created by a host, joined with a 6-digit code or invite link, and audio flows
directly between browsers over WebRTC. No accounts, no database, no media
server, nothing recorded.

**Technical design:** [TECHNICAL.md](TECHNICAL.md) — requirements, WebRTC mesh
internals, rejoin handling, signaling protocol, and WebSocket usage.

**Project standards:** [BasicNodeDockerAgents.md](BasicNodeDockerAgents.md) —
folder conventions, `build.sh` / `build/run.sh` locations, AMD64-only builds,
and the agent checklist for future Node + Docker projects.

```
┌──────────┐        signaling         ┌──────────┐
│ Browser  │ ◄────── WebSocket ─────► │  Node.js │
│  (host)  │                          │  server  │
└────┬─────┘                          └──────────┘
     │        WebRTC audio (P2P)
     ├────────────────────────────────┐
     │                                │
┌────▼─────┐                    ┌─────▼────┐
│ Browser  │ ◄────────────────► │ Browser  │
│ (guest)  │   full mesh        │ (guest)  │
└──────────┘                    └──────────┘
```

## Features

- **Host / join** — hosting generates a random 6-digit code; guests enter the
  code or open an invite link (`/?room=123456`). Invite links join
  automatically once a display name exists.
- **Inline join errors** — a missing/closed room, a full room, or a rate limit
  is shown directly on the home page, with the code kept for a retry.
- **Cookie identity** — the server issues an `HttpOnly` `vcid` cookie on first
  visit. That cookie is the only identity key and is used to reattach a member
  after a disconnect.
- **Reconnect + rejoin** — a dropped WebSocket automatically reconnects and
  rejoins the same room. Offline members stay listed as `Reconnecting…` for a
  grace period so they can return with the same cookie.
- **Room cleanup** — when every member has been disconnected past the grace
  period, the room and its member data are deleted from memory.
- **Strictly P2P voice** — full WebRTC mesh between peers. The server only
  relays SDP/ICE signaling.
- **Push to talk** — hold `Space` or the on-screen button while in PTT mode.
  Also supports a regular open-mic mode with mute/unmute.
- **Audio controls** — master output volume and per-person mute. Strong RNNoise
  denoising runs when the browser/device supports AudioWorklet + WASM, with
  browser noise suppression as the automatic fallback.
- **Device selection** — input (microphone) and output (speaker) pickers, with
  live microphone switching using `replaceTrack` and output switching through
  `setSinkId`.
- **Display name gate** — host/join buttons are disabled until a name is saved.
  The name persists in `localStorage` and can be edited before joining.
- **Dark navy UI with lime/cyan accents** — matching the Buzzer app theme;
  responsive during lobby and in-room use.

## Quick start

1. Open the app in a browser (`https://...` or `http://localhost:6102`).
2. Enter a display name the first time. It is stored locally.
3. To host, press **Host a room** and share the 6-digit code or invite link.
4. To join, enter the code and press **Join** — or simply open an invite link;
   it joins automatically after the display-name step.
5. Use **Open mic** or **Push to talk** (hold `Space` or the big mic button),
   adjust master volume, and pick input/output devices. Noise reduction uses
   RNNoise when supported, otherwise browser suppression.
6. Press **Leave**, then confirm in the dialog, to exit and release the
   microphone.

## Requirements

- Node.js 20+ (for local development)
- Docker (to build/deploy the image)
- A modern Chromium/Firefox/Safari browser. Output-device selection is only
  supported in Chromium browsers (Chrome/Edge).

> **Microphone + HTTPS:** browsers only allow `getUserMedia` in a secure
> context. `http://localhost` counts as secure; a plain `http://192.168.x.x`
> does **not**. For LAN or internet use, serve the app over HTTPS (see
> [HTTPS is required for microphone access](#https-is-required-for-microphone-access)).

## Local development

```bash
cd app
npm install
npm start
# open http://localhost:6102
```

Use two browser profiles (or one normal + one private window) to test host and
guest. Different cookie jars mean different identities.

Environment overrides for local runs:

```bash
PORT=8090 MAX_ROOM_SIZE=6 ROOM_GRACE_MS=60000 npm start
```

## Build the deployment bundle

From the repository root:

```bash
./build.sh
```

This builds a `linux/amd64` image (works from Apple Silicon via buildx) and
writes:

```
build/
├── voicechat-image.tar.gz   # docker save of voicechat:latest (generated)
├── run.sh                   # loader + launcher for Ubuntu AMD64 (maintained)
└── README.md                # deployment + usage guide for this bundle
```

`build/run.sh` and `build/README.md` are maintained source files; `build.sh`
never overwrites them unless you build into a different `OUT_DIR`.

Override with environment variables if needed:

```bash
IMAGE=myregistry/voicechat:1.2.0 PLATFORM=linux/amd64 OUT_DIR=dist ./build.sh
```

## Deploy on an Ubuntu AMD64 server

Copy the `build` directory to the server, then run the launcher:

```bash
scp -r build ubuntu@your-server:~/
ssh ubuntu@your-server 'cd ~/build && ./run.sh'
```

Run the launcher with `./run.sh` or `bash run.sh`. It requires bash; if started
as `sh run.sh` (dash), it automatically re-executes under bash.

`run.sh`:

1. changes into its own directory,
2. finds the newest `voicechat*.tar.gz` next to it,
3. loads it with `docker load`,
4. removes any previous container with the same name,
5. starts the container detached (no restart policy) and exits.

The app then keeps running without an SSH session, but it does not come back
automatically after a server reboot or Docker daemon restart. Open
`http://<server-ip>:6102`.

### run.sh options

| Option / variable | Default            | Purpose                                      |
| ----------------- | ------------------ | -------------------------------------------- |
| `-h`, `--help`    |                    | Show usage                                   |
| `PORT`            | `6102`             | Host port published by Docker                |
| `CONTAINER_NAME`  | `voicechat`        | Container name                               |
| `IMAGE`           | `voicechat:latest` | Image tag inside the archive                 |
| `CERT_DIR`        | *(unset)*          | Mount `fullchain.pem` + `privkey.pem`, enable HTTPS |
| `ROOM_GRACE_MS`   | `90000`            | Reconnect grace before an empty room is wiped |
| `MAX_ROOM_SIZE`   | `20`               | Maximum people per room                      |
| `STUN_URLS`       | Google STUN        | Comma-separated STUN URLs                    |
| `ALLOW_ANY_ORIGIN`| *(unset)*          | Set `1` if a reverse proxy rewrites the `Host` header and WebSocket upgrades fail with 403 |
| `PUBLIC_ORIGIN`   | *(from request)*   | Public scheme + host for canonical/OG/sitemap, e.g. `https://hybriona.com` |

Example with HTTPS certificates mounted from the host:

```bash
PORT=443 CERT_DIR=/etc/letsencrypt/live/voice.example.com ./run.sh
```

### Serving under a subpath

The app always serves from `/` inside the container. To mount it under a
subpath, terminate a reverse proxy in front and have it send the public prefix
with `X-Forwarded-Prefix`. Example nginx configuration:

```nginx
location = /voicemesh/ws {
    proxy_pass http://127.0.0.1:6102/ws;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Prefix /voicemesh;
}

location = /voicemesh {
    proxy_pass http://127.0.0.1:6102/;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Prefix /voicemesh;
}

location ^~ /voicemesh/ {
    proxy_pass http://127.0.0.1:6102/;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Prefix /voicemesh;
}
```

The proxy may strip or preserve the prefix — the server accepts both prefixed
and unprefixed routes. The header is normalized per request and drives
canonical/OG/sitemap URLs, `/api/config`, and `robots.txt`. `/healthz` remains
available at the root for Docker health checks. Invite links are built by the
browser from the page URL, so they stay under `/voicemesh/`.

Accessing the mount point without the trailing slash (for example
`https://host/voicechat`, even behind a proxy that strips the prefix) works as
well: the server injects `<base href="/voicechat/">` from `X-Forwarded-Prefix`,
so relative assets, API calls and WebSocket URLs resolve under the mount. For a
canonical URL and a server-side redirect, you can also add (Apache example):

```apache
RedirectMatch 301 ^/voicechat$ /voicechat/
```

## HTTPS is required for microphone access

A browser will not hand over the microphone to an insecure origin. Pick one of:

**Option A — reverse proxy (recommended).** Run the container on `localhost:6102`
and put Caddy or nginx in front of it with a real certificate. Example Caddyfile:

```
voice.example.com {
    reverse_proxy 127.0.0.1:6102
}
```

For a subpath deployment, tell the app the public prefix with
`X-Forwarded-Prefix`:

```
voice.example.com {
    handle_path /voicechat/* {
        reverse_proxy 127.0.0.1:6102 {
            header_up X-Forwarded-Prefix /voicechat
            header_up X-Forwarded-Proto https
            header_up Host {host}
        }
    }
}
```

**Option B — TLS directly in the app.** Point `CERT_DIR` at a directory with
`fullchain.pem` and `privkey.pem` (for example Let's Encrypt files):

```bash
PORT=443 CERT_DIR=/etc/letsencrypt/live/voice.example.com ./run.sh
```

**For development only:** use `http://localhost:6102`. If you must test over
plain HTTP on a LAN IP, you can launch Chrome with
`--unsafely-treat-insecure-origin-as-secure=http://192.168.x.x:6102`, but do not
ship that setup.

Self-signed certificates work only after every client explicitly trusts them.

## SEO and sharing metadata

The HTML is rendered per request, so canonical URLs and social images work under
the proxy-provided prefix:

- `<title>`, description, keywords, author, robots
- canonical URL
- Open Graph and Twitter Card tags, including `og-image.png` (1200×630)
- Schema.org `WebApplication` JSON-LD
- `site.webmanifest` and app icons (512×512 + SVG)
- `robots.txt` and `sitemap.xml` generated for the current public base URL

Behind a TLS proxy, set the public origin explicitly so canonical/sitemap URLs
use `https` and the public host:

```bash
PUBLIC_ORIGIN=https://hybriona.com ./run.sh
```

`PUBLIC_ORIGIN` is origin-only (`scheme://host`); the prefix comes from
`X-Forwarded-Prefix` (falling back to `/`). If `PUBLIC_ORIGIN` is not set, the
app uses `X-Forwarded-Proto`, `X-Forwarded-Host` and `Host` headers.

The generated endpoints live under the app mount:

```
https://your-host/voicemesh/robots.txt
https://your-host/voicemesh/sitemap.xml
```

If you want `robots.txt` at the domain root, proxy `/robots.txt` to the app as
well, or copy its contents into the site’s existing root `robots.txt`.

## Using the app

1. On first load, enter a display name. It is saved locally and required before
   hosting or joining.
2. **Host a room** to get a 6-digit code. In the room it appears in the top bar;
   click the copy-link icon next to it to share a URL that prefills the code.
3. Guests enter the code and press **Join**, or open the invite link. An invite
   link joins automatically when a name is already saved; otherwise the name
   prompt appears first and joining continues after **Save & continue**.
4. If an invited room is closed, full, or rate-limited, the home page shows the
   error and keeps the code available for a retry. The invite URL stays intact
   until a join succeeds.
5. Choose **Open mic** or **Push to talk**. In PTT mode, hold `Space` or the big
   microphone button. Release to mute.
6. Use the per-person mute icon next to a name, and master volume / speaker in
   **Output**. Switch microphones live from the room's **Microphone** picker.
   The **Noise suppression** toggle uses RNNoise when available and falls back
   to browser suppression. The lobby's **Test mic** plays your input back
   locally — use headphones to avoid feedback.
7. **Leave** removes you from the room immediately and releases the microphone.

## Behavior details

- **Uniqueness is the cookie, not the name.** Duplicate display names are
  allowed. Opening the same room in another tab replaces the previous session
  and tells the old tab that it was superseded.
- **Reconnect:** if the WebSocket drops, the client shows `Reconnecting`, tears
  down peer connections, and rejoins automatically with the same cookie. Peers
  renegotiate fresh connections.
- **Disconnect vs. leave:** closing a tab marks you offline and keeps the room
  alive during the grace period. Pressing **Leave** removes you immediately.
- **Host leaves:** the host role is reassigned internally to the earliest
  remaining member; the UI does not display a host badge. The room survives as
  long as anyone is connected.
- **Room cleanup:** the sweep runs every 10 seconds. A room is deleted once all
  members are offline and the latest disconnect is older than
  `ROOM_GRACE_MS`.
- **Server restart:** rooms live only in memory, so a restart clears them.

## Limits and notes

- **Mesh topology:** every peer connects to every other peer, so bandwidth and
  CPU scale with room size. The default cap is 20; keeping rooms to 2–8 is
  smoother, especially on phones and limited upstream bandwidth.
- **No TURN relay:** this is strictly peer-to-peer. Peers behind symmetric or
  very restrictive NATs may be unable to connect. Adding TURN would mean media
  no longer travels only between peers, which this project intentionally avoids.
- **Output device selection:** uses `HTMLMediaElement.setSinkId`. Chrome/Edge
  support it; Safari/Firefox currently do not, and the picker is disabled.
- **Clipboard:** invite copy falls back to `execCommand` or displays the link
  when the Clipboard API is unavailable.
- **No persistence:** names are in `localStorage`, identity in a cookie, rooms
  in server memory. No logs of conversation content.
- **RNNoise:** the vendored denoiser is `@jitsi/rnnoise-wasm` (Apache-2.0);
  its license is included at `app/public/vendor/rnnoise/LICENSE`.
- **Roboto:** self-hosted variable font (`latin` + `latin-ext`) under
  `app/public/fonts`; licensed under the SIL Open Font License 1.1.

## Project structure

```
.
├── build.sh                  # build linux/amd64 image into build/
├── TECHNICAL.md              # requirements, WebRTC, rejoin, signaling internals
├── BasicNodeDockerAgents.md  # standards for future Node + Docker projects
├── app/
│   ├── server.js             # static server, cookies, rooms, signaling
│   ├── package.json
│   ├── package-lock.json
│   ├── Dockerfile
│   ├── .dockerignore
│   └── public/
│       ├── index.html        # UI + SEO/OG/JSON-LD tags
│       ├── styles.css
│       ├── app.js            # lobby UI, WebRTC mesh, PTT, RNNoise, reconnect
│       ├── icon.svg
│       ├── icon-512.png
│       ├── og-image.png
│       ├── site.webmanifest
│       ├── fonts/            # self-hosted Roboto variable font + OFL license
│       └── vendor/rnnoise/   # RNNoise WASM worklet + Apache-2.0 license
└── build/
    ├── README.md             # bundle deployment + usage guide
    ├── run.sh                # maintained loader + launcher (Ubuntu AMD64)
    └── voicechat-image.tar.gz # generated by build.sh
```

## Troubleshooting

**Host/Join buttons stay disabled.** The server connection is down or no display
name is saved. The hints under each button say which one applies.

**Microphone permission errors.** Confirm you are on HTTPS or `localhost`, then
allow the mic for the site. Check that another application is not holding the
device.

**People join but hear nothing.** WebRTC needs direct connectivity. Same-LAN
peers usually connect through host candidates; across NATs a STUN server is
used. If both sides show `Connection failed`, the network likely requires TURN,
which is intentionally not included.

**No remote audio until a click.** Autoplay policies can block playback. When
that happens the app shows a **Tap to enable audio** button.

**Speaker picker is disabled.** The browser does not support `setSinkId`; use
Chrome or Edge for output selection.

**I need to reset identity.** Clear the site cookies. A new `vcid` cookie will be
issued on the next visit.

## License

Private/internal project. Add a license if you distribute it.
