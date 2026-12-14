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

function runSevenZip(module, args, logs) {
  let code;
  try {
    code = module.callMain([...args]);
  } catch (error) {
    code = typeof error?.status === "number" ? error.status : 1;
    if (code !== 0) {
      const detail = cleanLog(logs).split("\n").filter(Boolean).slice(-8).join("\n");
      throw new Error(detail || `7-Zipが終了コード ${code} で失敗しました。`);
    }
  }
  if (code !== 0) {
    const detail = cleanLog(logs).split("\n").filter(Boolean).slice(-8).join("\n");
    throw new Error(detail || `7-Zipが終了コード ${code} で失敗しました。`);
  }
  return code;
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
  if (!(archive instanceof Uint8Array)) throw new Error("検証対象のアーカイブが不正です。");
  onPhase("verifying");
  const logs = [];
  const sevenZip = await SevenZip({
    locateFile,
    wasmBinary,
    print: (line) => logs.push(line),
    printErr: (line) => logs.push(line),
  });
  sevenZip.FS.writeFile("/archive.7z", archive);
  runSevenZip(sevenZip, ["t", "-y", `-p${password}`, "/archive.7z"], logs);
  return { log: cleanLog(logs) };
}
