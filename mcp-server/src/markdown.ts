/**
 * Lightweight zero-dependency Markdown -> Foundry HTML converter for journals, map notes,
 * and diegetic transmissions.
 *
 * Supports:
 * - Standard Markdown (headings, paragraphs, bold/italic/code, links, lists, blockquotes, pipe tables, hr)
 * - Foundry v14 native GM-revealable secret blocks: `:::secret [Optional Header] ... :::`
 * - Diegetic sci-fi callout containers: `:::readaloud`, `:::datapad`, `:::comms`, `:::save`
 * - Foundry dnd5e 6.x / Dark Matter 5e inline enrichers (`[[/check ...]]`, `[[/save ...]]`,
 *   `[[/damage ...]]`, `[[/award ...]]`) preserved untouched with automatic skill alias normalization.
 *
 * If the input already looks like HTML (starts with an HTML tag), it is returned as-is.
 */

export const CANONICAL_DND5E_SKILLS = new Set([
  "acr",
  "ani",
  "arc",
  "ath",
  "dat",
  "dec",
  "his",
  "ins",
  "itm",
  "inv",
  "med",
  "nat",
  "prc",
  "prf",
  "per",
  "pil",
  "rel",
  "slt",
  "ste",
  "sur",
  "tec"
]);

export const DND5E_SKILL_ALIASES: Record<string, string> = {
  acrobatics: "acr",
  animalhandling: "ani",
  arcana: "arc",
  athletics: "ath",
  data: "dat",
  deception: "dec",
  history: "his",
  insight: "ins",
  intimidation: "itm",
  investigation: "inv",
  medicine: "med",
  nature: "nat",
  perception: "prc",
  performance: "prf",
  persuasion: "per",
  pilot: "pil",
  piloting: "pil",
  religion: "rel",
  sleightofhand: "slt",
  stealth: "ste",
  survival: "sur",
  tech: "tec",
  technology: "tec"
};

export const VALID_FENCE_KINDS = new Set(["secret", "readaloud", "datapad", "comms", "save"]);

interface CalloutStyleSpec {
  defaultTitle: string;
  border: string;
  bg: string;
  titleColor: string;
  mono?: boolean;
}

const CALLOUT_SPECS: Record<string, CalloutStyleSpec> = {
  readaloud: {
    defaultTitle: "",
    border: "#38bdf8",
    bg: "rgba(56, 189, 248, 0.08)",
    titleColor: "#7dd3fc"
  },
  datapad: {
    defaultTitle: "DATAPAD LOG",
    border: "#22d3ee",
    bg: "rgba(8, 47, 73, 0.35)",
    titleColor: "#67e8f9",
    mono: true
  },
  comms: {
    defaultTitle: "INCOMING TRANSMISSION",
    border: "#f59e0b",
    bg: "rgba(120, 53, 15, 0.25)",
    titleColor: "#fcd34d",
    mono: true
  },
  save: {
    defaultTitle: "GM CUE (SAVE)",
    border: "#a855f7",
    bg: "rgba(88, 28, 135, 0.20)",
    titleColor: "#d8b4fe"
  }
};

function fnv1aHex(str: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function isSafeHref(href: string): boolean {
  const h = href.trim();
  if (!h) return false;
  if (/^(https?:|mailto:|#)/i.test(h)) return true;
  return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(h);
}

/**
 * Normalize a Dark Matter 5e / D&D 5e skill token to its 3-letter canonical code (or null if unrecognized).
 */
export function normalizeDnd5eSkill(raw: string): string | null {
  const cleaned = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z]/g, "");
  if (!cleaned) return null;
  if (CANONICAL_DND5E_SKILLS.has(cleaned)) return cleaned;
  if (Object.prototype.hasOwnProperty.call(DND5E_SKILL_ALIASES, cleaned)) {
    return DND5E_SKILL_ALIASES[cleaned];
  }
  return null;
}

/**
 * Normalizes `skill=<alias>` inside `[[/check ...]]` enrichers (e.g., `skill=tech` -> `skill=tec`).
 */
function normalizeEnricherTag(rawTag: string): string {
  if (!/^\[\[\s*\/check\b/i.test(rawTag)) return rawTag;
  return rawTag.replace(/\bskill=([a-zA-Z_-]+)/gi, (full, rawSkill: string) => {
    const norm = normalizeDnd5eSkill(rawSkill);
    return norm ? `skill=${norm}` : full;
  });
}

function renderInline(s: string): string {
  const protectedSpans: string[] = [];
  const stash = (rendered: string): string => {
    const idx = protectedSpans.push(rendered) - 1;
    return `\u0000SPAN${idx}\u0000`;
  };

  // Preserve inline code and Foundry [[/...]] enrichers before applying bold/italic/link rules
  let outStr = escapeHtml(s).replace(/`([^`]+)`/g, (_m, code: string) => stash(`<code>${code}</code>`));
  outStr = outStr.replace(/\[\[\s*\/[^\]]+\]\]/g, (tag: string) => stash(normalizeEnricherTag(tag)));

  outStr = outStr
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label: string, url: string) => {
      if (!isSafeHref(url)) return m;
      return `<a href="${url.replace(/"/g, "&quot;")}">${label}</a>`;
    })
    .replace(/\*\*([\s\S]+?)\*\*(?!\*)/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>");

  return outStr.replace(/\u0000SPAN(\d+)\u0000/g, (_m, idx: string) => protectedSpans[Number(idx)] ?? "");
}

function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  if (!line.includes("|")) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function renderLines(lines: string[], secretCounter: { count: number }): string[] {
  const out: string[] = [];
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) {
      out.push("</ul>");
      inUl = false;
    }
    if (inOl) {
      out.push("</ol>");
      inOl = false;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      closeLists();
      continue;
    }

    // Fenced Foundry blocks: :::secret [title], :::readaloud, :::datapad, :::comms, :::save
    const fenceOpen = /^:::([a-zA-Z]+)(?:\s+(.*))?$/.exec(line);
    if (fenceOpen) {
      const kind = fenceOpen[1].toLowerCase();
      if (VALID_FENCE_KINDS.has(kind)) {
        closeLists();
        const title = (fenceOpen[2] ?? "").trim();
        const innerLines: string[] = [];
        let j = i + 1;
        while (j < lines.length && lines[j].trim() !== ":::") {
          innerLines.push(lines[j]);
          j++;
        }
        const innerHtml = renderLines(innerLines, secretCounter).join("\n");
        if (kind === "secret") {
          const idx = secretCounter.count++;
          const id = `secret-${fnv1aHex(`${idx}:${title}:${innerLines.join("\n")}`)}`;
          const headerHtml = title ? `<p><strong>${renderInline(title)}</strong></p>\n` : "";
          out.push(`<section class="secret" id="${id}">\n${headerHtml}${innerHtml}\n</section>`);
        } else {
          const spec = CALLOUT_SPECS[kind];
          const displayTitle = title || spec.defaultTitle;
          const fontStyle = spec.mono ? "font-family:var(--font-mono, ui-monospace, monospace);" : "";
          const headerHtml = displayTitle
            ? `<div class="mayo-callout-title" style="font-weight:700;font-size:0.85em;letter-spacing:0.06em;text-transform:uppercase;color:${spec.titleColor};margin-bottom:4px;${fontStyle}">${renderInline(displayTitle)}</div>\n`
            : "";
          out.push(
            `<div class="mayo-callout mayo-callout-${kind}" style="border-left:3px solid ${spec.border};background:${spec.bg};padding:8px 12px;margin:8px 0;border-radius:4px;">\n${headerHtml}${innerHtml}\n</div>`
          );
        }
        i = j; // skip closing ":::" (or end of input)
        continue;
      }
    }

    if (/^([-*_])(?:\s*\1){2,}$/.test(line)) {
      closeLists();
      out.push("<hr>");
      continue;
    }

    // Pipe tables: header row + separator row + body rows
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1].trim())
    ) {
      closeLists();
      const headers = splitTableRow(line);
      out.push(
        "<table><thead><tr>" +
          headers.map((h) => `<th>${renderInline(h)}</th>`).join("") +
          "</tr></thead><tbody>"
      );
      i += 2;
      while (i < lines.length && lines[i].trim().includes("|")) {
        const cells = splitTableRow(lines[i].trim());
        out.push("<tr>" + cells.map((c) => `<td>${renderInline(c)}</td>`).join("") + "</tr>");
        i++;
      }
      out.push("</tbody></table>");
      i--; // outer loop will increment
      continue;
    }

    const hMatch = /^(#{1,6})\s+(.+)$/.exec(line);
    if (hMatch) {
      closeLists();
      const level = hMatch[1].length;
      out.push(`<h${level}>${renderInline(hMatch[2])}</h${level}>`);
      continue;
    }

    if (line.startsWith("> ")) {
      closeLists();
      out.push(`<blockquote><p>${renderInline(line.slice(2))}</p></blockquote>`);
      continue;
    }

    const ulMatch = /^[-*]\s+(.+)$/.exec(line);
    if (ulMatch) {
      if (inOl) {
        out.push("</ol>");
        inOl = false;
      }
      if (!inUl) {
        out.push("<ul>");
        inUl = true;
      }
      out.push(`<li>${renderInline(ulMatch[1])}</li>`);
      continue;
    }

    const olMatch = /^\d+\.\s+(.+)$/.exec(line);
    if (olMatch) {
      if (inUl) {
        out.push("</ul>");
        inUl = false;
      }
      if (!inOl) {
        out.push("<ol>");
        inOl = true;
      }
      out.push(`<li>${renderInline(olMatch[1])}</li>`);
      continue;
    }

    closeLists();
    out.push(`<p>${renderInline(line)}</p>`);
  }

  closeLists();
  return out;
}

export function markdownToFoundryHtml(input: string): string {
  const raw = String(input ?? "");
  // Only unescape literal "\n" / "\r\n" when no real newlines exist (avoids breaking Windows paths like C:\Users\nexus)
  const unescaped =
    raw.includes("\n") || raw.includes("\r")
      ? raw
      : raw.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n");
  const trimmed = unescaped.trim();
  if (!trimmed) return "";
  if (/^<(p|h[1-6]|div|ul|ol|blockquote|table|section|article)\b/i.test(trimmed)) {
    return trimmed;
  }

  const lines = trimmed.split(/\r?\n/);
  return renderLines(lines, { count: 0 }).join("\n");
}

/**
 * Lints Markdown text for unclosed/unknown `:::` fence blocks and invalid `[[/check skill=...]]` codes.
 * Used by the Content Factory validator (`schema.mjs`).
 */
export function lintFoundryMarkdown(input: string): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (typeof input !== "string" || !input.trim()) {
    return { errors, warnings };
  }

  const lines = input.split(/\r?\n/);
  let openFence: { kind: string; line: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === ":::") {
      if (!openFence) {
        errors.push(`stray closing ":::" fence on line ${i + 1} with no matching opening fence.`);
      } else {
        openFence = null;
      }
      continue;
    }
    const openMatch = /^:::([a-zA-Z]+)(?:\s+.*)?$/.exec(trimmed);
    if (openMatch) {
      const kind = openMatch[1].toLowerCase();
      if (!VALID_FENCE_KINDS.has(kind)) {
        warnings.push(
          `unknown fence block ":::${kind}" on line ${i + 1} (valid: ${Array.from(VALID_FENCE_KINDS).join(", ")}).`
        );
      } else if (openFence) {
        errors.push(
          `nested fence ":::${kind}" on line ${i + 1} while ":::${openFence.kind}" (line ${openFence.line}) is still open.`
        );
      } else {
        openFence = { kind, line: i + 1 };
      }
    }
  }

  if (openFence) {
    errors.push(`unclosed ":::${openFence.kind}" fence opened on line ${openFence.line} (missing closing ":::").`);
  }

  // Validate [[/check ...]] skill identifiers (skipping inline backtick code spans)
  const withoutCode = input.replace(/`[^`]+`/g, "");
  const checkRe = /\[\[\s*\/check\b([^\]]*)\]\]/gi;
  let m: RegExpExecArray | null;
  while ((m = checkRe.exec(withoutCode)) !== null) {
    const body = m[1] ?? "";
    const skillMatch = /\bskill=([a-zA-Z_-]+)/i.exec(body);
    if (skillMatch) {
      const rawSkill = skillMatch[1];
      if (!normalizeDnd5eSkill(rawSkill)) {
        warnings.push(
          `unrecognized dnd5e/Dark Matter skill "${rawSkill}" in "${m[0]}" (expected one of: ${Array.from(CANONICAL_DND5E_SKILLS).join(", ")}).`
        );
      }
    }
  }

  return { errors, warnings };
}
