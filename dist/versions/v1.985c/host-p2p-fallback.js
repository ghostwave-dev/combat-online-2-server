(function () {
  if (typeof window.__co2OnCreateRoomTimeout === "function") return;

  let lastHandledAt = 0;

  function buildRoomStub(sfs, mapPayload) {
    const code = (mapPayload && mapPayload.code) || String(Math.floor(10000000 + Math.random() * 89999999));
    const mode = (mapPayload && mapPayload.mode) || (sfs && sfs.GameMode) || "DEATHMATCH";
    const mapId = (mapPayload && mapPayload.id) || (sfs && sfs.Id) || "0";
    const author = (mapPayload && mapPayload.author) || (sfs && sfs.Author) || "Host";
    const roomName = `P2P_${mapId}|${author}|${mode}|0|0|${mapId}|${code}`;
    const selfUser = {
      id: (sfs && sfs.sfs && sfs.sfs.mySelf && sfs.sfs.mySelf.id) || 1,
      name: (sfs && sfs.Account && sfs.Account.username) || "Host",
      isItMe: true,
      containsVariable: () => false,
      getVariable: () => null
    };

    return {
      id: Number(code) || 999999,
      name: roomName,
      _name: roomName,
      isGame: true,
      isPasswordProtected: false,
      userCount: 1,
      maxUsers: Number((mapPayload && mapPayload.settings && mapPayload.settings.MaxPlayers && String(mapPayload.settings.MaxPlayers).replace(/\D+/g, "")) || 8),
      getUserList: () => [selfUser],
      getVariable: () => null,
      containsVariable: () => false
    };
  }

  function ensureHostUrl() {
    try {
      const u = new URL(location.href);
      u.searchParams.delete("room");
      u.searchParams.delete("id");
      u.searchParams.delete("code");
      u.searchParams.set("role", "host");
      u.hash = "";
      history.replaceState(null, "", u.pathname + (u.search ? u.search : ""));
    } catch (_) {}
  }

  window.co2StartHostP2P = function (mapPayload, sfs) {
    const now = Date.now();
    if (now - lastHandledAt < 1500) return;
    lastHandledAt = now;

    ensureHostUrl();

    const menu = sfs && sfs.Menu && sfs.Menu.script && sfs.Menu.script.mainMenu;
    const popup = sfs && sfs.Menu && sfs.Menu.script && sfs.Menu.script.popup;

    if (mapPayload && mapPayload.id && typeof window.registerP2PMap === "function") {
      try { window.registerP2PMap(mapPayload); } catch (_) {}
    }

    if (sfs && sfs.sfs) {
      window.__co2OfflineHostRoom = true;
      if (!sfs.sfs.lastJoinedRoom) {
        sfs.sfs.lastJoinedRoom = buildRoomStub(sfs, mapPayload);
      }
    }

    if (menu && typeof menu.CloseStatus === "function") {
      try { menu.CloseStatus(); } catch (_) {}
    }

    let enteredLocalGame = false;
    if (sfs && typeof sfs.OpenGame === "function" && sfs.MainMenuRoot && sfs.GameRoot) {
      try {
        sfs.CurrentGameMode = (mapPayload && mapPayload.mode) || sfs.GameMode || "DEATHMATCH";
        sfs.MapId = (mapPayload && mapPayload.id) || sfs.Id || "";
        sfs.MapName = (mapPayload && mapPayload.settings && mapPayload.settings.MapName) || ("Map " + sfs.MapId);
        sfs.OpenGame();
        enteredLocalGame = true;
      } catch (err) {
        console.warn("[CO2][P2P fallback] OpenGame stub failed, staying on menu popup:", err);
      }
    }

    if (!enteredLocalGame && popup && typeof popup.OpenPopup === "function") {
      const label = mapPayload && mapPayload.code ? " (CODE: " + mapPayload.code + ")" : "";
      popup.OpenPopup(
        "HOST MODE",
        "SFS2X CREATE-ROOM TIMED OUT" + label + ". MAP REGISTERED FOR P2P HOST; RETRY OR RETURN TO LOBBY."
      );
    }
  };

  window.__co2OnCreateRoomTimeout = function (sfs) {
    try {
      const menu = sfs && sfs.Menu && sfs.Menu.script && sfs.Menu.script.mainMenu;
      const mapPayload = sfs ? {
        id: String(sfs.Id || ""),
        mode: sfs.GameMode || "",
        author: sfs.Author || "",
        settings: sfs.MapSettings || null,
        objects: sfs.MapObjects || null,
        code: (menu && menu.CurrentCode) || ""
      } : null;

      window.co2StartHostP2P(mapPayload, sfs);
    } catch (err) {
      console.warn("[CO2][P2P fallback] error:", err);
    }
  };
})();
