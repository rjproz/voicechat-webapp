'use strict';

/**
 * VoiceMesh signaling server.
 *
 * Serves the static client and relays WebRTC signaling messages. Audio is
 * strictly peer-to-peer: this process never sees or forwards media.
 */

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');

function normalizeBasePath(raw) {
  let value = String(raw ?? '/').trim();
  if (!value) return '/';
  value = value.replace(/\/+/g, '/');
  if (!value.startsWith('/')) value = `/${value}`;
  if (value.length > 1) value = value.replace(/\/+$/, '');
  return value || '/';
}

function normalizePublicOrigin(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  try {
    return new URL(value).origin;
  } catch {
    return '';
  }
}

const PORT = Number(process.env.PORT) || 6102;
const BIND = process.env.BIND || '0.0.0.0';
const BASE_PATH = normalizeBasePath(process.env.BASE_PATH);
const PUBLIC_ORIGIN = normalizePublicOrigin(process.env.PUBLIC_ORIGIN);

function firstHeader(value) {
  return String(value ?? '').split(',')[0].trim();
}

function basePrefix(basePath) {
  return basePath === '/' ? '' : basePath;
}

// Reverse proxies advertise the public mount path with X-Forwarded-Prefix
// (for example nginx `proxy_set_header X-Forwarded-Prefix /voicemesh`).
// Accept a single, normalized, path-only value and fall back to BASE_PATH.
function forwardedPrefix(req) {
  const raw = firstHeader(req.headers['x-forwarded-prefix']);
  if (!raw || raw.length > 256) return '';
  const normalized = normalizeBasePath(raw);
  if (!/^\/[A-Za-z0-9._~/-]*$/.test(normalized)) return '';
  if (/(^|\/)\.\.?(\/|$)/.test(normalized)) return '';
  return normalized;
}

function requestBasePath(req) {
  return forwardedPrefix(req) || BASE_PATH;
}

function requestOrigin(req) {
  if (PUBLIC_ORIGIN) return PUBLIC_ORIGIN;

  const forwarded = firstHeader(req.headers.forwarded);
  if (forwarded) {
    const protoMatch = /proto=([^;]+)/i.exec(forwarded);
    const hostMatch = /host=([^;]+)/i.exec(forwarded);
    if (protoMatch) {
      return `${protoMatch[1].trim()}://${
        hostMatch ? hostMatch[1].trim() : forwardedHost(req)
      }`;
    }
  }

  let proto = firstHeader(req.headers['x-forwarded-proto']);
  if (!proto) {
    if (String(req.headers['x-forwarded-ssl']).toLowerCase() === 'on') {
      proto = 'https';
    } else if (String(req.headers['front-end-https']).toLowerCase() === 'on') {
      proto = 'https';
    } else {
      proto = req.socket.encrypted ? 'https' : 'http';
    }
  }

  return `${proto}://${forwardedHost(req)}`;
}

function forwardedHost(req) {
  return (
    firstHeader(req.headers['x-forwarded-host']) ||
    firstHeader(req.headers.host) ||
    'localhost'
  );
}

function publicBaseUrl(req) {
  return `${requestOrigin(req)}${basePrefix(requestBasePath(req))}/`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeXml(value) {
  return escapeHtml(value);
}
const ROOM_GRACE_MS = Math.max(5000, Number(process.env.ROOM_GRACE_MS) || 90_000);
const MAX_ROOM_SIZE = Math.max(2, Math.min(20, Number(process.env.MAX_ROOM_SIZE) || 20));
const SWEEP_MS = 10_000;
const JOIN_RATE_LIMIT = 30;
const JOIN_RATE_WINDOW_MS = 60_000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const STUN_URLS = (process.env.STUN_URLS ||
  'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);

const ICE_SERVERS = STUN_URLS.length ? [{ urls: STUN_URLS }] : [];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_RE = /^\d{6}$/;
const COOKIE_NAME = 'vcid';
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
};

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

function parseCookies(header) {
  const result = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) result[key] = decodeURIComponent(value);
  }
  return result;
}

function ensureIdentity(req, res) {
  const existing = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (existing && UUID_RE.test(existing)) return existing;

  const id = crypto.randomUUID();
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${id}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax`,
  );
  return id;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function serveStatic(req, res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return sendJson(res, 400, { error: 'Bad request' });
  }

  if (decoded === '/') decoded = '/index.html';

  const filePath = path.normalize(path.join(PUBLIC_DIR, decoded));
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return sendJson(res, 403, { error: 'Forbidden' });
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      return sendJson(res, 404, { error: 'Not found' });
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Content-Length': stats.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const stream = fs.createReadStream(filePath);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  });
}

function serveIndex(req, res) {
  const indexPath = path.join(PUBLIC_DIR, 'index.html');
  fs.readFile(indexPath, 'utf8', (err, html) => {
    if (err) {
      return sendJson(res, 500, { error: 'Could not load the app' });
    }

    const baseHref = `${basePrefix(requestBasePath(req))}/`;
    const publicUrl = publicBaseUrl(req);
    const publicImage = `${publicUrl}og-image.png`;
    const body = html
      .replaceAll('{{BASE_HREF}}', escapeHtml(baseHref))
      .replaceAll('{{PUBLIC_URL}}', escapeHtml(publicUrl))
      .replaceAll('{{PUBLIC_IMAGE}}', escapeHtml(publicImage));

    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(body);
  });
}

function handleHttp(req, res) {
  ensureIdentity(req, res);

  let requestUrl;
  try {
    requestUrl = new URL(req.url, 'http://localhost');
  } catch {
    return sendJson(res, 400, { error: 'Bad request' });
  }
  const pathname = requestUrl.pathname;
  const requestBase = requestBasePath(req);
  const requestPrefix = basePrefix(requestBase);

  // Docker health checks always hit the root, independent of the public base
  // path, so they keep working behind any proxy configuration.
  if (pathname === '/healthz') {
    return sendJson(res, 200, {
      ok: true,
      rooms: rooms.size,
      uptime: Math.round(process.uptime()),
      basePath: requestBase,
    });
  }

  // Redirect the public prefix without a trailing slash so relative asset
  // URLs resolve consistently (e.g. /voicechat -> /voicechat/).
  if (requestPrefix && pathname === requestPrefix) {
    res.writeHead(301, {
      Location: `${requestPrefix}/${requestUrl.search}`,
      'Content-Length': 0,
      'Cache-Control': 'no-store',
    });
    return res.end();
  }

  // Accept both prefixed routes and unprefixed routes. The latter keeps
  // deployments working when a reverse proxy strips the base path.
  let routePath = pathname;
  if (requestPrefix && pathname.startsWith(`${requestPrefix}/`)) {
    routePath = pathname.slice(requestPrefix.length) || '/';
  }

  if (routePath === '/healthz') {
    return sendJson(res, 200, {
      ok: true,
      rooms: rooms.size,
      uptime: Math.round(process.uptime()),
      basePath: requestBase,
    });
  }

  if (routePath === '/api/config') {
    return sendJson(res, 200, {
      iceServers: ICE_SERVERS,
      maxRoomSize: MAX_ROOM_SIZE,
      roomGraceMs: ROOM_GRACE_MS,
      basePath: requestBase,
    });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  if (routePath === '/robots.txt') {
    const body = [
      'User-agent: *',
      'Allow: /',
      '',
      `Sitemap: ${publicBaseUrl(req)}sitemap.xml`,
      '',
    ].join('\n');
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'public, max-age=3600',
    });
    return req.method === 'HEAD' ? res.end() : res.end(body);
  }

  if (routePath === '/sitemap.xml') {
    const body = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      '  <url>',
      `    <loc>${escapeXml(publicBaseUrl(req))}</loc>`,
      '    <changefreq>weekly</changefreq>',
      '    <priority>1.0</priority>',
      '  </url>',
      '</urlset>',
      '',
    ].join('\n');
    res.writeHead(200, {
      'Content-Type': 'application/xml; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'public, max-age=3600',
    });
    return req.method === 'HEAD' ? res.end() : res.end(body);
  }

  if (routePath === '/' || routePath === '/index.html') {
    return serveIndex(req, res);
  }

  serveStatic(req, res, routePath);
}

let server;
if (process.env.TLS_CERT_FILE && process.env.TLS_KEY_FILE) {
  try {
    server = https.createServer(
      {
        cert: fs.readFileSync(process.env.TLS_CERT_FILE),
        key: fs.readFileSync(process.env.TLS_KEY_FILE),
      },
      handleHttp,
    );
    console.log('[voice-mesh] TLS enabled');
  } catch (err) {
    console.error('[voice-mesh] Failed to read TLS certificate:', err.message);
    process.exit(1);
  }
} else {
  server = http.createServer(handleHttp);
}

/* ------------------------------------------------------------------ */
/* Room store                                                          */
/* ------------------------------------------------------------------ */

/**
 * rooms: Map<code, {
 *   code: string,
 *   hostId: string,
 *   createdAt: number,
 *   members: Map<vcid, {
 *     id, name, online, socket, joinedAt, lastSeen
 *   }>
 * }>
 */
const rooms = new Map();
const clients = new Map(); // ws -> { id, roomCode, ip, name }
const joinAttempts = new Map(); // ip -> { start, count }

function sanitizeName(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
}

function allocateCode() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const code = String(crypto.randomInt(100000, 1000000));
    if (!rooms.has(code)) return code;
  }
  throw new Error('Could not allocate a free room code');
}

function send(ws, payload) {
  if (ws && ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcast(room, payload, exceptId = null) {
  for (const member of room.members.values()) {
    if (member.id === exceptId) continue;
    if (member.online && member.socket) send(member.socket, payload);
  }
}

function publicMember(member) {
  return { id: member.id, name: member.name, online: member.online };
}

function roomSnapshot(room, selfId) {
  return {
    code: room.code,
    hostId: room.hostId,
    createdAt: room.createdAt,
    maxSize: MAX_ROOM_SIZE,
    selfId,
    members: [...room.members.values()].map(publicMember),
  };
}

function fail(ws, code, message) {
  send(ws, { t: 'error', code, message });
}

function reassignHost(room) {
  if (room.members.has(room.hostId)) return;
  const candidates = [...room.members.values()].sort((a, b) => a.joinedAt - b.joinedAt);
  const next = candidates.find((member) => member.online) || candidates[0];
  if (!next) return;
  room.hostId = next.id;
  broadcast(room, { t: 'host-changed', hostId: room.hostId });
}

function detachSocket(ws) {
  const meta = clients.get(ws);
  if (!meta) return;

  const room = meta.roomCode ? rooms.get(meta.roomCode) : null;
  if (room) {
    const member = room.members.get(meta.id);
    if (member && member.socket === ws) {
      member.socket = null;
      member.online = false;
      member.lastSeen = Date.now();
      broadcast(room, { t: 'member-offline', id: member.id }, member.id);
    }
  }

  meta.roomCode = null;
  clients.delete(ws);
}

function evictIdentityFromOtherRooms(id, keepCode, exceptWs) {
  for (const room of [...rooms.values()]) {
    if (room.code === keepCode) continue;
    const member = room.members.get(id);
    if (!member) continue;

    if (member.socket && member.socket !== exceptWs) {
      send(member.socket, { t: 'session-replaced' });
      try {
        member.socket.close();
      } catch {
        /* ignore */
      }
    }

    room.members.delete(id);
    broadcast(room, { t: 'member-left', id });
    reassignHost(room);
    if (room.members.size === 0) rooms.delete(room.code);
  }
}

function removeMember(room, id) {
  const member = room.members.get(id);
  if (!member) return;
  room.members.delete(id);
  broadcast(room, { t: 'member-left', id });
  reassignHost(room);
  if (room.members.size === 0) rooms.delete(room.code);
}

/* ------------------------------------------------------------------ */
/* Rate limiting                                                       */
/* ------------------------------------------------------------------ */

function allowJoinAttempt(ip) {
  const now = Date.now();
  const record = joinAttempts.get(ip);
  if (!record || now - record.start > JOIN_RATE_WINDOW_MS) {
    joinAttempts.set(ip, { start: now, count: 1 });
    return true;
  }
  record.count += 1;
  return record.count <= JOIN_RATE_LIMIT;
}

/* ------------------------------------------------------------------ */
/* WebSocket signaling                                                 */
/* ------------------------------------------------------------------ */

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

server.on('upgrade', (req, socket, head) => {
  let pathname;
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    socket.destroy();
    return;
  }

  const wsPrefix = basePrefix(requestBasePath(req));
  let wsPath = pathname;
  if (wsPrefix && pathname === `${wsPrefix}/ws`) {
    wsPath = '/ws';
  }

  if (wsPath !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  const id = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!id || !UUID_RE.test(id)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  if (process.env.ALLOW_ANY_ORIGIN !== '1' && req.headers.origin) {
    try {
      const originHost = new URL(req.headers.origin).host;
      if (originHost !== req.headers.host) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
    } catch {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req, id);
  });
});

wss.on('connection', (ws, req, id) => {
  const meta = {
    id,
    roomCode: null,
    name: null,
    ip: req.socket.remoteAddress || 'unknown',
  };
  clients.set(ws, meta);
  ws.isAlive = true;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  send(ws, { t: 'welcome', id });

  ws.on('message', (raw) => {
    ws.isAlive = true;
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return fail(ws, 'BAD_MESSAGE', 'Invalid message.');
    }
    if (!message || typeof message !== 'object') {
      return fail(ws, 'BAD_MESSAGE', 'Invalid message.');
    }
    try {
      handleMessage(ws, meta, message);
    } catch (err) {
      console.error('[voice-mesh] handler error:', err);
      fail(ws, 'SERVER_ERROR', 'Something went wrong.');
    }
  });

  ws.on('close', () => detachSocket(ws));
  ws.on('error', () => detachSocket(ws));
});

function handleMessage(ws, meta, message) {
  switch (message.t) {
    case 'ping':
      return send(ws, { t: 'pong' });

    case 'create': {
      if (meta.roomCode && rooms.has(meta.roomCode)) {
        return fail(ws, 'ALREADY_IN_ROOM', 'You are already in a room.');
      }
      const name = sanitizeName(message.name);
      if (!name) return fail(ws, 'NAME_REQUIRED', 'Set a display name first.');

      evictIdentityFromOtherRooms(meta.id, null, ws);

      const code = allocateCode();
      const room = {
        code,
        hostId: meta.id,
        createdAt: Date.now(),
        members: new Map(),
      };
      room.members.set(meta.id, {
        id: meta.id,
        name,
        online: true,
        socket: ws,
        joinedAt: Date.now(),
        lastSeen: Date.now(),
      });
      rooms.set(code, room);

      meta.roomCode = code;
      meta.name = name;

      send(ws, { t: 'room', room: roomSnapshot(room, meta.id) });
      console.log(`[voice-mesh] room ${code} created by ${name}`);
      return;
    }

    case 'join': {
      if (meta.roomCode && rooms.has(meta.roomCode)) {
        return fail(ws, 'ALREADY_IN_ROOM', 'You are already in a room.');
      }

      const code = String(message.code ?? '').replace(/\s+/g, '');
      if (!CODE_RE.test(code)) {
        return fail(ws, 'BAD_CODE', 'Room codes are exactly 6 digits.');
      }
      if (!allowJoinAttempt(meta.ip)) {
        return fail(ws, 'RATE_LIMITED', 'Too many attempts. Wait a minute and try again.');
      }

      const room = rooms.get(code);
      if (!room) {
        return fail(ws, 'ROOM_NOT_FOUND', 'No room with that code. It may have closed.');
      }

      const name = sanitizeName(message.name);
      let member = room.members.get(meta.id);

      if (!member) {
        if (!name) return fail(ws, 'NAME_REQUIRED', 'Set a display name first.');
        if (room.members.size >= MAX_ROOM_SIZE) {
          return fail(ws, 'ROOM_FULL', `This room is full (${MAX_ROOM_SIZE} people max).`);
        }

        evictIdentityFromOtherRooms(meta.id, room.code, ws);

        member = {
          id: meta.id,
          name,
          online: true,
          socket: ws,
          joinedAt: Date.now(),
          lastSeen: Date.now(),
        };
        room.members.set(meta.id, member);

        broadcast(room, { t: 'member-joined', member: publicMember(member) }, meta.id);
        console.log(`[voice-mesh] ${name} joined room ${code}`);
      } else {
        if (member.socket && member.socket !== ws) {
          send(member.socket, { t: 'session-replaced' });
          try {
            member.socket.close();
          } catch {
            /* ignore */
          }
        }
        const wasOffline = !member.online;
        member.socket = ws;
        member.online = true;
        member.lastSeen = Date.now();
        if (name) member.name = name;

        // Broadcast even if the member was already online: a second tab (or a
        // stale socket) means peers should drop their old media path and let
        // the returning client negotiate fresh connections.
        broadcast(room, { t: 'member-online', id: member.id }, meta.id);
        if (wasOffline) {
          console.log(`[voice-mesh] ${member.name} reconnected to room ${code}`);
        }
      }

      meta.roomCode = room.code;
      meta.name = member.name;

      send(ws, { t: 'room', room: roomSnapshot(room, meta.id) });
      return;
    }

    case 'leave': {
      const room = meta.roomCode ? rooms.get(meta.roomCode) : null;
      if (room) {
        const member = room.members.get(meta.id);
        if (member && member.socket === ws) removeMember(room, meta.id);
      }
      meta.roomCode = null;
      meta.name = null;
      send(ws, { t: 'left' });
      return;
    }

    case 'signal': {
      const room = meta.roomCode ? rooms.get(meta.roomCode) : null;
      if (!room) return;
      const target = room.members.get(String(message.to ?? ''));
      if (!target || !target.online || !target.socket) return;
      const data = message.data;
      if (!data || typeof data !== 'object') return;
      send(target.socket, { t: 'signal', from: meta.id, data });
      return;
    }

    default:
      return fail(ws, 'UNKNOWN_TYPE', 'Unknown message type.');
  }
}

/* ------------------------------------------------------------------ */
/* Housekeeping                                                        */
/* ------------------------------------------------------------------ */

setInterval(() => {
  const now = Date.now();

  for (const [code, room] of rooms) {
    let anyOnline = false;
    let latestOffline = 0;

    for (const member of room.members.values()) {
      if (member.online) {
        anyOnline = true;
        break;
      }
      latestOffline = Math.max(latestOffline, member.lastSeen);
    }

    if (!anyOnline && now - latestOffline >= ROOM_GRACE_MS) {
      rooms.delete(code);
      console.log(`[voice-mesh] room ${code} expired (everyone disconnected)`);
    }
  }

  for (const [ip, record] of joinAttempts) {
    if (now - record.start > JOIN_RATE_WINDOW_MS * 2) joinAttempts.delete(ip);
  }
}, SWEEP_MS).unref();

setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      /* ignore */
    }
  }
}, 30_000).unref();

function shutdown(signal) {
  console.log(`[voice-mesh] ${signal} received, shutting down`);
  for (const ws of wss.clients) {
    try {
      ws.close(1001, 'Server shutting down');
    } catch {
      /* ignore */
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, BIND, () => {
  const scheme = process.env.TLS_CERT_FILE ? 'https' : 'http';
  console.log(`[voice-mesh] listening on ${scheme}://${BIND}:${PORT}`);
  console.log(`[voice-mesh] public base path ${BASE_PATH}`);
  console.log(
    `[voice-mesh] room grace ${ROOM_GRACE_MS}ms, max room size ${MAX_ROOM_SIZE}`,
  );
});
