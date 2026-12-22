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
let ocrPromise = null;

export function getOcr() {
  if (!ocrPromise) {
    ocrPromise = PaddleOCR.create({
      textDetectionModelName: "PP-OCRv5_mobile_det",
      textRecognitionModelName: "PP-OCRv5_mobile_rec",
      textDetectionModelAsset: { url: new URL("../models/PP-OCRv5_mobile_det.tar", import.meta.url).href },
      textRecognitionModelAsset: { url: new URL("../models/PP-OCRv5_mobile_rec.tar", import.meta.url).href },
      ortOptions: { backend: "wasm", wasmPaths: new URL("../vendor/ort/", import.meta.url).href },
    }).catch(err => { ocrPromise = null; throw err; });
  }
  return ocrPromise;
}

// 全角英数・全角ハイフンを半角に統一(NFKC)。
// さらに「数字に挟まれた 一・ー・― など」は番地のハイフンを誤読したものとみなし半角「-」にする。
export function normalizeText(s) {
  let t = String(s ?? "").normalize("NFKC");
  t = t.replace(/(?<=\d)\s*[一ーｰ―‐−—–-]\s*(?=\d)/g, "-");
  // カタカナの後ろの「一」「―」などは長音「ー」の誤読とみなす(例:コ一ポ → コーポ)
  t = t.replace(/(?<=[ァ-ヺ])[一―‐−—–](?=[ァ-ヺー]|$)/g, "ー");
  return t.trim();
}

function polyBox(poly) {
  const xs = poly.map(p => (Array.isArray(p) ? p[0] : p.x));
  const ys = poly.map(p => (Array.isArray(p) ? p[1] : p.y));
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
}

// 切り出した1項目の画像をOCRし、{text, confidence} を返す
export async function ocrCanvas(canvas) {
  const ocr = await getOcr();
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
  return { text: normalizeText(text), confidence: Math.round(conf * 1000) / 1000 };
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
export async function processPage(pageCanvas, fields) {
  const results = {};
  for (const f of fields) {
    const crop = cropField(pageCanvas, f);
    let r;
    try { r = await ocrCanvas(crop); }
    catch (e) { r = { text: "", confidence: 0, error: String(e?.message || e) }; }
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
  return results;
}
