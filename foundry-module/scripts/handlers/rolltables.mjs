import { getFolderPath, mcpGeneratedFlags, resolveOrCreateFolder } from "../utils.mjs";

function resolveRollTable(tableIdOrName) {
  if (!tableIdOrName) return null;
  const byId = game.tables.get(tableIdOrName);
  if (byId) return byId;
  const q = String(tableIdOrName).toLowerCase();
  return game.tables.find((t) => t.name.toLowerCase() === q) ?? null;
}

function summarizeTable(t) {
  return {
    id: t.id,
    uuid: t.uuid,
    name: t.name,
    formula: t.formula,
    description: t.description ?? "",
    replacement: Boolean(t.replacement),
    displayRoll: Boolean(t.displayRoll),
    folder: t.folder ? getFolderPath(t.folder) : null,
    resultCount: t.results?.size ?? 0,
    mcpGenerated: Boolean(t.flags?.["foundry-mayo-mcp"]?.generated),
    batch: t.flags?.["foundry-mayo-mcp"]?.batch ?? null
  };
}

function summarizeResult(r) {
  return {
    id: r.id,
    type: r.type,
    name: r.name ?? "",
    description: r.description ?? r.text ?? "",
    documentUuid: r.documentUuid ?? null,
    weight: r.weight,
    range: Array.isArray(r.range) ? r.range : [r.range?.[0], r.range?.[1]],
    img: r.img ?? null,
    drawn: Boolean(r.drawn)
  };
}

export const rolltableHandlers = {
  "rolltables.manage": async ({
    operation,
    tableId,
    name,
    description,
    formula,
    replacement = true,
    displayRoll = true,
    gmOnly = true,
    img,
    folderPath,
    folderColor,
    results,
    displayChat = true,
    whisperToGM = true,
    returnResults = true,
    batch,
    source
  } = {}) => {
    switch (operation) {
      case "list": {
        let tables = game.tables.contents;
        if (folderPath) {
          const q = String(folderPath).toLowerCase();
          tables = tables.filter((t) => getFolderPath(t.folder).toLowerCase().includes(q));
        }
        return {
          count: tables.length,
          tables: tables.map(summarizeTable)
        };
      }

      case "get": {
        const table = resolveRollTable(tableId || name);
        if (!table) throw new Error(`RollTable not found: "${tableId || name}"`);
        return {
          ...summarizeTable(table),
          results: (table.results?.contents ?? []).map(summarizeResult)
        };
      }

      case "createOrUpdate": {
        if (!name && !tableId) {
          throw new Error("name or tableId is required for createOrUpdate.");
        }

        let folderId = null;
        if (folderPath) {
          const folder = await resolveOrCreateFolder(folderPath, "RollTable", {
            color: folderColor,
            createMissing: true,
            batch,
            source
          });
          folderId = folder?.id ?? null;
        }

        const hasResults = Array.isArray(results);
        const rawResults = hasResults ? results : [];
        const isV13Plus = Number(game.version?.split(".")[0]) >= 13;
        let cursor = 1;
        const builtResults = rawResults.map((entry, idx) => {
          const weight = Math.max(1, Number(entry.weight ?? 1));
          let low = cursor;
          let high = cursor + weight - 1;
          if (Array.isArray(entry.range) && entry.range.length === 2) {
            low = Number(entry.range[0]);
            high = Number(entry.range[1]);
          }
          cursor = high + 1;

          const resultImg = entry.img || "icons/svg/d20-grey.svg";
          if (entry.documentUuid) {
            return {
              type: isV13Plus ? (CONST.TABLE_RESULT_TYPES?.DOCUMENT ?? "document") : "document",
              name: entry.name || entry.text || `Entry ${idx + 1}`,
              description: entry.description || "",
              documentUuid: String(entry.documentUuid),
              weight,
              range: [low, high],
              img: resultImg
            };
          }

          const htmlText = String(entry.description ?? entry.text ?? `Entry ${idx + 1}`);
          if (isV13Plus) {
            return {
              type: CONST.TABLE_RESULT_TYPES?.TEXT ?? "text",
              name: entry.name ? String(entry.name) : "",
              description: htmlText,
              weight,
              range: [low, high],
              img: resultImg
            };
          }
          return {
            type: "text",
            text: htmlText,
            weight,
            range: [low, high],
            img: resultImg
          };
        });

        const totalRange = Math.max(1, cursor - 1);
        const computedFormula = formula ? String(formula) : `1d${totalRange}`;

        const existing = resolveRollTable(tableId || name);
        if (existing) {
          const updates = {
            ...(name ? { name: String(name) } : {}),
            ...(description !== undefined ? { description: description ? String(description) : "" } : {}),
            ...(formula ? { formula: String(formula) } : hasResults ? { formula: computedFormula } : {}),
            ...(replacement !== undefined ? { replacement: Boolean(replacement) } : {}),
            ...(displayRoll !== undefined ? { displayRoll: Boolean(displayRoll) } : {}),
            ...(img ? { img } : {}),
            ...(folderPath !== undefined ? { folder: folderId } : {}),
            ownership: { default: gmOnly ? 0 : 2 },
            flags: mcpGeneratedFlags({ batch, source: source ?? "rolltable" })
          };
          await existing.update(updates);
          if (hasResults) {
            const existingResults = Array.isArray(existing.results?.contents)
              ? existing.results.contents
              : Array.isArray(existing.results)
                ? existing.results
                : [];
            const oldIds = existingResults.map((r) => r.id).filter(Boolean);
            if (oldIds.length > 0) {
              await existing.deleteEmbeddedDocuments("TableResult", oldIds);
            }
            if (builtResults.length > 0) {
              await existing.createEmbeddedDocuments("TableResult", builtResults);
            }
          }
          const finalResults = Array.isArray(existing.results?.contents)
            ? existing.results.contents
            : Array.isArray(existing.results)
              ? existing.results
              : [];
          return {
            action: "updated",
            ...summarizeTable(existing),
            ...(returnResults ? { results: finalResults.map(summarizeResult) } : {})
          };
        }

        if (!name) {
          throw new Error(`name is required when creating a new RollTable (tableId "${tableId}" not found).`);
        }

        const created = await RollTable.create({
          name: String(name),
          description: description ? String(description) : "",
          formula: computedFormula,
          replacement: Boolean(replacement),
          displayRoll: Boolean(displayRoll),
          img: img || "icons/svg/d20-grey.svg",
          folder: folderId,
          ownership: { default: gmOnly ? 0 : 2 },
          results: builtResults,
          flags: mcpGeneratedFlags({ batch, source: source ?? "rolltable" })
        });

        return {
          action: "created",
          ...summarizeTable(created),
          ...(returnResults ? { results: (created.results?.contents ?? []).map(summarizeResult) } : {})
        };
      }

      case "roll": {
        const table = resolveRollTable(tableId || name);
        if (!table) throw new Error(`RollTable not found: "${tableId || name}"`);
        const draw = await table.draw({
          displayChat: Boolean(displayChat),
          rollMode: whisperToGM ? "gmroll" : "publicroll"
        });
        return {
          tableId: table.id,
          tableName: table.name,
          formula: draw.roll?.formula ?? table.formula,
          total: draw.roll?.total ?? null,
          results: (draw.results ?? []).map(summarizeResult)
        };
      }

      case "delete": {
        const table = resolveRollTable(tableId || name);
        if (!table) throw new Error(`RollTable not found: "${tableId || name}"`);
        const info = { id: table.id, name: table.name };
        await table.delete();
        return { deleted: true, ...info };
      }

      default:
        throw new Error(`Unsupported rolltables operation: "${operation}"`);
    }
  }
};
