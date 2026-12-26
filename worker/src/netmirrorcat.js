// Catálogo de Netflix y Prime Video a D1 (11-12, pedido del usuario: «Prime Video tiene un catálogo ENORME, no
// estamos usando todo su potencial con NetMirror»). NetMirror está bloqueado para el servidor (/v1/status ->
// blockedForServer: true): el Worker NO puede leer su catálogo ni verificar sus títulos; solo el teléfono lo
// alcanza. Así que la LISTA de qué hay en Netflix y Prime en Latinoamérica sale de TMDB (proveedores de streaming
// por región), y cada título se agrega al catálogo como reproducible DE CONFIANZA (igual que el catálogo de Nuve+).
// Al reproducir, la app lo saca por NetMirror desde la casa; si NetMirror no lo tiene, la carrera prueba el resto de
// fuentes y, si NADIE lo tiene, el aviso /dead lo oculta (REGLA 2). El Worker NO le pide NADA a NetMirror.
//
// Consumo (REGLA 1): por vuelta, 1 página de TMDB discover (20 títulos) + 1 external_ids por título (~21
// subpeticiones), dentro de una llamada del cron a sí mismo (su propio cupo de 50). D1: los títulos nuevos (1 fila +
// búsqueda) y 1 escritura por título que pasa a reproducible; el avance, 1 escritura por vuelta. Sin nada pendiente
// (catálogo al día), 1 lectura. Se apaga con «netmirror-catalogo» en FUENTES_APAGADAS (o NETMIRROR_CATALOG = "0").
import { addTitles, tmdbTry } from './catalog.js';
import { trust } from './verify.js';

const KEY = 'netmirrorcat';
const DAY = 24 * 3600 * 1000;
// Proveedores de TMDB en la región MX (el catálogo latino más grande): Netflix = 8, Amazon Prime Video = 119.
const PROVIDERS = [
  { ott: 'nf', provider: 8 },
  { ott: 'pv', provider: 119 },
];
const TYPES = [
  { type: 'movie', disc: 'movie' },
  { type: 'series', disc: 'tv' },
];
const REGION = 'MX';
const MAX_PAGES = 200; // discover de TMDB topa en 500; 200 x 20 = 4000 por combo, de sobra
const PER_RUN = 20; // títulos por vuelta (≤ ~21 subpeticiones con la página de discover)

const combos = () => PROVIDERS.flatMap((p) => TYPES.map((t) => ({ ott: p.ott, provider: p.provider, type: t.type, disc: t.disc })));
const slotKey = (x) => `${x.ott}:${x.type}`;

export async function netmirrorCatDue(c) {
  if (!c.cfg.netmirrorCatalog || !c.cfg.tmdbKey) return false;
  // Evita la llamada a sí mismo cuando el catálogo ya está al día (1 lectura): solo hay trabajo si algún combo no
  // terminó o si ya pasó un día desde que se completó (toca refrescar novedades)
  const st = (await c.cache.get(KEY).catch(() => null))?.value || {};
  const cur = st.cur || {};
  const complete = st.v === 2 && combos().every((x) => cur[slotKey(x)]?.done);
  return !complete || Date.now() - (st.doneAt || 0) >= DAY;
}

export async function netmirrorCatStep(c) {
  if (!c.cfg.netmirrorCatalog) return { skipped: 'apagado' };
  if (!c.cfg.tmdbKey) return { skipped: 'sin TMDB' };
  const st = (await c.cache.get(KEY).catch(() => null))?.value || {};
  st.cur = st.cur || {};
  const all = combos();
  // 26-12: una sola página de TMDB que fallaba daba el recorrido por TERMINADO, y un título cuyo IMDb no llegaba se
  // saltaba para siempre (en la muestra de NetMirror faltaba ~1 de cada 4 con español, casi todos series). Se recorre
  // entero una vez más; lo que ya está no se escribe
  if (st.v !== 2) { st.v = 2; st.doneAt = 0; all.forEach((x) => { st.cur[slotKey(x)] = { page: 1, done: false }; }); }
  const complete = all.every((x) => st.cur[slotKey(x)]?.done);
  // Catálogo completo: una vez al día se recorren solo las primeras páginas de cada combo (las novedades)
  if (complete && Date.now() - (st.doneAt || 0) < DAY) return { skipped: 'al día' };
  if (complete) {
    all.forEach((x) => { st.cur[slotKey(x)] = { page: 1, done: false, refresh: true }; });
    st.doneAt = 0;
  }
  // El combo no terminado con menos páginas recorridas (los cuatro avanzan parejo)
  const pick = all
    .filter((x) => !st.cur[slotKey(x)]?.done)
    .sort((a, b) => (st.cur[slotKey(a)]?.page || 1) - (st.cur[slotKey(b)]?.page || 1))[0];
  if (!pick) { st.doneAt = Date.now(); await c.cache.set(KEY, st, 365 * DAY); return { finished: true }; }
  const slot = st.cur[slotKey(pick)] || (st.cur[slotKey(pick)] = { page: 1, done: false });
  const out = { ott: pick.ott, type: pick.type, page: slot.page, titles: 0 };
  try {
    // En el repaso diario, las 2 primeras páginas son lo popular y las otras 3 lo más NUEVO (lo recién llegado casi nunca
    // es popular todavía)
    const recent = slot.refresh && slot.page > 2;
    const date = pick.type === 'movie' ? 'primary_release_date' : 'first_air_date';
    const got = await tmdbTry(c, `/discover/${pick.disc}`, {
      watch_region: REGION,
      with_watch_providers: pick.provider,
      with_watch_monetization_types: 'flatrate',
      language: c.cfg.tmdbLang,
      sort_by: recent ? `${date}.desc` : 'popularity.desc',
      ...(recent ? { [`${date}.lte`]: new Date().toISOString().slice(0, 10) } : {}),
      include_adult: 'false',
      page: recent ? slot.page - 2 : slot.page,
    });
    if (!got.ok) throw new Error(`TMDB HTTP ${got.status}`); // la misma página en la próxima vuelta
    const disc = got.data;
    const results = (disc?.results || []).slice(0, PER_RUN);
    const items = [];
    let missed = 0;
    for (const r of results) {
      const ext = await tmdbTry(c, `/${pick.disc}/${r.id}/external_ids`, {});
      if (!ext.ok && ext.status !== 404) missed++;
      const imdb = ext.data?.imdb_id;
      if (!/^tt\d+$/.test(imdb || '')) continue;
      const name = r.title || r.name || '';
      if (!name) continue;
      const date = r.release_date || r.first_air_date || '';
      items.push({
        type: pick.type,
        id: imdb,
        title: name,
        year: Number(String(date).slice(0, 4)) || null,
        poster: r.poster_path ? `https://image.tmdb.org/t/p/w500${r.poster_path}` : null,
      });
    }
    if (items.length) { await addTitles(c, items); await trust(c, items); out.titles = items.length; }
    // Algún título sin respuesta: la página se repite una vez
    if (missed && !slot.again) { slot.again = true; out.missed = missed; st.at = Date.now(); await c.cache.set(KEY, st, 365 * DAY); return out; }
    delete slot.again;
    const totalPages = Math.min(disc?.total_pages || 1, MAX_PAGES);
    if (!results.length || slot.page >= totalPages || (slot.refresh && slot.page >= 5)) slot.done = true;
    else slot.page += 1;
    if (all.every((x) => st.cur[slotKey(x)]?.done)) { st.doneAt = Date.now(); out.finished = true; }
  } catch (err) {
    out.error = err.message;
  }
  st.at = Date.now();
  await c.cache.set(KEY, st, 365 * DAY);
  return out;
}

// Para /v1/status: cuánto lleva cada combo
export async function netmirrorCatStatus(c) {
  const st = (await c.cache.get(KEY).catch(() => null))?.value || {};
  const cur = st.cur || {};
  const done = combos().filter((x) => cur[slotKey(x)]?.done).length;
  return {
    combos: combos().length,
    done,
    full: st.v === 2, // el recorrido entero del 26-12 (sin los cortes de antes)
    pages: Object.fromEntries(Object.entries(cur).map(([k, v]) => [k, v.page || 0])),
    doneAt: st.doneAt ? new Date(st.doneAt).toISOString() : null,
  };
}
