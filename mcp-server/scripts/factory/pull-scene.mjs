#!/usr/bin/env node
/**
 * Round-Trip Scene Pull — exports live normalized walls, lights, tokens, notes,
 * and spatial sounds from Foundry VTT back into a blueprint scene fragment JSON
 * so manual canvas tweaks are never overwritten by a future --sync.
 *
 * Usage:
 *   node mcp-server/scripts/factory/pull-scene.mjs <sceneIdOrName> [--out <fragmentPath>] [--merge <existingFragmentPath>] [--json]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withFoundryClient } from "../foundry-client.mjs";
import { readJsonFile, slugify, toPosixPath, writeJsonAtomic } from "./lib/manifest.mjs";

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

function round4(v) {
  return Math.round(v * 10000) / 10000;
}

function classifyWallType(w) {
  const door = Number(w?.door ?? 0);
  const ds = Number(w?.ds ?? 0);
  const sight = Number(w?.sight ?? 20);
  const light = Number(w?.light ?? 20);
  const move = Number(w?.move ?? 20);
  if (door === 2) return "secret-door";
  if (door === 1 && ds === 2) return "locked-door";
  if (door === 1) return "door";
  if (sight === 10 && light === 10 && move === 0) return "terrain-canopy";
  if (sight === 10 && light === 10 && move > 0) return "terrain-cliff";
  if (sight === 0 && light === 0 && move > 0) return "window";
  return "wall";
}

function computeRect(scene) {
  const r = scene?.imageRect;
  if (r && Number.isFinite(r.sceneX) && Number.isFinite(r.sceneWidth) && r.sceneWidth > 0) {
    return r;
  }
  const width = scene?.width ?? 2000;
  const height = scene?.height ?? 2000;
  const gridSize = scene?.grid?.size ?? 100;
  const padding = scene?.padding ?? 0;
  return {
    sceneX: Math.ceil((width * padding) / gridSize) * gridSize,
    sceneY: Math.ceil((height * padding) / gridSize) * gridSize,
    sceneWidth: width,
    sceneHeight: height,
    gridSize
  };
}

/**
 * Pulls live scene geometry/tokens/notes/sounds into a normalized scene fragment JSON.
 */
export async function pullSceneToFragment(client, sceneIdOrName, opts = {}) {
  const scene = await client.request("scenes.get", { sceneId: sceneIdOrName });
  const sceneId = scene.id;
  const [wlRes, tokRes, noteRes, sndRes, actorsRaw] = await Promise.all([
    client.request("scenes.walls_lights", { sceneId, operation: "list" }),
    client.request("tokens.list", { sceneId }),
    client.request("notes.list", { sceneId }),
    client.request("scenes.sounds", { sceneId, operation: "list" }),
    client.request("actors.list", { limit: 2000 })
  ]);

  const existingPath = opts.mergePath
    ? path.resolve(opts.mergePath)
    : opts.outPath && fs.existsSync(path.resolve(opts.outPath))
      ? path.resolve(opts.outPath)
      : null;
  const existing = existingPath && fs.existsSync(existingPath) ? readJsonFile(existingPath) : null;

  const rect = computeRect(scene);
  const toNormX = (px) => round4(clamp01((Number(px) - rect.sceneX) / rect.sceneWidth));
  const toNormY = (py) => round4(clamp01((Number(py) - rect.sceneY) / rect.sceneHeight));

  const actorsList = Array.isArray(actorsRaw) ? actorsRaw : (actorsRaw?.actors ?? []);
  const actorNameById = new Map(actorsList.map((a) => [a.id, a.name]));

  // Map existing token actorKeys by actorName/name for round-trip preservation
  const existingTokenKeyByName = new Map();
  for (const t of existing?.tokens ?? []) {
    if (t?.actorKey) {
      if (t.name) existingTokenKeyByName.set(String(t.name).toLowerCase(), t.actorKey);
      if (t.actorName) existingTokenKeyByName.set(String(t.actorName).toLowerCase(), t.actorKey);
    }
  }

  // Map existing note metadata (preset/description) by label (case-insensitive)
  const existingNoteByLabel = new Map();
  for (const n of existing?.notes ?? []) {
    if (n?.label) existingNoteByLabel.set(String(n.label).toLowerCase(), n);
  }

  const rawWalls = Array.isArray(wlRes?.walls) ? wlRes.walls : [];
  const walls = rawWalls
    .filter((w) => Array.isArray(w?.c) && w.c.length >= 4)
    .map((w) => ({
      type: classifyWallType(w),
      coordMode: "normalized",
      x1: toNormX(w.c[0]),
      y1: toNormY(w.c[1]),
      x2: toNormX(w.c[2]),
      y2: toNormY(w.c[3]),
      ...(w.cueTag ? { cueTag: w.cueTag } : {})
    }));

  const rawLights = Array.isArray(wlRes?.lights) ? wlRes.lights : [];
  const lights = rawLights.map((l) => ({
    x: toNormX(l.x),
    y: toNormY(l.y),
    coordMode: "normalized",
    ...(l.bright !== undefined ? { bright: l.bright } : {}),
    ...(l.dim !== undefined ? { dim: l.dim } : {}),
    ...(l.color ? { color: l.color } : {}),
    ...(l.alpha !== undefined ? { alpha: l.alpha } : {}),
    ...(l.attenuation !== undefined ? { attenuation: l.attenuation } : {}),
    ...(l.luminosity !== undefined ? { luminosity: l.luminosity } : {}),
    ...(l.hidden ? { hidden: true } : {}),
    ...(l.cueTag ? { cueTag: l.cueTag } : {})
  }));

  const rawTokens = Array.isArray(tokRes) ? tokRes : (tokRes?.tokens ?? []);
  const tokens = rawTokens.map((t) => {
    const actorName = t.actorId ? actorNameById.get(t.actorId) : null;
    const matchedKey =
      (t.name && existingTokenKeyByName.get(String(t.name).toLowerCase())) ||
      (actorName && existingTokenKeyByName.get(String(actorName).toLowerCase())) ||
      null;
    const tokCenterX = Number(t.x) + ((Number(t.width ?? 1) * rect.gridSize) / 2);
    const tokCenterY = Number(t.y) + ((Number(t.height ?? 1) * rect.gridSize) / 2);
    return {
      ...(matchedKey
        ? { actorKey: matchedKey }
        : t.actorId
          ? { actorId: t.actorId }
          : actorName
            ? { actorName }
            : {}),
      ...(t.name ? { name: t.name } : {}),
      x: toNormX(tokCenterX),
      y: toNormY(tokCenterY),
      coordMode: "normalized",
      ...(t.disposition !== undefined ? { disposition: t.disposition } : {}),
      ...(t.hidden !== undefined ? { hidden: Boolean(t.hidden) } : {}),
      ...(t.elevation !== undefined && t.elevation !== 0 ? { elevation: t.elevation } : {}),
      ...(t.cueTag ? { cueTag: t.cueTag } : {})
    };
  });

  const rawNotes = Array.isArray(noteRes) ? noteRes : (noteRes?.notes ?? []);
  const notes = rawNotes.map((n) => {
    const label = n.text || n.label || "Map Note";
    const prev = existingNoteByLabel.get(label.toLowerCase());
    return {
      preset: prev?.preset ?? "area",
      label,
      x: toNormX(n.x),
      y: toNormY(n.y),
      coordMode: "normalized",
      ...(prev?.description ? { description: prev.description } : {}),
      ...(n.global !== undefined ? { global: Boolean(n.global) } : {})
    };
  });

  const rawSounds = Array.isArray(sndRes?.sounds) ? sndRes.sounds : [];
  const sounds = rawSounds.map((snd) => ({
    path: snd.path,
    x: toNormX(snd.x),
    y: toNormY(snd.y),
    coordMode: "normalized",
    ...(snd.radius !== undefined ? { radius: snd.radius } : {}),
    ...(snd.volume !== undefined ? { volume: snd.volume } : {}),
    ...(snd.walls !== undefined ? { walls: Boolean(snd.walls) } : {}),
    ...(snd.easing !== undefined ? { easing: Boolean(snd.easing) } : {}),
    ...(snd.repeat !== undefined ? { repeat: Boolean(snd.repeat) } : {}),
    ...(snd.hidden !== undefined ? { hidden: Boolean(snd.hidden) } : {}),
    ...(snd.cueTag ? { cueTag: snd.cueTag } : {})
  }));

  const env = scene.environment ?? {};
  const fragment = {
    ...(existing && typeof existing === "object" ? existing : {}),
    key: existing?.key || slugify(scene.name),
    name: scene.name,
    ...(existing?.role ? { role: existing.role } : {}),
    ...(existing?.tier ? { tier: existing.tier } : {}),
    ...(existing?.localMapPath ? { localMapPath: existing.localMapPath } : {}),
    ...(existing?.folderPath ? { folderPath: existing.folderPath } : scene.folder ? { folderPath: scene.folder } : {}),
    gridSize: scene.grid?.size ?? existing?.gridSize ?? 100,
    darkness: env.darknessLevel ?? existing?.darkness ?? 0,
    globalLight:
      env.globalLight?.enabled !== undefined
        ? Boolean(env.globalLight.enabled)
        : (existing?.globalLight ?? true),
    weather: scene.weather ?? existing?.weather ?? "",
    polylines: [], // flattened into normalized walls[] so re-sync never duplicates walls
    walls,
    lights,
    tokens,
    notes,
    sounds
  };

  let writtenPath = null;
  if (opts.outPath) {
    const absOut = path.resolve(opts.outPath);
    writeJsonAtomic(absOut, fragment);
    writtenPath = toPosixPath(absOut);
  }

  return {
    ok: true,
    sceneId,
    sceneName: scene.name,
    counts: {
      walls: walls.length,
      lights: lights.length,
      tokens: tokens.length,
      notes: notes.length,
      sounds: sounds.length
    },
    outPath: writtenPath,
    fragment
  };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = { sceneRef: null, outPath: null, mergePath: null, json: false, pretty: false, includeFragment: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--out") opts.outPath = args[++i];
    else if (a === "--merge") opts.mergePath = args[++i];
    else if (a === "--json") opts.json = true;
    else if (a === "--pretty") opts.pretty = true;
    else if (a === "--include-fragment") opts.includeFragment = true;
    else if (!a.startsWith("-") && !opts.sceneRef) opts.sceneRef = a;
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv);
  if (!opts.sceneRef) {
    console.error("Usage: node mcp-server/scripts/factory/pull-scene.mjs <sceneIdOrName> [--out <fragmentPath>] [--merge <existingFragmentPath>] [--include-fragment] [--json] [--pretty]");
    process.exit(1);
  }
  try {
    const res = await withFoundryClient((client) => pullSceneToFragment(client, opts.sceneRef, opts));
    const out = opts.outPath && !opts.includeFragment
      ? { ok: res.ok, sceneId: res.sceneId, sceneName: res.sceneName, counts: res.counts, outPath: res.outPath }
      : res;
    console.log(JSON.stringify(out, null, opts.pretty ? 2 : 0));
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exit(1);
  }
}
