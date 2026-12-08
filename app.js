import { RgaText, diffStrings } from './crdt.js';

// crdt-notes app: one RgaText replica per tab, synced over BroadcastChannel.
// No server, no account. Notes are persisted in localStorage on this device.

const CHANNEL = 'crdt-notes-v1';
const STORE_KEY = 'crdt-notes:doc';
const NAME_KEY = 'crdt-notes:name';

const $ = (id) => document.getElementById(id);
const editor = $('editor');
const opLog = $('opLog');

const I18N = {
  en: {
    tagline: 'Local-first collaborative notes. No server, no account — just math.',
    synced: '● Synced', offline: '● Offline — edits queued',
    demo: '▶ Load demo text', bot: '🤖 Simulated peer', goOffline: '📴 Go offline',
    reconnect: '🔌 Reconnect', export: 'Export JSON', import: 'Import JSON', clear: 'Clear',
    howTitle: 'How it works',
    how1: 'Every character is a node in a tree, stamped with a Lamport clock + your tab id.',
    how2: 'Edits travel between tabs over BroadcastChannel — nothing leaves your browser.',
    how3: 'Each tab applies the same set of operations in any order and always lands on the same text. That is convergence.',
    how4: 'Go offline, keep typing, then reconnect: queued edits merge automatically, nothing is lost.',
    hint: 'Tip: open this page in two tabs side by side, or start the simulated peer.',
    stateTitle: 'Replica state', statSite: 'Site id', statClock: 'Lamport clock',
    statNodes: 'Nodes', statChars: 'Visible chars', statTomb: 'Tombstones', statQueued: 'Queued ops',
    logTitle: 'Operation log',
    footer: 'CRDT Notes — a from-scratch RGA text CRDT in the browser. MIT licensed. Your notes never leave this device.',
    chars: (n) => `${n} chars`,
    peerYou: 'you',
  },
  ja: {
    tagline: 'ローカルファーストの共同編集ノート。サーバ不要、アカウント不要——数学だけ。',
    synced: '● 同期中', offline: '● オフライン — 編集をキュー中',
    demo: '▶ デモ文を読み込む', bot: '🤖 疑似ピア', goOffline: '📴 オフラインにする',
    reconnect: '🔌 再接続', export: 'JSONを書き出し', import: 'JSONを読み込み', clear: 'クリア',
    howTitle: '仕組み',
    how1: '1文字1文字がツリーのノードで、Lamport時計＋タブIDのスタンプ付き。',
    how2: '編集は BroadcastChannel でタブ間を移動——ブラウザの外には何も出ない。',
    how3: '各タブは同じ操作の集合を任意の順序で適用し、常に同じテキストに収束する。これがコンバージェンス。',
    how4: 'オフラインで編集を続け、再接続すればキューした編集が自動でマージされ、何も失われない。',
    hint: 'ヒント：このページを2つのタブで並べて開くか、疑似ピアを起動してみてください。',
    stateTitle: 'レプリカの状態', statSite: 'サイトID', statClock: 'Lamport時計',
    statNodes: 'ノード数', statChars: '表示文字数', statTomb: '墓石', statQueued: 'キュー中の操作',
    logTitle: '操作ログ',
    footer: 'CRDT Notes — ブラウザで動く自作RGAテキストCRDT。MITライセンス。ノートがこのデバイスの外に出ることはありません。',
    chars: (n) => `${n} 文字`,
    peerYou: 'あなた',
  },
};
let lang = localStorage.getItem('crdt-notes:lang') || 'en';
function t(key, ...args) {
  const v = I18N[lang][key];
  return typeof v === 'function' ? v(...args) : v;
}
function applyI18n() {
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n;
    if (I18N[lang][key] !== undefined && typeof I18N[lang][key] === 'string') el.textContent = I18N[lang][key];
  });
  $('langBtn').textContent = lang === 'en' ? '日本語' : 'English';
  document.documentElement.lang = lang;
}

// --- identity & replica ---
const siteId = (() => {
  let s = sessionStorage.getItem('crdt-notes:site');
  if (!s) {
    s = Math.random().toString(36).slice(2, 8);
    sessionStorage.setItem('crdt-notes:site', s);
  }
  return s;
})();
const COLORS = ['#38bdf8', '#a78bfa', '#4ade80', '#fbbf24', '#f472b6', '#fb923c'];
const myColor = COLORS[[...siteId].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];
const doc = new RgaText(siteId);
$('myDot').style.background = myColor;
$('myName').value = localStorage.getItem(NAME_KEY) || 'You';
$('myName').addEventListener('change', () => {
  localStorage.setItem(NAME_KEY, $('myName').value.trim() || 'You');
  broadcast({ type: 'hello' });
});

let offline = false;
let queuedOps = [];
let botTimer = null;
let botDoc = null;

// Restore persisted document.
try {
  const saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
  if (saved) doc.applySnapshot(saved);
} catch { /* corrupted save: start empty */ }

function persist() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(doc.snapshot())); } catch { /* storage full */ }
}

// --- rendering ---
function render() {
  const text = doc.toString();
  if (editor.value !== text) {
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    editor.value = text;
    try { editor.setSelectionRange(start, end); } catch { /* ignore */ }
  }
  // Keep the diff baseline in sync with the replica, so the next local
  // edit diffs against the text that is actually on screen.
  lastText = text;
  $('charCount').textContent = t('chars', doc.length);
  const s = doc.stats();
  $('statSite').textContent = s.site;
  $('statClock').textContent = s.clock;
  $('statNodes').textContent = s.nodes;
  $('statChars').textContent = s.characters;
  $('statTomb').textContent = s.tombstones;
  $('statQueued').textContent = queuedOps.length;
  $('syncBadge').textContent = offline ? t('offline') : t('synced');
  $('syncBadge').className = offline ? 'badge offline' : 'badge online';
}

function logOp(label, detail) {
  const li = document.createElement('li');
  const time = new Date().toLocaleTimeString();
  li.innerHTML = `<b>${time}</b> ${label} ${detail}`;
  opLog.prepend(li);
  while (opLog.children.length > 40) opLog.lastChild.remove();
}

// --- sync ---
const channel = ('BroadcastChannel' in window) ? new BroadcastChannel(CHANNEL) : null;
if (!channel) {
  logOp('⚠️', 'BroadcastChannel is not supported in this browser — multi-tab sync disabled.');
}

function broadcast(msg) {
  if (!channel) return;
  channel.postMessage({ ...msg, from: siteId, name: $('myName').value.trim() || 'You', color: myColor });
}

function sendOp(op) {
  if (offline) {
    queuedOps.push(op);
    render();
    return;
  }
  broadcast({ type: 'op', op });
}

function handleMessage(msg) {
  if (!msg || msg.from === siteId) return;
  if (msg.type === 'op') {
    doc.applyOp(msg.op);
    logOp('⇣ recv', describeOp(msg.op, msg.name));
    persist();
    render();
  } else if (msg.type === 'snapshot') {
    doc.applySnapshot(msg.snapshot);
    logOp('⇣ sync', `snapshot from ${msg.name} (${msg.snapshot.nodes.length} nodes)`);
    persist();
    render();
  } else if (msg.type === 'sync-request') {
    broadcast({ type: 'snapshot', snapshot: doc.snapshot() });
  } else if (msg.type === 'hello' || msg.type === 'heartbeat') {
    peers.set(msg.from, { name: msg.name, color: msg.color, lastSeen: Date.now() });
    renderPeers();
  } else if (msg.type === 'bye') {
    peers.delete(msg.from);
    renderPeers();
  }
}
if (channel) channel.onmessage = (e) => handleMessage(e.data);

function describeOp(op, who) {
  const safeWho = escapeHtml(who);
  if (op.type === 'insert') return `insert ${escapeHtml(JSON.stringify(op.char))} @${op.id[0]} by ${safeWho}`;
  return `delete @${op.id[0]} by ${safeWho}`;
}

// --- presence ---
const peers = new Map();
function renderPeers() {
  const now = Date.now();
  for (const [id, p] of [...peers]) if (now - p.lastSeen > 7000) peers.delete(id);
  const chips = [`<span class="peer-chip"><span class="dot" style="background:${myColor}"></span>${escapeHtml($('myName').value.trim() || 'You')} (${t('peerYou')})</span>`];
  for (const p of peers.values()) {
    chips.push(`<span class="peer-chip"><span class="dot" style="background:${p.color}"></span>${escapeHtml(p.name)}</span>`);
  }
  $('peerList').innerHTML = chips.join('');
}
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
setInterval(() => { if (!offline) broadcast({ type: 'heartbeat' }); }, 2000);
setInterval(renderPeers, 3000);
window.addEventListener('beforeunload', () => broadcast({ type: 'bye' }));

// --- editing: textarea diff -> CRDT ops ---
let lastText = doc.toString();
editor.addEventListener('input', () => {
  const newText = editor.value;
  const { start, removed, added } = diffStrings(lastText, newText);
  // Delete first (right to left so indices stay valid), then insert.
  for (let i = removed.length - 1; i >= 0; i--) {
    const op = doc.deleteLocal(start + i);
    if (op) { sendOp(op); logOp('⇡ send', describeOp(op, 'you')); }
  }
  for (let i = 0; i < added.length; i++) {
    const op = doc.insertLocal(start + i, added[i]);
    sendOp(op);
    logOp('⇡ send', describeOp(op, 'you'));
  }
  lastText = doc.toString();
  persist();
  render();
});

// --- toolbar ---
$('demoBtn').addEventListener('click', () => {
  const demo = 'CRDTs let tabs edit the same note without a server.\nTry it: open this page in a second tab and type in both.\nOffline edits merge when you reconnect — nothing is lost.\n';
  for (const ch of demo) {
    const op = doc.insertLocal(doc.length, ch);
    sendOp(op);
  }
  lastText = doc.toString();
  logOp('✦ demo', 'loaded demo text');
  persist();
  render();
});

$('botBtn').addEventListener('click', () => {
  const btn = $('botBtn');
  if (botTimer) {
    clearInterval(botTimer);
    botTimer = null;
    botDoc = null;
    btn.classList.remove('active');
    logOp('🤖 bot', 'simulated peer stopped');
    return;
  }
  botDoc = new RgaText('bot');
  botDoc.applySnapshot(doc.snapshot());
  const sentence = 'Hello from the simulated peer! I edit the same note from another replica. ';
  let i = 0;
  btn.classList.add('active');
  logOp('🤖 bot', 'simulated peer started');
  botTimer = setInterval(() => {
    if (i >= sentence.length) {
      clearInterval(botTimer);
      botTimer = null;
      btn.classList.remove('active');
      logOp('🤖 bot', 'simulated peer finished typing');
      return;
    }
    const op = botDoc.insertLocal(botDoc.length, sentence[i++]);
    doc.applyOp(op); // as if received over the network
    logOp('⇣ recv', describeOp(op, 'sim-bot'));
    lastText = doc.toString();
    persist();
    render();
  }, 90);
});

$('offlineBtn').addEventListener('click', () => {
  offline = !offline;
  const btn = $('offlineBtn');
  btn.textContent = offline ? t('reconnect') : t('goOffline');
  btn.classList.toggle('active', offline);
  if (!offline) {
    // Reconnect: flush queued ops, then ask peers for a snapshot to catch up.
    for (const op of queuedOps) broadcast({ type: 'op', op });
    logOp('🔌 sync', `reconnected — flushed ${queuedOps.length} queued ops`);
    queuedOps = [];
    broadcast({ type: 'sync-request' });
  } else {
    logOp('📴 offline', 'edits will queue until reconnect');
  }
  render();
});

$('exportBtn').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(doc.snapshot(), null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'crdt-notes-snapshot.json';
  a.click();
  URL.revokeObjectURL(a.href);
});

$('importBtn').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const snap = JSON.parse(await file.text());
    doc.applySnapshot(snap);
    lastText = doc.toString();
    logOp('⇣ import', `snapshot imported (${snap.nodes?.length ?? 0} nodes)`);
    broadcast({ type: 'snapshot', snapshot: doc.snapshot() });
    persist();
    render();
  } catch {
    logOp('⚠️ import', 'invalid snapshot file');
  }
  e.target.value = '';
});

$('clearBtn').addEventListener('click', () => {
  if (!confirm(lang === 'ja' ? 'ノートをすべて削除しますか？（他のタブには伝わりません）' : 'Clear the whole note? (This is local only — other tabs are not cleared.)')) return;
  const text = doc.toString();
  for (let i = text.length - 1; i >= 0; i--) {
    const op = doc.deleteLocal(i);
    if (op) sendOp(op);
  }
  lastText = '';
  persist();
  render();
});

$('langBtn').addEventListener('click', () => {
  lang = lang === 'en' ? 'ja' : 'en';
  localStorage.setItem('crdt-notes:lang', lang);
  applyI18n();
  render();
});

// --- init ---
applyI18n();
render();
renderPeers();
editor.value = doc.toString();
lastText = doc.toString();
broadcast({ type: 'hello' });
broadcast({ type: 'sync-request' }); // catch up from any open tab
logOp('✦ init', `replica ${siteId} ready — ${doc.length} chars restored`);
