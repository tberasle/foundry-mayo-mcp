#!/usr/bin/env node
/**
 * Deterministic Gate 2 Review Markdown & Artifact Generator.
 *
 * Reads a validated system-spec.json (or ship-spec.json) and generates in <1s (0 LLM tokens):
 *   1. Per-map .md pages (00_*.md .. 0N_*.md) in campaign-notes/systems/<slug>/ (or ship-interiors/<mfg>/<slug>/)
 *   2. Master README.md index in the same folder
 *   3. Optional Interactive Review Artifact in --artifact-dir with staged map/portrait/token copies
 *
 * Usage:
 *   node mcp-server/scripts/factory/build-review.mjs <specPath> [--artifact-dir <dir>] [--skip-validate] [--skip-files] [--allow-custom-audio]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getImageDimensions } from "../../dist/image-utils.js";
import { assembleBlueprint } from "./assemble-spec.mjs";
import { findRepoRoot, LIGHT_PRESET_SPECS, NOTE_PRESET_SPECS } from "./lib/catalogs.mjs";
import { getOutputDir, hashFileSha256, readJsonFile, toPosixPath, writeJsonAtomic } from "./lib/manifest.mjs";
import { collectSpecRefRegistry, renderRefsForMarkdown } from "./lib/refs.mjs";
import { normalizeBlueprint, validateBlueprint } from "./lib/schema.mjs";
import crypto from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QA_OVERLAY_SCRIPT = path.join(__dirname, "render-qa-overlay.ps1");

const DISP_LABEL = {
  "-1": "`hostile (-1)`",
  "0": "`neutral (0)`",
  "1": "`friendly (1)`"
};

function fmtCoords(x, y) {
  if (typeof x !== "number" || typeof y !== "number") return "—";
  return `(${x.toFixed(2)}, ${y.toFixed(2)})`;
}

function fileUrl(absPath) {
  return pathToFileURL(path.resolve(absPath)).href;
}

function formatFileSizeMb(absPath) {
  try {
    const bytes = fs.statSync(absPath).size;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  } catch {
    return "n/a";
  }
}

function getLocalDimsLabel(relPath, repoRoot, scene = null) {
  if (!relPath) {
    return scene?.mode === "import" ? "Compendium Template" : "n/a";
  }
  const abs = path.isAbsolute(relPath) ? relPath : path.join(repoRoot, relPath);
  if (!fs.existsSync(abs)) return "missing";
  try {
    const dims = getImageDimensions(fs.readFileSync(abs));
    const size = formatFileSizeMb(abs);
    return dims ? `${dims.width}×${dims.height} (${size})` : size;
  } catch {
    return "unreadable";
  }
}

function buildFolderTree(spec) {
  const paths = new Set();
  if (spec.rootFolder) paths.add(spec.rootFolder);
  for (const f of spec.folders ?? []) if (f?.path) paths.add(f.path);
  for (const s of spec.scenes ?? []) if (s.folderPath) paths.add(s.folderPath);
  for (const a of spec.actors ?? []) if (a.folderPath) paths.add(a.folderPath);
  for (const j of spec.journals ?? []) if (j.folderPath) paths.add(j.folderPath);
  for (const rt of spec.rollTables ?? []) if (rt.folderPath) paths.add(rt.folderPath);
  if (spec.playlist?.folderPath) paths.add(spec.playlist.folderPath);

  const root = {};
  for (const p of [...paths].sort()) {
    let cur = root;
    for (const seg of p.split("/").filter(Boolean)) {
      if (!cur[seg]) cur[seg] = {};
      cur = cur[seg];
    }
  }

  const lines = [];
  const walk = (node, prefix) => {
    const keys = Object.keys(node);
    keys.forEach((k, i) => {
      const isLast = i === keys.length - 1;
      const connector = prefix === "" ? "" : isLast ? "└── " : "├── ";
      lines.push(`${prefix}${connector}${k}`);
      const nextPrefix = prefix === "" ? "" : prefix + (isLast ? "    " : "│   ");
      walk(node[k], nextPrefix === "" && prefix === "" ? "    " : nextPrefix);
    });
  };
  // Cleaner tree rendering
  const rootKeys = Object.keys(root);
  lines.length = 0;
  const render = (node, indent, isTop) => {
    const keys = Object.keys(node);
    keys.forEach((k, i) => {
      const last = i === keys.length - 1;
      if (isTop) {
        lines.push(k);
        render(node[k], "", false);
      } else {
        lines.push(`${indent}${last ? "└── " : "├── "}${k}`);
        render(node[k], `${indent}${last ? "    " : "│   "}`, false);
      }
    });
  };
  if (rootKeys.length > 0) render(root, "", true);
  return lines.join("\n");
}

function summarizePolylines(scene) {
  const counts = {};
  let totalSegs = scene.walls?.length ?? 0;
  for (const pl of scene.polylines ?? []) {
    const t = pl.type ?? "wall";
    const pts = pl.points?.length ?? 0;
    const segs = pts >= 2 ? pts - 1 + (pl.closed && pts >= 3 ? 1 : 0) : 0;
    counts[t] = (counts[t] ?? 0) + segs;
    totalSegs += segs;
  }
  if (scene.walls?.length) counts.legacy = (counts.legacy ?? 0) + scene.walls.length;
  if (totalSegs === 0) return "None (open space map).";
  return `${totalSegs} segments (` + Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(", ") + ")";
}

function summarizeLights(scene) {
  const base = `\`darkness: ${scene.darkness ?? 0}\`, \`globalLight: ${scene.globalLight !== false}\``;
  if (!scene.lights?.length) return base;
  const byPreset = {};
  for (const l of scene.lights) {
    const key = l.preset || "custom";
    byPreset[key] = (byPreset[key] ?? 0) + 1;
  }
  return `${base} — ${scene.lights.length} lights (` + Object.entries(byPreset).map(([k, v]) => `${k}: ${v}`).join(", ") + ")";
}

function renderSceneBody(scene, spec, registry, repoRoot, { embedImagePath, includeHeaderMeta = true }) {
  const lines = [];
  const sceneByKey = new Map(spec.scenes.map((s) => [s.key, s]));
  const actorByKey = new Map(spec.actors.map((a) => [a.key, a]));

  if (includeHeaderMeta) {
    const dims = getLocalDimsLabel(scene.localMapPath, repoRoot, scene);
    const targetDims = scene.sceneDims
      ? `${scene.sceneDims.width}×${scene.sceneDims.height}`
      : dims.split(" ")[0];
    const gridLabel =
      scene.gridType === 0
        ? `gridless, ${scene.gridDistance ?? 1} ${scene.gridUnits ?? "AU"}`
        : `${scene.gridDistance ?? 5} ${scene.gridUnits ?? "ft"}`;
    const weatherPart = scene.weather ? `, weather \`${scene.weather}\`` : "";
    lines.push(
      `> **${spec.kind === "ship-interior" ? "Ship" : "System"}:** \`${spec.name}\` | **Role:** \`${scene.role || "surface"}\` | **Tier:** \`${scene.tier || "M"}\`  `,
      `> **Foundry Target Folder:** \`${scene.folderPath}\` (\`navigation: ${Boolean(scene.navigation)}\`)  `,
      `> **Resolution / Foundry Scene:** \`${dims}\` → \`${targetDims}\` (${gridLabel}, darkness \`${scene.darkness ?? 0}\`, globalLight \`${scene.globalLight !== false}\`${weatherPart})`,
      ""
    );
  }

  if (embedImagePath) {
    lines.push(`![${scene.name}](${embedImagePath})`, "", "---", "");
  }

  // Plot Points
  if (scene.hooks && (scene.hooks.primary || scene.hooks.conflict || scene.hooks.campaignTieIn)) {
    lines.push("## Plot Points & Narrative Hooks");
    if (scene.hooks.primary) lines.push(`- **Primary Hook:** ${renderRefsForMarkdown(scene.hooks.primary, registry)}`);
    if (scene.hooks.conflict) lines.push(`- **Local Conflict / Twist:** ${renderRefsForMarkdown(scene.hooks.conflict, registry)}`);
    if (scene.hooks.campaignTieIn) lines.push(`- **Campaign Tie-In:** ${renderRefsForMarkdown(scene.hooks.campaignTieIn, registry)}`);
    lines.push("", "---", "");
  }

  // Optional SAVE Encounter Prep
  if (scene.save && typeof scene.save === "object" && !Array.isArray(scene.save)) {
    const saveEntries = [
      ["stakes", "S — Stakes"],
      ["action", "A — Action"],
      ["visceral", "V — Visceral Details"],
      ["escalations", "E — Escalations"]
    ];
    const saveLines = [];
    if (typeof scene.save.summary === "string" && scene.save.summary.trim()) {
      saveLines.push(renderRefsForMarkdown(scene.save.summary.trim(), registry), "");
    }
    for (const [key, label] of saveEntries) {
      const val = scene.save[key];
      if (typeof val === "string" && val.trim()) {
        saveLines.push(`- **${label}:** ${renderRefsForMarkdown(val.trim(), registry)}`);
      } else if (Array.isArray(val)) {
        const items = val.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim());
        if (items.length === 1) {
          saveLines.push(`- **${label}:** ${renderRefsForMarkdown(items[0], registry)}`);
        } else if (items.length > 1) {
          saveLines.push(`- **${label}:**`);
          for (const item of items) {
            saveLines.push(`  - ${renderRefsForMarkdown(item, registry)}`);
          }
        }
      }
    }
    if (saveLines.length > 0) {
      lines.push("## Encounter Prep (SAVE)", ...saveLines, "", "---", "");
    }
  }

  // Optional Reactive Regions & Scene State Cues (Wave 2)
  if ((scene.regions?.length ?? 0) > 0 || (scene.cues?.length ?? 0) > 0) {
    lines.push("## Reactive Regions & Scene Cues");
    if ((scene.regions?.length ?? 0) > 0) {
      for (const reg of scene.regions) {
        const pType = reg.preset?.type ?? "custom";
        const tag = reg.regionTag || reg.cueTag ? ` [tag: \`${reg.regionTag || reg.cueTag}\`]` : "";
        const autoNote = reg.autoDerived ? " *(auto-derived from closed walls)*" : "";
        lines.push(`- **Region — ${reg.name}** (\`${pType}\`)${tag}${autoNote}`);
      }
    }
    if ((scene.cues?.length ?? 0) > 0) {
      for (const cue of scene.cues) {
        const parts = [];
        if (cue.darkness !== undefined) parts.push(`darkness=${cue.darkness}`);
        if (cue.lights?.length) parts.push(`${cue.lights.length} light rule(s)`);
        if (cue.doors?.length) parts.push(`${cue.doors.length} door rule(s)`);
        if (cue.tokens?.length) parts.push(`${cue.tokens.length} token rule(s)`);
        if (cue.playlistTrack) parts.push(`music="${cue.playlistTrack}"`);
        lines.push(
          `- **Cue — ${cue.label || cue.key}** (\`${cue.key}\`): ${parts.join(", ") || "narrative trigger"}${cue.description ? ` — ${cue.description}` : ""}`
        );
      }
    }
    lines.push("", "---", "");
  }

  // Start Area & Traversal
  const touchingLinks = spec.links.filter(
    (l) => l.fromSceneKey === scene.key || l.toSceneKey === scene.key
  );
  const sectorLink =
    spec.sector?.sectorLink?.toSceneKey === scene.key ? spec.sector.sectorLink : null;
  const mawPortalLink =
    spec.sector?.mawPortalLink?.fromSceneKey === scene.key ? spec.sector.mawPortalLink : null;
  const startNote = scene.notes.find((n) => n.preset === "start");
  if (scene.startArea || startNote || touchingLinks.length > 0 || sectorLink || mawPortalLink) {
    lines.push("## Start Area & Scene Traversal");
    if (scene.startArea) {
      lines.push(
        `- **Start Area (\`icons/svg/up.svg\`, green):** \`${scene.startArea.label || "Start"}\` ${fmtCoords(scene.startArea.x, scene.startArea.y)}${scene.startArea.description ? ` — ${renderRefsForMarkdown(scene.startArea.description, registry)}` : ""}`
      );
    } else if (startNote) {
      lines.push(
        `- **Start Area (\`icons/svg/up.svg\`, green):** \`${startNote.label}\` ${fmtCoords(startNote.x, startNote.y)}${startNote.description ? ` — ${renderRefsForMarkdown(startNote.description, registry)}` : ""}`
      );
    }
    if (touchingLinks.length > 0 || sectorLink || mawPortalLink) {
      lines.push("- **Outbound / Return Links (`foundry_link_scenes`, bidirectional):**");
      if (sectorLink) {
        lines.push(
          `  - \`${scene.name}\` ↔ \`${spec.sector.sectorName || spec.sector.sectorSlug} Star-Chart\` (\`ship-to-ship\`)`
        );
      }
      if (mawPortalLink) {
        lines.push(
          `  - **Maw Portal Vortex (\`ship-to-ship\`, golden portal):** \`${scene.name}\` ${fmtCoords(mawPortalLink.fromZone?.x, mawPortalLink.fromZone?.y)} → \`${spec.sector.sectorName || spec.sector.sectorSlug} Star-Chart\` — *${mawPortalLink.fromName || "Enter Maw Portal (Inter-Sector Transit)"}*`
        );
      }
      for (const l of touchingLinks) {
        const fromName = l.fromSceneKey ? (sceneByKey.get(l.fromSceneKey)?.name ?? l.fromSceneKey) : l.fromSceneId;
        const toName = l.toSceneKey ? (sceneByKey.get(l.toSceneKey)?.name ?? l.toSceneKey) : l.toSceneId;
        const label = l.fromName || l.toName ? ` — *${l.fromName || l.toName}*` : "";
        lines.push(`  - \`${fromName}\` ↔ \`${toName}\` (\`${l.transitMode}\`)${label}`);
      }
    }
    lines.push("", "---", "");
  }

  // Tokens
  lines.push("## Scene Cast & Planned Token Placements");
  if (scene.tokens.length === 0) {
    lines.push("*No tokens placed — open navigation/empty scene.*");
  } else {
    lines.push("| Token Display Name | Base Actor | Source | Coords `(x, y)` | Disposition | Hidden? | Role / Behavior |");
    lines.push("| :--- | :--- | :--- | :--- | :--- | :---: | :--- |");
    for (const t of scene.tokens) {
      const actor = t.actorKey ? actorByKey.get(t.actorKey) : null;
      const baseName = actor?.name ?? t.actorName ?? t.actorId ?? "—";
      const displayName = t.name || baseName;
      const sourceLabel = actor
        ? actor.mode === "custom"
          ? actor.archive?.enabled
            ? "**Custom Reusable**"
            : "**Custom**"
          : `Reused (\`cat ${actor.category ?? 1}\`)`
        : "World Actor";
      const disp = DISP_LABEL[String(t.disposition ?? actor?.disposition ?? 0)] ?? `\`${t.disposition}\``;
      const hidden = t.hidden ? "`true`" : "`false`";
      const role = t.role ? renderRefsForMarkdown(t.role, registry) : "—";
      lines.push(`| ${displayName} | ${baseName} | ${sourceLabel} | ${fmtCoords(t.x, t.y)} | ${disp} | ${hidden} | ${role} |`);
    }
  }
  lines.push("", "---", "");

  // Hidden GM Map Notes
  lines.push("## Summary of Hidden GM Map Notes (`default: 0`)");
  const areas = scene.notes.filter((n) => (n.preset ?? "area") === "area");
  const loots = scene.notes.filter((n) => n.preset === "loot");
  const others = scene.notes.filter((n) => ["hazard", "encounter", "secret"].includes(n.preset));

  if (areas.length > 0) {
    lines.push("", "### Area Labels (`icons/svg/book.svg`, cyan)", "| Pin Label | Coords `(x, y)` | Summary & Tactical Notes |", "| :--- | :--- | :--- |");
    for (const n of areas) {
      lines.push(`| ${n.label} | ${fmtCoords(n.x, n.y)} | ${renderRefsForMarkdown(n.description ?? "", registry).replace(/\n+/g, " ")} |`);
    }
  }
  if (loots.length > 0) {
    lines.push("", "### Seeded Loot (`icons/svg/chest.svg`, gold)", "| Cache Name | Coords `(x, y)` | Discovery / Lock DC | Contents |", "| :--- | :--- | :--- | :--- |");
    for (const n of loots) {
      const contents = n.contentsSummary || renderRefsForMarkdown(n.description ?? "", registry).replace(/\n+/g, " ");
      lines.push(`| ${n.label} | ${fmtCoords(n.x, n.y)} | ${n.dc || "—"} | ${contents} |`);
    }
  }
  if (others.length > 0) {
    lines.push("", "### Hazards, Encounter Triggers & Secrets");
    for (const n of others) {
      const tag =
        n.preset === "hazard"
          ? "**Hazard (`hazard.svg`, orange)**"
          : n.preset === "encounter"
            ? "**Encounter (`skull.svg`, red)**"
            : "**Secret (`padlock.svg`, violet)**";
      lines.push(`- ${tag} — \`${n.label}\` ${fmtCoords(n.x, n.y)}: ${renderRefsForMarkdown(n.description ?? "", registry).replace(/\n+/g, " ")}`);
    }
  }
  if (areas.length === 0 && loots.length === 0 && others.length === 0 && !startNote) {
    lines.push("*No hidden GM map notes defined.*");
  }
  lines.push("", "---", "");

  // Walls, Lighting, Audio & Music
  lines.push("## Planned Walls, Lighting, Spatial Audio & Music");
  lines.push(`- **Walls:** ${summarizePolylines(scene)}`);
  lines.push(`- **Lighting:** ${summarizeLights(scene)}`);
  if (scene.weather) lines.push(`- **Weather Overlay:** \`${scene.weather}\``);
  if (scene.sounds.length > 0) {
    lines.push("- **Spatial Audio:**");
    for (const snd of scene.sounds) {
      const fname = path.posix.basename(snd.path);
      lines.push(`  - \`${fname}\` at ${fmtCoords(snd.x, snd.y)}, \`radius: ${snd.radius ?? 40}\`, \`volume: ${snd.volume ?? 0.2}\`, \`walls: ${snd.walls !== false}\``);
    }
  } else {
    lines.push("- **Spatial Audio:** None");
  }
  if (scene.musicTrack) {
    const tr = spec.playlist?.sounds?.find((s) => s.name === scene.musicTrack);
    lines.push(`- **Background Music:** \`${scene.musicTrack}\`${tr ? ` (\`${path.posix.basename(tr.path)}\`, volume \`${tr.volume ?? 0.15}\`)` : ""}`);
  } else {
    lines.push("- **Background Music:** None");
  }

  return lines.join("\n");
}

function copyAssetStaged(relPath, repoRoot, artifactDir, prefix) {
  if (!relPath) return null;
  const abs = path.isAbsolute(relPath) ? relPath : path.join(repoRoot, relPath);
  if (!fs.existsSync(abs)) return null;
  fs.mkdirSync(artifactDir, { recursive: true });
  const destName = prefix ? `${prefix}_${path.basename(abs)}` : path.basename(abs);
  const destAbs = path.join(artifactDir, destName);
  fs.copyFileSync(abs, destAbs);
  return { destName, destAbs, destPosix: toPosixPath(destAbs) };
}

/**
 * Extracts normalized visual QA overlay payload (walls, lights, tokens, notes, startArea, regions) for a scene.
 */
export function buildSceneOverlayPayload(scene, spec, repoRoot) {
  const actorByKey = new Map((spec.actors ?? []).map((a) => [a.key, a]));
  let imgDims = null;
  if (scene.localMapPath) {
    const absMap = path.isAbsolute(scene.localMapPath)
      ? scene.localMapPath
      : path.join(repoRoot, scene.localMapPath);
    try {
      if (fs.existsSync(absMap)) imgDims = getImageDimensions(fs.readFileSync(absMap));
    } catch {
      imgDims = null;
    }
  }

  const regions = [];
  for (const l of spec.links ?? []) {
    if (l.fromSceneKey === scene.key && l.fromZone) {
      regions.push({
        label: l.fromName || `→ ${l.toSceneKey || l.toSceneId}`,
        color: l.color || "#38bdf8",
        zone: l.fromZone
      });
    }
    if (l.toSceneKey === scene.key && l.toZone && l.bidirectional !== false) {
      regions.push({
        label: l.toName || `→ ${l.fromSceneKey || l.fromSceneId}`,
        color: l.color || "#38bdf8",
        zone: l.toZone
      });
    }
  }
  if (spec.sector?.sectorLink?.toSceneKey === scene.key && spec.sector.sectorLink.toZone) {
    regions.push({
      label: spec.sector.sectorLink.toName || "Sector Return",
      color: spec.sector.sectorLink.color || "#10b981",
      zone: spec.sector.sectorLink.toZone
    });
  }
  if (spec.sector?.mawPortalLink?.fromSceneKey === scene.key && spec.sector.mawPortalLink.fromZone) {
    regions.push({
      label: spec.sector.mawPortalLink.fromName || "Maw Portal",
      color: spec.sector.mawPortalLink.color || "#f59e0b",
      zone: spec.sector.mawPortalLink.fromZone
    });
  }
  const PRESET_OVERLAY_COLORS = {
    "story-trigger": "#a855f7",
    "hazard-zone": "#ef4444",
    "indoor-shelter": "#22c55e",
    "console-switch": "#06b6d4",
    "level-link": "#f59e0b"
  };
  for (const reg of scene.regions ?? []) {
    const pType = reg?.preset?.type ?? "";
    const color = reg?.color || PRESET_OVERLAY_COLORS[pType] || "#a855f7";
    for (const sh of reg?.shapes ?? []) {
      regions.push({
        label: reg.name || pType || "Region",
        color,
        dashed: true,
        zone: sh
      });
    }
  }

  const lights = (scene.lights ?? []).map((l) => {
    const base =
      (l.preset && LIGHT_PRESET_SPECS[l.preset]) ||
      { bright: 14, dim: 28, color: "#38bdf8" };
    return {
      x: l.x,
      y: l.y,
      bright: l.bright ?? base.bright,
      dim: l.dim ?? base.dim,
      color: l.color ?? base.color ?? "#38bdf8"
    };
  });

  const tokens = (scene.tokens ?? []).map((t) => {
    const actor = t.actorKey ? actorByKey.get(t.actorKey) : null;
    return {
      name: t.name || actor?.name || t.actorKey || t.actorName || "",
      x: t.x,
      y: t.y,
      disposition: t.disposition ?? actor?.disposition ?? 0,
      hidden: Boolean(t.hidden)
    };
  });

  const notes = (scene.notes ?? []).map((n) => {
    const pSpec = n.preset && NOTE_PRESET_SPECS[n.preset];
    return {
      label: n.label || "",
      preset: n.preset || "area",
      iconTint: n.iconTint || pSpec?.iconTint || "#38bdf8",
      x: n.x,
      y: n.y
    };
  });

  const hasFeatures =
    (scene.polylines?.length ?? 0) > 0 ||
    (scene.walls?.length ?? 0) > 0 ||
    lights.length > 0 ||
    tokens.length > 0 ||
    notes.length > 0 ||
    Boolean(scene.startArea) ||
    regions.length > 0;

  return {
    hasFeatures,
    payload: {
      sceneWidth: scene.sceneDims?.width ?? imgDims?.width ?? 2000,
      sceneHeight: scene.sceneDims?.height ?? imgDims?.height ?? 2000,
      gridDistance: scene.gridDistance ?? 5,
      gridSize: scene.gridSize ?? 100,
      polylines: scene.polylines ?? [],
      walls: scene.walls ?? [],
      lights,
      tokens,
      notes,
      startArea: scene.startArea ?? null,
      regions
    }
  };
}

function renderQaOverlayForScene(scene, spec, repoRoot, artifactDir, qaCache = null) {
  if (process.platform !== "win32" || !fs.existsSync(QA_OVERLAY_SCRIPT) || !scene.localMapPath) return null;
  const absMap = path.isAbsolute(scene.localMapPath)
    ? scene.localMapPath
    : path.join(repoRoot, scene.localMapPath);
  if (!fs.existsSync(absMap)) return null;

  const { hasFeatures, payload } = buildSceneOverlayPayload(scene, spec, repoRoot);
  if (!hasFeatures) return null;

  fs.mkdirSync(artifactDir, { recursive: true });
  const outName = `${spec.slug}_qa_${scene.key}.jpg`;
  const outAbs = path.join(artifactDir, outName);

  const payloadJson = JSON.stringify(payload);
  const digest = crypto
    .createHash("sha256")
    .update(hashFileSha256(absMap))
    .update("|")
    .update(payloadJson)
    .digest("hex");

  if (qaCache && qaCache.entries && qaCache.entries[outName] === digest && fs.existsSync(outAbs)) {
    return {
      key: scene.key,
      label: `${scene.name} — QA Overlay`,
      destName: outName,
      destAbs: outAbs,
      destPosix: toPosixPath(outAbs),
      cached: true
    };
  }

  const tmpJson = path.join(os.tmpdir(), `foundry-qa-${spec.slug}-${scene.key}-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(tmpJson, payloadJson, "utf8");
  try {
    execFileSync(
      "powershell",
      [
        "-ExecutionPolicy", "Bypass",
        "-File", QA_OVERLAY_SCRIPT,
        "-ImagePath", absMap,
        "-OverlayJsonPath", tmpJson,
        "-OutputPath", outAbs
      ],
      { stdio: "pipe" }
    );
    if (qaCache && qaCache.entries) {
      qaCache.entries[outName] = digest;
      qaCache.dirty = true;
    }
    return {
      key: scene.key,
      label: `${scene.name} — QA Overlay`,
      destName: outName,
      destAbs: outAbs,
      destPosix: toPosixPath(outAbs),
      cached: false
    };
  } finally {
    try {
      if (fs.existsSync(tmpJson)) fs.unlinkSync(tmpJson);
    } catch {
      // ignore temp cleanup failure
    }
  }
}

function renderQaContactSheet(spec, qaOverlays, artifactDir, qaCache = null) {
  if (process.platform !== "win32" || !fs.existsSync(QA_OVERLAY_SCRIPT) || qaOverlays.length < 2) return null;
  const outName = `${spec.slug}_qa_contact_sheet.jpg`;
  const outAbs = path.join(artifactDir, outName);
  const items = qaOverlays.map((q) => ({ label: q.label, path: q.destAbs }));
  const digest = crypto
    .createHash("sha256")
    .update(items.map((it) => `${it.label}|${fs.existsSync(it.path) ? hashFileSha256(it.path) : "missing"}`).join("\n"))
    .digest("hex");

  if (qaCache && qaCache.entries && qaCache.entries[outName] === digest && fs.existsSync(outAbs)) {
    return toPosixPath(outAbs);
  }

  const tmpJson = path.join(os.tmpdir(), `foundry-qa-sheet-${spec.slug}-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(tmpJson, JSON.stringify(items), "utf8");
  try {
    execFileSync(
      "powershell",
      [
        "-ExecutionPolicy", "Bypass",
        "-File", QA_OVERLAY_SCRIPT,
        "-ContactSheetJsonPath", tmpJson,
        "-OutputPath", outAbs
      ],
      { stdio: "pipe" }
    );
    if (qaCache && qaCache.entries) {
      qaCache.entries[outName] = digest;
      qaCache.dirty = true;
    }
    return toPosixPath(outAbs);
  } catch {
    return null;
  } finally {
    try {
      if (fs.existsSync(tmpJson)) fs.unlinkSync(tmpJson);
    } catch {
      // ignore cleanup
    }
  }
}

function renderSectorTables(sectorData) {
  if (!sectorData || typeof sectorData !== "object") return [];
  const lines = [];
  const vl = sectorData.verseLocation ?? {};
  const stars = Array.isArray(sectorData.stars) ? sectorData.stars : [];
  const lanes = Array.isArray(sectorData.lanes) ? sectorData.lanes : [];
  const gates = Array.isArray(sectorData.borderGates) ? sectorData.borderGates : [];
  const factions = Array.isArray(sectorData.factions) ? sectorData.factions : [];
  const neighbors = Array.isArray(vl.neighborSectors) ? vl.neighborSectors : [];

  lines.push("## 'Verse Position");
  lines.push(`- **Sector Code:** \`${sectorData.sectorCode || "—"}\``);
  if (Array.isArray(vl.verseBox) && vl.verseBox.length > 0) {
    lines.push(`- **Verse Box:** \`[${vl.verseBox.join(", ")}]\``);
  }
  lines.push(`- **Control Type:** \`${vl.controlType || "—"}\``);
  if (Array.isArray(vl.controllingFactions) && vl.controllingFactions.length > 0) {
    lines.push(`- **Controlling Factions:** ${vl.controllingFactions.join(", ")}`);
  }
  if (neighbors.length > 0) {
    lines.push(
      `- **Neighbor Sectors:** ${neighbors.map((n) => `${n.name || n.code} (\`${n.code || "?"}\`${n.direction ? `, ${n.direction}` : ""})`).join(" · ")}`
    );
  }

  // Star Roster
  lines.push("", "---", "", `## Star Roster (${stars.length})`);
  if (stars.length === 0) {
    lines.push("*No stars defined in `sector.json`.*");
  } else {
    lines.push("| Star | Tier / Flags | Coords `(x, y)` | Status | Brief |");
    lines.push("| :--- | :--- | :--- | :--- | :--- |");
    for (const st of stars) {
      const flags = [];
      if (st.tier) flags.push(`\`${st.tier}\``);
      if (st.maw) flags.push("Maw");
      if (st.canon) flags.push("canon");
      if (st.hidden) flags.push("hidden");
      const status = st.built ? "Built" : st.unreachable ? "Unreachable" : "Planned";
      const brief = String(st.brief || st.summary || st.description || "—").replace(/\r?\n+/g, " ");
      lines.push(
        `| **${String(st.name || st.id).replace(/\s+/g, " ").trim()}** | ${flags.join(", ") || "—"} | ${fmtCoords(st.x, st.y)} | ${status} | ${brief} |`
      );
    }
  }

  // Jump-Lane Summary
  lines.push("", "---", "", `## Jump-Lane Network (${lanes.length})`);
  if (lanes.length === 0) {
    lines.push("*No jump lanes defined.*");
  } else {
    const byType = {};
    for (const lane of lanes) {
      const t = lane.type || "charted";
      byType[t] = (byType[t] ?? 0) + 1;
    }
    lines.push(
      `- **Counts by Type:** ${Object.entries(byType).map(([k, v]) => `\`${k}\`: ${v}`).join(" · ")}`
    );
    const nodeNames = new Map();
    for (const st of stars) nodeNames.set(st.id, String(st.name || st.id).replace(/\s+/g, " ").trim());
    for (const g of gates) nodeNames.set(g.id, String(g.name || g.id).replace(/\s+/g, " ").trim());
    lines.push("", "| From | To | Type |");
    lines.push("| :--- | :--- | :--- |");
    for (const lane of lanes) {
      const fromLabel = nodeNames.get(lane.from) || lane.from || "—";
      const toLabel = nodeNames.get(lane.to) || lane.to || "—";
      lines.push(`| ${fromLabel} | ${toLabel} | \`${lane.type || "charted"}\` |`);
    }
  }

  // Border Gates
  lines.push("", "---", "", `## Border Gates (${gates.length})`);
  if (gates.length === 0) {
    lines.push("*No border gates defined.*");
  } else {
    lines.push("| Gate | Target Sector | Coords `(x, y)` | Target Scene ID |");
    lines.push("| :--- | :--- | :--- | :--- |");
    for (const g of gates) {
      const target = g.targetSector || g.targetSectorCode || "—";
      const codeSuffix = g.targetSectorCode && g.targetSector ? ` (\`${g.targetSectorCode}\`)` : "";
      lines.push(
        `| **${String(g.name || g.id).replace(/\s+/g, " ").trim()}** | ${target}${codeSuffix} | ${fmtCoords(g.x, g.y)} | ${g.targetSceneId ? `\`${g.targetSceneId}\`` : "—"} |`
      );
    }
  }

  // Faction Fronts & Clocks
  if (factions.length > 0) {
    lines.push("", "---", "", `## Faction Fronts & Clocks (${factions.length})`);
    lines.push("| Faction | Fleet | Goal | Clock |");
    lines.push("| :--- | :--- | :--- | :--- |");
    for (const f of factions) {
      lines.push(
        `| **${f.name || "—"}** | ${f.fleet || "—"} | ${String(f.goal || "—").replace(/\r?\n+/g, " ")} | ${f.clock ?? "—"} |`
      );
    }
  }

  return lines;
}

/**
 * Generates README.md, per-map .md pages, and optional Review Artifact + staged assets.
 */
export function buildReviewDocs(rawSpec, opts = {}) {
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : findRepoRoot();
  const skipValidate = Boolean(opts.skipValidate);
  const skipFiles = Boolean(opts.skipFiles);
  const allowCustomAudio = Boolean(opts.allowCustomAudio);

  let spec;
  if (!skipValidate) {
    const res = validateBlueprint(rawSpec, { repoRoot, skipFiles, allowCustomAudio });
    if (!res.ok) {
      const err = new Error(`Blueprint validation failed with ${res.errors.length} error(s):\n- ${res.errors.join("\n- ")}`);
      err.validation = res;
      throw err;
    }
    spec = res.normalized;
  } else {
    spec = normalizeBlueprint(rawSpec, { repoRoot, skipFiles });
  }

  const registry = collectSpecRefRegistry(spec);
  const outDir = opts.outDir ? path.resolve(opts.outDir) : getOutputDir(spec, repoRoot);
  fs.mkdirSync(outDir, { recursive: true });

  let sectorData = null;
  if (spec.kind === "sector") {
    const secSlug = spec.sectorMeta?.sectorSlug || spec.slug;
    const secJsonPath = path.join(repoRoot, "campaign-notes", "sectors", secSlug, "sector.json");
    if (fs.existsSync(secJsonPath)) {
      try {
        sectorData = readJsonFile(secJsonPath);
      } catch {
        sectorData = null;
      }
    }
  }

  const perMapPages = [];
  for (const scene of spec.scenes) {
    let relImg = null;
    if (scene.localMapPath) {
      const absMap = path.isAbsolute(scene.localMapPath)
        ? scene.localMapPath
        : path.join(repoRoot, scene.localMapPath);
      relImg = toPosixPath(path.relative(outDir, absMap));
    }
    const pageContent = [
      `# ${scene.name}`,
      "",
      renderSceneBody(scene, spec, registry, repoRoot, { embedImagePath: relImg, includeHeaderMeta: true }),
      ""
    ].join("\n");
    const pagePath = path.join(outDir, scene.reviewFilename);
    fs.writeFileSync(pagePath, pageContent, "utf8");
    perMapPages.push({ key: scene.key, name: scene.name, file: scene.reviewFilename, path: pagePath });
  }

  // README.md
  const readmeLines = [];
  const customActors = spec.actors.filter((a) => a.mode === "custom");
  const reusedActors = spec.actors.filter((a) => a.mode === "import");

  if (spec.kind === "sector" && sectorData) {
    readmeLines.push(
      `# ${spec.name} (${sectorData.sectorCode || spec.slug}) — Sector Master Index & Pre-Foundry Review`,
      "",
      `- **Foundry Batch Tag:** \`${spec.batch}\``,
      `- **Target Foundry Root Folder:** \`${spec.rootFolder}\``,
      `- **Scenes:** ${spec.scenes.length} · **RollTables:** ${spec.rollTables.length} · **Journals:** ${spec.journals.length}`,
      ""
    );
    if (spec.plotSpine?.summary || spec.plotSpine?.bullets?.length) {
      readmeLines.push("## Overview");
      if (spec.plotSpine.summary) readmeLines.push(renderRefsForMarkdown(spec.plotSpine.summary, registry));
      if (spec.plotSpine.bullets?.length) {
        readmeLines.push("");
        for (const b of spec.plotSpine.bullets) {
          readmeLines.push(`- ${renderRefsForMarkdown(b, registry)}`);
        }
      }
      readmeLines.push("");
    }
    readmeLines.push(...renderSectorTables(sectorData));

    if (spec.rollTables.length > 0) {
      readmeLines.push("", "---", "", "## RollTables", "| Key | Name | Formula | Entries |", "| :--- | :--- | :--- | :---: |");
      for (const rt of spec.rollTables) {
        readmeLines.push(`| \`${rt.key}\` | **${rt.name}** | \`${rt.formula || "auto"}\` | ${rt.results.length} |`);
      }
    }
    if (spec.journals.length > 0) {
      readmeLines.push("", "---", "", "## Journals", "| Key | Name | Role | Pages | GM Only |", "| :--- | :--- | :--- | :---: | :---: |");
      for (const j of spec.journals) {
        readmeLines.push(`| \`${j.key}\` | **${j.name}** | \`${j.role || "lore"}\` | ${j.pages.length} | ${j.gmOnly !== false ? "Yes" : "No"} |`);
      }
    }
    readmeLines.push(
      "",
      "---",
      "",
      "## Mirrored Foundry Folder Tree (≤4-Level Safe)",
      "```text",
      buildFolderTree(spec),
      "```",
      ""
    );
  } else {
    readmeLines.push(
      `# ${spec.name} — ${spec.kind === "ship-interior" ? "Ship Interior" : spec.kind === "sector" ? "Sector" : "Star System"} Master Index & Pre-Foundry Review`,
      ""
    );
    if (spec.starClass) readmeLines.push(`- **Star:** ${spec.starClass}`);
    if (spec.preset) readmeLines.push(`- **Depth Preset:** \`${spec.preset}\` (${spec.scenes.length} maps)`);
    if (spec.partyLevel) readmeLines.push(`- **Party Level Calibration:** Level ${spec.partyLevel}`);
    if (spec.ship) readmeLines.push(`- **Ship:** ${spec.ship.manufacturer} · \`${spec.ship.shipClass || "unknown"}\` · state \`${spec.ship.state}\``);
    readmeLines.push(`- **Foundry Batch Tag:** \`${spec.batch}\``);
    readmeLines.push(`- **Target Foundry Root Folder:** \`${spec.rootFolder}\``);
    if (spec.sector?.sectorSlug) {
      const mawNote = spec.sector.mawPortalLink
        ? ` + Maw Portal vortex on \`${spec.sector.mawPortalLink.fromSceneKey}\``
        : "";
      readmeLines.push(`- **Sector Tie-In:** \`${spec.sector.sectorName || spec.sector.sectorSlug}\` (star \`${spec.sector.starId || spec.sector.newStar?.id}\`${mawNote})`);
    }

    if (spec.plotSpine?.summary || spec.plotSpine?.bullets?.length) {
      readmeLines.push("", "## Plot Spine");
      if (spec.plotSpine.summary) readmeLines.push(renderRefsForMarkdown(spec.plotSpine.summary, registry));
      if (spec.plotSpine.bullets?.length) {
        readmeLines.push("");
        for (const b of spec.plotSpine.bullets) {
          readmeLines.push(`- ${renderRefsForMarkdown(b, registry)}`);
        }
      }
    }

    readmeLines.push(
      "",
      "---",
      "",
      "## Per-Map Review Pages",
      "",
      "| # | Scene Name | Role & Tier | Export Size | Foundry Scene | Tokens | Per-Map MD Page |",
      "| :--- | :--- | :--- | :--- | :--- | :---: | :--- |"
    );
    spec.scenes.forEach((s, i) => {
      const dims = getLocalDimsLabel(s.localMapPath, repoRoot, s);
      const sceneDims = s.sceneDims ? `${s.sceneDims.width}×${s.sceneDims.height}` : dims.split(" ")[0];
      readmeLines.push(
        `| ${String(i).padStart(2, "0")} | \`${s.name}\` | ${s.role || "surface"} (\`${s.tier || "M"}\`) | \`${dims}\` | \`${sceneDims}\` | ${s.tokens.length} | [${s.reviewFilename}](./${s.reviewFilename}) |`
      );
    });

    // Cast tables
    readmeLines.push("", "---", "", "## Cast & Compendium Reuse Summary");
    if (customActors.length > 0) {
      readmeLines.push(
        "",
        `### Custom Actors (${customActors.length})`,
        "| Actor Name | CR / Type | Archival? | Portrait & Token |",
        "| :--- | :--- | :--- | :--- |"
      );
      for (const a of customActors) {
        const crLabel = a.cr ?? a.shorthand?.cr ?? "—";
        const arch = a.archive?.enabled
          ? `**Yes** → \`${a.archive.folderPath || "Reusable Archetypes"}\``
          : "No (World only)";
        const art = [a.portraitLocalPath, a.tokenLocalPath].filter(Boolean).map((p) => `\`${path.posix.basename(toPosixPath(p))}\``).join(" / ") || "—";
        readmeLines.push(`| **\`${a.name}\`** | CR ${crLabel} / ${a.type} | ${arch} | ${art} |`);
      }
    }
    if (reusedActors.length > 0) {
      readmeLines.push("", `### Reused Compendium Actors (${reusedActors.length})`);
      for (const a of reusedActors) {
        readmeLines.push(`- \`${a.name}\` (\`${a.uuid}\`)${a.roleSummary ? ` — ${a.roleSummary}` : ""}`);
      }
    }

    // Loot table
    if (spec.loot.length > 0) {
      readmeLines.push("", "---", "", "## Loot Registry", "| Key | Name | Mode | Pack / UUID |", "| :--- | :--- | :--- | :--- |");
      for (const item of spec.loot) {
        readmeLines.push(`| \`${item.key}\` | **${item.name}** | ${item.mode} | \`${item.uuid || item.packId}\` |`);
      }
    }

    readmeLines.push(
      "",
      "---",
      "",
      "## Mirrored Foundry Folder Tree (≤4-Level Safe)",
      "```text",
      buildFolderTree(spec),
      "```",
      ""
    );
  }

  const readmePath = path.join(outDir, "README.md");
  fs.writeFileSync(readmePath, readmeLines.join("\n"), "utf8");

  // Optional Interactive Review Artifact + staged asset copies
  let artifactPath = null;
  const stagedAssets = [];
  const qaOverlays = [];
  let qaContactSheet = null;
  const qaInspectIndividually = [];
  const wantQaOverlays = Boolean(opts.qaOverlays);
  if (opts.artifactDir) {
    const artifactDir = path.resolve(opts.artifactDir);
    fs.mkdirSync(artifactDir, { recursive: true });
    const suffix =
      spec.kind === "ship-interior"
        ? "interior_review"
        : spec.kind === "sector"
          ? "sector_review"
          : "map_review";
    artifactPath = path.join(artifactDir, `${spec.slug}_${suffix}.md`);

    const stagedMaps = [];
    for (const s of spec.scenes) {
      const copied = copyAssetStaged(s.localMapPath, repoRoot, artifactDir, spec.slug);
      if (copied) stagedAssets.push(copied.destAbs);
      stagedMaps.push({ label: s.name, copied });
    }
    if (spec.kind === "sector" && spec.sectorMeta?.gmChartLocalPath) {
      const gmCopied = copyAssetStaged(spec.sectorMeta.gmChartLocalPath, repoRoot, artifactDir, spec.slug);
      if (gmCopied) {
        stagedAssets.push(gmCopied.destAbs);
        stagedMaps.push({ label: `${spec.name} — GM Secret-Star Overlay`, copied: gmCopied });
      }
    }

    const stagedCast = [];
    for (const a of customActors) {
      const p = copyAssetStaged(a.portraitLocalPath, repoRoot, artifactDir, spec.slug);
      const t = copyAssetStaged(a.tokenLocalPath, repoRoot, artifactDir, spec.slug);
      if (p) stagedAssets.push(p.destAbs);
      if (t) stagedAssets.push(t.destAbs);
      stagedCast.push({ actor: a, portrait: p, token: t });
    }

    const artLines = [
      `# ${spec.name} — Pre-Foundry Gate 2 Review`,
      "",
      `> **Kind:** \`${spec.kind}\` | **Batch:** \`${spec.batch}\` | **Root Folder:** \`${spec.rootFolder}\` | **Maps:** ${spec.scenes.length} | **Custom Actors:** ${customActors.length}`,
      ""
    ];

    if (spec.plotSpine?.summary) {
      artLines.push(renderRefsForMarkdown(spec.plotSpine.summary, registry), "");
    }

    artLines.push(
      "## Maps & Status",
      "",
      "| # | Scene | Role / Tier | Resolution | Tokens | Notes | Workspace Doc |",
      "| :--- | :--- | :--- | :--- | :---: | :---: | :--- |"
    );
    spec.scenes.forEach((s, i) => {
      const dims = getLocalDimsLabel(s.localMapPath, repoRoot, s);
      const pageAbs = path.join(outDir, s.reviewFilename);
      artLines.push(
        `| ${String(i).padStart(2, "0")} | **${s.name}** | ${s.role || "surface"} / \`${s.tier || "M"}\` | \`${dims}\` | ${s.tokens.length} | ${s.notes.length} | [${s.reviewFilename}](${fileUrl(pageAbs)}) |`
      );
    });

    if (stagedMaps.some((m) => m.copied)) {
      artLines.push("", "## Map Visual Carousel", "", "````carousel");
      let first = true;
      for (const m of stagedMaps) {
        if (!m.copied) continue;
        if (!first) artLines.push("<!-- slide -->");
        first = false;
        artLines.push(`![${m.label}](${m.copied.destPosix})`);
      }
      artLines.push("````");
    }

    if (wantQaOverlays) {
      const qaCachePath = path.join(artifactDir, ".qa-overlay-cache.json");
      let entries = {};
      if (fs.existsSync(qaCachePath)) {
        try {
          entries = readJsonFile(qaCachePath) || {};
        } catch {
          entries = {};
        }
      }
      const qaCache = { entries, dirty: false };
      for (const s of spec.scenes) {
        const qa = renderQaOverlayForScene(s, spec, repoRoot, artifactDir, qaCache);
        if (qa) {
          qaOverlays.push(qa);
          const isSpace = s.role === "system" || s.role === "orbit" || s.role === "sector-chart" || String(s.tier ?? "").startsWith("SPACE-");
          const isDenseTactical = !isSpace && (["L", "XL"].includes(String(s.tier ?? "").toUpperCase()) || (s.walls?.length ?? 0) >= 20);
          if (isDenseTactical) qaInspectIndividually.push(qa.destPosix);
        }
      }
      if (qaOverlays.length >= 2) {
        qaContactSheet = renderQaContactSheet(spec, qaOverlays, artifactDir, qaCache);
      }
      if (qaCache.dirty) {
        try {
          writeJsonAtomic(qaCachePath, qaCache.entries, { compact: true });
        } catch {
          // non-fatal cache write failure
        }
      }
      if (qaOverlays.length > 0) {
        artLines.push("", "## Visual QA Overlays (Walls, Lights, Tokens, Notes & Teleport Zones)", "", "````carousel");
        qaOverlays.forEach((qa, idx) => {
          if (idx > 0) artLines.push("<!-- slide -->");
          artLines.push(`![${qa.label}](${qa.destPosix})`);
        });
        artLines.push("````");
      }
    }

    if (stagedCast.length > 0) {
      artLines.push("", "## Custom Actor Cast Preview", "", "| Actor | CR / Type | Archival | Portrait | Token |", "| :--- | :--- | :--- | :---: | :---: |");
      for (const c of stagedCast) {
        const pImg = c.portrait ? `![${c.actor.name} portrait](${c.portrait.destPosix})` : "—";
        const tImg = c.token ? `![${c.actor.name} token](${c.token.destPosix})` : "—";
        const arch = c.actor.archive?.enabled ? "Yes (`Reusable Archetypes`)" : "No";
        artLines.push(`| **${c.actor.name}** | CR ${c.actor.cr ?? c.actor.shorthand?.cr ?? "—"} / ${c.actor.type} | ${arch} | ${pImg} | ${tImg} |`);
      }
    }

    if (spec.kind === "sector" && sectorData) {
      artLines.push("", "---", "", ...renderSectorTables(sectorData));
    }

    for (const s of spec.scenes) {
      artLines.push("", "---", "", `## ${s.name}`, "");
      artLines.push(renderSceneBody(s, spec, registry, repoRoot, { embedImagePath: null, includeHeaderMeta: true }));
    }

    artLines.push(
      "",
      "---",
      "",
      "> **Review & Approve Before Foundry Write:** Check every map image, custom actor portrait/token, token placement roster, plot point, loot cache, and start area above. Reply **Approve** to run `apply-blueprint.mjs` (folders, uploads, actors, loot, walls, lights, GM notes, journals, RollTables, audio, playlists, and two-way scene links) — or flag any map, actor, or placement to adjust first.",
      ""
    );

    fs.writeFileSync(artifactPath, artLines.join("\n"), "utf8");
  }

  return {
    outDir,
    readmePath,
    perMapPages,
    artifactPath,
    stagedAssetsCount: stagedAssets.length,
    stagedAssets,
    qaOverlays,
    ...(typeof qaContactSheet === "string" && qaContactSheet ? { qaContactSheet } : {}),
    ...(Array.isArray(qaInspectIndividually) && qaInspectIndividually.length > 0 ? { qaInspectIndividually } : {})
  };
}

export function findAssembledSpecIfFresh(absRootSpec, raw) {
  const dir = path.dirname(absRootSpec);
  const kind = raw?.kind ?? "star-system";
  const defaultOut =
    kind === "ship-interior"
      ? "ship-spec.json"
      : kind === "sector"
        ? "sector-spec.json"
        : "system-spec.json";
  const outPath = raw?.outputSpec ? path.resolve(dir, raw.outputSpec) : path.join(dir, defaultOut);
  if (!fs.existsSync(outPath)) return null;
  let outMtime;
  try {
    outMtime = fs.statSync(outPath).mtimeMs;
  } catch {
    return null;
  }
  const checkNewer = (p) => {
    try {
      return fs.statSync(p).mtimeMs > outMtime;
    } catch {
      return false;
    }
  };
  if (checkNewer(absRootSpec)) return null;
  const partsDir = path.join(dir, "parts");
  if (fs.existsSync(partsDir)) {
    const walk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) {
          if (walk(full)) return true;
        } else if (ent.name.toLowerCase().endsWith(".json") && checkNewer(full)) {
          return true;
        }
      }
      return false;
    };
    if (walk(partsDir)) return null;
  }
  return outPath;
}

export function loadSpecWithAutoAssemble(absPath, opts = {}) {
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : findRepoRoot(path.dirname(absPath));
  const raw = readJsonFile(absPath);
  const dir = path.dirname(absPath);
  const partsDir = path.join(dir, "parts");
  const isRoot =
    path.basename(absPath).toLowerCase() === "root-spec.json" ||
    Boolean(raw?.fragments) ||
    (fs.existsSync(partsDir) && (!Array.isArray(raw?.scenes) || raw.scenes.length === 0));
  if (!isRoot) return { raw, assembledFrom: null, repoRoot };
  const freshAssembled = findAssembledSpecIfFresh(absPath, raw);
  if (freshAssembled) {
    return { raw: readJsonFile(freshAssembled), assembledFrom: freshAssembled, repoRoot };
  }
  const res = assembleBlueprint(absPath, { repoRoot, validate: false });
  return { raw: readJsonFile(res.outPath), assembledFrom: res.outPath, repoRoot };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = {
    specPath: null,
    artifactDir: null,
    skipValidate: false,
    skipFiles: false,
    allowCustomAudio: false,
    qaOverlays: null,
    summary: false,
    pretty: false
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--artifact-dir") opts.artifactDir = args[++i];
    else if (a === "--skip-validate") opts.skipValidate = true;
    else if (a === "--skip-files") opts.skipFiles = true;
    else if (a === "--allow-custom-audio") opts.allowCustomAudio = true;
    else if (a === "--qa-overlays") opts.qaOverlays = true;
    else if (a === "--no-qa-overlays") opts.qaOverlays = false;
    else if (a === "--summary") opts.summary = true;
    else if (a === "--pretty") opts.pretty = true;
    else if (!a.startsWith("-") && !opts.specPath) opts.specPath = a;
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv);
  if (!opts.specPath) {
    console.error("Usage: node mcp-server/scripts/factory/build-review.mjs <specPath> [--artifact-dir <dir>] [--qa-overlays|--no-qa-overlays] [--skip-validate] [--skip-files] [--allow-custom-audio] [--summary] [--pretty]");
    process.exit(1);
  }
  try {
    const absSpec = path.resolve(opts.specPath);
    const { raw, repoRoot } = loadSpecWithAutoAssemble(absSpec);
    const qaOverlays = opts.qaOverlays !== null ? opts.qaOverlays : Boolean(opts.artifactDir && process.platform === "win32");
    const result = buildReviewDocs(raw, {
      repoRoot,
      artifactDir: opts.artifactDir,
      skipValidate: opts.skipValidate,
      skipFiles: opts.skipFiles,
      allowCustomAudio: opts.allowCustomAudio,
      qaOverlays
    });
    if (opts.summary) {
      console.log(
        JSON.stringify({
          ok: true,
          readmePath: toPosixPath(result.readmePath),
          artifactPath: result.artifactPath ? toPosixPath(result.artifactPath) : null,
          pagesCount: result.perMapPages.length,
          stagedAssetsCount: result.stagedAssetsCount,
          qaOverlaysCount: result.qaOverlays.length,
          qaCachedCount: result.qaOverlays.filter((q) => q.cached).length,
          ...(result.qaContactSheet ? { qaContactSheet: result.qaContactSheet } : {}),
          ...(result.qaInspectIndividually?.length ? { qaInspectIndividually: result.qaInspectIndividually } : {})
        })
      );
    } else {
      console.log(JSON.stringify(result, null, opts.pretty ? 2 : 0));
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
