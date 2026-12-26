// Solo se muestra lo que se puede reproducir: un título aparece en el catálogo, las filas y la búsqueda
// únicamente si está verificado (titles.ok = 1). Lo que no se verificó todavía no se muestra nunca.
//
// Fuentes de confianza (QUICK_CHECK_ADDONS, Nuve+: sus enlaces siempre funcionan salvo por el límite): lo que
// está en su catálogo o sale en su buscador se marca reproducible directo (trust), sin pedirle nada por título.
// Así no se gasta su cupo de peticiones, que es de los play. La verificación nunca toca esos títulos.
//
// Los demás (en series, su 1.er episodio) se verifican sin gastar reproducciones:
//   - Fuentes sin límite (Addon Latam…): se pide su lista y 1 byte de sus 3 mejores enlaces. Funciona si alguno
//     responde con video (de paso se guarda su enlace fijo, como harvest.js).
//   - Si una fuente no respondió (red, tiempo agotado), el resultado es "no se sabe": no se oculta un título
//     bueno por una fuente lenta; se reintenta en RETRY_MS.
//
// Rápido aunque sean miles: el Worker se llama a sí mismo (service binding SELF, gratis) y cada llamada
// verifica BATCH títulos con su propio cupo de 50 subpeticiones. Así una búsqueda verifica al momento lo que
// le falta, y el catálogo entero se verifica en minutos.
// Coste por título: 1-2 listas + hasta 3 verificaciones de 1 byte; 1 escritura en D1 (la verificación).
import { suspendedIds } from './srchealth.js';
import { fetchJson, getPools } from './accounts.js';
import { addTitles } from './catalog.js';
import { streamAllowed, lightCheck } from './health.js';
import { knownLangs, checkLang, okLang } from './audiolang.js';
import { describe, permanentUrl, saveLink } from './streams.js';
import { videoapiHas } from './videoapi.js';
import { netmirrorCheck } from './netmirror.js';
import { mifuenteCheck } from './mifuente.js';
import { moviedaysCheck } from './moviedays.js';
import { fuegocineCheck } from './fuegocine.js';
import { vercineCheck } from './vercine.js';
import { proflixCheck } from './proflix.js';
import { allcalidadCheck } from './allcalidad.js';
import { cinecalidadAmCheck } from './cinecalidadam.js';
import { playlatinsrcCheck } from './playlatinsrc.js';
import { embed69Check } from './embed69.js';
import { animeav1Check } from './animeav1.js';
import { latanimeCheck } from './latanime.js';
import { animeneonCheck } from './animeneon.js';
import { animeSitesCheck } from './animesitios.js';

export const BATCH = 4; // títulos por llamada (≈ 4 × 10 subpeticiones en el peor caso, bajo el tope de 50)
export const FANOUT = 25; // llamadas a sí mismo por invocación (Cloudflare permite hasta 32)
// 26-12 (registro del cron: 14–16 de 24 «sin respuesta» en cada vuelta; los mismos títulos, de a uno, se confirmaban 15 de
// 18): con todas las fuentes de hoy, 4 títulos pasaban las 50 consultas (subpeticiones y D1) que permite una llamada y las
// últimas fallaban. En el cron van de a 2 por llamada: mismos 24 títulos por vuelta en 12 llamadas (antes 6 de a 4)
// 26-12 (tarde): de a UNO. Con las series de CineCalidad.am y las páginas de más de AllCalidad, un título que nadie tiene
// gasta ~30–40 de las 50 subpeticiones y de a 2 quedaban 5–11 de 24 «sin respuesta» («Too many subrequests»). 18 llamadas:
// con las ~10 de las demás tareas del cron se queda bajo las 32 que permite Cloudflare. AL SUMAR UNA FUENTE A checkOne,
// mirar `porQue` en el registro de [verificación]
const STEP_BATCH = 1;
const STEP_CALLS = 18;
export const RECHECK_MS = 7 * 24 * 3600 * 1000; // cada cuánto se vuelve a verificar un título
const RETRY_MS = 3600 * 1000; // "no se sabe": se reintenta en 1-2 h (al azar: no todos juntos)
const NULL_DEGRADE_MS = 3 * 24 * 3600 * 1000; // 3 días de reintentos nulos → se oculta el título
// "Verificado" para siempre: los de fuentes de confianza (la verificación periódica nunca los toma)
export const TRUSTED = 8e15;
// De confianza y, además, revisados con las fuentes sin límite (para mostrarlos con Nuve+ apagada en Fuentes):
// ALSO = otra fuente lo tiene; ONLY = ninguna otra; RETRY = no se supo (se reintenta, de a poco)
const TRUSTED_ALSO = TRUSTED + 1;
const TRUSTED_ONLY = TRUSTED + 2;
const TRUSTED_RETRY = TRUSTED + 3;
// Con las fuentes de confianza apagadas, se ocultan los que solo ellas tienen (o aún no se sabe)
export const onlyTrusted = (checked) => checked >= TRUSTED && checked !== TRUSTED_ALSO;
const MEMO_MS = 10 * 60 * 1000;
const HIDDEN_MEMO_MS = 60 * 1000;
const MEMO_MAX = 20000;
const memo = new Map(); // "tipo:id" -> { ok, checked, at } (memoria de la instancia)

const keyOf = (i) => `${i.type}:${i.id}`;

// 07-12 (el usuario: «es tonto que esté Cómo entrenar a tu dragón 2 (2027) si aún no estamos en 2027»): lo que aún
// no se estrena no existe para la API (REGLA 2), aunque una fuente entregue un video (será otro, un tráiler o falso).
// Año de Chile (UTC−3): el 1 de enero aparece lo del año nuevo. Las consultas que marcan ok = 1 llevan `NOT_FUTURE`.
export const yearNow = () => new Date(Date.now() - 3 * 3600 * 1000).getUTCFullYear();
export const unreleased = (i) => {
  const y = parseInt(String(i?.year ?? i?.releaseInfo ?? ''), 10);
  return y > yearNow();
};
const NOT_FUTURE = '(year IS NULL OR year <= ?)';

// poster: el guardado en titles (en latino cuando posters.js ya lo cambió); undefined = no se leyó, se conserva
function remember(key, ok, checked, poster) {
  if (memo.size >= MEMO_MAX && !memo.has(key)) memo.delete(memo.keys().next().value);
  memo.set(key, { ok, checked, at: Date.now(), poster: poster === undefined ? memo.get(key)?.poster : poster });
}

// ---------- Leer el estado ----------

// Estado de cada título: { ok, checked, poster } (los que no están en el catálogo: sin verificar). El póster viene en
// la misma lectura: las filas y la búsqueda lo usan para mostrarlo en latino (posters.js) sin leer nada más.
export async function statuses(c, items) {
  const out = new Map();
  const missing = [];
  for (const i of items) {
    const m = memo.get(keyOf(i));
    // Lo oculto se recuerda solo 1 min: un título recién agregado (Mi fuente, un play que funcionó en otra
    // instancia) aparece enseguida. Lo visible, MEMO_MS
    if (m && Date.now() - m.at < (m.ok === 1 ? MEMO_MS : HIDDEN_MEMO_MS)) out.set(keyOf(i), m);
    else missing.push(i);
  }
  for (let k = 0; k < missing.length; k += 40) {
    const part = missing.slice(k, k + 40); // D1: hasta 100 parámetros por consulta
    const { results } = await c.db
      .prepare(`SELECT type, id, ok, checked, poster FROM titles WHERE (type, id) IN (VALUES ${part.map(() => '(?, ?)').join(', ')})`)
      .bind(...part.flatMap((i) => [i.type, i.id]))
      .all();
    const found = new Map(results.map((r) => [keyOf(r), r]));
    for (const i of part) {
      const r = found.get(keyOf(i)) || { ok: 0, checked: 0, poster: null };
      remember(keyOf(i), r.ok, r.checked, r.poster || null);
      out.set(keyOf(i), { ok: r.ok, checked: r.checked, poster: r.poster || null });
    }
  }
  return out;
}

// Solo los verificados (catálogo, filas, búsqueda). Con disabled (Set de pool IDs) se ocultan además
// los títulos que solo fueron confirmados por una fuente desactivada.
export async function playable(c, items, disabled) {
  if (!items?.length || !c.cfg.onlyPlayable) return items || [];
  const st = await statuses(c, items);
  const trustedDisabled = disabled?.size && c.cfg.quickCheckAddons.every((id) => disabled.has(id));
  return withPosters(
    items.filter((i) => {
      const s = st.get(keyOf(i));
      if (!s || s.ok !== 1 || unreleased(i)) return false;
      if (trustedDisabled && onlyTrusted(s.checked)) return false;
      return true;
    }),
    st,
  );
}

// El póster guardado en titles (en latino, posters.js) en vez del de la fila de Cinemeta (en inglés). Copias: las
// listas vienen de la caché y no se modifican.
export const withPosters = (items, st) =>
  items.map((i) => {
    const p = st.get(keyOf(i))?.poster;
    return p && p !== i.poster ? { ...i, poster: p } : i;
  });

// ---------- Guardar el estado ----------

// Títulos de una fuente de confianza (catálogo o buscador de Nuve+): reproducibles sin verificar. Escribe solo
// los que cambian (los que ya estaban marcados, también los ya revisados con otras fuentes, no gastan escrituras).
export async function trust(c, items) {
  if (!items.length) return;
  const res = await c.db.batch(
    items.map((i) =>
      c.db
        // 05-12: no vuelve a mostrar lo que un play ocultó hace menos de 7 días (Nuve+ dijo que no lo tiene: /dead nv=miss)
        .prepare(`UPDATE titles SET ok = 1, checked = ? WHERE type = ? AND id = ? AND (ok != 1 OR checked < ?) AND NOT (ok = 0 AND checked > ? AND checked < ?) AND ${NOT_FUTURE}`)
        .bind(TRUSTED, i.type, i.id, TRUSTED, Date.now() - 7 * 86400000, TRUSTED, yearNow()),
    ),
  );
  items.forEach((i, n) => {
    // Lo que sigue oculto (no cambió en la base) no pasa a «se puede ver» en la memoria
    if (!res?.[n]?.meta?.changes) return;
    const m = memo.get(keyOf(i));
    if (!(m?.ok === 1 && m.checked >= TRUSTED)) remember(keyOf(i), 1, TRUSTED);
  });
}

export const isTrusted = (c, poolId) => c.cfg.quickCheckAddons.includes(poolId);

// Un play confirmó que funciona (ok 1) o que todos sus enlaces fallan (ok 0). Escribe solo si cambia.
// viaOther: lo reprodujo una fuente que no es de confianza (un título de confianza pasa a ALSO).
export async function setPlayable(c, type, id, ok, viaOther = false) {
  const key = `${type}:${id}`;
  const now = Date.now();
  const r = await c.db
    .prepare(`UPDATE titles SET ok = ?, checked = ? WHERE type = ? AND id = ? AND ok != ?${ok === 1 ? ` AND ${NOT_FUTURE}` : ''}`)
    .bind(ok, now, type, id, ok, ...(ok === 1 ? [yearNow()] : []))
    .run();
  if (r.meta.changes > 0) {
    remember(key, ok, now);
    return true;
  }
  if (ok === 1 && viaOther) {
    const m = memo.get(key);
    if (m?.checked === TRUSTED_ALSO) return false; // ya marcado: ni una lectura
    const u = await c.db
      .prepare('UPDATE titles SET checked = ? WHERE type = ? AND id = ? AND checked >= ? AND checked != ?')
      .bind(TRUSTED_ALSO, type, id, TRUSTED, TRUSTED_ALSO)
      .run();
    remember(key, 1, TRUSTED_ALSO);
    return u.meta.changes > 0;
  }
  return false;
}

async function saveResults(c, results) {
  const now = Date.now();
  // Los que funcionan y aún no están en el catálogo (búsqueda en vivo, descubrimiento) entran ahora
  const fresh = results.filter((r) => r.ok === 1 && r.item.title);
  if (fresh.length) await addTitles(c, fresh.map(({ item: i }) => ({ type: i.type, id: i.id, title: i.title, year: i.year ?? null, poster: i.poster ?? null })));
  const stmts = results.map(({ item, ok }) =>
    item.trusted
      ? // De confianza: solo se anota si otra fuente lo tiene; sigue reproducible igual (no se le cambia ok)
        c.db
          .prepare('UPDATE titles SET checked = ? WHERE type = ? AND id = ? AND checked >= ?')
          .bind(ok === 1 ? TRUSTED_ALSO : ok === 0 ? TRUSTED_ONLY : TRUSTED_RETRY, item.type, item.id, TRUSTED)
      : ok === null
      ? // "No se sabe": no se toca checked → el título sigue en la cola y se reintenta cada verifyStep.
        // Si lleva >3 días sin una verificación exitosa (checked viejo), se oculta (REGLA 2).
        c.db
          .prepare('UPDATE titles SET ok = 0, checked = ? WHERE type = ? AND id = ? AND ok = 1 AND checked < ?')
          .bind(now, item.type, item.id, now - RECHECK_MS - NULL_DEGRADE_MS)
      : // Lo que aún no se estrena queda oculto aunque una fuente diga tenerlo; se vuelve a revisar en RECHECK_MS
        c.db
          .prepare('UPDATE titles SET ok = CASE WHEN year > ? THEN 0 ELSE ? END, checked = ? WHERE type = ? AND id = ?')
          .bind(yearNow(), ok, now, item.type, item.id),
  );
  if (stmts.length) await c.db.batch(stmts);
  for (const { item, ok } of results) {
    if (item.trusted) remember(keyOf(item), 1, ok === 1 ? TRUSTED_ALSO : ok === 0 ? TRUSTED_ONLY : TRUSTED_RETRY);
    else if (ok !== null) remember(keyOf(item), unreleased(item) ? 0 : ok, now);
  }
}

// ---------- Verificar ----------

const CANDIDATES = 3; // enlaces que se prueban por fuente (a la vez)
const CHECK_MS = 8000; // tope por enlace al verificar (las cadenas de redirecciones IPTV tardan 1-4 s)
export const QUICK_CHECK_MS = 4000; // en la búsqueda (el usuario espera)

// El primero que funcione, sin esperar a los demás. Si ninguno: index -1 y todos los resultados.
function firstOk(promises) {
  return new Promise((resolve) => {
    const checks = [];
    let left = promises.length;
    if (!left) resolve({ index: -1, checks });
    promises.forEach((p, i) =>
      p.then((x) => {
        checks[i] = x;
        if (x.ok) resolve({ index: i, checks });
        else if (--left === 0) resolve({ index: -1, checks });
      }),
    );
  });
}

// 1 = se puede reproducir, 0 = no (todos sus enlaces fallan o nadie lo tiene), null = no se sabe.
// Solo fuentes sin límite, todas a la vez; responde con la primera que confirme.
async function checkOne(c, pools, item, checkMs = CHECK_MS, why = []) {
  const { type, id } = item;
  const streamId = type === 'series' ? `${id}:1:1` : id;
  const path = `/stream/${type}/${encodeURIComponent(streamId)}.json`;
  const limited = (p) => c.cfg.playLimitedAddons.includes(p.id);
  const quick = { ...c, cfg: { ...c.cfg, checkTimeoutMs: checkMs } };

  // Sin límite (Addon Latam…): 1 byte de sus mejores enlaces
  const free = async (pool) => {
    // Sin límite que proteger: si está en pausa por lentitud, se prueba igual (la pausa es para no hacer
    // esperar a los play, no para la verificación)
    const account = pool.accounts.find((a) => a.available) || pool.accounts.find((a) => a.manifest);
    if (!account) return why.push(`${pool.id}: sin manifest`), null;
    let streams;
    try {
      // Directo, sin el contador de fallos de la cuenta: una fuente lenta aquí no debe pausarla para los play
      ({ streams = [] } = await fetchJson(`${account.baseUrl}${path}`, c.cfg.listTimeoutMs));
    } catch (err) {
      return why.push(`${pool.id}: lista ${err.message}`), null;
    }
    // Primero los https directos (los que pasan por el servidor del addon redirigen a otro lado, más lento),
    // luego la mejor calidad. Los CANDIDATES a la vez; basta con el primero que funcione
    const own = new URL(account.baseUrl).host;
    const direct = (s) => (/^https:/.test(s.stream.url) && new URL(s.stream.url).host !== own ? 1 : 0);
    let best = streams
      .filter((s) => !s.behaviorHints?.proxyHeaders && streamAllowed(pool, s)) // IPTV excluidos (health.js)
      .map((stream) => ({ stream, info: describe(stream) }))
      .sort((a, b) => direct(b) - direct(a) || b.info.quality - a.info.quality);
    // 07-12: fuentes «+latino» (NoTorrent): la etiqueta no basta, el audio tiene que ser español (audiolang.js)
    if (pool.latinoOnly && best.length) {
      const known = await knownLangs(c, best.map((s) => s.stream.url)).catch(() => new Map());
      best = best.filter((s) => okLang(known.get(s.stream.url)));
    }
    best = best.slice(0, CANDIDATES);
    let { index, checks } = await firstOk(best.map((s) => lightCheck(quick, s.stream, { playlists: true })));
    if (index >= 0 && pool.latinoOnly) {
      const lang = await checkLang(c, best[index].stream.url).catch(() => null);
      if (!okLang(lang)) {
        why.push(`${pool.id}: audio en «${lang}», no latino`);
        best = best.filter((_, i) => i !== index);
        ({ index, checks } = best.length ? await firstOk(best.map((s) => lightCheck(quick, s.stream, { playlists: true }))) : { index: -1, checks: [] });
        // El que quede también se escucha (si no se pudo saber, cuenta como antes)
        if (index >= 0 && !okLang(await checkLang(c, best[index].stream.url).catch(() => null))) return 0;
      }
    }
    if (index >= 0) {
      if (!checks[index].playlist && permanentUrl(checks[index].finalUrl, account.baseUrl)) await saveLink(c, `${type}:${streamId}`, checks[index].finalUrl, pool.id, best[index]).catch(() => {});
      why.push(`${pool.id}: SÍ (${(best[index].stream.name || '').replace(/\s+/g, ' ').slice(0, 40)} · ${String(checks[index].finalUrl || '').slice(0, 60)})`);
      return 1;
    }
    why.push(...checks.map((x) => `${pool.id}: ${x.reason}`));
    return checks.some((x) => x.error || /^HTTP 5/.test(x.reason || '')) ? null : 0;
  };
  // Nunca se le pide nada a las fuentes con límite (Nuve+): sus títulos se marcan con trust()
  // 02-12: las fuentes suspendidas por fallar en varios títulos (srchealth.js) no cuentan para mostrar un título
  const susp = await suspendedIds(c).catch(() => new Set());
  const off = (id) => susp.has(id);
  const tasks = pools.filter((p) => !limited(p) && !p.playOnly && !off(p.id) && p.supports('stream', type, id)).map((p) => free(p).catch(() => null));
  // videoapi.la: si la tiene, es reproducible (1 subpetición, sin reproducciones)
  const vapiTask = off('videoapi.la') ? Promise.resolve(0) : videoapiHas(c, type, streamId).then((ok) => (ok ? (why.push('videoapi.la: SÍ'), 1) : 0)).catch(() => null);
  // Mi fuente (buckets propios): 1 lectura por índice y 1 byte (sin buckets, nada)
  const mineTask = mifuenteCheck(c, type, id).then((ok) => (ok === 1 && why.push('mifuente: SÍ'), ok)).catch(() => null);
  // FuegoCine (02-12): si el índice lo tiene, la lista HLS de Videro (1 subpetición; 0 si no está en su índice)
  const fcTask = off('fuegocine') ? Promise.resolve(0) : fuegocineCheck(c, type, id).then((ok) => (ok === 1 && why.push('fuegocine: SÍ'), ok)).catch(() => null);
  // AnimeAV1 (02-12): si el índice lo tiene, su lista HLS (1–2 subpeticiones; 0 si no es anime de su índice)
  const avTask = off('animeav1') ? Promise.resolve(0) : animeav1Check(c, type, id).then((ok) => (ok === 1 && why.push('animeav1: SÍ'), ok)).catch(() => null);
  // LatAnime (06-12): si el índice lo tiene, Filemoon/Byse hasta su lista HLS (2 subpeticiones, 1 si la página del
  // capítulo está guardada; 0 si no es anime de su índice)
  const laTask = off('latanime') ? Promise.resolve(0) : latanimeCheck(c, type, id).then((ok) => (ok === 1 && why.push('latanime: SÍ'), ok)).catch(() => null);
  // VerCineCalidad (05-12): si el índice lo tiene, su lista HLS de UFOLoad (1 subpetición; 2–4 la 1.ª vez)
  const vcTask = off('vercine') ? Promise.resolve(0) : vercineCheck(c, type, id).then((ok) => (ok === 1 && why.push('vercine: SÍ'), ok)).catch(() => null);
  // AnimeNeon (06-12): igual que LatAnime (Filemoon hasta su lista HLS; 0 si no es anime de su índice)
  const anTask = off('animeneon') ? Promise.resolve(0) : animeneonCheck(c, type, id).then((ok) => (ok === 1 && why.push('animeneon: SÍ'), ok)).catch(() => null);
  // JKAnime y MonosChinos (06-12): igual que LatAnime (Filemoon hasta su lista HLS; 0 si no es anime de sus índices)
  const asTask = animeSitesCheck(c, type, id, off).then((ok) => (ok === 1 && why.push('animesitios: SÍ'), ok)).catch(() => null);
  // Pro Flixs (13-12): si el índice lo tiene, 1 byte de su archivo de Pixeldrain (0 subpeticiones si no está)
  const pxTask = off('proflix') ? Promise.resolve(0) : proflixCheck(c, type, id).then((ok) => (ok === 1 && why.push('proflix: SÍ'), ok)).catch(() => null);
  const all = [...tasks, vapiTask, mineTask, fcTask, vcTask, avTask, laTask, anTask, asTask, pxTask];
  const { index, checks } = await firstOk(all.map((t) => t.then((ok) => ({ ok: ok === 1, value: ok }))));
  if (index >= 0) return 1;
  // NetMirror (solo con audio latino) solo si ninguna otra lo confirmó: así no gasta subpeticiones en lo que ya
  // se sabe reproducible (2, o 4-6 la 1.ª vez)
  // MovieDays (26-12: por Vimeos, como AllCalidad; 1 subpetición a su API cada 12 h por título + 2 a Vimeos)
  const md = off('moviedays') ? 0 : await moviedaysCheck(c, type, id).catch(() => null);
  if (md === 1) return why.push('moviedays: SÍ'), 1;
  if (md === null) why.push('moviedays: no se sabe');
  // AllCalidad (12-12): si lo tiene en latino (su API responde al Worker). El video es Vimeos: no se prueba desde el
  // Worker (como videoapi.la); si luego el play falla en todas las fuentes, /dead lo oculta (REGLA 2). Solo si nadie más
  const ac = off('allcalidad') ? 0 : await allcalidadCheck(c, type, id).catch(() => null);
  if (ac === 1) return why.push('allcalidad: SÍ'), 1;
  if (ac === null) why.push('allcalidad: no se sabe');
  // PlayLatinSRC (15-12): la versión latina existe y la página de Dropload trae el video (2 subpeticiones la 1.ª vez,
  // guardadas, + 1 a Dropload). El video no se prueba desde el Worker (dropcdn da 403 a Cloudflare). Solo si nadie más
  const pls = off('playlatinsrc') ? 0 : await playlatinsrcCheck(c, type, id).catch(() => null);
  if (pls === 1) return why.push('playlatinsrc: SÍ'), 1;
  if (pls === null) why.push('playlatinsrc: no se sabe');
  // embed69 (15-12): tiene versión latina y la página de StreamWish trae el video (1 subpetición la 1.ª vez, guardada,
  // + 1 a StreamWish). El video no se prueba desde el Worker (va atado a quien lo saca). Solo si nadie más
  const e69 = off('embed69') ? 0 : await embed69Check(c, type, id).catch(() => null);
  if (e69 === 1) return why.push('embed69: SÍ'), 1;
  if (e69 === null) why.push('embed69: no se sabe');
  // CineCalidad.am (15-12): como AllCalidad (Vimeos latino, sin «procesando»). Solo si nadie más
  const cca = off('cinecalidadam') ? 0 : await cinecalidadAmCheck(c, type, id, why).catch(() => null);
  if (cca === 1) return why.push('cinecalidadam: SÍ'), 1;
  if (cca === null) why.push('cinecalidadam: no se sabe');
  const nm = off('netmirror') ? 0 : await netmirrorCheck(c, type, id);
  if (nm === 1) return why.push('netmirror: SÍ'), 1;
  if (nm === null) why.push('netmirror: no se sabe');
  return nm === null || md === null || ac === null || pls === null || cca === null || checks.some((x) => x.value === null) ? null : 0;
}

// Verifica hasta BATCH títulos en esta invocación y guarda el resultado
export async function verifyLocal(c, items, checkMs) {
  checkMs = Math.min(10000, Number(checkMs) || CHECK_MS);
  const pools = await getPools(c);
  const results = await Promise.all(
    items.slice(0, BATCH).map(async (item) => {
      const why = [];
      // Sin estrenar: ni se prueba (0 subpeticiones); queda oculto hasta su año
      if (unreleased(item) && !item.trusted) return { item, why: ['aún no se estrena'], ok: 0 };
      return { item, why, ok: await checkOne(c, pools, item, checkMs, why).catch((err) => (why.push(err.message), null)) };
    }),
  );
  await saveResults(c, results);
  // why: por qué no funcionó (diagnóstico)
  return results.map(({ item, ok, why }) => ({ type: item.type, id: item.id, ok, ...(ok === 1 ? {} : { why: why.slice(0, 6) }) }));
}

// Verifica muchos a la vez repartiéndolos en llamadas a sí mismo (cada una con su cupo). Devuelve
// "tipo:id" -> 1 | 0 | null. Sin el binding, verifica BATCH aquí mismo.
//   batch: títulos por llamada (en la búsqueda, pocos: uno lento no atrasa a los demás).
//   waitMs: responde con lo que haya terminado a ese tiempo (lo que se puede reproducir responde rápido; lo
//   que tarda suele ser un servidor caído); lo demás sigue verificándose en segundo plano y queda guardado.
export async function verifyMany(c, items, { batch = BATCH, waitMs = 0, checkMs = CHECK_MS, unsure = null } = {}) {
  const out = new Map();
  if (!items.length) return out;
  const chunks = [];
  for (let k = 0; k < items.length && chunks.length < FANOUT; k += batch) chunks.push(items.slice(k, k + batch));
  const self = c.env.SELF;
  const secret = c.env.INTERNAL_KEY;
  const run = async (chunk, i) => {
    if (!self || !secret) return i === 0 ? verifyLocal(c, chunk, checkMs) : [];
    try {
      const res = await self.fetch('https://self/v1/internal/verify', {
        method: 'POST',
        headers: { 'x-internal-key': secret, 'content-type': 'application/json' },
        body: JSON.stringify({ checkMs, items: chunk.map(({ type, id, title, year, poster, trusted }) => ({ type, id, title, year, poster, trusted })) }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch {
      return [];
    }
  };
  const all = Promise.all(chunks.map((chunk, i) => run(chunk, i).then((list) => list.forEach((r) => {
    out.set(keyOf(r), r.ok);
    if (r.ok === null && unsure) unsure.push(...(r.why || []));
  }))));
  if (!waitMs) await all;
  else {
    c.ctx.waitUntil(all.catch(() => {}));
    await Promise.race([all, new Promise((r) => setTimeout(r, waitMs))]);
  }
  return new Map(out); // copia: lo que llegue después no cambia lo ya respondido
}

// Cron: verifica los títulos nunca verificados o con la verificación vencida (los más atrasados primero, por
// índice: lee solo esas filas). Si no hay ninguno, 1 lectura.
// 26-12 (el usuario: «que todo el catálogo de las fuentes sea reproducible»): un «no se sabe» no cambia `checked`, así que
// los mismos 16 títulos quedaban PRIMEROS en la fila para siempre y nadie más se verificaba (One Piece y miles de animes
// ocultos, «sin revisar», aunque una fuente los tenía). Ahora la fila sigue donde quedó la vuelta anterior
// (state `verify_at`: [checked, type, id] del último mirado) y, al llegar al final, vuelve a empezar: los que no se
// supo esperan su turno como todos. 1 escritura por vuelta con trabajo; mismas lecturas (índice titles_checked)
const CURSOR = 'verify_at';
export async function verifyStep(c) {
  const due = Date.now() - RECHECK_MS;
  const cap = STEP_BATCH * STEP_CALLS;
  const saved = await c.db.prepare('SELECT value FROM state WHERE key = ?').bind(CURSOR).first().catch(() => null);
  let from = null;
  try { from = JSON.parse(saved?.value || 'null'); } catch { /* desde el principio */ }
  // Dos consultas para que el índice (checked, type, id) salte directo al lugar: lo que queda con el mismo `checked` y lo
  // que sigue (una sola con (checked, type, id) > (…) recorría todos los nunca revisados en cada vuelta)
  const next = async (limit, after) => {
    const cols = 'SELECT type, id, year, checked FROM titles WHERE';
    if (!after) return c.db.prepare(`${cols} checked < ? ORDER BY checked, type, id LIMIT ?`).bind(due, limit).all();
    const [ck, type, id] = after;
    const a = ck < due ? (await c.db.prepare(`${cols} checked = ? AND (type, id) > (?, ?) ORDER BY type, id LIMIT ?`).bind(ck, type, id, limit).all()).results : [];
    if (a.length >= limit) return { results: a };
    const b = (await c.db.prepare(`${cols} checked > ? AND checked < ? ORDER BY checked, type, id LIMIT ?`).bind(ck, due, limit - a.length).all()).results;
    return { results: [...a, ...b] };
  };
  let { results } = await next(cap, Array.isArray(from) && from.length === 3 ? from : null);
  let at = results.length === cap ? results[cap - 1] : null;
  if (from && results.length < cap) {
    // Fin de la fila: se sigue desde el principio (sin repetir los de esta vuelta)
    const had = new Set(results.map(keyOf));
    const first = (await next(cap - results.length, null)).results.filter((r) => !had.has(keyOf(r)));
    if (results.length + first.length === cap && first.length) at = first[first.length - 1];
    results = [...results, ...first];
  }
  const cursor = at ? JSON.stringify([at.checked, at.type, at.id]) : null;
  if (cursor !== (saved?.value || null)) {
    await (cursor
      ? c.db.prepare('INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)').bind(CURSOR, cursor)
      : c.db.prepare('DELETE FROM state WHERE key = ?').bind(CURSOR)).run().catch(() => {});
  }
  // Lo que sobra del cupo: los de confianza aún no revisados con otras fuentes (una vez cada uno, por índice).
  // Los que no se supo, de nuevo solo una vez por hora (si no, se repetirían los mismos cada 5 min)
  if (results.length < cap) {
    const retry = new Date().getUTCMinutes() < 5;
    const { results: t } = await c.db
      .prepare(`SELECT type, id, year FROM titles WHERE checked ${retry ? 'IN (?, ?)' : '= ?'} ORDER BY checked LIMIT ?`)
      .bind(...(retry ? [TRUSTED, TRUSTED_RETRY] : [TRUSTED]), cap - results.length)
      .all();
    results.push(...t.map((r) => ({ ...r, trusted: true })));
  }
  if (!results.length) return { skipped: 'todo verificado' };
  // unsure: por qué quedaron sin respuesta (26-12), para verlo en el registro sin adivinar
  const unsure = [];
  const done = await verifyMany(c, results, { batch: STEP_BATCH, unsure });
  const causes = {};
  // Las líneas «SÍ» y las listas normales no explican nada: solo lo que no se supo
  for (const x of unsure) causes[String(x).slice(0, 70)] = (causes[String(x).slice(0, 70)] || 0) + 1;
  const n = (v) => [...done.values()].filter((x) => x === v).length;
  return { revisados: results.length, funcionan: n(1), sinEnlaces: n(0), sinRespuesta: n(null), ...(unsure.length ? { porQue: causes } : {}) };
}

// Diagnóstico (22-11): qué fuente dice «lo tengo» para UN título, en vivo y SIN guardar nada. Nunca le pide nada a Nuve+
// (como la verificación). Como mucho 1 vez por título cada 10 min por instancia
const probeMemo = new Map();
export async function probeTitle(c, type, id) {
  const k = `${type}:${id}`;
  const prev = probeMemo.get(k);
  if (prev && Date.now() - prev.at < 600000) return prev.r;
  const why = [];
  const ok = await checkOne(c, await getPools(c), { type, id }, CHECK_MS, why).catch((err) => (why.push(err.message), null));
  const r = { ok, fuentes: why.slice(0, 12) };
  probeMemo.set(k, { at: Date.now(), r });
  return r;
}
