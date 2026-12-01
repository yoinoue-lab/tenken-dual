import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as G from '../js/geometry.js';

test('encode/decode は 1/1000 の精度で元に戻る', () => {
  const strokes = [
    [{ x: 0.1234, y: 0.5 }, { x: 0.2, y: 0.25 }, { x: 0.9999, y: 0.001 }],
    [{ x: 0.5, y: 0.5 }],
  ];
  const back = G.decodeStrokes(G.encodeStrokes(strokes));
  assert.equal(back.length, 2);
  assert.equal(back[0].length, 3);
  assert.equal(back[1].length, 1);
  strokes.forEach((s, i) => s.forEach((p, j) => {
    assert.ok(Math.abs(back[i][j].x - p.x) <= 0.0005);
    assert.ok(Math.abs(back[i][j].y - p.y) <= 0.0005);
  }));
});

test('encode は配列の入れ子を含まない文字列になる（Firestore に保存できる形）', () => {
  const s = G.encodeStrokes([[{ x: 0, y: 0 }, { x: 1, y: 1 }]]);
  assert.equal(typeof s, 'string');
  assert.equal(s, '0,0,1000,1000');
  assert.deepEqual(G.decodeStrokes(''), []);
});

test('間引きは直線上の点を落とし、角は残す', () => {
  const line = Array.from({ length: 50 }, (_, i) => ({ x: i, y: 0 }));
  assert.equal(G.simplify(line, 0.5).length, 2);
  const corner = [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 5 }, { x: 10, y: 10 }];
  const s = G.simplify(corner, 0.5);
  assert.deepEqual(s.map(p => [p.x, p.y]), [[0, 0], [10, 0], [10, 10]]);
});

test('手書き欄の幅いっぱいの字は、図面幅の labelWidth になる', () => {
  const padW = 600;
  const strokes = [[{ x: 6, y: 50 }, { x: 594, y: 50 }], [{ x: 300, y: 20 }, { x: 300, y: 80 }]];
  const label = G.strokesToLabel(strokes, padW, 0.1);
  // 書いた範囲 588px + 余白 6px×2 = 600px → 幅 0.1
  assert.ok(Math.abs(label.w - 0.1) < 1e-9);
  assert.ok(Math.abs(label.h - 0.1 * (72 / 600)) < 1e-9);
  // ローカル座標は 0〜1 に収まる
  for (const s of G.decodeStrokes(label.strokes)) for (const p of s) {
    assert.ok(p.x >= 0 && p.x <= 1);
    assert.ok(p.y >= 0 && p.y <= label.h / label.w + 1e-9);
  }
});

test('縮小しても、線の太さはページ幅の 0.0009 を下回らない', () => {
  const strokes = [[{ x: 10, y: 10 }, { x: 590, y: 90 }]];
  const label = G.strokesToLabel(strokes, 600, 0.05);
  assert.ok(label.lineWidth * label.w >= 0.0009 - 1e-12);
  const big = G.strokesToLabel(strokes, 600, 0.4, { linePx: 3 });
  // 十分大きいときは手書き欄での太さ（3px 相当）のまま
  // 書いた範囲 580px + 余白 6px×2 = 592px
  assert.ok(Math.abs(big.lineWidth - 3 / 592) < 1e-12);
});

test('何も書いていなければラベルを作らない', () => {
  assert.equal(G.strokesToLabel([], 600, 0.1), null);
});

test('手書き欄の幅が 0 なら、壊れたラベルを作らずに止まる', () => {
  const strokes = [[{ x: 10, y: 10 }, { x: 50, y: 50 }]];
  assert.throws(() => G.strokesToLabel(strokes, 0, 0.1));
  assert.throws(() => G.strokesToLabel(strokes, 600, NaN));
});

test('ラベルは引出線の終点に、指摘箇所と反対側へ付く', () => {
  const right = G.placeLabel({ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.2 }, 0.1, 0.02);
  assert.deepEqual(right, { x: 0.3, y: 0.19, w: 0.1, h: 0.02 });
  const left = G.placeLabel({ x: 0.5, y: 0.1 }, { x: 0.3, y: 0.2 }, 0.1, 0.02);
  assert.ok(Math.abs(left.x - 0.2) < 1e-12);
});

test('引出線の終点は、ラベルの指摘箇所に一番近い点', () => {
  const box = { x: 0.3, y: 0.19, w: 0.1, h: 0.02 };
  assert.deepEqual(G.nearestOnBox({ x: 0.1, y: 0.2 }, box), { x: 0.3, y: 0.2 });
  assert.deepEqual(G.nearestOnBox({ x: 0.35, y: 0.5 }, box), { x: 0.35, y: 0.21 });
});

test('三角は頂点が指定の向きを指す（▼▲◀▶）', () => {
  const at = { x: 0.5, y: 0.5 };
  const apex = dir => G.trianglePoints(at, 0.02, dir)[0];
  assert.ok(apex('down').y > at.y && Math.abs(apex('down').x - at.x) < 1e-12);
  assert.ok(apex('up').y < at.y);
  assert.ok(apex('left').x < at.x && Math.abs(apex('left').y - at.y) < 1e-12);
  assert.ok(apex('right').x > at.x);
  // 向きの無い古いデータは ▼
  assert.deepEqual(G.trianglePoints(at, 0.02), G.trianglePoints(at, 0.02, 'down'));
});

test('回転は 下→左→上→右→下 と一周する', () => {
  let d = 'down';
  const seen = [];
  for (let i = 0; i < 4; i++) { d = G.nextDir(d); seen.push(d); }
  assert.deepEqual(seen, ['left', 'up', 'right', 'down']);
  assert.equal(G.nextDir(undefined), 'left');
});

test('大きさを変えても、指摘箇所側の辺と縦の中心は動かない', () => {
  const anchor = { x: 0.1, y: 0.2 };
  const box = { x: 0.3, y: 0.19, w: 0.1, h: 0.02 };
  const big = G.resizeLabel(anchor, box, 2);
  assert.ok(Math.abs(big.x - 0.3) < 1e-12);
  assert.ok(Math.abs(big.y + big.h / 2 - 0.2) < 1e-12);
  const leftAnchor = { x: 0.6, y: 0.2 };
  const big2 = G.resizeLabel(leftAnchor, box, 2);
  assert.ok(Math.abs(big2.x + big2.w - 0.4) < 1e-12);
});
