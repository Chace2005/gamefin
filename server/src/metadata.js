import { getSetting } from './db.js';

export async function searchRawgMetadata(query) {
  const apiKey = process.env.RAWG_API_KEY || getSetting('rawg_api_key', '');
  if (!apiKey) {
    throw new Error(
      'No hay clave de API de RAWG configurada. Configurala en Ajustes (gratis en rawg.io/apidocs) o editá los metadatos manualmente.'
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
    rawg_id: item.id,
    title: item.name,
    release_year: item.released ? Number(item.released.slice(0, 4)) : null,
    cover_url: item.background_image || '',
    backdrop_url: item.background_image || '',
    genres: (item.genres || []).map((g) => g.name).join(', '),
    rating: item.rating || null,
  }));
}
