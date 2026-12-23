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
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getImageDimensions } from "../../dist/image-utils.js";
import { findRepoRoot } from "./lib/catalogs.mjs";
import { getOutputDir, toPosixPath } from "./lib/manifest.mjs";
import { collectSpecRefRegistry, renderRefsForMarkdown } from "./lib/refs.mjs";
import { normalizeBlueprint, validateBlueprint } from "./lib/schema.mjs";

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
  const posix = toPosixPath(path.resolve(absPath));
  return posix.startsWith("/") ? `file://${posix}` : `file:///${posix}`;
}

function formatFileSizeMb(absPath) {
  try {
    const bytes = fs.statSync(absPath).size;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  } catch {
    return "n/a";
  }
}

function getLocalDimsLabel(relPath, repoRoot) {
  if (!relPath) return "n/a";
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
    const dims = getLocalDimsLabel(scene.localMapPath, repoRoot);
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

  // Start Area & Traversal
  const touchingLinks = spec.links.filter(
    (l) => l.fromSceneKey === scene.key || l.toSceneKey === scene.key
  );
  const sectorLink =
    spec.sector?.sectorLink?.toSceneKey === scene.key ? spec.sector.sectorLink : null;
  const startNote = scene.notes.find((n) => n.preset === "start");
  if (scene.startArea || startNote || touchingLinks.length > 0 || sectorLink) {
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
    if (touchingLinks.length > 0 || sectorLink) {
      lines.push("- **Outbound / Return Links (`foundry_link_scenes`, bidirectional):**");
      if (sectorLink) {
        lines.push(
          `  - \`${scene.name}\` ↔ \`${spec.sector.sectorName || spec.sector.sectorSlug} Star-Chart\` (\`ship-to-ship\`)`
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
    spec = normalizeBlueprint(rawSpec);
  }

  const registry = collectSpecRefRegistry(spec);
  const outDir = opts.outDir ? path.resolve(opts.outDir) : getOutputDir(spec, repoRoot);
  fs.mkdirSync(outDir, { recursive: true });

  const perMapPages = [];
  for (const scene of spec.scenes) {
    const absMap = path.isAbsolute(scene.localMapPath)
      ? scene.localMapPath
      : path.join(repoRoot, scene.localMapPath);
    const relImg = toPosixPath(path.relative(outDir, absMap));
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
  const readmeLines = [
    `# ${spec.name} — ${spec.kind === "ship-interior" ? "Ship Interior" : "Star System"} Master Index & Pre-Foundry Review`,
    ""
  ];
  if (spec.starClass) readmeLines.push(`- **Star:** ${spec.starClass}`);
  if (spec.preset) readmeLines.push(`- **Depth Preset:** \`${spec.preset}\` (${spec.scenes.length} maps)`);
  if (spec.partyLevel) readmeLines.push(`- **Party Level Calibration:** Level ${spec.partyLevel}`);
  if (spec.ship) readmeLines.push(`- **Ship:** ${spec.ship.manufacturer} · \`${spec.ship.shipClass || "unknown"}\` · state \`${spec.ship.state}\``);
  readmeLines.push(`- **Foundry Batch Tag:** \`${spec.batch}\``);
  readmeLines.push(`- **Target Foundry Root Folder:** \`${spec.rootFolder}\``);
  if (spec.sector?.sectorSlug) {
    readmeLines.push(`- **Sector Tie-In:** \`${spec.sector.sectorName || spec.sector.sectorSlug}\` (star \`${spec.sector.starId || spec.sector.newStar?.id}\`)`);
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
    const dims = getLocalDimsLabel(s.localMapPath, repoRoot);
    const sceneDims = s.sceneDims ? `${s.sceneDims.width}×${s.sceneDims.height}` : dims.split(" ")[0];
    readmeLines.push(
      `| ${String(i).padStart(2, "0")} | \`${s.name}\` | ${s.role || "surface"} (\`${s.tier || "M"}\`) | \`${dims}\` | \`${sceneDims}\` | ${s.tokens.length} | [${s.reviewFilename}](./${s.reviewFilename}) |`
    );
  });

  // Cast tables
  const customActors = spec.actors.filter((a) => a.mode === "custom");
  const reusedActors = spec.actors.filter((a) => a.mode === "import");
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
      const art = [a.portraitLocalPath, a.tokenLocalPath].filter(Boolean).map((p) => `\`${path.posix.basename(p)}\``).join(" / ") || "—";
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

  const readmePath = path.join(outDir, "README.md");
  fs.writeFileSync(readmePath, readmeLines.join("\n"), "utf8");

  // Optional Interactive Review Artifact + staged asset copies
  let artifactPath = null;
  const stagedAssets = [];
  if (opts.artifactDir) {
    const artifactDir = path.resolve(opts.artifactDir);
    fs.mkdirSync(artifactDir, { recursive: true });
    const suffix = spec.kind === "ship-interior" ? "interior_review" : "map_review";
    artifactPath = path.join(artifactDir, `${spec.slug}_${suffix}.md`);

    const stagedMaps = [];
    for (const s of spec.scenes) {
      const copied = copyAssetStaged(s.localMapPath, repoRoot, artifactDir, spec.slug);
      if (copied) stagedAssets.push(copied.destAbs);
      stagedMaps.push({ scene: s, copied });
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
      const dims = getLocalDimsLabel(s.localMapPath, repoRoot);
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
        artLines.push(`![${m.scene.name}](${m.copied.destPosix})`);
      }
      artLines.push("````");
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
    stagedAssets
  };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = { specPath: null, artifactDir: null, skipValidate: false, skipFiles: false, allowCustomAudio: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--artifact-dir") opts.artifactDir = args[++i];
    else if (a === "--skip-validate") opts.skipValidate = true;
    else if (a === "--skip-files") opts.skipFiles = true;
    else if (a === "--allow-custom-audio") opts.allowCustomAudio = true;
    else if (!a.startsWith("-") && !opts.specPath) opts.specPath = a;
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv);
  if (!opts.specPath) {
    console.error("Usage: node mcp-server/scripts/factory/build-review.mjs <specPath> [--artifact-dir <dir>] [--skip-validate] [--skip-files] [--allow-custom-audio]");
    process.exit(1);
  }
  try {
    const absSpec = path.resolve(opts.specPath);
    const raw = JSON.parse(fs.readFileSync(absSpec, "utf8"));
    const repoRoot = findRepoRoot(path.dirname(absSpec));
    const result = buildReviewDocs(raw, {
      repoRoot,
      artifactDir: opts.artifactDir,
      skipValidate: opts.skipValidate,
      skipFiles: opts.skipFiles,
      allowCustomAudio: opts.allowCustomAudio
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
