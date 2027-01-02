"""Reusable Phase 2 parallel fan-out workflow for create-star-system.

Run via the Antigravity `run_workflow` tool with:
    ScriptPath = "<repo>/mcp-server/scripts/factory/phase2-workflow.py"
    Args = { "manifestPath": "<scratch>/phase2-jobs.json" }

Manifest JSON shape:
{
  "slug": "example",
  "loreHeader": "8-10 line shared System Style & Lore Header",
  "scratchDir": "/abs/path/to/scratch",
  "partsDir": "campaign-notes/systems/example/parts",
  "space": {
    "gridSheetPath": "/abs/path/to/space_grid_sheet.jpg",
    "brief": "Instructions + exact scenes, tokens, notes, sounds."
  },
  "actors": {
    "contactSheetPath": "/abs/path/to/contact_sheet.jpg",
    "brief": "Instructions + exact custom actors, CR, folders, archive flags."
  },
  "narrative": {
    "brief": "Instructions + exact custom loot, journals, RollTables."
  },
  "tacticalGroups": [
    {
      "role": "Tactical Architect (02_hub)",
      "model": "inherit",
      "scenes": [
        {
          "key": "hub",
          "gridPath": "/abs/path/to/grid_02_hub.jpg",
          "outputPath": "campaign-notes/systems/example/parts/scenes/02_hub.json",
          "brief": "Exact tokens, notes, loot, hazards, doors/lifts to return."
        }
      ]
    }
  ]
}
"""

import json
import os
import re

RESULT_SCHEMA = {
    "type": "object",
    "properties": {
        "role": {"type": "string"},
        "ok": {"type": "boolean"},
        "files": {"type": "array", "items": {"type": "string"}},
        "coordinates": {"type": "object"},
        "visualFlags": {"type": "array", "items": {"type": "string"}},
        "notes": {"type": "string"},
    },
    "required": ["role", "ok", "files", "coordinates", "visualFlags", "notes"],
}

READ_FENCE = (
    "STRICT READ FENCE: Read ONLY the exact image file path(s) listed in this prompt. "
    "Do NOT read schema.mjs, formatters.mjs, catalogs.mjs, refs.mjs, validate-blueprint.mjs, "
    "assemble-spec.mjs, render-qa-overlay.ps1, SKILL.md, or prior system-spec.json files. "
    "Use the embedded JSON template(s) below verbatim. After writing ALL your JSON files, validate them in ONE batch call: "
    "`node mcp-server/scripts/factory/validate-blueprint.mjs <file1> <file2> ... --fragment <kind>` "
    "(or `--dir <partsDir>` for mixed kinds), fix any error it reports, and NEVER touch Foundry VTT or run apply-blueprint.mjs."
)


def load_template_sections(repo_root):
    tpl_path = os.path.join(
        repo_root, ".agents", "skills", "create-star-system", "references", "fragment-templates.md"
    )
    with open(tpl_path, "r", encoding="utf-8") as f:
        text = f.read()
    sections = {}
    parts = re.split(r"(?m)^##\s+([^\r\n]+)\s*$", text)
    for i in range(1, len(parts) - 1, 2):
        sections[parts[i].strip()] = parts[i + 1].strip()
    return sections


def pick_templates(sections, names):
    blocks = []
    for name in names:
        body = sections.get(name)
        if body:
            blocks.append(f"### Template: {name}\n{body}")
    return "\n\n".join(blocks)


def build_jobs(manifest, sections):
    slug = manifest["slug"]
    lore = manifest["loreHeader"].strip()
    parts_dir = manifest["partsDir"].replace("\\", "/").rstrip("/")
    jobs = []

    space_cfg = manifest.get("space")
    if space_cfg:
        preset_key = "space-presets" if "space-presets" in sections else "preset-quicklist"
        tpl = pick_templates(sections, [preset_key, "space-scene"])
        grid_paths = space_cfg.get("gridPaths") or []
        if grid_paths:
            img_block = "\n".join(f"- `{p}`" for p in grid_paths)
            img_header = "## Image(s) to Read (ONCE each, MediaResolution: \"high\")"
        else:
            img_block = f"- `{space_cfg['gridSheetPath']}`"
            img_header = "## Image to Read (ONCE, MediaResolution: \"high\")"
        prompt = (
            f"You are the Space Cartographer for **{slug}**.\n\n"
            f"{READ_FENCE}\n\n"
            f"## Shared Context\n{lore}\n\n"
            f"{img_header}\n"
            f"{img_block}\n\n"
            f"## Output Directory\n`{parts_dir}/scenes/`\n\n"
            f"## Assignment\n{space_cfg['brief']}\n\n"
            f"Return in `coordinates` the normalized `(x, y, radiusX, radiusY)` of every celestial body "
            f"on the system map, hero docking/landing target on each orbit map, any moon portal positions, "
            f"and each scene's `startArea`. Pin every unmapped celestial body or station visible in the artwork "
            f"with a GM-only (`default: 0`) Passive + Active Scan note (clickable `[[/check skill=dat dc=14]]` / `tec`/`inv`/`arc`/`nat`/`prc` check, 150–300 cr telemetry or intel, optional `:::secret ... :::` findings). "
            f"Populate `scene.save` (`summary?`, `stakes`, `action`, `visceral`, `escalations`) for any scene with SAVE notes.\n\n{tpl}"
        )
        jobs.append({
            "role": space_cfg.get("role", "Space Cartographer"),
            "model": space_cfg.get("model", "inherit"),
            "prompt": prompt,
        })

    actor_cfg = manifest.get("actors")
    if actor_cfg:
        tpl = pick_templates(sections, ["actor"])
        prompt = (
            f"You are the Cast & Portrait Artist for **{slug}**.\n\n"
            f"{READ_FENCE}\n\n"
            f"## Shared Context\n{lore}\n\n"
            f"## Image to Read (ONCE, MediaResolution: \"medium\")\n"
            f"- `{actor_cfg['contactSheetPath']}` *(open an individual token at \"high\" ONLY if a crop looks broken)*\n\n"
            f"## Output Directory\n`{parts_dir}/actors/`\n\n"
            f"## Assignment\n{actor_cfg['brief']}\n\n"
            f"Flag any baked-in text, artifacts, or bad crops in `visualFlags`.\n\n{tpl}"
        )
        jobs.append({
            "role": actor_cfg.get("role", "Cast & Portrait Artist"),
            "model": actor_cfg.get("model", "flash"),
            "prompt": prompt,
        })

    narr_cfg = manifest.get("narrative")
    if narr_cfg:
        preset_key = "ref-syntax" if "ref-syntax" in sections else "preset-quicklist"
        tpl = pick_templates(sections, [preset_key, "loot", "journal", "rollTable"])
        prompt = (
            f"You are the Narrative & Loot Scribe for **{slug}**.\n\n"
            f"{READ_FENCE}\n\n"
            f"## Shared Context\n{lore}\n\n"
            f"## Output Directories\n"
            f"- `{parts_dir}/loot/`\n- `{parts_dir}/journals/`\n- `{parts_dir}/rollTables/`\n\n"
            f"## Assignment\n{narr_cfg['brief']}\n\n"
            f"Validate all written files in ONE call via `node mcp-server/scripts/factory/validate-blueprint.mjs --dir {parts_dir}` (or pass your written files). "
            f"Use concise **SAVE** cues (`Stakes`, `Action`, `Visceral`, flexible drop-in `Escalations`) in GM encounter pages, "
            f"use `:::secret`, `:::readaloud`, `:::datapad`, `:::comms`, and `[[/check ...]]`/`[[/award ...]]` enrichers where they aid table play, "
            f"include a GM-only `Unmapped Celestial & Station Scans (GM)` page (`gmOnly: true`, `default: 0`) in the GM System Dossier, "
            f"and keep `Player Sensor Scan` spoiler-free and `gmOnly: true` (`default: 0`).\n\n{tpl}"
        )
        jobs.append({
            "role": narr_cfg.get("role", "Narrative & Loot Scribe"),
            "model": narr_cfg.get("model", "flash"),
            "prompt": prompt,
        })

    for group in manifest.get("tacticalGroups", []):
        preset_key = "tactical-presets" if "tactical-presets" in sections else "preset-quicklist"
        tpl = pick_templates(sections, [preset_key, "tactical-scene"])
        scene_sections = []
        img_lines = []
        for sc in group["scenes"]:
            img_lines.append(f"- `{sc['gridPath']}` (scene `{sc['key']}`)")
            scene_sections.append(
                f"### Scene `{sc['key']}` -> `{sc['outputPath']}`\n{sc['brief']}"
            )
        prompt = (
            f"You are {group['role']} for **{slug}**.\n\n"
            f"{READ_FENCE}\n"
            f"Do NOT render or re-read QA overlays inside this worker — Phase 3 `assemble-spec.mjs --snap-walls --snap-regions --review` snaps structural walls to dark-ink centerlines, welds corners/T-junctions, snaps space teleport ellipses, and renders all QA overlays in one pass. Trace clean semantic polylines to ~0.01 precision.\n\n"
            f"## Shared Context\n{lore}\n\n"
            f"## Image(s) to Read (ONCE each, MediaResolution: \"high\")\n"
            + "\n".join(img_lines)
            + "\n\n"
            + "\n\n".join(scene_sections)
            + "\n\nReturn in `coordinates` each scene key's exact `startArea` `{x, y}` and any interior lift/door link zone `{type, x, y, width, height}`. "
            + "Populate `scene.save` (`summary?`, `stakes`, `action`, `visceral`, `escalations`) for any scene with SAVE notes plus SAVE-structured `encounter` map pins anchored to visible features (use `[[/check ...]]`/`[[/save ...]]` enrichers where helpful). "
            + "Only when requested in a scene brief (boss/centerpiece scenes), add `cueTag` + 0–3 simple `regions[]` (`story-trigger`/`hazard-zone`/`console-switch`) and 1–3 reversible `cues[]` (`indoor-shelter`, `scene.initial`, and `arrivalBanner` auto-derive).\n\n"
            + tpl
        )
        jobs.append({
            "role": group["role"],
            "model": group.get("model", "inherit"),
            "prompt": prompt,
        })

    return jobs


async def main():
    manifest_path = args["manifestPath"]
    repo_root = WORKSPACES[0] if WORKSPACES else os.getcwd()
    with open(manifest_path, "r", encoding="utf-8-sig") as f:
        manifest = json.load(f)

    sections = load_template_sections(repo_root)
    jobs = build_jobs(manifest, sections)
    log(f"Launching {len(jobs)} parallel Phase 2 worker(s) for '{manifest['slug']}'...")

    handles = []

    async def run_job(job):
        h = agent(
            prompt=job["prompt"],
            schema=RESULT_SCHEMA,
            role=job["role"],
            type_name="self",
            model=job["model"],
        )
        handles.append((job["role"], job["model"], h))
        return await h

    phase("Phase 2 — Parallel Fragment Authoring")
    results = await parallel(jobs, run_job)

    token_summary = {}
    for role, model, h in handles:
        tu = tokens_used(h)
        token_summary[role] = {"model": model, **tu}
        log(f"[{role}] ({model}) tokens={tu.get('total_tokens', 0)} (in={tu.get('input_tokens', 0)}, cache={tu.get('cache_read_tokens', 0)}, out={tu.get('output_tokens', 0)})")

    total = tokens_used()
    log(f"TOTAL workflow tokens={total.get('total_tokens', 0)} (in={total.get('input_tokens', 0)}, cache={total.get('cache_read_tokens', 0)}, out={total.get('output_tokens', 0)})")

    print(json.dumps({
        "ok": all(r.get("ok") for r in results),
        "slug": manifest["slug"],
        "results": results,
        "tokensByRole": token_summary,
        "tokensTotal": total,
    }, separators=(",", ":")))


await main()
