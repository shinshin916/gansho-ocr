// ふりがな欄の専用処理
// 実物の願書では、ふりがな欄は「細い・薄い・字の間隔が広い・上下の罫線や点線に文字がかかる」ため、
// 普通の「行を検出して読む」方式では字が抜け落ちやすい。そこで
//   1. 罫線・点線を、文字と交わる部分は残しながら消す
//   2. 薄い文字を濃くし、紙のムラは白に飛ばす
//   3. 1文字ずつに切り分ける(字の高さを基準に、すき間・幅から判断)
//   4. 1文字ずつ、かな専用モデルで読む
// という手順で読む。

function toGray(canvas) {
  const W = canvas.width, H = canvas.height;
  const d = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const g = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
  return { g, W, H };
}

function percentile(arr, p) {
  const s = Float32Array.from(arr).sort();
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}

// 1〜2: 罫線除去と濃淡の調整。戻り値は 0(黒)〜255(白)のグレースケール
export function cleanKanaImage(canvas, opts = {}) {
  const { g, W, H } = toGray(canvas);
  const bg = percentile(g, 0.6);
  const ink = percentile(g, 0.005);
  const th = ink + (bg - ink) * 0.6;
  const isDark = (v) => v < th;

  // 横線:欄の上下の罫線(実線)と点線。文字の横棒の行を誤って線と判定しないよう、
  //       「幅の30%以上(端の付近)/55%以上(中央)が黒い行」だけを線とみなす
  // 点線は文字より薄いことが多いので、線の判定には薄めのしきい値を使う
  const thLine = ink + (bg - ink) * 0.85;
  const lineRow = new Uint8Array(H);
  for (let y = 0; y < H; y++) {
    let n = 0;
    for (let x = 0; x < W; x++) if (g[y * W + x] < thLine) n++;
    const edge = y < H * 0.3 || y > H * 0.7;
    if (n / W > (edge ? 0.25 : 0.55)) lineRow[y] = 1;
  }
  const out = Float32Array.from(g);
  // 線の帯ごとに、「線の太さぶんしかない黒」だけを消す(字の線が上下に続く所は残す)
  for (let y = 0; y < H; y++) {
    if (!lineRow[y] || (y > 0 && lineRow[y - 1])) continue;
    let y2 = y; while (y2 < H - 1 && lineRow[y2 + 1]) y2++;
    const a = Math.max(0, y - 1), b = Math.min(H - 1, y2 + 1);
    for (let x = 0; x < W; x++) {
      let up = a; while (up > 0 && isDark(g[(up - 1) * W + x])) up--;
      let dn = b; while (dn < H - 1 && isDark(g[(dn + 1) * W + x])) dn++;
      // 線の行の中で、文字より薄い点(点線の点)は常に消す
      const extendsOut = (a - up) > 2 || (dn - b) > 2;
      if (!extendsOut) for (let yy = a; yy <= b; yy++) out[yy * W + x] = 255;
    }
    y = y2;
  }
  // 縦線(欄の右端など)
  for (let x = 0; x < W; x++) {
    let n = 0;
    for (let y = 0; y < H; y++) if (isDark(out[y * W + x])) n++;
    if (n / H > 0.6) for (let y = 0; y < H; y++) { out[y * W + x] = 255; if (x > 0) out[y * W + x - 1] = Math.max(out[y * W + x - 1], 200); if (x < W - 1) out[y * W + x + 1] = Math.max(out[y * W + x + 1], 200); }
  }
  // 濃淡:文字の線だけを基準にして、薄い文字を濃く・紙のムラは白にする
  const bg2 = percentile(out, 0.6);
  const strokes = [];
  for (let i = 0; i < W * H; i++) if (out[i] < bg2 - 25) strokes.push(out[i]);
  const ink2 = strokes.length > 20 ? percentile(strokes, 0.15) : ink;
  const hi2 = ink2 + (bg2 - ink2) * (opts.whiteCut ?? 0.75);
  const gamma = opts.gamma ?? 1.6;
  for (let i = 0; i < W * H; i++) {
    const v = (out[i] - ink2) / Math.max(1, hi2 - ink2);
    out[i] = v >= 1 ? 255 : Math.pow(Math.max(0, v), gamma) * 255;
  }
  if (opts.thicken) {
    // 細い線を少し太くする(周囲8マスの最小値)
    const t = Float32Array.from(out);
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      let m = t[y * W + x];
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) m = Math.min(m, t[(y + dy) * W + x + dx] * 0.5 + t[y * W + x] * 0.5);
      out[y * W + x] = m;
    }
  }
  removeSpecks(out, W, H);
  return { g: out, W, H };
}

// 小さな点(ゴミ・汚れ)を消す。濁点・半濁点は残るよう、ごく小さいものだけ
function removeSpecks(g, W, H) {
  const seen = new Uint8Array(W * H);
  const minArea = Math.max(6, Math.round(H * H * 0.0025));
  const stack = [];
  for (let i = 0; i < W * H; i++) {
    if (seen[i] || g[i] >= 160) continue;
    const comp = []; stack.push(i); seen[i] = 1;
    while (stack.length) {
      const p = stack.pop(); comp.push(p);
      const x = p % W, y = (p - x) / W;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const q = ny * W + nx;
        if (!seen[q] && g[q] < 160) { seen[q] = 1; stack.push(q); }
      }
    }
    let x0 = W, x1 = 0, y0 = H, y1 = 0;
    for (const p of comp) { const x = p % W, y = (p - x) / W; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    const nearEdge = y1 < H * 0.25 || y0 > H * 0.75;
    const lineFrag = (bh <= 5 && bw >= bh * 6 && nearEdge) || (bw <= 5 && bh >= H * 0.6);
    if (comp.length < minArea || lineFrag) for (const p of comp) g[p] = 255;
  }
}

// 3: 1文字ずつに切り分ける。戻り値は [{x0,x1,spaceBefore}] と文字の上下位置
export function segmentKana({ g, W, H }, core = null) {
  const DARK = 140;
  const row = new Int32Array(H), col = new Int32Array(W);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (g[y * W + x] < DARK) { row[y]++; col[x]++; }
  // 文字のある帯(上下):インクのある行のかたまりのうち、一番インクが多いものを中心に使う
  const rowMin = Math.max(1, Math.round(W * 0.002));
  const bands = [];
  for (let y = 0; y < H; y++) {
    if (row[y] < rowMin) continue;
    const last = bands[bands.length - 1];
    if (last && y - last.b <= 3) { last.b = y; last.mass += row[y]; } else bands.push({ a: y, b: y, mass: row[y] });
  }
  if (!bands.length) return { chars: [], top: 0, bot: H - 1 };
  // テンプレートで指定した本来の枠(core)の中にある帯を優先する。
  // 上下に広げて切り抜いているため、隣の欄(氏名など)の大きな字の一部が入ることがある
  const cT = core ? core[0] : 0, cB = core ? core[1] : H - 1;
  const inCore = (bd) => { let m = 0; for (let y = Math.max(bd.a, cT); y <= Math.min(bd.b, cB); y++) m += row[y]; return m; };
  const main = bands.reduce((m, x) => (inCore(x) > inCore(m) ? x : m));
  let top = main.a, bot = main.b;
  // 濁点など、本体のすぐ近くにある小さなかたまりは含める
  for (const bd of bands) {
    if (bd === main) continue;
    if (bd.b < top && top - bd.b <= (main.b - main.a) * 0.25) top = bd.a;
    if (bd.a > bot && bd.a - bot <= (main.b - main.a) * 0.25) bot = bd.b;
  }
  // 帯の外のインクは消す(上下の欄の文字のはみ出しなど)
  for (let y = 0; y < H; y++) if (y < top || y > bot) for (let x = 0; x < W; x++) { if (g[y * W + x] < DARK) col[x]--; g[y * W + x] = 255; }
  const h = Math.max(8, bot - top + 1);
  // 列の「インクあり」区間を集める
  let runs = [];
  for (let x = 0; x < W; x++) {
    if (col[x] > 0) { if (runs.length && x - runs[runs.length - 1].x1 <= 1) runs[runs.length - 1].x1 = x; else runs.push({ x0: x, x1: x }); }
  }
  // 同じ字の中のすき間(「い」「り」「は」など)をつなぐ
  const merged = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last && r.x0 - last.x1 < h * 0.22 && r.x1 - last.x0 < h * 1.15) last.x1 = r.x1; else merged.push({ ...r });
  }
  // 幅が広すぎる区間(2文字がくっついている)は、インクが一番少ない列で分ける
  const split = [];
  const splitRec = (s) => {
    const w = s.x1 - s.x0 + 1;
    if (w <= h * 1.4) { split.push(s); return; }
    let best = -1, bestV = Infinity;
    for (let x = Math.round(s.x0 + h * 0.55); x <= Math.min(s.x1 - h * 0.35, s.x0 + h * 1.25); x++) { if (col[x] < bestV) { bestV = col[x]; best = x; } }
    if (best < 0) { split.push(s); return; }
    split.push({ x0: s.x0, x1: best });
    splitRec({ x0: best + 1, x1: s.x1 });
  };
  merged.forEach(splitRec);
  // 細すぎる区間(字の一部)をとなりとつなぐ
  const segs = [];
  for (let i = 0; i < split.length; i++) {
    const s = split[i];
    const w = s.x1 - s.x0 + 1;
    const prev = segs[segs.length - 1], next = split[i + 1];
    if (w < h * 0.3) {
      const gp = prev ? s.x0 - prev.x1 : Infinity, gn = next ? next.x0 - s.x1 : Infinity;
      if (prev && gp <= gn && gp < h * 0.5 && s.x1 - prev.x0 < h * 1.35) { prev.x1 = s.x1; continue; }
      if (next && gn < h * 0.5 && next.x1 - s.x0 < h * 1.35) { next.x0 = s.x0; continue; }
    }
    segs.push({ ...s });
  }
  // 名字と名前の間などの大きなすき間 → 空白
  const gaps = segs.slice(1).map((s, i) => s.x0 - segs[i].x1);
  const medGap = gaps.length ? [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)] : 0;
  const chars = segs.map((s, i) => ({ ...s, spaceBefore: i > 0 && gaps[i - 1] > Math.max(h * 0.9, medGap * 2.2) }));
  return { chars, top, bot, h };
}

// 切り分けた1文字ぶんの画像(余白つき・正方形に近く)
function charCanvas({ g, W }, c, top, bot, h) {
  const pad = Math.round(h * 0.25);
  const cw = c.x1 - c.x0 + 1, chh = bot - top + 1;
  const side = Math.max(cw, chh);
  const outW = side + pad * 2, outH = chh + pad * 2;
  const canvas = document.createElement("canvas");
  canvas.width = outW; canvas.height = outH;
  const ctx = canvas.getContext("2d");
  const im = ctx.createImageData(outW, outH);
  im.data.fill(255);
  const ox = pad + Math.floor((side - cw) / 2);
  for (let y = top; y <= bot; y++) for (let x = c.x0; x <= c.x1; x++) {
    const v = g[y * W + x]; const o = ((y - top + pad) * outW + (x - c.x0 + ox)) * 4;
    im.data[o] = im.data[o + 1] = im.data[o + 2] = v;
  }
  ctx.putImageData(im, 0, 0);
  return canvas;
}

function lineCanvas({ g, W }, top, bot, x0, x1, h) {
  const pad = Math.round(h * 0.3);
  const outW = x1 - x0 + 1 + pad * 2, outH = bot - top + 1 + pad * 2;
  const canvas = document.createElement("canvas");
  canvas.width = outW; canvas.height = outH;
  const ctx = canvas.getContext("2d");
  const im = ctx.createImageData(outW, outH);
  im.data.fill(255);
  for (let y = top; y <= bot; y++) for (let x = x0; x <= x1; x++) {
    const v = g[y * W + x]; const o = ((y - top + pad) * outW + (x - x0 + pad)) * 4;
    im.data[o] = im.data[o + 1] = im.data[o + 2] = v;
  }
  ctx.putImageData(im, 0, 0);
  return canvas;
}

async function recognizeCanvases(engine, canvases) {
  const cv = engine.cv;
  const mats = canvases.map(c => cv.imread(c));
  try { return await engine.recModel.predict(cv, mats); }
  finally { mats.forEach(m => m.delete()); }
}

// 4: ふりがな欄を読む。戻り値 {text, confidence, chars}
export async function readKanaField(engine, canvas, { mode = "line", core = null, ...opts } = {}) {
  const clean = cleanKanaImage(canvas, opts);
  const seg = segmentKana(clean, core);
  if (!seg.chars.length) return { text: "", confidence: 0, chars: 0 };
  if (mode === "words") {
    // 大きなすき間(姓と名の間など)で区切り、語ごとに読む
    const words = [];
    for (const c of seg.chars) { if (!words.length || c.spaceBefore) words.push([c]); else words[words.length - 1].push(c); }
    const canv = words.map(w => lineCanvas(clean, seg.top, seg.bot, w[0].x0, w[w.length - 1].x1, seg.h));
    const rs = await recognizeCanvases(engine, canv);
    const text = rs.map(r => r.text).join(" ");
    const conf = rs.reduce((a, r) => a + r.score, 0) / rs.length;
    return { text, confidence: Math.round(conf * 1000) / 1000, chars: seg.chars.length, debug: { clean, seg } };
  }
  if (mode === "line") {
    const [r] = await recognizeCanvases(engine, [lineCanvas(clean, seg.top, seg.bot, seg.chars[0].x0, seg.chars[seg.chars.length - 1].x1, seg.h)]);
    return { text: r.text, confidence: r.score, chars: seg.chars.length, debug: { clean, seg } };
  }
  const canvases = seg.chars.map(c => charCanvas(clean, c, seg.top, seg.bot, seg.h));
  const rs = await recognizeCanvases(engine, canvases);
  let text = "", sum = 0;
  rs.forEach((r, i) => { if (seg.chars[i].spaceBefore) text += " "; text += r.text; sum += r.score; });
  return { text, confidence: Math.round(sum / rs.length * 1000) / 1000, chars: seg.chars.length, debug: { clean, seg } };
}

// デバッグ用:前処理後の画像に切れ目を描く
export function debugCanvas(clean, seg) {
  const { g, W, H } = clean;
  const c = document.createElement("canvas"); c.width = W; c.height = H;
  const ctx = c.getContext("2d"); const im = ctx.createImageData(W, H);
  for (let i = 0; i < W * H; i++) { im.data[i * 4] = im.data[i * 4 + 1] = im.data[i * 4 + 2] = g[i]; im.data[i * 4 + 3] = 255; }
  ctx.putImageData(im, 0, 0);
  ctx.strokeStyle = "red"; ctx.lineWidth = 1;
  for (const ch of seg.chars) ctx.strokeRect(ch.x0 + 0.5, seg.top + 0.5, ch.x1 - ch.x0, seg.bot - seg.top);
  return c;
}
