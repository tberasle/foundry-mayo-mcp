/**
 * Lightweight zero-dependency Markdown -> Foundry HTML converter for journals and map notes.
 * If the input already looks like HTML (starts with an HTML tag), it is returned as-is.
 */
export function markdownToFoundryHtml(input: string): string {
  const raw = String(input ?? "");
  // Only unescape literal "\n" / "\r\n" when no real newlines exist (avoids breaking Windows paths like C:\Users\nexus)
  const unescaped = raw.includes("\n") || raw.includes("\r")
    ? raw
    : raw.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n");
  const trimmed = unescaped.trim();
  if (!trimmed) return "";
  if (/^<(p|h[1-6]|div|ul|ol|blockquote|table|section|article)\b/i.test(trimmed)) {
    return trimmed;
  }

  const escapeHtml = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const isSafeHref = (href: string) => {
    const h = href.trim();
    if (!h) return false;
    if (/^(https?:|mailto:|#)/i.test(h)) return true;
    return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(h);
  };

  const inline = (s: string) => {
    const codeSpans: string[] = [];
    let outStr = escapeHtml(s).replace(/`([^`]+)`/g, (_m, code: string) => {
      const idx = codeSpans.push(`<code>${code}</code>`) - 1;
      return `\u0000CODE${idx}\u0000`;
    });
    outStr = outStr
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label: string, url: string) => {
        if (!isSafeHref(url)) return m;
        return `<a href="${url.replace(/"/g, "&quot;")}">${label}</a>`;
      })
      .replace(/\*\*([\s\S]+?)\*\*(?!\*)/g, "<strong>$1</strong>")
      .replace(/\*([^*]+)\*/g, "<em>$1</em>");
    return outStr.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => codeSpans[Number(idx)] ?? "");
  };

  const splitTableRow = (line: string): string[] => {
    let s = line.trim();
    if (s.startsWith("|")) s = s.slice(1);
    if (s.endsWith("|")) s = s.slice(0, -1);
    return s.split("|").map((c) => c.trim());
  };
  const isTableSeparator = (line: string): boolean => {
    if (!line.includes("|")) return false;
    const cells = splitTableRow(line);
    return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
  };

  const lines = trimmed.split(/\r?\n/);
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
      out.push("<table><thead><tr>" + headers.map((h) => `<th>${inline(h)}</th>`).join("") + "</tr></thead><tbody>");
      i += 2;
      while (i < lines.length && lines[i].trim().includes("|")) {
        const cells = splitTableRow(lines[i].trim());
        out.push("<tr>" + cells.map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>");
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
      out.push(`<h${level}>${inline(hMatch[2])}</h${level}>`);
      continue;
    }
    if (line.startsWith("> ")) {
      closeLists();
      out.push(`<blockquote><p>${inline(line.slice(2))}</p></blockquote>`);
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
      out.push(`<li>${inline(ulMatch[1])}</li>`);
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
      out.push(`<li>${inline(olMatch[1])}</li>`);
      continue;
    }

    closeLists();
    out.push(`<p>${inline(line)}</p>`);
  }

  closeLists();
  return out.join("\n");
}
