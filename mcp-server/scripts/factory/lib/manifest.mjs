/**
 * Manifest readers/writers compatible with existing campaign-notes manifests:
 *  - campaign-notes/systems/<slug>.json (schemaVersion 2)
 *  - campaign-notes/ship-interiors/<manufacturerSlug>/<slug>/manifest.json
 */
import fs from "node:fs";
import path from "node:path";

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
  return path.join(repoRoot, "campaign-notes", "systems", spec.slug);
}

export function getManifestPath(spec, repoRoot) {
  if (spec.kind === "ship-interior") {
    return path.join(getOutputDir(spec, repoRoot), "manifest.json");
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

export function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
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
    folders: buildState.folders,
    scenes: buildState.scenes,
    journals: buildState.journals,
    actors: buildState.actors,
    loot: buildState.loot,
    rollTables: buildState.rollTables,
    links: buildState.links
  };
}

export function buildShipManifest(spec, buildState) {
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
    decks: buildState.scenes.map((s, idx) => ({
      deckNumber: s.deckNumber ?? idx + 1,
      name: s.name,
      sceneId: s.id,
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

export function writeManifest(spec, buildState, repoRoot) {
  const manifestPath = getManifestPath(spec, repoRoot);
  const existing = readExistingManifest(manifestPath);
  const data =
    spec.kind === "ship-interior"
      ? buildShipManifest(spec, buildState)
      : buildSystemManifest(spec, buildState, existing);
  writeJsonAtomic(manifestPath, data);
  return { manifestPath, data };
}
