#!/usr/bin/env python3
import json
import os
import secrets
import sqlite3
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from hashlib import sha256
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Dict, Optional

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"
DATA_DIR = BASE_DIR / "data"
DB_PATH = DATA_DIR / "history.db"

DATA_DIR.mkdir(parents=True, exist_ok=True)


def load_env(path: Path) -> None:
    if not path.exists():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        os.environ.setdefault(key.strip(), val.strip())


load_env(BASE_DIR / ".env")

PORT = int(os.environ.get("PORT", "3000"))
SPOTIFY_CLIENT_ID = os.environ.get("SPOTIFY_CLIENT_ID", "")
SPOTIFY_REDIRECT_URI = os.environ.get("SPOTIFY_REDIRECT_URI", "")
SESSION_SECRET = os.environ.get("SESSION_SECRET", "")

if not SPOTIFY_CLIENT_ID or not SPOTIFY_REDIRECT_URI or not SESSION_SECRET:
    raise SystemExit("Missing env vars: SPOTIFY_CLIENT_ID, SPOTIFY_REDIRECT_URI, SESSION_SECRET")

SPOTIFY_API_BASE = "https://api.spotify.com/v1"
SPOTIFY_AUTH_BASE = "https://accounts.spotify.com"
SESSION_COOKIE = "spotify-analytics.sid"
SESSION_TTL_SECONDS = 60 * 60 * 24

SESSIONS: Dict[str, Dict] = {}


class HttpError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def now_ts() -> int:
    return int(time.time())


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def parse_iso(value: str) -> Optional[datetime]:
    try:
        if value.endswith("Z"):
            value = value[:-1] + "+00:00"
        return datetime.fromisoformat(value)
    except Exception:
        return None


def base64url(data: bytes) -> str:
    import base64

    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def pkce_pair() -> Dict[str, str]:
    verifier = base64url(secrets.token_bytes(64))
    challenge = base64url(sha256(verifier.encode("utf-8")).digest())
    return {"code_verifier": verifier, "code_challenge": challenge}


def db_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    conn = db_conn()
    try:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS plays (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              played_at TEXT NOT NULL,
              ms_played INTEGER NOT NULL,
              artist_name TEXT NOT NULL,
              track_name TEXT NOT NULL,
              album_name TEXT,
              source TEXT,
              created_at TEXT NOT NULL DEFAULT (datetime('now')),
              UNIQUE (played_at, artist_name, track_name, ms_played)
            );
            CREATE TABLE IF NOT EXISTS artist_metadata (
              artist_name TEXT PRIMARY KEY,
              spotify_artist_id TEXT,
              genres_json TEXT,
              country TEXT,
              updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_plays_played_at ON plays(played_at);
            CREATE INDEX IF NOT EXISTS idx_plays_artist_name ON plays(artist_name);
            """
        )
        conn.commit()
    finally:
        conn.close()


def normalize_history_entry(entry: dict) -> Optional[dict]:
    if not isinstance(entry, dict):
        return None

    if entry.get("ts") and isinstance(entry.get("ms_played"), (int, float)):
        if not entry.get("master_metadata_track_name") or not entry.get("master_metadata_album_artist_name"):
            return None
        played = parse_iso(str(entry["ts"]))
        if not played:
            return None
        return {
            "played_at": played.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
            "ms_played": max(0, int(entry.get("ms_played") or 0)),
            "artist_name": str(entry.get("master_metadata_album_artist_name") or "").strip(),
            "track_name": str(entry.get("master_metadata_track_name") or "").strip(),
            "album_name": str(entry.get("master_metadata_album_album_name") or "").strip(),
            "source": "spotify_account_export",
        }

    if entry.get("endTime") and isinstance(entry.get("msPlayed"), (int, float)):
        ts = str(entry["endTime"]).replace(" ", "T") + ":00"
        played = parse_iso(ts)
        if not played:
            return None
        return {
            "played_at": played.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
            "ms_played": max(0, int(entry.get("msPlayed") or 0)),
            "artist_name": str(entry.get("artistName") or "").strip(),
            "track_name": str(entry.get("trackName") or "").strip(),
            "album_name": str(entry.get("albumName") or "").strip(),
            "source": "spotify_streaminghistory_music",
        }

    return None


def normalize_recent_entry(item: dict) -> Optional[dict]:
    if not isinstance(item, dict):
        return None
    played = parse_iso(str(item.get("played_at", "")))
    track = item.get("track") or {}
    artists = track.get("artists") or []
    artist = (artists[0] or {}).get("name") if artists else None
    name = track.get("name")
    if not played or not artist or not name:
        return None
    return {
        "played_at": played.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
        "ms_played": int(track.get("duration_ms") or 0),
        "artist_name": str(artist).strip(),
        "track_name": str(name).strip(),
        "album_name": str((track.get("album") or {}).get("name") or "").strip(),
        "source": "spotify_recently_played_api",
    }


def upsert_artist_metadata(conn: sqlite3.Connection, artist_name: str, patch: dict) -> None:
    row = conn.execute("SELECT * FROM artist_metadata WHERE artist_name = ?", (artist_name,)).fetchone()
    merged = {
        "artist_name": artist_name,
        "spotify_artist_id": patch.get("spotify_artist_id") or (row["spotify_artist_id"] if row else None),
        "genres_json": patch.get("genres_json") or (row["genres_json"] if row else None),
        "country": patch.get("country") or (row["country"] if row else None),
        "updated_at": iso_now(),
    }
    conn.execute(
        """
        INSERT INTO artist_metadata (artist_name, spotify_artist_id, genres_json, country, updated_at)
        VALUES (:artist_name, :spotify_artist_id, :genres_json, :country, :updated_at)
        ON CONFLICT(artist_name) DO UPDATE SET
          spotify_artist_id = excluded.spotify_artist_id,
          genres_json = excluded.genres_json,
          country = excluded.country,
          updated_at = excluded.updated_at
        """,
        merged,
    )


def parse_date_bound(value: str, fallback: str) -> str:
    if not value:
        return fallback
    d = parse_iso(value)
    if not d:
        return fallback
    return d.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def top_from_map(values: Dict[str, float], total_ms: float, limit: int):
    out = []
    for name, ms in values.items():
        out.append(
            {
                "name": name,
                "ms": ms,
                "hours": round(ms / 3_600_000, 2),
                "pct": round((ms / total_ms) * 100, 2) if total_ms > 0 else 0,
            }
        )
    out.sort(key=lambda x: x["ms"], reverse=True)
    return out[:limit]


def spotify_token_request(data: dict) -> dict:
    payload = urllib.parse.urlencode(data).encode("utf-8")
    req = urllib.request.Request(
        f"{SPOTIFY_AUTH_BASE}/api/token",
        data=payload,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def spotify_api_get(access_token: str, endpoint: str) -> dict:
    req = urllib.request.Request(
        f"{SPOTIFY_API_BASE}{endpoint}",
        headers={"Authorization": f"Bearer {access_token}"},
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def refresh_access_token(session: dict) -> None:
    refresh_token = session.get("refresh_token")
    if not refresh_token:
        raise HttpError(401, "Missing refresh token")

    payload = spotify_token_request(
        {
            "client_id": SPOTIFY_CLIENT_ID,
            "grant_type": "refresh_token",
            "refresh_token": refresh_token,
        }
    )
    session["access_token"] = payload["access_token"]
    session["expires_at"] = now_ts() + int(payload.get("expires_in", 3600))
    if payload.get("refresh_token"):
        session["refresh_token"] = payload["refresh_token"]


def spotify_request(session: dict, endpoint: str) -> dict:
    token = session.get("access_token")
    expires_at = int(session.get("expires_at", 0))
    if not token:
        raise HttpError(401, "Not authenticated")
    if now_ts() >= expires_at - 60:
        refresh_access_token(session)
        token = session["access_token"]

    try:
        return spotify_api_get(token, endpoint)
    except urllib.error.HTTPError as e:
        if e.code == 401:
            refresh_access_token(session)
            return spotify_api_get(session["access_token"], endpoint)
        raise HttpError(e.code, e.read().decode("utf-8", errors="ignore"))


def cleanup_sessions() -> None:
    t = now_ts()
    expired = [sid for sid, s in SESSIONS.items() if int(s.get("expires", 0)) < t]
    for sid in expired:
        SESSIONS.pop(sid, None)


class AppHandler(BaseHTTPRequestHandler):
    server_version = "SpotifyAnalyticsPy/1.0"

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length <= 0:
            return {}
        body = self.rfile.read(length).decode("utf-8")
        return json.loads(body) if body else {}

    def _send_json(self, obj: dict, status: int = 200, set_cookie: Optional[str] = None):
        raw = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        if set_cookie:
            self.send_header("Set-Cookie", set_cookie)
        self.end_headers()
        self.wfile.write(raw)

    def _send_text(self, text: str, status: int = 200):
        raw = text.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _redirect(self, location: str, set_cookie: Optional[str] = None):
        self.send_response(302)
        self.send_header("Location", location)
        if set_cookie:
            self.send_header("Set-Cookie", set_cookie)
        self.end_headers()

    def _session(self, required: bool = False):
        cleanup_sessions()
        cookie = SimpleCookie(self.headers.get("Cookie"))
        sid = cookie.get(SESSION_COOKIE)
        if sid and sid.value in SESSIONS:
            s = SESSIONS[sid.value]
            s["expires"] = now_ts() + SESSION_TTL_SECONDS
            return sid.value, s
        if required:
            raise HttpError(401, "Not authenticated.")
        sid_val = secrets.token_urlsafe(32)
        sess = {"expires": now_ts() + SESSION_TTL_SECONDS}
        SESSIONS[sid_val] = sess
        return sid_val, sess

    def _session_cookie(self, sid: str, clear: bool = False) -> str:
        if clear:
            return f"{SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"
        return f"{SESSION_COOKIE}={sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_TTL_SECONDS}"

    def _serve_static(self, rel_path: str):
        if rel_path in ("", "/"):
            rel_path = "/index.html"
        safe = (PUBLIC_DIR / rel_path.lstrip("/")).resolve()
        if not str(safe).startswith(str(PUBLIC_DIR)) or not safe.exists() or not safe.is_file():
            self._send_text("Not found", 404)
            return

        ctype = "text/plain; charset=utf-8"
        if safe.suffix == ".html":
            ctype = "text/html; charset=utf-8"
        elif safe.suffix == ".css":
            ctype = "text/css; charset=utf-8"
        elif safe.suffix == ".js":
            ctype = "application/javascript; charset=utf-8"

        raw = safe.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        try:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            query = urllib.parse.parse_qs(parsed.query)

            if path.startswith("/api/"):
                self._api_get(path, query)
                return

            self._serve_static(path)
        except HttpError as e:
            self._send_json({"error": e.message}, e.status)
        except Exception as e:
            self._send_json({"error": str(e)}, 500)

    def do_POST(self):
        try:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            if not path.startswith("/api/"):
                self._send_text("Not found", 404)
                return
            body = self._read_json()
            self._api_post(path, body)
        except HttpError as e:
            self._send_json({"error": e.message}, e.status)
        except Exception as e:
            self._send_json({"error": str(e)}, 500)

    def _api_get(self, path: str, query: dict):
        if path == "/api/health":
            self._send_json({"ok": True, "now": iso_now()})
            return

        sid, session = self._session(required=(path != "/api/auth/login" and path != "/api/auth/callback"))

        if path == "/api/auth/login":
            state = secrets.token_urlsafe(16)
            pair = pkce_pair()
            session["oauth_state"] = state
            session["code_verifier"] = pair["code_verifier"]
            params = urllib.parse.urlencode(
                {
                    "response_type": "code",
                    "client_id": SPOTIFY_CLIENT_ID,
                    "scope": "user-read-recently-played user-top-read user-read-email user-read-private",
                    "redirect_uri": SPOTIFY_REDIRECT_URI,
                    "state": state,
                    "code_challenge_method": "S256",
                    "code_challenge": pair["code_challenge"],
                    "show_dialog": "false",
                }
            )
            self._redirect(f"{SPOTIFY_AUTH_BASE}/authorize?{params}", self._session_cookie(sid))
            return

        if path == "/api/auth/callback":
            code = (query.get("code") or [""])[0]
            state = (query.get("state") or [""])[0]
            err = (query.get("error") or [""])[0]
            if err:
                self._redirect(f"/?error={urllib.parse.quote(err)}", self._session_cookie(sid))
                return
            if not code or not state or state != session.get("oauth_state"):
                self._redirect("/?error=invalid_auth_state", self._session_cookie(sid))
                return

            payload = spotify_token_request(
                {
                    "client_id": SPOTIFY_CLIENT_ID,
                    "grant_type": "authorization_code",
                    "code": code,
                    "redirect_uri": SPOTIFY_REDIRECT_URI,
                    "code_verifier": session.get("code_verifier", ""),
                }
            )
            session["access_token"] = payload["access_token"]
            session["refresh_token"] = payload.get("refresh_token")
            session["expires_at"] = now_ts() + int(payload.get("expires_in", 3600))
            session.pop("oauth_state", None)
            session.pop("code_verifier", None)
            self._redirect("/", self._session_cookie(sid))
            return

        if path == "/api/me":
            me = spotify_request(session, "/me")
            self._send_json(
                {
                    "id": me.get("id"),
                    "display_name": me.get("display_name"),
                    "email": me.get("email"),
                    "product": me.get("product"),
                    "country": me.get("country"),
                },
                set_cookie=self._session_cookie(sid),
            )
            return

        if path == "/api/history/stats":
            conn = db_conn()
            try:
                row = conn.execute(
                    """
                    SELECT COUNT(*) AS total_plays,
                           COUNT(DISTINCT artist_name) AS unique_artists,
                           COUNT(DISTINCT track_name || '||' || artist_name) AS unique_tracks,
                           COALESCE(SUM(ms_played), 0) AS total_ms,
                           MIN(played_at) AS first_play,
                           MAX(played_at) AS last_play
                    FROM plays
                    """
                ).fetchone()
                meta = conn.execute(
                    """
                    SELECT COUNT(*) AS total_artist_meta,
                           SUM(CASE WHEN country IS NOT NULL AND country != '' THEN 1 ELSE 0 END) AS artists_with_country,
                           SUM(CASE WHEN genres_json IS NOT NULL AND genres_json != '' THEN 1 ELSE 0 END) AS artists_with_genres
                    FROM artist_metadata
                    """
                ).fetchone()
                out = dict(row)
                out.update(dict(meta))
                self._send_json(out, set_cookie=self._session_cookie(sid))
            finally:
                conn.close()
            return

        if path == "/api/history/artists/missing-country":
            limit = min(max(int((query.get("limit") or ["30"])[0]), 1), 200)
            conn = db_conn()
            try:
                rows = conn.execute(
                    """
                    SELECT p.artist_name,
                           SUM(p.ms_played) AS ms,
                           COUNT(*) AS plays
                    FROM plays p
                    LEFT JOIN artist_metadata m ON m.artist_name = p.artist_name
                    WHERE (m.country IS NULL OR m.country = '')
                    GROUP BY p.artist_name
                    ORDER BY ms DESC
                    LIMIT ?
                    """,
                    (limit,),
                ).fetchall()
                data = [
                    {
                        "artist_name": r["artist_name"],
                        "plays": int(r["plays"]),
                        "hours": round((r["ms"] or 0) / 3_600_000, 2),
                    }
                    for r in rows
                ]
                self._send_json(data, set_cookie=self._session_cookie(sid))
            finally:
                conn.close()
            return

        if path == "/api/history/summary":
            from_iso = parse_date_bound((query.get("from") or [""])[0], "1970-01-01T00:00:00.000Z")
            to_iso = parse_date_bound((query.get("to") or [""])[0], "2999-12-31T23:59:59.999Z")
            conn = db_conn()
            try:
                plays = conn.execute(
                    "SELECT played_at, ms_played, artist_name, track_name FROM plays WHERE played_at >= ? AND played_at <= ?",
                    (from_iso, to_iso),
                ).fetchall()
                meta_rows = conn.execute("SELECT * FROM artist_metadata").fetchall()
                meta = {r["artist_name"]: r for r in meta_rows}
            finally:
                conn.close()

            hourly = [{"hour": h, "ms": 0, "plays": 0} for h in range(24)]
            day_parts = [
                {"name": "Late night (00-05)", "ms": 0},
                {"name": "Morning (06-11)", "ms": 0},
                {"name": "Afternoon (12-17)", "ms": 0},
                {"name": "Evening (18-23)", "ms": 0},
            ]
            artist_ms = {}
            track_ms = {}
            country_ms = {}
            genre_ms = {}
            total_ms = 0

            for p in plays:
                ms = int(p["ms_played"] or 0)
                total_ms += ms
                dt = parse_iso(p["played_at"])
                if dt:
                    hour = dt.astimezone().hour
                    hourly[hour]["ms"] += ms
                    hourly[hour]["plays"] += 1
                    if hour < 6:
                        day_parts[0]["ms"] += ms
                    elif hour < 12:
                        day_parts[1]["ms"] += ms
                    elif hour < 18:
                        day_parts[2]["ms"] += ms
                    else:
                        day_parts[3]["ms"] += ms

                artist = p["artist_name"]
                track = f"{p['track_name']} — {artist}"
                artist_ms[artist] = artist_ms.get(artist, 0) + ms
                track_ms[track] = track_ms.get(track, 0) + ms

                m = meta.get(artist)
                country = (m["country"].strip() if m and m["country"] else "Unknown")
                country_ms[country] = country_ms.get(country, 0) + ms

                genres = []
                if m and m["genres_json"]:
                    try:
                        genres = json.loads(m["genres_json"])
                    except Exception:
                        genres = []
                if not genres:
                    genre_ms["Unknown"] = genre_ms.get("Unknown", 0) + ms
                else:
                    weight = ms / len(genres)
                    for g in genres:
                        name = str(g).strip()
                        if name:
                            genre_ms[name] = genre_ms.get(name, 0) + weight

            self._send_json(
                {
                    "range": {"from": from_iso, "to": to_iso},
                    "totals": {
                        "plays": len(plays),
                        "unique_artists": len(artist_ms),
                        "unique_tracks": len(track_ms),
                        "total_ms": total_ms,
                        "total_hours": round(total_ms / 3_600_000, 2),
                    },
                    "hourly": [
                        {
                            "hour": h["hour"],
                            "hours": round(h["ms"] / 3_600_000, 2),
                            "pct": round((h["ms"] / total_ms) * 100, 2) if total_ms > 0 else 0,
                            "plays": h["plays"],
                        }
                        for h in hourly
                    ],
                    "day_parts": [
                        {
                            "name": p["name"],
                            "hours": round(p["ms"] / 3_600_000, 2),
                            "pct": round((p["ms"] / total_ms) * 100, 2) if total_ms > 0 else 0,
                        }
                        for p in day_parts
                    ],
                    "top_artists": top_from_map(artist_ms, total_ms, 15),
                    "top_tracks": top_from_map(track_ms, total_ms, 15),
                    "by_country": top_from_map(country_ms, total_ms, 12),
                    "by_genre": top_from_map(genre_ms, total_ms, 15),
                    "caveats": {
                        "country_note": "Spotify artist objects do not include origin country. Country here comes from manual entry or MusicBrainz enrichment and may be incomplete.",
                        "genre_note": "Unknown genre means artist metadata has not been enriched yet.",
                    },
                },
                set_cookie=self._session_cookie(sid),
            )
            return

        if path == "/api/history/trends":
            from_iso = parse_date_bound((query.get("from") or [""])[0], "1970-01-01T00:00:00.000Z")
            to_iso = parse_date_bound((query.get("to") or [""])[0], "2999-12-31T23:59:59.999Z")
            conn = db_conn()
            try:
                plays = conn.execute(
                    "SELECT played_at, ms_played, artist_name FROM plays WHERE played_at >= ? AND played_at <= ? ORDER BY played_at",
                    (from_iso, to_iso),
                ).fetchall()
                meta_rows = conn.execute("SELECT artist_name, genres_json FROM artist_metadata").fetchall()
            finally:
                conn.close()
            meta = {r["artist_name"]: r["genres_json"] for r in meta_rows}

            buckets = {}
            for p in plays:
                dt = parse_iso(p["played_at"])
                if not dt:
                    continue
                key = dt.astimezone(timezone.utc).strftime("%Y-%m")
                b = buckets.setdefault(key, {"ms": 0, "plays": 0, "artists": set(), "genre_ms": {}})
                ms = int(p["ms_played"] or 0)
                b["ms"] += ms
                b["plays"] += 1
                b["artists"].add(p["artist_name"])

                genres_raw = meta.get(p["artist_name"])
                genres = []
                if genres_raw:
                    try:
                        genres = json.loads(genres_raw)
                    except Exception:
                        genres = []
                if not genres:
                    b["genre_ms"]["Unknown"] = b["genre_ms"].get("Unknown", 0) + ms
                else:
                    weight = ms / len(genres)
                    for g in genres:
                        name = str(g).strip()
                        if name:
                            b["genre_ms"][name] = b["genre_ms"].get(name, 0) + weight

            points = []
            for period in sorted(buckets.keys()):
                b = buckets[period]
                top_genre = "Unknown"
                top_ms = 0
                if b["genre_ms"]:
                    top_genre, top_ms = max(b["genre_ms"].items(), key=lambda x: x[1])
                points.append(
                    {
                        "period": period,
                        "hours": round(b["ms"] / 3_600_000, 2),
                        "plays": b["plays"],
                        "unique_artists": len(b["artists"]),
                        "top_genre": top_genre,
                        "top_genre_pct": round((top_ms / b["ms"]) * 100, 2) if b["ms"] > 0 else 0,
                    }
                )

            self._send_json({"range": {"from": from_iso, "to": to_iso}, "points": points}, set_cookie=self._session_cookie(sid))
            return

        raise HttpError(404, "Not found")

    def _api_post(self, path: str, body: dict):
        sid, session = self._session(required=True)

        if path == "/api/auth/logout":
            SESSIONS.pop(sid, None)
            self._send_json({}, 204, set_cookie=self._session_cookie(sid, clear=True))
            return

        if path == "/api/history/import":
            entries = body.get("entries") if isinstance(body, dict) else None
            if not isinstance(entries, list) or not entries:
                raise HttpError(400, "No entries provided.")

            inserted = duplicates = skipped = 0
            conn = db_conn()
            try:
                conn.execute("BEGIN")
                for raw in entries:
                    n = normalize_history_entry(raw)
                    if not n or not n["artist_name"] or not n["track_name"]:
                        skipped += 1
                        continue
                    cur = conn.execute(
                        "INSERT OR IGNORE INTO plays (played_at, ms_played, artist_name, track_name, album_name, source) VALUES (?, ?, ?, ?, ?, ?)",
                        (n["played_at"], n["ms_played"], n["artist_name"], n["track_name"], n["album_name"], n["source"]),
                    )
                    if cur.rowcount > 0:
                        inserted += 1
                    else:
                        duplicates += 1
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()

            self._send_json(
                {"inserted": inserted, "duplicates": duplicates, "skipped": skipped, "received": len(entries)},
                set_cookie=self._session_cookie(sid),
            )
            return

        if path == "/api/history/ingest-recent":
            limit = min(max(int((body or {}).get("limit", 50)), 1), 50)
            recent = spotify_request(session, f"/me/player/recently-played?limit={limit}")
            items = recent.get("items") or []

            inserted = duplicates = skipped = 0
            conn = db_conn()
            try:
                conn.execute("BEGIN")
                for item in items:
                    n = normalize_recent_entry(item)
                    if not n:
                        skipped += 1
                        continue
                    cur = conn.execute(
                        "INSERT OR IGNORE INTO plays (played_at, ms_played, artist_name, track_name, album_name, source) VALUES (?, ?, ?, ?, ?, ?)",
                        (n["played_at"], n["ms_played"], n["artist_name"], n["track_name"], n["album_name"], n["source"]),
                    )
                    if cur.rowcount > 0:
                        inserted += 1
                    else:
                        duplicates += 1
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()

            self._send_json(
                {
                    "inserted": inserted,
                    "duplicates": duplicates,
                    "skipped": skipped,
                    "received": len(items),
                    "fetched_at": iso_now(),
                },
                set_cookie=self._session_cookie(sid),
            )
            return

        if path == "/api/history/artist-country":
            artist_name = str((body or {}).get("artist_name", "")).strip()
            country = str((body or {}).get("country", "")).strip()
            if not artist_name or not country:
                raise HttpError(400, "artist_name and country are required.")
            conn = db_conn()
            try:
                upsert_artist_metadata(conn, artist_name, {"country": country})
                conn.commit()
            finally:
                conn.close()
            self._send_json({"ok": True, "artist_name": artist_name, "country": country}, set_cookie=self._session_cookie(sid))
            return

        if path == "/api/history/enrich/spotify":
            limit = min(max(int((body or {}).get("limit", 40)), 1), 120)
            conn = db_conn()
            try:
                artists = conn.execute(
                    "SELECT artist_name, SUM(ms_played) AS ms FROM plays GROUP BY artist_name ORDER BY ms DESC LIMIT 1000"
                ).fetchall()
                meta = {
                    r["artist_name"]: r
                    for r in conn.execute("SELECT artist_name, genres_json FROM artist_metadata").fetchall()
                }

                attempted = updated = 0
                for row in artists:
                    if attempted >= limit:
                        break
                    if meta.get(row["artist_name"], {}).get("genres_json"):
                        continue

                    attempted += 1
                    try:
                        q = urllib.parse.quote(f"artist:{row['artist_name']}")
                        result = spotify_request(session, f"/search?q={q}&type=artist&limit=1")
                        artist = ((result.get("artists") or {}).get("items") or [None])[0]
                        if artist:
                            upsert_artist_metadata(
                                conn,
                                row["artist_name"],
                                {
                                    "spotify_artist_id": artist.get("id"),
                                    "genres_json": json.dumps(artist.get("genres") or []),
                                },
                            )
                            updated += 1
                    except Exception:
                        pass
                    time.sleep(0.12)

                conn.commit()
            finally:
                conn.close()

            self._send_json({"attempted": attempted, "updated": updated, "limit": limit}, set_cookie=self._session_cookie(sid))
            return

        if path == "/api/history/enrich/musicbrainz":
            limit = min(max(int((body or {}).get("limit", 20)), 1), 60)
            conn = db_conn()
            try:
                artists = conn.execute(
                    "SELECT artist_name, SUM(ms_played) AS ms FROM plays GROUP BY artist_name ORDER BY ms DESC LIMIT 1000"
                ).fetchall()
                meta = {
                    r["artist_name"]: r
                    for r in conn.execute("SELECT artist_name, country FROM artist_metadata").fetchall()
                }

                attempted = updated = 0
                for row in artists:
                    if attempted >= limit:
                        break
                    if meta.get(row["artist_name"], {}).get("country"):
                        continue
                    attempted += 1
                    try:
                        q = urllib.parse.quote(f'artist:"{row["artist_name"]}"')
                        req = urllib.request.Request(
                            f"https://musicbrainz.org/ws/2/artist/?query={q}&fmt=json&limit=1",
                            headers={"User-Agent": "spotify-analytics-python/1.0"},
                        )
                        with urllib.request.urlopen(req, timeout=30) as resp:
                            data = json.loads(resp.read().decode("utf-8"))
                        artist = (data.get("artists") or [None])[0]
                        country = None
                        if artist:
                            country = artist.get("country") or (((artist.get("area") or {}).get("iso-3166-1-codes") or [None])[0])
                        if country:
                            upsert_artist_metadata(conn, row["artist_name"], {"country": str(country)})
                            updated += 1
                    except Exception:
                        pass
                    time.sleep(1.1)

                conn.commit()
            finally:
                conn.close()

            self._send_json({"attempted": attempted, "updated": updated, "limit": limit}, set_cookie=self._session_cookie(sid))
            return

        raise HttpError(404, "Not found")


def main():
    init_db()
    server = ThreadingHTTPServer(("127.0.0.1", PORT), AppHandler)
    print(f"Spotify analytics listening on http://127.0.0.1:{PORT}")
    print(f"History database: {DB_PATH}")
    server.serve_forever()


if __name__ == "__main__":
    main()
