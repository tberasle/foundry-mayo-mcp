import { broadcastApi } from "../broadcast-engine.mjs";

export const broadcastHandlers = {
  "broadcast.execute": async ({ operation, ...rest } = {}) => {
    switch (operation) {
      case "image":
        return await broadcastApi.showImage(rest);
      case "transmission":
        return await broadcastApi.sendTransmission(rest);
      case "sfx":
        return await broadcastApi.playSfx(rest);
      case "banner":
        return await broadcastApi.showBanner(rest);
      default:
        throw new Error(`Unsupported broadcast operation: "${operation}". Valid: image, transmission, sfx, banner.`);
    }
  }
};
