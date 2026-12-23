#!/usr/bin/env node
/**
 * CLI: Pre-flight validator & convention linter for system-spec.json / ship-spec.json.
 *
 * Usage:
 *   node mcp-server/scripts/factory/validate-blueprint.mjs <specPath> [--skip-files] [--allow-custom-audio] [--strict] [--json]
 */
import fs from "node:fs";
import path from "node:path";
import { findRepoRoot } from "./lib/catalogs.mjs";
import { readJsonFile } from "./lib/manifest.mjs";
import { validateBlueprint } from "./lib/schema.mjs";

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = {
    specPath: null,
    skipFiles: false,
    allowCustomAudio: false,
    strict: false,
    json: false
  };
  for (const a of args) {
    if (a === "--skip-files") opts.skipFiles = true;
    else if (a === "--allow-custom-audio") opts.allowCustomAudio = true;
    else if (a === "--strict") opts.strict = true;
    else if (a === "--json") opts.json = true;
    else if (!a.startsWith("-") && !opts.specPath) opts.specPath = a;
  }
  return opts;
}

const opts = parseArgs(process.argv);
if (!opts.specPath) {
  console.error("Usage: node mcp-server/scripts/factory/validate-blueprint.mjs <specPath> [--skip-files] [--allow-custom-audio] [--strict] [--json]");
  process.exit(1);
}

const absSpec = path.resolve(opts.specPath);
if (!fs.existsSync(absSpec)) {
  console.error(`Blueprint spec not found: "${absSpec}"`);
  process.exit(1);
}

const raw = readJsonFile(absSpec);
const repoRoot = findRepoRoot(path.dirname(absSpec));
const res = validateBlueprint(raw, {
  repoRoot,
  skipFiles: opts.skipFiles,
  allowCustomAudio: opts.allowCustomAudio,
  strict: opts.strict
});

if (opts.json) {
  console.log(JSON.stringify({ ok: res.ok, errors: res.errors, warnings: res.warnings, stats: res.stats }));
} else {
  const s = res.stats;
  console.log(`Blueprint: ${s.slug} (${s.kind}) — ${res.ok ? "VALID" : "INVALID"}`);
  console.log(
    `Stats: scenes=${s.scenes}, actors=${s.actors}, loot=${s.loot}, journals=${s.journals}, rollTables=${s.rollTables}, links=${s.links}, walls=${s.walls}, lights=${s.lights}, tokens=${s.tokens}, notes=${s.notes}, sounds=${s.sounds}`
  );
  if (res.errors.length > 0) {
    console.log(`\nErrors (${res.errors.length}):`);
    for (const e of res.errors) console.log(`  [ERROR] ${e}`);
  }
  if (res.warnings.length > 0) {
    console.log(`\nWarnings (${res.warnings.length}):`);
    for (const w of res.warnings) console.log(`  [WARN]  ${w}`);
  }
}

process.exit(res.ok ? 0 : 1);
