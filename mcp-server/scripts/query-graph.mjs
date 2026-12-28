#!/usr/bin/env node
/**
 * Lightweight zero-dependency query & validation CLI for campaign-notes/campaign-graph.json.
 * Usage:
 *   node mcp-server/scripts/query-graph.mjs [--repo-root <dir>] summary
 *   node mcp-server/scripts/query-graph.mjs [--repo-root <dir>] neighbors <id-or-substring> [depth=2]
 *   node mcp-server/scripts/query-graph.mjs [--repo-root <dir>] path <from> <to>
 *   node mcp-server/scripts/query-graph.mjs [--repo-root <dir>] list [type|status|tag]
 *   node mcp-server/scripts/query-graph.mjs [--repo-root <dir>] validate
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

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
const graphPath = path.join(repoRoot, "campaign-notes", "campaign-graph.json");
const graph = JSON.parse(fs.readFileSync(graphPath, "utf8").replace(/^\uFEFF/, ""));

const nodesById = new Map(graph.nodes.map((n) => [n.id, n]));
const adj = new Map();
for (const n of graph.nodes) adj.set(n.id, []);
for (const e of graph.edges) {
  if (adj.has(e.from)) adj.get(e.from).push({ dir: "out", other: e.to, edge: e });
  if (adj.has(e.to)) adj.get(e.to).push({ dir: "in", other: e.from, edge: e });
}

function findNode(query) {
  if (!query) return null;
  const q = query.toLowerCase();
  if (nodesById.has(q)) return nodesById.get(q);
  return (
    graph.nodes.find((n) => n.id.toLowerCase().includes(q)) ||
    graph.nodes.find((n) => n.name.toLowerCase().includes(q)) ||
    graph.nodes.find((n) => (n.tags || []).some((t) => t.toLowerCase().includes(q))) ||
    null
  );
}

const [cmd = "summary", arg1, arg2] = positional;

if (cmd === "validate") {
  let errors = 0;
  const seen = new Set();
  for (const n of graph.nodes) {
    if (seen.has(n.id)) {
      console.error(`DUPLICATE NODE ID: ${n.id}`);
      errors++;
    }
    seen.add(n.id);
  }
  for (const e of graph.edges) {
    if (!nodesById.has(e.from)) {
      console.error(`BROKEN EDGE.from: ${e.from} -> ${e.to} (${e.rel})`);
      errors++;
    }
    if (!nodesById.has(e.to)) {
      console.error(`BROKEN EDGE.to: ${e.from} -> ${e.to} (${e.rel})`);
      errors++;
    }
  }
  console.log(`Validated ${graph.nodes.length} nodes and ${graph.edges.length} edges. Errors: ${errors}`);
  process.exit(errors > 0 ? 1 : 0);
}

if (cmd === "summary") {
  const counts = {};
  for (const n of graph.nodes) counts[n.type] = (counts[n.type] || 0) + 1;
  console.log(`Campaign: ${graph.campaign} (through Session ${graph.lastUpdatedSession})`);
  console.log(`Nodes (${graph.nodes.length}):`, Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(", "), `| Edges: ${graph.edges.length}`);
  console.log("\n=== TOP HUB NODES ===");
  const ranked = [...graph.nodes]
    .map((n) => ({ n, deg: (adj.get(n.id) || []).length }))
    .sort((a, b) => b.deg - a.deg)
    .slice(0, 10);
  for (const { n, deg } of ranked) {
    console.log(`  [${n.type}] ${n.id} (${n.name}) — ${deg} links | ${n.summary}`);
  }
  process.exit(0);
}

if (cmd === "list") {
  const filter = arg1?.toLowerCase();
  const list = filter ? graph.nodes.filter((n) => n.type === filter || n.status === filter || (n.tags || []).includes(filter)) : graph.nodes;
  for (const n of list) {
    console.log(`[${n.type}:${n.status}] ${n.id} — ${n.name}${n.foundryUuid ? ` (${n.foundryUuid})` : ""}\n  ${n.summary}`);
  }
  process.exit(0);
}

if (cmd === "neighbors") {
  const start = findNode(arg1);
  if (!start) {
    console.error(`No node matching "${arg1}"`);
    process.exit(1);
  }
  const maxDepth = Math.max(1, Math.min(4, Number(arg2) || 2));
  const visited = new Set([start.id]);
  const queue = [{ id: start.id, depth: 0 }];
  const foundEdges = new Set();

  while (queue.length > 0) {
    const { id, depth } = queue.shift();
    if (depth >= maxDepth) continue;
    for (const item of adj.get(id) || []) {
      foundEdges.add(item.edge);
      if (!visited.has(item.other)) {
        visited.add(item.other);
        queue.push({ id: item.other, depth: depth + 1 });
      }
    }
  }

  console.log(`=== SUBGRAPH: ${start.name} (${start.id}, depth=${maxDepth}) ===`);
  for (const id of visited) {
    const n = nodesById.get(id);
    console.log(`- [${n.type}:${n.status}] ${n.id} (${n.name})${n.foundryUuid ? ` [${n.foundryUuid}]` : ""}: ${n.summary}`);
  }
  console.log("\n=== CONNECTIONS ===");
  for (const e of foundEdges) {
    const sec = e.secret ? " [GM SECRET]" : "";
    console.log(`- ${e.from} --(${e.rel})--> ${e.to}${sec}: ${e.note}`);
  }
  process.exit(0);
}

if (cmd === "path") {
  const a = findNode(arg1);
  const b = findNode(arg2);
  if (!a || !b) {
    console.error(`Could not resolve nodes: "${arg1}" -> ${a?.id}, "${arg2}" -> ${b?.id}`);
    process.exit(1);
  }
  const prev = new Map([[a.id, null]]);
  const queue = [a.id];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === b.id) break;
    for (const item of adj.get(cur) || []) {
      if (!prev.has(item.other)) {
        prev.set(item.other, { from: cur, edge: item.edge });
        queue.push(item.other);
      }
    }
  }
  if (!prev.has(b.id)) {
    console.log(`No path between ${a.id} and ${b.id}.`);
    process.exit(0);
  }
  const steps = [];
  let cur = b.id;
  while (prev.get(cur)) {
    const p = prev.get(cur);
    steps.unshift({ from: p.from, to: cur, edge: p.edge });
    cur = p.from;
  }
  console.log(`Shortest path (${steps.length} hops): ${a.name} -> ${b.name}`);
  for (const s of steps) {
    console.log(`  ${s.edge.from} --(${s.edge.rel})--> ${s.edge.to}${s.edge.secret ? " [SECRET]" : ""}: ${s.edge.note}`);
  }
  process.exit(0);
}

console.error(`Unknown command "${cmd}". Use: [--repo-root <dir>] summary | neighbors <q> [depth] | path <a> <b> | list [type] | validate`);
process.exit(1);
