# Foundry Mayo MCP

Self-hosted **Foundry VTT v14** Model Context Protocol (MCP) server and drop-in Foundry bridge module built for **Antigravity** and **Gemini CLI**—100% free, zero cloud relays, and zero extra daemons on your Foundry server.

## Architecture

```
Antigravity / Gemini CLI
        │  MCP (Stdio)
        ▼
Local MCP Server (127.0.0.1:31415, API Key + Origin Pinning + optional TLS)
        ▲  ws://127.0.0.1:31415 (outbound from your GM browser tab)
        │
GM Browser Session ──HTTP/HTTPS──▶ Foundry VTT v14 Server (local or remote)
```

* **Works with local or remote Foundry servers:** Your Foundry VTT server does **not** need to run on the same machine as the MCP server. All access and file uploads happen through your open GM browser tab via Foundry v14's native APIs (including `FilePicker.implementation.upload()`). Install **one Foundry module** and enable it—no extra server daemons, SSH, SFTP, Samba, Docker, or open ports required.
* **Security:**
  * Binds strictly to `127.0.0.1` (never exposed to LAN/internet).
  * **256-bit API key** verified via constant-time handshake (`crypto.timingSafeEqual`). Stored in Foundry's **`client`-scoped** settings so players never receive the GM's key.
  * **Origin allowlist** (`allowedOrigins`) pins connections to your exact Foundry URL (e.g., `https://your-foundry-domain` or `http://localhost:30000`), blocking cross-site WebSocket hijacking from other browser tabs.
  * **Optional `wss://` TLS certificate** support via `npm run generate-cert`.
  * **Opt-in script execution:** `foundry_execute_script` is disabled by default until you toggle it on in Foundry Module Settings.
* **System-Agnostic + Dark Matter 5e / D&D 5e Ready:** Core tools work on any Foundry v14 system; a pluggable adapter auto-detects `dnd5e` (used by **Dark Matter 5e**) for convenient actor stat-block shorthand while still passing raw `system` overrides.

---

## Quick Start

### 1. Build the Local MCP Server & Generate Your API Key
```powershell
cd mcp-server
npm install
npm run build
npm run setup-key -- --origin https://YOUR-FOUNDRY-DOMAIN
```
This creates `~/.foundry-mayo-mcp/config.json` with a random API key, pins your Foundry origin, and prints your Antigravity config snippet.

### 2. Install the Module on Your Foundry v14 Server
In Foundry Setup → **Add-on Modules** → **Install Module**, paste the Manifest URL:
```
https://github.com/tberasle/foundry-mayo-mcp/releases/latest/download/module.json
```
*(Or copy the `foundry-module/` folder into `<FoundryData>/Data/modules/foundry-mayo-mcp`.)*

Then inside your world:
1. Enable **Foundry Mayo MCP Bridge** in **Manage Modules**.
2. Open **Configure Settings → Foundry Mayo MCP Bridge**.
3. Paste your **Bridge API Key** and save.
4. You'll see `[Mayo MCP] Connected to local MCP server.` whenever Antigravity is running.

### 3. Configure Antigravity (`~/.gemini/config/mcp_config.json`)
```json
{
  "mcpServers": {
    "foundry-mayo": {
      "command": "node",
      "args": ["C:/Users/qq/Documents/Antigravity/foundry-mayo-mcp/mcp-server/dist/index.js"]
    }
  }
}
```

---

## Included MCP Tools

| Category | Tools |
| :--- | :--- |
| **World & Recap** | `foundry_status`, `foundry_get_recap`, `foundry_get_session_log`, `foundry_list_changed`, `foundry_list_chat`, `foundry_send_chat`, `foundry_broadcast`, `foundry_get_combat`, `foundry_manage_combat`, `foundry_roll_dice`, `foundry_list_generated`, `foundry_cleanup_generated` |
| **Files & Folders** | `foundry_browse_files`, `foundry_create_directory`, `foundry_upload_file`, `foundry_list_folders`, `foundry_create_folder`, `foundry_move_document`, `foundry_delete_folder` |
| **Scenes & Maps** | `foundry_create_scene_from_file`, `foundry_import_dd2vtt`, `foundry_list_scenes`, `foundry_get_scene`, `foundry_create_scene`, `foundry_update_scene`, `foundry_delete_scene`, `foundry_activate_scene`, `foundry_manage_walls_lights`, `foundry_manage_sounds` |
| **Audio, Playlists & Tables** | `foundry_manage_playlists`, `foundry_manage_rolltables` |
| **Ship Decks & Party Ship** | `foundry_configure_party_ship`, `foundry_setup_ship_deck` |
| **Regions & Teleports** | `foundry_list_regions`, `foundry_create_region`, `foundry_update_region`, `foundry_delete_region`, `foundry_link_scenes`, `foundry_scene_cues` |
| **Auto Map Notes** | `foundry_place_map_notes`, `foundry_list_map_notes`, `foundry_update_map_note`, `foundry_delete_map_note` |
| **Journals** | `foundry_list_journals`, `foundry_get_journal`, `foundry_search_journals`, `foundry_create_journal`, `foundry_upsert_journal_page`, `foundry_delete_journal`, `foundry_show_journal` |
| **Actors & Tokens** | `foundry_list_actors`, `foundry_get_actor`, `foundry_search_actors`, `foundry_create_actor`, `foundry_update_actor`, `foundry_delete_actor`, `foundry_manage_actor_items`, `foundry_list_tokens`, `foundry_place_tokens`, `foundry_move_token`, `foundry_update_token`, `foundry_delete_token` |
| **Compendiums** | `foundry_list_compendiums`, `foundry_search_compendium`, `foundry_get_compendium_document`, `foundry_create_compendium`, `foundry_upsert_compendium_actor`, `foundry_upsert_compendium_item`, `foundry_upsert_compendium_scene`, `foundry_delete_compendium_document`, `foundry_import_from_compendium` |
| **Custom / Extensible** | `foundry_list_macros`, `foundry_run_macro`, `foundry_create_macro`, `foundry_execute_script` |

### Campaign Content Factory (Local CLI Pipeline)
Deterministic, campaign-agnostic Node CLI scripts under `mcp-server/scripts/` talk directly to the running bridge over its authenticated local `mcp-proxy` WebSocket (`~/.foundry-mayo-mcp/config.json`) so mechanical assembly runs with zero LLM tokens:

| Script | Purpose |
| :--- | :--- |
| `mcp-server/scripts/foundry-client.mjs` | Shared WS proxy client + file upload helper (`--status` smoke check) |
| `mcp-server/scripts/query-compendium.mjs` | Cached offline compendium query CLI (`refresh` / `summary` / `search` against `campaign-notes/compendium-index.json`, incl. Dark Matter spells & items; auto-updated on upsert) |
| `mcp-server/scripts/query-graph.mjs` | Zero-dependency query & validation CLI for `campaign-notes/campaign-graph.json` (`summary` / `neighbors` / `path` / `list` / `validate`; supports `--repo-root`) |
| `mcp-server/scripts/query-sector.mjs` | Zero-dependency query & validation CLI for `campaign-notes/sectors/<slug>/sector.json` & `verse-atlas.json` (`list` / `summary` / `stars` / `star` / `lanes` / `validate`; supports `--repo-root`) |
| `mcp-server/scripts/factory/assemble-spec.mjs` | Composable fragment assembler merging lightweight root specs with `parts/{scenes,actors,loot,journals,rollTables}/*.json` |
| `mcp-server/scripts/factory/validate-blueprint.mjs` | Pre-flight schema & convention linter (`--fragment` for standalone subagent checks; checks ≤4-level folders, `0..1` coords, token spacing + wall clearance, zero-dark-pocket + anti-washout lights, offline compendium UUIDs, Maw Portal enforcement, presets, audio catalogs, `@REF`/`$ref`, link reachability, assets, `sector.json`) |
| `mcp-server/scripts/factory/build-review.mjs` | Generates `README.md`, per-map `.md` pages, and staged `<artifactDir>/*_review.md` carousel (including GM secret-star overlay & Visual QA overlays via `render-qa-overlay.ps1`) |
| `mcp-server/scripts/factory/render-qa-overlay.ps1` | Zero-dependency Windows `System.Drawing` renderer producing non-destructive QA overlay JPEGs (walls/doors, light radii, tokens, notes, start area, teleport regions) and `-GridOnly` / `-ShowGrid` pre-trace `0.0–1.0` coordinate ruler grids |
| `mcp-server/scripts/factory/apply-blueprint.mjs` | Compiles validated specs (`star-system`, `ship-interior`, `sector`) to Foundry (`--dry-run`, `--sync`, `--only <targets>`, `--concurrency <1..6>`) with SHA-256 upload skip, 2-pass `@REF` → `@UUID` resolution, outdoor light scaling, `batch` provenance (incl. folders & regions), manifest + `verse-atlas.json` + local compendium cache sync |
| `mcp-server/scripts/factory/collect-session.mjs` | One-shot post-session telemetry bundler (`world.status`, `world.session_log`, `world.list_changed`, `chat.list`, PC + Party Ship state, query CLI summaries, modified local files, optional `--hygiene`) |
| `mcp-server/scripts/factory/apply-session-updates.mjs` | Deterministic post-session Phase 4 applier (`--dry-run` / live for journal pages, token edits, actor updates, `sectorReveals` + starmap re-render, `campaign-graph.json` sync, and session marker) |
| `mcp-server/scripts/factory/pull-scene.mjs` | Round-trip scene exporter pulling live normalized walls, lights, tokens, notes, and sounds back into blueprint scene fragments (`--merge` preserves existing metadata) |
| `mcp-server/scripts/factory/audit-world.mjs` | Read-only Phase 5 world hygiene sweep (broken `@UUID` links, broken Region teleports, `navigation: true` scenes, empty folders, duplicate journal pages, stale `verse-atlas.json`/manifest IDs, local graph/sector validators) |
| `mcp-server/scripts/factory/audit-sector.mjs` | Read-only sector post-processing audit & compact corpus extractor (star↔manifest sync, leaked draft star IDs, duplicate custom NPCs, missing `@UUID` cross-links, spoiler leaks, graph/atlas drift, live traversal checks, UUID cheat-sheet) |
| `mcp-server/scripts/factory/apply-sector-postprocess.mjs` | Deterministic, idempotent sector post-processing applier (`--dry-run` / live for GM-only Quest & Arc Compendium + `quest-compendium.md` mirror, journal pages with `{{QUEST_COMPENDIUM_UUID}}`, map notes, region links/deletes, scene/actor/RollTable updates, `sector.json` patch + rollback, `campaign-graph.json` sync) |
| `mcp-server/scripts/factory/backfill-immersion.mjs` | Non-destructive Wave 1/2 backfill CLI (`--dry-run` / live, `--system`, `--sector`, `--only initial,banners,shelters`, `--skip-existing`) adding `scene.initial`, `arrivalBanner`, and idempotent auto `indoor-shelter` regions to existing deployed scenes without touching walls/lights/tokens/journals |

Run unit tests with:
```powershell
cd mcp-server
npm.cmd test
```

### Auto Map Note Placement Workflow
1. Generate or pick a local map image on your PC.
2. Ask Antigravity to import it with `foundry_create_scene_from_file`.
3. Antigravity inspects the map image, generates room/landmark descriptions, and calls `foundry_place_map_notes` with normalized `(0.0–1.0)` coordinates.
4. The module automatically translates normalized coordinates using Foundry's `scene.dimensions.sceneX/Y/Width/Height` (handling canvas padding offset), creates a linked `JournalEntry` with one `JournalEntryPage` per landmark, and drops clickable Map Note pins right onto the canvas!

---

## Adding Custom Calls & System Adapters
* **Ad-hoc calls:** Enable **Allow Custom Script Execution** in Foundry Module Settings and use `foundry_execute_script`, or call `game.modules.get("foundry-mayo-mcp").api.registerHandler("my.action", async (params) => ...)` from a macro/module.
* **Permanent MCP tools:** Add a handler in `foundry-module/scripts/handlers/` and a matching Zod tool definition in `mcp-server/src/tools/`.
* **New game systems:** Drop a subclass of `BaseSystemAdapter` in `foundry-module/scripts/adapters/` and register it in `adapters/index.mjs`.
