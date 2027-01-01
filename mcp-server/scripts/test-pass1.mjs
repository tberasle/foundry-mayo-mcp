import test from "node:test";
import assert from "node:assert/strict";
import { jsonResult } from "../dist/tools/helpers.js";
import {
  collectChangedDocuments,
  dedupeChatCards,
  expandLightInputs,
  expandWallInputs,
  extractShipSummary,
  formatChatMessage,
  formatCompendiumSummary,
  formatDnd5eActorState,
  formatDnd5eActorStatblock,
  getDefaultCurrencyDenomination,
  htmlToPlainText,
  parseSinceMs,
  resolveNotePreset,
  stripFoundryBookkeeping,
  toPlainJson
} from "../../foundry-module/scripts/formatters.mjs";
import { handleAction } from "../../foundry-module/scripts/handlers/index.mjs";
import { journalHandlers } from "../../foundry-module/scripts/handlers/journals.mjs";
import { compendiumHandlers } from "../../foundry-module/scripts/handlers/compendiums.mjs";
import { BaseSystemAdapter } from "../../foundry-module/scripts/adapters/base.mjs";
import { Dnd5eSystemAdapter } from "../../foundry-module/scripts/adapters/dnd5e.mjs";
import { DEFAULT_PACKS } from "./query-compendium.mjs";
import { levelHandlers } from "../../foundry-module/scripts/handlers/levels.mjs";
import { tokenHandlers } from "../../foundry-module/scripts/handlers/tokens.mjs";
import { sceneHandlers } from "../../foundry-module/scripts/handlers/scenes.mjs";
import { noteHandlers } from "../../foundry-module/scripts/handlers/notes.mjs";

const savings = [];
function recordSaving(label, beforeBytes, afterBytes) {
  const pct = beforeBytes > 0 ? ((1 - afterBytes / beforeBytes) * 100).toFixed(1) : "0.0";
  savings.push({ label, beforeBytes, afterBytes, pct: `${pct}%` });
}

test("1. Compact JSON preserves null, empty string, empty array, and exact values", () => {
  const sample = {
    id: "scn1",
    name: "Ironjaw Outer Dock",
    folder: null,
    weather: "",
    whisper: [],
    nested: {
      grid: { size: 100, type: 1, units: "ft", distance: 5 },
      tokens: [
        { id: "tok1", name: "Guard", x: 1200, y: 800, hidden: false },
        { id: "tok2", name: "Captain Vex", x: 1500, y: 900, hidden: true }
      ],
      notes: [
        { id: "n1", text: "Start Area", entryId: "j1", pageId: "p1", global: false },
        { id: "n2", text: "Locked Vault", entryId: "j1", pageId: "p2", global: false }
      ]
    }
  };
  const pretty = JSON.stringify(sample, null, 2);
  const res = jsonResult(sample);
  const compact = res.content[0].text;

  assert.equal(compact.includes("\n"), false);
  assert.deepEqual(JSON.parse(compact), sample);
  assert.equal(JSON.parse(compact).folder, null);
  assert.equal(JSON.parse(compact).weather, "");
  assert.deepEqual(JSON.parse(compact).whisper, []);

  recordSaving("jsonResult (nested scene)", Buffer.byteLength(pretty), Buffer.byteLength(compact));
});

test("2. Chat formatting strips HTML losslessly (never truncates) and extracts structured roll metadata", () => {
  const longWhisper =
    "GM Whisper Note: Behind the rusted bulkhead panel on Deck 2, Vex hid the encrypted transponder keycard bearing Syndicate clearance gamma-seven, plus 420 credits in untraceable chits and a handwritten ledger naming Harbor Master Krane as the inside contact who sabotaged the orbital beacon three nights before the party arrived. Do not reveal the Krane connection unless a PC succeeds on a DC 16 Investigation or Data check on the terminal logs.";
  assert.ok(longWhisper.length > 400);

  const htmlCard = `
    <div class="dnd5e2 chat-card item-card" data-actor-id="a1" data-item-id="i1">
      <header class="card-header flexrow">
        <img src="icons/weapons/guns/gun-topbarrel.webp" title="Heavy Ion Blaster" width="36" height="36" />
        <h3 class="item-name">Heavy Ion Blaster</h3>
      </header>
      <div class="card-content">
        <p style="color: #222;">Deals <strong>2d8 + 4</strong> lightning damage &amp; forces a <em>DC 14</em> CON save.</p>
        <table><tr><td>Range</td><td>60/180 ft</td></tr></table>
      </div>
      <div class="dice-roll">
        <div class="dice-result">
          <div class="dice-formula">2d20kh + 7</div>
          <div class="dice-tooltip"><div class="tooltip-part"><section class="tooltip-part"><div class="dice"><ol class="dice-rolls"><li class="roll die d20 discarded">9</li><li class="roll die d20 max">20</li></ol></div></section></div></div>
          <h4 class="dice-total critical">27</h4>
        </div>
      </div>
    </div>
    <p>${longWhisper}</p>
  `;

  const ts = Date.parse("2026-12-20T02:15:30.000Z");
  const msg = {
    id: "msg1",
    timestamp: ts,
    speaker: { alias: "Kael" },
    author: { name: "Player1" },
    flavor: "Heavy Ion Blaster - Attack Roll",
    content: htmlCard,
    whisper: ["gmId1"],
    rolls: [
      {
        formula: "2d20kh + 7",
        total: 27,
        isCritical: true,
        isFumble: false,
        options: { target: 16 },
        dice: [{ faces: 20, results: [{ result: 9, active: false }, { result: 20, active: true }] }]
      }
    ],
    flags: {
      dnd5e: {
        roll: { type: "attack", itemId: "i1", attackMode: "oneHanded" },
        item: { id: "i1", type: "weapon", uuid: "Actor.a1.Item.i1" }
      }
    }
  };

  const before = JSON.stringify({
    id: msg.id,
    timestamp: msg.timestamp,
    isoTime: new Date(msg.timestamp).toISOString(),
    speaker: "Kael",
    flavor: msg.flavor,
    content: msg.content,
    rolls: msg.rolls.map((r) => ({ formula: r.formula, total: r.total })),
    isWhisper: true
  });

  const formatted = formatChatMessage(msg, {
    contentMode: "text",
    resolveUserName: (id) => (id === "gmId1" ? "Tim (GM)" : id)
  });

  // Ensure zero truncation and every key fact survives
  assert.ok(formatted.content.includes("Heavy Ion Blaster"));
  assert.ok(formatted.content.includes("2d8 + 4 lightning damage & forces a DC 14 CON save."));
  assert.ok(formatted.content.includes("Range | 60/180 ft"));
  assert.ok(formatted.content.includes(longWhisper));
  assert.equal(formatted.content.includes("<div"), false);
  assert.equal("timestamp" in formatted, false);
  assert.equal(formatted.isoTime, "2026-12-20T02:15:30.000Z");
  assert.deepEqual(formatted.whisperTo, ["Tim (GM)"]);
  assert.equal(formatted.rolls[0].isCritical, true);
  assert.equal(formatted.rolls[0].target, 16);
  assert.deepEqual(formatted.rolls[0].dice, [{ faces: 20, results: [{ r: 9, dropped: true }, 20] }]);
  assert.deepEqual(formatted.meta, {
    type: "attack",
    itemId: "i1",
    attackMode: "oneHanded",
    itemUuid: "Actor.a1.Item.i1",
    itemType: "weapon"
  });

  // html escape hatch returns raw HTML
  const htmlFormatted = formatChatMessage(msg, { contentMode: "html" });
  assert.equal(htmlFormatted.content, htmlCard);

  // parseSinceMs checks
  assert.equal(parseSinceMs(undefined), null);
  assert.equal(parseSinceMs(ts), ts);
  assert.equal(parseSinceMs(String(ts)), ts);
  assert.equal(parseSinceMs("2026-12-20T02:15:30.000Z"), ts);
  assert.throws(() => parseSinceMs("not-a-date"));

  // Check htmlToPlainText handles entities
  assert.equal(htmlToPlainText("<p>A&nbsp;&amp;&nbsp;&#x27;B&#39;&lt;C&gt;</p>"), "A & 'B'<C>");

  recordSaving("chat.list (rich roll card + whisper)", Buffer.byteLength(before), Buffer.byteLength(JSON.stringify(formatted)));
});

test("3. Actor state view (PC + Dark Matter ship) & statblock view", () => {
  const pc = {
    id: "pc1",
    name: "Aria Vance",
    type: "character",
    statuses: new Set(["concentrating"]),
    effects: [{ id: "ef1", name: "Shield Boost", disabled: false, statuses: new Set(["hasted"]) }],
    system: {
      abilities: {
        str: { value: 10, mod: 0, proficient: 0 },
        dex: { value: 18, mod: 4, proficient: 1 },
        int: { value: 16, mod: 3, proficient: 1 }
      },
      skills: {
        acr: { value: 0, total: 4 },
        arc: { value: 0, total: 3 },
        ath: { value: 0, total: 0 },
        dat: { value: 2, total: 9 },
        pil: { value: 1, total: 7 },
        ste: { value: 1, total: 7 },
        his: { value: 0, total: 3 },
        ins: { value: 0, total: 1 },
        inv: { value: 1, total: 6 },
        med: { value: 0, total: 1 },
        nat: { value: 0, total: 3 },
        prc: { value: 1, total: 4 }
      },
      attributes: {
        hp: { value: 31, max: 42, temp: 5, tempmax: 0 },
        ac: { value: 16 },
        death: { success: 1, failure: 0 },
        exhaustion: 1,
        inspiration: true,
        movement: { walk: 30, fly: 0, ignoredDifficultTerrain: new Set(["rubble"]) },
        senses: { darkvision: 60 },
        spellcasting: "int"
      },
      details: {
        level: 5,
        xp: { value: 7800, max: 14000 },
        biography: { value: "<p>Ex-Hegemony scout turning privateer.</p>" }
      },
      currency: { pp: 0, gp: 340, ep: 0, sp: 15, cp: 0 },
      spells: {
        spell1: { value: 2, max: 4, override: null },
        spell2: { value: 1, max: 3, override: null },
        spell3: { value: 0, max: 2, override: null },
        spell4: { value: 0, max: 0, override: null },
        pact: { value: 0, max: 0, level: 0 }
      },
      resources: {
        primary: { label: "Surge Cells", value: 2, max: 3 },
        secondary: { label: "", value: 0, max: 0 }
      },
      traits: { size: "med", di: { value: new Set() }, dr: { value: new Set(["lightning"]) }, languages: { value: new Set(["common", "vect"]) } }
    },
    items: [
      { id: "it1", name: "Pulse Carbine", type: "weapon", system: { quantity: 1, equipped: true, uses: { value: 4, max: 6, spent: 2 }, damage: { base: { number: 2, denomination: 6, bonus: "4" } } } },
      { id: "it2", name: "Med-Stim", type: "consumable", system: { quantity: 3, uses: { max: 1, spent: 0 }, price: { value: 50, denomination: "gp" } } },
      { id: "it3", name: "Holo-Cloak", type: "equipment", system: { quantity: 1, equipped: true, attuned: true } },
      { id: "it4", name: "Phase Step", type: "spell", system: { preparation: { mode: "prepared", prepared: true } } },
      { id: "it5", name: "Encrypted Chip", type: "loot", system: { quantity: 2, price: { value: 250, denomination: "gp" } } },
      { id: "it6", name: "Datajack", type: "tool", system: { quantity: 1, equipped: false, attunement: 2 } }
    ]
  };

  const state = formatDnd5eActorState(pc);
  assert.deepEqual(state.hp, { value: 31, max: 42, temp: 5, tempmax: 0 });
  assert.deepEqual(state.death, { success: 1, failure: 0 });
  assert.equal(state.exhaustion, 1);
  assert.equal(state.inspiration, true);
  assert.deepEqual(state.currency, { pp: 0, gp: 340, ep: 0, sp: 15, cp: 0 });
  assert.deepEqual(Object.keys(state.spells), ["spell1", "spell2", "spell3"]);
  assert.deepEqual(state.resources, { primary: { label: "Surge Cells", value: 2, max: 3 } });
  assert.deepEqual(state.statuses, ["concentrating"]);
  assert.equal(state.items.length, 6);
  assert.deepEqual(state.items[0].uses, { max: 6, value: 4, spent: 2 });
  assert.equal(state.items[1].quantity, 3);
  assert.equal(state.items[2].attuned, true);
  assert.deepEqual(state.items[3].prepared, { mode: "prepared", prepared: true });
  assert.equal(state.items[5].attuned, true);
  assert.equal("systemExtra" in state, false);
  assert.equal("ship" in state, false);

  const statblock = formatDnd5eActorStatblock(pc);
  const statblockJson = JSON.parse(JSON.stringify(statblock));
  assert.deepEqual(Object.keys(statblock.proficientSkills), ["dat", "pil", "ste", "inv", "prc"]);
  assert.equal(statblock.biography, "Ex-Hegemony scout turning privateer.");
  assert.equal(statblock.items[0].damage, "2d6+4");
  assert.deepEqual(statblockJson.traits.dr.value, ["lightning"]);
  assert.deepEqual(statblockJson.traits.di.value, []);
  assert.deepEqual(statblockJson.traits.languages.value, ["common", "vect"]);
  assert.deepEqual(statblockJson.speed.ignoredDifficultTerrain, ["rubble"]);

  const fullDumpBytes = Buffer.byteLength(JSON.stringify(pc.system));
  const stateBytes = Buffer.byteLength(JSON.stringify(state));
  const statblockBytes = Buffer.byteLength(JSON.stringify(statblock));
  recordSaving("actor state view vs raw system (+adds item details)", fullDumpBytes, stateBytes);
  recordSaving("actor statblock view vs raw system", fullDumpBytes, statblockBytes);

  // Dark Matter Freelancer-shaped ship safeguard: compact `ship` block, Sets->Arrays, custom extra keys kept, smaller than raw `system`.
  const shipAbilityBoilerplate = (v) => ({
    value: v,
    proficient: 0,
    max: 20,
    bonuses: { check: "", save: "" },
    check: { roll: { min: null, max: null, mode: 0 } },
    save: { roll: { min: null, max: null, mode: 0 }, value: 0 },
    mod: Math.floor((v - 10) / 2),
    checkProf: { deterministic: false, _baseProficiency: 3, multiplier: 0, rounding: "down" },
    saveProf: { deterministic: false, _baseProficiency: 3, multiplier: 0, rounding: "down" },
    checkBonus: 0,
    saveBonus: 0
  });
  const ship = {
    id: "ship1",
    name: "Freelancer",
    type: "mage-hand-press-dark-matter.ship",
    _stats: { modifiedTime: 100 },
    system: {
      currency: { cr: 0 },
      abilities: {
        str: shipAbilityBoilerplate(10),
        dex: shipAbilityBoilerplate(10),
        con: shipAbilityBoilerplate(10),
        int: shipAbilityBoilerplate(0),
        wis: shipAbilityBoilerplate(0),
        cha: shipAbilityBoilerplate(0)
      },
      attributes: {
        hp: { value: 100, max: 100, temp: 0, tempmax: 0 },
        ac: { value: 15, flat: 15 },
        sp: { value: 12, max: 12 },
        slots: { value: 14, max: 18 },
        engine: { class: 3 },
        maneuverability: 90,
        capacity: { cargo: { value: 70, units: "tn" } },
        movement: { walk: 3000, fly: 0, units: "ft", ignoredDifficultTerrain: new Set() },
        price: { value: 14050, denomination: "cr" },
        encumbrance: {
          multipliers: { encumbered: "1", heavilyEncumbered: "1", maximum: "1", overall: "1" },
          thresholds: { encumbered: 140000, heavilyEncumbered: 140000, maximum: 140000 },
          value: 0,
          max: 140000
        }
      },
      crew: { value: [], max: 5, selectedGunner: null },
      passengers: { value: [], max: 8 },
      details: { cr: 5, crWithFighters: 6, xp: { value: 1800 } },
      traits: {
        size: "mega-transport",
        di: { value: new Set(["poison", "psychic"]), custom: "", bypasses: new Set() },
        dr: { value: new Set(), custom: "", bypasses: new Set() },
        dv: { value: new Set(), custom: "", bypasses: new Set() },
        ci: { value: new Set(), custom: "" }
      },
      shields: { value: 40, max: 60 },
      megahp: true,
      fuel: 8
    },
    items: [{ id: "w1", name: "Twin Railgun", type: "weapon", system: { quantity: 1, equipped: true } }],
    effects: []
  };
  const shipState = formatDnd5eActorState(ship);
  const shipStateJson = JSON.parse(JSON.stringify(shipState));
  assert.equal("systemExtra" in shipStateJson, false);
  assert.deepEqual(shipStateJson.ship.sp, { value: 12, max: 12 });
  assert.deepEqual(shipStateJson.ship.slots, { value: 14, max: 18 });
  assert.deepEqual(shipStateJson.ship.engine, { class: 3 });
  assert.equal(shipStateJson.ship.maneuverability, 90);
  assert.deepEqual(shipStateJson.ship.capacity, { cargo: { value: 70, units: "tn" } });
  assert.deepEqual(shipStateJson.ship.crew, { value: [], max: 5, selectedGunner: null });
  assert.deepEqual(shipStateJson.ship.passengers, { value: [], max: 8 });
  assert.equal(shipStateJson.ship.crWithFighters, 6);
  assert.deepEqual(shipStateJson.ship.traits.di.value, ["poison", "psychic"]);
  assert.deepEqual(shipStateJson.ship.extra, { shields: { value: 40, max: 60 }, megahp: true, fuel: 8 });

  const shipSysBytes = Buffer.byteLength(JSON.stringify(ship.system));
  const shipStateBytes = Buffer.byteLength(JSON.stringify(shipState));
  assert.ok(shipStateBytes < shipSysBytes, `Expected ship state (${shipStateBytes}B) < raw system (${shipSysBytes}B)`);
  recordSaving("ship state view vs raw system (Freelancer)", shipSysBytes, shipStateBytes);

  // Legacy currency preservation: live Dark Matter `cr` stays primary while non-zero `_source` coins (e.g. `gp: 23`) are preserved.
  const legacyPc = {
    id: "pc-legacy",
    name: "Clawhand Pete",
    type: "character",
    _source: { system: { currency: { cr: 1900, pp: 0, gp: 23, ep: 0, sp: 0, cp: 0 } } },
    system: {
      currency: { cr: 1900 },
      attributes: { hp: { value: 24, max: 24 }, ac: { value: 14 } },
      details: { level: 3 }
    },
    items: [],
    effects: []
  };
  assert.deepEqual(formatDnd5eActorState(legacyPc).currency, { cr: 1900, gp: 23 });
});

test("4. Compendium stripFoundryBookkeeping and formatCompendiumSummary", () => {
  const monsterDoc = {
    _id: "m1",
    name: "Vect Swarmer",
    type: "npc",
    img: "tokens/vect.png",
    sort: 100000,
    ownership: { default: 0, gm1: 3 },
    _stats: { coreVersion: "14", systemId: "dnd5e", modifiedTime: 1234567890, lastModifiedBy: "gm1" },
    flags: { "foundry-mayo-mcp": { generated: true, batch: "dm-v1" }, "custom-mod": { tier: 2 } },
    prototypeToken: { name: "Vect Swarmer", texture: { src: "tokens/vect.png" } },
    system: {
      abilities: { str: { value: 12, mod: 1, proficient: 0 }, dex: { value: 16, mod: 3, proficient: 1 } },
      skills: { ste: { value: 1, total: 5 }, arc: { value: 0, total: 0 }, his: { value: 0, total: 0 } },
      attributes: { hp: { value: 38, max: 38, formula: "7d8+7" }, ac: { value: 14 }, movement: { walk: 30, climb: 30 }, senses: { darkvision: 60 } },
      details: { cr: 2, type: { value: "construct", subtype: "vect" }, alignment: "neutral", biography: { value: "<p>Hive recon unit with <strong>pulse fangs</strong>.</p>" } },
      traits: { size: "med", di: { value: ["poison"] }, languages: { value: ["vect"] } }
    },
    items: [
      {
        _id: "wi1",
        name: "Pulse Fangs",
        type: "weapon",
        sort: 100,
        ownership: { default: 0 },
        _stats: { modifiedTime: 999 },
        flags: { keepMe: true },
        system: {
          description: { value: "<p>Melee electric bite.</p>" },
          damage: { base: { number: 2, denomination: 6, bonus: "3" } },
          activities: { act1: { type: "attack", name: "Bite", damage: { parts: [{ formula: "2d6+3" }] } } }
        }
      }
    ],
    effects: [{ _id: "e1", name: "Overclocked", disabled: false, sort: 0, _stats: { modifiedTime: 111 }, ownership: { default: 0 } }]
  };

  const fullCleaned = stripFoundryBookkeeping(monsterDoc);
  assert.equal("_stats" in fullCleaned, false);
  assert.equal("ownership" in fullCleaned, false);
  assert.equal("sort" in fullCleaned, false);
  assert.equal("_stats" in fullCleaned.items[0], false);
  assert.equal("ownership" in fullCleaned.items[0], false);
  assert.equal("sort" in fullCleaned.items[0], false);
  assert.equal("_stats" in fullCleaned.effects[0], false);
  // All game data & flags preserved
  assert.deepEqual(fullCleaned.flags, monsterDoc.flags);
  assert.deepEqual(fullCleaned.system, monsterDoc.system);
  assert.deepEqual(fullCleaned.prototypeToken, monsterDoc.prototypeToken);
  assert.deepEqual(fullCleaned.items[0].flags, { keepMe: true });
  assert.deepEqual(fullCleaned.items[0].system.activities, monsterDoc.items[0].system.activities);

  const summary = formatCompendiumSummary(monsterDoc, {
    documentName: "Actor",
    uuid: "Compendium.world.darkmatter-generated.Actor.m1",
    id: "m1",
    name: "Vect Swarmer",
    packId: "world.darkmatter-generated",
    folder: "Missing Monsters"
  });
  assert.equal(summary.view, "summary");
  assert.equal(summary.statblock.cr, 2);
  assert.equal(summary.statblock.ac, 14);
  assert.equal(summary.statblock.items[0].name, "Pulse Fangs");
  assert.equal(summary.statblock.items[0].damage, "2d6+3");
  assert.equal(summary.statblock.biography, "Hive recon unit with pulse fangs.");

  recordSaving(
    "compendium get (full vs summary)",
    Buffer.byteLength(JSON.stringify(monsterDoc)),
    Buffer.byteLength(JSON.stringify(summary))
  );

  // Ship compendium summary must NOT duplicate biography/abilities/shipSystem
  const shipBio = "Nightmare chitin cruiser powered by psionic primarchs.";
  const shipCompDoc = {
    _id: "s1",
    name: "Stygian",
    type: "mage-hand-press-dark-matter.ship",
    img: "ships/stygian.png",
    system: {
      attributes: {
        hp: { value: 230, max: 230 },
        ac: { value: 18 },
        sp: { value: 24, max: 24 },
        slots: { value: 12, max: 15 },
        engine: { class: 8 },
        maneuverability: 45,
        capacity: { cargo: { value: 65000, units: "tn" } }
      },
      details: { cr: 14, crWithFighters: 17, biography: { value: `<p>${shipBio}</p>` } },
      passengers: { max: 750, value: [] },
      traits: { size: "mega-cruiser", di: { value: ["poison", "psychic"] } },
      abilities: { str: { value: 10 }, dex: { value: 10 } },
      bioCore: "organic"
    },
    items: [{ _id: "i1", name: "Dark Wave", type: "feat", system: {} }],
    effects: []
  };
  const shipSummary = formatCompendiumSummary(shipCompDoc, {
    documentName: "Actor",
    uuid: "Compendium.world.darkmatter-generated.Actor.s1",
    id: "s1",
    name: "Stygian",
    packId: "world.darkmatter-generated",
    folder: "Ships/Wrothian"
  });
  assert.equal("shipSystem" in shipSummary, false);
  assert.deepEqual(shipSummary.ship.sp, { value: 24, max: 24 });
  assert.deepEqual(shipSummary.ship.slots, { value: 12, max: 15 });
  assert.deepEqual(shipSummary.ship.engine, { class: 8 });
  assert.deepEqual(shipSummary.ship.capacity, { cargo: { value: 65000, units: "tn" } });
  assert.deepEqual(shipSummary.ship.passengers, { max: 750, value: [] });
  assert.equal(shipSummary.ship.crWithFighters, 17);
  assert.deepEqual(shipSummary.ship.extra, { bioCore: "organic" });
  assert.equal("traits" in shipSummary.ship, false);
  assert.equal(shipSummary.statblock.biography, shipBio);
  assert.equal(JSON.stringify(shipSummary).split(shipBio).length - 1, 1);
});

test("5. collectChangedDocuments detects embedded JournalEntryPage and Actor Item edits", () => {
  const sinceMs = Date.parse("2026-12-18T00:00:00.000Z");
  const oldTime = Date.parse("2026-12-10T00:00:00.000Z");
  const newPageTime = Date.parse("2026-12-20T18:00:00.000Z");
  const newItemTime = Date.parse("2026-12-21T09:00:00.000Z");

  const result = collectChangedDocuments({
    sinceMs,
    collections: {
      JournalEntry: () => [
        {
          id: "j1",
          uuid: "JournalEntry.j1",
          name: "Player Backgrounds (GM)",
          folder: { name: "Player Backgrounds (GM)" },
          _stats: { modifiedTime: oldTime, lastModifiedBy: "u1" },
          pages: [
            { id: "p1", name: "Kael Backstory", _stats: { modifiedTime: oldTime } },
            { id: "p2", name: "Aria Backstory", _stats: { modifiedTime: newPageTime, lastModifiedBy: "u1" } }
          ]
        },
        {
          id: "j2",
          uuid: "JournalEntry.j2",
          name: "Old Lore",
          folder: null,
          _stats: { modifiedTime: oldTime },
          pages: [{ id: "p3", name: "Page 1", _stats: { modifiedTime: oldTime } }]
        }
      ],
      Actor: () => [
        {
          id: "a1",
          uuid: "Actor.a1",
          name: "Aria Vance",
          folder: { name: "PCs" },
          _stats: { modifiedTime: oldTime },
          items: [
            { id: "i1", name: "Old Pistol", type: "weapon", _stats: { modifiedTime: oldTime } },
            { id: "i2", name: "Syndicate Keycard", type: "loot", _stats: { modifiedTime: newItemTime, lastModifiedBy: "u1" } }
          ]
        }
      ],
      Scene: () => []
    },
    resolveUserName: (id) => (id === "u1" ? "Tim (GM)" : id)
  });

  assert.equal(result.count, 2);
  assert.equal(result.totalMatched, 2);
  assert.equal(result.truncated, false);
  // Newest first: Actor a1 (Dec 21) then JournalEntry j1 (Dec 20)
  assert.equal(result.documents[0].id, "a1");
  assert.deepEqual(result.documents[0].changedItems.map((i) => i.name), ["Syndicate Keycard"]);
  assert.equal(result.documents[0].modifiedBy, "Tim (GM)");
  assert.equal(result.documents[1].id, "j1");
  assert.deepEqual(result.documents[1].changedPages.map((p) => p.name), ["Aria Backstory"]);
});

test("6. Polyline walls (watertight), light presets, note presets, and legacy compatibility", () => {
  const resolvePoint = ({ x, y, coordMode }) => {
    if (coordMode === "normalized") return { x: Math.round(x * 1000), y: Math.round(y * 1000) };
    return { x: Math.round(x), y: Math.round(y) };
  };

  const legacyWalls = [
    { coordMode: "normalized", x1: 0.1, y1: 0.1, x2: 0.5, y2: 0.1, door: 0, ds: 0, move: 20, sight: 20, light: 20, sound: 20 },
    { coordMode: "normalized", x1: 0.5, y1: 0.1, x2: 0.5, y2: 0.5, door: 0, ds: 0, move: 20, sight: 20, light: 20, sound: 20 },
    { coordMode: "normalized", x1: 0.5, y1: 0.5, x2: 0.1, y2: 0.5, door: 0, ds: 0, move: 20, sight: 20, light: 20, sound: 20 },
    { coordMode: "normalized", x1: 0.1, y1: 0.5, x2: 0.1, y2: 0.1, door: 0, ds: 0, move: 20, sight: 20, light: 20, sound: 20 }
  ];
  const polylineInput = [
    { type: "wall", closed: true, points: [[0.1, 0.1], [0.5, 0.1], [0.5, 0.5], [0.1, 0.5]] }
  ];

  const expandedPoly = expandWallInputs({ polylines: polylineInput, defaultCoordMode: "normalized", resolvePoint });
  const expandedLegacy = expandWallInputs({ walls: legacyWalls, defaultCoordMode: "normalized", resolvePoint });

  assert.equal(expandedPoly.length, 4);
  assert.deepEqual(expandedPoly, expandedLegacy);
  // Watertight corner check
  assert.equal(expandedPoly[0].c[2], expandedPoly[1].c[0]);
  assert.equal(expandedPoly[0].c[3], expandedPoly[1].c[1]);
  assert.equal(expandedPoly[3].c[2], expandedPoly[0].c[0]);
  assert.equal(expandedPoly[3].c[3], expandedPoly[0].c[1]);

  // Preset types + override
  const mixed = expandWallInputs({
    polylines: [
      { type: "door", points: [[0.2, 0.1], [0.3, 0.1]] },
      { type: "locked-door", points: [[0.4, 0.1], [0.45, 0.1]] },
      { type: "window", points: [[0.5, 0.2], [0.5, 0.3]] },
      { type: "terrain-canopy", points: [[0.6, 0.6], [0.7, 0.65]], sight: 20 }
    ],
    resolvePoint
  });
  assert.equal(mixed[0].door, 1);
  assert.equal(mixed[1].ds, 2);
  assert.equal(mixed[2].sight, 0);
  assert.equal(mixed[2].move, 20);
  assert.equal(mixed[3].move, 0);
  assert.equal(mixed[3].sight, 20); // explicit override

  assert.throws(() => expandWallInputs({ polylines: [{ type: "laser", points: [[0, 0], [1, 1]] }], resolvePoint }));

  // Light presets + override
  const lights = expandLightInputs({
    lights: [
      { preset: "beacon-cyan", x: 0.5, y: 0.5 },
      { preset: "campfire", x: 0.2, y: 0.8, bright: 20 }
    ],
    resolvePoint
  });
  assert.deepEqual(lights[0], {
    x: 500,
    y: 500,
    config: { dim: 32, bright: 15, color: "#38bdf8", alpha: 0.16, attenuation: 0.65, luminosity: 0.35 }
  });
  assert.equal(lights[1].config.bright, 20);
  assert.equal(lights[1].config.color, "#fb923c");
  assert.throws(() => expandLightInputs({ lights: [{ preset: "sun", x: 0, y: 0 }], resolvePoint }));

  // Note presets + override
  assert.deepEqual(resolveNotePreset({ preset: "loot" }), {
    icon: "icons/svg/chest.svg",
    iconTint: "#facc15",
    iconSize: 38
  });
  assert.deepEqual(resolveNotePreset({ preset: "start", iconSize: 52 }), {
    icon: "icons/svg/up.svg",
    iconTint: "#22c55e",
    iconSize: 52
  });
  assert.throws(() => resolveNotePreset({ preset: "bogus" }));

  recordSaving(
    "walls payload (4-wall room: legacy vs polyline)",
    Buffer.byteLength(JSON.stringify(legacyWalls)),
    Buffer.byteLength(JSON.stringify(polylineInput))
  );
});

test("dnd5e 6.x compatibility: toPlainJson collapses Document refs and caps depth", () => {
  const actorDoc = {
    documentName: "Actor",
    uuid: "Actor.pc1",
    id: "pc1",
    name: "Jojo",
    toObject() {
      return { name: "Jojo", huge: "x".repeat(10000) };
    }
  };
  const armorDoc = {
    documentName: "Item",
    uuid: "Actor.pc1.Item.arm1",
    id: "arm1",
    name: "Chain Mail",
    toObject() {
      return { name: "Chain Mail" };
    }
  };
  const systemLike = {
    attributes: {
      hd: { actor: actorDoc, altActor: actorDoc },
      ac: { equippedArmor: armorDoc, backupArmor: armorDoc }
    }
  };
  const plain = toPlainJson(systemLike);
  assert.deepEqual(plain.attributes.hd.actor, {
    uuid: "Actor.pc1",
    id: "pc1",
    name: "Jojo",
    documentName: "Actor"
  });
  assert.deepEqual(plain.attributes.hd.altActor, plain.attributes.hd.actor);
  assert.deepEqual(plain.attributes.ac.equippedArmor, {
    uuid: "Actor.pc1.Item.arm1",
    id: "arm1",
    name: "Chain Mail",
    documentName: "Item"
  });

  // Verify depth cap prevents runaway nesting
  let deep = { leaf: "ok" };
  for (let i = 0; i < 20; i++) deep = { child: deep };
  const deepJson = JSON.stringify(toPlainJson(deep));
  assert.equal(deepJson.includes("leaf"), false);
});

test("BaseSystemAdapter.detailActor uses actor.toObject().system when available", () => {
  const adapter = new BaseSystemAdapter();
  const fakeActor = {
    id: "pc1",
    uuid: "Actor.pc1",
    name: "Jojo",
    type: "character",
    img: "jojo.webp",
    folder: null,
    items: [],
    effects: [],
    hasPlayerOwner: true,
    system: {
      poisonedLiveRef: {
        documentName: "Actor",
        uuid: "Actor.pc1",
        id: "pc1",
        name: "Jojo",
        toObject: () => ({})
      },
      shouldNotAppear: true
    },
    toObject() {
      return {
        system: {
          attributes: { hp: { value: 31, max: 31 } }
        }
      };
    }
  };
  const detail = adapter.detailActor(fakeActor, { view: "full" });
  assert.deepEqual(detail.system, { attributes: { hp: { value: 31, max: 31 } } });
  assert.equal("shouldNotAppear" in detail.system, false);
});

test("Dnd5eSystemAdapter maps shorthand for dnd5e 6.x and preserves legacy 5.x", () => {
  const prevGame = globalThis.game;
  const prevFoundry = globalThis.foundry;
  const prevConfig = globalThis.CONFIG;
  const adapter = new Dnd5eSystemAdapter();
  try {
    globalThis.foundry = {
      utils: {
        deepClone: (v) => structuredClone(v),
        mergeObject: (a, b) => ({ ...(a ?? {}), ...(b ?? {}) }),
        randomID: () => "act1234567890abc"
      }
    };
    globalThis.CONFIG = {};

    globalThis.game = { system: { version: "6.1.2" } };
    const v6 = adapter.buildActorData({
      name: "Test V6",
      shorthand: {
        ac: 15,
        speed: { walk: 30, fly: 60, hover: true },
        senses: { darkvision: 60, special: "radar" },
        spellcasting: { ability: "int", level: 9 }
      }
    });
    assert.deepEqual(v6.system.attributes.ac, { override: 15 });
    assert.deepEqual(v6.system.attributes.movement, {
      units: "ft",
      hover: true,
      speeds: { walk: "30", fly: "60" }
    });
    assert.deepEqual(v6.system.attributes.senses, {
      units: "ft",
      special: "radar",
      ranges: { darkvision: 60 }
    });
    assert.deepEqual(v6.system.attributes.spell, { level: 9 });
    assert.equal(v6.system.details?.spellLevel, undefined);

    const v6LegacyAcObj = adapter.buildActorData({
      name: "Test V6 Legacy AC Object",
      shorthand: { ac: { flat: 15, calc: "flat" } }
    });
    assert.deepEqual(v6LegacyAcObj.system.attributes.ac, { flat: 15, override: 15 });
    assert.equal("calc" in v6LegacyAcObj.system.attributes.ac, false);

    const v6NumSpeed = adapter.buildActorData({
      name: "Test V6 Numeric Speed",
      shorthand: { speed: 40 }
    });
    assert.deepEqual(v6NumSpeed.system.attributes.movement, {
      speeds: { walk: "40" },
      units: "ft"
    });

    const v6ExplicitSpeeds = adapter.buildActorData({
      name: "Test V6 Explicit Speeds",
      shorthand: { speed: { speeds: { walk: 25, swim: "30" } } }
    });
    assert.deepEqual(v6ExplicitSpeeds.system.attributes.movement, {
      units: "ft",
      speeds: { walk: "25", swim: "30" }
    });

    const v6RsakItems = adapter.buildItemsFromActions([
      { name: "Arc Bolt", kind: "rsak", range: 120, toHit: 7, damage: { number: 2, denomination: 10, type: "force" } }
    ]);
    assert.equal(v6RsakItems[0].type, "feat");
    assert.deepEqual(v6RsakItems[0].system.activities.act1234567890abc.range, {
      value: 120,
      units: "ft",
      override: true
    });

    globalThis.game = { system: { version: "5.3.3" } };
    const v5 = adapter.buildActorData({
      name: "Test V5",
      shorthand: {
        ac: 15,
        speed: { walk: 30, fly: 60, hover: true },
        senses: { darkvision: 60, special: "radar" },
        spellcasting: { ability: "int", level: 9 }
      }
    });
    assert.deepEqual(v5.system.attributes.ac, { flat: 15, calc: "flat" });
    assert.deepEqual(v5.system.attributes.movement, {
      units: "ft",
      walk: 30,
      fly: 60,
      hover: true
    });
    assert.deepEqual(v5.system.attributes.senses, {
      units: "ft",
      darkvision: 60,
      special: "radar"
    });
    assert.equal(v5.system.details.spellLevel, 9);
    assert.deepEqual(v5.system.attributes.spell, { level: 9 });
  } finally {
    globalThis.game = prevGame;
    globalThis.foundry = prevFoundry;
    globalThis.CONFIG = prevConfig;
  }
});

test("dnd5e 6.x formatters read ac.override and movement.speeds cleanly", () => {
  const shipV6 = {
    type: "mage-hand-press-dark-matter.ship",
    system: {
      identifier: "",
      conditions: {},
      attributes: {
        ac: { override: 16 },
        hp: { value: 90, max: 100 },
        movement: {
          units: "ft",
          hover: false,
          speeds: { walk: 3000, fly: 1500 },
          walk: 3000,
          fly: 1500,
          multiplier: 1,
          max: 3000,
          slowed: false
        },
        senses: {
          units: "ft",
          special: "long-range",
          ranges: { darkvision: 60 },
          darkvision: 60
        }
      },
      traits: { size: "mega-transport" }
    },
    items: [
      { id: "sp1", name: "Starlight Pulse", type: "spell", system: { method: "spell", prepared: 2 } }
    ],
    effects: []
  };
  const state = formatDnd5eActorState(shipV6);
  const statblock = formatDnd5eActorStatblock(shipV6);
  const shipSummary = extractShipSummary(shipV6.system);

  assert.equal(state.ac, 16);
  assert.equal(statblock.ac, 16);
  assert.deepEqual(state.items[0].prepared, { method: "spell", prepared: 2 });
  assert.deepEqual(shipSummary.movement, { walk: 3000, fly: 1500, units: "ft" });
  assert.deepEqual(state.ship.movement, { walk: 3000, fly: 1500, units: "ft" });
  assert.equal("extra" in shipSummary, false);
  assert.deepEqual(statblock.speed, {
    units: "ft",
    hover: false,
    speeds: { walk: 3000, fly: 1500 }
  });
  assert.deepEqual(statblock.senses, {
    units: "ft",
    ranges: { darkvision: 60 },
    special: "long-range"
  });
});

test("getDefaultCurrencyDenomination detects Dark Matter cr vs standard gp", () => {
  const prevConfig = globalThis.CONFIG;
  try {
    globalThis.CONFIG = undefined;
    assert.equal(getDefaultCurrencyDenomination(), "gp");

    globalThis.CONFIG = { DND5E: { currencies: { cr: {} } } };
    assert.equal(getDefaultCurrencyDenomination(), "cr");

    globalThis.CONFIG = { DND5E: { currencies: { gp: {}, sp: {}, cp: {} } } };
    assert.equal(getDefaultCurrencyDenomination(), "gp");

    globalThis.CONFIG = { DND5E: { defaultCurrency: "cr", currencies: { gp: {}, cr: {} } } };
    assert.equal(getDefaultCurrencyDenomination(), "cr");
  } finally {
    globalThis.CONFIG = prevConfig;
  }
});

test("query-compendium DEFAULT_PACKS targets Dark Matter 2.2.0 packs", () => {
  assert.equal(DEFAULT_PACKS.includes("mage-hand-press-dark-matter.equipment"), true);
  assert.equal(DEFAULT_PACKS.includes("mage-hand-press-dark-matter.ships"), true);
  assert.equal(DEFAULT_PACKS.includes("mage-hand-press-dark-matter.items"), false);
});

test("v14 levels/level handling on tokens.list, scenes.get, walls/lights/sounds, notes.place, and levels.configure_party_ship", async () => {
  const prevConfig = globalThis.CONFIG;
  const prevGame = globalThis.game;
  const prevCanvas = globalThis.canvas;
  const prevFoundry = globalThis.foundry;
  const prevConst = globalThis.CONST;
  try {
    globalThis.CONST = { DOCUMENT_OWNERSHIP_LEVELS: { OBSERVER: 2, OWNER: 3 } };
    const schemaWithLevels = { schema: { fields: { levels: {} } } };
    const schemaWithLevel = { schema: { fields: { level: {} } } };
    globalThis.CONFIG = {
      Token: { documentClass: schemaWithLevel },
      Wall: { documentClass: schemaWithLevels },
      AmbientLight: { documentClass: schemaWithLevels },
      AmbientSound: { documentClass: schemaWithLevels },
      Note: { documentClass: schemaWithLevels }
    };
    globalThis.foundry = {
      utils: {
        deepClone: (v) => structuredClone(v),
        mergeObject: (a, b) => ({ ...a, ...b })
      }
    };

    const createdCalls = [];
    const levelDoc = { id: "lvlMain", name: "Deck 1", elevation: { bottom: 10, top: 30 }, background: { src: "a.webp" } };
    const mockScene = {
      id: "sc1",
      uuid: "Scene.sc1",
      name: "Test Ship",
      active: true,
      navigation: false,
      width: 1000,
      height: 1000,
      padding: 0,
      initialLevel: "lvlMain",
      levels: {
        size: 1,
        contents: [levelDoc],
        get: (id) => (id === "lvlMain" ? levelDoc : null)
      },
      grid: { size: 100, type: 1, distance: 5, units: "ft" },
      fog: { mode: 1 },
      tokens: Object.assign(
        [{ id: "t1", name: "PC1", actorId: "pc1", x: 100, y: 100, width: 1, height: 1, hidden: false, elevation: 10, level: "lvlMain", disposition: 1 }],
        {
          find: () => null,
          contents: []
        }
      ),
      notes: [],
      walls: { size: 0, contents: [] },
      lights: { size: 0, contents: [] },
      sounds: { size: 0, contents: [] },
      tiles: { contents: [] },
      ownership: { default: 0 },
      update: async () => {},
      createEmbeddedDocuments: async (type, docs) => {
        createdCalls.push({ type, docs });
        return docs.map((d, i) => ({ id: `${type}_${i}`, ...d }));
      }
    };
    mockScene.tokens.map = Array.prototype.map.bind(mockScene.tokens);
    mockScene.notes.map = Array.prototype.map.bind(mockScene.notes);

    const pcActor = {
      id: "pc2",
      name: "PC2",
      type: "character",
      folder: { name: "PCs", folder: null },
      hasPlayerOwner: true,
      getTokenDocument: async (overrides) => ({ toObject: () => ({ ...overrides, actorId: "pc2", name: "PC2" }) })
    };
    const settingsStore = { partyShipActorId: "", partyShipSceneId: "sc1", partyActorFolder: "PCs" };
    globalThis.game = {
      version: "14.371",
      scenes: { get: (id) => (id === "sc1" ? mockScene : null), find: () => mockScene, viewed: mockScene, active: mockScene, contents: [mockScene] },
      actors: { get: () => null, find: () => null, contents: [pcActor] },
      journal: { get: (id) => (id === "j1" ? { id: "j1", name: "Notes", pages: { contents: [] } } : null), find: () => null },
      users: { contents: [] },
      settings: {
        get: (_mod, k) => settingsStore[k],
        set: async (_mod, k, v) => { settingsStore[k] = v; }
      }
    };
    globalThis.canvas = { scene: mockScene };

    // tokens.list & scenes.get expose token.level
    const tokList = await tokenHandlers["tokens.list"]({ sceneId: "sc1" });
    assert.equal(tokList.tokens[0].level, "lvlMain");
    const sceneDetail = await sceneHandlers["scenes.get"]({ sceneId: "sc1" });
    assert.equal(sceneDetail.tokens[0].level, "lvlMain");

    // walls/lights/sounds attach levels: [initialLevel]
    await sceneHandlers["scenes.walls_lights"]({ sceneId: "sc1", operation: "addWalls", walls: [{ c: [0, 0, 100, 0] }] });
    await sceneHandlers["scenes.walls_lights"]({ sceneId: "sc1", operation: "addLights", lights: [{ x: 0.5, y: 0.5 }] });
    await sceneHandlers["scenes.sounds"]({ sceneId: "sc1", operation: "addSounds", sounds: [{ path: "test.ogg", x: 0.5, y: 0.5 }] });
    await noteHandlers["notes.place"]({ sceneId: "sc1", journalId: "j1", notes: [{ label: "Bridge", x: 0.5, y: 0.5, entryId: "j1" }] });
    await levelHandlers["levels.configure_party_ship"]({ partyShipSceneId: "sc1", preparePartyShipScene: true });

    const wallCall = createdCalls.find((c) => c.type === "Wall");
    const lightCall = createdCalls.find((c) => c.type === "AmbientLight");
    const soundCall = createdCalls.find((c) => c.type === "AmbientSound");
    const noteCall = createdCalls.find((c) => c.type === "Note");
    const tokenCall = createdCalls.find((c) => c.type === "Token");
    assert.deepEqual(wallCall.docs[0].levels, ["lvlMain"]);
    assert.deepEqual(lightCall.docs[0].levels, ["lvlMain"]);
    assert.deepEqual(soundCall.docs[0].levels, ["lvlMain"]);
    assert.deepEqual(noteCall.docs[0].levels, ["lvlMain"]);
    assert.equal(tokenCall.docs[0].level, "lvlMain");
    assert.equal(tokenCall.docs[0].elevation, 10);
  } finally {
    globalThis.CONFIG = prevConfig;
    globalThis.game = prevGame;
    globalThis.canvas = prevCanvas;
    globalThis.foundry = prevFoundry;
    globalThis.CONST = prevConst;
  }
});

test("Token efficiency upgrades: dedupeChatCards, compendium Scene/RollTable summary, journals.get text/page filter, compact compendiums.search, and batch.execute", async () => {
  // 1. Lossless dedupeChatCards
  const longCard = "Laser Rifle — Ranged Weapon Attack: +7 to hit, range 80/240 ft., one target. Hit: 2d8 + 4 radiant damage. Reload (10 shots). Two-handed. Fires coherent pulses of focused light energy across long engagements.";
  const msgs = [
    { id: "m1", speaker: "Kairo", content: longCard, rolls: [{ formula: "1d20+7", total: 19 }], meta: { itemUuid: "Item.laser1" } },
    { id: "m2", speaker: "Kairo", content: longCard, rolls: [{ formula: "1d20+7", total: 24, isCritical: true }], meta: { itemUuid: "Item.laser1" } },
    { id: "m3", speaker: "Kairo", content: longCard + " Custom overcharge effect!", rolls: [{ formula: "1d20+7", total: 12 }], meta: { itemUuid: "Item.laser1" } }
  ];
  const deduped = dedupeChatCards(msgs);
  assert.equal(deduped[0].content, longCard);
  assert.match(deduped[1].content, /repeat item card: see m1/);
  assert.equal(deduped[1].rolls[0].isCritical, true);
  assert.equal(deduped[2].content, msgs[2].content); // distinct text never stripped
  recordSaving("chat.list repeated item cards (3 msgs)", JSON.stringify(msgs).length, JSON.stringify(deduped).length);

  // 2. formatCompendiumSummary handles Scene & RollTable cleanly
  const sceneSum = formatCompendiumSummary(
    { width: 2000, height: 2000, grid: { size: 100, distance: 5, units: "ft" }, background: { src: "deck.jpg" }, walls: [{ _id: "w1" }, { _id: "w2" }], lights: [{ _id: "l1" }], tokens: [], notes: [], sounds: [] },
    { documentName: "Scene", uuid: "Compendium.world.ships.Scene.s1", id: "s1", name: "Deck 1" }
  );
  assert.equal(sceneSum.wallCount, 2);
  assert.equal(sceneSum.lightCount, 1);
  assert.equal(sceneSum.data, undefined);

  // 3. journals.get pageName + contentMode: "text" preserves @UUID & strips HTML; batch.execute runs multiple calls
  const prevGame = globalThis.game;
  try {
    const j1 = {
      id: "j1",
      uuid: "JournalEntry.j1",
      name: "Sector Atlas",
      folder: null,
      ownership: { default: 0, gm1: 3 },
      pages: Object.assign(
        [
          { id: "p1", name: "Overview", type: "text", sort: 0, text: { content: "<p>See @UUID[Scene.s1]{Hub} &amp; details.</p>" } },
          { id: "p2", name: "Factions", type: "text", sort: 10, text: { content: "<p>Faction clock 2/4.</p>" } }
        ],
        { size: 2 }
      )
    };
    j1.pages.contents = [...j1.pages];
    j1.pages.map = Array.prototype.map.bind(j1.pages);

    const mockPack = {
      collection: "world.dm-test",
      documentName: "Actor",
      metadata: { label: "DM Test Pack" },
      folders: { contents: [] },
      getIndex: async () => ({
        contents: [
          { _id: "a1", name: "Vect Scout", type: "npc", img: "tokens/vect.png" },
          { _id: "a2", name: "Vect Drone", type: "npc", img: "tokens/drone.png" }
        ]
      })
    };

    globalThis.game = {
      journal: {
        contents: [j1],
        get: (id) => (id === "j1" ? j1 : null),
        find: (fn) => [j1].find(fn) ?? null
      },
      packs: { contents: [mockPack], get: (id) => (id === mockPack.collection ? mockPack : null) }
    };

    const jText = await journalHandlers["journals.get"]({ journalId: "j1", pageName: "Overview", contentMode: "text" });
    assert.equal(jText.totalPages, 2);
    assert.equal(jText.pages.length, 1);
    assert.equal(jText.pages[0].content, "See @UUID[Scene.s1]{Hub} & details.");

    const jListCompact = await journalHandlers["journals.list"]({ includePages: false, includeOwnership: false });
    assert.equal(jListCompact[0].pageCount, 2);
    assert.equal(jListCompact[0].gmOnly, true);
    assert.equal(jListCompact[0].pages, undefined);
    assert.equal(jListCompact[0].ownership, undefined);

    const cCompact = await compendiumHandlers["compendiums.search"]({ query: "vect", compact: true, includeImg: false });
    const cLegacy = await compendiumHandlers["compendiums.search"]({ query: "vect", compact: false });
    assert.equal(cCompact.packs["world.dm-test"], "DM Test Pack");
    assert.equal(cCompact.results.length, 2);
    assert.equal(cCompact.results[0].img, undefined);
    recordSaving("compendiums.search compact vs legacy", JSON.stringify(cLegacy).length, JSON.stringify(cCompact).length);

    const batchRes = await handleAction("batch.execute", {
      calls: [
        { action: "journals.list", params: { includePages: false, includeOwnership: false } },
        { action: "journals.get", params: { journalId: "j1", pageName: "Factions", contentMode: "text" } }
      ]
    });
    assert.equal(batchRes.okCount, 2);
    assert.equal(batchRes.errorCount, 0);
    assert.equal(batchRes.results[1].result.pages[0].content, "Faction clock 2/4.");
  } finally {
    globalThis.game = prevGame;
  }
});

test.after(() => {
  console.log("\n=== Pass 1 Measured Byte Savings ===");
  for (const s of savings) {
    console.log(`- ${s.label}: ${s.beforeBytes}B -> ${s.afterBytes}B (${s.pct} reduction)`);
  }
});
