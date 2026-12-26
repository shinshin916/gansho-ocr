import { enableDropZones } from "./dropzone.js";
import { openPdf, closePdf, countPdfPages, renderPageAtDpi, processPage, releaseCanvas, getOcr, showStatus, escapeHtml,
  autoLoadZipDict, loadZipFromFile, getZipSource } from "./common.js";

enableDropZones();

const CONF_THRESHOLD = 0.85;
const isKana = (f) => f.type === "furigana" || f.type === "furigana_kata";
let template = null;
let results = [];          // [{filename, fields:{name:{text, confidence, ...}}}]
let stopRequested = false;
let running = false;

const $ = (id) => document.getElementById(id);

// --- 郵便番号辞書 ---
(async () => {
  const n = await autoLoadZipDict();
  $("zipHint").textContent = n > 0 ? `読み込み済み:${n.toLocaleString()}件(${getZipSource()})` : "未設定(なくても読み取りはできます。住所の自動補正が行われないだけです)";
})();

$("zipcodeInput").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  $("zipHint").textContent = "読み込み中...";
  try {
    const n = await loadZipFromFile(file);
    $("zipHint").textContent = `読み込み済み:${n.toLocaleString()}件(${getZipSource()})`;
  } catch (err) {
    $("zipHint").textContent = "エラー: " + (err?.message || err);
  }
});

// --- テンプレート ---
$("templateInput").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const t = JSON.parse(await file.text());
    if (!Array.isArray(t.fields) || t.fields.length === 0) throw new Error("項目(fields)がありません");
    template = t;
    $("templateHint").textContent = `読込完了: 様式名「${t.formName || "(なし)"}」 / 項目数 ${t.fields.length}`;
    buildResultHeader();
  } catch (err) {
    template = null;
    $("templateHint").textContent = "読み込み失敗: " + err.message;
  }
});

function buildResultHeader() {
  const tr = $("resultHeader");
  tr.innerHTML = "<th>ファイル名</th>";
  template.fields.forEach(f => {
    tr.insertAdjacentHTML("beforeend", `<th>${escapeHtml(f.name)}</th>`);
    if (f.type === "zipcode") tr.insertAdjacentHTML("beforeend", `<th>${escapeHtml(f.name)}(辞書照合住所)</th>`);
    if (f.type === "address") tr.insertAdjacentHTML("beforeend", `<th>${escapeHtml(f.name)}(郵便番号で補正案)</th>`);
    if (isKana(f)) tr.insertAdjacentHTML("beforeend", `<th>${escapeHtml(f.name)}(OCRそのまま)</th><th>${escapeHtml(f.name)}(読み辞書)</th>`);
  });
}

function appendResultRow(r) {
  const tr = document.createElement("tr");
  let html = `<td>${escapeHtml(r.filename)}</td>`;
  template.fields.forEach(f => {
    const fr = r.fields[f.name] || { text: "", confidence: 0 };
    const low = fr.confidence < CONF_THRESHOLD || (isKana(f) && fr.needs_review !== false);
    html += `<td class="${low ? "low-conf" : ""}">${escapeHtml(fr.text)}</td>`;
    if (isKana(f)) html += `<td>${escapeHtml(fr.ocr_text || "")}</td><td>${escapeHtml(fr.reading_note || "")}</td>`;
    if (f.type === "zipcode") html += `<td>${escapeHtml(fr.address_from_zipcode || "")}</td>`;
    if (f.type === "address") {
      const needs = fr.needs_review !== false;
      html += `<td class="${needs ? "low-conf" : ""}">${escapeHtml(fr.corrected_address || "(補正できず・要確認)")}</td>`;
    }
  });
  tr.innerHTML = html;
  document.querySelector("#resultTable tbody").appendChild(tr);
}

// --- 一括処理 ---
$("startBtn").addEventListener("click", async () => {
  const st = $("mainStatus");
  const files = Array.from($("pdfInput").files);
  if (!template) { showStatus(st, "テンプレートを読み込んでください", "err"); return; }
  if (files.length === 0) { showStatus(st, "PDFファイルを選択してください", "err"); return; }
  if (running) return;

  running = true; stopRequested = false;
  results = [];
  document.querySelector("#resultTable tbody").innerHTML = "";
  $("startBtn").disabled = true;
  $("exportBtn").disabled = true;
  $("stopBtn").style.display = "inline-block";
  const bar = $("progressBar");
  bar.style.display = "block"; bar.value = 0; bar.max = 1;

  try {
    showStatus(st, "OCRエンジンを準備中...(初回は時間がかかります)", "info");
    await getOcr();

    // 各PDFのページ数を調べる(1人1ファイルでも、1ファイルに複数人分でも対応)
    showStatus(st, "PDFのページ数を確認中...", "info");
    const plan = [];
    let total = 0;
    for (const file of files) {
      try { const n = await countPdfPages(file); plan.push({ file, pageCount: n }); total += n; }
      catch (err) { plan.push({ file, pageCount: 1, openError: err?.message || String(err) }); total += 1; }
    }
    bar.max = total;

    let done = 0, errorCount = 0, alignedCount = 0;
    const tStart = performance.now();
    const recordError = (label, msg) => {
      errorCount++;
      results.push({ filename: label, fields: {}, error: msg });
      appendResultRow({ filename: `${label}(エラー: ${msg})`, fields: {} });
    };

    outer:
    for (const item of plan) {
      let doc = null;
      try {
        if (item.openError) throw new Error(item.openError);
        doc = await openPdf(item.file);
      } catch (err) {
        recordError(item.file.name, err?.message || String(err));
        done++; bar.value = done;
        continue;
      }
      for (let p = 0; p < item.pageCount; p++) {
        if (stopRequested) break outer;
        const label = item.pageCount > 1 ? `${item.file.name} (p.${p + 1}/${item.pageCount})` : item.file.name;
        const elapsed = (performance.now() - tStart) / 1000;
        const eta = done > 0 ? Math.max(1, Math.round(elapsed / done * (total - done) / 60)) : null;
        showStatus(st, `処理中... (${done + 1} / ${total}) ${label}` + (eta !== null ? `\n残り時間の目安:約${eta}分` : ""), "info");
        try {
          const page = await renderPageAtDpi(doc, p);
          const fields = await processPage(page, template.fields, template.frame);
          releaseCanvas(page);
          if (fields.__aligned) alignedCount++;
          const r = { filename: label, fields, file: item.file, pageIndex: p };
          results.push(r);
          appendResultRow(r);
          $("exportBtn").disabled = false;   // 1件でも結果があれば出力可能
          $("correctBtn").disabled = false;
        } catch (err) {
          recordError(label, err?.message || String(err));
        }
        done++; bar.value = done;
      }
      await closePdf(doc);
    }

    const alignNote = template.frame
      ? `\n自動位置合わせ(学校ごとの印字ズレ補正): ${total - errorCount}件中${alignedCount}件に適用${alignedCount < total - errorCount ? "(検出できなかった分は元の座標のまま読み取りました。ズレがある場合は「ひとりずつ確認・修正する」で見比べてください)" : ""}`
      : "";
    if (stopRequested) {
      showStatus(st, `中断しました(${done} / ${total}件まで処理済み)。「Excelに出力」でここまでの結果を出力できます。${alignNote}`, "info");
    } else {
      showStatus(st, `完了: ${total}件中 ${total - errorCount}件成功 / ${errorCount}件エラー。黄色セルは目視で確認してください。${alignNote}`, errorCount > 0 ? "err" : "ok");
    }
  } catch (err) {
    showStatus(st, "エラー: " + (err?.message || err), "err");
  } finally {
    running = false;
    $("startBtn").disabled = false;
    $("stopBtn").style.display = "none";
    if (results.length > 0) { $("exportBtn").disabled = false; $("correctBtn").disabled = false; }
  }
});

$("stopBtn").addEventListener("click", () => { stopRequested = true; });

// --- ひとりずつ確認・修正 ---
let correctIdx = 0;
let correctValidIndices = [];

function rebuildResultTable() {
  document.querySelector("#resultTable tbody").innerHTML = "";
  results.forEach(r => {
    if (r.error) appendResultRow({ filename: `${r.filename}(エラー: ${r.error})`, fields: {} });
    else appendResultRow(r);
  });
}

function applyCorrectZoom() {
  const z = parseFloat($("correctZoom").value);
  [$("correctLeftImg"), $("correctRightImg")].forEach(img => {
    if (img.naturalWidth) img.style.width = (img.naturalWidth * z) + "px";
  });
}

function clearCorrectBoxes() {
  document.querySelectorAll(".correct-box, .correct-box-label").forEach(el => el.remove());
}

function buildCorrectBoxes(r) {
  const wrap = $("correctRightWrap");
  template.fields.forEach(f => {
    const fr = r.fields[f.name] || (r.fields[f.name] = { text: "", confidence: 0 });
    const low = () => fr.confidence < CONF_THRESHOLD || (isKana(f) && fr.needs_review !== false);

    const label = document.createElement("div");
    label.className = "correct-box-label";
    label.style.left = (f.xf * 100) + "%";
    label.style.top = `calc(${f.yf * 100}% - 2px)`;
    label.textContent = f.name;
    wrap.appendChild(label);

    const box = document.createElement("textarea");
    box.className = "correct-box" + (low() ? " low-conf-box" : "");
    box.style.left = (f.xf * 100) + "%";
    box.style.top = (f.yf * 100) + "%";
    box.style.width = (f.wf * 100) + "%";
    box.style.height = (f.hf * 100) + "%";
    box.value = fr.text || "";
    box.addEventListener("input", () => {
      fr.text = box.value;
      fr.confidence = 1;
      fr.manually_corrected = true;
      box.classList.remove("low-conf-box");
    });
    wrap.appendChild(box);
  });
}

async function openCorrectOverlay() {
  const ri = correctValidIndices[correctIdx];
  const r = results[ri];
  $("correctCounter").textContent = `${correctIdx + 1} / ${correctValidIndices.length} : ${r.filename}`;
  $("correctPrevBtn").disabled = correctIdx === 0;
  $("correctNextBtn").disabled = correctIdx === correctValidIndices.length - 1;
  $("correctOverlay").classList.add("open");
  clearCorrectBoxes();
  $("correctLeftImg").removeAttribute("src");
  $("correctRightImg").removeAttribute("src");

  let doc = null;
  try {
    doc = await openPdf(r.file);
    const canvas = await renderPageAtDpi(doc, r.pageIndex);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
    releaseCanvas(canvas);
    $("correctLeftImg").onload = applyCorrectZoom;
    $("correctRightImg").onload = () => { applyCorrectZoom(); buildCorrectBoxes(r); };
    $("correctLeftImg").src = dataUrl;
    $("correctRightImg").src = dataUrl;
  } catch (err) {
    alert("元画像の再表示に失敗しました: " + (err?.message || err));
  } finally {
    if (doc) await closePdf(doc);
  }
}

$("correctBtn").addEventListener("click", () => {
  correctValidIndices = results.map((r, i) => i).filter(i => !results[i].error);
  if (correctValidIndices.length === 0) { alert("修正できるデータがありません(すべてエラーになっています)。"); return; }
  correctIdx = 0;
  openCorrectOverlay();
});
$("correctPrevBtn").addEventListener("click", () => { if (correctIdx > 0) { correctIdx--; openCorrectOverlay(); } });
$("correctNextBtn").addEventListener("click", () => { if (correctIdx < correctValidIndices.length - 1) { correctIdx++; openCorrectOverlay(); } });
$("correctZoom").addEventListener("change", applyCorrectZoom);
$("correctCloseBtn").addEventListener("click", () => {
  $("correctOverlay").classList.remove("open");
  clearCorrectBoxes();
  rebuildResultTable();
});

window.addEventListener("beforeunload", (e) => {
  if (running || results.length > 0) { e.preventDefault(); e.returnValue = ""; }
});

// --- Excel出力 ---
$("exportBtn").addEventListener("click", () => {
  const header = ["ファイル名"];
  template.fields.forEach(f => {
    header.push(f.name);
    if (f.type === "zipcode") header.push(f.name + "(辞書照合住所)");
    if (f.type === "address") header.push(f.name + "(郵便番号で補正案)", f.name + "(要確認)");
    if (isKana(f)) header.push(f.name + "(OCRそのまま)", f.name + "(読み辞書)");
  });
  header.push("信頼度の低い項目");
  const rows = [header];
  results.forEach(r => {
    const row = [r.filename];
    const low = [];
    template.fields.forEach(f => {
      const fr = r.fields[f.name] || { text: "", confidence: 0 };
      row.push(fr.text || "");
      if (fr.confidence < CONF_THRESHOLD || (isKana(f) && fr.needs_review !== false && fr.reading_note !== undefined)) low.push(f.name);
      if (f.type === "zipcode") row.push(fr.address_from_zipcode || "");
      if (f.type === "address") {
        row.push(fr.corrected_address || "");
        row.push(fr.needs_review === false ? "" : "要確認");
      }
      if (isKana(f)) row.push(fr.ocr_text || "", fr.reading_note || "");
    });
    row.push(r.error ? "エラー: " + r.error : low.join("、"));
    rows.push(row);
  });
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "願書データ");
  const formName = (template.formName || "gansho").replace(/[\\/:*?"<>|]/g, "_");
  XLSX.writeFile(wb, formName + "_結果.xlsx");
});
