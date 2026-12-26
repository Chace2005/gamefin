import { getSetting } from './db.js';

export const APP_VERSION = '0.10.10';
export const GITHUB_REPO = 'Chace2005/gamefin';

/**
 * Search Steam Store + Steam Web API (using user's Steam API Key if configured)
 * Returns HD vertical library covers (600x900), hero backdrops, genres, and release year.
 */
export async function searchSteamMetadata(query) {
  const steamKey = process.env.STEAM_API_KEY || getSetting('steam_api_key', '').trim();

  const searchUrl = new URL('https://store.steampowered.com/api/storesearch/');
  searchUrl.searchParams.set('term', query);
  searchUrl.searchParams.set('l', 'spanish');
  searchUrl.searchParams.set('cc', 'US');

  const res = await fetch(searchUrl, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) {
    throw new Error(`Steam Store devolvió HTTP ${res.status}`);
  }
  const data = await res.json();
  const items = (data.items || []).slice(0, 6);

  // Enrich top results with Steam appdetails (or official CDN vertical posters)
  const results = await Promise.all(
    items.map(async (item) => {
      const appId = item.id;
      let genres = '';
      let description = '';
      let releaseYear = null;

      try {
        const detUrl = `https://store.steampowered.com/api/appdetails?appids=${appId}&l=spanish`;
        const detRes = await fetch(detUrl, { signal: AbortSignal.timeout(6000) });
        if (detRes.ok) {
          const detJson = await detRes.json();
          const info = detJson?.[String(appId)]?.data;
          if (info) {
            genres = (info.genres || []).map((g) => g.description).join(', ');
            description = info.short_description || '';
            const yearMatch = String(info.release_date?.date || '').match(/\b(19|20)\d{2}\b/);
            if (yearMatch) releaseYear = Number(yearMatch[0]);
          }
        }
      } catch {
        // Fallback to basic search data if appdetails rate-limits
      }

      return {
        source: steamKey ? 'steam_api' : 'steam_store',
        steam_appid: appId,
        title: item.name,
        release_year: releaseYear,
        // Official Steam 600x900 vertical library poster (fallback to tiny_image in UI if missing)
        cover_url: `https://cdn.cloudflare.steamstatic.com/steam/apps/${appId}/library_600x900_2x.jpg`,
        backdrop_url: `https://cdn.cloudflare.steamstatic.com/steam/apps/${appId}/library_hero.jpg`,
        header_url: item.tiny_image || `https://cdn.cloudflare.steamstatic.com/steam/apps/${appId}/header.jpg`,
        genres,
        description,
      };
    })
  );

  // If user configured Steam Web API key, verify key validity on demand or attach flag
  return results;
}

export async function searchRawgMetadata(query) {
  const apiKey = process.env.RAWG_API_KEY || getSetting('rawg_api_key', '');
  if (!apiKey) {
    throw new Error(
      'No hay clave de API de RAWG configurada. Usá la búsqueda de Steam o configurá RAWG en Ajustes.'
    );
  }

  const url = new URL('https://api.rawg.io/api/games');
  url.searchParams.set('key', apiKey);
  url.searchParams.set('search', query);
  url.searchParams.set('page_size', '5');

  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) {
    throw new Error(`RAWG API devolvió HTTP ${res.status}`);
  }
  const data = await res.json();
  return (data.results || []).map((item) => ({
    source: 'rawg',
    rawg_id: item.id,
    title: item.name,
    release_year: item.released ? Number(item.released.slice(0, 4)) : null,
    cover_url: item.background_image || '',
    backdrop_url: item.background_image || '',
    genres: (item.genres || []).map((g) => g.name).join(', '),
    description: '',
  }));
}

export async function searchSteamGridDbMetadata(query) {
  const apiKey = (process.env.STEAMGRIDDB_API_KEY || getSetting('steamgriddb_api_key', '')).trim();
  if (!apiKey) {
    throw new Error(
      'No hay clave de API de SteamGridDB configurada. Pegá tu clave en Ajustes → SteamGridDB API Key.'
    );
  }
  const headers = { Authorization: `Bearer ${apiKey}` };
  const searchRes = await fetch(
    `https://www.steamgriddb.com/api/v2/search/autocomplete/${encodeURIComponent(query)}`,
    { headers, signal: AbortSignal.timeout(10000) }
  );
  if (searchRes.status === 401 || searchRes.status === 403) {
    throw new Error('Clave de API de SteamGridDB inválida o rechazada (HTTP ' + searchRes.status + ').');
  }
  if (!searchRes.ok) {
    throw new Error(`SteamGridDB devolvió HTTP ${searchRes.status}`);
  }
  const searchJson = await searchRes.json();
  const items = (searchJson.data || []).slice(0, 6);

  const results = await Promise.all(
    items.map(async (g) => {
      let coverUrl = '';
      let backdropUrl = '';
      try {
        const [gridRes, heroRes] = await Promise.all([
          fetch(`https://www.steamgriddb.com/api/v2/grids/game/${g.id}?dimensions=600x900&limit=1`, {
            headers,
            signal: AbortSignal.timeout(6000),
          }),
          fetch(`https://www.steamgriddb.com/api/v2/heroes/game/${g.id}?limit=1`, {
            headers,
            signal: AbortSignal.timeout(6000),
          }),
        ]);
        if (gridRes.ok) {
          const gj = await gridRes.json();
          coverUrl = gj.data?.[0]?.url || '';
        }
        if (!coverUrl) {
          const fallbackGrid = await fetch(`https://www.steamgriddb.com/api/v2/grids/game/${g.id}?limit=1`, {
            headers,
            signal: AbortSignal.timeout(5000),
          });
          if (fallbackGrid.ok) {
            const fgj = await fallbackGrid.json();
            coverUrl = fgj.data?.[0]?.url || '';
          }
        }
        if (heroRes.ok) {
          const hj = await heroRes.json();
          backdropUrl = hj.data?.[0]?.url || '';
        }
      } catch {
        // ignore individual artwork errors
      }
      const releaseYear = g.release_date ? new Date(Number(g.release_date) * 1000).getUTCFullYear() : null;
      return {
        source: 'steamgriddb',
        steamgriddb_id: g.id,
        title: g.name,
        release_year: Number.isFinite(releaseYear) && releaseYear > 1970 ? releaseYear : null,
        cover_url: coverUrl,
        backdrop_url: backdropUrl,
        header_url: coverUrl || backdropUrl,
        genres: Array.isArray(g.types) && g.types.length ? g.types.join(', ') : 'SteamGridDB',
        description: '',
      };
    })
  );

  return results;
}

export async function checkGithubUpdate() {
  const repo = getSetting('github_repo', GITHUB_REPO) || GITHUB_REPO;
  const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'GameFin-Updater',
    },
    signal: AbortSignal.timeout(8000),
  });

  if (res.status === 404) {
    return {
      current_version: APP_VERSION,
      latest_version: APP_VERSION,
      update_available: false,
      release_url: `https://github.com/${repo}/releases`,
      apk_url: '',
      notes: 'Todavía no hay releases publicados en GitHub.',
    };
  }
  if (!res.ok) {
    throw new Error(`GitHub API HTTP ${res.status}`);
  }

  const data = await res.json();
  const latestTag = String(data.tag_name || '').replace(/^v/i, '');
  const apkAsset = (data.assets || []).find((a) => String(a.name).toLowerCase().endsWith('.apk'));

  return {
    current_version: APP_VERSION,
    latest_version: latestTag || APP_VERSION,
    update_available: Boolean(latestTag && latestTag !== APP_VERSION),
    release_url: data.html_url || `https://github.com/${repo}/releases`,
    apk_url: apkAsset?.browser_download_url || '',
    notes: data.body || '',
  };
}
