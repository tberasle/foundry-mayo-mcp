#!/usr/bin/env node
/**
 * Deterministic, Idempotent Sector Post-Processing Applier (zero LLM tokens).
 *
 * Applies a GM-approved post-process-plan.json bundle against live Foundry VTT
 * over the local WS mcp-proxy bridge:
 *   1. questCompendium (creates/updates GM-only "<Sector> — GM Quest & Arc Compendium",
 *      records foundry.questJournalId in sector.json, writes quest-compendium.md mirror)
 *   2. journalPages (supports {{QUEST_COMPENDIUM_UUID}} substitution)
 *   3. mapNoteUpdates & mapNotePlacements
 *   4. regionDeletes & regionLinks
 *   5. sceneUpdates & actorUpdates
 *   6. rollTableUpdates
 *   7. sectorJsonPatch (validates via query-sector.mjs with rollback; optional starmap rerender)
 *   8. graph (campaign-graph.json upsert + validate)
 *
 * Usage:
 *   node mcp-server/scripts/factory/apply-sector-postprocess.mjs <planJsonPath> [--dry-run] [--json]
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

const QUEST_UUID_TOKEN = "{{QUEST_COMPENDIUM_UUID}}";

function resolveLocal(relPath, repoRoot) {
  return path.isAbsolute(relPath) ? relPath : path.join(repoRoot, relPath);
}

function replaceQuestToken(str, questJournalId) {
  if (typeof str !== "string" || !questJournalId) return str;
  return str.replaceAll(QUEST_UUID_TOKEN, `JournalEntry.${questJournalId}`);
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const DEFAULT_ADJECTIVE_GUARD =
  "(?!\\s+(?:Sector|Republic|Fleet|Command|High Command|Warmage|Picket|Ordnance|Deserter|Retaliation|Vessel|Corvette|Interceptor|Officer|Military|Nav|Quarantine|Logs|Shipping|Drop|Cleaner|Oni)\\b)";

/**
 * Safely replaces the first plain-text match of `pattern` in HTML with `@UUID[uuid]{match}`.
 * Never injects inside HTML tags, <code>, <h1>..<h6> headings, or existing @UUID[...] links.
 */
export function linkFirstTextMatch(html, pattern, uuid) {
  if (!html || !uuid || html.includes(uuid)) return { html, changed: false };
  const rx = pattern instanceof RegExp ? pattern : new RegExp(`\\b${escapeRegex(pattern)}\\b${DEFAULT_ADJECTIVE_GUARD}`, "i");
  const tokenRe = /(@UUID\[[^\]]+\]\{[^}]*\}|<[^>]+>|[^<@]+|@)/g;
  const parts = String(html).match(tokenRe);
  if (!parts) return { html, changed: false };
  let insideCode = 0;
  let insideHeading = 0;
  let changed = false;
  const out = parts.map((tok) => {
    if (tok.startsWith("<")) {
      const lower = tok.toLowerCase();
      if (/^<code\b/.test(lower)) insideCode++;
      else if (/^<\/code\b/.test(lower)) insideCode = Math.max(0, insideCode - 1);
      else if (/^<h[1-6]\b/.test(lower)) insideHeading++;
      else if (/^<\/h[1-6]\b/.test(lower)) insideHeading = Math.max(0, insideHeading - 1);
      return tok;
    }
    if (changed || tok.startsWith("@UUID[") || insideCode > 0 || insideHeading > 0) return tok;
    if (rx.test(tok)) {
      changed = true;
      return tok.replace(rx, (m) => `@UUID[${uuid}]{${m}}`);
    }
    return tok;
  });
  return { html: out.join(""), changed };
}

function buildTargetPattern(targetName) {
  const clean = String(targetName ?? "").replace(/"[^"]+"/g, "").trim();
  const base = clean.replace(/\s*\([^)]+\)\s*$/, "").trim();
  const candidates = [...new Set([clean, base].filter((x) => x.length >= 4))];
  if (candidates.length === 0) return null;
  const alt = candidates.map((c) => escapeRegex(c)).join("|");
  return new RegExp(`\\b(?:${alt})\\b${DEFAULT_ADJECTIVE_GUARD}`, "i");
}

/**
 * Safely replaces plain-text occurrences of `find` in HTML with `replace`.
 * Never touches HTML tags, <code> blocks, or existing @UUID[...]{...} links.
 */
export function replaceTextInHtml(html, find, replace, { regex = false, flags = "g", replaceAll = true, includeHeadings = true } = {}) {
  if (!html || find === undefined || find === null || find === "") return { html: String(html ?? ""), changed: false, count: 0 };
  let rx;
  if (find instanceof RegExp) {
    rx = find;
  } else if (regex) {
    const effFlags = replaceAll && !flags.includes("g") ? `${flags}g` : flags;
    rx = new RegExp(String(find), effFlags);
  } else {
    rx = new RegExp(escapeRegex(String(find)), replaceAll ? "g" : "");
  }
  const tokenRe = /(@UUID\[[^\]]+\]\{[^}]*\}|<[^>]+>|[^<@]+|@)/g;
  const parts = String(html).match(tokenRe);
  if (!parts) return { html: String(html), changed: false, count: 0 };

  let insideCode = 0;
  let insideHeading = 0;
  let count = 0;
  const replacementStr = String(replace ?? "");
  const out = parts.map((tok) => {
    if (tok.startsWith("<")) {
      const lower = tok.toLowerCase();
      if (/^<code\b/.test(lower)) insideCode++;
      else if (/^<\/code\b/.test(lower)) insideCode = Math.max(0, insideCode - 1);
      else if (/^<h[1-6]\b/.test(lower)) insideHeading++;
      else if (/^<\/h[1-6]\b/.test(lower)) insideHeading = Math.max(0, insideHeading - 1);
      return tok;
    }
    if (tok.startsWith("@UUID[") || insideCode > 0 || (!includeHeadings && insideHeading > 0)) return tok;
    if (!replaceAll && count > 0) return tok;
    if (rx.global) rx.lastIndex = 0;
    if (!rx.test(tok)) return tok;
    if (rx.global) rx.lastIndex = 0;
    return tok.replace(rx, (...args) => {
      count++;
      if (regex) {
        return replacementStr.replace(/\$(\d+|&)/g, (_, grp) => (grp === "&" ? args[0] : (args[Number(grp)] ?? "")));
      }
      return replacementStr;
    });
  });
  return { html: out.join(""), changed: count > 0, count };
}

/**
 * Splits a Quest Compendium Markdown file by `## <Page Name>` headings into page objects.
 */
export function parsePagesFromMarkdown(mdText) {
  const lines = String(mdText ?? "").replace(/^\uFEFF/, "").split(/\r?\n/);
  const pages = [];
  let current = null;
  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      if (current) pages.push({ name: current.name, type: "text", content: current.lines.join("\n").trim() });
      current = { name: m[1].trim(), lines: [] };
      continue;
    }
    if (current) {
      if (line.trim() === "---" && current.lines.length === 0) continue;
      current.lines.push(line);
    }
  }
  if (current) {
    const body = current.lines.join("\n").replace(/\n---\s*$/, "").trim();
    pages.push({ name: current.name, type: "text", content: body });
  }
  // Clean trailing horizontal rules left between pages
  for (const p of pages) {
    p.content = p.content.replace(/(?:\r?\n)+---\s*$/, "").trim();
  }
  return pages;
}

function resolveQuestPages(qc, repoRoot) {
  if (!qc) return [];
  if (Array.isArray(qc.pages) && qc.pages.length > 0) return qc.pages;
  if (qc.pagesFromMarkdown) {
    const mdPath = resolveLocal(qc.pagesFromMarkdown, repoRoot);
    if (!fs.existsSync(mdPath)) {
      throw new Error(`questCompendium.pagesFromMarkdown not found: "${mdPath}"`);
    }
    return parsePagesFromMarkdown(fs.readFileSync(mdPath, "utf8"));
  }
  return [];
}

function buildPlanOps(plan, repoRoot) {
  const ops = [];
  let n = 1;
  const push = (step, action, summary) => ops.push({ order: n++, step, action, summary });

  if (plan.questCompendium && (Array.isArray(plan.questCompendium.pages) || plan.questCompendium.pagesFromMarkdown)) {
    const pCount = Array.isArray(plan.questCompendium.pages)
      ? plan.questCompendium.pages.length
      : (repoRoot ? resolveQuestPages(plan.questCompendium, repoRoot).length : "md");
    push(
      "questCompendium",
      "journals.createOrUpsert",
      `${plan.questCompendium.name || "(default Quest Compendium)"} (${pCount} page(s), gmOnly: true)`
    );
  }
  for (const jp of plan.journalPages ?? []) {
    push("journalPages", "journals.upsert_page", `${jp.journalId} -> "${jp.pageName}"`);
  }
  for (const jtp of plan.journalTextPatches ?? []) {
    const parts = [];
    if (jtp.patches?.length) parts.push(`${jtp.patches.length} patch(es)`);
    if (jtp.append || jtp.appendHtml) parts.push("append");
    push("journalTextPatches", "journals.upsert_page", `${jtp.journalId} -> "${jtp.pageName}" (${parts.join(", ") || "noop"})`);
  }
  for (const jo of plan.journalOwnershipUpdates ?? []) {
    const label = jo.ownership ? JSON.stringify(jo.ownership) : (jo.gmOnly ? "gmOnly" : "public");
    push("journalOwnershipUpdates", "journals.update", `${jo.journalId} -> ownership ${label}`);
  }
  if (plan.autoFixIdLeaks?.enabled) {
    push("autoFixIdLeaks", "journals.upsert_page", "Deterministically replace leaked draft star IDs in live journals");
  }
  if (plan.autoLinkCandidates?.enabled) {
    push("autoLinkCandidates", "journals.upsert_page", "Auto-link plain-text candidate-crosslink @UUID mentions from post-process-audit.json");
  }
  for (const mn of plan.mapNoteUpdates ?? []) {
    push("mapNoteUpdates", "notes.update", `${mn.sceneId}: note ${mn.noteId}`);
  }
  for (const mp of plan.mapNotePlacements ?? []) {
    push("mapNotePlacements", "notes.place", `${mp.sceneId}: place ${mp.notes?.length ?? 0} note(s)`);
  }
  for (const rd of plan.regionDeletes ?? []) {
    push("regionDeletes", "regions.delete", `${rd.sceneId}: delete ${rd.regionIds?.length ?? 0} region(s)`);
  }
  for (const rl of plan.regionLinks ?? []) {
    push("regionLinks", "regions.link_scenes", `${rl.fromSceneId} <-> ${rl.toSceneId} (${rl.transitMode || "ship-to-ship"})`);
  }
  for (const su of plan.sceneUpdates ?? []) {
    push("sceneUpdates", "scenes.update", `${su.sceneId}`);
  }
  for (const au of plan.actorUpdates ?? []) {
    push("actorUpdates", "actors.update", `${au.actorId}${au.replaceItems ? " (replaceItems)" : ""}`);
  }
  for (const rt of plan.rollTableUpdates ?? []) {
    push("rollTableUpdates", "rolltables.manage", `${rt.name || rt.tableId} (${rt.results?.length ?? 0} result(s))`);
  }
  if (plan.sectorJsonPatch || plan.questCompendium) {
    push(
      "sectorJsonPatch",
      "local:sector.json",
      `${plan.sectorSlug}: patch sector.json${plan.sectorJsonPatch?.rerenderChart ? " + rerenderChart" : ""}`
    );
  }
  if (
    plan.graph &&
    (plan.graph.nodes?.length ||
      plan.graph.edges?.length ||
      plan.graph.removeNodeIds?.length ||
      plan.graph.removeEdges?.length)
  ) {
    push(
      "graph",
      "local:campaign-graph.json",
      `upsert ${plan.graph.nodes?.length ?? 0} node(s), ${plan.graph.edges?.length ?? 0} edge(s)`
    );
  }
  return ops;
}

function buildQuestMirrorMarkdown(title, pages) {
  const lines = [`# ${title}`, "", "> [!NOTE] GM-Only Quest & Arc Compendium (`ownership: { default: 0 }`)", ""];
  for (const [idx, p] of pages.entries()) {
    if (p.type === "image") continue;
    if (idx > 0) lines.push("", "---", "");
    lines.push(`## ${p.name}`, "");
    lines.push(String(p.content ?? "").trim());
  }
  return lines.join("\n").trimEnd() + "\n";
}

/**
 * Applies an approved sector post-processing plan against a connected FoundryProxyClient.
 */
export async function applySectorPostProcess(rawPlan, client, opts = {}) {
  const plan = rawPlan && typeof rawPlan === "object" ? rawPlan : {};
  if (!plan.sectorSlug) {
    throw new Error("post-process plan requires sectorSlug.");
  }

  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : findRepoRoot();
  const dryRun = Boolean(opts.dryRun);
  const operations = buildPlanOps(plan, repoRoot);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      sectorSlug: plan.sectorSlug,
      operationCount: operations.length,
      operations
    };
  }

  const sectorDir = path.join(repoRoot, "campaign-notes", "sectors", plan.sectorSlug);
  const sectorJsonPath = path.join(sectorDir, "sector.json");
  if (!fs.existsSync(sectorJsonPath)) {
    throw new Error(`sector.json not found for "${plan.sectorSlug}": ${sectorJsonPath}`);
  }
  const sectorData = readJsonFile(sectorJsonPath);
  const batch = `sector-${plan.sectorSlug}`;
  const defaultFolder = sectorData.foundry?.folderPath || `Generated Systems/${sectorData.sectorName}`;

  const summary = {
    questCompendium: null,
    journalPages: 0,
    journalTextPatchedPages: 0,
    journalTextPatchCount: 0,
    journalOwnershipUpdates: 0,
    idLeaksFixedPages: 0,
    idLeaksFixedCount: 0,
    autoLinkedPages: 0,
    autoLinkedCount: 0,
    mapNoteUpdates: 0,
    mapNotePlacements: 0,
    regionDeletes: 0,
    regionLinks: 0,
    sceneUpdates: 0,
    actorUpdates: 0,
    rollTableUpdates: 0,
    sectorJsonUpdated: false,
    chartRerendered: false,
    sectorSceneUpdated: false,
    graphSync: null,
    warnings: []
  };

  let questJournalId = sectorData.foundry?.questJournalId ?? null;

  // 1. Quest & Arc Compendium (GM-only, idempotent; supports inline pages[] or pagesFromMarkdown)
  const resolvedQuestPages = plan.questCompendium ? resolveQuestPages(plan.questCompendium, repoRoot) : [];
  if (plan.questCompendium && resolvedQuestPages.length > 0) {
    const qc = plan.questCompendium;
    const qcName = qc.name || `${sectorData.sectorName} — GM Quest & Arc Compendium`;
    const qcFolder = qc.folderPath || defaultFolder;
    const preparedPages = resolvedQuestPages.map((p, idx) => ({
      name: p.name || `Page ${idx + 1}`,
      type: p.type || "text",
      sort: p.sort !== undefined ? Number(p.sort) : idx * 10,
      ...(p.type === "image"
        ? { src: p.src }
        : {
            contentHtml:
              p.contentHtml !== undefined
                ? p.contentHtml
                : markdownToFoundryHtml(p.content ?? "")
          })
    }));

    // Idempotent resolution: explicit journalId -> sector.json questJournalId -> exact name in folder
    let targetJournalId = qc.journalId ?? questJournalId ?? null;
    if (targetJournalId) {
      try {
        await client.request("journals.get", { journalId: targetJournalId, contentMode: "html" });
      } catch {
        targetJournalId = null;
      }
    }
    if (!targetJournalId) {
      const listRes = await client.request("journals.list", { folderPath: qcFolder });
      const list = Array.isArray(listRes) ? listRes : (listRes?.journals ?? []);
      const hit = list.find((j) => String(j.name ?? "").toLowerCase() === qcName.toLowerCase());
      if (hit?.id) targetJournalId = hit.id;
    }

    let action;
    if (targetJournalId) {
      for (const page of preparedPages) {
        await client.request("journals.upsert_page", {
          journalId: targetJournalId,
          pageName: page.name,
          type: page.type,
          sort: page.sort,
          ...(page.type === "image" ? { src: page.src } : { contentHtml: page.contentHtml })
        });
      }
      action = "updated";
    } else {
      const created = await client.request("journals.create", {
        name: qcName,
        folderPath: qcFolder,
        pages: preparedPages,
        ownership: { default: 0 },
        batch,
        source: "sector-postprocess"
      });
      targetJournalId = created?.id ?? created?.journal?.id;
      if (!targetJournalId) {
        throw new Error(`journals.create returned no id for Quest Compendium "${qcName}".`);
      }
      action = "created";
    }

    questJournalId = targetJournalId;

    let mirrorPath = null;
    if (qc.writeLocalMirror !== false) {
      const mirrorAbs = path.join(sectorDir, "quest-compendium.md");
      const sourceAbs = qc.pagesFromMarkdown ? path.resolve(resolveLocal(qc.pagesFromMarkdown, repoRoot)) : null;
      if (!sourceAbs || path.resolve(mirrorAbs) !== sourceAbs) {
        fs.mkdirSync(sectorDir, { recursive: true });
        fs.writeFileSync(mirrorAbs, buildQuestMirrorMarkdown(qcName, resolvedQuestPages), "utf8");
      }
      mirrorPath = toPosixPath(path.relative(repoRoot, mirrorAbs));
    }

    summary.questCompendium = {
      action,
      journalId: questJournalId,
      name: qcName,
      pagesCount: preparedPages.length,
      mirrorPath
    };
  }

  // 2. Journal page upserts (supports {{QUEST_COMPENDIUM_UUID}})
  const touchedPages = new Map(); // `${journalId}::${pageName}` -> latest contentHtml
  for (const jp of plan.journalPages ?? []) {
    const rawHtml = jp.contentHtml !== undefined ? replaceQuestToken(jp.contentHtml, questJournalId) : undefined;
    const rawMd = jp.content !== undefined ? replaceQuestToken(jp.content, questJournalId) : undefined;
    const contentHtml = rawHtml !== undefined ? rawHtml : rawMd !== undefined ? markdownToFoundryHtml(rawMd) : undefined;
    await client.request("journals.upsert_page", {
      journalId: jp.journalId,
      ...(jp.pageId ? { pageId: jp.pageId } : {}),
      pageName: jp.pageName,
      type: jp.type || "text",
      ...(jp.sort !== undefined ? { sort: Number(jp.sort) } : {}),
      ...(contentHtml !== undefined ? { contentHtml } : {}),
      ...(jp.src !== undefined ? { src: jp.src } : {})
    });
    if (contentHtml !== undefined) touchedPages.set(`${jp.journalId}::${jp.pageName}`, contentHtml);
    summary.journalPages++;
  }

  // 2b. Journal ownership updates (GM-only / player visibility)
  for (const jo of plan.journalOwnershipUpdates ?? []) {
    const ownership = jo.ownership ?? (jo.gmOnly !== undefined ? { default: jo.gmOnly ? 0 : 2 } : null);
    if (!ownership) continue;
    await client.request("journals.update", {
      journalId: jo.journalId,
      ownership
    });
    summary.journalOwnershipUpdates++;
  }

  // 2c. Shared live-journal cache & batched dirtyPages for journalTextPatches, autoFixIdLeaks, and autoLinkCandidates
  const needsJournalBatch =
    (Array.isArray(plan.journalTextPatches) && plan.journalTextPatches.length > 0) ||
    Boolean(plan.autoFixIdLeaks?.enabled) ||
    Boolean(plan.autoLinkCandidates?.enabled);

  if (needsJournalBatch) {
    const defaultAuditPath = path.join(sectorDir, "post-process-audit.json");
    const defaultCachePath = path.join(sectorDir, "post-process-live-journals.json");
    const customCachePath =
      plan.autoLinkCandidates?.liveJournalsPath || plan.autoFixIdLeaks?.liveJournalsPath;
    const cachePath = customCachePath ? resolveLocal(customCachePath, repoRoot) : defaultCachePath;
    const liveCache = fs.existsSync(cachePath) ? readJsonFile(cachePath)?.journals ?? {} : {};

    const fetchedJournals = new Map();
    const getJournalDoc = async (ref) => {
      if (!ref) return null;
      if (fetchedJournals.has(ref)) return fetchedJournals.get(ref);
      if (liveCache[ref]) {
        fetchedJournals.set(ref, liveCache[ref]);
        return liveCache[ref];
      }
      const byName = Object.values(liveCache).find((j) => String(j.name ?? "").toLowerCase() === String(ref).toLowerCase());
      if (byName) {
        fetchedJournals.set(ref, byName);
        return byName;
      }
      try {
        const doc = await client.request("journals.get", { journalId: ref, contentMode: "html" });
        fetchedJournals.set(ref, doc);
        return doc;
      } catch {
        return null;
      }
    };

    const dirtyPages = new Map(); // `${journalId}::${pageName}` -> { journalId, pageName, html, reasons: Set }
    const markDirty = (journalId, pageName, html, reason) => {
      const key = `${journalId}::${pageName}`;
      const prev = dirtyPages.get(key);
      if (prev) {
        prev.html = html;
        prev.reasons.add(reason);
      } else {
        dirtyPages.set(key, { journalId, pageName, html, reasons: new Set([reason]) });
      }
    };
    const getPageHtml = (jDoc, page) => {
      const key = `${jDoc.id}::${page.name}`;
      return dirtyPages.get(key)?.html ?? touchedPages.get(key) ?? String(page.content ?? "");
    };

    // 2c-i. Deterministic journalTextPatches (find/replace + append without full-page re-emission)
    for (const jtp of plan.journalTextPatches ?? []) {
      const jDoc = await getJournalDoc(jtp.journalId);
      if (!jDoc?.id) {
        summary.warnings.push(`journalTextPatches: journal "${jtp.journalId}" not found.`);
        continue;
      }
      const page = (jDoc.pages ?? []).find(
        (p) => (jtp.pageId && p.id === jtp.pageId) || String(p.name ?? "") === String(jtp.pageName ?? "")
      );
      if (!page || page.type === "image") {
        summary.warnings.push(`journalTextPatches: page "${jtp.pageName || jtp.pageId}" not found in "${jDoc.name}".`);
        continue;
      }
      let curHtml = getPageHtml(jDoc, page);
      let changed = false;
      for (const patch of jtp.patches ?? []) {
        const rep = replaceQuestToken(String(patch.replace ?? ""), questJournalId);
        const res = replaceTextInHtml(curHtml, patch.find, rep, {
          regex: Boolean(patch.regex),
          flags: patch.flags ?? "g",
          replaceAll: patch.replaceAll !== false
        });
        if (res.changed) {
          curHtml = res.html;
          changed = true;
          summary.journalTextPatchCount += res.count;
        }
      }
      if (jtp.appendHtml !== undefined) {
        const add = replaceQuestToken(String(jtp.appendHtml), questJournalId);
        if (add) {
          curHtml = curHtml ? `${curHtml}\n${add}` : add;
          changed = true;
          summary.journalTextPatchCount++;
        }
      } else if (jtp.append !== undefined) {
        const addMd = replaceQuestToken(String(jtp.append), questJournalId);
        const addHtml = markdownToFoundryHtml(addMd);
        if (addHtml) {
          curHtml = curHtml ? `${curHtml}\n${addHtml}` : addHtml;
          changed = true;
          summary.journalTextPatchCount++;
        }
      }
      if (changed) markDirty(jDoc.id, page.name, curHtml, "patch");
    }

    // 2c-ii. Deterministic HTML-safe autoFixIdLeaks using post-process-audit.json
    if (plan.autoFixIdLeaks?.enabled) {
      const cfg = plan.autoFixIdLeaks;
      const auditPath = cfg.auditPath ? resolveLocal(cfg.auditPath, repoRoot) : defaultAuditPath;
      if (fs.existsSync(auditPath)) {
        const auditData = readJsonFile(auditPath);
        const excludeIds = new Set((cfg.excludeIds ?? []).map((x) => String(x).toLowerCase()));
        const includeJournals = Array.isArray(cfg.includeJournals) && cfg.includeJournals.length > 0
          ? new Set(cfg.includeJournals.map((x) => String(x).toLowerCase()))
          : null;
        const customMap = new Map(
          Object.entries(cfg.replacements ?? {}).map(([k, v]) => [String(k).toLowerCase(), String(v)])
        );

        const leaks = (auditData.idLeakIssues ?? []).filter((lk) => {
          if (lk.scope === "historical") return false;
          if (excludeIds.has(String(lk.leakedId ?? "").toLowerCase())) return false;
          if (includeJournals && !includeJournals.has(String(lk.source ?? "").toLowerCase()) && !includeJournals.has(String(lk.journalId ?? "").toLowerCase())) {
            return false;
          }
          return true;
        });

        for (const lk of leaks) {
          const jRef = lk.journalId || lk.source;
          const jDoc = await getJournalDoc(jRef);
          if (!jDoc?.id) continue;
          const page = (jDoc.pages ?? []).find((p) => p.name === lk.location || p.name === lk.pageName);
          if (!page || page.type === "image") continue;
          const targetName = customMap.get(String(lk.leakedId).toLowerCase()) ?? lk.canonicalName;
          if (!targetName) continue;
          const curHtml = getPageHtml(jDoc, page);
          const rx = new RegExp(`\\b${escapeRegex(lk.leakedId)}\\b`, "gi");
          const res = replaceTextInHtml(curHtml, rx, targetName, { replaceAll: true });
          if (res.changed) {
            markDirty(jDoc.id, page.name, res.html, "idLeak");
            summary.idLeaksFixedCount += res.count;
          }
        }
      } else {
        summary.warnings.push(`autoFixIdLeaks enabled but audit file not found: ${auditPath}`);
      }
    }

    // 2c-iii. Built-in HTML-safe autoLinkCandidates using audit + live journal cache
    if (plan.autoLinkCandidates?.enabled) {
      const cfg = plan.autoLinkCandidates;
      const auditPath = cfg.auditPath ? resolveLocal(cfg.auditPath, repoRoot) : defaultAuditPath;
      if (fs.existsSync(auditPath)) {
        const auditData = readJsonFile(auditPath);
        const excludeTargets = new Set((cfg.excludeTargets ?? []).map((x) => String(x).toLowerCase()));
        const includeJournals = Array.isArray(cfg.includeJournals) && cfg.includeJournals.length > 0
          ? new Set(cfg.includeJournals.map((x) => String(x).toLowerCase()))
          : null;
        const onlySystemLinks = Boolean(cfg.onlySystemLinks);

        const candidates = (auditData.missingCrossLinks ?? []).filter((c) => {
          if (c.kind !== "candidate-crosslink") return false;
          if (onlySystemLinks && !String(c.suggestedUuid ?? "").startsWith("Scene.")) return false;
          if (excludeTargets.has(String(c.targetName ?? "").toLowerCase())) return false;
          if (includeJournals && !includeJournals.has(String(c.fromJournal ?? "").toLowerCase()) && !includeJournals.has(String(c.journalId ?? "").toLowerCase())) return false;
          return true;
        });

        for (const c of candidates) {
          const jDoc = await getJournalDoc(c.journalId || c.fromJournal);
          if (!jDoc?.id) continue;
          const page = (jDoc.pages ?? []).find((p) => p.name === c.pageName);
          if (!page || page.type === "image") continue;
          const curHtml = getPageHtml(jDoc, page);
          const pat = buildTargetPattern(c.targetName);
          if (!pat) continue;
          const res = linkFirstTextMatch(curHtml, pat, c.suggestedUuid);
          if (res.changed) {
            markDirty(jDoc.id, page.name, res.html, "autoLink");
            summary.autoLinkedCount++;
          }
        }
      } else {
        summary.warnings.push(`autoLinkCandidates enabled but audit file not found: ${auditPath}`);
      }
    }

    for (const dp of dirtyPages.values()) {
      await client.request("journals.upsert_page", {
        journalId: dp.journalId,
        pageName: dp.pageName,
        contentHtml: dp.html
      });
      if (dp.reasons.has("patch")) summary.journalTextPatchedPages++;
      if (dp.reasons.has("idLeak")) summary.idLeaksFixedPages++;
      if (dp.reasons.has("autoLink")) summary.autoLinkedPages++;
    }
  }

  // 3. Map note updates & placements
  for (const mn of plan.mapNoteUpdates ?? []) {
    const updates = mn.updates ? { ...mn.updates } : undefined;
    await client.request("notes.update", {
      sceneId: mn.sceneId,
      noteId: mn.noteId,
      ...(updates ? { updates } : {}),
      ...(mn.x !== undefined ? { x: mn.x } : {}),
      ...(mn.y !== undefined ? { y: mn.y } : {}),
      ...(mn.coordMode ? { coordMode: mn.coordMode } : {})
    });
    summary.mapNoteUpdates++;
  }

  for (const mp of plan.mapNotePlacements ?? []) {
    const preparedNotes = (mp.notes ?? []).map((n) => {
      const desc = n.description !== undefined ? replaceQuestToken(n.description, questJournalId) : undefined;
      const contentHtml =
        n.contentHtml !== undefined
          ? replaceQuestToken(n.contentHtml, questJournalId)
          : desc !== undefined
            ? markdownToFoundryHtml(desc)
            : undefined;
      return {
        ...n,
        ...(contentHtml !== undefined ? { contentHtml } : {})
      };
    });
    await client.request("notes.place", {
      sceneId: mp.sceneId,
      ...(mp.journalId ? { journalId: mp.journalId } : {}),
      ...(mp.journalName ? { journalName: mp.journalName } : {}),
      ...(mp.journalFolderPath ? { journalFolderPath: mp.journalFolderPath } : {}),
      notes: preparedNotes,
      coordMode: mp.coordMode ?? "normalized",
      defaultGlobal: mp.defaultGlobal ?? false,
      ...(mp.replacePages !== undefined ? { replacePages: mp.replacePages } : {}),
      ...(mp.linkToScene !== undefined ? { linkToScene: mp.linkToScene } : {}),
      batch,
      source: "sector-postprocess"
    });
    summary.mapNotePlacements += preparedNotes.length;
  }

  // 4. Region deletes & links
  for (const rd of plan.regionDeletes ?? []) {
    if (!rd?.regionIds?.length) continue;
    await client.request("regions.delete", {
      sceneId: rd.sceneId,
      regionIds: rd.regionIds
    });
    summary.regionDeletes += rd.regionIds.length;
  }

  for (const rl of plan.regionLinks ?? []) {
    await client.request("regions.link_scenes", {
      fromSceneId: rl.fromSceneId,
      toSceneId: rl.toSceneId,
      ...(rl.fromName ? { fromName: rl.fromName } : {}),
      ...(rl.toName ? { toName: rl.toName } : {}),
      fromZone: rl.fromZone,
      ...(rl.toZone ? { toZone: rl.toZone } : {}),
      transitMode: rl.transitMode ?? "ship-to-ship",
      bidirectional: rl.bidirectional ?? true,
      choice: rl.choice ?? true,
      ...(rl.color ? { color: rl.color } : {}),
      visibility: rl.visibility ?? 1,
      coordMode: rl.coordMode ?? "normalized",
      batch,
      source: "sector-postprocess"
    });
    summary.regionLinks++;
  }

  // 5. Scene updates
  for (const su of plan.sceneUpdates ?? []) {
    await client.request("scenes.update", {
      sceneId: su.sceneId,
      ...(su.folderPath ? { folderPath: su.folderPath } : {}),
      updates: su.updates ?? {}
    });
    summary.sceneUpdates++;
  }

  // 6. Actor updates
  for (const au of plan.actorUpdates ?? []) {
    const shorthand = au.shorthand
      ? {
          ...au.shorthand,
          ...(au.shorthand.biography !== undefined
            ? { biography: markdownToFoundryHtml(replaceQuestToken(au.shorthand.biography, questJournalId)) }
            : {})
        }
      : undefined;
    const hasEmbeddedInput =
      (Array.isArray(au.actions) && au.actions.length > 0) ||
      (Array.isArray(au.compendiumItemUuids) && au.compendiumItemUuids.length > 0) ||
      (Array.isArray(au.items) && au.items.length > 0);
    if (hasEmbeddedInput && au.replaceItems === undefined) {
      summary.warnings.push(
        `actorUpdates["${au.actorId}"]: actions/compendiumItemUuids/items provided without replaceItems: true; Foundry will ignore embedded item changes.`
      );
    }
    await client.request("actors.update", {
      actorId: au.actorId,
      ...(au.name !== undefined ? { name: au.name } : {}),
      ...(au.img !== undefined ? { img: au.img } : {}),
      ...(au.folderPath !== undefined ? { folderPath: au.folderPath } : {}),
      ...(shorthand ? { shorthand } : {}),
      ...(au.system !== undefined ? { system: au.system } : {}),
      ...(au.prototypeToken !== undefined ? { prototypeToken: au.prototypeToken } : {}),
      ...(au.actions !== undefined ? { actions: au.actions } : {}),
      ...(au.compendiumItemUuids !== undefined ? { compendiumItemUuids: au.compendiumItemUuids } : {}),
      ...(au.items !== undefined ? { items: au.items } : {}),
      ...(au.replaceItems !== undefined ? { replaceItems: au.replaceItems } : {})
    });
    summary.actorUpdates++;
  }

  // 7. RollTable updates
  for (const rt of plan.rollTableUpdates ?? []) {
    await client.request("rolltables.manage", {
      operation: "createOrUpdate",
      ...(rt.tableId ? { tableId: rt.tableId } : {}),
      ...(rt.name ? { name: rt.name } : {}),
      ...(rt.description !== undefined ? { description: rt.description } : {}),
      ...(rt.formula ? { formula: rt.formula } : {}),
      gmOnly: rt.gmOnly ?? true,
      folderPath: rt.folderPath || defaultFolder,
      ...(Array.isArray(rt.results) ? { results: rt.results } : {}),
      batch,
      source: "sector-postprocess"
    });
    summary.rollTableUpdates++;
  }

  // 8. sector.json patch + validate (with rollback) + optional chart rerender
  const patch = plan.sectorJsonPatch ?? null;
  const needSectorWrite = Boolean(patch) || Boolean(questJournalId && sectorData.foundry?.questJournalId !== questJournalId);
  if (needSectorWrite) {
    const prevSectorRaw = fs.readFileSync(sectorJsonPath, "utf8");
    sectorData.foundry = sectorData.foundry ?? {};
    if (questJournalId) {
      sectorData.foundry.questJournalId = questJournalId;
    }
    if (patch) {
      if (patch.foundry && typeof patch.foundry === "object") {
        Object.assign(sectorData.foundry, patch.foundry);
      }
      for (const [starId, stPatch] of Object.entries(patch.starUpdates ?? {})) {
        const hit = (sectorData.stars ?? []).find((st) => st.id === starId);
        if (hit && stPatch && typeof stPatch === "object") {
          Object.assign(hit, stPatch);
        }
      }
      for (const [gateId, gPatch] of Object.entries(patch.borderGateUpdates ?? {})) {
        const hit = (sectorData.borderGates ?? []).find((g) => g.id === gateId);
        if (hit && gPatch && typeof gPatch === "object") {
          Object.assign(hit, gPatch);
        }
      }
      if (Array.isArray(patch.factionUpdates)) {
        for (const fUpd of patch.factionUpdates) {
          const hit = (sectorData.factions ?? []).find(
            (f) => String(f.name ?? "").toLowerCase() === String(fUpd.name ?? "").toLowerCase()
          );
          if (hit) Object.assign(hit, fUpd);
        }
      }
      if (Array.isArray(patch.laneUpdates)) {
        for (const lu of patch.laneUpdates) {
          const hit = (sectorData.lanes ?? []).find(
            (l) =>
              (l.from === lu.from && l.to === lu.to) ||
              (l.from === lu.to && l.to === lu.from)
          );
          if (hit && lu.patch && typeof lu.patch === "object") {
            Object.assign(hit, lu.patch);
          }
        }
      }
    }

    writeJsonAtomic(sectorJsonPath, sectorData);

    const querySectorScript = resolveQueryScript("query-sector.mjs", repoRoot);
    if (querySectorScript) {
      try {
        execFileSync(process.execPath, [querySectorScript, "--repo-root", repoRoot, "validate", plan.sectorSlug], { stdio: "pipe" });
      } catch (err) {
        fs.writeFileSync(sectorJsonPath, prevSectorRaw, "utf8");
        throw err;
      }
    }
    summary.sectorJsonUpdated = true;

    if (patch?.rerenderChart) {
      const renderScript = path.join(repoRoot, ".agents", "skills", "dnd-battle-maps", "scripts", "render-starmap.ps1");
      if (fs.existsSync(renderScript) && sectorData.backdropPath && sectorData.chartPath) {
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
          summary.chartRerendered = true;
        }
      }

      if (patch.updateSectorScene !== false && sectorData.foundry?.sceneId && sectorData.chartPath) {
        const chartAbs = resolveLocal(sectorData.chartPath, repoRoot);
        if (fs.existsSync(chartAbs)) {
          const up = await client.uploadFile(chartAbs, {
            targetDir: patch.uploadDir || `assets/foundry-mayo-mcp/maps/sectors/${plan.sectorSlug}`
          });
          await client.request("scenes.update", {
            sceneId: sectorData.foundry.sceneId,
            updates: { "background.src": up.path }
          });
          summary.sectorSceneUpdated = true;
        }
      }
    }
  }

  // 9. campaign-graph.json patch
  if (
    plan.graph &&
    (plan.graph.nodes?.length ||
      plan.graph.edges?.length ||
      plan.graph.removeNodeIds?.length ||
      plan.graph.removeEdges?.length)
  ) {
    summary.graphSync = upsertCampaignGraph(repoRoot, plan.graph);
  }

  return {
    ok: true,
    dryRun: false,
    sectorSlug: plan.sectorSlug,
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
    console.error("Usage: node mcp-server/scripts/factory/apply-sector-postprocess.mjs <planJsonPath> [--dry-run] [--summary] [--json] [--pretty]");
    process.exit(1);
  }
  const absPlan = path.resolve(opts.planPath);
  if (!fs.existsSync(absPlan)) {
    console.error(`Post-process plan JSON not found: "${absPlan}"`);
    process.exit(1);
  }
  const raw = readJsonFile(absPlan);
  const repoRoot = findRepoRoot(path.dirname(absPlan));
  try {
    const result = opts.dryRun
      ? await applySectorPostProcess(raw, null, { repoRoot, dryRun: true })
      : await withFoundryClient((client) => applySectorPostProcess(raw, client, { repoRoot, dryRun: false }));
    const out = opts.summary && opts.dryRun
      ? { ok: result.ok, dryRun: true, sectorSlug: result.sectorSlug, operationCount: result.operationCount }
      : result;
    console.log(JSON.stringify(out, null, opts.pretty ? 2 : 0));
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exit(1);
  }
}
