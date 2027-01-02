#!/usr/bin/env node
/**
 * Non-Destructive Immersion Backfill CLI (Waves 1 & 2, v0.6.0)
 *
 * Safely upgrades existing Foundry VTT scenes from local campaign manifests + specs
 * WITHOUT touching walls, lights, tokens, notes, sounds, or journals:
 *   1. `initial`        — Tactical camera framing centered on each scene's `startArea`
 *   2. `arrivalBanner`  — Sci-fi arrival title card shown on Smart Transit jumps
 *   3. `shelters`       — Auto-derived `indoor-shelter` polygons on outdoor weather maps
 *
 * Usage:
 *   node mcp-server/scripts/factory/backfill-immersion.mjs --dry-run
 *   node mcp-server/scripts/factory/backfill-immersion.mjs [--system calder,lak-13] [--sector lakshay-sector] [--only initial,banners,shelters] [--skip-existing] [--json]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withFoundryClient } from "../foundry-client.mjs";
import { findRepoRoot } from "./lib/catalogs.mjs";
import { readJsonFile } from "./lib/manifest.mjs";
import { normalizeBlueprint } from "./lib/schema.mjs";

const DEFAULT_SCALE_BY_TIER = Object.freeze({ S: 0.9, M: 0.75, L: 0.6, XL: 0.5 });
const ROLE_BANNER_THREAT = Object.freeze({
  system: "STAR SYSTEM",
  orbit: "ORBITAL APPROACH",
  surface: "SURFACE LANDING",
  station: "STATION SECTOR",
  interior: "INTERIOR ZONE",
  "ship-deck": "BOARDING DECK",
  "sector-chart": "SECTOR CHART"
});
const VALID_ONLY = new Set(["initial", "banners", "shelters"]);

function parseListOpt(val) {
  if (!val) return null;
  const list = String(val)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return list.length > 0 ? new Set(list) : null;
}

function parseOnlyOpt(val) {
  if (!val) return new Set(["initial", "banners", "shelters"]);
  const set = parseListOpt(val);
  if (!set) return new Set(["initial", "banners", "shelters"]);
  for (const token of set) {
    if (!VALID_ONLY.has(token)) {
      throw new Error(`Unknown --only target "${token}". Valid: initial, banners, shelters.`);
    }
  }
  return set;
}

function loadNormalizedSpecForSystem(repoRoot, slug) {
  const specPath = path.join(repoRoot, "campaign-notes", "systems", slug, "system-spec.json");
  if (!fs.existsSync(specPath)) return null;
  try {
    const raw = readJsonFile(specPath);
    return normalizeBlueprint(raw, { repoRoot, skipFiles: true });
  } catch {
    return null;
  }
}

function fallbackInitial(sceneEntry) {
  const isSpace = ["system", "orbit", "sector-chart"].includes(sceneEntry.role);
  if (isSpace) return null;
  const st = sceneEntry.startAreaNormalized;
  if (!st || !Number.isFinite(Number(st.x)) || !Number.isFinite(Number(st.y))) return null;
  return {
    x: Number(st.x),
    y: Number(st.y),
    scale: DEFAULT_SCALE_BY_TIER[sceneEntry.tier] ?? 0.7,
    coordMode: "normalized"
  };
}

function fallbackBanner(sceneEntry, manifest) {
  if (!sceneEntry?.name) return null;
  const role = sceneEntry.role || "surface";
  return {
    title: sceneEntry.name,
    subtitle:
      role === "system"
        ? String(manifest.starClass ?? "").trim()
        : sceneEntry.planet
          ? `${manifest.systemName || manifest.slug} System`
          : String(manifest.systemName || manifest.slug || "").trim(),
    threat: ROLE_BANNER_THREAT[role] ?? "",
    color: "#38bdf8"
  };
}

/**
 * Pure planner reading local campaign-notes manifests & specs (zero Foundry calls).
 */
export function buildBackfillPlan({
  repoRoot = findRepoRoot(),
  systems = null,
  sectors = null,
  only = new Set(["initial", "banners", "shelters"])
} = {}) {
  const systemFilter = systems instanceof Set ? systems : parseListOpt(systems);
  const sectorFilter = sectors instanceof Set ? sectors : parseListOpt(sectors);
  const onlySet = only instanceof Set ? only : parseOnlyOpt(only);

  const items = [];
  const summary = {
    systemsScanned: 0,
    sectorsScanned: 0,
    scenesPlanned: 0,
    initialUpdates: 0,
    bannerUpdates: 0,
    shelterRegions: 0
  };

  // 1. Scan campaign-notes/systems/<slug>.json manifests
  const systemsDir = path.join(repoRoot, "campaign-notes", "systems");
  if (fs.existsSync(systemsDir)) {
    const manifestFiles = fs
      .readdirSync(systemsDir, { withFileTypes: true })
      .filter((ent) => ent.isFile() && ent.name.endsWith(".json"))
      .map((ent) => ent.name)
      .sort();

    for (const file of manifestFiles) {
      const slug = file.replace(/\.json$/i, "");
      if (systemFilter && !systemFilter.has(slug.toLowerCase())) continue;
      let manifest;
      try {
        manifest = readJsonFile(path.join(systemsDir, file));
      } catch {
        continue;
      }
      if (!Array.isArray(manifest?.scenes) || manifest.scenes.length === 0) continue;
      summary.systemsScanned += 1;

      const normSpec = loadNormalizedSpecForSystem(repoRoot, slug);
      const specSceneByKey = new Map((normSpec?.scenes ?? []).map((s) => [s.key, s]));
      const specSceneByName = new Map((normSpec?.scenes ?? []).map((s) => [String(s.name ?? "").toLowerCase(), s]));

      for (const ms of manifest.scenes) {
        if (!ms?.id) continue;
        const specScene =
          (ms.key ? specSceneByKey.get(ms.key) : null) ??
          (ms.name ? specSceneByName.get(String(ms.name).toLowerCase()) : null) ??
          null;

        const initial =
          onlySet.has("initial")
            ? specScene?.initial && typeof specScene.initial === "object"
              ? specScene.initial
              : specScene?.initial === false
                ? null
                : fallbackInitial(ms)
            : null;

        const arrivalBanner =
          onlySet.has("banners")
            ? specScene?.arrivalBanner && typeof specScene.arrivalBanner === "object"
              ? specScene.arrivalBanner
              : specScene?.arrivalBanner === false
                ? null
                : fallbackBanner(ms, manifest)
            : null;

        const shelters =
          onlySet.has("shelters")
            ? (specScene?.regions ?? []).filter((r) => r?.autoDerived && r?.preset?.type === "indoor-shelter")
            : [];

        if (!initial && !arrivalBanner && shelters.length === 0) continue;

        items.push({
          scope: "system",
          slug,
          batch: manifest.batch || `system-${slug}`,
          sceneId: ms.id,
          sceneName: ms.name || ms.key || ms.id,
          role: ms.role || specScene?.role || "surface",
          ...(initial ? { initial } : {}),
          ...(arrivalBanner ? { arrivalBanner } : {}),
          ...(shelters.length > 0 ? { shelters } : {})
        });
        summary.scenesPlanned += 1;
        if (initial) summary.initialUpdates += 1;
        if (arrivalBanner) summary.bannerUpdates += 1;
        summary.shelterRegions += shelters.length;
      }
    }
  }

  // 2. Scan campaign-notes/sectors/<slug>/sector.json
  const sectorsDir = path.join(repoRoot, "campaign-notes", "sectors");
  if (fs.existsSync(sectorsDir) && onlySet.has("banners")) {
    const sectorDirs = fs
      .readdirSync(sectorsDir, { withFileTypes: true })
      .filter((ent) => ent.isDirectory())
      .map((ent) => ent.name)
      .sort();

    for (const slug of sectorDirs) {
      if (sectorFilter && !sectorFilter.has(slug.toLowerCase())) continue;
      if (systemFilter && !sectorFilter) continue; // If user explicitly passed --system only, don't touch sectors unless --sector also given
      const secPath = path.join(sectorsDir, slug, "sector.json");
      if (!fs.existsSync(secPath)) continue;
      let sec;
      try {
        sec = readJsonFile(secPath);
      } catch {
        continue;
      }
      const sceneId = sec?.foundry?.sceneId;
      if (!sceneId) continue;
      summary.sectorsScanned += 1;

      const title = sec.sectorCode ? `${sec.sectorCode} — ${sec.sectorName || slug}` : sec.sectorName || slug;
      const arrivalBanner = {
        title,
        subtitle: "Sector Astrogation Chart",
        threat: "SECTOR CHART",
        color: "#38bdf8"
      };
      items.push({
        scope: "sector",
        slug,
        batch: `sector-${slug}`,
        sceneId,
        sceneName: title,
        role: "sector-chart",
        arrivalBanner
      });
      summary.scenesPlanned += 1;
      summary.bannerUpdates += 1;
    }
  }

  return { ok: true, summary, items };
}

/**
 * Applies a backfill plan non-destructively against a connected FoundryProxyClient.
 */
export async function applyBackfillPlan(plan, client, { dryRun = false, skipExisting = false } = {}) {
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      summary: plan.summary,
      items: plan.items.map((it) => ({
        scope: it.scope,
        slug: it.slug,
        sceneId: it.sceneId,
        sceneName: it.sceneName,
        role: it.role,
        setInitial: Boolean(it.initial),
        setBanner: Boolean(it.arrivalBanner),
        sheltersToAdd: it.shelters?.length ?? 0
      }))
    };
  }

  const results = {
    ok: true,
    dryRun: false,
    scenesUpdated: 0,
    initialApplied: 0,
    bannersApplied: 0,
    sheltersCreated: 0,
    skippedExisting: 0,
    skippedMissing: [],
    errors: []
  };

  for (const item of plan.items) {
    try {
      let existingScene = null;
      if (skipExisting) {
        try {
          existingScene = await client.request("scenes.get", { sceneId: item.sceneId, view: "summary" });
        } catch (err) {
          if (/not found/i.test(String(err?.message ?? ""))) {
            results.skippedMissing.push({ sceneId: item.sceneId, sceneName: item.sceneName, slug: item.slug });
            continue;
          }
          throw err;
        }
      }

      const updates = {};
      if (item.initial) {
        const alreadyHasInitial =
          skipExisting && existingScene?.initial && existingScene.initial.x !== null && existingScene.initial.x !== undefined;
        if (alreadyHasInitial) {
          results.skippedExisting += 1;
        } else {
          updates.initial = item.initial;
        }
      }
      if (item.arrivalBanner) {
        const alreadyHasBanner = skipExisting && Boolean(existingScene?.arrivalBanner);
        if (alreadyHasBanner) {
          results.skippedExisting += 1;
        } else {
          updates.arrivalBanner = item.arrivalBanner;
        }
      }

      if (Object.keys(updates).length > 0) {
        try {
          await client.request("scenes.update", { sceneId: item.sceneId, updates });
          results.scenesUpdated += 1;
          if (updates.initial) results.initialApplied += 1;
          if (updates.arrivalBanner) results.bannersApplied += 1;
        } catch (err) {
          if (/not found/i.test(String(err?.message ?? ""))) {
            results.skippedMissing.push({ sceneId: item.sceneId, sceneName: item.sceneName, slug: item.slug });
            continue;
          }
          throw err;
        }
      }

      if (Array.isArray(item.shelters) && item.shelters.length > 0) {
        const rl = await client.request("regions.list", { sceneId: item.sceneId });
        const hasShelter = (rl?.regions ?? []).some(
          (r) =>
            r.regionRole === "indoor-shelter" ||
            /^indoor shelter/i.test(String(r.name ?? ""))
        );
        if (hasShelter) {
          results.skippedExisting += item.shelters.length;
        } else {
          for (const sh of item.shelters) {
            await client.request("regions.create", {
              sceneId: item.sceneId,
              name: sh.name,
              color: sh.color || "#22c55e",
              visibility: sh.visibility ?? 0,
              shapes: sh.shapes,
              preset: sh.preset,
              batch: item.batch,
              source: "backfill-immersion"
            });
            results.sheltersCreated += 1;
          }
        }
      }
    } catch (err) {
      results.errors.push({
        sceneId: item.sceneId,
        sceneName: item.sceneName,
        slug: item.slug,
        error: err?.message ?? String(err)
      });
    }
  }

  results.ok = results.errors.length === 0;
  return results;
}

function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    skipExisting: false,
    systems: null,
    sectors: null,
    only: null,
    json: false,
    repoRoot: null
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--skip-existing") opts.skipExisting = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--system" || a === "--systems") opts.systems = argv[++i];
    else if (a === "--sector" || a === "--sectors") opts.sectors = argv[++i];
    else if (a === "--only") opts.only = argv[++i];
    else if (a === "--repo-root") opts.repoRoot = argv[++i];
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node mcp-server/scripts/factory/backfill-immersion.mjs [--dry-run] [--skip-existing] [--system <slugs>] [--sector <slugs>] [--only initial,banners,shelters] [--json]"
      );
      process.exit(0);
    }
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : findRepoRoot();
  const plan = buildBackfillPlan({
    repoRoot,
    systems: opts.systems,
    sectors: opts.sectors,
    only: parseOnlyOpt(opts.only)
  });

  if (opts.dryRun) {
    const out = await applyBackfillPlan(plan, null, { dryRun: true, skipExisting: opts.skipExisting });
    if (opts.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(
        `[Dry Run] Scanned ${out.summary.systemsScanned} system(s) & ${out.summary.sectorsScanned} sector(s) -> ${out.summary.scenesPlanned} scene(s): ${out.summary.initialUpdates} initial camera(s), ${out.summary.bannerUpdates} arrival banner(s), ${out.summary.shelterRegions} auto indoor-shelter region(s).`
      );
      for (const it of out.items) {
        const flags = [
          it.setInitial ? "initial" : null,
          it.setBanner ? "banner" : null,
          it.sheltersToAdd > 0 ? `${it.sheltersToAdd} shelter(s)` : null
        ]
          .filter(Boolean)
          .join(", ");
        console.log(`  - [${it.scope}:${it.slug}] ${it.sceneName} (${it.sceneId}) -> ${flags}`);
      }
    }
    return;
  }

  const res = await withFoundryClient(async (client) =>
    applyBackfillPlan(plan, client, { dryRun: false, skipExisting: opts.skipExisting })
  );
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(
      `[Backfill Complete] Updated ${res.scenesUpdated} scene(s) (${res.initialApplied} initial, ${res.bannersApplied} banner(s), ${res.sheltersCreated} shelter(s)); skipped ${res.skippedExisting} existing, ${res.skippedMissing.length} missing, ${res.errors.length} error(s).`
    );
    if (res.errors.length > 0) {
      for (const e of res.errors) console.error(`  ! ${e.sceneName} (${e.sceneId}): ${e.error}`);
      process.exitCode = 1;
    }
  }
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  main().catch((err) => {
    console.error(err?.message ?? err);
    process.exit(1);
  });
}
