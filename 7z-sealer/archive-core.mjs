const ALLOWED_LEVELS = new Set([0, 1, 5, 9]);

export function normalizeArchivePath(input) {
  if (typeof input !== "string") throw new Error("パスが文字列ではありません。");
  const normalized = input.replaceAll("\\", "/").replace(/^\/+/, "");
  const parts = normalized.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0) throw new Error("空のパスは追加できません。");
  if (parts.some((part) => part === ".." || part.includes("\0"))) {
    throw new Error(`安全でないパスです: ${input}`);
  }
  return parts.join("/");
}

function cleanLog(lines) {
  return lines
    .join("\n")
    .replaceAll("\b", "")
    .replace(/^\s*0M Scan.*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function ensureDirectories(FS, path) {
  const parts = path.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current += `/${part}`;
    try {
      FS.mkdir(current);
    } catch (error) {
      // Emscripten throws an ErrnoError with errno 20 (EEXIST) for existing dirs.
      if (error?.errno !== 20) throw error;
    }
  }
}

function parentPath(path) {
  const index = path.lastIndexOf("/");
  return index === -1 ? "" : path.slice(0, index);
}

function sevenZipError(code, logs) {
  const detail = cleanLog(logs).split("\n").filter(Boolean).slice(-8).join("\n");
  const error = new Error(detail || `7-Zipが終了コード ${code} で失敗しました。`);
  if (/wrong password|cannot open encrypted archive/i.test(detail)) {
    error.code = "wrong-password";
  } else if (/data error|headers error|crc failed|is not archive|unexpected end of archive/i.test(detail)) {
    error.code = "corrupt-archive";
  }
  return error;
}

function runSevenZip(module, args, logs) {
  let code;
  try {
    code = module.callMain([...args]);
  } catch (error) {
    code = typeof error?.status === "number" ? error.status : 1;
    if (code !== 0) throw sevenZipError(code, logs);
  }
  if (code !== 0) throw sevenZipError(code, logs);
  return code;
}

function passwordArgs(password) {
  // An empty password means "no password switch", so plain (unencrypted)
  // archives can be opened too. Passing a bare "-p" would prompt instead.
  return typeof password === "string" && password.length > 0 ? [`-p${password}`] : [];
}

async function openArchive({ SevenZip, locateFile, wasmBinary, archive }) {
  if (typeof SevenZip !== "function") throw new Error("7z-wasmが読み込まれていません。");
  if (!(archive instanceof Uint8Array) || archive.length === 0) {
    throw new Error("開封対象の7zファイルが不正です。");
  }
  const logs = [];
  const sevenZip = await SevenZip({
    locateFile,
    wasmBinary,
    print: (line) => logs.push(line),
    printErr: (line) => logs.push(line),
  });
  sevenZip.FS.writeFile("/archive.7z", archive);
  return { sevenZip, logs };
}

/**
 * Create a header-encrypted .7z archive entirely in memory.
 *
 * entries: Array<{ path: string, kind?: "file" | "directory", data?: Uint8Array, lastModified?: number }>
 */
export async function createEncrypted7z({
  SevenZip,
  locateFile,
  wasmBinary,
  entries,
  password,
  level = 0,
  solid = false,
  onPhase = () => {},
}) {
  if (typeof SevenZip !== "function") throw new Error("7z-wasmが読み込まれていません。");
  if (!Array.isArray(entries) || entries.length === 0) throw new Error("ファイルが選択されていません。");
  if (typeof password !== "string" || password.length < 12) {
    throw new Error("パスワードは12文字以上にしてください。");
  }
  if (!ALLOWED_LEVELS.has(level)) throw new Error("対応していない圧縮レベルです。");

  const normalizedEntries = entries.map((entry) => ({
    path: normalizeArchivePath(entry.path),
    kind: entry.kind === "directory" ? "directory" : "file",
    data: entry.data,
    lastModified: entry.lastModified,
  }));

  const seen = new Set();
  for (const entry of normalizedEntries) {
    if (seen.has(entry.path)) throw new Error(`同じパスが重複しています: ${entry.path}`);
    seen.add(entry.path);
    if (entry.kind === "file" && !(entry.data instanceof Uint8Array)) {
      throw new Error(`ファイル内容を読み取れませんでした: ${entry.path}`);
    }
  }

  onPhase("engine");
  const logs = [];
  const sevenZip = await SevenZip({
    locateFile,
    wasmBinary,
    print: (line) => logs.push(line),
    printErr: (line) => logs.push(line),
  });
  const { FS } = sevenZip;

  onPhase("staging");
  FS.mkdir("/input");
  FS.mkdir("/output");

  for (const entry of normalizedEntries) {
    if (entry.kind === "directory") {
      ensureDirectories(FS, `/input/${entry.path}`);
    } else {
      const parent = parentPath(entry.path);
      if (parent) ensureDirectories(FS, `/input/${parent}`);
      FS.writeFile(`/input/${entry.path}`, entry.data);
    }
    if (Number.isFinite(entry.lastModified) && entry.lastModified > 0 && typeof FS.utime === "function") {
      try {
        FS.utime(`/input/${entry.path}`, entry.lastModified, entry.lastModified);
      } catch {
        // Timestamps are metadata only; never fail archive creation for them.
      }
    }
  }

  const filePaths = normalizedEntries.filter((entry) => entry.kind === "file").map((entry) => entry.path);
  const explicitEmptyDirectories = normalizedEntries
    .filter((entry) => entry.kind === "directory")
    .filter((dir) => !normalizedEntries.some((entry) => entry !== dir && entry.path.startsWith(`${dir.path}/`)))
    .map((entry) => entry.path);
  const pathsToAdd = [...explicitEmptyDirectories, ...filePaths];
  if (pathsToAdd.length === 0) throw new Error("アーカイブへ追加できる項目がありません。");

  onPhase("archiving");
  FS.chdir("/input");
  runSevenZip(
    sevenZip,
    [
      "a",
      "-t7z",
      "-y",
      "-mmt=1",
      `-p${password}`,
      "-mhe=on",
      `-mx=${level}`,
      `-ms=${level > 0 && solid ? "on" : "off"}`,
      "/output/archive.7z",
      ...pathsToAdd,
    ],
    logs,
  );

  const archive = FS.readFile("/output/archive.7z");
  if (!(archive instanceof Uint8Array) || archive.length < 32) {
    throw new Error("アーカイブの生成結果が不正です。");
  }
  return { archive, log: cleanLog(logs) };
}

export async function verifyEncrypted7z({ SevenZip, locateFile, wasmBinary, archive, password, onPhase = () => {} }) {
  onPhase("verifying");
  const { sevenZip, logs } = await openArchive({ SevenZip, locateFile, wasmBinary, archive });
  runSevenZip(sevenZip, ["t", "-y", ...passwordArgs(password), "/archive.7z"], logs);
  return { log: cleanLog(logs) };
}

function parseTechnicalListing(log) {
  const lines = log.split("\n");
  const separator = lines.findIndex((line) => line.trim() === "----------");
  if (separator === -1) throw new Error("アーカイブの中身を読み取れませんでした。");
  const entries = [];
  let current = null;
  const flush = () => {
    if (current && typeof current.path === "string" && current.path !== "") entries.push(current);
    current = null;
  };
  for (const line of lines.slice(separator + 1)) {
    if (line.trim() === "") {
      flush();
      continue;
    }
    const match = line.match(/^([^=]+?) = (.*)$/);
    if (!match) continue;
    const [, key, value] = match;
    current ??= {};
    if (key === "Path") current.path = value;
    else if (key === "Size") current.size = Number.parseInt(value, 10) || 0;
    else if (key === "Packed Size") current.packedSize = Number.parseInt(value, 10) || 0;
    else if (key === "Folder") current.folder = value.trim() === "+";
    else if (key === "Attributes") current.attributes = value;
  }
  flush();
  return entries.map((entry) => ({
    path: entry.path,
    size: entry.size ?? 0,
    packedSize: entry.packedSize ?? 0,
    // Older archives may omit "Folder"; fall back to the DOS directory bit.
    folder: entry.folder ?? /(^|\s)D/.test(entry.attributes ?? ""),
  }));
}

/**
 * List the contents of a (possibly header-encrypted) .7z archive in memory.
 * With a wrong password this throws an error with code "wrong-password"
 * before any entry name is revealed.
 */
export async function listEncrypted7z({ SevenZip, locateFile, wasmBinary, archive, password, onPhase = () => {} }) {
  onPhase("listing");
  const { sevenZip, logs } = await openArchive({ SevenZip, locateFile, wasmBinary, archive });
  runSevenZip(sevenZip, ["l", "-slt", "-y", ...passwordArgs(password), "/archive.7z"], logs);
  const log = cleanLog(logs);
  return { entries: parseTechnicalListing(log), log };
}

/**
 * Extract exactly one entry from a .7z archive in memory.
 * Flat extraction ("e") plus an exact-name match ("-spd" disables wildcards)
 * keeps archive paths from ever steering where data lands, even for hostile
 * archives containing "../" style names.
 */
export async function extractFileFrom7z({ SevenZip, locateFile, wasmBinary, archive, password, path, onPhase = () => {} }) {
  if (typeof path !== "string" || path === "") throw new Error("取り出すファイルが指定されていません。");
  onPhase("extracting");
  const { sevenZip, logs } = await openArchive({ SevenZip, locateFile, wasmBinary, archive });
  sevenZip.FS.mkdir("/out");
  runSevenZip(
    sevenZip,
    ["e", "-y", "-spd", ...passwordArgs(password), "-o/out", "/archive.7z", "--", path],
    logs,
  );
  const names = sevenZip.FS.readdir("/out").filter((name) => name !== "." && name !== "..");
  const files = names.filter((name) => {
    try {
      // lstat (not stat) so a symlink entry is never followed.
      const stat = sevenZip.FS.lstat ?? sevenZip.FS.stat;
      return (stat(`/out/${name}`).mode & 0o170000) === 0o100000;
    } catch {
      return false;
    }
  });
  if (files.length !== 1) {
    throw new Error(`ファイルを1件だけ取り出せませんでした: ${path}`);
  }
  const data = sevenZip.FS.readFile(`/out/${files[0]}`);
  if (!(data instanceof Uint8Array)) throw new Error(`ファイル内容を読み取れませんでした: ${path}`);
  return { data, log: cleanLog(logs) };
}
