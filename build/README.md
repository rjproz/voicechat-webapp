# VoiceMesh — server bundle guide

This folder contains everything needed to run VoiceMesh on an Ubuntu AMD64
(x86_64) server:

```
build/
├── voicechat-image.tar.gz   # Docker image (linux/amd64)
├── run.sh                   # load + launch script
└── README.md                # this file
```

VoiceMesh is a peer-to-peer group voice chat app. The container only serves the
web client and relays WebRTC signaling; audio travels directly between browsers.

---

## 1. Requirements

- Ubuntu (or any Linux) on **AMD64 / x86_64**
- Docker installed, with the daemon running
- The user must be able to run Docker (be in the `docker` group, or use `sudo`)
- Port **6102** open in the firewall for direct access
- HTTPS for microphone access (see [section 5](#5-https-is-required-for-microphone-access))

---

## 2. Start

From this directory:

```bash
./run.sh
```

> Run the launcher with `./run.sh` or `bash run.sh`. It requires bash. If it is
> started with `sh run.sh` (dash), it automatically re-executes itself under
> bash.

That command:

1. loads `voicechat-image.tar.gz`,
2. replaces any existing container named `voicechat`,
3. starts it detached (no restart policy),
4. prints the URL and exits.

Open:

```
http://<server-ip>:6102/
```

To serve under a subpath, keep the container at `/` and put a reverse proxy in
front that sends the public prefix:

```nginx
proxy_set_header X-Forwarded-Prefix /voicechat;
```

Show help:

```bash
./run.sh --help
```

Run on a different host port:

```bash
PORT=8080 ./run.sh
```

---

## 3. How to use the app

1. **Open the URL** in Chrome, Edge, Firefox, or Safari.
2. **Set a display name.** It is saved in that browser and is required before
   hosting or joining. Use **Edit** in the lobby to change it later.
3. **Host:** press **Host a room**. A random 6-digit code appears in the top bar.
   Share that code, or press the copy-link icon next to it.
4. **Join:** enter the 6-digit code and press **Join**.
   - Opening an invite link joins automatically.
   - If no display name is saved yet, the name prompt appears first; saving it
     continues the automatic join.
   - If the room has closed, is full, or the server is rate-limiting, an inline
     error appears on the home page and the code stays in the box for a retry.
5. **Talk:** choose **Open mic** (mute/unmute) or **Push to talk** (hold `Space`
   or the large microphone button). Release to mute in PTT mode.
6. **Audio:** use the per-person mute icon and **Master volume** in the Output
   card. **Noise suppression** uses RNNoise when the device supports
   AudioWorklet + WASM and falls back to browser suppression automatically.
7. **Devices:** choose the microphone in the lobby or live in the room's
   **Microphone** picker. Choose the speaker under **Audio devices** (Chromium
   browsers only). **Test mic** plays your input back locally; use headphones to
   avoid feedback.
8. **Leave** removes you from the room and releases the microphone.
9. **Reconnect:** if the connection drops, the app rejoins the same room with
   your browser cookie. Offline members show `Reconnecting…` for the grace
   period. If everyone disconnects, the room is removed from memory.

The host role is reassigned internally if the host leaves (no host badge is
shown). Rooms are in memory only; a server restart clears them.

---

## 4. Configuration

Environment variables can be combined with `run.sh`:

```bash
PORT=8080 ./run.sh
```

| Variable           | Default            | Purpose                                         |
| ------------------ | ------------------ | ----------------------------------------------- |
| `PORT`             | `6102`             | Host port published by Docker                   |
| `CONTAINER_NAME`   | `voicechat`        | Docker container name                           |
| `IMAGE`            | `voicechat:latest` | Image tag inside the archive                    |
| `CERT_DIR`         | *(unset)*          | Directory with `fullchain.pem` + `privkey.pem`  |
| `ROOM_GRACE_MS`    | `90000`            | Reconnect grace before an empty room is wiped   |
| `MAX_ROOM_SIZE`    | `20`               | Maximum people per room (full mesh)             |
| `STUN_URLS`        | Google STUN        | Comma-separated STUN URLs                       |
| `ALLOW_ANY_ORIGIN` | *(unset)*          | Set `1` if a proxy rewrites the `Host` header   |
| `PUBLIC_ORIGIN`    | *(from request)*   | Public scheme + host for SEO URLs, e.g. `https://hybriona.com` |
| `TARBALL`          | newest match       | Explicit image archive filename                 |

Examples:

```bash
# HTTPS directly from the container
PORT=443 CERT_DIR=/etc/letsencrypt/live/voice.example.com ./run.sh

# Small rooms, quicker cleanup
MAX_ROOM_SIZE=5 ROOM_GRACE_MS=60000 ./run.sh

# Custom STUN
STUN_URLS="stun:stun.example.com:3478" ./run.sh
```

The public mount prefix is supplied per request by the reverse proxy via
`X-Forwarded-Prefix` (for example `proxy_set_header X-Forwarded-Prefix /voicemesh;`).
The container itself always serves from `/`.

`/healthz` is always available on the root path for Docker health checks and
returns JSON with room count, uptime, and the active base path.

---

## 5. HTTPS is required for microphone access

Browsers only expose the microphone to secure origins. `http://localhost` is
secure; `http://192.168.x.x` is **not**.

**Recommended:** run the container on localhost and put Caddy or nginx in front
with a real certificate.

```caddyfile
voice.example.com {
    reverse_proxy 127.0.0.1:6102
}
```

For a subpath deployment:

```caddyfile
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

The server accepts both prefixed (`/voicechat/...`) and unprefixed paths, so the
proxy may preserve or strip the prefix. The public prefix for canonical/OG,
`robots.txt`, `sitemap.xml` and `/api/config` comes from `X-Forwarded-Prefix`;
invite links follow the browser URL. If WebSocket upgrades fail with 403 because
the proxy rewrote the `Host` header, run with `ALLOW_ANY_ORIGIN=1`.

Opening the mount point **without** the trailing slash (for example
`https://host/voicechat`) also works: the server injects `<base href="/voicechat/">`
from `X-Forwarded-Prefix`, so relative styles/scripts/API/WebSocket resolve under
the mount. For a server-side redirect (Apache example), you can also add:

```apache
RedirectMatch 301 ^/voicechat$ /voicechat/
```

**Alternative:** mount certificates and let the container do TLS:

```bash
PORT=443 CERT_DIR=/etc/letsencrypt/live/voice.example.com ./run.sh
```

Self-signed certificates work only after every client trusts them.

### SEO URLs behind a proxy

Set `PUBLIC_ORIGIN` to the public scheme + host so canonical, Open Graph and
sitemap URLs are always correct:

```bash
PUBLIC_ORIGIN=https://hybriona.com ./run.sh
```

The `/voicemesh` prefix is supplied by the proxy's `X-Forwarded-Prefix` header.

The app serves `robots.txt` and `sitemap.xml` under the mount point, plus
`og-image.png`, `icon-512.png`, `icon.svg` and `site.webmanifest`. If the domain
root has its own `robots.txt`, include the app sitemap there:

```
Sitemap: https://hybriona.com/voicemesh/sitemap.xml
```

---

## 6. Operations

```bash
# show logs
docker logs -f voicechat

# status
docker ps --filter name=voicechat

# restart
docker restart voicechat

# stop and remove the container (image stays loaded)
docker rm -f voicechat
```

### Update the app

1. Copy the new `build/` folder to the server (same directory as before).
2. Run `./run.sh` (and the same `-p` flag, if used) again.

`run.sh` loads the new image and replaces the running container. Room state is
in memory, so updating disconnects everyone.

### Uninstall

```bash
docker rm -f voicechat
docker rmi voicechat:latest
```

---

## 7. Troubleshooting

**`docker: command not found` / daemon not reachable.** Install Docker and start
it (`sudo systemctl start docker`). Ensure your user can access it.

**Port 6102 is already used.** Run with `PORT=6103 ./run.sh` (and open 6103).

**Host/Join stays disabled.** The signaling WebSocket is not connected yet, or
no display name is saved. The hint under each button says which one applies.

**Invite link shows “No room with that code”.** The room was never created, was
closed when everyone left, or the grace period expired. Ask the host for a new
code/room.

**Microphone permission fails.** Use HTTPS or localhost. Check browser
permissions and ensure another app is not holding the microphone.

**No audio from other people.** WebRTC needs direct connectivity. Same-LAN peers
usually connect; across restrictive NATs a TURN relay would be required, which
this strictly peer-to-peer app does not include.

**Speaker picker is disabled.** `setSinkId` is only available in Chromium
browsers. Input-device selection works everywhere.

**Invite link/WebSocket 403 behind a proxy.** The `Origin` and `Host` headers no
longer match. Preserve the original `Host` in the proxy, or set
`ALLOW_ANY_ORIGIN=1`.

**Need to reset identity.** Clear the site cookies. The server issues a new
`vcid` cookie on the next visit.
