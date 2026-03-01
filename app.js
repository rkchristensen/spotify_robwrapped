const STORAGE_PLAYS = 'spotify_robwrapped_plays_v1';
const STORAGE_META = 'spotify_robwrapped_artist_meta_v1';

const statusEl = document.getElementById('status');
const importStatusEl = document.getElementById('import-status');
const filesInput = document.getElementById('history-files');
const importBtn = document.getElementById('import-btn');
const clearBtn = document.getElementById('clear-btn');

const fromDateEl = document.getElementById('from-date');
const toDateEl = document.getElementById('to-date');
const last5yBtn = document.getElementById('last-5y-btn');
const refreshBtn = document.getElementById('refresh-btn');

const metricHours = document.getElementById('metric-hours');
const metricPlays = document.getElementById('metric-plays');
const metricArtists = document.getElementById('metric-artists');
const metricTracks = document.getElementById('metric-tracks');

const artistsList = document.getElementById('artists-list');
const tracksList = document.getElementById('tracks-list');
const trendGenreList = document.getElementById('trend-genre-list');

const coverageEl = document.getElementById('coverage');
const artistNameEl = document.getElementById('artist-name');
const artistCountryEl = document.getElementById('artist-country');
const artistGenresEl = document.getElementById('artist-genres');
const saveMetadataBtn = document.getElementById('save-metadata-btn');
const metadataStatusEl = document.getElementById('metadata-status');
const missingMetadataListEl = document.getElementById('missing-metadata-list');

let hourChart;
let daypartChart;
let genreChart;
let countryChart;
let trendHoursChart;
let trendArtistsChart;
let trendGenreChart;

let plays = [];
let artistMeta = {};

function toDateInputValue(daysAgo = 0) {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}

function formatNumber(v) {
  return Number(v || 0).toLocaleString();
}

function showStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', isError);
}

function saveState() {
  localStorage.setItem(STORAGE_PLAYS, JSON.stringify(plays));
  localStorage.setItem(STORAGE_META, JSON.stringify(artistMeta));
}

function loadState() {
  try {
    plays = JSON.parse(localStorage.getItem(STORAGE_PLAYS) || '[]');
    if (!Array.isArray(plays)) plays = [];
  } catch {
    plays = [];
  }

  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_META) || '{}');
    artistMeta = parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    artistMeta = {};
  }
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
      album_name: String(entry.master_metadata_album_album_name || '').trim()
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
      album_name: String(entry.albumName || '').trim()
    };
  }

  return null;
}

function renderList(target, items, formatter) {
  target.innerHTML = '';
  if (!items.length) {
    target.innerHTML = '<li><p class="item-sub">No data yet.</p></li>';
    return;
  }

  for (const item of items) {
    const li = document.createElement('li');
    li.innerHTML = formatter(item);
    target.appendChild(li);
  }
}

function renderOrUpdateChart(existing, id, type, labels, data, color) {
  if (existing) existing.destroy();

  return new Chart(document.getElementById(id), {
    type,
    data: {
      labels,
      datasets: [
        {
          data,
          backgroundColor: color,
          borderColor: '#0f766e',
          fill: type === 'line'
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { display: false } }
    }
  });
}

function topFromMap(mapObj, totalMs, limit) {
  return [...mapObj.entries()]
    .map(([name, ms]) => ({
      name,
      ms,
      hours: Number((ms / 3600000).toFixed(2)),
      pct: totalMs > 0 ? Number(((ms / totalMs) * 100).toFixed(2)) : 0
    }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, limit);
}

function monthKey(iso) {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return null;
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
}

function getFilteredPlays() {
  const from = fromDateEl.value ? new Date(`${fromDateEl.value}T00:00:00.000Z`) : new Date('1970-01-01T00:00:00.000Z');
  const to = toDateEl.value ? new Date(`${toDateEl.value}T23:59:59.999Z`) : new Date('2999-12-31T23:59:59.999Z');

  return plays.filter((p) => {
    const dt = new Date(p.played_at);
    if (Number.isNaN(dt.getTime())) return false;
    return dt >= from && dt <= to;
  });
}

function computeSummary(filteredPlays) {
  const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, ms: 0, plays: 0 }));
  const dayParts = [
    { name: 'Late night (00-05)', ms: 0 },
    { name: 'Morning (06-11)', ms: 0 },
    { name: 'Afternoon (12-17)', ms: 0 },
    { name: 'Evening (18-23)', ms: 0 }
  ];

  const artistMs = new Map();
  const trackMs = new Map();
  const genreMs = new Map();
  const countryMs = new Map();

  let totalMs = 0;

  for (const play of filteredPlays) {
    const ms = Number(play.ms_played || 0);
    totalMs += ms;

    const dt = new Date(play.played_at);
    if (!Number.isNaN(dt.getTime())) {
      const hour = dt.getHours();
      hourly[hour].ms += ms;
      hourly[hour].plays += 1;
      if (hour < 6) dayParts[0].ms += ms;
      else if (hour < 12) dayParts[1].ms += ms;
      else if (hour < 18) dayParts[2].ms += ms;
      else dayParts[3].ms += ms;
    }

    artistMs.set(play.artist_name, (artistMs.get(play.artist_name) || 0) + ms);
    const trackKey = `${play.track_name} — ${play.artist_name}`;
    trackMs.set(trackKey, (trackMs.get(trackKey) || 0) + ms);

    const meta = artistMeta[play.artist_name] || {};
    const country = String(meta.country || '').trim() || 'Unknown';
    countryMs.set(country, (countryMs.get(country) || 0) + ms);

    const genres = Array.isArray(meta.genres) ? meta.genres.filter(Boolean) : [];
    if (!genres.length) {
      genreMs.set('Unknown', (genreMs.get('Unknown') || 0) + ms);
    } else {
      const weight = ms / genres.length;
      for (const genre of genres) {
        genreMs.set(genre, (genreMs.get(genre) || 0) + weight);
      }
    }
  }

  return {
    totals: {
      plays: filteredPlays.length,
      unique_artists: artistMs.size,
      unique_tracks: trackMs.size,
      total_ms: totalMs,
      total_hours: Number((totalMs / 3600000).toFixed(2))
    },
    hourly: hourly.map((h) => ({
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
    by_genre: topFromMap(genreMs, totalMs, 15),
    by_country: topFromMap(countryMs, totalMs, 12)
  };
}

function computeTrends(filteredPlays) {
  const byMonth = new Map();

  for (const play of filteredPlays) {
    const key = monthKey(play.played_at);
    if (!key) continue;

    if (!byMonth.has(key)) {
      byMonth.set(key, {
        ms: 0,
        plays: 0,
        artists: new Set(),
        genreMs: new Map()
      });
    }

    const bucket = byMonth.get(key);
    const ms = Number(play.ms_played || 0);
    bucket.ms += ms;
    bucket.plays += 1;
    bucket.artists.add(play.artist_name);

    const meta = artistMeta[play.artist_name] || {};
    const genres = Array.isArray(meta.genres) ? meta.genres.filter(Boolean) : [];
    if (!genres.length) {
      bucket.genreMs.set('Unknown', (bucket.genreMs.get('Unknown') || 0) + ms);
    } else {
      const weight = ms / genres.length;
      for (const genre of genres) {
        bucket.genreMs.set(genre, (bucket.genreMs.get(genre) || 0) + weight);
      }
    }
  }

  const points = [...byMonth.keys()].sort().map((period) => {
    const bucket = byMonth.get(period);
    const topGenrePair = [...bucket.genreMs.entries()].sort((a, b) => b[1] - a[1])[0] || ['Unknown', 0];
    return {
      period,
      hours: Number((bucket.ms / 3600000).toFixed(2)),
      plays: bucket.plays,
      unique_artists: bucket.artists.size,
      top_genre: topGenrePair[0],
      top_genre_pct: bucket.ms > 0 ? Number(((topGenrePair[1] / bucket.ms) * 100).toFixed(2)) : 0
    };
  });

  return { points };
}

function refreshCoverage() {
  const artists = new Set(plays.map((p) => p.artist_name));
  let withCountry = 0;
  let withGenres = 0;

  for (const artist of artists) {
    const m = artistMeta[artist] || {};
    if (String(m.country || '').trim()) withCountry += 1;
    if (Array.isArray(m.genres) && m.genres.length > 0) withGenres += 1;
  }

  const unique = artists.size;
  const countryPct = unique ? ((100 * withCountry) / unique).toFixed(1) : '0.0';
  const genrePct = unique ? ((100 * withGenres) / unique).toFixed(1) : '0.0';

  coverageEl.textContent = `Imported plays: ${formatNumber(plays.length)} | Artists with country: ${formatNumber(withCountry)} (${countryPct}%) | Artists with genre: ${formatNumber(withGenres)} (${genrePct}%)`;
}

function renderMissingMetadata() {
  const artistMap = new Map();
  for (const p of plays) {
    artistMap.set(p.artist_name, (artistMap.get(p.artist_name) || 0) + Number(p.ms_played || 0));
  }

  const missing = [...artistMap.entries()]
    .map(([artist_name, ms]) => {
      const m = artistMeta[artist_name] || {};
      const hasCountry = String(m.country || '').trim().length > 0;
      const hasGenres = Array.isArray(m.genres) && m.genres.length > 0;
      return { artist_name, ms, hasCountry, hasGenres };
    })
    .filter((x) => !x.hasCountry || !x.hasGenres)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 30);

  renderList(
    missingMetadataListEl,
    missing,
    (x) => `
      <p class="item-title">${x.artist_name}</p>
      <p class="item-sub">${(x.ms / 3600000).toFixed(2)} hours • missing: ${x.hasCountry ? '' : 'country '}${x.hasGenres ? '' : 'genres'}</p>
      <button class="btn btn-secondary use-artist-btn" data-artist="${encodeURIComponent(x.artist_name)}">Use artist</button>
    `
  );

  missingMetadataListEl.querySelectorAll('.use-artist-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const artist = decodeURIComponent(btn.dataset.artist || '');
      artistNameEl.value = artist;
      const m = artistMeta[artist] || {};
      artistCountryEl.value = m.country || '';
      artistGenresEl.value = Array.isArray(m.genres) ? m.genres.join(', ') : '';
      artistNameEl.focus();
    });
  });
}

function refreshAllAnalytics() {
  const filtered = getFilteredPlays();
  const summary = computeSummary(filtered);
  const trends = computeTrends(filtered);

  metricHours.textContent = formatNumber(summary.totals.total_hours);
  metricPlays.textContent = formatNumber(summary.totals.plays);
  metricArtists.textContent = formatNumber(summary.totals.unique_artists);
  metricTracks.textContent = formatNumber(summary.totals.unique_tracks);

  hourChart = renderOrUpdateChart(
    hourChart,
    'hour-chart',
    'bar',
    summary.hourly.map((x) => `${String(x.hour).padStart(2, '0')}:00`),
    summary.hourly.map((x) => x.pct),
    '#0f766e'
  );

  daypartChart = renderOrUpdateChart(
    daypartChart,
    'daypart-chart',
    'doughnut',
    summary.day_parts.map((x) => x.name),
    summary.day_parts.map((x) => x.pct),
    ['#0f766e', '#2dd4bf', '#14b8a6', '#0ea5e9']
  );

  genreChart = renderOrUpdateChart(
    genreChart,
    'genre-chart',
    'bar',
    summary.by_genre.map((x) => x.name),
    summary.by_genre.map((x) => x.pct),
    '#14b8a6'
  );

  countryChart = renderOrUpdateChart(
    countryChart,
    'country-chart',
    'bar',
    summary.by_country.map((x) => x.name),
    summary.by_country.map((x) => x.pct),
    '#0ea5e9'
  );

  trendHoursChart = renderOrUpdateChart(
    trendHoursChart,
    'trend-hours-chart',
    'line',
    trends.points.map((p) => p.period),
    trends.points.map((p) => p.hours),
    'rgba(15, 118, 110, 0.2)'
  );

  trendArtistsChart = renderOrUpdateChart(
    trendArtistsChart,
    'trend-artists-chart',
    'line',
    trends.points.map((p) => p.period),
    trends.points.map((p) => p.unique_artists),
    'rgba(14, 165, 233, 0.2)'
  );

  trendGenreChart = renderOrUpdateChart(
    trendGenreChart,
    'trend-genre-chart',
    'line',
    trends.points.map((p) => p.period),
    trends.points.map((p) => p.top_genre_pct),
    'rgba(20, 184, 166, 0.25)'
  );

  renderList(
    trendGenreList,
    trends.points.slice(-12).reverse(),
    (p) => `
      <p class="item-title">${p.period}: ${p.top_genre || 'Unknown'}</p>
      <p class="item-sub">${p.top_genre_pct.toFixed(2)}% of listening in month</p>
    `
  );

  renderList(
    artistsList,
    summary.top_artists,
    (a) => `
      <p class="item-title">${a.name}</p>
      <p class="item-sub">${a.hours.toFixed(2)} hours • ${a.pct.toFixed(2)}%</p>
    `
  );

  renderList(
    tracksList,
    summary.top_tracks,
    (t) => `
      <p class="item-title">${t.name}</p>
      <p class="item-sub">${t.hours.toFixed(2)} hours • ${t.pct.toFixed(2)}%</p>
    `
  );

  refreshCoverage();
  renderMissingMetadata();
}

async function importFiles() {
  const files = [...filesInput.files];
  if (!files.length) {
    importStatusEl.textContent = 'Choose one or more Spotify JSON files first.';
    return;
  }

  importBtn.disabled = true;

  try {
    let inserted = 0;
    let skipped = 0;

    const existing = new Set(
      plays.map((p) => `${p.played_at}|${p.artist_name}|${p.track_name}|${p.ms_played}`)
    );

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      importStatusEl.textContent = `Reading ${file.name} (${i + 1}/${files.length})...`;
      const text = await file.text();

      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        skipped += 1;
        continue;
      }

      if (!Array.isArray(parsed)) continue;

      for (const raw of parsed) {
        const n = normalizeHistoryEntry(raw);
        if (!n || !n.artist_name || !n.track_name) {
          skipped += 1;
          continue;
        }

        const key = `${n.played_at}|${n.artist_name}|${n.track_name}|${n.ms_played}`;
        if (existing.has(key)) continue;

        existing.add(key);
        plays.push(n);
        inserted += 1;
      }
    }

    plays.sort((a, b) => new Date(a.played_at) - new Date(b.played_at));
    saveState();
    refreshAllAnalytics();

    importStatusEl.textContent = `Import complete. Inserted ${formatNumber(inserted)}, skipped ${formatNumber(skipped)}.`;
    showStatus(`Loaded ${formatNumber(plays.length)} local plays.`, false);
  } catch (err) {
    importStatusEl.textContent = `Import error: ${err.message}`;
    showStatus('Import failed.', true);
  } finally {
    importBtn.disabled = false;
  }
}

function clearAllData() {
  if (!window.confirm('Clear all locally stored play history and metadata?')) return;
  plays = [];
  artistMeta = {};
  saveState();
  refreshAllAnalytics();
  importStatusEl.textContent = 'Cleared all local data.';
  metadataStatusEl.textContent = '';
  showStatus('Local data cleared.', false);
}

function saveMetadata() {
  const artist = artistNameEl.value.trim();
  const country = artistCountryEl.value.trim();
  const genres = artistGenresEl.value
    .split(',')
    .map((g) => g.trim())
    .filter(Boolean);

  if (!artist) {
    metadataStatusEl.textContent = 'Artist is required.';
    return;
  }

  artistMeta[artist] = {
    country,
    genres
  };

  saveState();
  refreshAllAnalytics();
  metadataStatusEl.textContent = `Saved metadata for ${artist}.`;
}

importBtn.addEventListener('click', importFiles);
clearBtn.addEventListener('click', clearAllData);
refreshBtn.addEventListener('click', refreshAllAnalytics);
saveMetadataBtn.addEventListener('click', saveMetadata);

last5yBtn.addEventListener('click', () => {
  fromDateEl.value = toDateInputValue(365 * 5);
  toDateEl.value = toDateInputValue(0);
  refreshAllAnalytics();
});

loadState();
fromDateEl.value = toDateInputValue(365 * 5);
toDateEl.value = toDateInputValue(0);
refreshAllAnalytics();
showStatus(`Ready. Local plays loaded: ${formatNumber(plays.length)}.`, false);
