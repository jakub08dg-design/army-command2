/* Geodesic math, ballistic telemetry simulation, and DEFCON calculation */
window.Geo = (function () {
  const EARTH_R_KM = 6371.0;
  const DEG2RAD = Math.PI / 180;
  const RAD2DEG = 180 / Math.PI;

  function toVec(lat, lng) {
    const phi = lat * DEG2RAD;
    const lam = lng * DEG2RAD;
    const c = Math.cos(phi);
    return [c * Math.cos(lam), c * Math.sin(lam), Math.sin(phi)];
  }

  function toLatLng(v) {
    const x = v[0], y = v[1], z = v[2];
    const lat = Math.atan2(z, Math.sqrt(x * x + y * y)) * RAD2DEG;
    const lng = Math.atan2(y, x) * RAD2DEG;
    return [lat, lng];
  }

  function haversineKm(lat1, lng1, lat2, lng2) {
    const phi1 = lat1 * DEG2RAD;
    const phi2 = lat2 * DEG2RAD;
    const dphi = (lat2 - lat1) * DEG2RAD;
    const dlam = (lng2 - lng1) * DEG2RAD;
    const a =
      Math.sin(dphi / 2) ** 2 +
      Math.cos(phi1) * Math.cos(phi2) * Math.sin(dlam / 2) ** 2;
    return 2 * EARTH_R_KM * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  }

  function slerpLatLng(lat1, lng1, lat2, lng2, t) {
    if (t <= 0) return [lat1, lng1];
    if (t >= 1) return [lat2, lng2];
    const a = toVec(lat1, lng1);
    const b = toVec(lat2, lng2);
    const dot = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
    const omega = Math.acos(dot);
    if (omega < 1e-6) return [lat1, lng1];
    const sinO = Math.sin(omega);
    const k1 = Math.sin((1 - t) * omega) / sinO;
    const k2 = Math.sin(t * omega) / sinO;
    return toLatLng([
      k1 * a[0] + k2 * b[0],
      k1 * a[1] + k2 * b[1],
      k1 * a[2] + k2 * b[2],
    ]);
  }

  function bearingDeg(lat1, lng1, lat2, lng2) {
    const phi1 = lat1 * DEG2RAD;
    const phi2 = lat2 * DEG2RAD;
    const dlam = (lng2 - lng1) * DEG2RAD;
    const y = Math.sin(dlam) * Math.cos(phi2);
    const x =
      Math.cos(phi1) * Math.sin(phi2) -
      Math.sin(phi1) * Math.cos(phi2) * Math.cos(dlam);
    return (Math.atan2(y, x) * RAD2DEG + 360) % 360;
  }

  /* Split polyline segments at antimeridian so Leaflet never draws wrap-around lines */
  function splitAntimeridian(points) {
    if (!points.length) return [];
    const segments = [];
    let current = [points[0]];
    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1];
      const curr = points[i];
      if (Math.abs(curr[1] - prev[1]) > 180) {
        segments.push(current);
        current = [curr];
      } else {
        current.push(curr);
      }
    }
    if (current.length) segments.push(current);
    return segments;
  }

  function buildArcSegments(lat1, lng1, lat2, lng2, tStart = 0, tEnd = 1, steps = 64) {
    const pts = [];
    for (let i = 0; i <= steps; i++) {
      const t = tStart + ((tEnd - tStart) * i) / steps;
      pts.push(slerpLatLng(lat1, lng1, lat2, lng2, t));
    }
    return splitAntimeridian(pts);
  }

  function getDefconForDistance(remainingKm, thresholds) {
    const th = thresholds || { defcon_1: 800, defcon_2: 2500, defcon_3: 6000 };
    if (remainingKm <= th.defcon_1) {
      return { level: 1, label: "MAKSYMALNA GOTOWOŚĆ", code: "DEFCON 1", css: "defcon-1", color: "#ff3b3b" };
    }
    if (remainingKm <= th.defcon_2) {
      return { level: 2, label: "WYSOKIE ZAGROŻENIE", code: "DEFCON 2", css: "defcon-2", color: "#ff7a18" };
    }
    if (remainingKm <= th.defcon_3) {
      return { level: 3, label: "PODWYŻSZONA GOTOWOŚĆ", code: "DEFCON 3", css: "defcon-3", color: "#facc15" };
    }
    return { level: 4, label: "WZMOŻONY NADZÓR", code: "DEFCON 4", css: "defcon-4", color: "#38bdf8" };
  }

  function computeTelemetry(missile, missileType, nowMs, thresholds, replayMode = false) {
    const launchMs = Date.parse(missile.launched_at);
    const impactMs = Date.parse(missile.impact_at);
    const interceptMs = missile.intercepted_at ? Date.parse(missile.intercepted_at) : null;
    const totalSec = Math.max(1, (impactMs - launchMs) / 1000);

    const o = missile.origin;
    const t = missile.target;
    const totalDistKm = missile.distance_km || haversineKm(o.lat, o.lng, t.lat, t.lng);

    if (replayMode && nowMs < launchMs) {
      return {
        isNotLaunched: true,
        isImpact: false,
        isIntercepted: false,
        progress: 0,
        progressPct: 0,
        elapsedSec: 0,
        remainingSec: totalSec,
        totalSec,
        totalDistKm,
        traveledKm: 0,
        remainingKm: totalDistKm,
        lat: o.lat,
        lng: o.lng,
        heading: bearingDeg(o.lat, o.lng, t.lat, t.lng),
        altitudeKm: 0,
        speedMach: 0,
        speedKmh: 0,
        phase: "PRZED STARTEM",
        defcon: { level: 4, label: "OCZEKIWANIE", code: "DEFCON 4", css: "defcon-4", color: "#38bdf8" },
      };
    }

    const isIntercepted = replayMode
      ? Boolean(interceptMs && nowMs >= interceptMs)
      : missile.status === "INTERCEPTED";

    const endMs = isIntercepted && interceptMs ? interceptMs : nowMs;
    const elapsedSec = Math.max(0, (endMs - launchMs) / 1000);
    const remainingSec = isIntercepted ? 0 : Math.max(0, (impactMs - nowMs) / 1000);

    const isImpact = !isIntercepted && (replayMode ? nowMs >= impactMs : missile.status === "IMPACT" || remainingSec <= 0);
    const progress = isImpact ? 1 : Math.max(0, Math.min(1, elapsedSec / totalSec));

    const traveledKm = totalDistKm * progress;
    const remainingKm = Math.max(0, totalDistKm - traveledKm);

    let pos;
    if (isIntercepted && missile.intercept) {
      pos = [missile.intercept.lat, missile.intercept.lng];
    } else if (isImpact) {
      pos = [t.lat, t.lng];
    } else {
      pos = slerpLatLng(o.lat, o.lng, t.lat, t.lng, progress);
    }

    const lookAhead = isImpact || isIntercepted ? pos : slerpLatLng(o.lat, o.lng, t.lat, t.lng, Math.min(1, progress + 0.01));
    const heading = isImpact || isIntercepted
      ? bearingDeg(o.lat, o.lng, t.lat, t.lng)
      : bearingDeg(pos[0], pos[1], lookAhead[0], lookAhead[1]);

    // Simulated realistic ballistic telemetry profile (parabolic boost -> apogee -> terminal reentry)
    const maxAlt = missileType?.max_altitude_km ?? 1200;
    const cruiseMach = missileType?.cruise_mach ?? 23.0;
    let altitudeKm = 0;
    let speedMach = 0;
    let phase = isIntercepted ? "PRZECHWYCONY" : "UDERZENIE";

    if (!isImpact && !isIntercepted) {
      altitudeKm = maxAlt * Math.pow(Math.sin(Math.PI * progress), 0.82);
      if (progress < 0.08) {
        phase = "FAZA STARTOWA (BOOST)";
        speedMach = cruiseMach * (0.18 + 0.82 * (progress / 0.08));
      } else if (progress < 0.82) {
        phase = "LOT BALISTYCZNY (MIDCOURSE)";
        speedMach = cruiseMach * (0.96 + 0.04 * Math.sin(progress * 18));
      } else {
        phase = "FAZA KOŃCOWA (REENTRY)";
        speedMach = cruiseMach * (1.0 - 0.14 * ((progress - 0.82) / 0.18));
      }
    } else if (isIntercepted) {
      altitudeKm = maxAlt * Math.pow(Math.sin(Math.PI * progress), 0.82);
    }

    const speedKmh = speedMach * 1234.8;
    const defcon = isIntercepted
      ? { level: 4, label: "PRZECHWYCONY", code: "INTERCEPT", css: "defcon-intercept", color: "#10b981" }
      : isImpact
        ? { level: 4, label: "PO UDERZENIU", code: "IMPACT", css: "defcon-impact", color: "#ef4444" }
        : getDefconForDistance(remainingKm, thresholds);

    return {
      isNotLaunched: false,
      isImpact,
      isIntercepted,
      progress,
      progressPct: progress * 100,
      elapsedSec,
      remainingSec,
      totalSec,
      totalDistKm,
      traveledKm,
      remainingKm,
      lat: pos[0],
      lng: pos[1],
      heading,
      altitudeKm,
      speedMach,
      speedKmh,
      phase,
      defcon,
    };
  }

  function formatCountdown(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    const days = Math.floor(s / 86400);
    const hrs = Math.floor((s % 86400) / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    const pad = (n) => String(n).padStart(2, "0");
    if (days > 0) {
      return `${days}d ${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
    }
    return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
  }

  function formatDurationShort(seconds) {
    const s = Math.max(0, Math.round(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h === 0) return `${m}m`;
    if (m === 0) return `${h}h`;
    return `${h}h ${m}m`;
  }

  function formatDateTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    return d.toLocaleString("pl-PL", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  function formatUtcShort(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    return d.toISOString().slice(11, 19) + "Z";
  }

  return {
    haversineKm,
    slerpLatLng,
    bearingDeg,
    buildArcSegments,
    getDefconForDistance,
    computeTelemetry,
    formatCountdown,
    formatDurationShort,
    formatDateTime,
    formatUtcShort,
  };
})();
