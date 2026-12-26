import { getFolderPath } from "../utils.mjs";
import { toPlainJson } from "../formatters.mjs";

/**
 * System-agnostic base adapter. Works with any Foundry VTT v14 game system.
 */
export class BaseSystemAdapter {
  get id() {
    return "generic";
  }

  get defaultActorType() {
    const types = Object.keys(CONFIG.Actor?.dataModels ?? game.system?.documentTypes?.Actor ?? {});
    return types.includes("npc") ? "npc" : types[0] ?? "character";
  }

  summarizeActor(actor) {
    return {
      id: actor.id,
      uuid: actor.uuid,
      name: actor.name,
      type: actor.type,
      img: actor.img,
      folder: actor.folder ? getFolderPath(actor.folder) : null,
      folderId: actor.folder?.id ?? null,
      itemCount: actor.items?.size ?? 0,
      hasPlayerOwner: actor.hasPlayerOwner
    };
  }

  detailActor(actor, { view: _view = "full" } = {}) {
    const rawSystem = typeof actor.toObject === "function" ? actor.toObject().system : actor.system;
    return {
      view: "full",
      ...this.summarizeActor(actor),
      system: rawSystem ? toPlainJson(rawSystem) : {},
      items: actor.items.map((item) => ({
        id: item.id,
        name: item.name,
        type: item.type,
        img: item.img
      })),
      effects: actor.effects.map((e) => ({
        id: e.id,
        name: e.name,
        disabled: e.disabled
      }))
    };
  }

  buildActorData(params) {
    const data = {
      name: params.name,
      type: params.type || this.defaultActorType
    };
    if (params.img) data.img = params.img;
    if (params.folderId) data.folder = params.folderId;
    if (params.system && typeof params.system === "object") {
      data.system = foundry.utils.deepClone(params.system);
    }
    if (params.prototypeToken && typeof params.prototypeToken === "object") {
      data.prototypeToken = foundry.utils.deepClone(params.prototypeToken);
    }
    return data;
  }

  buildActorUpdate(params) {
    const update = {};
    if (params.name !== undefined) update.name = params.name;
    if (params.img !== undefined) update.img = params.img;
    if (params.folderId !== undefined) update.folder = params.folderId;
    if (params.system && typeof params.system === "object") {
      update.system = foundry.utils.deepClone(params.system);
    }
    if (params.prototypeToken && typeof params.prototypeToken === "object") {
      update.prototypeToken = foundry.utils.deepClone(params.prototypeToken);
    }
    return update;
  }
}
