#!/usr/bin/env node
/**
 * Deterministic Post-Session Phase 4 Applier (zero LLM tokens for approved edits).
 *
 * Applies a GM-approved session-N-updates.json bundle against live Foundry VTT over
 * the local WS mcp-proxy bridge, updates sector.json / starmap charts, patches
 * campaign-graph.json, and drops the "Session N Processed" marker.
 *
 * Usage:
 *   node mcp-server/scripts/factory/apply-session-updates.mjs <updatesJsonPath> [--dry-run] [--json]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { markdownToFoundryHtml } from "../../dist/markdown.js";
import { withFoundryClient } from "../foundry-client.mjs";
import { findRepoRoot } from "./lib/catalogs.mjs";
import { upsertCampaignGraph } from "./lib/graph.mjs";
import { readJsonFile, resolveQueryScript, toPosixPath, writeJsonAtomic } from "./lib/manifest.mjs";
import { replaceTextInHtml } from "./apply-sector-postprocess.mjs";

function resolveLocal(relPath, repoRoot) {
  return path.isAbsolute(relPath) ? relPath : path.join(repoRoot, relPath);
}

function buildPlanOps(plan) {
  const ops = [];
  let n = 1;
  const push = (step, action, summary) => ops.push({ order: n++, step, action, summary });

  for (const jp of plan.journalPages ?? []) {
    push("journalPages", "journals.upsert_page", `${jp.journalId} -> "${jp.pageName}"`);
  }
  for (const rem of plan.tokenRemovals ?? []) {
    push("tokenRemovals", "tokens.delete", `${rem.sceneId}: delete ${rem.tokenIds?.length ?? 0} token(s)`);
  }
  for (const mv of plan.tokenMoves ?? []) {
    push("tokenMoves", "tokens.move", `${mv.sceneId}: move ${mv.tokenId} -> (${mv.x}, ${mv.y})`);
  }
  for (const upd of plan.tokenUpdates ?? []) {
    push("tokenUpdates", "tokens.update", `${upd.sceneId}: update ${upd.tokenId}`);
  }
  for (const a of plan.actorUpdates ?? []) {
    push("actorUpdates", "actors.update", `${a.actorId}${a.replaceItems ? " (replaceItems)" : ""}`);
  }
  for (const s of plan.sceneUpdates ?? []) {
    push("sceneUpdates", "scenes.update", `${s.sceneId}`);
  }
  for (const sr of plan.sectorReveals ?? []) {
    push(
      "sectorReveals",
      "local:sector.json+starmap",
      `${sr.sectorSlug}: reveal ${sr.revealStarIds?.length ?? 0} star(s), ${sr.revealLanes?.length ?? 0} lane(s)`
    );
  }
  if (plan.graph && (plan.graph.nodes?.length || plan.graph.edges?.length || plan.graph.removeNodeIds?.length || plan.graph.removeEdges?.length)) {
    push(
      "graph",
      "local:campaign-graph.json",
      `upsert ${plan.graph.nodes?.length ?? 0} node(s), ${plan.graph.edges?.length ?? 0} edge(s)`
    );
  }
  if (plan.markSession !== false && (plan.markerLabel || plan.session)) {
    const label = plan.markerLabel || `Session ${plan.session} Processed`;
    push("marker", "world.session_log", `mark "${label}"`);
  }
  return ops;
}

/**
 * Executes an approved session updates plan against a connected FoundryProxyClient.
 */
export async function applySessionUpdates(rawPlan, client, opts = {}) {
  const plan = rawPlan && typeof rawPlan === "object" ? rawPlan : {};
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : findRepoRoot();
  const dryRun = Boolean(opts.dryRun);
  const operations = buildPlanOps(plan);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      operationCount: operations.length,
      operations
    };
  }

  const summary = {
    journalPages: 0,
    tokenRemovals: 0,
    tokenMoves: 0,
    tokenUpdates: 0,
    actorUpdates: 0,
    sceneUpdates: 0,
    sectorReveals: [],
    graphSync: null,
    marker: null
  };

  // 1. Journal pages (supports full replacement, HTML-safe patches[], and append/appendHtml)
  const fetchedJournals = new Map();
  for (const jp of plan.journalPages ?? []) {
    let contentHtml =
      jp.contentHtml !== undefined
        ? jp.contentHtml
        : jp.content !== undefined
          ? markdownToFoundryHtml(jp.content)
          : undefined;

    const hasPatchOrAppend =
      (Array.isArray(jp.patches) && jp.patches.length > 0) ||
      jp.append !== undefined ||
      jp.appendHtml !== undefined;

    if (hasPatchOrAppend) {
      let baseHtml = contentHtml;
      if (baseHtml === undefined) {
        let jDoc = fetchedJournals.get(jp.journalId);
        if (!jDoc) {
          jDoc = await client.request("journals.get", { journalId: jp.journalId, contentMode: "html" });
          fetchedJournals.set(jp.journalId, jDoc);
        }
        const existingPage = (jDoc?.pages ?? []).find(
          (p) => (jp.pageId && p.id === jp.pageId) || String(p.name ?? "") === String(jp.pageName ?? "")
        );
        baseHtml = String(existingPage?.content ?? "");
      }
      for (const patch of jp.patches ?? []) {
        const res = replaceTextInHtml(baseHtml, patch.find, patch.replace, {
          regex: Boolean(patch.regex),
          flags: patch.flags ?? "g",
          replaceAll: patch.replaceAll !== false
        });
        baseHtml = res.html;
      }
      if (jp.appendHtml !== undefined) {
        const add = String(jp.appendHtml);
        baseHtml = baseHtml ? `${baseHtml}\n${add}` : add;
      } else if (jp.append !== undefined) {
        const addHtml = markdownToFoundryHtml(String(jp.append));
        baseHtml = baseHtml ? `${baseHtml}\n${addHtml}` : addHtml;
      }
      contentHtml = baseHtml;
    }

    await client.request("journals.upsert_page", {
      journalId: jp.journalId,
      ...(jp.pageId ? { pageId: jp.pageId } : {}),
      pageName: jp.pageName,
      type: jp.type || "text",
      ...(contentHtml !== undefined ? { contentHtml } : {}),
      ...(jp.src !== undefined ? { src: jp.src } : {})
    });
    summary.journalPages++;
  }

  // 2. Token removals / moves / updates
  for (const rem of plan.tokenRemovals ?? []) {
    if (!rem?.tokenIds?.length) continue;
    await client.request("tokens.delete", {
      sceneId: rem.sceneId,
      tokenIds: rem.tokenIds
    });
    summary.tokenRemovals += rem.tokenIds.length;
  }
  for (const mv of plan.tokenMoves ?? []) {
    await client.request("tokens.move", {
      sceneId: mv.sceneId,
      tokenId: mv.tokenId,
      x: mv.x,
      y: mv.y,
      coordMode: mv.coordMode ?? "normalized",
      ...(mv.animate !== undefined ? { animate: mv.animate } : {})
    });
    summary.tokenMoves++;
  }
  for (const upd of plan.tokenUpdates ?? []) {
    await client.request("tokens.update", {
      sceneId: upd.sceneId,
      tokenId: upd.tokenId,
      updates: upd.updates ?? {}
    });
    summary.tokenUpdates++;
  }

  // 3. Actor updates
  for (const a of plan.actorUpdates ?? []) {
    const shorthand = a.shorthand
      ? {
          ...a.shorthand,
          ...(a.shorthand.biography !== undefined
            ? { biography: markdownToFoundryHtml(a.shorthand.biography) }
            : {})
        }
      : undefined;
    const hasEmbeddedInput =
      (Array.isArray(a.actions) && a.actions.length > 0) ||
      (Array.isArray(a.compendiumItemUuids) && a.compendiumItemUuids.length > 0) ||
      (Array.isArray(a.items) && a.items.length > 0);
    if (hasEmbeddedInput && a.replaceItems === undefined) {
      summary.warnings = summary.warnings ?? [];
      summary.warnings.push(
        `actorUpdates["${a.actorId}"]: actions/compendiumItemUuids/items provided without replaceItems: true; Foundry will ignore embedded item changes.`
      );
    }
    await client.request("actors.update", {
      actorId: a.actorId,
      ...(a.name !== undefined ? { name: a.name } : {}),
      ...(a.img !== undefined ? { img: a.img } : {}),
      ...(a.folderPath !== undefined ? { folderPath: a.folderPath } : {}),
      ...(shorthand ? { shorthand } : {}),
      ...(a.system !== undefined ? { system: a.system } : {}),
      ...(a.prototypeToken !== undefined ? { prototypeToken: a.prototypeToken } : {}),
      ...(a.actions !== undefined ? { actions: a.actions } : {}),
      ...(a.compendiumItemUuids !== undefined ? { compendiumItemUuids: a.compendiumItemUuids } : {}),
      ...(a.items !== undefined ? { items: a.items } : {}),
      ...(a.replaceItems !== undefined ? { replaceItems: a.replaceItems } : {})
    });
    summary.actorUpdates++;
  }

  // 4. Scene updates
  for (const s of plan.sceneUpdates ?? []) {
    await client.request("scenes.update", {
      sceneId: s.sceneId,
      ...(s.folderPath ? { folderPath: s.folderPath } : {}),
      updates: s.updates ?? {}
    });
    summary.sceneUpdates++;
  }

  // 5. Sector reveals (edit sector.json -> validate -> render-starmap.ps1 -> upload & update Sector Scene)
  const renderScript = path.join(repoRoot, ".agents", "skills", "dnd-battle-maps", "scripts", "render-starmap.ps1");
  const querySectorScript = resolveQueryScript("query-sector.mjs", repoRoot);
  for (const sr of plan.sectorReveals ?? []) {
    const sectorDir = path.join(repoRoot, "campaign-notes", "sectors", sr.sectorSlug);
    const sectorJsonPath = path.join(sectorDir, "sector.json");
    if (!fs.existsSync(sectorJsonPath)) {
      throw new Error(`sector.json not found for sectorReveal "${sr.sectorSlug}": ${sectorJsonPath}`);
    }
    const sectorData = readJsonFile(sectorJsonPath);
    let starsRevealed = 0;
    let lanesRevealed = 0;

    for (const starId of sr.revealStarIds ?? []) {
      const hit = (sectorData.stars ?? []).find((st) => st.id === starId);
      if (hit) {
        hit.hidden = false;
        starsRevealed++;
      }
    }
    for (const [starId, patch] of Object.entries(sr.starUpdates ?? {})) {
      const hit = (sectorData.stars ?? []).find((st) => st.id === starId);
      if (hit && patch && typeof patch === "object") {
        Object.assign(hit, patch);
      }
    }
    for (const rl of sr.revealLanes ?? []) {
      const hit = (sectorData.lanes ?? []).find(
        (l) =>
          (l.from === rl.from && l.to === rl.to) ||
          (l.from === rl.to && l.to === rl.from)
      );
      if (hit) {
        hit.type = rl.newType || "frontier";
        hit.hidden = false;
        lanesRevealed++;
      }
    }

    const prevSectorContent = fs.existsSync(sectorJsonPath) ? fs.readFileSync(sectorJsonPath, "utf8") : null;
    writeJsonAtomic(sectorJsonPath, sectorData);

    if (querySectorScript) {
      try {
        execFileSync(process.execPath, [querySectorScript, "--repo-root", repoRoot, "validate", sr.sectorSlug], { stdio: "pipe" });
      } catch (err) {
        if (prevSectorContent !== null) {
          fs.writeFileSync(sectorJsonPath, prevSectorContent, "utf8");
        }
        throw err;
      }
    }

    let rerendered = false;
    if (sr.rerenderChart !== false && fs.existsSync(renderScript) && sectorData.backdropPath && sectorData.chartPath) {
      const backdropAbs = resolveLocal(sectorData.backdropPath, repoRoot);
      const chartAbs = resolveLocal(sectorData.chartPath, repoRoot);
      if (fs.existsSync(backdropAbs)) {
        execFileSync(
          "powershell",
          [
            "-ExecutionPolicy", "Bypass",
            "-File", renderScript,
            "-BackdropPath", backdropAbs,
            "-StarsJsonPath", sectorJsonPath,
            "-OutputPath", chartAbs,
            "-Tier", "SPACE-SECTOR"
          ],
          { stdio: "pipe" }
        );
        if (sectorData.gmChartPath) {
          execFileSync(
            "powershell",
            [
              "-ExecutionPolicy", "Bypass",
              "-File", renderScript,
              "-BackdropPath", backdropAbs,
              "-StarsJsonPath", sectorJsonPath,
              "-OutputPath", resolveLocal(sectorData.gmChartPath, repoRoot),
              "-Tier", "SPACE-SECTOR",
              "-IncludeHidden"
            ],
            { stdio: "pipe" }
          );
        }
        rerendered = true;
      }
    }

    let sceneUpdated = false;
    if (sr.updateSectorScene !== false && sectorData.foundry?.sceneId && sectorData.chartPath) {
      const chartAbs = resolveLocal(sectorData.chartPath, repoRoot);
      if (fs.existsSync(chartAbs)) {
        const up = await client.uploadFile(chartAbs, {
          targetDir: sr.uploadDir || `assets/foundry-mayo-mcp/maps/sectors/${sr.sectorSlug}`
        });
        await client.request("scenes.update", {
          sceneId: sectorData.foundry.sceneId,
          updates: { "background.src": up.path }
        });
        sceneUpdated = true;
      }
    }

    summary.sectorReveals.push({
      sectorSlug: sr.sectorSlug,
      starsRevealed,
      lanesRevealed,
      rerendered,
      sceneUpdated
    });
  }

  // 6. campaign-graph.json patch
  if (
    plan.graph &&
    (plan.graph.nodes?.length ||
      plan.graph.edges?.length ||
      plan.graph.removeNodeIds?.length ||
      plan.graph.removeEdges?.length)
  ) {
    const graphPatch = {
      ...plan.graph,
      ...(plan.graph.lastUpdatedSession === undefined && typeof plan.session === "number"
        ? { lastUpdatedSession: plan.session }
        : {})
    };
    summary.graphSync = upsertCampaignGraph(repoRoot, graphPatch);
  }

  // 7. Drop "Session N Processed" marker
  if (plan.markSession !== false && (plan.markerLabel || plan.session)) {
    const label = plan.markerLabel || `Session ${plan.session} Processed`;
    summary.marker = await client.request("world.session_log", {
      operation: "mark",
      label,
      notes: plan.markerNotes || ""
    });
  }

  return {
    ok: true,
    dryRun: false,
    operationCount: operations.length,
    summary
  };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = { planPath: null, dryRun: false, json: false, pretty: false, summary: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--pretty") opts.pretty = true;
    else if (a === "--summary") opts.summary = true;
    else if (!a.startsWith("-") && !opts.planPath) opts.planPath = a;
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv);
  if (!opts.planPath) {
    console.error("Usage: node mcp-server/scripts/factory/apply-session-updates.mjs <updatesJsonPath> [--dry-run] [--summary] [--json] [--pretty]");
    process.exit(1);
  }
  const absPlan = path.resolve(opts.planPath);
  if (!fs.existsSync(absPlan)) {
    console.error(`Session updates JSON not found: "${absPlan}"`);
    process.exit(1);
  }
  const raw = readJsonFile(absPlan);
  const repoRoot = findRepoRoot(path.dirname(absPlan));
  try {
    const result = opts.dryRun
      ? await applySessionUpdates(raw, null, { repoRoot, dryRun: true })
      : await withFoundryClient((client) => applySessionUpdates(raw, client, { repoRoot, dryRun: false }));
    const out = opts.summary && opts.dryRun
      ? { ok: result.ok, dryRun: true, operationCount: result.operationCount }
      : result;
    console.log(JSON.stringify(out, null, opts.pretty ? 2 : 0));
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exit(1);
  }
}
