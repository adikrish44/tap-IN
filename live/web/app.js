'use strict';
/* tap-IN LIVE client — same code for PC website, mobile web and Android app. */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const AUDIO_EXT = /\.(mp3|m4a|aac|wav|ogg|opus|flac|webm)$/i;
const MIME_BY_EXT = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav',
  ogg: 'audio/ogg', opus: 'audio/opus', flac: 'audio/flac', webm: 'audio/webm' };

let base = localStorage.getItem('tapin.server') || '';
let session = JSON.parse(localStorage.getItem('tapin.session') || 'null');
let state = null;          // last room state from server
let clockOffset = 0;       // serverTime - localTime
let events = null;
let loadedTrackId = null;  // track currently in <audio>
let soundEnabled = false;
let uploading = new Set();
let localFiles = new Map();   // trackId -> File (web admin)
let nativeUris = new Map();   // trackId -> content URI (Android admin)
let librarySig = '', chatSig = '';
const audio = $('#audio');

const native = () => window.Capacitor?.Plugins?.MusicFolder || null;
const me = () => state?.members.find(m => m.id === session?.memberId);
const isAdmin = () => session?.role === 'admin';
const canControl = () => !!me()?.canControl;
const trackById = id => state?.catalog.find(t => t.id === id);
const artUrl = t => `${base}${roomPath(`/tracks/${encodeURIComponent(t.id)}/art`)}?token=${encodeURIComponent(session.token)}`;
let shownArtTrackId = null;

function toast(msg, ms = 3200) {
  const el = $('#toast'); el.textContent = msg; el.classList.remove('hidden');
  clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.add('hidden'), ms);
}
const fmt = sec => {
  sec = Math.max(0, Math.floor(sec || 0));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
};
const fmtSize = b => b > 1e9 ? (b / 1e9).toFixed(1) + ' GB'
  : b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.round(b / 1e3) + ' KB';
const initials = name => (name || '?').trim().slice(0, 1).toUpperCase();
function hue(str) { let h = 0; for (const c of String(str)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }

async function api(path, opts = {}) {
  const res = await fetch(base + path, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json',
      ...(session?.token ? { 'X-Member-Token': session.token } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
const roomPath = suffix => `/api/rooms/${session.code}${suffix}`;
const control = (action, extra = {}) =>
  api(roomPath('/control'), { method: 'POST', body: { action, ...extra } })
    .catch(e => toast(e.message));

async function syncClock() {
  try {
    const t0 = Date.now();
    const { serverTime } = await api('/api/time');
    clockOffset = serverTime - (t0 + Date.now()) / 2;
  } catch { /* keep old offset */ }
}
const serverNow = () => Date.now() + clockOffset;
function desiredPosition() {
  const p = state?.playback; if (!p) return 0;
  return p.status === 'playing'
    ? p.positionSec + (serverNow() - p.updatedAt) / 1000 : p.positionSec;
}

/* ---------------- Landing ---------------- */
$('#nameInput').value = localStorage.getItem('tapin.name') || '';
$('#serverInput').value = base;
/* Invite link: /?room=CODE — no account or login, opening the link joins. */
const inviteCodeFromLink =
  (new URLSearchParams(location.search).get('room') || '').trim().toUpperCase();
const hasInviteLink = /^[A-Z0-9]{6}$/.test(inviteCodeFromLink);
if (hasInviteLink) {
  $('#joinCodeInput').value = inviteCodeFromLink;
  if (!$('#nameInput').value) $('#nameInput').focus();
}
const inviteLink = code => `${base || location.origin}/?room=${code}`;
$('#saveServerBtn').onclick = async () => {
  base = $('#serverInput').value.trim().replace(/\/$/, '');
  localStorage.setItem('tapin.server', base);
  $('#serverStatus').textContent = 'checking…';
  try { await api('/api/health'); $('#serverStatus').textContent = '✓ server reachable'; }
  catch { $('#serverStatus').textContent = '✗ cannot reach that server'; }
};
function landingError(e) { $('#landingError').textContent = e.message || String(e); }
function myName() {
  const name = $('#nameInput').value.trim();
  if (!name) throw new Error('Enter your name first.');
  localStorage.setItem('tapin.name', name);
  return name;
}
$('#createBtn').onclick = async () => {
  try {
    const data = await api('/api/rooms', { method: 'POST',
      body: { name: $('#roomNameInput').value.trim() || 'Music Room', adminName: myName() } });
    enterRoom(data);
  } catch (e) { landingError(e); }
};
$('#joinBtn').onclick = async () => {
  try {
    const code = $('#joinCodeInput').value.trim().toUpperCase();
    if (code.length !== 6) throw new Error('Invite code is 6 characters.');
    session = null;
    const data = await api(`/api/rooms/${code}/join`, { method: 'POST', body: { name: myName() } });
    enterRoom(data, code);
  } catch (e) { landingError(e); }
};

async function enterRoom(data, code = data.room.code) {
  session = { code, memberId: data.memberId, token: data.token, role: data.role };
  localStorage.setItem('tapin.session', JSON.stringify(session));
  if (!base && location.protocol.startsWith('http'))
    history.replaceState(null, '', `/?room=${code}`);
  $('#landing').classList.add('hidden');
  $('#app').classList.remove('hidden');
  $('#adminPanel').classList.toggle('hidden', !isAdmin());
  await syncClock();
  connectEvents();
  applyState(data.room);
  if (isAdmin()) restoreNativeFolder();
}
function leaveRoom(clear = true) {
  voiceTeardown();
  events?.close(); audio.pause(); audio.removeAttribute('src'); loadedTrackId = null;
  if (clear) {
    session = null; localStorage.removeItem('tapin.session');
    if (!base && location.protocol.startsWith('http'))
      history.replaceState(null, '', location.pathname);
  }
  state = null;
  $('#app').classList.add('hidden');
  $('#landing').classList.remove('hidden');
}
$('#leaveBtn').onclick = () => leaveRoom();
$('#railLeave').onclick = () => leaveRoom();
$('#closeRoomBtn').onclick = async () => {
  if (!confirm('Close this room for everyone?')) return;
  try { await api(roomPath('/close'), { method: 'POST', body: {} }); } catch (e) { toast(e.message); }
  leaveRoom();
};
$('#inviteBtn').onclick = async () => {
  const url = inviteLink(session.code);
  try {
    if (navigator.share) {
      await navigator.share({ title: 'tap-IN LIVE', text: 'Join my room and listen with me 🎵', url });
    } else {
      await navigator.clipboard.writeText(url);
      toast('Invite link copied — send it to your listeners');
    }
  } catch { toast(`Invite link: ${url}`); }
};

/* ---------------- Live state (SSE) ---------------- */
function connectEvents() {
  events?.close();
  events = new EventSource(`${base}${roomPath('/events')}?token=${encodeURIComponent(session.token)}`);
  events.addEventListener('state', e => {
    $('#syncStatus').textContent = '● live'; $('#syncStatus').classList.add('ok');
    applyState(JSON.parse(e.data));
  });
  events.addEventListener('signal', e => onVoiceSignal(JSON.parse(e.data)));
  events.addEventListener('closed', () => { toast('The admin closed the room'); leaveRoom(); });
  events.onerror = () => {
    $('#syncStatus').textContent = 'reconnecting…'; $('#syncStatus').classList.remove('ok');
  };
}

function applyState(next) {
  state = next;
  renderHead(); renderMembers(); renderLibrary(); renderQueue(); renderChat();
  renderPlayer(); syncAudio(); voiceSyncMembers();
  if (isAdmin()) { maybeUploadPending(); maybePrefetchNext(); }
}

/* ---------------- Rendering ---------------- */
function renderHead() {
  $('#roomName').textContent = state.name;
  $('#inviteCode').textContent = state.code;
  $('#railRoom').textContent = initials(state.name);
  const m = me();
  $('#meName').textContent = m?.name || '—';
  $('#meAvatar').textContent = initials(m?.name);
  $('#meRole').textContent = isAdmin() ? '👑 Admin — sharing music'
    : canControl() ? '🎛 Listener — can control' : '🎧 Listener';
  $('#libCount').textContent = state.catalog.length || '';
  $('#queueCount').textContent = state.queue.length || '';
  if (isAdmin()) {
    $('#permControl').checked = state.permissions.listenersCanControl;
    $('#permQueue').checked = state.permissions.listenersCanQueue;
    $('#permChat').checked = state.permissions.listenersCanChat;
    if (state.folderName && !localFiles.size && !nativeUris.size) {
      $('#folderInfo').innerHTML =
        `Shared folder: <b>${esc(state.folderName)}</b> (${state.catalog.length} tracks).<br>` +
        `⚠ This device no longer has the files loaded — tap “Share music folder” and pick it again so tracks can play.`;
    } else if (state.folderName) {
      $('#folderInfo').innerHTML =
        `Sharing <b>${esc(state.folderName)}</b> — ${state.catalog.length} tracks. ` +
        `Files stay on this device; only the playing track is sent.`;
    }
  }
}

function memberHtml(m) {
  const role = m.role === 'admin' ? '👑 Admin'
    : m.canControl ? '🎛 Can control' : '🎧 Listener';
  const djBtn = isAdmin() && m.role !== 'admin'
    ? `<button class="dj-btn ${m.dj === true ? 'on' : ''}" data-dj="${m.id}"
         title="Allow this listener to control music">${m.dj === true ? 'DJ ✓' : 'Allow DJ'}</button>` : '';
  return `<div class="member ${m.online ? '' : 'offline'}" data-member-id="${esc(m.id)}">
    <div class="avatar" style="background:hsl(${hue(m.name)} 55% 45%)">${esc(initials(m.name))}
      <span class="dot ${m.online ? 'on' : ''}"></span></div>
    <div class="member-meta"><b>${esc(m.name)}${m.id === session.memberId ? ' (you)' : ''}</b>
      <span>${role}${m.online ? '' : ' · offline'}</span></div>${djBtn}</div>`;
}
function renderMembers() {
  const sorted = [...state.members].sort((a, b) =>
    (a.role === b.role ? 0 : a.role === 'admin' ? -1 : 1) || a.name.localeCompare(b.name));
  $('#membersHead').textContent = `Members — ${state.members.filter(m => m.online).length} online`;
  $('#memberList').innerHTML = sorted.map(memberHtml).join('');
  $('#memberListMobile').innerHTML = sorted.map(memberHtml).join('');
  $('#stageMembers').innerHTML = sorted.map(m =>
    `<div class="stage-member ${m.online ? '' : 'offline'}" data-member-id="${esc(m.id)}">
       <div class="avatar" style="background:hsl(${hue(m.name)} 55% 45%)">${esc(initials(m.name))}</div>
       ${m.role === 'admin' ? '<span class="crown">👑</span>' : ''}${esc(m.name)}</div>`).join('');
  $$('[data-dj]').forEach(btn => btn.onclick = async () => {
    const target = state.members.find(m => m.id === btn.dataset.dj);
    try {
      await api(roomPath(`/members/${target.id}/dj`),
        { method: 'POST', body: { dj: target.dj === true ? null : true } });
    } catch (e) { toast(e.message); }
  });
}

function trackRow(t, opts = {}) {
  const current = state.playback.trackId === t.id;
  const sub = [t.artist, t.relPath && t.relPath !== t.title ? t.relPath : '',
    t.size ? fmtSize(t.size) : '', t.available ? 'ready' : ''].filter(Boolean).join(' · ');
  return `<div class="track ${current ? 'current' : ''}" data-track="${esc(t.id)}">
    <div class="track-art" style="background:linear-gradient(140deg,hsl(${hue(t.title)} 60% 45%),hsl(${(hue(t.title) + 70) % 360} 60% 40%))">${t.hasArt
      ? `<img class="cover" src="${esc(artUrl(t))}" alt="" loading="lazy">`
      : esc(initials(t.title))}</div>
    <div class="track-meta"><b>${esc(t.title)}</b><span>${esc(sub)}</span></div>
    ${current ? `<span class="now">${state.playback.status === 'playing' ? '▶ playing' : state.playback.status}</span>` : ''}
    ${opts.queue
      ? `<button class="tbtn" data-dequeue="${esc(t.id)}" title="Remove from queue">✕</button>`
      : `<button class="tbtn" data-queue="${esc(t.id)}" title="Add to queue">＋</button>`}
  </div>`;
}
function bindTrackRows(container) {
  container.querySelectorAll('[data-track]').forEach(row => {
    row.onclick = e => {
      if (e.target.closest('[data-queue],[data-dequeue]')) return;
      if (!canControl()) return toast('🔒 Only the admin can pick tracks — ask them to allow listener control');
      control('select', { trackId: row.dataset.track });
    };
  });
  container.querySelectorAll('[data-queue]').forEach(btn => btn.onclick = () => {
    control('queue', { trackId: btn.dataset.queue }); toast('Added to queue');
  });
  container.querySelectorAll('[data-dequeue]').forEach(btn => btn.onclick = () =>
    control('dequeue', { trackId: btn.dataset.dequeue }));
}
function renderLibrary() {
  const q = $('#searchInput').value.trim().toLowerCase();
  const sig = state.catalog.map(t => t.id + (t.available ? '1' : '0') + (t.hasArt ? 'a' : '')).join() +
    state.playback.trackId + state.playback.status + q;
  $('#libraryHint').textContent = state.catalog.length
    ? `${state.catalog.length} tracks from ${state.folderName || 'admin folder'}`
    : '';
  if (sig === librarySig) return;
  librarySig = sig;
  const list = state.catalog.filter(t =>
    !q || (t.title + ' ' + t.artist + ' ' + t.relPath).toLowerCase().includes(q));
  $('#trackList').innerHTML = list.length ? list.map(t => trackRow(t)).join('')
    : `<div class="empty">${state.catalog.length ? 'No tracks match your search.'
        : '🎵 No music shared yet.<br>' + (isAdmin()
          ? 'Tap <b>📁 Share music folder</b> in the sidebar and pick the folder on this device where your music lives.'
          : 'Waiting for the admin to share their music folder…')}</div>`;
  bindTrackRows($('#trackList'));
}
$('#searchInput').oninput = () => { librarySig = ''; renderLibrary(); };

function renderQueue() {
  const tracks = state.queue.map(trackById).filter(Boolean);
  $('#queueList').innerHTML = tracks.length ? tracks.map(t => trackRow(t, { queue: true })).join('')
    : '<div class="empty">Queue is empty.<br>Add tracks from the library with ＋.</div>';
  bindTrackRows($('#queueList'));
  $('#miniQueue').innerHTML = tracks.slice(0, 8)
    .map((t, i) => `<div>${i + 1}. ${esc(t.title)}</div>`).join('') || '<div>—</div>';
}
$('#clearQueueBtn').onclick = () => control('clearQueue');

function renderChat() {
  const sig = state.chat.length + (state.chat.at(-1)?.id || '');
  if (sig === chatSig) return;
  chatSig = sig;
  const list = $('#chatList');
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 160;
  list.innerHTML = state.chat.length ? state.chat.map(m => `
    <div class="msg">
      <div class="avatar" style="background:hsl(${hue(m.name)} 55% 45%)">${esc(initials(m.name))}</div>
      <div class="msg-body">
        <div class="msg-head"><b>${m.role === 'admin' ? '<span class="crown">👑</span> ' : ''}${esc(m.name)}</b>
        <time>${new Date(m.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time></div>
        <div class="msg-text">${esc(m.text)}</div>
      </div>
    </div>`).join('')
    : '<div class="empty">No messages yet. Say hi 👋</div>';
  if (nearBottom) list.scrollTop = list.scrollHeight;
  $('#chatInput').disabled = !isAdmin() && !state.permissions.listenersCanChat;
  $('#chatInput').placeholder = $('#chatInput').disabled
    ? 'Chat is turned off by the admin' : 'Message #chat';
}
$('#chatForm').onsubmit = async e => {
  e.preventDefault();
  const text = $('#chatInput').value.trim(); if (!text) return;
  $('#chatInput').value = '';
  try { await api(roomPath('/chat'), { method: 'POST', body: { text } }); }
  catch (err) { toast(err.message); }
};

function renderPlayer() {
  const p = state.playback, t = trackById(p.trackId);
  const title = t?.title || 'Nothing playing';
  $('#playerTitle').textContent = title;
  $('#stageTitle').textContent = t ? title : 'Nothing playing yet';
  const artKey = t?.hasArt ? t.id : null;
  if (artKey !== shownArtTrackId) {
    shownArtTrackId = artKey;
    const img = $('#stageArtImg');
    if (artKey) {
      img.src = artUrl(t); img.classList.remove('hidden');
      $('#stageArtLetter').classList.add('hidden');
      $('#playerArt').innerHTML = `<img class="cover" src="${esc(artUrl(t))}" alt="">`;
    } else {
      img.removeAttribute('src'); img.classList.add('hidden');
      $('#stageArtLetter').classList.remove('hidden');
      $('#playerArt').textContent = initials(title === 'Nothing playing' ? '♪' : title);
    }
    if ('mediaSession' in navigator && t) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title, artist: t.artist || '', album: state.folderName || 'tap-IN LIVE',
        artwork: artKey ? [{ src: artUrl(t), sizes: '512x512' }] : [],
      });
    }
  }
  if (!artKey) {
    $('#playerArt').textContent = initials(title === 'Nothing playing' ? '♪' : title);
    $('#stageArtLetter').textContent = t ? initials(title) : '♪';
  }
  $('#stageArt').style.background = t && !artKey
    ? `linear-gradient(140deg,hsl(${hue(title)} 65% 45%),hsl(${(hue(title) + 80) % 360} 65% 38%))` : '';
  document.querySelector('.stage').classList.toggle('playing', p.status === 'playing');
  $('#playerSub').textContent = p.status === 'loading'
    ? '⏳ waiting for admin device to send this track…'
    : t ? `${t.artist || state.folderName || 'tap-IN LIVE'} · ${p.status}` : 'tap-IN LIVE';
  $('#stageSub').textContent = p.status === 'loading'
    ? '⏳ Loading from the admin’s device…'
    : t ? `${t.artist || ''} ${state.folderName ? '· from ' + state.folderName : ''}`
    : isAdmin() ? 'Share a music folder, then pick a track from the library.'
    : 'Waiting for the admin to start the music…';
  $('#playBtn').textContent = p.status === 'playing' ? '⏸' : '▶';
  const locked = !canControl();
  for (const b of ['#playBtn', '#nextBtn', '#prevBtn', '#seekBar']) $(b).disabled = locked;
  $('#controlLock').classList.toggle('hidden', !locked);
  document.title = t && p.status === 'playing' ? `▶ ${title} · tap-IN LIVE` : 'tap-IN LIVE';
}

/* ---------------- Audio sync ---------------- */
function syncAudio() {
  const p = state.playback, t = trackById(p.trackId);
  if (!t || !t.available) {
    if (p.status !== 'playing') audio.pause();
    if (!t) loadedTrackId = null;
    return;
  }
  if (loadedTrackId !== t.id) {
    loadedTrackId = t.id;
    audio.src = `${base}${roomPath(`/tracks/${encodeURIComponent(t.id)}/audio`)}?token=${encodeURIComponent(session.token)}`;
    audio.load();
  }
  const want = desiredPosition();
  if (audio.readyState >= 1 && Math.abs(audio.currentTime - want) > 2) {
    try { audio.currentTime = want; } catch { /* not seekable yet */ }
  }
  if (p.status === 'playing' && audio.paused) {
    audio.play().then(() => { soundEnabled = true; $('#enableSoundBtn').classList.add('hidden'); })
      .catch(() => $('#enableSoundBtn').classList.remove('hidden'));
  } else if (p.status !== 'playing' && !audio.paused) audio.pause();
}
$('#enableSoundBtn').onclick = () => {
  soundEnabled = true;
  audio.play().catch(() => {});
  $('#enableSoundBtn').classList.add('hidden');
  if (state) syncAudio();
};
audio.addEventListener('loadedmetadata', () => {
  const want = desiredPosition();
  if (Math.abs(audio.currentTime - want) > 1) { try { audio.currentTime = want; } catch {} }
  if (state?.playback.trackId && audio.duration && isFinite(audio.duration)) {
    control('duration', { trackId: state.playback.trackId, durationSec: Math.round(audio.duration) });
  }
  if (state?.playback.status === 'playing') audio.play().catch(() =>
    $('#enableSoundBtn').classList.remove('hidden'));
});
audio.addEventListener('ended', () => {
  if (state?.playback.trackId) control('ended', { trackId: state.playback.trackId });
});
// Drift correction
setInterval(() => {
  if (!state || audio.paused || !loadedTrackId) return;
  const want = desiredPosition();
  if (Math.abs(audio.currentTime - want) > 2.5) { try { audio.currentTime = want; } catch {} }
}, 5000);
// Progress UI
setInterval(() => {
  if (!state) return;
  const dur = audio.duration && isFinite(audio.duration)
    ? audio.duration : state.playback.durationSec || 0;
  const pos = loadedTrackId ? audio.currentTime : desiredPosition();
  $('#timeNow').textContent = fmt(pos);
  $('#timeTotal').textContent = fmt(dur);
  if (document.activeElement !== $('#seekBar')) {
    $('#seekBar').value = dur ? Math.round(pos / dur * 1000) : 0;
  }
}, 500);

$('#playBtn').onclick = () => {
  soundEnabled = true;
  control(state.playback.status === 'playing' ? 'pause' : 'play');
};
$('#nextBtn').onclick = () => control('next');
$('#prevBtn').onclick = () => control('prev');
$('#seekBar').onchange = e => {
  const dur = audio.duration || state.playback.durationSec || 0;
  if (dur) control('seek', { positionSec: e.target.value / 1000 * dur });
};
$('#volumeBar').oninput = e => { audio.volume = e.target.value / 100; };
audio.volume = 0.9;

/* ---------------- Admin: share a folder ---------------- */
function parseName(filename) {
  const cleanName = filename.replace(AUDIO_EXT, '').replace(/[_]+/g, ' ').trim();
  const dash = cleanName.split(/\s+-\s+/);
  if (dash.length >= 2) return { artist: dash[0].trim(), title: dash.slice(1).join(' - ').trim() };
  return { artist: '', title: cleanName };
}
function trackIdFor(key) { // stable id from path+size so re-sharing keeps queue/media
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677);
  }
  return 't' + (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
}

async function publishCatalog(folderName, entries) {
  // entries: [{id, name, size, mime, relPath}]
  const tracks = entries.map(e => ({ ...parseName(e.name), id: e.id, size: e.size,
    mime: e.mime || MIME_BY_EXT[e.name.split('.').pop().toLowerCase()] || 'audio/mpeg',
    relPath: e.relPath || e.name }))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
  await api(roomPath('/catalog'), { method: 'POST', body: { folderName, tracks } });
  toast(`📁 Sharing “${folderName}” — ${tracks.length} tracks`);
  switchView('library');
}

async function pickFolderWeb() {
  if (window.showDirectoryPicker) {
    const dir = await window.showDirectoryPicker();
    const entries = []; localFiles.clear();
    async function walk(handle, prefix) {
      for await (const entry of handle.values()) {
        if (entry.kind === 'directory') await walk(entry, prefix + entry.name + '/');
        else if (AUDIO_EXT.test(entry.name)) {
          const file = await entry.getFile();
          const relPath = prefix + entry.name;
          const id = trackIdFor(relPath + ':' + file.size);
          localFiles.set(id, file);
          entries.push({ id, name: entry.name, size: file.size, mime: file.type, relPath });
        }
      }
    }
    $('#folderInfo').textContent = 'Scanning folder…';
    await walk(dir, '');
    if (!entries.length) return toast('No audio files found in that folder');
    return publishCatalog(dir.name, entries);
  }
  $('#folderFallback').click(); // webkitdirectory fallback (incl. Android Chrome)
}
$('#folderFallback').onchange = async e => {
  const files = [...e.target.files].filter(f => AUDIO_EXT.test(f.name));
  if (!files.length) { $('#filesFallback').click(); return; }
  localFiles.clear();
  const entries = files.map(f => {
    const relPath = f.webkitRelativePath || f.name;
    const id = trackIdFor(relPath + ':' + f.size);
    localFiles.set(id, f);
    return { id, name: f.name, size: f.size, mime: f.type, relPath };
  });
  const folderName = (files[0].webkitRelativePath || 'Music').split('/')[0];
  publishCatalog(folderName, entries).catch(err => toast(err.message));
};
$('#filesFallback').onchange = async e => {
  const files = [...e.target.files].filter(f => AUDIO_EXT.test(f.name));
  if (!files.length) return toast('No audio files selected');
  localFiles.clear();
  const entries = files.map(f => {
    const id = trackIdFor(f.name + ':' + f.size);
    localFiles.set(id, f);
    return { id, name: f.name, size: f.size, mime: f.type, relPath: f.name };
  });
  publishCatalog('Selected music', entries).catch(err => toast(err.message));
};

async function pickFolderNative() {
  const result = await native().pickFolder();
  await adoptNativeFolder(result);
}
async function adoptNativeFolder(result) {
  if (!result?.tracks?.length) return toast('No audio files found in that folder');
  nativeUris.clear();
  const entries = result.tracks.map(t => {
    const id = trackIdFor(t.uri + ':' + t.size);
    nativeUris.set(id, t.uri);
    return { id, name: t.name, size: t.size, mime: t.mime, relPath: t.relPath || t.name };
  });
  await publishCatalog(result.folderName || 'Music folder', entries);
}
async function restoreNativeFolder() {
  if (!native()?.getSavedFolder) return;
  try {
    const result = await native().getSavedFolder();
    if (result?.tracks?.length && !state?.catalog.length) await adoptNativeFolder(result);
    else if (result?.tracks?.length) { // re-link URIs without republishing
      nativeUris.clear();
      for (const t of result.tracks) nativeUris.set(trackIdFor(t.uri + ':' + t.size), t.uri);
    }
  } catch { /* no saved folder yet */ }
}
$('#pickFolderBtn').onclick = async () => {
  try { native() ? await pickFolderNative() : await pickFolderWeb(); }
  catch (e) { if (e.name !== 'AbortError') toast(e.message || 'Could not open folder picker'); }
};

/* Admin uploads the selected track on demand; listeners stream it from server. */
async function uploadTrack(trackId) {
  if (uploading.has(trackId)) return;
  const track = trackById(trackId); if (!track) return;
  uploading.add(trackId);
  $('#uploadInfo').textContent = `⬆ Sending “${track.title}” to the room…`;
  try {
    const url = `${base}${roomPath(`/tracks/${encodeURIComponent(trackId)}/upload`)}`;
    if (nativeUris.has(trackId)) {
      await native().uploadTrack({ uri: nativeUris.get(trackId), url, token: session.token });
    } else if (localFiles.has(trackId)) {
      const file = localFiles.get(trackId);
      await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', url);
        xhr.setRequestHeader('X-Member-Token', session.token);
        xhr.setRequestHeader('Content-Type', file.type || track.mime || 'audio/mpeg');
        xhr.upload.onprogress = e => {
          if (e.lengthComputable) $('#uploadInfo').textContent =
            `⬆ Sending “${track.title}” — ${Math.round(e.loaded / e.total * 100)}%`;
        };
        xhr.onload = () => xhr.status < 300 ? resolve()
          : reject(new Error(JSON.parse(xhr.responseText || '{}').error || 'Upload failed'));
        xhr.onerror = () => reject(new Error('Upload failed — check connection'));
        xhr.send(file);
      });
    } else {
      $('#uploadInfo').textContent =
        '⚠ Pick the music folder again on this device so this track can be sent.';
      return;
    }
    $('#uploadInfo').textContent = '';
  } catch (e) {
    $('#uploadInfo').textContent = '⚠ ' + e.message;
    toast(e.message);
  } finally { uploading.delete(trackId); }
}
function maybeUploadPending() {
  const id = state.pendingTrackId;
  if (id && !trackById(id)?.available) uploadTrack(id);
}
function maybePrefetchNext() {
  // Quietly pre-send the next queued track so “next” starts instantly.
  const nextId = state.queue.find(q => q !== state.playback.trackId);
  const next = nextId && trackById(nextId);
  if (next && !next.available && !state.pendingTrackId) uploadTrack(nextId);
}

/* ---------------- Admin permissions ---------------- */
for (const [el, key] of [['#permControl', 'listenersCanControl'],
                         ['#permQueue', 'listenersCanQueue'],
                         ['#permChat', 'listenersCanChat']]) {
  $(el).onchange = async e => {
    try {
      await api(roomPath('/permissions'), { method: 'POST', body: { [key]: e.target.checked } });
      if (key === 'listenersCanControl') toast(e.target.checked
        ? '🎛 Listeners can now control the music' : '🔒 Only you control the music now');
    } catch (err) { toast(err.message); e.target.checked = !e.target.checked; }
  };
}

/* ---------------- Voice chat (admin + listeners) ----------------
 * Two ways to speak, for everyone in the room:
 *  1. Tap to mute/unmute — mic stays live until tapped again.
 *  2. Hold to speak — mic is live only while the button is held.
 * Media flows peer-to-peer (WebRTC mesh); the server only relays signaling. */
const voice = { stream: null, peers: new Map(), toggleOn: false, holding: false,
  ctx: null, localAnalyser: null, levelTimer: null, ducked: false };
const micTrack = () => voice.stream?.getAudioTracks()[0] || null;

function setVoiceUI() {
  $$('.voice-toggle').forEach(b => {
    b.classList.toggle('on', voice.toggleOn);
    b.textContent = voice.toggleOn ? '🎙 Mic on — tap to mute' : '🎙 Tap to unmute';
  });
  $$('.voice-hold').forEach(b => {
    b.classList.toggle('active', voice.holding);
    b.textContent = voice.holding ? '🎙 Speaking… release to mute' : '✋ Hold to speak';
  });
  $$('.voice-status').forEach(el => {
    el.textContent = voice.toggleOn ? '🔴 Mic is live — everyone in the room can hear you.'
      : voice.holding ? '🎙 Speaking while you hold the button…'
      : 'Mic is off. Tap to talk hands-free, or hold the button and speak.';
  });
}
async function ensureMic() {
  if (voice.stream) return true;
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('🎙 Mic needs a secure (https) page in a modern browser');
    return false;
  }
  try {
    voice.stream = await navigator.mediaDevices.getUserMedia({ audio: {
      echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch {
    toast('🎙 Mic permission denied — allow the microphone to speak');
    return false;
  }
  micTrack().enabled = false;
  voice.localAnalyser = makeAnalyser(voice.stream);
  for (const peer of voice.peers.values()) addMicToPeer(peer);
  return true;
}
function addMicToPeer(peer) {
  if (!voice.stream || peer.sender) return;
  peer.sender = peer.pc.addTrack(micTrack(), voice.stream);
}
const sendSignal = (to, data) =>
  api(roomPath('/signal'), { method: 'POST', body: { to, data } }).catch(() => {});

function ensurePeer(memberId) {
  if (voice.peers.has(memberId)) return voice.peers.get(memberId);
  const pc = new RTCPeerConnection({
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
  const peer = { pc, polite: session.memberId < memberId, makingOffer: false,
    ignoreOffer: false, sender: null, audioEl: null, analyser: null };
  voice.peers.set(memberId, peer);
  pc.onicecandidate = e => {
    if (e.candidate) sendSignal(memberId, { type: 'ice', candidate: e.candidate });
  };
  pc.onnegotiationneeded = async () => {
    try {
      peer.makingOffer = true;
      await pc.setLocalDescription();
      sendSignal(memberId, { type: 'description', description: pc.localDescription });
    } catch { /* renegotiate on next change */ }
    finally { peer.makingOffer = false; }
  };
  pc.ontrack = e => {
    const stream = e.streams[0] || new MediaStream([e.track]);
    if (!peer.audioEl) {
      peer.audioEl = document.createElement('audio');
      peer.audioEl.autoplay = true; peer.audioEl.playsInline = true;
      document.body.append(peer.audioEl);
    }
    peer.audioEl.srcObject = stream;
    peer.audioEl.play().catch(() => {});
    peer.analyser = makeAnalyser(stream);
  };
  if (voice.stream) addMicToPeer(peer);
  return peer;
}
function closePeer(memberId) {
  const peer = voice.peers.get(memberId);
  if (!peer) return;
  peer.pc.close(); peer.audioEl?.remove();
  voice.peers.delete(memberId);
}
function voiceSyncMembers() {
  if (!session || !state || typeof RTCPeerConnection === 'undefined') return;
  const ids = new Set(state.members.map(m => m.id));
  for (const m of state.members) if (m.id !== session.memberId) ensurePeer(m.id);
  for (const id of [...voice.peers.keys()]) if (!ids.has(id)) closePeer(id);
}
async function onVoiceSignal({ from, data }) {
  if (!session || from === session.memberId) return;
  const peer = ensurePeer(from), pc = peer.pc;
  try {
    if (data.type === 'description') {
      const collision = data.description.type === 'offer' &&
        (peer.makingOffer || pc.signalingState !== 'stable');
      peer.ignoreOffer = !peer.polite && collision;
      if (peer.ignoreOffer) return;
      await pc.setRemoteDescription(data.description);
      if (data.description.type === 'offer') {
        await pc.setLocalDescription();
        sendSignal(from, { type: 'description', description: pc.localDescription });
      }
    } else if (data.type === 'ice') {
      try { await pc.addIceCandidate(data.candidate); }
      catch (e) { if (!peer.ignoreOffer) throw e; }
    }
  } catch (e) { console.warn('voice signal', e); }
}
function voiceTeardown() {
  voice.stream?.getTracks().forEach(t => t.stop());
  voice.stream = null; voice.toggleOn = false; voice.holding = false;
  voice.localAnalyser = null;
  for (const id of [...voice.peers.keys()]) closePeer(id);
  if (voice.levelTimer) { clearInterval(voice.levelTimer); voice.levelTimer = null; }
  setVoiceUI();
}

/* Speaking indicators + duck the music while anyone talks */
function makeAnalyser(stream) {
  try {
    voice.ctx ??= new (window.AudioContext || window.webkitAudioContext)();
    voice.ctx.resume().catch(() => {});
    const analyser = voice.ctx.createAnalyser();
    analyser.fftSize = 512;
    voice.ctx.createMediaStreamSource(stream).connect(analyser);
    if (!voice.levelTimer) voice.levelTimer = setInterval(updateSpeaking, 160);
    return analyser;
  } catch { return null; }
}
function levelOf(analyser) {
  if (!analyser) return 0;
  const buf = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(buf);
  let sum = 0;
  for (const v of buf) sum += ((v - 128) / 128) ** 2;
  return Math.sqrt(sum / buf.length);
}
function updateSpeaking() {
  if (!session) return;
  let anyone = false;
  const mark = (memberId, speaking) => {
    if (speaking) anyone = true;
    $$(`[data-member-id="${memberId}"]`).forEach(el =>
      el.classList.toggle('speaking', speaking));
  };
  mark(session.memberId, !!micTrack()?.enabled && levelOf(voice.localAnalyser) > 0.02);
  for (const [id, peer] of voice.peers) mark(id, levelOf(peer.analyser) > 0.02);
  if (anyone !== voice.ducked) {
    voice.ducked = anyone;
    const sliderVol = ($('#volumeBar')?.value ?? 90) / 100;
    audio.volume = anyone ? Math.min(sliderVol, 0.22) : sliderVol;
  }
}

$$('.voice-toggle').forEach(btn => btn.onclick = async () => {
  if (voice.toggleOn) {
    voice.toggleOn = false;
    if (!voice.holding && micTrack()) micTrack().enabled = false;
  } else {
    if (!await ensureMic()) return;
    voice.toggleOn = true;
    micTrack().enabled = true;
    voiceSyncMembers();
  }
  setVoiceUI();
});
$$('.voice-hold').forEach(btn => {
  let down = false;
  btn.addEventListener('pointerdown', async e => {
    e.preventDefault(); down = true;
    if (voice.holding) return;
    if (!await ensureMic() || !down) return; // released while asking permission
    voice.holding = true;
    micTrack().enabled = true;
    voiceSyncMembers();
    setVoiceUI();
  });
  const stop = () => {
    down = false;
    if (!voice.holding) return;
    voice.holding = false;
    if (!voice.toggleOn && micTrack()) micTrack().enabled = false;
    setVoiceUI();
  };
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel'])
    btn.addEventListener(ev, stop);
  btn.addEventListener('contextmenu', e => e.preventDefault());
});
setVoiceUI();

/* ---------------- View switching ---------------- */
const VIEW_TITLES = { stage: '🔊 music-stage', library: '# library', queue: '# queue',
  chat: '# chat', members: '# members' };
function switchView(view) {
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  $$('.channel').forEach(c => c.classList.toggle('active', c.dataset.view === view));
  $$('.mobile-nav button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  $('#viewTitle').textContent = VIEW_TITLES[view];
  $('.sidebar').classList.remove('open');
  if (view === 'chat') { const l = $('#chatList'); l.scrollTop = l.scrollHeight; }
}
$$('.channel, .mobile-nav button').forEach(b => b.onclick = () => switchView(b.dataset.view));
$('#menuBtn').onclick = () => $('.sidebar').classList.toggle('open');

/* ---------------- Resume session / invite link ---------------- */
(async () => {
  if (hasInviteLink && session?.code !== inviteCodeFromLink) {
    if (localStorage.getItem('tapin.name')) { $('#joinBtn').click(); return; }
    $('#landingError').textContent =
      `You're invited to room ${inviteCodeFromLink} — just enter your name and tap Join. No account, no login.`;
    return;
  }
  if (!session) return;
  try {
    const data = await api(`/api/rooms/${session.code}/join`,
      { method: 'POST', body: { token: session.token, name: localStorage.getItem('tapin.name') || '' } });
    enterRoom(data, session.code);
  } catch { leaveRoom(); }
})();
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
