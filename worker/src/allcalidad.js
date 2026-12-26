// AllCalidad (allcalidad.re), pedido del usuario 12-12: sitio latino con catálogo amplio de películas, series y animes
// (tema «gomovies»). A diferencia de GnulaHD/CineCalidad, RESPONDE a los servidores (no da 403 a Cloudflare), así que el
// Worker hace todo con su API JSON propia:
//   buscar:     GET /api/rest/search?query=<texto>&post_type=movies|tvshows|animes
//               → data.posts[{_id,title,slug,original_title,years,release_date,type}]
//   episodios:  GET /api/rest/episodes?post_id=<serie>   → [{_id,season_number,episode_number}]
//   reproducir: GET /api/rest/player?post_id=<id de película o episodio>  → [{lang,quality,url}]
// El idioma viene MARCADO EXPLÍCITO (lang: "latino") y la calidad "Full HD". El video vive en Vimeos
// (vimeos.net/embed-<código>), el mismo servidor de videoapi.la/LaMovie que la app YA sabe abrir («Vimeos guardado»,
// hosters.js). Así que AllCalidad = una fuente más que alimenta códigos de Vimeos: integración SOLO-API, sirve con la
// app ya instalada (mismo patrón que «LaMovie en línea»). REGLA 6: el código de Vimeos queda guardado (reportEmbeds),
// si AllCalidad cae el video se sigue viendo mientras Vimeos viva.
//
// Como el video es Vimeos (atado a la IP, su CDN da 403 a Cloudflare), el Worker NO puede probar el m3u8 (igual que
// videoapi.la): la verificación confirma que AllCalidad TIENE el título con player LATINO (como videoapiHas); la prueba
// real del video la hace la app al reproducir, y si falla en todas las fuentes, /dead lo oculta (REGLA 2).
//
// Su API no trae imdb/tmdb: se empareja por nombre (latino + original) y año ±1 de TMDB (tmdbInfo, la misma caché de
// GnulaHD). Prioridad media (con las fuentes gratis), pedido del usuario 12-12.
// Consumo: por título, la 1.ª vez 1 búsqueda + 1 player (+ 1 episodes en series), todo guardado (kv allcal:*). 1–2
// lecturas de kv por play; el video NO pasa por el Worker (lo abre la app). Se apaga con «allcalidad» en FUENTES_APAGADAS.
import { tmdbInfo } from './gnula.js';
import { tmdbTry, addTitles } from './catalog.js';
import { hosterItem, reportEmbeds } from './hosters.js';
import { renumbered, tmdbEpisodeId } from './epmap.js';

export const ALLCALIDAD_ID = 'allcalidad';
const DAY = 86400000;
const KEEP = 3650 * DAY; // para siempre (REGLA 6)
const MISS = 2 * DAY; // «no está» (puede subirse después)
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

let lastError = null;
let lastOk = null;
const fail = (e) => { lastError = String(e?.message || e).slice(0, 160); };

// Vimeos (vimeos.net/embed-<código> o /e/<código>); videoapp.zip es el mismo video pero por ruta /e/movie/<id>, no un
// código de Vimeos extraíble: nos quedamos con el de vimeos.net, que la app abre con Videoapi.extract
const VIMEOS = /vimeos\.[a-z]+\/(?:embed-|e\/)([A-Za-z0-9]+)/i;
const LATINO = /latino/i;
const NOT_LATINO = /castellano|espa[ñn]a|subt[ií]tul|\bsub\b|vose|japon/i;
// movie → «movies»; series → «tvshows» y, si no, «animes» (AllCalidad separa el anime)
const TYPES = { movie: ['movies'], series: ['tvshows', 'animes'] };

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/\(\s*(19|20)\d\d\s*\)\s*$/, '').replace(/[^a-z0-9]+/g, ' ').trim();

async function api(c, path) {
  const r = await fetch(`${c.cfg.allcalidadUrl}/api/rest/${path}`, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) throw new Error(`AllCalidad HTTP ${r.status}`);
  const d = await r.json();
  if (d?.error) throw new Error(String(d.message || 'AllCalidad error').slice(0, 80));
  return d?.data;
}

/** De los resultados del buscador, el post del tipo pedido que calza por nombre (latino u original) y año ±1. */
export function pickPost(posts, type, t) {
  // api() devuelve el objeto {posts:[...]} del buscador; aceptamos tanto el array como ese objeto
  const arr = Array.isArray(posts) ? posts : (Array.isArray(posts?.posts) ? posts.posts : []);
  const names = [t.name, t.original].map(norm).filter(Boolean);
  const ok = arr.filter((p) => TYPES[type].includes(p?.type) && p?._id > 0);
  const yearOf = (p) => Number(String(p.release_date || '').slice(0, 4))
    || Number(/\((\d{4})\)\s*$/.exec(p.title || '')?.[1]) || null;
  const yearOk = (p) => !t.year || !yearOf(p) || Math.abs(yearOf(p) - t.year) <= 1;
  return ok.find((p) => yearOk(p) && (names.includes(norm(p.title)) || names.includes(norm(p.original_title)))) || null;
}

/** De la respuesta del player, los códigos de Vimeos en LATINO (hasta 3). */
export function latinoCodes(data) {
  const out = [];
  for (const it of data || []) {
    const lang = String(it?.lang || '');
    if (!LATINO.test(lang) || NOT_LATINO.test(lang)) continue;
    const code = VIMEOS.exec(String(it?.url || ''))?.[1];
    if (code && !out.includes(code)) out.push(code);
  }
  return out.slice(0, 3);
}

// Anime en japonés con subtítulos latinos (26-12: ~1 de cada 3 animes de AllCalidad viene SOLO así y se descartaba): va
// al final del play como «AllCalidad (japonés)», igual que en LaMovie; nunca le gana a una opción en latino
const JA_SUB = /japon[eé]s\s*-?\s*subt[ií]tulos?\s*latino/i;
export function jaCodes(data) {
  const out = [];
  for (const it of data || []) {
    const code = JA_SUB.test(String(it?.lang || '')) ? VIMEOS.exec(String(it?.url || ''))?.[1] : null;
    if (code && !out.includes(code)) out.push(code);
  }
  return out.slice(0, 2);
}

// El buscador de AllCalidad solo entiende hasta 3 palabras: con 4 o más devuelve TODO el catálogo (comprobado 12-12:
// «una chihuahua de» encuentra, «una chihuahua de b» no). Y entrega 9 por página sin poder pedir más. Así que un nombre
// largo se busca por sus ventanas de 3 palabras seguidas, primero la más distintiva (la de más letras); pickPost
// verifica después nombre exacto + año, así que buscar por un trozo no puede emparejar mal.
export function searchTerms(names) {
  const phrases = [];
  const words = [];
  for (const name of names) {
    // Los signos se respetan (12-12): el buscador compara el texto tal cual («kaiju no 8» no encuentra «Kaiju No. 8»)
    const toks = String(name || '').split(/\s+/).filter((x) => /[\p{L}\p{N}]/u.test(x));
    if (!toks.length) continue;
    if (toks.length <= 3) phrases.push(toks.join(' '));
    else {
      const wins = [];
      for (let i = 0; i + 3 <= toks.length; i++) wins.push(toks.slice(i, i + 3));
      const letters = (w) => w.join('').replace(/[^\p{L}\p{N}]/gu, '').length;
      wins.sort((a, b) => letters(b) - letters(a));
      phrases.push(...wins.slice(0, 2).map((x) => x.join(' ')));
    }
    // Palabra de respaldo: sin signos adentro (quitar el guion de «Spider-Verse» la haría no calzar), y primero las del
    // nombre en latino (names[0]) antes que las del original (que puede venir en japonés)
    const own = toks.map((x) => x.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
      .filter((w) => w.length >= 4 && !/[^\p{L}\p{N}]/u.test(w)).sort((a, b) => b.length - a.length);
    words.push(...own);
  }
  const uniq = [...new Set(phrases.map((q) => q.toLowerCase()))].slice(0, 4);
  // Último recurso, solo si las frases no encontraron nada: la palabra más larga (una palabra sola siempre calza)
  const word = words[0] && !uniq.includes(words[0].toLowerCase()) ? words[0].toLowerCase() : null;
  return { phrases: uniq, word };
}

// El _id del post (película o serie) en AllCalidad, o null. Guardado para siempre; «no está» 2 días. Si alguna
// búsqueda falló (red), no se guarda el «no está»: se reintenta en el próximo play
const MAX_TOTAL = 60;
const MAX_MORE = 4; // páginas de más por título como mucho (una vez: el resultado queda guardado)
async function postOf(c, type, titleId) {
  const k = `allcal:p3:${type}:${titleId}`;
  const saved = await c.cache.get(k).catch(() => null);
  if (saved && (saved.value?.id || Date.now() < saved.fresh)) return saved.value?.id || null;
  const t = await tmdbInfo(c, type, titleId);
  if (!t?.name) return null;
  const queries = searchTerms([t.name, t.original]);
  // Todas las búsquedas (tipos × trozos del nombre) a la vez: en series antes eran hasta 4 seguidas (series y luego
  // animes) y la 1.ª reproducción no alcanzaba el tope de 1 s. Gana la 1.ª que calza en orden de prioridad (12-12)
  let failed = false;
  const more = []; // búsquedas con más páginas (26-12: el buscador da de a 9 y «El Origen» sale en la 2.ª)
  const search = (q, pt, page) => api(c, `search?query=${encodeURIComponent(q)}&post_type=${pt}${page > 1 ? `&page=${page}` : ''}`)
    .then((data) => {
      const hit = pickPost(data, type, t)?._id || null;
      const pg = data?.pagination;
      // Más de MAX_TOTAL resultados es «todo el catálogo» (así responde a lo que no entiende): no se recorre
      if (!hit && page === 1 && pg?.last_page > 1 && pg.total <= MAX_TOTAL) for (let n = 2; n <= pg.last_page; n++) more.push([q, pt, n]);
      return hit;
    })
    .catch(() => { failed = true; return null; });
  const all = (list) => Promise.all(list.map((a) => search(...a))).then((r) => r.find(Boolean) || null);
  const run = (qs) => all(TYPES[type].flatMap((pt) => qs.map((q) => [q, pt, 1])));
  let id = await run(queries.phrases);
  if (!id && queries.word) id = await run([queries.word]);
  if (!id && more.length) id = await all(more.slice(0, MAX_MORE));
  if (id || !failed) await c.cache.set(k, { id }, id ? KEEP : MISS, id ? KEEP : MISS).catch(() => {});
  return id;
}

// ¿El video de Vimeos ya se puede ver? AllCalidad sube muchos títulos nuevos y Vimeos tarda en convertirlos: mientras
// tanto su reproductor dice «El video se está procesando» y no hay video (12-12, Garfield 2 y La Bamba). Mismo paso que
// la app (GET del formulario + POST con Origin, sin bajar video): true listo, false procesando, null no se supo.
// 2 subpeticiones por código, solo al resolver el título (después queda guardado)
export async function vimeosReady(code) {
  try {
    const url = `https://vimeos.net/embed-${code}.html`;
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(5000) });
    if (!r.ok) return null;
    const html = await r.text();
    if (/se est[aá] procesando/i.test(html)) return false;
    const fields = {};
    for (const m of html.matchAll(/<input[^>]*>/gi)) {
      const name = /name="([^"]+)"/.exec(m[0])?.[1];
      if (name) fields[name] = /value="([^"]*)"/.exec(m[0])?.[1] ?? '';
    }
    if (!Object.keys(fields).length) return /\.m3u8|XVSPlaybackGuard/.test(html) ? true : null;
    const p = await fetch(url, {
      method: 'POST',
      headers: { 'User-Agent': UA, Origin: 'https://vimeos.net', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
      signal: AbortSignal.timeout(5000),
    });
    if (!p.ok) return null;
    const body = await p.text();
    if (/se est[aá] procesando/i.test(body)) return false;
    if (/\.m3u8|XVSPlaybackGuard/.test(body)) return true;
    return null;
  } catch {
    return null;
  }
}

// El _id del episodio (series). La lista completa de episodios se guarda 1 día (una llamada trae todas las temporadas)
async function episodeId(c, serieId, season, episode) {
  const map = await c.cache.swr(`allcal:eps:${serieId}`, DAY, async () => {
    const eps = await api(c, `episodes?post_id=${serieId}`);
    const out = {};
    for (const e of eps || []) {
      if (e?._id > 0) out[`${Number(e.season_number)}:${Number(e.episode_number)}`] = e._id;
    }
    return out;
  }, 7 * DAY).catch(() => null);
  return map?.[`${Number(season)}:${Number(episode)}`] || null;
}

// Los códigos de Vimeos latinos del título o episodio que YA se pueden ver. Guardado (clave v2, 12-12: la v1 guardó
// «no está» por el buscador de 4+ palabras y códigos que aún se procesaban):
//   listos → para siempre (REGLA 6) · todos «procesando» → 3 h (se vuelve a mirar) · sin latino → 1 día
//   no está en AllCalidad → 2 días · falla de red → no se guarda (se reintenta en el próximo play)
const PROCESSING = 3 * 3600000;
// 12-12 (el usuario: Futurama «Robots y abejas» era otro capítulo): AllCalidad numera los capítulos como TMDB, que a
// veces no es como la API (epmap.js). Se le pide el capítulo con la numeración de TMDB y la clave guardada va con esa
// numeración (lo guardado antes ya era «lo de AllCalidad en ese número»: sirve igual). Sin equivalente seguro: nada
// Devuelve { codes: latinos, ja: japonés con subtítulos (solo si no hay latino) }
const NONE = { codes: [], ja: [] };
async function allcalidadCodes(c, type, id) {
  const sid = type === 'series' ? await tmdbEpisodeId(c, id) : id;
  if (!sid) return NONE;
  const k = `allcal:c4:${type}:${sid}`;
  const saved = await c.cache.get(k).catch(() => null);
  const sv = saved?.value;
  if (saved && (sv?.codes?.length || Date.now() < saved.fresh)) return { codes: sv?.codes || [], ja: sv?.ja || [] };
  const [titleId, season, episode] = sid.split(':');
  const post = await postOf(c, type, titleId);
  const put = (v, ms) => c.cache.set(k, v, ms, ms).catch(() => {});
  if (!post) { await put({ codes: [] }, MISS); return NONE; }
  const pid = type === 'series' ? await episodeId(c, post, season, episode) : post;
  if (!pid) { await put({ codes: [] }, MISS); return NONE; }
  let all;
  let ja = false;
  try {
    const player = await api(c, `player?post_id=${pid}`);
    all = latinoCodes(player);
    if (!all.length) { all = jaCodes(player); ja = all.length > 0; }
  } catch { return NONE; }
  if (!all.length) { await put({ codes: [] }, DAY); return NONE; }
  const state = await Promise.all(all.map((code) => vimeosReady(code)));
  // Un código que se procesa tampoco debe salir como «Vimeos guardado» (lo guardó una versión anterior): se quita y
  // vuelve a guardarse solo cuando AllCalidad lo vea listo. 0–1 escritura (reportEmbeds no escribe si no cambia nada)
  const busy = all.filter((_, i) => state[i] === false);
  if (busy.length && !ja) await reportEmbeds(c, type, id, { dead: busy.map((code) => ({ h: 'vimeos', c: code })) }).catch(() => {});
  // null = no se supo (Vimeos no respondió): se ofrece igual, como antes; la app lo prueba y pasa sola si no carga
  const ok = all.filter((_, i) => state[i] !== false);
  if (!ok.length) { await put({ codes: [], processing: true }, PROCESSING); return NONE; }
  const out = ja ? { codes: [], ja: ok } : { codes: ok, ja: [] };
  // Si alguno no se supo, se vuelve a mirar en 3 h; si están listos, para siempre. Solo japonés: 7 días (puede salir el latino)
  await put(ja ? { ...out, ja: ok } : { codes: ok }, state.some((s) => s === null) ? PROCESSING : ja ? 7 * DAY : KEEP);
  return out;
}

// ---------- Catálogo (cron): recorre el listado de AllCalidad y agrega los títulos latinos que falten ----------
// Pedido del usuario 12-12 («Sí, agregar títulos nuevos»). Su API no trae IMDb/TMDB: se empareja por nombre (original +
// latino) y año ±1 con TMDB, ESTRICTO (el nombre normalizado debe coincidir), para no meter títulos equivocados. El
// video es Vimeos (el Worker no lo prueba, como videoapi.la): el título entra y la verificación lo confirma con
// allcalidadCheck; si al reproducir falla en todas las fuentes, /dead lo oculta al instante (REGLA 2). Se puede dejar
// solo como video con ALLCALIDAD_CATALOG = "0".
// Estado (kv allcal:cat): recorre movies → tvshows → animes, página por página (16/pág); al completar, espera 24 h y
// reinicia en movies (las primeras páginas son lo más nuevo). slug → IMDb se guarda (allcal:s:<slug>) para no repetir TMDB.
const CAT_KEY = 'allcal:cat';
const REFRESH = DAY;
const PTS = ['movies', 'tvshows', 'animes'];
const NOID_FROM = 1798316811954 + 30 * DAY;
const TMDB_KIND = { movies: 'movie', tvshows: 'tv', animes: 'tv' };

async function listingPage(c, pt, page) {
  const data = await api(c, `listing?page=${page}&post_type=${pt}&posts_per_page=16&genres=&years=`);
  return { posts: data?.posts || [], last: Number(data?.pagination?.last_page) || 1 };
}

// Un título de AllCalidad → su IMDb por TMDB (nombre + año estricto). 1–2 subpeticiones; guardado para no repetir
async function resolveImdb(c, pt, post) {
  const slug = post.slug || String(post._id || '');
  if (!slug) return null;
  const k = `allcal:s:${slug}`;
  const saved = await c.cache.get(k).catch(() => null);
  // 26-12: un «sin IMDb» de antes podía ser una falla de TMDB (se guardaba 30 días): se vuelve a preguntar una vez
  if (saved && (saved.value?.imdb || saved.fresh > NOID_FROM)) return saved.value?.imdb ? saved.value : null;
  const tmdb = async (path, params) => {
    const x = await tmdbTry(c, path, params);
    if (!x.ok && x.status !== 404) throw new Error(`TMDB HTTP ${x.status}`); // no se guarda como «no está»
    return x.data;
  };
  const kind = TMDB_KIND[pt];
  const title = post.title || '';
  const original = post.original_title || '';
  const year = Number(String(post.release_date || '').slice(0, 4)) || null;
  const want = [original, title].map(norm).filter(Boolean);
  let found = null;
  for (const q of [...new Set([original, title].filter(Boolean))].slice(0, 2)) {
    const d = await tmdb(`/search/${kind}`, { query: q, ...(year ? { year } : {}), language: 'es-MX' });
    for (const r of (d?.results || []).slice(0, 5)) {
      const names = [r.title, r.name, r.original_title, r.original_name].map(norm).filter(Boolean);
      const ry = Number(String(r.release_date || r.first_air_date || '').slice(0, 4)) || null;
      if (!names.some((n) => want.includes(n))) continue;
      if (year && ry && Math.abs(ry - year) > 1) continue;
      const ext = await tmdb(`/${kind}/${r.id}/external_ids`, {});
      const imdb = ext?.imdb_id || '';
      if (/^tt\d+$/.test(imdb)) {
        found = { imdb, type: kind === 'tv' ? 'series' : 'movie', title: r.title || r.name || title, year: ry, poster: r.poster_path ? `https://image.tmdb.org/t/p/w342${r.poster_path}` : null };
        break;
      }
    }
    if (found) break;
  }
  await c.cache.set(k, found || { imdb: '' }, found ? 365 * DAY : 30 * DAY, found ? 3650 * DAY : 30 * DAY).catch(() => {});
  // Ya conocemos el _id del post en AllCalidad: lo dejamos listo bajo la clave que lee postOf (allcal:p:<tipo>:<imdb>),
  // así el play cold NO necesita el buscador (ahorra ~0,6 s) y AllCalidad cabe en el tope de 1 s de la app desde la 1.ª
  // reproducción de cualquier título ya recorrido por el cron. 0 subpeticiones (solo 1 escritura barata de kv). REGLA 6.
  if (found?.imdb && post._id > 0) {
    await c.cache.set(`allcal:p3:${found.type}:${found.imdb}`, { id: post._id }, KEEP, KEEP).catch(() => {});
  }
  return found;
}

// Estado del recorrido (12-12, v2): los tres tipos ALTERNADOS (película, serie, anime, película…) con su propia página
// cada uno. Antes iban en orden y los animes recién entraban tras las ~590 páginas de películas (~2 días); ahora series
// (~77 páginas) y animes (~63) se completan en horas mientras las películas siguen. El estado viejo ({pt, page}) se
// convierte: se sigue donde iba
function catState(raw) {
  const st = { i: 0, page: { movies: 1, tvshows: 1, animes: 1 }, last: {}, done: {}, at: 0 };
  if (!raw) return st;
  if (raw.page && typeof raw.page === 'object') return { ...st, ...raw, page: { ...st.page, ...raw.page } };
  if (PTS.includes(raw.pt)) st.page[raw.pt] = Number(raw.page) || 1; // formato viejo: seguir donde iba
  st.last = raw.pages || {};
  return st;
}

// ¿Hay recorrido pendiente? (sin subpeticiones)
export async function allcalidadDue(c) {
  if (!c.cfg.allcalidadEnabled || !c.cfg.allcalidadCatalog) return false;
  const st = catState((await c.cache.get(CAT_KEY).catch(() => null))?.value);
  if (PTS.some((pt) => !st.done[pt])) return true;
  return Date.now() - (st.at || 0) > REFRESH; // completó: espera 24 h y reinicia para novedades
}

// Una vuelta del cron (dentro de /v1/internal/allcalidad, con su propio cupo de 50 subpeticiones): 1 página (16 títulos)
export async function allcalidadStep(c) {
  if (!c.cfg.allcalidadEnabled || !c.cfg.allcalidadCatalog) return { skipped: 'apagada' };
  const st = catState((await c.cache.get(CAT_KEY).catch(() => null))?.value);
  if (PTS.every((pt) => st.done[pt])) { st.done = {}; st.page = { movies: 1, tvshows: 1, animes: 1 }; } // 24 h después: novedades
  let pt = null;
  for (let k = 0; k < PTS.length && !pt; k++) { const cand = PTS[(st.i + k) % PTS.length]; if (!st.done[cand]) pt = cand; }
  try {
    const page = st.page[pt] || 1;
    const { posts, last } = await listingPage(c, pt, page);
    st.last = { ...st.last, [pt]: last };
    const add = [];
    for (const post of posts) {
      const t = await resolveImdb(c, pt, post).catch(() => null);
      if (t?.imdb) add.push({ type: t.type, id: t.imdb, title: t.title, year: t.year ?? null, poster: t.poster ?? null });
    }
    const added = add.length ? await addTitles(c, add).catch(() => 0) : 0;
    if (page < last) st.page[pt] = page + 1;
    else { st.done = { ...st.done, [pt]: true }; st.page[pt] = 1; }
    if (PTS.every((x) => st.done[x])) st.at = Date.now();
    st.i = (PTS.indexOf(pt) + 1) % PTS.length;
    await c.cache.set(CAT_KEY, st, 3650 * DAY).catch(() => {});
    lastOk = new Date().toISOString();
    return { pt, page, last, read: posts.length, added };
  } catch (err) {
    fail(err);
    return { error: lastError };
  }
}

// ---------- Play (streams.js). Solo la app que sabe abrir Vimeos (hs=1), como «LaMovie en línea» ----------
export async function allcalidadCandidates(c, type, id, { priority, hs }) {
  if (!c.cfg.allcalidadEnabled || !hs) return [];
  if (type === 'series' && id.split(':').length < 3) return [];
  // 12-12: en un capítulo renumerado sus videos (los mismos de videoapi.la en Vimeos) son de otro capítulo (epmap.js)
  if (type === 'series' && (await renumbered(c, id))) return [];
  try {
    const { codes, ja } = await allcalidadCodes(c, type, id);
    if (!codes.length && !ja.length) return [];
    lastOk = new Date().toISOString();
    if (!codes.length) {
      return ja.map((code) => hosterItem('vimeos', code, priority, 'AllCalidad (japonés)')).filter(Boolean)
        .map((it) => ({ ...it, subbed: true, lmSub: true, info: { ...it.info, languages: ['ja'] }, pool: { ...it.pool, id: 'allcalidad.ja' }, accountId: 'allcalidad.ja', noSave: true }));
    }
    // REGLA 6: los códigos quedan guardados en el título (reportEmbeds no escribe si ya estaban)
    c.ctx.waitUntil(reportEmbeds(c, type, id, { found: codes.map((code) => ({ h: 'vimeos', c: code })) }).catch(() => {}));
    return codes
      .map((code) => hosterItem('vimeos', code, priority, 'AllCalidad'))
      .filter(Boolean)
      .map((it) => ({ ...it, pool: { ...it.pool, id: ALLCALIDAD_ID }, accountId: ALLCALIDAD_ID, src: { ...it.src, id: ALLCALIDAD_ID } }));
  } catch (err) {
    fail(err);
    return [];
  }
}

// ---------- Preparación de la ficha (prep=1): calentar el caché ----------
// La app pide el play de fondo al abrir la ficha, sin hs=1 (no ofrece AllCalidad ahí). Se aprovecha para resolver
// AllCalidad en segundo plano: al tocar Reproducir ya está guardado y aparece desde la 1.ª vez (antes, en series, la
// 1.ª búsqueda pasaba el tope de 1 s y se saltaba). Mismas subpeticiones que se harían al reproducir, una vez por título
export function allcalidadWarm(c, type, id) {
  if (!c.cfg.allcalidadEnabled) return;
  if (type === 'series' && id.split(':').length < 3) return;
  c.ctx.waitUntil(allcalidadCodes(c, type, id).catch(() => {}));
}

// ---------- Verificación (verify.js): 1 tiene latino, 0 no lo tiene, null no se supo ----------
// El video es Vimeos (el Worker no puede probarlo, como videoapi.la): confirma que AllCalidad tiene el título en latino.
// La prueba real del video la hace la app; si falla en todas las fuentes, /dead lo oculta (REGLA 2).
export async function allcalidadCheck(c, type, id) {
  if (!c.cfg.allcalidadEnabled) return 0;
  try {
    const { codes, ja } = await allcalidadCodes(c, type, type === 'series' ? `${id}:1:1` : id);
    return codes.length || ja.length ? 1 : 0;
  } catch {
    return null;
  }
}

// ---------- Diagnóstico (/v1/allcalidad): paso a paso, para ver dónde falla desde el Worker ----------
export async function allcalidadProbe(c, type, id) {
  const out = { type, id, enabled: Boolean(c.cfg.allcalidadEnabled), url: c.cfg.allcalidadUrl };
  try {
    const [titleId] = id.split(':');
    // El capítulo en la numeración de TMDB (la de AllCalidad), epmap.js
    const sid = type === 'series' ? await tmdbEpisodeId(c, id) : id;
    if (type === 'series') out.tmdbEpisode = sid;
    const [, season, episode] = String(sid || id).split(':');
    out.tmdb = await tmdbInfo(c, type, titleId).catch((e) => ({ error: String(e?.message || e) }));
    const t = out.tmdb;
    if (t?.name || t?.original) {
      out.queries = [];
      for (const pt of TYPES[type]) {
        for (const q of (({ phrases, word }) => [...phrases, ...(word ? [word] : [])])(searchTerms([t.name, t.original]))) {
          const posts = await api(c, `search?query=${encodeURIComponent(q)}&post_type=${pt}`).catch((e) => ({ error: String(e?.message || e) }));
          const arr = Array.isArray(posts?.posts) ? posts.posts : (Array.isArray(posts) ? posts : []);
          const p = pickPost(arr, type, t);
          out.queries.push({ pt, q, got: arr.length, total: posts?.pagination?.total, titles: arr.slice(0, 4).map((x) => `${x.title} [${x.type}]`), picked: p?._id || null });
          if (p) {
            out.post = p._id;
            let pid = p._id;
            if (type === 'series') pid = await episodeId(c, p._id, season, episode).catch(() => null);
            out.playerId = pid;
            if (pid) {
              const player = await api(c, `player?post_id=${pid}`).catch((e) => ({ error: String(e?.message || e) }));
              out.player = Array.isArray(player) ? player.map((x) => ({ lang: x.lang, quality: x.quality, url: x.url })) : player;
              out.codes = Array.isArray(player) ? latinoCodes(player) : [];
              // Estado en Vimeos de cada código: true listo, false «procesando», null no se supo
              out.vimeos = Object.fromEntries(await Promise.all(out.codes.map(async (code) => [code, await vimeosReady(code)])));
            }
            break;
          }
        }
        if (out.post) break;
      }
    }
  } catch (err) {
    out.error = String(err?.message || err);
  }
  return out;
}

// ---------- /v1/status ----------
export async function allcalidadStatus(c) {
  const on = Boolean(c.cfg.allcalidadEnabled);
  const st = on && c.cfg.allcalidadCatalog ? (await c.cache.get(CAT_KEY).catch(() => null))?.value : null;
  return {
    id: ALLCALIDAD_ID,
    name: 'AllCalidad (gomovies: latino Full HD por Vimeos, películas, series y animes; la saca la app)',
    available: on,
    catalog: c.cfg.allcalidadCatalog ? (st ? (({ page, last, done, at }) => ({ page, pages: last, done, lastFullAt: at ? new Date(at).toISOString() : null }))(catState(st)) : 'pendiente') : 'solo video',
    accounts: [{
      account: 'AllCalidad (sin cuenta)',
      loaded: on,
      paused: false,
      pausedForSeconds: 0,
      available: on,
      lastError: on ? lastError : 'apagada (FUENTES_APAGADAS)',
      lastOk,
      host: c.cfg.allcalidadUrl.replace(/^https?:\/\//, ''),
    }],
  };
}
