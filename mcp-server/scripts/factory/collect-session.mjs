#!/usr/bin/env node
/**
 * Post-Session Telemetry Bundler (zero LLM tokens for Phase 1 gathering).
 *
 * Collects in one CLI call:
 *   - world.status
 *   - world.session_log (auto-scoped since latest "Session N Processed" marker)
 *   - world.list_changed (including embedded JournalEntryPages & Actor Items)
 *   - chat.list (contentMode: "text")
 *   - actors.get (view: "state") for every PC + Party Ship
 *   - mcp-server/scripts/query-graph.mjs summary & query-sector.mjs list/summary
 *   - locally modified campaign-notes/ text/json files since marker
 *
 * NEVER reads or summarizes the current session transcript — the LLM reads it in full.
 *
 * Usage:
 *   node mcp-server/scripts/factory/collect-session.mjs [--session <N>] [--since <iso>] [--sector <slug>] [--pc-folder PCs] [--ship-actor <name-or-id>] [--hygiene] [--out <dir>] [--json]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withFoundryClient } from "../foundry-client.mjs";
import { auditWorld, formatAuditMarkdown } from "./audit-world.mjs";
import { findRepoRoot } from "./lib/catalogs.mjs";
import { resolveQueryScript, toPosixPath, writeJsonAtomic } from "./lib/manifest.mjs";

const TEXT_EXTENSIONS = new Set([".md", ".txt", ".json", ".mjs", ".ps1"]);
const SKIP_DIRS = new Set(["session-logs", "node_modules", ".git"]);
const MARKER_RE = /Session\s+(\d+)\s+Processed/i;

/**
 * Finds the most recent "Session N Processed" marker in session log entries.
 */
export function findLastProcessedMarker(entries = []) {
  let latest = null;
  for (const e of entries) {
    if (e?.type !== "session.marker") continue;
    const label = String(e.label ?? e.data?.label ?? e.summary ?? "");
    const m = MARKER_RE.exec(label);
    if (!m) continue;
    const rawTs = e.iso ?? e.isoTime ?? e.timestamp ?? e.ts ?? null;
    const ms =
      typeof rawTs === "number"
        ? rawTs
        : rawTs
          ? Date.parse(String(rawTs))
          : NaN;
    if (!Number.isFinite(ms)) continue;
    if (!latest || ms >= latest.ms) {
      latest = {
        sessionNumber: Number(m[1]),
        label,
        isoTime: new Date(ms).toISOString(),
        ms
      };
    }
  }
  return latest;
}

function scanModifiedNotes(campaignNotesDir, sinceMs) {
  const results = [];
  if (!fs.existsSync(campaignNotesDir)) return results;

  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(path.join(dir, ent.name));
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!TEXT_EXTENSIONS.has(ext)) continue;
        const full = path.join(dir, ent.name);
        const st = fs.statSync(full);
        if (st.mtimeMs >= sinceMs) {
          results.push({
            path: toPosixPath(path.relative(path.dirname(campaignNotesDir), full)),
            modifiedAt: st.mtime.toISOString(),
            bytes: st.size
          });
        }
      }
    }
  };
  walk(campaignNotesDir);
  return results.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
}

function runNodeScriptSafe(scriptPath, args) {
  if (!scriptPath || !fs.existsSync(scriptPath)) return null;
  try {
    return execFileSync(process.execPath, [scriptPath, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
  } catch (err) {
    return `ERROR: ${err.message}`;
  }
}

/**
 * Formats a collected telemetry bundle into a compact LLM-ready Markdown digest.
 */
export function formatTelemetryMarkdown(bundle) {
  const lines = [
    `# Session ${bundle.session} — Collected Foundry Telemetry`,
    "",
    `> **Window Start (\`since\`):** \`${bundle.sinceIso}\` (${bundle.marker ? `marker: "${bundle.marker.label}"` : "fallback"})  `,
    `> **Collected At:** \`${bundle.collectedAt}\`  `,
    `> **World:** \`${bundle.world?.world?.title ?? "unknown"}\` | **Active Scene:** \`${bundle.world?.activeScene?.name ?? "none"}\` | **Foundry:** \`v${bundle.world?.foundryVersion ?? "?"}\``,
    "",
    "> *Note: This file bundles mechanical telemetry only. Always read the full session transcript directly.*",
    "",
    "## Counts Summary",
    `- Session log events: **${bundle.sessionLog?.events?.length ?? 0}**`,
    `- Changed world documents: **${bundle.changedDocs?.documents?.length ?? bundle.changedDocs?.count ?? 0}**`,
    `- Chat / Roll messages: **${bundle.chat?.length ?? 0}**`,
    `- PCs / Ships captured: **${bundle.partyStates?.length ?? 0}**`,
    `- Locally modified \`campaign-notes/\` files: **${bundle.modifiedFiles?.length ?? 0}**`,
    ""
  ];

  // PC & Party Ship states
  lines.push("## PC & Party Ship States (`view: \"state\"`)");
  for (const a of bundle.partyStates ?? []) {
    const hp = a.hp ? `HP ${a.hp.value}/${a.hp.max}${a.hp.temp ? ` (+${a.hp.temp} temp)` : ""}` : "HP n/a";
    const cur = a.currency
      ? Object.entries(a.currency)
          .filter(([, v]) => v)
          .map(([k, v]) => `${v} ${k}`)
          .join(", ") || "0"
      : "n/a";
    const extra = a.ship
      ? ` | SP ${a.ship.sp?.value ?? "?"}/${a.ship.sp?.max ?? "?"} | Slots ${a.ship.slots?.value ?? "?"}/${a.ship.slots?.max ?? "?"}`
      : "";
    lines.push(`- **${a.name}** (\`${a.type}\`, \`${a.id}\`): ${hp} | Currency: ${cur}${extra}`);
    if (a.statuses?.length) lines.push(`  - Statuses: ${a.statuses.join(", ")}`);
  }
  lines.push("");

  // Session Log Summary
  const sum = bundle.sessionLog?.summary;
  if (sum) {
    lines.push("## Session Activity Log Summary");
    if (sum.scenesVisited?.length) lines.push(`- **Scenes Visited:** ${sum.scenesVisited.map((s) => typeof s === "string" ? s : s.name || s.sceneName).join(" → ")}`);
    if (sum.transits?.length) lines.push(`- **Transits:** ${sum.transits.length}`);
    if (sum.combats?.length) lines.push(`- **Combats:** ${sum.combats.length}`);
    if (sum.itemChanges?.length) lines.push(`- **Item Changes:** ${sum.itemChanges.length}`);
    if (sum.currencyChanges?.length) lines.push(`- **Currency Changes:** ${sum.currencyChanges.length}`);
    if (sum.rollTableDraws?.length) lines.push(`- **RollTable Draws:** ${sum.rollTableDraws.length}`);
    lines.push("");
  } else if (bundle.recap) {
    lines.push("## Fallback Recap (Session Log Empty)", `- Active combat: \`${Boolean(bundle.recap.combat)}\``, "");
  }

  // Changed World Docs
  const docs = bundle.changedDocs?.documents ?? [];
  lines.push("## Modified World Documents (`foundry_list_changed`)");
  if (docs.length === 0) {
    lines.push("*No world documents modified in window.*");
  } else {
    for (const d of docs.slice(0, 80)) {
      const sub = [];
      if (d.changedPages?.length) sub.push(`pages: ${d.changedPages.map((p) => p.name).join(", ")}`);
      if (d.changedItems?.length) sub.push(`items: ${d.changedItems.map((i) => i.name).join(", ")}`);
      lines.push(`- \`[${d.type}]\` **${d.name}** (\`${d.id}\`)${sub.length ? ` — ${sub.join(" | ")}` : ""}`);
    }
    if (docs.length > 80) lines.push(`- *...and ${docs.length - 80} more in JSON bundle.*`);
  }
  lines.push("");

  // Locally Modified campaign-notes Files
  lines.push("## Locally Modified `campaign-notes/` Files");
  if (!bundle.modifiedFiles?.length) {
    lines.push("*None modified in window.*");
  } else {
    for (const f of bundle.modifiedFiles.slice(0, 50)) {
      lines.push(`- \`${f.path}\` (${f.modifiedAt}, ${f.bytes}B)`);
    }
  }
  lines.push("");

  // Graph & Sector summaries
  if (bundle.graphSummary) {
    lines.push("## Campaign Graph Summary", "```text", bundle.graphSummary, "```", "");
  }
  if (bundle.sectorSummaries && Object.keys(bundle.sectorSummaries).length > 0) {
    lines.push("## Sector Summaries");
    const activeFolder = String(bundle.world?.activeScene?.folder ?? "").toLowerCase();
    for (const [slug, text] of Object.entries(bundle.sectorSummaries)) {
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      if (!parsed || typeof parsed !== "object") {
        lines.push(`- \`${slug}\`: ${String(text).slice(0, 200)}`);
        continue;
      }
      const secName = parsed.sectorName || slug;
      const code = parsed.sectorCode ? ` (${parsed.sectorCode})` : "";
      const st = parsed.stars ?? {};
      const starStat = `${st.built ?? 0}/${st.total ?? 0} built${st.hidden ? `, ${st.hidden} hidden` : ""}`;
      const isActive =
        Object.keys(bundle.sectorSummaries).length === 1 ||
        (activeFolder && (activeFolder.includes(slug.toLowerCase()) || activeFolder.includes(secName.toLowerCase())));
      lines.push(`- **${secName}**${code} \`${slug}\` — ${starStat}${parsed.laneCount != null ? `, ${parsed.laneCount} lanes` : ""}`);
      if (isActive && Array.isArray(parsed.factions) && parsed.factions.length > 0) {
        for (const f of parsed.factions) {
          lines.push(`  - *${f.name}*: ${f.clock || f.goal || "active"}`);
        }
      }
    }
  }
  if (bundle.hygiene) {
    lines.push("", formatAuditMarkdown(bundle.hygiene).trimEnd());
  }

  return lines.join("\n") + "\n";
}

/**
 * Collects live telemetry from a connected FoundryProxyClient + local campaign-notes.
 */
export async function collectSessionBundle(client, opts = {}) {
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : findRepoRoot();
  const pcFolder = opts.pcFolder || "PCs";
  const outDir = opts.outDir
    ? path.resolve(opts.outDir)
    : path.join(repoRoot, "campaign-notes", "session-logs");

  // 1. Read full session log once to locate latest "Session N Processed" marker
  const fullLog = await client.request("world.session_log", {
    operation: "get",
    limit: 2000,
    includeSummary: true
  });
  const allEntries = Array.isArray(fullLog?.events)
    ? fullLog.events
    : Array.isArray(fullLog?.entries)
      ? fullLog.entries
      : [];
  const marker = findLastProcessedMarker(allEntries);

  const session =
    opts.session !== undefined && opts.session !== null
      ? Number(opts.session)
      : marker
        ? marker.sessionNumber + 1
        : 0;

  const sinceIso = opts.since
    ? new Date(opts.since).toISOString()
    : marker?.isoTime ?? new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const sinceMs = Date.parse(sinceIso);

  // 2. Gather telemetry in parallel
  const shipQuery = opts.shipActor
    ? client.request("actors.search", { query: opts.shipActor, limit: 20 })
    : client.request("actors.list", { type: "mage-hand-press-dark-matter.ship", limit: 200 });

  const [world, sessionLog, changedDocs, chat, pcActorsRaw, shipActorsRaw] = await Promise.all([
    client.request("world.status", { includeModules: false }),
    client.request("world.session_log", {
      operation: "get",
      since: sinceIso,
      limit: 2000,
      includeSummary: true
    }),
    client.request("world.list_changed", {
      since: sinceIso,
      includePages: true,
      limit: 500
    }),
    client.request("chat.list", {
      since: sinceIso,
      limit: 200,
      includeWhispers: true,
      contentMode: "text"
    }),
    client.request("actors.list", { folderPath: pcFolder, limit: 2000 }),
    shipQuery
  ]);

  const logEvents = Array.isArray(sessionLog?.events)
    ? sessionLog.events
    : Array.isArray(sessionLog?.entries)
      ? sessionLog.entries
      : [];
  const recap = logEvents.length === 0 ? await client.request("world.recap", { chatLimit: 50 }) : null;

  // 3. Identify PCs + Party Ship (handles top-level & nested folders safely so "PCs" never matches "NPCs")
  const pcList = Array.isArray(pcActorsRaw) ? pcActorsRaw : (pcActorsRaw?.actors ?? []);
  const shipList = Array.isArray(shipActorsRaw) ? shipActorsRaw : (shipActorsRaw?.actors ?? []);
  const pcFolderLower = String(pcFolder).toLowerCase().replace(/\/+$/, "");
  const pcFolderLeaf = pcFolderLower.split("/").filter(Boolean).pop() ?? pcFolderLower;
  const isNestedPcFolder = pcFolderLower.includes("/");
  const isInPcFolder = (a) => {
    const f = String(a.folder ?? a.folderPath ?? "").toLowerCase();
    if (!f) return false;
    return (
      f === pcFolderLower ||
      f.startsWith(`${pcFolderLower}/`) ||
      (isNestedPcFolder && f === pcFolderLeaf)
    );
  };
  const targetMap = new Map();
  for (const a of pcList) {
    if (!a?.id) continue;
    if (isInPcFolder(a)) targetMap.set(a.id, a);
  }
  const directActorRefs = [];
  if (opts.shipActor) {
    const q = String(opts.shipActor).toLowerCase();
    const hit = shipList.find((a) => a.id === opts.shipActor || a.name?.toLowerCase() === q);
    if (hit) {
      targetMap.set(hit.id, hit);
    } else {
      // Allow direct ID or exact-name lookup via actors.get if search didn't match (e.g. ID passed)
      directActorRefs.push(opts.shipActor);
    }
  } else {
    const ships = shipList.filter((a) => a?.id && a.type === "mage-hand-press-dark-matter.ship");
    const preferredShips = ships.filter(
      (a) =>
        isInPcFolder(a) ||
        /^(pcs|party|party ship)(\/|$)/i.test(String(a.folder ?? a.folderPath ?? "")) ||
        a.hasPlayerOwner === true
    );
    const chosenShips =
      preferredShips.length > 0
        ? preferredShips
        : ships.filter((a) => !a.folder && !a.folderPath);
    for (const a of chosenShips) {
      targetMap.set(a.id, a);
    }
  }

  const partyStates = await Promise.all([
    ...[...targetMap.keys()].map((actorId) => client.request("actors.get", { actorId, view: "state" })),
    ...directActorRefs.map((actorId) => client.request("actors.get", { actorId, view: "state" }))
  ]);

  // 4. Local query CLIs + modified campaign-notes scan (never reads session transcript)
  const notesDir = path.join(repoRoot, "campaign-notes");
  const graphScript = resolveQueryScript("query-graph.mjs", repoRoot);
  const graphSummary =
    graphScript && fs.existsSync(path.join(notesDir, "campaign-graph.json"))
      ? runNodeScriptSafe(graphScript, ["--repo-root", repoRoot, "summary"])
      : null;
  const sectorScript = resolveQueryScript("query-sector.mjs", repoRoot);
  const sectorSummaries = {};
  if (sectorScript && fs.existsSync(path.join(notesDir, "sectors"))) {
    if (opts.sector) {
      sectorSummaries[opts.sector] = runNodeScriptSafe(sectorScript, ["--repo-root", repoRoot, "summary", opts.sector]);
    } else {
      const listRaw = runNodeScriptSafe(sectorScript, ["--repo-root", repoRoot, "list"]);
      if (listRaw && !listRaw.startsWith("ERROR:")) {
        try {
          for (const entry of JSON.parse(listRaw)) {
            if (entry?.slug) {
              sectorSummaries[entry.slug] = runNodeScriptSafe(sectorScript, ["--repo-root", repoRoot, "summary", entry.slug]);
            }
          }
        } catch {
          // ignore parse errors
        }
      }
    }
  }
  const modifiedFiles = scanModifiedNotes(notesDir, sinceMs);
  const hygiene = opts.hygiene ? await auditWorld(client, { repoRoot }) : null;

  const bundle = {
    session,
    collectedAt: new Date().toISOString(),
    sinceIso,
    marker,
    world,
    sessionLog: {
      events: logEvents,
      summary: sessionLog?.summary ?? null
    },
    recap,
    changedDocs,
    chat: Array.isArray(chat) ? chat : (chat?.messages ?? []),
    partyStates,
    modifiedFiles,
    graphSummary,
    sectorSummaries,
    ...(hygiene ? { hygiene } : {})
  };

  fs.mkdirSync(outDir, { recursive: true });
  const label = session > 0 ? `session-${session}` : "session-latest";
  const bundlePath = path.join(outDir, `${label}-bundle.json`);
  const sessionLogPath = path.join(outDir, `${label}-log.json`);
  const telemetryMdPath = path.join(outDir, `${label}-telemetry.md`);
  writeJsonAtomic(bundlePath, bundle, { compact: true });
  writeJsonAtomic(sessionLogPath, sessionLog ?? { events: logEvents, summary: null }, { compact: true });
  fs.writeFileSync(telemetryMdPath, formatTelemetryMarkdown(bundle), "utf8");

  return {
    ok: true,
    session,
    sinceIso,
    markerFound: Boolean(marker),
    markerLabel: marker?.label ?? null,
    bundlePath: toPosixPath(bundlePath),
    sessionLogPath: toPosixPath(sessionLogPath),
    telemetryMdPath: toPosixPath(telemetryMdPath),
    counts: {
      sessionLogEvents: logEvents.length,
      changedDocs: changedDocs?.documents?.length ?? changedDocs?.count ?? 0,
      chatMessages: bundle.chat.length,
      partyActors: partyStates.length,
      modifiedFiles: modifiedFiles.length,
      sectors: Object.keys(sectorSummaries).length
    }
  };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = { pcFolder: "PCs", hygiene: false, json: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--session") opts.session = Number(args[++i]);
    else if (a === "--since") opts.since = args[++i];
    else if (a === "--sector") opts.sector = args[++i];
    else if (a === "--pc-folder") opts.pcFolder = args[++i];
    else if (a === "--ship-actor") opts.shipActor = args[++i];
    else if (a === "--hygiene") opts.hygiene = true;
    else if (a === "--out") opts.outDir = args[++i];
    else if (a === "--json") opts.json = true;
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv);
  try {
    const result = await withFoundryClient((client) => collectSessionBundle(client, opts));
    console.log(JSON.stringify(result, null, opts.json ? 0 : 2));
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
    process.exit(1);
  }
}
