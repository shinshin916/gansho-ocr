// ファイル選択欄をドラッグ&ドロップに対応させる
// ・各 <input type="file"> の下に「ここにドラッグ&ドロップ」の枠を出す(クリックでも選べる)
// ・枠の外(ページのどこか)に落とした場合も、ファイルの種類(PDF / JSON / CSV)で合う欄に振り分ける
// ・ブラウザがファイルを開いてページが切り替わり、読み取り結果が消えることを防ぐ

function acceptsFile(input, file) {
  const accept = (input.getAttribute("accept") || "").toLowerCase().split(",").map(s => s.trim()).filter(Boolean);
  if (!accept.length) return true;
  const name = file.name.toLowerCase();
  const type = (file.type || "").toLowerCase();
  return accept.some(a => (a.startsWith(".") ? name.endsWith(a) : a.endsWith("/*") ? type.startsWith(a.slice(0, -1)) : type === a));
}

function assignFiles(input, files) {
  const ok = Array.from(files).filter(f => acceptsFile(input, f));
  if (!ok.length) return 0;
  const dt = new DataTransfer();
  (input.multiple ? ok : ok.slice(0, 1)).forEach(f => dt.items.add(f));
  input.files = dt.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
  return dt.files.length;
}

function describe(input) {
  const n = input.files ? input.files.length : 0;
  if (!n) return input.multiple ? "ここにファイルをドラッグ&ドロップ(複数可)、またはクリックして選択" : "ここにファイルをドラッグ&ドロップ、またはクリックして選択";
  if (n === 1) return `選択中:${input.files[0].name}`;
  return `選択中:${n}件(${input.files[0].name} ほか)`;
}

export function enableDropZones() {
  const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
  const zones = [];
  for (const input of inputs) {
    const zone = document.createElement("div");
    zone.className = "dropzone";
    zone.setAttribute("role", "button");
    zone.tabIndex = 0;
    zone.textContent = describe(input);
    input.insertAdjacentElement("afterend", zone);
    input.classList.add("visually-hidden-file");
    const refresh = () => { zone.textContent = describe(input); zone.classList.toggle("has-file", !!(input.files && input.files.length)); };
    input.addEventListener("change", refresh);
    zone.addEventListener("click", () => input.click());
    zone.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } });
    zone.addEventListener("dragenter", (e) => { e.preventDefault(); zone.classList.add("over"); });
    zone.addEventListener("dragover", (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; zone.classList.add("over"); });
    zone.addEventListener("dragleave", () => zone.classList.remove("over"));
    zone.addEventListener("drop", (e) => {
      e.preventDefault(); e.stopPropagation();
      zone.classList.remove("over");
      const n = assignFiles(input, e.dataTransfer.files);
      if (!n) flash(zone, "この欄に入れられる種類のファイルではありません");
    });
    zones.push({ input, zone });
  }

  // 枠の外に落とした場合:種類で合う欄に振り分ける(ブラウザがファイルを開くのを防ぐ)
  window.addEventListener("dragover", (e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; });
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    const files = Array.from(e.dataTransfer?.files || []);
    if (!files.length) return;
    let used = 0;
    for (const { input, zone } of zones) {
      const mine = files.filter(f => acceptsFile(input, f));
      if (mine.length && assignFiles(input, mine)) { used += mine.length; flash(zone, null); }
    }
    if (!used) alert("このページで使える種類のファイル(PDF・JSON・CSV)ではありません。");
  });
}

function flash(zone, message) {
  zone.classList.add("flash");
  if (message) {
    const keep = zone.textContent;
    zone.textContent = message;
    setTimeout(() => { zone.textContent = keep; }, 2000);
  }
  setTimeout(() => zone.classList.remove("flash"), 800);
}
