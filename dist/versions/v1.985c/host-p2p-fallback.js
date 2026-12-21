(function () {
  if (typeof window.__co2OnCreateRoomTimeout === "function") return;

  window.__co2OnCreateRoomTimeout = function (sfs) {
    try {
      const menu = sfs && sfs.Menu && sfs.Menu.script && sfs.Menu.script.mainMenu;
      const popup = sfs && sfs.Menu && sfs.Menu.script && sfs.Menu.script.popup;
      const mapPayload = sfs ? {
        id: String(sfs.Id || ""),
        mode: sfs.GameMode || "",
        author: sfs.Author || "",
        settings: sfs.MapSettings || null,
        objects: sfs.MapObjects || null,
        code: (menu && menu.CurrentCode) || ""
      } : null;

      if (mapPayload && mapPayload.id && typeof window.registerP2PMap === "function") {
        window.registerP2PMap(mapPayload);
      }

      if (menu && typeof menu.CloseStatus === "function") {
        menu.CloseStatus();
      }

      if (typeof window.co2StartHostP2P === "function") {
        window.co2StartHostP2P(mapPayload, sfs);
        return;
      }

      if (popup && typeof popup.OpenPopup === "function") {
        const label = mapPayload && mapPayload.code ? " (CODE: " + mapPayload.code + ")" : "";
        popup.OpenPopup(
          "HOST MODE",
          "SFS2X CREATE-ROOM TIMED OUT" + label + ". MAP REGISTERED FOR P2P HOST; RETRY OR RETURN TO LOBBY."
        );
      }
    } catch (err) {
      console.warn("[CO2][P2P fallback] error:", err);
    }
  };
})();
