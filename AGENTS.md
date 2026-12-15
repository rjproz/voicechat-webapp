# AGENTS.md

VoiceMesh is a vanilla browser client plus a Node 20 static/signaling server. No
framework, bundler, database, or committed test suite. Audio is strictly
peer-to-peer WebRTC; the server must never carry, mix, or record media. Do not
add TURN/relay media unless the user explicitly asks.

## Commands

```bash
# local app (serves http://localhost:6102)
cd app && npm install && npm start

# syntax checks (there is no lint/test/typecheck script)
node --check app/server.js
node --check app/public/app.js
node --check app/public/vendor/rnnoise/rnnoise-worklet.js
bash -n build.sh
bash -n build/run.sh

# deployment bundle (linux/amd64 only)
./build.sh

# deploy from build/ only, never from the repo root
cd build && PUBLIC_ORIGIN=https://hybriona.com ./run.sh
```

Do not invent `npm test` / `npm run build`; `app/package.json` only has
`start` and `dev`.

There are no committed tests. Verify changes with `curl /healthz`,
`/api/config`, and browser flows. For mic/WebRTC testing, Chrome with
`--use-fake-ui-for-media-stream --use-fake-device-for-media-stream` works.

## Repository layout

- `app/server.js` — HTTP/static server, cookie identity, in-memory rooms,
  WebSocket signaling, base-path routing, `/healthz`, `/api/config`,
  `/robots.txt`, `/sitemap.xml`, SEO index rendering.
- `app/public/app.js` — lobby, room state, WebRTC mesh, RNNoise, rejoin,
  PTT, devices, UI rendering.
- `app/public/index.html`, `styles.css` — UI. Relative assets only; see base-path
  gotchas below.
- `app/public/vendor/rnnoise/` — vendored RNNoise WASM/worklet. Do not replace it
  with an npm install.
- `app/public/fonts/` — self-hosted Roboto. Do not add a Google Fonts CDN link.
- `build/run.sh`, `build/README.md` — maintained source files, intentionally
  committed. `build/voicechat-image.tar.gz` is generated and gitignored.
- `README.md`, `TECHNICAL.md`, `build/README.md` — user/deploy/technical docs.
- `BasicNodeDockerAgents.md` — workspace-wide build/deploy conventions.

**Never create a root `run.sh`.** `build.sh` lives at the repo root; the launcher
lives only in `build/`.

## Non-obvious invariants

- **Identity is the server-issued `vcid` cookie**, not the display name. Display
  names may repeat and are stored in `localStorage`. Do not add username
  uniqueness.
- Rooms exist only in memory; restarting the server clears them. A room is kept
  for `ROOM_GRACE_MS` (default 90s) after the last member goes offline, then swept.
- Default `MAX_ROOM_SIZE` is 20, but this is a full mesh (`N*(N-1)/2` connections).
  Warn about load; 2–8 participants is the practical target.
- Rejoin works after a WebSocket drop (same cookie, new offers). A full page
  reload does **not** auto-rejoin; it restores the name and prefills the last room
  code for manual rejoin.
- Same cookie in a second tab supersedes the old socket with `session-replaced`.
- WebRTC: newcomer offers to all online members; existing peers answer. ICE
  candidates are queued until the remote description exists. Failed connections
  may retry once with `restart: true`. Details: `TECHNICAL.md`.
- RNNoise runs in an AudioWorklet (48 kHz, 480-sample frames) and must fall back
  to browser `noiseSuppression` if AudioWorklet/WASM or context startup fails.
- The mic test intentionally monitors through a local `<audio>` element using the
  selected speaker; do not replace it with AudioContext destination routing.
- WebSocket usage is signaling only: room lifecycle, presence, SDP/ICE relay,
  keepalive. It shares the HTTP port at `<base>/ws` (plain `/ws` also accepted for
  prefix-stripping proxies).

## Base path / proxy gotchas

The container always serves from `/`. The public mount prefix (for example
`/voicemesh`) comes from the reverse proxy header `X-Forwarded-Prefix` per
request (nginx `proxy_set_header X-Forwarded-Prefix /voicemesh;`). The server
uses it for canonical/OG/sitemap URLs, `/api/config`, and health/config output.
Both prefixed and unprefixed routes are accepted; `/base` redirects to `/base/`.
`run.sh` has no `-p`/`--path` flag and does not pass `BASE_PATH`; the server
still accepts `BASE_PATH` as a fallback when no header is sent.

- `index.html` has a server-injected `<base href="{{BASE_HREF}}">` derived from
  the request base path. Assets are static relative tags (for example
  `<link rel="stylesheet" href="styles.css">`) so CSS is discovered during head
  parsing with no flash of unstyled content. Do **not** add absolute asset paths
  (`/styles.css`, `/app.js`), and do not move CSS/JS back to dynamic injection.
- `app.js` derives `BASE_PATH` from the injected `<base>` / URL. API, WebSocket
  and invite links must stay under it.
- `index.html` contains `{{BASE_HREF}}`, `{{PUBLIC_URL}}` and `{{PUBLIC_IMAGE}}`
  placeholders replaced per request by `serveIndex()`. Preserve them.
- `/robots.txt` and `/sitemap.xml` are generated dynamically. Set
  `PUBLIC_ORIGIN=https://<domain>` behind a TLS proxy so canonical/OG/sitemap
  URLs are correct.
- Production mount for this project: `https://hybriona.com/voicemesh/`.

## Build/deploy constraints

- Build target is **`linux/amd64` only** (Ubuntu AMD). No multi-arch/ARM images.
- `build.sh` must not overwrite the maintained `build/run.sh` /
  `build/README.md`; it copies them only when `OUT_DIR` differs from `build`.
- `run.sh` must stay bash-compatible and keep the sh/dash re-exec guard.
- Pipeline: `docker save | gzip` → `build/voicechat-image.tar.gz`; server loads
  it, replaces the container, and starts it detached with no restart policy.
- Default host/container port is **6102**.
- Verify platform after building:
  ```bash
  docker image inspect voicechat:latest --format '{{.Os}}/{{.Architecture}}'
  # linux/amd64
  ```
- After testing, remove test containers and do not leave dev servers running.

## Environment

`PORT` (6102), `PUBLIC_ORIGIN`, `BIND`, `ROOM_GRACE_MS`, `MAX_ROOM_SIZE`,
`STUN_URLS`, `TLS_CERT_FILE`, `TLS_KEY_FILE`, `ALLOW_ANY_ORIGIN`.
Public subpath prefix: `X-Forwarded-Prefix` request header (fallback: `BASE_PATH`).
