# VoiceMesh — Technical Documentation

This document describes the technical requirements and internals of VoiceMesh:
the signaling server, the WebRTC mesh, rejoin handling, noise reduction, and how
the different parts fit together.

For deployment and end-user instructions, see [README.md](README.md) and
[build/README.md](build/README.md).

---

## 1. Overview

VoiceMesh is a peer-to-peer group voice chat application.

- A small Node.js server serves the static client and relays WebRTC signaling.
- Voice audio is sent **directly between browsers** over WebRTC. It never passes
  through the server.
- Identity is a server-issued `HttpOnly` cookie. There are no accounts.
- Rooms live in server memory and are deleted after everyone disconnects.
- The room is a **full mesh**: every participant connects to every other
  participant.

```
┌──────────┐        WebSocket signaling         ┌───────────────┐
│ Browser  │ ◄────────────────────────────────► │ Node.js server│
│  (host)  │                                    │               │
└────┬─────┘                                    │ static files  │
     │                                          │ rooms/signals │
     │        WebRTC audio (direct P2P)         └───────────────┘
     │
     ├──────────────────────────────┐
     │                              │
┌────▼─────┐                  ┌─────▼────┐
│ Browser  │ ◄──────────────► │ Browser  │
│ (guest)  │     full mesh    │ (guest)  │
└──────────┘                  └──────────┘
```

---

## 2. Technical requirements

### Server runtime

- **Node.js 20+**
- Dependency: [`ws`](https://github.com/websockets/ws) for the WebSocket server
- Optional TLS certificate/key files for direct HTTPS
- Docker for the deployment image (`linux/amd64` target)

### Browser requirements

- Secure context for microphone access:
  - `https://...`, or
  - `http://localhost`
- `navigator.mediaDevices.getUserMedia`
- `RTCPeerConnection` (WebRTC)
- `WebSocket`
- Modern ES2020+ JavaScript
- `localStorage` and cookies
- **RNNoise strong denoise (optional):** `AudioWorklet` + `WebAssembly`
  - automatically falls back to browser noise suppression when unavailable
- **Output-device selection (optional):** `HTMLMediaElement.setSinkId`
  - supported in Chromium browsers; otherwise the speaker picker is disabled

### Network requirements

- WebSocket connectivity to the Node server (HTTP/HTTPS or WS/WSS)
- Direct peer-to-peer UDP connectivity between participants
- STUN reachability (default: Google STUN)
- Same-LAN peers generally connect through host candidates
- **No TURN relay is implemented.** Networks that require a relay (for example,
  symmetric NAT on both sides) may fail to establish audio. This is deliberate:
  the app is strictly peer-to-peer.

### Build / deployment requirements

- Docker with buildx for cross-building `linux/amd64` from ARM hosts
- Open host port (default **6102**)
- Reverse proxy (recommended) for HTTPS and optional base path
- `PUBLIC_ORIGIN` when running behind a TLS proxy, so canonical/Open Graph/sitemap
  URLs use the public scheme and host

---

## 3. Components and files

```
app/
├── server.js                 # HTTP + WebSocket signaling server
├── public/
│   ├── index.html            # UI, SEO/meta, base + asset tags
│   ├── styles.css            # Dark theme, responsive layout
│   ├── app.js                # Lobby, room state, WebRTC mesh, rejoin
│   └── vendor/rnnoise/       # RNNoise AudioWorklet + WASM (optional strong NS)
```

The server is stateless apart from in-memory rooms. The browser owns all media
state.

---

## 4. Identity, rooms, and room lifecycle

### 4.1 Identity = cookie only

On the first HTTP request the server issues:

```http
Set-Cookie: vcid=<uuid>; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax
```

- The UUID is the only identity key.
- Display names are only labels and can repeat.
- The cookie is `HttpOnly`; client JS never reads it.
- The WebSocket upgrade reads the same `vcid` cookie.
- The client sends its name with `create`/`join`; the server keeps the saved name
  per room membership.

Display names are stored in `localStorage` on the device. The name modal must be
completed before host/join is enabled.

### 4.2 Room model

```js
rooms: Map<code, {
  code,             // 6 digits, 100000–999999
  hostId,           // vcid of the host
  createdAt,
  members: Map<vcid, {
    id,
    name,
    online,         // false during reconnect grace
    socket,         // active WebSocket or null
    joinedAt,
    lastSeen
  }>
}>
```

Additional server limits:

| Setting | Default | Purpose |
| --- | --- | --- |
| `MAX_ROOM_SIZE` | 20 | Mesh participants per room |
| `ROOM_GRACE_MS` | 90s | Reconnect grace before offline room cleanup |
| Sweep interval | 10s | Removes expired rooms |
| Join rate limit | 30/min per IP | Limits room-code guessing |
| WebSocket payload | 64 KB | Signaling message limit |
| Server heartbeat | 30s | Drops dead sockets |
| Client keepalive | 20s | `ping`/`pong` application message |

### 4.3 Room lifecycle

1. **Create** — host requests a room; server allocates an unused 6-digit code.
2. **Join** — guest submits a code; membership is stored under their cookie.
3. **Disconnect** — member is marked `online = false`; the room remains during
   grace.
4. **Expiry** — when every member has been offline past `ROOM_GRACE_MS`, the room
   is deleted from memory.
5. **Explicit leave** — removes the member immediately; if the host left, another
   member is assigned internally (the UI no longer shows a host badge).
6. **Server restart** — all rooms are lost because there is no database.

Invite links use `?room=123456`; the client auto-joins when the display name is
available and the WebSocket is connected. A dead invite shows an inline home-page
error and keeps the code for retry.

---

## 5. When the WebSocket server is used

The WebSocket server is used **only for control and signaling**, never for audio.
It shares the same port/process as the HTTP server. The endpoint is
`<base-path>/ws` (for example `/voicemesh/ws`); the server also accepts plain
`/ws` when a reverse proxy strips the base path. The public base path comes from
the proxy's `X-Forwarded-Prefix` header (for example `/voicemesh`). One WebSocket
is opened per browser tab on page load, even while the user is still in the
lobby.

### 5.1 Used for

- Opening/closing a room
- Joining/leaving and membership events
- Relaying SDP offers/answers
- Relaying ICE candidates
- Presence (online/offline/reconnected)
- Session replacement (same cookie in another tab)
- Keepalive
- Errors and rate limiting

### 5.2 Not used for

- Microphone audio
- Denoised audio
- Recording
- Mixing
- Media relay/TURN

Once WebRTC is established, audio flows directly between peers. If the
WebSocket drops, signaling stops and the client tears down peer connections; it
then reconnects automatically.

The same Node process also serves:

- `/` and static assets
- `/api/config` (ICE servers, max room size, base path)
- `/healthz` (Docker/health checks)
- `/robots.txt`
- `/sitemap.xml`
- SEO assets (`og-image.png`, icons, manifest)

### 5.3 Signaling protocol

All messages are JSON.

#### Client → server

| Type | Payload | Meaning |
| --- | --- | --- |
| `create` | `{ name }` | Create a room and become host |
| `join` | `{ code, name }` | Join existing room; also used for rejoin |
| `leave` | — | Explicitly remove membership |
| `signal` | `{ to, data }` | Relay SDP/ICE to one peer |
| `ping` | — | Application keepalive |

`data` shapes:

```js
{ kind: "offer", sdp, restart: boolean }
{ kind: "answer", sdp }
{ kind: "candidate", candidate }
```

#### Server → client

| Type | Payload | Meaning |
| --- | --- | --- |
| `welcome` | `{ id }` | Cookie identity |
| `room` | `{ room }` | Full room snapshot after create/join/rejoin |
| `member-joined` | `{ member }` | New member appeared |
| `member-online` | `{ id }` | Existing member reconnected |
| `member-offline` | `{ id }` | Socket closed; member kept during grace |
| `member-left` | `{ id }` | Explicit leave/session removal |
| `host-changed` | `{ hostId }` | Internal host reassignment |
| `signal` | `{ from, data }` | Relay from another peer |
| `session-replaced` | — | Same cookie connected elsewhere |
| `left` | — | Leave acknowledged |
| `error` | `{ code, message }` | Rejected request |
| `pong` | — | Keepalive response |

Room snapshot:

```js
{
  code,
  hostId,
  createdAt,
  maxSize,
  selfId,
  members: [{ id, name, online }]
}
```

### 5.4 Validation and safety

- The WebSocket upgrade requires a valid `vcid` UUID cookie.
- Same-origin check compares `Origin` with `Host` unless `ALLOW_ANY_ORIGIN=1`.
- Names are trimmed, control characters stripped, max 24 chars.
- Room codes must be exactly 6 digits.
- Signal targets must be members of the same room and online.
- Oversized payloads are rejected by `ws` (`maxPayload: 64 KB`).
- A stale socket for the same identity is closed with `session-replaced`.
- WebSocket ping/pong terminates dead connections.

---

## 6. How WebRTC is implemented

### 6.1 Topology: full mesh

For `N` participants there are `N × (N − 1) / 2` peer connections. Every browser
holds one `RTCPeerConnection` per remote participant.

This avoids an SFU/media server and keeps audio peer-to-peer, but means upstream
bandwidth and CPU grow quadratically with room size. The default cap is 20;
2–8 participants is the practical sweet spot for phones and limited upstream.

### 6.2 Media pipeline

Without strong denoise:

```
getUserMedia(audio)
  └── MediaStream/track ──► RTCPeerConnection(s)
```

With RNNoise:

```
getUserMedia(audio)
  └── MediaStreamAudioSourceNode
        └── AudioWorkletNode (RNNoise, 48 kHz)
              └── MediaStreamAudioDestinationNode
                    └── processed track ──► RTCPeerConnection(s)
```

The raw microphone track is never added to peer connections when RNNoise is
active; only the processed destination track is sent.

`getUserMedia` requests:

```js
{
  echoCancellation: true,
  autoGainControl: true,
  noiseSuppression: false, // when RNNoise owns denoising
  deviceId: { exact: selectedDeviceId } // when a specific mic is chosen
}
```

### 6.3 Peer connection setup

One connection per remote member:

1. The local audio track(s) are added with `pc.addTrack(track, stream)`.
2. ICE candidates are sent through the signaling server:
   ```js
   pc.onicecandidate = (event) => {
     if (event.candidate) {
       send({ t: "signal", to: peerId, data: { kind: "candidate", candidate: event.candidate } });
     }
   };
   ```
3. Remote tracks arrive via `pc.ontrack`; the client attaches them to hidden
   `<audio autoplay playsinline>` elements.
4. ICE servers come from `/api/config` (`STUN_URLS`, default Google STUN).

No TURN credentials are configured. If direct connectivity fails, the member
status becomes red/failed.

### 6.4 Offer/answer strategy (glare avoidance)

Negotiation is deterministic:

- **The newly joined client is always the offerer** toward every existing online
  member.
- Existing members create their `RTCPeerConnection` when they receive an offer and
  answer it.

This avoids both sides offering at the same time (glare).

On receiving an offer:

- If the connection is new → create it.
- If the offer has `restart: true` or the connection is not stable → close and
  recreate the peer connection, then answer.

ICE candidates that arrive before the remote description are queued and flushed
after `setRemoteDescription`.

### 6.5 Reconnect/rejoin renegotiation

When the WebSocket drops, the client destroys all peer connections. After the
WebSocket reconnects and the room snapshot arrives, the client offers to every
online member again. Because both sides start fresh, stale SDP/ICE state is not
reused.

### 6.6 Recovery from failed connections

If a peer connection enters `failed`:

- the peer with the lexicographically smaller identity performs one restart;
- it destroys the connection, waits ~1.2s, and sends a fresh offer with
  `restart: true`;
- the remote side resets its connection on the restart flag.

This is a best-effort recovery. It cannot fix networks that require TURN.

### 6.7 Audio playback, mute, and volume

- Each remote stream gets its own `<audio>` element.
- **Master volume** sets `audio.volume` for all remote elements.
- **Per-person mute** toggles `audio.muted` locally; the remote peer is unaffected.
- Speaking indicators use `AnalyserNode` RMS levels per remote stream and for the
  local stream.
- Remote audio is muted/monitored only locally; no server interaction.

### 6.8 Push-to-talk (PTT)

PTT is implemented entirely on the local outgoing track:

```js
track.enabled = mode === "open" ? micOn : pttHeld;
```

- Open mic: the user mutes/unmutes.
- PTT: the track is disabled by default and enabled only while holding `Space`
  or the on-screen button.
- Releasing PTT, window blur, tab hide, opening the leave dialog, or switching
  modes disables the track.
- No signaling is involved.

### 6.9 Device changes

- **Microphone switch:** acquire a new stream, rebuild the RNNoise pipeline if
  needed, then call `RTCRtpSender.replaceTrack(newTrack)` on every peer
  connection. No renegotiation or call drop.
- **Speaker switch:** `HTMLMediaElement.setSinkId(deviceId)` for every remote
  audio element where supported.
- **Noise toggle:** reacquire the mic with the new processing mode and replace
  tracks on all peers.

### 6.10 Noise reduction

Primary path: RNNoise.

- Vendored `@jitsi/rnnoise-wasm` (Apache-2.0) inside
  `app/public/vendor/rnnoise/`.
- Runs in an `AudioWorklet` to keep the UI thread free.
- AudioContext is created at **48 kHz**.
- RNNoise processes **480-sample frames** (10 ms).
- Input is scaled to int16 range, processed, then scaled back to float.
- Output is buffered into render quanta.

Fallback order:

1. If noise suppression is enabled and AudioWorklet + WebAssembly are supported,
   try RNNoise.
2. If module loading/startup fails, stop the raw RNN stream.
3. Reacquire the mic with browser `noiseSuppression: true`.
4. If the user disables noise suppression, request
   `noiseSuppression: false` and send raw audio.
5. If AudioWorklet/WASM are unavailable, use browser suppression directly.

The room UI reports `RNNoise active` or `Browser noise suppression active`.

### 6.11 Browser display states

- Green dot: `RTCPeerConnection.connectionState === "connected"` (or self).
- Amber dot: connecting / waiting / unstable.
- Coral/red dot: offline / failed.
- The top-bar dot reflects WebSocket connection state.
- Room code, copy icon, connection dot, and Leave are in the top bar.

---

## 7. Rejoin and disconnect handling

### 7.1 What happens on a WebSocket drop

Client:

1. Marks the connection offline (red/amber top-bar dot).
2. Stops signaling.
3. Destroys all peer connections on purpose.
4. Keeps the room UI visible and schedules reconnects:
   `500ms → 850ms → 1.4s → 2.5s → 4.2s → 5s cap`.
5. Shows `Connection lost. Reconnecting…`.

Server:

1. Detects the socket close.
2. Sets `member.online = false`, `lastSeen = now`.
3. Broadcasts `member-offline` to the remaining online members.
4. Keeps the member record for the grace period.
5. Skips online members when relaying signals.

### 7.2 What happens on WebSocket reconnect

Client:

1. Opens the WebSocket.
2. If it still has a room, sends `{ t: "join", code, name }` with the same cookie.
3. Waits for the `room` snapshot; a 12s timeout aborts and returns to the lobby.
4. On snapshot, destroys stale peer connections and offers to every online member.

Server:

1. Finds the room by code and the existing member by `vcid`.
2. Reattaches the new socket.
3. If an old socket for that cookie exists, sends `session-replaced` and closes it.
4. Sets `online = true`.
5. Broadcasts `member-online` to other members.
6. Sends the fresh room snapshot to the returning client.

Other members destroy any old peer connection for that identity and wait for the
returning client's offers. This gives a clean renegotiation.

### 7.3 Grace period and room cleanup

- Offline members remain listed for `ROOM_GRACE_MS` (default 90s).
- The sweep runs every 10s.
- A room is deleted only when **all** members are offline and the latest
  disconnect is older than the grace period.
- After a room is deleted, a rejoin attempt gets `ROOM_NOT_FOUND`; the client
  returns to the lobby with an inline error.

### 7.4 Explicit leave vs disconnect

| Action | Server behavior | UI |
| --- | --- | --- |
| Close tab / network drop | Member kept offline for grace | `Reconnecting…`/status dot |
| Press Leave + confirm | Member removed immediately | Room closes for that user |
| Rejoin within grace | Same member reattached | Fresh peer offers |
| Rejoin after cleanup | `ROOM_NOT_FOUND` | Home page + inline error |
| Same cookie in another tab | Old socket replaced | Old tab told `session-replaced` |

### 7.5 Page reload

A full page reload destroys the page's in-memory room state. The display name
persists in `localStorage`, and the last room code is put back into the join
field from `sessionStorage`, but auto-rejoin is not attempted on page load. The
user can join again within the room's grace period.

### 7.6 Invite links

`?room=123456`:

- prefills the code,
- auto-joins when the WebSocket is connected and a display name exists,
- if the name is missing, shows the name modal and continues joining after save,
- keeps the code and shows an inline error if the room is gone/full/rate-limited,
- clears the query string after a successful join.

---

## 8. WebSocket vs direct media summary

| Concern | WebSocket server | WebRTC (browser ↔ browser) |
| --- | --- | --- |
| Room create/join/leave | Yes | No |
| Presence/reconnect | Yes | No |
| SDP offer/answer | Relay only | Generates/consumes |
| ICE candidates | Relay only | Generates/consumes |
| Microphone audio | No | Yes, direct |
| RNNoise denoise | No | Local browser processing |
| Mute/PTT/volume | No | Local |
| Room cleanup | Yes | No |

---

## 9. Security and privacy notes

- Cookie is `HttpOnly` and `SameSite=Lax`.
- WebSocket upgrades require a valid cookie and same-origin `Origin` (can be
  relaxed with `ALLOW_ANY_ORIGIN=1` when a proxy rewrites `Host`).
- Join attempts are rate-limited per remote IP.
- Signal targets are checked against the room membership.
- Max WebSocket payload is 64 KB.
- Server keeps rooms in memory only; no database, no media recording.
- Browser-native mic permission is required; HTTPS is required except localhost.
- TURN is intentionally absent; adding it would relay media and break the
  strictly-P2P guarantee.

---

## 10. Configuration reference

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `6102` | Server/host port |
| `X-Forwarded-Prefix` (header) | — | Public mount prefix, e.g. `/voicemesh`, set by the reverse proxy |
| `BASE_PATH` | `/` | Fallback mount prefix when no `X-Forwarded-Prefix` header is sent |
| `PUBLIC_ORIGIN` | from request headers | Canonical/OG/sitemap scheme + host |
| `ROOM_GRACE_MS` | `90000` | Offline reconnect grace |
| `MAX_ROOM_SIZE` | `20` | Mesh participant cap |
| `STUN_URLS` | Google STUN | Comma-separated STUN URLs |
| `TLS_CERT_FILE` | — | HTTPS certificate path |
| `TLS_KEY_FILE` | — | HTTPS private key path |
| `ALLOW_ANY_ORIGIN` | — | Set `1` to skip Origin/Host equality check |
| `BIND` | `0.0.0.0` | Listen address |

---

## 11. Verification performed

- Signaling integration tests: create/join/leave, relay, offline, rejoin,
  host reassignment, session replacement.
- Room expiry test with a short grace period.
- Two-browser Chrome E2E:
  - host/join, invite auto-join, dead-invite error,
  - WebRTC `connected`, remote audio element,
  - PTT, master volume,
  - disconnect/rejoin, page reload behavior,
  - leave confirmation,
  - mobile/desktop layouts,
  - no console errors.
- RNNoise active in Chromium under a Docker deployment; fallback to browser
  suppression verified by disabling `AudioWorkletNode` and by blocking the
  worklet module.
- Docker HTTP/HTTPS, base path, SEO endpoints and no-trailing-slash proxy
  behavior.
