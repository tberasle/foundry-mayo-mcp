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
    "Use the embedded JSON template(s) below verbatim. Validate each written file ONCE with "
    "`node mcp-server/scripts/factory/validate-blueprint.mjs <file> --fragment <kind>`, fix any "
    "error it reports, and NEVER touch Foundry VTT or run apply-blueprint.mjs."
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
        tpl = pick_templates(sections, ["preset-quicklist", "space-scene"])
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
            f"and each scene's `startArea`.\n\n"
            f"UNMAPPED BODY SCANS (GM-ONLY, default: 0): For every unmapped planet, moon, or orbital station "
            f"(no child orbit/surface/interior map) — including any background celestial bodies or stations "
            f"rendered in the generated space map artwork — add a GM-only `area` or `secret` map note containing "
            f"a **Passive Scan** (1-2 sentences) and an **Active Scan** level-scaled Dark Matter 5e skill check "
            f"(DC 12-16 Data/Technology/Investigation/Arcana/Nature/Perception) yielding worthwhile intel, "
            f"tactical advantage, hazard bypass, or sellable telemetry (150-300 cr).\n\n"
            f"SAVE BRIEF (SCENE JOURNAL NOTES): For any space or orbital scene that has GM-provided or Gate-1 "
            f"SAVE notes, populate `scene.save` (`summary?`, `stakes`, `action`, `visceral`, `escalations`). "
            f"The compiler publishes it as the top-sorted `Scene Brief (SAVE)` page bound directly to the "
            f"scene's native Foundry Journal Notes.\n\n{tpl}"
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
            f"## Image to Read (ONCE, MediaResolution: \"high\")\n"
            f"- `{actor_cfg['contactSheetPath']}` *(only open an individual token if a crop looks clearly broken)*\n\n"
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
        tpl = pick_templates(sections, ["preset-quicklist", "loot", "journal", "rollTable"])
        prompt = (
            f"You are the Narrative & Loot Scribe for **{slug}**.\n\n"
            f"{READ_FENCE}\n\n"
            f"## Shared Context\n{lore}\n\n"
            f"## Output Directories\n"
            f"- `{parts_dir}/loot/`\n- `{parts_dir}/journals/`\n- `{parts_dir}/rollTables/`\n\n"
            f"## Assignment\n{narr_cfg['brief']}\n\n"
            f"Validate each file with `--fragment loot|journal|rollTable`. "
            f"Structure encounter sections in GM location/dossier pages using concise **SAVE** cues "
            f"(`Stakes` beyond HP, dynamic `Action` elements, quick `Visceral` zoom-in reminders, and "
            f"flexible drop-in `Escalations` — never rigidly scripted). "
            f"Include a GM-only page named `Unmapped Celestial & Station Scans (GM)` inside the GM System Dossier "
            f"(`gmOnly: true`, `default: 0`) summarizing scan checks/DCs/rewards for unmapped bodies, and keep "
            f"`Player Sensor Scan` strictly spoiler-free.\n\n{tpl}"
        )
        jobs.append({
            "role": narr_cfg.get("role", "Narrative & Loot Scribe"),
            "model": narr_cfg.get("model", "flash"),
            "prompt": prompt,
        })

    for group in manifest.get("tacticalGroups", []):
        tpl = pick_templates(sections, ["preset-quicklist", "tactical-scene"])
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
            + "SAVE BRIEF (SCENE JOURNAL NOTES): Any scene with GM-supplied or Gate-1 SAVE notes MUST populate `scene.save` (`summary?`, `stakes`, `action`, `visceral`, `escalations`), which auto-publishes as Page 1 (`Scene Brief (SAVE)`) bound to the scene's native Foundry Journal Notes; also add SAVE-structured `encounter` map notes tied to interactive features visible on the map (keep escalations as flexible drop-in options, not rigid scripts).\n\n"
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
    }, indent=2))


await main()
