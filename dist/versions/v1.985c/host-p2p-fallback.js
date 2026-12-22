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
    if (!mapPayload || !mapPayload.id || !mapPayload.settings || !Array.isArray(mapPayload.objects)) {
      return false;
    }
    try {
      const response = await fetch(new URL("/api/maps/host", base), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticket, map: mapPayload })
      });
      const data = await response.json().catch(() => null);
      return Boolean(response.ok && data && data.ok === true && String(data.id) === String(mapPayload.id));
    } catch (_) {
      return false;
    }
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

        const mapRegistered = await registerHostMap(base, ticket, mapPayload);
        if (!mapRegistered) {
          openPopup(sfs, "HOST MAP REGISTRATION FAILED; PLEASE RETRY.");
          return;
        }

        const conn = window._communityConnection;
        if (!conn || typeof conn.send !== "function") {
          openPopup(sfs, "ARENA CONNECTION UNAVAILABLE; RETRY HOSTING.");
          return;
        }
        if (conn.closed) {
          conn.closed = false;
          if (typeof conn.connect === "function") conn.connect();
        }

        if (!mapPayload || !mapPayload.id) {
          openPopup(sfs, "HOST MAP DATA IS INVALID.");
          return;
        }

        let createSent = false;
        let authTimer = null;
        const originalReceive = conn.receive;
        let wrappedReceive = null;

        const cleanupHandshake = () => {
          if (authTimer !== null) clearTimeout(authTimer);
          authTimer = null;
          if (wrappedReceive && conn.receive === wrappedReceive) {
            conn.receive = originalReceive;
          }
        };

        const sendCreateOnce = () => {
          if (createSent || !conn.mySelf) return;
          createSent = true;
          conn.send({ t: "create", map: String(mapPayload.id), pass: "" });
        };

        wrappedReceive = function (packet) {
          const result = originalReceive.call(this, packet);

          if (packet && packet.t === "welcome") {
            sendCreateOnce();
          } else if (packet && packet.t === "joined" && createSent) {
            cleanupHandshake();
          } else if (packet && packet.t === "failed") {
            cleanupHandshake();
            openPopup(sfs, "ROOM CREATION FAILED: " + String(packet.reason || "SERVER REJECTED REQUEST"));
          }

          return result;
        };

        if (typeof originalReceive !== "function") {
          openPopup(sfs, "ARENA CONNECTION CANNOT RECEIVE SERVER MESSAGES.");
          return;
        }

        conn.receive = wrappedReceive;

        authTimer = setTimeout(() => {
          const creationWasSent = createSent;
          cleanupHandshake();
          if (creationWasSent) {
            openPopup(sfs, "ROOM CREATION TIMED OUT; PLEASE RETRY HOSTING.");
          } else {
            openPopup(sfs, "ARENA LOGIN TIMED OUT; PLEASE RETRY HOSTING.");
          }
        }, 12000);

        if (conn.mySelf) {
          sendCreateOnce();
        } else if (conn.isConnected) {
          conn.send({ t: "hello", authTicket: ticket });
        } else if (conn.socket) {
          const socket = conn.socket;
          const prevOpen = socket.onopen;
          socket.onopen = function (ev) {
            if (typeof prevOpen === "function") prevOpen.call(this, ev);
            if (conn.socket === socket && !conn.mySelf) {
              conn.send({ t: "hello", authTicket: ticket });
            }
          };
        } else {
          cleanupHandshake();
          openPopup(sfs, "ARENA CONNECTION IS NOT READY; PLEASE RETRY HOSTING.");
        }
      } catch (err) {
        console.warn("[CO2][host-p2p] native create bridge error:", err);
        openPopup(sfs, "FAILED TO CREATE ARENA ROOM; CHECK CONSOLE.");
      }
    })();
  };
})();
