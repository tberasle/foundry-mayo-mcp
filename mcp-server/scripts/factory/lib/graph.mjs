/**
 * Deterministic campaign-graph.json updater & validator helper.
 * Shared by apply-blueprint.mjs and apply-session-updates.mjs.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readJsonFile, resolveQueryScript, toPosixPath, writeJsonAtomic } from "./manifest.mjs";

/**
 * Applies a structured patch ({ nodes, edges, removeNodeIds, removeEdges, lastUpdatedSession, createIfMissing })
 * to <repoRoot>/campaign-notes/campaign-graph.json and validates via query-graph.mjs if present.
 */
export function upsertCampaignGraph(repoRoot, patch = {}, { validate = true } = {}) {
  const notesDir = path.join(repoRoot, "campaign-notes");
  const graphPath = path.join(notesDir, "campaign-graph.json");
  if (!fs.existsSync(graphPath) && !patch.createIfMissing) {
    return {
      updated: false,
      reason: "campaign-graph.json not found",
      nodesUpserted: 0,
      edgesUpserted: 0
    };
  }

  const graph = fs.existsSync(graphPath)
    ? readJsonFile(graphPath)
    : {
        schemaVersion: 1,
        campaign: patch.campaign || "Campaign",
        lastUpdatedSession: 0,
        nodes: [],
        edges: []
      };

  graph.nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  graph.edges = Array.isArray(graph.edges) ? graph.edges : [];

  const removeIds = new Set(Array.isArray(patch.removeNodeIds) ? patch.removeNodeIds.filter(Boolean) : []);
  if (removeIds.size > 0) {
    graph.nodes = graph.nodes.filter((n) => !removeIds.has(n?.id));
    graph.edges = graph.edges.filter((e) => !removeIds.has(e?.from) && !removeIds.has(e?.to));
  }

  let nodesUpserted = 0;
  for (const incoming of Array.isArray(patch.nodes) ? patch.nodes : []) {
    if (!incoming?.id) continue;
    const { addTags, ...rest } = incoming;
    const idx = graph.nodes.findIndex((n) => n?.id === incoming.id);
    if (idx >= 0) {
      const existing = graph.nodes[idx];
      const mergedTags = Array.isArray(addTags)
        ? [...new Set([...(Array.isArray(existing.tags) ? existing.tags : []), ...addTags])]
        : (rest.tags !== undefined ? rest.tags : existing.tags);
      graph.nodes[idx] = {
        ...existing,
        ...rest,
        ...(mergedTags !== undefined ? { tags: mergedTags } : {})
      };
    } else {
      const tags = Array.isArray(rest.tags)
        ? [...new Set([...rest.tags, ...(Array.isArray(addTags) ? addTags : [])])]
        : Array.isArray(addTags)
          ? [...new Set(addTags)]
          : undefined;
      graph.nodes.push({
        ...rest,
        ...(tags !== undefined ? { tags } : {})
      });
    }
    nodesUpserted++;
  }

  const removeEdges = Array.isArray(patch.removeEdges) ? patch.removeEdges : [];
  if (removeEdges.length > 0) {
    const remKeys = new Set(removeEdges.map((e) => `${e?.from}::${e?.to}::${e?.rel}`));
    graph.edges = graph.edges.filter((e) => !remKeys.has(`${e?.from}::${e?.to}::${e?.rel}`));
  }

  let edgesUpserted = 0;
  for (const edge of Array.isArray(patch.edges) ? patch.edges : []) {
    if (!edge?.from || !edge?.to || !edge?.rel) continue;
    const idx = graph.edges.findIndex(
      (e) => e?.from === edge.from && e?.to === edge.to && e?.rel === edge.rel
    );
    if (idx >= 0) {
      graph.edges[idx] = {
        ...graph.edges[idx],
        ...(edge.note !== undefined ? { note: edge.note } : {}),
        ...(edge.secret !== undefined ? { secret: edge.secret } : {}),
        ...(edge.session !== undefined ? { session: edge.session } : {})
      };
    } else {
      graph.edges.push({ ...edge });
    }
    edgesUpserted++;
  }

  if (
    typeof patch.lastUpdatedSession === "number" &&
    patch.lastUpdatedSession > (Number(graph.lastUpdatedSession) || 0)
  ) {
    graph.lastUpdatedSession = patch.lastUpdatedSession;
  }

  const prevContent = fs.existsSync(graphPath) ? fs.readFileSync(graphPath, "utf8") : null;
  writeJsonAtomic(graphPath, graph);

  if (validate) {
    const queryGraphScript = resolveQueryScript("query-graph.mjs", repoRoot);
    if (queryGraphScript) {
      try {
        execFileSync(process.execPath, [queryGraphScript, "--repo-root", repoRoot, "validate"], { stdio: "pipe" });
      } catch (err) {
        if (prevContent !== null) {
          fs.writeFileSync(graphPath, prevContent, "utf8");
        } else {
          try { fs.unlinkSync(graphPath); } catch { /* ignore */ }
        }
        throw err;
      }
    }
  }

  return {
    updated: true,
    graphPath: toPosixPath(graphPath),
    nodesUpserted,
    edgesUpserted,
    lastUpdatedSession: graph.lastUpdatedSession
  };
}
