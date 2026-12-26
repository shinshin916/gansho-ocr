import { enableDropZones } from "./dropzone.js";
import { openPdf, renderPreview, renderPageAtDpi, processPage, releaseCanvas, showStatus, escapeHtml, autoLoadZipDict, detectFrame } from "./common.js";

enableDropZones();

const canvas = document.getElementById("canvas");
const ctx = canvas.getContext("2d");
const TYPE_LABEL = { name: "氏名", furigana: "ふりがな", furigana_kata: "フリガナ", address: "住所", zipcode: "郵便番号", number: "数字", text: "その他" };

let pdfDoc = null;
let bgCanvas = null;          // プレビュー画像
let imgW = 0, imgH = 0;
let fields = [];              // {name, type, xf, yf, wf, hf}
let tryResults = {};          // 試し読み結果
let drawModeActive = false, drawing = false, drawStart = null, preview = null;
let candidates = [];          // 自動検出した枠の候補 {xf,yf,wf,hf}
let refFrame = null;          // このサンプルで検出した「罫線の外枠」(自動位置合わせの基準)

autoLoadZipDict();

function redraw() {
  canvas.width = imgW || 800;
  canvas.height = imgH || 1100;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (bgCanvas) ctx.drawImage(bgCanvas, 0, 0, imgW, imgH);
  ctx.lineWidth = 2;
  ctx.font = "13px sans-serif";
  fields.forEach(f => {
    const x = f.xf * imgW, y = f.yf * imgH, w = f.wf * imgW, h = f.hf * imgH;
    ctx.strokeStyle = f.type === "name" ? "#e74c3c" : f.type.startsWith("furigana") ? "#d35400" : f.type === "zipcode" ? "#8e44ad" : f.type === "number" ? "#7f8c8d" : f.type === "address" ? "#2980b9" : "#16a085";
    ctx.strokeRect(x, y, w, h);
    ctx.fillStyle = ctx.strokeStyle;
    ctx.fillRect(x, Math.max(0, y - 16), ctx.measureText(f.name).width + 8, 16);
    ctx.fillStyle = "#fff";
    ctx.fillText(f.name, x + 4, Math.max(12, y - 4));
  });
  if (candidates.length) {
    ctx.strokeStyle = "#999";
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1;
    candidates.forEach((c, i) => {
      const x = c.xf * imgW, y = c.yf * imgH, w = c.wf * imgW, h = c.hf * imgH;
      ctx.strokeRect(x, y, w, h);
    });
    ctx.setLineDash([]);
    ctx.lineWidth = 2;
  }
  if (refFrame) {
    ctx.strokeStyle = "#2980b9";
    ctx.setLineDash([10, 6]);
    ctx.lineWidth = 3;
    const x = refFrame.fx0 * imgW, y = refFrame.fy0 * imgH;
    const w = (refFrame.fx1 - refFrame.fx0) * imgW, h = (refFrame.fy1 - refFrame.fy0) * imgH;
    ctx.strokeRect(x, y, w, h);
    ctx.setLineDash([]);
    ctx.lineWidth = 2;
  }
  if (preview) {
    ctx.strokeStyle = "#27ae60";
    ctx.setLineDash([5, 3]);
    ctx.strokeRect(preview.x, preview.y, preview.w, preview.h);
    ctx.setLineDash([]);
  }
}

// ---------------- 枠の候補を自動検出(罫線の交点から表のセルを推定) ----------------
function groupRuns(indices, gap) {
  const groups = [];
  let cur = [];
  for (const v of indices) {
    if (cur.length && v - cur[cur.length - 1] > gap) { groups.push(cur); cur = []; }
    cur.push(v);
  }
  if (cur.length) groups.push(cur);
  return groups.map(g => Math.round(g.reduce((a, b) => a + b, 0) / g.length));
}

function detectCandidateBoxes(canvas) {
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
  // 最大値の一定割合を線とみなす(罫線がページ全幅/全高を貫いていなくても拾える)
  const rowMax = Math.max(1, ...rowSum), colMax = Math.max(1, ...colSum);
  const rowThresh = rowMax * 0.6, colThresh = colMax * 0.6;
  const rowIdx = []; for (let y = 0; y < h; y++) if (rowSum[y] > rowThresh) rowIdx.push(y);
  const colIdx = []; for (let x = 0; x < w; x++) if (colSum[x] > colThresh) colIdx.push(x);
  const rowLines = groupRuns(rowIdx, 3);
  const colLines = groupRuns(colIdx, 3);

  const cells = [];
  const minW = w * 0.015, minH = h * 0.008, maxW = w * 0.6, maxH = h * 0.3;
  const inset = 0.06; // 罫線を拾わないよう内側に少し縮める
  for (let ri = 0; ri < rowLines.length - 1; ri++) {
    const y1 = rowLines[ri], y2 = rowLines[ri + 1];
    const ch = y2 - y1;
    if (ch < minH || ch > maxH) continue;
    for (let ci = 0; ci < colLines.length - 1; ci++) {
      const x1 = colLines[ci], x2 = colLines[ci + 1];
      const cw = x2 - x1;
      if (cw < minW || cw > maxW) continue;
      const ix = x1 + cw * inset, iy = y1 + ch * inset;
      const iw = cw * (1 - inset * 2), ih = ch * (1 - inset * 2);
      cells.push({ xf: ix / w, yf: iy / h, wf: iw / w, hf: ih / h });
    }
  }
  return cells;
}

document.getElementById("detectBtn").addEventListener("click", () => {
  if (!bgCanvas) { alert("先にサンプルPDFを読み込んでください"); return; }
  candidates = detectCandidateBoxes(bgCanvas);
  const st = document.getElementById("renderStatus");
  if (candidates.length === 0) {
    showStatus(st, "罫線が検出できず、候補を作れませんでした。手動で枠を描いてください。", "err");
  } else {
    showStatus(st, `枠の候補を${candidates.length}個検出しました。項目名・種類を入力してから候補をクリックすると、その枠が確定します(灰色の点線が候補です)。`, "ok");
  }
  redraw();
});

document.getElementById("clearCandidatesBtn").addEventListener("click", () => {
  candidates = [];
  redraw();
});

function renderFieldTable() {
  const tbody = document.querySelector("#fieldTable tbody");
  tbody.innerHTML = "";
  fields.forEach((f, i) => {
    const r = tryResults[f.name];
    let tryText = "";
    if (r) {
      tryText = escapeHtml(r.text || "(読めず)");
      if (f.type === "zipcode" && r.address_from_zipcode) tryText += `<br><small>→ ${escapeHtml(r.address_from_zipcode)}</small>`;
      if (f.type === "address" && r.corrected_address) tryText += `<br><small>補正案: ${escapeHtml(r.corrected_address)}</small>`;
      if (f.type.startsWith("furigana")) tryText += `<br><small>OCRそのまま: ${escapeHtml(r.ocr_text || "")} / ${escapeHtml(r.reading_note || "")}</small>`;
    }
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${escapeHtml(f.name)}</td><td>${TYPE_LABEL[f.type] || escapeHtml(f.type)}</td>` +
      `<td class="${r && (r.confidence < 0.85 || (f.type.startsWith("furigana") && r.needs_review)) ? "low-conf" : ""}">${tryText}</td>` +
      `<td>` +
      `<button class="btn-small" data-move="up" data-i="${i}" ${i === 0 ? "disabled" : ""} title="Excel出力の列順を上に">↑</button> ` +
      `<button class="btn-small" data-move="down" data-i="${i}" ${i === fields.length - 1 ? "disabled" : ""} title="Excel出力の列順を下に">↓</button> ` +
      `<button class="btn-danger btn-small" data-move="del" data-i="${i}">削除</button>` +
      `</td>`;
    tbody.appendChild(tr);
  });
  tbody.querySelectorAll("button").forEach(btn => btn.addEventListener("click", () => {
    const i = parseInt(btn.dataset.i, 10);
    const mv = btn.dataset.move;
    if (mv === "del") {
      fields.splice(i, 1);
    } else if (mv === "up" && i > 0) {
      [fields[i - 1], fields[i]] = [fields[i], fields[i - 1]];
    } else if (mv === "down" && i < fields.length - 1) {
      [fields[i + 1], fields[i]] = [fields[i], fields[i + 1]];
    }
    renderFieldTable(); redraw();
  }));
}

document.getElementById("pdfInput").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const st = document.getElementById("renderStatus");
  showStatus(st, "PDFを画像にしています...", "info");
  try {
    pdfDoc = await openPdf(file);
    releaseCanvas(bgCanvas);
    bgCanvas = await renderPreview(pdfDoc, 0);
    imgW = bgCanvas.width; imgH = bgCanvas.height;
    tryResults = {};
    refFrame = detectFrame(bgCanvas);
    redraw(); renderFieldTable();
    const frameMsg = refFrame
      ? "罫線の外枠(青い点線)を検出しました。これを基準に、学校ごとの印字位置のズレを自動補正します。"
      : "罫線の外枠を検出できませんでした(自動位置合わせは無効のまま保存されます。従来どおり座標は固定です)。";
    showStatus(st, `読み込み完了(全${pdfDoc.numPages}ページ中1ページ目を表示)。枠を描いて項目を定義してください。\n${frameMsg}`, "ok");
  } catch (err) {
    showStatus(st, "PDFの読み込みに失敗しました: " + (err?.message || err), "err");
  }
});

document.getElementById("startDrawBtn").addEventListener("click", () => {
  if (!bgCanvas) { alert("先にサンプルPDFを読み込んでください"); return; }
  const name = document.getElementById("fieldName").value.trim();
  if (!name) { alert("項目名を入力してください"); return; }
  if (fields.some(f => f.name === name)) { alert("同じ項目名がすでにあります"); return; }
  drawModeActive = true;
  document.getElementById("drawHint").textContent = `画像上をドラッグして「${name}」の枠を指定してください。`;
});

function pos(e) {
  const rect = canvas.getBoundingClientRect();
  return { x: (e.clientX - rect.left) * (canvas.width / rect.width), y: (e.clientY - rect.top) * (canvas.height / rect.height) };
}
canvas.addEventListener("mousedown", (e) => { if (!drawModeActive) return; drawing = true; drawStart = pos(e); });
canvas.addEventListener("mousemove", (e) => {
  if (!drawing) return;
  const c = pos(e);
  preview = { x: Math.min(drawStart.x, c.x), y: Math.min(drawStart.y, c.y), w: Math.abs(c.x - drawStart.x), h: Math.abs(c.y - drawStart.y) };
  redraw();
});
canvas.addEventListener("mouseup", () => {
  if (!drawing) return;
  drawing = false; drawModeActive = false;
  const r = preview; preview = null;
  document.getElementById("drawHint").textContent = "PDFを読み込んでから「枠を描く」を押し、画像上をドラッグしてください。";
  if (!r || r.w < 5 || r.h < 5) { redraw(); return; }
  fields.push({
    name: document.getElementById("fieldName").value.trim(),
    type: document.getElementById("fieldType").value,
    xf: r.x / imgW, yf: r.y / imgH, wf: r.w / imgW, hf: r.h / imgH,
  });
  document.getElementById("fieldName").value = "";
  renderFieldTable(); redraw();
});

// 自動検出した候補をクリックして項目として確定する
canvas.addEventListener("click", (e) => {
  if (drawModeActive || drawing || candidates.length === 0) return;
  const name = document.getElementById("fieldName").value.trim();
  if (!name) { alert("先に項目名を入力してください(種類も選んでから候補をクリックしてください)"); return; }
  if (fields.some(f => f.name === name)) { alert("同じ項目名がすでにあります"); return; }
  const p = pos(e);
  const px = p.x / imgW, py = p.y / imgH;
  const i = candidates.findIndex(c => px >= c.xf && px <= c.xf + c.wf && py >= c.yf && py <= c.yf + c.hf);
  if (i === -1) return;
  const c = candidates[i];
  fields.push({ name, type: document.getElementById("fieldType").value, xf: c.xf, yf: c.yf, wf: c.wf, hf: c.hf });
  candidates.splice(i, 1);
  document.getElementById("fieldName").value = "";
  renderFieldTable(); redraw();
});

document.getElementById("tryOcrBtn").addEventListener("click", async () => {
  const st = document.getElementById("tryStatus");
  if (!pdfDoc) { showStatus(st, "先にサンプルPDFを読み込んでください", "err"); return; }
  if (fields.length === 0) { showStatus(st, "先に枠を1つ以上作ってください", "err"); return; }
  const btn = document.getElementById("tryOcrBtn");
  btn.disabled = true;
  showStatus(st, "読み取り中...(初回はOCRエンジンの準備に時間がかかります)", "info");
  try {
    const page = await renderPageAtDpi(pdfDoc, 0);
    tryResults = await processPage(page, fields);
    releaseCanvas(page);
    renderFieldTable();
    showStatus(st, "試し読み完了。黄色は信頼度が低い項目です。枠の位置・大きさを調整すると改善することがあります。", "ok");
  } catch (err) {
    showStatus(st, "エラー: " + (err?.message || err), "err");
  } finally {
    btn.disabled = false;
  }
});

document.getElementById("saveTemplateBtn").addEventListener("click", () => {
  if (fields.length === 0) { alert("項目が1つもありません"); return; }
  const formName = document.getElementById("formName").value.trim() || "untitled_form";
  const blob = new Blob([JSON.stringify({ formName, fields, frame: refFrame || undefined }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = formName.replace(/[\\/:*?"<>|]/g, "_") + "_template.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

document.getElementById("templateInput").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    fields = Array.isArray(data.fields) ? data.fields : [];
    document.getElementById("formName").value = data.formName || "";
    tryResults = {};
    // このテンプレートに保存済みの基準枠があれば引き継ぐ(無ければ、次にPDFを読み込んだ時に新しく検出される)
    if (data.frame && typeof data.frame.fx0 === "number") refFrame = data.frame;
    renderFieldTable(); redraw();
    showStatus(document.getElementById("renderStatus"), "テンプレートを読み込みました。サンプルPDFを読み込むと枠が重なって表示されます。", "ok");
  } catch (err) {
    alert("テンプレートの読み込みに失敗しました: " + err.message);
  }
});
