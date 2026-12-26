// CineCalidad.am (www.cinecalidad.am), pedido del usuario 15-12. Es OTRO sitio llamado CineCalidad (no el de
// cinecalidad.js, que es cinecalidad.my con Filemoon). WordPress «dooplay» que RESPONDE al Worker (comprobado 15-12 con
// /v1/probetmp: 200 desde Cloudflare). Su video vive en Vimeos (vimeos.net/embed-<código>), el mismo servidor de
// videoapi.la/AllCalidad que la app YA sabe abrir («Vimeos guardado», hosters.js): integración SOLO-API, sirve con la
// app instalada (Android y LG, hs=1), igual que AllCalidad.
//   película: buscador /?s=<nombre> → tarjetas con nombre, año y la carátula de TMDB → la ficha /ver-pelicula/<slug>/
//   capítulo: /ver-el-episodio/tmdb-<id de TMDB>-s<t>-e<c>/ (numeración de TMDB: epmap.js), sin buscar
// Cada ficha trae «Audio latino» y sus servidores en data-option: Vimeos (el que se usa), Videoapp (videoapi.la, ya es
// fuente aparte) y Voe (la app no lo abre).
// REGLA 2: el Worker no puede probar el video de Vimeos (403 a Cloudflare): la verificación confirma que el sitio TIENE el
// título en latino con un Vimeos que no está «procesando» (como AllCalidad); si en la casa no se ve en ninguna fuente,
// /dead lo oculta. REGLA 6: el código de Vimeos queda guardado en el título (reportEmbeds): si el sitio cae, sigue.
// No aporta títulos nuevos al catálogo: su catálogo es el de videoapi.la (el mismo Videoapp), que ya es fuente.
// Consumo: por título, la 1.ª vez 1 búsqueda + 1 ficha (capítulo: 1 ficha) + 2 a Vimeos por código; todo guardado
// (kv ccam:*). 1 lectura de kv por play. Se apaga con «cinecalidadam» en FUENTES_APAGADAS.
import { tmdbInfo } from './gnula.js';
import { toTmdb } from './nasriplay.js';
import { hosterItem, reportEmbeds } from './hosters.js';
import { renumbered, tmdbParts } from './epmap.js';
import { vimeosReady } from './allcalidad.js';

export const CINECALIDADAM_ID = 'cinecalidad.am';
const NAME = 'CineCalidad.am';
const DAY = 86400000;
const KEEP = 3650 * DAY; // para siempre (REGLA 6)
const MISS = 2 * DAY; // «no está» (puede subirse después)
const PROCESSING = 3 * 3600000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

let lastError = null;
let lastOk = null;
const fail = (e) => { lastError = String(e?.message || e).slice(0, 160); };

const VIMEOS = /vimeos\.[a-z]+\/(?:embed-|e\/)([A-Za-z0-9]+)/i;
const NOT_LATINO = /castellano|espa[ñn]a|subt[ií]tul|\bvose\b|japon/i;
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/&#0?39;|&#8217;|&amp;/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();

async function page(c, path) {
  const r = await fetch(`${c.cfg.cinecalidadAmUrl}${path}`, {
    headers: { 'User-Agent': UA, Accept: 'text/html', 'Accept-Language': 'es-419,es;q=0.9' },
    signal: AbortSignal.timeout(7000),
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`CineCalidad.am HTTP ${r.status}`);
  return r.text();
}

/** Las tarjetas del buscador: { url, title, year, poster } (poster = nombre del archivo de TMDB sin extensión). */
export function parseCards(html) {
  const out = [];
  const re = /<article id="post-\d+" class="item (?:movies|tvshows)[^"]*"[^>]*>([\s\S]*?)<\/article>/g;
  for (let m; (m = re.exec(html || ''));) {
    const b = m[1]; // la clase dice «movies» también en las series: manda la dirección (26-12)
    const url = /href="(https?:\/\/[^"]*\/ver-(?:pelicula|serie)\/[^"]+)"/.exec(b)?.[1];
    if (!url) continue;
    const title = /<div class="in_title">([^<]+)<\/div>/.exec(b)?.[1] || /alt="([^"]+)"/.exec(b)?.[1] || '';
    const year = Number(/<p>((?:19|20)\d\d)<\/p>/.exec(b)?.[1]) || null;
    const poster = /image\.tmdb\.org\/t\/p\/\w+\/+([A-Za-z0-9_-]+)\.\w+/.exec(b)?.[1] || null;
    out.push({ kind: /\/ver-serie\//.test(url) ? 'tvshows' : 'movies', url, title, year, poster });
  }
  return out;
}

/** La tarjeta que es esta película: la misma carátula de TMDB, o el mismo nombre y año ±1. */
export function pickCard(cards, t, kind = 'movies') {
  const names = [t.name, t.original].map(norm).filter(Boolean);
  const imgs = new Set(t.images || []);
  const movies = cards.filter((x) => x.kind === kind);
  const same = movies.filter((x) => names.includes(norm(x.title)));
  return movies.find((x) => x.poster && imgs.has(x.poster))
    || same.find((x) => t.year && x.year && Math.abs(x.year - t.year) <= 1)
    // Sin año que comparar: en una serie solo si es la única con ese nombre (las hay con versiones de otro año)
    || (kind === 'movies' || same.length === 1 ? same.find((x) => !t.year || !x.year) : null)
    || null;
}

/** De la ficha, los códigos de Vimeos si el audio es latino (hasta 3). */
export function latinoCodes(html) {
  const pane = /<div class="pane_descripcion">([^<]*)<\/div>/.exec(html || '')?.[1] || '';
  if (!/latino/i.test(pane) || NOT_LATINO.test(pane)) return [];
  const out = [];
  for (const m of String(html).matchAll(/data-option="([^"]+)"/g)) {
    const code = VIMEOS.exec(m[1])?.[1];
    if (code && !out.includes(code)) out.push(code);
  }
  return out.slice(0, 3);
}

/** Los capítulos de la página de una serie: { 't:e': '<slug>' } (numeración de TMDB). */
export function episodeSlugs(html) {
  const out = {};
  for (const m of String(html || '').matchAll(/<div class="numerando">S(\d+)-E(\d+)<\/div>\s*<div class="episodiotitle">\s*<a href="[^"]*\/ver-el-episodio\/([^"\/]+)\/?"/g)) {
    out[`${Number(m[1])}:${Number(m[2])}`] ||= m[3];
  }
  return out;
}

// La ruta de un capítulo. 26-12: la dirección «tmdb-<id>-s1-e1» la tienen solo algunas series; las demás (Breaking Bad,
// Juego de tronos, Stranger Things…) usan nombres propios («juego-de-tronos-1x1») y salían como «no está». Ahora se busca
// la serie en el sitio y su página trae TODOS los capítulos con su dirección (guardada 1 día). Si no se encuentra, la de TMDB
async function episodePath(c, titleId, season, episode, tmdb) {
  const serie = await titlePath(c, 'series', titleId);
  if (!serie) return `/ver-el-episodio/tmdb-${tmdb}-s${season}-e${episode}/`;
  const eps = await c.cache.swr(`ccam:e1:${titleId}`, DAY, async () => episodeSlugs(await page(c, serie)), 30 * DAY);
  const slug = eps?.[`${season}:${episode}`];
  return slug ? `/ver-el-episodio/${slug}/` : null;
}

// La ficha de la película o serie en el sitio (slug), o null. Guardada para siempre; «no está» 2 días; una falla de red no se guarda
async function titlePath(c, type, id) {
  const k = `ccam:p1:${id}`;
  const saved = await c.cache.get(k).catch(() => null);
  if (saved && (saved.value?.path || Date.now() < saved.fresh)) return saved.value?.path || null;
  const t = await tmdbInfo(c, type, id);
  if (!t?.name) return null;
  let failed = false;
  let found = null;
  for (const q of [...new Set([t.name, t.original].filter(Boolean))].slice(0, 2)) {
    const html = await page(c, `/?s=${encodeURIComponent(q)}`).catch(() => { failed = true; return null; });
    const card = pickCard(parseCards(html), t, type === 'series' ? 'tvshows' : 'movies');
    if (card) { found = new URL(card.url).pathname; break; }
  }
  if (found || !failed) await c.cache.set(k, { path: found }, found ? KEEP : MISS, found ? KEEP : MISS).catch(() => {});
  return found;
}

// Los códigos de Vimeos latinos que YA se pueden ver. Guardado como en AllCalidad: listos → para siempre; «procesando»
// o Vimeos sin responder → 3 h; sin latino → 1 día; no está → 2 días; falla de red → no se guarda
async function codesOf(c, type, id) {
  let path;
  let key;
  let find = () => titlePath(c, 'movie', id);
  if (type === 'series') {
    const parts = await tmdbParts(c, type, id);
    if (!parts) return [];
    const tmdb = await toTmdb(c, 'series', parts[0]);
    if (!tmdb) return [];
    key = `ccam:c2:series:${parts.join(':')}`;
    find = () => episodePath(c, parts[0], Number(parts[1]), Number(parts[2]), tmdb);
  } else {
    key = `ccam:c1:movie:${id}`;
  }
  const saved = await c.cache.get(key).catch(() => null);
  if (saved && (saved.value?.codes?.length || Date.now() < saved.fresh)) return saved.value?.codes || [];
  const put = (v, ms) => c.cache.set(key, v, ms, ms).catch(() => {});
  path = await find();
  if (!path) { await put({ codes: [] }, MISS); return []; }
  const html = await page(c, path); // un error de red sube (no se guarda nada)
  if (html == null) { await put({ codes: [] }, MISS); return []; }
  const all = latinoCodes(html);
  if (!all.length) { await put({ codes: [] }, DAY); return []; }
  const state = await Promise.all(all.map((code) => vimeosReady(code)));
  const busy = all.filter((_, i) => state[i] === false);
  if (busy.length) await reportEmbeds(c, type, id, { dead: busy.map((code) => ({ h: 'vimeos', c: code })) }).catch(() => {});
  const codes = all.filter((_, i) => state[i] !== false);
  if (!codes.length) { await put({ codes: [], processing: true }, PROCESSING); return []; }
  await put({ codes }, state.some((s) => s === null) ? PROCESSING : KEEP);
  return codes;
}

// ---------- Play (streams.js). Solo la app que sabe abrir Vimeos (hs=1), como AllCalidad ----------
export async function cinecalidadAmCandidates(c, type, id, { priority, hs }) {
  if (!c.cfg.cinecalidadAmEnabled || !hs) return [];
  if (type === 'series' && id.split(':').length < 3) return [];
  // En un capítulo renumerado sus videos de Vimeos (los mismos de videoapi.la) son de otro capítulo (epmap.js)
  if (type === 'series' && (await renumbered(c, id))) return [];
  try {
    const codes = await codesOf(c, type, id);
    if (!codes.length) return [];
    lastOk = new Date().toISOString();
    c.ctx.waitUntil(reportEmbeds(c, type, id, { found: codes.map((code) => ({ h: 'vimeos', c: code })) }).catch(() => {}));
    return codes
      .map((code) => hosterItem('vimeos', code, priority, NAME))
      .filter(Boolean)
      .map((it) => ({ ...it, pool: { ...it.pool, id: CINECALIDADAM_ID }, accountId: CINECALIDADAM_ID, src: { ...it.src, id: CINECALIDADAM_ID } }));
  } catch (err) {
    fail(err);
    return [];
  }
}

// Preparación de la ficha (prep=1, sin hs): se resuelve de fondo, así al tocar Reproducir ya está guardado
export function cinecalidadAmWarm(c, type, id) {
  if (!c.cfg.cinecalidadAmEnabled) return;
  if (type === 'series' && id.split(':').length < 3) return;
  c.ctx.waitUntil(codesOf(c, type, id).catch(() => {}));
}

// ---------- Verificación (verify.js): 1 lo tiene en latino, 0 no, null no se supo ----------
export async function cinecalidadAmCheck(c, type, id, why = []) {
  if (!c.cfg.cinecalidadAmEnabled) return 0;
  try {
    return (await codesOf(c, type, type === 'series' ? `${id}:1:1` : id)).length ? 1 : 0;
  } catch (err) {
    why.push(`cinecalidadam: ${String(err?.message || err).slice(0, 60)}`);
    return null;
  }
}

// ---------- Diagnóstico (/v1/cinecalidadam?type=movie&id=tt…) ----------
export async function cinecalidadAmProbe(c, type, id) {
  const out = { type, id, enabled: Boolean(c.cfg.cinecalidadAmEnabled), url: c.cfg.cinecalidadAmUrl };
  try {
    if (type === 'series') {
      const parts = await tmdbParts(c, type, id);
      out.tmdbEpisode = parts;
      out.renumbered = await renumbered(c, id);
      if (parts) {
        out.tmdb = await toTmdb(c, 'series', parts[0]);
        out.serie = await titlePath(c, 'series', parts[0]).catch((e) => `ERR ${e?.message}`);
        out.path = await episodePath(c, parts[0], Number(parts[1]), Number(parts[2]), out.tmdb);
      }
    } else {
      out.tmdb = await tmdbInfo(c, 'movie', id).catch((e) => ({ error: String(e?.message || e) }));
      out.searches = [];
      for (const q of [...new Set([out.tmdb?.name, out.tmdb?.original].filter(Boolean))].slice(0, 2)) {
        const cards = parseCards(await page(c, `/?s=${encodeURIComponent(q)}`).catch(() => ''));
        const card = pickCard(cards, out.tmdb || {});
        out.searches.push({ q, cards: cards.slice(0, 6).map((x) => `${x.title} (${x.year}) ${x.poster || ''}`), picked: card?.url || null });
        if (card) { out.path = new URL(card.url).pathname; break; }
      }
    }
    if (out.path) {
      const html = await page(c, out.path).catch((e) => `ERR ${e?.message}`);
      out.status = html == null ? 404 : 200;
      out.audio = /<div class="pane_descripcion">([^<]*)<\/div>/.exec(html || '')?.[1] || null;
      out.options = [...String(html || '').matchAll(/data-option="([^"]+)"/g)].map((m) => m[1]).slice(0, 6);
      out.codes = latinoCodes(html);
      out.vimeos = Object.fromEntries(await Promise.all(out.codes.map(async (code) => [code, await vimeosReady(code)])));
    }
  } catch (err) {
    out.error = String(err?.message || err);
  }
  return out;
}

// ---------- /v1/status ----------
export function cinecalidadAmStatus(c) {
  const on = Boolean(c.cfg.cinecalidadAmEnabled);
  return {
    id: CINECALIDADAM_ID,
    name: 'CineCalidad.am (latino por Vimeos, películas y series; la saca la app)',
    available: on,
    accounts: [{
      account: 'CineCalidad.am (sin cuenta)',
      loaded: on,
      paused: false,
      pausedForSeconds: 0,
      available: on,
      lastError: on ? lastError : 'apagada (FUENTES_APAGADAS)',
      lastOk,
      host: c.cfg.cinecalidadAmUrl.replace(/^https?:\/\//, ''),
    }],
  };
}
