// MovieDays (moviedays.lat), pedido del usuario 21-11: «implementa MovieDays». Buscador de reproductores por TMDB con
// API pública y clave personal (`md_live_…`, la del usuario: se guarda cifrada en D1 con POST /v1/moviedays, nunca en
// el código). Probado el 21-11 desde Cloudflare: su API, el reproductor «CineLink» (moviedays.top, del mismo grupo) y
// el MP4 (stream.11231data.com) le responden al Worker, y el MP4 sacado por el Worker se ve desde otra conexión (no va
// atado a la IP). Es la primera fuente gratis que la API puede comprobar sola: sus títulos entran al catálogo (REGLA 2).
//
// 26-12 (revisando todas las fuentes: MovieDays no salía en NINGÚN título): su reproductor propio (CineLink,
// moviedays.top y ahora 11231data.com) pasó a exigir una clave de aplicación y una prueba de que no se bloquean sus
// anuncios. Eso es una protección y NO se esquiva: ya no se usa. Lo que sirve: la misma lista de su API trae el video en
// Vimeos (vimeos.net/embed-<código>, latino), el servidor que las apps ya abren (hs=1), y por número de TMDB (sin
// adivinar por nombre). Como AllCalidad: el Worker no puede probar el m3u8; mira que no esté «procesando» (vimeosReady) y,
// si en la casa no se ve en ninguna fuente, /dead lo oculta (REGLA 2). Los códigos quedan guardados (REGLA 6).
//
// Consumo: 1 subpetición a su API por título/capítulo cada 12 h (también «no lo tiene») + 2 a Vimeos por código; 0 por
// play con la lista guardada. En la verificación, solo si ninguna otra fuente confirmó el título.
import { decrypt, encrypt } from './mifuente.js';
import { toTmdb } from './nasriplay.js';
import { renumbered, tmdbParts } from './epmap.js';
import { vimeosReady } from './allcalidad.js';
import { hosterItem, reportEmbeds } from './hosters.js';

export const MOVIEDAYS_ID = 'moviedays';
const KEY_KV = 'moviedays:key';
const FOREVER = 9e15;
const DAY = 86400000;
const MD_LIST_MS = 12 * 3600000; // lista de reproductores por título
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const VIMEOS = /vimeos\.[a-z]+\/(?:embed-|e\/)([A-Za-z0-9]+)/i;

// ---------- Clave (cifrada en D1, como la cuenta de Nuve+) ----------
let keyMemo = { at: 0, key: null };
async function apiKey(c) {
  if (Date.now() - keyMemo.at < 5 * 60000) return keyMemo.key;
  const row = await c.db.prepare('SELECT value FROM kv WHERE key = ?').bind(KEY_KV).first().catch(() => null);
  const key = row ? await decrypt(c, JSON.parse(row.value)).catch(() => null) : null;
  keyMemo = { at: Date.now(), key };
  return key;
}

// POST /v1/moviedays { action: "set", key } | { action: "remove" } | { action: "status" }. Nunca devuelve la clave
export async function moviedaysAdmin(c, body) {
  const action = body?.action;
  if (action === 'set') {
    const key = String(body.key || '').trim();
    if (!/^md_live_[0-9a-f]{16,64}$/i.test(key)) return { status: 400, body: { ok: false, error: 'No parece una clave de MovieDays (md_live_…)' } };
    await c.db
      .prepare('INSERT OR REPLACE INTO kv (key, value, fresh, expires) VALUES (?, ?, ?, ?)')
      .bind(KEY_KV, JSON.stringify(await encrypt(c, key)), FOREVER, FOREVER)
      .run();
    keyMemo = { at: 0, key: null };
    return { status: 200, body: { ok: true, saved: true } };
  }
  if (action === 'remove') {
    await c.db.prepare('DELETE FROM kv WHERE key = ?').bind(KEY_KV).run();
    keyMemo = { at: 0, key: null };
    return { status: 200, body: { ok: true, saved: false } };
  }
  // { action: "status", check: true, type, tmdb[, season, episode] }: qué responde su API para ese título, sin guardar nada
  // y sin mostrar la clave (26-12: sus errores no se veían en ninguna parte). 1 subpetición
  if (action === 'status') {
    const key = await apiKey(c);
    const out = { ok: true, saved: Boolean(key), lastError };
    if (!body.check || !key) return { status: 200, body: out };
    try {
      const r = await get(shareUrl(key, body.type === 'series' ? 'series' : 'movie', Number(body.tmdb) || 808, Number(body.season) || 1, Number(body.episode) || 1), { Accept: 'application/json' });
      const d = await r.json().catch(() => null);
      out.http = r.status;
      out.error = d?.error ? String(d.error).slice(0, 160) : null;
      out.embeds = (d?.embeds || []).slice(0, 20).map((e) => ({ lang: e.lang || null, name: e.name || null, quality: e.quality || null, url: String(e.embed_url || '').split(key).join('(clave)').slice(0, 200) }));
    } catch (err) {
      out.error = String(err?.message || err).slice(0, 160);
    }
    return { status: 200, body: out };
  }
  return { status: 400, body: { ok: false, error: 'acción desconocida' } };
}

let lastError = null; // la última falla de su API (se ve en /v1/status)
const shareUrl = (key, type, tmdb, season, episode) => {
  const q = new URLSearchParams({ tmdb: String(tmdb), type: type === 'series' ? 'serie' : 'pelicula' });
  if (type === 'series') q.set('se', String(season)), q.set('ep', String(episode));
  q.set('key', key);
  return `https://moviedays.lat/api/share.php?${q}`;
};

async function get(url, headers = {}, ms = 6000) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(ms) });
  return r;
}

// ---------- Códigos de Vimeos latinos de un título/episodio (guardado 12 h) ----------
let restUntil = 0; // MovieDays avisó límite (429): descansa 15 min en esta instancia
async function codesOf(c, type, id) {
  // Numeración de TMDB (epmap.js); en un capítulo renumerado sus videos de Vimeos son de otro capítulo: no se ofrece
  const parts = await tmdbParts(c, type, id);
  if (!parts || (type === 'series' && (await renumbered(c, id)))) return [];
  const [titleId, season, episode] = parts;
  const [tmdb, key] = await Promise.all([toTmdb(c, type, titleId), apiKey(c)]);
  if (!tmdb || !key) return [];
  const ck = `md:vm:${type}:${tmdb}${type === 'series' ? `:${season}:${episode}` : ''}`;
  if (Date.now() < restUntil) return (await c.cache.get(ck).catch(() => null))?.value?.codes || [];
  const v = await c.cache.swr(ck, MD_LIST_MS, async () => {
    const r = await get(shareUrl(key, type, tmdb, season, episode), { Accept: 'application/json' }).catch((err) => { lastError = String(err?.message || err).slice(0, 160); throw err; });
    lastError = r.ok || r.status === 404 ? null : `MovieDays HTTP ${r.status}`;
    if (r.status === 429) { restUntil = Date.now() + 15 * 60000; throw new Error('MovieDays HTTP 429 (límite)'); }
    if (r.status === 401 || r.status === 403) throw new Error(`MovieDays HTTP ${r.status} (clave)`);
    if (r.status === 404) return { codes: [] };
    if (!r.ok) throw new Error(`MovieDays HTTP ${r.status}`);
    const all = [...new Set(((await r.json()).embeds || []).filter((e) => /latino/i.test(e.lang || ''))
      .map((e) => VIMEOS.exec(e.embed_url || '')?.[1]).filter(Boolean))].slice(0, 2);
    const state = await Promise.all(all.map((code) => vimeosReady(code)));
    return { codes: all.filter((_, i) => state[i] !== false) }; // false = «procesando»
  }, 2 * DAY);
  return v?.codes || [];
}

// ---------- Play (streams.js). Solo las apps que saben abrir Vimeos (hs=1), como AllCalidad ----------
export async function moviedaysCandidates(c, type, id, { priority, hs }) {
  if (!c.cfg.moviedaysEnabled || !hs) return [];
  if (type === 'series' && id.split(':').length < 3) return [];
  const codes = await codesOf(c, type, id).catch(() => []);
  if (!codes.length) return [];
  c.ctx.waitUntil(reportEmbeds(c, type, id, { found: codes.map((code) => ({ h: 'vimeos', c: code })) }).catch(() => {}));
  return codes.map((code) => hosterItem('vimeos', code, priority, 'MovieDays')).filter(Boolean)
    .map((it) => ({ ...it, pool: { ...it.pool, id: MOVIEDAYS_ID }, accountId: MOVIEDAYS_ID, src: { ...it.src, id: MOVIEDAYS_ID } }));
}

// ---------- Verificación del catálogo (verify.js): 1 = lo tiene en latino, 0 = no, null = no se supo ----------
export async function moviedaysCheck(c, type, id) {
  if (!c.cfg.moviedaysEnabled || !(await apiKey(c))) return 0;
  try {
    return (await codesOf(c, type, type === 'series' ? `${id}:1:1` : id)).length ? 1 : 0;
  } catch {
    return null;
  }
}

// ---------- /v1/status ----------
export async function moviedaysStatus(c) {
  const on = Boolean(c.cfg.moviedaysEnabled);
  const key = on ? await apiKey(c) : null;
  return {
    id: MOVIEDAYS_ID,
    name: 'MovieDays (buscador por TMDB: latino Full HD por Vimeos; lo saca la app)',
    available: on && Boolean(key),
    accounts: [{
      account: 'MovieDays (clave del usuario)',
      loaded: Boolean(key),
      paused: false,
      pausedForSeconds: 0,
      available: on && Boolean(key),
      lastError: !on ? 'apagada (MOVIEDAYS_ENABLED)' : key ? lastError : 'sin clave (POST /v1/moviedays)',
    }],
  };
}
