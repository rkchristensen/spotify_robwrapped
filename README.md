# spotify_robwrapped (Static GitHub Pages)

Browser-only Spotify analytics dashboard.

## Live URL

- `https://rkchristensen.github.io/spotify_robwrapped/`

## What this version does

- No backend required
- Runs directly on GitHub Pages
- Imports Spotify export files locally in your browser
- Computes analytics locally (time of day, trends, top artists/tracks)
- Stores imported data + manual metadata in browser `localStorage`

## How to use

1. Open the Pages URL.
2. Import Spotify files:
   - `StreamingHistory_music_*.json`
   - `endsong_*.json`
3. Click `Use last 5 years` and `Refresh analytics`.
4. Add artist country/genres in `Manual Metadata Editor` for better group breakdowns.

## Static limitations

- No Spotify OAuth login in this static mode
- No direct API enrich calls to Spotify from backend
- Country/genre metadata is manual in this version

## Files served by GitHub Pages

- `index.html`
- `styles.css`
- `app.js`

## Deploy/update

```bash
git add index.html styles.css app.js README.md
git commit -m "Convert to static GitHub Pages build"
git push
```
