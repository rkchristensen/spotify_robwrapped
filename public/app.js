const statusEl = document.getElementById('status');
const dashboardEl = document.getElementById('dashboard');
const connectBtn = document.getElementById('connect-btn');
const logoutBtn = document.getElementById('logout-btn');

const filesInput = document.getElementById('history-files');
const importBtn = document.getElementById('import-btn');
const enrichGenreBtn = document.getElementById('enrich-genre-btn');
const enrichCountryBtn = document.getElementById('enrich-country-btn');
const importStatusEl = document.getElementById('import-status');

const fromDateEl = document.getElementById('from-date');
const toDateEl = document.getElementById('to-date');
const last5yBtn = document.getElementById('last-5y-btn');
const refreshHistoryBtn = document.getElementById('refresh-history-btn');
const autoRefreshMinutesEl = document.getElementById('auto-refresh-minutes');
const autoRefreshStartBtn = document.getElementById('auto-refresh-start-btn');
const autoRefreshStopBtn = document.getElementById('auto-refresh-stop-btn');
const pullNowBtn = document.getElementById('pull-now-btn');
const autoRefreshStatusEl = document.getElementById('auto-refresh-status');

const metricHours = document.getElementById('metric-hours');
const metricPlays = document.getElementById('metric-plays');
const metricArtists = document.getElementById('metric-artists');
const metricTracks = document.getElementById('metric-tracks');

const tracksList = document.getElementById('tracks-list');
const artistsList = document.getElementById('artists-list');
const trendGenreList = document.getElementById('trend-genre-list');

const coverageEl = document.getElementById('coverage');
const countryNoteEl = document.getElementById('country-note');
const genreNoteEl = document.getElementById('genre-note');
const countryArtistNameEl = document.getElementById('country-artist-name');
const countryValueEl = document.getElementById('country-value');
const saveCountryBtn = document.getElementById('save-country-btn');
const countryEditorStatusEl = document.getElementById('country-editor-status');
const missingCountryListEl = document.getElementById('missing-country-list');

const params = new URLSearchParams(window.location.search);
const authError = params.get('error');
if (authError) {
  statusEl.textContent = `Authentication error: ${authError}`;
  statusEl.classList.add('error');
  window.history.replaceState({}, '', '/');
}

connectBtn.addEventListener('click', () => {
  window.location.href = '/api/auth/login';
});

logoutBtn.addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST' });
  window.location.reload();
});

importBtn.addEventListener('click', importHistoryFiles);
refreshHistoryBtn.addEventListener('click', () => refreshAllAnalytics());
enrichGenreBtn.addEventListener('click', () => runEnrichment('spotify'));
enrichCountryBtn.addEventListener('click', () => runEnrichment('musicbrainz'));
autoRefreshStartBtn.addEventListener('click', startAutoRefresh);
autoRefreshStopBtn.addEventListener('click', stopAutoRefresh);
pullNowBtn.addEventListener('click', pullRecentNow);
saveCountryBtn.addEventListener('click', saveArtistCountry);
last5yBtn.addEventListener('click', () => {
  fromDateEl.value = toDateInputValue(365 * 5);
  toDateEl.value = toDateInputValue(0);
  refreshAllAnalytics();
});

let hourChart;
let dayPartChart;
let genreChart;
let countryChart;
let trendHoursChart;
let trendArtistsChart;
let trendGenreChart;
let autoRefreshTimer = null;
const AUTO_REFRESH_KEY = 'spotify_analytics_auto_refresh_minutes';

function showLoggedOut(message) {
  statusEl.classList.remove('error');
  statusEl.textContent = message || 'Not connected yet. Click "Connect Spotify" to begin.';
  dashboardEl.classList.add('hidden');
  connectBtn.classList.remove('hidden');
  logoutBtn.classList.add('hidden');
}

function showLoggedIn(message) {
  statusEl.classList.remove('error');
  statusEl.textContent = message;
  dashboardEl.classList.remove('hidden');
  connectBtn.classList.add('hidden');
  logoutBtn.classList.remove('hidden');
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString();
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

function toDateInputValue(daysAgo = 0) {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}

function setAutoRefreshStatus(message) {
  autoRefreshStatusEl.textContent = message;
}

function getSummaryQuery() {
  const from = fromDateEl.value ? `${fromDateEl.value}T00:00:00.000Z` : '';
  const to = toDateEl.value ? `${toDateEl.value}T23:59:59.999Z` : '';
  const paramsOut = new URLSearchParams();
  if (from) paramsOut.set('from', from);
  if (to) paramsOut.set('to', to);
  return paramsOut.toString();
}

async function importHistoryFiles() {
  const files = [...filesInput.files];
  if (!files.length) {
    importStatusEl.textContent = 'Choose one or more Spotify JSON files first.';
    return;
  }

  importBtn.disabled = true;

  try {
    let totalInserted = 0;
    let totalDuplicates = 0;
    let totalSkipped = 0;
    let totalReceived = 0;

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      importStatusEl.textContent = `Reading ${file.name} (${i + 1}/${files.length})...`;
      const content = await file.text();

      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch {
        totalSkipped += 1;
        continue;
      }

      const entries = Array.isArray(parsed) ? parsed : [];
      if (!entries.length) continue;

      const chunkSize = 2000;
      for (let offset = 0; offset < entries.length; offset += chunkSize) {
        const chunk = entries.slice(offset, offset + chunkSize);
        importStatusEl.textContent = `Importing ${file.name}: ${Math.min(offset + chunkSize, entries.length)}/${entries.length}`;

        const response = await fetch('/api/history/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ entries: chunk })
        });

        if (!response.ok) {
          const text = await response.text();
          throw new Error(`Import failed: ${text}`);
        }

        const result = await response.json();
        totalInserted += result.inserted;
        totalDuplicates += result.duplicates;
        totalSkipped += result.skipped;
        totalReceived += result.received;
      }
    }

    importStatusEl.textContent = `Import complete. Inserted ${formatNumber(totalInserted)}, duplicates ${formatNumber(totalDuplicates)}, skipped ${formatNumber(totalSkipped)}, received ${formatNumber(totalReceived)}.`;
    await refreshAllAnalytics();
    await loadCoverage();
  } catch (err) {
    importStatusEl.textContent = `Import error: ${err.message}`;
  } finally {
    importBtn.disabled = false;
  }
}

async function runEnrichment(source) {
  const isSpotify = source === 'spotify';
  const endpoint = isSpotify ? '/api/history/enrich/spotify' : '/api/history/enrich/musicbrainz';
  const button = isSpotify ? enrichGenreBtn : enrichCountryBtn;

  button.disabled = true;
  importStatusEl.textContent = isSpotify
    ? 'Enriching top artists with Spotify genres...'
    : 'Enriching top artists with country via MusicBrainz...';

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(text);
    }

    const result = await response.json();
    importStatusEl.textContent = `Enrichment finished. Attempted ${result.attempted}, updated ${result.updated}.`;
    await refreshAllAnalytics();
    await loadCoverage();
  } catch (err) {
    importStatusEl.textContent = `Enrichment error: ${err.message}`;
  } finally {
    button.disabled = false;
  }
}

async function pullRecentNow() {
  pullNowBtn.disabled = true;
  try {
    const response = await fetch('/api/history/ingest-recent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit: 50 })
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(text);
    }

    const result = await response.json();
    importStatusEl.textContent = `Recent pull complete. Inserted ${result.inserted}, duplicates ${result.duplicates}.`;
    await refreshAllAnalytics();
    await loadCoverage();
    await loadMissingCountryArtists();
  } catch (err) {
    importStatusEl.textContent = `Recent pull error: ${err.message}`;
  } finally {
    pullNowBtn.disabled = false;
  }
}

function startAutoRefresh() {
  const minutes = Math.min(Math.max(Number(autoRefreshMinutesEl.value) || 15, 1), 240);
  autoRefreshMinutesEl.value = String(minutes);

  localStorage.setItem(AUTO_REFRESH_KEY, String(minutes));

  if (autoRefreshTimer) {
    window.clearInterval(autoRefreshTimer);
  }

  setAutoRefreshStatus(`Auto refresh active every ${minutes} minute(s).`);
  autoRefreshTimer = window.setInterval(() => {
    pullRecentNow();
  }, minutes * 60 * 1000);
}

function stopAutoRefresh() {
  if (autoRefreshTimer) {
    window.clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  localStorage.removeItem(AUTO_REFRESH_KEY);
  setAutoRefreshStatus('Auto refresh stopped.');
}

async function loadCoverage() {
  const response = await fetch('/api/history/stats');
  if (!response.ok) return;
  const stats = await response.json();

  const countryPct = stats.unique_artists
    ? ((100 * (stats.artists_with_country || 0)) / stats.unique_artists).toFixed(1)
    : '0.0';
  const genrePct = stats.unique_artists
    ? ((100 * (stats.artists_with_genres || 0)) / stats.unique_artists).toFixed(1)
    : '0.0';

  coverageEl.textContent =
    `Imported plays: ${formatNumber(stats.total_plays)} | Artists with country: ${formatNumber(stats.artists_with_country)} (${countryPct}%) | Artists with genre: ${formatNumber(stats.artists_with_genres)} (${genrePct}%)`;
}

async function loadMissingCountryArtists() {
  const response = await fetch('/api/history/artists/missing-country?limit=30');
  if (!response.ok) return;
  const artists = await response.json();

  renderList(
    missingCountryListEl,
    artists,
    (artist) => `
      <p class="item-title">${artist.artist_name}</p>
      <p class="item-sub">${artist.hours.toFixed(2)} hours • ${artist.plays.toLocaleString()} plays</p>
      <button class="btn btn-secondary use-artist-btn" data-artist="${encodeURIComponent(artist.artist_name)}">Use artist</button>
    `
  );

  const buttons = missingCountryListEl.querySelectorAll('.use-artist-btn');
  for (const button of buttons) {
    button.addEventListener('click', () => {
      const artist = decodeURIComponent(button.dataset.artist || '');
      countryArtistNameEl.value = artist;
      countryArtistNameEl.focus();
    });
  }
}

async function saveArtistCountry() {
  const artistName = countryArtistNameEl.value.trim();
  const country = countryValueEl.value.trim();
  if (!artistName || !country) {
    countryEditorStatusEl.textContent = 'Artist and country are required.';
    return;
  }

  saveCountryBtn.disabled = true;
  try {
    const response = await fetch('/api/history/artist-country', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ artist_name: artistName, country })
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(text);
    }

    countryEditorStatusEl.textContent = `Saved country for ${artistName}.`;
    await refreshAllAnalytics();
    await loadCoverage();
    await loadMissingCountryArtists();
  } catch (err) {
    countryEditorStatusEl.textContent = `Save failed: ${err.message}`;
  } finally {
    saveCountryBtn.disabled = false;
  }
}

async function loadHistorySummary() {
  const query = getSummaryQuery();
  const response = await fetch(`/api/history/summary${query ? `?${query}` : ''}`);

  if (!response.ok) {
    const text = await response.text();
    importStatusEl.textContent = `Summary error: ${text}`;
    return;
  }

  const summary = await response.json();

  metricHours.textContent = summary.totals.total_hours.toLocaleString();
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

  dayPartChart = renderOrUpdateChart(
    dayPartChart,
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

  renderList(
    artistsList,
    summary.top_artists,
    (artist) => `
      <p class="item-title">${artist.name}</p>
      <p class="item-sub">${artist.hours.toFixed(2)} hours • ${artist.pct.toFixed(2)}%</p>
    `
  );

  renderList(
    tracksList,
    summary.top_tracks,
    (track) => `
      <p class="item-title">${track.name}</p>
      <p class="item-sub">${track.hours.toFixed(2)} hours • ${track.pct.toFixed(2)}%</p>
    `
  );

  countryNoteEl.textContent = summary.caveats.country_note;
  genreNoteEl.textContent = summary.caveats.genre_note;
}

async function loadHistoryTrends() {
  const query = getSummaryQuery();
  const response = await fetch(`/api/history/trends${query ? `?${query}` : ''}`);
  if (!response.ok) {
    const text = await response.text();
    importStatusEl.textContent = `Trends error: ${text}`;
    return;
  }

  const trends = await response.json();
  const points = Array.isArray(trends.points) ? trends.points : [];

  trendHoursChart = renderOrUpdateChart(
    trendHoursChart,
    'trend-hours-chart',
    'line',
    points.map((p) => p.period),
    points.map((p) => p.hours),
    'rgba(15, 118, 110, 0.2)'
  );

  trendArtistsChart = renderOrUpdateChart(
    trendArtistsChart,
    'trend-artists-chart',
    'line',
    points.map((p) => p.period),
    points.map((p) => p.unique_artists),
    'rgba(14, 165, 233, 0.2)'
  );

  trendGenreChart = renderOrUpdateChart(
    trendGenreChart,
    'trend-genre-chart',
    'line',
    points.map((p) => p.period),
    points.map((p) => p.top_genre_pct),
    'rgba(20, 184, 166, 0.25)'
  );

  renderList(
    trendGenreList,
    points.slice(-12).reverse(),
    (point) => `
      <p class="item-title">${point.period}: ${point.top_genre || 'Unknown'}</p>
      <p class="item-sub">${point.top_genre_pct.toFixed(2)}% of listening in month</p>
    `
  );
}

async function refreshAllAnalytics() {
  await loadHistorySummary();
  await loadHistoryTrends();
}

async function loadDashboard() {
  const meResponse = await fetch('/api/me');

  if (meResponse.status === 401) {
    showLoggedOut('Not connected yet. Click "Connect Spotify" to begin.');
    return;
  }

  if (!meResponse.ok) {
    showLoggedOut('Unable to verify Spotify session.');
    statusEl.classList.add('error');
    return;
  }

  const me = await meResponse.json();
  showLoggedIn(`Connected as ${me.display_name || me.id} (${me.product || 'account'})`);

  fromDateEl.value = toDateInputValue(365 * 5);
  toDateEl.value = toDateInputValue(0);

  await loadCoverage();
  await refreshAllAnalytics();
  await loadMissingCountryArtists();

  const savedMinutes = Number(localStorage.getItem(AUTO_REFRESH_KEY) || 0);
  if (savedMinutes > 0) {
    autoRefreshMinutesEl.value = String(savedMinutes);
    startAutoRefresh();
  } else {
    setAutoRefreshStatus('Auto refresh is off.');
  }
}

loadDashboard().catch((err) => {
  showLoggedOut('Unexpected error loading dashboard.');
  statusEl.classList.add('error');
  console.error(err);
});
