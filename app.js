import { firebaseConfig } from './config.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.5.0/firebase-app.js';
import { getAuth, signInAnonymously, onAuthStateChanged, GoogleAuthProvider, signInWithPopup, signOut } from 'https://www.gstatic.com/firebasejs/13.5.0/firebase-auth.js';
import {
  initializeFirestore, getFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, doc, getDocs, setDoc, updateDoc, deleteDoc, query, where, orderBy, limit, startAfter,
  onSnapshot, serverTimestamp, writeBatch, increment, getCountFromServer
} from 'https://www.gstatic.com/firebasejs/13.5.0/firebase-firestore.js';

window.__oswReady = true;

/* ---------- 定数・小道具 ---------- */
// ジャンルを変えるときは firestore.rules の genres() も同じにしてください
const GENRES = ['ミステリー', 'SF', 'ファンタジー', '恋愛', '青春', '純文学', '歴史・時代', 'ホラー', '冒険', 'その他'];
const STATUS = ['未読', '読んでる', '読んだ', '見送り'];
const REASONS = ['不適切な内容', '宣伝・スパム', 'ネタバレ', 'その他'];
const NONAME = '名無しの読書家';
const HIDE_AT = 3;     // この件数以上通報された本は届かなくなる
const WAIT_SEC = 30;   // 連続投稿の間隔（firestore.rules と合わせる）
const PAGE = 12;

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ls = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* 保存できない環境 */ } }
};
const wait = ms => new Promise(r => setTimeout(r, ms));
const fx = r => '0.' + String(Math.floor(r * 1e8)).padStart(8, '0');
const hasLink = s => /https?:|www\./i.test(s);
const calil = r => 'https://calil.jp/search?q=' + encodeURIComponent(((r.title || '') + ' ' + (r.author || '')).trim());
const msOf = t => (t && typeof t.toMillis === 'function') ? t.toMillis() : (typeof t === 'number' ? t : 0);
const fmt = t => { const m = msOf(t); if (!m) return ''; const d = new Date(m); return `${d.getMonth() + 1}/${d.getDate()}`; };

const S = {
  uid: null, mine: [], mReady: false, recv: [], rReady: false, total: null,
  mood: '', sf: '', q: '', editing: null, opened: null, busy: false, empty: false,
  phase: 'loading', err: '', admin: false, repId: null
};

/* ---------- 画面の初期化 ---------- */
const now = new Date();
$('pmDate').textContent = `${now.getFullYear()}.${now.getMonth() + 1}.${now.getDate()}`;
const chip = (name, v, label, on) => `<label class="chip"><input type="radio" name="${name}" value="${esc(v)}"${on ? ' checked' : ''}><span>${esc(label)}</span></label>`;
$('fGenres').innerHTML = GENRES.map(g => chip('genre', g, g, false)).join('');
$('mood').innerHTML = chip('mood', '', 'おまかせ', true) + GENRES.filter(g => g !== 'その他').map(g => chip('mood', g, g, false)).join('');
$('sf').innerHTML = chip('sf', '', 'すべて', true) + STATUS.map(s => chip('sf', s, s, false)).join('');
$('repReasons').innerHTML = REASONS.map((r, i) => chip('reason', r, r, i === 0)).join('');

let tt;
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('on');
  clearTimeout(tt); tt = setTimeout(() => t.classList.remove('on'), 4200);
}
function warn(m) { $('fWarn').textContent = m; $('fWarn').hidden = !m; }
function errMsg(e) {
  const c = String(e && e.code || '');
  if (c.includes('permission-denied')) return '保存が許可されませんでした。少し時間をおいて、もう一度お試しください。';
  if (c.includes('unavailable')) return 'オフラインのようです。通信環境を確認してください。';
  if (c.includes('resource-exhausted')) return 'いまアクセスが集中しています。しばらくしてからお試しください。';
  return '問題が発生しました' + (c ? `（${c}）` : '') + '。';
}
function put(el, html) {
  if (el._h === html) return;
  if (el.contains(document.activeElement) && document.activeElement.tagName === 'SELECT') { el._wait = true; return; }
  el._h = html; el.innerHTML = html;
}

/* ---------- Firebase ---------- */
const configured = !!(firebaseConfig && firebaseConfig.apiKey && !firebaseConfig.apiKey.startsWith('YOUR'));
let auth = null, db = null, subs = [];

const mine = () => S.mine;
const tickets = () => Math.max(0, S.mine.length - S.recv.length);

function stopSubs() { subs.forEach(u => { try { u(); } catch (e) { /* 解除済み */ } }); subs = []; }

function startUser(u) {
  stopSubs();
  Object.assign(S, { uid: u.uid, mine: [], recv: [], mReady: false, rReady: false, opened: null, empty: false, phase: 'ready', err: '' });
  render();
  subs.push(onSnapshot(query(collection(db, 'books'), where('uid', '==', u.uid)), snap => {
    S.mine = snap.docs.map(d => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
    S.mReady = true; render();
  }, e => fail(e)));
  subs.push(onSnapshot(collection(db, 'users', u.uid, 'received'), snap => {
    S.recv = snap.docs.map(d => ({ ...d.data(), _id: d.id }));
    S.rReady = true; render();
  }, e => fail(e)));
  refreshTotal();
  adminView();
}
function fail(e) {
  S.phase = 'error';
  S.err = String(e && e.code || '').includes('permission-denied')
    ? 'データを読み込めませんでした。Firestore のルールが正しく公開されているか確認してください。'
    : '接続できませんでした。通信環境を確認して、ページを再読み込みしてください。';
  render();
}
function refreshTotal() {
  getCountFromServer(collection(db, 'books')).then(s => { S.total = s.data().count; render(); }).catch(() => { /* 件数は表示しないだけ */ });
}

if (configured) {
  const app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  try { db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) }); }
  catch (e) { db = getFirestore(app); }
  onAuthStateChanged(auth, u => {
    if (!u) {
      stopSubs(); S.uid = null; render();
      signInAnonymously(auth).catch(() => {
        S.phase = 'error';
        S.err = '匿名ログインに失敗しました。Firebase の Authentication で「匿名」が有効になっているか確認してください。';
        render();
      });
      return;
    }
    startUser(u);
  });
} else {
  S.phase = 'setup';
}

/* ---------- 描画 ---------- */
function stageState() {
  if (S.phase === 'setup' || S.phase === 'error') return S.phase;
  if (!S.uid || !S.mReady || !S.rReady) return 'loading';
  if (S.opened) return 'opened';
  if (tickets() < 1) return 'none';
  if (S.empty) return 'wait';
  return 'ready';
}
function renderStage() {
  const st = stageState();
  $('env').hidden = st === 'opened'; $('letter').hidden = st !== 'opened';
  $('env').classList.toggle('sealed', st !== 'ready');
  $('moodWrap').hidden = st !== 'ready';
  const M = {
    loading: '郵便受けを確認しています…',
    setup: 'まだ Firebase の設定がされていません。config.js に設定を書き込んでください（README の手順を参照）。',
    error: S.err,
    none: mine().length ? '届いた封筒はすべて開けました。もう1冊送ると、次の封筒が届きます。' : 'まずはあなたのおすすめを1冊送ってください。送ると、誰かのおすすめが入った封筒が1通届きます。',
    wait: 'いまは届けられる本が見つかりませんでした。ほかの人が新しく送ってくれたら開けられます。封筒はそのまま取っておきます。',
    ready: `封筒が ${tickets()} 通届いています。読みたい気分を選んで、封を開けてください。`
  };
  $('envMsg').textContent = M[st] || '';
  const b = $('openBtn');
  b.hidden = !['ready', 'none', 'wait'].includes(st);
  b.textContent = st === 'none' ? 'おすすめを書く' : st === 'wait' ? 'もう一度さがす' : S.busy ? '封を開けています…' : '封を開ける';
  b.dataset.act = st; b.disabled = S.busy;
  if (st === 'opened') {
    const r = S.opened;
    $('ltTitle').textContent = r.title; $('ltAuthor').textContent = r.author || '著者不明';
    $('ltGenre').textContent = r.genre || 'その他';
    $('ltNote').textContent = r.note; $('ltFrom').textContent = '— ' + (r.name || NONAME) + ' より';
    $('ltCalil').href = calil(r);
    const cur = S.recv.find(x => x._id === r._id);
    $('ltReport').hidden = !!(cur && cur.reported);
  }
}
function renderStats() {
  $('stTotal').textContent = S.total == null ? '–' : S.total;
  $('stTickets').textContent = S.mReady && S.rReady ? tickets() : '–';
}
function renderRecv() {
  const q = S.q.trim().toLowerCase();
  const all = [...S.recv].sort((a, b) => msOf(b.at) - msOf(a.at));
  const rows = all.filter(r => (!S.sf || (r.status || '未読') === S.sf) && (!q || ((r.title || '') + ' ' + (r.author || '')).toLowerCase().includes(q)));
  $('cRecv').textContent = all.length; $('cRead').textContent = all.filter(r => r.status === '読んだ').length;
  put($('recvList'), rows.map(r => `<article class="bk">
    <p class="meta"><span class="tag">${esc(r.genre || 'その他')}</span><span>${esc(fmt(r.at))} に届いた</span></p>
    <h3>${esc(r.title)}</h3><p class="au">${esc(r.author || '著者不明')}</p>
    ${r.reported ? '<p class="hid">通報したため、おすすめの一言を隠しています。</p>' : `<p class="note hand">${esc(r.note)}</p><p class="from hand">— ${esc(r.name || NONAME)} より</p>`}
    <div class="acts"><label class="sr" for="st-${esc(r._id)}">読書状況</label><select id="st-${esc(r._id)}" data-k="${esc(r._id)}">${STATUS.map(s => `<option${s === (r.status || '未読') ? ' selected' : ''}>${s}</option>`).join('')}</select><a class="lnk" href="${esc(calil(r))}" target="_blank" rel="noopener">図書館で探す</a>${r.reported ? '' : `<button type="button" class="quiet" data-rep="${esc(r._id)}">通報</button>`}</div>
  </article>`).join(''));
  $('recvEmpty').hidden = rows.length > 0;
  $('recvEmpty').textContent = all.length ? '条件に合う本はありません。' : 'まだ封筒を開けていません。開けた本はここに並びます。';
}
function renderMine() {
  const list = [...mine()].sort((a, b) => msOf(b.createdAt) - msOf(a.createdAt));
  $('cMine').textContent = list.length;
  put($('mineList'), list.map(it => `<div class="row" data-id="${esc(it.id)}">
    <div class="main"><b>${esc(it.title)}</b><span class="fine">${esc(it.author || '著者不明')} ・ ${esc(it.genre || 'その他')} ・ ${esc(it.name || NONAME)} として送信${(it.reports || 0) >= HIDE_AT ? ' ・ <span class="rep">通報が多いため配信停止中</span>' : ''}</span><p class="note">${esc(it.note)}</p></div>
    <div class="acts"><button type="button" data-a="edit">編集</button><button type="button" class="danger" data-a="del">取り下げ</button></div>
  </div>`).join(''));
  $('mineEmpty').hidden = list.length > 0;
}
function render() {
  renderStage(); renderStats(); renderRecv(); renderMine();
  const off = S.phase === 'setup' || S.phase === 'error';
  $('fSubmit').disabled = off;
}
['recvList', 'mineList'].forEach(id => $(id).addEventListener('focusout', () => setTimeout(() => { if ($(id)._wait) { $(id)._wait = false; render(); } }, 0)));

/* ---------- 封を開ける（ランダムに1冊さがす） ---------- */
async function findBook(mood) {
  const got = new Set(S.recv.map(r => r._id));
  const ok = d => { const v = d.data(); return v.uid !== S.uid && !got.has(d.id) && (v.reports || 0) < HIDE_AT && v.title; };
  const col = collection(db, 'books');
  const r = Math.random();
  const field = mood ? 'gr' : 'r';
  const key = mood ? `${mood}|${fx(r)}` : r;
  const lo = mood ? `${mood}|0` : 0, hi = mood ? `${mood}|1` : 1;
  for (const [a, b] of [[key, hi], [lo, key]]) {
    let cur = null;
    for (let p = 0; p < 5; p++) {
      const cons = [where(field, '>=', a), where(field, '<', b), orderBy(field), limit(PAGE)];
      if (cur) cons.push(startAfter(cur));
      const snap = await getDocs(query(col, ...cons));
      const c = snap.docs.filter(ok);
      if (c.length) return c[Math.floor(Math.random() * c.length)];
      if (snap.docs.length < PAGE) break;
      cur = snap.docs[snap.docs.length - 1];
    }
  }
  return null;
}
async function openEnvelope() {
  if (S.busy || tickets() < 1 || !db) return;
  S.busy = true; render(); $('env').classList.add('go');
  try {
    let d = S.mood ? await findBook(S.mood) : null, fb = false;
    if (!d) { fb = !!S.mood; d = await findBook(''); }
    if (!d) { S.empty = true; }
    else {
      const v = d.data();
      const rec = { title: v.title, author: v.author || '', genre: v.genre || 'その他', note: v.note || '', name: v.name || '', status: '未読', at: Date.now() };
      await Promise.all([setDoc(doc(db, 'users', S.uid, 'received', d.id), rec), wait(600)]);
      S.opened = { ...rec, _id: d.id }; S.empty = false;
      if (fb) toast(`「${S.mood}」の本はいまなかったので、ほかのジャンルから届きました`);
    }
  } catch (e) { toast(errMsg(e)); }
  $('env').classList.remove('go'); S.busy = false; render();
  if (S.opened) $('mailbox').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
$('openBtn').addEventListener('click', () => {
  if ($('openBtn').dataset.act === 'none') { $('send').scrollIntoView({ behavior: 'smooth', block: 'start' }); $('fTitle').focus({ preventScroll: true }); return; }
  openEnvelope();
});
$('ltBack').addEventListener('click', () => { S.opened = null; render(); });
$('ltReport').addEventListener('click', () => { if (S.opened) openReport(S.opened._id); });
$('mood').addEventListener('change', e => { S.mood = e.target.value; });

/* ---------- 送信フォーム ---------- */
const fields = ['fTitle', 'fAuthor', 'fNote'];
try { const d = JSON.parse(ls.get('osw-draft') || '{}'); fields.forEach(k => { if (d[k]) $(k).value = d[k]; }); } catch (e) { /* 下書きなし */ }
$('fName').value = ls.get('osw-name') || '';
const count = () => { $('fCount').textContent = `${$('fNote').value.length} / 300`; }; count();
$('f').addEventListener('input', e => {
  if (e.target.id === 'fNote') count();
  if (!S.editing && fields.includes(e.target.id)) { const d = {}; fields.forEach(k => d[k] = $(k).value); ls.set('osw-draft', JSON.stringify(d)); }
});
function resetForm() {
  fields.forEach(k => $(k).value = ''); count();
  document.querySelectorAll('input[name=genre]').forEach(i => i.checked = false);
  S.editing = null; $('fSubmit').textContent = 'この本を送る'; $('fCancel').hidden = true; $('sendH').textContent = 'おすすめを送る';
  ls.set('osw-draft', '{}');
}
$('fCancel').addEventListener('click', () => { resetForm(); warn(''); });
$('f').addEventListener('submit', async e => {
  e.preventDefault();
  if (!db || !S.uid) { warn('まだ準備中です。少し待ってからもう一度押してください。'); return; }
  const title = $('fTitle').value.trim(), author = $('fAuthor').value.trim(), note = $('fNote').value.trim(), name = $('fName').value.trim();
  const genre = (document.querySelector('input[name=genre]:checked') || {}).value || 'その他';
  if (!title) { warn('タイトルを入れてください。'); $('fTitle').focus(); return; }
  if (!note) { warn('おすすめの一言を入れてください。'); $('fNote').focus(); return; }
  if ([title, author, note, name].some(hasLink)) { warn('URL は書けません。'); return; }
  const was = S.editing;
  if (!was) {
    const left = WAIT_SEC - Math.floor((Date.now() - Number(ls.get('osw-last') || 0)) / 1000);
    if (left > 0) { warn(`続けて送るには、あと ${left} 秒お待ちください。`); return; }
  }
  warn(''); $('fSubmit').disabled = true;
  try {
    if (was) {
      const it = mine().find(x => x.id === was);
      if (!it) { warn('編集中の本が見つかりませんでした。'); $('fSubmit').disabled = false; return; }
      await updateDoc(doc(db, 'books', was), { title, author, genre, note, name, gr: `${genre}|${fx(it.r)}` });
    } else {
      const r = Math.random();
      const ref = doc(collection(db, 'books'));
      const b = writeBatch(db);
      b.set(doc(db, 'users', S.uid), { lastPostAt: serverTimestamp() });
      b.set(ref, { uid: S.uid, title, author, genre, note, name, r, gr: `${genre}|${fx(r)}`, reports: 0, createdAt: serverTimestamp() });
      await b.commit();
      ls.set('osw-last', String(Date.now()));
      if (S.total != null) S.total++;
    }
    ls.set('osw-name', name); resetForm(); S.empty = false; render();
    toast(was ? '更新しました' : '送りました！ 封筒が1通届きます');
    if (!was) $('mailbox').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    warn(String(err.code || '').includes('permission-denied') && !was
      ? '送れませんでした。続けて送る場合は 30 秒ほど空けてください。'
      : errMsg(err));
  }
  $('fSubmit').disabled = false;
});

/* ---------- 送った本：編集・取り下げ ---------- */
function twoStep(btn, label) {
  if (btn.dataset.sure) return true;
  const old = btn.textContent; btn.dataset.sure = '1'; btn.textContent = label;
  setTimeout(() => { btn.textContent = old; delete btn.dataset.sure; }, 4000);
  return false;
}
$('mineList').addEventListener('click', async e => {
  const btn = e.target.closest('button'); if (!btn) return;
  const id = btn.closest('.row').dataset.id, it = mine().find(x => x.id === id); if (!it) return;
  if (btn.dataset.a === 'edit') {
    S.editing = id;
    $('fTitle').value = it.title || ''; $('fAuthor').value = it.author || ''; $('fNote').value = it.note || ''; $('fName').value = it.name || ''; count();
    document.querySelectorAll('input[name=genre]').forEach(i => i.checked = i.value === it.genre);
    $('fSubmit').textContent = '更新する'; $('fCancel').hidden = false; $('sendH').textContent = 'おすすめを編集'; warn('');
    $('send').scrollIntoView({ behavior: 'smooth', block: 'start' }); $('fTitle').focus({ preventScroll: true });
  }
  if (btn.dataset.a === 'del') {
    if (!twoStep(btn, '本当に取り下げる？')) return;
    try { await deleteDoc(doc(db, 'books', id)); if (S.total) S.total--; toast('取り下げました'); if (S.editing === id) resetForm(); render(); }
    catch (err) { toast(errMsg(err)); }
  }
});

/* ---------- 届いた本：読書状況・通報 ---------- */
$('recvList').addEventListener('change', async e => {
  const k = e.target.dataset.k; if (!k) return;
  try { await updateDoc(doc(db, 'users', S.uid, 'received', k), { status: e.target.value }); }
  catch (err) { toast(errMsg(err)); }
});
$('recvList').addEventListener('click', e => { const b = e.target.closest('button[data-rep]'); if (b) openReport(b.dataset.rep); });
$('sf').addEventListener('change', e => { S.sf = e.target.value; renderRecv(); });
$('q').addEventListener('input', e => { S.q = e.target.value; renderRecv(); });

function openReport(id) { S.repId = id; $('rep').showModal(); }
$('repCancel').addEventListener('click', () => $('rep').close('cancel'));
$('rep').addEventListener('close', async () => {
  if ($('rep').returnValue !== 'ok' || !S.repId) return;
  const id = S.repId, reason = (document.querySelector('input[name=reason]:checked') || {}).value || 'その他';
  S.repId = null;
  try {
    const b = writeBatch(db);
    b.set(doc(db, 'reports', `${id}_${S.uid}`), { bookId: id, uid: S.uid, reason, at: serverTimestamp() });
    b.update(doc(db, 'books', id), { reports: increment(1) });
    await b.commit();
    toast('通報しました。ご協力ありがとうございます');
  } catch (err) {
    toast(String(err.code || '').match(/permission-denied|not-found/) ? 'すでに通報済みか、取り下げられた本です' : errMsg(err));
  }
  if (S.recv.some(x => x._id === id)) updateDoc(doc(db, 'users', S.uid, 'received', id), { reported: true }).catch(() => { /* 次回に持ち越し */ });
});

/* ---------- 管理（ページの末尾に #admin を付けて開く） ---------- */
let adCursor = null;
const adRow = d => {
  const v = d.data();
  return `<div class="row" data-id="${esc(d.id)}">
    <div class="main"><b>${esc(v.title)}</b><span class="fine">${esc(v.author || '著者不明')} ・ ${esc(v.genre || 'その他')} ・ ${esc(v.name || NONAME)} ・ ${esc(fmt(v.createdAt))}${v.reports ? ` ・ <span class="rep">通報 ${esc(v.reports)} 件</span>` : ''}</span><p class="note">${esc(v.note)}</p></div>
    <div class="acts">${v.reports ? '<button type="button" data-a="reset">通報を取り消す</button>' : ''}<button type="button" class="danger" data-a="adel">削除</button></div>
  </div>`;
};
async function adminView() {
  const on = location.hash === '#admin';
  $('admin').hidden = !on;
  if (!on) { S.adShown = false; return; }
  if (!S.adShown) { S.adShown = true; requestAnimationFrame(() => $('admin').scrollIntoView({ block: 'start' })); }
  if (!auth) return;
  const u = auth.currentUser;
  const anon = !u || u.isAnonymous;
  $('adLogin').hidden = !anon; $('adLogout').hidden = anon; $('adReload').hidden = true; $('adBody').hidden = true;
  if (anon) { $('adWho').textContent = '管理者の Google アカウントでログインしてください。'; return; }
  $('adWho').textContent = `${u.email || ''} でログイン中`;
  try { await getDocs(query(collection(db, 'reports'), limit(1))); S.admin = true; }
  catch (e) { S.admin = false; }
  if (!S.admin) { $('adWho').textContent += '：このアカウントは管理者として登録されていません（firestore.rules の管理者メールを確認してください）。'; return; }
  $('adReload').hidden = false; $('adBody').hidden = false;
  loadAdmin();
}
async function loadAdmin(more) {
  try {
    if (!more) {
      const rs = await getDocs(query(collection(db, 'books'), where('reports', '>', 0), orderBy('reports', 'desc'), limit(50)));
      $('adReported').innerHTML = rs.empty ? '<p class="empty">通報された本はありません。</p>' : rs.docs.map(adRow).join('');
      adCursor = null; $('adNew').innerHTML = '';
    }
    const cons = [orderBy('createdAt', 'desc'), limit(30)];
    if (adCursor) cons.push(startAfter(adCursor));
    const ns = await getDocs(query(collection(db, 'books'), ...cons));
    $('adNew').insertAdjacentHTML('beforeend', ns.docs.map(adRow).join('') || (more ? '' : '<p class="empty">まだ本がありません。</p>'));
    adCursor = ns.docs[ns.docs.length - 1] || adCursor;
    $('adMore').hidden = ns.docs.length < 30;
  } catch (e) { toast(errMsg(e)); }
}
async function clearReports(id, removeBook) {
  const reps = await getDocs(query(collection(db, 'reports'), where('bookId', '==', id)));
  const b = writeBatch(db);
  reps.forEach(r => b.delete(r.ref));
  if (removeBook) b.delete(doc(db, 'books', id)); else b.update(doc(db, 'books', id), { reports: 0 });
  await b.commit();
}
$('admin').addEventListener('click', async e => {
  const btn = e.target.closest('button[data-a]'); if (!btn || !S.admin) return;
  const id = btn.closest('.row').dataset.id;
  if (btn.dataset.a === 'adel' && !twoStep(btn, '本当に削除？')) return;
  try {
    await clearReports(id, btn.dataset.a === 'adel');
    toast(btn.dataset.a === 'adel' ? '削除しました' : '通報を取り消しました');
    refreshTotal(); loadAdmin();
  } catch (err) { toast(errMsg(err)); }
});
$('adLogin').addEventListener('click', async () => {
  try { await signInWithPopup(auth, new GoogleAuthProvider()); }
  catch (e) { toast('ログインできませんでした。ポップアップがブロックされていないか確認してください。'); }
});
$('adLogout').addEventListener('click', () => { S.admin = false; signOut(auth); });
$('adReload').addEventListener('click', () => loadAdmin());
$('adMore').addEventListener('click', () => loadAdmin(true));
window.addEventListener('hashchange', adminView);

/* ---------- アプリ化（ホーム画面に追加） ---------- */
let deferred = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferred = e; $('installBtn').hidden = false; });
$('installBtn').addEventListener('click', async () => {
  if (!deferred) return;
  deferred.prompt(); await deferred.userChoice; deferred = null; $('installBtn').hidden = true;
});
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('./sw.js').catch(() => { /* なくても動く */ });
}

render();
adminView();
