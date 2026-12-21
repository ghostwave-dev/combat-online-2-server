(function () {
  if (typeof window.__co2OnCreateRoomTimeout === "function") return;

  async function ensureMpTicket(base) {
    if (window.__co2MpTicket) return window.__co2MpTicket;
    try {
      const raw = localStorage.getItem("co2_auth_session_v1");
      const parsed = raw ? JSON.parse(raw) : null;
      const token = parsed && (parsed.token || parsed.sessionToken || "");
      if (!token) return "";
      const resp = await fetch(new URL("/api/auth/mp-ticket", base), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, scope: "mp" })
      });
      const data = await resp.json().catch(() => null);
      if (data && data.ok && data.ticket) {
        window.__co2MpTicket = data.ticket;
        return data.ticket;
      }
    } catch (_) {}
    return "";
  }

  async function registerHostMap(base, ticket, mapPayload) {
    if (!mapPayload || !mapPayload.id || !mapPayload.settings || !Array.isArray(mapPayload.objects)) return;
    await fetch(new URL("/api/maps/host", base), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticket, map: mapPayload })
    }).catch(() => {});
  }

  function openPopup(sfs, message) {
    const menu = sfs && sfs.Menu && sfs.Menu.script && sfs.Menu.script.mainMenu;
    const popup = sfs && sfs.Menu && sfs.Menu.script && sfs.Menu.script.popup;
    if (menu && typeof menu.CloseStatus === "function") {
      try { menu.CloseStatus(); } catch (_) {}
    }
    if (popup && typeof popup.OpenPopup === "function") {
      try { popup.OpenPopup("HOST MODE", message); } catch (_) {}
    }
  }

  window.__co2OnCreateRoomTimeout = function (sfs) {
    (async () => {
      try {
        const base = window.COMMUNITY_ORIGIN || location.origin;
        const menu = sfs && sfs.Menu && sfs.Menu.script && sfs.Menu.script.mainMenu;
        const mapPayload = sfs ? {
          id: String(sfs.Id || ""),
          name: (sfs.MapSettings && sfs.MapSettings.MapName) || String(sfs.Id || ""),
          mode: sfs.GameMode || "DEATHMATCH",
          author: sfs.Author || "",
          settings: sfs.MapSettings || null,
          objects: Array.isArray(sfs.MapObjects) ? sfs.MapObjects : null,
          code: (menu && menu.CurrentCode) || ""
        } : null;

        if (mapPayload && mapPayload.id && typeof window.registerP2PMap === "function") {
          try { window.registerP2PMap(mapPayload); } catch (_) {}
        }

        const ticket = await ensureMpTicket(base);
        if (!ticket) {
          openPopup(sfs, "LOGIN REQUIRED TO CREATE AN ARENA ROOM ON /PLAY.");
          try { sfs && typeof sfs.Disconnect === "function" && sfs.Disconnect(false); } catch (_) {}
          return;
        }

        await registerHostMap(base, ticket, mapPayload);

        const conn = window._communityConnection;
        if (!conn || typeof conn.send !== "function") {
          openPopup(sfs, "ARENA CONNECTION UNAVAILABLE; RETRY HOSTING.");
          return;
        }
        if (conn.closed) {
          conn.closed = false;
          if (typeof conn.connect === "function") conn.connect();
        }

        const sendCreate = () => {
          if (!conn.mySelf) {
            conn.send({ t: "hello", authTicket: ticket });
          }
          if (mapPayload && mapPayload.id) {
            conn.send({ t: "create", map: String(mapPayload.id), pass: "" });
          }
        };

        if (conn.isConnected) {
          sendCreate();
        } else if (conn.socket) {
          const prevOpen = conn.socket.onopen;
          conn.socket.onopen = function (ev) {
            if (typeof prevOpen === "function") prevOpen.call(this, ev);
            sendCreate();
          };
        }
      } catch (err) {
        console.warn("[CO2][host-p2p] native create bridge error:", err);
        openPopup(sfs, "FAILED TO CREATE ARENA ROOM; CHECK CONSOLE.");
      }
    })();
  };
})();
