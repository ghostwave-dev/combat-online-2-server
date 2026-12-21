(function () {
  if (typeof window.__co2OnCreateRoomTimeout === "function") return;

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
    try {
      window.__co2KeepHostRole = true;
      sessionStorage.setItem("co2_skip_autoroom_v1", "1");
    } catch (_) {}
    ensureHostUrl();

    const menu = sfs && sfs.Menu && sfs.Menu.script && sfs.Menu.script.mainMenu;
    const popup = sfs && sfs.Menu && sfs.Menu.script && sfs.Menu.script.popup;

    if (mapPayload && mapPayload.id && typeof window.registerP2PMap === "function") {
      try { window.registerP2PMap(mapPayload); } catch (_) {}
    }

    if (menu && typeof menu.CloseStatus === "function") {
      try { menu.CloseStatus(); } catch (_) {}
    }

    if (popup && typeof popup.OpenPopup === "function") {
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
