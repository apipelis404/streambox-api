// MovieDays (moviedays.lat), pedido del usuario 21-11: «implementa MovieDays». Buscador de reproductores por TMDB con
// API pública y clave personal (`md_live_…`, la del usuario: se guarda cifrada en D1 con POST /v1/moviedays, nunca en
// el código). Probado el 21-11 desde Cloudflare: su API, el reproductor «CineLink» (moviedays.top, del mismo grupo) y
// el MP4 (stream.11231data.com) le responden al Worker, y el MP4 sacado por el Worker se ve desde otra conexión (no va
// atado a la IP). Es la primera fuente gratis que la API puede comprobar sola: sus títulos entran al catálogo (REGLA 2).
//
// Flujo: /api/share.php?tmdb=…&type=pelicula|serie[&se&ep]&key=… → `embeds` (nombre, idioma, enlace) → los de CineLink
// (moviedays.top/<código>) → su página trae un `configId` → /get_video_config.php?id=… → MP4 directo (H.264, se ve en
// cualquier equipo). Solo LATINO. Vimeus (vimeos.net) no se usa: su video sale del mismo servidor que videoapi.la, que
// le responde 403 a Cloudflare (no se puede comprobar desde aquí).
//
// El MP4 lleva un pase que vence (medido el 21-11: ya no servía a los 40 min), así que nunca se guarda en saved_links
// (`noSave`) y el enlace sacado vale como mucho LINK_MS en memoria.
//
// Consumo: la lista de reproductores se guarda MD_LIST_MS por título/episodio (también «no lo tiene»): 1 subpetición a su
// API cada 12 h por título visto; cada play que llegue a MovieDays: 2 subpeticiones (página + config) y el MP4 se
// comprueba con 1 byte. En la verificación del catálogo se usa solo si ninguna otra fuente confirmó el título.
import { decrypt, encrypt } from './mifuente.js';
import { toTmdb } from './nasriplay.js';
import { lightCheck } from './health.js';
import { tmdbParts } from './epmap.js';

export const MOVIEDAYS_ID = 'moviedays';
const KEY_KV = 'moviedays:key';
const FOREVER = 9e15;
const DAY = 86400000;
const MD_LIST_MS = 12 * 3600000; // lista de reproductores por título
const LINK_MS = 8 * 60000; // un MP4 sacado se reusa como mucho 8 min (el pase vence)
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const POOL = { id: MOVIEDAYS_ID, name: 'MovieDays', available: true };
const SRC = { id: MOVIEDAYS_ID, available: true, limit() {}, recovered() {} };
const CINELINK = /^https:\/\/(?:www\.)?moviedays\.top\/[A-Za-z0-9_-]+$/;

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
  // y sin mostrar la clave ni los enlaces (26-12: sus errores no se veían en ninguna parte). 1 subpetición
  if (action === 'status') {
    const key = await apiKey(c);
    const out = { ok: true, saved: Boolean(key), lastError };
    if (!body.check || !key) return { status: 200, body: out };
    try {
      const r = await get(shareUrl(key, body.type === 'series' ? 'series' : 'movie', Number(body.tmdb) || 808, Number(body.season) || 1, Number(body.episode) || 1), { Accept: 'application/json' });
      const d = await r.json().catch(() => null);
      out.http = r.status;
      out.error = d?.error ? String(d.error).slice(0, 160) : null;
      out.embeds = (d?.embeds || []).slice(0, 20).map((e) => ({ lang: e.lang || null, name: e.name || null, quality: e.quality || null, host: /^https?:\/\/([^/]+)/.exec(e.embed_url || '')?.[1] || null }));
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

// ---------- Reproductores latinos de CineLink para un título/episodio (guardado 12 h) ----------
let restUntil = 0; // MovieDays avisó límite (429): descansa 15 min en esta instancia
async function embedsOf(c, type, tmdb, season, episode) {
  const key = await apiKey(c);
  if (!key) return [];
  if (Date.now() < restUntil) {
    const cached = await c.cache.get(`md:emb:${type}:${tmdb}${type === 'series' ? `:${season}:${episode}` : ''}`).catch(() => null);
    return cached?.value?.embeds || [];
  }
  const ck = `md:emb:${type}:${tmdb}${type === 'series' ? `:${season}:${episode}` : ''}`;
  const v = await c.cache.swr(ck, MD_LIST_MS, async () => {
    const r = await get(shareUrl(key, type, tmdb, season, episode), { Accept: 'application/json' }).catch((err) => { lastError = String(err?.message || err).slice(0, 160); throw err; });
    lastError = r.ok || r.status === 404 ? null : `MovieDays HTTP ${r.status}`;
    if (r.status === 429) { restUntil = Date.now() + 15 * 60000; throw new Error('MovieDays HTTP 429 (límite)'); }
    if (r.status === 401 || r.status === 403) throw new Error(`MovieDays HTTP ${r.status} (clave)`);
    if (r.status === 404) return { embeds: [] };
    if (!r.ok) throw new Error(`MovieDays HTTP ${r.status}`);
    const d = await r.json();
    const embeds = (d.embeds || [])
      .filter((e) => /latino/i.test(e.lang || '') && CINELINK.test(e.embed_url || ''))
      .slice(0, 4)
      .map((e) => ({ url: e.embed_url, name: e.name || 'CineLink', quality: e.quality || '' }));
    return { embeds };
  }, 2 * DAY);
  return v?.embeds || [];
}

// ---------- El MP4 de un reproductor de CineLink (página → configId → config) ----------
const links = new Map(); // enlace del reproductor → { at, file }
async function mp4Of(embedUrl) {
  const hit = links.get(embedUrl);
  if (hit && Date.now() - hit.at < LINK_MS) return hit.file;
  const page = await get(embedUrl);
  if (!page.ok) throw new Error(`CineLink HTTP ${page.status}`);
  const id = /const configId = "([0-9a-f]{16,64})"/.exec(await page.text())?.[1];
  if (!id) return null;
  const base = new URL(embedUrl).origin;
  const cfg = await get(`${base}/get_video_config.php?id=${id}&r=${Date.now()}`, { Referer: embedUrl, Accept: 'application/json' });
  if (!cfg.ok) throw new Error(`CineLink config HTTP ${cfg.status}`);
  const file = (await cfg.json().catch(() => null))?.sources?.find((s) => /^https:\/\//.test(s.file || ''))?.file || null;
  if (file) {
    links.set(embedUrl, { at: Date.now(), file });
    if (links.size > 300) links.delete(links.keys().next().value);
  }
  return file;
}

// ---------- Play (streams.js) ----------
export async function moviedaysCandidates(c, type, id, { priority }) {
  if (!c.cfg.moviedaysEnabled) return [];
  // 12-12: numeración de TMDB (epmap.js); sin equivalente seguro, no se ofrece (entregaría otro capítulo)
  const parts = await tmdbParts(c, type, id);
  if (!parts) return [];
  const [titleId, season, episode] = parts;
  const tmdb = await toTmdb(c, type, titleId).catch(() => null);
  if (!tmdb) return [];
  const embeds = await embedsOf(c, type, tmdb, season, episode).catch(() => []);
  const out = await Promise.all(embeds.slice(0, 2).map(async (e) => {
    const file = await mp4Of(e.url).catch(() => null);
    if (!file) return null;
    return {
      stream: { url: file, name: `MovieDays · ${e.name}`, title: e.quality },
      info: { quality: /4k|2160/i.test(e.quality) ? 2160 : /720/.test(e.quality) ? 720 : 1080, codec: 'H264', hdr: 'SDR', languages: ['es'] },
      accountId: MOVIEDAYS_ID,
      src: SRC,
      pool: POOL,
      priority,
      noSave: true, // el pase del MP4 vence: nunca a saved_links
    };
  }));
  return out.filter(Boolean);
}

// ---------- Play para la app 1.9.272+ (md=1): solo los reproductores; el MP4 lo saca el teléfono en la carrera ----------
// 22-11 (reportes de tiempos: el play esperaba hasta 1,5 s a que el Worker sacara el MP4 de MovieDays en cada pedido).
// La lista de reproductores está guardada 12 h (milisegundos); la página y su config (2 pedidos chicos, sin cuenta y el
// MP4 no va atado a la IP) las pide la app a la vez que las demás fuentes. 0 subpeticiones al reproductor por play
export async function moviedaysDevice(c, type, id, { priority }) {
  if (!c.cfg.moviedaysEnabled) return [];
  // 12-12: numeración de TMDB (epmap.js); sin equivalente seguro, no se ofrece (entregaría otro capítulo)
  const parts = await tmdbParts(c, type, id);
  if (!parts) return [];
  const [titleId, season, episode] = parts;
  const tmdb = await toTmdb(c, type, titleId).catch(() => null);
  if (!tmdb) return [];
  const embeds = await embedsOf(c, type, tmdb, season, episode).catch(() => []);
  if (!embeds.length) return [];
  const e = embeds[0];
  return [{
    stream: { url: e.url, name: `MovieDays · ${e.name}`, title: e.quality },
    info: { quality: /4k|2160/i.test(e.quality) ? 2160 : /720/.test(e.quality) ? 720 : 1080, codec: 'H264', hdr: 'SDR', languages: ['es'] },
    accountId: MOVIEDAYS_ID,
    src: SRC,
    pool: POOL,
    priority,
    noSave: true,
    mdExtract: { embeds: embeds.slice(0, 2).map((x) => x.url) },
    check: { ok: true, checkedAt: Date.now(), finalUrl: e.url, contentType: 'video/mp4' },
  }];
}

// ---------- Verificación del catálogo (verify.js): 1 = da video, 0 = no lo tiene, null = no se supo ----------
export async function moviedaysCheck(c, type, id) {
  if (!c.cfg.moviedaysEnabled || !(await apiKey(c))) return 0;
  const streamId = type === 'series' ? `${id}:1:1` : id;
  let list;
  try {
    list = await moviedaysCandidates(c, type, streamId, { priority: 0 });
  } catch {
    return null;
  }
  for (const s of list) {
    const check = await lightCheck(c, s.stream).catch(() => ({ ok: false, error: true }));
    if (check.ok) return 1;
    if (check.error) return null;
  }
  return 0;
}

// ---------- /v1/status ----------
export async function moviedaysStatus(c) {
  const on = Boolean(c.cfg.moviedaysEnabled);
  const key = on ? await apiKey(c) : null;
  return {
    id: MOVIEDAYS_ID,
    name: 'MovieDays (CineLink, MP4 latino; la API lo comprueba sola)',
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
