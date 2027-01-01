import { getFolderPath, mcpGeneratedFlags, resolveOrCreateFolder, resolveScene } from "../utils.mjs";

function resolvePlaylist(playlistIdOrName) {
  if (!playlistIdOrName) return null;
  const byId = game.playlists.get(playlistIdOrName);
  if (byId) return byId;
  const q = String(playlistIdOrName).toLowerCase();
  return game.playlists.find((p) => p.name.toLowerCase() === q) ?? null;
}

function summarizePlaylist(p, { includeSounds = true } = {}) {
  const soundDocs = p.sounds?.contents ?? [];
  const playingSound = soundDocs.find((s) => s.playing)?.name ?? null;
  const out = {
    id: p.id,
    uuid: p.uuid,
    name: p.name,
    playing: Boolean(p.playing),
    mode: p.mode,
    fade: p.fade ?? 1500,
    folder: p.folder ? getFolderPath(p.folder) : null,
    mcpGenerated: Boolean(p.flags?.["foundry-mayo-mcp"]?.generated),
    batch: p.flags?.["foundry-mayo-mcp"]?.batch ?? null,
    soundCount: soundDocs.length,
    ...(playingSound ? { playingSound } : {})
  };
  if (includeSounds) {
    out.sounds = soundDocs.map((s) => ({
      id: s.id,
      uuid: s.uuid,
      name: s.name,
      path: s.path,
      volume: s.volume,
      repeat: Boolean(s.repeat),
      playing: Boolean(s.playing),
      fade: s.fade ?? null
    }));
  }
  return out;
}

export const playlistHandlers = {
  "playlists.manage": async ({
    operation,
    playlistId,
    name,
    folderPath,
    folderColor,
    description,
    mode,
    fade,
    sounds,
    sceneId,
    soundId,
    soundName,
    includeSounds = true,
    batch,
    source
  } = {}) => {
    switch (operation) {
      case "list": {
        let lists = game.playlists.contents;
        if (folderPath) {
          const q = String(folderPath).toLowerCase();
          lists = lists.filter((p) => getFolderPath(p.folder).toLowerCase().includes(q));
        }
        return {
          count: lists.length,
          playlists: lists.map((p) => summarizePlaylist(p, { includeSounds }))
        };
      }

      case "get": {
        const pl = resolvePlaylist(playlistId || name);
        if (!pl) throw new Error(`Playlist not found: "${playlistId || name}"`);
        return summarizePlaylist(pl, { includeSounds: true });
      }

      case "createOrUpdate": {
        if (!name && !playlistId) {
          throw new Error("name or playlistId is required for createOrUpdate.");
        }

        let folderId = null;
        if (folderPath) {
          const folder = await resolveOrCreateFolder(folderPath, "Playlist", {
            color: folderColor,
            createMissing: true,
            batch,
            source
          });
          folderId = folder?.id ?? null;
        }

        let playlist = resolvePlaylist(playlistId || name);
        let action = "updated";

        if (!playlist) {
          if (!name) {
            throw new Error(`name is required when creating a new Playlist (playlistId "${playlistId}" not found).`);
          }
          const created = await Playlist.create({
            name: String(name),
            description: description ? String(description) : "",
            folder: folderId,
            mode: mode !== undefined ? Number(mode) : (CONST.PLAYLIST_MODES?.SEQUENTIAL ?? 0),
            fade: Number(fade ?? 1500),
            flags: mcpGeneratedFlags({ batch, source: source ?? "playlist" })
          });
          playlist = created;
          action = "created";
        } else {
          const updates = {};
          if (name && playlist.name !== name) updates.name = String(name);
          if (description !== undefined) updates.description = String(description);
          if (folderId !== null) updates.folder = folderId;
          if (mode !== undefined) updates.mode = Number(mode);
          if (fade !== undefined) updates.fade = Number(fade);
          if (Object.keys(updates).length > 0) {
            await playlist.update(updates);
          }
        }

        if (Array.isArray(sounds) && sounds.length > 0) {
          const toCreate = [];
          for (const spec of sounds) {
            if (!spec?.path) {
              throw new Error("Each playlist sound requires a 'path' to an audio file in Foundry Data/.");
            }
            const trackName =
              spec.name ||
              String(spec.path)
                .split("/")
                .pop()
                ?.replace(/\.[^.]+$/, "")
                .replace(/[_-]+/g, " ") ||
              "Music Track";
            const vol = Math.min(Math.max(Number(spec.volume ?? 0.15), 0), 1);
            const existing = playlist.sounds.find(
              (s) => s.name.toLowerCase() === trackName.toLowerCase() || s.path === spec.path
            );
            if (existing) {
              await existing.update({
                name: trackName,
                path: String(spec.path),
                volume: vol,
                repeat: spec.repeat !== undefined ? Boolean(spec.repeat) : true,
                fade: spec.fade !== undefined ? Number(spec.fade) : Number(fade ?? 1500),
                ...(spec.description !== undefined ? { description: String(spec.description) } : {})
              });
            } else {
              toCreate.push({
                name: trackName,
                path: String(spec.path),
                volume: vol,
                repeat: spec.repeat !== undefined ? Boolean(spec.repeat) : true,
                fade: spec.fade !== undefined ? Number(spec.fade) : Number(fade ?? 1500),
                description: spec.description ? String(spec.description) : ""
              });
            }
          }
          if (toCreate.length > 0) {
            await playlist.createEmbeddedDocuments("PlaylistSound", toCreate);
          }
        }

        return { action, playlist: summarizePlaylist(playlist) };
      }

      case "assignToScene": {
        const scene = resolveScene(sceneId);
        if (!playlistId && !name) {
          await scene.update({ playlist: null, playlistSound: null });
          return {
            sceneId: scene.id,
            sceneName: scene.name,
            playlist: null,
            playlistSound: null
          };
        }

        const playlist = resolvePlaylist(playlistId || name);
        if (!playlist) throw new Error(`Playlist not found: "${playlistId || name}"`);

        let targetSound = null;
        if (soundId) {
          targetSound = playlist.sounds.get(soundId) ?? null;
          if (!targetSound) throw new Error(`Sound ID "${soundId}" not found in playlist "${playlist.name}"`);
        } else if (soundName) {
          const q = String(soundName).toLowerCase();
          targetSound =
            playlist.sounds.find((s) => s.name.toLowerCase() === q) ??
            playlist.sounds.find((s) => s.name.toLowerCase().includes(q)) ??
            null;
          if (!targetSound) throw new Error(`Sound "${soundName}" not found in playlist "${playlist.name}"`);
        }

        await scene.update({
          playlist: playlist.id,
          playlistSound: targetSound?.id ?? null
        });

        return {
          sceneId: scene.id,
          sceneName: scene.name,
          playlistId: playlist.id,
          playlistName: playlist.name,
          playlistSoundId: targetSound?.id ?? null,
          playlistSoundName: targetSound?.name ?? null
        };
      }

      case "play": {
        const playlist = resolvePlaylist(playlistId || name);
        if (!playlist) throw new Error(`Playlist not found: "${playlistId || name}"`);
        if (soundId || soundName) {
          const q = String(soundName ?? "").toLowerCase();
          const snd = soundId
            ? playlist.sounds.get(soundId)
            : playlist.sounds.find((s) => s.name.toLowerCase() === q || s.name.toLowerCase().includes(q));
          if (!snd) throw new Error(`Sound not found in playlist "${playlist.name}"`);
          await playlist.playSound(snd);
        } else {
          await playlist.playAll();
        }
        return { playing: true, playlist: summarizePlaylist(playlist) };
      }

      case "stop": {
        if (!playlistId && !name) {
          const stopped = [];
          for (const p of game.playlists.contents) {
            if (p.playing) {
              await p.stopAll();
              stopped.push(p.name);
            }
          }
          return { stoppedAll: true, stopped };
        }
        const playlist = resolvePlaylist(playlistId || name);
        if (!playlist) throw new Error(`Playlist not found: "${playlistId || name}"`);
        await playlist.stopAll();
        return { playing: false, playlist: summarizePlaylist(playlist) };
      }

      case "delete": {
        const playlist = resolvePlaylist(playlistId || name);
        if (!playlist) throw new Error(`Playlist not found: "${playlistId || name}"`);
        const info = { id: playlist.id, name: playlist.name };
        await playlist.delete();
        return { deleted: true, ...info };
      }

      default:
        throw new Error(`Unsupported playlists operation: "${operation}"`);
    }
  }
};
