import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { getImageDimensions, guessMimeType } from "../image-utils.js";
import { jsonResult } from "./helpers.js";

export function registerFileTools(server: McpServer, bridge: FoundryBridge, defaultUploadDir: string) {
  server.tool(
    "foundry_browse_files",
    "Browse files and directories in Foundry VTT's Data/ storage on the Raspberry Pi.",
    {
      path: z.string().optional().describe("Relative directory path under Foundry Data/ (e.g., 'assets/foundry-mayo-mcp')"),
      extensions: z.array(z.string()).optional().describe("Optional list of file extensions to filter by (e.g., ['.webp', '.png'])"),
      query: z.string().optional().describe("Optional filename/directory substring filter"),
      limit: z.number().int().min(1).max(1000).optional().describe("Max files to return (default 200)"),
      relative: z.boolean().optional().describe("Return filenames relative to target directory instead of repeating the full path prefix (default true)")
    },
    async ({ limit = 200, relative = true, ...rest }) =>
      jsonResult(await bridge.request("files.browse", { ...rest, limit, relative }))
  );

  server.tool(
    "foundry_create_directory",
    "Create a directory (and any missing parent directories) under Foundry Data/. Must be inside a safe subfolder like 'assets/...'.",
    {
      path: z.string().describe("Relative path to create (e.g., 'assets/foundry-mayo-mcp/maps/station-alpha')")
    },
    async (params) => jsonResult(await bridge.request("files.mkdir", params))
  );

  server.tool(
    "foundry_upload_file",
    "Upload a local file from this PC (map image, token portrait, audio, etc.) directly into Foundry VTT's Data/ directory on the Raspberry Pi via Foundry's native FilePicker.",
    {
      localFilePath: z.string().describe("Absolute path to the file on your local PC"),
      targetDir: z.string().optional().describe(`Destination folder under Foundry Data/ (default: '${defaultUploadDir}/uploads')`),
      filename: z.string().optional().describe("Optional override filename in Foundry (defaults to local basename)")
    },
    async ({ localFilePath, targetDir, filename }) => {
      if (!fs.existsSync(localFilePath)) {
        throw new Error(`Local file not found: "${localFilePath}"`);
      }
      const stat = fs.statSync(localFilePath);
      const maxRawBytes = 45 * 1024 * 1024;
      if (stat.size > maxRawBytes) {
        throw new Error(
          `File "${localFilePath}" is ${(stat.size / (1024 * 1024)).toFixed(1)} MB; maximum raw upload size is 45 MB (base64 overhead must stay under the 64 MB WebSocket limit).`
        );
      }
      const buf = fs.readFileSync(localFilePath);
      const outName = filename || path.basename(localFilePath);
      const mimeType = guessMimeType(outName);
      const dims = getImageDimensions(buf);

      const uploaded = await bridge.request<Record<string, unknown>>("files.upload", {
        base64Data: buf.toString("base64"),
        filename: outName,
        mimeType,
        targetDir: targetDir || `${defaultUploadDir}/uploads`
      });

      return jsonResult({
        ...uploaded,
        dimensions: dims
      });
    }
  );
}
