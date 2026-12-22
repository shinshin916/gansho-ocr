import { getOcr, ocrCanvas, showStatus, autoLoadZipDict, getZipSource } from "./common.js";

const testBtn = document.getElementById("selfTestBtn");
const testStatus = document.getElementById("selfTestStatus");

testBtn.addEventListener("click", async () => {
  testBtn.disabled = true;
  try {
    showStatus(testStatus, "OCRエンジンを読み込み中...(初回は数十秒かかることがあります)", "info");
    const t0 = performance.now();
    await getOcr();
    const t1 = performance.now();

    // テスト用の文字をその場で描いて読み取る(個人情報は使いません)
    const c = document.createElement("canvas");
    c.width = 900; c.height = 90;
    const g = c.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = "#000";
    g.font = "48px 'Yu Gothic', 'Meiryo', 'Hiragino Kaku Gothic ProN', 'Noto Sans CJK JP', sans-serif";
    g.fillText("鹿児島県鹿児島市山下町１１－１", 20, 62);
    const r = await ocrCanvas(c);
    const t2 = performance.now();

    showStatus(testStatus,
      `OK:この端末で使えます。\n` +
      `テスト文字の読み取り結果:「${r.text}」(信頼度 ${r.confidence})\n` +
      `エンジン準備 ${((t1 - t0) / 1000).toFixed(1)}秒 / 読み取り ${((t2 - t1) / 1000).toFixed(1)}秒`, "ok");
  } catch (err) {
    showStatus(testStatus, "エラー:この端末では動きませんでした。\n" + (err?.message || err), "err");
  } finally {
    testBtn.disabled = false;
  }
});

(async () => {
  const el = document.getElementById("zipStatus");
  const n = await autoLoadZipDict();
  if (n > 0) {
    showStatus(el, `読み込み済み:${n.toLocaleString()}件(${getZipSource()})`, "ok");
  } else {
    showStatus(el,
      "未設定です(なくても氏名・住所などの読み取りはできます)。\n" +
      "使う場合は、③一括読み取り画面で日本郵便の KEN_ALL.CSV を一度選ぶと、このブラウザに保存されて次回から自動で使われます。", "info");
  }
})();
