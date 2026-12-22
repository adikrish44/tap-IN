'use strict';
/*
 * tap-IN LIVE server — Discord-style shared listening rooms.
 *
 * Model:
 *  - The ADMIN picks a music folder on their own PC or phone. Only the
 *    catalog (names/sizes) is sent here; files stay on the admin device.
 *  - When a track is selected, the admin client uploads just that one file.
 *    It is held temporarily in memory and streamed to room members with
 *    HTTP byte-range support. Nothing is kept after the room closes.
 *  - Listeners can control playback only if the admin allows it (room-wide
 *    switch or per-member "DJ" grant). Enforced here, not just in the UI.
 *
 * No dependencies: Node >= 20 standard library only (HTTP + SSE).
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const WEB_DIR = path.join(__dirname, '..', 'web');
const MAX_TRACK_BYTES = 100 * 1024 * 1024;      // 100 MB per track
// Cached audio per room. Keep well under the host's RAM (Render free = 512 MB).
const MAX_ROOM_MEDIA_BYTES =
  (Number(process.env.MAX_ROOM_MEDIA_MB) || 180) * 1024 * 1024;
const MAX_CATALOG_TRACKS = 5000;
const MAX_CHAT = 200;
const ROOM_IDLE_MS = 12 * 60 * 60 * 1000;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/opus',
  '.flac': 'audio/flac', '.webm': 'audio/webm',
};

const rooms = new Map(); // code -> room

// ---------- Embedded album art ----------
// Extracted on the server from the uploaded file, so admin + listeners all
// see the same cover. Supports MP3 (ID3v2 APIC), FLAC (PICTURE block),
// M4A/MP4 (covr atom) and Ogg/Opus (METADATA_BLOCK_PICTURE).
const MAX_ART_BYTES = 8 * 1024 * 1024;
function imageMime(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (buf.length > 6 && buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (buf.length > 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' &&
      buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf.length > 2 && buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  return null;
}
function artResult(buffer) {
  if (!buffer || !buffer.length || buffer.length > MAX_ART_BYTES) return null;
  const mime = imageMime(buffer);
  return mime ? { buffer: Buffer.from(buffer), mime } : null;
}
function parseFlacPicture(buf) {
  try {
    let o = 0;
    const u32 = () => { const v = buf.readUInt32BE(o); o += 4; return v; };
    u32(); // picture type
    const mimeLen = u32(); o += mimeLen;
    const descLen = u32(); o += descLen;
    o += 16; // width, height, depth, colors
    const dataLen = u32();
    return artResult(buf.subarray(o, o + dataLen));
  } catch { return null; }
}
function artFromId3(buf) {
  if (buf.length < 10 || buf.subarray(0, 3).toString('latin1') !== 'ID3') return null;
  const major = buf[3];
  if (major < 2 || major > 4) return null;
  const tagSize = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) |
    ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
  let o = 10;
  const end = Math.min(buf.length, 10 + tagSize);
  if (major === 3 && (buf[5] & 0x40) && o + 4 <= end) o += 4 + buf.readUInt32BE(o); // extended header
  let fallback = null;
  while (o + 10 <= end) {
    const frameId = buf.subarray(o, o + 4).toString('latin1');
    if (!/^[A-Z0-9]{4}$/.test(frameId)) break;
    const frameSize = major === 4
      ? ((buf[o + 4] & 0x7f) << 21) | ((buf[o + 5] & 0x7f) << 14) |
        ((buf[o + 6] & 0x7f) << 7) | (buf[o + 7] & 0x7f)
      : buf.readUInt32BE(o + 4);
    const frame = buf.subarray(o + 10, Math.min(end, o + 10 + frameSize));
    o += 10 + frameSize;
    if (frameId !== 'APIC' || frame.length < 4) continue;
    const enc = frame[0];
    const mimeEnd = frame.indexOf(0, 1);
    if (mimeEnd < 0 || mimeEnd + 2 > frame.length) continue;
    const picType = frame[mimeEnd + 1];
    let p = mimeEnd + 2;
    if (enc === 1 || enc === 2) { // UTF-16 description, double-null terminated
      while (p + 1 < frame.length && !(frame[p] === 0 && frame[p + 1] === 0)) p += 2;
      p += 2;
    } else {
      const descEnd = frame.indexOf(0, p);
      if (descEnd < 0) continue;
      p = descEnd + 1;
    }
    const art = artResult(frame.subarray(p));
    if (art && picType === 3) return art; // front cover
    if (art && !fallback) fallback = art;
  }
  return fallback;
}
function artFromFlac(buf) {
  if (buf.length < 8 || buf.subarray(0, 4).toString('latin1') !== 'fLaC') return null;
  let o = 4;
  while (o + 4 <= buf.length) {
    const last = buf[o] & 0x80, type = buf[o] & 0x7f;
    const len = (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3];
    const block = buf.subarray(o + 4, Math.min(buf.length, o + 4 + len));
    if (type === 6) { const art = parseFlacPicture(block); if (art) return art; }
    o += 4 + len;
    if (last) break;
  }
  return null;
}
function artFromMp4(buf) {
  const walk = (start, end, depth) => {
    let o = start;
    while (o + 8 <= end && depth < 8) {
      let size = buf.readUInt32BE(o);
      const type = buf.subarray(o + 4, o + 8).toString('latin1');
      let header = 8;
      if (size === 1 && o + 16 <= end) { size = Number(buf.readBigUInt64BE(o + 8)); header = 16; }
      if (size < header || o + size > end + header) break;
      const atomEnd = Math.min(end, o + size);
      if (type === 'covr') {
        // covr > data atom: size, 'data', type flags, locale, image bytes
        let p = o + header;
        while (p + 16 <= atomEnd) {
          const dataSize = buf.readUInt32BE(p);
          if (buf.subarray(p + 4, p + 8).toString('latin1') === 'data' && dataSize >= 16) {
            const art = artResult(buf.subarray(p + 16, Math.min(atomEnd, p + dataSize)));
            if (art) return art;
          }
          if (dataSize < 8) break;
          p += dataSize;
        }
      } else if (['moov', 'udta', 'ilst'].includes(type)) {
        const art = walk(o + header, atomEnd, depth + 1);
        if (art) return art;
      } else if (type === 'meta') {
        const art = walk(o + header + 4, atomEnd, depth + 1); // version/flags
        if (art) return art;
      }
      o += size;
    }
    return null;
  };
  try { return walk(0, buf.length, 0); } catch { return null; }
}
function artFromOgg(buf) {
  const marker = 'METADATA_BLOCK_PICTURE=';
  const idx = buf.indexOf(marker);
  if (idx < 0) return null;
  const b64 = /^[A-Za-z0-9+/=]+/.exec(buf.subarray(idx + marker.length, idx + marker.length + 12 * 1024 * 1024).toString('latin1'));
  if (!b64) return null;
  try { return parseFlacPicture(Buffer.from(b64[0], 'base64')); } catch { return null; }
}
function extractArt(buffer) {
  try {
    return artFromId3(buffer) || artFromFlac(buffer) || artFromMp4(buffer) || artFromOgg(buffer);
  } catch { return null; }
}

const id = (n = 12) => crypto.randomBytes(n).toString('base64url');
const now = () => Date.now();
function roomCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code;
  do { code = Array.from(crypto.randomBytes(6), b => alphabet[b % alphabet.length]).join(''); }
  while (rooms.has(code));
  return code;
}
const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function publicState(room) {
  return {
    code: room.code, name: room.name, createdAt: room.createdAt,
    folderName: room.folderName,
    permissions: room.permissions,
    members: [...room.members.values()].map(m => ({
      id: m.id, name: m.name, role: m.role, online: m.online,
      canControl: m.role === 'admin' || m.dj === true ||
        (m.dj !== false && room.permissions.listenersCanControl),
      dj: m.dj, // true = granted, false = blocked, null = follow room switch
    })),
    catalog: room.catalog.map(t => ({
      ...t, available: room.media.has(t.id),
      hasArt: !!room.media.get(t.id)?.art,
    })),
    folders: room.folders,
    queue: room.queue,
    queueVotes: room.queueVotes,
    recent: room.recent,
    playback: room.playback,
    pendingTrackId: room.pendingTrackId,
    chat: room.chat.slice(-100),
    serverTime: now(),
  };
}

function broadcast(room, event = 'state', data = null) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data ?? publicState(room))}\n\n`;
  for (const res of room.listeners.keys()) { try { res.write(payload); } catch { /* gone */ } }
  room.lastActivity = now();
}

function canControl(room, member) {
  return member.role === 'admin' || member.dj === true ||
    (member.dj !== false && room.permissions.listenersCanControl);
}
function canQueue(room, member) {
  return canControl(room, member) || room.permissions.listenersCanQueue;
}

function currentPosition(room) {
  const p = room.playback;
  if (p.status !== 'playing') return p.positionSec;
  return p.positionSec + (now() - p.updatedAt) / 1000;
}
function setPlayback(room, patch) {
  room.playback = { ...room.playback, ...patch, updatedAt: now() };
}

function startTrack(room, trackId, positionSec = 0) {
  const track = room.catalog.find(t => t.id === trackId);
  if (!track) return false;
  room.queue = room.queue.filter(q => q !== trackId);
  delete room.queueVotes[trackId];
  room.recent = [trackId, ...room.recent.filter(r => r !== trackId)].slice(0, 20);
  if (!room.media.has(trackId)) {
    room.pendingTrackId = trackId;
    setPlayback(room, { trackId, status: 'loading', positionSec: 0,
      durationSec: track.durationSec || 0, skipVotes: [] });
    return true;
  }
  room.pendingTrackId = null;
  setPlayback(room, {
    trackId, status: 'playing', positionSec, skipVotes: [],
    durationSec: track.durationSec || room.playback.durationSec || 0,
  });
  return true;
}

function nextTrack(room, dir = 1, { ended = false } = {}) {
  const p = room.playback;
  if (ended && p.repeat === 'one' && p.trackId) {
    setPlayback(room, { status: 'playing', positionSec: 0, skipVotes: [] });
    return true;
  }
  if (dir > 0 && room.queue.length) {
    // Queue is kept sorted by votes, so the front is the most-voted track.
    if (p.shuffle && room.queue.length > 1) {
      return startTrack(room, room.queue[Math.floor(Math.random() * room.queue.length)], 0);
    }
    return startTrack(room, room.queue[0], 0);
  }
  const order = room.catalog.map(t => t.id);
  if (!order.length) return false;
  if (dir > 0 && p.shuffle && order.length > 1) {
    const pool = order.filter(id => id !== p.trackId);
    return startTrack(room, pool[Math.floor(Math.random() * pool.length)], 0);
  }
  const idx = order.indexOf(p.trackId);
  if (ended && dir > 0 && p.repeat === 'off' && idx === order.length - 1) {
    setPlayback(room, { status: 'paused', positionSec: p.durationSec || 0, skipVotes: [] });
    return true;
  }
  const next = order[(idx + dir + order.length) % order.length];
  return startTrack(room, next, 0);
}
function sortQueueByVotes(room) {
  room.queue.sort((a, b) =>
    (room.queueVotes[b]?.length || 0) - (room.queueVotes[a]?.length || 0));
}

function evictMedia(room) {
  let total = [...room.media.values()].reduce((s, m) => s + m.buffer.length, 0);
  if (total <= MAX_ROOM_MEDIA_BYTES) return;
  const byAge = [...room.media.entries()].sort((a, b) => a[1].at - b[1].at);
  for (const [trackId, m] of byAge) {
    if (total <= MAX_ROOM_MEDIA_BYTES) break;
    if (trackId === room.playback.trackId || trackId === room.pendingTrackId) continue;
    total -= m.buffer.length;
    room.media.delete(trackId);
  }
}

// ---------- HTTP helpers ----------
function send(res, status, body, type = 'application/json') {
  const data = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(status, {
    'Content-Type': type, 'Content-Length': Buffer.byteLength(data),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Member-Token',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Cache-Control': 'no-store',
  });
  res.end(data);
}
const fail = (res, status, error) => send(res, status, { error });

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); }
  catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
}

function auth(req, url, room) {
  const token = req.headers['x-member-token'] || url.searchParams.get('token') || '';
  for (const m of room.members.values()) if (m.token === token) return m;
  return null;
}

// ---------- API ----------
async function api(req, res, url, parts) {
  // parts: ['api', ...]
  if (parts[1] === 'time') return send(res, 200, { serverTime: now() });
  if (parts[1] === 'health') return send(res, 200, { ok: true, rooms: rooms.size });
  if (parts[1] === 'ice' && req.method === 'GET') {
    // Voice ICE servers: STUN always; TURN relay so voice connects on strict
    // mobile networks too. Override with TURN_URLS/TURN_USERNAME/
    // TURN_CREDENTIAL env vars, or DISABLE_PUBLIC_TURN=1 to turn the public
    // relay off. Media stays DTLS-encrypted even through a relay.
    const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
    if (process.env.TURN_URLS) {
      iceServers.push({
        urls: process.env.TURN_URLS.split(',').map(s => s.trim()).filter(Boolean),
        username: process.env.TURN_USERNAME || '',
        credential: process.env.TURN_CREDENTIAL || '',
      });
    } else if (!process.env.DISABLE_PUBLIC_TURN) {
      iceServers.push({
        urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443',
          'turns:openrelay.metered.ca:443?transport=tcp'],
        username: 'openrelayproject', credential: 'openrelayproject',
      });
    }
    return send(res, 200, { iceServers });
  }

  if (parts[1] === 'rooms' && parts.length === 2 && req.method === 'POST') {
    const body = await readJson(req);
    // Reclaim: after a server restart/sleep, the admin recreates the room
    // with the same invite code so existing links keep working.
    const wanted = clean(body.code, 6).toUpperCase();
    if (wanted && !/^[A-Z0-9]{6}$/.test(wanted)) return fail(res, 400, 'invalid room code');
    if (wanted && rooms.has(wanted)) return fail(res, 409, 'room already exists');
    const room = {
      code: wanted || roomCode(), name: clean(body.name, 60) || 'Music Room',
      createdAt: now(), lastActivity: now(), folderName: null, folders: [],
      members: new Map(), catalog: [], queue: [], queueVotes: {}, recent: [], chat: [],
      media: new Map(), listeners: new Map(), pendingTrackId: null, // listeners: res -> member
      permissions: { listenersCanControl: false, listenersCanQueue: true, listenersCanChat: true },
      playback: { trackId: null, status: 'idle', positionSec: 0, durationSec: 0,
        shuffle: false, repeat: 'off', skipVotes: [], updatedAt: now() },
    };
    const admin = {
      id: id(8), token: id(24), name: clean(body.adminName, 40) || 'Admin',
      role: 'admin', dj: null, online: false,
    };
    room.members.set(admin.id, admin);
    rooms.set(room.code, room);
    return send(res, 201, { room: publicState(room), memberId: admin.id, token: admin.token, role: 'admin' });
  }

  if (parts[1] !== 'rooms' || !parts[2]) return fail(res, 404, 'not found');
  if (parts[3] === 'exists' && req.method === 'GET') {
    return send(res, 200, { exists: rooms.has(parts[2].toUpperCase()) });
  }
  const room = rooms.get(parts[2].toUpperCase());
  if (!room) return fail(res, 404, 'room not found — check the invite code');

  if (parts[3] === 'join' && req.method === 'POST') {
    const body = await readJson(req);
    // Rejoin with an existing token (refresh / app restart) keeps identity+role.
    if (body.token) {
      const existing = [...room.members.values()].find(m => m.token === body.token);
      if (existing) {
        return send(res, 200, { room: publicState(room), memberId: existing.id, token: existing.token, role: existing.role });
      }
    }
    const member = {
      id: id(8), token: id(24), name: clean(body.name, 40) || 'Listener',
      role: 'listener', dj: null, online: false,
    };
    room.members.set(member.id, member);
    broadcast(room);
    return send(res, 201, { room: publicState(room), memberId: member.id, token: member.token, role: 'listener' });
  }

  const member = auth(req, url, room);
  if (!member) return fail(res, 401, 'invalid or missing member token');
  const adminOnly = () => member.role === 'admin';

  if (parts[3] === 'state' && req.method === 'GET') return send(res, 200, publicState(room));

  if (parts[3] === 'events' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
      Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*',
      'X-Accel-Buffering': 'no',
    });
    member.online = true;
    room.listeners.set(res, member);
    res.write(`event: state\ndata: ${JSON.stringify(publicState(room))}\n\n`);
    broadcast(room);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* gone */ } }, 25000);
    req.on('close', () => {
      clearInterval(ping);
      room.listeners.delete(res);
      member.online = false;
      broadcast(room);
    });
    return;
  }

  if (parts[3] === 'catalog' && req.method === 'POST') {
    if (!adminOnly()) return fail(res, 403, 'only the admin can share a music folder');
    const body = await readJson(req);
    const tracks = Array.isArray(body.tracks) ? body.tracks.slice(0, MAX_CATALOG_TRACKS) : [];
    const folderName = clean(body.folderName, 120) || 'Music folder';
    const incoming = tracks.map(t => ({
      id: clean(t.id, 200), title: clean(t.title, 200) || 'Untitled',
      artist: clean(t.artist, 120), album: clean(t.album, 160),
      size: Number(t.size) || 0,
      mime: clean(t.mime, 80), durationSec: Number(t.durationSec) || 0,
      relPath: clean(t.relPath, 300), folder: clean(t.folder, 120) || folderName,
    })).filter(t => t.id);
    if (body.mode === 'append' && room.catalog.length) {
      // Multiple folders/playlists: merge, replacing tracks with the same id.
      const byId = new Map(room.catalog.map(t => [t.id, t]));
      for (const t of incoming) byId.set(t.id, t);
      room.catalog = [...byId.values()].slice(0, MAX_CATALOG_TRACKS);
      if (!room.folders.includes(folderName)) room.folders.push(folderName);
    } else {
      room.catalog = incoming;
      room.folders = [folderName];
    }
    room.folderName = room.folders.join(' + ');
    const ids = new Set(room.catalog.map(t => t.id));
    room.queue = room.queue.filter(q => ids.has(q));
    for (const trackId of [...room.media.keys()]) if (!ids.has(trackId)) room.media.delete(trackId);
    if (room.playback.trackId && !ids.has(room.playback.trackId)) {
      setPlayback(room, { trackId: null, status: 'idle', positionSec: 0 });
      room.pendingTrackId = null;
    }
    broadcast(room);
    return send(res, 200, { ok: true, tracks: room.catalog.length });
  }

  if (parts[3] === 'tracks' && parts[5] === 'upload' && req.method === 'POST') {
    if (!adminOnly()) return fail(res, 403, 'only the admin device can upload tracks');
    const trackId = decodeURIComponent(parts[4]);
    const track = room.catalog.find(t => t.id === trackId);
    if (!track) return fail(res, 404, 'track is not in the shared catalog');
    let buffer;
    try { buffer = await readBody(req, MAX_TRACK_BYTES); }
    catch (e) { return fail(res, e.status || 400, 'upload too large (100 MB max per track)'); }
    if (!buffer.length) return fail(res, 400, 'empty upload');
    const art = extractArt(buffer);
    room.media.set(trackId, {
      buffer, at: now(), art,
      mime: req.headers['content-type']?.split(';')[0] || track.mime || 'audio/mpeg',
    });
    evictMedia(room);
    if (room.pendingTrackId === trackId) startTrack(room, trackId, 0);
    broadcast(room);
    return send(res, 200, { ok: true, bytes: buffer.length, hasArt: !!art });
  }

  if (parts[3] === 'tracks' && parts[5] === 'art' && req.method === 'GET') {
    const media = room.media.get(decodeURIComponent(parts[4]));
    if (!media?.art) return fail(res, 404, 'no album picture in this track');
    res.writeHead(200, {
      'Content-Type': media.art.mime, 'Content-Length': media.art.buffer.length,
      'Access-Control-Allow-Origin': '*', 'Cache-Control': 'private, max-age=3600',
    });
    return res.end(media.art.buffer);
  }

  if (parts[3] === 'tracks' && parts[5] === 'audio' && req.method === 'GET') {
    const media = room.media.get(decodeURIComponent(parts[4]));
    if (!media) return fail(res, 404, 'track not uploaded yet — waiting for the admin device');
    const total = media.buffer.length;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    const headers = {
      'Content-Type': media.mime, 'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store',
    };
    if (range && (range[1] || range[2])) {
      let start = range[1] ? parseInt(range[1], 10) : 0;
      let end = range[2] ? parseInt(range[2], 10) : total - 1;
      if (!range[1]) { start = Math.max(0, total - parseInt(range[2], 10)); end = total - 1; }
      if (start > end || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` }); return res.end();
      }
      end = Math.min(end, total - 1);
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': end - start + 1 });
      return res.end(media.buffer.subarray(start, end + 1));
    }
    res.writeHead(200, { ...headers, 'Content-Length': total });
    return res.end(media.buffer);
  }

  if (parts[3] === 'control' && req.method === 'POST') {
    const body = await readJson(req);
    const action = body.action;
    // Track-ended may come from any member, but only when it really ended.
    if (action === 'ended') {
      const p = room.playback;
      const elapsed = currentPosition(room);
      if (body.trackId === p.trackId && p.status === 'playing' &&
          (!p.durationSec || elapsed >= p.durationSec - 3)) {
        nextTrack(room, 1, { ended: true }); broadcast(room);
      }
      return send(res, 200, { ok: true });
    }
    if (action === 'duration') { // any member may report measured duration
      if (body.trackId === room.playback.trackId && Number(body.durationSec) > 0) {
        const t = room.catalog.find(x => x.id === body.trackId);
        if (t && !t.durationSec) t.durationSec = Number(body.durationSec);
        room.playback.durationSec = Number(body.durationSec);
        broadcast(room);
      }
      return send(res, 200, { ok: true });
    }
    if (action === 'vote') { // anyone may vote for a queued track
      if (!room.queue.includes(body.trackId)) return fail(res, 404, 'track is not in the queue');
      const votes = room.queueVotes[body.trackId] ??= [];
      const i = votes.indexOf(member.id);
      if (i >= 0) votes.splice(i, 1); else votes.push(member.id);
      sortQueueByVotes(room);
      broadcast(room);
      return send(res, 200, { ok: true, queue: room.queue, queueVotes: room.queueVotes });
    }
    if (action === 'skipVote') { // anyone may vote to skip the current track
      const p = room.playback;
      if (!p.trackId) return send(res, 200, { ok: true, skipVotes: 0, needed: 1 });
      const votes = p.skipVotes ??= [];
      const i = votes.indexOf(member.id);
      if (i >= 0) votes.splice(i, 1); else votes.push(member.id);
      const onlineListeners = [...room.members.values()]
        .filter(m => m.online && m.role !== 'admin').length;
      const needed = Math.max(1, Math.floor(onlineListeners / 2) + 1);
      let skipped = false;
      if (votes.length >= needed) { nextTrack(room, 1); skipped = true; }
      broadcast(room);
      return send(res, 200, { ok: true, skipped,
        skipVotes: room.playback.skipVotes?.length || 0, needed });
    }
    if (action === 'queue' || action === 'dequeue') {
      if (!canQueue(room, member)) return fail(res, 403, 'the admin has not allowed listeners to change the queue');
    } else if (!canControl(room, member)) {
      return fail(res, 403, 'the admin has not allowed listeners to control music');
    }
    switch (action) {
      case 'select': if (!startTrack(room, body.trackId, 0)) return fail(res, 404, 'track not found'); break;
      case 'play':
        if (body.trackId && body.trackId !== room.playback.trackId) startTrack(room, body.trackId, 0);
        else if (room.playback.trackId) {
          if (room.media.has(room.playback.trackId)) {
            setPlayback(room, { status: 'playing', positionSec: currentPosition(room) });
          } else startTrack(room, room.playback.trackId, 0);
        }
        break;
      case 'pause': setPlayback(room, { status: 'paused', positionSec: currentPosition(room) }); break;
      case 'seek': setPlayback(room, { positionSec: Math.max(0, Number(body.positionSec) || 0) }); break;
      case 'next': nextTrack(room, 1); break;
      case 'prev':
        if (currentPosition(room) > 4) setPlayback(room, { positionSec: 0 });
        else nextTrack(room, -1);
        break;
      case 'queue':
        if (room.catalog.some(t => t.id === body.trackId) && !room.queue.includes(body.trackId)) {
          room.queue.push(body.trackId);
        }
        break;
      case 'dequeue':
        room.queue = room.queue.filter(q => q !== body.trackId);
        delete room.queueVotes[body.trackId];
        break;
      case 'clearQueue': room.queue = []; room.queueVotes = {}; break;
      case 'toggleShuffle':
        setPlayback(room, { shuffle: !room.playback.shuffle });
        break;
      case 'cycleRepeat': {
        const order = ['off', 'all', 'one'];
        const next = order[(order.indexOf(room.playback.repeat) + 1) % order.length];
        setPlayback(room, { repeat: next });
        break;
      }
      default: return fail(res, 400, 'unknown action');
    }
    broadcast(room);
    return send(res, 200, { ok: true, playback: room.playback, pendingTrackId: room.pendingTrackId });
  }

  if (parts[3] === 'permissions' && req.method === 'POST') {
    if (!adminOnly()) return fail(res, 403, 'only the admin can change permissions');
    const body = await readJson(req);
    for (const k of ['listenersCanControl', 'listenersCanQueue', 'listenersCanChat']) {
      if (typeof body[k] === 'boolean') room.permissions[k] = body[k];
    }
    broadcast(room);
    return send(res, 200, { ok: true, permissions: room.permissions });
  }

  if (parts[3] === 'members' && parts[5] === 'dj' && req.method === 'POST') {
    if (!adminOnly()) return fail(res, 403, 'only the admin can grant control');
    const target = room.members.get(parts[4]);
    if (!target) return fail(res, 404, 'member not found');
    const body = await readJson(req);
    target.dj = body.dj === true ? true : body.dj === false ? false : null;
    broadcast(room);
    return send(res, 200, { ok: true });
  }

  if (parts[3] === 'chat' && req.method === 'POST') {
    if (member.role !== 'admin' && !room.permissions.listenersCanChat) {
      return fail(res, 403, 'chat is turned off by the admin');
    }
    const body = await readJson(req);
    const text = clean(body.text, 500);
    if (!text) return fail(res, 400, 'empty message');
    const msg = { id: id(8), memberId: member.id, name: member.name, role: member.role, text, at: now() };
    room.chat.push(msg);
    if (room.chat.length > MAX_CHAT) room.chat = room.chat.slice(-MAX_CHAT);
    broadcast(room, 'chat', msg);
    broadcast(room);
    return send(res, 201, msg);
  }

  if (parts[3] === 'react' && req.method === 'POST') {
    const body = await readJson(req);
    const allowed = ['🔥', '❤️', '😂', '👏', '🎉', '😮', '💃', '🕺'];
    if (!allowed.includes(body.emoji)) return fail(res, 400, 'unknown reaction');
    if (now() - (member.lastReactAt || 0) < 250) return send(res, 200, { ok: true, throttled: true });
    member.lastReactAt = now();
    broadcast(room, 'reaction',
      { memberId: member.id, name: member.name, emoji: body.emoji, at: now() });
    return send(res, 200, { ok: true });
  }

  if (parts[3] === 'members' && parts[5] === 'transfer' && req.method === 'POST') {
    if (!adminOnly()) return fail(res, 403, 'only the admin can transfer admin');
    const target = room.members.get(parts[4]);
    if (!target || target.id === member.id) return fail(res, 404, 'member not found');
    member.role = 'listener'; member.dj = null;
    target.role = 'admin'; target.dj = null;
    broadcast(room);
    return send(res, 200, { ok: true, adminId: target.id });
  }

  if (parts[3] === 'leave' && req.method === 'POST') {
    // Admin leaving passes admin to the longest-present online listener,
    // so the room (and its music) does not die with them.
    let newAdmin = null;
    if (member.role === 'admin') {
      newAdmin = [...room.members.values()]
        .find(m => m.id !== member.id && m.online) ||
        [...room.members.values()].find(m => m.id !== member.id);
      if (newAdmin) { newAdmin.role = 'admin'; newAdmin.dj = null; }
    }
    room.members.delete(member.id);
    if (!room.members.size) rooms.delete(room.code);
    else broadcast(room);
    return send(res, 200, { ok: true, newAdminId: newAdmin?.id || null });
  }

  // WebRTC voice signaling relay: admin and listeners alike may speak.
  // Voice media itself flows peer-to-peer; the server only forwards
  // offer/answer/ICE messages to the addressed member's event stream.
  if (parts[3] === 'signal' && req.method === 'POST') {
    const body = await readJson(req);
    const to = clean(body.to, 100);
    if (!to || to === member.id || !room.members.has(to) ||
        !body.data || typeof body.data !== 'object') {
      return fail(res, 400, 'invalid signal');
    }
    const payload = `event: signal\ndata: ${JSON.stringify({ from: member.id, data: body.data })}\n\n`;
    let delivered = 0;
    for (const [res2, m2] of room.listeners) {
      if (m2.id !== to) continue;
      try { res2.write(payload); delivered++; } catch { /* gone */ }
    }
    return send(res, 200, { ok: true, delivered });
  }

  if (parts[3] === 'close' && req.method === 'POST') {
    if (!adminOnly()) return fail(res, 403, 'only the admin can close the room');
    broadcast(room, 'closed', { code: room.code });
    for (const res2 of room.listeners.keys()) { try { res2.end(); } catch { /* gone */ } }
    rooms.delete(room.code);
    return send(res, 200, { ok: true });
  }

  return fail(res, 404, 'not found');
}

// ---------- Static web app ----------
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(WEB_DIR, rel));
  if (!file.startsWith(WEB_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    const index = path.join(WEB_DIR, 'index.html');
    if (!fs.existsSync(index)) return fail(res, 404, 'not found');
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
    return res.end(fs.readFileSync(index));
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': rel === '/index.html' ? 'no-cache' : 'public, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(fs.readFileSync(file));
}

function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'OPTIONS') return send(res, 204, '');
    try {
      if (url.pathname.startsWith('/api/')) {
        await api(req, res, url, url.pathname.split('/').filter(Boolean));
      } else serveStatic(req, res, url);
    } catch (e) {
      if (!res.headersSent) fail(res, e.status || 500, e.message || 'server error');
    }
  });
}

// Drop idle rooms (and their in-memory audio) after 12h.
setInterval(() => {
  for (const [code, room] of rooms) {
    if (now() - room.lastActivity > ROOM_IDLE_MS) rooms.delete(code);
  }
}, 60 * 60 * 1000).unref();

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  createServer().listen(port, '0.0.0.0', () => {
    console.log(`tap-IN LIVE listening on http://localhost:${port}`);
    console.log('On the same Wi-Fi, listeners can open http://<this-PC-IP>:' + port);
  });
}

module.exports = { createServer, rooms };
