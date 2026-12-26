/**
 * Post-trace ink-centerline wall snapper & watertight corner/T-junction welder (--snap-walls).
 *
 * Refines LLM-authored coarse normalized wall polylines without inventing false-positive walls:
 *   Pre-snap: Records shared corner clusters across polylines and T-junction bindings for open endpoints
 *             so larger shifts never pull apart existing intersections.
 *   Stage A:  Shifts structural wall segments onto the closest dark-ink centerline valley within +-maxOffset
 *             using pixel-space normals (with exact 2x2 line-intersection corner solving and token-clearance guard).
 *   Stage B:  Re-welds pre-snap corner clusters + remaining close vertices within weldRadius, then
 *             re-projects pre-snap T-junction bindings (and remaining close open endpoints) onto host segments.
 *   Stage C:  Re-projects inline `openings` strictly onto their snapped host segments.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findRepoRoot } from "./catalogs.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SNAP_PS1_PATH = path.resolve(__dirname, "..", "snap-walls.ps1");
const TERRAIN_TYPES = new Set(["terrain-canopy", "terrain-cliff"]);

function r4(n) {
  return Math.round(n * 10000) / 10000;
}

function clamp01(n) {
  return Math.max(0, Math.min(1, n));
}

function distPtToSeg(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) return { dist: Math.hypot(px - x1, py - y1), t: 0, cx: x1, cy: y1 };
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  return { dist: Math.hypot(px - cx, py - cy), t, cx, cy };
}

function projectUnclamped(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) return { dist: Math.hypot(px - x1, py - y1), t: 0 };
  const t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  return { dist: Math.hypot(px - cx, py - cy), t };
}

function intersectLines(p1, d1, p2, d2) {
  const cross = d1.x * d2.y - d1.y * d2.x;
  if (Math.abs(cross) < 0.25) return null;
  const rx = p2.x - p1.x;
  const ry = p2.y - p1.y;
  const s = (rx * d2.y - ry * d2.x) / cross;
  return { x: p1.x + s * d1.x, y: p1.y + s * d1.y };
}

function violatesTokenClearance(x1, y1, x2, y2, tokens, minClearance) {
  for (const tok of tokens) {
    if (typeof tok?.x !== "number" || typeof tok?.y !== "number") continue;
    if (distPtToSeg(tok.x, tok.y, x1, y1, x2, y2).dist < minClearance) return true;
  }
  return false;
}

function isStructuralPolyline(pl) {
  if (!pl || typeof pl !== "object") return false;
  if ((pl.coordMode ?? "normalized") !== "normalized") return false;
  if (TERRAIN_TYPES.has(pl.type ?? "wall")) return false;
  return Array.isArray(pl.points) && pl.points.length >= 2;
}

function getPolylineSegments(pl) {
  const pts = pl.points;
  const segs = [];
  for (let i = 0; i < pts.length - 1; i++) {
    segs.push({ segIdx: i, aIdx: i, bIdx: i + 1 });
  }
  if (pl.closed && pts.length >= 3) {
    segs.push({ segIdx: pts.length - 1, aIdx: pts.length - 1, bIdx: 0 });
  }
  return segs;
}

/**
 * Matches each inline opening to its host segment index + normalized (t0, t1) coordinates.
 */
function recordOpeningBindings(pl) {
  const bindings = [];
  const openings = Array.isArray(pl.openings) ? pl.openings : [];
  if (openings.length === 0) return bindings;
  const segs = getPolylineSegments(pl);
  for (let oi = 0; oi < openings.length; oi++) {
    const op = openings[oi];
    const hasPoints = !Array.isArray(op?.from) && Array.isArray(op?.points) && op.points.length >= 2;
    const from = hasPoints ? op.points[0] : op?.from;
    const to = hasPoints ? op.points[1] : op?.to;
    if (!Array.isArray(from) || !Array.isArray(to)) continue;
    let best = null;
    for (let si = 0; si < segs.length; si++) {
      const s = segs[si];
      const a = pl.points[s.aIdx];
      const b = pl.points[s.bIdx];
      const p0 = projectUnclamped(from[0], from[1], a[0], a[1], b[0], b[1]);
      const p1 = projectUnclamped(to[0], to[1], a[0], a[1], b[0], b[1]);
      if (p0.t < -0.05 || p0.t > 1.05 || p1.t < -0.05 || p1.t > 1.05) continue;
      const err = p0.dist + p1.dist;
      if (!best || err < best.err) {
        best = {
          oi,
          segIdx: si,
          t0: Math.max(0, Math.min(1, p0.t)),
          t1: Math.max(0, Math.min(1, p1.t)),
          err,
          usePoints: hasPoints
        };
      }
    }
    if (best && best.err <= 0.04) bindings.push(best);
  }
  return bindings;
}

function buildVertexClusters(items, radius) {
  const parent = items.map((_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const d = Math.hypot(items[i].x - items[j].x, items[i].y - items[j].y);
      if (d <= radius) union(i, j);
    }
  }
  const clusters = new Map();
  for (let i = 0; i < items.length; i++) {
    const r = find(i);
    if (!clusters.has(r)) clusters.set(r, []);
    clusters.get(r).push(items[i]);
  }
  return [...clusters.values()].filter((c) => c.length >= 2);
}

/**
 * Computes unit direction of the single segment incident to vertex (pi, vi), if degree == 1.
 */
function getSingleIncidentSegment(scene, pi, vi) {
  const pl = scene.polylines[pi];
  const segs = getPolylineSegments(pl);
  const inc = segs.filter((s) => s.aIdx === vi || s.bIdx === vi);
  if (inc.length !== 1) return null;
  const s = inc[0];
  const pA = pl.points[s.aIdx];
  const pB = pl.points[s.bIdx];
  const dx = pB[0] - pA[0];
  const dy = pB[1] - pA[1];
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return null;
  return { p: { x: pA[0], y: pA[1] }, d: { x: dx / len, y: dy / len } };
}

function canMoveCluster(scene, cluster, cx, cy, tokens, tokenClearance) {
  for (const v of cluster) {
    const pl = scene.polylines[v.pi];
    for (const s of getPolylineSegments(pl)) {
      if (s.aIdx !== v.vi && s.bIdx !== v.vi) continue;
      const ax = s.aIdx === v.vi ? cx : pl.points[s.aIdx][0];
      const ay = s.aIdx === v.vi ? cy : pl.points[s.aIdx][1];
      const bx = s.bIdx === v.vi ? cx : pl.points[s.bIdx][0];
      const by = s.bIdx === v.vi ? cy : pl.points[s.bIdx][1];
      if (violatesTokenClearance(ax, ay, bx, by, tokens, tokenClearance)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Calls snap-walls.ps1 once across all eligible scenes.
 */
function runInkSampler(requests) {
  if (process.platform !== "win32" || requests.length === 0 || !fs.existsSync(SNAP_PS1_PATH)) {
    return null;
  }
  const tmpFile = path.join(os.tmpdir(), `foundry-snap-walls-${process.pid}-${Date.now()}.json`);
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(requests), "utf8");
    const stdout = execFileSync(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SNAP_PS1_PATH, "-RequestJsonPath", tmpFile],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    return JSON.parse(trimmed);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
  }
}

/**
 * Snaps structural wall polylines onto dark-ink centerlines and welds corners & T-junctions watertight.
 */
export function snapWallsToInk(rawSpec, options = {}) {
  const spec = structuredClone(rawSpec);
  const repoRoot = options.repoRoot ?? findRepoRoot();
  const maxOffset = options.maxOffset ?? 0.028;
  const weldRadius = options.weldRadius ?? 0.008;
  const tJunctionBindRadius = options.tJunctionBindRadius ?? 0.014;
  const tokenClearance = options.tokenClearance ?? 0.012;
  const byScene = {};
  let totalSnapped = 0;
  let totalWelded = 0;
  let totalUnaligned = 0;

  if (options.skipFiles || process.platform !== "win32") {
    return { spec, snappedSegments: 0, weldedVertices: 0, unalignedSegments: 0, byScene };
  }

  const requests = [];
  const sceneMeta = new Map();

  for (const scene of spec.scenes ?? []) {
    if (!scene?.localMapPath || !Array.isArray(scene.polylines) || scene.polylines.length === 0) continue;
    const imgPath = path.isAbsolute(scene.localMapPath)
      ? scene.localMapPath
      : path.resolve(repoRoot, scene.localMapPath);
    if (!fs.existsSync(imgPath)) continue;

    const polyMeta = [];
    const reqSegs = [];
    for (let pi = 0; pi < scene.polylines.length; pi++) {
      const pl = scene.polylines[pi];
      if (!isStructuralPolyline(pl)) continue;
      const segs = getPolylineSegments(pl);
      const bindings = recordOpeningBindings(pl);
      for (let si = 0; si < segs.length; si++) {
        const s = segs[si];
        const a = pl.points[s.aIdx];
        const b = pl.points[s.bIdx];
        const openIntervals = bindings
          .filter((bObj) => bObj.segIdx === si)
          .map((bObj) => ({
            t0: Math.min(bObj.t0, bObj.t1),
            t1: Math.max(bObj.t0, bObj.t1)
          }));
        reqSegs.push({
          id: `${pi}:${si}`,
          x1: a[0],
          y1: a[1],
          x2: b[0],
          y2: b[1],
          openings: openIntervals
        });
      }
      polyMeta.push({ pi, segs, bindings });
    }
    if (reqSegs.length === 0) continue;
    requests.push({ key: scene.key, imagePath: imgPath, maxOffset, segments: reqSegs });
    sceneMeta.set(scene.key, { scene, polyMeta });
  }

  if (requests.length === 0) {
    return { spec, snappedSegments: 0, weldedVertices: 0, unalignedSegments: 0, byScene };
  }

  const samplerOut = runInkSampler(requests);
  if (!samplerOut?.ok || !samplerOut.scenes) {
    return { spec, snappedSegments: 0, weldedVertices: 0, unalignedSegments: 0, byScene };
  }

  for (const [sceneKey, meta] of sceneMeta.entries()) {
    const { scene, polyMeta } = meta;
    const tokens = Array.isArray(scene.tokens) ? scene.tokens : [];
    const resultsList = samplerOut.scenes[sceneKey] ?? [];
    const resMap = new Map(resultsList.map((r) => [r.id, r]));

    let sceneSnapped = 0;
    let sceneWelded = 0;
    let sceneUnaligned = 0;

    // Pre-snap corner clusters across structural polylines (within weldRadius)
    const preVerts = [];
    for (const pm of polyMeta) {
      const pl = scene.polylines[pm.pi];
      for (let vi = 0; vi < pl.points.length; vi++) {
        preVerts.push({ pi: pm.pi, vi, x: pl.points[vi][0], y: pl.points[vi][1] });
      }
    }
    const preCornerClusters = buildVertexClusters(preVerts, weldRadius);

    // Pre-snap T-junction bindings for open polyline endpoints within tJunctionBindRadius
    const preTJunctions = [];
    for (const pm of polyMeta) {
      const pl = scene.polylines[pm.pi];
      if (pl.closed) continue;
      const endpoints = [0, pl.points.length - 1];
      for (const epi of endpoints) {
        const ep = pl.points[epi];
        let best = null;
        for (const opm of polyMeta) {
          if (opm.pi === pm.pi) continue;
          const opl = scene.polylines[opm.pi];
          for (let si = 0; si < opm.segs.length; si++) {
            const s = opm.segs[si];
            const a = opl.points[s.aIdx];
            const b = opl.points[s.bIdx];
            const hit = distPtToSeg(ep[0], ep[1], a[0], a[1], b[0], b[1]);
            if (hit.dist <= tJunctionBindRadius && hit.t >= 0.02 && hit.t <= 0.98) {
              if (!best || hit.dist < best.dist) {
                best = { pi: pm.pi, epi, hostPi: opm.pi, hostSegIdx: si, dist: hit.dist };
              }
            }
          }
        }
        if (best) preTJunctions.push(best);
      }
    }

    // Stage A: Pixel-space segment-normal ink lock with exact 2x2 corner intersection solver
    const maxDisp = Math.max(maxOffset * 1.65, 0.045);
    for (const pm of polyMeta) {
      const pl = scene.polylines[pm.pi];
      const origPts = pl.points.map((p) => [p[0], p[1]]);
      const shiftedSegs = [];

      for (let si = 0; si < pm.segs.length; si++) {
        const s = pm.segs[si];
        const a = origPts[s.aIdx];
        const b = origPts[s.bIdx];
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const len = Math.hypot(dx, dy);
        if (len < 1e-6) {
          shiftedSegs.push({ aIdx: s.aIdx, bIdx: s.bIdx, ux: 1, uy: 0, shiftX: 0, shiftY: 0, accepted: false });
          continue;
        }
        const ux = dx / len;
        const uy = dy / len;
        const nx = -uy;
        const ny = ux;
        const res = resMap.get(`${pm.pi}:${si}`);
        let shiftX = 0;
        let shiftY = 0;
        let accepted = false;

        if (res?.accepted) {
          const hasVec = typeof res.bestOffsetX === "number" && typeof res.bestOffsetY === "number";
          const candX = hasVec ? res.bestOffsetX : nx * (res.bestOffset ?? 0);
          const candY = hasVec ? res.bestOffsetY : ny * (res.bestOffset ?? 0);
          if (Math.hypot(candX, candY) <= maxOffset * 1.6 + 1e-4) {
            const sx1 = clamp01(a[0] + candX);
            const sy1 = clamp01(a[1] + candY);
            const sx2 = clamp01(b[0] + candX);
            const sy2 = clamp01(b[1] + candY);
            if (!violatesTokenClearance(sx1, sy1, sx2, sy2, tokens, tokenClearance)) {
              shiftX = candX;
              shiftY = candY;
              accepted = true;
              sceneSnapped++;
            }
          }
        } else if (res && typeof res.origLum === "number" && res.origLum > 90) {
          sceneUnaligned++;
        }

        shiftedSegs.push({ aIdx: s.aIdx, bIdx: s.bIdx, ux, uy, shiftX, shiftY, accepted });
      }

      const newPts = origPts.map((p) => [p[0], p[1]]);
      const incident = Array.from({ length: origPts.length }, () => []);
      for (const sh of shiftedSegs) {
        incident[sh.aIdx].push(sh);
        incident[sh.bIdx].push(sh);
      }

      // Treat manually closed loops (start and end vertices within weldRadius) as a single 2-segment corner
      const lastIdx = origPts.length - 1;
      const manuallyClosed =
        !pl.closed &&
        origPts.length >= 4 &&
        Math.hypot(origPts[0][0] - origPts[lastIdx][0], origPts[0][1] - origPts[lastIdx][1]) <= weldRadius;
      if (manuallyClosed) {
        const mergedInc = [...incident[0], ...incident[lastIdx]];
        incident[0] = mergedInc;
        incident[lastIdx] = mergedInc;
      }

      for (let vi = 0; vi < origPts.length; vi++) {
        const inc = incident[vi];
        if (inc.length === 0) continue;
        if (!inc.some((s) => s.accepted)) continue;

        let targetX = origPts[vi][0];
        let targetY = origPts[vi][1];
        if (inc.length === 2) {
          const s0 = inc[0];
          const s1 = inc[1];
          const o0 = origPts[s0.aIdx];
          const o1 = origPts[s1.aIdx];
          const p0 = { x: o0[0] + s0.shiftX, y: o0[1] + s0.shiftY };
          const p1 = { x: o1[0] + s1.shiftX, y: o1[1] + s1.shiftY };
          const hit = intersectLines(p0, { x: s0.ux, y: s0.uy }, p1, { x: s1.ux, y: s1.uy });
          if (hit) {
            targetX = hit.x;
            targetY = hit.y;
          } else {
            targetX = origPts[vi][0] + 0.5 * (s0.shiftX + s1.shiftX);
            targetY = origPts[vi][1] + 0.5 * (s0.shiftY + s1.shiftY);
          }
        } else {
          let sx = 0;
          let sy = 0;
          for (const s of inc) {
            sx += s.shiftX;
            sy += s.shiftY;
          }
          targetX += sx / inc.length;
          targetY += sy / inc.length;
        }

        const dx = targetX - origPts[vi][0];
        const dy = targetY - origPts[vi][1];
        const disp = Math.hypot(dx, dy);
        if (disp > maxDisp) {
          targetX = origPts[vi][0] + (dx / disp) * maxDisp;
          targetY = origPts[vi][1] + (dy / disp) * maxDisp;
        }
        newPts[vi] = [r4(clamp01(targetX)), r4(clamp01(targetY))];
      }

      // Final token-clearance verification per segment: revert incident vertices if a corner solve pulled closer
      const safePts = newPts.map((p) => [p[0], p[1]]);
      for (const s of pm.segs) {
        const a = safePts[s.aIdx];
        const b = safePts[s.bIdx];
        if (violatesTokenClearance(a[0], a[1], b[0], b[1], tokens, tokenClearance)) {
          safePts[s.aIdx] = [origPts[s.aIdx][0], origPts[s.aIdx][1]];
          safePts[s.bIdx] = [origPts[s.bIdx][0], origPts[s.bIdx][1]];
          if (manuallyClosed) {
            if (s.aIdx === 0 || s.bIdx === 0) safePts[lastIdx] = [origPts[lastIdx][0], origPts[lastIdx][1]];
            if (s.aIdx === lastIdx || s.bIdx === lastIdx) safePts[0] = [origPts[0][0], origPts[0][1]];
          }
        }
      }
      pl.points = safePts;
    }

    // Stage B1a: Re-weld pre-snap shared corner clusters (intersect 2-seg corners across polylines, else average)
    const applyClusterWeld = (clusterRefs) => {
      const live = clusterRefs.map((v) => ({
        pi: v.pi,
        vi: v.vi,
        x: scene.polylines[v.pi].points[v.vi][0],
        y: scene.polylines[v.pi].points[v.vi][1]
      }));
      let cx = live.reduce((acc, v) => acc + v.x, 0) / live.length;
      let cy = live.reduce((acc, v) => acc + v.y, 0) / live.length;

      if (live.length === 2 && live[0].pi !== live[1].pi) {
        const l0 = getSingleIncidentSegment(scene, live[0].pi, live[0].vi);
        const l1 = getSingleIncidentSegment(scene, live[1].pi, live[1].vi);
        if (l0 && l1) {
          const hit = intersectLines(l0.p, l0.d, l1.p, l1.d);
          if (hit && Math.hypot(hit.x - cx, hit.y - cy) <= maxOffset * 1.65) {
            cx = hit.x;
            cy = hit.y;
          }
        }
      }

      cx = r4(clamp01(cx));
      cy = r4(clamp01(cy));
      if (!canMoveCluster(scene, live, cx, cy, tokens, tokenClearance)) return;
      for (const v of live) {
        const prev = scene.polylines[v.pi].points[v.vi];
        if (prev[0] !== cx || prev[1] !== cy) {
          scene.polylines[v.pi].points[v.vi] = [cx, cy];
          sceneWelded++;
        }
      }
    };

    for (const cluster of preCornerClusters) {
      applyClusterWeld(cluster);
    }

    // Stage B1b: Weld any remaining structural vertices that moved within weldRadius
    const postVerts = [];
    for (const pm of polyMeta) {
      const pl = scene.polylines[pm.pi];
      for (let vi = 0; vi < pl.points.length; vi++) {
        postVerts.push({ pi: pm.pi, vi, x: pl.points[vi][0], y: pl.points[vi][1] });
      }
    }
    for (const cluster of buildVertexClusters(postVerts, weldRadius)) {
      applyClusterWeld(cluster);
    }

    // Stage B2a: Re-project pre-snap T-junction bindings onto their snapped host segments
    const weldedEndpoints = new Set();
    for (const tj of preTJunctions) {
      const pl = scene.polylines[tj.pi];
      const hostPl = scene.polylines[tj.hostPi];
      const hostSeg = polyMeta.find((m) => m.pi === tj.hostPi)?.segs[tj.hostSegIdx];
      if (!hostSeg) continue;
      const a = hostPl.points[hostSeg.aIdx];
      const b = hostPl.points[hostSeg.bIdx];
      const ep = pl.points[tj.epi];
      const hit = distPtToSeg(ep[0], ep[1], a[0], a[1], b[0], b[1]);
      if (hit.dist > maxOffset * 1.65) continue;
      const tx = r4(clamp01(hit.cx));
      const ty = r4(clamp01(hit.cy));
      const neighborIdx = tj.epi === 0 ? 1 : pl.points.length - 2;
      const nb = pl.points[neighborIdx];
      if (!violatesTokenClearance(tx, ty, nb[0], nb[1], tokens, tokenClearance)) {
        if (ep[0] !== tx || ep[1] !== ty) {
          pl.points[tj.epi] = [tx, ty];
          sceneWelded++;
        }
        weldedEndpoints.add(`${tj.pi}:${tj.epi}`);
      }
    }

    // Stage B2b: T-junction weld for any remaining open polyline endpoints within weldRadius
    for (const pm of polyMeta) {
      const pl = scene.polylines[pm.pi];
      if (pl.closed) continue;
      const lastPtIdx = pl.points.length - 1;
      const isManClosed =
        pl.points.length >= 4 &&
        Math.hypot(pl.points[0][0] - pl.points[lastPtIdx][0], pl.points[0][1] - pl.points[lastPtIdx][1]) <= weldRadius;
      if (isManClosed) continue;
      const endpoints = [0, lastPtIdx];
      for (const epi of endpoints) {
        if (weldedEndpoints.has(`${pm.pi}:${epi}`)) continue;
        const ep = pl.points[epi];
        let bestHit = null;
        for (const opm of polyMeta) {
          if (opm.pi === pm.pi) continue;
          const opl = scene.polylines[opm.pi];
          for (const s of getPolylineSegments(opl)) {
            const a = opl.points[s.aIdx];
            const b = opl.points[s.bIdx];
            const hit = distPtToSeg(ep[0], ep[1], a[0], a[1], b[0], b[1]);
            if (hit.dist > 1e-6 && hit.dist <= weldRadius && hit.t > 0.01 && hit.t < 0.99) {
              if (!bestHit || hit.dist < bestHit.dist) bestHit = hit;
            }
          }
        }
        if (!bestHit) continue;
        const tx = r4(clamp01(bestHit.cx));
        const ty = r4(clamp01(bestHit.cy));
        const neighborIdx = epi === 0 ? 1 : pl.points.length - 2;
        const nb = pl.points[neighborIdx];
        if (!violatesTokenClearance(tx, ty, nb[0], nb[1], tokens, tokenClearance)) {
          pl.points[epi] = [tx, ty];
          sceneWelded++;
        }
      }
    }

    // Stage C: Re-project inline openings strictly onto their snapped host segments
    for (const pm of polyMeta) {
      const pl = scene.polylines[pm.pi];
      if (!Array.isArray(pl.openings) || pm.bindings.length === 0) continue;
      for (const bObj of pm.bindings) {
        const seg = pm.segs[bObj.segIdx];
        if (!seg) continue;
        const a = pl.points[seg.aIdx];
        const b = pl.points[seg.bIdx];
        const op = pl.openings[bObj.oi];
        if (!op) continue;
        const pFrom = [r4(a[0] + (b[0] - a[0]) * bObj.t0), r4(a[1] + (b[1] - a[1]) * bObj.t0)];
        const pTo = [r4(a[0] + (b[0] - a[0]) * bObj.t1), r4(a[1] + (b[1] - a[1]) * bObj.t1)];
        if (bObj.usePoints) {
          op.points = [pFrom, pTo];
        } else {
          op.from = pFrom;
          op.to = pTo;
        }
      }
    }

    if (sceneSnapped > 0 || sceneWelded > 0 || sceneUnaligned > 0) {
      byScene[sceneKey] = {
        snappedSegments: sceneSnapped,
        weldedVertices: sceneWelded,
        unalignedSegments: sceneUnaligned
      };
      totalSnapped += sceneSnapped;
      totalWelded += sceneWelded;
      totalUnaligned += sceneUnaligned;
    }
  }

  return {
    spec,
    snappedSegments: totalSnapped,
    weldedVertices: totalWelded,
    unalignedSegments: totalUnaligned,
    byScene
  };
}
