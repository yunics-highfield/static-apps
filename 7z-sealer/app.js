const $ = (id) => document.getElementById(id);

const dropZone = $("drop-zone");
const fileInput = $("file-input");
const folderInput = $("folder-input");
const fileList = $("file-list");
const fileSummary = $("file-summary");
const clearFilesButton = $("clear-files");
const passwordInput = $("password");
const passwordConfirmInput = $("password-confirm");
const passwordHint = $("password-hint");
const archiveNameInput = $("archive-name");
const levelSelect = $("compression-level");
const solidCheckbox = $("solid-archive");
const verifyCheckbox = $("verify-archive");
const createButton = $("create");
const cancelButton = $("cancel");
const statusEl = $("status");
const progressEl = $("progress");
const resultEl = $("result");
const logDetails = $("log-details");
const logEl = $("log");

/** @type {Array<{path:string, kind:"file"|"directory", file?:File, size:number, lastModified?:number}>} */
let entries = [];
let worker = null;
let resultUrl = null;
let checksumUrl = null;
let resultChecksum = "";
let resultName = "";

function todayStamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
}
archiveNameInput.value = `sealed-${todayStamp()}.7z`;

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "-";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toLocaleString("ja-JP", { maximumFractionDigits: value >= 100 ? 0 : 1 })} ${units[unit]}`;
}

function normalizePath(path) {
  return path
    .replaceAll("\\", "/")
    .replace(/^\/+/, "")
    .split("/")
    .filter((part) => part !== "" && part !== ".")
    .join("/");
}

function setStatus(message, kind = "") {
  statusEl.textContent = message;
  statusEl.className = `status ${kind}`.trim();
}

function totalBytes() {
  return entries.reduce((sum, entry) => sum + (entry.size || 0), 0);
}

function passwordProblem() {
  const password = passwordInput.value;
  const confirm = passwordConfirmInput.value;
  if (!password && !confirm) return "パスワードを忘れると復旧できません。";
  if (password.length < 12) return "パスワードは12文字以上にしてください。20文字以上を推奨します。";
  if (confirm && password !== confirm) return "確認用パスワードが一致していません。";
  if (!confirm) return "確認用パスワードも入力してください。";
  return "";
}

function updatePasswordHint() {
  const problem = passwordProblem();
  if (problem) {
    passwordHint.textContent = problem;
    passwordHint.className = passwordInput.value || passwordConfirmInput.value ? "hint error" : "hint";
    return false;
  }
  const length = passwordInput.value.length;
  passwordHint.textContent = length >= 20
    ? "長さは十分です。パスワードマネージャーへ保存してください。"
    : "使えますが、20文字以上にするとより安心です。";
  passwordHint.className = "hint ok";
  return true;
}

function updateUi({ announceReady = true } = {}) {
  const files = entries.filter((entry) => entry.kind === "file");
  const directories = entries.filter((entry) => entry.kind === "directory");
  clearFilesButton.disabled = entries.length === 0 || Boolean(worker);

  if (entries.length === 0) {
    fileSummary.textContent = "まだ選択されていません。";
  } else {
    const parts = [`${files.length}ファイル`, formatBytes(totalBytes())];
    if (directories.length) parts.push(`フォルダ項目${directories.length}件`);
    fileSummary.textContent = parts.join(" / ");
    if (totalBytes() > 200 * 1024 * 1024) {
      fileSummary.textContent += " — 大きいため、PCのブラウザ推奨です。";
    }
  }

  fileList.replaceChildren();
  const visible = entries.slice(0, 200);
  for (const entry of visible) {
    const li = document.createElement("li");
    const path = document.createElement("span");
    path.className = "path";
    path.textContent = entry.kind === "directory" ? `${entry.path}/` : entry.path;
    const size = document.createElement("span");
    size.className = "size";
    size.textContent = entry.kind === "directory" ? "フォルダ" : formatBytes(entry.size);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "ghost";
    remove.textContent = "外す";
    remove.disabled = Boolean(worker);
    remove.addEventListener("click", () => {
      entries = entries.filter((candidate) => candidate !== entry);
      updateUi();
    });
    li.append(path, size, remove);
    fileList.append(li);
  }
  if (entries.length > visible.length) {
    const li = document.createElement("li");
    li.textContent = `ほか ${entries.length - visible.length} 件`;
    fileList.append(li);
  }

  const passwordOk = updatePasswordHint();
  createButton.disabled = Boolean(worker) || files.length + directories.length === 0 || !passwordOk;
  if (announceReady && !worker && entries.length > 0 && passwordOk) {
    setStatus("封緘できます。");
  }
}

function addEntries(newEntries) {
  const existing = new Set(entries.map((entry) => entry.path));
  const accepted = [];
  const skipped = [];
  for (const entry of newEntries) {
    const path = normalizePath(entry.path);
    if (!path || path.split("/").includes("..")) {
      skipped.push(entry.path);
      continue;
    }
    if (existing.has(path)) {
      skipped.push(path);
      continue;
    }
    existing.add(path);
    accepted.push({ ...entry, path });
  }
  entries.push(...accepted);
  entries.sort((a, b) => a.path.localeCompare(b.path, "ja"));
  updateUi();
  if (skipped.length) {
    setStatus(`重複または不正なパス ${skipped.length} 件をスキップしました。`, "error");
  } else if (accepted.length) {
    setStatus(`${accepted.length} 件を追加しました。`);
  }
}

function entriesFromFileList(files, useRelativePath) {
  return [...files].map((file) => ({
    path: useRelativePath && file.webkitRelativePath ? file.webkitRelativePath : file.name,
    kind: "file",
    file,
    size: file.size,
    lastModified: file.lastModified,
  }));
}

async function readEntry(entry, prefix = "") {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    return [{
      path: `${prefix}${entry.name}`,
      kind: "file",
      file,
      size: file.size,
      lastModified: file.lastModified,
    }];
  }
  if (entry.isDirectory) {
    const reader = entry.createReader();
    const children = [];
    while (true) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (batch.length === 0) break;
      children.push(...batch);
    }
    const nested = [];
    for (const child of children) {
      nested.push(...await readEntry(child, `${prefix}${entry.name}/`));
    }
    if (nested.length === 0) {
      return [{ path: `${prefix}${entry.name}`, kind: "directory", size: 0 }];
    }
    return nested;
  }
  return [];
}

async function handleDrop(event) {
  event.preventDefault();
  dropZone.classList.remove("dragging");
  const items = [...(event.dataTransfer?.items ?? [])];
  const fsEntries = items.map((item) => item.webkitGetAsEntry?.()).filter(Boolean);
  if (fsEntries.length) {
    setStatus("ドロップされた項目を読み取っています…");
    const collected = [];
    for (const entry of fsEntries) collected.push(...await readEntry(entry));
    addEntries(collected);
    return;
  }
  addEntries(entriesFromFileList(event.dataTransfer.files, false));
}

function generatePassword(length = 32) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_";
  const limit = Math.floor(256 / alphabet.length) * alphabet.length;
  const chars = [];
  while (chars.length < length) {
    const bytes = new Uint8Array(length * 2);
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte >= limit) continue;
      chars.push(alphabet[byte % alphabet.length]);
      if (chars.length === length) break;
    }
  }
  return chars.join("");
}

function sanitizeArchiveName(value) {
  let name = value.trim().replace(/[\\/:*?"<>|]/g, "-");
  if (!name) name = `sealed-${todayStamp()}.7z`;
  if (!name.toLowerCase().endsWith(".7z")) name += ".7z";
  return name;
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function setBusy(busy) {
  progressEl.hidden = !busy;
  cancelButton.hidden = !busy;
  createButton.hidden = busy;
  updateUi({ announceReady: false });
}

async function createArchive() {
  const problem = passwordProblem();
  if (problem) {
    setStatus(problem, "error");
    return;
  }
  if (entries.length === 0) {
    setStatus("ファイルを選んでください。", "error");
    return;
  }
  if (totalBytes() > 800 * 1024 * 1024) {
    const ok = window.confirm("合計800MiBを超えています。ブラウザのメモリ不足で失敗する可能性があります。続けますか？");
    if (!ok) return;
  }

  resultEl.hidden = true;
  logDetails.hidden = true;
  logEl.textContent = "";
  setStatus("ファイルを読み取っています…");
  setBusy(true);

  try {
    const prepared = [];
    const transfers = [];
    for (const entry of entries) {
      if (entry.kind === "directory") {
        prepared.push({ path: entry.path, kind: "directory", lastModified: entry.lastModified });
      } else {
        const buffer = await entry.file.arrayBuffer();
        prepared.push({
          path: entry.path,
          kind: "file",
          buffer,
          lastModified: entry.lastModified,
        });
        transfers.push(buffer);
      }
    }

    worker = new Worker(new URL("./worker.js?v=20261215-2", import.meta.url), { type: "module" });
    const phaseMessages = {
      engine: "暗号化エンジンを読み込んでいます…",
      staging: "ファイルを準備しています…",
      archiving: "封緘しています…",
      verifying: "作成した7zを自己検証しています…",
    };

    const result = await new Promise((resolve, reject) => {
      worker.addEventListener("message", (event) => {
        const message = event.data;
        if (message.type === "phase") setStatus(phaseMessages[message.phase] ?? "処理しています…");
        if (message.type === "done") resolve(message);
        if (message.type === "error") reject(new Error(message.message));
      });
      worker.addEventListener("error", (event) => reject(new Error(event.message || "Workerでエラーが発生しました。")));
      worker.postMessage({
        type: "create",
        entries: prepared,
        password: passwordInput.value,
        level: Number(levelSelect.value),
        solid: solidCheckbox.checked,
        verify: verifyCheckbox.checked,
      }, transfers);
    });

    const archiveBuffer = result.buffer;
    resultChecksum = await sha256Hex(archiveBuffer);
    resultName = sanitizeArchiveName(archiveNameInput.value);
    archiveNameInput.value = resultName;

    if (resultUrl) URL.revokeObjectURL(resultUrl);
    if (checksumUrl) URL.revokeObjectURL(checksumUrl);
    resultUrl = URL.createObjectURL(new Blob([archiveBuffer], { type: "application/x-7z-compressed" }));
    checksumUrl = URL.createObjectURL(new Blob([`${resultChecksum}  ${resultName}\n`], { type: "text/plain;charset=utf-8" }));

    const download = $("download-archive");
    download.href = resultUrl;
    download.download = resultName;
    $("result-name").textContent = resultName;
    $("result-size").textContent = formatBytes(archiveBuffer.byteLength);
    $("result-sha256").textContent = resultChecksum;
    resultEl.hidden = false;

    const combinedLog = [result.log, result.verifyLog && `\n--- 自己検証 ---\n${result.verifyLog}`].filter(Boolean).join("\n");
    if (combinedLog) {
      logEl.textContent = combinedLog;
      logDetails.hidden = false;
    }
    setStatus(verifyCheckbox.checked ? "封緘と自己検証が完了しました。" : "封緘が完了しました。", "ok");
  } catch (error) {
    if (error?.message !== "cancelled") {
      setStatus(error instanceof Error ? error.message : String(error), "error");
    }
  } finally {
    worker?.terminate();
    worker = null;
    setBusy(false);
  }
}

dropZone.addEventListener("click", () => fileInput.click());
dropZone.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    fileInput.click();
  }
});
for (const eventName of ["dragenter", "dragover"]) {
  dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropZone.classList.add("dragging");
  });
}
for (const eventName of ["dragleave", "drop"]) {
  dropZone.addEventListener(eventName, () => dropZone.classList.remove("dragging"));
}
dropZone.addEventListener("drop", handleDrop);

$("pick-files").addEventListener("click", () => fileInput.click());
$("pick-folder").addEventListener("click", () => folderInput.click());
clearFilesButton.addEventListener("click", () => {
  entries = [];
  updateUi();
  setStatus("選択を解除しました。");
});
fileInput.addEventListener("change", () => {
  addEntries(entriesFromFileList(fileInput.files, false));
  fileInput.value = "";
});
folderInput.addEventListener("change", () => {
  addEntries(entriesFromFileList(folderInput.files, true));
  folderInput.value = "";
});

passwordInput.addEventListener("input", updateUi);
passwordConfirmInput.addEventListener("input", updateUi);
$("toggle-password").addEventListener("click", (event) => {
  const showing = passwordInput.type === "text";
  passwordInput.type = showing ? "password" : "text";
  passwordConfirmInput.type = showing ? "password" : "text";
  event.currentTarget.textContent = showing ? "表示" : "隠す";
});
$("generate-password").addEventListener("click", async () => {
  const password = generatePassword(32);
  passwordInput.value = password;
  passwordConfirmInput.value = password;
  passwordInput.type = "text";
  passwordConfirmInput.type = "text";
  $("toggle-password").textContent = "隠す";
  updateUi();
  try {
    await navigator.clipboard.writeText(password);
    passwordHint.textContent = "32文字のパスワードを生成し、クリップボードへコピーしました。パスワードマネージャーへ保存してください。";
  } catch {
    passwordHint.textContent = "32文字のパスワードを生成しました。表示されているうちにパスワードマネージャーへ保存してください。";
  }
  passwordHint.className = "hint ok";
});

createButton.addEventListener("click", createArchive);
cancelButton.addEventListener("click", () => {
  worker?.terminate();
  worker = null;
  setBusy(false);
  setStatus("中止しました。", "error");
});
$("download-checksum").addEventListener("click", () => {
  if (!checksumUrl) return;
  const a = document.createElement("a");
  a.href = checksumUrl;
  a.download = `${resultName}.sha256.txt`;
  a.click();
});
$("copy-checksum").addEventListener("click", async () => {
  if (!resultChecksum) return;
  await navigator.clipboard.writeText(resultChecksum);
  setStatus("SHA-256をコピーしました。", "ok");
});

updateUi();

// ---------------------------------------------------------------------------
// 開封（unseal）: list, verify, and download individual files from a .7z.
// Everything stays in this browser; the archive and password are never sent.
// ---------------------------------------------------------------------------

const tabSeal = $("tab-seal");
const tabOpen = $("tab-open");
const sealPanel = $("seal-panel");
const openPanel = $("open-panel");
const openDropZone = $("open-drop-zone");
const openFileInput = $("open-file-input");
const openFileSummary = $("open-file-summary");
const openClearFileButton = $("open-clear-file");
const openPasswordInput = $("open-password");
const openListButton = $("open-list");
const openVerifyButton = $("open-verify");
const openCancelButton = $("open-cancel");
const openStatusEl = $("open-status");
const openProgressEl = $("open-progress");
const openEntriesWrap = $("open-entries-wrap");
const openEntriesSummary = $("open-entries-summary");
const openEntryList = $("open-entry-list");
const openLogDetails = $("open-log-details");
const openLogEl = $("open-log");

let openArchiveFile = null;
let openEntries = [];
let openWorker = null;

function setMode(mode) {
  const opening = mode === "open";
  tabSeal.setAttribute("aria-selected", String(!opening));
  tabOpen.setAttribute("aria-selected", String(opening));
  sealPanel.hidden = opening;
  openPanel.hidden = !opening;
}
tabSeal.addEventListener("click", () => setMode("seal"));
tabOpen.addEventListener("click", () => setMode("open"));

function setOpenStatus(message, kind = "") {
  openStatusEl.textContent = message;
  openStatusEl.className = `status ${kind}`.trim();
}

function updateOpenUi() {
  const busy = Boolean(openWorker);
  openClearFileButton.disabled = !openArchiveFile || busy;
  openListButton.disabled = !openArchiveFile || busy;
  openVerifyButton.disabled = !openArchiveFile || busy;
  openCancelButton.hidden = !busy;
  openProgressEl.hidden = !busy;
  if (!openArchiveFile) {
    openFileSummary.textContent = "まだ選択されていません。";
  } else {
    let summary = `${openArchiveFile.name} / ${formatBytes(openArchiveFile.size)}`;
    if (openArchiveFile.size > 200 * 1024 * 1024) {
      summary += " — 大きい書庫のため、PCのChrome推奨です。";
    }
    openFileSummary.textContent = summary;
  }
  for (const button of openEntryList.querySelectorAll("button")) {
    button.disabled = busy;
  }
}

function clearOpenEntries() {
  openEntries = [];
  openEntryList.replaceChildren();
  openEntriesWrap.hidden = true;
  openLogDetails.hidden = true;
  openLogEl.textContent = "";
}

function selectOpenArchive(file) {
  if (!file) return;
  openArchiveFile = file;
  clearOpenEntries();
  updateOpenUi();
  setOpenStatus("パスワードを入力して「中身を一覧表示」を押してください。");
}

openDropZone.addEventListener("click", () => openFileInput.click());
openDropZone.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    openFileInput.click();
  }
});
for (const eventName of ["dragenter", "dragover"]) {
  openDropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    openDropZone.classList.add("dragging");
  });
}
for (const eventName of ["dragleave", "drop"]) {
  openDropZone.addEventListener(eventName, () => openDropZone.classList.remove("dragging"));
}
openDropZone.addEventListener("drop", (event) => {
  event.preventDefault();
  selectOpenArchive(event.dataTransfer?.files?.[0]);
});
$("open-pick-file").addEventListener("click", () => openFileInput.click());
openFileInput.addEventListener("change", () => {
  selectOpenArchive(openFileInput.files?.[0]);
  openFileInput.value = "";
});
openClearFileButton.addEventListener("click", () => {
  openArchiveFile = null;
  clearOpenEntries();
  updateOpenUi();
  setOpenStatus("選択を解除しました。");
});
openPasswordInput.addEventListener("input", () => {
  // A listing was produced with the previous password; do not keep showing
  // names that the current password may not be entitled to see.
  if (openEntries.length > 0) {
    clearOpenEntries();
    setOpenStatus("パスワードが変わったため、一覧を消しました。もう一度一覧表示してください。");
  }
});
$("open-toggle-password").addEventListener("click", (event) => {
  const showing = openPasswordInput.type === "text";
  openPasswordInput.type = showing ? "password" : "text";
  event.currentTarget.textContent = showing ? "表示" : "隠す";
});

function friendlyOpenError(error) {
  if (error?.code === "wrong-password") {
    return "パスワードが違うか、書庫が壊れているため開けませんでした。中身は表示していません。";
  }
  if (error?.code === "corrupt-archive") {
    return "書庫が壊れているか、7z形式ではないため開けませんでした。";
  }
  return error instanceof Error ? error.message : String(error);
}

async function runOpenWorker(message) {
  const buffer = await openArchiveFile.arrayBuffer();
  openWorker = new Worker(new URL("./worker.js?v=20261215-2", import.meta.url), { type: "module" });
  const phaseMessages = {
    engine: "暗号化エンジンを読み込んでいます…",
    listing: "中身を読み取っています…",
    verifying: "全体を検証しています…",
    extracting: "ファイルを取り出しています…",
  };
  try {
    return await new Promise((resolve, reject) => {
      openWorker.addEventListener("message", (event) => {
        const reply = event.data;
        if (reply.type === "phase") setOpenStatus(phaseMessages[reply.phase] ?? "処理しています…");
        if (reply.type === "listed" || reply.type === "verified" || reply.type === "extracted") resolve(reply);
        if (reply.type === "error") {
          const error = new Error(reply.message);
          error.code = reply.code;
          reject(error);
        }
      });
      openWorker.addEventListener("error", (event) => reject(new Error(event.message || "Workerでエラーが発生しました。")));
      openWorker.postMessage({ ...message, buffer, password: openPasswordInput.value }, [buffer]);
    });
  } finally {
    openWorker?.terminate();
    openWorker = null;
    updateOpenUi();
  }
}

function showOpenLog(log) {
  if (log) {
    openLogEl.textContent = log;
    openLogDetails.hidden = false;
  }
}

// Flatten "folder/name.txt" to "folder__name.txt" so downloads from
// different folders never collide, and strip anything path-like or unsafe
// from hostile archive entry names.
function downloadNameFor(entryPath, usedNames) {
  const parts = entryPath
    .replaceAll("\\", "/")
    .split("/")
    .filter((part) => part !== "" && part !== "." && part !== "..")
    .map((part) => part.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").replace(/^\.+/, "-"));
  let name = parts.join("__") || "file";
  if (usedNames.has(name)) {
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    let suffix = 2;
    while (usedNames.has(`${stem} (${suffix})${ext}`)) suffix += 1;
    name = `${stem} (${suffix})${ext}`;
  }
  usedNames.add(name);
  return name;
}

async function downloadEntry(entry, button) {
  if (entry.size > 200 * 1024 * 1024) {
    const ok = window.confirm(
      `「${entry.path}」は ${formatBytes(entry.size)} あります。ブラウザのメモリ不足で失敗する可能性があります。PCのChrome推奨ですが、続けますか？`,
    );
    if (!ok) return;
  }
  button.disabled = true;
  setOpenStatus(`「${entry.path}」を取り出しています…`);
  updateOpenUi();
  try {
    const result = await runOpenWorker({ type: "extract", path: entry.path });
    const url = URL.createObjectURL(new Blob([result.buffer], { type: "application/octet-stream" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = entry.downloadName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    showOpenLog(result.log);
    setOpenStatus(`「${entry.downloadName}」をダウンロードしました。`, "ok");
  } catch (error) {
    if (error?.message !== "cancelled") setOpenStatus(friendlyOpenError(error), "error");
  } finally {
    updateOpenUi();
  }
}

function renderOpenEntries() {
  const files = openEntries.filter((entry) => !entry.folder);
  const folders = openEntries.filter((entry) => entry.folder);
  const total = files.reduce((sum, entry) => sum + entry.size, 0);
  const parts = [`${files.length}ファイル`, `合計 ${formatBytes(total)}`];
  if (folders.length) parts.push(`フォルダ${folders.length}件`);
  openEntriesSummary.textContent = parts.join(" / ");

  const usedNames = new Set();
  for (const entry of openEntries) {
    entry.downloadName = entry.folder ? "" : downloadNameFor(entry.path, usedNames);
  }

  openEntryList.replaceChildren();
  const visible = openEntries.slice(0, 1000);
  for (const entry of visible) {
    const li = document.createElement("li");
    const path = document.createElement("span");
    path.className = "path";
    path.textContent = entry.folder ? `${entry.path}/` : entry.path;
    const size = document.createElement("span");
    size.className = "size";
    size.textContent = entry.folder ? "フォルダ" : formatBytes(entry.size);
    li.append(path, size);
    if (!entry.folder) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ghost";
      button.textContent = "ダウンロード";
      button.addEventListener("click", () => downloadEntry(entry, button));
      li.append(button);
    }
    openEntryList.append(li);
  }
  if (openEntries.length > visible.length) {
    const li = document.createElement("li");
    li.textContent = `ほか ${openEntries.length - visible.length} 件（多すぎるため表示を省略しています）`;
    openEntryList.append(li);
  }
  openEntriesWrap.hidden = false;
}

openListButton.addEventListener("click", async () => {
  if (!openArchiveFile || openWorker) return;
  clearOpenEntries();
  setOpenStatus("中身を読み取っています…");
  updateOpenUi();
  try {
    const result = await runOpenWorker({ type: "list" });
    openEntries = result.entries;
    renderOpenEntries();
    showOpenLog(result.log);
    setOpenStatus("中身を表示しました。必要なファイルを個別にダウンロードできます。", "ok");
  } catch (error) {
    clearOpenEntries();
    if (error?.message !== "cancelled") setOpenStatus(friendlyOpenError(error), "error");
  } finally {
    updateOpenUi();
  }
});

openVerifyButton.addEventListener("click", async () => {
  if (!openArchiveFile || openWorker) return;
  setOpenStatus("全体を検証しています…");
  updateOpenUi();
  try {
    const result = await runOpenWorker({ type: "verify" });
    showOpenLog(result.log);
    setOpenStatus("検証に成功しました。書庫は壊れていません。", "ok");
  } catch (error) {
    if (error?.message !== "cancelled") {
      setOpenStatus(`検証に失敗しました。${friendlyOpenError(error)}`, "error");
    }
  } finally {
    updateOpenUi();
  }
});

openCancelButton.addEventListener("click", () => {
  openWorker?.terminate();
  openWorker = null;
  updateOpenUi();
  setOpenStatus("中止しました。", "error");
});

updateOpenUi();
