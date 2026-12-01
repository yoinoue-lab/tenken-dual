// 点検図面 同時入力 — 段階1（1台で入力）
//
// 画面の座標系
//   ページ座標：ページ幅 = 1。x は 0〜1、y は 0〜(高さ/幅)。保存はすべてこの単位。
//   ステージ  ：ページを baseW px 幅で置いた div。表示倍率 z と移動量 (tx, ty) を CSS transform で掛ける。

import * as store from './store.js';
import * as G from './geometry.js';

const VERSION = '0.2.0';
const COLORS = { A: '#1a5fd0', B: '#e0661b' };
const BLUE = '#0038e0';                                       // ▼・防・手書きの記号
const STAMP_COLORS = { tri: BLUE, bou: BLUE, x: '#b0179d' };  // × は打ち消し印なので別の色
const INK_COLOR = BLUE;
const STAMP_TYPES = ['tri', 'bou', 'x'];
const TAP_SLOP = 10;          // これ以下の移動（px）はタップとみなす
const LEADER_MIN = 14;        // これ以上引いたら引出線として扱う（px）
const MAX_CANVAS_PIXELS = 16e6;

/* ------------------------------------------------------------------ */
/* 設定                                                                */
/* ------------------------------------------------------------------ */

const SETTINGS_KEY = 'tenken-dual-settings';
const DEFAULT_SETTINGS = { author: 'A', delay: 2, labelWidth: 10, stampSize: 2, fingerDraw: false, stampDir: 'down' };
let settings = loadSettings();

function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}
function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

/* ------------------------------------------------------------------ */
/* 小物                                                                */
/* ------------------------------------------------------------------ */

const $ = id => document.getElementById(id);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2));
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = v => +v.toFixed(5);

let toastTimer = null;
function toast(msg, ms = 2200) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

async function sha256Hex(buf) {
  const d = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/* ------------------------------------------------------------------ */
/* PDF.js                                                              */
/* ------------------------------------------------------------------ */

const pdfjsLib = window.pdfjsLib;
pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdfjs/pdf.worker.min.js';

function loadPdf(bytes) {
  // getDocument は渡した配列をワーカーへ移すので、写しを渡す
  return pdfjsLib.getDocument({
    data: new Uint8Array(bytes.slice(0)),
    cMapUrl: 'vendor/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: 'vendor/pdfjs/standard_fonts/',
  }).promise;
}

/* ------------------------------------------------------------------ */
/* 状態                                                                */
/* ------------------------------------------------------------------ */

const S = {
  prop: null,
  pdf: null,
  page: 1,
  pdfPage: null,
  aspect: 1.414,
  baseW: 800,
  view: { z: 1, tx: 0, ty: 0 },
  items: new Map(),
  tool: null,            // 'tri' | 'bou' | 'x' | 'ink' | null
  selected: null,        // 選択中の id
  undo: [],              // { before, after }
  draft: null,           // 引出線を引いている途中 { anchor, end }
  pad: null,             // 手書き欄 { mode:'new'|'rewrite', anchor, end, itemId, strokes, current }
  ink: null,             // 手書きの記号 { strokes, current, lineWidth }
  renderTask: null,
  renderedZoom: 0,
};

/* ------------------------------------------------------------------ */
/* 物件一覧                                                            */
/* ------------------------------------------------------------------ */

async function showHome() {
  $('editor').classList.add('hidden');
  $('home').classList.remove('hidden');
  S.prop = null;
  if (S.pdf) { S.pdf.destroy(); S.pdf = null; }
  const list = await store.listProperties();
  const ul = $('propList');
  ul.innerHTML = '';
  $('propEmpty').classList.toggle('hidden', list.length > 0);
  for (const p of list) {
    const li = document.createElement('li');
    const d = new Date(p.updatedAt);
    li.innerHTML = `
      <div class="meta">
        <div class="name">${esc(p.name)}</div>
        <div class="sub">${esc(p.fileName)}・${p.pageCount}ページ・更新 ${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}</div>
      </div>
      <button class="text-btn" data-act="open">開く</button>
      <button class="text-btn danger" data-act="delete">削除</button>`;
    li.querySelector('[data-act=open]').onclick = () => openProperty(p.id);
    li.querySelector('.meta').onclick = () => openProperty(p.id);
    li.querySelector('[data-act=delete]').onclick = async () => {
      if (!confirm(`「${p.name}」をこの端末から削除します。図面と指摘も消え、元に戻せません。よろしいですか？`)) return;
      await store.deleteProperty(p.id);
      showHome();
    };
    ul.appendChild(li);
  }
}

$('newPdf').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const bytes = await file.arrayBuffer();
    const hash = await sha256Hex(bytes);
    const doc = await loadPdf(bytes);
    const pageCount = doc.numPages;
    doc.destroy();
    const existing = (await store.listProperties()).find(p => p.hash === hash);
    if (existing && !confirm(`同じ図面の物件「${existing.name}」があります。別の物件として新しく作りますか？`)) return;
    const name = prompt('物件名', file.name.replace(/\.pdf$/i, ''));
    if (name === null) return;
    const now = Date.now();
    const prop = {
      id: uuid(), name: name.trim() || file.name, fileName: file.name, hash, pageCount,
      createdAt: now, updatedAt: now,
    };
    await store.putPdf(prop.id, bytes);
    await store.putProperty(prop);
    openProperty(prop.id);
  } catch (err) {
    console.error(err);
    toast('PDFを読み込めませんでした');
  }
});

/** 図面が端末に無いとき：選び直してもらい、ハッシュが同じなら保存する */
function pickMatchingPdf(prop) {
  return new Promise(resolve => {
    if (!confirm(`この端末に図面「${prop.fileName}」がありません。同じPDFを選んでください。`)) return resolve(null);
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/pdf,.pdf';
    input.onchange = async () => {
      const f = input.files[0];
      if (!f) return resolve(null);
      const bytes = await f.arrayBuffer();
      if (await sha256Hex(bytes) !== prop.hash) {
        alert('選んだPDFは、この物件の図面と中身が違います。');
        return resolve(null);
      }
      await store.putPdf(prop.id, bytes);
      resolve(bytes);
    };
    input.click();
  });
}

/* ------------------------------------------------------------------ */
/* 図面を開く                                                          */
/* ------------------------------------------------------------------ */

async function openProperty(id) {
  const prop = await store.getProperty(id);
  if (!prop) return;
  let bytes = await store.getPdf(id);
  if (!bytes) bytes = await pickMatchingPdf(prop);
  if (!bytes) return;

  S.prop = prop;
  S.items = new Map((await store.listItems(id)).map(it => [it.id, it]));
  S.undo = [];
  S.selected = null;
  S.tool = null;
  updateToolButtons();
  updateUndoButton();
  $('propName').textContent = prop.name;
  $('home').classList.add('hidden');
  $('editor').classList.remove('hidden');
  $('loading').classList.remove('hidden');
  try {
    S.pdf = await loadPdf(bytes);
  } catch (err) {
    console.error(err);
    toast('図面を開けませんでした');
    return showHome();
  }
  await goPage(1);
}

async function goPage(n) {
  await finishPending();
  S.page = clamp(n, 1, S.pdf.numPages);
  S.selected = null;
  hideMenu();
  $('pageLabel').textContent = `${S.page}/${S.pdf.numPages}`;
  $('prevPage').disabled = S.page <= 1;
  $('nextPage').disabled = S.page >= S.pdf.numPages;
  $('loading').classList.remove('hidden');
  S.pdfPage = await S.pdf.getPage(S.page);
  const vp = S.pdfPage.getViewport({ scale: 1 });   // ページの回転も反映される
  S.aspect = vp.height / vp.width;
  const r = await viewportRect();
  S.baseW = Math.round(r.width);
  layoutStage();
  S.renderedZoom = 0;
  fitView();
  renderItems();
  $('loading').classList.add('hidden');
}

/** 表示領域の大きさ。画面切替の直後などで 0 のときは、大きさが付くまで待つ */
async function viewportRect() {
  for (;;) {
    const r = $('viewport').getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return r;
    await new Promise(res => setTimeout(res, 50));
  }
}

function layoutStage() {
  const stage = $('stage');
  stage.style.width = S.baseW + 'px';
  stage.style.height = S.baseW * S.aspect + 'px';
  const svg = $('overlay');
  svg.setAttribute('width', S.baseW);
  svg.setAttribute('height', S.baseW * S.aspect);
  svg.setAttribute('viewBox', `0 0 1 ${S.aspect}`);
  svg.innerHTML = '<g id="itemsLayer"></g><g id="draftLayer"></g>';
}

/* ------------------------------------------------------------------ */
/* 表示（移動・拡大縮小・PDFの描画）                                 */
/* ------------------------------------------------------------------ */

function fitView() {
  const r = $('viewport').getBoundingClientRect();
  const h = S.baseW * S.aspect;
  const z = Math.min(r.width / S.baseW, r.height / h) * 0.96;
  S.view = { z, tx: (r.width - S.baseW * z) / 2, ty: (r.height - h * z) / 2 };
  applyView();
}

let rerenderTimer = null;
function applyView() {
  const { z, tx, ty } = S.view;
  $('stage').style.transform = `translate(${tx}px, ${ty}px) scale(${z})`;
  hideMenu();
  clearTimeout(rerenderTimer);
  rerenderTimer = setTimeout(renderPdf, 180);
}

async function renderPdf() {
  if (!S.pdfPage) return;
  const want = clamp(S.view.z, 1, 4);
  if (S.renderedZoom && Math.abs(want - S.renderedZoom) / want < 0.15 && want <= S.renderedZoom) return;
  if (S.renderTask) { S.renderTask.cancel(); S.renderTask = null; }
  const page = S.pdfPage;
  const vp1 = page.getViewport({ scale: 1 });
  const dpr = window.devicePixelRatio || 1;
  let scale = (S.baseW / vp1.width) * want * dpr;
  const pixels = vp1.width * vp1.height * scale * scale;
  if (pixels > MAX_CANVAS_PIXELS) scale *= Math.sqrt(MAX_CANVAS_PIXELS / pixels);
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  canvas.style.width = S.baseW + 'px';
  canvas.style.height = S.baseW * S.aspect + 'px';
  canvas.id = 'pdfCanvas';
  const task = page.render({ canvasContext: canvas.getContext('2d'), viewport: vp });
  S.renderTask = task;
  try {
    await task.promise;
  } catch (err) {
    if (err && err.name === 'RenderingCancelledException') return;
    console.error(err);
    return;
  }
  if (S.renderTask !== task || page !== S.pdfPage) return;
  S.renderTask = null;
  const old = $('pdfCanvas');
  old.replaceWith(canvas);
  old.width = 0; old.height = 0;   // iPad のメモリを早めに返す
  S.renderedZoom = want;
}

// 表示領域の位置は画面の大きさが変わったときだけ測り直す（ペンの点ごとに測ると遅くなる）
let vpRectCache = null;
function vpRect() {
  if (!vpRectCache || vpRectCache.width === 0) vpRectCache = $('viewport').getBoundingClientRect();
  return vpRectCache;
}
window.addEventListener('resize', () => { vpRectCache = null; });

function toPage(clientX, clientY) {
  const r = vpRect();
  const k = S.view.z * S.baseW;
  return { x: (clientX - r.left - S.view.tx) / k, y: (clientY - r.top - S.view.ty) / k };
}
function toClient(p) {
  const r = vpRect();
  const k = S.view.z * S.baseW;
  return { x: r.left + S.view.tx + p.x * k, y: r.top + S.view.ty + p.y * k };
}
/** 画面上の px を、ページ単位に直す */
const pxToPage = px => px / (S.view.z * S.baseW);

function zoomAt(clientX, clientY, factor) {
  const r = $('viewport').getBoundingClientRect();
  const z0 = S.view.z;
  const z = clamp(z0 * factor, 0.3, 12);
  const mx = clientX - r.left, my = clientY - r.top;
  S.view.tx = mx - (mx - S.view.tx) * (z / z0);
  S.view.ty = my - (my - S.view.ty) * (z / z0);
  S.view.z = z;
  applyView();
}

/* ------------------------------------------------------------------ */
/* 図面上の描画（SVG）                                                 */
/* ------------------------------------------------------------------ */

const LEADER_W = 0.0012;      // 引出線の太さ（ページ幅比）

function itemColor(it) { return COLORS[it.author] || COLORS.A; }

function stampSvg(type, at, size, dir) {
  const color = STAMP_COLORS[type] || BLUE;
  const s = size, sw = num(s * 0.09);
  const x = num(at.x), y = num(at.y);
  if (type === 'tri') {
    // 塗りつぶしの三角。向きは ▼▲◀▶
    const [a, b, c] = G.trianglePoints(at, s, dir);
    return `<path d="M${num(a.x)} ${num(a.y)}L${num(b.x)} ${num(b.y)}L${num(c.x)} ${num(c.y)}Z" fill="${color}" stroke="${color}" stroke-width="${num(s * 0.04)}" stroke-linejoin="round"/>`;
  }
  if (type === 'x') {
    const d = s * 0.42;
    return `<path d="M${num(x - d)} ${num(y - d)}L${num(x + d)} ${num(y + d)}M${num(x + d)} ${num(y - d)}L${num(x - d)} ${num(y + d)}" stroke="${color}" stroke-width="${sw}" stroke-linecap="round"/>`;
  }
  // 防：画面では文字で描く（PDF出力では線データで描く。段階3）
  return `<text x="${x}" y="${num(y + s * 0.36)}" font-size="${num(s)}" text-anchor="middle" font-weight="700" fill="${color}" font-family="Hiragino Sans, Yu Gothic, sans-serif">防</text>`;
}

function strokesSvg(strokesStr, box, lineWidth, color) {
  const paths = G.decodeStrokes(strokesStr).map(pts => G.pointsToPath(pts)).join('');
  return `<g transform="translate(${num(box.x)} ${num(box.y)}) scale(${num(box.w)})"><path d="${paths}" fill="none" stroke="${color}" stroke-width="${num(lineWidth)}" stroke-linecap="round" stroke-linejoin="round"/></g>`;
}

function itemSvg(it) {
  const color = itemColor(it);
  if (it.kind === 'stamp') return stampSvg(it.stamp, it.at, it.size, it.dir);
  let out = '';
  if (it.kind === 'note') {
    const e = G.nearestOnBox(it.anchor, it.box);
    out += `<line x1="${num(it.anchor.x)}" y1="${num(it.anchor.y)}" x2="${num(e.x)}" y2="${num(e.y)}" stroke="${color}" stroke-width="${LEADER_W}" stroke-linecap="round"/>`;
    out += `<circle cx="${num(it.anchor.x)}" cy="${num(it.anchor.y)}" r="${LEADER_W * 2.2}" fill="${color}"/>`;
    out += `<rect x="${num(it.box.x)}" y="${num(it.box.y)}" width="${num(it.box.w)}" height="${num(it.box.h)}" fill="#fff" fill-opacity="0.75"/>`;
  }
  out += strokesSvg(it.strokes, it.box, it.lineWidth, it.kind === 'ink' ? INK_COLOR : color);
  return out;
}

function itemBounds(it) {
  if (it.kind === 'stamp') return { x: it.at.x - it.size / 2, y: it.at.y - it.size / 2, w: it.size, h: it.size };
  if (it.kind === 'note') {
    const x0 = Math.min(it.box.x, it.anchor.x), y0 = Math.min(it.box.y, it.anchor.y);
    const x1 = Math.max(it.box.x + it.box.w, it.anchor.x), y1 = Math.max(it.box.y + it.box.h, it.anchor.y);
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  return it.box;
}

function pageItems() {
  return [...S.items.values()]
    .filter(it => it.page === S.page && !it.deleted)
    .sort((a, b) => a.createdAt - b.createdAt);
}

function renderItems() {
  const layer = $('itemsLayer');
  if (!layer) return;
  let html = pageItems().map(itemSvg).join('');
  const sel = S.selected && S.items.get(S.selected);
  if (sel && !sel.deleted) {
    const b = sel.kind === 'note' ? sel.box : itemBounds(sel);
    const m = pxToPage(5);
    html += `<rect x="${num(b.x - m)}" y="${num(b.y - m)}" width="${num(b.w + 2 * m)}" height="${num(b.h + 2 * m)}" fill="none" stroke="#333" stroke-width="${num(pxToPage(1.5))}" stroke-dasharray="${num(pxToPage(5))} ${num(pxToPage(4))}"/>`;
  }
  layer.innerHTML = html;
}

function renderDraft() {
  const layer = $('draftLayer');
  if (!layer) return;
  let html = '';
  const color = COLORS[settings.author];
  const d = S.draft || (S.pad && S.pad.mode === 'new' ? S.pad : null);
  if (d) {
    html += `<line x1="${num(d.anchor.x)}" y1="${num(d.anchor.y)}" x2="${num(d.end.x)}" y2="${num(d.end.y)}" stroke="${color}" stroke-width="${LEADER_W}" stroke-linecap="round"/>`;
    html += `<circle cx="${num(d.anchor.x)}" cy="${num(d.anchor.y)}" r="${LEADER_W * 2.2}" fill="${color}"/>`;
  }
  if (S.ink) {
    const all = S.ink.current ? [...S.ink.strokes, S.ink.current] : S.ink.strokes;
    const path = all.map(G.pointsToPath).join('');
    html += `<path d="${path}" fill="none" stroke="${INK_COLOR}" stroke-width="${num(S.ink.lineWidth)}" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  layer.innerHTML = html;
}

/* ------------------------------------------------------------------ */
/* 変更・保存・取り消し                                                */
/* ------------------------------------------------------------------ */

let pendingSaves = 0;
function setSaveStatus() {
  const el = $('saveStatus');
  el.classList.toggle('saving', pendingSaves > 0);
  el.querySelector('.txt').textContent = pendingSaves > 0 ? '保存中…' : '端末に保存済み';
}

function persist(item) {
  pendingSaves++;
  setSaveStatus();
  return store.putItem(item)
    .catch(err => {
      console.error(err);
      $('saveStatus').classList.add('error');
      toast('保存に失敗しました。もう一度操作してください');
    })
    .finally(() => { pendingSaves--; setSaveStatus(); touchProperty(); });
}

let touchTimer = null;
function touchProperty() {
  clearTimeout(touchTimer);
  touchTimer = setTimeout(() => {
    if (!S.prop) return;
    S.prop.updatedAt = Date.now();
    store.putProperty(S.prop);
  }, 1000);
}

/** 変更を1件反映して保存する。before が null なら新規 */
function commit(before, after, { undoable = true } = {}) {
  after = { ...after, updatedAt: Date.now() };
  S.items.set(after.id, after);
  if (undoable) {
    S.undo.push({ before, after });
    if (S.undo.length > 100) S.undo.shift();
    updateUndoButton();
  }
  persist(after);
  renderItems();
  return after;
}

function undo() {
  const last = S.undo.pop();
  updateUndoButton();
  if (!last) return;
  const cur = S.items.get(last.after.id) || last.after;
  const restored = last.before ? { ...last.before } : { ...cur, deleted: true };
  if (S.selected === restored.id) { S.selected = null; hideMenu(); }
  if (restored.page !== S.page) goPage(restored.page);
  commit(null, restored, { undoable: false });
  toast('取り消しました');
}

function updateUndoButton() {
  $('undoBtn').disabled = S.undo.length === 0;
}

function newItem(kind, fields) {
  const now = Date.now();
  return {
    id: uuid(), propertyId: S.prop.id, kind, page: S.page,
    author: settings.author, createdAt: now, updatedAt: now,
    visible: true, deleted: false, ...fields,
  };
}

/* ------------------------------------------------------------------ */
/* 記号スタンプ                                                        */
/* ------------------------------------------------------------------ */

const DIR_GLYPH = { down: '▼', up: '▲', left: '◀', right: '▶' };

/** 印を置き、そのまま選んだ状態にする（すぐ回転・移動・削除できるように） */
function placeStamp(type, p) {
  const fields = { stamp: type, at: p, size: settings.stampSize / 100 };
  if (type === 'tri') fields.dir = settings.stampDir;
  const it = commit(null, newItem('stamp', fields));
  select(it.id);
}

function setTool(tool) {
  if (S.tool === 'ink' && tool !== 'ink') confirmInk();
  S.tool = S.tool === tool ? null : tool;
  S.selected = null;
  hideMenu();
  renderItems();
  updateToolButtons();
}

function updateToolButtons() {
  document.querySelectorAll('#tools .tool[data-tool]').forEach(b => {
    b.classList.toggle('active', b.dataset.tool === S.tool);
  });
  const triBtn = document.querySelector('#tools .tool[data-tool=tri]');
  triBtn.textContent = DIR_GLYPH[settings.stampDir] || '▼';
  // ▼を選んでいる間だけ、向きの選択を横に出す
  const pal = $('dirPalette');
  if (S.tool === 'tri') {
    const r = triBtn.getBoundingClientRect(), er = $('editor').getBoundingClientRect();
    pal.style.left = (r.right - er.left + 8) + 'px';
    pal.style.top = (r.top - er.top) + 'px';
    pal.classList.remove('hidden');
  } else {
    pal.classList.add('hidden');
  }
  pal.querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.dir === settings.stampDir));
}

$('dirPalette').addEventListener('click', e => {
  const dir = e.target.dataset && e.target.dataset.dir;
  if (!dir) return;
  settings.stampDir = dir;
  saveSettings();
  updateToolButtons();
});

/* ------------------------------------------------------------------ */
/* 手書きの記号（引出線なし）                                          */
/* ------------------------------------------------------------------ */

let inkTimer = null;

function inkPenDown(p) {
  clearTimeout(inkTimer);
  if (!S.ink) S.ink = { strokes: [], current: null, lineWidth: pxToPage(2.5) };
  S.ink.current = [p];
  renderDraft();
}

function inkPenMove(p) {
  if (!S.ink || !S.ink.current) return;
  S.ink.current.push(p);
  scheduleDraft();
}

// ペンが動くたびに描き直すと重いので、画面の書き換え1回につき1度だけ描く
let draftFrame = 0;
function scheduleDraft() {
  if (!draftFrame) draftFrame = requestAnimationFrame(() => { draftFrame = 0; renderDraft(); });
}

function inkPenUp() {
  if (!S.ink || !S.ink.current) return;
  S.ink.strokes.push(S.ink.current);
  S.ink.current = null;
  clearTimeout(inkTimer);
  inkTimer = setTimeout(confirmInk, settings.delay * 1000);
}

function confirmInk() {
  clearTimeout(inkTimer);
  const ink = S.ink;
  S.ink = null;
  renderDraft();
  if (!ink || ink.strokes.length === 0) return;
  const eps = pxToPage(0.6);
  const thinned = ink.strokes.map(s => G.simplify(s, eps));
  const b = G.bbox(thinned);
  const m = ink.lineWidth * 2;
  const minSide = pxToPage(6);
  const bw = Math.max(b.w, minSide) + m * 2;
  const bh = Math.max(b.h, minSide) + m * 2;
  const ox = b.x - m - (Math.max(b.w, minSide) - b.w) / 2;
  const oy = b.y - m - (Math.max(b.h, minSide) - b.h) / 2;
  const local = thinned.map(s => s.map(p => ({ x: (p.x - ox) / bw, y: (p.y - oy) / bw })));
  commit(null, newItem('ink', {
    box: { x: ox, y: oy, w: bw, h: bh },
    strokes: G.encodeStrokes(local),
    lineWidth: ink.lineWidth / bw,
  }));
}

/* ------------------------------------------------------------------ */
/* 拡大手書き欄                                                        */
/* ------------------------------------------------------------------ */

let padTimer = null;
const padCanvas = $('padCanvas');
const padCtx = padCanvas.getContext('2d', { desynchronized: true });   // 対応ブラウザでは描画の遅れが減る

function openPad(ctx) {
  S.pad = { ...ctx, strokes: [], current: null };
  const pad = $('pad');
  pad.classList.toggle('b', settings.author === 'B');
  pad.classList.remove('hidden');
  const vr = $('viewport').getBoundingClientRect();
  const er = $('editor').getBoundingClientRect();
  const w = Math.min(600, vr.width - 24);
  const h = Math.min(230, vr.height - 24);
  pad.style.width = w + 'px';
  pad.style.height = h + 'px';

  // 置き場所：引出線の終点の先（右か左）。入らなければ終点の上か下。
  // 指摘箇所と引出線の終点を隠さない場所を選ぶ
  const g = 14, m = 8;
  let pos;
  if (ctx.mode === 'new') {
    const e = toClient(ctx.end), a = toClient(ctx.anchor);
    const right = ctx.end.x >= ctx.anchor.x;
    const below = a.y < e.y;
    const cands = [
      right ? { left: e.x + g, top: e.y - h / 2 } : { left: e.x - g - w, top: e.y - h / 2 },
      { left: e.x - w / 2, top: below ? e.y + g : e.y - g - h },
      { left: e.x - w / 2, top: below ? e.y - g - h : e.y + g },
      right ? { left: e.x - g - w, top: e.y - h / 2 } : { left: e.x + g, top: e.y - h / 2 },
    ];
    const fits = c => c.left >= vr.left + m && c.left + w <= vr.right - m && c.top >= vr.top + m && c.top + h <= vr.bottom - m;
    const covers = (c, p) => p.x >= c.left && p.x <= c.left + w && p.y >= c.top && p.y <= c.top + h;
    const clampC = c => ({ left: clamp(c.left, vr.left + m, vr.right - m - w), top: clamp(c.top, vr.top + m, vr.bottom - m - h) });
    const clear = c => !covers(c, a) && !covers(c, e);
    pos = cands.find(c => fits(c) && clear(c)) ||
      cands.map(clampC).find(clear) ||
      cands.find(fits) ||
      clampC(cands[0]);
  } else {
    const it = S.items.get(ctx.itemId);
    const c = toClient({ x: it.box.x + it.box.w / 2, y: it.box.y + it.box.h / 2 });
    pos = { left: clamp(c.x - w / 2, vr.left + m, vr.right - m - w), top: clamp(c.y - h / 2, vr.top + m, vr.bottom - m - h) };
  }
  pad.style.left = (pos.left - er.left) + 'px';
  pad.style.top = (pos.top - er.top) + 'px';

  // キャンバスは画素数から大きさが決まってしまうので、表示の大きさを明示する
  const barH = pad.querySelector('.pad-bar').offsetHeight;
  const cssW = w - 4, cssH = h - 4 - barH;   // 4 = 枠線 2px × 2
  padCanvas.style.width = cssW + 'px';
  padCanvas.style.height = cssH + 'px';
  S.pad.widthPx = cssW;
  S.pad.heightPx = cssH;
  const dpr = window.devicePixelRatio || 1;
  padCanvas.width = Math.round(cssW * dpr);
  padCanvas.height = Math.round(cssH * dpr);
  padCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  padCtx.lineCap = 'round';
  padCtx.lineJoin = 'round';
  padCtx.lineWidth = 3;
  padCtx.strokeStyle = COLORS[settings.author];
  padCtx.clearRect(0, 0, cssW, cssH);
  resetPadTimer();
  $('padHint').textContent = ctx.mode === 'rewrite' ? '書き直す内容を書く' : '書き終えたらペンを離す';
  renderDraft();
}

function resetPadTimer() {
  clearTimeout(padTimer);
  const fill = $('padTimerFill');
  fill.style.transition = 'none';
  fill.style.width = '0';
}

function startPadTimer() {
  resetPadTimer();
  const fill = $('padTimerFill');
  void fill.offsetWidth;   // transition をやり直すため
  fill.style.transition = `width ${settings.delay}s linear`;
  fill.style.width = '100%';
  padTimer = setTimeout(confirmPad, settings.delay * 1000);
}

function closePad() {
  resetPadTimer();
  S.pad = null;
  $('pad').classList.add('hidden');
  renderDraft();
}

function clearPad() {
  if (!S.pad) return;
  S.pad.strokes = [];
  S.pad.current = null;
  padCtx.clearRect(0, 0, S.pad.widthPx, S.pad.heightPx);
  resetPadTimer();
}

function confirmPad() {
  const pad = S.pad;
  if (!pad) return;
  closePad();
  let label;
  try {
    label = G.strokesToLabel(pad.strokes, pad.widthPx, settings.labelWidth / 100);
  } catch (err) {
    console.error(err);
    toast('手書きを保存できませんでした。もう一度書いてください');
    return;
  }
  if (!label) {
    if (pad.mode === 'new') toast('何も書かれていないので取り消しました');
    return;
  }
  if (pad.mode === 'new') {
    commit(null, newItem('note', {
      anchor: pad.anchor,
      box: G.placeLabel(pad.anchor, pad.end, label.w, label.h),
      strokes: label.strokes,
      lineWidth: label.lineWidth,
    }));
  } else {
    const before = S.items.get(pad.itemId);
    if (!before) return;
    commit(before, {
      ...before,
      box: G.replaceLabelSize(before.kind === 'note' ? before.anchor : null, before.box, label.w, label.h),
      strokes: label.strokes,
      lineWidth: label.lineWidth,
    });
  }
}

// 手書き欄の位置はペンを置いたときに1回だけ測る（点ごとに測ると遅くなる）
let padRect = null;
function padPoint(e) {
  return { x: e.clientX - padRect.left, y: e.clientY - padRect.top };
}

// なめらかに描く：前の2点の中点から中点へ、前の点を制御点にした曲線でつなぐ
function drawPadPoint(pts) {
  const n = pts.length;
  padCtx.beginPath();
  if (n === 1) {
    padCtx.moveTo(pts[0].x, pts[0].y);
    padCtx.lineTo(pts[0].x + 0.01, pts[0].y);
  } else if (n === 2) {
    padCtx.moveTo(pts[0].x, pts[0].y);
    padCtx.lineTo((pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2);
  } else {
    const a = pts[n - 3], b = pts[n - 2], c = pts[n - 1];
    padCtx.moveTo((a.x + b.x) / 2, (a.y + b.y) / 2);
    padCtx.quadraticCurveTo(b.x, b.y, (b.x + c.x) / 2, (b.y + c.y) / 2);
  }
  padCtx.stroke();
}

padCanvas.addEventListener('pointerdown', e => {
  if (!isDrawPointer(e) || !S.pad) return;
  e.preventDefault();
  padCanvas.setPointerCapture(e.pointerId);
  resetPadTimer();
  padRect = padCanvas.getBoundingClientRect();
  const p = padPoint(e);
  S.pad.current = [p];
  S.pad.pointerId = e.pointerId;
  drawPadPoint(S.pad.current);
});
padCanvas.addEventListener('pointermove', e => {
  if (!S.pad || !S.pad.current || e.pointerId !== S.pad.pointerId) return;
  const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
  for (const ev of (events.length ? events : [e])) {
    S.pad.current.push(padPoint(ev));
    drawPadPoint(S.pad.current);
  }
});
const padUp = e => {
  if (!S.pad || !S.pad.current || e.pointerId !== S.pad.pointerId) return;
  const pts = S.pad.current;
  if (pts.length >= 2) {   // 最後の中点から終点まで
    const a = pts[pts.length - 2], b = pts[pts.length - 1];
    padCtx.beginPath();
    padCtx.moveTo((a.x + b.x) / 2, (a.y + b.y) / 2);
    padCtx.lineTo(b.x, b.y);
    padCtx.stroke();
  }
  S.pad.strokes.push(pts);
  S.pad.current = null;
  startPadTimer();
};
padCanvas.addEventListener('pointerup', padUp);
padCanvas.addEventListener('pointercancel', padUp);
$('padDone').onclick = confirmPad;
$('padCancel').onclick = closePad;
$('padClear').onclick = clearPad;

/* 書きかけ（手書き欄・手書き記号）を確定する */
async function finishPending() {
  if (S.pad) confirmPad();
  if (S.ink) confirmInk();
}

/* ------------------------------------------------------------------ */
/* 選択とメニュー                                                      */
/* ------------------------------------------------------------------ */

function hitTest(p) {
  const tol = pxToPage(12);
  const list = pageItems().reverse();
  for (const it of list) {
    if (it.kind === 'note') {
      if (G.inBox(p, it.box, tol) || G.dist(p, it.anchor) < tol * 1.5) return it;
    } else if (G.inBox(p, itemBounds(it), tol)) {
      return it;
    }
  }
  return null;
}

/**
 * つかんで動かせる物。記号・手書き記号は本体、指摘はラベル部分だけ（指摘箇所の点は動かさない）。
 * 指摘箇所の近くから引出線を引けるよう、hitTest より当たり判定を狭くする。
 */
function hitGrab(p) {
  const m = pxToPage(6);
  for (const it of pageItems().reverse()) {
    const b = it.kind === 'note' ? it.box : itemBounds(it);
    if (G.inBox(p, b, m)) return it;
  }
  return null;
}

/** 位置だけをずらした写し */
function movedItem(orig, dx, dy) {
  if (orig.kind === 'stamp') return { ...orig, at: { x: orig.at.x + dx, y: orig.at.y + dy } };
  return { ...orig, box: { ...orig.box, x: orig.box.x + dx, y: orig.box.y + dy } };
}

let moveFrame = 0;
function previewMove(orig, from, to) {
  S.items.set(orig.id, movedItem(orig, to.x - from.x, to.y - from.y));
  hideMenu();
  if (!moveFrame) moveFrame = requestAnimationFrame(() => { moveFrame = 0; renderItems(); });
}

function finishMove(orig, from, to) {
  const after = movedItem(orig, to.x - from.x, to.y - from.y);
  S.items.set(orig.id, orig);
  commit(orig, after);
  select(orig.id);
}

function cancelMove(orig) {
  S.items.set(orig.id, orig);
  renderItems();
}

function handleTap(p) {
  const hit = hitTest(p);
  if (hit) select(hit.id);
  else if (S.selected) { S.selected = null; hideMenu(); renderItems(); }
}

function select(id) {
  S.selected = id;
  renderItems();
  const it = S.items.get(id);
  const menu = $('itemMenu');
  menu.querySelector('[data-act=rewrite]').classList.toggle('hidden', it.kind === 'stamp');
  menu.querySelector('[data-act=rotate]').classList.toggle('hidden', !(it.kind === 'stamp' && it.stamp === 'tri'));
  menu.classList.remove('hidden');
  const b = it.kind === 'note' ? it.box : itemBounds(it);
  const tl = toClient({ x: b.x, y: b.y });
  const br = toClient({ x: b.x + b.w, y: b.y + b.h });
  const er = $('editor').getBoundingClientRect();
  const vr = $('viewport').getBoundingClientRect();
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  let left = clamp((tl.x + br.x) / 2 - mw / 2, vr.left + 8, vr.right - 8 - mw);
  let top = tl.y - mh - 12;
  if (top < vr.top + 8) top = Math.min(br.y + 12, vr.bottom - 8 - mh);
  menu.style.left = (left - er.left) + 'px';
  menu.style.top = (top - er.top) + 'px';
}

function hideMenu() {
  $('itemMenu').classList.add('hidden');
}

$('itemMenu').addEventListener('click', e => {
  const act = e.target.dataset && e.target.dataset.act;
  const it = S.selected && S.items.get(S.selected);
  if (!act || !it) return;
  if (act === 'delete') {
    commit(it, { ...it, deleted: true });
    S.selected = null;
    hideMenu();
    renderItems();
    toast('削除しました（取消で戻せます）');
  } else if (act === 'smaller' || act === 'larger') {
    const f = act === 'larger' ? 1.25 : 0.8;
    const next = it.kind === 'stamp'
      ? { ...it, size: it.size * f }
      : { ...it, box: G.resizeLabel(it.kind === 'note' ? it.anchor : null, it.box, f) };
    commit(it, next);
    select(it.id);
  } else if (act === 'rotate') {
    commit(it, { ...it, dir: G.nextDir(it.dir) });
    select(it.id);
  } else if (act === 'rewrite') {
    hideMenu();
    openPad({ mode: 'rewrite', itemId: it.id });
  }
});

/* ------------------------------------------------------------------ */
/* 図面上のペンと指                                                    */
/* ------------------------------------------------------------------ */

const viewport = $('viewport');
const touches = new Map();     // 指（移動・拡大縮小用）
let gesture = null;            // { kind:'pan'|'pinch', ... }
let tapCand = null;            // 指のタップ候補
let pen = null;                // 書いている途中のペン

function isDrawPointer(e) {
  if (e.pointerType === 'pen') return true;
  if (e.pointerType === 'mouse') return e.button === 0 || (e.buttons & 1) === 1;
  if (e.pointerType === 'touch') return settings.fingerDraw && touches.size === 0 && !pen;
  return false;
}

function startGestureFromTouches() {
  const pts = [...touches.values()];
  if (pts.length === 1) {
    gesture = { kind: 'pan', x0: pts[0].x, y0: pts[0].y, tx0: S.view.tx, ty0: S.view.ty };
  } else if (pts.length >= 2) {
    const [a, b] = pts;
    gesture = {
      kind: 'pinch',
      d0: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      m0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      view0: { ...S.view },
    };
  } else {
    gesture = null;
  }
}

viewport.addEventListener('pointerdown', e => {
  if (e.pointerType === 'touch' && !(settings.fingerDraw && touches.size === 0 && !pen)) {
    // 指：移動と拡大縮小。ペンで書いている間の接触（手のひら）は無視
    if (pen && pen.type === 'pen') return;
    if (pen && pen.type === 'touch') {
      // 指で書く設定：二本目の指が付いたら、書きかけをやめて二本指の拡大縮小に切り替える
      touches.set(pen.id, { x: pen.lx, y: pen.ly });
      cancelPen();
    }
    if (gesture && gesture.kind === 'move') cancelMove(gesture.orig);   // 二本目の指：移動をやめて拡大縮小へ
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    viewport.setPointerCapture(e.pointerId);
    tapCand = touches.size === 1 ? { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now() } : null;
    startGestureFromTouches();
    // 選んでいる物を指1本でつかんだら、図面ではなくその物を動かす
    if (touches.size === 1 && S.selected) {
      const p = toPage(e.clientX, e.clientY);
      const hit = hitGrab(p);
      if (hit && hit.id === S.selected) gesture = { kind: 'move', orig: hit, from: p };
    }
    return;
  }
  if (e.pointerType === 'mouse' && e.button !== 0) {
    // マウスの中・右ボタンは移動（パソコンでの確認用）
    gesture = { kind: 'pan', x0: e.clientX, y0: e.clientY, tx0: S.view.tx, ty0: S.view.ty, mouse: e.pointerId };
    viewport.setPointerCapture(e.pointerId);
    return;
  }
  if (!isDrawPointer(e)) return;
  e.preventDefault();
  // ペンが付いたら、それまでの指の操作（手のひらの可能性）は打ち切る
  touches.clear();
  gesture = null;
  tapCand = null;
  hideMenu();
  if (S.pad) confirmPad();   // 手書き欄の外にペンを置いたら、すぐ確定して次へ
  viewport.setPointerCapture(e.pointerId);
  const p = toPage(e.clientX, e.clientY);
  let mode = STAMP_TYPES.includes(S.tool) ? 'stamp' : S.tool === 'ink' ? 'ink' : 'leader';
  // 置いてある印やラベルの上にペンを置いたら、つかむ（動かせば移動、離せば選択）
  const grab = mode === 'ink' ? null : hitGrab(p);
  if (grab) mode = 'grab';
  pen = { id: e.pointerId, type: e.pointerType, sx: e.clientX, sy: e.clientY, lx: e.clientX, ly: e.clientY, start: p, moved: false, mode, grab };
  if (mode === 'ink') inkPenDown(p);
  else if (mode === 'leader') { S.draft = { anchor: p, end: p }; }
});

viewport.addEventListener('pointermove', e => {
  if (pen && e.pointerId === pen.id) {
    pen.lx = e.clientX; pen.ly = e.clientY;
    if (Math.hypot(e.clientX - pen.sx, e.clientY - pen.sy) > TAP_SLOP) pen.moved = true;
    if (pen.mode === 'ink') {
      const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
      for (const ev of (events.length ? events : [e])) inkPenMove(toPage(ev.clientX, ev.clientY));
    } else if (pen.mode === 'leader' && S.draft) {
      S.draft.end = toPage(e.clientX, e.clientY);
      if (pen.moved) scheduleDraft();
    } else if (pen.mode === 'grab' && pen.moved) {
      previewMove(pen.grab, pen.start, toPage(e.clientX, e.clientY));
    }
    return;
  }
  if (gesture && gesture.mouse === e.pointerId) {
    S.view.tx = gesture.tx0 + (e.clientX - gesture.x0);
    S.view.ty = gesture.ty0 + (e.clientY - gesture.y0);
    applyView();
    return;
  }
  const t = touches.get(e.pointerId);
  if (!t) return;
  t.x = e.clientX; t.y = e.clientY;
  if (tapCand && tapCand.id === e.pointerId && Math.hypot(t.x - tapCand.x, t.y - tapCand.y) > TAP_SLOP) tapCand = null;
  if (!gesture) return;
  if (gesture.kind === 'move' && touches.size === 1) {
    if (!tapCand) previewMove(gesture.orig, gesture.from, toPage(t.x, t.y));
  } else if (gesture.kind === 'pan' && touches.size === 1) {
    S.view.tx = gesture.tx0 + (t.x - gesture.x0);
    S.view.ty = gesture.ty0 + (t.y - gesture.y0);
    applyView();
  } else if (gesture.kind === 'pinch' && touches.size >= 2) {
    const [a, b] = [...touches.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const r = viewport.getBoundingClientRect();
    const v0 = gesture.view0;
    const z = clamp(v0.z * d / gesture.d0, 0.3, 12);
    const px = (gesture.m0.x - r.left - v0.tx) / v0.z;
    const py = (gesture.m0.y - r.top - v0.ty) / v0.z;
    S.view = { z, tx: m.x - r.left - px * z, ty: m.y - r.top - py * z };
    applyView();
  }
});

function endPointer(e, cancelled) {
  if (pen && e.pointerId === pen.id) {
    const p = pen;
    pen = null;
    if (cancelled) { cancelPenState(p); return; }
    if (p.mode === 'grab') {
      if (p.moved) finishMove(p.grab, p.start, toPage(e.clientX, e.clientY));
      else select(p.grab.id);
    } else if (p.mode === 'stamp') {
      if (!p.moved) placeStamp(S.tool, p.start);
    } else if (p.mode === 'ink') {
      inkPenUp();
    } else if (p.mode === 'leader') {
      const d = S.draft;
      S.draft = null;
      const endC = toClient(d.end);
      const len = Math.hypot(endC.x - p.sx, endC.y - p.sy);
      if (!p.moved || len < LEADER_MIN) {
        renderDraft();
        handleTap(p.start);
      } else {
        openPad({ mode: 'new', anchor: d.anchor, end: d.end });
      }
    }
    return;
  }
  if (gesture && gesture.mouse === e.pointerId) { gesture = null; return; }
  if (!touches.has(e.pointerId)) return;
  if (gesture && gesture.kind === 'move' && touches.size === 1) {
    const g = gesture;
    touches.delete(e.pointerId);
    gesture = null;
    const moved = !tapCand;
    tapCand = null;
    if (cancelled) cancelMove(g.orig);
    else if (moved) finishMove(g.orig, g.from, toPage(e.clientX, e.clientY));
    return;
  }
  const wasTap = !cancelled && tapCand && tapCand.id === e.pointerId &&
    performance.now() - tapCand.t < 400 && touches.size === 1;
  touches.delete(e.pointerId);
  tapCand = null;
  startGestureFromTouches();
  if (wasTap) handleTap(toPage(e.clientX, e.clientY));
}

function cancelPenState(p) {
  if (p.mode === 'grab') cancelMove(p.grab);
  if (p.mode === 'leader') { S.draft = null; renderDraft(); }
  if (p.mode === 'ink' && S.ink) { S.ink.current = null; renderDraft(); }
}
function cancelPen() {
  if (!pen) return;
  const p = pen;
  pen = null;
  cancelPenState(p);
}

viewport.addEventListener('pointerup', e => endPointer(e, false));
viewport.addEventListener('pointercancel', e => endPointer(e, true));

viewport.addEventListener('wheel', e => {
  e.preventDefault();
  if (e.ctrlKey || e.metaKey) zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.01));
  else {
    S.view.tx -= e.deltaX;
    S.view.ty -= e.deltaY;
    applyView();
  }
}, { passive: false });

// iPad Safari が図面や手書き欄のタッチを自分で使わないようにする。
// これが無いと、ペンを止めたときの長押し判定や文字選択で線が途切れたり、書き始めが遅れたりする
for (const el of [viewport, padCanvas]) {
  for (const t of ['touchstart', 'touchmove', 'touchend']) {
    el.addEventListener(t, e => { if (e.cancelable) e.preventDefault(); }, { passive: false });
  }
}

// iPad Safari の拡大や長押しメニューを止める
['gesturestart', 'gesturechange', 'gestureend'].forEach(t => document.addEventListener(t, e => e.preventDefault()));
document.addEventListener('dblclick', e => e.preventDefault());
viewport.addEventListener('contextmenu', e => e.preventDefault());

/* ------------------------------------------------------------------ */
/* ボタン類                                                            */
/* ------------------------------------------------------------------ */

document.querySelectorAll('#tools .tool[data-tool]').forEach(b => {
  b.addEventListener('click', () => setTool(b.dataset.tool));
});
$('undoBtn').onclick = () => { finishPending(); undo(); };
$('fitBtn').onclick = fitView;
$('prevPage').onclick = () => goPage(S.page - 1);
$('nextPage').onclick = () => goPage(S.page + 1);
$('backBtn').onclick = async () => { await finishPending(); showHome(); };

function updateAuthorChip() {
  const chip = $('authorChip');
  chip.textContent = settings.author;
  chip.classList.toggle('b', settings.author === 'B');
}

function openSettings() {
  const dlg = $('settings');
  const f = dlg.querySelector('form');
  f.author.value = settings.author;
  f.delay.value = settings.delay;
  f.labelWidth.value = settings.labelWidth;
  f.stampSize.value = settings.stampSize;
  f.fingerDraw.checked = settings.fingerDraw;
  dlg.returnValue = '';
  dlg.showModal();
  setupPenTest();
}

/* ペンの確認：入力の種類、1秒あたりの点の数、筆圧を表示する（反応が悪いときの原因調べ用） */
const penTest = $('penTest');
const penCtx = penTest.getContext('2d');
let penStat = null;

function setupPenTest() {
  const dpr = window.devicePixelRatio || 1;
  penTest.width = Math.round(penTest.clientWidth * dpr);
  penTest.height = Math.round(penTest.clientHeight * dpr);
  penCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  penCtx.lineWidth = 2.5;
  penCtx.lineCap = 'round';
  penCtx.strokeStyle = COLORS[settings.author];
  $('penTestInfo').textContent = 'まだ書かれていません';
}

const TYPE_NAME = { pen: 'ペン（pen）', touch: '指と同じ扱い（touch）', mouse: 'マウス（mouse）' };

penTest.addEventListener('pointerdown', e => {
  e.preventDefault();
  penTest.setPointerCapture(e.pointerId);
  const r = penTest.getBoundingClientRect();
  penStat = { id: e.pointerId, type: e.pointerType, t0: performance.now(), events: 0, points: 0,
    coalesced: typeof e.getCoalescedEvents === 'function', pressure: e.pressure, r,
    last: { x: e.clientX - r.left, y: e.clientY - r.top } };
});
penTest.addEventListener('pointermove', e => {
  if (!penStat || e.pointerId !== penStat.id) return;
  const list = penStat.coalesced ? e.getCoalescedEvents() : [];
  const evs = list.length ? list : [e];
  penStat.events++;
  for (const ev of evs) {
    const p = { x: ev.clientX - penStat.r.left, y: ev.clientY - penStat.r.top };
    penCtx.beginPath();
    penCtx.moveTo(penStat.last.x, penStat.last.y);
    penCtx.lineTo(p.x, p.y);
    penCtx.stroke();
    penStat.last = p;
    penStat.points++;
    penStat.pressure = Math.max(penStat.pressure, ev.pressure);
  }
});
const penTestUp = e => {
  if (!penStat || e.pointerId !== penStat.id) return;
  const sec = Math.max(0.001, (performance.now() - penStat.t0) / 1000);
  const ok = penStat.type !== 'touch';   // touch と出るペンは、指と区別できない
  $('penTestInfo').innerHTML =
    `種類：${esc(TYPE_NAME[penStat.type] || penStat.type || '不明')}${ok ? '' : ' → 設定の「指でも書く」をオンにしてください'}<br>` +
    `1秒あたり：画面への通知 ${Math.round(penStat.events / sec)} 回、点 ${Math.round(penStat.points / sec)} 個<br>` +
    `細かい点の取得：${penStat.coalesced ? 'あり' : 'なし'}　筆圧：${penStat.pressure ? penStat.pressure.toFixed(2) : '取れない'}` +
    `${e.type === 'pointercancel' ? '<br>途中で線が切れました（iPad 側の操作に取られた）' : ''}`;
  penStat = null;
};
penTest.addEventListener('pointerup', penTestUp);
penTest.addEventListener('pointercancel', penTestUp);
for (const t of ['touchstart', 'touchmove']) penTest.addEventListener(t, e => { if (e.cancelable) e.preventDefault(); }, { passive: false });
$('settings').addEventListener('close', () => {
  const dlg = $('settings');
  if (dlg.returnValue !== 'save') return;
  const f = dlg.querySelector('form');
  const n = (v, lo, hi, d) => { const x = parseFloat(v); return Number.isFinite(x) ? clamp(x, lo, hi) : d; };
  settings = {
    ...settings,
    author: f.author.value === 'B' ? 'B' : 'A',
    delay: n(f.delay.value, 0.5, 10, DEFAULT_SETTINGS.delay),
    labelWidth: n(f.labelWidth.value, 2, 40, DEFAULT_SETTINGS.labelWidth),
    stampSize: n(f.stampSize.value, 0.5, 10, DEFAULT_SETTINGS.stampSize),
    fingerDraw: f.fingerDraw.checked,
  };
  saveSettings();
  updateAuthorChip();
  toast('設定を保存しました');
});
$('homeSettings').onclick = openSettings;
$('editorSettings').onclick = openSettings;

window.addEventListener('resize', () => {
  if (!S.prop || !S.pdfPage) return;
  const r = $('viewport').getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return;
  if (!S.baseW) {
    S.baseW = Math.round(r.width);
    layoutStage();
    renderItems();
    renderDraft();
  }
  fitView();
});

/* ------------------------------------------------------------------ */
/* 起動                                                                */
/* ------------------------------------------------------------------ */

function isIOS() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function init() {
  $('appVersion').textContent = ` v${VERSION}`;
  updateAuthorChip();
  if (isIOS() && !navigator.standalone) $('a2hs').classList.remove('hidden');
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(err => console.warn('service worker', err));
  }
  showHome();
}

init();

// 確認用（ブラウザのコンソールから状態を見る）
window.__tenken = { S, settings: () => settings, G };
