// videoapi.la: fuente de video gratuita con embed (no es un addon Stremio). Usa ids de TMDB.
//   - Catálogo y búsqueda en vivo (su API pública), con ids de IMDb cuando existen (o "va-<tipo>-<tmdb>").
//   - Play: la dirección de su reproductor de Vimeos (vimeos.net/embed-<código>.html). Desde el 06-12 el m3u8 ya no
//     está en el HTML: Vimeos cambió su página y ahora pide un POST con un token de desafío y la cabecera Origin, y el
//     enlace que sale queda atado a la IP que lo saca. Por eso lo saca el navegador del usuario: la extensión de la web
//     (extension/) o la app (Videoapi.kt). Su CDN responde 403 a Cloudflare: el Worker no verifica el video.
// Nunca gasta reproducciones de ninguna cuenta.

import { addTitles, latinTrailer, tmdbGet, tmdbTry } from './catalog.js';
import { tmdbEpisode } from './epmap.js';
import { trust } from './verify.js';

// 22-11 (el usuario: «Eres mi sangre no reproduce, ¿entonces por qué aparece?»): videoapi.la se cayó (su servidor de
// reproductores, videoapp.zip, no contestaba y su catálogo daba 502) y sus filas se seguían mostrando desde lo guardado,
// porque por la excepción de la REGLA 2 no se verifican título por título. Ahora el cron revisa en cada vuelta si su
// servidor contesta (1 subpetición chica); con 2 vueltas seguidas sin contestar queda «caída»: sus filas y resultados de
// búsqueda no se muestran y el play no la ofrece, hasta la primera vuelta en que vuelva a contestar.
// Consumo: 1 subpetición por vuelta del cron; 1 escritura solo cuando cambia el estado (o suma una falla);
// las peticiones leen el estado de memoria (1 lectura de kv por instancia cada 60 s).
const HEALTH_KEY = 'videoapi:health';
const HEALTH_FAILS = 2;
let healthMemo = { at: 0, down: false };

export async function videoapiDown(c) {
  if (!c.cfg.videoapiEnabled) return false;
  const now = Date.now();
  if (now - healthMemo.at < 60_000) return healthMemo.down;
  const h = await c.cache.get(HEALTH_KEY).catch(() => null);
  healthMemo = { at: now, down: Boolean(h?.down) };
  return healthMemo.down;
}

export async function videoapiHealthStep(c) {
  if (!c.cfg.videoapiEnabled) return { skipped: 'apagada' };
  let up = false;
  let why = '';
  try {
    const res = await fetch(`${EMBED_BASE}/`, { headers: { 'User-Agent': UA, Referer: EMBED_REFERER }, signal: AbortSignal.timeout(6000) });
    up = res.status < 500; // cualquier respuesta de su servidor (también 404) = contesta; 5xx/52x = caído
    why = String(res.status);
    res.body?.cancel?.();
  } catch (err) {
    why = err.name === 'TimeoutError' ? 'sin respuesta en 6 s' : err.message;
  }
  const prev = (await c.cache.get(HEALTH_KEY).catch(() => null)) || { down: false, fails: 0 };
  const next = up ? { down: false, fails: 0 } : { down: prev.down || prev.fails + 1 >= HEALTH_FAILS, fails: prev.fails + 1, why, since: prev.since || Date.now() };
  if (next.down !== prev.down || next.fails !== prev.fails) {
    await c.cache.set(HEALTH_KEY, next, 3650 * 86400000).catch(() => {});
    healthMemo = { at: Date.now(), down: next.down };
  }
  return { up, why, down: next.down, fails: next.fails, changed: next.down !== prev.down };
}

export function videoapiStatus(c) {
  return {
    id: 'videoapi.la',
    name: 'videoapi.la',
    down: healthMemo.down,
    available: c.cfg.videoapiEnabled && !healthMemo.down,
    accounts: [{ account: 'videoapi.la (embed gratuito)', loaded: true, paused: false, pausedForSeconds: 0, available: c.cfg.videoapiEnabled }],
  };
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36';
const EMBED_BASE = 'https://videoapp.zip';
const EMBED_REFERER = 'https://videoapi.la/';

// IMDb → TMDB id (cacheado en kv, 30 días: el mapeo no cambia). Devuelve { tmdb, kind }: kind es la ruta del
// embed ("movie", "tv" o "anime": el anime no funciona por /e/tv/). El catálogo en vivo (fetchKind) lo deja
// guardado para el anime, así la verificación y el play usan su ruta.
const TMDB_MAP_MS = 30 * 86400000;
const mapKey = (type, imdbId) => `tmdb:${type}:${imdbId}`;
const asMap = (type, v) => (v == null ? null : typeof v === 'object' ? v : { tmdb: v, kind: type === 'movie' ? 'movie' : 'tv' });

// Títulos de videoapi.la sin id de IMDb (WWE, novelas, mucho anime): id propio "va-<tipo>-<tmdb>"
// (ej. va-wwe-1005578). Con él se arman la ficha (TMDB + episodios de videoapi.la) y el play, sin IMDb.
const VA_ID = /^va-(movie|tv|anime|novel|wwe)-(\d+)$/;
export const isVideoapiId = (id) => VA_ID.test(String(id).split(':')[0]);
const vaId = (kind, tmdb) => `va-${kind}-${tmdb}`;

async function imdbToTmdb(c, type, imdbId) {
  const va = VA_ID.exec(imdbId);
  if (va) return { tmdb: Number(va[2]), kind: va[1] };
  if (!/^tt\d+$/.test(imdbId)) return null;
  const key = mapKey(type, imdbId);
  const cached = await c.cache.get(key);
  if (cached) return asMap(type, cached.value);
  if (!c.cfg.tmdbKey) return null;
  const field = type === 'movie' ? 'movie_results' : 'tv_results';
  const data = await tmdbGet(c, `/find/${imdbId}`, { external_source: 'imdb_id' });
  const tmdbId = data?.[field]?.[0]?.id || null;
  await c.cache.set(key, tmdbId, tmdbId ? TMDB_MAP_MS : 3600000).catch(() => {});
  return asMap(type, tmdbId);
}

// ¿videoapi.la tiene este título? Su página de embed trae el reproductor (1 subpetición). Resultado
// cacheado 7 días (sí) o 1 día (no).
export async function videoapiHas(c, type, id) {
  if (!c.cfg.videoapiEnabled) return false;
  const parts = id.split(':');
  const imdbId = parts[0];
  const streamId = type === 'series' ? `${imdbId}:1:1` : imdbId;

  const cacheKey = `videoapi-ok:${type}:${imdbId}`;
  const cached = await c.cache.get(cacheKey);
  if (cached) return cached.value;

  const result = await videoapiEmbed(c, type, streamId).catch(() => null);
  if (!result) {
    await c.cache.set(cacheKey, false, 86400000).catch(() => {});
    return false;
  }
  await c.cache.set(cacheKey, true, 7 * 86400000).catch(() => {});
  return true;
}

// ---------- Catálogo y búsqueda, en vivo (como Stremio) ----------
// videoapi.la publica su catálogo (/api/v1/public/catalog: 24 por página, lo más nuevo primero, con buscador)
// con ids de TMDB. Se le pide cada página al abrirla (caché de CATALOG_TTL) y cada búsqueda en el momento; los
// títulos se pasan a IMDb (1 consulta a TMDB por título, en paralelo) para usar las fichas de siempre. No se
// copia nada a D1: lo que se muestra se verifica al momento (REGLA 2, index.js / live.js) y solo entonces
// entra al catálogo.
const CATALOG_URL = 'https://videoapi.la/api/v1/public/catalog';
// Tipos de videoapi -> tipo de la API (novelas y WWE: pocos y sin ficha en Cinemeta; se dejan fuera)
const KINDS = {
  movie: { type: 'movie', title: 'Películas' },
  tv: { type: 'series', title: 'Series' },
  anime: { type: 'series', title: 'Anime' },
  novel: { type: 'series', title: 'Novelas' },
  wwe: { type: 'movie', title: 'WWE' },
};
const poster = (url) => url?.replace(/\/t\/p\/w\d+\//, '/t/p/w342/') || null;

export const isVideoapiCatalog = (id) => id.startsWith('videoapi~');

export function videoapiCatalogs(c) {
  if (!c.cfg.videoapiEnabled || !c.cfg.tmdbKey) return [];
  return Object.entries(KINDS).map(([kind, k]) => ({ id: `videoapi~${kind}`, type: k.type, title: `${k.title} (videoapi.la)` }));
}

// 26-12 («revisa videoapi.la»): 1 de cada 5 títulos de la muestra («Megalodón», «Aliados»…) salía con el id propio
// (va-movie-…) aunque TMDB sí tiene su IMDb: al pedir 24 a la vez una parte fallaba en silencio (tmdbTry, catalog.js). Así
// salía duplicado y solo con videoapi.la, sin las demás fuentes. Ahora el IMDb de cada número de TMDB se recuerda para
// siempre (sin IMDb, 30 días) y solo se pregunta por los que faltan; una falla no se guarda.
// Consumo: 1 consulta a D1 por página + 1 escritura de una vez por los nuevos (cada título, una vez en la vida); a cambio,
// casi todas las búsquedas dejan de pedirle 24 fichas por página a TMDB
const idKey = (type, tmdb) => `vaimdb:${type === 'movie' ? 'movie' : 'tv'}:${tmdb}`;
async function imdbOfMany(c, type, kind, tmdbs, drop = true) {
  const out = new Map();
  const uniq = [...new Set(tmdbs.map(String))];
  if (!uniq.length) return out;
  const saved = await c.cache.getMany(uniq.map((t) => idKey(type, t))).catch(() => new Map());
  const save = [];
  await Promise.all(uniq.map(async (t) => {
    const hit = saved.get(idKey(type, t));
    if (hit) return out.set(t, hit.value);
    const r = await tmdbTry(c, `/${type === 'movie' ? 'movie' : 'tv'}/${t}/external_ids`, {});
    if (!r.ok && r.status !== 404) return; // no se supo
    const imdb = /^tt\d+$/.test(r.data?.imdb_id || '') ? r.data.imdb_id : '';
    const v = { imdb, ...(r.status === 404 ? { gone: 1 } : {}) };
    out.set(t, { ...v, fresh: true });
    save.push([idKey(type, t), JSON.stringify(v), imdb ? 3650 : 30]);
  }));
  if (save.length) {
    const now = Date.now();
    await c.db.prepare(`INSERT OR REPLACE INTO kv (key, value, fresh, expires) VALUES ${save.map(() => '(?, ?, ?, ?)').join(',')}`)
      .bind(...save.flatMap(([k, v, d]) => [k, v, now + d * 86400000, now + d * 86400000])).run().catch(() => {});
    // El duplicado con id propio que quedó en el catálogo se va (lo del usuario —Mi fuente, sus cambios— se respeta)
    const dup = [...out].filter(([, v]) => v.fresh && v.imdb).map(([t]) => vaId(kind, t));
    if (drop && dup.length) await dropOwnIds(c, type, dup).catch(() => {});
  }
  return out;
}
async function dropOwnIds(c, type, ids) {
  const marks = ids.map(() => '?').join(',');
  const { results } = await c.db.prepare(`SELECT id FROM titles WHERE type = ? AND id IN (${marks})`).bind(type, ...ids).all();
  const have = (results || []).map((x) => x.id);
  if (!have.length) return 0;
  const m2 = have.map(() => '?').join(',');
  const [mine, edits] = await c.db.batch([
    c.db.prepare('SELECT DISTINCT title_key FROM my_videos'),
    c.db.prepare(`SELECT id FROM title_edits WHERE id IN (${m2})`).bind(...have),
  ]);
  const keep = new Set([...(edits.results || []).map((x) => x.id), ...(mine.results || []).map((x) => /va-[a-z]+-\d+/.exec(x.title_key)?.[0]).filter(Boolean)]);
  const del = have.filter((id) => !keep.has(id));
  if (del.length) await c.db.prepare(`DELETE FROM titles WHERE type = ? AND id IN (${del.map(() => '?').join(',')})`).bind(type, ...del).run();
  return del.length;
}

// Cron: los títulos con id propio que ya estaban en el catálogo, de a 10 por vuelta hasta revisarlos todos UNA vez
const FIX_KEY = 'vaimdb:fix1';
export async function videoapiFixDue(c) {
  if (!c.cfg.videoapiEnabled || !c.cfg.tmdbKey) return false;
  return !(await c.cache.get(FIX_KEY).catch(() => null))?.value?.done;
}
async function fixOwnIds(c) {
  const st = (await c.cache.get(FIX_KEY).catch(() => null))?.value || { type: 'movie', at: 'va-', seen: 0, dropped: 0 };
  if (st.done) return st;
  const { results } = await c.db.prepare("SELECT id, title, year, poster FROM titles WHERE type = ? AND id > ? AND id < 'va.' ORDER BY id LIMIT 10").bind(st.type, st.at).all();
  const byKind = {};
  for (const x of results || []) { const m = VA_ID.exec(x.id); if (m) (byKind[m[1]] ||= []).push({ ...x, tmdb: m[2] }); }
  for (const [kind, list] of Object.entries(byKind)) {
    const ids = await imdbOfMany(c, st.type, kind, list.map((x) => x.tmdb), false);
    const known = list.filter((x) => ids.get(x.tmdb)?.imdb);
    // Primero entra el de verdad (de confianza, como todo videoapi.la) y después se va el duplicado
    if (known.length) {
      const real = known.map((x) => ({ type: st.type, id: ids.get(x.tmdb).imdb, title: x.title, year: x.year, poster: x.poster }));
      await addTitles(c, real);
      await trust(c, real);
      if (kind !== 'movie' && kind !== 'tv') for (const x of known) await c.cache.set(mapKey(st.type, ids.get(x.tmdb).imdb), { tmdb: Number(x.tmdb), kind }, TMDB_MAP_MS).catch(() => {});
      st.dropped += await dropOwnIds(c, st.type, known.map((x) => x.id));
    }
  }
  st.seen += results?.length || 0;
  if (results?.length === 10) st.at = results[9].id;
  else if (st.type === 'movie') { st.type = 'series'; st.at = 'va-'; }
  else st.done = true;
  await c.cache.set(FIX_KEY, st, 3650 * 86400000);
  return st;
}

// Una página de videoapi.la con ids de IMDb. limit: cuántos se pasan a IMDb (en la búsqueda, pocos)
async function fetchKind(c, kind, { page = 1, search = '', limit = 24, timeoutMs = 8000 } = {}) {
  const url = `${CATALOG_URL}?type=${kind}&page=${page}&order=recent${search ? `&search=${encodeURIComponent(search)}` : ''}`;
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`videoapi.la HTTP ${res.status}`);
  const data = await res.json();
  const { type } = KINDS[kind];
  const list = (data.items || []).filter((i) => i.tmdb && i.title).slice(0, limit);
  const ids = await imdbOfMany(c, type, kind, list.map((i) => i.tmdb));
  const items = await Promise.all(
    list.map(async (i) => {
      const got = ids.get(String(i.tmdb));
      // Con IMDb se junta con las demás fuentes; sin IMDb, id propio (ficha desde TMDB y videoapi.la)
      if (!got?.imdb) {
        const item = { type, id: vaId(kind, i.tmdb), title: i.title, year: i.year || null, poster: poster(i.poster_url) };
        // 10-12 (el usuario: «Avengers Endgame: Encore» daba «No encontré la ficha»): TMDB borró algunos títulos que
        // videoapi.la sigue ofreciendo (404): no hay de dónde armar la ficha. Se guarda lo que trae videoapi.la (nombre,
        // año, póster) para armarla. Solo esos títulos (raros): 1 lectura y 0–1 escritura
        if (got?.gone) await rememberBasic(c, item).catch(() => {});
        return item;
      }
      // Anime, novelas y WWE no van por /e/movie/ ni /e/tv/: su ruta queda guardada para el play
      if (got.fresh && kind !== 'movie' && kind !== 'tv') await c.cache.set(mapKey(type, got.imdb), { tmdb: i.tmdb, kind }, TMDB_MAP_MS).catch(() => {});
      return { type, id: got.imdb, title: i.title, year: i.year || null, poster: poster(i.poster_url) };
    }),
  );
  return { items, hasMore: Boolean(data.pagination?.has_next), pages: Number(data.pagination?.total_pages) || 1 };
}

// Pedir una página o buscar cuesta hasta 25 subpeticiones (videoapi + TMDB): se hace en una llamada del Worker
// a sí mismo (SELF, gratis, con su propio cupo de 50), así el inicio (3 filas) o una búsqueda no se acercan al
// tope. Sin el binding, aquí mismo.
async function viaSelf(c, body, local) {
  const self = c.env.SELF;
  const secret = c.env.INTERNAL_KEY;
  if (!self || !secret) return local();
  const res = await self.fetch('https://self/v1/internal/videoapi', {
    method: 'POST',
    headers: { 'x-internal-key': secret, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// La llamada interna (index.js): hace el trabajo con el cupo de esta invocación
export async function videoapiInternal(c, body) {
  if (body.op === 'page') return fetchKind(c, body.kind, { page: body.page, search: body.search || '' });
  if (body.op === 'fix') return fixOwnIds(c);
  if (body.op === 'search') return searchKinds(c, body.text, body.types, body);
  throw new Error('op desconocida');
}

// Página del catálogo (filas e inicio). En caché: la 1.ª vez, 1 llamada interna; después, nada
export async function videoapiCatalogPage(c, catalogId, page = 1) {
  const kind = catalogId.slice('videoapi~'.length);
  if (!KINDS[kind] || !c.cfg.videoapiEnabled || !c.cfg.tmdbKey) return null;
  page = Math.max(1, page);
  // Si videoapi.la no responde, la fila sale vacía (no se guarda: se vuelve a pedir la próxima vez)
  const r = await c.cache
    .swr(`vacat:${kind}:${page}`, c.cfg.catalogTtl, () => viaSelf(c, { op: 'page', kind, page }, () => fetchKind(c, kind, { page })))
    .catch(() => ({ items: [], hasMore: false }));
  return { id: catalogId, page, hasMore: r.hasMore, items: r.items };
}

// Búsqueda en vivo (live.js): los primeros de cada tipo pedido (1 llamada interna)
// Búsqueda: TODOS los resultados de cada tipo (todas sus páginas de 24). Va entera en 1 llamada interna, y
// dentro cada página en su propia llamada (1 a videoapi + hasta 24 a TMDB, con su cupo): primero la 1.ª de cada
// tipo (dice cuántas páginas hay) y luego las demás a la vez, hasta SEARCH_MAX_PAGES (~1.000 resultados).
// Las búsquedas recientes quedan en memoria (gratis): la misma no vuelve a preguntar en 30 min.
const SEARCH_MAX_PAGES = 44; // llamadas por búsqueda (bajo el tope de 50 subpeticiones de esa invocación)
const searchMemo = new Map();
const SEARCH_MEMO_MS = 30 * 60 * 1000;
export async function videoapiSearch(c, text, types) {
  if (!c.cfg.videoapiEnabled || !c.cfg.tmdbKey) return [];
  const key = `${types.join(',')}|${String(text).trim().toLowerCase()}`;
  const hit = searchMemo.get(key);
  if (hit && Date.now() - hit.at < SEARCH_MEMO_MS) return hit.items;
  const items = await viaSelf(c, { op: 'search', text, types }, () => searchKinds(c, text, types));
  if (searchMemo.size > 300) searchMemo.delete(searchMemo.keys().next().value);
  searchMemo.set(key, { at: Date.now(), items });
  return items;
}

// Buscar el nombre de una categoría trae la categoría entera (su buscador solo mira el título: "WWE" no
// encontraba "WrestleMania XL Sunday"). Páginas de 24: WWE ~1, novelas ~2; anime, solo las más nuevas
const KIND_WORDS = [
  { kind: 'wwe', re: /\b(wwe|wrestlemania|lucha libre|smackdown|summerslam|royal rumble)\b/, pages: 3 },
  { kind: 'novel', re: /\b(novelas?|telenovelas?)\b/, pages: 4 },
  { kind: 'anime', re: /\banimes?\b/, pages: 3 },
];

async function searchKinds(c, text, types) {
  const kinds = Object.keys(KINDS).filter((k) => types.includes(KINDS[k].type));
  const page = (kind, n, q = text) => viaSelf(c, { op: 'page', kind, page: n, search: q }, () => fetchKind(c, kind, { page: n, search: q })).catch(() => null);
  const norm = String(text).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const whole = KIND_WORDS.filter((w) => kinds.includes(w.kind) && w.re.test(norm));
  const wholeP = whole.flatMap((w) => Array.from({ length: w.pages }, (_, i) => page(w.kind, i + 1, '')));
  const first = await Promise.all(kinds.map((kind) => page(kind, 1)));
  // 10-12 (el usuario: «avengers endgame encore» no traía «Avengers Endgame: Encore»): su buscador calza el texto
  // tal cual (los «:» lo rompen). Si con varias palabras no trae nada, se busca la palabra más larga y se dejan solo
  // los que tienen todas. 1 página más por tipo, solo cuando vino vacío
  const plain = (t) => String(t).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9ñ]+/g, ' ').trim();
  const words = plain(text).split(' ').filter((w) => w.length > 1);
  if (words.length > 1) {
    const longest = [...words].sort((a, b) => b.length - a.length)[0];
    await Promise.all(kinds.map(async (kind, i) => {
      if (first[i]?.items?.length) return;
      const r = await page(kind, 1, longest);
      if (r?.items) first[i] = { ...r, pages: 1, items: r.items.filter((it) => { const n = ` ${plain(it.title)} `; return words.every((w) => n.includes(` ${w} `) || n.includes(` ${w}`)); }) };
    }));
  }
  let budget = SEARCH_MAX_PAGES - kinds.length - wholeP.length;
  const rest = [];
  kinds.forEach((kind, i) => {
    for (let n = 2; n <= (first[i]?.pages || 1) && budget > 0; n++, budget--) rest.push(page(kind, n));
  });
  const all = [...first, ...(await Promise.all(rest)), ...(await Promise.all(wholeP))];
  // De confianza, como Nuve+ (index.js los muestra sin verificar)
  return all.flatMap((r) => r?.items || []).map((i) => ({ ...i, trusted: true }));
}

// ---------- Fichas de los títulos sin IMDb (id "va-…") ----------
const basicKey = (id) => `vabasic:${id}`;
async function rememberBasic(c, item) {
  const k = basicKey(item.id);
  const cur = (await c.cache.get(k))?.value;
  if (cur && cur.title === item.title && cur.poster === item.poster) return;
  await c.cache.set(k, { title: item.title, year: item.year, poster: item.poster }, 3650 * 86400_000);
}
// Película/WWE: 1 consulta a TMDB (datos en latino + tráiler). Serie/novela/anime: 1 a TMDB + 1 a videoapi.la
// (los episodios que tiene). Queda en la caché de fichas (META_TTL, 6 h) como las demás.
const EPISODES_URL = 'https://videoapi.la/api/v1/public/catalog/episodes';
const img = (path, size) => (path ? `https://image.tmdb.org/t/p/${size}${path}` : null);

export async function videoapiDetails(c, type, id) {
  const [, kind, tmdb] = VA_ID.exec(id) || [];
  if (!kind) return null;
  const tmdbType = type === 'movie' ? 'movie' : 'tv';
  const [t, eps] = await Promise.all([
    c.cfg.tmdbKey ? tmdbGet(c, `/${tmdbType}/${tmdb}`, { language: c.cfg.tmdbLang, append_to_response: 'videos', include_video_language: 'es' }) : null,
    type === 'series'
      ? fetch(`${EPISODES_URL}?type=${kind}&tmdb=${tmdb}`, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null)
      : null,
  ]);
  // Sin TMDB (título borrado allá): lo que trae videoapi.la, si se guardó al verlo en su catálogo
  const basic = t ? null : (await c.cache.get(basicKey(id)).catch(() => null))?.value;
  if (!t && !eps && !basic) throw new Error('no encontrado'); // no se guarda en caché
  const details = {
    id,
    type,
    title: t?.title || t?.name || eps?.title || basic?.title || '',
    year: Number(String(t?.release_date || t?.first_air_date || '').slice(0, 4)) || basic?.year || null,
    poster: img(t?.poster_path, 'w342') || eps?.poster_url || basic?.poster || null,
    backdrop: img(t?.backdrop_path, 'w1280'),
    logo: null,
    overview: t?.overview || null,
    genres: (t?.genres || []).map((g) => g.name),
    rating: t?.vote_average ? Math.round(t.vote_average * 10) / 10 : null,
    runtime: t?.runtime ? `${t.runtime} min` : null,
    cast: [],
    directors: [],
    trailer: latinTrailer(t?.videos),
  };
  if (type === 'series') {
    // Solo los episodios que videoapi.la tiene (los que se pueden reproducir)
    details.seasons = (eps?.seasons || [])
      .map((s) => ({
        number: Number(s.season ?? s.season_number ?? s.episodes?.[0]?.season),
        episodes: (s.episodes || []).map((e) => ({
          season: e.season,
          episode: e.episode,
          title: e.title || `Episodio ${e.episode}`,
          overview: e.overview || null,
          thumbnail: e.still_url || null,
          released: e.air_date || null,
        })),
      }))
      .filter((s) => s.number > 0 && s.episodes.length)
      .sort((a, b) => a.number - b.number);
  }
  return details;
}

// ---------- Play: el reproductor de videoapi.la (lo abre la extensión del navegador, o la app) ----------
const ALT_KINDS = { movie: ['wwe'], series: ['anime', 'novel'] };
const embedPathOf = (type, { tmdb, kind }, season, episode) =>
  type === 'movie' ? `/e/${kind === 'wwe' ? 'wwe' : 'movie'}/${tmdb}` : `/e/${kind}/${tmdb}/${season}/${episode}`;

// Página del embed (1 subpetición): la dirección de su reproductor, o null si no lo tiene
async function playerUrl(path) {
  const res = await fetch(`${EMBED_BASE}${path}`, { headers: { 'User-Agent': UA, Referer: EMBED_REFERER }, signal: AbortSignal.timeout(6000) });
  if (!res.ok) return null;
  return (await res.text()).match(/src="(https:\/\/vimeos\.net\/embed-[^"]+)"/)?.[1] || null;
}

// ¿Lo tiene? (verificación, filas): solo la página del embed, 1 subpetición. El "no" se recuerda 30 min
// Dónde está su página de embed, SIN pedirle nada a videoapi.la (solo la caché: el "no" guardado y el IMDb → TMDB).
// La usa la carrera de la app (1.9.203): el teléfono abre esa página y su reproductor por su cuenta, a la vez que las
// demás fuentes. null = no lo tiene (o no se sabe a qué TMDB corresponde)
export async function videoapiTarget(c, type, id) {
  if (!c.cfg.videoapiEnabled || (await videoapiDown(c))) return null; // caída: no se ofrece (la app no espera su tiempo)
  const [imdbId, s0 = null, e0 = null] = id.split(':');
  if (type === 'series' && (!s0 || !e0)) return null;
  // 12-12: videoapi.la numera los capítulos como TMDB (/e/tv/<tmdb>/<t>/<c>), que a veces no es como la API (epmap.js)
  const te = type === 'series' ? await tmdbEpisode(c, id) : null;
  // Sin equivalente seguro, o renumerado: sus archivos de Vimeos ahí son de otro capítulo (epmap.js, renumbered)
  if (type === 'series' && (!te || te.mapped)) return null;
  const season = te ? te.season : null;
  const episode = te ? te.episode : null;
  if (await c.cache.get(`videoapi:${type}:${id}`)) return null; // ya se sabe que no lo tiene (solo se guarda el "no")
  const tmdb = await imdbToTmdb(c, type, imdbId);
  return tmdb ? { tmdb, embed: `${EMBED_BASE}${embedPathOf(type, tmdb, season, episode)}`, referer: EMBED_REFERER } : null;
}

// target: lo que ya calculó videoapiTarget (así no se lee dos veces la caché)
export async function videoapiEmbed(c, type, id, target) {
  if (!c.cfg.videoapiEnabled || (await videoapiDown(c))) return null;
  const [imdbId, s0 = null, e0 = null] = id.split(':');
  if (type === 'series' && (!s0 || !e0)) return null;
  const te = type === 'series' ? await tmdbEpisode(c, id) : null; // numeración de TMDB (epmap.js)
  if (type === 'series' && (!te || te.mapped)) return null; // renumerado: sus archivos ahí son de otro capítulo
  const season = te ? te.season : null;
  const episode = te ? te.episode : null;
  const cacheKey = `videoapi:${type}:${id}`;
  if (target === undefined) target = await videoapiTarget(c, type, id);
  let tmdb = target?.tmdb || null;
  if (!target && (await c.cache.get(cacheKey))) return null;
  let player = tmdb && (await playerUrl(embedPathOf(type, tmdb, season, episode)).catch(() => undefined));
  // WWE, anime y novelas no están en /e/movie/ ni /e/tv/: si el título no se vio antes en su fila (que deja
  // guardada la ruta), se prueban esas rutas antes de decir que no lo tiene (1-2 subpeticiones más, solo así).
  // Sin esto la verificación marcaba como caídos los WWE, novelas y animes con id de IMDb.
  if (player === null && tmdb && !VA_ID.test(imdbId) && (tmdb.kind === 'movie' || tmdb.kind === 'tv')) {
    for (const kind of ALT_KINDS[type] || []) {
      const alt = { tmdb: tmdb.tmdb, kind };
      const p = await playerUrl(embedPathOf(type, alt, season, episode)).catch(() => undefined);
      if (p === null) continue;
      player = p; // o undefined: error de red, no se concluye nada
      if (p) {
        tmdb = alt;
        await c.cache.set(mapKey(type, imdbId), alt, TMDB_MAP_MS).catch(() => {});
      }
      break;
    }
  }
  if (player === null || !tmdb) {
    await c.cache.set(cacheKey, 'no', 1800000).catch(() => {});
    return null;
  }
  return player ? { player, tmdb } : null;
}

// Play: devuelve { player } (la dirección de su reproductor de Vimeos). Desde el 06-12 el Worker ya NO saca el m3u8:
// Vimeos cambió su página (pide un POST con un token de desafío y la cabecera Origin) y el enlace que sale queda atado
// a la IP que lo saca; además su CDN responde 403 a Cloudflare. Por eso lo saca el navegador del usuario: la extensión
// de la web (extension/) o la app (Videoapi.kt), que hacen el GET→POST desde la casa y reproducen con la misma conexión.
export async function videoapiStream(c, type, id, target) {
  const found = await videoapiEmbed(c, type, id, target);
  if (!found) return null;
  return { player: found.player };
}
