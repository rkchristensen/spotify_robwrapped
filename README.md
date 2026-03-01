# Spotify Analytics Starter (Python Runtime)

Local dashboard for deep Spotify listening analytics with secure login and historical imports.

## Runtime

No Node.js is required. This project runs with Python 3 only.

## Setup

1. Configure env file:

```bash
cd "/Users/robertchristensen/Documents/New project/spotify-analytics"
cp .env.example .env
```

2. Edit `.env`:

```ini
PORT=3000
SPOTIFY_CLIENT_ID=your_client_id_here
SPOTIFY_REDIRECT_URI=http://127.0.0.1:3000/api/auth/callback
SESSION_SECRET=use_a_long_random_string
```

3. Start server:

```bash
python3 server.py
```

Open: `http://127.0.0.1:3000`

## What you get

- OAuth login (Spotify Authorization Code + PKCE)
- Local SQLite history database (`data/history.db`)
- Import from Spotify privacy export files (`StreamingHistory_music_*.json`, `endsong_*.json`)
- Breakdowns by:
  - Time of day (hour + day-part)
  - Genre
  - Artist country
- Trend views:
  - Monthly listening hours
  - Monthly unique artists
  - Monthly dominant genre share
- Manual country editor for artist corrections
- Auto-refresh pull from recent Spotify plays

## Getting 5-year history

1. Request account data from Spotify privacy settings.
2. Download and unzip export.
3. In dashboard, import all matching files in one pass:
   - `StreamingHistory_music_*.json`
   - `endsong_*.json`
4. Click `Use last 5 years` and `Refresh history analytics`.
5. Run enrichment actions for better metadata quality.

## API endpoints

- `GET /api/health`
- `GET /api/auth/login`
- `GET /api/auth/callback`
- `POST /api/auth/logout`
- `GET /api/me`
- `POST /api/history/import`
- `POST /api/history/ingest-recent`
- `GET /api/history/stats`
- `GET /api/history/summary?from=<iso>&to=<iso>`
- `GET /api/history/trends?from=<iso>&to=<iso>`
- `GET /api/history/artists/missing-country?limit=30`
- `POST /api/history/artist-country`
- `POST /api/history/enrich/spotify`
- `POST /api/history/enrich/musicbrainz`

## Caveats

- Spotify Web API cannot provide complete 5-year play-by-play history directly.
- Artist country is not part of Spotify artist objects; country enrichment is best-effort.
