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

    let done = 0, errorCount = 0;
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
          const fields = await processPage(page, template.fields);
          releaseCanvas(page);
          const r = { filename: label, fields };
          results.push(r);
          appendResultRow(r);
          $("exportBtn").disabled = false;   // 1件でも結果があれば出力可能
        } catch (err) {
          recordError(label, err?.message || String(err));
        }
        done++; bar.value = done;
      }
      await closePdf(doc);
    }

    if (stopRequested) {
      showStatus(st, `中断しました(${done} / ${total}件まで処理済み)。「Excelに出力」でここまでの結果を出力できます。`, "info");
    } else {
      showStatus(st, `完了: ${total}件中 ${total - errorCount}件成功 / ${errorCount}件エラー。黄色セルは目視で確認してください。`, errorCount > 0 ? "err" : "ok");
    }
  } catch (err) {
    showStatus(st, "エラー: " + (err?.message || err), "err");
  } finally {
    running = false;
    $("startBtn").disabled = false;
    $("stopBtn").style.display = "none";
    if (results.length > 0) $("exportBtn").disabled = false;
  }
});

$("stopBtn").addEventListener("click", () => { stopRequested = true; });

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
