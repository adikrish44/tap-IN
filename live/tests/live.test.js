'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { createServer } = require('../server/index.js');

let server, base, admin, listener, code;

async function call(path, { method = 'GET', token, body, raw, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { 'X-Member-Token': token } : {}),
      ...headers,
    },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

before(async () => {
  server = createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const created = await call('/api/rooms', { method: 'POST', body: { name: 'Night Drive', adminName: 'Adi' } });
  assert.equal(created.status, 201);
  admin = created.data; code = created.data.room.code;
  assert.match(code, /^[A-Z0-9]{6}$/);
  const joined = await call(`/api/rooms/${code}/join`, { method: 'POST', body: { name: 'Friend' } });
  assert.equal(joined.status, 201);
  listener = joined.data;
});
after(() => server.close());

test('only admin can share a folder catalog', async () => {
  const tracks = [
    { id: 't1', title: 'Song One', artist: 'A', size: 11, mime: 'audio/mpeg', relPath: 'Song One.mp3' },
    { id: 't2', title: 'Song Two', artist: 'B', size: 11, mime: 'audio/mpeg', relPath: 'Song Two.mp3' },
  ];
  const denied = await call(`/api/rooms/${code}/catalog`,
    { method: 'POST', token: listener.token, body: { folderName: 'Music', tracks } });
  assert.equal(denied.status, 403);
  const ok = await call(`/api/rooms/${code}/catalog`,
    { method: 'POST', token: admin.token, body: { folderName: 'Music', tracks } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.tracks, 2);
});

test('listener cannot control music until admin allows it', async () => {
  const denied = await call(`/api/rooms/${code}/control`,
    { method: 'POST', token: listener.token, body: { action: 'select', trackId: 't1' } });
  assert.equal(denied.status, 403);

  const perm = await call(`/api/rooms/${code}/permissions`,
    { method: 'POST', token: admin.token, body: { listenersCanControl: true } });
  assert.equal(perm.status, 200);

  // Selecting a not-yet-uploaded track puts the room into "loading" and
  // flags it pending so the admin device uploads it.
  const sel = await call(`/api/rooms/${code}/control`,
    { method: 'POST', token: listener.token, body: { action: 'select', trackId: 't1' } });
  assert.equal(sel.status, 200);
  assert.equal(sel.data.pendingTrackId, 't1');
  assert.equal(sel.data.playback.status, 'loading');
});

test('admin upload starts playback; listeners stream with byte ranges', async () => {
  const audio = Buffer.from('FAKE-MP3-DATA-0123456789');
  const denied = await call(`/api/rooms/${code}/tracks/t1/upload`,
    { method: 'POST', token: listener.token, raw: audio, headers: { 'Content-Type': 'audio/mpeg' } });
  assert.equal(denied.status, 403);

  const up = await call(`/api/rooms/${code}/tracks/t1/upload`,
    { method: 'POST', token: admin.token, raw: audio, headers: { 'Content-Type': 'audio/mpeg' } });
  assert.equal(up.status, 200);

  const state = await call(`/api/rooms/${code}/state`, { token: listener.token });
  assert.equal(state.data.playback.status, 'playing');
  assert.equal(state.data.playback.trackId, 't1');
  assert.equal(state.data.catalog.find(t => t.id === 't1').available, true);
  assert.equal(state.data.pendingTrackId, null);

  const ranged = await fetch(`${base}/api/rooms/${code}/tracks/t1/audio?token=${listener.token}`,
    { headers: { Range: 'bytes=5-8' } });
  assert.equal(ranged.status, 206);
  assert.equal(await ranged.text(), 'MP3-');
  assert.equal(ranged.headers.get('content-range'), `bytes 5-8/${audio.length}`);

  const noAuth = await fetch(`${base}/api/rooms/${code}/tracks/t1/audio`);
  assert.equal(noAuth.status, 401);
});

test('embedded album picture is extracted and served to members', async () => {
  // Minimal ID3v2.3 tag with an APIC (front cover) JPEG frame.
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('FAKE-JPEG-COVER'), Buffer.from([0xff, 0xd9])]);
  const apicBody = Buffer.concat([
    Buffer.from([0]), Buffer.from('image/jpeg\0', 'latin1'),
    Buffer.from([3]), Buffer.from('\0', 'latin1'), jpeg,
  ]);
  const frameHead = Buffer.alloc(10);
  frameHead.write('APIC', 0, 'latin1');
  frameHead.writeUInt32BE(apicBody.length, 4);
  const tagBody = Buffer.concat([frameHead, apicBody]);
  const tagHead = Buffer.alloc(10);
  tagHead.write('ID3', 0, 'latin1'); tagHead[3] = 3;
  tagHead[6] = (tagBody.length >> 21) & 0x7f; tagHead[7] = (tagBody.length >> 14) & 0x7f;
  tagHead[8] = (tagBody.length >> 7) & 0x7f; tagHead[9] = tagBody.length & 0x7f;
  const mp3 = Buffer.concat([tagHead, tagBody, Buffer.from('FAKE-AUDIO')]);

  const up = await call(`/api/rooms/${code}/tracks/t2/upload`,
    { method: 'POST', token: admin.token, raw: mp3, headers: { 'Content-Type': 'audio/mpeg' } });
  assert.equal(up.status, 200);
  assert.equal(up.data.hasArt, true);

  const state = await call(`/api/rooms/${code}/state`, { token: listener.token });
  assert.equal(state.data.catalog.find(t => t.id === 't2').hasArt, true);
  assert.equal(state.data.catalog.find(t => t.id === 't1').hasArt, false);

  const art = await fetch(`${base}/api/rooms/${code}/tracks/t2/art?token=${listener.token}`);
  assert.equal(art.status, 200);
  assert.equal(art.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await art.arrayBuffer()), jpeg);

  const noAuth = await fetch(`${base}/api/rooms/${code}/tracks/t2/art`);
  assert.equal(noAuth.status, 401);
  const noArt = await fetch(`${base}/api/rooms/${code}/tracks/t1/art?token=${listener.token}`);
  assert.equal(noArt.status, 404);
});

test('per-member DJ grant works even when room switch is off', async () => {
  await call(`/api/rooms/${code}/permissions`,
    { method: 'POST', token: admin.token, body: { listenersCanControl: false } });
  const denied = await call(`/api/rooms/${code}/control`,
    { method: 'POST', token: listener.token, body: { action: 'pause' } });
  assert.equal(denied.status, 403);

  const grant = await call(`/api/rooms/${code}/members/${listener.memberId}/dj`,
    { method: 'POST', token: admin.token, body: { dj: true } });
  assert.equal(grant.status, 200);

  const paused = await call(`/api/rooms/${code}/control`,
    { method: 'POST', token: listener.token, body: { action: 'pause' } });
  assert.equal(paused.status, 200);
  assert.equal(paused.data.playback.status, 'paused');
});

test('queue, chat and rejoin keep identity', async () => {
  const q = await call(`/api/rooms/${code}/control`,
    { method: 'POST', token: listener.token, body: { action: 'queue', trackId: 't2' } });
  assert.equal(q.status, 200);
  const chat = await call(`/api/rooms/${code}/chat`,
    { method: 'POST', token: listener.token, body: { text: 'this one 🔥' } });
  assert.equal(chat.status, 201);

  const rejoined = await call(`/api/rooms/${code}/join`,
    { method: 'POST', body: { token: admin.token } });
  assert.equal(rejoined.data.role, 'admin');
  assert.equal(rejoined.data.memberId, admin.memberId);
  assert.equal(rejoined.data.room.queue[0], 't2');
  assert.equal(rejoined.data.room.chat.at(-1).text, 'this one 🔥');
});

test('voice signaling is relayed to the addressed member only', async () => {
  const ctrl = new AbortController();
  const events = await fetch(`${base}/api/rooms/${code}/events?token=${listener.token}`,
    { signal: ctrl.signal });
  assert.equal(events.status, 200);
  const reader = events.body.getReader();
  const decoder = new TextDecoder();
  let received = '';
  const reading = (async () => {
    while (!received.includes('voice-offer-123')) {
      const { value, done } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
  })();

  const sent = await call(`/api/rooms/${code}/signal`, {
    method: 'POST', token: admin.token,
    body: { to: listener.memberId, data: { type: 'description', description: { type: 'offer', sdp: 'voice-offer-123' } } },
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.data.delivered, 1);

  // Listeners can signal back too (both sides may speak).
  const back = await call(`/api/rooms/${code}/signal`, {
    method: 'POST', token: listener.token,
    body: { to: admin.memberId, data: { type: 'ice', candidate: { candidate: 'x' } } },
  });
  assert.equal(back.status, 200);

  const invalid = await call(`/api/rooms/${code}/signal`, {
    method: 'POST', token: admin.token, body: { to: 'nobody', data: { type: 'ice' } },
  });
  assert.equal(invalid.status, 400);

  await Promise.race([reading, new Promise((_, rej) =>
    setTimeout(() => rej(new Error('signal not received over SSE')), 3000))]);
  assert.match(received, /event: signal/);
  assert.match(received, new RegExp(`"from":"${admin.memberId}"`));
  ctrl.abort();
});

test('web app shell is served', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /tap-IN/);
});
