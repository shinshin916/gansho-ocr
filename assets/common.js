// 願書OCR(ブラウザ完結版)共通処理
// ・LLM / クラウドAIは使いません。OCRエンジンは PaddleOCR(PP-OCRv5)を
//   ブラウザ内(WebAssembly)で動かします。
// ・PDF・画像・読み取り結果はこのブラウザの中だけで処理され、外部へは送信されません。
//   (各ページの Content-Security-Policy で、このサイト以外への通信自体を禁止しています)

import { PaddleOCR } from "../vendor/ocr/engine-entry.js";
import * as pdfjsLib from "../vendor/pdfjs/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;

export const PROCESS_DPI = 300;   // OCR用の描画解像度(Python版と同じ)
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
export function cropField(pageCanvas, field) {
  const W = pageCanvas.width, H = pageCanvas.height;
  const x = Math.max(0, Math.round(field.xf * W));
  const y = Math.max(0, Math.round(field.yf * H));
  const w = Math.max(1, Math.min(W - x, Math.round(field.wf * W)));
  const h = Math.max(1, Math.min(H - y, Math.round(field.hf * H)));
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(pageCanvas, x, y, w, h, 0, 0, w, h);
  return c;
}

export function releaseCanvas(c) {
  if (c) { c.width = 0; c.height = 0; }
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
// mode: "hira"(ひらがなで出力) / "kata"(カタカナで出力)
const KANA_LOOKALIKE = { "力": "カ", "口": "ロ", "二": "ニ", "工": "エ", "夕": "タ", "卜": "ト", "八": "ハ", "一": "ー", "才": "オ", "千": "チ", "丶": "、" };
export function normalizeKana(s, mode = "hira") {
  let t = String(s ?? "");
  // 離れて読まれた濁点・半濁点を前の字にくっつける(か゛→が、は゜→ぱ)
  t = t.replace(/[゛ﾞ]/g, "\u3099").replace(/[゜ﾟ]/g, "\u309A");
  t = t.normalize("NFKC");
  t = t.replace(/[力口二工夕卜八一才千]/g, ch => KANA_LOOKALIKE[ch]);
  if (mode === "hira") {
    t = t.replace(/[ァ-ヶ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60));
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
export async function ocrCanvas(canvas, engine = null) {
  const ocr = engine || await getOcr();
  const [res] = await ocr.predict(canvas);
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
  const full = [], surOnly = [];
  for (const [sur, giv] of splits) {
    const S = dict.sur[sur], G = dict.giv[giv];
    if (S && G) for (const a of S) for (const b of G) full.push({ sur: a, giv: b });
    else if (S) for (const a of S) surOnly.push({ sur: a });
  }
  return { full, surOnly };
}

// OCRしたふりがな(ひらがな・空白なし)を、氏名の読み候補で補正する
export function correctReading(ocrHira, kanjiName, dict) {
  const r = ocrHira.replace(/\s/g, "");
  if (!dict || !r || !kanjiName) return { text: null, note: "" };
  const { full, surOnly } = readingCandidates(kanjiName, dict);
  if (full.length) {
    let best = null, tie = false;
    for (const c of full) {
      const d = editDistance(c.sur + c.giv, r);
      if (!best || d < best.d) { best = { ...c, d }; tie = false; }
      else if (d === best.d && c.sur + c.giv !== best.sur + best.giv) tie = true;
    }
    const limit = Math.max(1, Math.floor([...r].length * 0.25));
    if (best.d === 0) return { text: best.sur + " " + best.giv, note: "辞書と一致" };
    if (best.d <= limit && !tie) return { text: best.sur + " " + best.giv, note: "辞書で補正" };
  }
  if (surOnly.length) {
    // 姓だけ辞書にある場合:先頭部分だけ照合して直す(名はOCRのまま)
    let best = null;
    for (const c of surOnly) for (const k of [0, -1, 1]) {
      const len = [...c.sur].length + k; if (len <= 0) continue;
      const d = editDistance(c.sur, [...r].slice(0, len).join(""));
      if (!best || d < best.d || (d === best.d && len > best.len)) best = { sur: c.sur, len, d };
    }
    if (best && best.d <= 1) {
      const rest = [...r].slice(best.len).join("");
      return { text: best.sur + " " + rest, note: best.d === 0 ? "姓が辞書と一致" : "姓を辞書で補正" };
    }
  }
  return { text: null, note: "辞書に候補なし" };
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

export async function processPage(pageCanvas, fields) {
  const results = {};
  for (const f of fields) {
    const crop = cropField(pageCanvas, f);
    let r;
    try {
      if (KANA_TYPES[f.type]) {
        r = await ocrCanvas(crop, await getKanaOcr());
        r.ocr_text = normalizeKana(r.raw, KANA_TYPES[f.type]);
        r.text = r.ocr_text;
      } else {
        r = await ocrCanvas(crop);
      }
    } catch (e) { r = { text: "", confidence: 0, error: String(e?.message || e) }; }
    releaseCanvas(crop);
    if (f.type === "zipcode") {
      const z = extractZip(r.text);
      if (z) r.text = z.slice(0, 3) + "-" + z.slice(3);   // 〒の誤読などを除いて「123-4567」形式にそろえる
      r.address_from_zipcode = lookupZip(r.text);
    }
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
      const c = correctReading(toHira(r.ocr_text || ""), kanji, dict);
      r.reading_note = dict ? (nameField ? c.note : "対応する氏名欄なし") : "読み辞書なし";
      if (c.text) r.text = KANA_TYPES[f.type] === "kata" ? toKata(c.text) : c.text;
      // 辞書で確認できなかったもの・補正したものは目視確認の対象にする
      r.needs_review = !(c.note === "辞書と一致");
    }
  }
  return results;
}
