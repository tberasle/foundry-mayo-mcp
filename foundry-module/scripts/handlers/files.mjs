import {
  MODULE_ID,
  getFilePicker,
  normalizeDataPath,
  assertSafeUploadPath,
  ensureDirectory,
  base64ToFile
} from "../utils.mjs";

export const fileHandlers = {
  "files.browse": async ({ path = "", source = "data", extensions, query, limit, relative = false } = {}) => {
    const FP = getFilePicker();
    const target = normalizeDataPath(path);
    const options = {};
    if (Array.isArray(extensions) && extensions.length > 0) {
      options.extensions = extensions;
    }
    const res = await FP.browse(source, target, options);
    const resolvedTarget = res.target ?? target;
    let dirs = res.dirs ?? [];
    let files = res.files ?? [];
    if (query) {
      const q = String(query).toLowerCase();
      dirs = dirs.filter((d) => String(d).toLowerCase().includes(q));
      files = files.filter((f) => String(f).toLowerCase().includes(q));
    }
    const totalFiles = files.length;
    let truncated = false;
    if (limit !== undefined && limit !== null) {
      const cap = Math.min(Math.max(Number(limit) || 100, 1), 1000);
      if (files.length > cap) {
        files = files.slice(0, cap);
        truncated = true;
      }
    }
    if (relative && resolvedTarget) {
      const prefix = resolvedTarget.replace(/\/+$/, "") + "/";
      files = files.map((f) => (String(f).startsWith(prefix) ? String(f).slice(prefix.length) : f));
    }
    return {
      source,
      target: resolvedTarget,
      dirs,
      files,
      ...(totalFiles !== files.length ? { totalFiles, truncated } : {})
    };
  },

  "files.mkdir": async ({ path } = {}) => {
    const created = await ensureDirectory(path);
    return { created: true, path: created };
  },

  "files.upload": async ({
    base64Data,
    filename,
    mimeType = "application/octet-stream",
    targetDir,
    source = "data",
    notify = false
  } = {}) => {
    if (!base64Data) throw new Error("base64Data is required");
    if (!filename) throw new Error("filename is required");

    const defaultRoot = game.settings.get(MODULE_ID, "defaultUploadRoot") || "assets/foundry-mayo-mcp";
    const safeDir = await ensureDirectory(targetDir || defaultRoot);
    const safeFilename = String(filename).replace(/[\\/:*?"<>|]/g, "_");
    const file = base64ToFile(base64Data, safeFilename, mimeType);

    const FP = getFilePicker();
    const result = await FP.upload(source, safeDir, file, {}, { notify });
    if (!result?.path) {
      throw new Error(`Foundry FilePicker.upload did not return a path for "${safeFilename}" in "${safeDir}".`);
    }
    return {
      path: result.path,
      targetDir: safeDir,
      filename: safeFilename,
      sizeBytes: file.size,
      mimeType
    };
  }
};
