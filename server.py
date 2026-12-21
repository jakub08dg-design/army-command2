import asyncio
import base64
import hashlib
import hmac
import json
import math
import os
import secrets
import time
import urllib.parse
import uuid
from datetime import datetime, timezone, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional

import aiohttp
from aiohttp import web

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

BASE_DIR = Path(__file__).resolve().parent
CONFIG_DIR = BASE_DIR / "config"
DATA_DIR = BASE_DIR / "data"
STATIC_DIR = BASE_DIR / "static"

SETTINGS_FILE = CONFIG_DIR / "settings.json"
PERSONNEL_FILE = CONFIG_DIR / "personnel.json"
MISSILES_FILE = DATA_DIR / "missiles.json"
DEFENSE_FILE = DATA_DIR / "defense.json"
SECRET_FILE = DATA_DIR / ".session_secret"
LOCAL_TOKEN_FILE = DATA_DIR / ".local_admin_token"

PORT = int(os.environ.get("PORT", "8080"))
HOST = os.environ.get("HOST", "0.0.0.0")

DISCORD_CLIENT_ID = os.environ.get("DISCORD_CLIENT_ID", "").strip()
DISCORD_CLIENT_SECRET = os.environ.get("DISCORD_CLIENT_SECRET", "").strip()
DISCORD_REDIRECT_URI = os.environ.get(
    "DISCORD_REDIRECT_URI", f"http://localhost:{PORT}/api/auth/callback"
).strip()
DISCORD_BOT_TOKEN = os.environ.get("DISCORD_BOT_TOKEN", "").strip()

DISCORD_OAUTH_ENABLED = bool(DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET)
AUTH_MODE = "discord" if DISCORD_OAUTH_ENABLED else "local_setup"

SESSION_COOKIE = "tactical_session"
OAUTH_STATE_COOKIE = "tactical_oauth_state"

VALID_RANKS = {
    "PVT", "PV2", "PFC", "SPC", "CPL", "SGT", "SSG", "SFC", "MSG", "1SG",
    "SGM", "CSM", "SMA",
    "WO1", "CW2", "CW3", "CW4", "CW5",
    "2LT", "1LT", "CPT", "MAJ", "LTC", "COL", "BG", "MG", "LTG", "GEN", "GA",
}
VALID_FACTIONS = {"COALITION", "OPFOR", "NEUTRAL"}
VALID_PERSONNEL_STATUS = {"ACTIVE", "DEPLOYED", "RESERVE", "KIA", "MIA", "OFFLINE"}


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def iso_utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def parse_iso(value: str) -> datetime:
    if value.endswith("Z"):
        value = value[:-1] + "+00:00"
    dt = datetime.fromisoformat(value)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    r = 6371.0
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlam = math.radians(lng2 - lng1)
    a = math.sin(dphi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlam / 2) ** 2
    c = 2 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))
    return r * c


def slerp_latlng(lat1: float, lng1: float, lat2: float, lng2: float, t: float):
    if t <= 0.0:
        return lat1, lng1
    if t >= 1.0:
        return lat2, lng2
    def to_vec(lat, lng):
        p = math.radians(lat)
        l = math.radians(lng)
        cp = math.cos(p)
        return (cp * math.cos(l), cp * math.sin(l), math.sin(p))
    a = to_vec(lat1, lng1)
    b = to_vec(lat2, lng2)
    dot = max(-1.0, min(1.0, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))
    omega = math.acos(dot)
    if omega < 1e-6:
        return lat1, lng1
    sin_o = math.sin(omega)
    k1 = math.sin((1.0 - t) * omega) / sin_o
    k2 = math.sin(t * omega) / sin_o
    x = k1 * a[0] + k2 * b[0]
    y = k1 * a[1] + k2 * b[1]
    z = k1 * a[2] + k2 * b[2]
    lat = math.degrees(math.atan2(z, math.sqrt(x * x + y * y)))
    lng = math.degrees(math.atan2(y, x))
    return lat, lng


def atomic_write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def read_json(path: Path, default: Any) -> Any:
    if not path.exists():
        return default
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def get_or_create_secret() -> bytes:
    env_secret = os.environ.get("SESSION_SECRET", "").strip()
    if env_secret:
        return env_secret.encode("utf-8")
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if SECRET_FILE.exists():
        saved = SECRET_FILE.read_text(encoding="utf-8").strip()
        if len(saved) >= 32:
            return saved.encode("utf-8")
    generated = secrets.token_hex(32)
    SECRET_FILE.write_text(generated, encoding="utf-8")
    return generated.encode("utf-8")


def get_or_create_local_token() -> str:
    env_tok = os.environ.get("LOCAL_ADMIN_TOKEN", "").strip()
    if env_tok:
        return env_tok
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if LOCAL_TOKEN_FILE.exists():
        saved = LOCAL_TOKEN_FILE.read_text(encoding="utf-8").strip()
        if len(saved) >= 8:
            return saved
    generated = secrets.token_urlsafe(9).upper()
    LOCAL_TOKEN_FILE.write_text(generated, encoding="utf-8")
    return generated


SESSION_SECRET = get_or_create_secret()
LOCAL_ADMIN_TOKEN = "" if DISCORD_OAUTH_ENABLED else get_or_create_local_token()


def sign_payload(payload: Dict[str, Any]) -> str:
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    b64 = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    sig = hmac.new(SESSION_SECRET, b64.encode("ascii"), hashlib.sha256).digest()
    sig_b64 = base64.urlsafe_b64encode(sig).decode("ascii").rstrip("=")
    return f"{b64}.{sig_b64}"


def verify_token(token: Optional[str]) -> Optional[Dict[str, Any]]:
    if not token or "." not in token:
        return None
    b64, sig_b64 = token.split(".", 1)
    expected = hmac.new(SESSION_SECRET, b64.encode("ascii"), hashlib.sha256).digest()
    expected_b64 = base64.urlsafe_b64encode(expected).decode("ascii").rstrip("=")
    if not hmac.compare_digest(sig_b64, expected_b64):
        return None
    padded = b64 + "=" * (-len(b64) % 4)
    try:
        data = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    if data.get("exp", 0) < time.time():
        return None
    return data


def clean_str(val: Any, max_len: int = 160, default: str = "") -> str:
    if val is None:
        return default
    s = str(val).strip()
    return s[:max_len]


def is_valid_discord_id(val: str) -> bool:
    return val.isdigit() and 15 <= len(val) <= 22


def default_settings() -> Dict[str, Any]:
    return {
        "server_name": "DOWÓDZTWO OPERACYJNE",
        "server_subtitle": "GLOBALNA SIEĆ WYKRYWANIA I KONTROLI POCISKÓW",
        "owner_discord_id": "686561233876680799",
        "default_flight_hours": 24,
        "defcon_thresholds_km": {
            "defcon_1": 800,
            "defcon_2": 2500,
            "defcon_3": 6000,
        },
        "map_default_center": [48.5, 14.0],
        "map_default_zoom": 3,
        "missile_types": [
            {
                "id": "LGM-30G",
                "name": "LGM-30G Minuteman III (ICBM)",
                "max_altitude_km": 1200,
                "cruise_mach": 23.0,
                "warhead": "Termojądrowa W87 (symulacja)",
                "color": "#ff4d4f",
            }
        ],
    }


def seed_demo_missiles() -> List[Dict[str, Any]]:
    now = utc_now()
    # Demo 1: Active ICBM transatlantic ~6500 km, launched 14h ago, 24h flight -> ~10h left (~2700 km remaining -> DEFCON 3)
    m1_launch = now - timedelta(hours=14, minutes=12)
    m1_dur = 24 * 3600
    m1_origin = {"lat": 34.7420, "lng": -120.5724, "label": "Baza Vandenberg, USA"}
    m1_target = {"lat": 52.2297, "lng": 21.0122, "label": "Sektor Warszawa, PL"}
    m1_dist = round(haversine_km(m1_origin["lat"], m1_origin["lng"], m1_target["lat"], m1_target["lng"]), 1)

    # Demo 2: Active Hypersonic regional ~2100 km, launched 20h ago, 24h flight -> ~4h left (~350 km remaining -> DEFCON 1/2)
    m2_launch = now - timedelta(hours=19, minutes=30)
    m2_dur = 24 * 3600
    m2_origin = {"lat": 37.0902, "lng": 26.8000, "label": "Platforma Morza Egejskiego"}
    m2_target = {"lat": 50.0755, "lng": 14.4378, "label": "Sektor Praga, CZ"}
    m2_dist = round(haversine_km(m2_origin["lat"], m2_origin["lng"], m2_target["lat"], m2_target["lng"]), 1)

    # Demo 3: Impacted missile left on map (can be deleted by admin)
    m3_launch = now - timedelta(hours=30)
    m3_dur = 24 * 3600
    m3_impact = m3_launch + timedelta(seconds=m3_dur)
    m3_origin = {"lat": 56.1304, "lng": -4.2518, "label": "Baza Clyde, UK"}
    m3_target = {"lat": 59.3293, "lng": 18.0686, "label": "Sektor Bałtyk / Sztokholm"}
    m3_dist = round(haversine_km(m3_origin["lat"], m3_origin["lng"], m3_target["lat"], m3_target["lng"]), 1)

    return [
        {
            "id": "MSL-DEMO-01",
            "designation": "ICBM-01 „ATLAS”",
            "missile_type_id": "LGM-30G",
            "status": "IN_FLIGHT",
            "origin": m1_origin,
            "target": m1_target,
            "distance_km": m1_dist,
            "launched_at": iso_utc(m1_launch),
            "duration_seconds": m1_dur,
            "impact_at": iso_utc(m1_launch + timedelta(seconds=m1_dur)),
            "impacted_at": None,
            "launched_by_discord_id": "686561233876680799",
            "operator_discord_id": "100000000000000001",
            "faction": "COALITION",
            "notes": "Przykładowy lot demonstracyjny — kliknij linię, aby zobaczyć telemetrię lub usuń w panelu admina.",
            "history": [
                {
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": iso_utc(m1_launch),
                    "event": "LAUNCH",
                    "actor_discord_id": "686561233876680799",
                    "message": f"Autoryzowano start pocisku ICBM-01 „ATLAS” ({m1_origin['label']} → {m1_target['label']}). Czas lotu: 24h 00m. Dystans: {m1_dist:.0f} km.",
                },
                {
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": iso_utc(m1_launch + timedelta(hours=2)),
                    "event": "TELEMETRY",
                    "actor_discord_id": "SYSTEM",
                    "message": "Pocisk osiągnął fazę balistyczną środkową (Midcourse). Sygnatura potwierdzona przez radary orbitalne.",
                },
            ],
        },
        {
            "id": "MSL-DEMO-02",
            "designation": "HGV-07 „VALKYRIE”",
            "missile_type_id": "AGM-183",
            "status": "IN_FLIGHT",
            "origin": m2_origin,
            "target": m2_target,
            "distance_km": m2_dist,
            "launched_at": iso_utc(m2_launch),
            "duration_seconds": m2_dur,
            "impact_at": iso_utc(m2_launch + timedelta(seconds=m2_dur)),
            "impacted_at": None,
            "launched_by_discord_id": "686561233876680799",
            "operator_discord_id": "100000000000000005",
            "faction": "OPFOR",
            "notes": "Wykryto hipersoniczny pojazd szybujący w strefie zbliżania — wysoki poziom zagrożenia DEFCON.",
            "history": [
                {
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": iso_utc(m2_launch),
                    "event": "LAUNCH",
                    "actor_discord_id": "686561233876680799",
                    "message": f"Wykryto start HGV-07 „VALKYRIE” ({m2_origin['label']} → {m2_target['label']}). Czas lotu: 24h 00m.",
                },
                {
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": iso_utc(m2_launch + timedelta(hours=12)),
                    "event": "ALERT",
                    "actor_discord_id": "SYSTEM",
                    "message": "Obiekt przekroczył próg dystansu — podniesiono gotowość obrony przeciwlotniczej.",
                },
            ],
        },
        {
            "id": "MSL-DEMO-03",
            "designation": "SLBM-03 „TRIDENT”",
            "missile_type_id": "UGM-133",
            "status": "IMPACT",
            "origin": m3_origin,
            "target": m3_target,
            "distance_km": m3_dist,
            "launched_at": iso_utc(m3_launch),
            "duration_seconds": m3_dur,
            "impact_at": iso_utc(m3_impact),
            "impacted_at": iso_utc(m3_impact),
            "launched_by_discord_id": "686561233876680799",
            "operator_discord_id": "100000000000000003",
            "faction": "COALITION",
            "notes": "Przykładowy punkt uderzenia pozostawiony na mapie. Administrator może usunąć go razem z pociskiem.",
            "history": [
                {
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": iso_utc(m3_launch),
                    "event": "LAUNCH",
                    "actor_discord_id": "686561233876680799",
                    "message": f"Start pocisku SLBM-03 „TRIDENT” z {m3_origin['label']} w kierunku {m3_target['label']}.",
                },
                {
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": iso_utc(m3_impact),
                    "event": "IMPACT",
                    "actor_discord_id": "SYSTEM",
                    "message": f"POTWIERDZONO UDERZENIE w sektorze {m3_target['label']} ({m3_target['lat']:.3f}, {m3_target['lng']:.3f}). Punkt uderzenia oznaczony na mapie.",
                },
            ],
        },
    ]


def seed_demo_defense() -> List[Dict[str, Any]]:
    now = iso_utc(utc_now())
    return [
        {
            "id": "DEF-DEMO-01",
            "name": "Patriot „TARCZA-1” (Redzikowo)",
            "type_id": "PATRIOT",
            "faction": "COALITION",
            "lat": 54.4789,
            "lng": 17.1055,
            "range_km": 600,
            "success_rate": 72,
            "interceptors_left": 6,
            "interceptors_max": 6,
            "operator_discord_id": "100000000000000006",
            "active": True,
            "notes": "Przykładowa bateria obrony przeciwrakietowej Sektora Północ.",
            "history": [
                {
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": now,
                    "event": "DEPLOY",
                    "actor_discord_id": "686561233876680799",
                    "message": "Rozmieszczono baterię MIM-104 Patriot PAC-3 (zasięg 600 km, gotowość 6/6 pocisków).",
                }
            ],
        },
        {
            "id": "DEF-DEMO-02",
            "name": "THAAD „AEGIS-CENTRAL” (Praga)",
            "type_id": "THAAD",
            "faction": "COALITION",
            "lat": 50.0755,
            "lng": 14.4378,
            "range_km": 850,
            "success_rate": 84,
            "interceptors_left": 4,
            "interceptors_max": 4,
            "operator_discord_id": "100000000000000003",
            "active": True,
            "notes": "Osłona antybalistyczna Europy Środkowej — gotowa do przechwycenia celów w strefie podejścia.",
            "history": [
                {
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": now,
                    "event": "DEPLOY",
                    "actor_discord_id": "686561233876680799",
                    "message": "Rozmieszczono baterię THAAD (zasięg 850 km, skuteczność 84%, gotowość 4/4).",
                }
            ],
        },
        {
            "id": "DEF-DEMO-03",
            "name": "Aegis BMD „NORTH-SEA”",
            "type_id": "AEGIS",
            "faction": "COALITION",
            "lat": 56.2,
            "lng": 3.5,
            "range_km": 1250,
            "success_rate": 78,
            "interceptors_left": 6,
            "interceptors_max": 6,
            "operator_discord_id": "100000000000000001",
            "active": True,
            "notes": "Okręt systemu Aegis BMD patrolujący Morze Północne.",
            "history": [
                {
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": now,
                    "event": "DEPLOY",
                    "actor_discord_id": "686561233876680799",
                    "message": "System Aegis BMD wszedł na pozycję patrolu (zasięg 1250 km).",
                }
            ],
        },
    ]


class StateStore:
    def __init__(self) -> None:
        self.lock = asyncio.Lock()
        self.subscribers: List[asyncio.Queue] = []
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        self.settings: Dict[str, Any] = read_json(SETTINGS_FILE, default_settings())
        if not SETTINGS_FILE.exists():
            atomic_write_json(SETTINGS_FILE, self.settings)
        self.personnel: List[Dict[str, Any]] = read_json(PERSONNEL_FILE, [])
        if not PERSONNEL_FILE.exists():
            atomic_write_json(PERSONNEL_FILE, self.personnel)
        if not MISSILES_FILE.exists():
            self.missiles = seed_demo_missiles()
            atomic_write_json(MISSILES_FILE, self.missiles)
        else:
            self.missiles = read_json(MISSILES_FILE, [])
        if not DEFENSE_FILE.exists():
            self.defense = seed_demo_defense()
            atomic_write_json(DEFENSE_FILE, self.defense)
        else:
            self.defense = read_json(DEFENSE_FILE, [])

    def get_owner_id(self) -> str:
        return str(self.settings.get("owner_discord_id", "686561233876680799"))

    async def broadcast(self, event_type: str, payload: Dict[str, Any]) -> None:
        msg = json.dumps({"type": event_type, "data": payload, "server_time": iso_utc(utc_now())}, ensure_ascii=False)
        dead: List[asyncio.Queue] = []
        for q in list(self.subscribers):
            try:
                q.put_nowait(msg)
            except asyncio.QueueFull:
                dead.append(q)
        for q in dead:
            if q in self.subscribers:
                self.subscribers.remove(q)

    def check_impacts_locked(self) -> List[Dict[str, Any]]:
        now = utc_now()
        impacted: List[Dict[str, Any]] = []
        changed = False
        for m in self.missiles:
            if m.get("status") != "IN_FLIGHT":
                continue
            try:
                imp_dt = parse_iso(m["impact_at"])
            except Exception:
                continue
            if now >= imp_dt:
                m["status"] = "IMPACT"
                m["impacted_at"] = iso_utc(imp_dt)
                target = m.get("target", {})
                hist = m.setdefault("history", [])
                hist.append({
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": iso_utc(imp_dt),
                    "event": "IMPACT",
                    "actor_discord_id": "SYSTEM",
                    "message": (
                        f"POTWIERDZONO UDERZENIE: {m.get('designation', m['id'])} "
                        f"osiągnął cel ({target.get('label', 'Brak etykiety')} — "
                        f"{float(target.get('lat', 0)):.3f}, {float(target.get('lng', 0)):.3f})."
                    ),
                })
                changed = True
                impacted.append(m)
        if changed:
            atomic_write_json(MISSILES_FILE, self.missiles)
        return impacted

    def build_public_state(self, auth_info: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "server_time": iso_utc(utc_now()),
            "settings": self.settings,
            "personnel": self.personnel,
            "missiles": self.missiles,
            "defense": self.defense,
            "auth": auth_info,
        }


def get_session(request: web.Request) -> Optional[Dict[str, Any]]:
    raw = request.cookies.get(SESSION_COOKIE)
    return verify_token(raw)


def build_auth_info(request: web.Request, store: StateStore) -> Dict[str, Any]:
    sess = get_session(request)
    owner_id = store.get_owner_id()
    if sess:
        uid = str(sess.get("discord_id", ""))
        is_admin = uid == owner_id
        return {
            "authenticated": True,
            "is_admin": is_admin,
            "mode": AUTH_MODE,
            "owner_discord_id": owner_id,
            "discord_bot_enabled": bool(DISCORD_BOT_TOKEN),
            "user": {
                "discord_id": uid,
                "username": sess.get("username", ""),
                "global_name": sess.get("global_name", ""),
                "avatar_url": sess.get("avatar_url", ""),
                "auth_via": sess.get("auth_via", AUTH_MODE),
            },
        }
    return {
        "authenticated": False,
        "is_admin": False,
        "mode": AUTH_MODE,
        "owner_discord_id": owner_id,
        "discord_bot_enabled": bool(DISCORD_BOT_TOKEN),
        "user": None,
    }


def require_admin(request: web.Request, store: StateStore) -> Dict[str, Any]:
    sess = get_session(request)
    if not sess:
        raise web.HTTPUnauthorized(
            text=json.dumps({"error": "Wymagane logowanie administratora."}),
            content_type="application/json",
        )
    if str(sess.get("discord_id", "")) != store.get_owner_id():
        raise web.HTTPForbidden(
            text=json.dumps({"error": "Brak uprawnień administratora dla tego Discord ID."}),
            content_type="application/json",
        )
    return sess


def set_session_cookie(response: web.StreamResponse, user_data: Dict[str, Any]) -> None:
    payload = {
        **user_data,
        "exp": int(time.time()) + 7 * 24 * 3600,
    }
    token = sign_payload(payload)
    response.set_cookie(
        SESSION_COOKIE,
        token,
        httponly=True,
        samesite="Lax",
        max_age=7 * 24 * 3600,
        path="/",
    )


def format_duration_pl(seconds: int) -> str:
    seconds = max(0, int(seconds))
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    if s == 0:
        return f"{h}h {m:02d}m"
    return f"{h}h {m:02d}m {s:02d}s"


def create_app() -> web.Application:
    app = web.Application(client_max_size=2 * 1024 * 1024)
    store = StateStore()
    app["store"] = store

    # ---------- Auth endpoints ----------

    async def handle_auth_me(request: web.Request) -> web.Response:
        return web.json_response(build_auth_info(request, store))

    async def handle_auth_discord(request: web.Request) -> web.StreamResponse:
        if not DISCORD_OAUTH_ENABLED:
            raise web.HTTPBadRequest(text="Discord OAuth2 nie jest skonfigurowane w pliku .env.")
        state = secrets.token_urlsafe(24)
        params = urllib.parse.urlencode({
            "client_id": DISCORD_CLIENT_ID,
            "redirect_uri": DISCORD_REDIRECT_URI,
            "response_type": "code",
            "scope": "identify",
            "state": state,
        })
        resp = web.HTTPFound(f"https://discord.com/api/oauth2/authorize?{params}")
        resp.set_cookie(OAUTH_STATE_COOKIE, state, httponly=True, samesite="Lax", max_age=300, path="/")
        return resp

    async def handle_auth_callback(request: web.Request) -> web.StreamResponse:
        if not DISCORD_OAUTH_ENABLED:
            raise web.HTTPBadRequest(text="Discord OAuth2 nie jest skonfigurowane.")
        code = request.query.get("code", "")
        state = request.query.get("state", "")
        expected_state = request.cookies.get(OAUTH_STATE_COOKIE, "")
        if not code or not state or not expected_state or not hmac.compare_digest(state, expected_state):
            raise web.HTTPFound("/?auth=error_state")

        async with aiohttp.ClientSession() as session:
            async with session.post(
                "https://discord.com/api/v10/oauth2/token",
                data={
                    "client_id": DISCORD_CLIENT_ID,
                    "client_secret": DISCORD_CLIENT_SECRET,
                    "grant_type": "authorization_code",
                    "code": code,
                    "redirect_uri": DISCORD_REDIRECT_URI,
                },
                headers={"Content-Type": "application/x-www-form-urlencoded"},
            ) as tok_resp:
                if tok_resp.status != 200:
                    raise web.HTTPFound("/?auth=error_token")
                tok_data = await tok_resp.json()
                access_token = tok_data.get("access_token", "")

            async with session.get(
                "https://discord.com/api/v10/users/@me",
                headers={"Authorization": f"Bearer {access_token}"},
            ) as me_resp:
                if me_resp.status != 200:
                    raise web.HTTPFound("/?auth=error_user")
                user = await me_resp.json()

        uid = str(user.get("id", ""))
        avatar_hash = user.get("avatar")
        avatar_url = f"https://cdn.discordapp.com/avatars/{uid}/{avatar_hash}.png?size=128" if avatar_hash else ""
        resp = web.HTTPFound("/?auth=ok")
        resp.del_cookie(OAUTH_STATE_COOKIE, path="/")
        set_session_cookie(resp, {
            "discord_id": uid,
            "username": user.get("username", ""),
            "global_name": user.get("global_name") or user.get("username", ""),
            "avatar_url": avatar_url,
            "auth_via": "discord",
        })
        return resp

    async def handle_auth_local(request: web.Request) -> web.Response:
        if DISCORD_OAUTH_ENABLED:
            return web.json_response(
                {"error": "Logowanie lokalne jest wyłączone, ponieważ aktywne jest Discord OAuth2."},
                status=403,
            )
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Nieprawidłowe dane JSON."}, status=400)
        token = str(body.get("token", "")).strip()
        if not token or not hmac.compare_digest(token, LOCAL_ADMIN_TOKEN):
            return web.json_response({"error": "Nieprawidłowy token administratora."}, status=401)
        owner_id = store.get_owner_id()
        resp = web.json_response({"ok": True, "discord_id": owner_id})
        set_session_cookie(resp, {
            "discord_id": owner_id,
            "username": "admin_local",
            "global_name": "Administrator (Tryb lokalny)",
            "avatar_url": "",
            "auth_via": "local_setup",
        })
        return resp

    async def handle_auth_logout(request: web.Request) -> web.Response:
        resp = web.json_response({"ok": True})
        resp.del_cookie(SESSION_COOKIE, path="/")
        return resp

    # ---------- State & SSE ----------

    async def handle_state(request: web.Request) -> web.Response:
        async with store.lock:
            store.check_impacts_locked()
            payload = store.build_public_state(build_auth_info(request, store))
        return web.json_response(payload)

    async def handle_events(request: web.Request) -> web.StreamResponse:
        resp = web.StreamResponse(
            status=200,
            headers={
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )
        await resp.prepare(request)
        q: asyncio.Queue = asyncio.Queue(maxsize=50)
        store.subscribers.append(q)
        try:
            init_msg = json.dumps({"type": "connected", "server_time": iso_utc(utc_now())})
            await resp.write(f"data: {init_msg}\n\n".encode("utf-8"))
            while True:
                try:
                    msg = await asyncio.wait_for(q.get(), timeout=20.0)
                    await resp.write(f"data: {msg}\n\n".encode("utf-8"))
                except asyncio.TimeoutError:
                    await resp.write(b": keepalive\n\n")
        except (asyncio.CancelledError, ConnectionResetError, BrokenPipeError):
            pass
        finally:
            if q in store.subscribers:
                store.subscribers.remove(q)
        return resp

    # ---------- Missiles ----------

    async def handle_create_missile(request: web.Request) -> web.Response:
        sess = require_admin(request, store)
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Nieprawidłowy JSON."}, status=400)

        try:
            o_lat = float(body["origin"]["lat"])
            o_lng = float(body["origin"]["lng"])
            t_lat = float(body["target"]["lat"])
            t_lng = float(body["target"]["lng"])
        except (KeyError, TypeError, ValueError):
            return web.json_response({"error": "Nieprawidłowe współrzędne startu lub celu."}, status=400)

        if not (-85 <= o_lat <= 85 and -180 <= o_lng <= 180 and -85 <= t_lat <= 85 and -180 <= t_lng <= 180):
            return web.json_response({"error": "Współrzędne poza zakresem mapy."}, status=400)

        dist_km = round(haversine_km(o_lat, o_lng, t_lat, t_lng), 1)
        if dist_km < 1.0:
            return web.json_response({"error": "Punkt startowy i cel muszą być oddalone od siebie."}, status=400)

        default_hours = float(store.settings.get("default_flight_hours", 24))
        duration_seconds = body.get("duration_seconds")
        duration_hours = body.get("duration_hours")
        try:
            if duration_seconds is not None:
                dur_sec = int(round(float(duration_seconds)))
            elif duration_hours is not None:
                dur_sec = int(round(float(duration_hours) * 3600))
            else:
                dur_sec = int(round(default_hours * 3600))
        except (TypeError, ValueError):
            return web.json_response({"error": "Nieprawidłowy czas lotu."}, status=400)

        if dur_sec < 10 or dur_sec > 365 * 24 * 3600:
            return web.json_response({"error": "Czas lotu musi mieścić się między 10 s a 365 dniami."}, status=400)

        now = utc_now()
        impact_at = now + timedelta(seconds=dur_sec)
        missile_id = f"MSL-{now.strftime('%y%m%d')}-{secrets.token_hex(2).upper()}"
        designation = clean_str(body.get("designation"), 60) or f"ICBM-{secrets.token_hex(2).upper()}"
        origin_label = clean_str(body["origin"].get("label"), 80) or f"{o_lat:.2f}°, {o_lng:.2f}°"
        target_label = clean_str(body["target"].get("label"), 80) or f"{t_lat:.2f}°, {t_lng:.2f}°"
        faction = clean_str(body.get("faction"), 20, "COALITION").upper()
        if faction not in VALID_FACTIONS:
            faction = "COALITION"

        valid_type_ids = {t["id"] for t in store.settings.get("missile_types", [])}
        missile_type_id = clean_str(body.get("missile_type_id"), 30)
        if missile_type_id not in valid_type_ids:
            missile_type_id = next(iter(valid_type_ids), "LGM-30G")

        operator_id = clean_str(body.get("operator_discord_id"), 22, store.get_owner_id())
        if operator_id and not is_valid_discord_id(operator_id):
            operator_id = store.get_owner_id()

        notes = clean_str(body.get("notes"), 500)
        actor_id = str(sess.get("discord_id"))

        missile = {
            "id": missile_id,
            "designation": designation,
            "missile_type_id": missile_type_id,
            "status": "IN_FLIGHT",
            "origin": {"lat": round(o_lat, 5), "lng": round(o_lng, 5), "label": origin_label},
            "target": {"lat": round(t_lat, 5), "lng": round(t_lng, 5), "label": target_label},
            "distance_km": dist_km,
            "launched_at": iso_utc(now),
            "duration_seconds": dur_sec,
            "impact_at": iso_utc(impact_at),
            "impacted_at": None,
            "launched_by_discord_id": actor_id,
            "operator_discord_id": operator_id,
            "faction": faction,
            "notes": notes,
            "history": [
                {
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": iso_utc(now),
                    "event": "LAUNCH",
                    "actor_discord_id": actor_id,
                    "message": (
                        f"Wystrzelono {designation} ({missile_type_id}) z {origin_label} "
                        f"do {target_label}. Dystans: {dist_km:.0f} km. "
                        f"Czas lotu: {format_duration_pl(dur_sec)}."
                    ),
                }
            ],
        }

        async with store.lock:
            store.missiles.insert(0, missile)
            atomic_write_json(MISSILES_FILE, store.missiles)
        await store.broadcast("missile_launched", {"missile": missile})
        return web.json_response(missile, status=201)

    async def handle_update_missile(request: web.Request) -> web.Response:
        sess = require_admin(request, store)
        missile_id = request.match_info["id"]
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Nieprawidłowy JSON."}, status=400)

        actor_id = str(sess.get("discord_id"))
        now = utc_now()

        async with store.lock:
            target_m = next((m for m in store.missiles if m["id"] == missile_id), None)
            if not target_m:
                return web.json_response({"error": "Nie znaleziono pocisku."}, status=404)

            changes: List[str] = []
            hist = target_m.setdefault("history", [])

            if "designation" in body:
                new_des = clean_str(body["designation"], 60)
                if new_des and new_des != target_m.get("designation"):
                    changes.append(f"Zmieniono oznaczenie: {target_m.get('designation')} → {new_des}")
                    target_m["designation"] = new_des

            if "notes" in body:
                target_m["notes"] = clean_str(body["notes"], 500)

            if "origin_label" in body:
                target_m["origin"]["label"] = clean_str(body["origin_label"], 80) or target_m["origin"]["label"]

            if "target_label" in body:
                target_m["target"]["label"] = clean_str(body["target_label"], 80) or target_m["target"]["label"]

            if "operator_discord_id" in body:
                op = clean_str(body["operator_discord_id"], 22)
                if is_valid_discord_id(op):
                    target_m["operator_discord_id"] = op

            if "faction" in body:
                fac = clean_str(body["faction"], 20).upper()
                if fac in VALID_FACTIONS:
                    target_m["faction"] = fac

            if "remaining_seconds" in body and target_m.get("status") == "IN_FLIGHT":
                try:
                    rem_sec = max(5, min(365 * 24 * 3600, int(round(float(body["remaining_seconds"])))))
                except (TypeError, ValueError):
                    return web.json_response({"error": "Nieprawidłowy pozostały czas."}, status=400)
                old_dur = int(target_m["duration_seconds"])
                launched_dt = parse_iso(target_m["launched_at"])
                new_impact_dt = now + timedelta(seconds=rem_sec)
                new_dur = max(1, int(round((new_impact_dt - launched_dt).total_seconds())))
                target_m["duration_seconds"] = new_dur
                target_m["impact_at"] = iso_utc(new_impact_dt)
                hist.append({
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": iso_utc(now),
                    "event": "DURATION_CHANGE",
                    "actor_discord_id": actor_id,
                    "message": (
                        f"Administrator zmienił pozostały czas lotu na {format_duration_pl(rem_sec)} "
                        f"(całkowity: {format_duration_pl(old_dur)} → {format_duration_pl(new_dur)})."
                    ),
                })

            elif ("duration_seconds" in body or "duration_hours" in body) and target_m.get("status") == "IN_FLIGHT":
                try:
                    if "duration_seconds" in body:
                        new_dur = int(round(float(body["duration_seconds"])))
                    else:
                        new_dur = int(round(float(body["duration_hours"]) * 3600))
                except (TypeError, ValueError):
                    return web.json_response({"error": "Nieprawidłowy czas lotu."}, status=400)
                if new_dur < 10 or new_dur > 365 * 24 * 3600:
                    return web.json_response({"error": "Czas lotu musi wynosić 10 s – 365 dni."}, status=400)
                old_dur = int(target_m["duration_seconds"])
                launched_dt = parse_iso(target_m["launched_at"])
                new_impact_dt = launched_dt + timedelta(seconds=new_dur)
                target_m["duration_seconds"] = new_dur
                target_m["impact_at"] = iso_utc(new_impact_dt)
                hist.append({
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": iso_utc(now),
                    "event": "DURATION_CHANGE",
                    "actor_discord_id": actor_id,
                    "message": (
                        f"Administrator zmienił czas lotu: {format_duration_pl(old_dur)} "
                        f"→ {format_duration_pl(new_dur)}."
                    ),
                })

            if body.get("force_impact") is True and target_m.get("status") == "IN_FLIGHT":
                target_m["status"] = "IMPACT"
                target_m["impact_at"] = iso_utc(now)
                target_m["impacted_at"] = iso_utc(now)
                t = target_m["target"]
                hist.append({
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": iso_utc(now),
                    "event": "IMPACT",
                    "actor_discord_id": actor_id,
                    "message": (
                        f"Administrator wymusił potwierdzenie uderzenia w {t.get('label', 'cel')} "
                        f"({t['lat']:.3f}, {t['lng']:.3f})."
                    ),
                })

            if changes:
                hist.append({
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": iso_utc(now),
                    "event": "UPDATE",
                    "actor_discord_id": actor_id,
                    "message": " | ".join(changes),
                })

            # Check if duration edit pushed ETA into the past
            store.check_impacts_locked()
            atomic_write_json(MISSILES_FILE, store.missiles)
            updated = dict(target_m)

        await store.broadcast("missile_updated", {"missile": updated})
        return web.json_response(updated)

    async def handle_add_history(request: web.Request) -> web.Response:
        sess = require_admin(request, store)
        missile_id = request.match_info["id"]
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Nieprawidłowy JSON."}, status=400)
        message = clean_str(body.get("message"), 400)
        if not message:
            return web.json_response({"error": "Treść wpisu jest wymagana."}, status=400)
        event_kind = clean_str(body.get("event"), 24, "INTEL").upper()
        if event_kind not in {"INTEL", "ALERT", "TELEMETRY", "UPDATE"}:
            event_kind = "INTEL"

        entry = {
            "id": str(uuid.uuid4())[:8],
            "timestamp": iso_utc(utc_now()),
            "event": event_kind,
            "actor_discord_id": str(sess.get("discord_id")),
            "message": message,
        }
        async with store.lock:
            target_m = next((m for m in store.missiles if m["id"] == missile_id), None)
            if not target_m:
                return web.json_response({"error": "Nie znaleziono pocisku."}, status=404)
            target_m.setdefault("history", []).append(entry)
            atomic_write_json(MISSILES_FILE, store.missiles)
            updated = dict(target_m)

        await store.broadcast("missile_updated", {"missile": updated})
        return web.json_response(updated)

    async def handle_delete_missile(request: web.Request) -> web.Response:
        require_admin(request, store)
        missile_id = request.match_info["id"]
        async with store.lock:
            before = len(store.missiles)
            store.missiles = [m for m in store.missiles if m["id"] != missile_id]
            if len(store.missiles) == before:
                return web.json_response({"error": "Nie znaleziono pocisku."}, status=404)
            atomic_write_json(MISSILES_FILE, store.missiles)
        await store.broadcast("missile_deleted", {"id": missile_id})
        return web.json_response({"ok": True, "id": missile_id})

    # ---------- Personnel ----------

    async def handle_add_personnel(request: web.Request) -> web.Response:
        require_admin(request, store)
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Nieprawidłowy JSON."}, status=400)
        did = clean_str(body.get("discord_id"), 22)
        if not is_valid_discord_id(did):
            return web.json_response({"error": "Podaj prawidłowe Discord ID (15–22 cyfry)."}, status=400)
        rank_code = clean_str(body.get("rank_code"), 8, "PVT").upper()
        if rank_code not in VALID_RANKS:
            return web.json_response({"error": "Nieprawidłowy kod stopnia wojskowego."}, status=400)
        faction = clean_str(body.get("faction"), 20, "COALITION").upper()
        if faction not in VALID_FACTIONS:
            faction = "COALITION"
        status = clean_str(body.get("status"), 20, "ACTIVE").upper()
        if status not in VALID_PERSONNEL_STATUS:
            status = "ACTIVE"

        entry = {
            "discord_id": did,
            "display_name": clean_str(body.get("display_name"), 80) or f"Operator {did[-4:]}",
            "callsign": clean_str(body.get("callsign"), 32) or f"UNIT-{did[-3:]}",
            "rank_code": rank_code,
            "unit": clean_str(body.get("unit"), 80),
            "faction": faction,
            "status": status,
            "avatar_url": clean_str(body.get("avatar_url"), 300),
            "notes": clean_str(body.get("notes"), 400),
        }

        async with store.lock:
            if any(p["discord_id"] == did for p in store.personnel):
                return web.json_response({"error": "To Discord ID już istnieje w konfiguracji."}, status=409)
            store.personnel.append(entry)
            atomic_write_json(PERSONNEL_FILE, store.personnel)

        await store.broadcast("personnel_updated", {"personnel": store.personnel})
        return web.json_response(entry, status=201)

    async def handle_update_personnel(request: web.Request) -> web.Response:
        require_admin(request, store)
        did = request.match_info["discord_id"]
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Nieprawidłowy JSON."}, status=400)

        async with store.lock:
            person = next((p for p in store.personnel if p["discord_id"] == did), None)
            if not person:
                return web.json_response({"error": "Nie znaleziono osoby o tym Discord ID."}, status=404)
            if "rank_code" in body:
                rc = clean_str(body["rank_code"], 8).upper()
                if rc not in VALID_RANKS:
                    return web.json_response({"error": "Nieprawidłowy stopień wojskowy."}, status=400)
                person["rank_code"] = rc
            if "display_name" in body:
                person["display_name"] = clean_str(body["display_name"], 80) or person["display_name"]
            if "callsign" in body:
                person["callsign"] = clean_str(body["callsign"], 32)
            if "unit" in body:
                person["unit"] = clean_str(body["unit"], 80)
            if "faction" in body:
                fac = clean_str(body["faction"], 20).upper()
                if fac in VALID_FACTIONS:
                    person["faction"] = fac
            if "status" in body:
                st = clean_str(body["status"], 20).upper()
                if st in VALID_PERSONNEL_STATUS:
                    person["status"] = st
            if "avatar_url" in body:
                url = clean_str(body["avatar_url"], 300)
                if url == "" or url.startswith("https://") or url.startswith("http://"):
                    person["avatar_url"] = url
            if "notes" in body:
                person["notes"] = clean_str(body["notes"], 400)
            atomic_write_json(PERSONNEL_FILE, store.personnel)
            updated = dict(person)

        await store.broadcast("personnel_updated", {"personnel": store.personnel})
        return web.json_response(updated)

    async def handle_delete_personnel(request: web.Request) -> web.Response:
        require_admin(request, store)
        did = request.match_info["discord_id"]
        if did == store.get_owner_id():
            return web.json_response({"error": "Nie można usunąć właściciela systemu."}, status=400)
        async with store.lock:
            before = len(store.personnel)
            store.personnel = [p for p in store.personnel if p["discord_id"] != did]
            if len(store.personnel) == before:
                return web.json_response({"error": "Nie znaleziono osoby."}, status=404)
            atomic_write_json(PERSONNEL_FILE, store.personnel)
        await store.broadcast("personnel_updated", {"personnel": store.personnel})
        return web.json_response({"ok": True})

    async def handle_sync_discord(request: web.Request) -> web.Response:
        require_admin(request, store)
        if not DISCORD_BOT_TOKEN:
            return web.json_response(
                {"error": "Ustaw DISCORD_BOT_TOKEN w pliku .env, aby synchronizować profile z Discorda."},
                status=400,
            )
        updated_count = 0
        async with store.lock:
            ids = [p["discord_id"] for p in store.personnel]
        async with aiohttp.ClientSession() as session:
            headers = {"Authorization": f"Bot {DISCORD_BOT_TOKEN}"}
            fetched: Dict[str, Dict[str, str]] = {}
            for did in ids:
                try:
                    async with session.get(f"https://discord.com/api/v10/users/{did}", headers=headers) as r:
                        if r.status == 200:
                            u = await r.json()
                            av = u.get("avatar")
                            fetched[did] = {
                                "display_name": u.get("global_name") or u.get("username") or "",
                                "avatar_url": f"https://cdn.discordapp.com/avatars/{did}/{av}.png?size=128" if av else "",
                            }
                except Exception:
                    continue
        async with store.lock:
            for p in store.personnel:
                info = fetched.get(p["discord_id"])
                if info:
                    if info["display_name"]:
                        p["display_name"] = info["display_name"]
                    if info["avatar_url"]:
                        p["avatar_url"] = info["avatar_url"]
                    updated_count += 1
            if updated_count:
                atomic_write_json(PERSONNEL_FILE, store.personnel)
        if updated_count:
            await store.broadcast("personnel_updated", {"personnel": store.personnel})
        return web.json_response({"ok": True, "updated": updated_count})

    # ---------- Air Defense Batteries & Interception ----------

    async def handle_create_defense(request: web.Request) -> web.Response:
        sess = require_admin(request, store)
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Nieprawidłowy JSON."}, status=400)

        try:
            lat = float(body["lat"])
            lng = float(body["lng"])
        except (KeyError, TypeError, ValueError):
            return web.json_response({"error": "Nieprawidłowe współrzędne baterii."}, status=400)
        if not (-85 <= lat <= 85 and -180 <= lng <= 180):
            return web.json_response({"error": "Współrzędne poza zakresem mapy."}, status=400)

        def_types = {t["id"]: t for t in store.settings.get("defense_types", [])}
        type_id = clean_str(body.get("type_id"), 24, "PATRIOT").upper()
        tpl = def_types.get(type_id) or {
            "id": type_id,
            "name": "System PLOT",
            "range_km": 450,
            "success_rate": 72,
            "interceptors_max": 6,
        }

        try:
            range_km = max(20.0, min(5000.0, float(body.get("range_km", tpl["range_km"]))))
            success_rate = max(1, min(100, int(round(float(body.get("success_rate", tpl["success_rate"]))))))
            max_ammo = max(1, min(50, int(body.get("interceptors_max", tpl["interceptors_max"]))))
        except (TypeError, ValueError):
            return web.json_response({"error": "Nieprawidłowe parametry zasięgu, skuteczności lub amunicji."}, status=400)

        faction = clean_str(body.get("faction"), 20, "COALITION").upper()
        if faction not in VALID_FACTIONS:
            faction = "COALITION"

        operator_id = clean_str(body.get("operator_discord_id"), 22, store.get_owner_id())
        if operator_id and not is_valid_discord_id(operator_id):
            operator_id = store.get_owner_id()

        name = clean_str(body.get("name"), 80) or f"{tpl['id']}-{secrets.token_hex(2).upper()}"
        notes = clean_str(body.get("notes"), 400)
        now_iso = iso_utc(utc_now())
        actor_id = str(sess.get("discord_id"))

        battery = {
            "id": f"DEF-{secrets.token_hex(3).upper()}",
            "name": name,
            "type_id": tpl["id"],
            "faction": faction,
            "lat": round(lat, 5),
            "lng": round(lng, 5),
            "range_km": round(range_km, 1),
            "success_rate": success_rate,
            "interceptors_left": max_ammo,
            "interceptors_max": max_ammo,
            "operator_discord_id": operator_id,
            "active": True,
            "notes": notes,
            "history": [
                {
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": now_iso,
                    "event": "DEPLOY",
                    "actor_discord_id": actor_id,
                    "message": f"Rozmieszczono baterię {name} ({tpl['id']}, zasięg {range_km:.0f} km, skuteczność {success_rate}%, amunicja {max_ammo}/{max_ammo}).",
                }
            ],
        }

        async with store.lock:
            store.defense.append(battery)
            atomic_write_json(DEFENSE_FILE, store.defense)
        await store.broadcast("defense_updated", {"defense": store.defense})
        return web.json_response(battery, status=201)

    async def handle_update_defense(request: web.Request) -> web.Response:
        sess = require_admin(request, store)
        battery_id = request.match_info["id"]
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Nieprawidłowy JSON."}, status=400)

        actor_id = str(sess.get("discord_id"))
        now_iso = iso_utc(utc_now())

        async with store.lock:
            bat = next((b for b in store.defense if b["id"] == battery_id), None)
            if not bat:
                return web.json_response({"error": "Nie znaleziono baterii obrony."}, status=404)
            changes: List[str] = []
            if "name" in body:
                new_n = clean_str(body["name"], 80)
                if new_n and new_n != bat.get("name"):
                    changes.append(f"Nazwa: {bat.get('name')} → {new_n}")
                    bat["name"] = new_n
            if "range_km" in body:
                try:
                    rk = max(20.0, min(5000.0, float(body["range_km"])))
                    bat["range_km"] = round(rk, 1)
                    changes.append(f"Zasięg: {rk:.0f} km")
                except (TypeError, ValueError):
                    return web.json_response({"error": "Nieprawidłowy zasięg."}, status=400)
            if "success_rate" in body:
                try:
                    sr = max(1, min(100, int(round(float(body["success_rate"])))))
                    bat["success_rate"] = sr
                    changes.append(f"Skuteczność: {sr}%")
                except (TypeError, ValueError):
                    return web.json_response({"error": "Nieprawidłowa skuteczność."}, status=400)
            if "interceptors_max" in body:
                try:
                    mx = max(1, min(50, int(body["interceptors_max"])))
                    bat["interceptors_max"] = mx
                except (TypeError, ValueError):
                    return web.json_response({"error": "Nieprawidłowa pojemność magazynku."}, status=400)
            if "interceptors_left" in body:
                try:
                    left = max(0, min(int(bat.get("interceptors_max", 50)), int(body["interceptors_left"])))
                    bat["interceptors_left"] = left
                except (TypeError, ValueError):
                    return web.json_response({"error": "Nieprawidłowa liczba pocisków."}, status=400)
            if body.get("reload") is True:
                bat["interceptors_left"] = int(bat.get("interceptors_max", 6))
                changes.append(f"Przeładowano amunicję ({bat['interceptors_left']}/{bat['interceptors_max']})")
            if "active" in body:
                bat["active"] = bool(body["active"])
                changes.append("Status: AKTYWNA" if bat["active"] else "Status: STANDBY")
            if "faction" in body:
                fac = clean_str(body["faction"], 20).upper()
                if fac in VALID_FACTIONS:
                    bat["faction"] = fac
            if "notes" in body:
                bat["notes"] = clean_str(body["notes"], 400)
            if "operator_discord_id" in body:
                op = clean_str(body["operator_discord_id"], 22)
                if is_valid_discord_id(op):
                    bat["operator_discord_id"] = op
            if changes:
                bat.setdefault("history", []).append({
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": now_iso,
                    "event": "UPDATE",
                    "actor_discord_id": actor_id,
                    "message": " | ".join(changes),
                })
            atomic_write_json(DEFENSE_FILE, store.defense)
            updated = dict(bat)

        await store.broadcast("defense_updated", {"defense": store.defense})
        return web.json_response(updated)

    async def handle_delete_defense(request: web.Request) -> web.Response:
        require_admin(request, store)
        battery_id = request.match_info["id"]
        async with store.lock:
            before = len(store.defense)
            store.defense = [b for b in store.defense if b["id"] != battery_id]
            if len(store.defense) == before:
                return web.json_response({"error": "Nie znaleziono baterii."}, status=404)
            atomic_write_json(DEFENSE_FILE, store.defense)
        await store.broadcast("defense_updated", {"defense": store.defense})
        return web.json_response({"ok": True, "id": battery_id})

    async def handle_intercept_missile(request: web.Request) -> web.Response:
        sess = require_admin(request, store)
        missile_id = request.match_info["id"]
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Nieprawidłowy JSON."}, status=400)

        battery_id = clean_str(body.get("battery_id"), 40)
        override = clean_str(body.get("override_result"), 12, "AUTO").upper()
        allow_out_of_range = bool(body.get("allow_out_of_range", False))
        actor_id = str(sess.get("discord_id"))
        now = utc_now()
        now_iso = iso_utc(now)

        async with store.lock:
            store.check_impacts_locked()
            missile = next((m for m in store.missiles if m["id"] == missile_id), None)
            if not missile:
                return web.json_response({"error": "Nie znaleziono pocisku."}, status=404)
            if missile.get("status") != "IN_FLIGHT":
                return web.json_response({"error": "Można przechwycić wyłącznie pocisk w locie."}, status=400)

            bat = next((b for b in store.defense if b["id"] == battery_id), None)
            if not bat:
                return web.json_response({"error": "Nie znaleziono wybranej baterii obrony."}, status=404)
            if not bat.get("active", True):
                return web.json_response({"error": "Wybrana bateria jest w trybie STANDBY."}, status=400)
            if int(bat.get("interceptors_left", 0)) <= 0:
                return web.json_response({"error": "Bateria nie ma już pocisków przechwytujących — przeładuj ją w panelu."}, status=400)

            launch_dt = parse_iso(missile["launched_at"])
            impact_dt = parse_iso(missile["impact_at"])
            total_sec = max(1.0, (impact_dt - launch_dt).total_seconds())
            elapsed_sec = max(0.0, (now - launch_dt).total_seconds())
            progress = max(0.0, min(1.0, elapsed_sec / total_sec))

            m_lat, m_lng = slerp_latlng(
                missile["origin"]["lat"], missile["origin"]["lng"],
                missile["target"]["lat"], missile["target"]["lng"],
                progress,
            )
            dist_to_battery = round(haversine_km(bat["lat"], bat["lng"], m_lat, m_lng), 1)
            bat_range = float(bat.get("range_km", 450))
            if dist_to_battery > bat_range and not allow_out_of_range:
                return web.json_response(
                    {"error": f"Pocisk jest poza zasięgiem radaru baterii ({dist_to_battery:.0f} km > {bat_range:.0f} km)."},
                    status=400,
                )

            bat["interceptors_left"] = max(0, int(bat.get("interceptors_left", 0)) - 1)
            rate = int(bat.get("success_rate", 70))
            roll = secrets.randbelow(100) + 1  # 1..100

            if override == "SUCCESS":
                success = True
            elif override == "FAIL":
                success = False
            else:
                success = roll <= rate

            attempt = {
                "id": str(uuid.uuid4())[:8],
                "timestamp": now_iso,
                "lat": round(m_lat, 5),
                "lng": round(m_lng, 5),
                "battery_id": bat["id"],
                "battery_name": bat["name"],
                "battery_lat": bat["lat"],
                "battery_lng": bat["lng"],
                "distance_km": dist_to_battery,
                "success_rate": rate,
                "roll": roll,
                "override": override,
                "success": success,
            }

            missile.setdefault("intercept_attempts", []).append(attempt)

            if success:
                missile["status"] = "INTERCEPTED"
                missile["intercepted_at"] = now_iso
                missile["intercept"] = attempt
                msg = (
                    f"PRZECHWYCONO! Bateria {bat['name']} ({bat['type_id']}) zniszczyła "
                    f"{missile['designation']} na pozycji ({m_lat:.3f}°, {m_lng:.3f}°). "
                    f"Dystans od baterii: {dist_to_battery:.0f} km (rzut: {roll}/{rate}%)."
                )
                missile.setdefault("history", []).append({
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": now_iso,
                    "event": "INTERCEPTED",
                    "actor_discord_id": actor_id,
                    "message": msg,
                })
                bat.setdefault("history", []).append({
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": now_iso,
                    "event": "INTERCEPT_SUCCESS",
                    "actor_discord_id": actor_id,
                    "message": f"SUKCES: Przechwycono {missile['designation']} ({dist_to_battery:.0f} km, pozostało {bat['interceptors_left']}/{bat['interceptors_max']}).",
                })
            else:
                msg = (
                    f"PRÓBA PRZECHWYCENIA NIEUDANA: {bat['name']} wystrzeliła antyrakietę w stronę "
                    f"{missile['designation']} ({dist_to_battery:.0f} km, rzut: {roll}/{rate}%). Cel kontynuuje lot!"
                )
                missile.setdefault("history", []).append({
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": now_iso,
                    "event": "INTERCEPT_FAIL",
                    "actor_discord_id": actor_id,
                    "message": msg,
                })
                bat.setdefault("history", []).append({
                    "id": str(uuid.uuid4())[:8],
                    "timestamp": now_iso,
                    "event": "INTERCEPT_FAIL",
                    "actor_discord_id": actor_id,
                    "message": f"PUDŁO: Nie udało się przechwycić {missile['designation']} (pozostało {bat['interceptors_left']}/{bat['interceptors_max']}).",
                })

            atomic_write_json(MISSILES_FILE, store.missiles)
            atomic_write_json(DEFENSE_FILE, store.defense)
            updated_missile = dict(missile)
            defense_snapshot = list(store.defense)

        await store.broadcast("defense_updated", {"defense": defense_snapshot})
        if success:
            await store.broadcast("missile_intercepted", {"missile": updated_missile, "attempt": attempt})
        else:
            await store.broadcast("intercept_failed", {"missile": updated_missile, "attempt": attempt})

        return web.json_response({"ok": True, "success": success, "attempt": attempt, "missile": updated_missile})

    # ---------- Settings & Backup ----------

    async def handle_update_settings(request: web.Request) -> web.Response:
        require_admin(request, store)
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Nieprawidłowy JSON."}, status=400)

        async with store.lock:
            if "server_name" in body:
                store.settings["server_name"] = clean_str(body["server_name"], 60) or store.settings["server_name"]
            if "server_subtitle" in body:
                store.settings["server_subtitle"] = clean_str(body["server_subtitle"], 100)
            if "default_flight_hours" in body:
                try:
                    dfh = float(body["default_flight_hours"])
                    if 0.05 <= dfh <= 720:
                        store.settings["default_flight_hours"] = round(dfh, 2)
                except (TypeError, ValueError):
                    return web.json_response({"error": "Nieprawidłowy domyślny czas lotu."}, status=400)
            if "defcon_thresholds_km" in body and isinstance(body["defcon_thresholds_km"], dict):
                th = body["defcon_thresholds_km"]
                try:
                    d1 = float(th.get("defcon_1", 800))
                    d2 = float(th.get("defcon_2", 2500))
                    d3 = float(th.get("defcon_3", 6000))
                except (TypeError, ValueError):
                    return web.json_response({"error": "Nieprawidłowe progi DEFCON."}, status=400)
                if not (0 < d1 < d2 < d3):
                    return web.json_response(
                        {"error": "Progi muszą spełniać warunek: DEFCON 1 < DEFCON 2 < DEFCON 3."},
                        status=400,
                    )
                store.settings["defcon_thresholds_km"] = {
                    "defcon_1": round(d1, 1),
                    "defcon_2": round(d2, 1),
                    "defcon_3": round(d3, 1),
                }
            atomic_write_json(SETTINGS_FILE, store.settings)
            saved = dict(store.settings)

        await store.broadcast("settings_updated", {"settings": saved})
        return web.json_response(saved)

    async def handle_export(request: web.Request) -> web.Response:
        require_admin(request, store)
        async with store.lock:
            backup = {
                "exported_at": iso_utc(utc_now()),
                "settings": store.settings,
                "personnel": store.personnel,
                "missiles": store.missiles,
                "defense": store.defense,
            }
        return web.Response(
            text=json.dumps(backup, ensure_ascii=False, indent=2),
            content_type="application/json",
            headers={"Content-Disposition": 'attachment; filename="army_command_backup.json"'},
        )

    # ---------- Static files ----------

    async def handle_index(request: web.Request) -> web.FileResponse:
        return web.FileResponse(STATIC_DIR / "index.html")

    # ---------- Background impact watcher ----------

    async def impact_watcher(app_ref: web.Application) -> None:
        while True:
            try:
                await asyncio.sleep(2.0)
                async with store.lock:
                    impacted = store.check_impacts_locked()
                for m in impacted:
                    await store.broadcast("missile_impact", {"missile": m})
            except asyncio.CancelledError:
                break
            except Exception:
                await asyncio.sleep(2.0)

    async def on_startup(app_ref: web.Application) -> None:
        app_ref["impact_task"] = asyncio.create_task(impact_watcher(app_ref))

    async def on_cleanup(app_ref: web.Application) -> None:
        task = app_ref.get("impact_task")
        if task:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)

    # Routes
    app.router.add_get("/api/auth/me", handle_auth_me)
    app.router.add_get("/api/auth/discord", handle_auth_discord)
    app.router.add_get("/api/auth/callback", handle_auth_callback)
    app.router.add_post("/api/auth/local", handle_auth_local)
    app.router.add_post("/api/auth/logout", handle_auth_logout)

    app.router.add_get("/api/state", handle_state)
    app.router.add_get("/api/events", handle_events)

    app.router.add_post("/api/missiles", handle_create_missile)
    app.router.add_patch("/api/missiles/{id}", handle_update_missile)
    app.router.add_post("/api/missiles/{id}/history", handle_add_history)
    app.router.add_post("/api/missiles/{id}/intercept", handle_intercept_missile)
    app.router.add_delete("/api/missiles/{id}", handle_delete_missile)

    app.router.add_post("/api/defense", handle_create_defense)
    app.router.add_patch("/api/defense/{id}", handle_update_defense)
    app.router.add_delete("/api/defense/{id}", handle_delete_defense)

    app.router.add_post("/api/personnel", handle_add_personnel)
    app.router.add_put("/api/personnel/{discord_id}", handle_update_personnel)
    app.router.add_delete("/api/personnel/{discord_id}", handle_delete_personnel)
    app.router.add_post("/api/personnel/sync-discord", handle_sync_discord)

    app.router.add_put("/api/settings", handle_update_settings)
    app.router.add_get("/api/export", handle_export)

    app.router.add_get("/", handle_index)
    app.router.add_static("/static", STATIC_DIR, show_index=False)

    return app


if __name__ == "__main__":
    banner_line = "=" * 64
    print(banner_line)
    print("  SYSTEM DOWODZENIA RAKIETOWEGO — SERWER OPERACYJNY")
    print(banner_line)
    print(f"  Adres:         http://localhost:{PORT}")
    print(f"  Tryb logowania: {'Discord OAuth2' if DISCORD_OAUTH_ENABLED else 'Lokalny token setup (.env nieuzupelnione)'}")
    if not DISCORD_OAUTH_ENABLED:
        print(f"  Token Admina:  {LOCAL_ADMIN_TOKEN}")
        print(f"  (Zapisany w:   {LOCAL_TOKEN_FILE})")
        print("  Aby wlaczyc prawdziwe logowanie Discord OAuth2, skopiuj")
        print("  .env.example -> .env i wpisz DISCORD_CLIENT_ID / SECRET.")
    print(banner_line)
    web.run_app(create_app(), host=HOST, port=PORT, print=None)
