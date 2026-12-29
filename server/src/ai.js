import { getSetting } from './db.js';
import { normalizeGenresList } from './scanner.js';

export const DEFAULT_AI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/';
export const DEFAULT_AI_MODEL = 'gemini-3.5-flash-lite';

export function getAiConfig() {
  return {
    enabled: getSetting('ai_enabled', '0') === '1',
    provider: getSetting('ai_provider', 'gemini').trim() || 'gemini',
    baseUrl: getSetting('ai_base_url', DEFAULT_AI_BASE_URL).trim() || DEFAULT_AI_BASE_URL,
    apiKey: getSetting('ai_api_key', '').trim(),
    model: getSetting('ai_model', DEFAULT_AI_MODEL).trim() || DEFAULT_AI_MODEL,
  };
}

export function isAiReady(cfg = getAiConfig()) {
  if (!cfg.enabled) return false;
  if (!cfg.baseUrl) return false;
  // Local routers (e.g. FreeLLMAPI / Ollama on localhost/LAN) may not require a key
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.|10\.|100\.)/i.test(cfg.baseUrl);
  return Boolean(cfg.apiKey || isLocal);
}

export function extractJsonFromText(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('La IA no devolvió JSON válido.');
  }
  return JSON.parse(cleaned.slice(start, end + 1));
}

export async function callAiChat({ system, user, cfg = getAiConfig(), requireEnabled = true, maxTokens = 500 }) {
  if (requireEnabled && !cfg.enabled) {
    throw new Error('El Asistente IA está desactivado. Activalo en Ajustes -> Asistente IA.');
  }
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.|10\.|100\.)/i.test(cfg.baseUrl);
  if (!cfg.apiKey && !isLocal) {
    throw new Error('Falta la API Key de IA. Configurala en Ajustes -> Asistente IA.');
  }
  const endpoint = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: cfg.model || DEFAULT_AI_MODEL,
      temperature: 0.2,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
    signal: AbortSignal.timeout(25000),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const apiMsg = data?.error?.message || data?.message || '';
    if (res.status === 401 || res.status === 403) {
      throw new Error(`API Key rechazada (HTTP ${res.status}). Revisá tu clave en Ajustes -> Asistente IA.`);
    }
    if (res.status === 429) {
      throw new Error('Límite de cuota/velocidad alcanzado (HTTP 429). Esperá unos segundos o probá otro modelo.');
    }
    throw new Error(apiMsg ? `Error IA (HTTP ${res.status}): ${apiMsg}` : `Error IA HTTP ${res.status}`);
  }

  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error('Respuesta vacía del proveedor de IA.');
  return String(content).trim();
}

export async function testAiConnection(override = null) {
  const base = getAiConfig();
  const cfg = override
    ? {
        ...base,
        baseUrl: (override.ai_base_url || base.baseUrl || DEFAULT_AI_BASE_URL).trim(),
        apiKey: (override.ai_api_key || base.apiKey || '').trim(),
        model: (override.ai_model || base.model || DEFAULT_AI_MODEL).trim(),
      }
    : base;
  const reply = await callAiChat({
    cfg,
    requireEnabled: false,
    maxTokens: 32,
    system: 'Responde brevemente en español.',
    user: 'Responde solo: OK',
  });
  return { ok: true, model: cfg.model, reply: reply.slice(0, 60) };
}

export async function cleanGameNameWithAi(rawName, platformHint = '') {
  const text = await callAiChat({
    maxTokens: 200,
    system:
      'Eres un experto en videojuegos. Limpia nombres de carpetas, ISOs, repacks o ROMs y devuelve SOLO un JSON válido sin texto extra: {"title":"Título oficial","platform":"PC|Nintendo Switch|PS2|PS3|PS4|Xbox 360|PSP|Wii|GBA|...","release_year":2020,"genres":["Acción","Aventura"]}. Usa géneros en español de esta lista: Acción, Aventura, Deportes, Música, RPG, Carreras, Terror, Estrategia, Lucha, Plataformas, Simulación, Indie, +18.',
    user: `Nombre original: "${rawName}"\nPista de plataforma: "${platformHint || 'desconocida'}"`,
  });
  const parsed = extractJsonFromText(text);
  const title = String(parsed.title || '').trim();
  if (!title) throw new Error('La IA no pudo identificar el título.');
  const genres = Array.isArray(parsed.genres)
    ? normalizeGenresList(parsed.genres)
    : normalizeGenresList(String(parsed.genres || '').split(','));
  return {
    title,
    platform: String(parsed.platform || platformHint || 'PC').trim(),
    release_year: parsed.release_year ? Number(parsed.release_year) || null : null,
    genres,
  };
}

export async function generateSpanishSynopsisWithAi(title, currentDescription = '', platform = 'PC') {
  const text = await callAiChat({
    maxTokens: 320,
    system:
      'Eres un redactor de fichas de videojuegos en español. Devuelve SOLO un JSON válido sin texto extra: {"description":"Sinopsis breve en español de 2 a 3 frases claras y atractivas.","genres":["Acción","Aventura"],"release_year":2020}. Usa géneros en español de: Acción, Aventura, Deportes, Música, RPG, Carreras, Terror, Estrategia, Lucha, Plataformas, Simulación, Indie, +18.',
    user: currentDescription
      ? `Traduce y resume en español (2-3 frases) esta sinopsis del juego "${title}" (${platform}):\n${currentDescription.slice(0, 1200)}`
      : `Escribe una sinopsis breve en español (2-3 frases) para el videojuego "${title}" (${platform}).`,
  });
  const parsed = extractJsonFromText(text);
  const genres = Array.isArray(parsed.genres)
    ? normalizeGenresList(parsed.genres)
    : normalizeGenresList(String(parsed.genres || '').split(','));
  return {
    description: String(parsed.description || '').trim(),
    genres,
    release_year: parsed.release_year ? Number(parsed.release_year) || null : null,
  };
}

export async function suggestSavePathsWithAi(title, platform = 'PC') {
  const text = await callAiChat({
    maxTokens: 420,
    system:
      'Eres un experto en rutas de partidas guardadas (savegames) de videojuegos en Windows, Linux/Bazzite y Steam Proton/Wine. Devuelve SOLO un JSON válido sin texto extra: {"suggestions":[{"path":"%LOCALAPPDATA%/...","platform":"Windows / Proton","note":"Breve explicación"}]}. Usa variables estándar de Windows cuando aplique (%APPDATA%, %LOCALAPPDATA%, %DOCUMENTS%, %USERPROFILE%/Saved Games) porque GameFin las traduce automáticamente a prefijos Proton/Wine en Bazzite. Incluye máximo 4 rutas ordenadas de más a menos probable.',
    user: `Juego: "${title}"\nPlataforma: "${platform}"`,
  });
  const parsed = extractJsonFromText(text);
  const arr = Array.isArray(parsed.suggestions) ? parsed.suggestions : [];
  return arr
    .map((s) => ({
      path: String(s?.path || '').trim(),
      platform: String(s?.platform || 'Windows / Proton').trim(),
      note: String(s?.note || 'Sugerido por IA').trim(),
    }))
    .filter((s) => s.path)
    .slice(0, 5);
}
