#!/usr/bin/env node
/**
 * Zero-dependency query & validation CLI for campaign-notes/sectors/<slug>/sector.json
 * and campaign-notes/sectors/verse-atlas.json.
 *
 * Usage:
 *   node mcp-server/scripts/query-sector.mjs [--repo-root <dir>] list
 *   node mcp-server/scripts/query-sector.mjs [--repo-root <dir>] summary <slug>
 *   node mcp-server/scripts/query-sector.mjs [--repo-root <dir>] stars <slug> [--built|--unbuilt|--hidden|--all]
 *   node mcp-server/scripts/query-sector.mjs [--repo-root <dir>] star <slug> <id-or-name>
 *   node mcp-server/scripts/query-sector.mjs [--repo-root <dir>] lanes <slug> [star-id]
 *   node mcp-server/scripts/query-sector.mjs [--repo-root <dir>] validate [slug]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, "..", "..");

function parseArgs(argv) {
  let repoRoot = process.env.FOUNDRY_MAYO_REPO_ROOT || defaultRepoRoot;
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--repo-root") {
      if (i + 1 >= argv.length) {
        console.error("Missing value for --repo-root");
        process.exit(1);
      }
      repoRoot = path.resolve(argv[++i]);
    } else if (arg.startsWith("--repo-root=")) {
      repoRoot = path.resolve(arg.slice("--repo-root=".length));
    } else {
      positional.push(arg);
    }
  }
  return { repoRoot, positional };
}

const { repoRoot, positional } = parseArgs(process.argv.slice(2));
const sectorsRoot = path.join(repoRoot, "campaign-notes", "sectors");
const atlasPath = path.join(sectorsRoot, "verse-atlas.json");

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
}

function loadAtlas() {
  return fs.existsSync(atlasPath) ? readJson(atlasPath) : null;
}

function listSectorSlugs() {
  if (!fs.existsSync(sectorsRoot)) return [];
  return fs
    .readdirSync(sectorsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(sectorsRoot, d.name, "sector.json")))
    .map((d) => d.name)
    .sort();
}

function loadSector(slug) {
  const p = path.join(sectorsRoot, slug, "sector.json");
  if (!fs.existsSync(p)) {
    throw new Error(`Sector not found: "${slug}" (available: ${listSectorSlugs().join(", ") || "none"})`);
  }
  return readJson(p);
}

function cleanName(name) {
  return String(name ?? "").replace(/\s+/g, " ").trim();
}

function countStars(sector) {
  const stars = sector.stars ?? [];
  return {
    total: stars.length,
    built: stars.filter((s) => s.built).length,
    unbuilt: stars.filter((s) => !s.built && !s.hidden && !s.unreachable).length,
    hidden: stars.filter((s) => s.hidden).length,
    unreachable: stars.filter((s) => s.unreachable).length,
    maw: stars.filter((s) => s.maw || s.tier === "maw").length
  };
}

function nodeMap(sector) {
  const map = new Map();
  for (const s of sector.stars ?? []) map.set(s.id, { kind: "star", doc: s });
  for (const g of sector.borderGates ?? []) map.set(g.id, { kind: "gate", doc: g });
  return map;
}

function cmdList() {
  const atlas = loadAtlas();
  const slugs = listSectorSlugs();
  const out = slugs.map((slug) => {
    const s = loadSector(slug);
    const atlasEntry = atlas?.sectors?.[s.sectorCode] ?? null;
    return {
      slug,
      sectorCode: s.sectorCode,
      sectorName: s.sectorName,
      controlType: s.verseLocation?.controlType ?? null,
      status: atlasEntry?.status ?? (s.foundry?.sceneId ? "built" : "draft"),
      stars: countStars(s),
      borderGates: (s.borderGates ?? []).length,
      lanes: (s.lanes ?? []).length,
      sceneId: s.foundry?.sceneId ?? null
    };
  });
  console.log(JSON.stringify(out));
}

function cmdSummary(slug) {
  if (!slug) throw new Error("Usage: query-sector.mjs [--repo-root <dir>] summary <slug>");
  const s = loadSector(slug);
  const out = {
    slug: s.slug ?? slug,
    sectorCode: s.sectorCode,
    sectorName: s.sectorName,
    verseLocation: s.verseLocation,
    theme: s.theme,
    foundry: s.foundry,
    starCounts: countStars(s),
    laneCount: (s.lanes ?? []).length,
    borderGates: (s.borderGates ?? []).map((g) => ({
      id: g.id,
      name: cleanName(g.name),
      x: g.x,
      y: g.y,
      targetSectorCode: g.targetSectorCode,
      targetSector: g.targetSector,
      targetSceneId: g.targetSceneId ?? null
    })),
    factions: (s.factions ?? []).map((f) => ({
      name: f.name,
      fleet: f.fleet,
      goal: f.goal,
      clock: f.clock
    }))
  };
  console.log(JSON.stringify(out));
}

function cmdStars(slug, flag = "--all") {
  if (!slug) throw new Error("Usage: query-sector.mjs [--repo-root <dir>] stars <slug> [--built|--unbuilt|--hidden|--all]");
  const s = loadSector(slug);
  let stars = s.stars ?? [];
  if (flag === "--built") stars = stars.filter((st) => st.built);
  else if (flag === "--unbuilt") stars = stars.filter((st) => !st.built && !st.hidden && !st.unreachable);
  else if (flag === "--hidden") stars = stars.filter((st) => st.hidden);
  else if (flag !== "--all") throw new Error(`Unknown flag "${flag}". Use --built, --unbuilt, --hidden, or --all.`);

  const out = stars.map((st) => ({
    id: st.id,
    name: cleanName(st.name),
    x: st.x,
    y: st.y,
    tier: st.tier,
    built: Boolean(st.built),
    hidden: Boolean(st.hidden),
    canon: Boolean(st.canon),
    ...(st.unreachable ? { unreachable: true } : {}),
    faction: st.faction,
    hook: st.hook,
    systemSceneId: st.systemSceneId ?? null
  }));
  console.log(JSON.stringify(out));
}

function cmdStar(slug, query) {
  if (!slug || !query) throw new Error("Usage: query-sector.mjs [--repo-root <dir>] star <slug> <id-or-name>");
  const s = loadSector(slug);
  const q = query.toLowerCase();
  const target =
    (s.stars ?? []).find((st) => st.id.toLowerCase() === q) ??
    (s.stars ?? []).find((st) => cleanName(st.name).toLowerCase() === q) ??
    (s.stars ?? []).find((st) => st.id.toLowerCase().includes(q) || cleanName(st.name).toLowerCase().includes(q));
  if (!target) throw new Error(`Star "${query}" not found in sector "${slug}".`);

  const nodes = nodeMap(s);
  const connections = (s.lanes ?? [])
    .filter((l) => l.from === target.id || l.to === target.id)
    .map((l) => {
      const otherId = l.from === target.id ? l.to : l.from;
      const other = nodes.get(otherId);
      return {
        otherId,
        otherKind: other?.kind ?? "unknown",
        otherName: other ? cleanName(other.doc.name) : otherId,
        otherBuilt: other?.kind === "star" ? Boolean(other.doc.built) : undefined,
        type: l.type,
        risk: l.risk,
        hops: l.hops,
        hidden: Boolean(l.hidden),
        notes: l.notes
      };
    });

  console.log(JSON.stringify({ star: target, connections }));
}

function cmdLanes(slug, starId) {
  if (!slug) throw new Error("Usage: query-sector.mjs [--repo-root <dir>] lanes <slug> [star-id]");
  const s = loadSector(slug);
  let lanes = s.lanes ?? [];
  if (starId) {
    const q = starId.toLowerCase();
    lanes = lanes.filter((l) => l.from.toLowerCase() === q || l.to.toLowerCase() === q);
  }
  console.log(JSON.stringify(lanes));
}

function validateOne(slug, atlas) {
  const s = loadSector(slug);
  const errors = [];
  const warnings = [];
  const ids = new Set();

  for (const st of s.stars ?? []) {
    if (!st.id) errors.push(`Star missing id: ${JSON.stringify(st.name)}`);
    else if (ids.has(st.id)) errors.push(`Duplicate star id: "${st.id}"`);
    ids.add(st.id);
  }
  for (const g of s.borderGates ?? []) {
    if (!g.id) errors.push(`Border gate missing id: ${JSON.stringify(g.name)}`);
    else if (ids.has(g.id)) errors.push(`Duplicate node id (gate vs star/gate): "${g.id}"`);
    ids.add(g.id);
  }

  const mawCount = (s.stars ?? []).filter((st) => st.maw || st.tier === "maw").length;
  if (mawCount < 1) {
    errors.push(`Sector "${slug}" must contain at least 1 Maw Station (maw: true or tier: "maw").`);
  }

  for (const [i, l] of (s.lanes ?? []).entries()) {
    if (!ids.has(l.from)) errors.push(`Lane #${i} dangling "from": "${l.from}"`);
    if (!ids.has(l.to)) errors.push(`Lane #${i} dangling "to": "${l.to}"`);
  }

  if (atlas) {
    const sectorEntry = atlas.sectors?.[s.sectorCode];
    if (!sectorEntry) {
      warnings.push(`Sector code "${s.sectorCode}" is not registered in verse-atlas.json.`);
    }
    for (const st of s.stars ?? []) {
      if (st.canon) {
        const key = cleanName(st.name).toUpperCase();
        const claim = atlas.claimedCanonStars?.[key];
        if (!claim) {
          warnings.push(`Canon star "${key}" is not listed in verse-atlas.json claimedCanonStars.`);
        } else if (claim.sectorCode !== s.sectorCode) {
          errors.push(`Canon star "${key}" claimed by ${claim.sectorCode} in verse-atlas.json, but present in ${s.sectorCode}.`);
        }
      }
    }
  }

  return { slug, sectorCode: s.sectorCode, ok: errors.length === 0, errors, warnings };
}

function cmdValidate(slug) {
  const atlas = loadAtlas();
  const slugs = slug ? [slug] : listSectorSlugs();
  const results = slugs.map((sl) => validateOne(sl, atlas));
  const ok = results.every((r) => r.ok);
  console.log(JSON.stringify({ ok, sectors: results }));
  if (!ok) process.exit(1);
}

const [cmd, arg1, arg2] = positional;
try {
  switch (cmd) {
    case "list":
      cmdList();
      break;
    case "summary":
      cmdSummary(arg1);
      break;
    case "stars":
      cmdStars(arg1, arg2);
      break;
    case "star":
      cmdStar(arg1, arg2);
      break;
    case "lanes":
      cmdLanes(arg1, arg2);
      break;
    case "validate":
      cmdValidate(arg1);
      break;
    default:
      console.error(
        "Usage: node mcp-server/scripts/query-sector.mjs [--repo-root <dir>] <list|summary|stars|star|lanes|validate> [args]"
      );
      process.exit(1);
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
