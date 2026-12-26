export const MODULE_ID = "foundry-mayo-mcp";

/**
 * Standard Foundry document flags stamping every MCP-generated document for safe audit & cleanup.
 */
export function mcpGeneratedFlags({ batch, source } = {}) {
  return {
    [MODULE_ID]: {
      generated: true,
      createdAt: new Date().toISOString(),
      ...(batch ? { batch: String(batch) } : {}),
      ...(source ? { source: String(source) } : {})
    }
  };
}

/**
 * Returns the Foundry v14 FilePicker implementation without triggering legacy global deprecation warnings.
 */
export function getFilePicker() {
  return (
    foundry?.applications?.apps?.FilePicker?.implementation ??
    foundry?.applications?.apps?.FilePicker ??
    globalThis.FilePicker
  );
}

/**
 * Normalize a Foundry Data/ relative path and guard against v13/v14 protected upload directories.
 */
export function normalizeDataPath(rawPath) {
  const cleaned = String(rawPath ?? "")
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\/{2,}/g, "/");
  return cleaned;
}

const PROTECTED_ROOTS = new Set(["", ".", "..", "modules", "systems", "worlds"]);

export function assertSafeUploadPath(rawPath) {
  const path = normalizeDataPath(rawPath);
  if (!path || path.includes("..")) {
    throw new Error(`Unsafe upload path "${rawPath}". Provide a safe subfolder like "assets/maps".`);
  }
  const firstSegment = path.split("/")[0].toLowerCase();
  if (PROTECTED_ROOTS.has(firstSegment)) {
    throw new Error(
      `Foundry v14 blocks direct uploads into protected root "${firstSegment}". Use a subfolder under "assets/" (e.g., "assets/maps").`
    );
  }
  return path;
}

const ensuredDirs = new Set();

export function clearEnsuredDirsCache() {
  ensuredDirs.clear();
}

/**
 * Recursively ensures every directory segment exists under Foundry's "data" source.
 * Caches verified directory prefixes in-memory to eliminate redundant FilePicker HTTP calls.
 */
export async function ensureDirectory(rawPath) {
  const path = assertSafeUploadPath(rawPath);
  if (ensuredDirs.has(path)) return path;

  const FP = getFilePicker();
  const segments = path.split("/");
  let current = "";
  for (const seg of segments) {
    current = current ? `${current}/${seg}` : seg;
    if (ensuredDirs.has(current)) continue;
    try {
      await FP.createDirectory("data", current);
    } catch (err) {
      const msg = String(err?.message ?? err ?? "").toLowerCase();
      if (!msg.includes("exist") && !msg.includes("eexist")) {
        // Verify if directory already exists via browse before failing
        try {
          await FP.browse("data", current);
        } catch {
          throw err;
        }
      }
    }
    ensuredDirs.add(current);
  }
  return path;
}

/**
 * Convert a base64 string into a browser File object for FilePicker.upload.
 */
export function base64ToFile(base64Data, filename, mimeType = "application/octet-stream") {
  const clean = base64Data.includes(",") ? base64Data.split(",").pop() : base64Data;
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new File([bytes], filename, { type: mimeType });
}

/**
 * Computes the scene's background image bounding rectangle on the Foundry canvas,
 * properly accounting for Foundry's canvas padding even when the scene is not currently viewed.
 */
export function getSceneImageRect(scene) {
  if (scene?.dimensions && Number.isFinite(scene.dimensions.sceneX)) {
    return {
      sceneX: scene.dimensions.sceneX,
      sceneY: scene.dimensions.sceneY,
      sceneWidth: scene.dimensions.sceneWidth ?? scene.width,
      sceneHeight: scene.dimensions.sceneHeight ?? scene.height,
      gridSize: scene.grid?.size ?? 100
    };
  }
  const width = scene.width ?? 4000;
  const height = scene.height ?? 3000;
  const gridSize = scene.grid?.size ?? 100;
  const padding = scene.padding ?? 0.25;
  const padX = Math.ceil((width * padding) / gridSize) * gridSize;
  const padY = Math.ceil((height * padding) / gridSize) * gridSize;
  return {
    sceneX: padX,
    sceneY: padY,
    sceneWidth: width,
    sceneHeight: height,
    gridSize
  };
}

/**
 * Resolves normalized (0..1), grid (col, row), or pixel coordinates into exact Foundry Scene coordinates.
 */
export function resolveSceneCoordinates(scene, { x, y, coordMode = "normalized", relativeToImage = true }) {
  const rect = getSceneImageRect(scene);
  if (coordMode === "normalized") {
    const nx = Math.max(0, Math.min(1, Number(x)));
    const ny = Math.max(0, Math.min(1, Number(y)));
    return {
      x: Math.round(rect.sceneX + nx * rect.sceneWidth),
      y: Math.round(rect.sceneY + ny * rect.sceneHeight)
    };
  }
  if (coordMode === "grid") {
    return {
      x: Math.round(rect.sceneX + (Number(x) + 0.5) * rect.gridSize),
      y: Math.round(rect.sceneY + (Number(y) + 0.5) * rect.gridSize)
    };
  }
  // pixel mode
  if (relativeToImage) {
    return {
      x: Math.round(rect.sceneX + Number(x)),
      y: Math.round(rect.sceneY + Number(y))
    };
  }
  return {
    x: Math.round(Number(x)),
    y: Math.round(Number(y))
  };
}

/**
 * Build full slash-separated path for a Foundry Folder document.
 */
export function getFolderPath(folder) {
  if (!folder) return "";
  const parts = [folder.name];
  let parent = folder.folder;
  let guard = 0;
  while (parent && guard++ < 20) {
    parts.unshift(parent.name);
    parent = parent.folder;
  }
  return parts.join("/");
}

/**
 * Find or recursively create a nested Foundry sidebar folder path (e.g., "Campaign/Act 1/Starports").
 */
export async function resolveOrCreateFolder(folderPath, type, { color, createMissing = true, batch, source } = {}) {
  const normalized = normalizeDataPath(folderPath);
  if (!normalized) return null;

  const segments = normalized.split("/");
  let parentId = null;
  let currentFolder = null;

  for (let i = 0; i < segments.length; i++) {
    const name = segments[i];
    const existing = game.folders.find(
      (f) => f.type === type && f.name === name && (f.folder?.id ?? null) === parentId
    );
    if (existing) {
      currentFolder = existing;
      parentId = existing.id;
    } else {
      if (!createMissing) return null;
      const folderData = {
        name,
        type,
        folder: parentId,
        flags: mcpGeneratedFlags({ batch, source: source ?? "folder" })
      };
      if (color && i === segments.length - 1) {
        folderData.color = color;
      }
      currentFolder = await Folder.create(folderData);
      parentId = currentFolder.id;
    }
  }
  return currentFolder;
}

/**
 * Find a scene by ID, name, or fall back to viewed/active scene.
 */
export function resolveScene(sceneIdOrName) {
  if (!sceneIdOrName) {
    const scene = canvas?.scene ?? game.scenes.viewed ?? game.scenes.active;
    if (!scene) throw new Error("No sceneId provided and no active/viewed scene found.");
    return scene;
  }
  const byId = game.scenes.get(sceneIdOrName);
  if (byId) return byId;
  const byName = game.scenes.find((s) => s.name.toLowerCase() === String(sceneIdOrName).toLowerCase());
  if (byName) return byName;
  throw new Error(`Scene not found: "${sceneIdOrName}"`);
}
