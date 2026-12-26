// NasriPlay (nsrplay.space): API de "embeds" multi-fuente por TMDB ID. No es addon Stremio.
// Con la API Key su endpoint /api/v1/embed/sources devuelve servidores con el idioma y, los de vimeos, un
// enlace m3u8 directo (directUrl). Solo se usan los latinos; los enlaces de vimeos son libres (i=0.0) y
// reproducen directo (sin extensión ni cabeceras). Llevan token que vence (12 h): NUNCA se guardan (REGLA 12b).
//
// El servidor (Cloudflare) NO alcanza la API de nsrplay (está detrás de Cloudflare y rechaza a otro Cloudflare):
// por eso la resolución la hace el DISPOSITIVO (app y web, como videoapi.la). El Worker solo resuelve el TMDB y
// entrega los datos + la clave en la respuesta del play (campo `nasriplay`); la app/web piden las fuentes a
// nsrplay desde el equipo del usuario, eligen el enlace latino y lo reproducen. La clave tiene límite de 20
// peticiones/min, así que solo se usa al reproducir (1 por play).

import { tmdbGet } from './catalog.js';
import { tmdbParts } from './epmap.js';

export const NASRIPLAY_ID = 'nasriplay';
const DAY = 86400000;
const API = 'https://nsrplay.space';

// ---------- Resolver IMDb -> TMDB ----------
// Los ids propios de videoapi (va-movie-123 / va-tv-123) ya traen el tmdb. Los IMDb (tt...) se convierten con
// TMDB /find (cacheado 30 días: una vez por título). nsrplay busca por TMDB, no por IMDb.
export async function toTmdb(c, type, titleId) {
  const va = /^va-(?:movie|tv)-(\d+)$/.exec(titleId);
  if (va) return va[1];
  if (!/^tt\d+$/.test(titleId) || !c.cfg.tmdbKey) return null;
  // 13-12: si videoapi.js ya guardó el mismo mapeo (`tmdb:<tipo>:<id>`, la verificación lo arma antes), se usa ese y no
  // se escribe otra copia en D1
  const same = (await c.cache.get(`tmdb:${type}:${titleId}`).catch(() => null))?.value;
  if (same) return String(typeof same === 'object' ? same.tmdb : same);
  return c.cache.swr(`nasriplay:tmdb:${type}:${titleId}`, 30 * DAY, async () => {
    const field = type === 'series' ? 'tv_results' : 'movie_results';
    const d = await tmdbGet(c, `/find/${titleId}`, { external_source: 'imdb_id' });
    if (!d) throw new Error('TMDB no respondió'); // no se guarda como «no está» (26-12)
    return d[field]?.[0]?.id ? String(d[field][0].id) : null;
  }, 60 * DAY);
}

// ---------- Play (streams.js) ----------
// Candidato de reproducción que el dispositivo resuelve. Va después de las fuentes configuradas y nunca le gana a
// otra (last): solo se usa cuando las demás fallan. El cliente llama a nsrplay con estos datos (NasriPlay.kt en
// Android, app.js en la web), saca el enlace latino directo y lo reproduce; si no lo tiene, pide la siguiente.
export async function nasriplayCandidate(c, type, id, { priority }) {
  if (!c.cfg.nasriplayEnabled || !c.cfg.nasriplayKey) return [];
  // 12-12: numeración de TMDB (epmap.js); sin equivalente seguro, no se ofrece (entregaría otro capítulo)
  const parts = await tmdbParts(c, type, id);
  if (!parts) return [];
  const [titleId, season, episode] = parts;
  const tmdb = await toTmdb(c, type, titleId).catch(() => null);
  if (!tmdb) return [];
  const extract = {
    api: API,
    key: c.cfg.nasriplayKey,
    type,
    tmdb,
    ...(type === 'series' ? { season: Number(season), episode: Number(episode) } : {}),
  };
  return [{
    stream: { url: `${API}/`, name: 'NasriPlay HLS (en el dispositivo)' },
    info: { quality: 0, codec: null, hdr: 'SDR', languages: ['es'] },
    accountId: NASRIPLAY_ID,
    src: { id: NASRIPLAY_ID, available: true, limit() {}, recovered() {} },
    pool: { id: NASRIPLAY_ID, name: 'NasriPlay', available: true },
    priority,
    last: true,
    npExtract: extract,
    check: { ok: true, checkedAt: Date.now(), finalUrl: `${API}/`, contentType: 'application/vnd.apple.mpegurl' },
  }];
}

// ---------- /v1/status ----------
export function nasriplayStatus(c) {
  const on = Boolean(c.cfg.nasriplayEnabled && c.cfg.nasriplayKey);
  return {
    id: NASRIPLAY_ID,
    name: 'NasriPlay (solo latino, en el dispositivo)',
    available: on,
    accounts: [{
      account: 'NasriPlay (API key)',
      loaded: Boolean(c.cfg.nasriplayKey),
      paused: false,
      pausedForSeconds: 0,
      available: on,
      lastError: !c.cfg.nasriplayEnabled ? 'apagada (NASRIPLAY_ENABLED)' : !c.cfg.nasriplayKey ? 'sin API key (SOURCE_KEYS: nasriplay=...)' : null,
    }],
  };
}
