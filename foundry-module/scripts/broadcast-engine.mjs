import { MODULE_ID } from "./utils.mjs";
import { recordSessionEvent } from "./session-logger.mjs";

const SOCKET_CHANNEL = `module.${MODULE_ID}`;
const BANNER_ELEMENT_ID = "mayo-arrival-banner";
let activeBannerTimers = [];

export const TRANSMISSION_TEMPLATES = Object.freeze({
  "comms-hail": Object.freeze({
    badge: "INCOMING HAIL",
    accent: "#38bdf8",
    bg: "rgba(12, 26, 46, 0.92)",
    textColor: "#e2e8f0",
    defaultAlias: "Ship Comms"
  }),
  "datapad-log": Object.freeze({
    badge: "DATAPAD ENTRY",
    accent: "#22d3ee",
    bg: "rgba(8, 36, 52, 0.92)",
    textColor: "#e0f2fe",
    defaultAlias: "Datapad Terminal"
  }),
  "bounty-notice": Object.freeze({
    badge: "BOUNTY NOTICE",
    accent: "#ef4444",
    bg: "rgba(48, 12, 18, 0.94)",
    textColor: "#fee2e2",
    defaultAlias: "Sector Bounty Board"
  }),
  "corporate-contract": Object.freeze({
    badge: "CONTRACT // NOTICE",
    accent: "#eab308",
    bg: "rgba(38, 28, 10, 0.94)",
    textColor: "#fef9c3",
    defaultAlias: "Automated Notice"
  }),
  "void-static": Object.freeze({
    badge: "VOID SIGNAL // ANOMALY",
    accent: "#a855f7",
    bg: "rgba(30, 12, 48, 0.94)",
    textColor: "#f3e8ff",
    defaultAlias: "Unknown Frequency"
  }),
  "smtv-broadcast": Object.freeze({
    badge: "SMTV LIVE FEED",
    accent: "#ec4899",
    bg: "rgba(46, 12, 36, 0.94)",
    textColor: "#fce7f3",
    defaultAlias: "SMTV Holo-Net"
  }),
  plain: Object.freeze({
    badge: "",
    accent: "#94a3b8",
    bg: "rgba(15, 23, 42, 0.90)",
    textColor: "#f1f5f9",
    defaultAlias: "Transmission"
  })
});

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Pure user-target resolver: accepts user IDs, usernames, PC actor names/IDs,
 * or keywords ("gm", "gms", "players", "all"). Returns null when targeting everyone.
 */
export function resolveTargetUserIds(targets, usersList) {
  if (!Array.isArray(targets) || targets.length === 0) return null;
  const users = Array.isArray(usersList)
    ? usersList
    : Array.isArray(usersList?.contents)
      ? usersList.contents
      : [];

  const matched = new Set();
  for (const raw of targets) {
    const q = String(raw ?? "").trim().toLowerCase();
    if (!q) continue;
    if (q === "all" || q === "everyone") return null;
    if (q === "gm" || q === "gms") {
      for (const u of users) if (u?.isGM) matched.add(u.id);
      continue;
    }
    if (q === "players" || q === "pcs") {
      for (const u of users) if (u && !u.isGM) matched.add(u.id);
      continue;
    }
    for (const u of users) {
      if (!u) continue;
      if (
        String(u.id ?? "").toLowerCase() === q ||
        String(u.name ?? "").toLowerCase() === q ||
        String(u.character?.name ?? "").toLowerCase() === q ||
        String(u.character?.id ?? "").toLowerCase() === q
      ) {
        matched.add(u.id);
      }
    }
  }
  return Array.from(matched);
}

/**
 * Pure HTML builder for styled diegetic transmissions in Foundry chat.
 */
export function buildTransmissionHtml({
  template = "comms-hail",
  title,
  sender,
  subtitle,
  portrait,
  bodyHtml = ""
} = {}) {
  const spec = TRANSMISSION_TEMPLATES[template] ?? TRANSMISSION_TEMPLATES["comms-hail"];
  const safeAccent = escapeHtml(spec.accent);
  const badgeHtml = spec.badge
    ? `<div class="mayo-tx-badge" style="font-family:var(--font-mono, ui-monospace, monospace);font-size:10px;letter-spacing:0.12em;text-transform:uppercase;color:${safeAccent};font-weight:700;margin-bottom:2px;">${escapeHtml(spec.badge)}</div>`
    : "";
  const headingText = title || sender || "";
  const titleHtml = headingText
    ? `<div class="mayo-tx-title" style="font-weight:700;font-size:14px;color:#ffffff;line-height:1.25;">${escapeHtml(headingText)}</div>`
    : "";
  const subParts = [];
  if (title && sender && sender !== title) subParts.push(sender);
  if (subtitle) subParts.push(subtitle);
  const subtitleHtml =
    subParts.length > 0
      ? `<div class="mayo-tx-sub" style="font-size:11px;opacity:0.8;color:${safeAccent};margin-top:2px;">${escapeHtml(subParts.join(" · "))}</div>`
      : "";
  const portraitHtml = portrait
    ? `<img class="mayo-tx-portrait" src="${escapeHtml(portrait)}" alt="" style="width:44px;height:44px;object-fit:cover;border-radius:4px;border:1px solid ${safeAccent};flex:0 0 44px;" />`
    : "";
  const headerBlock =
    badgeHtml || titleHtml || subtitleHtml || portraitHtml
      ? `<div class="mayo-tx-header" style="display:flex;gap:10px;align-items:center;padding-bottom:6px;margin-bottom:6px;border-bottom:1px solid rgba(148,163,184,0.28);">${portraitHtml}<div style="min-width:0;flex:1;">${badgeHtml}${titleHtml}${subtitleHtml}</div></div>`
      : "";

  return `<div class="mayo-tx mayo-tx-${escapeHtml(template)}" style="border-left:3px solid ${safeAccent};background:${spec.bg};color:${spec.textColor};padding:8px 10px;border-radius:5px;">${headerBlock}<div class="mayo-tx-body" style="font-size:13px;line-height:1.45;">${bodyHtml}</div></div>`;
}

/**
 * Normalizes a scene's `arrivalBanner` config (string, object, or false).
 */
export function normalizeArrivalBanner(raw, fallbackTitle = "") {
  if (!raw || raw === false) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    return {
      title: fallbackTitle || trimmed,
      subtitle: fallbackTitle ? trimmed : "",
      threat: "",
      color: "#38bdf8",
      durationMs: 4200,
      sfx: null
    };
  }
  if (typeof raw !== "object" || raw.enabled === false) return null;
  const title = String(raw.title ?? fallbackTitle ?? "").trim();
  const subtitle = String(raw.subtitle ?? "").trim();
  const threat = String(raw.threat ?? "").trim();
  if (!title && !subtitle) return null;
  const dur = Number(raw.durationMs);
  return {
    title: title || subtitle,
    subtitle: title ? subtitle : "",
    threat,
    color: typeof raw.color === "string" && raw.color.trim() ? raw.color.trim() : "#38bdf8",
    durationMs: Number.isFinite(dur) ? Math.min(Math.max(dur, 1200), 15000) : 4200,
    sfx: typeof raw.sfx === "string" && raw.sfx.trim() ? raw.sfx.trim() : null
  };
}

function shouldHandleLocally(targetUserIds) {
  if (!Array.isArray(targetUserIds) || targetUserIds.length === 0) return true;
  const selfId = game?.user?.id;
  return Boolean(selfId && targetUserIds.includes(selfId));
}

function isBannerSettingEnabled() {
  try {
    return Boolean(game?.settings?.get(MODULE_ID, "showArrivalBanners"));
  } catch {
    return true;
  }
}

async function playLocalSfx(src, volume = 0.5) {
  if (!src) return;
  const helper = globalThis.foundry?.audio?.AudioHelper ?? globalThis.AudioHelper;
  if (typeof helper?.play !== "function") return;
  const vol = Math.min(Math.max(Number(volume ?? 0.5), 0), 1);
  try {
    await helper.play({ src: String(src), volume: vol, autoplay: true, loop: false }, false);
  } catch (err) {
    console.warn(`[${MODULE_ID}] Failed to play SFX "${src}":`, err);
  }
}

function renderLocalBanner({ title, subtitle = "", threat = "", color = "#38bdf8", durationMs = 4200, sfx, sfxVolume = 0.35 } = {}) {
  if (typeof document === "undefined" || !document.body) return;
  if (!isBannerSettingEnabled()) return;

  for (const t of activeBannerTimers) clearTimeout(t);
  activeBannerTimers = [];

  const existing = document.getElementById(BANNER_ELEMENT_ID);
  if (existing) existing.remove();

  const el = document.createElement("div");
  el.id = BANNER_ELEMENT_ID;
  el.className = "mayo-arrival-banner";
  el.style.setProperty("--mayo-banner-accent", color || "#38bdf8");

  const threatHtml = threat
    ? `<div class="mayo-arrival-threat">${escapeHtml(threat)}</div>`
    : "";
  const subtitleHtml = subtitle
    ? `<div class="mayo-arrival-subtitle">${escapeHtml(subtitle)}</div>`
    : "";

  el.innerHTML = `<div class="mayo-arrival-card">${threatHtml}<div class="mayo-arrival-title">${escapeHtml(title)}</div>${subtitleHtml}</div>`;
  document.body.appendChild(el);

  if (sfx) {
    void playLocalSfx(sfx, sfxVolume);
  }

  const showTimer = setTimeout(() => {
    el.classList.add("is-visible");
  }, 30);
  const dur = Math.min(Math.max(Number(durationMs) || 4200, 1200), 15000);
  const fadeTimer = setTimeout(() => {
    el.classList.remove("is-visible");
  }, dur);
  const removeTimer = setTimeout(() => {
    el.remove();
  }, dur + 650);
  activeBannerTimers.push(showTimer, fadeTimer, removeTimer);
}

function renderLocalImagePopout({ src, title, caption, uuid } = {}) {
  if (!src) return;
  const PopoutClass =
    globalThis.foundry?.applications?.apps?.ImagePopout ?? globalThis.ImagePopout;
  if (!PopoutClass) return;
  try {
    const isV2 = Boolean(globalThis.foundry?.applications?.apps?.ImagePopout && PopoutClass === globalThis.foundry.applications.apps.ImagePopout);
    const popout = isV2
      ? new PopoutClass({
          src: String(src),
          ...(uuid ? { uuid: String(uuid) } : {}),
          ...(caption ? { caption: String(caption) } : {}),
          window: { title: String(title || caption || "Image Handout") }
        })
      : new PopoutClass(String(src), {
          title: String(title || caption || "Image Handout"),
          ...(uuid ? { uuid: String(uuid) } : {})
        });
    popout.render(true);
  } catch (err) {
    console.warn(`[${MODULE_ID}] Failed to open ImagePopout for "${src}":`, err);
  }
}

export const broadcastApi = {
  resolveTargetUserIds,
  buildTransmissionHtml,
  normalizeArrivalBanner,

  registerInit() {
    if (!game?.settings?.register) return;
    game.settings.register(MODULE_ID, "showArrivalBanners", {
      name: "FOUNDRY_MAYO_MCP.Settings.ShowArrivalBannersName",
      hint: "FOUNDRY_MAYO_MCP.Settings.ShowArrivalBannersHint",
      scope: "client",
      config: true,
      type: Boolean,
      default: true
    });
  },

  registerReady() {
    if (!game?.socket?.on) return;
    game.socket.on(SOCKET_CHANNEL, (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "broadcast.banner") {
        if (!shouldHandleLocally(msg.targetUserIds)) return;
        renderLocalBanner(msg.payload);
      } else if (msg.type === "broadcast.sfx") {
        if (!shouldHandleLocally(msg.targetUserIds)) return;
        void playLocalSfx(msg.payload?.src, msg.payload?.volume);
      } else if (msg.type === "broadcast.image") {
        if (!shouldHandleLocally(msg.targetUserIds)) return;
        renderLocalImagePopout(msg.payload);
      }
    });
  },

  async showImage({ src, title, caption, uuid, users, includeSelf = true } = {}) {
    if (!src) throw new Error("src is required for broadcast image.");
    const targetUserIds = resolveTargetUserIds(users, game?.users);
    if (Array.isArray(targetUserIds) && targetUserIds.length === 0) {
      throw new Error(`No Foundry users matched targets: ${JSON.stringify(users)}`);
    }

    const payload = {
      src: String(src),
      title: title ? String(title) : undefined,
      caption: caption ? String(caption) : undefined,
      uuid: uuid ? String(uuid) : undefined
    };

    game?.socket?.emit?.(SOCKET_CHANNEL, {
      type: "broadcast.image",
      targetUserIds,
      payload
    });

    if (includeSelf && (!targetUserIds || targetUserIds.includes(game?.user?.id))) {
      renderLocalImagePopout(payload);
    }

    recordSessionEvent("broadcast.image", {
      src: payload.src,
      title: payload.title ?? null,
      targets: targetUserIds ?? "all",
      summary: `Shared image "${payload.title || payload.src}"`
    });

    return {
      ok: true,
      operation: "image",
      src: payload.src,
      title: payload.title ?? null,
      targets: targetUserIds ?? "all"
    };
  },

  async sendTransmission({
    template = "comms-hail",
    title,
    sender,
    subtitle,
    portrait,
    bodyHtml = "",
    users,
    whisperToGM = false,
    sfx,
    sfxVolume = 0.4
  } = {}) {
    const spec = TRANSMISSION_TEMPLATES[template] ?? TRANSMISSION_TEMPLATES["comms-hail"];
    const content = buildTransmissionHtml({ template, title, sender, subtitle, portrait, bodyHtml });

    let whisper;
    let targetUserIds = null;
    if (whisperToGM) {
      whisper = (game?.users?.contents ?? []).filter((u) => u.isGM).map((u) => u.id);
      targetUserIds = whisper;
    } else if (Array.isArray(users) && users.length > 0) {
      const resolved = resolveTargetUserIds(users, game?.users);
      if (Array.isArray(resolved) && resolved.length === 0) {
        throw new Error(`No Foundry users matched targets: ${JSON.stringify(users)}`);
      }
      if (Array.isArray(resolved)) {
        const gmIds = (game?.users?.contents ?? []).filter((u) => u.isGM).map((u) => u.id);
        whisper = Array.from(new Set([...resolved, ...gmIds]));
        targetUserIds = resolved;
      }
    }

    const msgData = {
      content,
      speaker: { alias: String(sender || title || spec.defaultAlias) },
      ...(whisper ? { whisper } : {})
    };

    const created = await ChatMessage.create(msgData);

    if (sfx) {
      await broadcastApi.playSfx({
        path: sfx,
        volume: sfxVolume,
        users: targetUserIds ?? undefined,
        includeSelf: true
      });
    }

    recordSessionEvent("broadcast.transmission", {
      template,
      sender: sender || title || spec.defaultAlias,
      targets: targetUserIds ?? (whisperToGM ? "gm" : "all"),
      summary: `Sent ${template} transmission "${title || sender || spec.defaultAlias}"`
    });

    return {
      ok: true,
      operation: "transmission",
      messageId: created?.id ?? null,
      template,
      targets: targetUserIds ?? (whisperToGM ? "gm" : "all")
    };
  },

  async playSfx({ path, volume = 0.5, users, includeSelf = true } = {}) {
    if (!path) throw new Error("path is required for broadcast sfx.");
    const targetUserIds = resolveTargetUserIds(users, game?.users);
    if (Array.isArray(targetUserIds) && targetUserIds.length === 0) {
      throw new Error(`No Foundry users matched targets: ${JSON.stringify(users)}`);
    }
    const vol = Math.min(Math.max(Number(volume ?? 0.5), 0), 1);

    game?.socket?.emit?.(SOCKET_CHANNEL, {
      type: "broadcast.sfx",
      targetUserIds,
      payload: { src: String(path), volume: vol }
    });

    if (includeSelf && (!targetUserIds || targetUserIds.includes(game?.user?.id))) {
      await playLocalSfx(String(path), vol);
    }

    return {
      ok: true,
      operation: "sfx",
      path: String(path),
      volume: vol,
      targets: targetUserIds ?? "all"
    };
  },

  async showBanner({
    title,
    subtitle = "",
    threat = "",
    color = "#38bdf8",
    durationMs = 4200,
    sfx,
    sfxVolume = 0.35,
    users,
    includeSelf = true
  } = {}) {
    if (!title && !subtitle) throw new Error("title or subtitle is required for broadcast banner.");
    const targetUserIds = resolveTargetUserIds(users, game?.users);
    if (Array.isArray(targetUserIds) && targetUserIds.length === 0) {
      throw new Error(`No Foundry users matched targets: ${JSON.stringify(users)}`);
    }

    const payload = {
      title: String(title || subtitle),
      subtitle: title ? String(subtitle || "") : "",
      threat: String(threat || ""),
      color: String(color || "#38bdf8"),
      durationMs: Math.min(Math.max(Number(durationMs) || 4200, 1200), 15000),
      ...(sfx ? { sfx: String(sfx), sfxVolume: Math.min(Math.max(Number(sfxVolume ?? 0.35), 0), 1) } : {})
    };

    game?.socket?.emit?.(SOCKET_CHANNEL, {
      type: "broadcast.banner",
      targetUserIds,
      payload
    });

    if (includeSelf && (!targetUserIds || targetUserIds.includes(game?.user?.id))) {
      renderLocalBanner(payload);
    }

    recordSessionEvent("broadcast.banner", {
      title: payload.title,
      subtitle: payload.subtitle || null,
      threat: payload.threat || null,
      targets: targetUserIds ?? "all",
      summary: `Displayed arrival banner "${payload.title}"`
    });

    return {
      ok: true,
      operation: "banner",
      ...payload,
      targets: targetUserIds ?? "all"
    };
  },

  emitSceneArrivalBanner(scene, { delayMs = 450 } = {}) {
    const raw = scene?.flags?.[MODULE_ID]?.arrivalBanner;
    const banner = normalizeArrivalBanner(raw, scene?.name ?? "");
    if (!banner) return false;
    const trigger = () => {
      void broadcastApi.showBanner({
        title: banner.title,
        subtitle: banner.subtitle,
        threat: banner.threat,
        color: banner.color,
        durationMs: banner.durationMs,
        sfx: banner.sfx ?? undefined,
        includeSelf: true
      });
    };
    if (delayMs > 0) {
      setTimeout(trigger, delayMs);
    } else {
      trigger();
    }
    return true;
  }
};
