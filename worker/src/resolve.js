// Identificar resultados que la app encontró directamente en las fuentes (búsqueda en vivo desde el equipo,
// 1.9.192, pedido del usuario 17-11: «no se muestra todo el catálogo que sí hay fuentes que tienen, ej.
// VisionQuest»; «optimiza al máximo esas respuestas al buscar»).
// La app manda nombre, año, tipo y la imagen que muestra la fuente (GnulaHD usa el mismo archivo que TMDB) y la API
// devuelve el id de IMDb con el título en latino y el póster. Cada uno se averigua UNA vez y queda guardado para
// todos los equipos (kv, 90 días; los no encontrados 1 día). Consumo: por título nuevo 2 subpeticiones a TMDB (3–4 si
// el nombre no calza a la primera: nombre principal, otro idioma) y
// 1 escritura; los ya conocidos, 0 (memoria) o 1 lectura de D1.
import { tmdbGet, tmdbTry } from './catalog.js';

const MAX_ITEMS = 12;
const OK_MS = 90 * 24 * 3600 * 1000;
const MISS_MS = 24 * 3600 * 1000;
const MISS_FROM = 1798316780558 + MISS_MS; // 26-12

const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// El nombre de archivo de la imagen (sin tamaño ni extensión): «WGyAyBPncfuu8MZhLY9RtfZPM0»
const imgKey = (u) => String(u || '').split('/').pop().replace(/\.(jpe?g|png|webp)$/i, '').replace(/-\d+x\d+$/, '');

async function resolveOne(c, it, budget) {
  // Sin tipo (la fuente no lo dijo): se busca en películas y series a la vez
  const given = it.type === 'series' || it.type === 'movie' ? it.type : null;
  let type = given || 'any';
  // 23-12 (índices de RetroTVE/DoramasFlix, scripts/sitios-latinos-index.mjs): con el número de TMDB ya conocido, 1 solo
  // pedido (la ficha con external_ids), sin buscar por nombre
  const tmdbId = Number(it.tmdb) || 0;
  if (tmdbId > 0 && given) {
    const tkey = `resolvetm:${given}:${tmdbId}`;
    const th = await c.cache.get(tkey).catch(() => null);
    if (th) return th.value;
    budget.left--;
    const d = await tmdbGet(c, `/${given === 'movie' ? 'movie' : 'tv'}/${tmdbId}`, { language: c.cfg.tmdbLang, append_to_response: 'external_ids' });
    if (!d) return null; // TMDB no respondió: no se guarda
    const imdb = d.external_ids?.imdb_id || d.imdb_id;
    const out = imdb ? { id: imdb, type: given, title: d.title || d.name || "", year: Number(String(d.release_date || d.first_air_date || "").slice(0, 4)) || null, poster: d.poster_path ? `https://image.tmdb.org/t/p/w342${d.poster_path}` : null } : null;
    c.ctx.waitUntil(c.cache.set(tkey, out, out ? OK_MS : MISS_MS).catch(() => {}));
    return out;
  }
  const name = String(it.name || '').slice(0, 120);
  const year = Number(it.year) || 0;
  if (!name) return null;
  // 14-12 (Top 10 de Chile, scripts/top10-index.mjs): `lang: "en"` busca con los nombres en inglés (así los da Netflix).
  // 16-12: la app también lo manda con lo que encontró en NetMirror (sus nombres son los de Netflix y Prime en inglés)
  const en = it.lang === 'en';
  // 4 (16-12): con la 2.ª búsqueda en el otro idioma y sin filtro de año (los «no encontrados» de antes se vuelven a mirar)
  const key = `resolve4:${en ? 'en:' : ''}${type}:${norm(name)}:${year}`;
  const hit = await c.cache.get(key).catch(() => null);
  // 26-12: los «no encontrados» de antes de este arreglo podían ser una falla de TMDB: se vuelven a preguntar
  if (hit && (hit.value || hit.fresh > MISS_FROM)) return hit.value;
  // Cada pedido a TMDB cuenta para el tope de 50 subpeticiones de la petición (hasta 12 títulos juntos)
  let failed = false; // TMDB no respondió a algo: el «no está» no se guarda
  const tmdb = async (path, params) => { budget.left--; const x = await tmdbTry(c, path, params); if (!x.ok && x.status !== 404) failed = true; return x.data; };
  const params = { query: name, language: en ? 'en-US' : c.cfg.tmdbLang, include_adult: 'false' };
  if (year && given) params[given === 'series' ? 'first_air_date_year' : 'year'] = year;
  const path = given ? `/search/${given === 'series' ? 'tv' : 'movie'}` : '/search/multi';
  const kinds = (r) => given || r.media_type === 'movie' || r.media_type === 'tv';
  const first = await tmdb(path, params);
  const found = (first?.results || []).filter(kinds);
  const img = imgKey(it.img);
  const yearOf = (r) => Number(String(r.release_date || r.first_air_date || '').slice(0, 4)) || 0;
  // Primero la misma imagen (certeza); si no, el mismo nombre y año ±1
  const titlesOf = (r) => [r.title, r.name, r.original_title, r.original_name];
  // 21-11 (pedido del usuario con foto: el Grinch salía 2 veces y uno no abría): NetMirror lo llama «Dr. Seuss' The
  // Grinch» y TMDB «The Grinch». Si no hay nombre idéntico, vale uno que contenga al otro (palabras enteras, 4+ letras)
  // con el MISMO año (±1); sin año, solo idéntico
  const n0 = norm(name);
  const close = (t) => { const a = norm(t); if (a.length < 4 || n0.length < 4) return false; return (` ${n0} `).includes(` ${a} `) || (` ${a} `).includes(` ${n0} `); };
  // 02-12 (el usuario buscó «di maria» y no salía): NetMirror lo llama «Ángel Di María: Breaking Down the Wall» y TMDB
  // «Ángel Di María: Romper la pared» (otro subtítulo por idioma). Con el MISMO año (±1) vale el mismo nombre principal
  // (lo de antes de «:», 2+ palabras y 8+ letras)
  const head = (t) => norm(String(t || '').split(/[:：]| - /)[0]);
  const h0 = head(name);
  const sameHead = (t) => h0.length >= 8 && h0.includes(' ') && head(t) === h0;
  const near = (r) => !year || Math.abs(yearOf(r) - year) <= 1;
  const pick = (list, withEn) => (img && list.find((r) => imgKey(r.poster_path) === img || imgKey(r.backdrop_path) === img)) ||
    list.find((r) => titlesOf(r).some((t) => norm(t) === n0) && near(r)) ||
    (year ? list.find((r) => titlesOf(r).some(close) && near(r)) : null) ||
    (year ? list.find((r) => titlesOf(r).some(sameHead) && near(r)) : null) ||
    // En inglés y sin año (Top 10 de Netflix: «Dr. Seuss' The Grinch» es «The Grinch»): uno de los 3 primeros que
    // contenga el nombre o esté contenido en él (TMDB ordena por relevancia y popularidad)
    (withEn && !year ? list.slice(0, 3).find((r) => titlesOf(r).some(close)) : null) || null;
  let best = pick(found, en);
  // Sin nada: una 2.ª búsqueda solo con el nombre principal (1 subpetición más, solo en los no encontrados)
  if (!best && first && year && h0.length >= 8 && h0.includes(' ') && h0 !== n0 && budget.left > 3) {
    const more = ((await tmdb(path, { ...params, query: String(name).split(/[:：]| - /)[0].trim() }))?.results || []).filter(kinds);
    best = more.find((r) => titlesOf(r).some(sameHead) && near(r)) || null;
  }
  // 16-12 (el usuario con foto: «From the Ashes: The Pit» y «From Rock Star to Killer» de NetMirror salían en la
  // búsqueda sin carátula y no se abrían): la búsqueda de TMDB devuelve los nombres en UN idioma (y el original), y
  // NetMirror usa los de Netflix en inglés («From Rock Star to Killer» es «De estrella de rock a asesino» en latino); y
  // el filtro de año de TMDB es exacto (Netflix dice 2025, TMDB 2026). Si nada calzó, una búsqueda más en el otro idioma
  // y sin filtro de año (el año se compara ±1 aquí). 1 subpetición, solo en los no encontrados
  if (!best && first && budget.left > 3) {
    const alt = { ...params, language: en ? c.cfg.tmdbLang : 'en-US' };
    delete alt.year; delete alt.first_air_date_year;
    best = pick(((await tmdb(path, alt))?.results || []).filter(kinds), en);
  }
  let out = null;
  if (best) {
    if (!given) type = best.media_type === 'tv' ? 'series' : 'movie';
    const kind = type === 'series' ? 'tv' : 'movie';
    // La ficha en latino con su id de IMDb (1 subpetición, como antes external_ids): el nombre y el póster que se
    // muestran son los latinos aunque se haya encontrado por el nombre en inglés
    const d = await tmdb(`/${kind}/${best.id}`, { language: c.cfg.tmdbLang, append_to_response: 'external_ids' });
    const imdb = d?.external_ids?.imdb_id || d?.imdb_id;
    if (imdb) {
      const latin = d.title || d.name || '';
      const original = d.original_title || d.original_name || '';
      // Sin traducción latina TMDB devuelve el nombre original (árabe, francés…): ahí, el que se encontró
      const untranslated = latin && latin === original && !['es', 'en'].includes(d.original_language);
      out = {
        id: imdb, type, title: (!untranslated && latin) || best.title || best.name || name, year: yearOf(d) || yearOf(best) || year || null,
        poster: (d.poster_path || best.poster_path) ? `https://image.tmdb.org/t/p/w342${d.poster_path || best.poster_path}` : null,
      };
    }
  } else if (!first) {
    return null; // TMDB no respondió: no se guarda como «no encontrado» (se vuelve a preguntar la próxima vez)
  }
  if (out || !failed) c.ctx.waitUntil(c.cache.set(key, out, out ? OK_MS : MISS_MS).catch(() => {}));
  return out;
}

export async function resolveItems(c, items) {
  const list = (Array.isArray(items) ? items : []).slice(0, MAX_ITEMS);
  // Tope de subpeticiones de la petición: 12 títulos × (búsqueda + ficha) caben siempre; las búsquedas de más (nombre
  // principal, otro idioma) solo mientras quede margen
  const budget = { left: 46 };
  const res = await Promise.all(list.map((it) => resolveOne(c, it, budget).catch(() => null)));
  return { results: res };
}

// Foto de una película de la guía de En vivo (09-12, pedido del usuario con foto: Studio Universal mostraba la imagen
// genérica del canal en «La casa navideña 2: la competición»). La guía de los canales de películas trae nombre y
// sinopsis pero a veces no la foto: se busca en TMDB por el nombre (en latino) y se acepta solo si el nombre calza o
// la sinopsis se parece de verdad (sin año, el nombre solo no basta: hay muchas películas «de Navidad» con el mismo
// nombre). Devuelve el fondo ancho (w780). Lo pide la vuelta de la guía en GitHub (epg/movieart.js), que además guarda
// lo ya averiguado. Consumo: por título nuevo 1–2 subpeticiones a TMDB y 1 escritura (90 días; no encontrados 7 días).
const ART_MAX = 12;
const words = (s) => new Set(norm(s).split(' ').filter((w) => w.length >= 4));
function overlap(a, b) {
  const A = words(a); const B = words(b);
  if (A.size < 5 || B.size < 5) return 0;
  let n = 0; for (const w of A) if (B.has(w)) n++;
  return n / Math.min(A.size, B.size);
}
async function artOne(c, it) {
  const title = String(it.title || '').slice(0, 120).trim();
  const desc = String(it.desc || '').slice(0, 600);
  if (!title) return null;
  const key = `epgart3:${norm(title)}:${norm(desc).slice(0, 60)}`;
  const hit = await c.cache.get(key).catch(() => null);
  if (hit) return hit.value;
  const n0 = norm(title); const h0 = norm(title.split(/[:：]| - /)[0]);
  const pick = (list) => {
    let best = null; let bs = 0;
    for (const r of list) {
      if (!r.backdrop_path) continue;
      const same = [r.title, r.original_title].some((t) => norm(t) === n0);
      const ov = overlap(desc, r.overview);
      // Nombre igual y sinopsis que no contradice (o sin sinopsis); si no, la sinopsis tiene que parecerse harto
      const s = same ? (ov >= 0.12 || !r.overview || !desc ? 2 + ov : 0) : (ov >= 0.3 ? 1 + ov : 0);
      if (s > bs) { bs = s; best = r; }
    }
    return best;
  };
  const q = { language: c.cfg.tmdbLang, include_adult: 'false' };
  // Si TMDB no responde (o frena), no se guarda nada y se devuelve false: la guía vuelve a preguntar en la vuelta siguiente
  const r1 = await tmdbGet(c, '/search/movie', { ...q, query: title });
  if (!r1) return false;
  let best = pick(r1.results || []);
  if (!best && h0 !== n0 && h0.length >= 6) {
    const r2 = await tmdbGet(c, '/search/movie', { ...q, query: title.split(/[:：]| - /)[0].trim() });
    if (!r2) return false;
    best = pick(r2.results || []);
  }
  const out = best ? `https://image.tmdb.org/t/p/w780${best.backdrop_path}` : null;
  c.ctx.waitUntil(c.cache.set(key, out, out ? OK_MS : 7 * 24 * 3600 * 1000).catch(() => {}));
  return out;
}
export async function epgArt(c, items) {
  const list = (Array.isArray(items) ? items : []).slice(0, ART_MAX);
  // De a 4 a la vez (TMDB frena si se le piden muchas búsquedas juntas)
  const results = new Array(list.length).fill(false);
  let i = 0;
  await Promise.all([0, 1, 2, 3].map(async () => { while (i < list.length) { const j = i++; results[j] = await artOne(c, list[j]).catch(() => false); } }));
  return { results };
}
