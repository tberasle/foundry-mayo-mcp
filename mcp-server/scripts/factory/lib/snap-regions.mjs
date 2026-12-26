/**
 * Deterministic Space/Orbit Celestial-Body Teleport Region Snapper (--snap-regions).
 *
 * Refines LLM-authored normalized ellipse teleport zones on space/orbit/system maps by
 * locking them onto the nearest foreground celestial body (planet, moon, station) while
 * excluding viewport bezels/frames and faint nebula wash.
 *
 * Also nudges any co-located GM map note (within 0.025 of the old zone center) by the
 * same (dx, dy) so labels stay aligned with the snapped teleport zone.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findRepoRoot } from "./catalogs.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SNAP_REGIONS_PS1_PATH = path.resolve(__dirname, "..", "snap-regions.ps1");

function r4(n) {
  return Math.round(n * 10000) / 10000;
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function isSpaceScene(scene) {
  if (!scene || typeof scene !== "object") return false;
  if (scene.role === "orbit" || scene.role === "system") return true;
  if (scene.tier === "SPACE-PLANET" || scene.tier === "SPACE-SYSTEM") return true;
  return false;
}

function isNormalizedEllipse(zone) {
  if (!zone || typeof zone !== "object") return false;
  if (zone.type !== "ellipse") return false;
  if ((zone.coordMode ?? "normalized") !== "normalized") return false;
  return (
    typeof zone.x === "number" &&
    typeof zone.y === "number" &&
    typeof zone.radiusX === "number" &&
    typeof zone.radiusY === "number"
  );
}

function zoneToHalfExtents(zone) {
  if (!zone || typeof zone !== "object") return null;
  if (zone.type === "ellipse") {
    return { x: zone.x, y: zone.y, rx: zone.radiusX, ry: zone.radiusY };
  }
  if (zone.type === "rectangle" || zone.type === "rect") {
    return { x: zone.x, y: zone.y, rx: (zone.width ?? 0.08) / 2, ry: (zone.height ?? 0.08) / 2 };
  }
  return null;
}

function zonesOverlap(a, b) {
  if (!a || !b) return false;
  return (
    Math.abs(a.x - b.x) < a.rx + b.rx &&
    Math.abs(a.y - b.y) < a.ry + b.ry
  );
}

function runRegionSampler(requests) {
  if (process.platform !== "win32" || requests.length === 0 || !fs.existsSync(SNAP_REGIONS_PS1_PATH)) {
    return null;
  }
  const tmpFile = path.join(os.tmpdir(), `foundry-snap-regions-${process.pid}-${Date.now()}.json`);
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(requests), "utf8");
    const stdout = execFileSync(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SNAP_REGIONS_PS1_PATH, "-RequestJsonPath", tmpFile],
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
 * Snaps normalized ellipse teleport zones on orbit/system maps onto foreground celestial bodies.
 */
export function snapRegionsToBodies(rawSpec, options = {}) {
  const spec = structuredClone(rawSpec);
  const repoRoot = options.repoRoot ?? findRepoRoot();
  const byScene = {};
  const warnings = [];
  let totalSnapped = 0;
  let totalNudgedNotes = 0;

  if (options.skipFiles || process.platform !== "win32") {
    return { spec, snappedRegions: 0, nudgedNotes: 0, byScene, warnings };
  }

  const sceneByKey = new Map();
  for (const s of spec.scenes ?? []) {
    if (s?.key) sceneByKey.set(s.key, s);
  }

  const reqByScene = new Map(); // sceneKey -> { scene, imgPath, targets: [] }
  const allZonesByScene = new Map(); // sceneKey -> [{ id, zone }]
  const trackZone = (sceneKey, id, zone) => {
    if (!sceneKey || !zone || (zone.coordMode ?? "normalized") !== "normalized") return;
    const box = zoneToHalfExtents(zone);
    if (!box) return;
    if (!allZonesByScene.has(sceneKey)) allZonesByScene.set(sceneKey, []);
    allZonesByScene.get(sceneKey).push({ id, zone, box });
  };
  const addTarget = (sceneKey, id, zoneRef, label, linkObj = null) => {
    trackZone(sceneKey, id, zoneRef);
    const scene = sceneByKey.get(sceneKey);
    if (!isSpaceScene(scene) || !scene?.localMapPath) return;
    if (!isNormalizedEllipse(zoneRef)) return;
    if (
      linkObj?.lockZone === true ||
      linkObj?.snap === false ||
      zoneRef.lockZone === true ||
      zoneRef.snap === false
    ) {
      return;
    }
    const imgPath = path.isAbsolute(scene.localMapPath)
      ? scene.localMapPath
      : path.resolve(repoRoot, scene.localMapPath);
    if (!fs.existsSync(imgPath)) return;

    if (!reqByScene.has(sceneKey)) {
      reqByScene.set(sceneKey, { scene, imgPath, targets: [] });
    }
    reqByScene.get(sceneKey).targets.push({
      id,
      zoneRef,
      label,
      origX: zoneRef.x,
      origY: zoneRef.y,
      x: zoneRef.x,
      y: zoneRef.y,
      radiusX: zoneRef.radiusX,
      radiusY: zoneRef.radiusY
    });
  };

  for (let i = 0; i < (spec.links ?? []).length; i++) {
    const link = spec.links[i];
    if (!link || typeof link !== "object") continue;
    if (link.fromSceneKey && link.fromZone) {
      addTarget(link.fromSceneKey, `link:${i}:from`, link.fromZone, link.fromName || `${link.fromSceneKey} -> ${link.toSceneKey}`, link);
    }
    if (link.toSceneKey && link.toZone) {
      addTarget(link.toSceneKey, `link:${i}:to`, link.toZone, link.toName || `${link.toSceneKey} -> ${link.fromSceneKey}`, link);
    }
  }

  if (spec.sector?.mawPortalLink?.fromSceneKey && spec.sector?.mawPortalLink?.fromZone) {
    const ml = spec.sector.mawPortalLink;
    addTarget(ml.fromSceneKey, "mawPortal:from", ml.fromZone, ml.fromName || "Maw Portal Vortex", ml);
  }
  if (spec.sector?.sectorLink?.toSceneKey && spec.sector?.sectorLink?.toZone) {
    const sl = spec.sector.sectorLink;
    trackZone(sl.toSceneKey, "sectorLink:to", sl.toZone);
  }

  if (reqByScene.size === 0) {
    return { spec, snappedRegions: 0, nudgedNotes: 0, byScene, warnings };
  }

  const requests = [...reqByScene.entries()].map(([key, info]) => ({
    key,
    imagePath: info.imgPath,
    regions: info.targets.map((t) => ({
      id: t.id,
      x: t.x,
      y: t.y,
      radiusX: t.radiusX,
      radiusY: t.radiusY
    }))
  }));

  const samplerOut = runRegionSampler(requests);
  if (!samplerOut?.ok || !samplerOut.scenes) {
    return { spec, snappedRegions: 0, nudgedNotes: 0, byScene, warnings };
  }

  const nudgedNoteKeys = new Set();

  for (const [sceneKey, info] of reqByScene.entries()) {
    const { scene, targets } = info;
    const resultsList = samplerOut.scenes[sceneKey] ?? [];
    const resMap = new Map(resultsList.map((r) => [r.id, r]));

    let sceneSnapped = 0;
    let sceneNudged = 0;

    for (const t of targets) {
      const res = resMap.get(t.id);
      if (!res) continue;

      if (res.accepted) {
        const sceneZones = allZonesByScene.get(sceneKey) ?? [];
        const selfEntry = sceneZones.find((z) => z.id === t.id);
        const others = sceneZones.filter((z) => z.id !== t.id);
        const origBox = { x: t.origX, y: t.origY, rx: t.radiusX, ry: t.radiusY };
        const introducesNewOverlap = (candBox) =>
          others.some((o) => !zonesOverlap(origBox, o.box) && zonesOverlap(candBox, o.box));

        const candWithResize =
          typeof res.newRadiusX === "number" && typeof res.newRadiusY === "number"
            ? { x: res.newX, y: res.newY, rx: res.newRadiusX, ry: res.newRadiusY }
            : null;
        const candCenterOnly = { x: res.newX, y: res.newY, rx: t.radiusX, ry: t.radiusY };

        let chosenBox = null;
        if (candWithResize && !introducesNewOverlap(candWithResize)) {
          chosenBox = candWithResize;
        } else if (!introducesNewOverlap(candCenterOnly)) {
          chosenBox = candCenterOnly;
        }

        if (chosenBox) {
          const maxDrift = typeof options.maxDrift === "number" ? options.maxDrift : 0.13;
          const dx = chosenBox.x - t.origX;
          const dy = chosenBox.y - t.origY;
          const drift = Math.hypot(dx, dy);
          if (drift > maxDrift) {
            warnings.push(
              `Space ellipse "${t.label}" on scene "${sceneKey}" refused snap (drift ${r4(drift)} > maxDrift ${maxDrift}); keeping authored (${t.origX}, ${t.origY}).`
            );
            continue;
          }
          t.zoneRef.x = r4(chosenBox.x);
          t.zoneRef.y = r4(chosenBox.y);
          t.zoneRef.radiusX = r4(chosenBox.rx);
          t.zoneRef.radiusY = r4(chosenBox.ry);
          if (selfEntry) selfEntry.box = chosenBox;
          sceneSnapped++;
          totalSnapped++;

          // Nudge co-located GM map note(s) within 0.025 of old zone center
          const notes = Array.isArray(scene.notes) ? scene.notes : [];
          for (let ni = 0; ni < notes.length; ni++) {
            const nKey = `${sceneKey}:${ni}`;
            if (nudgedNoteKeys.has(nKey)) continue;
            const note = notes[ni];
            if (typeof note?.x !== "number" || typeof note?.y !== "number") continue;
            if (Math.hypot(note.x - t.origX, note.y - t.origY) <= 0.025) {
              note.x = r4(clamp(note.x + dx, 0.02, 0.98));
              note.y = r4(clamp(note.y + dy, 0.02, 0.98));
              nudgedNoteKeys.add(nKey);
              sceneNudged++;
              totalNudgedNotes++;
            }
          }
        }
      }

      if (typeof res.snappedCoverage === "number" && res.snappedCoverage < 0.12) {
        warnings.push(
          `Space ellipse "${t.label}" on scene "${sceneKey}" (${t.zoneRef.x}, ${t.zoneRef.y}) has low foreground coverage (${res.snappedCoverage}); verify manually in QA overlay.`
        );
      }
    }

    if (sceneSnapped > 0 || sceneNudged > 0) {
      byScene[sceneKey] = { snappedRegions: sceneSnapped, nudgedNotes: sceneNudged };
    }
  }

  return {
    spec,
    snappedRegions: totalSnapped,
    nudgedNotes: totalNudgedNotes,
    byScene,
    warnings
  };
}
