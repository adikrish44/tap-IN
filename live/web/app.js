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
let audio = $('#audio');            // swapped with audioNext during crossfade
let audioNext = new Audio();        // preloaded next track for crossfade
audioNext.preload = 'auto';
let crossfadeTrackId = null;
let publishedFolders = [];          // [{folderName, entries, mode}] for room reclaim
let pendingCatalogMode = 'replace';
let selectedFolder = 'All';
let recovering = false;
/* Theme (per listener, remembered) */
document.documentElement.dataset.theme = localStorage.getItem('tapin.theme') || 'zinc';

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
  fetchIceServers();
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
async function leaveExplicitly() {
  try { await api(roomPath('/leave'), { method: 'POST', body: {} }); } catch { /* already gone */ }
  leaveRoom();
}
$('#leaveBtn').onclick = leaveExplicitly;
$('#railLeave').onclick = leaveExplicitly;
$('#themeSelect').value = document.documentElement.dataset.theme;
$('#themeSelect').onchange = e => {
  document.documentElement.dataset.theme = e.target.value;
  localStorage.setItem('tapin.theme', e.target.value);
};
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
  events.addEventListener('reaction', e => spawnReaction(JSON.parse(e.data)));
  events.addEventListener('closed', () => { toast('The admin closed the room'); leaveRoom(); });
  events.onerror = () => {
    $('#syncStatus').textContent = 'reconnecting…'; $('#syncStatus').classList.remove('ok');
    scheduleRecoveryCheck();
  };
}

function applyState(next) {
  state = next;
  const mine = me();
  if (mine && session.role !== mine.role) { // admin was transferred
    session.role = mine.role;
    localStorage.setItem('tapin.session', JSON.stringify(session));
    $('#adminPanel').classList.toggle('hidden', !isAdmin());
    if (isAdmin()) toast('👑 You are the admin now — share your music folder to keep songs playing');
  }
  renderHead(); renderMembers(); renderLibrary(); renderQueue(); renderChat();
  renderPlayer(); syncAudio(); voiceSyncMembers();
  if (isAdmin()) { maybeUploadPending(); maybePrefetchNext(); }
}

/* ---------------- Reactions ---------------- */
$$('[data-react]').forEach(btn => btn.onclick = () =>
  api(roomPath('/react'), { method: 'POST', body: { emoji: btn.dataset.react } })
    .catch(e => toast(e.message)));
function spawnReaction({ name, emoji }) {
  const layer = $('#reactionLayer');
  if (!layer) return;
  const el = document.createElement('div');
  el.className = 'reaction-float';
  el.style.left = (8 + Math.random() * 80) + '%';
  el.innerHTML = `${emoji}<small>${esc(name || '')}</small>`;
  layer.append(el);
  setTimeout(() => el.remove(), 2700);
}

/* ------- Keep-alive + auto-rejoin after server sleep/restart ------- */
setInterval(() => { // inbound traffic stops Render free tier sleeping mid-room
  if (session) fetch(`${base}/api/health`).catch(() => {});
}, 4 * 60 * 1000);
let recoveryTimer = null;
function scheduleRecoveryCheck() {
  if (recovering || recoveryTimer || !session) return;
  recoveryTimer = setTimeout(async () => {
    recoveryTimer = null;
    if (!session || recovering) return;
    try {
      const { exists } = await api(`/api/rooms/${session.code}/exists`);
      if (exists) return; // EventSource reconnects on its own
    } catch { scheduleRecoveryCheck(); return; } // server still waking
    recoverRoom();
  }, 4000);
}
async function recoverRoom() {
  if (recovering || !session) return;
  recovering = true;
  const { code, role } = session;
  const roomName = state?.name || 'Music Room';
  const prevTrackId = state?.playback?.trackId;
  const myNameSaved = localStorage.getItem('tapin.name') || 'Listener';
  toast('🔄 Server restarted — rejoining your room…');
  try {
    if (role === 'admin') {
      const data = await api('/api/rooms',
        { method: 'POST', body: { code, name: roomName, adminName: myNameSaved } });
      events?.close();
      await enterRoom(data, code);
      for (const f of publishedFolders) {
        await publishCatalog(f.folderName, f.entries, f.mode, { quiet: true });
      }
      if (prevTrackId) control('select', { trackId: prevTrackId });
      toast('✅ Room restored — same invite link works');
    } else {
      for (let i = 0; i < 40 && session; i++) { // wait for admin to restore
        try {
          const { exists } = await api(`/api/rooms/${code}/exists`);
          if (exists) break;
        } catch { /* waking */ }
        await new Promise(r => setTimeout(r, 4000));
      }
      const data = await api(`/api/rooms/${code}/join`,
        { method: 'POST', body: { name: myNameSaved } });
      events?.close();
      await enterRoom(data, code);
      toast('✅ Back in the room');
    }
  } catch (e) {
    toast('Could not rejoin automatically: ' + e.message);
  } finally { recovering = false; }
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
         title="Allow this listener to control music">${m.dj === true ? 'DJ ✓' : 'Allow DJ'}</button>
       <button class="admin-btn" data-transfer="${m.id}"
         title="Make this person the admin">👑 Make admin</button>` : '';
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
  $$('[data-transfer]').forEach(btn => btn.onclick = async () => {
    const target = state.members.find(m => m.id === btn.dataset.transfer);
    if (!confirm(`Make ${target.name} the admin? They'll need to share their music folder.`)) return;
    try {
      await api(roomPath(`/members/${target.id}/transfer`), { method: 'POST', body: {} });
      toast(`👑 ${target.name} is the admin now`);
    } catch (e) { toast(e.message); }
  });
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
  const sub = [t.artist, t.album,
    t.durationSec ? fmt(t.durationSec) : '',
    t.folder && (state.folders?.length > 1) ? '📁 ' + t.folder : '',
    t.available ? 'ready' : ''].filter(Boolean).join(' · ');
  const votes = state.queueVotes?.[t.id] || [];
  const voted = votes.includes(session.memberId);
  return `<div class="track ${current ? 'current' : ''}" data-track="${esc(t.id)}">
    <div class="track-art" style="background:linear-gradient(140deg,hsl(${hue(t.title)} 60% 45%),hsl(${(hue(t.title) + 70) % 360} 60% 40%))">${t.hasArt
      ? `<img class="cover" src="${esc(artUrl(t))}" alt="" loading="lazy">`
      : esc(initials(t.title))}</div>
    <div class="track-meta"><b>${esc(t.title)}</b><span>${esc(sub)}</span></div>
    ${current ? `<span class="now">${state.playback.status === 'playing' ? '▶ playing' : state.playback.status}</span>` : ''}
    ${opts.queue
      ? `<button class="vote-btn ${voted ? 'voted' : ''}" data-vote="${esc(t.id)}"
           title="Vote — most-voted plays next">👍 ${votes.length || ''}</button>
         <button class="tbtn" data-dequeue="${esc(t.id)}" title="Remove from queue">✕</button>`
      : `<button class="tbtn" data-queue="${esc(t.id)}" title="Add to queue">＋</button>`}
  </div>`;
}
function bindTrackRows(container) {
  container.querySelectorAll('[data-track]').forEach(row => {
    row.onclick = e => {
      if (e.target.closest('[data-queue],[data-dequeue],[data-vote]')) return;
      if (!canControl()) return toast('🔒 Only the admin can pick tracks — ask them to allow listener control');
      control('select', { trackId: row.dataset.track });
    };
  });
  container.querySelectorAll('[data-queue]').forEach(btn => btn.onclick = () => {
    control('queue', { trackId: btn.dataset.queue }); toast('Added to queue');
  });
  container.querySelectorAll('[data-dequeue]').forEach(btn => btn.onclick = () =>
    control('dequeue', { trackId: btn.dataset.dequeue }));
  container.querySelectorAll('[data-vote]').forEach(btn => btn.onclick = () =>
    control('vote', { trackId: btn.dataset.vote }));
}
function renderLibrary() {
  const q = $('#searchInput').value.trim().toLowerCase();
  const folders = state.folders?.length ? state.folders : [];
  if (selectedFolder !== 'All' && !folders.includes(selectedFolder)) selectedFolder = 'All';
  const sig = state.catalog.map(t => t.id + (t.available ? '1' : '0') + (t.hasArt ? 'a' : '')).join() +
    state.playback.trackId + state.playback.status + q + selectedFolder +
    (state.recent || []).join() + folders.join();
  $('#libraryHint').textContent = state.catalog.length
    ? `${state.catalog.length} tracks from ${state.folderName || 'admin folder'}`
    : '';
  if (sig === librarySig) return;
  librarySig = sig;
  $('#folderChips').innerHTML = folders.length > 1
    ? ['All', ...folders].map(f =>
        `<button class="chip ${selectedFolder === f ? 'active' : ''}" data-folder="${esc(f)}">${f === 'All' ? '🎵 All folders' : '📁 ' + esc(f)}</button>`).join('')
    : '';
  $$('#folderChips [data-folder]').forEach(chip => chip.onclick = () => {
    selectedFolder = chip.dataset.folder; librarySig = ''; renderLibrary();
  });
  const recent = (state.recent || []).map(trackById).filter(Boolean).slice(0, 12);
  $('#recentBox').innerHTML = recent.length && !q ? `
    <div class="recent-box"><h4>🕘 Recently played</h4><div class="recent-row">
    ${recent.map(t => `<button class="recent-card" data-recent="${esc(t.id)}">
      <div class="track-art" style="background:linear-gradient(140deg,hsl(${hue(t.title)} 60% 45%),hsl(${(hue(t.title) + 70) % 360} 60% 40%))">${t.hasArt
        ? `<img class="cover" src="${esc(artUrl(t))}" alt="" loading="lazy">` : esc(initials(t.title))}</div>
      <b>${esc(t.title)}</b><span>${esc(t.artist || '')}</span></button>`).join('')}
    </div></div>` : '';
  $$('#recentBox [data-recent]').forEach(card => card.onclick = () => {
    if (!canControl()) return toast('🔒 Only the admin can pick tracks');
    control('select', { trackId: card.dataset.recent });
  });
  const list = state.catalog.filter(t =>
    (selectedFolder === 'All' || t.folder === selectedFolder) &&
    (!q || (t.title + ' ' + t.artist + ' ' + (t.album || '') + ' ' + t.relPath)
      .toLowerCase().includes(q)));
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
  $('#shuffleBtn').classList.toggle('active', !!p.shuffle);
  $('#repeatBtn').classList.toggle('active', p.repeat && p.repeat !== 'off');
  $('#repeatBtn').innerHTML = p.repeat === 'one' ? '🔁<span class="repeat-one">1</span>' : '🔁';
  $('#repeatBtn').title = `Repeat: ${p.repeat || 'off'}`;
  const onlineListeners = state.members.filter(m => m.online && m.role !== 'admin').length;
  const skipNeeded = Math.max(1, Math.floor(onlineListeners / 2) + 1);
  const skipCount = p.skipVotes?.length || 0;
  const skipBtn = $('#skipVoteBtn');
  skipBtn.textContent = `⏭ Vote to skip${skipCount ? ` (${skipCount}/${skipNeeded})` : ''}`;
  skipBtn.classList.toggle('voted', (p.skipVotes || []).includes(session.memberId));
  skipBtn.disabled = !t;
  const locked = !canControl();
  for (const b of ['#playBtn', '#nextBtn', '#prevBtn', '#seekBar', '#shuffleBtn', '#repeatBtn'])
    $(b).disabled = locked;
  $('#controlLock').classList.toggle('hidden', !locked);
  document.title = t && p.status === 'playing' ? `▶ ${title} · tap-IN LIVE` : 'tap-IN LIVE';
}

/* ---------------- Audio sync ---------------- */
const trackAudioUrl = t =>
  `${base}${roomPath(`/tracks/${encodeURIComponent(t.id)}/audio`)}?token=${encodeURIComponent(session.token)}`;
const sliderVolume = () => ($('#volumeBar')?.value ?? 90) / 100;
let localAheadSec = 0; // crossfade head-start vs room position
function syncAudio() {
  const p = state.playback, t = trackById(p.trackId);
  if (!t || !t.available) {
    if (p.status !== 'playing') audio.pause();
    if (!t) loadedTrackId = null;
    return;
  }
  if (loadedTrackId !== t.id) {
    if (crossfadeTrackId === t.id && audioNext.src) {
      // Crossfade already started this track — swap elements, keep playing.
      const old = audio;
      audio = audioNext; audioNext = old;
      audio.volume = sliderVolume();
      old.pause(); old.removeAttribute('src'); old.load();
      loadedTrackId = t.id; crossfadeTrackId = null;
    } else {
      loadedTrackId = t.id; localAheadSec = 0; crossfadeTrackId = null;
      audioNext.pause(); audioNext.removeAttribute('src');
      audio.src = trackAudioUrl(t);
      audio.volume = sliderVolume();
      audio.load();
    }
  }
  const want = desiredPosition() + localAheadSec;
  if (audio.readyState >= 1 && Math.abs(audio.currentTime - want) > 2) {
    try { audio.currentTime = want; } catch { /* not seekable yet */ }
  }
  if (p.status === 'playing' && audio.paused) {
    audio.play().then(() => { soundEnabled = true; $('#enableSoundBtn').classList.add('hidden'); })
      .catch(() => $('#enableSoundBtn').classList.remove('hidden'));
  } else if (p.status !== 'playing' && !audio.paused) {
    audio.pause(); audioNext.pause();
  }
}
/* Crossfade: start the (already prefetched) next track ~2s before this one
   ends and ramp volumes, so songs blend with no gap. */
function predictableNext() {
  const p = state.playback;
  if (!p.trackId || p.shuffle || p.repeat === 'one') return null;
  if (state.queue.length) return trackById(state.queue[0]);
  const idx = state.catalog.findIndex(t => t.id === p.trackId);
  if (idx < 0) return null;
  if (idx === state.catalog.length - 1)
    return p.repeat === 'all' ? state.catalog[0] : null;
  return state.catalog[idx + 1];
}
setInterval(() => {
  if (!state || state.playback.status !== 'playing' || audio.paused) return;
  const dur = audio.duration && isFinite(audio.duration)
    ? audio.duration : state.playback.durationSec || 0;
  if (!dur || dur < 15) return;
  const remaining = dur - audio.currentTime;
  if (crossfadeTrackId) {
    const k = Math.max(0, Math.min(1, remaining / 2));
    audio.volume = sliderVolume() * k;
    audioNext.volume = sliderVolume() * (1 - k);
    return;
  }
  if (remaining > 2.2 || remaining < 0.3) return;
  const next = predictableNext();
  if (!next?.available || next.id === loadedTrackId) return;
  crossfadeTrackId = next.id;
  localAheadSec = 2;
  audioNext.src = trackAudioUrl(next);
  audioNext.volume = 0;
  audioNext.play().catch(() => { crossfadeTrackId = null; localAheadSec = 0; });
}, 250);
$('#enableSoundBtn').onclick = () => {
  soundEnabled = true;
  audio.play().catch(() => {});
  $('#enableSoundBtn').classList.add('hidden');
  if (state) syncAudio();
};
function bindAudio(el) {
  el.addEventListener('loadedmetadata', () => {
    if (el !== audio) return;
    const want = desiredPosition() + localAheadSec;
    if (Math.abs(audio.currentTime - want) > 1) { try { audio.currentTime = want; } catch {} }
    if (state?.playback.trackId && audio.duration && isFinite(audio.duration)) {
      control('duration', { trackId: state.playback.trackId, durationSec: Math.round(audio.duration) });
    }
    if (state?.playback.status === 'playing') audio.play().catch(() =>
      $('#enableSoundBtn').classList.remove('hidden'));
  });
  el.addEventListener('ended', () => {
    if (el !== audio) return;
    if (state?.playback.trackId) control('ended', { trackId: state.playback.trackId });
  });
}
bindAudio(audio); bindAudio(audioNext);
// Drift correction
setInterval(() => {
  if (!state || audio.paused || !loadedTrackId || crossfadeTrackId) return;
  const want = desiredPosition() + localAheadSec;
  if (Math.abs(audio.currentTime - want) > 2.5) { try { audio.currentTime = want; } catch {} }
}, 5000);
// Progress UI
setInterval(() => {
  if (!state) return;
  const dur = audio.duration && isFinite(audio.duration)
    ? audio.duration : state.playback.durationSec || 0;
  const pos = loadedTrackId ? Math.max(0, audio.currentTime - localAheadSec) : desiredPosition();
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
$('#shuffleBtn').onclick = () => control('toggleShuffle');
$('#repeatBtn').onclick = () => control('cycleRepeat');
$('#skipVoteBtn').onclick = async () => {
  try {
    const r = await api(roomPath('/control'), { method: 'POST', body: { action: 'skipVote' } });
    if (!r.skipped) toast(`⏭ Skip votes: ${r.skipVotes}/${r.needed}`);
  } catch (e) { toast(e.message); }
};
$('#seekBar').onchange = e => {
  const dur = audio.duration || state.playback.durationSec || 0;
  localAheadSec = 0; crossfadeTrackId = null; audioNext.pause();
  audio.volume = sliderVolume();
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

/* Real title/artist/album/duration from file tags (ID3, FLAC, MP4 atoms),
   falling back to the filename. Runs on the admin device before publishing. */
function decodeTagText(bytes, enc) {
  try {
    const label = enc === 1 ? 'utf-16' : enc === 2 ? 'utf-16be' : enc === 3 ? 'utf-8' : 'iso-8859-1';
    return new TextDecoder(label).decode(bytes).replace(/\0.*$/s, '').trim();
  } catch { return ''; }
}
async function readFileTags(file) {
  const out = {};
  try {
    const buf = new Uint8Array(await file.slice(0, 768 * 1024).arrayBuffer());
    const latin = (a, b) => String.fromCharCode(...buf.subarray(a, b));
    if (latin(0, 3) === 'ID3' && buf[3] >= 3) {
      const major = buf[3];
      const tagSize = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) |
        ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
      let o = 10;
      const end = Math.min(buf.length, 10 + tagSize);
      const want = { TIT2: 'title', TPE1: 'artist', TALB: 'album', TLEN: 'durationSec' };
      while (o + 10 <= end) {
        const frameId = latin(o, o + 4);
        if (!/^[A-Z0-9]{4}$/.test(frameId)) break;
        const size = major === 4
          ? ((buf[o + 4] & 0x7f) << 21) | ((buf[o + 5] & 0x7f) << 14) |
            ((buf[o + 6] & 0x7f) << 7) | (buf[o + 7] & 0x7f)
          : (buf[o + 4] << 24) | (buf[o + 5] << 16) | (buf[o + 6] << 8) | buf[o + 7];
        if (want[frameId] && size > 1 && o + 10 + size <= buf.length + size) {
          const frame = buf.subarray(o + 10, Math.min(end, o + 10 + size));
          const text = decodeTagText(frame.subarray(1), frame[0]);
          if (text) out[want[frameId]] = frameId === 'TLEN'
            ? Math.round(Number(text) / 1000) || 0 : text;
        }
        o += 10 + size;
      }
    } else if (latin(0, 4) === 'fLaC') {
      let o = 4;
      while (o + 4 <= buf.length) {
        const last = buf[o] & 0x80, type = buf[o] & 0x7f;
        const len = (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3];
        const block = buf.subarray(o + 4, Math.min(buf.length, o + 4 + len));
        if (type === 0 && block.length >= 18) { // STREAMINFO duration
          const sampleRate = (block[10] << 12) | (block[11] << 4) | (block[12] >> 4);
          const totalSamples = ((block[13] & 0x0f) * 2 ** 32) +
            (block[14] * 2 ** 24) + (block[15] << 16) + (block[16] << 8) + block[17];
          if (sampleRate && totalSamples) out.durationSec = Math.round(totalSamples / sampleRate);
        }
        if (type === 4) { // Vorbis comment
          let p = 0;
          const u32le = () => { const v = block[p] | (block[p + 1] << 8) |
            (block[p + 2] << 16) | (block[p + 3] << 24); p += 4; return v >>> 0; };
          p += u32le();
          const count = u32le();
          for (let i = 0; i < count && p + 4 <= block.length; i++) {
            const itemLen = u32le();
            const item = new TextDecoder().decode(block.subarray(p, p + itemLen));
            p += itemLen;
            const eq = item.indexOf('=');
            if (eq < 0) continue;
            const key = item.slice(0, eq).toUpperCase(), val = item.slice(eq + 1).trim();
            if (key === 'TITLE') out.title = val;
            if (key === 'ARTIST') out.artist = val;
            if (key === 'ALBUM') out.album = val;
          }
        }
        o += 4 + len;
        if (last) break;
      }
    } else {
      // MP4/M4A: ©nam / ©ART / ©alb atoms, each followed by a data atom.
      const atoms = { nam: 'title', ART: 'artist', alb: 'album' };
      for (let i = 0; i + 8 < buf.length; i++) {
        if (buf[i] !== 0xa9) continue;
        const key = atoms[latin(i + 1, i + 4)];
        if (!key || out[key]) continue;
        const dataAt = i + 4;
        if (latin(dataAt + 4, dataAt + 8) !== 'data') continue;
        const dataSize = (buf[dataAt] << 24) | (buf[dataAt + 1] << 16) |
          (buf[dataAt + 2] << 8) | buf[dataAt + 3];
        const text = new TextDecoder().decode(
          buf.subarray(dataAt + 16, Math.min(buf.length, dataAt + dataSize))).trim();
        if (text) out[key] = text;
      }
    }
  } catch { /* filename fallback */ }
  return out;
}
function fileDuration(file) {
  return new Promise(resolve => {
    const el = new Audio();
    const url = URL.createObjectURL(file);
    const done = v => { URL.revokeObjectURL(url); el.removeAttribute('src'); resolve(v || 0); };
    const timer = setTimeout(() => done(0), 4000);
    el.preload = 'metadata';
    el.onloadedmetadata = () => { clearTimeout(timer); done(Math.round(el.duration) || 0); };
    el.onerror = () => { clearTimeout(timer); done(0); };
    el.src = url;
  });
}
async function enrichEntries(entries) {
  const todo = entries.filter(e => e.file && !e.enriched);
  let doneCount = 0;
  async function worker() {
    while (todo.length) {
      const e = todo.shift();
      const tags = await readFileTags(e.file);
      Object.assign(e, tags);
      if (!e.durationSec) e.durationSec = await fileDuration(e.file);
      e.enriched = true;
      doneCount++;
      if (doneCount % 10 === 0 || doneCount === entries.length)
        $('#folderInfo').textContent =
          `Reading song tags… ${doneCount}/${entries.length}`;
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker));
}

async function publishCatalog(folderName, entries, mode = 'replace', { quiet = false } = {}) {
  // entries: [{id, name, size, mime, relPath, file?, title?, artist?, album?, durationSec?}]
  await enrichEntries(entries);
  const tracks = entries.map(e => {
    const fromName = parseName(e.name);
    return {
      id: e.id, size: e.size,
      title: e.title || fromName.title,
      artist: e.artist || fromName.artist,
      album: e.album || '',
      durationSec: e.durationSec || 0,
      folder: folderName,
      mime: e.mime || MIME_BY_EXT[e.name.split('.').pop().toLowerCase()] || 'audio/mpeg',
      relPath: e.relPath || e.name,
    };
  }).sort((a, b) => a.relPath.localeCompare(b.relPath));
  await api(roomPath('/catalog'), { method: 'POST', body: { folderName, tracks, mode } });
  if (mode === 'append') publishedFolders.push({ folderName, entries, mode });
  else publishedFolders = [{ folderName, entries, mode }];
  if (!quiet) {
    toast(`📁 Sharing “${folderName}” — ${tracks.length} tracks`);
    switchView('library');
  }
}

async function pickFolderWeb(mode = 'replace') {
  if (window.showDirectoryPicker) {
    const dir = await window.showDirectoryPicker();
    const entries = []; if (mode === 'replace') localFiles.clear();
    async function walk(handle, prefix) {
      for await (const entry of handle.values()) {
        if (entry.kind === 'directory') await walk(entry, prefix + entry.name + '/');
        else if (AUDIO_EXT.test(entry.name)) {
          const file = await entry.getFile();
          const relPath = prefix + entry.name;
          const id = trackIdFor(relPath + ':' + file.size);
          localFiles.set(id, file);
          entries.push({ id, name: entry.name, size: file.size, mime: file.type, relPath, file });
        }
      }
    }
    $('#folderInfo').textContent = 'Scanning folder…';
    await walk(dir, '');
    if (!entries.length) return toast('No audio files found in that folder');
    return publishCatalog(dir.name, entries, mode);
  }
  $('#folderFallback').click(); // webkitdirectory fallback (incl. Android Chrome)
}
$('#folderFallback').onchange = async e => {
  const files = [...e.target.files].filter(f => AUDIO_EXT.test(f.name));
  if (!files.length) { $('#filesFallback').click(); return; }
  if (pendingCatalogMode === 'replace') localFiles.clear();
  const entries = files.map(f => {
    const relPath = f.webkitRelativePath || f.name;
    const id = trackIdFor(relPath + ':' + f.size);
    localFiles.set(id, f);
    return { id, name: f.name, size: f.size, mime: f.type, relPath, file: f };
  });
  const folderName = (files[0].webkitRelativePath || 'Music').split('/')[0];
  publishCatalog(folderName, entries, pendingCatalogMode).catch(err => toast(err.message));
};
$('#filesFallback').onchange = async e => {
  const files = [...e.target.files].filter(f => AUDIO_EXT.test(f.name));
  if (!files.length) return toast('No audio files selected');
  if (pendingCatalogMode === 'replace') localFiles.clear();
  const entries = files.map(f => {
    const id = trackIdFor(f.name + ':' + f.size);
    localFiles.set(id, f);
    return { id, name: f.name, size: f.size, mime: f.type, relPath: f.name, file: f };
  });
  publishCatalog('Selected music', entries, pendingCatalogMode).catch(err => toast(err.message));
};

async function pickFolderNative(mode = 'replace') {
  const result = await native().pickFolder();
  await adoptNativeFolder(result, mode);
}
async function adoptNativeFolder(result, mode = 'replace') {
  if (!result?.tracks?.length) return toast('No audio files found in that folder');
  if (mode === 'replace') nativeUris.clear();
  const entries = result.tracks.map(t => {
    const id = trackIdFor(t.uri + ':' + t.size);
    nativeUris.set(id, t.uri);
    return { id, name: t.name, size: t.size, mime: t.mime, relPath: t.relPath || t.name,
      title: t.title, artist: t.artist, album: t.album, durationSec: t.durationSec };
  });
  await publishCatalog(result.folderName || 'Music folder', entries, mode);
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
async function pickFolder(mode) {
  pendingCatalogMode = mode;
  try { native() ? await pickFolderNative(mode) : await pickFolderWeb(mode); }
  catch (e) { if (e.name !== 'AbortError') toast(e.message || 'Could not open folder picker'); }
}
$('#pickFolderBtn').onclick = () => pickFolder('replace');
$('#addFolderBtn').onclick = () => pickFolder('append');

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
  ctx: null, localAnalyser: null, levelTimer: null, ducked: false,
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
async function fetchIceServers() {
  try {
    const { iceServers } = await api('/api/ice');
    if (Array.isArray(iceServers) && iceServers.length) voice.iceServers = iceServers;
  } catch { /* STUN-only fallback */ }
}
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
  const pc = new RTCPeerConnection({ iceServers: voice.iceServers });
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
