// 座標と手書き線の計算（画面に依存しない純粋な関数だけを置く）
//
// ページ座標：ページの幅を 1 とした単位。x は 0〜1、y は 0〜(高さ/幅)。
// 縦横で同じ単位なので、ラベルや記号が歪まない。

/** 2点間の距離 */
export function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** 点 p と線分 a-b の距離 */
function distToSegment(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return dist(p, a);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/**
 * 点の間引き（Ramer–Douglas–Peucker）。
 * eps より細かい揺れを落とし、形は保つ。
 */
export function simplify(points, eps) {
  if (points.length <= 2) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop();
    let maxD = 0, idx = -1;
    for (let i = s + 1; i < e; i++) {
      const d = distToSegment(points[i], points[s], points[e]);
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > eps && idx > 0) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/** すべての線を囲む矩形。点がなければ null */
export function bbox(strokes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of strokes) for (const p of s) {
    if (p.x < x0) x0 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.x > x1) x1 = p.x;
    if (p.y > y1) y1 = p.y;
  }
  if (x0 === Infinity) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

const Q = 1000; // 量子化の細かさ（ローカル単位 1 を 1000 分割）

/**
 * 線の配列を短い文字列にする。
 * 各点を 1/1000 単位の整数にし、2点目以降は前の点との差を書く。
 * 線どうしは "|" で区切る。Firestore は配列の入れ子を持てないため文字列にする。
 */
export function encodeStrokes(strokes) {
  return strokes
    .filter(s => s.length > 0)
    .map(s => {
      const out = [];
      let px = 0, py = 0;
      s.forEach((p, i) => {
        const x = Math.round(p.x * Q), y = Math.round(p.y * Q);
        if (i === 0) out.push(x, y);
        else out.push(x - px, y - py);
        px = x; py = y;
      });
      return out.join(',');
    })
    .join('|');
}

/** encodeStrokes の逆 */
export function decodeStrokes(str) {
  if (!str) return [];
  return str.split('|').map(part => {
    const n = part.split(',').map(Number);
    const pts = [];
    let x = 0, y = 0;
    for (let i = 0; i + 1 < n.length; i += 2) {
      if (i === 0) { x = n[0]; y = n[1]; }
      else { x += n[i]; y += n[i + 1]; }
      pts.push({ x: x / Q, y: y / Q });
    }
    return pts;
  });
}

/** 点列を、なめらかな SVG パスにする（pdf-editor の処理を流用） */
export function pointsToPath(points) {
  if (points.length === 0) return '';
  const f = v => +v.toFixed(4);
  if (points.length === 1) {
    const p = points[0];
    return `M${f(p.x)} ${f(p.y)}l0 0.0001`;
  }
  let d = `M${f(points[0].x)} ${f(points[0].y)}`;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1], cur = points[i];
    d += `Q${f(prev.x)} ${f(prev.y)} ${f((prev.x + cur.x) / 2)} ${f((prev.y + cur.y) / 2)}`;
  }
  const last = points[points.length - 1];
  d += `L${f(last.x)} ${f(last.y)}`;
  return d;
}

/** 矩形の上で、点 p に一番近い点（引出線の終点） */
export function nearestOnBox(p, box) {
  return {
    x: Math.max(box.x, Math.min(box.x + box.w, p.x)),
    y: Math.max(box.y, Math.min(box.y + box.h, p.y)),
  };
}

/** 三角の向き。回転ボタンは時計回りに 下→左→上→右 と回す */
export const TRI_DIRS = ['down', 'left', 'up', 'right'];

export function nextDir(dir) {
  const i = Math.max(0, TRI_DIRS.indexOf(dir));   // 向きの無い古いデータは ▼ 扱い
  return TRI_DIRS[(i + 1) % TRI_DIRS.length];
}

/**
 * 塗りつぶし三角の3頂点。中心 at、大きさ s（外接する正方形の一辺）、向き dir は頂点の向き。
 * 'down' = ▼、'up' = ▲、'left' = ◀、'right' = ▶。向きが無い古いデータは ▼ とする。
 */
export function trianglePoints(at, s, dir = 'down') {
  const h = s * 0.87, b = s / 2;
  const { x, y } = at;
  switch (dir) {
    case 'up':    return [{ x, y: y - h / 2 }, { x: x + b, y: y + h / 2 }, { x: x - b, y: y + h / 2 }];
    case 'left':  return [{ x: x - h / 2, y }, { x: x + h / 2, y: y - b }, { x: x + h / 2, y: y + b }];
    case 'right': return [{ x: x + h / 2, y }, { x: x - h / 2, y: y - b }, { x: x - h / 2, y: y + b }];
    default:      return [{ x, y: y + h / 2 }, { x: x - b, y: y - h / 2 }, { x: x + b, y: y - h / 2 }];
  }
}

/** 点が矩形（余白 m 付き）の中にあるか */
export function inBox(p, box, m = 0) {
  return p.x >= box.x - m && p.x <= box.x + box.w + m &&
         p.y >= box.y - m && p.y <= box.y + box.h + m;
}

/**
 * 手書き欄の線（欄のピクセル座標）から、図面に載せるラベルを作る。
 *
 * - padWidthPx の幅いっぱいに書いた字が、ページ幅の labelWidth になる縮尺で縮める
 * - 書いた範囲だけを切り出す（余白 pad の分だけ広げる）
 * - 返す strokes はラベル内のローカル座標（ラベル幅 = 1）
 */
export function strokesToLabel(padStrokes, padWidthPx, labelWidth, opts = {}) {
  if (!(padWidthPx > 0) || !(labelWidth > 0)) throw new Error('手書き欄の幅か縮小後の幅が正しくない');
  const margin = opts.margin ?? 6;     // 切り出し時の余白（px）
  const eps = opts.eps ?? 0.6;         // 間引きの細かさ（px）
  const linePx = opts.linePx ?? 3;     // 手書き欄での線の太さ（px）
  const thinned = padStrokes.map(s => simplify(s, eps)).filter(s => s.length > 0);
  const b = bbox(thinned);
  if (!b) return null;
  const minSide = 12;
  const bw = Math.max(b.w, minSide) + margin * 2;
  const bh = Math.max(b.h, minSide) + margin * 2;
  const ox = b.x - margin - (Math.max(b.w, minSide) - b.w) / 2;
  const oy = b.y - margin - (Math.max(b.h, minSide) - b.h) / 2;
  const local = thinned.map(s => s.map(p => ({ x: (p.x - ox) / bw, y: (p.y - oy) / bw })));
  const w = labelWidth * (bw / padWidthPx);
  // 縮小しても印刷で読めるよう、線の太さはページ幅の minLine（初期値 0.0009 ≒ A3で0.38mm）を下限にする
  const minLine = opts.minLine ?? 0.0009;
  return {
    w,
    h: w * (bh / bw),
    lineWidth: Math.max(linePx / bw, minLine / w),   // ローカル単位（ラベル幅 = 1）での線の太さ
    strokes: encodeStrokes(local),
  };
}

/**
 * ラベルの置き場所。引出線の終点 end に、ラベルの左辺中央（終点が指摘箇所より左なら右辺中央）を合わせる。
 */
export function placeLabel(anchor, end, w, h) {
  const right = end.x >= anchor.x;
  return { x: right ? end.x : end.x - w, y: end.y - h / 2, w, h };
}

/**
 * ラベルの大きさを変える。指摘箇所に近い側の辺と縦の中心は動かさない。
 */
export function resizeLabel(anchor, box, factor) {
  const w = box.w * factor, h = box.h * factor;
  const cy = box.y + box.h / 2;
  const rightSide = box.x + box.w / 2 >= (anchor ? anchor.x : box.x);
  const x = anchor ? (rightSide ? box.x : box.x + box.w - w) : box.x + (box.w - w) / 2;
  return { x, y: cy - h / 2, w, h };
}

/**
 * 書き直し：新しい幅・高さで、元のラベルと同じ側に付ける。
 */
export function replaceLabelSize(anchor, box, w, h) {
  const cy = box.y + box.h / 2;
  if (!anchor) return { x: box.x, y: cy - h / 2, w, h };
  const rightSide = box.x + box.w / 2 >= anchor.x;
  return { x: rightSide ? box.x : box.x + box.w - w, y: cy - h / 2, w, h };
}
