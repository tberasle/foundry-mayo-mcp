import fs from "node:fs";
import path from "node:path";

export interface ImageDimensions {
  width: number;
  height: number;
  format: string;
}

const MIME_BY_EXT: Record<string, string> = {
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".json": "application/json",
  ".dd2vtt": "application/json",
  ".uvtt": "application/json"
};

export function guessMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

/**
 * Pure-Node zero-dependency image dimension reader for PNG, JPEG, WebP, and GIF.
 */
export function getImageDimensions(buf: Buffer): ImageDimensions | null {
  if (buf.length < 24) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offset 16..23
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
      format: "png"
    };
  }

  // GIF: GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return {
      width: buf.readUInt16LE(6),
      height: buf.readUInt16LE(8),
      format: "gif"
    };
  }

  // WebP: RIFF....WEBP
  if (
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buf.length >= 30) {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { width: w, height: h, format: "webp" };
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      const w = buf.readUInt16LE(26) & 0x3fff;
      const h = buf.readUInt16LE(28) & 0x3fff;
      return { width: w, height: h, format: "webp" };
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >> 14) & 0x3fff) + 1;
      return { width: w, height: h, format: "webp" };
    }
  }

  // JPEG: FF D8
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 1 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      // Skip consecutive 0xFF fill bytes
      while (offset + 1 < buf.length && buf[offset + 1] === 0xff) {
        offset++;
      }
      if (offset + 1 >= buf.length) break;
      const marker = buf[offset + 1];
      // Standalone markers without a length field (0x00 byte-stuffing, 0x01 TEM, 0xD0..0xD9 RST/SOI/EOI)
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        offset += 2;
        if (marker === 0xd9) break; // EOI
        continue;
      }
      // SOF0, SOF1, SOF2, SOF3, SOF5..7, SOF9..11, SOF13..15
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 9 > buf.length) break;
        const height = buf.readUInt16BE(offset + 5);
        const width = buf.readUInt16BE(offset + 7);
        return { width, height, format: "jpeg" };
      }
      if (offset + 4 > buf.length) break;
      const segLen = buf.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      offset += 2 + segLen;
    }
  }

  return null;
}

export interface ParsedDd2vtt {
  imageBase64: string;
  imageMime: string;
  imageExt: string;
  width: number;
  height: number;
  gridSize: number;
  walls: Array<Record<string, unknown>>;
  lights: Array<Record<string, unknown>>;
}

/**
 * Parses a Universal VTT (.dd2vtt / .uvtt) file into an image payload + Foundry Wall & AmbientLight documents.
 */
export function parseDd2vttFile(filePath: string): ParsedDd2vtt {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
  const imageBase64 = String(raw.image ?? "");
  if (!imageBase64) {
    throw new Error(`Invalid .dd2vtt/.uvtt file: missing "image" field.`);
  }

  const imgBuf = Buffer.from(imageBase64, "base64");
  const dims = getImageDimensions(imgBuf);
  const res = (raw.resolution ?? {}) as {
    map_origin?: { x?: number; y?: number };
    map_size?: { x?: number; y?: number };
    pixels_per_grid?: number;
  };

  const ppg = Number(res.pixels_per_grid || 100);
  const originX = Number(res.map_origin?.x ?? 0);
  const originY = Number(res.map_origin?.y ?? 0);
  const width = dims?.width ?? Math.round(Number(res.map_size?.x ?? 20) * ppg);
  const height = dims?.height ?? Math.round(Number(res.map_size?.y ?? 20) * ppg);

  const walls: Array<Record<string, unknown>> = [];

  // Standard opaque walls (line_of_sight)
  const losList = (raw.line_of_sight ?? []) as Array<Array<{ x: number; y: number }>>;
  for (const chain of losList) {
    for (let i = 0; i < chain.length - 1; i++) {
      const p1 = chain[i];
      const p2 = chain[i + 1];
      walls.push({
        relativeToImage: true,
        c: [
          Math.round((p1.x - originX) * ppg),
          Math.round((p1.y - originY) * ppg),
          Math.round((p2.x - originX) * ppg),
          Math.round((p2.y - originY) * ppg)
        ],
        move: 20,
        sight: 20,
        light: 20,
        sound: 20,
        door: 0,
        ds: 0
      });
    }
  }

  // Portals (doors / windows)
  const portals = (raw.portals ?? []) as Array<{
    bounds?: Array<{ x: number; y: number }>;
    closed?: boolean;
  }>;
  for (const portal of portals) {
    if (!portal.bounds || portal.bounds.length < 2) continue;
    const [p1, p2] = portal.bounds;
    walls.push({
      relativeToImage: true,
      c: [
        Math.round((p1.x - originX) * ppg),
        Math.round((p1.y - originY) * ppg),
        Math.round((p2.x - originX) * ppg),
        Math.round((p2.y - originY) * ppg)
      ],
      move: 20,
      sight: 20,
      light: 20,
      sound: 20,
      door: 1,
      ds: portal.closed === false ? 1 : 0
    });
  }

  // Lights
  const lights: Array<Record<string, unknown>> = [];
  const rawLights = (raw.lights ?? []) as Array<{
    position?: { x: number; y: number };
    range?: number;
    intensity?: number;
    color?: string;
    shadows?: boolean;
  }>;
  for (const l of rawLights) {
    if (!l.position) continue;
    const rangeFt = Number(l.range ?? 4) * 5;
    let colorHex: string | null = null;
    if (typeof l.color === "string" && l.color.length >= 6) {
      // dd2vtt colors are often ARGB hex like "ffffeeaa"
      const clean = l.color.replace(/^#/, "");
      colorHex = `#${clean.length === 8 ? clean.slice(2) : clean.slice(0, 6)}`;
    }
    lights.push({
      relativeToImage: true,
      x: Math.round((l.position.x - originX) * ppg),
      y: Math.round((l.position.y - originY) * ppg),
      config: {
        dim: rangeFt,
        bright: Math.round(rangeFt * 0.5),
        color: colorHex,
        alpha: Math.min(1, Math.max(0.1, Number(l.intensity ?? 0.5) * 0.5))
      }
    });
  }

  const format = dims?.format ?? "png";
  const imageExt = format === "jpeg" ? ".jpg" : `.${format}`;
  const imageMime = guessMimeType(`map${imageExt}`);

  return {
    imageBase64,
    imageMime,
    imageExt,
    width,
    height,
    gridSize: ppg,
    walls,
    lights
  };
}
