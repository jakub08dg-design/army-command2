/* Global Tactical Missile & Personnel Command Client */
(function () {
  "use strict";

  const state = {
    serverOffsetMs: 0,
    settings: {
      server_name: "DOWÓDZTWO OPERACYJNE",
      server_subtitle: "GLOBALNA SIEĆ WYKRYWANIA I KONTROLI POCISKÓW",
      owner_discord_id: "686561233876680799",
      default_flight_hours: 24,
      defcon_thresholds_km: { defcon_1: 800, defcon_2: 2500, defcon_3: 6000 },
      map_default_center: [48.5, 14.0],
      map_default_zoom: 3,
      missile_types: [],
      defense_types: [],
    },
    personnel: [],
    missiles: [],
    defense: [],
    auth: { authenticated: false, is_admin: false, mode: "local_setup", owner_discord_id: "686561233876680799", user: null },
    activeView: "map",
    mapFilter: "ALL",
    selectedMissileId: null,
    selectedBatteryId: null,
    showBlastZones: true,
    showDefenseLayer: true,
    lastDefconLevel: 4,
    // Launch / Defense placement modes
    launchMode: false,
    launchOrigin: null,
    launchTarget: null,
    launchPreviewLayers: [],
    defensePlaceMode: false,
    defensePendingCoords: null,
    // Replay state
    replay: {
      active: false,
      playing: false,
      speed: 1200,
      startMs: 0,
      endMs: 0,
      currentMs: 0,
      events: [],
    },
  };

  let map = null;
  let graticuleLayer = null;
  const missileLayers = new Map();
  let defenseLayerGroup = null;
  let replayTimer = null;
  let eventSource = null;

  // ---------- Helpers ----------

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function serverNowMs() {
    return Date.now() + state.serverOffsetMs;
  }

  function syncClock(isoStr) {
    if (!isoStr) return;
    const ms = Date.parse(isoStr);
    if (!Number.isNaN(ms)) {
      state.serverOffsetMs = ms - Date.now();
    }
  }

  function getMissileType(typeId) {
    return (
      (state.settings.missile_types || []).find((t) => t.id === typeId) ||
      (state.settings.missile_types || [])[0] || {
        id: typeId || "ICBM",
        name: "Pocisk balistyczny",
        max_altitude_km: 1200,
        cruise_mach: 23,
        warhead: "Symulacja",
        color: "#ff4d4f",
      }
    );
  }

  function getDefenseType(typeId) {
    return (
      (state.settings.defense_types || []).find((t) => t.id === typeId) ||
      (state.settings.defense_types || [])[0] || {
        id: typeId || "PATRIOT",
        name: "System PLOT",
        range_km: 450,
        success_rate: 72,
        interceptors_max: 6,
        color: "#10b981",
      }
    );
  }

  function getClockMs() {
    return state.replay.active ? state.replay.currentMs : serverNowMs();
  }

  function getPerson(discordId) {
    return state.personnel.find((p) => p.discord_id === discordId) || null;
  }

  function factionLabel(fac) {
    if (fac === "COALITION") return "KOALICJA";
    if (fac === "OPFOR") return "OPFOR";
    return "NEUTRALNI";
  }

  function factionClass(fac) {
    if (fac === "COALITION") return "coalition";
    if (fac === "OPFOR") return "opfor";
    return "neutral";
  }

  function statusLabel(st) {
    const map = {
      ACTIVE: "AKTYWNY",
      DEPLOYED: "W TERENIE",
      RESERVE: "REZERWA",
      KIA: "KIA",
      MIA: "MIA",
      OFFLINE: "OFFLINE",
    };
    return map[st] || st;
  }

  function eventLabel(ev) {
    const map = {
      LAUNCH: "START",
      IMPACT: "UDERZENIE",
      INTERCEPTED: "PRZECHWYCONO",
      INTERCEPT_SUCCESS: "PRZECHWYCENIE OK",
      INTERCEPT_FAIL: "PUDŁO PLOT",
      DEPLOY: "ROZMIESZCZENIE",
      DURATION_CHANGE: "ZMIANA CZASU",
      ALERT: "ALERT DEFCON",
      TELEMETRY: "TELEMETRIA",
      INTEL: "MELDUNEK",
      UPDATE: "AKTUALIZACJA",
    };
    return map[ev] || ev;
  }

  function toast(message, kind = "info") {
    const container = document.getElementById("toast-container");
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.25s ease";
      setTimeout(() => el.remove(), 260);
    }, 3600);
  }

  async function api(url, options = {}) {
    const opts = {
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    };
    const res = await fetch(url, opts);
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const errMsg = (data && data.error) || `Błąd HTTP ${res.status}`;
      throw new Error(errMsg);
    }
    return data;
  }

  // ---------- Map Setup ----------

  function initMap() {
    const center = state.settings.map_default_center || [48.5, 14.0];
    const zoom = state.settings.map_default_zoom || 3;
    map = L.map("map", {
      center,
      zoom,
      minZoom: 2,
      maxZoom: 12,
      worldCopyJump: true,
      zoomControl: false,
      preferCanvas: false,
    });
    L.control.zoom({ position: "bottomright" }).addTo(map);

    L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
      attribution: '&copy; OpenStreetMap &copy; CARTO',
      subdomains: "abcd",
      maxZoom: 19,
    }).addTo(map);

    // Subtle tactical lat/lng graticule grid
    graticuleLayer = L.layerGroup().addTo(map);
    const gridStyle = { color: "rgba(34, 211, 238, 0.08)", weight: 1, interactive: false };
    for (let lat = -60; lat <= 75; lat += 15) {
      L.polyline([[lat, -180], [lat, 180]], gridStyle).addTo(graticuleLayer);
    }
    for (let lng = -180; lng <= 180; lng += 30) {
      L.polyline([[-80, lng], [80, lng]], gridStyle).addTo(graticuleLayer);
    }

    map.on("mousemove", (e) => {
      const latEl = document.getElementById("cursor-lat");
      const lngEl = document.getElementById("cursor-lng");
      if (latEl && lngEl) {
        latEl.textContent = `${e.latlng.lat.toFixed(4)}°`;
        lngEl.textContent = `${e.latlng.lng.toFixed(4)}°`;
      }
      if (state.launchMode && state.launchOrigin && !state.launchTarget) {
        drawLaunchPreview(state.launchOrigin, { lat: e.latlng.lat, lng: e.latlng.lng }, true);
      }
    });

    map.on("click", (e) => {
      if (!state.auth.is_admin) return;
      const clicked = { lat: Number(e.latlng.lat.toFixed(5)), lng: Number(e.latlng.lng.toFixed(5)) };
      if (state.defensePlaceMode) {
        state.defensePendingCoords = clicked;
        window.TacticalAudio.click();
        openDefenseModal();
        return;
      }
      if (!state.launchMode) return;
      if (!state.launchOrigin) {
        state.launchOrigin = clicked;
        window.TacticalAudio.click();
        updateLaunchBanner();
        drawLaunchPreview(state.launchOrigin, null, false);
      } else {
        state.launchTarget = clicked;
        window.TacticalAudio.click();
        drawLaunchPreview(state.launchOrigin, state.launchTarget, false);
        openLaunchModal();
      }
    });
    defenseLayerGroup = L.layerGroup().addTo(map);
  }

  function clearLaunchPreview() {
    for (const l of state.launchPreviewLayers) {
      if (map) map.removeLayer(l);
    }
    state.launchPreviewLayers = [];
  }

  function drawLaunchPreview(origin, target, isHover) {
    clearLaunchPreview();
    if (!map || !origin) return;
    const oMarker = L.marker([origin.lat, origin.lng], {
      icon: L.divIcon({
        className: "",
        html: `<div class="silo-marker"></div>`,
        iconSize: [12, 12],
        iconAnchor: [6, 6],
      }),
      interactive: false,
    }).addTo(map);
    state.launchPreviewLayers.push(oMarker);

    if (target) {
      const segs = window.Geo.buildArcSegments(origin.lat, origin.lng, target.lat, target.lng, 0, 1, 48);
      for (const seg of segs) {
        const line = L.polyline(seg, {
          color: isHover ? "#38bdf8" : "#ff4d4f",
          weight: isHover ? 2 : 3,
          dashArray: "7 6",
          opacity: 0.9,
          interactive: false,
        }).addTo(map);
        state.launchPreviewLayers.push(line);
      }
      const tMarker = L.marker([target.lat, target.lng], {
        icon: L.divIcon({
          className: "",
          html: `<div class="target-reticle"></div>`,
          iconSize: [22, 22],
          iconAnchor: [11, 11],
        }),
        interactive: false,
      }).addTo(map);
      state.launchPreviewLayers.push(tMarker);
    }
  }

  function startLaunchMode() {
    if (!state.auth.is_admin) {
      toast("Tylko administrator może wystrzeliwać pociski.", "error");
      return;
    }
    cancelDefensePlaceMode();
    if (state.replay.active) stopReplay();
    switchView("map");
    state.launchMode = true;
    state.launchOrigin = null;
    state.launchTarget = null;
    document.getElementById("map").classList.add("launch-cursor");
    document.getElementById("launch-banner").classList.remove("hidden");
    updateLaunchBanner();
  }

  function startDefensePlaceMode() {
    if (!state.auth.is_admin) {
      toast("Tylko administrator może rozmieszczać baterie PLOT.", "error");
      return;
    }
    cancelLaunchMode();
    if (state.replay.active) stopReplay();
    switchView("map");
    state.defensePlaceMode = true;
    state.defensePendingCoords = null;
    document.getElementById("map").classList.add("launch-cursor");
    document.getElementById("launch-banner").classList.remove("hidden");
    document.getElementById("launch-step-title").textContent = "ROZMIESZCZENIE OBRONY PLOT";
    document.getElementById("launch-step-desc").textContent = "Kliknij na mapie miejsce ustawienia baterii (Patriot / THAAD / Aegis / S-400).";
  }

  function cancelDefensePlaceMode() {
    state.defensePlaceMode = false;
    state.defensePendingCoords = null;
    if (!state.launchMode) {
      document.getElementById("map")?.classList.remove("launch-cursor");
      document.getElementById("launch-banner")?.classList.add("hidden");
    }
  }

  function cancelLaunchMode() {
    state.launchMode = false;
    state.launchOrigin = null;
    state.launchTarget = null;
    if (!state.defensePlaceMode) {
      document.getElementById("map")?.classList.remove("launch-cursor");
      document.getElementById("launch-banner")?.classList.add("hidden");
    }
    clearLaunchPreview();
  }

  function updateLaunchBanner() {
    const title = document.getElementById("launch-step-title");
    const desc = document.getElementById("launch-step-desc");
    if (!state.launchOrigin) {
      title.textContent = "TRYB STARTU — KROK 1/2";
      desc.textContent = "Kliknij na mapie miejsce startu pocisku.";
    } else {
      title.textContent = "TRYB STARTU — KROK 2/2";
      desc.textContent = `Start: ${state.launchOrigin.lat.toFixed(2)}°, ${state.launchOrigin.lng.toFixed(2)}° — kliknij CEL na mapie.`;
    }
  }

  function makeMissileIcon(headingDeg, color, isSelected) {
    const size = isSelected ? 28 : 22;
    return L.divIcon({
      className: "",
      html: `<div class="missile-icon-wrap" style="width:${size}px;height:${size}px;transform:rotate(${headingDeg.toFixed(1)}deg);">
        <svg viewBox="0 0 24 24" width="${size}" height="${size}">
          <path d="M12 2 L16 14 L13 13 L13 21 L11 21 L11 13 L8 14 Z" fill="${color}" stroke="#ffffff" stroke-width="0.9"/>
        </svg>
      </div>`,
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2],
    });
  }

  function drawBlastRings(group, lat, lng, blastKm, isConfirmed, isSelected, onSelect) {
    if (!state.showBlastZones || !blastKm) return;
    const coreM = (blastKm.core || 5) * 1000;
    const sevM = (blastKm.severe || 20) * 1000;
    const outM = (blastKm.outer || 50) * 1000;

    if (isConfirmed) {
      L.circle([lat, lng], {
        radius: outM,
        color: "#facc15",
        weight: isSelected ? 1.8 : 1.1,
        dashArray: "5 5",
        fillColor: "#facc15",
        fillOpacity: 0.08,
        interactive: false,
      }).addTo(group);
      L.circle([lat, lng], {
        radius: sevM,
        color: "#ff7a18",
        weight: 1.4,
        fillColor: "#ff7a18",
        fillOpacity: 0.16,
        interactive: false,
      }).addTo(group);
      const core = L.circle([lat, lng], {
        radius: coreM,
        color: "#ff3b3b",
        weight: 1.8,
        fillColor: "#ff3b3b",
        fillOpacity: 0.36,
        interactive: true,
      }).addTo(group);
      if (onSelect) core.on("click", onSelect);
    } else if (isSelected) {
      // Projected blast zone for selected in-flight missile target
      L.circle([lat, lng], {
        radius: outM,
        color: "#facc15",
        weight: 1.2,
        dashArray: "6 6",
        fillColor: "#facc15",
        fillOpacity: 0.05,
        interactive: false,
      }).addTo(group);
      L.circle([lat, lng], {
        radius: sevM,
        color: "#ff7a18",
        weight: 1.2,
        dashArray: "4 4",
        fillColor: "#ff7a18",
        fillOpacity: 0.09,
        interactive: false,
      }).addTo(group);
      L.circle([lat, lng], {
        radius: coreM,
        color: "#ff3b3b",
        weight: 1.2,
        fillColor: "#ff3b3b",
        fillOpacity: 0.18,
        interactive: false,
      }).addTo(group);
    } else {
      // Subtle outer projected footprint for unselected in-flight target
      L.circle([lat, lng], {
        radius: outM,
        color: "rgba(255, 77, 79, 0.45)",
        weight: 1,
        dashArray: "4 6",
        fillColor: "#ff4d4f",
        fillOpacity: 0.04,
        interactive: false,
      }).addTo(group);
    }
  }

  function syncDefenseLayer() {
    if (!map || !defenseLayerGroup) return;
    defenseLayerGroup.clearLayers();
    if (!state.showDefenseLayer) return;

    for (const b of state.defense) {
      const dType = getDefenseType(b.type_id);
      const isSelected = b.id === state.selectedBatteryId;
      const isOpfor = b.faction === "OPFOR";
      const isActive = b.active !== false;
      const color = isOpfor ? "#fb7185" : dType.color || "#10b981";

      const onSelectBat = (ev) => {
        L.DomEvent.stopPropagation(ev);
        if (state.launchMode || state.defensePlaceMode) return;
        window.TacticalAudio.click();
        selectBattery(b.id, false);
      };

      // Radar engagement envelope circle
      const circle = L.circle([b.lat, b.lng], {
        radius: Number(b.range_km || 450) * 1000,
        color,
        weight: isSelected ? 2.4 : 1.2,
        dashArray: isActive ? "6 6" : "2 8",
        opacity: isActive ? (isSelected ? 0.95 : 0.55) : 0.25,
        fillColor: color,
        fillOpacity: isActive ? (isSelected ? 0.14 : 0.06) : 0.02,
        interactive: false,
      }).addTo(defenseLayerGroup);
      void circle;

      const marker = L.marker([b.lat, b.lng], {
        icon: L.divIcon({
          className: "",
          html: `<div class="defense-marker ${isOpfor ? "is-opfor" : ""} ${!isActive ? "is-standby" : ""}" title="${esc(b.name)}">🛡</div>`,
          iconSize: [24, 24],
          iconAnchor: [12, 12],
        }),
        zIndexOffset: isSelected ? 950 : 350,
      }).addTo(defenseLayerGroup);

      marker.on("click", onSelectBat);
      marker.bindTooltip(
        `${esc(b.name)} • ${esc(b.type_id)} • ${Math.round(b.range_km)} km • ${b.success_rate}% • ${b.interceptors_left}/${b.interceptors_max}`,
        { className: "missile-tooltip" }
      );
    }
  }

  function syncMapMissiles() {
    if (!map) return;
    const nowMs = getClockMs();
    const replayMode = state.replay.active;
    const thresholds = state.settings.defcon_thresholds_km;
    const activeIds = new Set();

    for (const m of state.missiles) {
      const mType = getMissileType(m.missile_type_id);
      const tel = window.Geo.computeTelemetry(m, mType, nowMs, thresholds, replayMode);
      if (tel.isNotLaunched) continue;

      const effStatus = tel.isIntercepted ? "INTERCEPTED" : tel.isImpact ? "IMPACT" : "IN_FLIGHT";
      if (state.mapFilter === "IN_FLIGHT" && effStatus !== "IN_FLIGHT") continue;
      if (state.mapFilter === "IMPACT" && effStatus !== "IMPACT") continue;
      if (state.mapFilter === "INTERCEPTED" && effStatus !== "INTERCEPTED") continue;
      activeIds.add(m.id);

      const isSelected = m.id === state.selectedMissileId;
      const lineColor = tel.isIntercepted ? "#10b981" : tel.isImpact ? "#ef4444" : tel.defcon.color;

      const onSelect = (ev) => {
        L.DomEvent.stopPropagation(ev);
        if (state.launchMode || state.defensePlaceMode) return;
        window.TacticalAudio.click();
        selectMissile(m.id);
      };

      const entry = missileLayers.get(m.id);
      if (entry) map.removeLayer(entry.group);
      const group = L.layerGroup().addTo(map);

      const o = m.origin;
      const t = m.target;
      const tooltipText = tel.isIntercepted
        ? `${esc(m.designation)} • PRZECHWYCONY (${esc(m.intercept?.battery_name || "PLOT")})`
        : tel.isImpact
          ? `${esc(m.designation)} • UDERZENIE (${esc(t.label)})`
          : `${esc(m.designation)} • ${tel.defcon.code} • ${window.Geo.formatCountdown(tel.remainingSec)} • ${Math.round(tel.remainingKm)} km`;

      // Traveled trajectory (solid)
      const traveledSegs = window.Geo.buildArcSegments(o.lat, o.lng, t.lat, t.lng, 0, Math.max(0.01, tel.progress), 42);
      for (const seg of traveledSegs) {
        const hit = L.polyline(seg, { weight: 18, opacity: 0, interactive: true }).addTo(group);
        hit.on("click", onSelect);
        hit.bindTooltip(tooltipText, { sticky: true, className: "missile-tooltip" });

        if (isSelected) {
          L.polyline(seg, { color: lineColor, weight: 8, opacity: 0.25, interactive: false }).addTo(group);
        }
        const vis = L.polyline(seg, {
          color: tel.isImpact ? "rgba(239, 68, 68, 0.45)" : tel.isIntercepted ? "rgba(16, 185, 129, 0.65)" : lineColor,
          weight: isSelected ? 3.5 : 2.3,
          opacity: tel.isImpact ? 0.55 : 0.95,
          interactive: true,
        }).addTo(group);
        vis.on("click", onSelect);
      }

      // Remaining projected trajectory (dashed)
      if (!tel.isImpact && !tel.isIntercepted && tel.progress < 0.995) {
        const remSegs = window.Geo.buildArcSegments(o.lat, o.lng, t.lat, t.lng, tel.progress, 1, 42);
        for (const seg of remSegs) {
          const hit = L.polyline(seg, { weight: 18, opacity: 0, interactive: true }).addTo(group);
          hit.on("click", onSelect);
          hit.bindTooltip(tooltipText, { sticky: true, className: "missile-tooltip" });

          const vis = L.polyline(seg, {
            color: lineColor,
            weight: isSelected ? 2.6 : 1.7,
            dashArray: "6 7",
            opacity: isSelected ? 0.95 : 0.62,
            interactive: true,
          }).addTo(group);
          vis.on("click", onSelect);
        }
      }

      // Failed intercept vector flashes
      for (const att of m.intercept_attempts || []) {
        const attMs = Date.parse(att.timestamp);
        if (replayMode && nowMs < attMs) continue;
        if (!att.success && (!replayMode || nowMs - attMs < 3 * 3600 * 1000)) {
          L.polyline(
            [
              [att.battery_lat, att.battery_lng],
              [att.lat, att.lng],
            ],
            { color: "#facc15", weight: 1.4, dashArray: "3 5", opacity: 0.6, interactive: false }
          ).addTo(group);
        }
      }

      // Origin silo marker
      const originMarker = L.marker([o.lat, o.lng], {
        icon: L.divIcon({
          className: "",
          html: `<div class="silo-marker" title="${esc(o.label)}"></div>`,
          iconSize: [12, 12],
          iconAnchor: [6, 6],
        }),
      }).addTo(group);
      originMarker.on("click", onSelect);
      originMarker.bindTooltip(`START: ${esc(o.label)}`, { className: "missile-tooltip" });

      if (tel.isIntercepted && m.intercept) {
        // Interceptor vector line from battery to intercept burst
        L.polyline(
          [
            [m.intercept.battery_lat, m.intercept.battery_lng],
            [m.intercept.lat, m.intercept.lng],
          ],
          { color: "#10b981", weight: 2.2, dashArray: "4 4", opacity: 0.9, interactive: false }
        ).addTo(group);

        const intMarker = L.marker([m.intercept.lat, m.intercept.lng], {
          icon: L.divIcon({
            className: "",
            html: `<div class="intercept-marker"><div class="intercept-ring"></div><div class="intercept-core">✦</div></div>`,
            iconSize: [28, 28],
            iconAnchor: [14, 14],
          }),
          zIndexOffset: isSelected ? 920 : 480,
        }).addTo(group);
        intMarker.on("click", onSelect);
        intMarker.bindTooltip(`PRZECHWYCONO: ${esc(m.designation)} (${esc(m.intercept.battery_name)})`, { className: "missile-tooltip" });
      } else if (tel.isImpact) {
        // Blast radius rings (confirmed impact)
        drawBlastRings(group, t.lat, t.lng, mType.blast_radius_km, true, isSelected, onSelect);

        const impactMarker = L.marker([t.lat, t.lng], {
          icon: L.divIcon({
            className: "",
            html: `<div class="impact-marker"><div class="impact-ring"></div><div class="impact-core"></div></div>`,
            iconSize: [30, 30],
            iconAnchor: [15, 15],
          }),
          zIndexOffset: isSelected ? 900 : 400,
        }).addTo(group);
        impactMarker.on("click", onSelect);
        impactMarker.bindTooltip(`UDERZENIE: ${esc(m.designation)} (${esc(t.label)})`, { className: "missile-tooltip" });
      } else {
        // Projected blast radius rings around target
        drawBlastRings(group, t.lat, t.lng, mType.blast_radius_km, false, isSelected, onSelect);

        const targetMarker = L.marker([t.lat, t.lng], {
          icon: L.divIcon({
            className: "",
            html: `<div class="target-reticle"></div>`,
            iconSize: [22, 22],
            iconAnchor: [11, 11],
          }),
        }).addTo(group);
        targetMarker.on("click", onSelect);
        targetMarker.bindTooltip(`CEL: ${esc(t.label)}`, { className: "missile-tooltip" });

        const mMarker = L.marker([tel.lat, tel.lng], {
          icon: makeMissileIcon(tel.heading, lineColor, isSelected),
          zIndexOffset: isSelected ? 1000 : 600,
        }).addTo(group);
        mMarker.on("click", onSelect);
        mMarker.bindTooltip(tooltipText, { className: "missile-tooltip" });
      }

      missileLayers.set(m.id, { group });
    }

    for (const [id, entry] of missileLayers.entries()) {
      if (!activeIds.has(id)) {
        map.removeLayer(entry.group);
        missileLayers.delete(id);
      }
    }
  }

  // ---------- Global Header & DEFCON ----------

  function updateGlobalDefconAndKpis() {
    const nowMs = getClockMs();
    const replayMode = state.replay.active;
    const thresholds = state.settings.defcon_thresholds_km;
    let inFlightCount = 0;
    let impactedCount = 0;
    let closestKm = Infinity;
    let highestDefcon = { level: 4, label: "BRAK ZAGROŻEŃ", code: "DEFCON 4", css: "defcon-4" };

    for (const m of state.missiles) {
      const tel = window.Geo.computeTelemetry(m, getMissileType(m.missile_type_id), nowMs, thresholds, replayMode);
      if (tel.isNotLaunched || tel.isIntercepted) continue;
      if (tel.isImpact) {
        impactedCount++;
      } else {
        inFlightCount++;
        if (tel.remainingKm < closestKm) {
          closestKm = tel.remainingKm;
          highestDefcon = tel.defcon;
        }
      }
    }

    const badge = document.getElementById("global-defcon-badge");
    badge.className = `defcon-pill ${highestDefcon.css}`;
    document.getElementById("global-defcon-code").textContent = highestDefcon.code;
    document.getElementById("global-defcon-desc").textContent =
      inFlightCount === 0
        ? (replayMode ? "REPLAY • BRAK ZAGROŻEŃ" : "BRAK AKTYWNYCH POCISKÓW")
        : `${replayMode ? "REPLAY • " : ""}${highestDefcon.label} • ${Math.round(closestKm)} km`;

    if (!replayMode && highestDefcon.level < state.lastDefconLevel && highestDefcon.level <= 2) {
      window.TacticalAudio.alert();
      toast(`ALERT: Poziom zagrożenia wzrósł do ${highestDefcon.code}!`, "warning");
    }
    if (!replayMode) state.lastDefconLevel = highestDefcon.level;

    document.getElementById("kpi-inflight").textContent = String(inFlightCount);
    document.getElementById("kpi-impacted").textContent = String(impactedCount);
    document.getElementById("kpi-closest").textContent =
      Number.isFinite(closestKm) ? `${Math.round(closestKm)} km` : "—";

    const th = thresholds || { defcon_1: 800, defcon_2: 2500, defcon_3: 6000 };
    document.getElementById("defcon-legend-grid").innerHTML = `
      <span class="leg-item"><i class="dot d4"></i>D4 &gt; ${th.defcon_3} km</span>
      <span class="leg-item"><i class="dot d3"></i>D3 ≤ ${th.defcon_3} km</span>
      <span class="leg-item"><i class="dot d2"></i>D2 ≤ ${th.defcon_2} km</span>
      <span class="leg-item"><i class="dot d1"></i>D1 ≤ ${th.defcon_1} km</span>
    `;
  }

  function updateClocks() {
    const now = new Date(serverNowMs());
    const utcEl = document.getElementById("clock-utc");
    const locEl = document.getElementById("clock-local");
    if (utcEl) utcEl.textContent = now.toISOString().slice(11, 19);
    if (locEl) locEl.textContent = now.toLocaleTimeString("pl-PL", { hour12: false });
  }

  // ---------- Left Missile List ----------

  function renderMapMissileList() {
    const container = document.getElementById("map-missile-list");
    const nowMs = getClockMs();
    const replayMode = state.replay.active;
    const thresholds = state.settings.defcon_thresholds_km;

    const list = state.missiles
      .map((m) => ({ m, tel: window.Geo.computeTelemetry(m, getMissileType(m.missile_type_id), nowMs, thresholds, replayMode) }))
      .filter(({ tel }) => {
        if (tel.isNotLaunched) return false;
        const st = tel.isIntercepted ? "INTERCEPTED" : tel.isImpact ? "IMPACT" : "IN_FLIGHT";
        if (state.mapFilter === "IN_FLIGHT") return st === "IN_FLIGHT";
        if (state.mapFilter === "IMPACT") return st === "IMPACT";
        if (state.mapFilter === "INTERCEPTED") return st === "INTERCEPTED";
        return true;
      });

    if (!list.length) {
      container.innerHTML = `<div class="empty-state">Brak obiektów w wybranym filtrze${replayMode ? " dla tego momentu czasu" : ""}.</div>`;
      return;
    }

    container.innerHTML = list
      .map(({ m, tel }) => {
        const sel = m.id === state.selectedMissileId ? "selected" : "";
        const dCls = tel.isIntercepted ? "is-intercepted" : tel.isImpact ? "is-impact" : `d${tel.defcon.level}`;
        const badgeCls = tel.isIntercepted ? "intercepted" : tel.isImpact ? "impact" : tel.defcon.css;
        const badgeTxt = tel.isIntercepted ? "PRZECHWYC." : tel.isImpact ? "UDERZENIE" : tel.defcon.code;
        return `
          <div class="m-card ${dCls} ${sel}" data-missile-id="${esc(m.id)}">
            <div class="m-card-top">
              <span class="m-name">${esc(m.designation)}</span>
              <span class="badge ${badgeCls}">${badgeTxt}</span>
            </div>
            <div class="m-route">${esc(m.origin.label)} → ${esc(m.target.label)}</div>
            <div class="m-meta-row">
              <span>${tel.isIntercepted ? "ZNISZCZONY" : tel.isImpact ? "ZAKOŃCZONY" : window.Geo.formatCountdown(tel.remainingSec)}</span>
              <span>${tel.isImpact || tel.isIntercepted ? `${Math.round(tel.totalDistKm)} km` : `${Math.round(tel.remainingKm)} km`}</span>
            </div>
            <div class="progress-track">
              <div class="progress-fill" style="width:${tel.progressPct.toFixed(1)}%;background:${tel.isIntercepted ? "#10b981" : tel.isImpact ? "#ef4444" : tel.defcon.color}"></div>
            </div>
          </div>
        `;
      })
      .join("");

    container.querySelectorAll(".m-card").forEach((el) => {
      el.addEventListener("click", () => {
        window.TacticalAudio.click();
        const id = el.getAttribute("data-missile-id");
        selectMissile(id, true);
      });
    });
  }

  // ---------- Telemetry & Battery Drawer ----------

  function selectMissile(id, flyTo = false) {
    state.selectedBatteryId = null;
    state.selectedMissileId = id;
    const m = state.missiles.find((x) => x.id === id);
    const drawer = document.getElementById("telemetry-drawer");
    if (!m) {
      drawer.classList.add("hidden");
      syncMapMissiles();
      syncDefenseLayer();
      return;
    }
    drawer.classList.remove("hidden");
    renderTelemetryDrawer(true);
    syncMapMissiles();
    syncDefenseLayer();
    renderMapMissileList();

    if (flyTo && map) {
      const bounds = L.latLngBounds([
        [m.origin.lat, m.origin.lng],
        [m.target.lat, m.target.lng],
      ]);
      map.fitBounds(bounds.pad(0.35), { maxZoom: 6, animate: true });
    }
  }

  function selectBattery(id, flyTo = false) {
    state.selectedMissileId = null;
    state.selectedBatteryId = id;
    const b = state.defense.find((x) => x.id === id);
    const drawer = document.getElementById("telemetry-drawer");
    if (!b) {
      drawer.classList.add("hidden");
      syncDefenseLayer();
      return;
    }
    drawer.classList.remove("hidden");
    renderBatteryDrawer();
    syncMapMissiles();
    syncDefenseLayer();
    renderMapMissileList();
    if (flyTo && map) {
      map.flyTo([b.lat, b.lng], 6, { animate: true });
    }
  }

  function closeTelemetry() {
    state.selectedMissileId = null;
    state.selectedBatteryId = null;
    document.getElementById("telemetry-drawer").classList.add("hidden");
    syncMapMissiles();
    syncDefenseLayer();
    renderMapMissileList();
  }

  function renderTelemetryDrawer(fullRebuild = false) {
    const m = state.missiles.find((x) => x.id === state.selectedMissileId);
    if (!m) return;

    const mType = getMissileType(m.missile_type_id);
    const replayMode = state.replay.active;
    const tel = window.Geo.computeTelemetry(m, mType, getClockMs(), state.settings.defcon_thresholds_km, replayMode);
    const isEnded = tel.isImpact || tel.isIntercepted;

    document.getElementById("tel-type-kicker").textContent = `${mType.id} • ${m.id}`;
    document.getElementById("tel-designation").textContent = m.designation;

    if (!fullRebuild) {
      const cd = document.getElementById("tel-live-countdown");
      const bar = document.getElementById("tel-live-progress");
      const phase = document.getElementById("tel-live-phase");
      const badge = document.getElementById("tel-live-defcon");
      const remKm = document.getElementById("tel-live-rem-km");
      const alt = document.getElementById("tel-live-alt");
      const spd = document.getElementById("tel-live-spd");
      const pos = document.getElementById("tel-live-pos");
      const azm = document.getElementById("tel-live-azm");
      const cdTxt = tel.isNotLaunched ? "PRZED STARTEM" : tel.isIntercepted ? "PRZECHWYCONY" : tel.isImpact ? "UDERZENIE" : window.Geo.formatCountdown(tel.remainingSec);
      const cdColor = tel.isIntercepted ? "#10b981" : tel.isImpact ? "#ff3b3b" : tel.defcon.color;
      if (cd) { cd.textContent = cdTxt; cd.style.color = cdColor; }
      if (bar) {
        bar.style.width = `${tel.progressPct.toFixed(2)}%`;
        bar.style.background = cdColor;
      }
      if (phase) {
        phase.textContent = tel.isIntercepted
          ? `ZNISZCZONY PRZEZ ${m.intercept?.battery_name || "OBRONĘ PLOT"}`
          : tel.isImpact
            ? "POTWIERDZONO TRAFIENIE CELU"
            : `${tel.phase} • ${tel.progressPct.toFixed(1)}%`;
      }
      if (badge) {
        badge.className = `badge ${tel.isIntercepted ? "intercepted" : tel.isImpact ? "impact" : tel.defcon.css}`;
        badge.textContent = tel.isIntercepted ? "PRZECHWYCONY" : tel.isImpact ? "UDERZENIE" : `${tel.defcon.code} • ${tel.defcon.label}`;
      }
      if (remKm) remKm.textContent = `${tel.remainingKm.toFixed(1)} / ${tel.totalDistKm.toFixed(0)} km`;
      if (alt) alt.textContent = `${tel.altitudeKm.toFixed(0)} km`;
      if (spd) spd.textContent = `M ${tel.speedMach.toFixed(1)} (${Math.round(tel.speedKmh).toLocaleString("pl-PL")} km/h)`;
      if (pos) pos.textContent = `${tel.lat.toFixed(3)}°, ${tel.lng.toFixed(3)}°`;
      if (azm) azm.textContent = `${tel.heading.toFixed(1)}°`;
      return;
    }

    const op = getPerson(m.operator_discord_id);
    const opRank = op ? window.getRank(op.rank_code) : null;
    const body = document.getElementById("telemetry-body");
    const blast = mType.blast_radius_km || { core: 5, severe: 20, outer: 50 };

    const historyItems = [...(m.history || [])]
      .reverse()
      .map(
        (h) => `
        <div class="tl-item ev-${esc(h.event)}">
          <div class="tl-head">
            <span>${esc(eventLabel(h.event))}</span>
            <span>${esc(window.Geo.formatDateTime(h.timestamp))}</span>
          </div>
          <div class="tl-msg">${esc(h.message)}</div>
        </div>`
      )
      .join("");

    const curDurHours = (m.duration_seconds / 3600).toFixed(2).replace(/\.00$/, "");
    const statusColor = tel.isIntercepted ? "#10b981" : tel.isImpact ? "#ff3b3b" : tel.defcon.color;
    const statusBadgeClass = tel.isIntercepted ? "intercepted" : tel.isImpact ? "impact" : tel.defcon.css;
    const statusBadgeText = tel.isIntercepted ? "PRZECHWYCONY" : tel.isImpact ? "UDERZENIE" : `${tel.defcon.code} • ${tel.defcon.label}`;
    const cdText = tel.isIntercepted ? "PRZECHWYCONY" : tel.isImpact ? "UDERZENIE" : window.Geo.formatCountdown(tel.remainingSec);

    // Build air defense intercept candidates for admin (when missile is live in flight)
    let interceptHtml = "";
    if (state.auth.is_admin && !isEnded && !replayMode) {
      const candidates = state.defense
        .map((b) => {
          const dKm = window.Geo.haversineKm(b.lat, b.lng, tel.lat, tel.lng);
          const inRange = dKm <= Number(b.range_km || 0);
          return { b, dKm, inRange };
        })
        .sort((a, b) => Number(b.inRange) - Number(a.inRange) || a.dKm - b.dKm);

      const candRows = candidates.length
        ? candidates
            .map(({ b, dKm, inRange }) => {
              const disabled = !b.active || b.interceptors_left <= 0 || !inRange;
              return `
                <div class="def-candidate" style="opacity:${b.active ? 1 : 0.55}">
                  <div class="def-cand-top">
                    <strong>🛡 ${esc(b.name)}</strong>
                    <span class="badge ${inRange ? "intercepted" : "neutral"}">${inRange ? "W ZASIĘGU" : `${Math.round(dKm)} km`}</span>
                  </div>
                  <div class="def-cand-meta">
                    ${esc(b.type_id)} • Dystans: ${Math.round(dKm)} / ${Math.round(b.range_km)} km • Szansa: ${b.success_rate}% • Amunicja: ${b.interceptors_left}/${b.interceptors_max}
                  </div>
                  <div class="def-cand-actions">
                    <select class="input" data-int-mode="${esc(b.id)}">
                      <option value="AUTO">Losuj (${b.success_rate}%)</option>
                      <option value="SUCCESS">Wymuś sukces</option>
                      <option value="FAIL">Wymuś pudło</option>
                    </select>
                    <button type="button" class="btn btn-defense btn-sm" data-int-fire="${esc(b.id)}" ${!b.active || b.interceptors_left <= 0 ? "disabled" : ""} data-out-range="${inRange ? "0" : "1"}">
                      ${inRange ? "PRZECHWYĆ" : "POZA (WYMUŚ)"}
                    </button>
                  </div>
                  ${disabled && !inRange ? `<div class="muted-text" style="font-size:0.64rem;margin:0">Poza zasięgiem radaru — kliknięcie zapyta czy wymusić strzał.</div>` : ""}
                </div>
              `;
            })
            .join("")
        : `<div class="muted-text">Brak baterii PLOT. Rozmieść je przyciskiem „NOWA BATERIA PLOT”.</div>`;

      interceptHtml = `
        <div class="tel-section" style="border-color:rgba(16,185,129,0.45)">
          <div class="tel-section-title" style="color:var(--accent-green)"><span>🛡 OBRONA PRZECIWRAKIETOWA</span></div>
          ${candRows}
        </div>
      `;
    }

    body.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
        <span class="badge ${statusBadgeClass}" id="tel-live-defcon">${statusBadgeText}</span>
        <span class="badge ${factionClass(m.faction)}">${factionLabel(m.faction)}</span>
      </div>

      <div class="tel-countdown-box">
        <div class="tel-countdown-lbl">${isEnded ? "STATUS OPERACJI" : "POZOSTAŁY CZAS DO UDERZENIA"}</div>
        <div class="tel-countdown-val" id="tel-live-countdown" style="color:${statusColor}">${cdText}</div>
        <div class="progress-track">
          <div class="progress-fill" id="tel-live-progress" style="width:${tel.progressPct.toFixed(2)}%;background:${statusColor}"></div>
        </div>
        <div class="tel-phase" id="tel-live-phase">${
          tel.isIntercepted
            ? `ZNISZCZONY PRZEZ ${esc(m.intercept?.battery_name || "OBRONĘ PLOT")}`
            : tel.isImpact
              ? "POTWIERDZONO TRAFIENIE CELU"
              : `${tel.phase} • ${tel.progressPct.toFixed(1)}%`
        }</div>
      </div>

      <div class="tel-grid">
        <div class="tel-stat">
          <div class="tel-stat-lbl">DYSTANS POZOSTAŁY</div>
          <div class="tel-stat-val" id="tel-live-rem-km">${tel.remainingKm.toFixed(1)} / ${tel.totalDistKm.toFixed(0)} km</div>
        </div>
        <div class="tel-stat">
          <div class="tel-stat-lbl">WYSOKOŚĆ (SYMULACJA)</div>
          <div class="tel-stat-val" id="tel-live-alt">${tel.altitudeKm.toFixed(0)} km</div>
        </div>
        <div class="tel-stat">
          <div class="tel-stat-lbl">PRĘDKOŚĆ (SYMULACJA)</div>
          <div class="tel-stat-val" id="tel-live-spd">M ${tel.speedMach.toFixed(1)} (${Math.round(tel.speedKmh).toLocaleString("pl-PL")} km/h)</div>
        </div>
        <div class="tel-stat">
          <div class="tel-stat-lbl">AZYMUT KURSU</div>
          <div class="tel-stat-val" id="tel-live-azm">${tel.heading.toFixed(1)}°</div>
        </div>
        <div class="tel-stat">
          <div class="tel-stat-lbl">POZYCJA BIEŻĄCA</div>
          <div class="tel-stat-val" id="tel-live-pos">${tel.lat.toFixed(3)}°, ${tel.lng.toFixed(3)}°</div>
        </div>
        <div class="tel-stat">
          <div class="tel-stat-lbl">CAŁKOWITY CZAS LOTU</div>
          <div class="tel-stat-val">${window.Geo.formatDurationShort(m.duration_seconds)}</div>
        </div>
      </div>

      <div class="tel-section">
        <div class="tel-section-title"><span>TRASA & STREFA RAŻENIA</span><span>${esc(mType.warhead)}</span></div>
        <div style="font-size:0.78rem;line-height:1.5;color:var(--text-muted)">
          <div><strong style="color:var(--accent-cyan)">START:</strong> ${esc(m.origin.label)} (${m.origin.lat.toFixed(3)}°, ${m.origin.lng.toFixed(3)}°)</div>
          <div><strong style="color:var(--accent-red)">CEL:</strong> ${esc(m.target.label)} (${m.target.lat.toFixed(3)}°, ${m.target.lng.toFixed(3)}°)</div>
          <div><strong>Wystrzelono:</strong> ${esc(window.Geo.formatDateTime(m.launched_at))}</div>
          <div><strong>${tel.isIntercepted ? "Przechwycono" : "ETA / Uderzenie"}:</strong> ${esc(window.Geo.formatDateTime(tel.isIntercepted ? m.intercepted_at : m.impact_at))}</div>
        </div>
        <div class="blast-spec-row">
          <div class="blast-chip core">Rdzeń<br/><strong>${blast.core} km</strong></div>
          <div class="blast-chip severe">Fala<br/><strong>${blast.severe} km</strong></div>
          <div class="blast-chip outer">Zewn.<br/><strong>${blast.outer} km</strong></div>
        </div>
        ${m.notes ? `<div style="margin-top:8px;padding:7px;background:rgba(255,255,255,0.03);border-radius:5px;font-size:0.78rem;color:var(--text-main)">${esc(m.notes)}</div>` : ""}
      </div>

      ${interceptHtml}

      ${
        op
          ? `<div class="tel-section">
              <div class="tel-section-title"><span>PRZYPISANY OPERATOR</span></div>
              <div class="op-mini-card">
                ${window.renderRankInsignia(op.rank_code, 36)}
                <div class="op-mini-meta">
                  <strong>${esc(op.display_name)} (${esc(op.callsign)})</strong>
                  <small>${esc(opRank.code)} • ${esc(opRank.pl)} [${esc(opRank.grade)}]</small>
                  <small>ID: ${esc(op.discord_id)}</small>
                </div>
              </div>
            </div>`
          : ""
      }

      ${
        state.auth.is_admin && !replayMode
          ? `<div class="tel-section" style="border-color:rgba(250,204,21,0.35)">
              <div class="tel-section-title" style="color:var(--accent-amber)"><span>KONTROLA ADMINISTRATORA</span></div>
              ${
                !isEnded
                  ? `
                  <form id="tel-form-duration" style="display:flex;flex-direction:column;gap:7px;margin-bottom:9px">
                    <div style="display:flex;gap:6px;align-items:center">
                      <input type="number" step="0.1" min="0.01" max="8760" class="input" id="tel-input-hours" value="${curDurHours}" />
                      <button type="submit" class="btn btn-primary btn-sm" style="white-space:nowrap">Ustaw czas (h)</button>
                    </div>
                    <div class="preset-row">
                      <span class="muted-text" style="font-size:0.7rem;margin:0">Zostało:</span>
                      <button type="button" class="pill tel-rem-preset" data-rem="60">1m</button>
                      <button type="button" class="pill tel-rem-preset" data-rem="3600">1h</button>
                      <button type="button" class="pill tel-rem-preset" data-rem="21600">6h</button>
                      <button type="button" class="pill tel-rem-preset" data-rem="43200">12h</button>
                      <button type="button" class="pill tel-rem-preset" data-rem="86400">24h</button>
                    </div>
                  </form>
                  <button class="btn btn-ghost btn-sm w-full" id="tel-btn-force-impact" style="margin-bottom:6px">💥 Potwierdź uderzenie teraz</button>
                  `
                  : ""
              }
              <form id="tel-form-note" style="display:flex;gap:6px;margin-bottom:8px">
                <input class="input" id="tel-note-input" placeholder="Dodaj wpis do historii lotu..." required />
                <button type="submit" class="btn btn-ghost btn-sm">+</button>
              </form>
              <button class="btn btn-danger btn-sm w-full" id="tel-btn-delete">🗑 Usuń pocisk ${tel.isImpact ? "i punkt uderzenia" : tel.isIntercepted ? "i punkt przechwycenia" : ""}</button>
            </div>`
          : ""
      }

      <div class="tel-section">
        <div class="tel-section-title"><span>HISTORIA ZDARZEŃ (${(m.history || []).length})</span></div>
        <div class="timeline">${historyItems || '<div class="muted-text">Brak wpisów.</div>'}</div>
      </div>
    `;

    if (state.auth.is_admin && !replayMode) {
      // Intercept buttons
      body.querySelectorAll("[data-int-fire]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const batId = btn.getAttribute("data-int-fire");
          const outRange = btn.getAttribute("data-out-range") === "1";
          const modeSel = body.querySelector(`[data-int-mode="${batId}"]`);
          const override = modeSel ? modeSel.value : "AUTO";
          if (outRange && !confirm("Pocisk jest poza zasięgiem radaru tej baterii. Wymusić wystrzelenie antyrakiety?")) {
            return;
          }
          try {
            const res = await api(`/api/missiles/${encodeURIComponent(m.id)}/intercept`, {
              method: "POST",
              body: JSON.stringify({
                battery_id: batId,
                override_result: override,
                allow_out_of_range: outRange,
              }),
            });
            upsertMissile(res.missile);
            if (res.success) {
              window.TacticalAudio.interceptSuccess();
              toast(`PRZECHWYCONO! ${m.designation} został zestrzelony.`, "success");
            } else {
              window.TacticalAudio.interceptFail();
              toast(`Pudło! Antyrakieta nie trafiła w ${m.designation}.`, "warning");
            }
            await loadFullState();
            renderTelemetryDrawer(true);
          } catch (err) {
            toast(err.message, "error");
          }
        });
      });

      const durForm = document.getElementById("tel-form-duration");
      if (durForm) {
        durForm.addEventListener("submit", async (e) => {
          e.preventDefault();
          const hrs = parseFloat(document.getElementById("tel-input-hours").value);
          if (!Number.isFinite(hrs) || hrs <= 0) return;
          try {
            const updated = await api(`/api/missiles/${encodeURIComponent(m.id)}`, {
              method: "PATCH",
              body: JSON.stringify({ duration_hours: hrs }),
            });
            upsertMissile(updated);
            toast(`Zmieniono czas lotu ${m.designation} na ${hrs}h.`, "success");
            renderTelemetryDrawer(true);
          } catch (err) {
            toast(err.message, "error");
          }
        });
      }

      body.querySelectorAll(".tel-rem-preset").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const remSec = parseInt(btn.getAttribute("data-rem"), 10);
          try {
            const updated = await api(`/api/missiles/${encodeURIComponent(m.id)}`, {
              method: "PATCH",
              body: JSON.stringify({ remaining_seconds: remSec }),
            });
            upsertMissile(updated);
            toast(`Ustawiono pozostały czas dla ${m.designation}.`, "success");
            renderTelemetryDrawer(true);
          } catch (err) {
            toast(err.message, "error");
          }
        });
      });

      const forceBtn = document.getElementById("tel-btn-force-impact");
      if (forceBtn) {
        forceBtn.addEventListener("click", async () => {
          if (!confirm(`Wymusić natychmiastowe uderzenie pocisku ${m.designation}?`)) return;
          try {
            const updated = await api(`/api/missiles/${encodeURIComponent(m.id)}`, {
              method: "PATCH",
              body: JSON.stringify({ force_impact: true }),
            });
            upsertMissile(updated);
            window.TacticalAudio.impact();
            toast(`Potwierdzono uderzenie: ${m.designation}`, "warning");
            renderTelemetryDrawer(true);
          } catch (err) {
            toast(err.message, "error");
          }
        });
      }

      const noteForm = document.getElementById("tel-form-note");
      if (noteForm) {
        noteForm.addEventListener("submit", async (e) => {
          e.preventDefault();
          const input = document.getElementById("tel-note-input");
          const msg = input.value.trim();
          if (!msg) return;
          try {
            const updated = await api(`/api/missiles/${encodeURIComponent(m.id)}/history`, {
              method: "POST",
              body: JSON.stringify({ message: msg, event: "INTEL" }),
            });
            upsertMissile(updated);
            input.value = "";
            toast("Dodano wpis do historii.", "success");
            renderTelemetryDrawer(true);
          } catch (err) {
            toast(err.message, "error");
          }
        });
      }

      const delBtn = document.getElementById("tel-btn-delete");
      if (delBtn) {
        delBtn.addEventListener("click", () => deleteMissileConfirm(m));
      }
    }
  }

  function renderBatteryDrawer() {
    const b = state.defense.find((x) => x.id === state.selectedBatteryId);
    if (!b) return;
    const dType = getDefenseType(b.type_id);
    const op = getPerson(b.operator_discord_id);
    const opRank = op ? window.getRank(op.rank_code) : null;

    document.getElementById("tel-type-kicker").textContent = `${b.type_id} • ${b.id}`;
    document.getElementById("tel-designation").textContent = `🛡 ${b.name}`;

    const hist = [...(b.history || [])]
      .reverse()
      .map(
        (h) => `<div class="tl-item ev-${esc(h.event)}">
          <div class="tl-head"><span>${esc(eventLabel(h.event))}</span><span>${esc(window.Geo.formatDateTime(h.timestamp))}</span></div>
          <div class="tl-msg">${esc(h.message)}</div>
        </div>`
      )
      .join("");

    const body = document.getElementById("telemetry-body");
    body.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
        <span class="badge ${b.active ? "intercepted" : "neutral"}">${b.active ? "RADAR AKTYWNY" : "TRYB STANDBY"}</span>
        <span class="badge ${factionClass(b.faction)}">${factionLabel(b.faction)}</span>
      </div>

      <div class="tel-grid">
        <div class="tel-stat">
          <div class="tel-stat-lbl">ZASIĘG RADARU</div>
          <div class="tel-stat-val text-cyan">${Math.round(b.range_km)} km</div>
        </div>
        <div class="tel-stat">
          <div class="tel-stat-lbl">SKUTECZNOŚĆ</div>
          <div class="tel-stat-val text-green">${b.success_rate}%</div>
        </div>
        <div class="tel-stat">
          <div class="tel-stat-lbl">POCISKI GOTOWE</div>
          <div class="tel-stat-val">${b.interceptors_left} / ${b.interceptors_max}</div>
        </div>
        <div class="tel-stat">
          <div class="tel-stat-lbl">SYSTEM</div>
          <div class="tel-stat-val">${esc(dType.id)}</div>
        </div>
      </div>

      <div class="tel-section">
        <div class="tel-section-title"><span>POZYCJA</span></div>
        <div style="font-size:0.78rem;color:var(--text-muted)">
          <div><strong>System:</strong> ${esc(dType.name)}</div>
          <div><strong>Współrzędne:</strong> ${b.lat.toFixed(4)}°, ${b.lng.toFixed(4)}°</div>
        </div>
        ${b.notes ? `<div style="margin-top:8px;padding:7px;background:rgba(255,255,255,0.03);border-radius:5px;font-size:0.78rem">${esc(b.notes)}</div>` : ""}
      </div>

      ${
        op
          ? `<div class="tel-section">
              <div class="tel-section-title"><span>OPERATOR BATERII</span></div>
              <div class="op-mini-card">
                ${window.renderRankInsignia(op.rank_code, 34)}
                <div class="op-mini-meta">
                  <strong>${esc(op.display_name)} (${esc(op.callsign)})</strong>
                  <small>${esc(opRank.code)} • ${esc(opRank.pl)}</small>
                </div>
              </div>
            </div>`
          : ""
      }

      ${
        state.auth.is_admin
          ? `<div class="tel-section" style="border-color:rgba(250,204,21,0.35)">
              <div class="tel-section-title" style="color:var(--accent-amber)"><span>ZARZĄDZANIE BATERIĄ</span></div>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:8px">
                <button class="btn btn-defense btn-sm" id="bat-btn-reload">↻ Przeładuj</button>
                <button class="btn btn-ghost btn-sm" id="bat-btn-toggle">${b.active ? "⏸ Standby" : "▶ Aktywuj"}</button>
              </div>
              <form id="bat-form-edit" style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:8px">
                <label class="field"><span>Zasięg (km)</span><input type="number" class="input" id="bat-ed-range" value="${b.range_km}" min="20" max="5000" /></label>
                <label class="field"><span>Szansa (%)</span><input type="number" class="input" id="bat-ed-rate" value="${b.success_rate}" min="1" max="100" /></label>
                <button type="submit" class="btn btn-primary btn-sm" style="grid-column:1/-1">Zapisz parametry</button>
              </form>
              <button class="btn btn-danger btn-sm w-full" id="bat-btn-delete">🗑 Usuń baterię PLOT</button>
            </div>`
          : ""
      }

      <div class="tel-section">
        <div class="tel-section-title"><span>HISTORIA BATERII (${(b.history || []).length})</span></div>
        <div class="timeline">${hist || '<div class="muted-text">Brak wpisów.</div>'}</div>
      </div>
    `;

    if (state.auth.is_admin) {
      document.getElementById("bat-btn-reload").addEventListener("click", async () => {
        try {
          await api(`/api/defense/${encodeURIComponent(b.id)}`, { method: "PATCH", body: JSON.stringify({ reload: true }) });
          toast(`Przeładowano baterię ${b.name}.`, "success");
          await loadFullState();
          renderBatteryDrawer();
        } catch (err) {
          toast(err.message, "error");
        }
      });
      document.getElementById("bat-btn-toggle").addEventListener("click", async () => {
        try {
          await api(`/api/defense/${encodeURIComponent(b.id)}`, { method: "PATCH", body: JSON.stringify({ active: !b.active }) });
          toast(b.active ? "Przełączono baterię w STANDBY." : "Aktywowano radar baterii.", "info");
          await loadFullState();
          renderBatteryDrawer();
        } catch (err) {
          toast(err.message, "error");
        }
      });
      document.getElementById("bat-form-edit").addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          await api(`/api/defense/${encodeURIComponent(b.id)}`, {
            method: "PATCH",
            body: JSON.stringify({
              range_km: parseFloat(document.getElementById("bat-ed-range").value),
              success_rate: parseInt(document.getElementById("bat-ed-rate").value, 10),
            }),
          });
          toast("Zaktualizowano parametry baterii.", "success");
          await loadFullState();
          renderBatteryDrawer();
        } catch (err) {
          toast(err.message, "error");
        }
      });
      document.getElementById("bat-btn-delete").addEventListener("click", async () => {
        if (!confirm(`Usunąć baterię "${b.name}"?`)) return;
        try {
          await api(`/api/defense/${encodeURIComponent(b.id)}`, { method: "DELETE" });
          closeTelemetry();
          toast(`Usunięto baterię ${b.name}.`, "success");
          await loadFullState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    }
  }

  async function deleteMissileConfirm(m) {
    if (!confirm(`Czy na pewno usunąć pocisk "${m.designation}" wraz z jego historią i punktem uderzenia na mapie?`)) {
      return;
    }
    try {
      await api(`/api/missiles/${encodeURIComponent(m.id)}`, { method: "DELETE" });
      state.missiles = state.missiles.filter((x) => x.id !== m.id);
      if (state.selectedMissileId === m.id) closeTelemetry();
      refreshAllViews();
      toast(`Usunięto pocisk ${m.designation}.`, "success");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  // ---------- Launch Modal ----------

  function openLaunchModal() {
    if (!state.launchOrigin || !state.launchTarget) return;
    const o = state.launchOrigin;
    const t = state.launchTarget;
    const dist = window.Geo.haversineKm(o.lat, o.lng, t.lat, t.lng);
    const defaultHrs = state.settings.default_flight_hours || 24;

    document.getElementById("lm-origin-coords").textContent = `${o.lat.toFixed(3)}°, ${o.lng.toFixed(3)}°`;
    document.getElementById("lm-target-coords").textContent = `${t.lat.toFixed(3)}°, ${t.lng.toFixed(3)}°`;
    document.getElementById("lm-distance-km").textContent = `${dist.toFixed(0)} km`;
    document.getElementById("lm-designation").value = `ICBM-${String(state.missiles.length + 1).padStart(2, "0")}`;
    document.getElementById("lm-origin-label").value = `Baza (${o.lat.toFixed(1)}°, ${o.lng.toFixed(1)}°)`;
    document.getElementById("lm-target-label").value = `Sektor (${t.lat.toFixed(1)}°, ${t.lng.toFixed(1)}°)`;
    document.getElementById("lm-duration-hours").value = defaultHrs;
    document.getElementById("lm-notes").value = "";

    const typeSel = document.getElementById("lm-type");
    typeSel.innerHTML = (state.settings.missile_types || [])
      .map((mt) => `<option value="${esc(mt.id)}">${esc(mt.name)}</option>`)
      .join("");

    const opSel = document.getElementById("lm-operator");
    opSel.innerHTML = state.personnel
      .map((p) => {
        const r = window.getRank(p.rank_code);
        return `<option value="${esc(p.discord_id)}">${esc(r.code)} ${esc(p.display_name)} (${esc(p.callsign)})</option>`;
      })
      .join("");

    document.getElementById("modal-launch").classList.remove("hidden");
  }

  function closeLaunchModal(keepMode = false) {
    document.getElementById("modal-launch").classList.add("hidden");
    if (!keepMode) cancelLaunchMode();
  }

  // ---------- Air Defense Deployment Modal ----------

  function openDefenseModal() {
    if (!state.defensePendingCoords) return;
    const { lat, lng } = state.defensePendingCoords;
    document.getElementById("df-coords").textContent = `${lat.toFixed(4)}°, ${lng.toFixed(4)}°`;
    document.getElementById("df-name").value = `Bateria PLOT-${String(state.defense.length + 1).padStart(2, "0")}`;
    document.getElementById("df-notes").value = "";

    const typeSel = document.getElementById("df-type");
    const types = state.settings.defense_types || [];
    typeSel.innerHTML = types.map((dt) => `<option value="${esc(dt.id)}">${esc(dt.name)}</option>`).join("");

    const applyTypeDefaults = () => {
      const dt = getDefenseType(typeSel.value);
      document.getElementById("df-range").value = dt.range_km;
      document.getElementById("df-rate").value = dt.success_rate;
      document.getElementById("df-ammo").value = dt.interceptors_max;
      document.getElementById("df-faction").value = dt.id === "S-400" ? "OPFOR" : "COALITION";
    };
    typeSel.onchange = applyTypeDefaults;
    applyTypeDefaults();

    const opSel = document.getElementById("df-operator");
    opSel.innerHTML = state.personnel
      .map((p) => {
        const r = window.getRank(p.rank_code);
        return `<option value="${esc(p.discord_id)}">${esc(r.code)} ${esc(p.display_name)} (${esc(p.callsign)})</option>`;
      })
      .join("");

    document.getElementById("modal-defense").classList.remove("hidden");
  }

  function closeDefenseModal() {
    document.getElementById("modal-defense").classList.add("hidden");
    cancelDefensePlaceMode();
  }

  // ---------- Replay / War Timeline Engine ----------

  function rebuildReplayTimeline() {
    const events = [];
    let minMs = Infinity;
    let maxMs = -Infinity;
    const nowMs = serverNowMs();

    for (const m of state.missiles) {
      const lMs = Date.parse(m.launched_at);
      if (!Number.isNaN(lMs)) {
        minMs = Math.min(minMs, lMs);
        maxMs = Math.max(maxMs, lMs);
        events.push({ ts: lMs, kind: "launch", label: `START: ${m.designation} (${m.origin.label} → ${m.target.label})` });
      }
      if (m.intercepted_at) {
        const intMs = Date.parse(m.intercepted_at);
        if (!Number.isNaN(intMs)) {
          maxMs = Math.max(maxMs, intMs);
          events.push({ ts: intMs, kind: "intercept", label: `PRZECHWYCONO: ${m.designation} (${m.intercept?.battery_name || "PLOT"})` });
        }
      } else if (m.impact_at) {
        const impMs = Date.parse(m.impact_at);
        if (!Number.isNaN(impMs)) {
          maxMs = Math.max(maxMs, impMs);
          events.push({ ts: impMs, kind: "impact", label: `UDERZENIE: ${m.designation} (${m.target.label})` });
        }
      }
    }

    if (!Number.isFinite(minMs)) {
      minMs = nowMs - 3600 * 1000;
      maxMs = nowMs + 3600 * 1000;
    } else {
      minMs -= 15 * 60 * 1000;
      maxMs = Math.max(maxMs, nowMs) + 15 * 60 * 1000;
    }

    events.sort((a, b) => a.ts - b.ts);
    state.replay.startMs = minMs;
    state.replay.endMs = maxMs;
    state.replay.events = events;

    const markersEl = document.getElementById("replay-markers");
    const span = Math.max(1, maxMs - minMs);
    markersEl.innerHTML = events
      .map((ev) => {
        const pct = Math.max(0, Math.min(100, ((ev.ts - minMs) / span) * 100));
        return `<span class="replay-dot ev-${ev.kind}" style="left:${pct.toFixed(2)}%" title="${esc(ev.label)}"></span>`;
      })
      .join("");

    document.getElementById("replay-start-lbl").textContent = window.Geo.formatDateTime(new Date(minMs).toISOString());
    document.getElementById("replay-end-lbl").textContent = window.Geo.formatDateTime(new Date(maxMs).toISOString());
  }

  function updateReplayHud() {
    const { startMs, endMs, currentMs, events, playing } = state.replay;
    const span = Math.max(1, endMs - startMs);
    const ratio = Math.max(0, Math.min(1, (currentMs - startMs) / span));
    document.getElementById("replay-scrubber").value = String(Math.round(ratio * 1000));
    document.getElementById("replay-clock").textContent = window.Geo.formatDateTime(new Date(currentMs).toISOString());
    document.getElementById("btn-replay-play").textContent = playing ? "⏸ PAUZA" : "▶ ODTWARZAJ";

    let latest = null;
    for (const ev of events) {
      if (ev.ts <= currentMs) latest = ev;
      else break;
    }
    document.getElementById("replay-event-feed").textContent = latest
      ? `${window.Geo.formatUtcShort(new Date(latest.ts).toISOString())} — ${latest.label}`
      : "Oczekiwanie na pierwszy start kampanii...";
  }

  function startReplay() {
    cancelLaunchMode();
    cancelDefensePlaceMode();
    switchView("map");
    rebuildReplayTimeline();
    state.replay.active = true;
    state.replay.playing = true;
    state.replay.currentMs = state.replay.startMs;
    document.body.classList.add("replay-active");
    document.getElementById("replay-dock").classList.remove("hidden");
    document.getElementById("btn-toggle-replay").classList.add("active");
    updateReplayHud();
    if (state.selectedMissileId) renderTelemetryDrawer(true);
    refreshAllViews();

    if (replayTimer) clearInterval(replayTimer);
    replayTimer = setInterval(() => {
      if (!state.replay.active || !state.replay.playing) return;
      state.replay.currentMs += state.replay.speed * 200; // tick every 200ms
      if (state.replay.currentMs >= state.replay.endMs) {
        state.replay.currentMs = state.replay.endMs;
        state.replay.playing = false;
      }
      updateReplayHud();
      updateGlobalDefconAndKpis();
      renderMapMissileList();
      syncMapMissiles();
      if (state.selectedMissileId) renderTelemetryDrawer(false);
    }, 200);
  }

  function stopReplay() {
    state.replay.active = false;
    state.replay.playing = false;
    if (replayTimer) {
      clearInterval(replayTimer);
      replayTimer = null;
    }
    document.body.classList.remove("replay-active");
    document.getElementById("replay-dock").classList.add("hidden");
    document.getElementById("btn-toggle-replay").classList.remove("active");
    if (state.selectedMissileId) renderTelemetryDrawer(true);
    refreshAllViews();
  }

  // ---------- Personnel View ----------

  function renderPersonnelView() {
    const q = (document.getElementById("personnel-search").value || "").toLowerCase().trim();
    const fac = document.getElementById("personnel-faction-filter").value;
    const cat = document.getElementById("personnel-cat-filter").value;

    const sorted = [...state.personnel].sort((a, b) => window.getRank(b.rank_code).order - window.getRank(a.rank_code).order);
    const filtered = sorted.filter((p) => {
      const r = window.getRank(p.rank_code);
      if (fac !== "ALL" && p.faction !== fac) return false;
      if (cat !== "ALL" && r.category !== cat) return false;
      if (q) {
        const hay = `${p.display_name} ${p.callsign} ${p.discord_id} ${p.unit} ${r.name} ${r.pl} ${r.code}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    document.getElementById("personnel-summary-badges").innerHTML = `
      <span class="stat-chip">ŁĄCZNIE: <strong>${state.personnel.length}</strong></span>
      <span class="stat-chip text-cyan">WIDOCZNI: <strong>${filtered.length}</strong></span>
    `;

    const grid = document.getElementById("personnel-grid");
    if (!filtered.length) {
      grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1">Brak osób pasujących do filtra.</div>`;
      return;
    }

    grid.innerHTML = filtered
      .map((p) => {
        const r = window.getRank(p.rank_code);
        const isOwner = p.discord_id === state.settings.owner_discord_id;
        const avatar = p.avatar_url
          ? `<img class="person-avatar-lg" src="${esc(p.avatar_url)}" alt="${esc(p.display_name)}" />`
          : `<div class="person-avatar-lg">${esc((p.display_name || "?").slice(0, 2).toUpperCase())}</div>`;
        return `
          <div class="person-card ${isOwner ? "is-owner" : ""}">
            <div class="person-top">
              ${window.renderRankInsignia(p.rank_code, 46)}
              ${avatar}
              <div class="person-info">
                <div class="person-name">${esc(p.display_name)} ${isOwner ? "👑" : ""}</div>
                <div class="person-callsign">${esc(p.callsign || "BRAK CALLSIGN")}</div>
              </div>
            </div>
            <div class="person-rank-line">
              <span><strong>${esc(r.name)}</strong> (${esc(r.pl)})</span>
              <span class="badge active">${esc(r.grade)} • ${esc(r.code)}</span>
            </div>
            <div style="font-size:0.8rem;color:var(--text-muted)">
              ${esc(p.unit || "Brak przydziału")}
            </div>
            ${p.notes ? `<div style="font-size:0.76rem;color:var(--text-dim);line-height:1.35">${esc(p.notes)}</div>` : ""}
            <div class="person-meta">
              <span class="badge ${factionClass(p.faction)}">${factionLabel(p.faction)}</span>
              <span class="badge ${p.status === "DEPLOYED" ? "deployed" : "active"}">${statusLabel(p.status)}</span>
              <button class="discord-id-copy" data-copy-id="${esc(p.discord_id)}" title="Kopiuj Discord ID">ID: ${esc(p.discord_id)}</button>
            </div>
          </div>
        `;
      })
      .join("");

    grid.querySelectorAll(".discord-id-copy").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-copy-id");
        navigator.clipboard?.writeText(id).then(() => toast(`Skopiowano Discord ID: ${id}`, "info"));
      });
    });
  }

  // ---------- History View ----------

  function renderHistoryView() {
    const q = (document.getElementById("history-search").value || "").toLowerCase().trim();
    const st = document.getElementById("history-status-filter").value;
    const nowMs = serverNowMs();
    const thresholds = state.settings.defcon_thresholds_km;

    const filtered = state.missiles.filter((m) => {
      if (st !== "ALL" && m.status !== st) return false;
      if (q) {
        const histText = (m.history || []).map((h) => h.message).join(" ");
        const hay = `${m.id} ${m.designation} ${m.origin.label} ${m.target.label} ${m.notes} ${histText}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const inflight = state.missiles.filter((m) => m.status === "IN_FLIGHT").length;
    const impacts = state.missiles.filter((m) => m.status === "IMPACT").length;
    const intercepted = state.missiles.filter((m) => m.status === "INTERCEPTED").length;
    document.getElementById("history-summary-badges").innerHTML = `
      <span class="stat-chip">WSZYSTKIE: <strong>${state.missiles.length}</strong></span>
      <span class="stat-chip text-cyan">W LOCIE: <strong>${inflight}</strong></span>
      <span class="stat-chip text-red">UDERZEŃ: <strong>${impacts}</strong></span>
      <span class="stat-chip text-green">PRZECHWYC.: <strong>${intercepted}</strong></span>
    `;

    const listEl = document.getElementById("history-list");
    if (!filtered.length) {
      listEl.innerHTML = `<div class="empty-state">Brak wpisów w historii.</div>`;
      return;
    }

    listEl.innerHTML = filtered
      .map((m) => {
        const tel = window.Geo.computeTelemetry(m, getMissileType(m.missile_type_id), nowMs, thresholds);
        const tl = [...(m.history || [])]
          .reverse()
          .map(
            (h) => `<div class="tl-item ev-${esc(h.event)}">
              <div class="tl-head"><span>${esc(eventLabel(h.event))}</span><span>${esc(window.Geo.formatDateTime(h.timestamp))}</span></div>
              <div class="tl-msg">${esc(h.message)}</div>
            </div>`
          )
          .join("");

        const cardCls = tel.isIntercepted ? "is-intercepted" : tel.isImpact ? "is-impact" : "";
        const bCls = tel.isIntercepted ? "intercepted" : tel.isImpact ? "impact" : tel.defcon.css;
        const bTxt = tel.isIntercepted ? "PRZECHWYCONY" : tel.isImpact ? "UDERZENIE" : tel.defcon.code;

        return `
          <div class="history-card ${cardCls}">
            <div class="hc-top">
              <div>
                <div class="hc-title">
                  <span>${esc(m.designation)}</span>
                  <span class="badge ${bCls}">${bTxt}</span>
                  <span class="badge ${factionClass(m.faction)}">${factionLabel(m.faction)}</span>
                </div>
                <div class="hc-meta">
                  <span>ID: <strong>${esc(m.id)}</strong></span>
                  <span>${esc(m.origin.label)} → ${esc(m.target.label)}</span>
                  <span>Dystans: <strong>${Math.round(tel.totalDistKm)} km</strong></span>
                  <span>Czas lotu: <strong>${window.Geo.formatDurationShort(m.duration_seconds)}</strong></span>
                  <span>Start: ${esc(window.Geo.formatDateTime(m.launched_at))}</span>
                  <span>ETA: ${esc(window.Geo.formatDateTime(m.impact_at))}</span>
                </div>
              </div>
              <div class="hc-actions">
                <button class="btn btn-ghost btn-sm" data-jump-id="${esc(m.id)}">◎ Pokaż na mapie</button>
                ${state.auth.is_admin ? `<button class="btn btn-danger btn-sm" data-del-id="${esc(m.id)}">🗑 Usuń</button>` : ""}
              </div>
            </div>
            <div class="timeline">${tl}</div>
          </div>
        `;
      })
      .join("");

    listEl.querySelectorAll("[data-jump-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-jump-id");
        switchView("map");
        selectMissile(id, true);
      });
    });

    listEl.querySelectorAll("[data-del-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const m = state.missiles.find((x) => x.id === btn.getAttribute("data-del-id"));
        if (m) deleteMissileConfirm(m);
      });
    });
  }

  // ---------- Admin View ----------

  function renderAuthControls() {
    const slot = document.getElementById("auth-slot");
    const adminIcon = document.getElementById("nav-admin-icon");
    const adminMapActions = document.getElementById("admin-map-actions");
    const syncBtn = document.getElementById("btn-sync-discord");

    if (state.auth.is_admin) {
      adminIcon.textContent = "🔓";
      adminMapActions.classList.remove("hidden");
      if (state.auth.discord_bot_enabled) syncBtn.classList.remove("hidden");
      else syncBtn.classList.add("hidden");
    } else {
      adminIcon.textContent = "🔒";
      adminMapActions.classList.add("hidden");
      syncBtn.classList.add("hidden");
    }

    if (state.auth.authenticated && state.auth.user) {
      const u = state.auth.user;
      const name = u.global_name || u.username || u.discord_id;
      const av = u.avatar_url
        ? `<img class="user-avatar" src="${esc(u.avatar_url)}" alt="">`
        : `<span class="user-avatar">${esc(name.slice(0, 1).toUpperCase())}</span>`;
      slot.innerHTML = `<div class="user-chip ${state.auth.is_admin ? "is-admin" : ""}" id="btn-user-menu" title="Kliknij, aby wylogować">
        ${av}
        <span>${esc(name)}${state.auth.is_admin ? " • ADMIN" : ""}</span>
      </div>`;
      document.getElementById("btn-user-menu").addEventListener("click", openAuthModal);
    } else {
      slot.innerHTML = `<button class="btn-auth" id="btn-open-auth">ZALOGUJ</button>`;
      document.getElementById("btn-open-auth").addEventListener("click", openAuthModal);
    }
  }

  function renderAdminAuthArea(container) {
    if (state.auth.authenticated && !state.auth.is_admin) {
      container.innerHTML = `
        <div class="auth-info-box" style="margin-top:14px">
          Jesteś zalogowany jako <strong>${esc(state.auth.user.global_name || state.auth.user.username)}</strong>
          (ID: <code>${esc(state.auth.user.discord_id)}</code>).<br/>
          To konto nie posiada uprawnień właściciela (wymagane ID: <code>${esc(state.auth.owner_discord_id)}</code>).
        </div>
        <div style="margin-top:12px">
          <button class="btn btn-danger w-full" id="btn-do-logout">Wyloguj</button>
        </div>
      `;
      container.querySelector("#btn-do-logout").addEventListener("click", doLogout);
      return;
    }

    if (state.auth.authenticated && state.auth.is_admin) {
      container.innerHTML = `
        <div class="auth-info-box">
          Zalogowano jako administrator (Discord ID: <code>${esc(state.auth.user.discord_id)}</code>).<br/>
          Tryb logowania: <strong>${state.auth.mode === "discord" ? "Discord OAuth2" : "Lokalny token setup"}</strong>.
        </div>
        <div style="margin-top:12px;display:flex;gap:8px">
          <button class="btn btn-danger w-full" id="btn-do-logout">Wyloguj z panelu admina</button>
        </div>
      `;
      container.querySelector("#btn-do-logout").addEventListener("click", doLogout);
      return;
    }

    if (state.auth.mode === "discord") {
      container.innerHTML = `
        <div class="auth-info-box" style="margin-top:12px">
          Zaloguj się przez Discord. Dostęp do panelu administratora zostanie automatycznie przyznany tylko właścicielowi o ID <code>${esc(state.auth.owner_discord_id)}</code>.
        </div>
        <a class="btn btn-discord w-full" style="margin-top:12px" href="/api/auth/discord">
          Zaloguj przez Discord
        </a>
      `;
    } else {
      container.innerHTML = `
        <div class="auth-info-box" style="margin-top:12px">
          <strong>Tryb lokalny (setup):</strong> w pliku <code>.env</code> nie wpisano jeszcze danych Discord OAuth2.<br/>
          Wpisz jednorazowy <strong>Token Admina</strong> wyświetlony w konsoli serwera (zapisany też w <code>data/.local_admin_token</code>).
        </div>
        <form id="form-local-auth" style="display:flex;flex-direction:column;gap:10px;margin-top:12px">
          <input class="input" type="password" name="token" placeholder="Wpisz token administratora z konsoli..." required autocomplete="off" />
          <button type="submit" class="btn btn-primary w-full">Odblokuj panel admina</button>
        </form>
      `;
      container.querySelector("#form-local-auth").addEventListener("submit", async (e) => {
        e.preventDefault();
        const token = e.target.token.value.trim();
        try {
          await api("/api/auth/local", {
            method: "POST",
            body: JSON.stringify({ token }),
          });
          toast("Zalogowano jako administrator!", "success");
          document.getElementById("modal-auth").classList.add("hidden");
          await loadFullState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    }
  }

  function openAuthModal() {
    renderAdminAuthArea(document.getElementById("auth-modal-body"));
    document.getElementById("modal-auth").classList.remove("hidden");
  }

  async function doLogout() {
    await api("/api/auth/logout", { method: "POST" });
    cancelLaunchMode();
    document.getElementById("modal-auth").classList.add("hidden");
    toast("Wylogowano.", "info");
    await loadFullState();
  }

  function renderAdminView() {
    document.getElementById("locked-owner-id").textContent = state.settings.owner_discord_id;
    document.getElementById("admin-owner-id").textContent = state.settings.owner_discord_id;
    const locked = document.getElementById("admin-locked");
    const content = document.getElementById("admin-content");

    if (!state.auth.is_admin) {
      locked.classList.remove("hidden");
      content.classList.add("hidden");
      renderAdminAuthArea(document.getElementById("admin-locked-auth-area"));
      return;
    }

    locked.classList.add("hidden");
    content.classList.remove("hidden");

    // Populate Add Person rank select once
    const addRankSel = document.getElementById("add-person-rank");
    if (!addRankSel.options.length) {
      addRankSel.innerHTML = window.buildRankOptionsHtml("PVT");
    }

    // Personnel table
    const pTbody = document.querySelector("#admin-personnel-table tbody");
    const sorted = [...state.personnel].sort((a, b) => window.getRank(b.rank_code).order - window.getRank(a.rank_code).order);
    pTbody.innerHTML = sorted
      .map((p) => {
        const isOwner = p.discord_id === state.settings.owner_discord_id;
        return `<tr data-did="${esc(p.discord_id)}">
          <td class="insignia-cell">${window.renderRankInsignia(p.rank_code, 34)}</td>
          <td>
            <input class="input input-sm" data-field="display_name" value="${esc(p.display_name)}" style="min-width:130px;margin-bottom:3px" />
            <input class="input input-sm" data-field="callsign" value="${esc(p.callsign)}" placeholder="Callsign" style="font-family:var(--font-mono);font-size:0.74rem" />
          </td>
          <td style="font-family:var(--font-mono);font-size:0.74rem;color:var(--text-muted)">${esc(p.discord_id)}${isOwner ? " 👑" : ""}</td>
          <td><select class="input" data-field="rank_code" style="min-width:210px">${window.buildRankOptionsHtml(p.rank_code)}</select></td>
          <td><input class="input" data-field="unit" value="${esc(p.unit)}" style="min-width:140px" /></td>
          <td>
            <select class="input" data-field="faction" style="min-width:110px">
              <option value="COALITION" ${p.faction === "COALITION" ? "selected" : ""}>Koalicja</option>
              <option value="OPFOR" ${p.faction === "OPFOR" ? "selected" : ""}>OPFOR</option>
              <option value="NEUTRAL" ${p.faction === "NEUTRAL" ? "selected" : ""}>Neutralni</option>
            </select>
          </td>
          <td>
            <select class="input" data-field="status" style="min-width:105px">
              <option value="ACTIVE" ${p.status === "ACTIVE" ? "selected" : ""}>Aktywny</option>
              <option value="DEPLOYED" ${p.status === "DEPLOYED" ? "selected" : ""}>W terenie</option>
              <option value="RESERVE" ${p.status === "RESERVE" ? "selected" : ""}>Rezerwa</option>
              <option value="KIA" ${p.status === "KIA" ? "selected" : ""}>KIA</option>
              <option value="MIA" ${p.status === "MIA" ? "selected" : ""}>MIA</option>
              <option value="OFFLINE" ${p.status === "OFFLINE" ? "selected" : ""}>Offline</option>
            </select>
          </td>
          <td style="white-space:nowrap">
            <button class="btn btn-primary btn-sm" data-save-did="${esc(p.discord_id)}">Zapisz</button>
            ${!isOwner ? `<button class="btn btn-danger btn-sm" data-del-did="${esc(p.discord_id)}">✕</button>` : ""}
          </td>
        </tr>`;
      })
      .join("");

    pTbody.querySelectorAll("select[data-field='rank_code']").forEach((sel) => {
      sel.addEventListener("change", () => {
        const cell = sel.closest("tr").querySelector(".insignia-cell");
        if (cell) cell.innerHTML = window.renderRankInsignia(sel.value, 34);
      });
    });

    pTbody.querySelectorAll("[data-save-did]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const did = btn.getAttribute("data-save-did");
        const tr = btn.closest("tr");
        const payload = {};
        tr.querySelectorAll("[data-field]").forEach((inp) => {
          payload[inp.getAttribute("data-field")] = inp.value;
        });
        try {
          await api(`/api/personnel/${encodeURIComponent(did)}`, {
            method: "PUT",
            body: JSON.stringify(payload),
          });
          toast("Zapisano zmiany w personelu i stopniu.", "success");
          await loadFullState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    });

    pTbody.querySelectorAll("[data-del-did]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const did = btn.getAttribute("data-del-did");
        if (!confirm(`Usunąć osobę o Discord ID ${did}?`)) return;
        try {
          await api(`/api/personnel/${encodeURIComponent(did)}`, { method: "DELETE" });
          toast("Usunięto wpis z konfiguracji.", "success");
          await loadFullState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    });

    // Missiles table
    const mTbody = document.querySelector("#admin-missiles-table tbody");
    const nowMs = serverNowMs();
    mTbody.innerHTML = state.missiles.length
      ? state.missiles
          .map((m) => {
            const tel = window.Geo.computeTelemetry(m, getMissileType(m.missile_type_id), nowMs, state.settings.defcon_thresholds_km);
            return `<tr>
              <td><strong>${esc(m.designation)}</strong><br/><small style="font-family:var(--font-mono);color:var(--text-dim)">${esc(m.id)}</small></td>
              <td><span class="badge ${tel.isImpact ? "impact" : tel.defcon.css}">${tel.isImpact ? "UDERZENIE" : tel.defcon.code}</span></td>
              <td style="font-size:0.76rem">${esc(m.origin.label)} → ${esc(m.target.label)}</td>
              <td style="font-family:var(--font-mono);font-size:0.78rem">${Math.round(tel.totalDistKm)} km</td>
              <td style="font-family:var(--font-mono);font-size:0.78rem">${tel.isImpact ? "—" : window.Geo.formatCountdown(tel.remainingSec)}</td>
              <td>
                ${
                  tel.isImpact
                    ? `<span class="muted-text">${window.Geo.formatDurationShort(m.duration_seconds)}</span>`
                    : `<div style="display:flex;gap:4px;align-items:center">
                        <input type="number" step="0.25" min="0.01" class="input" style="width:76px;padding:4px 6px" value="${(m.duration_seconds / 3600).toFixed(2).replace(/\.00$/, "")}" data-dur-input="${esc(m.id)}" />
                        <button class="btn btn-primary btn-sm" data-dur-save="${esc(m.id)}">h</button>
                      </div>`
                }
              </td>
              <td style="white-space:nowrap">
                <button class="btn btn-ghost btn-sm" data-adm-jump="${esc(m.id)}">◎</button>
                <button class="btn btn-danger btn-sm" data-adm-del="${esc(m.id)}">🗑</button>
              </td>
            </tr>`;
          })
          .join("")
      : `<tr><td colspan="7" style="text-align:center;color:var(--text-dim);padding:18px">Brak pocisków w systemie.</td></tr>`;

    mTbody.querySelectorAll("[data-dur-save]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-dur-save");
        const inp = mTbody.querySelector(`[data-dur-input="${id}"]`);
        const hrs = parseFloat(inp.value);
        if (!Number.isFinite(hrs) || hrs <= 0) return;
        try {
          await api(`/api/missiles/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: JSON.stringify({ duration_hours: hrs }),
          });
          toast(`Zaktualizowano czas lotu na ${hrs}h.`, "success");
          await loadFullState();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    });

    mTbody.querySelectorAll("[data-adm-jump]").forEach((btn) => {
      btn.addEventListener("click", () => {
        switchView("map");
        selectMissile(btn.getAttribute("data-adm-jump"), true);
      });
    });

    mTbody.querySelectorAll("[data-adm-del]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const m = state.missiles.find((x) => x.id === btn.getAttribute("data-adm-del"));
        if (m) deleteMissileConfirm(m);
      });
    });

    // Defense table
    const dTbody = document.querySelector("#admin-defense-table tbody");
    if (dTbody) {
      dTbody.innerHTML = state.defense.length
        ? state.defense
            .map(
              (b) => `<tr>
                <td><strong>🛡 ${esc(b.name)}</strong><br/><small style="font-family:var(--font-mono);color:var(--text-dim)">${esc(b.id)}</small></td>
                <td><span class="badge neutral">${esc(b.type_id)}</span> <span class="badge ${factionClass(b.faction)}">${factionLabel(b.faction)}</span></td>
                <td style="font-family:var(--font-mono);font-size:0.74rem">${b.lat.toFixed(2)}°, ${b.lng.toFixed(2)}°</td>
                <td style="font-family:var(--font-mono)">${Math.round(b.range_km)} km</td>
                <td style="font-family:var(--font-mono)">${b.success_rate}%</td>
                <td style="font-family:var(--font-mono)">${b.interceptors_left}/${b.interceptors_max}</td>
                <td><span class="badge ${b.active ? "intercepted" : "neutral"}">${b.active ? "AKTYWNA" : "STANDBY"}</span></td>
                <td style="white-space:nowrap">
                  <button class="btn btn-defense btn-sm" data-def-reload="${esc(b.id)}" title="Przeładuj amunicję">↻</button>
                  <button class="btn btn-ghost btn-sm" data-def-toggle="${esc(b.id)}" title="Aktywuj / Standby">${b.active ? "⏸" : "▶"}</button>
                  <button class="btn btn-ghost btn-sm" data-def-jump="${esc(b.id)}" title="Pokaż na mapie">◎</button>
                  <button class="btn btn-danger btn-sm" data-def-del="${esc(b.id)}" title="Usuń">🗑</button>
                </td>
              </tr>`
            )
            .join("")
        : `<tr><td colspan="8" style="text-align:center;color:var(--text-dim);padding:18px">Brak rozmieszczonych baterii PLOT.</td></tr>`;

      dTbody.querySelectorAll("[data-def-reload]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = btn.getAttribute("data-def-reload");
          try {
            await api(`/api/defense/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ reload: true }) });
            toast("Przeładowano baterię.", "success");
            await loadFullState();
          } catch (err) { toast(err.message, "error"); }
        });
      });
      dTbody.querySelectorAll("[data-def-toggle]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = btn.getAttribute("data-def-toggle");
          const b = state.defense.find((x) => x.id === id);
          if (!b) return;
          try {
            await api(`/api/defense/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ active: !b.active }) });
            await loadFullState();
          } catch (err) { toast(err.message, "error"); }
        });
      });
      dTbody.querySelectorAll("[data-def-jump]").forEach((btn) => {
        btn.addEventListener("click", () => {
          switchView("map");
          selectBattery(btn.getAttribute("data-def-jump"), true);
        });
      });
      dTbody.querySelectorAll("[data-def-del]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = btn.getAttribute("data-def-del");
          if (!confirm("Usunąć tę baterię obrony przeciwrakietowej?")) return;
          try {
            await api(`/api/defense/${encodeURIComponent(id)}`, { method: "DELETE" });
            toast("Usunięto baterię PLOT.", "success");
            await loadFullState();
          } catch (err) { toast(err.message, "error"); }
        });
      });
    }

    // Settings inputs
    document.getElementById("set-server-name").value = state.settings.server_name || "";
    document.getElementById("set-server-subtitle").value = state.settings.server_subtitle || "";
    document.getElementById("set-default-hours").value = state.settings.default_flight_hours ?? 24;
    document.getElementById("set-owner-id").value = state.settings.owner_discord_id || "";
    const th = state.settings.defcon_thresholds_km || { defcon_1: 800, defcon_2: 2500, defcon_3: 6000 };
    document.getElementById("set-d1").value = th.defcon_1;
    document.getElementById("set-d2").value = th.defcon_2;
    document.getElementById("set-d3").value = th.defcon_3;
  }

  // ---------- View & Sync ----------

  function switchView(viewName) {
    state.activeView = viewName;
    document.querySelectorAll(".nav-btn").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-view") === viewName);
    });
    document.querySelectorAll(".view").forEach((v) => {
      v.classList.toggle("active", v.id === `view-${viewName}`);
    });
    if (viewName === "map" && map) {
      setTimeout(() => map.invalidateSize(), 60);
    }
    if (viewName === "personnel") renderPersonnelView();
    if (viewName === "history") renderHistoryView();
    if (viewName === "admin") renderAdminView();
  }

  function upsertMissile(missile) {
    const idx = state.missiles.findIndex((m) => m.id === missile.id);
    if (idx >= 0) state.missiles[idx] = missile;
    else state.missiles.unshift(missile);
    refreshAllViews();
  }

  function applySettingsToChrome() {
    document.getElementById("ui-server-name").textContent = state.settings.server_name || "DOWÓDZTWO OPERACYJNE";
    document.getElementById("ui-server-subtitle").textContent = state.settings.server_subtitle || "";
    document.title = `${state.settings.server_name || "Dowództwo Operacyjne"} — System Rakietowy`;
  }

  function refreshAllViews() {
    applySettingsToChrome();
    renderAuthControls();
    updateGlobalDefconAndKpis();
    renderMapMissileList();
    syncDefenseLayer();
    syncMapMissiles();
    if (state.replay.active) {
      rebuildReplayTimeline();
      updateReplayHud();
    }
    if (state.selectedMissileId) {
      if (state.missiles.some((m) => m.id === state.selectedMissileId)) {
        renderTelemetryDrawer(false);
      } else {
        closeTelemetry();
      }
    } else if (state.selectedBatteryId) {
      if (!state.defense.some((b) => b.id === state.selectedBatteryId)) {
        closeTelemetry();
      }
    }
    if (state.activeView === "personnel") renderPersonnelView();
    if (state.activeView === "history") renderHistoryView();
    if (state.activeView === "admin") renderAdminView();
  }

  async function loadFullState() {
    try {
      const data = await api("/api/state");
      syncClock(data.server_time);
      state.settings = data.settings;
      state.personnel = data.personnel;
      state.missiles = data.missiles;
      state.defense = data.defense || [];
      state.auth = data.auth;
      refreshAllViews();
    } catch (err) {
      toast(`Błąd ładowania danych: ${err.message}`, "error");
    }
  }

  let pollTimer = null;
  let sseFailures = 0;

  function startPollingFallback() {
    if (pollTimer) return;
    const ind = document.getElementById("conn-indicator");
    ind.classList.remove("offline");
    ind.querySelector(".conn-txt").textContent = "SYNC";
    pollTimer = setInterval(async () => {
      if (document.hidden) return;
      try {
        const prevMap = new Map(state.missiles.map((m) => [m.id, m.status]));
        const data = await api("/api/state");
        syncClock(data.server_time);
        state.settings = data.settings;
        state.personnel = data.personnel;
        state.defense = data.defense || [];
        state.auth = data.auth;

        for (const m of data.missiles || []) {
          const prev = prevMap.get(m.id);
          if (!prev && state.missiles.length > 0) {
            window.TacticalAudio.launch();
            toast(`Wykryto start pocisku: ${m.designation}`, "warning");
          } else if (prev === "IN_FLIGHT" && m.status === "IMPACT") {
            window.TacticalAudio.impact();
            toast(`POTWIERDZONO UDERZENIE: ${m.designation}!`, "error");
          } else if (prev === "IN_FLIGHT" && m.status === "INTERCEPTED") {
            window.TacticalAudio.interceptSuccess();
            toast(`PRZECHWYCONO: ${m.designation}!`, "success");
          }
        }
        state.missiles = data.missiles || [];
        // Don't clobber admin table inputs while user is editing inside Admin tab
        applySettingsToChrome();
        renderAuthControls();
        updateGlobalDefconAndKpis();
        if (!state.replay.active) {
          renderMapMissileList();
          syncDefenseLayer();
          syncMapMissiles();
          if (state.selectedMissileId) renderTelemetryDrawer(false);
        }
      } catch {
        ind.classList.add("offline");
      }
    }, 5000);
  }

  function connectSSE() {
    const ind = document.getElementById("conn-indicator");
    if (eventSource) {
      eventSource.close();
    }
    if (typeof EventSource === "undefined") {
      startPollingFallback();
      return;
    }
    eventSource = new EventSource("/api/events");
    eventSource.onopen = () => {
      sseFailures = 0;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      ind.classList.remove("offline");
      ind.querySelector(".conn-txt").textContent = "LIVE";
    };
    eventSource.onerror = () => {
      sseFailures += 1;
      if (eventSource && (eventSource.readyState === EventSource.CLOSED || sseFailures >= 2)) {
        eventSource.close();
        eventSource = null;
        startPollingFallback();
        return;
      }
      ind.classList.add("offline");
      ind.querySelector(".conn-txt").textContent = "SYNC";
    };
    eventSource.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.server_time) syncClock(msg.server_time);
        if (msg.type === "missile_launched") {
          upsertMissile(msg.data.missile);
          window.TacticalAudio.launch();
          toast(`Wykryto start pocisku: ${msg.data.missile.designation}`, "warning");
        } else if (msg.type === "missile_updated") {
          upsertMissile(msg.data.missile);
          if (state.selectedMissileId === msg.data.missile.id) renderTelemetryDrawer(true);
        } else if (msg.type === "missile_impact") {
          upsertMissile(msg.data.missile);
          window.TacticalAudio.impact();
          toast(`POTWIERDZONO UDERZENIE: ${msg.data.missile.designation}!`, "error");
          if (state.selectedMissileId === msg.data.missile.id) renderTelemetryDrawer(true);
        } else if (msg.type === "missile_intercepted") {
          upsertMissile(msg.data.missile);
          window.TacticalAudio.interceptSuccess();
          toast(`PRZECHWYCONO: ${msg.data.missile.designation}!`, "success");
          if (state.selectedMissileId === msg.data.missile.id) renderTelemetryDrawer(true);
        } else if (msg.type === "intercept_failed") {
          upsertMissile(msg.data.missile);
          window.TacticalAudio.interceptFail();
          toast(`Nieudane przechwycenie: ${msg.data.missile.designation}!`, "warning");
          if (state.selectedMissileId === msg.data.missile.id) renderTelemetryDrawer(true);
        } else if (msg.type === "defense_updated") {
          state.defense = msg.data.defense || [];
          syncDefenseLayer();
          if (state.selectedBatteryId) renderBatteryDrawer();
          if (state.activeView === "admin") renderAdminView();
        } else if (msg.type === "missile_deleted") {
          state.missiles = state.missiles.filter((m) => m.id !== msg.data.id);
          if (state.selectedMissileId === msg.data.id) closeTelemetry();
          refreshAllViews();
        } else if (msg.type === "personnel_updated") {
          state.personnel = msg.data.personnel;
          refreshAllViews();
        } else if (msg.type === "settings_updated") {
          state.settings = msg.data.settings;
          refreshAllViews();
        }
      } catch {
        // ignore malformed heartbeat
      }
    };
  }

  // ---------- Event Binding ----------

  function bindEvents() {
    document.getElementById("brand-home").addEventListener("click", () => switchView("map"));

    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        window.TacticalAudio.click();
        switchView(btn.getAttribute("data-view"));
      });
    });

    document.getElementById("btn-audio-toggle").addEventListener("click", (e) => {
      const on = window.TacticalAudio.toggle();
      e.currentTarget.textContent = on ? "🔊" : "🔇";
      toast(on ? "Dźwięki taktyczne włączone." : "Dźwięki taktyczne wyciszone.", "info");
    });

    // Left panel collapse/reopen
    document.getElementById("btn-toggle-left").addEventListener("click", () => {
      document.getElementById("hud-left").classList.add("hidden");
      document.getElementById("btn-reopen-left").classList.remove("hidden");
      document.body.classList.add("left-collapsed");
    });
    document.getElementById("btn-reopen-left").addEventListener("click", () => {
      document.getElementById("hud-left").classList.remove("hidden");
      document.getElementById("btn-reopen-left").classList.add("hidden");
      document.body.classList.remove("left-collapsed");
    });

    // Map layer toggles & Replay
    document.getElementById("toggle-blast-zones").addEventListener("click", (e) => {
      state.showBlastZones = !state.showBlastZones;
      e.currentTarget.classList.toggle("active", state.showBlastZones);
      syncMapMissiles();
    });
    document.getElementById("toggle-defense-layer").addEventListener("click", (e) => {
      state.showDefenseLayer = !state.showDefenseLayer;
      e.currentTarget.classList.toggle("active", state.showDefenseLayer);
      syncDefenseLayer();
    });
    document.getElementById("btn-toggle-replay").addEventListener("click", () => {
      if (state.replay.active) stopReplay();
      else startReplay();
    });

    // Replay dock controls
    document.getElementById("btn-replay-play").addEventListener("click", () => {
      if (state.replay.currentMs >= state.replay.endMs) {
        state.replay.currentMs = state.replay.startMs;
      }
      state.replay.playing = !state.replay.playing;
      updateReplayHud();
    });
    document.getElementById("btn-replay-close").addEventListener("click", stopReplay);
    document.querySelectorAll("#replay-speeds .pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        document.querySelectorAll("#replay-speeds .pill").forEach((p) => p.classList.remove("active"));
        pill.classList.add("active");
        state.replay.speed = parseInt(pill.getAttribute("data-speed"), 10) || 1200;
      });
    });
    document.getElementById("replay-scrubber").addEventListener("input", (e) => {
      const ratio = Number(e.target.value) / 1000;
      state.replay.currentMs = state.replay.startMs + (state.replay.endMs - state.replay.startMs) * ratio;
      updateReplayHud();
      updateGlobalDefconAndKpis();
      renderMapMissileList();
      syncMapMissiles();
      if (state.selectedMissileId) renderTelemetryDrawer(false);
    });

    document.getElementById("btn-close-telemetry").addEventListener("click", closeTelemetry);

    // Map filter pills
    document.querySelectorAll("#map-filter-pills .pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        document.querySelectorAll("#map-filter-pills .pill").forEach((p) => p.classList.remove("active"));
        pill.classList.add("active");
        state.mapFilter = pill.getAttribute("data-filter");
        renderMapMissileList();
        syncMapMissiles();
      });
    });

    // Launch & Defense placement controls
    document.getElementById("btn-start-launch").addEventListener("click", startLaunchMode);
    document.getElementById("btn-start-defense").addEventListener("click", startDefensePlaceMode);
    document.getElementById("btn-cancel-launch").addEventListener("click", () => {
      cancelLaunchMode();
      cancelDefensePlaceMode();
    });
    document.getElementById("btn-close-launch-modal").addEventListener("click", () => closeLaunchModal(false));
    document.getElementById("btn-cancel-launch-modal").addEventListener("click", () => closeLaunchModal(false));
    document.getElementById("btn-admin-go-launch").addEventListener("click", startLaunchMode);
    document.getElementById("btn-admin-go-defense").addEventListener("click", startDefensePlaceMode);
    document.getElementById("btn-close-defense-modal").addEventListener("click", closeDefenseModal);
    document.getElementById("btn-cancel-defense-modal").addEventListener("click", closeDefenseModal);

    document.getElementById("form-create-defense").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!state.defensePendingCoords) return;
      const fd = new FormData(e.target);
      const payload = {
        name: fd.get("name"),
        type_id: fd.get("type_id"),
        lat: state.defensePendingCoords.lat,
        lng: state.defensePendingCoords.lng,
        range_km: parseFloat(fd.get("range_km")),
        success_rate: parseInt(fd.get("success_rate"), 10),
        interceptors_max: parseInt(fd.get("interceptors_max"), 10),
        faction: fd.get("faction"),
        operator_discord_id: fd.get("operator_discord_id"),
        notes: fd.get("notes"),
      };
      try {
        const created = await api("/api/defense", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        closeDefenseModal();
        toast(`Rozmieszczono baterię: ${created.name}!`, "success");
        await loadFullState();
        selectBattery(created.id, true);
      } catch (err) {
        toast(err.message, "error");
      }
    });

    document.querySelectorAll("#modal-launch [data-hours]").forEach((pill) => {
      pill.addEventListener("click", () => {
        document.querySelectorAll("#modal-launch [data-hours]").forEach((p) => p.classList.remove("active"));
        pill.classList.add("active");
        document.getElementById("lm-duration-hours").value = pill.getAttribute("data-hours");
      });
    });

    document.getElementById("form-launch-missile").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!state.launchOrigin || !state.launchTarget) return;
      const fd = new FormData(e.target);
      const payload = {
        designation: fd.get("designation"),
        missile_type_id: fd.get("missile_type_id"),
        origin: {
          lat: state.launchOrigin.lat,
          lng: state.launchOrigin.lng,
          label: fd.get("origin_label"),
        },
        target: {
          lat: state.launchTarget.lat,
          lng: state.launchTarget.lng,
          label: fd.get("target_label"),
        },
        duration_hours: parseFloat(fd.get("duration_hours")) || 24,
        faction: fd.get("faction"),
        operator_discord_id: fd.get("operator_discord_id"),
        notes: fd.get("notes"),
      };
      try {
        const created = await api("/api/missiles", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        closeLaunchModal(false);
        upsertMissile(created);
        selectMissile(created.id, true);
        window.TacticalAudio.launch();
        toast(`Wystrzelono ${created.designation}!`, "success");
      } catch (err) {
        toast(err.message, "error");
      }
    });

    // Auth modal
    document.getElementById("btn-close-auth-modal").addEventListener("click", () => {
      document.getElementById("modal-auth").classList.add("hidden");
    });

    // Personnel & History filters
    ["personnel-search", "personnel-faction-filter", "personnel-cat-filter"].forEach((id) => {
      document.getElementById(id).addEventListener("input", renderPersonnelView);
    });
    ["history-search", "history-status-filter"].forEach((id) => {
      document.getElementById(id).addEventListener("input", renderHistoryView);
    });

    // Admin subtabs
    document.querySelectorAll(".subtab").forEach((tab) => {
      tab.addEventListener("click", () => {
        const target = tab.getAttribute("data-subtab");
        document.querySelectorAll(".subtab").forEach((t) => t.classList.toggle("active", t === tab));
        document.querySelectorAll(".subtab-panel").forEach((p) => p.classList.toggle("active", p.id === `subtab-${target}`));
      });
    });

    // Add person form
    document.getElementById("form-add-person").addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const payload = Object.fromEntries(fd.entries());
      try {
        await api("/api/personnel", { method: "POST", body: JSON.stringify(payload) });
        e.target.reset();
        toast("Dodano osobę do konfiguracji personelu.", "success");
        await loadFullState();
      } catch (err) {
        toast(err.message, "error");
      }
    });

    // Sync Discord button
    document.getElementById("btn-sync-discord").addEventListener("click", async () => {
      try {
        const res = await api("/api/personnel/sync-discord", { method: "POST" });
        toast(`Zsynchronizowano profile z Discorda: ${res.updated}.`, "success");
        await loadFullState();
      } catch (err) {
        toast(err.message, "error");
      }
    });

    // Settings form
    document.getElementById("form-settings").addEventListener("submit", async (e) => {
      e.preventDefault();
      const payload = {
        server_name: document.getElementById("set-server-name").value,
        server_subtitle: document.getElementById("set-server-subtitle").value,
        default_flight_hours: parseFloat(document.getElementById("set-default-hours").value),
        defcon_thresholds_km: {
          defcon_1: parseFloat(document.getElementById("set-d1").value),
          defcon_2: parseFloat(document.getElementById("set-d2").value),
          defcon_3: parseFloat(document.getElementById("set-d3").value),
        },
      };
      try {
        const saved = await api("/api/settings", { method: "PUT", body: JSON.stringify(payload) });
        state.settings = saved;
        refreshAllViews();
        toast("Zapisano ustawienia i progi DEFCON.", "success");
      } catch (err) {
        toast(err.message, "error");
      }
    });

    // Handle URL auth redirect feedback
    const params = new URLSearchParams(window.location.search);
    const authParam = params.get("auth");
    if (authParam === "ok") {
      toast("Pomyślnie zalogowano przez Discord.", "success");
      window.history.replaceState({}, "", "/");
    } else if (authParam && authParam.startsWith("error")) {
      toast("Błąd logowania Discord OAuth2. Sprawdź konfigurację w .env.", "error");
      window.history.replaceState({}, "", "/");
    }
  }

  // ---------- Boot ----------

  async function init() {
    initMap();
    bindEvents();
    await loadFullState();
    connectSSE();
    updateClocks();

    setInterval(() => {
      updateClocks();
      if (state.replay.active) return;
      updateGlobalDefconAndKpis();
      renderMapMissileList();
      syncMapMissiles();
      if (state.selectedMissileId) {
        renderTelemetryDrawer(false);
      }
    }, 1000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
