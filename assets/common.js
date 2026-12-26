// 願書OCR(ブラウザ完結版)共通処理
// ・LLM / クラウドAIは使いません。OCRエンジンは PaddleOCR(PP-OCRv5)を
//   ブラウザ内(WebAssembly)で動かします。
// ・PDF・画像・読み取り結果はこのブラウザの中だけで処理され、外部へは送信されません。
//   (各ページの Content-Security-Policy で、このサイト以外への通信自体を禁止しています)

import { PaddleOCR } from "../vendor/ocr/engine-entry.js";
import * as pdfjsLib from "../vendor/pdfjs/pdf.min.mjs";
import { readKanaField } from "./kana-line.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;

export const PROCESS_DPI = 300;
// 調査用:ブラウザのコンソールで localStorage.setItem("gansho_debug","1") とすると、ふりがなの候補を表示
const DEBUG = (() => { try { return localStorage.getItem("gansho_debug") === "1"; } catch { return false; } })();   // OCR用の描画解像度(Python版と同じ)
export const PREVIEW_MAX_SIDE = 1400;

// ---------------- 共通UI ----------------
export function showStatus(el, msg, cls) {
  el.style.display = "block";
  el.className = "status " + cls;
  el.textContent = msg;
}

export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------------- PDF ----------------
let sharedPdfWorker = null;   // 500ファイル開いてもワーカーは1つだけ使い回す

export async function openPdf(file) {
  if (!sharedPdfWorker) sharedPdfWorker = new pdfjsLib.PDFWorker();
  const data = new Uint8Array(await file.arrayBuffer());
  return pdfjsLib.getDocument({ data, isEvalSupported: false, worker: sharedPdfWorker }).promise;
}

export async function closePdf(doc) {
  try { await doc?.loadingTask?.destroy(); } catch { /* noop */ }
}

export async function countPdfPages(file) {
  const doc = await openPdf(file);
  const n = doc.numPages;
  await closePdf(doc);
  return n;
}

// pageIndex は0始まり。scaleは「PDFの1pt(=1/72インチ)を何pxにするか」
export async function renderPage(pdf, pageIndex, scale) {
  const page = await pdf.getPage(pageIndex + 1);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  page.cleanup();
  return canvas;
}

export function renderPageAtDpi(pdf, pageIndex, dpi = PROCESS_DPI) {
  return renderPage(pdf, pageIndex, dpi / 72);
}

export async function renderPreview(pdf, pageIndex = 0) {
  const page = await pdf.getPage(pageIndex + 1);
  const vp = page.getViewport({ scale: 1 });
  const scale = Math.min(PREVIEW_MAX_SIDE / Math.max(vp.width, vp.height), 150 / 72 * 2);
  return renderPage(pdf, pageIndex, scale);
}

// テンプレートの割合座標(xf,yf,wf,hf)で切り出す
export function cropField(pageCanvas, field, { padY = 0 } = {}) {
  const W = pageCanvas.width, H = pageCanvas.height;
  const py = Math.round(field.hf * H * padY);
  const x = Math.max(0, Math.round(field.xf * W));
  const y = Math.max(0, Math.round(field.yf * H) - py);
  const w = Math.max(1, Math.min(W - x, Math.round(field.wf * W)));
  const h = Math.max(1, Math.min(H - y, Math.round(field.hf * H) + py * 2));
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(pageCanvas, x, y, w, h, 0, 0, w, h);
  return c;
}

export function releaseCanvas(c) {
  if (c) { c.width = 0; c.height = 0; }
}

// ---------------- 自動位置合わせ(学校ごとの印刷ズレ補正) ----------------
// 同じ様式でも、作成した学校の印刷システムによって、罫線の位置・大きさが
// 微妙にずれることがある。テンプレート作成時に検出した「罫線の外枠」と、実際に読み込む
// ページごとの「罫線の外枠」を比較し、そのズレの分だけ全項目の座標を自動的に
// 伸縮・平行移動して補正する(学校ごとにテンプレートを作り直す必要をなくすための仕組み)。
function computeGridLines(canvas) {
  const w = canvas.width, h = canvas.height;
  const octx = canvas.getContext("2d", { willReadFrequently: true });
  const { data } = octx.getImageData(0, 0, w, h);
  const lum = new Float32Array(w * h);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    lum[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }
  const rowSum = new Float64Array(h), colSum = new Float64Array(w);
  for (let y = 0; y < h; y++) {
    let s = 0; const base = y * w;
    for (let x = 0; x < w; x++) if (lum[base + x] < 128) s++;
    rowSum[y] = s;
  }
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = 0; y < h; y++) if (lum[y * w + x] < 128) s++;
    colSum[x] = s;
  }
  const rowMax = Math.max(1, ...rowSum), colMax = Math.max(1, ...colSum);
  const rowThresh = rowMax * 0.6, colThresh = colMax * 0.6;
  const rowIdx = []; for (let y = 0; y < h; y++) if (rowSum[y] > rowThresh) rowIdx.push(y);
  const colIdx = []; for (let x = 0; x < w; x++) if (colSum[x] > colThresh) colIdx.push(x);
  const group = (indices, gap) => {
    const groups = []; let cur = [];
    for (const v of indices) {
      if (cur.length && v - cur[cur.length - 1] > gap) { groups.push(cur); cur = []; }
      cur.push(v);
    }
    if (cur.length) groups.push(cur);
    return groups.map(g => Math.round(g.reduce((a, b) => a + b, 0) / g.length));
  };
  return { rowLines: group(rowIdx, 3), colLines: group(colIdx, 3), w, h };
}

// ページ全体の罫線から、表の「外枠」を割合座標(0〜1)で検出する。
// 罫線が少なすぎて検出できない場合は null を返す。
export function detectFrame(canvas) {
  const { rowLines, colLines, w, h } = computeGridLines(canvas);
  if (rowLines.length < 2 || colLines.length < 2) return null;
  return {
    fx0: colLines[0] / w, fy0: rowLines[0] / h,
    fx1: colLines[colLines.length - 1] / w, fy1: rowLines[rowLines.length - 1] / h,
  };
}

// テンプレートの基準枠(refFrame)と、実際のページで検出した枠(pageFrame)のズレから、
// 項目座標(xf/yf/wf/hf)をページごとに自動補正する。
// 基準枠が無い/このページで検出できない場合は、補正せず元の座標のまま返す(後方互換)。
export function alignFieldsToFrame(fields, refFrame, pageCanvas) {
  if (!refFrame) return { fields, aligned: false };
  const refW = refFrame.fx1 - refFrame.fx0, refH = refFrame.fy1 - refFrame.fy0;
  if (!(refW > 0.05) || !(refH > 0.05)) return { fields, aligned: false };
  const pageFrame = detectFrame(pageCanvas);
  if (!pageFrame) return { fields, aligned: false };
  const pageW = pageFrame.fx1 - pageFrame.fx0, pageH = pageFrame.fy1 - pageFrame.fy0;
  if (!(pageW > 0.05) || !(pageH > 0.05)) return { fields, aligned: false };
  const mapped = fields.map(f => {
    const relX = (f.xf - refFrame.fx0) / refW;
    const relY = (f.yf - refFrame.fy0) / refH;
    return {
      ...f,
      xf: pageFrame.fx0 + relX * pageW,
      yf: pageFrame.fy0 + relY * pageH,
      wf: (f.wf / refW) * pageW,
      hf: (f.hf / refH) * pageH,
    };
  });
  return { fields: mapped, aligned: true };
}

// ---------------- OCRエンジン ----------------
export function createOcrEngine(detName, recName) {
  return PaddleOCR.create({
    textDetectionModelName: detName,
    textRecognitionModelName: recName,
    textDetectionModelAsset: { url: new URL(`../models/${detName}.tar`, import.meta.url).href },
    textRecognitionModelAsset: { url: new URL(`../models/${recName}.tar`, import.meta.url).href },
    ortOptions: { backend: "wasm", wasmPaths: new URL("../vendor/ort/", import.meta.url).href },
  });
}

let ocrPromise = null;

export function getOcr() {
  if (!ocrPromise) {
    // PP-OCRv6 small:日本語の手書き風テストで v5 mobile の約半分の誤り率(速度は約1.25倍)
    ocrPromise = createOcrEngine("PP-OCRv6_small_det", "PP-OCRv6_small_rec")
      .catch(err => { ocrPromise = null; throw err; });
  }
  return ocrPromise;
}

// 中国語の字形(簡体字・日本では使わない繁体字)で出てしまった字を日本の字形に直す。
// ※ 髙・齋・邊・濱・﨑・澤・廣・德・榮・惠・龍など、日本の人名で使われる旧字体は変換しない
const CN_TO_JP = {
  "內": "内", "黑": "黒", "戶": "戸", "鄉": "郷", "吳": "呉", "姬": "姫", "靑": "青", "淸": "清",
  "硏": "研", "敎": "教", "綠": "緑", "錄": "録", "卽": "即", "旣": "既", "晚": "晩", "兩": "両",
  "岛": "島", "县": "県", "东": "東", "门": "門", "马": "馬", "长": "長", "冈": "岡", "广": "広",
  "泽": "沢", "滨": "浜", "桥": "橋", "边": "辺", "宫": "宮", "鸟": "鳥", "树": "樹", "华": "華",
  "爱": "愛", "优": "優", "乐": "楽", "杨": "楊", "张": "張", "陈": "陳", "郑": "鄭", "赵": "趙",
  "孙": "孫", "丰": "豊", "荣": "栄", "龙": "龍", "园": "園", "图": "図", "实": "実",
  "铁": "鉄", "银": "銀", "钢": "鋼", "镇": "鎮", "陆": "陸", "阳": "陽", "阴": "陰", "际": "際",
  "队": "隊", "间": "間", "关": "関", "开": "開", "绿": "緑", "纪": "紀", "红": "紅",
  "织": "織", "绘": "絵", "结": "結", "丽": "麗", "义": "義", "达": "達", "过": "過",
  "这": "這", "进": "進", "远": "遠", "连": "連", "选": "選", "尔": "爾", "们": "們", "伦": "倫",
  "传": "伝", "伟": "偉", "侧": "側", "储": "儲", "师": "師", "帅": "帥", "带": "帯",
};
const CN_RE = new RegExp(Object.keys(CN_TO_JP).sort((a, b) => b.length - a.length).join("|"), "g");

// カタカナの間に紛れた「八 力 口 工 夕 卜 二 ナ(漢字)」などをカタカナに直す(例:八イツ → ハイツ)
// ※「ノ」「ヶ」「ヵ」は地名・人名で漢字と並ぶ(八ヶ岳・二ノ宮など)ので判定に使わない
const KANJI_TO_KATA = { "八": "ハ", "力": "カ", "口": "ロ", "工": "エ", "夕": "タ", "卜": "ト", "二": "ニ", "才": "オ" };
const KATA = "[ァ-ネハ-ヴヷ-ヺー]";

// 全角英数・全角ハイフンを半角に統一(NFKC)し、よくある誤読パターンを補正する
export function normalizeText(s) {
  let t = String(s ?? "").normalize("NFKC");
  // 数字に挟まれた「一」「ー」「―」などは番地のハイフンの誤読 → 半角「-」
  t = t.replace(/(?<=\d)\s*[一ーｰ―‐−—–-]\s*(?=\d)/g, "-");
  // カタカナの後ろの「一」「-」「―」などは長音「ー」の誤読(例:コ一ポ・コ-ポ → コーポ)
  t = t.replace(/(?<=[ァ-ネハ-ヴヷ-ヺ])[一―‐−—–-](?=[ァ-ネハ-ヴヷ-ヺー]|$)/g, "ー");
  // カタカナに隣接する紛らわしい漢字 → カタカナ
  t = t.replace(new RegExp(`[八力口工夕卜二才](?=${KATA})|(?<=${KATA})[八力口工夕卜二才]`, "g"), ch => KANJI_TO_KATA[ch]);
  // 中国語の字形 → 日本の字形
  t = t.replace(CN_RE, m => CN_TO_JP[m]);
  return t.trim();
}

// ---- ふりがな用の補正 ----
// 小さい「ゃゅょ」は「き・し・ち…」などイ段の後ろにしか来ない。「っ」は語の先頭・末尾には来ない。
// ありえない位置の小書き文字は、手書きの大きい字を小さく読んだものとみなして直す
const I_ROW = new Set([..."きしちにひみりぎじぢびぴ"]);
const SMALL_TO_LARGE = { "ゃ": "や", "ゅ": "ゆ", "ょ": "よ", "っ": "つ", "ぁ": "あ", "ぃ": "い", "ぅ": "う", "ぇ": "え", "ぉ": "お", "ゎ": "わ" };
function fixSmallKana(t) {
  const ch = [...t];
  for (let i = 0; i < ch.length; i++) {
    const c = ch[i], prev = i > 0 ? ch[i - 1] : " ", next = i < ch.length - 1 ? ch[i + 1] : " ";
    if ("ゃゅょ".includes(c) && !I_ROW.has(prev)) ch[i] = SMALL_TO_LARGE[c];
    else if (c === "っ" && (prev === " " || next === " " || !/[ぁ-ゖ]/.test(prev) || !/[ぁ-ゖ]/.test(next))) ch[i] = "つ";
    else if ("ぁぃぅぇぉゎ".includes(c)) ch[i] = SMALL_TO_LARGE[c];
  }
  return ch.join("");
}
// mode: "hira"(ひらがなで出力) / "kata"(カタカナで出力)
const KANA_LOOKALIKE = { "力": "カ", "口": "ロ", "二": "ニ", "工": "エ", "夕": "タ", "卜": "ト", "八": "ハ", "一": "ー", "才": "オ", "千": "チ", "丶": "、" };
export function normalizeKana(s, mode = "hira") {
  let t = String(s ?? "");
  // 離れて読まれた濁点・半濁点を前の字にくっつける(か゛→が、は゜→ぱ)
  t = t.replace(/[゛ﾞ]/g, "\u3099").replace(/[゜ﾟ]/g, "\u309A");
  t = t.normalize("NFKC");
  t = t.replace(/[力口二工夕卜八一才千]/g, ch => KANA_LOOKALIKE[ch]);
  // ひらがなで小書き文字の位置を判定してから、指定の字種にそろえる
  t = t.replace(/[ァ-ヶ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60));
  t = fixSmallKana(t);
  if (mode === "hira") {
  } else {
    t = t.replace(/[ぁ-ゖ]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 0x60));
  }
  t = t.replace(/[\s　]+/g, " ").trim();
  return t;
}

function polyBox(poly) {
  const xs = poly.map(p => (Array.isArray(p) ? p[0] : p.x));
  const ys = poly.map(p => (Array.isArray(p) ? p[1] : p.y));
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
}

// 切り出した1項目の画像をOCRし、{text, confidence} を返す
export async function ocrCanvas(canvas, engine = null, params = undefined) {
  const ocr = engine || await getOcr();
  const [res] = await ocr.predict(canvas, params);
  const items = (res?.items || []).filter(it => it.text && it.text.trim());
  if (items.length === 0) return { text: "", confidence: 0 };

  // 行ごとにまとめ(上→下)、行の中は左→右に並べる
  const boxes = items.map(it => ({ it, b: polyBox(it.poly) }));
  boxes.sort((a, b) => (a.b.y0 + a.b.y1) / 2 - (b.b.y0 + b.b.y1) / 2);
  const lines = [];
  for (const bx of boxes) {
    const cy = (bx.b.y0 + bx.b.y1) / 2;
    const h = bx.b.y1 - bx.b.y0;
    const line = lines.find(l => Math.abs(l.cy - cy) < Math.max(h, l.h) * 0.5);
    if (line) line.items.push(bx); else lines.push({ cy, h, items: [bx] });
  }
  const text = lines.map(l => l.items.sort((a, b) => a.b.x0 - b.b.x0).map(x => x.it.text).join("")).join("");
  const conf = items.reduce((s, it) => s + it.score, 0) / items.length;
  return { text: normalizeText(text), raw: text, confidence: Math.round(conf * 1000) / 1000 };
}

// ---------------- 郵便番号辞書 ----------------
// 日本郵便「郵便番号データ」(KEN_ALL.CSV / utf_ken_all.csv)形式
let zipDict = null;      // Map<7桁, 住所>
let zipSource = "";

export function getZipDict() { return zipDict; }
export function getZipSource() { return zipSource; }

function decodeCsvBytes(buf) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf); }
  catch { return new TextDecoder("shift_jis").decode(buf); }
}

function parseCsvLine(line) {
  const out = []; let cur = ""; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

function cleanTown(town) {
  let t = town || "";
  if (t === "以下に掲載がない場合" || t.endsWith("の次に番地がくる場合") || t.endsWith("一円")) return "";
  const p = t.indexOf("（");
  if (p >= 0) t = t.slice(0, p);
  return t;
}

export function parseZipCsv(buf) {
  const text = decodeCsvBytes(buf);
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const r = parseCsvLine(line);
    if (r.length < 9) continue;
    const zip = r[2].trim();
    if (!/^\d{7}$/.test(zip) || map.has(zip)) continue;
    map.set(zip, r[6] + r[7] + cleanTown(r[8]));
  }
  return map;
}

// --- IndexedDB(このブラウザ内だけに保存)---
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("gansho-ocr", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("kv");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbGet(key) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const r = db.transaction("kv").objectStore("kv").get(key);
    r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
  });
}
async function idbSet(key, val) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("kv", "readwrite");
    tx.objectStore("kv").put(val, key);
    tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
  });
}

// 起動時の自動読み込み:①サイトに置いた zipcode.csv → ②以前このブラウザに保存した辞書
export async function autoLoadZipDict() {
  try {
    const res = await fetch(new URL("../zipcode.csv", import.meta.url).href, { cache: "no-cache" });
    if (res.ok) {
      zipDict = parseZipCsv(await res.arrayBuffer());
      if (zipDict.size > 0) { zipSource = "サイトの zipcode.csv"; return zipDict.size; }
    }
  } catch { /* 置いていなければ何もしない */ }
  try {
    const saved = await idbGet("zipDict");
    if (saved instanceof Map && saved.size > 0) { zipDict = saved; zipSource = "このブラウザに保存済みの辞書"; return zipDict.size; }
  } catch { /* IndexedDBが使えない環境 */ }
  zipDict = null; zipSource = "";
  return 0;
}

export async function loadZipFromFile(file) {
  const map = parseZipCsv(await file.arrayBuffer());
  if (map.size === 0) throw new Error("郵便番号データとして読み取れませんでした(KEN_ALL.CSV形式か確認してください)");
  zipDict = map; zipSource = "選択したファイル";
  try { await idbSet("zipDict", map); zipSource = "選択したファイル(このブラウザに保存済み)"; } catch { /* 保存できなくても今回は使える */ }
  return map.size;
}

export function extractZip(text) {
  const t = normalizeText(text);
  const m = t.match(/(\d{3})\s*-?\s*(\d{4})(?!\d)/);
  if (m) return m[1] + m[2];
  const digits = t.replace(/\D/g, "");
  return digits.length === 7 ? digits : "";
}

export function lookupZip(text) {
  if (!zipDict) return "";
  const z = extractZip(text);
  return z ? (zipDict.get(z) || "") : "";
}

// ---------------- 郵便番号による住所補正 ----------------
// 郵便番号から引いた正式住所(都道府県+市区町村+町域)と、OCRした住所の
// 一番長く一致する部分を探し、その後ろ(丁目・番地・建物名)だけをOCR結果から継ぎ足す
function longestCommonBlock(a, b) {
  let best = { size: 0, aEnd: 0, bEnd: 0 };
  const prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = a[i - 1] === b[j - 1] ? diag + 1 : 0;
      if (prev[j] > best.size) best = { size: prev[j], aEnd: i, bEnd: j };
      diag = tmp;
    }
  }
  return best;
}

export function correctAddressWithZip(ocrAddress, officialAddress) {
  if (!officialAddress || !ocrAddress) return { corrected: "", matchRatio: 0, needsReview: true };
  const best = longestCommonBlock(officialAddress, ocrAddress);
  const coverage = Math.round((best.size / officialAddress.length) * 1000) / 1000;
  if (coverage < 0.6) return { corrected: "", matchRatio: coverage, needsReview: true };
  const residual = ocrAddress.slice(best.bEnd);
  return { corrected: officialAddress + residual, matchRatio: coverage, needsReview: coverage < 0.9 };
}

// ---------------- 1ページ分の処理 ----------------
// ---------------- ふりがな:かな専用モデル + 氏名の読み辞書で照合 ----------------
let kanaOcrPromise = null;
export function getKanaOcr() {
  if (!kanaOcrPromise) {
    // 同じ PP-OCRv6 small の出力候補を「かな」だけに絞ったモデル(漢字・英字を出さない)
    kanaOcrPromise = createOcrEngine("PP-OCRv6_small_det", "PP-OCRv6_small_rec_kana")
      .catch(err => { kanaOcrPromise = null; throw err; });
  }
  return kanaOcrPromise;
}

// 数字専用モデル(数字・ハイフン・かっこ・スラッシュ・点だけを出す):郵便番号・電話番号など
let numOcrPromise = null;
export function getNumOcr() {
  if (!numOcrPromise) {
    numOcrPromise = createOcrEngine("PP-OCRv6_small_det", "PP-OCRv6_small_rec_num")
      .catch(err => { numOcrPromise = null; throw err; });
  }
  return numOcrPromise;
}

// 数字欄の整形:全角→半角、いろいろな横棒→「-」、空白を詰める、前後のハイフンを除く
export function normalizeNumber(s) {
  let t = String(s ?? "").normalize("NFKC");
  t = t.replace(/[ー―‐−—–－]/g, "-").replace(/\s+/g, "").replace(/-{2,}/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  if (/^0[789]0\d{8}$/.test(t)) t = t.replace(/^(\d{3})(\d{4})(\d{4})$/, "$1-$2-$3");   // 携帯番号のハイフン抜け
  return t;
}

// 郵便番号の整形:印刷の「〒」を数字(1など)と読んだものを取り除き、「123-4567」にそろえる
export function formatZip(raw) {
  const t = normalizeNumber(raw).replace(/[^\d-]/g, "");
  let [a = "", ...rest] = t.split("-");
  const b = rest.join("");
  if (a.length === 4 && b.length <= 4) a = a.slice(1);     // 「〒890」→「1890」のように読んだもの
  if (!b && a.length === 8) a = a.slice(1);
  const digits = a + b;
  if (digits.length === 7) return digits.slice(0, 3) + "-" + digits.slice(3);
  if (digits.length < 3) return "";                          // 空欄(印刷の〒と-だけ)など
  return b ? `${a}-${b}` : a;
}

let nameDictPromise = null;
function loadNameDict() {
  if (!nameDictPromise) {
    nameDictPromise = fetch(new URL("../dict/name_readings.json", import.meta.url).href)
      .then(r => (r.ok ? r.json() : null))
      .catch(() => null);
  }
  return nameDictPromise;
}

const toKata = s => s.replace(/[ぁ-ゖ]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 0x60));
const toHira = s => s.replace(/[ァ-ヶ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60));

export function editDistance(a, b) {
  a = [...a]; b = [...b];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

// 漢字の氏名から考えられる読み(姓+名)の候補を作る
function readingCandidates(kanjiName, dict) {
  const parts = String(kanjiName || "").trim().split(/\s+/).filter(Boolean);
  const joined = parts.join("");
  const splits = parts.length === 2 ? [parts] : [...Array(Math.max(0, [...joined].length - 1)).keys()].map(i => {
    const ch = [...joined]; return [ch.slice(0, i + 1).join(""), ch.slice(i + 1).join("")];
  });
  const full = [], surStrong = [], surWeak = [];
  for (const [sur, giv] of splits) {
    const S = dict.sur[sur], G = dict.giv[giv];
    if (S && G) for (const a of S) { surStrong.push({ sur: a, kanjiLen: [...sur].length }); for (const b of G) full.push({ sur: a, giv: b }); }
    else if (S && [...giv].length >= 1 && [...giv].length <= 3) for (const a of S) surWeak.push({ sur: a, kanjiLen: [...sur].length });
  }
  // 名前が辞書にない場合は姓だけで直す。姓と名の切れ目が辞書で確かめられたものを優先
  return { full, surOnly: surStrong.length ? surStrong : surWeak, surStrong: surStrong.length > 0 };
}

// OCRしたふりがな(ひらがな・空白なし)を、氏名の読み候補で補正する
export function correctReading(ocrHira, kanjiName, dict) {
  const r = ocrHira.replace(/\s/g, "");
  if (!dict || !r || !kanjiName) return { text: null, note: "", dist: Infinity };
  const { full, surOnly, surStrong } = readingCandidates(kanjiName, dict);
  if (full.length) {
    let best = null, tie = false;
    for (const c of full) {
      const d = editDistance(c.sur + c.giv, r);
      if (!best || d < best.d) { best = { ...c, d }; tie = false; }
      else if (d === best.d && c.sur + c.giv !== best.sur + best.giv) tie = true;
    }
    const limit = Math.max(1, Math.floor([...r].length * 0.25));
    if (best.d === 0) return { text: best.sur + " " + best.giv, note: "辞書と一致", dist: 0 };
    if (best.d <= limit && !tie) return { text: best.sur + " " + best.giv, note: "辞書で補正", dist: best.d };
  }
  if (surOnly.length) {
    // 先頭部分だけ姓の読みと照合して直す(名はOCRのまま)
    let best = null;
    for (const c of surOnly) {
      // この姓の読みが、OCR結果の先頭何文字ぶんに当たるか(同点なら短い方=名の側に字を残す)
      let mine = null;
      for (const k of [-1, 0, 1]) {
        const len = [...c.sur].length + k; if (len <= 0) continue;
        const d = editDistance(c.sur, [...r].slice(0, len).join(""));
        if (!mine || d < mine.d) mine = { d, len };
      }
      const rl = [...c.sur].length;
      // 姓どうしの比較:近い方、同点なら読みが長い方・漢字が長い方
      const better = !best || mine.d < best.d || (mine.d === best.d && (rl > [...best.sur].length || (rl === [...best.sur].length && c.kanjiLen > best.kanjiLen)));
      if (better) best = { sur: c.sur, len: mine.len, d: mine.d, kanjiLen: c.kanjiLen };
    }
    const lim = surStrong && [...best.sur].length >= 4 ? 2 : 1;
    if (best && best.d <= lim) {
      const rest = [...r].slice(best.len).join("");
      // 姓を直したあと、名の読み候補ともう一度照合する(例:ゆた → ゆうた)
      const givs = [...new Set(full.filter(c => c.sur === best.sur).map(c => c.giv))];
      if (rest && givs.length) {
        let gb = null, gtie = false;
        // 同点なら、OCRの結果が候補から字が抜けただけ(部分列)のものを優先(読み取りでは字の抜けが多いため)
        const isSubseq = (sub, full) => { let i = 0; for (const ch of full) if (ch === [...sub][i]) i++; return i === [...sub].length; };
        for (const gv of givs) {
          const d = editDistance(gv, rest);
          if (!gb || d < gb.d || (d === gb.d && isSubseq(rest, gv) && !isSubseq(rest, gb.gv))) { gb = { gv, d }; gtie = false; }
          else if (d === gb.d && isSubseq(rest, gv) === isSubseq(rest, gb.gv)) gtie = true;
        }
        if (gb.d <= 1 && !gtie && [...rest].length >= 2) return { text: best.sur + " " + gb.gv, note: "辞書で補正", dist: 5 + best.d + gb.d };
      }
      return { text: best.sur + " " + rest, note: best.d === 0 ? "姓が辞書と一致" : "姓を辞書で補正", dist: 10 + best.d };
    }
  }
  return { text: null, note: "辞書に候補なし", dist: Infinity };
}

// ふりがな欄に対応する氏名欄(すぐ下、または横)を探す
function findNameFieldFor(f, fields) {
  const cy = f.yf + f.hf / 2;
  let best = null;
  for (const g of fields) {
    if (g.type !== "name") continue;
    const overlap = Math.min(f.xf + f.wf, g.xf + g.wf) - Math.max(f.xf, g.xf);
    const dy = Math.abs((g.yf + g.hf / 2) - cy);
    const score = dy - (overlap > 0 ? 0.05 : 0);
    if (!best || score < best.score) best = { g, score };
  }
  return best ? best.g : null;
}

const KANA_TYPES = { furigana: "hira", furigana_kata: "kata" };
// 実物の願書18件で調べた結果、この5通りの読み方の候補から辞書で選ぶのが最も正確だった
const KANA_READ_SETTINGS = [{ gamma: 1.0 }, { gamma: 2.5 }, { gamma: 1.6, whiteCut: 0.6 }, { gamma: 1.6, mode: "words" }, { gamma: 2.5, mode: "words" }];

export async function processPage(pageCanvas, fields, refFrame = null) {
  let aligned = false;
  if (refFrame) {
    const r = alignFieldsToFrame(fields, refFrame, pageCanvas);
    fields = r.fields;
    aligned = r.aligned;
  }
  const results = { __aligned: aligned };
  for (const f of fields) {
    const crop = cropField(pageCanvas, f);
    let r;
    try {
      if (KANA_TYPES[f.type]) {
        // ふりがな欄:上下に少し広げて切り抜き、罫線除去+複数の前処理で読んだ候補を集める(選ぶのは後で)
        const PAD = 0.22;
        const wide = cropField(pageCanvas, f, { padY: PAD });
        const padPx = Math.round(f.hf * pageCanvas.height * PAD);
        const core = [padPx, wide.height - 1 - padPx];
        const eng = await getKanaOcr();
        const cands = [];
        let segChars = 0;
        for (const o of KANA_READ_SETTINGS) {
          const k = await readKanaField(eng, wide, { ...o, core });
          segChars = Math.max(segChars, k.chars || 0);
          cands.push({ text: normalizeKana(k.text, "hira"), conf: k.confidence });
        }
        releaseCanvas(wide);
        // 以前の方式(行の検出+認識)の結果も候補に入れる(きれいな字ではこちらが正確なことがある)
        const old = await ocrCanvas(crop, eng);
        cands.push({ text: normalizeKana(old.raw, "hira"), conf: old.confidence });
        // 同点のときの比べ方:信頼度 ×(切り分けた字数に対して、読めた字数の割合)=字の抜けが少ないものを優先
        for (const cd of cands) cd.score = cd.conf * Math.min(1, [...cd.text.replace(/\s/g, "")].length / Math.max(1, segChars));
        if (DEBUG) console.log("[kana]", f.name, JSON.stringify({ segChars, cands: cands.map(c => [c.text, +c.conf.toFixed(3), +c.score.toFixed(3)]) }));
        const top = cands.reduce((m, x) => (x.score > m.score ? x : m), cands[0]);
        r = { text: top.text, ocr_text: top.text, confidence: top.conf, candidates: cands };
      } else if (f.type === "zipcode" || f.type === "number") {
        r = await ocrCanvas(crop, await getNumOcr());
        r.text = f.type === "zipcode" ? formatZip(r.raw) : normalizeNumber(r.raw);
      } else {
        r = await ocrCanvas(crop);
      }
    } catch (e) { r = { text: "", confidence: 0, error: String(e?.message || e) }; }
    releaseCanvas(crop);
    if (f.type === "zipcode") r.address_from_zipcode = lookupZip(r.text);
    results[f.name] = r;
  }
  // 郵便番号欄があれば、住所欄を補正
  const zipField = fields.find(f => f.type === "zipcode");
  const official = zipField ? results[zipField.name]?.address_from_zipcode : "";
  for (const f of fields) {
    if (f.type !== "address") continue;
    const c = correctAddressWithZip(results[f.name].text, official);
    results[f.name].corrected_address = c.corrected;
    results[f.name].zip_match_ratio = c.matchRatio;
    results[f.name].needs_review = c.needsReview;
  }
  // ふりがな欄があれば、対応する氏名の読み候補と照合して補正
  const kanaFields = fields.filter(f => KANA_TYPES[f.type]);
  if (kanaFields.length) {
    const dict = await loadNameDict();
    for (const f of kanaFields) {
      const r = results[f.name];
      if (r.error) continue;
      const nameField = findNameFieldFor(f, fields);
      const kanji = nameField ? results[nameField.name]?.text : "";
      // 候補の中から、氏名の読み辞書に一番よく合うものを選ぶ(同点なら信頼度の高いもの)
      const cands = r.candidates && r.candidates.length ? r.candidates : [{ text: toHira(r.ocr_text || ""), conf: r.confidence }];
      let best = null;
      for (const cd of cands) {
        const cr = correctReading(cd.text, kanji, dict);
        const sc = cd.score ?? cd.conf;
        if (!best || cr.dist < best.cr.dist || (cr.dist === best.cr.dist && sc > best.sc)) best = { cd, cr, sc };
      }
      const c = best.cr;
      r.ocr_text = KANA_TYPES[f.type] === "kata" ? toKata(best.cd.text) : best.cd.text;
      r.confidence = best.cd.conf;
      r.text = r.ocr_text;
      delete r.candidates;
      r.reading_note = dict ? (nameField ? c.note : "対応する氏名欄なし") : "読み辞書なし";
      if (c.text) r.text = KANA_TYPES[f.type] === "kata" ? toKata(c.text) : c.text;
      // 辞書で確認できなかったもの・補正したものは目視確認の対象にする
      r.needs_review = !(c.note === "辞書と一致");
    }
  }
  return results;
}
