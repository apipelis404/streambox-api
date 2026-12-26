import { getPools } from './accounts.js';
import { searchRow } from './enrich.js';
import { LOGO_V, pickLogo, savedLogo } from './logotone.js';
import { computeRelated, refreshRelated, savedRelated } from './related.js';
import { cleanTitle, normalize } from './text.js';
import { isTrusted, TRUSTED, trust } from './verify.js';
import { isVideoapiCatalog, isVideoapiId, videoapiCatalogPage, videoapiCatalogs, videoapiDetails } from './videoapi.js';
import { latinGenres, savedTranslations, translateDetails } from './translate.js';
import { buildEpisodeMap, EPMAP_V, mapDiff, saveEpisodeMap } from './epmap.js';

const PAGE_SIZE = 100; // tamaño de página de los addons

// ---------- Normalización ----------

const yearOf = (m) => {
  const y = Number(String(m.year || m.releaseInfo || '').slice(0, 4));
  return y > 1800 ? y : null;
};

// Portadas de TMDB en tamaño de tarjeta: "original" pesa varios MB
const smallPoster = (url) => url?.replace(/\/t\/p\/(original|w\d+_and_h\d+_bestv2)\//, '/t/p/w342/') || null;

export const toItem = (m) => {
  const clean = cleanTitle(m.name);
  return {
    id: m.id,
    type: m.type,
    title: clean.title,
    year: yearOf(m) || clean.year,
    poster: smallPoster(m.poster),
  };
};

const usableCatalogs = (pool) => (pool.playOnly ? [] : pool.manifest?.catalogs || []).filter((c) => !(c.extra || []).some((e) => e.isRequired));

// ---------- Catálogos ----------

// ---------- Filas de Cinemeta (como Stremio) ----------
// Lo popular y lo destacado de todo IMDb, mostrando solo lo que alguna fuente tiene (lo que está en el
// catálogo). 1 página de Cinemeta (100 títulos) + 1 lectura por clave para filtrar; todo queda en caché.
const CINEMETA_ROWS = [
  { type: 'movie', cat: 'top', title: 'Películas populares' },
  { type: 'series', cat: 'top', title: 'Series populares' },
  { type: 'movie', cat: 'imdbRating', title: 'Películas destacadas' },
  { type: 'series', cat: 'imdbRating', title: 'Series destacadas' },
];

export async function cinemetaPage(c, type, cat, skip = 0, extra = '') {
  const path = `/catalog/${type}/${cat}${extra || skip ? `/${[extra, skip ? `skip=${skip}` : ''].filter(Boolean).join('&')}` : ''}.json`;
  const res = await fetch(c.cfg.metadataUrl + path, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Cinemeta HTTP ${res.status}`);
  return ((await res.json()).metas || []).filter((m) => m.id && m.name).map((m) => toItem({ ...m, type }));
}

// Solo los que están en el catálogo (los tiene alguna fuente): 1 consulta por clave primaria
export async function inCatalog(db, type, items) {
  if (!items.length) return [];
  const { results } = await db
    .prepare(`SELECT id FROM titles WHERE type = ? AND id IN (${items.map(() => '?').join(',')})`)
    .bind(type, ...items.map((i) => i.id))
    .all();
  const have = new Set(results.map((r) => r.id));
  return items.filter((i) => have.has(i.id));
}

async function cinemetaRowPage(c, type, cat, skip) {
  return c.cache.swr(`cine:${type}:${cat}:${skip}`, c.cfg.catalogTtl, async () => {
    const raw = await cinemetaPage(c, type, cat, skip);
    return { items: await inCatalog(c.db, type, raw), more: raw.length >= PAGE_SIZE };
  });
}

export async function catalogList(c) {
  const cine = CINEMETA_ROWS.map((r) => ({ id: `cinemeta~${r.type}.${r.cat}`, type: r.type, title: r.title }));
  return [...cine, ...(await sourceCatalogs(c)), ...videoapiCatalogs(c)];
}

async function sourceCatalogs(c) {
  const pools = await getPools(c);
  const all = pools.flatMap((pool) => usableCatalogs(pool).map((cat) => ({ pool, cat })));
  // El nombre de la fuente se agrega solo si hay dos catálogos con el mismo nombre y tipo
  const repeated = (cat) => all.filter((x) => x.cat.name === cat.name && x.cat.type === cat.type).length > 1;
  return all.map(({ pool, cat }) => ({
    id: `${pool.id}~${cat.id}`,
    type: cat.type,
    title: repeated(cat) ? `${cat.name} (${pool.name})` : cat.name,
  }));
}

async function fetchCatalogPage(pool, cat, skip) {
  const extra = skip ? `/skip=${skip}` : '';
  const { data } = await pool.request(`/catalog/${cat.type}/${encodeURIComponent(cat.id)}${extra}.json`);
  return (data.metas || []).map(toItem);
}

export async function getCatalogPage(c, catalogId, page = 1) {
  const sep = catalogId.indexOf('~');
  if (sep < 0) return null;
  if (catalogId.startsWith('cinemeta~')) {
    const row = CINEMETA_ROWS.find((r) => catalogId === `cinemeta~${r.type}.${r.cat}`);
    if (!row) return null;
    const { items, more } = await cinemetaRowPage(c, row.type, row.cat, (Math.max(1, page) - 1) * PAGE_SIZE);
    return { id: catalogId, page, hasMore: more, items };
  }
  if (isVideoapiCatalog(catalogId)) return videoapiCatalogPage(c, catalogId, page);
  const pools = await getPools(c);
  const pool = pools.find((p) => p.id === catalogId.slice(0, sep));
  const cat = pool && usableCatalogs(pool).find((x) => x.id === catalogId.slice(sep + 1));
  if (!cat) return null;
  const skip = (Math.max(1, page) - 1) * PAGE_SIZE;
  const items = await c.cache.swr(`cat:${catalogId}:${skip}`, c.cfg.catalogTtl, () => fetchCatalogPage(pool, cat, skip));
  return { id: catalogId, page, hasMore: items.length >= PAGE_SIZE, items };
}

// Inicio: primera página de cada catálogo (Cinemeta: dos). Se guarda entera para leer D1 una sola vez. Con hasta 6 veces
// los títulos que se muestran (02-12): /v1/home saca lo que no se puede ver y muestra cada día otra mezcla (daily.js)
export async function getHome(c, limit = 20) {
  return c.cache.swr(`home5:${limit}`, c.cfg.catalogTtl, async () => {
    const list = await catalogList(c);
    const rows = await Promise.all(
      list.map(async (cat) => {
        const page = await getCatalogPage(c, cat.id, 1).catch(() => null);
        // Las de Cinemeta (populares, aclamadas): también la 2.ª página, para filas largas tras sacar lo que no se ve
        const more = cat.id.startsWith('cinemeta~') && page?.hasMore ? await getCatalogPage(c, cat.id, 2).catch(() => null) : null;
        const items = [...(page?.items || []), ...(more?.items || [])];
        return items.length ? { ...cat, items: items.slice(0, limit * 6) } : null;
      }),
    );
    return rows.filter(Boolean);
  });
}

// ---------- Índice: lo construye el cron por partes ----------

const isGeneral = (cat) => /^(peliculas|series|movies|tv|all|top)$/i.test(cat.id);

// Fuentes sin catálogo general (Addon Latam): su catálogo completo solo se ve buscando. Se recorre con
// estas búsquedas (~200 títulos cada una), UNA cada searchCrawlMinutes, para no pasar el límite diario de
// escrituras de D1 ni cargar su servidor. Se repite cada 7 días para sumar lo nuevo.
const SEARCH_TERMS = (
  'a e i o u 1 2 3 4 5 el la los las de del en y con un una amor vida muerte noche dia mundo casa guerra ' +
  'historia hombre mujer niño niña familia secreto viaje tierra rey reina ciudad mar sangre fuego luz ' +
  'sombra tiempo ultimo ultima gran perdido negro blanco rojo dios diablo angel fantasma monstruo dragon ' +
  'zombie robot espacio estrella navidad verano escuela policia agente mision juego final regreso venganza ' +
  'dinero corazon sueño camino año hijo hija padre madre hermano amigos chicas chicos asesino terror ' +
  'aventura magia princesa super heroe the of and in man love night life world house war story king girl ' +
  'boy dark black last time my you star christmas dead blood city home secret'
).split(' ');
const SEARCH_REFRESH_MS = 7 * 24 * 3600 * 1000;
export const searchCatalogs = (pool) =>
  (pool.playOnly ? [] : pool.manifest?.catalogs || []).filter((c) => (c.extra || []).some((e) => e.name === 'search' && e.isRequired));

// Estado del índice en una sola lectura (sin el vocabulario, que es grande)
export async function readState(db) {
  const { results } = await db
    .prepare("SELECT key, value FROM state WHERE key IN ('finished_at', 'enrich', 'enrich_fail', 'search_at', 'harvest', 'discover', 'crawl_targets', 'postershape', 'warm', 'vocab_at', 'vocab_dirty')")
    .all();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}

export async function crawlStep(c, state) {
  const { db, cfg } = c;
  const pools = await getPools(c);
  const targets = pools.flatMap((pool) => {
    const cats = usableCatalogs(pool);
    const general = cats.filter(isGeneral);
    return (general.length ? general : cats).map((cat) => ({ pool, cat, key: `${pool.id}~${cat.type}~${cat.id}` }));
  });
  if (!targets.length) return { skipped: 'sin fuentes' };
  // Catálogos ya recorridos en la última pasada: uno nuevo (fuente recién agregada) se recorre ya, sin
  // esperar a que venza el índice (hasta INDEX_REFRESH_HOURS). Los ya hechos no se repiten.
  const known = new Set(String(state.crawl_targets || '').split('|'));
  const newTargets = targets.some((t) => !known.has(t.key));
  const searchTargets = pools
    .filter((pool) => !usableCatalogs(pool).some(isGeneral))
    .flatMap((pool) => searchCatalogs(pool).map((cat) => ({ pool, cat, key: `${pool.id}~search~${cat.type}~${cat.id}` })));
  const searchDue = cfg.searchCrawlMinutes > 0 && searchTargets.length && Date.now() - Number(state.search_at || 0) >= cfg.searchCrawlMinutes * 60000;

  // ¿Índice completo y reciente, y no toca búsqueda? Entonces no hay nada que hacer (1 lectura)
  const finished = Number(state.finished_at || 0);
  const fresh = finished && Date.now() - finished < cfg.indexRefresh;
  if (fresh && !newTargets && !searchDue) return { skipped: 'índice al día' };

  const progress = new Map(
    (await db.prepare('SELECT catalog, skip, done FROM crawl').all()).results.map((r) => [r.catalog, r]),
  );
  // Si el índice anterior terminó y venció, se empieza una pasada nueva (las búsquedas, cada 7 días)
  if (finished && !fresh) {
    const old = Date.now() - SEARCH_REFRESH_MS;
    await db.batch([
      db.prepare("DELETE FROM crawl WHERE catalog NOT LIKE '%~search~%' OR (done > 0 AND done < ?)").bind(old),
      db.prepare("DELETE FROM state WHERE key = 'finished_at'"),
      // Inicio de ciclo: marcar todos los de confianza como "pendientes de re-confirmar" (TRUSTED - 1).
      // trust() los restaura a TRUSTED si siguen en el catálogo (TRUSTED-1 < TRUSTED cumple su condición).
      // Al final del ciclo se degradan los que no fueron re-confirmados.
      db.prepare('UPDATE titles SET checked = ? WHERE checked >= ? AND checked <= ?').bind(TRUSTED - 1, TRUSTED, TRUSTED + 3),
    ]);
    for (const [k, r] of progress) if (!k.includes('~search~') || (r.done > 0 && r.done < old)) progress.delete(k);
  }

  let pages = 0;
  let added = 0;
  for (const t of fresh && !newTargets ? [] : targets) {
    let row = progress.get(t.key) || { catalog: t.key, skip: 0, done: 0 };
    while (!row.done && pages < cfg.indexPagesPerRun) {
      const items = await fetchCatalogPage(t.pool, t.cat, row.skip);
      pages++;
      added += await saveTitles(db, items);
      // Catálogo de una fuente de confianza (Nuve+): sus títulos se pueden reproducir (verify.js)
      if (isTrusted(c, t.pool.id)) await trust(c, items);
      row = { ...row, skip: row.skip + PAGE_SIZE, done: items.length < PAGE_SIZE ? 1 : 0 };
      await db
        .prepare('INSERT OR REPLACE INTO crawl (catalog, skip, done) VALUES (?, ?, ?)')
        .bind(row.catalog, row.skip, row.done)
        .run();
    }
    progress.set(t.key, row);
    if (pages >= cfg.indexPagesPerRun) break;
  }

  // Una búsqueda del recorrido (si toca): el catálogo con menos términos hechos (películas y series se alternan)
  const pending = searchTargets.filter((t) => !progress.get(t.key)?.done);
  const st = searchDue && pending.sort((a, b) => (progress.get(a.key)?.skip || 0) - (progress.get(b.key)?.skip || 0))[0];
  if (st) {
    const row = progress.get(st.key) || { catalog: st.key, skip: 0, done: 0 };
    const term = SEARCH_TERMS[row.skip];
    // Si la fuente falla, el término se reintenta en la próxima vuelta (dentro de searchCrawlMinutes, no antes)
    const writes = [db.prepare("INSERT OR REPLACE INTO state (key, value) VALUES ('search_at', ?)").bind(String(Date.now()))];
    try {
      const { data } = await st.pool.request(`/catalog/${st.cat.type}/${encodeURIComponent(st.cat.id)}/search=${encodeURIComponent(term)}.json`);
      added += await saveTitles(db, (data.metas || []).filter((m) => m.id && m.name).map((m) => toItem({ ...m, type: st.cat.type })));
      const next = row.skip + 1;
      writes.push(db.prepare('INSERT OR REPLACE INTO crawl (catalog, skip, done) VALUES (?, ?, ?)').bind(st.key, next, next >= SEARCH_TERMS.length ? Date.now() : 0));
      pages++;
    } finally {
      await db.batch(writes);
    }
  }

  await markAdded(db, added);
  const allDone = targets.every((t) => progress.get(t.key)?.done);
  if (allDone && (!fresh || newTargets)) {
    const keys = [...new Set([...known, ...targets.map((t) => t.key)])].filter(Boolean).join('|');
    await db.batch([
      ...(fresh ? [] : [db.prepare("INSERT OR REPLACE INTO state (key, value) VALUES ('finished_at', ?)").bind(String(Date.now()))]),
      db.prepare("INSERT OR REPLACE INTO state (key, value) VALUES ('crawl_targets', ?)").bind(keys),
    ]);
    // Títulos de confianza no re-confirmados: al inicio del ciclo se marcaron como TRUSTED-1;
    // trust() restauró TRUSTED a los que siguen en el catálogo. Los que quedaron en TRUSTED-1
    // ya no están en ninguna fuente de confianza: se ocultan y entran en la cola normal de verificación.
    if (!fresh) {
      await db.exec(`UPDATE titles SET ok = 0, checked = 0 WHERE ok = 1 AND checked = ${TRUSTED - 1}`);
    }
  }
  return { pages, added, complete: allDone };
}

// Contador guardado (así el estado no hace COUNT(*), que recorre toda la tabla)
// y aviso al cron de que hay títulos esperando para el buscador (enrich.js)
async function markAdded(db, added) {
  if (!added) return;
  await db.batch([
    db
      .prepare("INSERT INTO state (key, value) VALUES ('titles', ?) ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + ?")
      .bind(String(added), added),
    db.prepare("INSERT OR REPLACE INTO state (key, value) VALUES ('enrich', '1')"),
  ]);
}

// Títulos que tiene una fuente y aún no estaban (búsqueda en vivo, descubrimiento): entran al catálogo
export async function addTitles(c, items) {
  const added = await saveTitles(c.db, items);
  await markAdded(c.db, added);
  return added;
}

// Solo escribe los títulos nuevos (INSERT OR IGNORE). Cada uno entra al buscador al momento con su
// título (fila básica) y queda en cola: enrich.js le añade títulos alternativos, reparto, géneros y popularidad.
async function saveTitles(db, items) {
  if (!items.length) return 0;
  const inserts = items.map((it) =>
    db.prepare('INSERT OR IGNORE INTO titles (type, id, title, year, poster) VALUES (?, ?, ?, ?, ?)').bind(it.type, it.id, it.title, it.year, it.poster),
  );
  const results = await db.batch(inserts);
  const fresh = items.filter((_, i) => results[i].meta.changes > 0);
  if (fresh.length) {
    await db.batch(
      fresh.flatMap((it) => [
        db.prepare('INSERT OR IGNORE INTO enrich_queue (type, id) VALUES (?, ?)').bind(it.type, it.id),
        searchRow(db, it),
      ]),
    );
  }
  return fresh.length;
}

export async function indexStatus(c) {
  const { results } = await c.db.prepare("SELECT key, value FROM state WHERE key IN ('titles', 'finished_at', 'enrich')").all();
  const s = Object.fromEntries(results.map((r) => [r.key, Number(r.value)]));
  return {
    titles: s.titles || 0,
    indexedAt: s.finished_at ? new Date(s.finished_at).toISOString() : null,
    complete: Boolean(s.finished_at),
    searchPending: Boolean(s.enrich), // títulos aún esperando datos de búsqueda (Wikidata)
  };
}

// ---------- Fichas ----------

export async function cinemeta(c, type, id) {
  try {
    const res = await fetch(`${c.cfg.metadataUrl}/meta/${type}/${id}.json`, { signal: AbortSignal.timeout(6000) });
    return res.ok ? (await res.json()).meta || null : null;
  } catch {
    return null;
  }
}

async function sourceMeta(c, type, id) {
  const pools = await getPools(c);
  for (const pool of pools.filter((p) => p.available && p.supports('meta', type, id))) {
    try {
      const { data } = await pool.request(`/meta/${type}/${encodeURIComponent(id)}.json`);
      if (data?.meta) return data.meta;
    } catch {
      // probar con el siguiente addon
    }
  }
  return null;
}

// ---------- Español latino (TMDB) ----------

// Géneros de TMDB en español: /find solo trae los ids y así no hace falta otra petición
const TMDB_GENRES = {
  28: 'Acción', 12: 'Aventura', 16: 'Animación', 35: 'Comedia', 80: 'Crimen', 99: 'Documental', 18: 'Drama',
  10751: 'Familia', 14: 'Fantasía', 36: 'Historia', 27: 'Terror', 10402: 'Música', 9648: 'Misterio',
  10749: 'Romance', 878: 'Ciencia ficción', 10770: 'Película de TV', 53: 'Suspenso', 10752: 'Bélica',
  37: 'Western', 10759: 'Acción y Aventura', 10762: 'Infantil', 10763: 'Noticias', 10764: 'Reality',
  10765: 'Ciencia ficción y fantasía', 10766: 'Telenovela', 10767: 'Talk show', 10768: 'Guerra y política',
};
const GENERIC_EPISODE = /^(episodio|episode|cap[ií]tulo)\s*\d+$/i; // TMDB sin traducción del nombre
// Imagen de un capítulo en Cinemeta: la dirección trae la temporada y el capítulo de TMDB (epmap.js)
const THUMB_TMDB = /episodes\.metahub\.space\/tt\d+\/(\d+)\/(\d+)\//;

// 26-12 (revisando NetMirror y videoapi.la): al pedir muchos juntos (12 títulos de una búsqueda, 24 de una página) una
// parte fallaba EN SILENCIO: un Worker solo abre 6 conexiones a la vez, las demás esperan y el reloj de 6 s ya estaba
// corriendo. Ahora van de a TMDB_SLOTS por petición (el reloj parte al salir de verdad) y, si falla por la red, se
// repite 1 vez. tmdbTry dice además si falló o si de verdad no existe (status 404): lo que falló NO se guarda como «no
// está». La fila es por petición (c): en Workers una petición no puede esperar por otra
const TMDB_SLOTS = 5;
const tmdbQueues = new WeakMap();
export async function tmdbTry(c, path, params) {
  let q = tmdbQueues.get(c);
  if (!q) tmdbQueues.set(c, (q = { busy: 0, wait: [] }));
  if (q.busy >= TMDB_SLOTS) await new Promise((go) => q.wait.push(go)); // el lugar se hereda del que termina
  else q.busy++;
  const url = new URL(c.cfg.tmdbUrl + path);
  for (const [k, v] of Object.entries({ ...params, api_key: c.cfg.tmdbKey })) url.searchParams.set(k, v);
  try {
    for (let k = 0; ; k++) {
      let status = 0;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(k ? 5000 : 4000) });
        status = res.status;
        if (res.ok) return { ok: true, status, data: await res.json() };
        res.body?.cancel?.().catch?.(() => {});
      } catch { /* red o tiempo: status 0 */ }
      if (k || (status && status !== 429 && status < 500)) return { ok: false, status, data: null };
      await new Promise((go) => setTimeout(go, status === 429 ? 1000 : 150));
    }
  } finally {
    const next = q.wait.shift();
    if (next) next(); else q.busy--;
  }
}
export async function tmdbGet(c, path, params) {
  return (await tmdbTry(c, path, params)).data;
}

// Título, sinopsis y géneros en latino por el id de IMDb (1 subpetición).
// Si no hay sinopsis latina se prueba la de España (1 más, solo en ese caso).
async function tmdbFind(c, type, id) {
  if (!c.cfg.tmdbKey || !/^tt\d+$/.test(id)) return null;
  const field = type === 'movie' ? 'movie_results' : 'tv_results';
  const find = async (language) => (await tmdbGet(c, `/find/${id}`, { external_source: 'imdb_id', language }))?.[field]?.[0] || null;
  const r = await find(c.cfg.tmdbLang);
  // 01-12 (pedido del usuario: «todo en español por defecto»): sin traducción latina TMDB devuelve el nombre original
  // (inglés) o la sinopsis vacía; entonces se usa el español de España antes que el inglés (1 subpetición, solo si falta)
  const nameOf = (x) => x?.title || x?.name || '';
  const original = (x) => x?.original_title || x?.original_name || '';
  const untranslated = (x) => x && nameOf(x) && nameOf(x) === original(x) && x.original_language !== 'es';
  if (r && c.cfg.tmdbLang !== 'es-ES' && (!r.overview || untranslated(r))) {
    const s = await find('es-ES');
    if (s) {
      if (!r.overview && s.overview) { r.overview = s.overview; r._esOverview = true; } // de España: se pasa al latino (translate.js)
      // 02-12 (el usuario con foto: «tiene que decir Moana, no Vaiana»): el NOMBRE de España nunca se usa. Que el
      // latino sea igual al original casi siempre es porque en Latinoamérica se dejó así (Moana, Coco…)
    }
  }
  return r;
}

// 05-12 (el usuario: «la idea es que sea el título y descripciones reales de latino»; «Monster» salía en inglés porque
// TMDB no la encuentra por su id de IMDb): si /find no la trae, se usa el número de TMDB que trae Cinemeta
// (`moviedb_id`) y, en series, el de TheTVDB (`tvdb_id`). 1–2 subpeticiones, solo cuando /find no encontró nada
async function tmdbFallback(c, type, meta) {
  if (!c.cfg.tmdbKey || !meta) return null;
  const kind = type === 'movie' ? 'movie' : 'tv';
  const shape = (x) => x && (x.title || x.name) ? { ...x, genre_ids: x.genre_ids || (x.genres || []).map((g) => g.id) } : null;
  let r = null;
  if (/^\d+$/.test(String(meta.moviedb_id || ''))) r = shape(await tmdbGet(c, `/${kind}/${meta.moviedb_id}`, { language: c.cfg.tmdbLang }));
  if (!r && type === 'series' && /^\d+$/.test(String(meta.tvdb_id || ''))) {
    r = shape((await tmdbGet(c, `/find/${meta.tvdb_id}`, { external_source: 'tvdb_id', language: c.cfg.tmdbLang }))?.tv_results?.[0]);
  }
  if (r && !r.overview && c.cfg.tmdbLang !== 'es-ES') {
    const s = await tmdbGet(c, `/${kind}/${r.id}`, { language: 'es-ES' });
    if (s?.overview) { r.overview = s.overview; r._esOverview = true; }
  }
  return r;
}

// 05-12: nombre latino REAL de un título que TMDB no conoce: la etiqueta en español de Wikidata (primero la de
// Latinoamérica, es-419), del elemento cuyo nombre en inglés es el de Cinemeta. Se guarda para siempre (kv `wdname:`,
// también «no hay»): 1 subpetición a Wikidata una sola vez por título y 1 lectura al rearmar la ficha
async function wikidataName(c, id, enName) {
  if (!c.cfg.wikidataUrl || !/^tt\d+$/.test(id)) return null;
  const key = `wdname:${id}`;
  const saved = await c.cache.get(key).catch(() => null);
  if (saved) return saved.value || null;
  const q = `SELECT ?i ?es ?la ?en WHERE { ?i wdt:P345 "${id}". OPTIONAL{?i rdfs:label ?es FILTER(lang(?es)="es")} OPTIONAL{?i rdfs:label ?la FILTER(lang(?la)="es-419")} OPTIONAL{?i rdfs:label ?en FILTER(lang(?en)="en")} }`;
  try {
    const res = await fetch(`${c.cfg.wikidataUrl}?query=${encodeURIComponent(q)}`, {
      headers: { Accept: 'application/sparql-results+json', 'User-Agent': 'StreamBoxSearchIndex/1.0 (nombre latino de una ficha)' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const rows = ((await res.json())?.results?.bindings || []).map((b) => ({ es: b.la?.value || b.es?.value || '', en: b.en?.value || '' })).filter((r) => r.es);
    const pick = rows.length === 1 ? rows[0] : rows.find((r) => normT(r.en) === normT(enName));
    const name = pick?.es || '';
    await c.cache.set(key, name, 100 * 365 * 24 * 3600 * 1000).catch(() => {});
    return name || null;
  } catch {
    return null;
  }
}

// 05-12: temporadas que TMDB tiene como OTRA serie («Monster»: cada temporada de IMDb es una serie aparte en TMDB, con
// sus nombres y resúmenes latinos oficiales). Se ubica cada una por el número de TheTVDB de su primer capítulo
// (Cinemeta lo trae): TMDB dice de qué serie y temporada es. La ubicación se guarda para siempre (kv `tmdbsplit:`) y
// después cuesta 1 subpetición por temporada al rearmar la ficha. Hasta 6 temporadas por vez
// 12-12: escribe en su propio mapa (`out`, con la numeración de la API); el de la serie principal va con la de TMDB
async function tmdbSplitSeasons(c, id, seasons, out, mainShow, fetched) {
  if (!c.cfg.tmdbKey || !seasons.length) return new Set();
  const key = `tmdbsplit:${id}`;
  const saved = (await c.cache.get(key).catch(() => null))?.value || {};
  let changed = false;
  const done = new Set();
  await Promise.all(seasons.slice(0, 6).map(async ({ n, first }) => {
    let at = saved[n];
    if (at === undefined && first?.tvdb_id) {
      const r = await tmdbGet(c, `/find/${first.tvdb_id}`, { external_source: 'tvdb_id' });
      if (!r) return; // TMDB no respondió: se intenta en la próxima
      const ep = r.tv_episode_results?.[0];
      at = ep?.show_id ? [ep.show_id, ep.season_number, ep.episode_number - first.episode] : 0;
      // Es la misma temporada de la misma serie y ya se pidió: no hay nada que buscar aparte (no se vuelve a pedir)
      if (at && at[0] === mainShow && at[1] === n && at[2] === 0 && fetched.has(n)) at = 0;
      saved[n] = at; changed = true;
    }
    if (!at) return;
    const [show, sn, offset] = at;
    const data = await tmdbGet(c, `/tv/${show}/season/${sn}`, { language: c.cfg.tmdbLang });
    for (const e of data?.episodes || []) {
      const k = `${n}:${e.episode_number - offset}`;
      if (!out.has(k) || !out.get(k).name) out.set(k, { ...e, _split: true });
    }
    if (data?.episodes?.length) done.add(n);
  }));
  if (changed) await c.cache.set(key, saved, 100 * 365 * 24 * 3600 * 1000).catch(() => {});
  return done;
}

// Tráiler en latino: TMDB casi siempre tiene solo el de España (iso_3166_1 "ES"), que se descarta.
// Sin latino se queda el original en inglés de Cinemeta.
const SUBTITLED = /subtitulad|\bv\.?o\.?s\.?e?\b/i;

// Nota de IMDb de un capítulo («7.6» o 7.6) → número con un decimal, o null si no hay
function epRating(r) {
  const n = parseFloat(r);
  return n > 0 && n <= 10 ? Math.round(n * 10) / 10 : null;
}

export function latinTrailer(videos) {
  const es = (videos?.results || []).filter((v) => v.site === 'YouTube' && v.iso_639_1 === 'es' && /^(Trailer|Teaser)$/.test(v.type) && !SUBTITLED.test(v.name));
  // 01-12: el de España (doblado) va después del latino y antes del inglés de Cinemeta (pedido: todo en español)
  es.sort((a, b) => (a.iso_3166_1 === 'ES') - (b.iso_3166_1 === 'ES') || (b.type === 'Trailer') - (a.type === 'Trailer') || b.official - a.official);
  return es[0] ? `https://www.youtube.com/watch?v=${es[0].key}` : null;
}

// Póster en español (01-12, pedido del usuario: portadas en español por defecto): de las imágenes de TMDB (misma
// consulta), el latino primero, después el de España; sin ninguno, null (queda el de siempre)
// 02-12: las de España (iso_3166_1 «ES») solo si allá el título se llama igual que en latino (`esOk`, de spainSame)
export function spanishPoster(images, esOk = true) {
  const score = (p) => (p.iso_639_1 !== 'es' ? 0 : p.iso_3166_1 === 'ES' ? (esOk ? 1 : 0) : 2);
  const best = (images?.posters || []).filter((p) => p.file_path && score(p) > 0 && (!p.aspect_ratio || p.aspect_ratio < 0.8))
    .sort((a, b) => score(b) - score(a) || (b.vote_average || 0) - (a.vote_average || 0))[0];
  return best ? tmdbPng(`https://image.tmdb.org/t/p/w500${best.file_path}`) : null;
}

// 07-12 (el usuario con foto de Breaking Bad: «¿por qué no carga el logo?»): TMDB guarda algunos logos solo como SVG,
// que la app no sabe dibujar (salía el nombre escrito). La misma imagen pedida con .png la entrega TMDB ya convertida.
export function tmdbPng(u) {
  return typeof u === 'string' && /^https:\/\/image\.tmdb\.org\/.*\.svg$/i.test(u) ? u.replace(/\.svg$/i, '.png') : u;
}

const ENT = { amp: '&', apos: "'", quot: '"', lt: '<', gt: '>', nbsp: ' ' };
const unEntity = (x) => typeof x !== 'string' ? x : x.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) =>
  e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENT[e.toLowerCase()] ?? m);

// 02-12 (el usuario con foto: Moana salía como «Vaiana»): ¿en España el título se llama igual que en latino? Sale de
// `translations` (en la MISMA consulta a TMDB). Un título vacío en la traducción = el original. Sin datos: no
const normT = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
export function spainSame(data, latinName) {
  const t = (data?.translations?.translations || []).find((x) => x.iso_639_1 === 'es' && x.iso_3166_1 === 'ES');
  if (!t) return false;
  const es = t.data?.title || t.data?.name || data?.original_title || data?.original_name || '';
  return !!latinName && normT(es) === normT(latinName);
}

// Backdrop sin texto/logo incrustado (pedido del usuario, 15-11): la pantalla de carga de la ficha superpone el
// logo del título, y si el backdrop ya trae el logo dibujado quedan dos logos encimados (se vio con Spider-Man:
// Brand New Day). TMDB marca cada imagen con su idioma: iso_639_1 = null significa "sin texto" (textless).
// Sin idioma = sin texto. 15-12: TMDB tiene 25 carátulas «No Language» de Doctor Strange y la API no traía ninguna:
// TMDB marca «sin idioma» también como «xx» (así lo nombra su web); se aceptan las dos formas y se piden las dos
const noLang = (x) => x.iso_639_1 == null || x.iso_639_1 === '' || x.iso_639_1 === 'xx';

export function textlessBackdrop(images) {
  const list = images?.backdrops || [];
  const textless = list.filter((b) => b.file_path && noLang(b));
  const best = textless.sort((a, b) => (b.vote_average || 0) - (a.vote_average || 0))[0];
  return best ? `https://image.tmdb.org/t/p/original${best.file_path}` : null;
}

// Carátula vertical SIN texto (15-12, el usuario con fotos de la portada del celular: «¿son fondos posters? Es horrible
// porque son mala calidad y con mucho texto y logos»): TMDB marca con idioma null las carátulas sin título ni logos
// («key art», como las que usa Netflix en su portada). Sale de la MISMA consulta (images ya trae «null»): 0
// subpeticiones. Grande (original hasta 2100 de ancho; si es más, w780) para que se vea nítida a pantalla completa
export function textlessPoster(images) {
  const best = (images?.posters || []).filter((p) => p.file_path && noLang(p) && (!p.aspect_ratio || p.aspect_ratio < 0.8))
    .sort((a, b) => (b.vote_average || 0) - (a.vote_average || 0) || (b.vote_count || 0) - (a.vote_count || 0))[0];
  if (!best) return null;
  return `https://image.tmdb.org/t/p/${best.width && best.width <= 2100 ? 'original' : 'w780'}${best.file_path}`;
}
const KA_V = 2; // versión de la carátula sin texto (`keyArt`, 15-12): las fichas armadas antes se rearman una vez al pedirlas
export const keyArtOld = (id, d) => Boolean(d && !isVideoapiId(id) && d.ka !== KA_V);

// Candidatos de fondo (1.9.222, pedido del usuario: «que priorice fondos donde lo mejor aparezca a la derecha»):
// hasta 6 rutas de TMDB (primero los sin texto, por votos). La app baja cada uno en miniatura y elige el que tiene
// más detalle a la derecha (la izquierda la tapa el degradado). Salen de la MISMA consulta: 0 subpeticiones nuevas.
// 14-12 (el usuario con foto de «Nocturno», que salía con «NOKTURNO» escrito en el fondo: «bájame la prioridad al
// máximo a los fondos con texto/logos»): si hay fondos SIN texto, solo esos; con texto, solo si no hay ninguno sin texto
export function backdropChoices(images) {
  const list = (images?.backdrops || []).filter((b) => b.file_path && (b.aspect_ratio || 1.78) > 1.6);
  const tl = (b) => noLang(b);
  const clean = list.filter(tl);
  const use = clean.length ? clean : list;
  use.sort((a, b) => (b.vote_average || 0) - (a.vote_average || 0));
  return use.slice(0, 6).map((b) => b.file_path);
}
// ¿Hay fondos sin texto? (entonces `backdrops` son todos sin texto)
export const hasCleanBackdrop = (images) => (images?.backdrops || []).some((b) => b.file_path && noLang(b) && (b.aspect_ratio || 1.78) > 1.6);
const BD_V = 1; // versión de la elección de fondos (1: sin texto primero, 14-12)
// El fondo elegido de antes (compartido entre equipos) puede tener texto: el de Cinemeta a veces trae el nombre
// escrito, y antes los fondos con texto también competían. Si hay fondos sin texto, solo vale uno de esos; si no, el
// primero sin texto (el más votado). Las apps (también las ya instaladas y la LG) usan `backPick` antes que elegir.
function cleanBackPick(details) {
  if (!details.bdClean || !details.backdrops?.length) return;
  const ok = details.backdrops.map((p) => `https://image.tmdb.org/t/p/w1280${p}`);
  if (!ok.includes(details.backPick)) details.backPick = ok[0];
}

// Logo (el título dibujado) en latino; si no hay, en inglés (pedido del usuario, 30-10). TMDB marca cada logo con
// su idioma y, en los nuevos, su país: el español de España (ES) suele traer otro título ("Gru" / "Mi villano
// favorito"), así que no cuenta como latino. Español sin país: se acepta (casi siempre es el mismo en todos lados).
// Sin ninguno de los dos, null (queda el de Cinemeta, en inglés).
export function latinLogo(images, esOk = true) {
  const score = (l) =>
    l.iso_639_1 === 'es' ? (l.iso_3166_1 === 'ES' ? (esOk ? 2 : 0) : l.iso_3166_1 ? 4 : 3) : l.iso_639_1 === 'en' ? 1 : 0; // 01-12: España antes que inglés
  const best = (images?.logos || [])
    .filter((l) => l.file_path && score(l) > 0)
    .sort((a, b) => score(b) - score(a) || (b.vote_average || 0) - (a.vote_average || 0))[0];
  return best ? tmdbPng(`https://image.tmdb.org/t/p/w500${best.file_path}`) : null;
}

// Varios logos para elegir (21-11, pedido del usuario con foto de «El club del pie izquierdo»: el logo era negro y no
// se veía sobre el fondo oscuro; «debe priorizar los blancos u otros colores menos el negro»). El mismo orden que
// latinLogo (latino → español → inglés) y después los sin idioma; la app mira cada uno y se queda con el primero que
// no sea oscuro. Misma consulta a TMDB (0 subpeticiones nuevas).
export function logoChoices(images, esOk = true) {
  const score = (l) =>
    l.iso_639_1 === 'es' ? (l.iso_3166_1 === 'ES' ? (esOk ? 3 : 0) : l.iso_3166_1 ? 5 : 4) : l.iso_639_1 === 'en' ? 2 : !l.iso_639_1 ? 1 : 0;
  return (images?.logos || [])
    .filter((l) => l.file_path && score(l) > 0)
    .sort((a, b) => score(b) - score(a) || (b.vote_average || 0) - (a.vote_average || 0))
    .slice(0, 6)
    .map((l) => tmdbPng(`https://image.tmdb.org/t/p/w500${l.file_path}`));
}

// Capítulos, tráiler y logo de la serie en latino: hasta tmdbMaxSeasons temporadas, los videos y las imágenes
// en 1 subpetición (append_to_response). Las temporadas que pasen del tope quedan con Cinemeta (inglés).
async function tmdbSeries(c, tvId, seasons, latinName) {
  const list = seasons.slice(0, Math.min(c.cfg.tmdbMaxSeasons, 17)); // TMDB acepta 20 en append_to_response
  // Sugerencias (related.js) en la misma consulta si caben; si no (series de 16+ temporadas), related.js las pide aparte
  const rel = list.length <= 15 ? ['recommendations', 'similar'] : [];
  const data = await tmdbGet(c, `/tv/${tvId}`, {
    language: c.cfg.tmdbLang,
    include_video_language: 'es',
    include_image_language: 'es,en,null,xx',
    append_to_response: ['videos', 'images', 'content_ratings', 'translations', ...rel, ...list.map((n) => `season/${n}`)].join(','),
  });
  const eps = new Map();
  for (const n of list) for (const e of data?.[`season/${n}`]?.episodes || []) eps.set(`${n}:${e.episode_number}`, e);
  // 01-12 (pedido del usuario con foto de «La familia Ingalls»: los capítulos salían en inglés): si en latino faltan
  // nombres o sinopsis, se piden SOLO esas temporadas en español de España (1 subpetición, solo cuando falta algo)
  const lacking = (e) => !e || !e.name || GENERIC_EPISODE.test(e.name) || !e.overview;
  const missing = c.cfg.tmdbLang === 'es-ES' ? [] : list.filter((n) => {
    const s = data?.[`season/${n}`]?.episodes || [];
    return !s.length || s.some(lacking);
  });
  if (missing.length) {
    const es = await tmdbGet(c, `/tv/${tvId}`, { language: 'es-ES', append_to_response: missing.map((n) => `season/${n}`).join(',') });
    for (const n of missing) {
      for (const e of es?.[`season/${n}`]?.episodes || []) {
        const k = `${n}:${e.episode_number}`;
        const cur = eps.get(k);
        // 05-12: lo de España queda marcado (_esName/_esOv): se pasa al latino con translate.js (pedido: «no España»)
        if (!cur) { eps.set(k, { ...e, _esName: true, _esOv: true }); continue; }
        if ((!cur.name || GENERIC_EPISODE.test(cur.name)) && e.name && !GENERIC_EPISODE.test(e.name)) { cur.name = e.name; cur._esName = true; }
        if (!cur.overview && e.overview) { cur.overview = e.overview; cur._esOv = true; }
      }
    }
  }
  const esOk = spainSame(data, latinName);
  return { eps, poster: spanishPoster(data?.images, esOk), trailer: latinTrailer(data?.videos), logo: latinLogo(data?.images, esOk), logos: logoChoices(data?.images, esOk), backdrop: textlessBackdrop(data?.images), keyArt: textlessPoster(data?.images), backdrops: backdropChoices(data?.images), bdClean: hasCleanBackdrop(data?.images), facts: seriesFacts(data), raw: data };
}

// Películas: tráiler y logo van aparte porque /find no los trae (1 subpetición: los mismos de antes, solo videos
// en español y logos en español o inglés)
async function tmdbMovieExtras(c, movieId, latinName) {
  // include_image_language con "null" al final: TMDB incluye los backdrops textless (sin texto) en la respuesta
  // 22-11: + recommendations y similar (sugerencias de verdad, related.js) en la MISMA consulta; con el idioma latino
  const data = await tmdbGet(c, `/movie/${movieId}`, { language: c.cfg.tmdbLang, include_video_language: 'es', include_image_language: 'es,en,null,xx', append_to_response: 'videos,images,release_dates,recommendations,similar,translations' });
  const esOk = spainSame(data, latinName);
  if (data) delete data.translations; // no se guarda con lo demás (related.js usa raw)
  return { poster: spanishPoster(data?.images, esOk), trailer: latinTrailer(data?.videos), logo: latinLogo(data?.images, esOk), logos: logoChoices(data?.images, esOk), backdrop: textlessBackdrop(data?.images), keyArt: textlessPoster(data?.images), backdrops: backdropChoices(data?.images), bdClean: hasCleanBackdrop(data?.images), facts: movieFacts(data), raw: data };
}

// ---------- Datos de la ficha (pedido del usuario 18-11: «más info, como apto para qué público, datos de la
// película») ----------
// Salen de la MISMA consulta a TMDB que ya se hacía (append_to_response: release_dates / content_ratings): 0
// subpeticiones nuevas. Edad al estilo chileno (TE, +7, +13, +14, +16, +18): primero la calificación de Chile, si no
// la de México, España o EE. UU. convertida.
const AGE = {
  CL: { TE: 'TE', 'TE+7': '+7', '7': '+7', '14': '+14', '18': '+18', '+14': '+14', '+18': '+18' },
  MX: { AA: 'TE', A: 'TE', B: '+12', B15: '+15', C: '+18', D: '+18' },
  ES: { TP: 'TE', A: 'TE', '7': '+7', '12': '+12', '13': '+13', '16': '+16', '18': '+18' },
  US: { G: 'TE', PG: '+7', 'PG-13': '+13', R: '+16', 'NC-17': '+18', 'TV-Y': 'TE', 'TV-Y7': '+7', 'TV-G': 'TE', 'TV-PG': '+7', 'TV-14': '+14', 'TV-MA': '+18' },
};
function pickAge(byCountry) {
  for (const cc of ['CL', 'MX', 'ES', 'US']) {
    const raw = (byCountry[cc] || []).map((x) => String(x || '').trim().toUpperCase()).find((x) => x && AGE[cc][x]);
    if (raw) return AGE[cc][raw];
  }
  return null;
}
const LANG = { en: 'Inglés', es: 'Español', fr: 'Francés', ja: 'Japonés', ko: 'Coreano', it: 'Italiano', de: 'Alemán', pt: 'Portugués', zh: 'Chino', hi: 'Hindi', ru: 'Ruso', tr: 'Turco', sv: 'Sueco', da: 'Danés', no: 'Noruego', th: 'Tailandés', pl: 'Polaco', nl: 'Neerlandés' };
function countryNames(list) {
  let dn = null;
  try { dn = new Intl.DisplayNames(['es'], { type: 'region' }); } catch {}
  return (list || []).slice(0, 2).map((x) => (dn && x.iso_3166_1 ? dn.of(x.iso_3166_1) : x.name)).filter(Boolean);
}
function movieFacts(d) {
  if (!d) return null;
  const by = {};
  for (const r of d.release_dates?.results || []) by[r.iso_3166_1] = (r.release_dates || []).map((x) => x.certification);
  return {
    age: pickAge(by),
    studio: (d.production_companies || []).slice(0, 2).map((x) => x.name).filter(Boolean),
    countries: countryNames(d.production_countries),
    language: LANG[d.original_language] || null,
    originalTitle: d.original_title || null,
    released: d.release_date || null,
  };
}
function seriesFacts(d) {
  if (!d) return null;
  const by = {};
  for (const r of d.content_ratings?.results || []) by[r.iso_3166_1] = [r.rating];
  const st = { 'Returning Series': 'En emisión', Ended: 'Finalizada', Canceled: 'Cancelada', 'In Production': 'En producción' }[d.status] || null;
  return {
    age: pickAge(by),
    studio: (d.networks || []).slice(0, 2).map((x) => x.name).filter(Boolean),
    countries: countryNames((d.origin_country || []).map((x) => ({ iso_3166_1: x }))),
    language: LANG[d.original_language] || null,
    originalTitle: d.original_name || null,
    creators: (d.created_by || []).slice(0, 3).map((x) => x.name).filter(Boolean),
    status: st,
    episodes: d.number_of_episodes || null,
  };
}

async function buildDetails(c, type, id) {
  const [src, extra, found] = await Promise.all([sourceMeta(c, type, id), cinemeta(c, type, id), tmdbFind(c, type, id)]);
  if (!src && !extra) throw new Error('no encontrado'); // no se guarda en caché
  const es = found || await tmdbFallback(c, type, extra);
  const m = { ...(extra || {}), ...(src || {}) };
  const esGenres = (es?.genre_ids || []).map((g) => TMDB_GENRES[g]).filter(Boolean);
  const details = {
    id,
    type,
    title: es?.title || es?.name || m.name,
    year: yearOf(m),
    // Póster en latino (TMDB es-MX, misma consulta del título); si no hay, el de la fuente o Cinemeta
    poster: es?.poster_path ? `https://image.tmdb.org/t/p/w500${es.poster_path}` : src?.poster || extra?.poster || null,
    // Backdrop textless (sin logo incrustado) va primero: así la pantalla de carga no encima dos logos
    backdrop: null, // se rellena más abajo con "more.backdrop" si viene de TMDB
    backdropRaw: m.background || null,
    logo: extra?.logo || null,
    overview: es?.overview || extra?.description || src?.description || null,
    genres: esGenres.length ? esGenres : latinGenres(extra?.genres || extra?.genre || []),
    rating: extra?.imdbRating ? Number(extra.imdbRating) : null,
    runtime: extra?.runtime || null,
    // 02-12: Cinemeta trae algunos nombres con códigos HTML («Laga&apos;aia»)
    cast: (extra?.cast || []).slice(0, 10).map(unEntity),
    directors: (extra?.director || []).map(unEntity),
    trailer: extra?.trailers?.[0]?.source ? `https://www.youtube.com/watch?v=${extra.trailers[0].source}` : null,
  };
  // 05-12 (pedido del usuario: «siempre en español latino, no España… todo»): lo que no está en latino queda pendiente
  // con su texto de origen (inglés si hay; si no, el de España) y translate.js lo traduce al latino de fondo
  const pending = [];
  const fromCine = extra?.description || src?.description || null;
  if (!es && m.name) {
    const real = await wikidataName(c, id, m.name);
    if (real) {
      details.title = real;
      // A las filas también (1 escritura por clave primaria, solo si cambia)
      if (c.ctx?.waitUntil) c.ctx.waitUntil(c.db.prepare('UPDATE titles SET title = ? WHERE type = ? AND id = ? AND title != ?').bind(real, type, id, real).run().catch(() => {}));
    }
    else { pending.push(['title', m.name]); details.trTitle = true; }
  }
  // 15-12 (el usuario con «Todos los perros van al cielo: Un cuento de Navidad»: «dice la llega de unas… debería ser la
  // llegada»): a veces la sinopsis «latina» de TMDB es la de España copiada (con «chafar», errores de escritura…). Si
  // tiene palabras de España, también se pasa al latino (desde el inglés si Cinemeta lo trae)
  if (details.overview && (!es?.overview || es._esOverview || spainLike(details.overview))) pending.push(['overview', fromCine || details.overview]);
  let tmdbRaw = null; // respuesta de TMDB de la ficha: de ahí salen las sugerencias (related.js)
  if (type === 'movie' && es?.id) {
    const more = await tmdbMovieExtras(c, es.id, details.title);
    tmdbRaw = more.raw;
    if (more.backdrop) details.backdrop = more.backdrop;
    if (more.keyArt) details.keyArt = more.keyArt;
    if (more.backdrops?.length) details.backdrops = more.backdrops;
    details.bdClean = !!more.bdClean;
    details.trailer = more.trailer || details.trailer;
    details.logo = more.logo || details.logo;
    if (more.poster) { details.poster = more.poster; details.posterEs = true; }
    if (more.logos?.length) details.logos = more.logos;
    if (more.facts) Object.assign(details, more.facts);
  }
  if (type === 'series') {
    // Episodios disponibles en la fuente, con nombre y sinopsis en latino (TMDB) o, si no hay, de Cinemeta
    const videos = (src?.videos || extra?.videos || []).filter((x) => x.season > 0);
    const numbers = [...new Set(videos.map((v) => v.season))].sort((a, b) => a - b);
    const info = new Map((extra?.videos || []).map((v) => [`${v.season}:${v.episode}`, v]));
    const tv = es?.id ? await tmdbSeries(c, es.id, numbers, details.title) : null;
    tmdbRaw = tv?.raw || null;
    const latin = tv?.eps || new Map(); // capítulos de TMDB, con SU numeración ('t:c' de TMDB)
    const firstCall = numbers.slice(0, Math.min(c.cfg.tmdbMaxSeasons, 17));
    const fetched = new Set(firstCall.filter((n) => tv?.raw?.[`season/${n}`]));
    // 12-12 (el usuario: «hay muchos errores en casi todas las series de capítulos que no corresponden», Futurama): TMDB
    // a veces numera distinto que Cinemeta/IMDb (epmap.js). Se nota por la cantidad de capítulos de cada temporada o
    // porque la imagen de Cinemeta apunta a otro número de TMDB. Si numera distinto, se piden también las temporadas de
    // TMDB que faltan (también la 0: Futurama tiene ahí las películas) para ubicar cada capítulo
    const thumbOf = (v) => info.get(`${v.season}:${v.episode}`)?.thumbnail || v.thumbnail || '';
    const tmdbSeasons = (tv?.raw?.seasons || []).filter((x) => Number.isInteger(x?.season_number));
    const tcount = new Map(tmdbSeasons.map((x) => [x.season_number, x.episode_count || 0]));
    const ccount = new Map();
    for (const v of videos) ccount.set(v.season, (ccount.get(v.season) || 0) + 1);
    const differs = Boolean(tv?.raw && tmdbSeasons.length) && ([...ccount].some(([n, cnt]) => tcount.get(n) !== cnt) ||
      videos.some((v) => { const m = THUMB_TMDB.exec(thumbOf(v)); return m && (Number(m[1]) !== v.season || Number(m[2]) !== v.episode); }));
    // 05-12: temporadas más allá del tope de la 1.ª consulta (series largas: Los Simpson) también en latino real: de a 10
    // por consulta, las más nuevas primero, hasta 30 (3 subpeticiones como mucho). Si TMDB numera distinto: todas las
    // de TMDB que falten
    // La 0 (especiales) solo si alguna imagen de Cinemeta apunta ahí: en las series que van al aire, TMDB suele listar
    // capítulos que aún no salen y eso solo ya marca «distinto» (sin esto se pediría 1 vez más por nada)
    const known = new Set(tmdbSeasons.map((x) => x.season_number));
    const wantsZero = videos.some((v) => THUMB_TMDB.exec(thumbOf(v))?.[1] === '0');
    const capped = !es?.id ? [] : (differs
      ? [...known].filter((n) => !fetched.has(n) && (n > 0 || wantsZero))
      : numbers.filter((n) => !firstCall.includes(n) && (!tmdbSeasons.length || known.has(n)))
    ).sort((a, b) => b - a).slice(0, 30);
    for (let i = 0; i < capped.length; i += 10) {
      const part = capped.slice(i, i + 10);
      const more = await tmdbGet(c, `/tv/${es.id}`, { language: c.cfg.tmdbLang, append_to_response: part.map((n) => `season/${n}`).join(',') });
      for (const n of part) {
        if (more?.[`season/${n}`]) fetched.add(n);
        for (const e of more?.[`season/${n}`]?.episodes || []) if (!latin.has(`${n}:${e.episode_number}`)) latin.set(`${n}:${e.episode_number}`, e);
      }
    }
    // Qué capítulo de TMDB es cada uno de la ficha (sin diferencias: el mismo número). null = sin equivalente seguro
    const epMap = differs ? buildEpisodeMap(videos.map((v) => {
      const e = info.get(`${v.season}:${v.episode}`) || {};
      return { season: v.season, episode: v.episode, released: e.released || v.released, thumbnail: thumbOf(v) };
    }), latin) : null;
    const tkey = (v) => {
      if (!epMap) return `${v.season}:${v.episode}`;
      const to = epMap.get(`${v.season}:${v.episode}`);
      return Array.isArray(to) ? `${to[0]}:${to[1]}` : to === 0 ? null : `${v.season}:${v.episode}`;
    };
    // El mapa queda guardado para las fuentes que se buscan por TMDB (solo si TMDB respondió)
    if (tv?.raw && /^tt\d+$/.test(id)) {
      const save = saveEpisodeMap(c, id, epMap ? mapDiff(epMap) : {});
      if (c.ctx?.waitUntil) c.ctx.waitUntil(save.catch(() => {})); else await save.catch(() => {});
    }
    // Temporadas que la serie de TMDB no tiene (o tiene con menos capítulos): se buscan en la serie de TMDB donde están
    const lack = numbers.map((n) => {
      const vs = videos.filter((v) => v.season === n);
      const have = vs.filter((v) => { const tk = tkey(v); return tk && latin.get(tk)?.name; }).length;
      const first = (extra?.videos || []).filter((v) => v.season === n && v.tvdb_id).sort((a, b) => a.episode - b.episode)[0];
      return have < vs.length && first ? { n, first } : null;
    }).filter(Boolean);
    const splitEps = new Map(); // de otra serie de TMDB, con la numeración de la API
    const split = lack.length ? await tmdbSplitSeasons(c, id, lack, splitEps, es?.id, fetched) : new Set();
    if (tv?.trailer) details.trailer = tv.trailer;
    if (tv?.poster) { details.poster = tv.poster; details.posterEs = true; }
    if (tv?.logo) details.logo = tv.logo;
    if (tv?.logos?.length) details.logos = tv.logos;
    if (tv?.backdrop) details.backdrop = tv.backdrop;
    if (tv?.keyArt) details.keyArt = tv.keyArt;
    if (tv?.backdrops?.length) details.backdrops = tv.backdrops;
    if (tv) details.bdClean = !!tv.bdClean;
    if (tv?.facts) Object.assign(details, tv.facts);
    const seasons = new Map();
    for (const v of videos) {
      const key = `${v.season}:${v.episode}`;
      const e = info.get(key) || {};
      const tk = tkey(v);
      const main = tk ? latin.get(tk) : null;
      const t = (main?.name ? main : splitEps.get(key)) || main || {};
      const moved = Boolean(tk && tk !== key && main); // TMDB lo numera distinto: su imagen es la de ESE capítulo
      const okName = (x) => x && !GENERIC_EPISODE.test(x);
      const latinEp = okName(t.name) && !t._esName ? t.name : null;
      const enName = [v.title || v.name, e.name || e.title].find(okName) || null;
      const name = latinEp || (okName(t.name) ? t.name : null) || enName;
      const latinOv = t.overview && !t._esOv ? t.overview : null;
      const enOv = e.overview || e.description || null;
      if (!latinEp && name) pending.push([`e:${v.season}:${v.episode}:t`, enName || name]);
      if (!latinOv && (t.overview || enOv)) pending.push([`e:${v.season}:${v.episode}:o`, enOv || t.overview]);
      if (!seasons.has(v.season)) seasons.set(v.season, []);
      seasons.get(v.season).push({
        season: v.season,
        episode: v.episode,
        title: name || `Episodio ${v.episode}`,
        overview: latinOv || t.overview || enOv || null,
        thumbnail: ((split.has(v.season) || moved) && t.still_path ? `https://image.tmdb.org/t/p/w780${t.still_path}` : null) || e.thumbnail || v.thumbnail || (t.still_path ? `https://image.tmdb.org/t/p/w300${t.still_path}` : null),
        released: e.released || v.released || null,
        // 26-11 (pedido del usuario): nota de IMDb del capítulo, la trae Cinemeta en la misma respuesta (0 subpeticiones)
        rating: epRating(e.rating ?? v.rating),
      });
    }
    // 01-12 (el usuario: «La familia Ingalls solo tiene 9 temporadas, no 10»): Cinemeta a veces trae una temporada
    // fantasma (capítulos sin nombre, sin fecha y sin resumen, que salían como «Episodio 1, 2…»): se descarta
    const ghost = (eps) => eps.every((e) => GENERIC_EPISODE.test(e.title) && !e.released && !e.overview);
    details.seasons = [...seasons.entries()]
      .filter(([, eps]) => !ghost(eps))
      .sort((a, b) => a[0] - b[0])
      .map(([number, eps]) => ({ number, episodes: eps.sort((a, b) => a.episode - b.episode) }));
  }
  // Fallback: si TMDB no tenía backdrop textless, se usa el que venía de Cinemeta (que puede traer logo incrustado)
  if (!details.backdrop) details.backdrop = details.backdropRaw;
  delete details.backdropRaw;
  // 21-11 (pedido del usuario: «el logo es negro, debe priorizar los blancos u otros colores menos el negro»): el
  // primer logo que se vea sobre fondo oscuro; si todos son oscuros, `logoDark` (la app lo aclara). Una vez por título
  // Para no demorar la ficha, la primera vez se elige de fondo y se pone en la ficha guardada al terminar
  const logoCands = details.logos?.length ? details.logos : [details.logo];
  const lp = await savedLogo(c, id, logoCands);
  if (lp) { details.logo = lp.url; details.logoPicked = LOGO_V; if (lp.dark) details.logoDark = true; }
  else if (details.logo && c.ctx?.waitUntil) c.ctx.waitUntil(pickLogo(c, id, logoCands).then((p) => p && applyLogo(c, type, id, p)).catch(() => {}));
  // Sugerencias (22-11, related.js): la saga, las recomendadas y las parecidas de TMDB que están en el catálogo. Lo
  // guardado sale al instante; si no hay o venció, se arma de fondo y se pone en la ficha guardada al terminar
  const rel = await savedRelated(c, type, id);
  if (rel) details.related = await refreshRelated(c, type, rel);
  if ((!rel || rel.stale) && tmdbRaw && c.ctx?.waitUntil) {
    c.ctx.waitUntil(computeRelated(c, type, id, tmdbRaw).then((list) => applyRelated(c, type, id, list)).catch(() => {}));
  }
  // Fondo ya elegido por algún equipo (para siempre): todos lo usan sin volver a elegir
  const pick = await c.cache.get(`backpick:${type}:${id}`).catch(() => null);
  if (pick?.value) details.backPick = pick.value;
  cleanBackPick(details);
  details.bd = BD_V;
  details.ka = KA_V; // 15-12: con la carátula sin texto (keyArt) si TMDB la tiene
  details.lang = LANG_V;
  details.real = REAL_V; // 05-12: armada buscando lo latino real (tmdbFallback, tmdbSplitSeasons, wikidataName)
  if (type === 'series') details.epmap = EPMAP_V; // 12-12: capítulos ubicados en la numeración de TMDB (epmap.js)
  // Lo pendiente que ya se tradujo antes se pone al tiro (1 lectura); lo que falta se traduce de fondo
  if (pending.length) {
    details.trPending = pending;
    await savedTranslations(c, type, id, details);
    if (details.trPending?.length && c.ctx?.waitUntil) c.ctx.waitUntil(translateDetails(c, type, id, `meta:es5:${type}:${id}`).catch(() => {}));
  }
  return details;
}
// 01-12 (pedido del usuario: «todo en español por defecto»): versión de la ficha en español. Las fichas guardadas con una
// versión anterior se rearman UNA vez de fondo al pedirlas (la app las ve en español al volver a abrirlas)
const REAL_V = 4; // versión de la búsqueda de lo latino real (1: TMDB por moviedb_id/tvdb y temporadas aparte; 2: + Wikidata; 3: + temporadas pasado el tope)
// Palabras que solo se usan en España (15-12): una sinopsis con ellas se pasa al latino aunque TMDB la marque latina
const SPAIN_RX = /\b(vosotr[oa]s|vuestr[oa]s?|chafar|chafa|ordenador|gilipollas|guay|cabrear|cabread[oa]|zumo|m[oó]vil(?:es)?|mola|molar|flipa[rn]?|pillar|pill[oó]|chaval(?:es)?|cutre|majo|maja|currar|curro|pasta gansa|hab[eé]is|ten[eé]is|quer[eé]is|sab[eé]is|est[aá]is|sois|vais|os)\b/i;
function spainLike(t) { return SPAIN_RX.test(String(t || '')); }

const LANG_V = 5; // 5 (15-12): también la sinopsis «latina» de TMDB con palabras de España (spainLike)
 // 3 (02-12): sin nombre, logo ni portada de España si allá se llama distinto; 4 (05-12): todo en latino (translate.js)

const FOREVER = 100 * 365 * 24 * 3600 * 1000;

// El logo elegido de fondo (logotone.js) pasa a la ficha guardada sin esperar a que se rearme. 1 lectura + 1 escritura
// solo si cambia algo
async function applyLogo(c, type, id, p, waitMs = 300) {
  const key = `meta:es5:${type}:${id}`;
  if (waitMs) await new Promise((r) => setTimeout(r, waitMs)); // la ficha recién armada termina de guardarse
  const meta = await c.cache.get(key);
  const d = meta?.value;
  if (!d || (d.logoPicked === LOGO_V && d.logo === p.url && !!d.logoDark === !!p.dark)) return;
  d.logoPicked = LOGO_V;
  d.logo = p.url;
  if (p.dark) d.logoDark = true; else delete d.logoDark;
  await c.cache.set(key, d, Math.max(60000, meta.fresh - Date.now()), Math.max(60000, meta.expires - Date.now()));
}

// Las sugerencias armadas de fondo pasan a la ficha guardada (como el logo). 1 lectura + 1 escritura
export async function applyRelated(c, type, id, list) {
  await new Promise((r) => setTimeout(r, 300)); // la ficha recién armada termina de guardarse
  const key = `meta:es5:${type}:${id}`;
  const meta = await c.cache.get(key);
  const d = meta?.value;
  if (!d || JSON.stringify(d.related || []) === JSON.stringify(list)) return;
  d.related = list;
  await c.cache.set(key, d, Math.max(60000, meta.fresh - Date.now()), Math.max(60000, meta.expires - Date.now()));
}

export async function saveBackPick(c, type, id, u, force = false) {
  if (!/^tt\d+$/.test(id) || !u) return false;
  const key = `backpick:${type}:${id}`;
  const meta = await c.cache.get(`meta:es5:${type}:${id}`);
  const d = meta?.value;
  const valid = (x) => (!d?.bdClean && x === `https://images.metahub.space/background/medium/${id}/img`) ||
    (d?.backdrops || []).some((p) => x === `https://image.tmdb.org/t/p/w1280${p}`);
  const prev = (await c.cache.get(key))?.value;
  if (!force && prev && valid(prev)) return true; // ya elegido: no se reescribe (force: elección a mano). 14-12: salvo que tenga texto
  const ok = valid(u) || (force && u === `https://images.metahub.space/background/medium/${id}/img`);
  if (!ok) return false;
  await c.cache.set(key, u, FOREVER);
  // La ficha guardada también lo lleva desde ya (sin esperar a que se rearme)
  if (d) { d.backPick = u; await c.cache.set(`meta:es5:${type}:${id}`, d, Math.max(60000, meta.fresh - Date.now()), Math.max(60000, meta.expires - Date.now())); }
  return true;
}

const FICHA_KEEP = 10 * 365 * 24 * 3600 * 1000;
// 12-12 (el usuario mandó la ficha de «WWE King and Queen of the Ring» con la sinopsis en inglés): una ficha guardada
// con algo sin traducir (trPending) o de una versión vieja (sin latino real) se arreglaba recién cuando alguien la abría
// (y esa persona la veía en inglés). El cron (warm.js) la pasa por aquí antes: la misma regla que usa getDetails
export function fichaNeedsWork(type, id, d) {
  if (!d) return true;
  if (d.trPending?.length && d.lang === LANG_V && d.real === REAL_V) return true;
  const ep = d.seasons?.[0]?.episodes?.[0];
  return Boolean((type === 'series' && ep && !('rating' in ep)) || (!isVideoapiId(id) && d.lang !== LANG_V) ||
    (d.real !== REAL_V && (d.trPending?.length || d.lang === 4)) || renumber(type, id, d));
}
// 12-12: una ficha de serie armada antes del mapa de capítulos (epmap.js) se rearma una vez: los nombres pueden ser de
// otro capítulo y las fuentes que se buscan por TMDB necesitan el mapa guardado
const renumber = (type, id, d) => Boolean(type === 'series' && d && d.seasons?.length && !isVideoapiId(id) && d.epmap !== EPMAP_V);
export function getDetails(c, type, id) {
  // 01-12: cada ficha armada deja su portada en español también en las filas (spanishRowPoster, de fondo)
  const build = isVideoapiId(id) ? () => videoapiDetails(c, type, id) : () => buildDetails(c, type, id).then((d) => {
    if (d?.poster && c.ctx?.waitUntil) c.ctx.waitUntil(spanishRowPoster(c, type, id, d).catch(() => {}));
    return d;
  });
  // es3: desde el 15-11 la ficha incluye backdrop sin texto/logo (pedido del usuario; antes venía de Cinemeta con
  // el logo de la película dibujado y chocaba con el logo que la app pone encima). Cambiar la clave regenera
  // las fichas una vez a medida que se abren; después, SWR cada 6 h.
  // es4 (18-11): + edad, estudio/canal, países, idioma, título original, creadores, estado (misma consulta a TMDB)
  // 22-11 (el usuario: «demora harto en abrir una ficha»): la ficha guardada NO se borra (antes a los 7 días sin uso se
  // armaba de nuevo mientras la app esperaba 1–10 s); se renueva de fondo cada 6 h al pedirla y el cron (warm.js)
  // deja armadas de antemano las de todo el catálogo
  return c.cache.swr(`meta:es5:${type}:${id}`, c.cfg.metaTtl, build, FICHA_KEEP).then((d) => {
    // 06-12: el nombre latino (y el año) de la ficha pasa a las filas y al buscador, una vez por título e instancia
    if (d?.title && !isVideoapiId(id) && c.ctx?.waitUntil && !rowNameDone.has(`${type}:${id}`)) {
      rowNameDone.add(`${type}:${id}`);
      if (rowNameDone.size > 20000) rowNameDone.clear();
      c.ctx.waitUntil(latinRowName(c, type, id, d).catch(() => {}));
    }
    // 07-12: un logo guardado como SVG (la app no lo dibuja) se entrega como PNG y se vuelve a elegir de fondo
    let svg = false;
    if (d?.logo && tmdbPng(d.logo) !== d.logo) { d.logo = tmdbPng(d.logo); svg = true; }
    // Las fichas guardadas antes del 21-11: el logo se revisa una vez, de fondo (no esperan a rearmarse en 6 h)
    if (d && d.logo && (d.logoPicked !== LOGO_V || svg) && c.ctx?.waitUntil && !logoBusy.has(id)) {
      logoBusy.add(id);
      const cands = d.logos?.length ? d.logos : [d.logo];
      c.ctx.waitUntil((async () => {
        const p = (await savedLogo(c, id, cands)) || (await pickLogo(c, id, cands));
        if (p) await applyLogo(c, type, id, p, 0);
      })().catch(() => {}).finally(() => logoBusy.delete(id)));
    }
    // 26-11 (el usuario: «a mí no me aparece» la nota de los capítulos): una ficha de serie guardada antes de las notas
    // de IMDb por capítulo se rearma UNA vez de fondo, sin esperar a que le toque renovarse (hasta 6 h). La app ve
    // las notas al volver a abrirla. Mismo costo que la renovación de siempre, una sola vez por serie
    const ep = d?.seasons?.[0]?.episodes?.[0];
    // 05-12: lo que quedó sin traducir (se acabó lo gratis del día, falló) se reintenta de fondo al volver a pedirla
    if (d?.trPending?.length && d.lang === LANG_V && d.real === REAL_V && c.ctx?.waitUntil) c.ctx.waitUntil(translateDetails(c, type, id, `meta:es5:${type}:${id}`).catch(() => {}));
    const old = (type === 'series' && ep && !('rating' in ep)) || (d && !isVideoapiId(id) && d.lang !== LANG_V) ||
      (d && d.real !== REAL_V && (d.trPending?.length || d.lang === 4)) || // 05-12: sin latino (o traducida hoy), se rearma una vez buscando lo real
      renumber(type, id, d) || // 12-12: capítulos ubicados en la numeración de TMDB (epmap.js)
      (d && !isVideoapiId(id) && d.bd !== BD_V) || // 14-12: fondos sin texto primero
      keyArtOld(id, d); // 15-12: carátula sin texto para la portada del celular
    if (old && c.ctx?.waitUntil && !ratingBusy.has(id)) {
      ratingBusy.add(id);
      c.ctx.waitUntil(build().then(async (nd) => {
        if (!nd) return;
        await c.cache.set(`meta:es5:${type}:${id}`, nd, c.cfg.metaTtl, FICHA_KEEP);
      }).catch(() => {}).finally(() => ratingBusy.delete(id)));
    }
    return d;
  }).catch(() => null);
}
// La portada en español de la ficha pasa también a las filas (titles.poster): 1 escritura por título, solo si cambia.
// lp = 1: la revisión de pósters del cron (posters.js) ya no la toca
async function spanishRowPoster(c, type, id, d) {
  if (!d?.poster) return;
  // 02-12: sin portada en español, solo se cambia la que se había puesto desde una ficha (TMDB w500: podía ser la de España)
  if (!d.posterEs) {
    await c.db.prepare("UPDATE titles SET poster = ? WHERE type = ? AND id = ? AND poster LIKE 'https://image.tmdb.org/t/p/w500/%' AND poster != ?").bind(d.poster, type, id, d.poster).run();
    return;
  }
  await c.db.prepare('UPDATE titles SET poster = ?, lp = 1 WHERE type = ? AND id = ? AND (poster IS NULL OR poster != ?)').bind(d.poster, type, id, d.poster).run();
}
// 06-12 (el usuario con foto: «frier» traía dos Frieren, «Beyond Journey's End» y «Más allá del final del viaje»): el
// título entró al catálogo con su nombre en inglés y sin año (catálogo de Nuve+), así la app no lo reconocía como el
// mismo que trae una fuente en latino. Al leer la ficha, si su nombre (latino) es otro, se cambia en `titles` y en la
// fila del buscador (el nombre viejo queda también para buscar). Costo: 1 lectura por título e instancia; 2 escrituras
// solo si cambia (una vez en la vida del título).
const rowNameDone = new Set();
async function latinRowName(c, type, id, d) {
  const row = await c.db.prepare('SELECT title, year FROM titles WHERE type = ? AND id = ?').bind(type, id).first();
  if (!row) return;
  const title = String(d.title).trim();
  const year = row.year || Number(d.year) || null;
  if (!title || (row.title === title && row.year === year)) return;
  if (normalize(title).length < 2) return;
  const stmts = [c.db.prepare('UPDATE titles SET title = ?, year = ? WHERE type = ? AND id = ?').bind(title, year, type, id)];
  const old = normalize(row.title || '');
  if (old) {
    const fts = await c.db
      .prepare('SELECT rowid, names FROM search_fts WHERE search_fts MATCH ? AND id = ? AND type = ? LIMIT 1')
      .bind(`names:"${old}"`, id, type)
      .first()
      .catch(() => null);
    if (fts) {
      const n = normalize(title);
      const names = fts.names.split(' | ').includes(n) ? fts.names : `${n} | ${fts.names}`;
      stmts.push(c.db.prepare('UPDATE search_fts SET title = ?, year = ?, names = ? WHERE rowid = ?').bind(title, year, names, fts.rowid));
    }
  }
  await c.db.batch(stmts);
}
const logoBusy = new Set();
const ratingBusy = new Set();
