import { enableDropZones } from "./dropzone.js";
import { openPdf, renderPreview, renderPageAtDpi, processPage, releaseCanvas, showStatus, escapeHtml, autoLoadZipDict } from "./common.js";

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
  if (preview) {
    ctx.strokeStyle = "#27ae60";
    ctx.setLineDash([5, 3]);
    ctx.strokeRect(preview.x, preview.y, preview.w, preview.h);
    ctx.setLineDash([]);
  }
}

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
      `<td><button class="btn-danger btn-small" data-i="${i}">削除</button></td>`;
    tbody.appendChild(tr);
  });
  tbody.querySelectorAll("button").forEach(btn => btn.addEventListener("click", () => {
    fields.splice(parseInt(btn.dataset.i, 10), 1);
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
    redraw(); renderFieldTable();
    showStatus(st, `読み込み完了(全${pdfDoc.numPages}ページ中1ページ目を表示)。枠を描いて項目を定義してください。`, "ok");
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
  const blob = new Blob([JSON.stringify({ formName, fields }, null, 2)], { type: "application/json" });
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
    renderFieldTable(); redraw();
    showStatus(document.getElementById("renderStatus"), "テンプレートを読み込みました。サンプルPDFを読み込むと枠が重なって表示されます。", "ok");
  } catch (err) {
    alert("テンプレートの読み込みに失敗しました: " + err.message);
  }
});
