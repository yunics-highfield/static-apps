import SevenZip from "./vendor/7z-wasm/7zz.es6.js?v=20261215-6";
import {
  createEncrypted7z,
  verifyEncrypted7z,
  listEncrypted7z,
  extractFileFrom7z,
} from "./archive-core.mjs?v=20261215-6";

const WASM_SHA256 = "e16c6997e2eaa89575c0dd1f305074be629c3f4d87246244d37fd19debc8a285";
const locateFile = (path) => new URL(`./vendor/7z-wasm/${path}?v=20261215-6`, import.meta.url).href;
let wasmBinaryPromise = null;

async function loadWasmBinary() {
  if (!("DecompressionStream" in self)) {
    throw new Error("このブラウザは暗号化エンジンの展開に対応していません。最新版のChrome、Edge、Firefox、Safariでお試しください。");
  }

  const response = await fetch(new URL("./vendor/7z-wasm/7zz.wasm.gz.b64?v=20261215-6", import.meta.url));
  if (!response.ok) throw new Error("暗号化エンジンを読み込めませんでした。");

  const base64 = (await response.text()).replace(/\s+/g, "");
  const binary = atob(base64);
  const gzipped = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) gzipped[i] = binary.charCodeAt(i);

  const decompressed = new Response(
    new Blob([gzipped]).stream().pipeThrough(new DecompressionStream("gzip")),
  );
  const wasmBinary = await decompressed.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", wasmBinary);
  const actual = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  if (actual !== WASM_SHA256) {
    throw new Error("暗号化エンジンの完全性確認に失敗しました。ページを再読み込みしてください。");
  }
  return wasmBinary;
}

function getWasmBinary() {
  wasmBinaryPromise ??= loadWasmBinary();
  return wasmBinaryPromise;
}

const phase = (name) => self.postMessage({ type: "phase", phase: name });

async function handleCreate(data, wasmBinary) {
  const { entries, password, level, solid, verify } = data;
  const preparedEntries = entries.map((entry) => ({
    path: entry.path,
    kind: entry.kind,
    lastModified: entry.lastModified,
    data: entry.kind === "file" ? new Uint8Array(entry.buffer) : undefined,
  }));

  const { archive, log } = await createEncrypted7z({
    SevenZip,
    locateFile,
    wasmBinary,
    entries: preparedEntries,
    password,
    level,
    solid,
    onPhase: phase,
  });

  let verifyLog = "";
  if (verify) {
    ({ log: verifyLog } = await verifyEncrypted7z({
      SevenZip,
      locateFile,
      wasmBinary,
      archive,
      password,
      onPhase: phase,
    }));
  }

  // Copy into a fresh ArrayBuffer so it can be transferred back to the page.
  const buffer = archive.slice().buffer;
  self.postMessage({ type: "done", buffer, log, verifyLog }, [buffer]);
}

async function handleList(data, wasmBinary) {
  const { entries, log } = await listEncrypted7z({
    SevenZip,
    locateFile,
    wasmBinary,
    archive: new Uint8Array(data.buffer),
    password: data.password,
    onPhase: phase,
  });
  self.postMessage({ type: "listed", entries, log });
}

async function handleVerify(data, wasmBinary) {
  const { log } = await verifyEncrypted7z({
    SevenZip,
    locateFile,
    wasmBinary,
    archive: new Uint8Array(data.buffer),
    password: data.password,
    onPhase: phase,
  });
  self.postMessage({ type: "verified", log });
}

async function handleExtract(data, wasmBinary) {
  const { data: extracted, log } = await extractFileFrom7z({
    SevenZip,
    locateFile,
    wasmBinary,
    archive: new Uint8Array(data.buffer),
    password: data.password,
    path: data.path,
    onPhase: phase,
  });
  const buffer = extracted.slice().buffer;
  self.postMessage({ type: "extracted", buffer, log }, [buffer]);
}

self.addEventListener("message", async (event) => {
  const data = event.data ?? {};
  try {
    phase("engine");
    const wasmBinary = await getWasmBinary();
    if (data.type === "list") await handleList(data, wasmBinary);
    else if (data.type === "verify") await handleVerify(data, wasmBinary);
    else if (data.type === "extract") await handleExtract(data, wasmBinary);
    else await handleCreate(data, wasmBinary);
  } catch (error) {
    self.postMessage({
      type: "error",
      code: error?.code ?? "",
      message: error instanceof Error ? error.message : String(error),
    });
  }
});
