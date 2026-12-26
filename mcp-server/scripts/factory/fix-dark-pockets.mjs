#!/usr/bin/env node
/**
 * Reusable live-Foundry dark-pocket fixer.
 *
 * Scans scenes with `globalLight.enabled === false` and `darknessLevel > 0`,
 * runs the shared `analyzePlayableFloorLighting` + `computeGreedyFloorFillLights`
 * engine over their live walls, lights, tokens, and notes, and appends only the
 * minimal missing subtle `ceiling` (`alpha: 0.10`) fill lights (never modifying
 * or deleting existing lights).
 *
 * Usage:
 *   node mcp-server/scripts/factory/fix-dark-pockets.mjs [--dry-run] [--scene <idOrName>] [--all] [--max-lights <n>] [--json]
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withFoundryClient } from "../foundry-client.mjs";
import {
  analyzePlayableFloorLighting,
  computeGreedyFloorFillLights
} from "./lib/schema.mjs";

const DEFAULT_FOLDER_PREFIXES = [
  "Generated Systems",
  "Jump Encounters/Shared & Boarding"
];

function isDefaultTargetScene(scene) {
  const folder = String(scene.folder ?? "");
  return DEFAULT_FOLDER_PREFIXES.some((prefix) => folder === prefix || folder.startsWith(`${prefix}/`));
}

function buildNormalizedPayload(full, wl) {
  const rect = full.imageRect ?? {
    sceneX: 0,
    sceneY: 0,
    sceneWidth: full.width ?? 3200,
    sceneHeight: full.height ?? 3200,
    gridSize: full.grid?.size ?? 100
  };
  const sceneW = rect.sceneWidth || full.width || 3200;
  const sceneH = rect.sceneHeight || full.height || 3200;
  const gridSize = full.grid?.size || rect.gridSize || 100;
  const gridDist = full.grid?.distance || 5;

  const toNormX = (px) => (px - rect.sceneX) / sceneW;
  const toNormY = (py) => (py - rect.sceneY) / sceneH;

  const moveBlockingWalls = [];
  const lightBlockingWalls = [];
  for (const w of wl.walls ?? []) {
    if (!Array.isArray(w.c) || w.c.length < 4) continue;
    const seg = {
      x1: toNormX(w.c[0]),
      y1: toNormY(w.c[1]),
      x2: toNormX(w.c[2]),
      y2: toNormY(w.c[3])
    };
    if ((w.door ?? 0) === 0 && (w.move ?? 20) > 0) {
      moveBlockingWalls.push(seg);
    }
    if ((w.light ?? 20) > 0) {
      lightBlockingWalls.push(seg);
    }
  }

  const normLights = (wl.lights ?? []).map((l) => {
    const dimFt = Number(l.dim ?? 0);
    return {
      x: toNormX(l.x),
      y: toNormY(l.y),
      dimNormX: ((dimFt / gridDist) * gridSize) / sceneW,
      dimNormY: ((dimFt / gridDist) * gridSize) / sceneH
    };
  });

  const seeds = [
    ...(full.tokens ?? [])
      .filter((t) => !t.hidden)
      .map((t) => ({
        x: toNormX(t.x + ((t.width ?? 1) * gridSize) / 2),
        y: toNormY(t.y + ((t.height ?? 1) * gridSize) / 2)
      })),
    ...(full.notes ?? []).map((n) => ({
      x: toNormX(n.x),
      y: toNormY(n.y)
    })),
    ...normLights.map((l) => ({ x: l.x, y: l.y }))
  ];

  return {
    sceneDims: { width: sceneW, height: sceneH },
    gridSize,
    gridDistance: gridDist,
    moveBlockingWalls,
    lightBlockingWalls,
    normLights,
    seeds
  };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = {
    dryRun: false,
    all: false,
    scene: null,
    maxLights: 20,
    json: false
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--all") opts.all = true;
    else if (a === "--scene") opts.scene = args[++i];
    else if (a === "--max-lights") opts.maxLights = Math.max(1, Number(args[++i]) || 20);
    else if (a === "--json") opts.json = true;
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv);
  const report = await withFoundryClient(async (client) => {
    const scenes = await client.request("scenes.list", {});
    const targetScenes = scenes.filter((s) => {
      if (opts.scene) {
        const q = opts.scene.toLowerCase();
        return s.id === opts.scene || String(s.name ?? "").toLowerCase() === q;
      }
      if (opts.all) return true;
      return isDefaultTargetScene(s);
    });

    const results = [];
    for (const s of targetScenes) {
      const full = await client.request("scenes.get", { sceneId: s.id });
      if (full.environment?.globalLight?.enabled !== false) continue;
      const darkness = Number(full.environment?.darknessLevel ?? 0);
      if (darkness <= 0) continue;

      const wl = await client.request("scenes.walls_lights", { sceneId: s.id, operation: "list" });
      const payload = buildNormalizedPayload(full, wl);
      const before = analyzePlayableFloorLighting(payload);
      const proposedLights = computeGreedyFloorFillLights(before, { maxFillLights: opts.maxLights });

      let afterUnlitCells = before.unlitCells.length;
      let afterUnlitPct = before.unlitPct;
      if (proposedLights.length > 0) {
        const nextNormLights = [
          ...payload.normLights,
          ...proposedLights.map((pl) => {
            const dimFt = pl.dim ?? 34;
            return {
              x: pl.x,
              y: pl.y,
              dimNormX: ((dimFt / payload.gridDistance) * payload.gridSize) / payload.sceneDims.width,
              dimNormY: ((dimFt / payload.gridDistance) * payload.gridSize) / payload.sceneDims.height
            };
          })
        ];
        const after = analyzePlayableFloorLighting({ ...payload, normLights: nextNormLights });
        afterUnlitCells = after.unlitCells.length;
        afterUnlitPct = after.unlitPct;
      }

      let appliedCount = 0;
      if (!opts.dryRun && proposedLights.length > 0) {
        const res = await client.request("scenes.walls_lights", {
          sceneId: s.id,
          operation: "addLights",
          coordMode: "normalized",
          lights: proposedLights
        });
        appliedCount = res?.count ?? res?.createdCount ?? proposedLights.length;
      }

      results.push({
        id: s.id,
        name: s.name,
        folder: s.folder ?? null,
        darkness,
        existingLights: (wl.lights ?? []).length,
        playableCells: before.playableCells.length,
        beforeUnlitCells: before.unlitCells.length,
        beforeUnlitPct: before.unlitPct,
        afterUnlitCells,
        afterUnlitPct,
        proposedCount: proposedLights.length,
        appliedCount,
        proposedLights
      });
    }

    return {
      dryRun: opts.dryRun,
      sceneCount: results.length,
      totalProposed: results.reduce((sum, r) => sum + r.proposedCount, 0),
      totalApplied: results.reduce((sum, r) => sum + r.appliedCount, 0),
      results
    };
  });

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `${report.dryRun ? "[DRY-RUN]" : "[APPLIED]"} Checked ${report.sceneCount} dark scene(s): ` +
        `proposed=${report.totalProposed}, applied=${report.totalApplied}`
    );
    for (const r of report.results) {
      console.log(
        `- ${r.name} (${r.id}): ${r.beforeUnlitPct}% (${r.beforeUnlitCells}/${r.playableCells}) -> ` +
          `${r.afterUnlitPct}% (${r.afterUnlitCells}/${r.playableCells}) | ` +
          `existing=${r.existingLights}, +${r.proposedCount} fill light(s)`
      );
      if (r.proposedLights.length > 0) {
        const coords = r.proposedLights
          .map((l) => `(${l.x}, ${l.y}${l.dim ? `, dim=${l.dim}` : ""})`)
          .join(", ");
        console.log(`  lights: ${coords}`);
      }
    }
  }
}
