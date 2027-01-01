/**
 * Manifest readers/writers compatible with existing campaign-notes manifests:
 *  - campaign-notes/systems/<slug>.json (schemaVersion 2)
 *  - campaign-notes/ship-interiors/<manufacturerSlug>/<slug>/manifest.json
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BUNDLED_SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function resolveQueryScript(scriptName, repoRoot) {
  if (repoRoot) {
    const inRepo = path.join(repoRoot, "mcp-server", "scripts", scriptName);
    if (fs.existsSync(inRepo)) return inRepo;
  }
  const bundled = path.join(BUNDLED_SCRIPTS_DIR, scriptName);
  return fs.existsSync(bundled) ? bundled : null;
}

export function hashFileSha256(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function toPosixPath(p) {
  return String(p ?? "").replace(/\\/g, "/");
}

export function slugify(str) {
  return String(str ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function getOutputDir(spec, repoRoot) {
  if (spec.kind === "ship-interior") {
    const mfgSlug = spec.ship?.manufacturerSlug || slugify(spec.ship?.manufacturer || "miscellaneous");
    return path.join(repoRoot, "campaign-notes", "ship-interiors", mfgSlug, spec.slug);
  }
  if (spec.kind === "sector") {
    const secSlug = spec.sectorMeta?.sectorSlug || spec.slug;
    return path.join(repoRoot, "campaign-notes", "sectors", secSlug);
  }
  return path.join(repoRoot, "campaign-notes", "systems", spec.slug);
}

export function getManifestPath(spec, repoRoot) {
  if (spec.kind === "ship-interior") {
    return path.join(getOutputDir(spec, repoRoot), "manifest.json");
  }
  if (spec.kind === "sector") {
    return path.join(getOutputDir(spec, repoRoot), "sector.json");
  }
  return path.join(repoRoot, "campaign-notes", "systems", `${spec.slug}.json`);
}

/**
 * Reads and parses a JSON file, stripping a leading UTF-8 BOM if present
 * (Windows PowerShell 5.1's `Set-Content -Encoding UTF8` writes a BOM).
 */
export function readJsonFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  return JSON.parse(raw);
}

export function readExistingManifest(manifestPath) {
  if (!fs.existsSync(manifestPath)) return null;
  try {
    return readJsonFile(manifestPath);
  } catch {
    return null;
  }
}

export function writeJsonAtomic(filePath, data, opts = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const content = (opts?.compact ? JSON.stringify(data) : JSON.stringify(data, null, 2)) + "\n";
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function buildSystemManifest(spec, buildState, existing = null) {
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  return {
    schemaVersion: 2,
    systemName: spec.name,
    slug: spec.slug,
    batch: spec.batch,
    preset: spec.preset ?? "Standard",
    starClass: spec.starClass ?? "",
    partyLevel: spec.partyLevel ?? 3,
    rootFolder: spec.rootFolder,
    starChartJson: spec.sector?.sectorSlug
      ? `campaign-notes/sectors/${spec.sector.sectorSlug}/sector.json`
      : "",
    actorsSeeded: buildState.actors.length > 0 || buildState.scenes.some((s) => s.tokens > 0),
    soundsSeeded: buildState.scenes.some((s) => s.sounds > 0),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    playlistId: buildState.playlist?.id ?? null,
    fileHashes: buildState.fileHashes ?? existing?.fileHashes ?? {},
    folders: buildState.folders,
    scenes: buildState.scenes,
    journals: buildState.journals,
    actors: buildState.actors,
    loot: buildState.loot,
    rollTables: buildState.rollTables,
    links: buildState.links
  };
}

export function buildShipManifest(spec, buildState, existing = null) {
  return {
    shipName: spec.name,
    manufacturer: spec.ship?.manufacturer ?? "Miscellaneous",
    manufacturerSlug: spec.ship?.manufacturerSlug ?? slugify(spec.ship?.manufacturer ?? "miscellaneous"),
    shipClass: spec.ship?.shipClass ?? "",
    compendiumActorUuid: spec.ship?.compendiumActorUuid ?? "",
    exteriorTokenPath: spec.ship?.exteriorTokenPath ? toPosixPath(spec.ship.exteriorTokenPath) : "",
    batch: spec.batch,
    state: spec.ship?.state ?? "active",
    rootFolder: spec.rootFolder,
    updatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    playlistId: buildState.playlist?.id ?? null,
    fileHashes: buildState.fileHashes ?? existing?.fileHashes ?? {},
    decks: buildState.scenes.map((s, idx) => ({
      deckNumber: s.deckNumber ?? idx + 1,
      ...(s.key ? { key: s.key } : {}),
      name: s.name,
      sceneId: s.id,
      compendiumSceneUuid: s.compendiumSceneUuid ?? "",
      tier: s.tier,
      folderPath: s.folderPath,
      localMapPath: toPosixPath(s.localMapPath),
      foundryMapPath: toPosixPath(s.foundryMapPath ?? ""),
      sceneWidth: s.sceneWidth ?? null,
      sceneHeight: s.sceneHeight ?? null,
      gridSize: s.gridSize ?? 100,
      startAreaNormalized: s.startAreaNormalized ?? null,
      wallCount: s.walls,
      lightCount: s.lights,
      soundCount: s.sounds,
      noteCount: s.notes,
      tokenCount: s.tokens
    })),
    actors: buildState.actors,
    journals: buildState.journals,
    loot: buildState.loot,
    rollTables: buildState.rollTables,
    links: buildState.links
  };
}

export function buildSectorManifest(spec, buildState, existing = null) {
  const base = existing && typeof existing === "object" ? { ...existing } : {
    sectorCode: spec.sectorMeta?.sectorCode ?? "",
    sectorName: spec.name,
    slug: spec.sectorMeta?.sectorSlug || spec.slug,
    stars: [],
    borderGates: [],
    lanes: [],
    factions: []
  };

  const chartScene = buildState.scenes.find((s) => s.role === "sector-chart") ?? buildState.scenes[0] ?? null;
  const atlasJournal = buildState.journals.find((j) => j.role === "atlas" || /atlas/i.test(j.name)) ?? null;
  const handoutJournal = buildState.journals.find((j) => j.role === "handout" || /handout|astrogation/i.test(j.name)) ?? null;
  const notesJournal = buildState.journals.find((j) => j.role === "notes") ?? null;

  base.foundry = {
    ...(base.foundry ?? {}),
    folderPath: spec.rootFolder,
    sceneId: chartScene?.id ?? base.foundry?.sceneId ?? null,
    atlasJournalId: atlasJournal?.id ?? base.foundry?.atlasJournalId ?? null,
    handoutJournalId: handoutJournal?.id ?? base.foundry?.handoutJournalId ?? null,
    mapNotesJournalId: notesJournal?.id ?? base.foundry?.mapNotesJournalId ?? null,
    rollTableIds:
      buildState.rollTables.length > 0
        ? buildState.rollTables.map((rt) => rt.id)
        : (base.foundry?.rollTableIds ?? []),
    playlistId: buildState.playlist?.id ?? base.foundry?.playlistId ?? null,
    fileHashes: buildState.fileHashes ?? base.foundry?.fileHashes ?? {}
  };

  if (Array.isArray(base.borderGates) && buildState.links.length > 0) {
    base.borderGates = base.borderGates.map((gate) => {
      const code = String(gate?.targetSectorCode ?? "").toUpperCase();
      const matched = buildState.links.find((l) => {
        if (l.borderGateId && l.borderGateId === gate.id) return true;
        if (code && l.fromName && l.fromName.toUpperCase().includes(code)) return true;
        return false;
      });
      if (!matched) return gate;
      return { ...gate, targetSceneId: matched.toSceneId };
    });
  }

  return base;
}

export function writeManifest(spec, buildState, repoRoot) {
  const manifestPath = getManifestPath(spec, repoRoot);
  const existing = readExistingManifest(manifestPath);
  const data =
    spec.kind === "ship-interior"
      ? buildShipManifest(spec, buildState, existing)
      : spec.kind === "sector"
        ? buildSectorManifest(spec, buildState, existing)
        : buildSystemManifest(spec, buildState, existing);
  writeJsonAtomic(manifestPath, data);
  return { manifestPath, data };
}
