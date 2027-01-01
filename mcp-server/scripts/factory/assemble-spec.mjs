#!/usr/bin/env node
/**
 * Composable Blueprint Fragment Assembler (eliminates monolithic JSON re-emission).
 *
 * Merges a lightweight root spec (metadata, plotSpine, links, playlist, etc.) with
 * per-scene / per-actor / per-loot / per-journal / per-rollTable fragment JSON files
 * declared in `root.fragments` and/or auto-discovered under `<rootDir>/parts/<collection>/*.json`.
 *
 * Usage:
 *   node mcp-server/scripts/factory/assemble-spec.mjs <rootSpecPath> [--out <specPath>] [--validate] [--snap] [--snap-walls] [--snap-regions|--no-snap-regions] [--fill-dark-pockets] [--review] [--artifact-dir <dir>] [--no-qa-overlays] [--skip-files] [--allow-custom-audio] [--strict] [--summary] [--json]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildReviewDocs } from "./build-review.mjs";
import { findRepoRoot } from "./lib/catalogs.mjs";
import { readJsonFile, toPosixPath, writeJsonAtomic } from "./lib/manifest.mjs";
import { fillDarkPockets, validateBlueprint } from "./lib/schema.mjs";
import { snapRegionsToBodies } from "./lib/snap-regions.mjs";
import { snapWallsToInk } from "./lib/snap-walls.mjs";

const COLLECTIONS = ["scenes", "actors", "loot", "journals", "rollTables"];

function defaultOutFilename(kind) {
  if (kind === "ship-interior") return "ship-spec.json";
  if (kind === "sector") return "sector-spec.json";
  return "system-spec.json";
}

function appendFragmentPayload(merged, payload, expectedCollection, sourceLabel) {
  if (!payload || typeof payload !== "object") {
    throw new Error(`Fragment "${sourceLabel}" must export a JSON object or array.`);
  }

  if (Array.isArray(payload)) {
    merged[expectedCollection].push(...payload.map((item) => ({ item, source: sourceLabel })));
    return;
  }

  // Container object exporting one or more named collections
  const hasCollectionKeys = COLLECTIONS.some((k) => Object.prototype.hasOwnProperty.call(payload, k));
  if (hasCollectionKeys && !payload.key) {
    for (const k of COLLECTIONS) {
      if (!Object.prototype.hasOwnProperty.call(payload, k)) continue;
      const val = payload[k];
      const arr = Array.isArray(val) ? val : val ? [val] : [];
      merged[k].push(...arr.map((item) => ({ item, source: sourceLabel })));
    }
    return;
  }

  // Single fragment object
  merged[expectedCollection].push({ item: payload, source: sourceLabel });
}

/**
 * Assembles a root spec and its fragments into a single merged blueprint JSON file.
 */
export function assembleBlueprint(rootSpecPath, opts = {}) {
  const absRoot = path.resolve(rootSpecPath);
  if (!fs.existsSync(absRoot)) {
    throw new Error(`Root blueprint spec not found: "${absRoot}"`);
  }
  const rootDir = path.dirname(absRoot);
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : findRepoRoot(rootDir);
  const raw = readJsonFile(absRoot);

  const buckets = {};
  for (const col of COLLECTIONS) {
    const inline = Array.isArray(raw[col]) ? raw[col] : [];
    buckets[col] = inline.map((item) => ({ item, source: path.basename(absRoot) }));
  }

  const loadedFiles = new Set();
  const fragmentFiles = [];

  // 1. Explicit paths from root.fragments
  if (raw.fragments && typeof raw.fragments === "object") {
    for (const col of COLLECTIONS) {
      const list = raw.fragments[col];
      if (!list) continue;
      const pathsArr = Array.isArray(list) ? list : [list];
      for (const rel of pathsArr) {
        if (!rel || typeof rel !== "string") continue;
        const absFrag = path.isAbsolute(rel) ? rel : path.resolve(rootDir, rel);
        if (!fs.existsSync(absFrag)) {
          throw new Error(`Declared fragment not found (${col}): "${rel}" (resolved: "${absFrag}")`);
        }
        const key = path.normalize(absFrag).toLowerCase();
        if (loadedFiles.has(key)) continue;
        loadedFiles.add(key);
        const payload = readJsonFile(absFrag);
        appendFragmentPayload(buckets, payload, col, toPosixPath(path.relative(rootDir, absFrag)));
        fragmentFiles.push(toPosixPath(absFrag));
      }
    }
  }

  // 2. Auto-discovered convention directories: <rootDir>/parts/<collection>/*.json
  const partsDir = path.join(rootDir, "parts");
  if (fs.existsSync(partsDir)) {
    for (const col of COLLECTIONS) {
      const colDir = path.join(partsDir, col);
      if (!fs.existsSync(colDir) || !fs.statSync(colDir).isDirectory()) continue;
      const entries = fs
        .readdirSync(colDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".json"))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b));
      for (const fname of entries) {
        const absFrag = path.join(colDir, fname);
        const key = path.normalize(absFrag).toLowerCase();
        if (loadedFiles.has(key)) continue;
        loadedFiles.add(key);
        const payload = readJsonFile(absFrag);
        appendFragmentPayload(buckets, payload, col, toPosixPath(path.relative(rootDir, absFrag)));
        fragmentFiles.push(toPosixPath(absFrag));
      }
    }
  }

  // 3. Duplicate key check across root + all fragments
  const assembled = { ...raw };
  delete assembled.fragments;
  const counts = {};

  for (const col of COLLECTIONS) {
    const seen = new Map();
    const outArr = [];
    for (const { item, source } of buckets[col]) {
      if (item && typeof item === "object" && typeof item.key === "string" && item.key.length > 0) {
        if (seen.has(item.key)) {
          throw new Error(
            `Duplicate ${col} key "${item.key}" found in "${source}" (already defined in "${seen.get(item.key)}").`
          );
        }
        seen.set(item.key, source);
      }
      outArr.push(item);
    }
    assembled[col] = outArr;
    counts[col] = outArr.length;
  }

  const outPath = opts.outPath
    ? path.resolve(opts.outPath)
    : path.join(rootDir, defaultOutFilename(assembled.kind || "star-system"));

  let working = assembled;
  let snappedWalls = null;
  let snappedRegions = null;
  const driftWarnings = [];

  if (opts.snapWalls) {
    const snapped = snapWallsToInk(working, {
      repoRoot,
      skipFiles: Boolean(opts.skipFiles)
    });
    working = snapped.spec;
    snappedWalls = {
      snappedSegments: snapped.snappedSegments,
      weldedVertices: snapped.weldedVertices,
      unalignedSegments: snapped.unalignedSegments ?? 0,
      byScene: snapped.byScene
    };
    if ((snapped.unalignedSegments ?? 0) > 0) {
      driftWarnings.push(
        `${snapped.unalignedSegments} structural wall segment(s) stayed unaligned on light pixels; check QA overlays.`
      );
    }
  }

  const wantSnapRegions = Boolean(opts.snapRegions);
  if (wantSnapRegions) {
    const rSnapped = snapRegionsToBodies(working, {
      repoRoot,
      skipFiles: Boolean(opts.skipFiles)
    });
    working = rSnapped.spec;
    snappedRegions = {
      snappedRegions: rSnapped.snappedRegions,
      nudgedNotes: rSnapped.nudgedNotes,
      byScene: rSnapped.byScene
    };
    if (Array.isArray(rSnapped.warnings) && rSnapped.warnings.length > 0) {
      driftWarnings.push(...rSnapped.warnings);
    }
  }
  let autoFilledLights = { addedCount: 0, addedByScene: {} };
  if (opts.fillDarkPockets) {
    const filled = fillDarkPockets(working, {
      forceAll: true,
      repoRoot,
      skipFiles: Boolean(opts.skipFiles)
    });
    working = filled.spec;
    autoFilledLights = { addedCount: filled.addedCount, addedByScene: filled.addedByScene };
  }

  const shouldValidate = Boolean(opts.validate || (opts.review && !opts.skipValidate));
  let validationResult = null;
  if (shouldValidate) {
    const val = validateBlueprint(working, {
      repoRoot,
      skipFiles: Boolean(opts.skipFiles),
      allowCustomAudio: Boolean(opts.allowCustomAudio),
      strict: Boolean(opts.strict)
    });
    if (!val.ok) {
      const err = new Error(`Assembled blueprint failed validation (${val.errors.length} error(s)).`);
      err.validation = val;
      throw err;
    }
    validationResult = { ok: val.ok, errors: val.errors, warnings: val.warnings, stats: val.stats };
  }

  writeJsonAtomic(outPath, working, { compact: true });

  let reviewResult = null;
  if (opts.review) {
    const qaOverlays = opts.qaOverlays !== undefined
      ? Boolean(opts.qaOverlays)
      : Boolean(opts.artifactDir && process.platform === "win32");
    const rev = buildReviewDocs(working, {
      repoRoot,
      artifactDir: opts.artifactDir,
      skipValidate: true,
      skipFiles: Boolean(opts.skipFiles),
      allowCustomAudio: Boolean(opts.allowCustomAudio),
      qaOverlays
    });
    reviewResult = {
      readmePath: toPosixPath(rev.readmePath),
      artifactPath: rev.artifactPath ? toPosixPath(rev.artifactPath) : null,
      pagesCount: rev.perMapPages.length,
      stagedAssetsCount: rev.stagedAssetsCount,
      qaOverlaysCount: rev.qaOverlays.length,
      qaCachedCount: rev.qaOverlays.filter((q) => q.cached).length,
      ...(rev.qaContactSheet ? { qaContactSheet: rev.qaContactSheet } : {}),
      ...(rev.qaInspectIndividually?.length ? { qaInspectIndividually: rev.qaInspectIndividually } : {})
    };
  }

  return {
    ok: true,
    outPath: toPosixPath(outPath),
    fragmentCount: fragmentFiles.length,
    fragmentFiles,
    counts,
    ...(snappedWalls ? { snappedWalls } : {}),
    ...(snappedRegions ? { snappedRegions } : {}),
    ...(driftWarnings.length > 0 ? { driftWarnings } : {}),
    ...(opts.fillDarkPockets ? { autoFilledLights } : {}),
    ...(validationResult ? { validation: validationResult } : {}),
    ...(reviewResult ? { review: reviewResult } : {})
  };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = {
    rootSpecPath: null,
    outPath: null,
    validate: false,
    snapWalls: false,
    snapRegions: undefined,
    fillDarkPockets: false,
    review: false,
    artifactDir: null,
    qaOverlays: undefined,
    skipValidate: false,
    skipFiles: false,
    allowCustomAudio: false,
    strict: false,
    summary: false,
    json: false,
    pretty: false
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--out") opts.outPath = args[++i];
    else if (a === "--validate") opts.validate = true;
    else if (a === "--snap") { opts.snapWalls = true; opts.snapRegions = true; }
    else if (a === "--snap-walls") opts.snapWalls = true;
    else if (a === "--snap-regions") opts.snapRegions = true;
    else if (a === "--no-snap-regions") opts.snapRegions = false;
    else if (a === "--fill-dark-pockets") opts.fillDarkPockets = true;
    else if (a === "--review") opts.review = true;
    else if (a === "--artifact-dir") opts.artifactDir = args[++i];
    else if (a === "--qa-overlays") opts.qaOverlays = true;
    else if (a === "--no-qa-overlays") opts.qaOverlays = false;
    else if (a === "--skip-validate") opts.skipValidate = true;
    else if (a === "--skip-files") opts.skipFiles = true;
    else if (a === "--allow-custom-audio") opts.allowCustomAudio = true;
    else if (a === "--strict") opts.strict = true;
    else if (a === "--summary") opts.summary = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--pretty") opts.pretty = true;
    else if (!a.startsWith("-") && !opts.rootSpecPath) opts.rootSpecPath = a;
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv);
  if (!opts.rootSpecPath) {
    console.error(
      "Usage: node mcp-server/scripts/factory/assemble-spec.mjs <rootSpecPath> [--out <specPath>] [--validate] [--snap] [--snap-walls] [--snap-regions|--no-snap-regions] [--fill-dark-pockets] [--review] [--artifact-dir <dir>] [--no-qa-overlays] [--skip-files] [--allow-custom-audio] [--strict] [--summary] [--json] [--pretty]"
    );
    process.exit(1);
  }
  try {
    const res = assembleBlueprint(opts.rootSpecPath, opts);
    if (opts.summary) {
      const compact = {
        ok: res.ok,
        outPath: res.outPath,
        fragmentCount: res.fragmentCount,
        counts: res.counts,
        ...(res.snappedWalls ? { snappedWalls: res.snappedWalls } : {}),
        ...(res.snappedRegions ? { snappedRegions: res.snappedRegions } : {}),
        ...(res.driftWarnings ? { driftWarnings: res.driftWarnings } : {}),
        ...(res.autoFilledLights ? { autoFilledLights: res.autoFilledLights } : {}),
        ...(res.validation ? { warnings: res.validation.warnings } : {}),
        ...(res.review ? { review: res.review } : {})
      };
      console.log(JSON.stringify(compact));
    } else {
      console.log(JSON.stringify(res, null, opts.pretty ? 2 : 0));
    }
  } catch (err) {
    const uniqueErrors = err.validation ? [...new Set(err.validation.errors)] : null;
    const cappedErrors = uniqueErrors && uniqueErrors.length > 40 ? uniqueErrors.slice(0, 40) : uniqueErrors;
    const payload = {
      ok: false,
      error: err.message,
      ...(cappedErrors
        ? {
            totalErrors: uniqueErrors.length,
            errors: cappedErrors,
            ...(uniqueErrors.length > 40 ? { truncatedErrors: uniqueErrors.length - 40 } : {}),
            warnings: err.validation.warnings
          }
        : {})
    };
    console.error(JSON.stringify(payload));
    process.exit(1);
  }
}
