import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getStore } from "@netlify/blobs";

const STORE_NAME = "army-command";
const SESSION_COOKIE = "tactical_session";
const OAUTH_STATE_COOKIE = "tactical_oauth_state";

const VALID_RANKS = new Set([
  "PVT", "PV2", "PFC", "SPC", "CPL", "SGT", "SSG", "SFC", "MSG", "1SG",
  "SGM", "CSM", "SMA",
  "WO1", "CW2", "CW3", "CW4", "CW5",
  "2LT", "1LT", "CPT", "MAJ", "LTC", "COL", "BG", "MG", "LTG", "GEN", "GA",
]);
const VALID_FACTIONS = new Set(["COALITION", "OPFOR", "NEUTRAL"]);
const VALID_PERSONNEL_STATUS = new Set(["ACTIVE", "DEPLOYED", "RESERVE", "KIA", "MIA", "OFFLINE"]);

// ---------- Environment helpers ----------

function env(key, fallback = "") {
  return String(process.env[key] ?? fallback).trim();
}

function getAuthConfig(reqUrl) {
  const clientId = env("DISCORD_CLIENT_ID");
  const clientSecret = env("DISCORD_CLIENT_SECRET");
  const botToken = env("DISCORD_BOT_TOKEN");
  const configuredRedirect = env("DISCORD_REDIRECT_URI");
  const redirectUri = configuredRedirect || `${reqUrl.origin}/api/auth/callback`;
  const oauthEnabled = Boolean(clientId && clientSecret);
  const localAdminToken = oauthEnabled ? "" : env("LOCAL_ADMIN_TOKEN");
  const sessionSecretRaw =
    env("SESSION_SECRET") ||
    (clientSecret ? crypto.createHash("sha256").update(`army-sess:${clientSecret}`).digest("hex") : "") ||
    (localAdminToken ? crypto.createHash("sha256").update(`army-local:${localAdminToken}`).digest("hex") : "") ||
    crypto.createHash("sha256").update("army-command-ephemeral-fallback").digest("hex");

  return {
    clientId,
    clientSecret,
    botToken,
    redirectUri,
    oauthEnabled,
    authMode: oauthEnabled ? "discord" : "local_setup",
    localAdminToken,
    sessionSecret: Buffer.from(sessionSecretRaw, "utf8"),
    ownerOverride: env("OWNER_DISCORD_ID"),
  };
}

// ---------- Math & Formatting ----------

function utcNowIso() {
  return new Date().toISOString();
}

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function toDeg(rad) {
  return (rad * 180) / Math.PI;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const r = 6371.0;
  const p1 = toRad(lat1);
  const p2 = toRad(lat2);
  const dp = toRad(lat2 - lat1);
  const dl = toRad(lng2 - lng1);
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function slerpLatLng(lat1, lng1, lat2, lng2, t) {
  if (t <= 0) return [lat1, lng1];
  if (t >= 1) return [lat2, lng2];
  const toVec = (lat, lng) => {
    const p = toRad(lat);
    const l = toRad(lng);
    const cp = Math.cos(p);
    return [cp * Math.cos(l), cp * Math.sin(l), Math.sin(p)];
  };
  const a = toVec(lat1, lng1);
  const b = toVec(lat2, lng2);
  const dot = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  const omega = Math.acos(dot);
  if (omega < 1e-6) return [lat1, lng1];
  const sinO = Math.sin(omega);
  const k1 = Math.sin((1 - t) * omega) / sinO;
  const k2 = Math.sin(t * omega) / sinO;
  const x = k1 * a[0] + k2 * b[0];
  const y = k1 * a[1] + k2 * b[1];
  const z = k1 * a[2] + k2 * b[2];
  return [toDeg(Math.atan2(z, Math.sqrt(x * x + y * y))), toDeg(Math.atan2(y, x))];
}

function cleanStr(val, maxLen = 160, fallback = "") {
  if (val === null || val === undefined) return fallback;
  return String(val).trim().slice(0, maxLen);
}

function isValidDiscordId(val) {
  return /^\d{15,22}$/.test(String(val || ""));
}

function formatDurationPl(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return sec === 0 ? `${h}h ${pad(m)}m` : `${h}h ${pad(m)}m ${pad(sec)}s`;
}

function shortId() {
  return crypto.randomBytes(4).toString("hex");
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// ---------- Cookies & Sessions ----------

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function signPayload(payload, secret) {
  const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(b64).digest("base64url");
  return `${b64}.${sig}`;
}

function verifyToken(token, secret) {
  if (!token || !token.includes(".")) return null;
  const [b64, sig] = token.split(".", 2);
  if (!b64 || !sig) return null;
  const expected = crypto.createHmac("sha256", secret).update(b64).digest("base64url");
  if (!safeEqual(sig, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(b64, "base64url").toString("utf8"));
    if (!data || typeof data !== "object") return null;
    if (Number(data.exp || 0) < Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch {
    return null;
  }
}

function makeCookieHeader(name, value, maxAge, isHttps) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

function jsonResp(data, status = 200, extraHeaders = null) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  if (extraHeaders) {
    for (const [k, v] of extraHeaders) {
      headers.append(k, v);
    }
  }
  return new Response(JSON.stringify(data), { status, headers });
}

function redirectResp(location, extraHeaders = null) {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  if (extraHeaders) {
    for (const [k, v] of extraHeaders) {
      headers.append(k, v);
    }
  }
  return new Response(null, { status: 302, headers });
}

// ---------- Seed Data ----------

function readBundledJson(relPath, fallback) {
  try {
    const full = path.resolve(process.cwd(), relPath);
    if (fs.existsSync(full)) {
      return JSON.parse(fs.readFileSync(full, "utf8"));
    }
  } catch {
    // ignore and use fallback
  }
  return fallback;
}

function defaultSettings() {
  return {
    server_name: "DOWÓDZTWO OPERACYJNE",
    server_subtitle: "GLOBALNA SIEĆ WYKRYWANIA I KONTROLI POCISKÓW",
    owner_discord_id: "686561233876680799",
    default_flight_hours: 24,
    defcon_thresholds_km: { defcon_1: 800, defcon_2: 2500, defcon_3: 6000 },
    map_default_center: [48.5, 14.0],
    map_default_zoom: 3,
    missile_types: [
      {
        id: "LGM-30G",
        name: "LGM-30G Minuteman III (ICBM)",
        max_altitude_km: 1200,
        cruise_mach: 23.0,
        warhead: "Termojądrowa W87 (symulacja)",
        color: "#ff4d4f",
        blast_radius_km: { core: 14, severe: 48, outer: 120 },
      },
      {
        id: "UGM-133",
        name: "UGM-133 Trident II (SLBM)",
        max_altitude_km: 1100,
        cruise_mach: 24.0,
        warhead: "Głowica MIRV Mk5 (symulacja)",
        color: "#ff7a45",
        blast_radius_km: { core: 18, severe: 60, outer: 150 },
      },
      {
        id: "AGM-183",
        name: "AGM-183 ARRW (Hipersoniczny)",
        max_altitude_km: 420,
        cruise_mach: 17.5,
        warhead: "Kinetyczna / HGV (symulacja)",
        color: "#faad14",
        blast_radius_km: { core: 6, severe: 22, outer: 55 },
      },
      {
        id: "BGM-109",
        name: "BGM-109 Tomahawk (Manewrujący)",
        max_altitude_km: 45,
        cruise_mach: 0.78,
        warhead: "Konwencjonalna HE (symulacja)",
        color: "#38bdf8",
        blast_radius_km: { core: 2.5, severe: 9, outer: 24 },
      },
      {
        id: "ATACMS",
        name: "MGM-140 ATACMS (Taktyczny)",
        max_altitude_km: 50,
        cruise_mach: 3.5,
        warhead: "Taktyczna HE (symulacja)",
        color: "#a78bfa",
        blast_radius_km: { core: 3.5, severe: 12, outer: 32 },
      },
    ],
    defense_types: [
      { id: "PATRIOT", name: "MIM-104 Patriot PAC-3", range_km: 450, success_rate: 72, interceptors_max: 6, color: "#10b981" },
      { id: "THAAD", name: "THAAD (Terminal High Altitude)", range_km: 800, success_rate: 84, interceptors_max: 4, color: "#22d3ee" },
      { id: "AEGIS", name: "Aegis BMD (Morski / SM-3)", range_km: 1250, success_rate: 78, interceptors_max: 6, color: "#38bdf8" },
      { id: "S-400", name: "S-400 Triumf (OPFOR)", range_km: 600, success_rate: 68, interceptors_max: 6, color: "#fb7185" },
      { id: "IRON_DOME", name: "SHORAD / Krótki zasięg", range_km: 180, success_rate: 88, interceptors_max: 10, color: "#a78bfa" },
    ],
  };
}

function defaultPersonnel() {
  return [
    {
      discord_id: "686561233876680799",
      display_name: "Dowódca Główny",
      callsign: "OVERLORD-1",
      rank_code: "GEN",
      unit: "NORAD / Dowództwo Strategiczne",
      faction: "COALITION",
      status: "ACTIVE",
      avatar_url: "",
      notes: "Właściciel serwera i administrator systemu rakietowego.",
    },
  ];
}

function seedDemoMissiles() {
  const now = Date.now();
  const h = 3600 * 1000;
  const iso = (ms) => new Date(ms).toISOString();

  const m1Launch = now - 14 * h - 12 * 60 * 1000;
  const m1Dur = 24 * 3600;
  const m1Origin = { lat: 34.742, lng: -120.5724, label: "Baza Vandenberg, USA" };
  const m1Target = { lat: 52.2297, lng: 21.0122, label: "Sektor Warszawa, PL" };
  const m1Dist = Math.round(haversineKm(m1Origin.lat, m1Origin.lng, m1Target.lat, m1Target.lng) * 10) / 10;

  const m2Launch = now - 19 * h - 30 * 60 * 1000;
  const m2Dur = 24 * 3600;
  const m2Origin = { lat: 37.0902, lng: 26.8, label: "Platforma Morza Egejskiego" };
  const m2Target = { lat: 50.0755, lng: 14.4378, label: "Sektor Praga, CZ" };
  const m2Dist = Math.round(haversineKm(m2Origin.lat, m2Origin.lng, m2Target.lat, m2Target.lng) * 10) / 10;

  const m3Launch = now - 30 * h;
  const m3Dur = 24 * 3600;
  const m3Impact = m3Launch + m3Dur * 1000;
  const m3Origin = { lat: 56.1304, lng: -4.2518, label: "Baza Clyde, UK" };
  const m3Target = { lat: 59.3293, lng: 18.0686, label: "Sektor Bałtyk / Sztokholm" };
  const m3Dist = Math.round(haversineKm(m3Origin.lat, m3Origin.lng, m3Target.lat, m3Target.lng) * 10) / 10;

  return [
    {
      id: "MSL-DEMO-01",
      designation: "ICBM-01 „ATLAS”",
      missile_type_id: "LGM-30G",
      status: "IN_FLIGHT",
      origin: m1Origin,
      target: m1Target,
      distance_km: m1Dist,
      launched_at: iso(m1Launch),
      duration_seconds: m1Dur,
      impact_at: iso(m1Launch + m1Dur * 1000),
      impacted_at: null,
      launched_by_discord_id: "686561233876680799",
      operator_discord_id: "686561233876680799",
      faction: "COALITION",
      notes: "Przykładowy lot demonstracyjny — kliknij linię, aby zobaczyć telemetrię.",
      history: [
        {
          id: shortId(),
          timestamp: iso(m1Launch),
          event: "LAUNCH",
          actor_discord_id: "686561233876680799",
          message: `Autoryzowano start ICBM-01 „ATLAS” (${m1Origin.label} → ${m1Target.label}). Czas lotu: 24h 00m. Dystans: ${Math.round(m1Dist)} km.`,
        },
      ],
    },
    {
      id: "MSL-DEMO-02",
      designation: "HGV-07 „VALKYRIE”",
      missile_type_id: "AGM-183",
      status: "IN_FLIGHT",
      origin: m2Origin,
      target: m2Target,
      distance_km: m2Dist,
      launched_at: iso(m2Launch),
      duration_seconds: m2Dur,
      impact_at: iso(m2Launch + m2Dur * 1000),
      impacted_at: null,
      launched_by_discord_id: "686561233876680799",
      operator_discord_id: "686561233876680799",
      faction: "OPFOR",
      notes: "Hipersoniczny obiekt w zasięgu baterii THAAD Praga.",
      history: [
        {
          id: shortId(),
          timestamp: iso(m2Launch),
          event: "LAUNCH",
          actor_discord_id: "686561233876680799",
          message: `Wykryto start HGV-07 „VALKYRIE” (${m2Origin.label} → ${m2Target.label}). Czas lotu: 24h 00m.`,
        },
      ],
    },
    {
      id: "MSL-DEMO-03",
      designation: "SLBM-03 „TRIDENT”",
      missile_type_id: "UGM-133",
      status: "IMPACT",
      origin: m3Origin,
      target: m3Target,
      distance_km: m3Dist,
      launched_at: iso(m3Launch),
      duration_seconds: m3Dur,
      impact_at: iso(m3Impact),
      impacted_at: iso(m3Impact),
      launched_by_discord_id: "686561233876680799",
      operator_discord_id: "686561233876680799",
      faction: "COALITION",
      notes: "Przykładowy punkt uderzenia ze strefą rażenia. Admin może go usunąć.",
      history: [
        {
          id: shortId(),
          timestamp: iso(m3Launch),
          event: "LAUNCH",
          actor_discord_id: "686561233876680799",
          message: `Start pocisku SLBM-03 „TRIDENT” (${m3Origin.label} → ${m3Target.label}).`,
        },
        {
          id: shortId(),
          timestamp: iso(m3Impact),
          event: "IMPACT",
          actor_discord_id: "SYSTEM",
          message: `POTWIERDZONO UDERZENIE w sektorze ${m3Target.label}.`,
        },
      ],
    },
  ];
}

function seedDemoDefense() {
  const now = utcNowIso();
  return [
    {
      id: "DEF-DEMO-01",
      name: "Patriot „TARCZA-1” (Redzikowo)",
      type_id: "PATRIOT",
      faction: "COALITION",
      lat: 54.4789,
      lng: 17.1055,
      range_km: 600,
      success_rate: 72,
      interceptors_left: 6,
      interceptors_max: 6,
      operator_discord_id: "686561233876680799",
      active: true,
      notes: "Bateria obrony przeciwrakietowej Sektora Północ.",
      history: [{ id: shortId(), timestamp: now, event: "DEPLOY", actor_discord_id: "686561233876680799", message: "Rozmieszczono baterię Patriot PAC-3 (600 km)." }],
    },
    {
      id: "DEF-DEMO-02",
      name: "THAAD „AEGIS-CENTRAL” (Praga)",
      type_id: "THAAD",
      faction: "COALITION",
      lat: 50.0755,
      lng: 14.4378,
      range_km: 850,
      success_rate: 84,
      interceptors_left: 4,
      interceptors_max: 4,
      operator_discord_id: "686561233876680799",
      active: true,
      notes: "Osłona antybalistyczna Europy Środkowej.",
      history: [{ id: shortId(), timestamp: now, event: "DEPLOY", actor_discord_id: "686561233876680799", message: "Rozmieszczono baterię THAAD (850 km)." }],
    },
    {
      id: "DEF-DEMO-03",
      name: "Aegis BMD „NORTH-SEA”",
      type_id: "AEGIS",
      faction: "COALITION",
      lat: 56.2,
      lng: 3.5,
      range_km: 1250,
      success_rate: 78,
      interceptors_left: 6,
      interceptors_max: 6,
      operator_discord_id: "686561233876680799",
      active: true,
      notes: "Okręt systemu Aegis BMD patrolujący Morze Północne.",
      history: [{ id: shortId(), timestamp: now, event: "DEPLOY", actor_discord_id: "686561233876680799", message: "System Aegis BMD wszedł na pozycję patrolu (1250 km)." }],
    },
  ];
}

// ---------- Netlify Blobs persistence ----------

async function loadStateData() {
  const store = getStore(STORE_NAME);
  let [settings, personnel, missiles, defense] = await Promise.all([
    store.get("settings", { type: "json" }),
    store.get("personnel", { type: "json" }),
    store.get("missiles", { type: "json" }),
    store.get("defense", { type: "json" }),
  ]);

  if (!settings) {
    settings = readBundledJson("config/settings.json", defaultSettings());
    await store.setJSON("settings", settings);
  }
  if (!personnel) {
    personnel = readBundledJson("config/personnel.json", defaultPersonnel());
    await store.setJSON("personnel", personnel);
  }
  if (!missiles) {
    missiles = seedDemoMissiles();
    await store.setJSON("missiles", missiles);
  }
  if (!defense) {
    defense = seedDemoDefense();
    await store.setJSON("defense", defense);
  }

  return { store, settings, personnel, missiles, defense };
}

function checkImpacts(missiles) {
  const nowMs = Date.now();
  let changed = false;
  for (const m of missiles) {
    if (m.status !== "IN_FLIGHT") continue;
    const impMs = Date.parse(m.impact_at);
    if (!Number.isNaN(impMs) && nowMs >= impMs) {
      m.status = "IMPACT";
      m.impacted_at = new Date(impMs).toISOString();
      const t = m.target || {};
      m.history = Array.isArray(m.history) ? m.history : [];
      m.history.push({
        id: shortId(),
        timestamp: m.impacted_at,
        event: "IMPACT",
        actor_discord_id: "SYSTEM",
        message: `POTWIERDZONO UDERZENIE: ${m.designation || m.id} osiągnął cel (${t.label || "Brak etykiety"} — ${Number(t.lat || 0).toFixed(3)}, ${Number(t.lng || 0).toFixed(3)}).`,
      });
      changed = true;
    }
  }
  return changed;
}

// ---------- Auth helpers ----------

function buildAuthInfo(req, cfg, settings) {
  const cookies = parseCookies(req.headers.get("cookie"));
  const sess = verifyToken(cookies[SESSION_COOKIE], cfg.sessionSecret);
  const ownerId = String(cfg.ownerOverride || settings.owner_discord_id || "686561233876680799");
  if (sess) {
    const uid = String(sess.discord_id || "");
    return {
      authenticated: true,
      is_admin: uid === ownerId,
      mode: cfg.authMode,
      owner_discord_id: ownerId,
      discord_bot_enabled: Boolean(cfg.botToken),
      user: {
        discord_id: uid,
        username: sess.username || "",
        global_name: sess.global_name || "",
        avatar_url: sess.avatar_url || "",
        auth_via: sess.auth_via || cfg.authMode,
      },
    };
  }
  return {
    authenticated: false,
    is_admin: false,
    mode: cfg.authMode,
    owner_discord_id: ownerId,
    discord_bot_enabled: Boolean(cfg.botToken),
    user: null,
  };
}

function checkAdmin(req, cfg, settings) {
  const cookies = parseCookies(req.headers.get("cookie"));
  const sess = verifyToken(cookies[SESSION_COOKIE], cfg.sessionSecret);
  if (!sess) {
    return { error: jsonResp({ error: "Wymagane logowanie administratora." }, 401) };
  }
  const ownerId = String(cfg.ownerOverride || settings.owner_discord_id || "686561233876680799");
  if (String(sess.discord_id || "") !== ownerId) {
    return { error: jsonResp({ error: "Brak uprawnień administratora dla tego Discord ID." }, 403) };
  }
  return { session: sess, ownerId };
}

// ---------- Main Handler ----------

export default async function handler(req) {
  const url = new URL(req.url);
  const isHttps = url.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
  const cfg = getAuthConfig(url);
  const method = req.method.toUpperCase();
  const route =
    url.pathname
      .replace(/^\/\.netlify\/functions\/api/, "")
      .replace(/^\/api/, "") || "/";

  try {
    // Lightweight SSE fallback notice for serverless hosting
    if (route === "/events" && method === "GET") {
      return jsonResp({ sse: false, mode: "polling" }, 204);
    }

    const { store, settings, personnel, missiles, defense } = await loadStateData();
    const ownerId = String(cfg.ownerOverride || settings.owner_discord_id || "686561233876680799");

    // ---------- Auth routes ----------
    if (route === "/auth/me" && method === "GET") {
      return jsonResp(buildAuthInfo(req, cfg, settings));
    }

    if (route === "/auth/discord" && method === "GET") {
      if (!cfg.oauthEnabled) {
        return jsonResp({ error: "Discord OAuth2 nie jest skonfigurowane w zmiennych środowiskowych Netlify." }, 400);
      }
      const state = crypto.randomBytes(24).toString("base64url");
      const params = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: cfg.redirectUri,
        response_type: "code",
        scope: "identify",
        state,
      });
      return redirectResp(`https://discord.com/api/oauth2/authorize?${params.toString()}`, [
        ["Set-Cookie", makeCookieHeader(OAUTH_STATE_COOKIE, state, 300, isHttps)],
      ]);
    }

    if (route === "/auth/callback" && method === "GET") {
      if (!cfg.oauthEnabled) {
        return redirectResp("/?auth=error_not_configured");
      }
      const code = url.searchParams.get("code") || "";
      const state = url.searchParams.get("state") || "";
      const cookies = parseCookies(req.headers.get("cookie"));
      const expected = cookies[OAUTH_STATE_COOKIE] || "";
      if (!code || !state || !expected || !safeEqual(state, expected)) {
        return redirectResp("/?auth=error_state");
      }

      const tokResp = await fetch("https://discord.com/api/v10/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          grant_type: "authorization_code",
          code,
          redirect_uri: cfg.redirectUri,
        }),
      });
      if (!tokResp.ok) {
        return redirectResp("/?auth=error_token");
      }
      const tokData = await tokResp.json();
      const meResp = await fetch("https://discord.com/api/v10/users/@me", {
        headers: { Authorization: `Bearer ${tokData.access_token}` },
      });
      if (!meResp.ok) {
        return redirectResp("/?auth=error_user");
      }
      const user = await meResp.json();
      const uid = String(user.id || "");
      const avatarUrl = user.avatar
        ? `https://cdn.discordapp.com/avatars/${uid}/${user.avatar}.png?size=128`
        : "";
      const token = signPayload(
        {
          discord_id: uid,
          username: user.username || "",
          global_name: user.global_name || user.username || "",
          avatar_url: avatarUrl,
          auth_via: "discord",
          exp: Math.floor(Date.now() / 1000) + 7 * 24 * 3600,
        },
        cfg.sessionSecret
      );
      return redirectResp("/?auth=ok", [
        ["Set-Cookie", makeCookieHeader(OAUTH_STATE_COOKIE, "", 0, isHttps)],
        ["Set-Cookie", makeCookieHeader(SESSION_COOKIE, token, 7 * 24 * 3600, isHttps)],
      ]);
    }

    if (route === "/auth/local" && method === "POST") {
      if (cfg.oauthEnabled) {
        return jsonResp({ error: "Logowanie lokalne jest wyłączone (aktywne Discord OAuth2)." }, 403);
      }
      if (!cfg.localAdminToken) {
        return jsonResp({ error: "Ustaw DISCORD_CLIENT_ID + DISCORD_CLIENT_SECRET lub LOCAL_ADMIN_TOKEN w Netlify." }, 400);
      }
      const body = await req.json().catch(() => ({}));
      if (!safeEqual(String(body.token || "").trim(), cfg.localAdminToken)) {
        return jsonResp({ error: "Nieprawidłowy token administratora." }, 401);
      }
      const token = signPayload(
        {
          discord_id: ownerId,
          username: "admin_local",
          global_name: "Administrator",
          avatar_url: "",
          auth_via: "local_setup",
          exp: Math.floor(Date.now() / 1000) + 7 * 24 * 3600,
        },
        cfg.sessionSecret
      );
      return jsonResp({ ok: true, discord_id: ownerId }, 200, [
        ["Set-Cookie", makeCookieHeader(SESSION_COOKIE, token, 7 * 24 * 3600, isHttps)],
      ]);
    }

    if (route === "/auth/logout" && method === "POST") {
      return jsonResp({ ok: true }, 200, [
        ["Set-Cookie", makeCookieHeader(SESSION_COOKIE, "", 0, isHttps)],
      ]);
    }

    // ---------- State ----------
    if (route === "/state" && method === "GET") {
      if (checkImpacts(missiles)) {
        await store.setJSON("missiles", missiles);
      }
      return jsonResp({
        server_time: utcNowIso(),
        settings,
        personnel,
        missiles,
        defense,
        auth: buildAuthInfo(req, cfg, settings),
      });
    }

    // ---------- Missiles ----------
    if (route === "/missiles" && method === "POST") {
      const auth = checkAdmin(req, cfg, settings);
      if (auth.error) return auth.error;
      const body = await req.json().catch(() => null);
      if (!body || !body.origin || !body.target) {
        return jsonResp({ error: "Nieprawidłowe współrzędne startu lub celu." }, 400);
      }
      const oLat = Number(body.origin.lat);
      const oLng = Number(body.origin.lng);
      const tLat = Number(body.target.lat);
      const tLng = Number(body.target.lng);
      if (![oLat, oLng, tLat, tLng].every(Number.isFinite)) {
        return jsonResp({ error: "Nieprawidłowe współrzędne." }, 400);
      }
      if (Math.abs(oLat) > 85 || Math.abs(tLat) > 85 || Math.abs(oLng) > 180 || Math.abs(tLng) > 180) {
        return jsonResp({ error: "Współrzędne poza zakresem mapy." }, 400);
      }
      const distKm = Math.round(haversineKm(oLat, oLng, tLat, tLng) * 10) / 10;
      if (distKm < 1) return jsonResp({ error: "Punkt startu i cel muszą być oddalone." }, 400);

      const defaultHrs = Number(settings.default_flight_hours || 24);
      let durSec = Math.round(defaultHrs * 3600);
      if (body.duration_seconds !== undefined) durSec = Math.round(Number(body.duration_seconds));
      else if (body.duration_hours !== undefined) durSec = Math.round(Number(body.duration_hours) * 3600);
      if (!Number.isFinite(durSec) || durSec < 10 || durSec > 365 * 24 * 3600) {
        return jsonResp({ error: "Czas lotu musi wynosić od 10 s do 365 dni." }, 400);
      }

      const now = Date.now();
      const d = new Date(now);
      const yymmdd = `${String(d.getUTCFullYear()).slice(2)}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
      const missileId = `MSL-${yymmdd}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
      const designation = cleanStr(body.designation, 60) || `ICBM-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
      const originLabel = cleanStr(body.origin.label, 80) || `${oLat.toFixed(2)}°, ${oLng.toFixed(2)}°`;
      const targetLabel = cleanStr(body.target.label, 80) || `${tLat.toFixed(2)}°, ${tLng.toFixed(2)}°`;
      const facRaw = cleanStr(body.faction, 20, "COALITION").toUpperCase();
      const faction = VALID_FACTIONS.has(facRaw) ? facRaw : "COALITION";
      const validTypes = new Set((settings.missile_types || []).map((t) => t.id));
      const mTypeId = validTypes.has(body.missile_type_id) ? body.missile_type_id : (settings.missile_types?.[0]?.id || "LGM-30G");
      const opId = isValidDiscordId(body.operator_discord_id) ? String(body.operator_discord_id) : ownerId;
      const actorId = String(auth.session.discord_id);

      const missile = {
        id: missileId,
        designation,
        missile_type_id: mTypeId,
        status: "IN_FLIGHT",
        origin: { lat: Number(oLat.toFixed(5)), lng: Number(oLng.toFixed(5)), label: originLabel },
        target: { lat: Number(tLat.toFixed(5)), lng: Number(tLng.toFixed(5)), label: targetLabel },
        distance_km: distKm,
        launched_at: new Date(now).toISOString(),
        duration_seconds: durSec,
        impact_at: new Date(now + durSec * 1000).toISOString(),
        impacted_at: null,
        launched_by_discord_id: actorId,
        operator_discord_id: opId,
        faction,
        notes: cleanStr(body.notes, 500),
        history: [
          {
            id: shortId(),
            timestamp: new Date(now).toISOString(),
            event: "LAUNCH",
            actor_discord_id: actorId,
            message: `Wystrzelono ${designation} (${mTypeId}) z ${originLabel} do ${targetLabel}. Dystans: ${Math.round(distKm)} km. Czas lotu: ${formatDurationPl(durSec)}.`,
          },
        ],
      };

      missiles.unshift(missile);
      await store.setJSON("missiles", missiles);
      return jsonResp(missile, 201);
    }

    const missileInterceptMatch = route.match(/^\/missiles\/([^/]+)\/intercept$/);
    if (missileInterceptMatch && method === "POST") {
      const auth = checkAdmin(req, cfg, settings);
      if (auth.error) return auth.error;
      const mid = decodeURIComponent(missileInterceptMatch[1]);
      const body = await req.json().catch(() => ({}));
      const batteryId = cleanStr(body.battery_id, 40);
      const override = cleanStr(body.override_result, 12, "AUTO").toUpperCase();
      const allowOut = Boolean(body.allow_out_of_range);
      const actorId = String(auth.session.discord_id);
      const now = Date.now();
      const nowIso = new Date(now).toISOString();

      checkImpacts(missiles);
      const m = missiles.find((x) => x.id === mid);
      if (!m) return jsonResp({ error: "Nie znaleziono pocisku." }, 404);
      if (m.status !== "IN_FLIGHT") return jsonResp({ error: "Można przechwycić wyłącznie pocisk w locie." }, 400);

      const bat = defense.find((b) => b.id === batteryId);
      if (!bat) return jsonResp({ error: "Nie znaleziono wybranej baterii." }, 404);
      if (bat.active === false) return jsonResp({ error: "Bateria jest w trybie STANDBY." }, 400);
      if (Number(bat.interceptors_left || 0) <= 0) {
        return jsonResp({ error: "Brak pocisków przechwytujących — przeładuj baterię." }, 400);
      }

      const launchMs = Date.parse(m.launched_at);
      const impactMs = Date.parse(m.impact_at);
      const progress = Math.max(0, Math.min(1, (now - launchMs) / Math.max(1, impactMs - launchMs)));
      const [mLat, mLng] = slerpLatLng(m.origin.lat, m.origin.lng, m.target.lat, m.target.lng, progress);
      const distKm = Math.round(haversineKm(bat.lat, bat.lng, mLat, mLng) * 10) / 10;
      if (distKm > Number(bat.range_km || 450) && !allowOut) {
        return jsonResp({ error: `Pocisk poza zasięgiem radaru (${Math.round(distKm)} km > ${Math.round(bat.range_km)} km).` }, 400);
      }

      bat.interceptors_left = Math.max(0, Number(bat.interceptors_left || 0) - 1);
      const rate = Number(bat.success_rate || 70);
      const roll = crypto.randomInt(1, 101);
      const success = override === "SUCCESS" ? true : override === "FAIL" ? false : roll <= rate;

      const attempt = {
        id: shortId(),
        timestamp: nowIso,
        lat: Number(mLat.toFixed(5)),
        lng: Number(mLng.toFixed(5)),
        battery_id: bat.id,
        battery_name: bat.name,
        battery_lat: bat.lat,
        battery_lng: bat.lng,
        distance_km: distKm,
        success_rate: rate,
        roll,
        override,
        success,
      };

      m.intercept_attempts = Array.isArray(m.intercept_attempts) ? m.intercept_attempts : [];
      m.intercept_attempts.push(attempt);
      m.history = Array.isArray(m.history) ? m.history : [];
      bat.history = Array.isArray(bat.history) ? bat.history : [];

      if (success) {
        m.status = "INTERCEPTED";
        m.intercepted_at = nowIso;
        m.intercept = attempt;
        m.history.push({
          id: shortId(),
          timestamp: nowIso,
          event: "INTERCEPTED",
          actor_discord_id: actorId,
          message: `PRZECHWYCONO! Bateria ${bat.name} zniszczyła ${m.designation} (${mLat.toFixed(3)}°, ${mLng.toFixed(3)}°). Rzut: ${roll}/${rate}%.`,
        });
        bat.history.push({
          id: shortId(),
          timestamp: nowIso,
          event: "INTERCEPT_SUCCESS",
          actor_discord_id: actorId,
          message: `SUKCES: Przechwycono ${m.designation} (pozostało ${bat.interceptors_left}/${bat.interceptors_max}).`,
        });
      } else {
        m.history.push({
          id: shortId(),
          timestamp: nowIso,
          event: "INTERCEPT_FAIL",
          actor_discord_id: actorId,
          message: `PRÓBA PRZECHWYCENIA NIEUDANA: ${bat.name} spudłowała (${roll}/${rate}%). Cel leci dalej!`,
        });
        bat.history.push({
          id: shortId(),
          timestamp: nowIso,
          event: "INTERCEPT_FAIL",
          actor_discord_id: actorId,
          message: `PUDŁO: ${m.designation} (pozostało ${bat.interceptors_left}/${bat.interceptors_max}).`,
        });
      }

      await Promise.all([store.setJSON("missiles", missiles), store.setJSON("defense", defense)]);
      return jsonResp({ ok: true, success, attempt, missile: m });
    }

    const missileHistMatch = route.match(/^\/missiles\/([^/]+)\/history$/);
    if (missileHistMatch && method === "POST") {
      const auth = checkAdmin(req, cfg, settings);
      if (auth.error) return auth.error;
      const mid = decodeURIComponent(missileHistMatch[1]);
      const body = await req.json().catch(() => ({}));
      const message = cleanStr(body.message, 400);
      if (!message) return jsonResp({ error: "Treść wpisu jest wymagana." }, 400);
      const m = missiles.find((x) => x.id === mid);
      if (!m) return jsonResp({ error: "Nie znaleziono pocisku." }, 404);
      const ev = cleanStr(body.event, 24, "INTEL").toUpperCase();
      m.history = Array.isArray(m.history) ? m.history : [];
      m.history.push({
        id: shortId(),
        timestamp: utcNowIso(),
        event: ["INTEL", "ALERT", "TELEMETRY", "UPDATE"].includes(ev) ? ev : "INTEL",
        actor_discord_id: String(auth.session.discord_id),
        message,
      });
      await store.setJSON("missiles", missiles);
      return jsonResp(m);
    }

    const missileIdMatch = route.match(/^\/missiles\/([^/]+)$/);
    if (missileIdMatch) {
      const mid = decodeURIComponent(missileIdMatch[1]);
      if (method === "PATCH") {
        const auth = checkAdmin(req, cfg, settings);
        if (auth.error) return auth.error;
        const body = await req.json().catch(() => ({}));
        const m = missiles.find((x) => x.id === mid);
        if (!m) return jsonResp({ error: "Nie znaleziono pocisku." }, 404);
        const now = Date.now();
        const nowIso = new Date(now).toISOString();
        const actorId = String(auth.session.discord_id);
        m.history = Array.isArray(m.history) ? m.history : [];

        if (body.designation !== undefined) {
          const d = cleanStr(body.designation, 60);
          if (d) m.designation = d;
        }
        if (body.notes !== undefined) m.notes = cleanStr(body.notes, 500);
        if (body.operator_discord_id && isValidDiscordId(body.operator_discord_id)) {
          m.operator_discord_id = String(body.operator_discord_id);
        }
        if (body.remaining_seconds !== undefined && m.status === "IN_FLIGHT") {
          const remSec = Math.max(5, Math.min(365 * 24 * 3600, Math.round(Number(body.remaining_seconds))));
          const oldDur = Number(m.duration_seconds || 86400);
          const launchMs = Date.parse(m.launched_at);
          const newImpactMs = now + remSec * 1000;
          m.duration_seconds = Math.max(1, Math.round((newImpactMs - launchMs) / 1000));
          m.impact_at = new Date(newImpactMs).toISOString();
          m.history.push({
            id: shortId(),
            timestamp: nowIso,
            event: "DURATION_CHANGE",
            actor_discord_id: actorId,
            message: `Zmieniono pozostały czas lotu na ${formatDurationPl(remSec)} (${formatDurationPl(oldDur)} → ${formatDurationPl(m.duration_seconds)}).`,
          });
        } else if ((body.duration_seconds !== undefined || body.duration_hours !== undefined) && m.status === "IN_FLIGHT") {
          const newDur = body.duration_seconds !== undefined
            ? Math.round(Number(body.duration_seconds))
            : Math.round(Number(body.duration_hours) * 3600);
          if (!Number.isFinite(newDur) || newDur < 10 || newDur > 365 * 24 * 3600) {
            return jsonResp({ error: "Czas lotu musi wynosić 10 s – 365 dni." }, 400);
          }
          const oldDur = Number(m.duration_seconds || 86400);
          const launchMs = Date.parse(m.launched_at);
          m.duration_seconds = newDur;
          m.impact_at = new Date(launchMs + newDur * 1000).toISOString();
          m.history.push({
            id: shortId(),
            timestamp: nowIso,
            event: "DURATION_CHANGE",
            actor_discord_id: actorId,
            message: `Administrator zmienił czas lotu: ${formatDurationPl(oldDur)} → ${formatDurationPl(newDur)}.`,
          });
        }
        if (body.force_impact === true && m.status === "IN_FLIGHT") {
          m.status = "IMPACT";
          m.impact_at = nowIso;
          m.impacted_at = nowIso;
          m.history.push({
            id: shortId(),
            timestamp: nowIso,
            event: "IMPACT",
            actor_discord_id: actorId,
            message: `Administrator wymusił potwierdzenie uderzenia w ${m.target.label}.`,
          });
        }
        checkImpacts(missiles);
        await store.setJSON("missiles", missiles);
        return jsonResp(m);
      }
      if (method === "DELETE") {
        const auth = checkAdmin(req, cfg, settings);
        if (auth.error) return auth.error;
        const idx = missiles.findIndex((x) => x.id === mid);
        if (idx === -1) return jsonResp({ error: "Nie znaleziono pocisku." }, 404);
        missiles.splice(idx, 1);
        await store.setJSON("missiles", missiles);
        return jsonResp({ ok: true, id: mid });
      }
    }

    // ---------- Defense ----------
    if (route === "/defense" && method === "POST") {
      const auth = checkAdmin(req, cfg, settings);
      if (auth.error) return auth.error;
      const body = await req.json().catch(() => ({}));
      const lat = Number(body.lat);
      const lng = Number(body.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85 || Math.abs(lng) > 180) {
        return jsonResp({ error: "Nieprawidłowe współrzędne baterii." }, 400);
      }
      const typeId = cleanStr(body.type_id, 24, "PATRIOT").toUpperCase();
      const tpl = (settings.defense_types || []).find((t) => t.id === typeId) || {
        id: typeId, range_km: 450, success_rate: 72, interceptors_max: 6,
      };
      const rangeKm = Math.max(20, Math.min(5000, Number(body.range_km ?? tpl.range_km)));
      const successRate = Math.max(1, Math.min(100, Math.round(Number(body.success_rate ?? tpl.success_rate))));
      const maxAmmo = Math.max(1, Math.min(50, Math.round(Number(body.interceptors_max ?? tpl.interceptors_max))));
      const facRaw = cleanStr(body.faction, 20, "COALITION").toUpperCase();
      const faction = VALID_FACTIONS.has(facRaw) ? facRaw : "COALITION";
      const opId = isValidDiscordId(body.operator_discord_id) ? String(body.operator_discord_id) : ownerId;
      const name = cleanStr(body.name, 80) || `${tpl.id}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
      const battery = {
        id: `DEF-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
        name,
        type_id: tpl.id,
        faction,
        lat: Number(lat.toFixed(5)),
        lng: Number(lng.toFixed(5)),
        range_km: Number(rangeKm.toFixed(1)),
        success_rate: successRate,
        interceptors_left: maxAmmo,
        interceptors_max: maxAmmo,
        operator_discord_id: opId,
        active: true,
        notes: cleanStr(body.notes, 400),
        history: [
          {
            id: shortId(),
            timestamp: utcNowIso(),
            event: "DEPLOY",
            actor_discord_id: String(auth.session.discord_id),
            message: `Rozmieszczono baterię ${name} (${tpl.id}, zasięg ${Math.round(rangeKm)} km, skuteczność ${successRate}%).`,
          },
        ],
      };
      defense.push(battery);
      await store.setJSON("defense", defense);
      return jsonResp(battery, 201);
    }

    const defenseIdMatch = route.match(/^\/defense\/([^/]+)$/);
    if (defenseIdMatch) {
      const bid = decodeURIComponent(defenseIdMatch[1]);
      if (method === "PATCH") {
        const auth = checkAdmin(req, cfg, settings);
        if (auth.error) return auth.error;
        const bat = defense.find((b) => b.id === bid);
        if (!bat) return jsonResp({ error: "Nie znaleziono baterii." }, 404);
        const body = await req.json().catch(() => ({}));
        if (body.name !== undefined) bat.name = cleanStr(body.name, 80) || bat.name;
        if (body.range_km !== undefined) bat.range_km = Math.max(20, Math.min(5000, Number(body.range_km)));
        if (body.success_rate !== undefined) bat.success_rate = Math.max(1, Math.min(100, Math.round(Number(body.success_rate))));
        if (body.reload === true) bat.interceptors_left = Number(bat.interceptors_max || 6);
        if (body.active !== undefined) bat.active = Boolean(body.active);
        if (body.notes !== undefined) bat.notes = cleanStr(body.notes, 400);
        await store.setJSON("defense", defense);
        return jsonResp(bat);
      }
      if (method === "DELETE") {
        const auth = checkAdmin(req, cfg, settings);
        if (auth.error) return auth.error;
        const idx = defense.findIndex((b) => b.id === bid);
        if (idx === -1) return jsonResp({ error: "Nie znaleziono baterii." }, 404);
        defense.splice(idx, 1);
        await store.setJSON("defense", defense);
        return jsonResp({ ok: true, id: bid });
      }
    }

    // ---------- Personnel ----------
    if (route === "/personnel" && method === "POST") {
      const auth = checkAdmin(req, cfg, settings);
      if (auth.error) return auth.error;
      const body = await req.json().catch(() => ({}));
      const did = cleanStr(body.discord_id, 22);
      if (!isValidDiscordId(did)) return jsonResp({ error: "Podaj prawidłowe Discord ID (15–22 cyfry)." }, 400);
      if (personnel.some((p) => p.discord_id === did)) {
        return jsonResp({ error: "To Discord ID już istnieje." }, 409);
      }
      const rc = cleanStr(body.rank_code, 8, "PVT").toUpperCase();
      if (!VALID_RANKS.has(rc)) return jsonResp({ error: "Nieprawidłowy stopień wojskowy." }, 400);
      const facRaw = cleanStr(body.faction, 20, "COALITION").toUpperCase();
      const stRaw = cleanStr(body.status, 20, "ACTIVE").toUpperCase();
      const entry = {
        discord_id: did,
        display_name: cleanStr(body.display_name, 80) || `Operator ${did.slice(-4)}`,
        callsign: cleanStr(body.callsign, 32) || `UNIT-${did.slice(-3)}`,
        rank_code: rc,
        unit: cleanStr(body.unit, 80),
        faction: VALID_FACTIONS.has(facRaw) ? facRaw : "COALITION",
        status: VALID_PERSONNEL_STATUS.has(stRaw) ? stRaw : "ACTIVE",
        avatar_url: cleanStr(body.avatar_url, 300),
        notes: cleanStr(body.notes, 400),
      };
      personnel.push(entry);
      await store.setJSON("personnel", personnel);
      return jsonResp(entry, 201);
    }

    if (route === "/personnel/sync-discord" && method === "POST") {
      const auth = checkAdmin(req, cfg, settings);
      if (auth.error) return auth.error;
      if (!cfg.botToken) {
        return jsonResp({ error: "Ustaw DISCORD_BOT_TOKEN w zmiennych środowiskowych Netlify." }, 400);
      }
      let updated = 0;
      for (const p of personnel) {
        try {
          const r = await fetch(`https://discord.com/api/v10/users/${p.discord_id}`, {
            headers: { Authorization: `Bot ${cfg.botToken}` },
          });
          if (r.ok) {
            const u = await r.json();
            const dName = u.global_name || u.username || "";
            if (dName) p.display_name = dName;
            if (u.avatar) {
              p.avatar_url = `https://cdn.discordapp.com/avatars/${p.discord_id}/${u.avatar}.png?size=128`;
            }
            updated++;
          }
        } catch {
          // continue syncing remaining users
        }
      }
      if (updated > 0) await store.setJSON("personnel", personnel);
      return jsonResp({ ok: true, updated });
    }

    const personIdMatch = route.match(/^\/personnel\/([^/]+)$/);
    if (personIdMatch) {
      const did = decodeURIComponent(personIdMatch[1]);
      if (method === "PUT") {
        const auth = checkAdmin(req, cfg, settings);
        if (auth.error) return auth.error;
        const p = personnel.find((x) => x.discord_id === did);
        if (!p) return jsonResp({ error: "Nie znaleziono osoby." }, 404);
        const body = await req.json().catch(() => ({}));
        if (body.rank_code !== undefined) {
          const rc = cleanStr(body.rank_code, 8).toUpperCase();
          if (!VALID_RANKS.has(rc)) return jsonResp({ error: "Nieprawidłowy stopień wojskowy." }, 400);
          p.rank_code = rc;
        }
        if (body.display_name !== undefined) p.display_name = cleanStr(body.display_name, 80) || p.display_name;
        if (body.callsign !== undefined) p.callsign = cleanStr(body.callsign, 32);
        if (body.unit !== undefined) p.unit = cleanStr(body.unit, 80);
        if (body.faction !== undefined && VALID_FACTIONS.has(String(body.faction).toUpperCase())) {
          p.faction = String(body.faction).toUpperCase();
        }
        if (body.status !== undefined && VALID_PERSONNEL_STATUS.has(String(body.status).toUpperCase())) {
          p.status = String(body.status).toUpperCase();
        }
        if (body.notes !== undefined) p.notes = cleanStr(body.notes, 400);
        await store.setJSON("personnel", personnel);
        return jsonResp(p);
      }
      if (method === "DELETE") {
        const auth = checkAdmin(req, cfg, settings);
        if (auth.error) return auth.error;
        if (did === ownerId) return jsonResp({ error: "Nie można usunąć właściciela systemu." }, 400);
        const idx = personnel.findIndex((x) => x.discord_id === did);
        if (idx === -1) return jsonResp({ error: "Nie znaleziono osoby." }, 404);
        personnel.splice(idx, 1);
        await store.setJSON("personnel", personnel);
        return jsonResp({ ok: true });
      }
    }

    // ---------- Settings & Export ----------
    if (route === "/settings" && method === "PUT") {
      const auth = checkAdmin(req, cfg, settings);
      if (auth.error) return auth.error;
      const body = await req.json().catch(() => ({}));
      if (body.server_name !== undefined) settings.server_name = cleanStr(body.server_name, 60) || settings.server_name;
      if (body.server_subtitle !== undefined) settings.server_subtitle = cleanStr(body.server_subtitle, 100);
      if (body.default_flight_hours !== undefined) {
        const dfh = Number(body.default_flight_hours);
        if (Number.isFinite(dfh) && dfh >= 0.05 && dfh <= 720) settings.default_flight_hours = Number(dfh.toFixed(2));
      }
      if (body.defcon_thresholds_km && typeof body.defcon_thresholds_km === "object") {
        const d1 = Number(body.defcon_thresholds_km.defcon_1);
        const d2 = Number(body.defcon_thresholds_km.defcon_2);
        const d3 = Number(body.defcon_thresholds_km.defcon_3);
        if (![d1, d2, d3].every(Number.isFinite) || !(d1 > 0 && d1 < d2 && d2 < d3)) {
          return jsonResp({ error: "Progi muszą spełniać warunek: DEFCON 1 < DEFCON 2 < DEFCON 3." }, 400);
        }
        settings.defcon_thresholds_km = { defcon_1: d1, defcon_2: d2, defcon_3: d3 };
      }
      await store.setJSON("settings", settings);
      return jsonResp(settings);
    }

    if (route === "/export" && method === "GET") {
      const auth = checkAdmin(req, cfg, settings);
      if (auth.error) return auth.error;
      return new Response(
        JSON.stringify({ exported_at: utcNowIso(), settings, personnel, missiles, defense }, null, 2),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Disposition": 'attachment; filename="army_command_backup.json"',
          },
        }
      );
    }

    return jsonResp({ error: `Nieznana ścieżka API: ${method} ${route}` }, 404);
  } catch (err) {
    return jsonResp({ error: `Błąd serwera: ${err?.message || String(err)}` }, 500);
  }
}
