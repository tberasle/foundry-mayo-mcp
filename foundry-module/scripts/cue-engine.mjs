import { MODULE_ID } from "./utils.mjs";
import { recordSessionEvent } from "./session-logger.mjs";
import { broadcastApi } from "./broadcast-engine.mjs";
import { regionApi } from "./region-engine.mjs";

const DOOR_STATE_MAP = Object.freeze({
  closed: 0,
  open: 1,
  locked: 2
});

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function clone(v) {
  if (globalThis.foundry?.utils?.deepClone) return globalThis.foundry.utils.deepClone(v);
  return structuredClone(v);
}

export function resolveDoorState(val) {
  if (typeof val === "number" && [0, 1, 2].includes(val)) return val;
  const key = String(val ?? "").trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(DOOR_STATE_MAP, key)) {
    return DOOR_STATE_MAP[key];
  }
  const num = Number(val);
  if ([0, 1, 2].includes(num)) return num;
  throw new Error(`Invalid door state "${val}". Expected open/closed/locked or 0/1/2.`);
}

export function getDocCueTags(doc) {
  const flag = doc?.flags?.[MODULE_ID];
  if (!flag || typeof flag !== "object") return [];
  const tags = [];
  if (flag.cueTag) tags.push(String(flag.cueTag));
  if (flag.regionTag && flag.regionTag !== flag.cueTag) tags.push(String(flag.regionTag));
  if (Array.isArray(flag.cueTags)) {
    for (const t of flag.cueTags) {
      if (t) tags.push(String(t));
    }
  }
  return tags.map((t) => t.toLowerCase());
}

export function matchesCueTag(doc, targetTag, { allowWildcard = false } = {}) {
  const q = String(targetTag ?? "").trim().toLowerCase();
  if (!q) return false;
  if (allowWildcard && (q === "*" || q === "all")) return true;
  return getDocCueTags(doc).includes(q);
}

/**
 * Normalizes a Scene Cue definition so stored flags are clean and predictable.
 */
export function normalizeCue(raw) {
  if (!raw || typeof raw !== "object") throw new Error("Cue must be an object.");
  const key = String(raw.key ?? "").trim();
  if (!key) throw new Error("Cue requires a non-empty 'key'.");
  const label = String(raw.label ?? key).trim();

  const out = {
    key,
    label,
    ...(raw.description ? { description: String(raw.description) } : {}),
    color: typeof raw.color === "string" && raw.color.trim() ? raw.color.trim() : "#ef4444"
  };

  if (raw.darkness !== undefined && raw.darkness !== null) {
    const d = Number(raw.darkness);
    if (!Number.isFinite(d) || d < 0 || d > 1) {
      throw new Error(`Cue "${key}": darkness must be between 0 and 1.`);
    }
    out.darkness = d;
    if (raw.animateDarkness !== undefined) {
      out.animateDarkness = Math.min(Math.max(Number(raw.animateDarkness) || 1500, 0), 15000);
    }
  }
  if (raw.weather !== undefined && raw.weather !== null) {
    out.weather = String(raw.weather);
  }
  if (Array.isArray(raw.lights) && raw.lights.length > 0) {
    out.lights = raw.lights.map((l) => ({
      tag: String(l.tag),
      ...(l.hidden !== undefined ? { hidden: Boolean(l.hidden) } : {}),
      ...(l.color !== undefined ? { color: l.color } : {}),
      ...(l.alpha !== undefined ? { alpha: Number(l.alpha) } : {}),
      ...(l.bright !== undefined ? { bright: Number(l.bright) } : {}),
      ...(l.dim !== undefined ? { dim: Number(l.dim) } : {}),
      ...(l.animation && typeof l.animation === "object" ? { animation: clone(l.animation) } : {})
    }));
  }
  if (Array.isArray(raw.doors) && raw.doors.length > 0) {
    out.doors = raw.doors.map((d) => ({
      tag: String(d.tag),
      state: resolveDoorState(d.state ?? d.ds)
    }));
  }
  if (Array.isArray(raw.tokens) && raw.tokens.length > 0) {
    out.tokens = raw.tokens.map((t) => ({
      tag: String(t.tag),
      hidden: Boolean(t.hidden)
    }));
  }
  if (Array.isArray(raw.sounds) && raw.sounds.length > 0) {
    out.sounds = raw.sounds.map((s) => ({
      tag: String(s.tag),
      ...(s.hidden !== undefined ? { hidden: Boolean(s.hidden) } : {}),
      ...(s.volume !== undefined ? { volume: Math.min(Math.max(Number(s.volume), 0), 1) } : {})
    }));
  }
  if (Array.isArray(raw.regions) && raw.regions.length > 0) {
    out.regions = raw.regions.map((r) => ({
      tag: String(r.tag),
      disabled: Boolean(r.disabled)
    }));
  }
  if (raw.playlistTrack) out.playlistTrack = String(raw.playlistTrack);
  if (raw.sfx) {
    out.sfx = String(raw.sfx);
    if (raw.sfxVolume !== undefined) out.sfxVolume = Math.min(Math.max(Number(raw.sfxVolume), 0), 1);
  }
  if (raw.transmission && typeof raw.transmission === "object") {
    out.transmission = clone(raw.transmission);
  }
  if (raw.banner && typeof raw.banner === "object") {
    out.banner = clone(raw.banner);
  }
  if (raw.gmWhisper) out.gmWhisper = String(raw.gmWhisper);

  return out;
}

/**
 * Captures a reversible baseline snapshot of all scene state touched by any configured cue.
 */
export function captureCueBaseline(scene, cues = []) {
  const lightTags = new Set();
  const doorTags = new Set();
  const tokenTags = new Set();
  const soundTags = new Set();
  const regionTags = new Set();
  let wildcardLights = false;
  let wildcardDoors = false;
  let wildcardSounds = false;

  for (const cue of cues) {
    for (const l of cue.lights ?? []) {
      const t = String(l.tag ?? "").toLowerCase();
      if (t === "*" || t === "all") wildcardLights = true;
      else if (t) lightTags.add(t);
    }
    for (const d of cue.doors ?? []) {
      const t = String(d.tag ?? "").toLowerCase();
      if (t === "*" || t === "all") wildcardDoors = true;
      else if (t) doorTags.add(t);
    }
    for (const tok of cue.tokens ?? []) {
      const t = String(tok.tag ?? "").toLowerCase();
      if (t) tokenTags.add(t);
    }
    for (const s of cue.sounds ?? []) {
      const t = String(s.tag ?? "").toLowerCase();
      if (t === "*" || t === "all") wildcardSounds = true;
      else if (t) soundTags.add(t);
    }
    for (const r of cue.regions ?? []) {
      const t = String(r.tag ?? "").toLowerCase();
      if (t) regionTags.add(t);
    }
  }

  const lights = (scene.lights?.contents ?? [])
    .filter((l) => wildcardLights || getDocCueTags(l).some((t) => lightTags.has(t)))
    .map((l) => ({
      _id: l.id,
      hidden: Boolean(l.hidden),
      config: {
        color: l.config?.color ?? null,
        alpha: l.config?.alpha ?? 0.2,
        bright: l.config?.bright ?? 14,
        dim: l.config?.dim ?? 28,
        animation: l.config?.animation ? clone(l.config.animation) : { type: null, speed: 5, intensity: 5 }
      }
    }));

  const walls = (scene.walls?.contents ?? [])
    .filter((w) => (w.door ?? 0) > 0 && (wildcardDoors || getDocCueTags(w).some((t) => doorTags.has(t))))
    .map((w) => ({ _id: w.id, ds: Number(w.ds ?? 0) }));

  const tokens = (scene.tokens?.contents ?? [])
    .filter((tok) => getDocCueTags(tok).some((t) => tokenTags.has(t)))
    .map((tok) => ({ _id: tok.id, hidden: Boolean(tok.hidden) }));

  const sounds = (scene.sounds?.contents ?? [])
    .filter((snd) => wildcardSounds || getDocCueTags(snd).some((t) => soundTags.has(t)))
    .map((snd) => ({ _id: snd.id, hidden: Boolean(snd.hidden), volume: Number(snd.volume ?? 0.2) }));

  const regions = (scene.regions?.contents ?? [])
    .filter((reg) => getDocCueTags(reg).some((t) => regionTags.has(t)))
    .map((reg) => ({
      regionId: reg.id,
      behaviors: (reg.behaviors?.contents ?? []).map((b) => ({ _id: b.id, disabled: Boolean(b.disabled) }))
    }));

  const playlistId = scene.playlist?.id ?? (typeof scene.playlist === "string" ? scene.playlist : null);
  const playlistSoundId =
    scene.playlistSound?.id ?? (typeof scene.playlistSound === "string" ? scene.playlistSound : null);

  return {
    capturedAt: new Date().toISOString(),
    darknessLevel: Number(scene.environment?.darknessLevel ?? 0),
    weather: String(scene.weather ?? ""),
    playlistId,
    playlistSoundId,
    lights,
    walls,
    tokens,
    sounds,
    regions
  };
}

function getSceneCues(scene) {
  const raw = scene?.flags?.[MODULE_ID]?.cues;
  return Array.isArray(raw) ? raw : [];
}

async function switchScenePlaylistTrack(scene, trackName) {
  if (!trackName || !globalThis.game?.playlists) return null;
  const q = String(trackName).toLowerCase();
  const scenePlaylistId = scene.playlist?.id ?? (typeof scene.playlist === "string" ? scene.playlist : null);
  const assigned = scenePlaylistId ? globalThis.game.playlists.get(scenePlaylistId) : null;

  const findSound = (pl) =>
    pl?.sounds?.contents?.find(
      (s) => String(s.name ?? "").toLowerCase() === q || String(s.name ?? "").toLowerCase().includes(q)
    ) ?? null;

  let targetPlaylist = assigned;
  let targetSound = findSound(assigned);
  if (!targetSound) {
    for (const pl of globalThis.game.playlists.contents ?? []) {
      const hit = findSound(pl);
      if (hit) {
        targetPlaylist = pl;
        targetSound = hit;
        break;
      }
    }
  }
  if (!targetPlaylist || !targetSound) return null;

  if (typeof targetPlaylist.stopAll === "function") {
    for (const pl of globalThis.game.playlists.contents ?? []) {
      if (pl.playing && pl.id !== targetPlaylist.id) {
        await pl.stopAll();
      }
    }
  }
  if (typeof targetPlaylist.playSound === "function") {
    await targetPlaylist.playSound(targetSound);
  }
  return { playlistId: targetPlaylist.id, soundId: targetSound.id, soundName: targetSound.name };
}

export const cueApi = {
  resolveDoorState,
  getDocCueTags,
  matchesCueTag,
  normalizeCue,
  captureCueBaseline,

  listCues(scene) {
    if (!scene) throw new Error("Scene is required.");
    const cues = getSceneCues(scene);
    return {
      sceneId: scene.id,
      sceneName: scene.name,
      activeCue: scene.flags?.[MODULE_ID]?.activeCue ?? null,
      hasBaseline: Boolean(scene.flags?.[MODULE_ID]?.cueBaseline),
      count: cues.length,
      cues: clone(cues)
    };
  },

  async upsertCues(scene, cues = [], { replace = false } = {}) {
    if (!scene) throw new Error("Scene is required.");
    const normalized = (Array.isArray(cues) ? cues : [cues]).map(normalizeCue);
    const existing = replace ? [] : clone(getSceneCues(scene));
    const byKey = new Map(existing.map((c) => [c.key, c]));
    for (const c of normalized) {
      byKey.set(c.key, c);
    }
    const next = Array.from(byKey.values());
    await scene.update({ [`flags.${MODULE_ID}.cues`]: next });
    return {
      sceneId: scene.id,
      sceneName: scene.name,
      count: next.length,
      cues: next
    };
  },

  async deleteCues(scene, keys = []) {
    if (!scene) throw new Error("Scene is required.");
    const delSet = new Set((Array.isArray(keys) ? keys : [keys]).map((k) => String(k)));
    const existing = getSceneCues(scene);
    const next = existing.filter((c) => !delSet.has(c.key));
    await scene.update({ [`flags.${MODULE_ID}.cues`]: next });
    return {
      sceneId: scene.id,
      deletedCount: existing.length - next.length,
      remaining: next.length
    };
  },

  async triggerCue(scene, cueKey) {
    if (!scene) throw new Error("Scene is required.");
    const cues = getSceneCues(scene);
    const q = String(cueKey ?? "").trim().toLowerCase();
    const cue = cues.find((c) => c.key.toLowerCase() === q || c.label.toLowerCase() === q);
    if (!cue) {
      throw new Error(
        `Cue "${cueKey}" not found on scene "${scene.name}". Available: ${cues.map((c) => c.key).join(", ") || "(none)"}`
      );
    }

    // Capture baseline automatically before first cue mutation
    let baselineCaptured = false;
    if (!scene.flags?.[MODULE_ID]?.cueBaseline) {
      const baseline = captureCueBaseline(scene, cues);
      await scene.update({ [`flags.${MODULE_ID}.cueBaseline`]: baseline });
      baselineCaptured = true;
    }

    const summary = {
      lightsUpdated: 0,
      doorsUpdated: 0,
      tokensUpdated: 0,
      soundsUpdated: 0,
      regionsUpdated: 0,
      playlistSwitched: null
    };

    // Scene atmosphere (darkness + weather + activeCue flag)
    const scenePatch = { [`flags.${MODULE_ID}.activeCue`]: cue.key };
    const updateOpts = {};
    if (cue.darkness !== undefined) {
      scenePatch["environment.darknessLevel"] = cue.darkness;
      if (cue.animateDarkness !== undefined) {
        updateOpts.animateDarkness = cue.animateDarkness;
      }
    }
    if (cue.weather !== undefined) {
      scenePatch.weather = cue.weather;
    }
    await scene.update(scenePatch, updateOpts);

    // Tagged Lights
    if (Array.isArray(cue.lights) && cue.lights.length > 0) {
      const updatesById = new Map();
      for (const spec of cue.lights) {
        for (const l of scene.lights?.contents ?? []) {
          if (!matchesCueTag(l, spec.tag, { allowWildcard: true })) continue;
          const u = updatesById.get(l.id) ?? { _id: l.id };
          if (spec.hidden !== undefined) u.hidden = Boolean(spec.hidden);
          if (spec.color !== undefined) u["config.color"] = spec.color;
          if (spec.alpha !== undefined) u["config.alpha"] = spec.alpha;
          if (spec.bright !== undefined) u["config.bright"] = spec.bright;
          if (spec.dim !== undefined) u["config.dim"] = spec.dim;
          if (spec.animation !== undefined) u["config.animation"] = clone(spec.animation);
          updatesById.set(l.id, u);
        }
      }
      const list = Array.from(updatesById.values());
      if (list.length > 0) {
        await scene.updateEmbeddedDocuments("AmbientLight", list);
        summary.lightsUpdated = list.length;
      }
    }

    // Tagged Doors
    if (Array.isArray(cue.doors) && cue.doors.length > 0) {
      const updatesById = new Map();
      for (const spec of cue.doors) {
        const ds = resolveDoorState(spec.state);
        for (const w of scene.walls?.contents ?? []) {
          if ((w.door ?? 0) <= 0) continue;
          if (!matchesCueTag(w, spec.tag, { allowWildcard: true })) continue;
          updatesById.set(w.id, { _id: w.id, ds });
        }
      }
      const list = Array.from(updatesById.values());
      if (list.length > 0) {
        await scene.updateEmbeddedDocuments("Wall", list);
        summary.doorsUpdated = list.length;
      }
    }

    // Tagged Tokens (no wildcard to protect untagged GM-hidden tokens)
    if (Array.isArray(cue.tokens) && cue.tokens.length > 0) {
      const updatesById = new Map();
      for (const spec of cue.tokens) {
        for (const t of scene.tokens?.contents ?? []) {
          if (!matchesCueTag(t, spec.tag, { allowWildcard: false })) continue;
          updatesById.set(t.id, { _id: t.id, hidden: Boolean(spec.hidden) });
        }
      }
      const list = Array.from(updatesById.values());
      if (list.length > 0) {
        await scene.updateEmbeddedDocuments("Token", list);
        summary.tokensUpdated = list.length;
      }
    }

    // Tagged Sounds
    if (Array.isArray(cue.sounds) && cue.sounds.length > 0) {
      const updatesById = new Map();
      for (const spec of cue.sounds) {
        for (const s of scene.sounds?.contents ?? []) {
          if (!matchesCueTag(s, spec.tag, { allowWildcard: true })) continue;
          const u = updatesById.get(s.id) ?? { _id: s.id };
          if (spec.hidden !== undefined) u.hidden = Boolean(spec.hidden);
          if (spec.volume !== undefined) u.volume = spec.volume;
          updatesById.set(s.id, u);
        }
      }
      const list = Array.from(updatesById.values());
      if (list.length > 0) {
        await scene.updateEmbeddedDocuments("AmbientSound", list);
        summary.soundsUpdated = list.length;
      }
    }

    // Tagged Regions
    if (Array.isArray(cue.regions) && cue.regions.length > 0) {
      for (const spec of cue.regions) {
        for (const r of scene.regions?.contents ?? []) {
          if (!matchesCueTag(r, spec.tag, { allowWildcard: false })) continue;
          const bUpdates = (r.behaviors?.contents ?? []).map((b) => ({
            _id: b.id,
            disabled: Boolean(spec.disabled)
          }));
          if (bUpdates.length > 0) {
            await r.updateEmbeddedDocuments("RegionBehavior", bUpdates);
            summary.regionsUpdated += 1;
          }
        }
      }
    }

    // Playlist track switch
    if (cue.playlistTrack) {
      summary.playlistSwitched = await switchScenePlaylistTrack(scene, cue.playlistTrack);
    }

    // Audio SFX / Broadcast / GM whisper
    if (cue.sfx) {
      await broadcastApi.playSfx({ path: cue.sfx, volume: cue.sfxVolume ?? 0.5 });
    }
    if (cue.banner) {
      await broadcastApi.showBanner({
        title: cue.banner.title || cue.label,
        subtitle: cue.banner.subtitle || "",
        threat: cue.banner.threat || "",
        color: cue.banner.color || cue.color || "#ef4444",
        durationMs: cue.banner.durationMs ?? 4000
      });
    }
    if (cue.transmission) {
      await broadcastApi.sendTransmission({
        template: cue.transmission.template || "comms-hail",
        title: cue.transmission.title || cue.label,
        sender: cue.transmission.sender,
        subtitle: cue.transmission.subtitle,
        portrait: cue.transmission.portrait,
        bodyHtml: cue.transmission.bodyHtml ?? cue.transmission.body ?? ""
      });
    }
    if (cue.gmWhisper && typeof ChatMessage !== "undefined") {
      const gmIds = (globalThis.game?.users?.contents ?? []).filter((u) => u?.isGM).map((u) => u.id);
      await ChatMessage.create({
        whisper: gmIds,
        speaker: { alias: `Scene Cue — ${cue.label}` },
        content: `<div class="mayo-callout mayo-callout-save" style="border-left:3px solid ${escapeHtml(cue.color || "#a855f7")};background:rgba(88,28,135,0.22);padding:8px 12px;border-radius:4px;"><div style="font-weight:700;font-size:11px;text-transform:uppercase;color:#d8b4fe;margin-bottom:4px;">ESCALATION CUE: ${escapeHtml(cue.label)}</div>${cue.gmWhisper}</div>`
      });
    }

    recordSessionEvent("cues.trigger", {
      sceneId: scene.id,
      sceneName: scene.name,
      cueKey: cue.key,
      cueLabel: cue.label,
      ...summary,
      summary: `Triggered scene cue "${cue.label}" on ${scene.name}`
    });

    return {
      ok: true,
      sceneId: scene.id,
      sceneName: scene.name,
      cueKey: cue.key,
      cueLabel: cue.label,
      baselineCaptured,
      ...summary
    };
  },

  async resetSceneBaseline(scene, { resetTriggers = true } = {}) {
    if (!scene) throw new Error("Scene is required.");
    const baseline = scene.flags?.[MODULE_ID]?.cueBaseline;
    const restored = {
      hadBaseline: Boolean(baseline),
      lights: 0,
      doors: 0,
      tokens: 0,
      sounds: 0,
      regions: 0,
      triggersReset: 0
    };

    if (baseline) {
      await scene.update(
        {
          "environment.darknessLevel": Number(baseline.darknessLevel ?? 0),
          weather: String(baseline.weather ?? ""),
          [`flags.${MODULE_ID}.activeCue`]: null,
          [`flags.${MODULE_ID}.cueBaseline`]: null
        },
        { animateDarkness: 1200 }
      );

      const liveLightIds = new Set((scene.lights?.contents ?? []).map((l) => l.id));
      const lightUpdates = (baseline.lights ?? [])
        .filter((l) => liveLightIds.has(l._id))
        .map((l) => ({
          _id: l._id,
          hidden: l.hidden,
          "config.color": l.config?.color ?? null,
          "config.alpha": l.config?.alpha ?? 0.2,
          "config.bright": l.config?.bright ?? 14,
          "config.dim": l.config?.dim ?? 28,
          "config.animation": clone(l.config?.animation ?? { type: null, speed: 5, intensity: 5 })
        }));
      if (lightUpdates.length > 0) {
        await scene.updateEmbeddedDocuments("AmbientLight", lightUpdates);
        restored.lights = lightUpdates.length;
      }

      const liveWallIds = new Set((scene.walls?.contents ?? []).map((w) => w.id));
      const wallUpdates = (baseline.walls ?? []).filter((w) => liveWallIds.has(w._id));
      if (wallUpdates.length > 0) {
        await scene.updateEmbeddedDocuments("Wall", wallUpdates);
        restored.doors = wallUpdates.length;
      }

      const liveTokenIds = new Set((scene.tokens?.contents ?? []).map((t) => t.id));
      const tokenUpdates = (baseline.tokens ?? []).filter((t) => liveTokenIds.has(t._id));
      if (tokenUpdates.length > 0) {
        await scene.updateEmbeddedDocuments("Token", tokenUpdates);
        restored.tokens = tokenUpdates.length;
      }

      const liveSoundIds = new Set((scene.sounds?.contents ?? []).map((s) => s.id));
      const soundUpdates = (baseline.sounds ?? []).filter((s) => liveSoundIds.has(s._id));
      if (soundUpdates.length > 0) {
        await scene.updateEmbeddedDocuments("AmbientSound", soundUpdates);
        restored.sounds = soundUpdates.length;
      }

      for (const rSnap of baseline.regions ?? []) {
        const reg = scene.regions?.get?.(rSnap.regionId);
        if (!reg || !Array.isArray(rSnap.behaviors) || rSnap.behaviors.length === 0) continue;
        const liveBehaviorIds = new Set((reg.behaviors?.contents ?? []).map((b) => b.id));
        const bUpdates = rSnap.behaviors.filter((b) => liveBehaviorIds.has(b._id));
        if (bUpdates.length > 0) {
          await reg.updateEmbeddedDocuments("RegionBehavior", bUpdates);
          restored.regions += 1;
        }
      }
    }

    if (resetTriggers) {
      restored.triggersReset = await regionApi.resetStoryTriggers(scene);
    }

    recordSessionEvent("cues.reset", {
      sceneId: scene.id,
      sceneName: scene.name,
      ...restored,
      summary: `Reset scene baseline & triggers on ${scene.name}`
    });

    return { ok: true, sceneId: scene.id, sceneName: scene.name, ...restored };
  },

  async openDirector(scene = globalThis.canvas?.scene ?? globalThis.game?.scenes?.active) {
    if (!globalThis.game?.user?.isGM) {
      globalThis.ui?.notifications?.warn?.("Scene Director is GM-only.");
      return { opened: false };
    }
    if (!scene) {
      globalThis.ui?.notifications?.warn?.("No active scene viewed.");
      return { opened: false };
    }

    const cues = getSceneCues(scene);
    const activeCue = scene.flags?.[MODULE_ID]?.activeCue ?? null;
    const hasBaseline = Boolean(scene.flags?.[MODULE_ID]?.cueBaseline);
    const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
    if (!DialogV2?.wait) {
      throw new Error("Foundry v14 DialogV2 is required to open Scene Director.");
    }

    const rows =
      cues.length > 0
        ? cues
            .map((c) => {
              const isAct = activeCue === c.key;
              return `<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 8px;border-left:3px solid ${escapeHtml(c.color || "#ef4444")};background:rgba(15,23,42,0.55);border-radius:4px;">
                <div><strong>${escapeHtml(c.label)}</strong>${isAct ? ' <span style="color:#4ade80;font-size:11px;">(ACTIVE)</span>' : ""}${c.description ? `<div style="font-size:11px;opacity:0.8;">${escapeHtml(c.description)}</div>` : ""}</div>
                <button type="button" data-mayo-cue="${escapeHtml(c.key)}" style="flex:0 0 auto;padding:4px 10px;">Trigger</button>
              </div>`;
            })
            .join("")
        : `<p style="opacity:0.8;">No Scene Cues configured on <strong>${escapeHtml(scene.name)}</strong>.</p>`;

    const content = `<div class="mayo-director" style="display:flex;flex-direction:column;gap:8px;min-width:340px;">${rows}</div>`;

    const buttons = [
      ...(hasBaseline
        ? [{ action: "reset", label: "Reset Baseline", icon: "fa-solid fa-rotate-left" }]
        : []),
      { action: "rearm", label: "Re-Arm Triggers", icon: "fa-solid fa-bolt" },
      { action: "close", label: "Close", icon: "fa-solid fa-xmark" }
    ];

    const choice = await DialogV2.wait({
      window: { title: `Scene Director — ${scene.name}` },
      content,
      buttons,
      render: (_event, dialog) => {
        const root = dialog?.element ?? dialog;
        root?.querySelectorAll?.("[data-mayo-cue]")?.forEach((btn) => {
          btn.addEventListener("click", async () => {
            const key = btn.getAttribute("data-mayo-cue");
            try {
              await cueApi.triggerCue(scene, key);
              globalThis.ui?.notifications?.info?.(`Triggered cue: ${key}`);
              dialog?.close?.();
            } catch (err) {
              globalThis.ui?.notifications?.error?.(`Cue failed: ${err?.message ?? err}`);
            }
          });
        });
      }
    });

    if (choice === "reset") {
      await cueApi.resetSceneBaseline(scene, { resetTriggers: true });
      globalThis.ui?.notifications?.info?.(`Scene "${scene.name}" restored to baseline.`);
    } else if (choice === "rearm") {
      const count = await regionApi.resetStoryTriggers(scene);
      globalThis.ui?.notifications?.info?.(`Re-armed ${count} story trigger(s) on "${scene.name}".`);
    }

    return { opened: true, sceneId: scene.id, cueCount: cues.length };
  }
};
