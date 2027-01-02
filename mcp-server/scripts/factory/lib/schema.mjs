/**
 * Declarative blueprint normalizer and pre-flight linter for:
 *   - system-spec.json (kind: "star-system")
 *   - ship-spec.json   (kind: "ship-interior")
 *
 * Enforces shared conventions (Option A <=4-level folder cap, normalized 0..1 coords,
 * no stacked tokens, zero-dark-pocket light check, preset/weather/audio catalog checks,
 * symbolic @REF / $ref integrity, link-graph reachability, local asset integrity, and
 * sector.json tie-in checks).
 */
import fs from "node:fs";
import path from "node:path";
import { getImageDimensions } from "../../../dist/image-utils.js";
import { lintFoundryMarkdown } from "../../../dist/markdown.js";
import {
  findRepoRoot,
  LIGHT_PRESET_SPECS,
  LIGHT_PRESETS,
  loadAudioCatalogs,
  loadCompendiumIndex,
  NOTE_PRESETS,
  resolveCompendiumByName,
  resolveMusicPreset,
  resolveSpatialAudioPreset,
  TIER_SCENE_DEFAULTS,
  TRANSIT_MODES,
  WALL_TYPES,
  WEATHER_EFFECTS
} from "./catalogs.mjs";
import {
  collectSpecRefRegistry,
  extractDollarRef,
  extractRefs,
  REF_KINDS
} from "./refs.mjs";
import { readJsonFile, slugify, toPosixPath } from "./manifest.mjs";

const VALID_KINDS = new Set(["star-system", "ship-interior", "sector"]);
const VALID_ROLES = new Set(["system", "orbit", "surface", "interior", "ship-deck", "station", "sector-chart"]);
const VALID_TIERS = new Set(["SPACE-SYSTEM", "SPACE-PLANET", "SPACE-SECTOR", "S", "M", "L", "XL"]);
const VALID_SCENE_MODES = new Set(["create", "import"]);
const VALID_ACTOR_MODES = new Set(["import", "custom"]);
const VALID_LOOT_MODES = new Set(["existing", "upsert"]);
const VALID_FOLDER_TYPES = new Set(["Scene", "Actor", "JournalEntry", "Item", "RollTable", "Macro"]);
const COMPENDIUM_UUID_RE = /^Compendium\.([^.]+\.[^.]+)\.[^.]+\.[^.]+$/;
const KEBAB_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_FOLDER_DEPTH = 4;
const MIN_TOKEN_SPACING = 0.03;
const MIN_TOKEN_WALL_CLEARANCE = 0.008;

function pointToSegmentDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

const VALID_JOURNAL_PAGE_TYPES = new Set(["text", "image", "video", "pdf"]);
const VALID_REGION_PRESETS = new Set(["story-trigger", "hazard-zone", "indoor-shelter", "console-switch", "level-link"]);
const VALID_DOOR_STATES = new Set(["closed", "open", "locked", 0, 1, 2]);
const DEFAULT_INITIAL_SCALE_BY_TIER = Object.freeze({
  S: 0.9,
  M: 0.75,
  L: 0.6,
  XL: 0.5
});
const ROLE_BANNER_THREAT = Object.freeze({
  system: "STAR SYSTEM",
  orbit: "ORBITAL APPROACH",
  surface: "SURFACE LANDING",
  station: "STATION SECTOR",
  interior: "INTERIOR ZONE",
  "ship-deck": "BOARDING DECK",
  "sector-chart": "SECTOR CHART"
});

const NON_OPAQUE_WALL_TYPES = new Set(["window", "terrain-canopy"]);

export const SAVE_BRIEF_PAGE_NAME = "Scene Brief (SAVE)";

const SAVE_BRIEF_FIELDS = ["summary", "stakes", "action", "visceral", "escalations"];
const SAVE_BRIEF_SECTIONS = [
  ["stakes", "S — Stakes"],
  ["action", "A — Action"],
  ["visceral", "V — Visceral Details"],
  ["escalations", "E — Escalations"]
];

function extractSaveItems(val) {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(val)) {
    return val
      .filter((v) => typeof v === "string" && v.trim())
      .map((v) => v.trim());
  }
  return [];
}

/**
 * Returns true when `save` is a plain object with at least one non-empty
 * summary/stakes/action/visceral/escalations entry.
 */
export function hasSaveBrief(save) {
  if (!save || typeof save !== "object" || Array.isArray(save)) return false;
  return SAVE_BRIEF_FIELDS.some((field) => extractSaveItems(save[field]).length > 0);
}

/**
 * Renders a flat Markdown GM quick brief for a scene's SAVE prep and optional
 * plot hooks (compatible with markdownToFoundryHtml, which has flat lists only).
 */
export function renderSaveBriefMarkdown(scene) {
  if (!hasSaveBrief(scene?.save)) return "";
  const lines = [`> **Quick GM Brief (SAVE)** — *${scene.name || scene.key || "Scene"}*`];

  const summary = typeof scene.save.summary === "string" ? scene.save.summary.trim() : "";
  if (summary) {
    lines.push("", summary);
  }

  for (const [field, heading] of SAVE_BRIEF_SECTIONS) {
    const items = extractSaveItems(scene.save[field]);
    if (items.length === 0) continue;
    lines.push("", `### ${heading}`);
    for (const item of items) {
      lines.push(`- ${item}`);
    }
  }

  const hooks = scene.hooks && typeof scene.hooks === "object" && !Array.isArray(scene.hooks)
    ? scene.hooks
    : null;
  if (hooks) {
    const hookLines = [];
    if (typeof hooks.primary === "string" && hooks.primary.trim()) {
      hookLines.push(`- **Primary Hook:** ${hooks.primary.trim()}`);
    }
    if (typeof hooks.conflict === "string" && hooks.conflict.trim()) {
      hookLines.push(`- **Local Conflict / Twist:** ${hooks.conflict.trim()}`);
    }
    if (typeof hooks.campaignTieIn === "string" && hooks.campaignTieIn.trim()) {
      hookLines.push(`- **Campaign Tie-In:** ${hooks.campaignTieIn.trim()}`);
    }
    if (hookLines.length > 0) {
      lines.push("", "---", "", "### Plot Hooks", ...hookLines);
    }
  }

  return lines.join("\n");
}

function segmentsIntersectStrict(ax, ay, bx, by, cx, cy, dx, dy) {
  const rX = bx - ax;
  const rY = by - ay;
  const sX = dx - cx;
  const sY = dy - cy;
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) < 1e-12) return false;
  const qpx = cx - ax;
  const qpy = cy - ay;
  const t = (qpx * sY - qpy * sX) / denom;
  const u = (qpx * rY - qpy * rX) / denom;
  const eps = 1e-5;
  return t > eps && t < 1 - eps && u > eps && u < 1 - eps;
}

function zoneToAabb(zone) {
  if (!zone || typeof zone !== "object" || (zone.coordMode ?? "normalized") !== "normalized") {
    return null;
  }
  const type = zone.type ?? "rectangle";
  if (type === "polygon") {
    const pts = (zone.points ?? []).filter((p) => isFiniteNum(p?.x) && isFiniteNum(p?.y));
    if (pts.length < 3) return null;
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    return {
      minX: Math.min(...xs),
      minY: Math.min(...ys),
      maxX: Math.max(...xs),
      maxY: Math.max(...ys)
    };
  }
  if (!isFiniteNum(zone.x) || !isFiniteNum(zone.y)) return null;
  if (type === "ellipse") {
    const rx = isFiniteNum(zone.radiusX) ? zone.radiusX : (isFiniteNum(zone.width) ? zone.width / 2 : 0.03);
    const ry = isFiniteNum(zone.radiusY) ? zone.radiusY : (isFiniteNum(zone.height) ? zone.height / 2 : 0.03);
    return { minX: zone.x - rx, minY: zone.y - ry, maxX: zone.x + rx, maxY: zone.y + ry };
  }
  const hw = (isFiniteNum(zone.width) ? zone.width : 0.08) / 2;
  const hh = (isFiniteNum(zone.height) ? zone.height : 0.08) / 2;
  return { minX: zone.x - hw, minY: zone.y - hh, maxX: zone.x + hw, maxY: zone.y + hh };
}

function aabbsOverlap(a, b) {
  return a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;
}

function collectNormalizedWallSegments(scene) {
  const segments = [];
  for (const [i, pl] of (scene.polylines ?? []).entries()) {
    if ((pl?.coordMode ?? "normalized") !== "normalized") continue;
    const wType = pl.type ?? "wall";
    if (wType === "terrain-canopy") continue;
    const pts = pl?.points ?? [];
    for (let j = 0; j < pts.length - 1; j++) {
      const a = pts[j];
      const b = pts[j + 1];
      if (isFiniteNum(a?.[0]) && isFiniteNum(a?.[1]) && isFiniteNum(b?.[0]) && isFiniteNum(b?.[1])) {
        segments.push({ label: `polylines[${i}] (${wType})`, type: wType, x1: a[0], y1: a[1], x2: b[0], y2: b[1] });
      }
    }
    if (pl.closed && pts.length >= 3) {
      const a = pts[pts.length - 1];
      const b = pts[0];
      if (isFiniteNum(a?.[0]) && isFiniteNum(a?.[1]) && isFiniteNum(b?.[0]) && isFiniteNum(b?.[1])) {
        segments.push({ label: `polylines[${i}] (${wType})`, type: wType, x1: a[0], y1: a[1], x2: b[0], y2: b[1] });
      }
    }
  }
  for (const [i, w] of (scene.walls ?? []).entries()) {
    if ((w?.coordMode ?? "normalized") !== "normalized") continue;
    if (isFiniteNum(w.x1) && isFiniteNum(w.y1) && isFiniteNum(w.x2) && isFiniteNum(w.y2)) {
      const wType = w.type ?? "wall";
      segments.push({ label: `walls[${i}]`, type: wType, x1: w.x1, y1: w.y1, x2: w.x2, y2: w.y2 });
    }
  }
  return segments;
}

function folderDepth(p) {
  return String(p ?? "")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean).length;
}

function isFiniteNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function checkNormCoord(v, label, errors) {
  if (!isFiniteNum(v)) {
    errors.push(`${label}: expected finite number, got ${JSON.stringify(v)}.`);
    return;
  }
  if (v < 0 || v > 1) {
    errors.push(`${label}: normalized coordinate ${v} is out of range [0, 1].`);
  }
}

function checkZone(zone, label, errors) {
  if (!zone || typeof zone !== "object") {
    errors.push(`${label}: zone object is required.`);
    return;
  }
  const mode = zone.coordMode ?? "normalized";
  if (mode !== "normalized") return;

  const type = zone.type ?? "rectangle";
  if (type === "polygon") {
    if (!Array.isArray(zone.points) || zone.points.length < 3) {
      errors.push(`${label}: polygon zone requires at least 3 points.`);
      return;
    }
    zone.points.forEach((pt, idx) => {
      checkNormCoord(pt?.x, `${label}.points[${idx}].x`, errors);
      checkNormCoord(pt?.y, `${label}.points[${idx}].y`, errors);
    });
    return;
  }
  checkNormCoord(zone.x, `${label}.x`, errors);
  checkNormCoord(zone.y, `${label}.y`, errors);
  if (type === "ellipse") {
    if (zone.radiusX !== undefined) checkNormCoord(zone.radiusX, `${label}.radiusX`, errors);
    if (zone.radiusY !== undefined) checkNormCoord(zone.radiusY, `${label}.radiusY`, errors);
  } else {
    if (zone.width !== undefined) checkNormCoord(zone.width, `${label}.width`, errors);
    if (zone.height !== undefined) checkNormCoord(zone.height, `${label}.height`, errors);
  }
}

function countWallSegments(scene) {
  let total = Array.isArray(scene.walls) ? scene.walls.length : 0;
  for (const pl of scene.polylines ?? []) {
    const pts = pl?.points?.length ?? 0;
    if (pts >= 2) {
      total += pts - 1;
      if (pl.closed && pts >= 3) total += 1;
    }
  }
  return total;
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

/**
 * Deterministic golden-angle rotation stagger (rounded to 5°, avoiding straight-down 350°..10°)
 * so NPC ship tokens don't all point South while keeping their underlying token art nose-down.
 */
export function computeStaggeredShipRotation(index = 0, seed = "") {
  let hash = 0;
  const s = String(seed ?? "");
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  }
  const raw = (hash % 360) + Number(index) * 137.508;
  let deg = ((Math.round(raw / 5) * 5) % 360 + 360) % 360;
  if (deg >= 350 || deg <= 10) {
    deg = (deg + 35) % 360;
  }
  return deg;
}

function clampNorm(n, min = 0.02, max = 0.98) {
  return Math.max(min, Math.min(max, n));
}

function projectPointOnSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) return { t: 0, dist: Math.hypot(px - x1, py - y1), cx: x1, cy: y1 };
  const t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  return { t, dist: Math.hypot(px - cx, py - cy), cx, cy };
}

function closestPointOnSegmentClamped(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) return { cx: x1, cy: y1, dist: Math.hypot(px - x1, py - y1) };
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  return { cx, cy, dist: Math.hypot(px - cx, py - cy) };
}

function ptsEqual(a, b, eps = 1e-6) {
  return Math.abs(a[0] - b[0]) <= eps && Math.abs(a[1] - b[1]) <= eps;
}

function expandPolylineOpenings(pl, plIdx, sceneKey, errors) {
  const baseType = pl.type ?? "wall";
  const baseClosed = Boolean(pl.closed);
  const { openings, ...rest } = pl;
  if (!Array.isArray(openings) || openings.length === 0) {
    return [{ ...rest, type: baseType, closed: baseClosed }];
  }
  const pts = Array.isArray(pl.points) ? pl.points : [];
  if (pts.length < 2) {
    return [{ ...rest, type: baseType, closed: baseClosed }];
  }

  // Build ordered segment list
  const segs = [];
  for (let i = 0; i < pts.length - 1; i++) {
    segs.push({ a: pts[i], b: pts[i + 1], openings: [] });
  }
  if (baseClosed && pts.length >= 3) {
    segs.push({ a: pts[pts.length - 1], b: pts[0], openings: [] });
  }

  const TOL = 0.005;
  for (let oi = 0; oi < openings.length; oi++) {
    const op = openings[oi];
    const fromPt = Array.isArray(op?.from) ? op.from : Array.isArray(op?.points?.[0]) ? op.points[0] : null;
    const toPt = Array.isArray(op?.to) ? op.to : Array.isArray(op?.points?.[1]) ? op.points[1] : null;
    const opType = op?.type || "door";
    if (!fromPt || !toPt || !isFiniteNum(fromPt[0]) || !isFiniteNum(fromPt[1]) || !isFiniteNum(toPt[0]) || !isFiniteNum(toPt[1])) {
      errors.push(`scene "${sceneKey}".polylines[${plIdx}].openings[${oi}]: requires valid from/to [x, y] coordinates.`);
      continue;
    }

    let bestIdx = -1;
    let bestScore = Infinity;
    let bestT0 = 0;
    let bestT1 = 0;
    for (let si = 0; si < segs.length; si++) {
      const s = segs[si];
      if (!isFiniteNum(s.a?.[0]) || !isFiniteNum(s.a?.[1]) || !isFiniteNum(s.b?.[0]) || !isFiniteNum(s.b?.[1])) continue;
      const p0 = projectPointOnSegment(fromPt[0], fromPt[1], s.a[0], s.a[1], s.b[0], s.b[1]);
      const p1 = projectPointOnSegment(toPt[0], toPt[1], s.a[0], s.a[1], s.b[0], s.b[1]);
      if (p0.dist <= TOL && p1.dist <= TOL && p0.t >= -TOL && p0.t <= 1 + TOL && p1.t >= -TOL && p1.t <= 1 + TOL) {
        const score = p0.dist + p1.dist;
        if (score < bestScore) {
          bestScore = score;
          bestIdx = si;
          bestT0 = Math.max(0, Math.min(1, p0.t));
          bestT1 = Math.max(0, Math.min(1, p1.t));
        }
      }
    }

    if (bestIdx < 0) {
      errors.push(
        `scene "${sceneKey}".polylines[${plIdx}].openings[${oi}] (${opType}): endpoints [${fromPt[0]}, ${fromPt[1]}] -> [${toPt[0]}, ${toPt[1]}] do not lie on any segment of this polyline.`
      );
      continue;
    }

    const tStart = Math.min(bestT0, bestT1);
    const tEnd = Math.max(bestT0, bestT1);
    const pStart = bestT0 <= bestT1 ? fromPt : toPt;
    const pEnd = bestT0 <= bestT1 ? toPt : fromPt;
    segs[bestIdx].openings.push({ type: opType, cueTag: op.cueTag, tStart, tEnd, pStart, pEnd });
  }

  // Emit flat typed micro-segments
  const typedSegs = [];
  for (const seg of segs) {
    if (seg.openings.length === 0) {
      typedSegs.push({ type: baseType, cueTag: pl.cueTag, a: seg.a, b: seg.b });
      continue;
    }
    const sorted = [...seg.openings].sort((x, y) => x.tStart - y.tStart);
    let cursorPt = seg.a;
    let cursorT = 0;
    const round4Local = (v) => Math.round(v * 10000) / 10000;
    const lerp = (t) => {
      if (t <= 1e-4) return seg.a;
      if (t >= 1 - 1e-4) return seg.b;
      return [
        round4Local(seg.a[0] + t * (seg.b[0] - seg.a[0])),
        round4Local(seg.a[1] + t * (seg.b[1] - seg.a[1]))
      ];
    };
    for (const op of sorted) {
      const clampedStart = Math.max(cursorT, op.tStart);
      if (op.tEnd <= clampedStart + 1e-4) continue;
      if (clampedStart > cursorT + 1e-4) {
        const sPt = lerp(clampedStart);
        if (!ptsEqual(cursorPt, sPt)) {
          typedSegs.push({ type: baseType, cueTag: pl.cueTag, a: cursorPt, b: sPt });
        }
        cursorPt = sPt;
      }
      const ePt = lerp(op.tEnd);
      if (!ptsEqual(cursorPt, ePt)) {
        typedSegs.push({ type: op.type, cueTag: op.cueTag, a: cursorPt, b: ePt });
      }
      cursorPt = ePt;
      cursorT = op.tEnd;
    }
    if (cursorT < 1 - 1e-4 && !ptsEqual(cursorPt, seg.b)) {
      typedSegs.push({ type: baseType, cueTag: pl.cueTag, a: cursorPt, b: seg.b });
    }
  }

  // Merge adjacent contiguous segments of the same type + cueTag back into polylines
  const merged = [];
  for (const ts of typedSegs) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.type === ts.type &&
      (prev.cueTag ?? null) === (ts.cueTag ?? null) &&
      ptsEqual(prev.points[prev.points.length - 1], ts.a)
    ) {
      prev.points.push(ts.b);
    } else {
      merged.push({
        ...rest,
        type: ts.type,
        closed: false,
        points: [ts.a, ts.b],
        ...(ts.cueTag ? { cueTag: ts.cueTag } : {})
      });
    }
  }
  return merged;
}

function polygonAreaNormalized(pts) {
  if (!Array.isArray(pts) || pts.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(sum) * 0.5;
}

function deriveAutoIndoorShelters(rawPolylines, weather, autoIndoorShelter) {
  if (!weather || autoIndoorShelter === false) return [];
  const shelters = [];
  let idx = 1;
  for (const pl of Array.isArray(rawPolylines) ? rawPolylines : []) {
    if (!pl || typeof pl !== "object") continue;
    if ((pl.coordMode ?? "normalized") !== "normalized") continue;
    const wType = pl.type ?? "wall";
    if (wType === "terrain-canopy" || wType === "terrain-cliff") continue;
    const pts = Array.isArray(pl.points) ? pl.points : [];
    if (pts.length < 3) continue;
    const first = pts[0];
    const last = pts[pts.length - 1];
    const isLoop =
      pl.closed === true ||
      (pts.length >= 4 && Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-3);
    if (!isLoop) continue;
    const ring =
      pts.length >= 4 && Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-3
        ? pts.slice(0, -1)
        : pts;
    if (ring.length < 3) continue;
    const area = polygonAreaNormalized(ring);
    if (area < 0.02 || area > 0.9) continue;
    shelters.push({
      name: `Indoor Shelter ${idx++}`,
      autoDerived: true,
      color: "#22c55e",
      visibility: 0,
      preset: { type: "indoor-shelter" },
      shapes: [
        {
          type: "polygon",
          coordMode: "normalized",
          points: ring.map(([x, y]) => ({ x, y }))
        }
      ]
    });
  }
  return shelters;
}

function expandBatchedLights(lights) {
  if (!Array.isArray(lights)) return [];
  const out = [];
  for (const l of lights) {
    if (l && typeof l === "object" && Array.isArray(l.points)) {
      const { points, ...rest } = l;
      for (const pt of points) {
        if (Array.isArray(pt) && pt.length >= 2) {
          out.push({ ...rest, x: pt[0], y: pt[1] });
        } else if (pt && typeof pt === "object" && pt.x !== undefined && pt.y !== undefined) {
          out.push({ ...rest, x: pt.x, y: pt.y });
        }
      }
    } else {
      out.push(l);
    }
  }
  return out;
}

const DOOR_WALL_TYPES = new Set(["door", "locked-door", "secret-door"]);

function computeLightNormDims(scene, imgDims) {
  const gridDist = scene.gridDistance || 5;
  const gridSize = scene.gridSize || 100;
  let sceneW = scene.sceneDims?.width;
  let sceneH = scene.sceneDims?.height;

  if (!sceneW || !sceneH) {
    const tierDefaults = scene.tier && TIER_SCENE_DEFAULTS[scene.tier] ? TIER_SCENE_DEFAULTS[scene.tier] : null;
    if (tierDefaults && tierDefaults.sceneScale > 1) {
      const bigEnough = imgDims && Math.max(imgDims.width, imgDims.height) >= 512;
      if (bigEnough) {
        if (imgDims.width >= imgDims.height) {
          sceneW = Math.round((imgDims.width * tierDefaults.sceneScale) / gridSize) * gridSize;
          sceneH = Math.round((sceneW * imgDims.height) / imgDims.width);
        } else {
          sceneH = Math.round((imgDims.height * tierDefaults.sceneScale) / gridSize) * gridSize;
          sceneW = Math.round((sceneH * imgDims.width) / imgDims.height);
        }
      } else {
        const edge = Math.round((tierDefaults.longEdgePx * tierDefaults.sceneScale) / 100) * 100;
        sceneW = sceneW ?? edge;
        sceneH = sceneH ?? edge;
      }
    } else {
      sceneW = sceneW ?? imgDims?.width ?? 3200;
      sceneH = sceneH ?? imgDims?.height ?? sceneW;
    }
  }

  return { sceneW, sceneH, gridDist, gridSize };
}

function getExpandedSceneForLighting(scene) {
  const rawPolylines = Array.isArray(scene?.polylines) ? scene.polylines : [];
  const expandedPolylines = [];
  const dummyErrors = [];
  for (let i = 0; i < rawPolylines.length; i++) {
    const pl = rawPolylines[i];
    if (!pl || typeof pl !== "object") continue;
    if (Array.isArray(pl.openings) && pl.openings.length > 0) {
      expandedPolylines.push(...expandPolylineOpenings(pl, i, scene.key || "scene", dummyErrors));
    } else {
      expandedPolylines.push(pl);
    }
  }
  const expandedLights = expandBatchedLights(scene?.lights);
  return {
    ...scene,
    polylines: expandedPolylines,
    lights: expandedLights
  };
}

function getNormalizedLightsForLoS(scene, imgDims) {
  const { sceneW, sceneH, gridDist, gridSize } = computeLightNormDims(scene, imgDims);
  const normLights = [];
  for (const l of scene.lights ?? []) {
    const mode = l.coordMode ?? "normalized";
    if (mode !== "normalized" || !isFiniteNum(l.x) || !isFiniteNum(l.y)) continue;
    const base = l.preset && LIGHT_PRESET_SPECS[l.preset] ? LIGHT_PRESET_SPECS[l.preset] : { dim: 28, bright: 14 };
    const dimFt = isFiniteNum(l.dim) ? l.dim : base.dim;
    const dimNormX = ((dimFt / gridDist) * gridSize) / sceneW;
    const dimNormY = ((dimFt / gridDist) * gridSize) / sceneH;
    normLights.push({ x: l.x, y: l.y, dimNormX, dimNormY });
  }
  return normLights;
}

function makeLightCoverageTester(scene, imgDims) {
  const expanded = getExpandedSceneForLighting(scene);
  const wallSegments = collectNormalizedWallSegments(expanded);
  const opaqueWalls = wallSegments.filter((seg) => !NON_OPAQUE_WALL_TYPES.has(seg.type));
  const normLights = getNormalizedLightsForLoS(expanded, imgDims);
  const { sceneW, sceneH, gridDist, gridSize } = computeLightNormDims(expanded, imgDims);
  const hasLoS = (x1, y1, x2, y2) =>
    !opaqueWalls.some((seg) => segmentsIntersectStrict(x1, y1, x2, y2, seg.x1, seg.y1, seg.x2, seg.y2));
  const isLit = (x, y) =>
    normLights.some(
      (l) =>
        l.dimNormX > 0 &&
        l.dimNormY > 0 &&
        Math.hypot((x - l.x) / l.dimNormX, (y - l.y) / l.dimNormY) <= 1 &&
        hasLoS(l.x, l.y, x, y)
    );
  return {
    wallSegments,
    opaqueWalls,
    normLights,
    sceneW,
    sceneH,
    gridDist,
    gridSize,
    isLit,
    addLight(light) {
      const base = light.preset && LIGHT_PRESET_SPECS[light.preset] ? LIGHT_PRESET_SPECS[light.preset] : { dim: 28, bright: 14 };
      const dimFt = isFiniteNum(light.dim) ? light.dim : base.dim;
      normLights.push({
        x: light.x,
        y: light.y,
        dimNormX: ((dimFt / gridDist) * gridSize) / sceneW,
        dimNormY: ((dimFt / gridDist) * gridSize) / sceneH
      });
    }
  };
}

/**
 * Flood-fills the playable floor of a scene (normalized 0..1 space) and measures
 * which reachable floor cells are outside every unoccluded light's 0.90x dim radius.
 * Accepts either a blueprint scene (raw or normalized) or a pre-built normalized payload
 * containing `moveBlockingWalls`, `lightBlockingWalls`, `normLights`, `seeds`, and dims.
 */
export function analyzePlayableFloorLighting(scene, options = {}) {
  const expanded = scene?.moveBlockingWalls && scene?.lightBlockingWalls
    ? null
    : getExpandedSceneForLighting(scene);
  const dims = computeLightNormDims(expanded ?? scene, options.imgDims ?? null);
  const sceneW = dims.sceneW;
  const sceneH = dims.sceneH;
  const gridDist = dims.gridDist;
  const gridSize = dims.gridSize;
  const overlapFactor = isFiniteNum(options.overlapFactor) ? options.overlapFactor : 0.90;

  let moveBlockingWalls;
  let lightBlockingWalls;
  let normLights;
  let seeds;

  if (scene?.moveBlockingWalls && scene?.lightBlockingWalls) {
    moveBlockingWalls = scene.moveBlockingWalls;
    lightBlockingWalls = scene.lightBlockingWalls;
    normLights = Array.isArray(scene.normLights) ? scene.normLights : [];
    seeds = Array.isArray(scene.seeds) ? scene.seeds : [];
  } else {
    const allSegs = [];
    for (const [i, pl] of (expanded.polylines ?? []).entries()) {
      if ((pl?.coordMode ?? "normalized") !== "normalized") continue;
      const wType = pl.type ?? "wall";
      const pts = pl?.points ?? [];
      for (let j = 0; j < pts.length - 1; j++) {
        const a = pts[j];
        const b = pts[j + 1];
        if (isFiniteNum(a?.[0]) && isFiniteNum(a?.[1]) && isFiniteNum(b?.[0]) && isFiniteNum(b?.[1])) {
          allSegs.push({ type: wType, x1: a[0], y1: a[1], x2: b[0], y2: b[1] });
        }
      }
      if (pl.closed && pts.length >= 3) {
        const a = pts[pts.length - 1];
        const b = pts[0];
        if (isFiniteNum(a?.[0]) && isFiniteNum(a?.[1]) && isFiniteNum(b?.[0]) && isFiniteNum(b?.[1])) {
          allSegs.push({ type: wType, x1: a[0], y1: a[1], x2: b[0], y2: b[1] });
        }
      }
    }
    for (const w of expanded.walls ?? []) {
      if ((w?.coordMode ?? "normalized") !== "normalized") continue;
      if (isFiniteNum(w.x1) && isFiniteNum(w.y1) && isFiniteNum(w.x2) && isFiniteNum(w.y2)) {
        allSegs.push({ type: w.type ?? "wall", x1: w.x1, y1: w.y1, x2: w.x2, y2: w.y2 });
      }
    }

    // Doors (and terrain-canopy) are traversable by BFS so rooms behind closed doors are reached.
    moveBlockingWalls = allSegs.filter((s) => !DOOR_WALL_TYPES.has(s.type) && s.type !== "terrain-canopy");
    // Opaque walls AND closed doors block light.
    lightBlockingWalls = allSegs.filter((s) => !NON_OPAQUE_WALL_TYPES.has(s.type));
    normLights = getNormalizedLightsForLoS(expanded, options.imgDims ?? null);

    seeds = [];
    if (expanded.startArea && isFiniteNum(expanded.startArea.x) && isFiniteNum(expanded.startArea.y)) {
      seeds.push({ x: expanded.startArea.x, y: expanded.startArea.y });
    }
    for (const n of expanded.notes ?? []) {
      if ((n.coordMode ?? "normalized") === "normalized" && isFiniteNum(n.x) && isFiniteNum(n.y)) {
        seeds.push({ x: n.x, y: n.y });
      }
    }
    for (const t of expanded.tokens ?? []) {
      if (!t.hidden && (t.coordMode ?? "normalized") === "normalized" && isFiniteNum(t.x) && isFiniteNum(t.y)) {
        seeds.push({ x: t.x, y: t.y });
      }
    }
    for (const l of normLights) {
      seeds.push({ x: l.x, y: l.y });
    }
  }

  const cols = Math.max(18, Math.min(32, Math.round(sceneW / (gridSize * 2))));
  const rows = Math.max(18, Math.min(32, Math.round(sceneH / (gridSize * 2))));
  const cellCenter = (ix, iy) => ({
    ix,
    iy,
    x: (ix + 0.5) / cols,
    y: (iy + 0.5) / rows
  });
  const blocks = (walls, x1, y1, x2, y2) =>
    walls.some((seg) => segmentsIntersectStrict(x1, y1, x2, y2, seg.x1, seg.y1, seg.x2, seg.y2));
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1]
  ];

  // Compute active bounding box from all wall endpoints UNION all seeds, clamped to [0.05, 0.95]
  let bboxMinX = 0.05;
  let bboxMinY = 0.05;
  let bboxMaxX = 0.95;
  let bboxMaxY = 0.95;
  const hasWalls = moveBlockingWalls.length > 0 || lightBlockingWalls.length > 0;
  if (hasWalls) {
    let rawMinX = Infinity;
    let rawMinY = Infinity;
    let rawMaxX = -Infinity;
    let rawMaxY = -Infinity;
    const expandBounds = (px, py) => {
      if (!isFiniteNum(px) || !isFiniteNum(py)) return;
      if (px < rawMinX) rawMinX = px;
      if (py < rawMinY) rawMinY = py;
      if (px > rawMaxX) rawMaxX = px;
      if (py > rawMaxY) rawMaxY = py;
    };
    for (const seg of moveBlockingWalls) {
      expandBounds(seg.x1, seg.y1);
      expandBounds(seg.x2, seg.y2);
    }
    for (const seg of lightBlockingWalls) {
      expandBounds(seg.x1, seg.y1);
      expandBounds(seg.x2, seg.y2);
    }
    for (const sd of seeds) {
      expandBounds(sd?.x, sd?.y);
    }
    if (Number.isFinite(rawMinX)) {
      bboxMinX = Math.max(0.05, Math.min(0.95, rawMinX));
      bboxMinY = Math.max(0.05, Math.min(0.95, rawMinY));
      bboxMaxX = Math.max(0.05, Math.min(0.95, rawMaxX));
      bboxMaxY = Math.max(0.05, Math.min(0.95, rawMaxY));
    }
  }
  const inActiveBounds = (x, y) => x >= bboxMinX && x <= bboxMaxX && y >= bboxMinY && y <= bboxMaxY;

  // Detect sealed exterior void: flood-fill from canvas border blocked by opaque walls AND closed doors.
  // If ZERO seeds land in borderReachable, treat borderReachable as exterior void outside a sealed hull.
  let exteriorVoid = null;
  if (lightBlockingWalls.length > 0) {
    const borderReachable = new Set();
    const borderQueue = [];
    for (let ix = 0; ix < cols; ix++) {
      for (const iy of [0, rows - 1]) {
        const key = `${ix},${iy}`;
        if (!borderReachable.has(key)) {
          borderReachable.add(key);
          borderQueue.push(cellCenter(ix, iy));
        }
      }
    }
    for (let iy = 1; iy < rows - 1; iy++) {
      for (const ix of [0, cols - 1]) {
        const key = `${ix},${iy}`;
        if (!borderReachable.has(key)) {
          borderReachable.add(key);
          borderQueue.push(cellCenter(ix, iy));
        }
      }
    }
    let bHead = 0;
    while (bHead < borderQueue.length) {
      const cur = borderQueue[bHead++];
      for (const [dx, dy] of dirs) {
        const nix = cur.ix + dx;
        const niy = cur.iy + dy;
        if (nix < 0 || nix >= cols || niy < 0 || niy >= rows) continue;
        const key = `${nix},${niy}`;
        if (borderReachable.has(key)) continue;
        const nxt = cellCenter(nix, niy);
        if (blocks(lightBlockingWalls, cur.x, cur.y, nxt.x, nxt.y)) continue;
        borderReachable.add(key);
        borderQueue.push(nxt);
      }
    }

    const seedTouchesBorder = seeds.some((sd) => {
      if (!isFiniteNum(sd?.x) || !isFiniteNum(sd?.y)) return false;
      const ix = Math.floor(sd.x * cols);
      const iy = Math.floor(sd.y * rows);
      if (ix < 0 || ix >= cols || iy < 0 || iy >= rows) return false;
      const key = `${ix},${iy}`;
      if (!borderReachable.has(key)) return false;
      const cc = cellCenter(ix, iy);
      return !blocks(lightBlockingWalls, sd.x, sd.y, cc.x, cc.y);
    });
    if (!seedTouchesBorder) {
      exteriorVoid = borderReachable;
    }
  }

  const visited = new Set();
  const playableCells = [];
  const queue = [];

  for (const sd of seeds) {
    if (!isFiniteNum(sd?.x) || !isFiniteNum(sd?.y)) continue;
    const ix = Math.floor(sd.x * cols);
    const iy = Math.floor(sd.y * rows);
    if (ix < 0 || ix >= cols || iy < 0 || iy >= rows) continue;
    const key = `${ix},${iy}`;
    if (exteriorVoid && exteriorVoid.has(key)) continue;
    const cc = cellCenter(ix, iy);
    if (!inActiveBounds(cc.x, cc.y)) continue;
    if (blocks(moveBlockingWalls, sd.x, sd.y, cc.x, cc.y)) continue;
    if (!visited.has(key)) {
      visited.add(key);
      playableCells.push(cc);
      queue.push(cc);
    }
  }

  let qHead = 0;
  while (qHead < queue.length) {
    const cur = queue[qHead++];
    for (const [dx, dy] of dirs) {
      const nix = cur.ix + dx;
      const niy = cur.iy + dy;
      if (nix < 0 || nix >= cols || niy < 0 || niy >= rows) continue;
      const key = `${nix},${niy}`;
      if (visited.has(key)) continue;
      if (exteriorVoid && exteriorVoid.has(key)) continue;
      const nxt = cellCenter(nix, niy);
      if (!inActiveBounds(nxt.x, nxt.y)) continue;
      if (blocks(moveBlockingWalls, cur.x, cur.y, nxt.x, nxt.y)) continue;
      visited.add(key);
      playableCells.push(nxt);
      queue.push(nxt);
    }
  }

  const isCellLit = (cell) =>
    normLights.some((l) => {
      const rx = l.dimNormX * overlapFactor;
      const ry = l.dimNormY * overlapFactor;
      return (
        rx > 0 &&
        ry > 0 &&
        Math.hypot((cell.x - l.x) / rx, (cell.y - l.y) / ry) <= 1 &&
        !blocks(lightBlockingWalls, l.x, l.y, cell.x, cell.y)
      );
    });

  const unlitCells = playableCells.filter((cell) => !isCellLit(cell));
  const unlitPct = playableCells.length > 0 ? Math.round((unlitCells.length / playableCells.length) * 100) : 0;

  return {
    cols,
    rows,
    playableCells,
    unlitCells,
    unlitPct,
    sceneW,
    sceneH,
    gridSize,
    gridDist,
    lightBlockingWalls,
    moveBlockingWalls
  };
}

/**
 * Computes minimal greedy set-cover subtle `ceiling` fill lights for remaining unlit playable cells.
 */
export function computeGreedyFloorFillLights(analysis, options = {}) {
  const { playableCells, unlitCells, sceneW, sceneH, gridSize, gridDist, lightBlockingWalls } = analysis;
  if (!unlitCells || unlitCells.length === 0) return [];

  const maxFillLights = Math.max(1, Number(options.maxFillLights ?? 20));
  const overlapFactor = isFiniteNum(options.overlapFactor) ? options.overlapFactor : 0.90;
  const minClearance = isFiniteNum(options.minClearance) ? options.minClearance : 0.012;

  const maxDim = Math.max(sceneW, sceneH);
  const fillTemplate =
    maxDim >= 5000
      ? { preset: "ceiling", bright: 30, dim: 60, alpha: 0.08 }
      : maxDim > 3600
        ? { preset: "ceiling", bright: 24, dim: 46, alpha: 0.1 }
        : { preset: "ceiling", alpha: 0.1 };
  const fillDimFt = fillTemplate.dim ?? LIGHT_PRESET_SPECS.ceiling.dim;
  const rx = (((fillDimFt / gridDist) * gridSize) / sceneW) * overlapFactor;
  const ry = (((fillDimFt / gridDist) * gridSize) / sceneH) * overlapFactor;

  const blocks = (x1, y1, x2, y2) =>
    lightBlockingWalls.some((seg) => segmentsIntersectStrict(x1, y1, x2, y2, seg.x1, seg.y1, seg.x2, seg.y2));

  const wallDist = (x, y) => {
    let minD = Infinity;
    for (const seg of lightBlockingWalls) {
      const d = pointToSegmentDist(x, y, seg.x1, seg.y1, seg.x2, seg.y2);
      if (d < minD) minD = d;
    }
    return minD;
  };

  const preferredCandidates = playableCells.filter((c) => wallDist(c.x, c.y) >= minClearance);
  const remaining = new Set(unlitCells.map((_, idx) => idx));
  const added = [];

  for (let iter = 0; iter < maxFillLights && remaining.size > 0; iter++) {
    const pools = preferredCandidates.length > 0 ? [preferredCandidates, playableCells] : [playableCells];
    let bestCand = null;
    let bestCovered = [];

    for (const pool of pools) {
      for (const cand of pool) {
        const covered = [];
        for (const uIdx of remaining) {
          const u = unlitCells[uIdx];
          if (Math.hypot((u.x - cand.x) / rx, (u.y - cand.y) / ry) <= 1 && !blocks(cand.x, cand.y, u.x, u.y)) {
            covered.push(uIdx);
          }
        }
        if (covered.length > bestCovered.length) {
          bestCovered = covered;
          bestCand = cand;
        }
      }
      if (bestCovered.length > 0) break;
    }

    if (!bestCand || bestCovered.length === 0) break;
    added.push({
      ...fillTemplate,
      x: round3(bestCand.x),
      y: round3(bestCand.y)
    });
    for (const uIdx of bestCovered) remaining.delete(uIdx);
  }

  return added;
}

/**
 * Adds minimal subtle `ceiling` fill lights so every start point, visible token,
 * area/loot note, and reachable playable floor cell is unoccluded-lit on `globalLight: false` scenes.
 */
export function fillDarkPockets(rawOrNormalizedSpec, options = {}) {
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : null;
  const forceAll = Boolean(options.forceAll);
  const skipFiles = Boolean(options.skipFiles);
  const spec = {
    ...rawOrNormalizedSpec,
    scenes: (Array.isArray(rawOrNormalizedSpec?.scenes) ? rawOrNormalizedSpec.scenes : []).map((s) => ({
      ...s,
      lights: Array.isArray(s?.lights) ? [...s.lights] : []
    }))
  };

  let addedCount = 0;
  const addedByScene = {};

  for (const scene of spec.scenes) {
    if (["system", "orbit", "sector-chart"].includes(scene.role)) continue;
    const tierDefault = scene.tier ? TIER_SCENE_DEFAULTS[scene.tier] : null;
    const effectiveGlobalLight = scene.globalLight !== undefined ? scene.globalLight : tierDefault?.globalLight;
    if (effectiveGlobalLight !== false) continue;
    if (!forceAll && scene.autoFillLights !== true) continue;
    if (scene.mode === "import" && !scene.localMapPath) continue;

    let imgDims = null;
    if (!skipFiles && repoRoot && scene.localMapPath) {
      const abs = path.isAbsolute(scene.localMapPath) ? scene.localMapPath : path.join(repoRoot, scene.localMapPath);
      if (fs.existsSync(abs)) {
        try {
          imgDims = getImageDimensions(fs.readFileSync(abs));
        } catch {
          imgDims = null;
        }
      }
    }

    const tester = makeLightCoverageTester(scene, imgDims);
    const targets = [];

    const startNotes = (scene.notes ?? []).filter(
      (n) => n.preset === "start" && (n.coordMode ?? "normalized") === "normalized" && isFiniteNum(n.x) && isFiniteNum(n.y)
    );
    if (startNotes.length > 0) {
      for (const n of startNotes) targets.push({ x: n.x, y: n.y });
    } else if (scene.startArea && isFiniteNum(scene.startArea.x) && isFiniteNum(scene.startArea.y)) {
      targets.push({ x: scene.startArea.x, y: scene.startArea.y });
    }

    for (const t of scene.tokens ?? []) {
      if (t.hidden || (t.coordMode ?? "normalized") !== "normalized" || !isFiniteNum(t.x) || !isFiniteNum(t.y)) continue;
      targets.push({ x: t.x, y: t.y });
    }
    for (const n of scene.notes ?? []) {
      if ((n.preset === "area" || n.preset === "loot") && (n.coordMode ?? "normalized") === "normalized" && isFiniteNum(n.x) && isFiniteNum(n.y)) {
        targets.push({ x: n.x, y: n.y });
      }
    }

    let sceneAdded = 0;
    for (const tgt of targets) {
      if (tester.isLit(tgt.x, tgt.y)) continue;
      const newLight = { preset: "ceiling", x: round3(tgt.x), y: round3(tgt.y), alpha: 0.12 };
      scene.lights.push(newLight);
      tester.addLight(newLight);
      sceneAdded++;
      addedCount++;
    }

    const hasFloorContext =
      tester.wallSegments.length > 0 ||
      Boolean(scene.localMapPath) ||
      Boolean(scene.sceneDims) ||
      options.coverFloor === true;

    if (options.coverFloor !== false && hasFloorContext) {
      const analysis = analyzePlayableFloorLighting(scene, { imgDims });
      const floorLights = computeGreedyFloorFillLights(analysis, options);
      for (const fl of floorLights) {
        scene.lights.push(fl);
        tester.addLight(fl);
        sceneAdded++;
        addedCount++;
      }
    }
    if (sceneAdded > 0) addedByScene[scene.key || scene.name] = sceneAdded;
  }

  return { spec, addedCount, addedByScene };
}

function expandFolderShorthand(item, rootFolder) {
  if (item.folderPath) return item.folderPath;
  if (typeof item.folder === "string" && item.folder.trim()) {
    const rel = item.folder.trim().replace(/^\/+|\/+$/g, "");
    if (!rel) return rootFolder;
    if (rel.startsWith("Generated Systems/") || rel.startsWith("Ship Interiors/") || rel.startsWith("NPCs/") || rel.startsWith("Loot/")) {
      return rel;
    }
    return rootFolder ? `${rootFolder}/${rel}` : rel;
  }
  return null;
}

function tryReadImageDims(relPath, repoRoot, skipFiles) {
  if (skipFiles || !repoRoot || !relPath) return null;
  const abs = path.isAbsolute(relPath) ? relPath : path.join(repoRoot, relPath);
  if (!fs.existsSync(abs)) return null;
  try {
    return getImageDimensions(fs.readFileSync(abs));
  } catch {
    return null;
  }
}

/**
 * Returns a normalized copy of rawSpec with deterministic defaults and shorthands applied.
 * Does not mutate rawSpec. Backward-compatible when called without `options`.
 */
export function normalizeBlueprint(rawSpec, options = {}) {
  const raw = rawSpec && typeof rawSpec === "object" ? rawSpec : {};
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : null;
  const skipFiles = Boolean(options.skipFiles);
  const shorthandErrors = [];
  const compIndex = repoRoot && !skipFiles ? loadCompendiumIndex(repoRoot) : null;

  const kind = raw.kind || "star-system";
  const name = raw.name || "";
  const slug = raw.slug || (name ? slugify(name) : "");
  const batch =
    raw.batch ||
    (kind === "ship-interior" ? `ship-${slug}` : kind === "sector" ? `sector-${slug}` : `system-${slug}`);
  const source =
    raw.source ||
    (kind === "ship-interior" ? "ship-interior" : kind === "sector" ? "create-sector" : "create-star-system");

  const ship = raw.ship
    ? {
        ...raw.ship,
        manufacturer: raw.ship.manufacturer || "Miscellaneous",
        manufacturerSlug: raw.ship.manufacturerSlug || slugify(raw.ship.manufacturer || "miscellaneous"),
        state: raw.ship.state || "active",
        ensureCompendium: raw.ship.ensureCompendium !== false
      }
    : null;

  const sector = raw.sector ? { ...raw.sector } : null;

  const sectorMeta =
    kind === "sector"
      ? {
          ...(raw.sectorMeta ?? {}),
          sectorSlug: raw.sectorMeta?.sectorSlug || slug,
          gmChartLocalPath: raw.sectorMeta?.gmChartLocalPath || "",
          syncVerseAtlas: raw.sectorMeta?.syncVerseAtlas !== false,
          neighborUpdates: Array.isArray(raw.sectorMeta?.neighborUpdates) ? raw.sectorMeta.neighborUpdates : []
        }
      : null;

  const rootFolder =
    raw.rootFolder ||
    (kind === "ship-interior"
      ? `Ship Interiors/${ship?.manufacturer || "Miscellaneous"}/${name}`
      : kind === "sector"
        ? `Generated Systems/${name}`
        : `Generated Systems/${sector?.sectorName || "Uncharted Frontier"}/${name}`);

  const baseUploadSubdir =
    kind === "ship-interior"
      ? `ship-interiors/${ship?.manufacturerSlug || "miscellaneous"}/${slug}`
      : kind === "sector"
        ? `sectors/${slug}`
        : `systems/${slug}`;

  const defaultMapUploadDir = `assets/foundry-mayo-mcp/maps/${baseUploadSubdir}`;
  const defaultPortraitUploadDir = `assets/foundry-mayo-mcp/portraits/${baseUploadSubdir}`;
  const defaultTokenUploadDir = `assets/foundry-mayo-mcp/tokens/${baseUploadSubdir}`;

  // Expand scenes (tier defaults, relative folder, polylines openings, batched lights, audio/music presets)
  const resolvedMusicTracks = new Map(); // musicPreset.name -> { name, path, volume }
  const scenes = (Array.isArray(raw.scenes) ? raw.scenes : []).map((s, idx) => {
    const tierDefaults = s.tier && TIER_SCENE_DEFAULTS[s.tier] ? TIER_SCENE_DEFAULTS[s.tier] : null;
    const isSpaceRole = ["system", "orbit", "sector-chart"].includes(s.role);

    const explicitFolder = expandFolderShorthand(s, rootFolder);
    let folderPath = explicitFolder;
    if (!folderPath) {
      if (s.planet && typeof s.planet === "string" && s.planet.trim() && folderDepth(rootFolder) < MAX_FOLDER_DEPTH) {
        folderPath = `${rootFolder}/${s.planet.trim()}`;
      } else {
        folderPath = rootFolder;
      }
    }

    const globalLight = s.globalLight !== undefined ? s.globalLight : tierDefaults?.globalLight;
    const darkness =
      s.darkness !== undefined
        ? s.darkness
        : globalLight !== false || isSpaceRole
          ? 0
          : 0.45;
    const gridType = s.gridType !== undefined ? s.gridType : tierDefaults?.gridType;
    const gridDistance = s.gridDistance !== undefined ? s.gridDistance : tierDefaults?.gridDistance;
    const gridUnits = s.gridUnits !== undefined ? s.gridUnits : tierDefaults?.gridUnits;
    const tokenVision = s.tokenVision !== undefined ? s.tokenVision : tierDefaults?.tokenVision;
    const fogExploration = s.fogExploration !== undefined ? s.fogExploration : tierDefaults?.fogExploration;

    let sceneDims = s.sceneDims;
    let needsSceneSizeUpdate = s.needsSceneSizeUpdate;
    if (!sceneDims && tierDefaults && tierDefaults.sceneScale > 1) {
      const imgDims = tryReadImageDims(s.localMapPath, repoRoot, skipFiles);
      const bigEnough = imgDims && Math.max(imgDims.width, imgDims.height) >= 512;
      if (bigEnough) {
        const gridSizeVal = Number(s.gridSize ?? 100) || 100;
        if (imgDims.width >= imgDims.height) {
          const width = Math.round((imgDims.width * tierDefaults.sceneScale) / gridSizeVal) * gridSizeVal;
          const height = Math.round((width * imgDims.height) / imgDims.width);
          sceneDims = { width, height };
        } else {
          const height = Math.round((imgDims.height * tierDefaults.sceneScale) / gridSizeVal) * gridSizeVal;
          const width = Math.round((height * imgDims.width) / imgDims.height);
          sceneDims = { width, height };
        }
        if (needsSceneSizeUpdate === undefined) needsSceneSizeUpdate = true;
      } else if (s.autoSceneDims === true) {
        const edge = Math.round((tierDefaults.longEdgePx * tierDefaults.sceneScale) / 100) * 100;
        sceneDims = { width: edge, height: edge };
        if (needsSceneSizeUpdate === undefined) needsSceneSizeUpdate = true;
      }
    }

    // Expand polylines (default type:"wall", closed:false, inline openings[])
    const rawPolylines = Array.isArray(s.polylines) ? s.polylines : [];
    const polylines = [];
    for (let pi = 0; pi < rawPolylines.length; pi++) {
      const pl = rawPolylines[pi];
      if (!pl || typeof pl !== "object") continue;
      polylines.push(...expandPolylineOpenings(pl, pi, s.key || `scene-${idx}`, shorthandErrors));
    }

    // Expand batched lights[].points
    const lights = expandBatchedLights(s.lights);

    // Expand spatial audio presets
    const sounds = (Array.isArray(s.sounds) ? s.sounds : []).map((snd, si) => {
      if (!snd || typeof snd !== "object") return snd;
      if (snd.preset) {
        const p = resolveSpatialAudioPreset(snd.preset);
        if (!p) {
          shorthandErrors.push(`scene "${s.key || `scene-${idx}`}".sounds[${si}]: unknown spatial audio preset "${snd.preset}".`);
          return { ...snd, easing: snd.easing ?? true, repeat: snd.repeat ?? true };
        }
        return {
          ...snd,
          path: snd.path ?? p.path,
          radius: snd.radius ?? p.radius,
          volume: snd.volume ?? p.volume,
          walls: snd.walls ?? p.walls,
          easing: snd.easing ?? p.easing,
          repeat: snd.repeat ?? p.repeat
        };
      }
      return {
        ...snd,
        easing: snd.easing ?? true,
        repeat: snd.repeat ?? true
      };
    });

    // Resolve music preset shorthand (scene + cues)
    let musicTrack = s.musicTrack;
    if (s.music) {
      const m = resolveMusicPreset(s.music);
      if (!m) {
        shorthandErrors.push(`scene "${s.key || `scene-${idx}`}".music: unknown music track preset "${s.music}".`);
      } else {
        resolvedMusicTracks.set(m.name, m);
        if (!musicTrack) musicTrack = m.name;
      }
    }

    // Normalize optional scene.regions[] + auto-derive indoor-shelter polygons on weather maps
    const explicitRegions = (Array.isArray(s.regions) ? s.regions : []).map((r) => {
      if (!r || typeof r !== "object") return r;
      const shapes =
        Array.isArray(r.shapes) && r.shapes.length > 0
          ? r.shapes
          : r.zone && typeof r.zone === "object"
            ? [r.zone]
            : [];
      const preset =
        typeof r.preset === "string"
          ? { type: r.preset }
          : r.preset && typeof r.preset === "object"
            ? { ...r.preset }
            : undefined;
      return {
        ...r,
        shapes,
        ...(preset ? { preset } : {})
      };
    });
    const hasManualShelter = explicitRegions.some((r) => r?.preset?.type === "indoor-shelter");
    const autoShelters =
      !isSpaceRole && !hasManualShelter
        ? deriveAutoIndoorShelters(rawPolylines, s.weather ?? "", s.autoIndoorShelter)
        : [];
    const regions = [...explicitRegions, ...autoShelters];

    // Normalize optional scene.cues[] (resolving cue.music presets into playlist)
    const cues = (Array.isArray(s.cues) ? s.cues : []).map((c, ci) => {
      if (!c || typeof c !== "object") return c;
      let cuePlaylistTrack = c.playlistTrack;
      if (c.music) {
        const cm = resolveMusicPreset(c.music);
        if (!cm) {
          shorthandErrors.push(`scene "${s.key || `scene-${idx}`}".cues[${ci}].music: unknown music track preset "${c.music}".`);
        } else {
          resolvedMusicTracks.set(cm.name, cm);
          if (!cuePlaylistTrack) cuePlaylistTrack = cm.name;
        }
      }
      return {
        ...c,
        ...(cuePlaylistTrack ? { playlistTrack: cuePlaylistTrack } : {})
      };
    });

    const outScene = {
      ...s,
      mode: s.mode || "create",
      planet: s.planet ?? "",
      folderPath,
      uploadDir: toPosixPath(s.uploadDir || defaultMapUploadDir),
      reviewFilename: s.reviewFilename || `${String(idx).padStart(2, "0")}_${s.key || `scene-${idx}`}.md`,
      gridSize: s.gridSize ?? 100,
      ...(gridType !== undefined ? { gridType } : {}),
      ...(gridDistance !== undefined ? { gridDistance } : {}),
      ...(gridUnits !== undefined ? { gridUnits } : {}),
      ...(tokenVision !== undefined ? { tokenVision } : {}),
      ...(fogExploration !== undefined ? { fogExploration } : {}),
      ...(globalLight !== undefined ? { globalLight } : {}),
      darkness,
      ...(sceneDims !== undefined ? { sceneDims } : {}),
      ...(needsSceneSizeUpdate !== undefined ? { needsSceneSizeUpdate } : {}),
      ...(musicTrack !== undefined ? { musicTrack } : {}),
      padding: s.padding ?? 0.25,
      navigation: s.navigation ?? false,
      weather: s.weather ?? "",
      notesDefaultGlobal: s.notesDefaultGlobal ?? false,
      notesJournalName: s.notesJournalName || `${s.name} — Map Notes`,
      notesJournalFolderPath: s.notesJournalFolderPath || folderPath,
      polylines,
      walls: Array.isArray(s.walls) ? s.walls : [],
      lights,
      tokens: Array.isArray(s.tokens)
        ? s.tokens.map((t, tokIdx) => {
            if (!isSpaceRole || !t || typeof t !== "object") return t;
            if (isFiniteNum(t.rotation)) return t;
            return {
              ...t,
              rotation: computeStaggeredShipRotation(tokIdx, `${s.key || s.name}:${t.name || t.actorKey || tokIdx}`)
            };
          })
        : [],
      notes: Array.isArray(s.notes) ? s.notes : [],
      sounds,
      regions,
      cues,
      ...(s.spaceVision && typeof s.spaceVision === "object" ? { spaceVision: { ...s.spaceVision } } : {}),
      ...(s.mawPortal ? { mawPortal: { ...s.mawPortal } } : {}),
      ...(s.initial === false
        ? { initial: false }
        : s.initial && typeof s.initial === "object"
          ? {
              initial: {
                coordMode: "normalized",
                ...s.initial
              }
            }
          : !isSpaceRole && s.startArea && isFiniteNum(s.startArea.x) && isFiniteNum(s.startArea.y)
            ? {
                initial: {
                  x: s.startArea.x,
                  y: s.startArea.y,
                  scale: DEFAULT_INITIAL_SCALE_BY_TIER[s.tier] ?? 0.7,
                  coordMode: "normalized"
                }
              }
            : {}),
      ...(s.arrivalBanner === false
        ? { arrivalBanner: false }
        : typeof s.arrivalBanner === "string"
          ? {
              arrivalBanner: {
                title: s.name || s.key,
                subtitle: s.arrivalBanner.trim(),
                threat: ROLE_BANNER_THREAT[s.role] ?? "",
                color: "#38bdf8"
              }
            }
          : s.arrivalBanner && typeof s.arrivalBanner === "object"
            ? {
                arrivalBanner: {
                  title: s.name || s.key,
                  threat: ROLE_BANNER_THREAT[s.role] ?? "",
                  color: "#38bdf8",
                  ...s.arrivalBanner
                }
              }
            : s.name
              ? {
                  arrivalBanner: {
                    title: s.name,
                    subtitle:
                      s.role === "system"
                        ? String(raw.starClass ?? "").trim()
                        : s.planet
                          ? `${name || slug} System`
                          : String(name || "").trim(),
                    threat: ROLE_BANNER_THREAT[s.role] ?? "",
                    color: "#38bdf8"
                  }
                }
              : {}),
      updates: s.updates && typeof s.updates === "object" ? s.updates : {}
    };
    return outScene;
  });

  // Expand actors (including missing-UUID import resolution + raw.importActors)
  const actors = [];
  const seenActorKeys = new Set();
  for (const a of Array.isArray(raw.actors) ? raw.actors : []) {
    const folderPath = expandFolderShorthand(a, rootFolder) || rootFolder;
    let uuid = a.uuid;
    let resolvedName = a.name;
    if (a.mode === "import" && !uuid && a.name) {
      const r = resolveCompendiumByName(compIndex, a.name, { packHint: a.pack, docType: "Actor" });
      if (r.ok) {
        uuid = r.entry.uuid;
        resolvedName = a.name || r.entry.name;
      } else if (r.noIndex) {
        shorthandErrors.push(`actor "${a.key || a.name}": compendium-index.json not available to resolve name "${a.name}".`);
      } else if (r.ambiguous) {
        shorthandErrors.push(`actor "${a.key || a.name}": ambiguous name "${a.name}" (${r.ambiguous.map((m) => m.uuid).join(", ")}); specify pack or uuid.`);
      } else if (r.notFound) {
        shorthandErrors.push(`actor "${a.key || a.name}": not found in cached compendium index.`);
      }
    }
    const norm = {
      ...a,
      name: resolvedName,
      ...(uuid !== undefined ? { uuid } : {}),
      type: a.type || "npc",
      folderPath,
      reuseExistingInWorld: a.reuseExistingInWorld !== false,
      uploadPortraitDir: toPosixPath(a.uploadPortraitDir || defaultPortraitUploadDir),
      uploadTokenDir: toPosixPath(a.uploadTokenDir || defaultTokenUploadDir),
      compendiumItemUuids: Array.isArray(a.compendiumItemUuids) ? a.compendiumItemUuids : [],
      actions: Array.isArray(a.actions) ? a.actions : [],
      items: Array.isArray(a.items) ? a.items : []
    };
    if (norm.key) seenActorKeys.add(norm.key);
    actors.push(norm);
  }

  for (const entry of Array.isArray(raw.importActors) ? raw.importActors : []) {
    const obj = typeof entry === "string" ? { name: entry } : entry;
    if (!obj?.name) continue;
    const key = obj.key || slugify(obj.name);
    if (seenActorKeys.has(key)) continue;
    const folderPath = expandFolderShorthand(obj, rootFolder) || rootFolder;
    const r = resolveCompendiumByName(compIndex, obj.name, { packHint: obj.pack, docType: "Actor" });
    if (!r.ok) {
      if (r.noIndex) shorthandErrors.push(`importActors "${obj.name}": compendium-index.json not available.`);
      else if (r.ambiguous) shorthandErrors.push(`importActors "${obj.name}": ambiguous match (${r.ambiguous.map((m) => m.uuid).join(", ")}); add pack hint.`);
      else shorthandErrors.push(`importActors "${obj.name}": not found in cached compendium index.`);
      continue;
    }
    seenActorKeys.add(key);
    actors.push({
      key,
      name: r.entry.name,
      mode: "import",
      category: obj.category ?? 1,
      uuid: r.entry.uuid,
      folderPath,
      type: obj.type || "npc",
      reuseExistingInWorld: obj.reuseExistingInWorld !== false,
      uploadPortraitDir: toPosixPath(obj.uploadPortraitDir || defaultPortraitUploadDir),
      uploadTokenDir: toPosixPath(obj.uploadTokenDir || defaultTokenUploadDir),
      compendiumItemUuids: [],
      actions: [],
      items: []
    });
  }

  // Expand loot (including missing-UUID existing resolution + raw.existingLoot)
  const loot = [];
  const seenLootKeys = new Set();
  for (const item of Array.isArray(raw.loot) ? raw.loot : []) {
    let uuid = item.uuid;
    if (item.mode === "existing" && !uuid && item.name) {
      const r = resolveCompendiumByName(compIndex, item.name, { packHint: item.pack, docType: "Item" });
      if (r.ok) {
        uuid = r.entry.uuid;
      } else if (r.noIndex) {
        shorthandErrors.push(`loot "${item.key || item.name}": compendium-index.json not available to resolve name "${item.name}".`);
      } else if (r.ambiguous) {
        shorthandErrors.push(`loot "${item.key || item.name}": ambiguous name "${item.name}" (${r.ambiguous.map((m) => m.uuid).join(", ")}); specify pack or uuid.`);
      } else if (r.notFound) {
        shorthandErrors.push(`loot "${item.key || item.name}": not found in cached compendium index.`);
      }
    }
    const norm = {
      ...item,
      ...(uuid !== undefined ? { uuid } : {}),
      packId: item.packId || "world.darkmatter-generated-loot",
      overwrite: item.overwrite !== false
    };
    if (norm.key) seenLootKeys.add(norm.key);
    loot.push(norm);
  }

  for (const entry of Array.isArray(raw.existingLoot) ? raw.existingLoot : []) {
    const obj = typeof entry === "string" ? { name: entry } : entry;
    if (!obj?.name) continue;
    const key = obj.key || slugify(obj.name);
    if (seenLootKeys.has(key)) continue;
    const r = resolveCompendiumByName(compIndex, obj.name, { packHint: obj.pack, docType: "Item" });
    if (!r.ok) {
      if (r.noIndex) shorthandErrors.push(`existingLoot "${obj.name}": compendium-index.json not available.`);
      else if (r.ambiguous) shorthandErrors.push(`existingLoot "${obj.name}": ambiguous match (${r.ambiguous.map((m) => m.uuid).join(", ")}); add pack hint.`);
      else shorthandErrors.push(`existingLoot "${obj.name}": not found in cached compendium index.`);
      continue;
    }
    seenLootKeys.add(key);
    loot.push({
      key,
      name: r.entry.name,
      mode: "existing",
      uuid: r.entry.uuid,
      packId: r.entry.packId || "world.darkmatter-generated-loot",
      overwrite: false
    });
  }

  const journals = (Array.isArray(raw.journals) ? raw.journals : []).map((j) => ({
    ...j,
    folderPath: expandFolderShorthand(j, rootFolder) || rootFolder,
    gmOnly: j.gmOnly !== false,
    pages: Array.isArray(j.pages) ? j.pages : []
  }));

  const rollTables = (Array.isArray(raw.rollTables) ? raw.rollTables : []).map((rt) => ({
    ...rt,
    folderPath: expandFolderShorthand(rt, rootFolder) || rootFolder,
    gmOnly: rt.gmOnly !== false,
    results: Array.isArray(rt.results) ? rt.results : []
  }));

  // Auto-synthesize or top-up playlist from scene.music presets
  let playlist = null;
  if (raw.playlist) {
    const existingSounds = Array.isArray(raw.playlist.sounds) ? [...raw.playlist.sounds] : [];
    if (raw.playlist.strict !== true && resolvedMusicTracks.size > 0) {
      const existingNames = new Set(existingSounds.map((s) => s?.name).filter(Boolean));
      for (const track of resolvedMusicTracks.values()) {
        if (!existingNames.has(track.name)) {
          existingSounds.push({
            name: track.name,
            path: track.path,
            volume: track.volume,
            repeat: true,
            fade: raw.playlist.fade ?? 1500
          });
          existingNames.add(track.name);
        }
      }
    }
    playlist = {
      ...raw.playlist,
      folderPath: expandFolderShorthand(raw.playlist, rootFolder) || rootFolder,
      fade: raw.playlist.fade ?? 1500,
      sounds: existingSounds
    };
  } else if (resolvedMusicTracks.size > 0) {
    playlist = {
      name: `${name || slug} — Soundtrack`,
      folderPath: rootFolder,
      fade: 1500,
      sounds: [...resolvedMusicTracks.values()].map((t) => ({
        name: t.name,
        path: t.path,
        volume: t.volume,
        repeat: true,
        fade: 1500
      }))
    };
  }

  // Default links[].toZone from toScene.startArea when omitted
  const sceneByKey = new Map(scenes.map((s) => [s.key, s]));
  const links = (Array.isArray(raw.links) ? raw.links : []).map((l) => {
    let toZone = l.toZone;
    if (!toZone && l.toSceneKey && sceneByKey.has(l.toSceneKey)) {
      const dest = sceneByKey.get(l.toSceneKey);
      if (dest?.startArea && isFiniteNum(dest.startArea.x) && isFiniteNum(dest.startArea.y)) {
        const isSpace = ["system", "orbit", "sector-chart"].includes(dest.role) || String(dest.tier || "").startsWith("SPACE-");
        toZone = {
          type: "rectangle",
          coordMode: "normalized",
          x: dest.startArea.x,
          y: dest.startArea.y,
          width: isSpace ? 0.12 : 0.14,
          height: isSpace ? 0.18 : 0.12
        };
      }
    }
    return {
      ...l,
      ...(toZone !== undefined ? { toZone } : {}),
      transitMode: l.transitMode || "standard",
      bidirectional: l.bidirectional !== false,
      choice: l.choice !== false,
      color: l.color || "#38bdf8",
      visibility: l.visibility ?? 1
    };
  });

  // Auto-synthesize folders[] when omitted or empty (preserving explicit folders[] untouched)
  let folders = Array.isArray(raw.folders) ? raw.folders : [];
  if (folders.length === 0) {
    const folderTypes = new Map();
    const recordFolderType = (fp, docType) => {
      if (!fp || folderDepth(fp) === 0 || folderDepth(fp) > MAX_FOLDER_DEPTH) return;
      if (!folderTypes.has(fp)) folderTypes.set(fp, new Set());
      folderTypes.get(fp).add(docType);
    };
    for (const s of scenes) {
      recordFolderType(s.folderPath, "Scene");
      if (s.notesJournalFolderPath) recordFolderType(s.notesJournalFolderPath, "JournalEntry");
    }
    for (const a of actors) recordFolderType(a.folderPath, "Actor");
    for (const j of journals) recordFolderType(j.folderPath, "JournalEntry");
    for (const rt of rollTables) recordFolderType(rt.folderPath, "RollTable");

    const colorMap = raw.folderColors && typeof raw.folderColors === "object" ? raw.folderColors : {};
    folders = [...folderTypes.entries()]
      .sort(([pa], [pb]) => folderDepth(pa) - folderDepth(pb) || pa.localeCompare(pb))
      .map(([fp, typeSet]) => {
        const leaf = fp.split("/").filter(Boolean).pop() || fp;
        const color = colorMap[fp] ?? colorMap[leaf] ?? "#0e7490";
        return { path: fp, color, types: [...typeSet] };
      });
  }

  let outSpec = {
    ...raw,
    schemaVersion: raw.schemaVersion ?? 1,
    kind,
    name,
    slug,
    batch,
    source,
    preset: raw.preset ?? "Standard",
    partyLevel: raw.partyLevel ?? 3,
    starClass: raw.starClass ?? "",
    rootFolder,
    sector,
    sectorMeta,
    ship,
    folders,
    loot,
    actors,
    scenes,
    links,
    journals,
    playlist,
    rollTables
  };

  if (scenes.some((s) => s.autoFillLights === true && s.globalLight === false)) {
    outSpec = fillDarkPockets(outSpec, { repoRoot, skipFiles }).spec;
  }

  if (shorthandErrors.length > 0) {
    Object.defineProperty(outSpec, "_shorthandErrors", {
      value: shorthandErrors,
      enumerable: false,
      configurable: true
    });
  }

  return outSpec;
}

/**
 * Validates a blueprint and returns { ok, errors, warnings, stats, normalized }.
 */
export function validateBlueprint(rawSpec, options = {}) {
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : findRepoRoot();
  const skipFiles = Boolean(options.skipFiles);
  const allowCustomAudio = Boolean(options.allowCustomAudio);
  const strict = Boolean(options.strict);

  const errors = [];
  const warnings = [];
  const spec = normalizeBlueprint(rawSpec, { repoRoot, skipFiles });
  if (Array.isArray(spec._shorthandErrors) && spec._shorthandErrors.length > 0) {
    errors.push(...spec._shorthandErrors);
  }

  // 1. Top-level checks
  if (spec.schemaVersion !== 1) {
    errors.push(`schemaVersion must be 1 (got ${JSON.stringify(spec.schemaVersion)}).`);
  }
  if (!VALID_KINDS.has(spec.kind)) {
    errors.push(`kind must be "star-system", "ship-interior", or "sector" (got ${JSON.stringify(spec.kind)}).`);
  }
  if (!spec.name || typeof spec.name !== "string" || !spec.name.trim()) {
    errors.push(`name is required and must be a non-empty string.`);
  }
  if (!spec.slug || !KEBAB_REGEX.test(spec.slug)) {
    errors.push(`slug "${spec.slug}" must be lowercase kebab-case (a-z, 0-9, hyphens).`);
  }
  if (spec.scenes.length === 0) {
    errors.push(`scenes must contain at least 1 scene.`);
  }
  if (!spec.plotSpine?.summary && !(spec.plotSpine?.bullets?.length > 0)) {
    warnings.push(`plotSpine is empty; Gate 2 README.md will omit the system/ship narrative spine.`);
  }

  // 2. Duplicate key detection per namespace
  const checkUniqueKeys = (arr, label) => {
    const seen = new Set();
    for (const [i, item] of arr.entries()) {
      if (!item?.key || typeof item.key !== "string") {
        errors.push(`${label}[${i}]: missing required string "key".`);
      } else if (seen.has(item.key)) {
        errors.push(`${label}: duplicate key "${item.key}".`);
      } else {
        seen.add(item.key);
      }
    }
    return seen;
  };

  const sceneKeys = checkUniqueKeys(spec.scenes, "scenes");
  const actorKeys = checkUniqueKeys(spec.actors, "actors");
  const lootKeys = checkUniqueKeys(spec.loot, "loot");
  checkUniqueKeys(spec.journals, "journals");
  checkUniqueKeys(spec.rollTables, "rollTables");

  const refRegistry = collectSpecRefRegistry(spec);

  // 3. Option A folder depth cap (<= 4 levels)
  const checkFolder = (folderPath, label) => {
    if (!folderPath) return;
    const depth = folderDepth(folderPath);
    if (depth > MAX_FOLDER_DEPTH) {
      errors.push(
        `${label}: folder path "${folderPath}" has depth ${depth}, exceeding Foundry's max depth of ${MAX_FOLDER_DEPTH}.`
      );
    }
  };

  checkFolder(spec.rootFolder, "rootFolder");
  for (const [i, f] of spec.folders.entries()) {
    checkFolder(f?.path, `folders[${i}].path`);
    for (const t of f?.types ?? []) {
      if (!VALID_FOLDER_TYPES.has(t)) {
        errors.push(`folders[${i}].types: unsupported folder type "${t}" (Playlist folders are auto-created by playlists.manage).`);
      }
    }
  }
  for (const s of spec.scenes) {
    checkFolder(s.folderPath, `scene "${s.key}".folderPath`);
    checkFolder(s.notesJournalFolderPath, `scene "${s.key}".notesJournalFolderPath`);
  }
  for (const a of spec.actors) {
    checkFolder(a.folderPath, `actor "${a.key}".folderPath`);
    if (a.archive?.folderPath) checkFolder(a.archive.folderPath, `actor "${a.key}".archive.folderPath`);
  }
  for (const item of spec.loot) {
    if (item.folderPath) checkFolder(item.folderPath, `loot "${item.key}".folderPath`);
  }
  for (const j of spec.journals) checkFolder(j.folderPath, `journal "${j.key}".folderPath`);
  for (const rt of spec.rollTables) checkFolder(rt.folderPath, `rollTable "${rt.key}".folderPath`);
  if (spec.playlist) checkFolder(spec.playlist.folderPath, `playlist.folderPath`);

  // Helper: validate inline @REF[...] tokens (and reject unsupported forward-phase refs)
  const checkInlineRefs = (text, label, allowedKinds = null) => {
    for (const ref of extractRefs(text)) {
      if (!REF_KINDS.includes(ref.kind)) {
        errors.push(`${label}: unknown @REF kind "${ref.kind}" in "${ref.raw}". Valid: ${REF_KINDS.join(", ")}.`);
      } else if (!refRegistry[ref.kind].has(ref.key)) {
        errors.push(`${label}: dangling reference "${ref.raw}" (no ${ref.kind} with key "${ref.key}").`);
      } else if (allowedKinds && !allowedKinds.has(ref.kind)) {
        errors.push(
          `${label}: forward-phase reference "${ref.raw}" is not supported here during compilation (allowed kinds: ${[...allowedKinds].join(", ")}).`
        );
      }
    }
  };

  // Helper: validate "$kind.key" tokens
  const checkDollarRef = (val, label) => {
    const parsed = extractDollarRef(val);
    if (!parsed) return;
    if (!REF_KINDS.includes(parsed.kind)) {
      errors.push(`${label}: unknown $ref kind "${parsed.kind}" in "${val}".`);
    } else if (!refRegistry[parsed.kind].has(parsed.key)) {
      errors.push(`${label}: dangling $ref "${val}" (no ${parsed.kind} with key "${parsed.key}").`);
    }
  };

  // Helper: local file existence & image dimensions
  const imageDimsCache = new Map();
  const checkImageFile = (relPath, label) => {
    if (skipFiles || !relPath) return null;
    const abs = path.isAbsolute(relPath) ? relPath : path.join(repoRoot, relPath);
    if (!fs.existsSync(abs)) {
      errors.push(`${label}: file not found "${toPosixPath(relPath)}".`);
      return null;
    }
    if (imageDimsCache.has(abs)) return imageDimsCache.get(abs);
    const buf = fs.readFileSync(abs);
    const dims = getImageDimensions(buf);
    if (!dims) {
      errors.push(`${label}: unreadable/unsupported image file "${toPosixPath(relPath)}".`);
      return null;
    }
    imageDimsCache.set(abs, dims);
    return dims;
  };

  // 4. Load audio catalogs & optional offline compendium index
  const catalogs = loadAudioCatalogs(repoRoot);
  warnings.push(...catalogs.warnings);
  const compIndex = !skipFiles ? loadCompendiumIndex(repoRoot) : { exists: false, byUuid: new Map(), indexedPacks: new Set() };
  const checkCompendiumUuid = (uuid, label) => {
    if (!compIndex.exists || !uuid) return;
    const m = COMPENDIUM_UUID_RE.exec(String(uuid));
    if (!m) return;
    const packId = m[1];
    if (compIndex.indexedPacks.has(packId) && !compIndex.byUuid.has(uuid)) {
      errors.push(
        `${label}: UUID "${uuid}" not found in cached pack "${packId}" (fix typo or run: node mcp-server/scripts/query-compendium.mjs refresh).`
      );
    }
  };
  const playlistTrackNames = new Set(
    (spec.playlist?.sounds ?? []).map((s) => s?.name).filter(Boolean)
  );

  // 5. Ship exterior / Sector GM chart check
  if (spec.ship?.exteriorTokenPath) {
    checkImageFile(spec.ship.exteriorTokenPath, "ship.exteriorTokenPath");
  }
  if (spec.ship?.compendiumActorUuid) {
    checkCompendiumUuid(spec.ship.compendiumActorUuid, "ship.compendiumActorUuid");
  }
  if (spec.kind === "sector") {
    if (spec.sectorMeta?.gmChartLocalPath) {
      checkImageFile(spec.sectorMeta.gmChartLocalPath, "sectorMeta.gmChartLocalPath");
    }
    if (!skipFiles) {
      const secJsonPath = path.join(repoRoot, "campaign-notes", "sectors", spec.sectorMeta.sectorSlug, "sector.json");
      if (!fs.existsSync(secJsonPath)) {
        errors.push(`sectorMeta.sectorSlug "${spec.sectorMeta.sectorSlug}": sector.json not found at ${toPosixPath(secJsonPath)}.`);
      }
    }
  }

  // 6. Loot validation (only scene & prior loot refs are available during loot phase)
  const LOOT_ALLOWED_REFS = new Set(["scene", "loot"]);
  for (const item of spec.loot) {
    if (!item.name) errors.push(`loot "${item.key}": name is required.`);
    if (!VALID_LOOT_MODES.has(item.mode)) {
      errors.push(`loot "${item.key}": mode must be "existing" or "upsert" (got "${item.mode}").`);
    }
    if (item.mode === "existing" && !item.uuid) {
      errors.push(`loot "${item.key}": mode "existing" requires "uuid".`);
    } else if (item.mode === "existing" && item.uuid) {
      checkCompendiumUuid(item.uuid, `loot "${item.key}".uuid`);
    }
    if (item.description) checkInlineRefs(item.description, `loot "${item.key}".description`, LOOT_ALLOWED_REFS);
    if (item.action?.description) {
      checkInlineRefs(item.action.description, `loot "${item.key}".action.description`, LOOT_ALLOWED_REFS);
    }
  }

  // 7. Actors validation
  const ACTOR_BIO_ALLOWED_REFS = new Set(["scene", "loot", "actor"]);
  const ACTOR_ACTION_ALLOWED_REFS = new Set(["scene", "loot", "actor"]);
  for (const actor of spec.actors) {
    if (!actor.name) errors.push(`actor "${actor.key}": name is required.`);
    if (!VALID_ACTOR_MODES.has(actor.mode)) {
      errors.push(`actor "${actor.key}": mode must be "import" or "custom" (got "${actor.mode}").`);
    }
    if (actor.mode === "import" && !actor.uuid) {
      errors.push(`actor "${actor.key}": mode "import" requires "uuid".`);
    } else if (actor.mode === "import" && actor.uuid) {
      checkCompendiumUuid(actor.uuid, `actor "${actor.key}".uuid`);
    }
    if (actor.mode === "custom") {
      if (actor.portraitLocalPath) {
        checkImageFile(actor.portraitLocalPath, `actor "${actor.key}".portraitLocalPath`);
      }
      if (actor.tokenLocalPath) {
        checkImageFile(actor.tokenLocalPath, `actor "${actor.key}".tokenLocalPath`);
      }
      if ((actor.type || "npc") === "npc") {
        const bio = String(actor.shorthand?.biography ?? "").trim();
        if (!bio) {
          warnings.push(`actor "${actor.key}": custom NPC is missing shorthand.biography.`);
        }
        if (actor.actions.length === 0 && actor.items.length === 0) {
          warnings.push(`actor "${actor.key}": custom NPC has 0 actions and 0 items.`);
        }
      }
    }
    for (const [i, u] of actor.compendiumItemUuids.entries()) {
      if (extractDollarRef(u)) {
        checkDollarRef(u, `actor "${actor.key}".compendiumItemUuids[${i}]`);
      } else {
        checkCompendiumUuid(u, `actor "${actor.key}".compendiumItemUuids[${i}]`);
      }
    }
    if (actor.shorthand?.biography) {
      checkInlineRefs(actor.shorthand.biography, `actor "${actor.key}".shorthand.biography`, ACTOR_BIO_ALLOWED_REFS);
    }
    for (const [i, act] of actor.actions.entries()) {
      if (act?.description) {
        checkInlineRefs(act.description, `actor "${actor.key}".actions[${i}].description`, ACTOR_ACTION_ALLOWED_REFS);
      }
    }
  }

  // 8. Playlist validation
  if (spec.playlist) {
    if (!spec.playlist.name) errors.push(`playlist.name is required.`);
    for (const [i, tr] of spec.playlist.sounds.entries()) {
      if (!tr?.path) {
        errors.push(`playlist.sounds[${i}]: path is required.`);
        continue;
      }
      if (!allowCustomAudio && !tr.customPath && catalogs.musicPaths.size > 0 && !catalogs.musicPaths.has(tr.path)) {
        errors.push(
          `playlist.sounds[${i}]: music path "${tr.path}" not found in music-playlist-catalog.md (set customPath: true to override).`
        );
      }
      if (isFiniteNum(tr.volume) && (tr.volume < 0.05 || tr.volume > 0.22)) {
        warnings.push(
          `playlist.sounds[${i}] ("${tr.name || tr.path}"): volume ${tr.volume} outside recommended range 0.12–0.18.`
        );
      }
    }
  }

  // 9. Scenes validation
  let totalWalls = 0;
  let totalLights = 0;
  let totalTokens = 0;
  let totalNotes = 0;
  let totalSounds = 0;

  for (const scene of spec.scenes) {
    const slabel = `scene "${scene.key}"`;
    if (!scene.name) errors.push(`${slabel}: name is required.`);
    if (!VALID_SCENE_MODES.has(scene.mode)) {
      errors.push(`${slabel}: mode must be "create" or "import" (got "${scene.mode}").`);
    }
    if (scene.role && !VALID_ROLES.has(scene.role)) {
      errors.push(`${slabel}: invalid role "${scene.role}". Valid: ${[...VALID_ROLES].join(", ")}.`);
    }
    if (scene.tier && !VALID_TIERS.has(scene.tier)) {
      errors.push(`${slabel}: invalid tier "${scene.tier}". Valid: ${[...VALID_TIERS].join(", ")}.`);
    }
    if (!WEATHER_EFFECTS.includes(scene.weather ?? "")) {
      errors.push(`${slabel}: invalid weather "${scene.weather}". Valid: ${WEATHER_EFFECTS.map((w) => w || '""').join(", ")}.`);
    }

    const isImportedScene = scene.mode === "import";
    if (isImportedScene) {
      if (!scene.compendiumUuid) {
        errors.push(`${slabel}: mode "import" requires "compendiumUuid".`);
      } else {
        checkCompendiumUuid(scene.compendiumUuid, `${slabel}.compendiumUuid`);
      }
    }
    const imgDims = scene.localMapPath ? checkImageFile(scene.localMapPath, `${slabel}.localMapPath`) : null;
    if (!isImportedScene && !scene.localMapPath) {
      errors.push(`${slabel}: localMapPath is required.`);
    }

    // Start area coords
    if (scene.startArea) {
      checkNormCoord(scene.startArea.x, `${slabel}.startArea.x`, errors);
      checkNormCoord(scene.startArea.y, `${slabel}.startArea.y`, errors);
    }
    if (scene.initial && typeof scene.initial === "object") {
      const iMode = scene.initial.coordMode ?? "normalized";
      if (iMode === "normalized") {
        if (scene.initial.x !== undefined) checkNormCoord(scene.initial.x, `${slabel}.initial.x`, errors);
        if (scene.initial.y !== undefined) checkNormCoord(scene.initial.y, `${slabel}.initial.y`, errors);
      }
      if (
        scene.initial.scale !== undefined &&
        (!isFiniteNum(scene.initial.scale) || scene.initial.scale < 0.15 || scene.initial.scale > 3)
      ) {
        errors.push(`${slabel}.initial.scale: expected number in [0.15, 3], got ${scene.initial.scale}.`);
      }
    }
    if (scene.arrivalBanner && typeof scene.arrivalBanner === "object") {
      if (
        scene.arrivalBanner.durationMs !== undefined &&
        (!isFiniteNum(scene.arrivalBanner.durationMs) ||
          scene.arrivalBanner.durationMs < 1200 ||
          scene.arrivalBanner.durationMs > 15000)
      ) {
        errors.push(`${slabel}.arrivalBanner.durationMs: expected number in [1200, 15000].`);
      }
    }

    // Maw Portal marker coords (optional)
    if (scene.mawPortal) {
      checkNormCoord(scene.mawPortal.x, `${slabel}.mawPortal.x`, errors);
      checkNormCoord(scene.mawPortal.y, `${slabel}.mawPortal.y`, errors);
    }

    // Polylines & walls
    for (const [i, pl] of scene.polylines.entries()) {
      const wType = pl.type ?? "wall";
      if (!WALL_TYPES.includes(wType)) {
        errors.push(`${slabel}.polylines[${i}]: invalid wall preset "${wType}". Valid: ${WALL_TYPES.join(", ")}.`);
      }
      if (!Array.isArray(pl.points) || pl.points.length < 2) {
        errors.push(`${slabel}.polylines[${i}]: requires at least 2 [x, y] points.`);
        continue;
      }
      if ((pl.coordMode ?? "normalized") === "normalized") {
        pl.points.forEach((pt, pi) => {
          checkNormCoord(pt?.[0], `${slabel}.polylines[${i}].points[${pi}][0]`, errors);
          checkNormCoord(pt?.[1], `${slabel}.polylines[${i}].points[${pi}][1]`, errors);
        });
      }
    }
    for (const [i, w] of scene.walls.entries()) {
      if ((w.coordMode ?? "normalized") === "normalized") {
        if (w.x1 !== undefined) checkNormCoord(w.x1, `${slabel}.walls[${i}].x1`, errors);
        if (w.y1 !== undefined) checkNormCoord(w.y1, `${slabel}.walls[${i}].y1`, errors);
        if (w.x2 !== undefined) checkNormCoord(w.x2, `${slabel}.walls[${i}].x2`, errors);
        if (w.y2 !== undefined) checkNormCoord(w.y2, `${slabel}.walls[${i}].y2`, errors);
      }
    }
    totalWalls += countWallSegments(scene);

    // Lights
    const normLights = [];
    const sceneW = scene.sceneDims?.width ?? imgDims?.width ?? 3200;
    const sceneH = scene.sceneDims?.height ?? imgDims?.height ?? sceneW;
    const gridDist = scene.gridDistance || 5;
    const gridSize = scene.gridSize || 100;

    for (const [i, l] of scene.lights.entries()) {
      if (l.preset !== undefined && !LIGHT_PRESETS.includes(l.preset)) {
        errors.push(`${slabel}.lights[${i}]: invalid light preset "${l.preset}". Valid: ${LIGHT_PRESETS.join(", ")}.`);
      }
      const mode = l.coordMode ?? "normalized";
      if (mode === "normalized") {
        checkNormCoord(l.x, `${slabel}.lights[${i}].x`, errors);
        checkNormCoord(l.y, `${slabel}.lights[${i}].y`, errors);
      }
      const base = l.preset && LIGHT_PRESET_SPECS[l.preset] ? LIGHT_PRESET_SPECS[l.preset] : { dim: 28, bright: 14 };
      const dimFt = isFiniteNum(l.dim) ? l.dim : base.dim;
      const dimNormX = mode === "normalized" ? (dimFt / gridDist) * gridSize / sceneW : 0;
      const dimNormY = mode === "normalized" ? (dimFt / gridDist) * gridSize / sceneH : 0;
      if (isFiniteNum(l.alpha)) {
        const maxAlpha = scene.globalLight === true ? 0.2 : 0.3;
        if (l.alpha > maxAlpha) {
          warnings.push(
            `${slabel}.lights[${i}]: alpha ${l.alpha} may wash out map artwork (recommended <= ${maxAlpha}${scene.globalLight === true ? " on globalLight: true outdoor scenes" : ""}).`
          );
        }
      }
      if (mode === "normalized" && isFiniteNum(l.x) && isFiniteNum(l.y)) {
        normLights.push({ x: l.x, y: l.y, dimNormX, dimNormY });
      }
    }
    totalLights += scene.lights.length;

    // Lighting/environment sanity warnings
    if (
      scene.globalLight === false &&
      scene.darkness === 0 &&
      ["surface", "interior", "ship-deck", "station"].includes(scene.role)
    ) {
      warnings.push(
        `${slabel}: globalLight is false while darkness is 0 on tactical ${scene.role} map (consider darkness 0.70–0.90 or globalLight: true).`
      );
    }
    if (scene.globalLight === true && isFiniteNum(scene.darkness) && scene.darkness >= 0.7) {
      warnings.push(
        `${slabel}: globalLight is true while darkness is ${scene.darkness} (>= 0.70); consider globalLight: false or lowering darkness.`
      );
    }

    // Tokens
    const normTokens = [];
    for (const [i, t] of scene.tokens.entries()) {
      if (t.actorKey) {
        if (!actorKeys.has(t.actorKey)) {
          errors.push(`${slabel}.tokens[${i}]: unknown actorKey "${t.actorKey}".`);
        }
      } else if (!t.actorId && !t.actorName) {
        errors.push(`${slabel}.tokens[${i}]: requires actorKey, actorId, or actorName.`);
      }
      const mode = t.coordMode ?? "normalized";
      if (mode === "normalized") {
        checkNormCoord(t.x, `${slabel}.tokens[${i}].x`, errors);
        checkNormCoord(t.y, `${slabel}.tokens[${i}].y`, errors);
        if (isFiniteNum(t.x) && isFiniteNum(t.y)) {
          normTokens.push({
            idx: i,
            name: t.name || t.actorKey || t.actorName || `token[${i}]`,
            x: t.x,
            y: t.y,
            hidden: Boolean(t.hidden),
            allowOverlap: Boolean(t.allowOverlap),
            allowWallOverlap: Boolean(t.allowWallOverlap)
          });
        }
      }
    }
    totalTokens += scene.tokens.length;

    // Pairwise stacked-token check (< 0.03) with actionable suggested nudge
    for (let i = 0; i < normTokens.length; i++) {
      for (let j = i + 1; j < normTokens.length; j++) {
        const a = normTokens[i];
        const b = normTokens[j];
        if (a.allowOverlap || b.allowOverlap) continue;
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (dist < MIN_TOKEN_SPACING) {
          let ux = 1;
          let uy = 0;
          if (dist > 1e-6) {
            ux = (b.x - a.x) / dist;
            uy = (b.y - a.y) / dist;
          }
          const sx = round3(clampNorm(a.x + ux * 0.035));
          const sy = round3(clampNorm(a.y + uy * 0.035));
          errors.push(
            `${slabel}: stacked tokens "${a.name}" (${a.x}, ${a.y}) and "${b.name}" (${b.x}, ${b.y}) are only ${dist.toFixed(3)} apart (< ${MIN_TOKEN_SPACING}). Set allowOverlap: true if intentional. Suggested: (${sx}, ${sy}).`
          );
        }
      }
    }

    // Token-on-wall collision check (< 0.008) with actionable suggested nudge
    const wallSegments = collectNormalizedWallSegments(scene);
    if (wallSegments.length > 0 && normTokens.length > 0) {
      for (const tok of normTokens) {
        if (tok.allowWallOverlap) continue;
        let minDist = Infinity;
        let nearestLabel = "";
        let nearestSeg = null;
        let nearestPt = null;
        for (const seg of wallSegments) {
          const proj = closestPointOnSegmentClamped(tok.x, tok.y, seg.x1, seg.y1, seg.x2, seg.y2);
          if (proj.dist < minDist) {
            minDist = proj.dist;
            nearestLabel = seg.label;
            nearestSeg = seg;
            nearestPt = proj;
          }
        }
        if (minDist < MIN_TOKEN_WALL_CLEARANCE && nearestSeg && nearestPt) {
          let ux = tok.x - nearestPt.cx;
          let uy = tok.y - nearestPt.cy;
          const uLen = Math.hypot(ux, uy);
          if (uLen > 1e-6) {
            ux /= uLen;
            uy /= uLen;
          } else {
            const sdx = nearestSeg.x2 - nearestSeg.x1;
            const sdy = nearestSeg.y2 - nearestSeg.y1;
            const sLen = Math.hypot(sdx, sdy) || 1;
            ux = -sdy / sLen;
            uy = sdx / sLen;
          }
          const sx = round3(clampNorm(nearestPt.cx + ux * 0.015));
          const sy = round3(clampNorm(nearestPt.cy + uy * 0.015));
          warnings.push(
            `${slabel}: token "${tok.name}" (${tok.x}, ${tok.y}) is very close to/inside wall ${nearestLabel} (dist ${minDist.toFixed(4)} < ${MIN_TOKEN_WALL_CLEARANCE}). Set allowWallOverlap: true if intentional. Suggested: (${sx}, ${sy}).`
          );
        }
      }
    }

    // Notes
    let hasStartNote = false;
    const startNotes = [];
    const poiNotes = [];
    for (const [i, n] of scene.notes.entries()) {
      if (n.preset !== undefined && !NOTE_PRESETS.includes(n.preset)) {
        errors.push(`${slabel}.notes[${i}]: invalid note preset "${n.preset}". Valid: ${NOTE_PRESETS.join(", ")}.`);
      }
      if (n.preset === "start") {
        hasStartNote = true;
        if ((n.coordMode ?? "normalized") === "normalized" && isFiniteNum(n.x) && isFiniteNum(n.y)) {
          startNotes.push({ x: n.x, y: n.y, label: n.label || "start" });
        }
      } else if (n.preset === "area" || n.preset === "loot") {
        if ((n.coordMode ?? "normalized") === "normalized" && isFiniteNum(n.x) && isFiniteNum(n.y)) {
          poiNotes.push({ x: n.x, y: n.y, label: n.label || n.preset, preset: n.preset });
        }
      }
      if ((n.coordMode ?? "normalized") === "normalized") {
        checkNormCoord(n.x, `${slabel}.notes[${i}].x`, errors);
        checkNormCoord(n.y, `${slabel}.notes[${i}].y`, errors);
      }
      if (n.description) {
        checkInlineRefs(n.description, `${slabel}.notes[${i}].description`);
        const mdLint = lintFoundryMarkdown(n.description);
        for (const e of mdLint.errors) errors.push(`${slabel}.notes[${i}].description: ${e}`);
        for (const w of mdLint.warnings) warnings.push(`${slabel}.notes[${i}].description: ${w}`);
      }
    }
    totalNotes += scene.notes.length;

    // Optional SAVE encounter prep object
    if (scene.save !== undefined) {
      if (typeof scene.save !== "object" || scene.save === null || Array.isArray(scene.save)) {
        errors.push(`${slabel}.save: expected object with optional summary/stakes/action/visceral/escalations fields.`);
      } else {
        if (scene.save.summary !== undefined) {
          if (typeof scene.save.summary === "string") {
            checkInlineRefs(scene.save.summary, `${slabel}.save.summary`);
          } else {
            errors.push(`${slabel}.save.summary: expected string, got ${typeof scene.save.summary}.`);
          }
        }
        for (const k of ["stakes", "action", "visceral", "escalations"]) {
          const val = scene.save[k];
          if (val === undefined) continue;
          if (typeof val === "string") {
            checkInlineRefs(val, `${slabel}.save.${k}`);
          } else if (Array.isArray(val)) {
            val.forEach((item, idx) => {
              if (typeof item !== "string") {
                errors.push(`${slabel}.save.${k}[${idx}]: expected string, got ${typeof item}.`);
              } else {
                checkInlineRefs(item, `${slabel}.save.${k}[${idx}]`);
              }
            });
          } else {
            errors.push(`${slabel}.save.${k}: expected string or string[], got ${typeof val}.`);
          }
        }
      }
    }

    // Optional scene.hooks inline @REF checks
    if (scene.hooks && typeof scene.hooks === "object" && !Array.isArray(scene.hooks)) {
      for (const hk of ["primary", "conflict", "campaignTieIn"]) {
        if (typeof scene.hooks[hk] === "string") {
          checkInlineRefs(scene.hooks[hk], `${slabel}.hooks.${hk}`);
        }
      }
    }

    if (!hasStartNote && ["surface", "interior", "ship-deck"].includes(scene.role)) {
      warnings.push(`${slabel}: no "start" preset GM note found on ${scene.role} map.`);
    }

    // Zero-dark-pocket light check when globalLight === false (elliptical radius + 2D wall occlusion)
    // Space scenes (system, orbit, sector-chart) are dynamically lit by player ship sensors.
    if (scene.globalLight === false && !["system", "orbit", "sector-chart"].includes(scene.role)) {
      if (scene.lights.length === 0) {
        if (!isImportedScene) {
          errors.push(`${slabel}: globalLight is false but scene has 0 lights (zero-dark-pocket violation).`);
        }
      } else {
        const opaqueWalls = wallSegments.filter((seg) => !NON_OPAQUE_WALL_TYPES.has(seg.type));
        const hasLoS = (x1, y1, x2, y2) =>
          !opaqueWalls.some((seg) => segmentsIntersectStrict(x1, y1, x2, y2, seg.x1, seg.y1, seg.x2, seg.y2));
        const isLit = (x, y) =>
          normLights.some(
            (l) =>
              l.dimNormX > 0 &&
              l.dimNormY > 0 &&
              Math.hypot((x - l.x) / l.dimNormX, (y - l.y) / l.dimNormY) <= 1 &&
              hasLoS(l.x, l.y, x, y)
          );
        const startTargets = [...startNotes];
        if (scene.startArea && isFiniteNum(scene.startArea.x) && isFiniteNum(scene.startArea.y) && startTargets.length === 0) {
          startTargets.push({ x: scene.startArea.x, y: scene.startArea.y, label: scene.startArea.label || "startArea" });
        }
        for (const st of startTargets) {
          if (!isLit(st.x, st.y)) {
            errors.push(
              `${slabel}: start point "${st.label}" (${st.x}, ${st.y}) is outside every unoccluded light's dim radius while globalLight is false.`
            );
          }
        }
        for (const tok of normTokens) {
          if (!tok.hidden && !isLit(tok.x, tok.y)) {
            warnings.push(
              `${slabel}: visible token "${tok.name}" (${tok.x}, ${tok.y}) is outside every unoccluded light's dim radius while globalLight is false.`
            );
          }
        }
        for (const pn of poiNotes) {
          if (!isLit(pn.x, pn.y)) {
            warnings.push(
              `${slabel}: ${pn.preset} note "${pn.label}" (${pn.x}, ${pn.y}) is outside every unoccluded light's dim radius while globalLight is false.`
            );
          }
        }
        const hasFloorContext = wallSegments.length > 0 || Boolean(scene.localMapPath) || Boolean(scene.sceneDims);
        if (hasFloorContext) {
          const floorAnalysis = analyzePlayableFloorLighting(scene, { imgDims });
          if (floorAnalysis.unlitPct >= 5 && floorAnalysis.unlitCells.length >= 4) {
            const sampleCoords = floorAnalysis.unlitCells
              .slice(0, 3)
              .map((c) => `(${round3(c.x)}, ${round3(c.y)})`)
              .join(", ");
            warnings.push(
              `${slabel}: ${floorAnalysis.unlitPct}% of playable floor (${floorAnalysis.unlitCells.length}/${floorAnalysis.playableCells.length} cells) has dark pockets while globalLight is false (near ${sampleCoords}). Add fill lights or enable autoFillLights: true.`
            );
          }
        }
      }
    }

    // Spatial AmbientSounds
    for (const [i, snd] of scene.sounds.entries()) {
      if (!snd?.path) {
        errors.push(`${slabel}.sounds[${i}]: path is required.`);
        continue;
      }
      if (!allowCustomAudio && !snd.customPath && catalogs.spatialPaths.size > 0 && !catalogs.spatialPaths.has(snd.path)) {
        errors.push(
          `${slabel}.sounds[${i}]: audio path "${snd.path}" not found in spatial-audio-catalog.md (set customPath: true to override).`
        );
      }
      if ((snd.coordMode ?? "normalized") === "normalized") {
        checkNormCoord(snd.x, `${slabel}.sounds[${i}].x`, errors);
        checkNormCoord(snd.y, `${slabel}.sounds[${i}].y`, errors);
      }
      if (isFiniteNum(snd.volume) && snd.volume > 0.32) {
        warnings.push(`${slabel}.sounds[${i}]: volume ${snd.volume} exceeds recommended max 0.32 for spatial audio.`);
      }
    }
    totalSounds += scene.sounds.length;

    // musicTrack check
    if (scene.musicTrack) {
      if (!spec.playlist) {
        errors.push(`${slabel}: musicTrack "${scene.musicTrack}" set, but spec.playlist is missing.`);
      } else if (!playlistTrackNames.has(scene.musicTrack)) {
        errors.push(`${slabel}: musicTrack "${scene.musicTrack}" does not match any sound name in playlist.sounds.`);
      }
    }

    // Collect cueTag inventory across this scene for Region + Cue cross-validation
    const sceneLightTags = new Set(
      (scene.lights ?? []).map((l) => String(l?.cueTag ?? "").trim().toLowerCase()).filter(Boolean)
    );
    const sceneDoorTags = new Set([
      ...(scene.polylines ?? [])
        .filter((p) => DOOR_WALL_TYPES.has(p?.type))
        .map((p) => String(p?.cueTag ?? "").trim().toLowerCase())
        .filter(Boolean),
      ...(scene.walls ?? [])
        .filter((w) => DOOR_WALL_TYPES.has(w?.type))
        .map((w) => String(w?.cueTag ?? "").trim().toLowerCase())
        .filter(Boolean)
    ]);
    const sceneTokenTags = new Set(
      (scene.tokens ?? []).map((t) => String(t?.cueTag ?? "").trim().toLowerCase()).filter(Boolean)
    );
    const sceneSoundTags = new Set(
      (scene.sounds ?? []).map((snd) => String(snd?.cueTag ?? "").trim().toLowerCase()).filter(Boolean)
    );
    const sceneRegionTags = new Set(
      (scene.regions ?? [])
        .map((r) => String(r?.regionTag ?? r?.cueTag ?? "").trim().toLowerCase())
        .filter(Boolean)
    );
    const sceneCueKeys = new Set(
      (scene.cues ?? []).map((c) => String(c?.key ?? "").trim().toLowerCase()).filter(Boolean)
    );

    // Story & Environment Regions validation (Wave 2)
    const manualRegions = (scene.regions ?? []).filter((r) => !r?.autoDerived);
    if (manualRegions.length > 4) {
      warnings.push(
        `${slabel}: ${manualRegions.length} manual regions authored (recommended 0–3 per tactical scene to keep spatial prep focused).`
      );
    }
    for (const [ri, reg] of (scene.regions ?? []).entries()) {
      const rlabel = `${slabel}.regions[${ri}]`;
      if (!reg?.name) errors.push(`${rlabel}: name is required.`);
      if (!Array.isArray(reg?.shapes) || reg.shapes.length === 0) {
        errors.push(`${rlabel}: at least one shape (or zone) is required.`);
      } else {
        reg.shapes.forEach((sh, si) => checkZone(sh, `${rlabel}.shapes[${si}]`, errors));
      }
      if (reg?.preset) {
        const pType = reg.preset.type ?? reg.preset.preset;
        if (!VALID_REGION_PRESETS.has(pType)) {
          errors.push(
            `${rlabel}.preset.type: invalid preset "${pType}". Valid: ${Array.from(VALID_REGION_PRESETS).join(", ")}.`
          );
        }
        if (reg.preset.gmWhisper) {
          checkInlineRefs(reg.preset.gmWhisper, `${rlabel}.preset.gmWhisper`);
          const ml = lintFoundryMarkdown(reg.preset.gmWhisper);
          for (const e of ml.errors) errors.push(`${rlabel}.preset.gmWhisper: ${e}`);
          for (const w of ml.warnings) warnings.push(`${rlabel}.preset.gmWhisper: ${w}`);
        }
        if (reg.preset.playerText) {
          checkInlineRefs(reg.preset.playerText, `${rlabel}.preset.playerText`);
          const ml = lintFoundryMarkdown(reg.preset.playerText);
          for (const e of ml.errors) errors.push(`${rlabel}.preset.playerText: ${e}`);
          for (const w of ml.warnings) warnings.push(`${rlabel}.preset.playerText: ${w}`);
        }
        if (reg.preset.saveCheck) {
          const ml = lintFoundryMarkdown(reg.preset.saveCheck);
          for (const e of ml.errors) errors.push(`${rlabel}.preset.saveCheck: ${e}`);
          for (const w of ml.warnings) warnings.push(`${rlabel}.preset.saveCheck: ${w}`);
        }
        if (pType === "console-switch" && reg.preset.targetRegionTag) {
          const tq = String(reg.preset.targetRegionTag).trim().toLowerCase();
          if (!sceneRegionTags.has(tq)) {
            errors.push(`${rlabel}.preset.targetRegionTag: "${reg.preset.targetRegionTag}" does not match any regionTag/cueTag on this scene.`);
          }
        }
        if (reg.preset.cueKey) {
          const ck = String(reg.preset.cueKey).trim().toLowerCase();
          if (!sceneCueKeys.has(ck)) {
            errors.push(`${rlabel}.preset.cueKey: "${reg.preset.cueKey}" does not match any key in ${slabel}.cues[].`);
          }
        }
        if (Array.isArray(reg.preset.revealTokenTags)) {
          for (const rt of reg.preset.revealTokenTags) {
            if (!sceneTokenTags.has(String(rt).trim().toLowerCase())) {
              warnings.push(`${rlabel}.preset.revealTokenTags: "${rt}" does not match any token cueTag on this scene.`);
            }
          }
        }
      }
    }

    // Scene State Cues ("SAVE Director") validation (Wave 2)
    if ((scene.cues ?? []).length > 4) {
      warnings.push(
        `${slabel}: ${scene.cues.length} scene cues defined (recommended 1–3 cues on centerpiece/boss scenes).`
      );
    }
    const seenCueKeysOnScene = new Set();
    for (const [ci, cue] of (scene.cues ?? []).entries()) {
      const clabel = `${slabel}.cues[${ci}]`;
      if (!cue?.key) {
        errors.push(`${clabel}: key is required.`);
      } else {
        const ck = String(cue.key).toLowerCase();
        if (seenCueKeysOnScene.has(ck)) errors.push(`${clabel}: duplicate cue key "${cue.key}".`);
        seenCueKeysOnScene.add(ck);
      }
      if (cue?.darkness !== undefined && (!isFiniteNum(cue.darkness) || cue.darkness < 0 || cue.darkness > 1)) {
        errors.push(`${clabel}.darkness: expected number in [0, 1].`);
      }
      if (cue?.weather !== undefined && !WEATHER_EFFECTS.includes(cue.weather)) {
        errors.push(`${clabel}.weather: invalid weather "${cue.weather}".`);
      }
      for (const [li, l] of (cue?.lights ?? []).entries()) {
        const t = String(l?.tag ?? "").trim().toLowerCase();
        if (!t) errors.push(`${clabel}.lights[${li}]: tag is required.`);
        else if (t !== "*" && t !== "all" && !sceneLightTags.has(t)) {
          errors.push(`${clabel}.lights[${li}]: tag "${l.tag}" does not match any light cueTag on this scene.`);
        }
      }
      for (const [di, d] of (cue?.doors ?? []).entries()) {
        const t = String(d?.tag ?? "").trim().toLowerCase();
        if (!t) errors.push(`${clabel}.doors[${di}]: tag is required.`);
        else if (t !== "*" && t !== "all" && !sceneDoorTags.has(t)) {
          errors.push(`${clabel}.doors[${di}]: tag "${d.tag}" does not match any door wall/opening cueTag on this scene.`);
        }
        if (!VALID_DOOR_STATES.has(d?.state)) {
          errors.push(`${clabel}.doors[${di}].state: invalid door state "${d?.state}". Valid: closed, open, locked, 0, 1, 2.`);
        }
      }
      for (const [ti, tok] of (cue?.tokens ?? []).entries()) {
        const t = String(tok?.tag ?? "").trim().toLowerCase();
        if (!t) errors.push(`${clabel}.tokens[${ti}]: tag is required.`);
        else if (!sceneTokenTags.has(t)) {
          errors.push(`${clabel}.tokens[${ti}]: tag "${tok.tag}" does not match any token cueTag on this scene.`);
        }
      }
      for (const [si, snd] of (cue?.sounds ?? []).entries()) {
        const t = String(snd?.tag ?? "").trim().toLowerCase();
        if (!t) errors.push(`${clabel}.sounds[${si}]: tag is required.`);
        else if (t !== "*" && t !== "all" && !sceneSoundTags.has(t)) {
          errors.push(`${clabel}.sounds[${si}]: tag "${snd.tag}" does not match any sound cueTag on this scene.`);
        }
      }
      for (const [ri, reg] of (cue?.regions ?? []).entries()) {
        const t = String(reg?.tag ?? "").trim().toLowerCase();
        if (!t) errors.push(`${clabel}.regions[${ri}]: tag is required.`);
        else if (!sceneRegionTags.has(t)) {
          errors.push(`${clabel}.regions[${ri}]: tag "${reg.tag}" does not match any regionTag/cueTag on this scene.`);
        }
      }
      if (cue?.playlistTrack) {
        if (!spec.playlist || !playlistTrackNames.has(cue.playlistTrack)) {
          errors.push(`${clabel}.playlistTrack: "${cue.playlistTrack}" does not match any sound in playlist.sounds.`);
        }
      }
      if (cue?.gmWhisper) {
        checkInlineRefs(cue.gmWhisper, `${clabel}.gmWhisper`);
        const ml = lintFoundryMarkdown(cue.gmWhisper);
        for (const e of ml.errors) errors.push(`${clabel}.gmWhisper: ${e}`);
        for (const w of ml.warnings) warnings.push(`${clabel}.gmWhisper: ${w}`);
      }
      if (cue?.transmission?.body) {
        checkInlineRefs(cue.transmission.body, `${clabel}.transmission.body`);
        const ml = lintFoundryMarkdown(cue.transmission.body);
        for (const e of ml.errors) errors.push(`${clabel}.transmission.body: ${e}`);
        for (const w of ml.warnings) warnings.push(`${clabel}.transmission.body: ${w}`);
      }
    }
  }

  // 10. Journals & RollTables validation
  for (const j of spec.journals) {
    if (!j.name) errors.push(`journal "${j.key}": name is required.`);
    for (const [i, pg] of j.pages.entries()) {
      if (!pg?.name) errors.push(`journal "${j.key}".pages[${i}]: name is required.`);
      const pType = pg?.type ?? "text";
      if (!VALID_JOURNAL_PAGE_TYPES.has(pType)) {
        errors.push(
          `journal "${j.key}".pages[${i}].type: invalid type "${pType}". Valid: ${Array.from(VALID_JOURNAL_PAGE_TYPES).join(", ")}.`
        );
      }
      if (pg?.content) {
        checkInlineRefs(pg.content, `journal "${j.key}".pages[${i}].content`);
        const mdLint = lintFoundryMarkdown(pg.content);
        for (const e of mdLint.errors) errors.push(`journal "${j.key}".pages[${i}].content: ${e}`);
        for (const w of mdLint.warnings) warnings.push(`journal "${j.key}".pages[${i}].content: ${w}`);
      }
    }
  }

  const TABLE_ALLOWED_REFS = new Set(["scene", "loot", "actor", "table"]);
  for (const rt of spec.rollTables) {
    if (!rt.name) errors.push(`rollTable "${rt.key}": name is required.`);
    if (rt.description) checkInlineRefs(rt.description, `rollTable "${rt.key}".description`, TABLE_ALLOWED_REFS);
    for (const [i, r] of rt.results.entries()) {
      if (r?.text) checkInlineRefs(r.text, `rollTable "${rt.key}".results[${i}].text`, TABLE_ALLOWED_REFS);
      if (r?.description) checkInlineRefs(r.description, `rollTable "${rt.key}".results[${i}].description`, TABLE_ALLOWED_REFS);
      if (r?.documentUuid) {
        if (extractDollarRef(r.documentUuid)) {
          checkDollarRef(r.documentUuid, `rollTable "${rt.key}".results[${i}].documentUuid`);
        } else {
          checkCompendiumUuid(r.documentUuid, `rollTable "${rt.key}".results[${i}].documentUuid`);
        }
      }
    }
  }

  // 11. Traversal links & reachability check
  const adj = new Map([...sceneKeys].map((k) => [k, new Set()]));
  const externallyLinked = new Set();
  const zonesByScene = new Map();
  const recordZone = (sceneKey, label, zone, allowZoneOverlap = false) => {
    if (!sceneKey || !sceneKeys.has(sceneKey)) return;
    const box = zoneToAabb(zone);
    if (!box) return;
    if (!zonesByScene.has(sceneKey)) zonesByScene.set(sceneKey, []);
    zonesByScene.get(sceneKey).push({ label, box, allowZoneOverlap: Boolean(allowZoneOverlap) });
  };

  for (const [i, l] of spec.links.entries()) {
    const label = `links[${i}]`;
    if (!TRANSIT_MODES.includes(l.transitMode)) {
      errors.push(`${label}: invalid transitMode "${l.transitMode}". Valid: ${TRANSIT_MODES.join(", ")}.`);
    }
    const hasFromKey = Boolean(l.fromSceneKey);
    const hasFromId = Boolean(l.fromSceneId);
    const hasToKey = Boolean(l.toSceneKey);
    const hasToId = Boolean(l.toSceneId);

    if (!hasFromKey && !hasFromId) errors.push(`${label}: requires fromSceneKey or fromSceneId.`);
    if (!hasToKey && !hasToId) errors.push(`${label}: requires toSceneKey or toSceneId.`);
    if (hasFromKey && !sceneKeys.has(l.fromSceneKey)) errors.push(`${label}: unknown fromSceneKey "${l.fromSceneKey}".`);
    if (hasToKey && !sceneKeys.has(l.toSceneKey)) errors.push(`${label}: unknown toSceneKey "${l.toSceneKey}".`);

    checkZone(l.fromZone, `${label}.fromZone`, errors);
    checkZone(l.toZone, `${label}.toZone`, errors);
    if (hasFromKey) recordZone(l.fromSceneKey, `${label}.fromZone`, l.fromZone, l.allowZoneOverlap);
    if (hasToKey) recordZone(l.toSceneKey, `${label}.toZone`, l.toZone, l.allowZoneOverlap);

    if (hasFromKey && hasToKey && sceneKeys.has(l.fromSceneKey) && sceneKeys.has(l.toSceneKey)) {
      adj.get(l.fromSceneKey).add(l.toSceneKey);
      adj.get(l.toSceneKey).add(l.fromSceneKey);
    } else {
      if (hasFromKey && sceneKeys.has(l.fromSceneKey)) externallyLinked.add(l.fromSceneKey);
      if (hasToKey && sceneKeys.has(l.toSceneKey)) externallyLinked.add(l.toSceneKey);
    }
  }

  if (spec.scenes.length > 1) {
    const entryScene =
      spec.scenes.find((s) => s.role === "system") ??
      spec.scenes.find((s) => s.deckNumber === 1) ??
      spec.scenes[0];
    const visited = new Set([entryScene.key]);
    const queue = [entryScene.key];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    for (const s of spec.scenes) {
      if (!visited.has(s.key) && !s.standalone && !externallyLinked.has(s.key)) {
        errors.push(
          `scene "${s.key}" is unreachable from entry scene "${entryScene.key}" in links[] (add a link or set standalone: true).`
        );
      }
    }
  }

  // 12. Sector tie-in check
  if (spec.sector?.sectorSlug) {
    let targetStar = null;
    const sectorJsonPath = path.join(repoRoot, "campaign-notes", "sectors", spec.sector.sectorSlug, "sector.json");
    if (!fs.existsSync(sectorJsonPath)) {
      errors.push(`sector.sectorSlug "${spec.sector.sectorSlug}": sector.json not found at ${toPosixPath(sectorJsonPath)}.`);
    } else {
      try {
        const sectorData = readJsonFile(sectorJsonPath);
        const starIds = new Set((sectorData.stars ?? []).map((st) => st.id));
        if (spec.sector.newStar) {
          const ns = spec.sector.newStar;
          if (!ns.id || !ns.name || !isFiniteNum(ns.x) || !isFiniteNum(ns.y)) {
            errors.push(`sector.newStar requires id, name, x, and y.`);
          } else {
            checkNormCoord(ns.x, "sector.newStar.x", errors);
            checkNormCoord(ns.y, "sector.newStar.y", errors);
            targetStar = ns;
          }
        } else if (spec.sector.starId) {
          if (!starIds.has(spec.sector.starId)) {
            errors.push(`sector.starId "${spec.sector.starId}" not found in ${spec.sector.sectorSlug}/sector.json.`);
          } else {
            targetStar = (sectorData.stars ?? []).find((st) => st.id === spec.sector.starId) ?? null;
          }
        } else {
          errors.push(`sector requires either starId or newStar.`);
        }
      } catch (err) {
        errors.push(`Failed to parse sector.json for "${spec.sector.sectorSlug}": ${err.message}`);
      }
    }
    if (spec.sector.sectorLink) {
      const sl = spec.sector.sectorLink;
      if (!sl.toSceneKey || !sceneKeys.has(sl.toSceneKey)) {
        errors.push(`sector.sectorLink.toSceneKey "${sl.toSceneKey}" does not match any scene key.`);
      }
      if (sl.toZone) {
        checkZone(sl.toZone, "sector.sectorLink.toZone", errors);
        recordZone(sl.toSceneKey, "sector.sectorLink.toZone", sl.toZone, sl.allowZoneOverlap);
      }
    }

    const isMawStar = Boolean(spec.isMawStation || targetStar?.maw || targetStar?.tier === "maw");
    if (isMawStar && !spec.sector.mawPortalLink) {
      errors.push(
        `Maw station system "${spec.slug}" (star "${targetStar?.id ?? spec.sector.starId}" is a Maw Station) requires sector.mawPortalLink defining the orbital Maw Portal vortex (fromSceneKey + fromZone) so ships can fly through the Maw to other sectors.`
      );
    }
    if (spec.sector.mawPortalLink) {
      const ml = spec.sector.mawPortalLink;
      if (!ml.fromSceneKey || !sceneKeys.has(ml.fromSceneKey)) {
        errors.push(`sector.mawPortalLink.fromSceneKey "${ml.fromSceneKey}" does not match any scene key.`);
      }
      checkZone(ml.fromZone, "sector.mawPortalLink.fromZone", errors);
      recordZone(ml.fromSceneKey, "sector.mawPortalLink.fromZone", ml.fromZone, ml.allowZoneOverlap);
      if (ml.toZone) checkZone(ml.toZone, "sector.mawPortalLink.toZone", errors);
      if (
        ml.fromSceneKey &&
        sceneKeys.has(ml.fromSceneKey) &&
        ml.fromZone &&
        (ml.fromZone.coordMode ?? "normalized") === "normalized" &&
        isFiniteNum(ml.fromZone.x) &&
        isFiniteNum(ml.fromZone.y)
      ) {
        const mawScene = spec.scenes.find((s) => s.key === ml.fromSceneKey);
        const hasNearbyNote = (mawScene?.notes ?? []).some(
          (n) => isFiniteNum(n.x) && isFiniteNum(n.y) && Math.hypot(n.x - ml.fromZone.x, n.y - ml.fromZone.y) <= 0.1
        );
        if (!hasNearbyNote) {
          warnings.push(
            `sector.mawPortalLink: scene "${ml.fromSceneKey}" has no GM map note within 0.10 of the Maw Portal vortex (${ml.fromZone.x}, ${ml.fromZone.y}).`
          );
        }
      }
    }
  } else if (spec.isMawStation) {
    warnings.push(`isMawStation is true but no sector.mawPortalLink is configured.`);
  }

  // Warn on overlapping teleport regions on the same scene
  for (const [sceneKey, zoneList] of zonesByScene.entries()) {
    for (let i = 0; i < zoneList.length; i++) {
      for (let j = i + 1; j < zoneList.length; j++) {
        const a = zoneList[i];
        const b = zoneList[j];
        if (a.allowZoneOverlap || b.allowZoneOverlap) continue;
        if (aabbsOverlap(a.box, b.box)) {
          warnings.push(
            `scene "${sceneKey}": overlapping teleport zones ${a.label} and ${b.label}. Set allowZoneOverlap: true if intentional.`
          );
        }
      }
    }
  }

  // Validate optional spec.graph patch
  if (spec.graph && typeof spec.graph === "object") {
    for (const [i, node] of (spec.graph.nodes ?? []).entries()) {
      if (!node?.id || typeof node.id !== "string" || !node.id.trim()) {
        errors.push(`graph.nodes[${i}]: non-empty string "id" is required.`);
      }
      if (node?.foundryUuid) {
        checkDollarRef(node.foundryUuid, `graph.nodes[${i}].foundryUuid`);
      }
    }
  }

  const ok = errors.length === 0 && (!strict || warnings.length === 0);

  return {
    ok,
    errors,
    warnings,
    stats: {
      kind: spec.kind,
      slug: spec.slug,
      scenes: spec.scenes.length,
      actors: spec.actors.length,
      loot: spec.loot.length,
      journals: spec.journals.length,
      rollTables: spec.rollTables.length,
      links: spec.links.length,
      walls: totalWalls,
      lights: totalLights,
      tokens: totalTokens,
      notes: totalNotes,
      sounds: totalSounds
    },
    normalized: spec
  };
}

const FRAGMENT_KIND_TO_KEY = Object.freeze({
  scene: "scenes",
  actor: "actors",
  loot: "loot",
  journal: "journals",
  rollTable: "rollTables"
});

/**
 * Validates a standalone blueprint fragment (single object or array of objects)
 * for Phase 2 subagents without requiring cross-scene links or actorKeys from sibling fragments.
 */
export function validateFragment(fragment, kind, options = {}) {
  const collectionKey = FRAGMENT_KIND_TO_KEY[kind];
  if (!collectionKey) {
    return {
      ok: false,
      errors: [`Invalid fragment kind "${kind}". Valid: ${Object.keys(FRAGMENT_KIND_TO_KEY).join(", ")}.`],
      warnings: [],
      stats: { kind, count: 0 }
    };
  }

  const items = Array.isArray(fragment) ? fragment : [fragment];
  const synthetic = {
    schemaVersion: 1,
    kind: "star-system",
    name: "Fragment Check",
    slug: "fragment-check",
    plotSpine: { summary: "Fragment validation wrapper." },
    scenes: [],
    actors: [],
    loot: [],
    journals: [],
    rollTables: [],
    links: []
  };

  if (collectionKey === "scenes") {
    synthetic.scenes = items.map((s) => ({
      ...s,
      standalone: true,
      // Strip musicTrack only if no playlist exists on standalone fragment check
      ...(s?.musicTrack ? { _fragmentMusicTrack: s.musicTrack, musicTrack: undefined } : {})
    }));
  } else {
    synthetic[collectionKey] = items;
    synthetic.scenes = [
      {
        key: "__fragment_dummy_scene__",
        name: "Dummy Scene",
        role: "system",
        localMapPath: "dummy.png",
        globalLight: true,
        standalone: true
      }
    ];
  }

  // Run full validator; filter out cross-fragment reference errors & dummy scene image error
  const res = validateBlueprint(synthetic, { ...options });
  const isCrossFragmentIgnore = (msg) => {
    if (collectionKey !== "scenes" && msg.includes(`scene "__fragment_dummy_scene__"`)) return true;
    if (/unknown actorKey "/.test(msg)) return true;
    if (/dangling reference "@REF\[/.test(msg)) return true;
    if (/dangling \$ref "\$/.test(msg)) return true;
    if (/musicTrack .* playlist is missing/.test(msg)) return true;
    return false;
  };

  const errors = res.errors.filter((e) => !isCrossFragmentIgnore(e));
  const warnings = res.warnings.filter((w) => !isCrossFragmentIgnore(w));
  const strict = Boolean(options.strict);
  const ok = errors.length === 0 && (!strict || warnings.length === 0);

  return {
    ok,
    errors,
    warnings,
    stats: {
      kind,
      slug: `fragment:${kind}`,
      count: items.length,
      walls: collectionKey === "scenes" ? res.stats.walls : 0,
      lights: collectionKey === "scenes" ? res.stats.lights : 0,
      tokens: collectionKey === "scenes" ? res.stats.tokens : 0,
      notes: collectionKey === "scenes" ? res.stats.notes : 0,
      sounds: collectionKey === "scenes" ? res.stats.sounds : 0
    }
  };
}
