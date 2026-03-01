const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const dotenv = require('dotenv');
const express = require('express');
const session = require('express-session');
const sqlite3 = require('sqlite3');

dotenv.config();

const {
  PORT = 3000,
  SPOTIFY_CLIENT_ID,
  SPOTIFY_REDIRECT_URI,
  SESSION_SECRET
} = process.env;

if (!SPOTIFY_CLIENT_ID || !SPOTIFY_REDIRECT_URI || !SESSION_SECRET) {
  console.error('Missing required env vars. Set SPOTIFY_CLIENT_ID, SPOTIFY_REDIRECT_URI, and SESSION_SECRET.');
  process.exit(1);
}

const app = express();
app.use(express.json({ limit: '25mb' }));

app.use(
  session({
    name: 'spotify-analytics.sid',
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: false,
      maxAge: 1000 * 60 * 60 * 24
    }
  })
);

app.use(express.static(path.join(__dirname, 'public')));

const scopes = [
  'user-read-recently-played',
  'user-top-read',
  'user-read-email',
  'user-read-private'
].join(' ');

const spotifyApiBase = 'https://api.spotify.com/v1';
const spotifyAuthBase = 'https://accounts.spotify.com';

const dataDir = path.join(__dirname, 'data');
const dbPath = path.join(dataDir, 'history.db');
fs.mkdirSync(dataDir, { recursive: true });
const db = new sqlite3.Database(dbPath);

function dbRun(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(err) {
      if (err) return reject(err);
      return resolve({ changes: this.changes, lastID: this.lastID });
    });
  });
}

function dbAll(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      return resolve(rows);
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function initDb() {
  await dbRun(`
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
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS artist_metadata (
      artist_name TEXT PRIMARY KEY,
      spotify_artist_id TEXT,
      genres_json TEXT,
      country TEXT,
      updated_at TEXT NOT NULL
    )
  `);

  await dbRun('CREATE INDEX IF NOT EXISTS idx_plays_played_at ON plays(played_at)');
  await dbRun('CREATE INDEX IF NOT EXISTS idx_plays_artist_name ON plays(artist_name)');
}

function base64UrlEncode(buffer) {
  return buffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest();
}

function generatePkcePair() {
  const codeVerifier = base64UrlEncode(crypto.randomBytes(64));
  const codeChallenge = base64UrlEncode(sha256(codeVerifier));
  return { codeVerifier, codeChallenge };
}

async function exchangeCodeForToken(code, verifier) {
  const body = new URLSearchParams({
    client_id: SPOTIFY_CLIENT_ID,
    grant_type: 'authorization_code',
    code,
    redirect_uri: SPOTIFY_REDIRECT_URI,
    code_verifier: verifier
  });

  const response = await fetch(`${spotifyAuthBase}/api/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });

  if (!response.ok) {
    throw new Error(`Token exchange failed: ${response.status} ${await response.text()}`);
  }

  return response.json();
}

async function refreshAccessToken(req) {
  if (!req.session.refreshToken) {
    throw new Error('Missing refresh token. Please log in again.');
  }

  const body = new URLSearchParams({
    client_id: SPOTIFY_CLIENT_ID,
    grant_type: 'refresh_token',
    refresh_token: req.session.refreshToken
  });

  const response = await fetch(`${spotifyAuthBase}/api/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });

  if (!response.ok) {
    throw new Error(`Token refresh failed: ${response.status} ${await response.text()}`);
  }

  const payload = await response.json();
  req.session.accessToken = payload.access_token;
  req.session.expiresAt = Date.now() + payload.expires_in * 1000;

  if (payload.refresh_token) {
    req.session.refreshToken = payload.refresh_token;
  }

  return payload.access_token;
}

async function getValidAccessToken(req) {
  if (!req.session.accessToken || !req.session.expiresAt) {
    throw new Error('Not authenticated.');
  }

  if (Date.now() >= req.session.expiresAt - 60_000) {
    return refreshAccessToken(req);
  }

  return req.session.accessToken;
}

async function spotifyRequest(req, endpoint) {
  const token = await getValidAccessToken(req);
  const response = await fetch(`${spotifyApiBase}${endpoint}`, {
    headers: { Authorization: `Bearer ${token}` }
  });

  if (!response.ok) {
    if (response.status === 401) {
      const refreshed = await refreshAccessToken(req);
      const retry = await fetch(`${spotifyApiBase}${endpoint}`, {
        headers: { Authorization: `Bearer ${refreshed}` }
      });
      if (!retry.ok) {
        throw new Error(`Spotify request failed after refresh: ${retry.status} ${await retry.text()}`);
      }
      return retry.json();
    }

    throw new Error(`Spotify request failed: ${response.status} ${await response.text()}`);
  }

  return response.json();
}

function requireAuth(req, res, next) {
  if (!req.session.accessToken) {
    return res.status(401).json({ error: 'Not authenticated.' });
  }
  return next();
}

function bucketRecentPlaysByHour(recentItems) {
  const buckets = Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0 }));
  for (const item of recentItems) {
    const playedAt = new Date(item.played_at);
    if (!Number.isNaN(playedAt.getTime())) {
      buckets[playedAt.getHours()].count += 1;
    }
  }
  return buckets;
}

function extractTopGenres(artists) {
  const counts = new Map();
  for (const artist of artists) {
    for (const genre of artist.genres || []) {
      counts.set(genre, (counts.get(genre) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 12);
}

function mapTopTracks(tracks) {
  return tracks.slice(0, 10).map((track) => ({
    id: track.id,
    name: track.name,
    artists: (track.artists || []).map((a) => a.name).join(', '),
    album: track.album?.name,
    popularity: track.popularity,
    duration_min: Number((track.duration_ms / 60000).toFixed(2)),
    explicit: track.explicit
  }));
}

function mapTopArtists(artists) {
  return artists.slice(0, 10).map((artist) => ({
    id: artist.id,
    name: artist.name,
    popularity: artist.popularity,
    followers: artist.followers?.total || 0,
    genres: artist.genres || []
  }));
}

function normalizeHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;

  if (entry.ts && Number.isFinite(entry.ms_played)) {
    if (!entry.master_metadata_track_name || !entry.master_metadata_album_artist_name) return null;
    const playedAt = new Date(entry.ts);
    if (Number.isNaN(playedAt.getTime())) return null;
    return {
      played_at: playedAt.toISOString(),
      ms_played: Math.max(0, Number(entry.ms_played) || 0),
      artist_name: String(entry.master_metadata_album_artist_name).trim(),
      track_name: String(entry.master_metadata_track_name).trim(),
      album_name: (entry.master_metadata_album_album_name || '').trim(),
      source: 'spotify_account_export'
    };
  }

  if (entry.endTime && Number.isFinite(entry.msPlayed)) {
    const ts = String(entry.endTime).replace(' ', 'T');
    const playedAt = new Date(`${ts}:00`);
    if (Number.isNaN(playedAt.getTime())) return null;
    return {
      played_at: playedAt.toISOString(),
      ms_played: Math.max(0, Number(entry.msPlayed) || 0),
      artist_name: String(entry.artistName || '').trim(),
      track_name: String(entry.trackName || '').trim(),
      album_name: String(entry.albumName || '').trim(),
      source: 'spotify_streaminghistory_music'
    };
  }

  return null;
}

function normalizeRecentPlayEntry(item) {
  if (!item?.played_at || !item?.track?.name) return null;

  const playedAt = new Date(item.played_at);
  if (Number.isNaN(playedAt.getTime())) return null;

  const artistName = item.track?.artists?.[0]?.name ? String(item.track.artists[0].name).trim() : '';
  const trackName = String(item.track.name || '').trim();
  if (!artistName || !trackName) return null;

  return {
    played_at: playedAt.toISOString(),
    ms_played: Number(item.track?.duration_ms || 0),
    artist_name: artistName,
    track_name: trackName,
    album_name: String(item.track?.album?.name || '').trim(),
    source: 'spotify_recently_played_api'
  };
}

async function upsertArtistMetadata(artistName, patch) {
  const existingRows = await dbAll('SELECT * FROM artist_metadata WHERE artist_name = ?', [artistName]);
  const existing = existingRows[0] || {};

  const merged = {
    artist_name: artistName,
    spotify_artist_id: patch.spotify_artist_id || existing.spotify_artist_id || null,
    genres_json: patch.genres_json || existing.genres_json || null,
    country: patch.country || existing.country || null,
    updated_at: new Date().toISOString()
  };

  await dbRun(
    `INSERT INTO artist_metadata (artist_name, spotify_artist_id, genres_json, country, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(artist_name) DO UPDATE SET
       spotify_artist_id = excluded.spotify_artist_id,
       genres_json = excluded.genres_json,
       country = excluded.country,
       updated_at = excluded.updated_at`,
    [merged.artist_name, merged.spotify_artist_id, merged.genres_json, merged.country, merged.updated_at]
  );
}

function parseDateBound(value, fallback) {
  if (!value) return fallback;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return fallback;
  return d.toISOString();
}

function topFromMap(map, totalMs, limit = 12) {
  return [...map.entries()]
    .map(([name, ms]) => ({
      name,
      ms,
      hours: Number((ms / 3600000).toFixed(2)),
      pct: totalMs > 0 ? Number(((ms / totalMs) * 100).toFixed(2)) : 0
    }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, limit);
}

function monthKeyFromIso(isoString) {
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return null;
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

app.get('/api/auth/login', (req, res) => {
  const state = base64UrlEncode(crypto.randomBytes(16));
  const { codeVerifier, codeChallenge } = generatePkcePair();
  req.session.oauthState = state;
  req.session.codeVerifier = codeVerifier;

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: SPOTIFY_CLIENT_ID,
    scope: scopes,
    redirect_uri: SPOTIFY_REDIRECT_URI,
    state,
    code_challenge_method: 'S256',
    code_challenge: codeChallenge,
    show_dialog: 'false'
  });

  res.redirect(`${spotifyAuthBase}/authorize?${params.toString()}`);
});

app.get('/api/auth/callback', async (req, res) => {
  const { code, state, error } = req.query;

  if (error) return res.redirect(`/?error=${encodeURIComponent(error)}`);

  if (!code || !state || state !== req.session.oauthState || !req.session.codeVerifier) {
    return res.redirect('/?error=invalid_auth_state');
  }

  try {
    const payload = await exchangeCodeForToken(code, req.session.codeVerifier);
    req.session.accessToken = payload.access_token;
    req.session.refreshToken = payload.refresh_token;
    req.session.expiresAt = Date.now() + payload.expires_in * 1000;

    delete req.session.oauthState;
    delete req.session.codeVerifier;
    return res.redirect('/');
  } catch (err) {
    return res.redirect(`/?error=${encodeURIComponent(err.message)}`);
  }
});

app.post('/api/auth/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('spotify-analytics.sid');
    res.status(204).send();
  });
});

app.get('/api/me', requireAuth, async (req, res) => {
  try {
    const me = await spotifyRequest(req, '/me');
    res.json({
      id: me.id,
      display_name: me.display_name,
      email: me.email,
      product: me.product,
      country: me.country
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/insights', requireAuth, async (req, res) => {
  try {
    const [recent, topTracksShort, topArtistsShort] = await Promise.all([
      spotifyRequest(req, '/me/player/recently-played?limit=50'),
      spotifyRequest(req, '/me/top/tracks?limit=50&time_range=short_term'),
      spotifyRequest(req, '/me/top/artists?limit=50&time_range=short_term')
    ]);

    const topTracks = topTracksShort.items || [];
    const topArtists = topArtistsShort.items || [];
    const recentItems = recent.items || [];
    const avgTrackDurationMs =
      topTracks.length > 0 ? topTracks.reduce((sum, t) => sum + t.duration_ms, 0) / topTracks.length : 0;

    res.json({
      generated_at: new Date().toISOString(),
      metrics: {
        top_tracks_count: topTracks.length,
        top_artists_count: topArtists.length,
        recent_plays_count: recentItems.length,
        avg_top_track_duration_min: Number((avgTrackDurationMs / 60000).toFixed(2))
      },
      recent_by_hour: bucketRecentPlaysByHour(recentItems),
      top_genres: extractTopGenres(topArtists),
      top_tracks: mapTopTracks(topTracks),
      top_artists: mapTopArtists(topArtists)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/history/import', requireAuth, async (req, res) => {
  const entries = Array.isArray(req.body?.entries) ? req.body.entries : [];
  if (!entries.length) {
    return res.status(400).json({ error: 'No entries provided.' });
  }

  let inserted = 0;
  let duplicates = 0;
  let skipped = 0;

  try {
    await dbRun('BEGIN TRANSACTION');

    for (const raw of entries) {
      const normalized = normalizeHistoryEntry(raw);
      if (!normalized || !normalized.artist_name || !normalized.track_name) {
        skipped += 1;
        continue;
      }

      const result = await dbRun(
        `INSERT OR IGNORE INTO plays (played_at, ms_played, artist_name, track_name, album_name, source)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          normalized.played_at,
          normalized.ms_played,
          normalized.artist_name,
          normalized.track_name,
          normalized.album_name,
          normalized.source
        ]
      );

      if (result.changes > 0) inserted += 1;
      else duplicates += 1;
    }

    await dbRun('COMMIT');
    return res.json({ inserted, duplicates, skipped, received: entries.length });
  } catch (err) {
    await dbRun('ROLLBACK');
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/history/ingest-recent', requireAuth, async (req, res) => {
  const limit = Math.min(Math.max(Number(req.body?.limit) || 50, 1), 50);

  try {
    const recent = await spotifyRequest(req, `/me/player/recently-played?limit=${limit}`);
    const items = Array.isArray(recent?.items) ? recent.items : [];

    let inserted = 0;
    let duplicates = 0;
    let skipped = 0;

    await dbRun('BEGIN TRANSACTION');
    for (const item of items) {
      const normalized = normalizeRecentPlayEntry(item);
      if (!normalized) {
        skipped += 1;
        continue;
      }

      const result = await dbRun(
        `INSERT OR IGNORE INTO plays (played_at, ms_played, artist_name, track_name, album_name, source)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          normalized.played_at,
          normalized.ms_played,
          normalized.artist_name,
          normalized.track_name,
          normalized.album_name,
          normalized.source
        ]
      );

      if (result.changes > 0) inserted += 1;
      else duplicates += 1;
    }
    await dbRun('COMMIT');

    return res.json({
      inserted,
      duplicates,
      skipped,
      received: items.length,
      fetched_at: new Date().toISOString()
    });
  } catch (err) {
    await dbRun('ROLLBACK');
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/history/stats', requireAuth, async (_req, res) => {
  try {
    const rows = await dbAll(
      `SELECT
        COUNT(*) AS total_plays,
        COUNT(DISTINCT artist_name) AS unique_artists,
        COUNT(DISTINCT track_name || '||' || artist_name) AS unique_tracks,
        COALESCE(SUM(ms_played), 0) AS total_ms,
        MIN(played_at) AS first_play,
        MAX(played_at) AS last_play
      FROM plays`
    );
    const metadataRows = await dbAll(
      `SELECT
        COUNT(*) AS total_artist_meta,
        SUM(CASE WHEN country IS NOT NULL AND country != '' THEN 1 ELSE 0 END) AS artists_with_country,
        SUM(CASE WHEN genres_json IS NOT NULL AND genres_json != '' THEN 1 ELSE 0 END) AS artists_with_genres
      FROM artist_metadata`
    );
    return res.json({ ...rows[0], ...metadataRows[0] });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/history/artists/missing-country', requireAuth, async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 200);
  const q = String(req.query.q || '').trim().toLowerCase();

  try {
    const rows = await dbAll(
      `SELECT p.artist_name,
              SUM(p.ms_played) AS ms,
              COUNT(*) AS plays
       FROM plays p
       LEFT JOIN artist_metadata m ON m.artist_name = p.artist_name
       WHERE (m.country IS NULL OR m.country = '')
       GROUP BY p.artist_name
       ORDER BY ms DESC
       LIMIT 1000`
    );

    const filtered = q ? rows.filter((row) => row.artist_name.toLowerCase().includes(q)) : rows;
    return res.json(
      filtered.slice(0, limit).map((row) => ({
        artist_name: row.artist_name,
        plays: Number(row.plays),
        hours: Number((Number(row.ms) / 3600000).toFixed(2))
      }))
    );
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/history/summary', requireAuth, async (req, res) => {
  try {
    const from = parseDateBound(req.query.from, '1970-01-01T00:00:00.000Z');
    const to = parseDateBound(req.query.to, '2999-12-31T23:59:59.999Z');

    const plays = await dbAll(
      `SELECT played_at, ms_played, artist_name, track_name
       FROM plays
       WHERE played_at >= ? AND played_at <= ?`,
      [from, to]
    );

    const metaRows = await dbAll('SELECT * FROM artist_metadata');
    const metaMap = new Map(metaRows.map((row) => [row.artist_name, row]));

    const hourlyMs = Array.from({ length: 24 }, (_, hour) => ({ hour, ms: 0, plays: 0 }));
    const dayParts = [
      { name: 'Late night (00-05)', ms: 0 },
      { name: 'Morning (06-11)', ms: 0 },
      { name: 'Afternoon (12-17)', ms: 0 },
      { name: 'Evening (18-23)', ms: 0 }
    ];

    const artistMs = new Map();
    const trackMs = new Map();
    const countryMs = new Map();
    const genreMs = new Map();

    let totalMs = 0;

    for (const play of plays) {
      totalMs += play.ms_played;

      const dt = new Date(play.played_at);
      if (!Number.isNaN(dt.getTime())) {
        const hour = dt.getHours();
        hourlyMs[hour].ms += play.ms_played;
        hourlyMs[hour].plays += 1;
        if (hour < 6) dayParts[0].ms += play.ms_played;
        else if (hour < 12) dayParts[1].ms += play.ms_played;
        else if (hour < 18) dayParts[2].ms += play.ms_played;
        else dayParts[3].ms += play.ms_played;
      }

      artistMs.set(play.artist_name, (artistMs.get(play.artist_name) || 0) + play.ms_played);
      const trackKey = `${play.track_name} — ${play.artist_name}`;
      trackMs.set(trackKey, (trackMs.get(trackKey) || 0) + play.ms_played);

      const meta = metaMap.get(play.artist_name);
      const country = meta?.country && String(meta.country).trim() ? String(meta.country).trim() : 'Unknown';
      countryMs.set(country, (countryMs.get(country) || 0) + play.ms_played);

      let genres = [];
      if (meta?.genres_json) {
        try {
          genres = JSON.parse(meta.genres_json);
        } catch {
          genres = [];
        }
      }

      if (!Array.isArray(genres) || genres.length === 0) {
        genreMs.set('Unknown', (genreMs.get('Unknown') || 0) + play.ms_played);
      } else {
        const weight = play.ms_played / genres.length;
        for (const genre of genres) {
          const clean = String(genre).trim();
          if (!clean) continue;
          genreMs.set(clean, (genreMs.get(clean) || 0) + weight);
        }
      }
    }

    const totalHours = Number((totalMs / 3600000).toFixed(2));

    return res.json({
      range: { from, to },
      totals: {
        plays: plays.length,
        unique_artists: artistMs.size,
        unique_tracks: trackMs.size,
        total_ms: totalMs,
        total_hours: totalHours
      },
      hourly: hourlyMs.map((h) => ({
        hour: h.hour,
        hours: Number((h.ms / 3600000).toFixed(2)),
        pct: totalMs > 0 ? Number(((h.ms / totalMs) * 100).toFixed(2)) : 0,
        plays: h.plays
      })),
      day_parts: dayParts.map((p) => ({
        name: p.name,
        hours: Number((p.ms / 3600000).toFixed(2)),
        pct: totalMs > 0 ? Number(((p.ms / totalMs) * 100).toFixed(2)) : 0
      })),
      top_artists: topFromMap(artistMs, totalMs, 15),
      top_tracks: topFromMap(trackMs, totalMs, 15),
      by_country: topFromMap(countryMs, totalMs, 12),
      by_genre: topFromMap(genreMs, totalMs, 15),
      caveats: {
        country_note:
          'Spotify artist objects do not include origin country. Country here comes from manual entry or MusicBrainz enrichment and may be incomplete.',
        genre_note: 'Unknown genre means artist metadata has not been enriched yet.'
      }
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/history/trends', requireAuth, async (req, res) => {
  try {
    const from = parseDateBound(req.query.from, '1970-01-01T00:00:00.000Z');
    const to = parseDateBound(req.query.to, '2999-12-31T23:59:59.999Z');

    const plays = await dbAll(
      `SELECT played_at, ms_played, artist_name
       FROM plays
       WHERE played_at >= ? AND played_at <= ?
       ORDER BY played_at ASC`,
      [from, to]
    );

    const metaRows = await dbAll('SELECT artist_name, genres_json FROM artist_metadata');
    const metaMap = new Map(metaRows.map((row) => [row.artist_name, row]));

    const byMonth = new Map();
    for (const play of plays) {
      const key = monthKeyFromIso(play.played_at);
      if (!key) continue;

      let bucket = byMonth.get(key);
      if (!bucket) {
        bucket = {
          ms: 0,
          plays: 0,
          artists: new Set(),
          genreMs: new Map()
        };
        byMonth.set(key, bucket);
      }

      bucket.ms += play.ms_played;
      bucket.plays += 1;
      bucket.artists.add(play.artist_name);

      const meta = metaMap.get(play.artist_name);
      let genres = [];
      if (meta?.genres_json) {
        try {
          genres = JSON.parse(meta.genres_json);
        } catch {
          genres = [];
        }
      }

      if (!Array.isArray(genres) || genres.length === 0) {
        bucket.genreMs.set('Unknown', (bucket.genreMs.get('Unknown') || 0) + play.ms_played);
      } else {
        const weight = play.ms_played / genres.length;
        for (const genre of genres) {
          const name = String(genre).trim();
          if (!name) continue;
          bucket.genreMs.set(name, (bucket.genreMs.get(name) || 0) + weight);
        }
      }
    }

    const periods = [...byMonth.keys()].sort((a, b) => a.localeCompare(b));
    const points = periods.map((period) => {
      const bucket = byMonth.get(period);
      const genreEntries = [...bucket.genreMs.entries()].sort((a, b) => b[1] - a[1]);
      const topGenre = genreEntries[0] || ['Unknown', 0];
      const topGenrePct = bucket.ms > 0 ? Number(((topGenre[1] / bucket.ms) * 100).toFixed(2)) : 0;

      return {
        period,
        hours: Number((bucket.ms / 3600000).toFixed(2)),
        plays: bucket.plays,
        unique_artists: bucket.artists.size,
        top_genre: topGenre[0],
        top_genre_pct: topGenrePct
      };
    });

    return res.json({
      range: { from, to },
      points
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/history/artist-country', requireAuth, async (req, res) => {
  const artistName = String(req.body?.artist_name || '').trim();
  const country = String(req.body?.country || '').trim();

  if (!artistName || !country) {
    return res.status(400).json({ error: 'artist_name and country are required.' });
  }

  try {
    await upsertArtistMetadata(artistName, { country });
    return res.json({ ok: true, artist_name: artistName, country });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/history/enrich/spotify', requireAuth, async (req, res) => {
  const limit = Math.min(Math.max(Number(req.body?.limit) || 40, 1), 120);

  try {
    const topArtists = await dbAll(
      `SELECT artist_name, SUM(ms_played) AS ms
       FROM plays
       GROUP BY artist_name
       ORDER BY ms DESC
       LIMIT 1000`
    );

    const metaRows = await dbAll('SELECT * FROM artist_metadata');
    const metaMap = new Map(metaRows.map((row) => [row.artist_name, row]));

    let attempted = 0;
    let updated = 0;

    for (const row of topArtists) {
      if (attempted >= limit) break;
      const existing = metaMap.get(row.artist_name);
      if (existing?.genres_json) continue;

      attempted += 1;
      try {
        const q = encodeURIComponent(`artist:${row.artist_name}`);
        const search = await spotifyRequest(req, `/search?q=${q}&type=artist&limit=1`);
        const artist = search?.artists?.items?.[0];
        if (!artist) {
          await sleep(120);
          continue;
        }

        await upsertArtistMetadata(row.artist_name, {
          spotify_artist_id: artist.id || null,
          genres_json: JSON.stringify(artist.genres || [])
        });
        updated += 1;
      } catch {
        // Continue on individual lookup failure.
      }

      await sleep(120);
    }

    return res.json({ attempted, updated, limit });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/history/enrich/musicbrainz', requireAuth, async (req, res) => {
  const limit = Math.min(Math.max(Number(req.body?.limit) || 20, 1), 60);

  try {
    const topArtists = await dbAll(
      `SELECT artist_name, SUM(ms_played) AS ms
       FROM plays
       GROUP BY artist_name
       ORDER BY ms DESC
       LIMIT 1000`
    );

    const metaRows = await dbAll('SELECT * FROM artist_metadata');
    const metaMap = new Map(metaRows.map((row) => [row.artist_name, row]));

    let attempted = 0;
    let updated = 0;

    for (const row of topArtists) {
      if (attempted >= limit) break;
      const existing = metaMap.get(row.artist_name);
      if (existing?.country) continue;

      attempted += 1;
      try {
        const query = encodeURIComponent(`artist:"${row.artist_name}"`);
        const response = await fetch(`https://musicbrainz.org/ws/2/artist/?query=${query}&fmt=json&limit=1`, {
          headers: {
            'User-Agent': 'spotify-analytics-starter/1.1.0 (local dashboard)'
          }
        });

        if (!response.ok) {
          await sleep(1100);
          continue;
        }

        const payload = await response.json();
        const artist = payload?.artists?.[0];
        const country = artist?.country || artist?.area?.['iso-3166-1-codes']?.[0] || null;

        if (country) {
          await upsertArtistMetadata(row.artist_name, { country: String(country) });
          updated += 1;
        }
      } catch {
        // Continue on individual lookup failure.
      }

      await sleep(1100);
    }

    return res.json({ attempted, updated, limit });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, now: new Date().toISOString() });
});

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Spotify analytics listening on http://127.0.0.1:${PORT}`);
      console.log(`History database: ${dbPath}`);
    });
  })
  .catch((err) => {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  });
