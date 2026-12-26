import { getConfig } from './config.js';
import { epgmanAdmin, epgmanList, epgmanFile, epgmanImage } from './epgman.js';
import { translateStatus } from './translate.js';
import { createCache, etagOf, sameEtag } from './cache.js';
import { getPools } from './accounts.js';
import { arrangeDay, chileDay, dailyRows, isThemeCatalog, themeCatalogPage } from './daily.js';
import { catalogList, getCatalogPage, getHome, getDetails, saveBackPick, crawlStep, readState, indexStatus, keyArtOld } from './catalog.js';
import { search } from './search.js';
import { hasStrongMatch, liveSearch, LIVE_MIN_RESULTS, rankByTitle } from './live.js';
import { enrichStep, vocabStep } from './enrich.js';
import { harvestStep } from './harvest.js';
import { discoverStep } from './discover.js';
import { posterShapeStep, posterStep } from './posters.js';
import { autoPlay, prepareLinks, reportSeen } from './streams.js';
import { healthStatus, reportHealth, suspendedIds } from './srchealth.js';
import { resolveItems, epgArt } from './resolve.js';
import { nuveCatalogStep, nuveCatalogStatus } from './nuvecat.js';
import { netmirrorCatStep, netmirrorCatStatus, netmirrorCatDue } from './netmirrorcat.js';
import { isVideoapiCatalog, isVideoapiId, videoapiDown, videoapiFixDue, videoapiHealthStep, videoapiInternal, videoapiSearch, videoapiStatus } from './videoapi.js';
import { normalize } from './text.js';
import { mediaPath, proxyMedia } from './media.js';
import { netmirrorReport, netmirrorStatus, netmirrorStep } from './netmirror.js';
import { lamovieReport, lamovieStatus } from './lamovie.js';
import { nasriplayStatus } from './nasriplay.js';
import { peerflixStatus } from './peerflix.js';
import { moviedaysAdmin, moviedaysStatus } from './moviedays.js';
import { mubiplexStatus } from './mubiplex.js';
import { archiveStatus, archiveProbe } from './archive.js';
import { fuegocineStatus, fuegocineStep, fuegocineDue } from './fuegocine.js';
import { animeav1Status, animeav1Step, animeav1Due, animeav1Probe } from './animeav1.js';
import { latanimeStatus, latanimeStep, latanimeDue, latanimeProbe } from './latanime.js';
import { animeneonStatus, animeneonStep, animeneonDue, animeneonProbe } from './animeneon.js';
import { animeSitesStatus, animeSitesStep, animeSitesDue, animeSitesProbe } from './animesitios.js';
import { vercineDue, vercineStatus, vercineStep } from './vercine.js';
import { proflixStatus, proflixStep, proflixDue, proflixProbe } from './proflix.js';
import { allcalidadStatus, allcalidadStep, allcalidadDue, allcalidadProbe, allcalidadWarm } from './allcalidad.js';
import { telegramAdmin } from './telegram.js';
import { nuveAdmin, nuveStatus } from './nuve.js';
import { liveAdmin, liveImage, liveListText } from './livetv.js';
import { simAdmin, simEpgFile, simFile, simListText } from './sim.js';
import { triviaAdmin, triviaText } from './trivia.js';
import { lgUpdateGet, lgUpdateAdmin } from './lgupdate.js';
import { drmCheck, adminToken } from './drmcheck.js';
import { tonplayerStatus } from './tonplayer.js';
import { vidriftReport, vidriftStatus } from './vidrift.js';
import { gnulaReport, gnulaStatus } from './gnula.js';
import { cinecalidadReport, cinecalidadStatus } from './cinecalidad.js';
import { parseEmb, reportEmbeds } from './hosters.js';
import { editImage, editsIndex, editsVersion, withEdit, withEdits } from './edits.js';
import { relatedFor, savedRelated } from './related.js';
import { warmOne, warmStep } from './warm.js';
import { skipGet, skipPost } from './skip.js';
import { spapickGet, spapickPost } from './spapick.js';
import { audiolangDiag, audiolangLastError } from './audiolang.js';
import { isMifuenteCatalog, mifuenteAdmin, mifuenteCatalogPage, mifuenteRows, mifuenteStatus } from './mifuente.js';
import { deviceOf, profileFor, readState as famReadState, famApp, famAdmin, famStateGet, famStatePush, famAvatars, famAvatarImage, famCleanup } from './familias.js';
import { famFeatures, personalHome } from './recomienda.js';
import { top10Candidates } from './top10.js';
import { cinecalidadAmStatus, cinecalidadAmProbe, cinecalidadAmWarm } from './cinecalidadam.js';
import { playlatinsrcStatus, playlatinsrcProbe } from './playlatinsrc.js';
import { embed69Status, embed69Probe } from './embed69.js';
import { relatedTail, tasteOrder } from './searchplus.js';
// Durable Object por el que salen las peticiones a NetMirror (CDN y API, fijado a una región)
export { NetMirrorProxy } from './netmirror.js';
import { onlyTrusted, unreleased, playable, probeTitle, QUICK_CHECK_MS, setPlayable, TRUSTED, statuses, verifyLocal, verifyMany, verifyStep, withPosters } from './verify.js';

// Access-Control-Allow-Origin se añade al final, según la web que pide (ver fetch)
const CORS = {
  'Access-Control-Allow-Headers': 'Content-Type, X-Api-Key, Range, X-Dev, X-Admin, If-None-Match',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Max-Age': '7200', // el navegador no repite la consulta previa (ahorra peticiones)
};

// Webs que pueden usar la API desde el navegador (ALLOWED_ORIGINS). Vacío = cualquiera.
// Las apps (Android/TV) no envían Origin y no se ven afectadas; la propia API siempre puede.
function originAllowed(cfg, origin, reqUrl) {
  return !cfg.allowedOrigins.length || cfg.allowedOrigins.includes(origin) || new URL(reqUrl).origin === origin;
}

// maxAge > 0 permite que el navegador/app reutilice la respuesta sin volver a pedirla (ahorra peticiones)
const json = (body, status = 200, maxAge = 0) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': maxAge ? `public, max-age=${maxAge}` : 'no-store',
    },
  });

const fail = (status, code, message) => json({ error: { code, message } }, status);

// Respuesta con huella (ETag, 22-11, optimización extrema): si la app ya tiene esta misma respuesta guardada, 304 sin
// cuerpo. La app no baja nada, no lee nada y no repinta nada; a la API le cuesta lo mismo (ni lecturas ni escrituras más)
function tagged(req, text, maxAge, etag = etagOf(text)) {
  const head = { ...CORS, 'Cache-Control': maxAge ? `public, max-age=${maxAge}` : 'no-store', ETag: etag };
  if (sameEtag(req, etag)) return new Response(null, { status: 304, headers: head });
  return new Response(text, { status: 200, headers: { ...head, 'Content-Type': 'application/json; charset=utf-8' } });
}

function context(env, ctx) {
  const cfg = getConfig(env);
  return { env, ctx, cfg, db: env.DB, cache: createCache(env.DB, ctx) };
}

// videoapi.la se trata como Nuve+ (excepción de la REGLA 2): su catálogo solo lista lo que tiene video, y su
// CDN responde 403 a Cloudflare, así que verificarlo desde aquí no sirve. Sus filas se muestran completas y al
// instante, sin verificar título por título (0 escrituras); solo se ocultan los que un play ya encontró caídos
// (ok = 0). Con la fuente desactivada en el panel, sus filas salen vacías.
async function videoapiVisible(c, items, disabled) {
  if (disabled?.has('videoapi.la')) return [];
  // 22-11: con videoapi.la caída (videoapiHealthStep) sus títulos no se muestran: no se podrían reproducir (REGLA 2)
  if (items.length && (await videoapiDown(c))) return [];
  if (!c.cfg.onlyPlayable || !items.length) return items;
  const st = await statuses(c, items); // 1 lectura por clave (con memoria)
  return items.filter((i) => {
    const s = st.get(`${i.type}:${i.id}`);
    return !(s?.checked && s.ok === 0);
  });
}

// Un mismo título sale UNA vez. Con el id de IMDb (o el propio de videoapi.la) y con el id propio de una fuente
// (ej. "por_fin_solo_en_casa__2021"): se queda el de IMDb (mejor ficha, todas sus fuentes). Se compara cualquiera
// de sus nombres (español, inglés…) y el año; dos ids propios con el mismo nombre y año, también uno solo.
const canonical = (id) => /^tt\d+$/.test(id) || isVideoapiId(id);
const dupKey = (type, name, year) => `${type}|${normalize(name)}|${year || ''}`;
function dedupe(list) {
  const known = new Set();
  for (const r of list) {
    if (!canonical(r.id)) continue;
    for (const n of [r.title, ...(r._names ? r._names.split(' | ') : [])]) {
      known.add(dupKey(r.type, n, r.year));
      known.add(dupKey(r.type, n, ''));
    }
  }
  return list.filter((r) => {
    if (canonical(r.id)) return true;
    const key = dupKey(r.type, r.title, r.year);
    if (known.has(key) || (!r.year && known.has(dupKey(r.type, r.title, '')))) return false;
    known.add(key);
    return true;
  });
}
const showResults = (list) => dedupe(list).map(({ _names, _es, _tags, _people, ...r }) => r);
// Búsqueda con los nombres y pósters cambiados en /mifuente (edits.js)
const editedResults = (c, list) => withEdits(c, showResults(list));

const HOME_MEMO_MS = 60 * 1000; // inicio ya armado (texto + huella) por instancia
const homeMemo = new Map();
const SEARCH_DONE_MS = 10 * 60 * 1000; // búsquedas completas recordadas en la instancia
const VA_QUICK_MS = 500; // espera a videoapi.la cuando el índice ya encontró bien lo buscado
const searchDone = new Map();
const normalizeQ = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9ñ]+/g, ' ').trim();
const SEARCH_WAIT_MS = 3000; // lo más que espera la 2.ª parte de una búsqueda (búsqueda en vivo, videoapi.la)

async function route(req, c) {
  const url = new URL(req.url);
  const path = url.pathname;
  const q = url.searchParams;
  let m;

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  c.origin = url.origin; // para armar direcciones completas (imágenes subidas en /mifuente)
  if (path === '/' || path === '/app') return Response.redirect(new URL('/app/', url), 302);
  if (!path.startsWith('/v1/')) return fail(404, 'not_found', 'Ruta no encontrada');

  // Proxy de video firmado (ver media.js). Va antes de la API_KEY: la firma ya lo protege
  if ((m = /^\/v1\/media\/([\w-]+)\/([\w-]+)$/.exec(path))) {
    return proxyMedia(c.env, req, m[1], m[2], CORS);
  }

  // Verificación interna (verify.js): el Worker se llama a sí mismo por el service binding SELF. Solo con la
  // clave interna (secreto INTERNAL_KEY), que nunca sale del Worker.
  if (path === '/v1/internal/verify') {
    if (req.method !== 'POST' || !c.env.INTERNAL_KEY || req.headers.get('x-internal-key') !== c.env.INTERNAL_KEY) return fail(404, 'not_found', 'Ruta no encontrada');
    const body = await req.json();
    // Lo corto (el «no lo tengo» de cada fuente) solo en memoria: ver LEAN_MS en cache.js (13-12, escrituras de D1)
    return json(await verifyLocal({ ...c, cache: createCache(c.env.DB, c.ctx, { lean: true }) }, body.items || [], body.checkMs));
  }
  // videoapi.la (videoapi.js): una página de su catálogo o una búsqueda, con el cupo de esta invocación
  if (path === '/v1/internal/videoapi') {
    if (req.method !== 'POST' || !c.env.INTERNAL_KEY || req.headers.get('x-internal-key') !== c.env.INTERNAL_KEY) return fail(404, 'not_found', 'Ruta no encontrada');
    return json(await videoapiInternal(c, await req.json()));
  }
  // Una vuelta de verificación a pedido (la misma del cron), para la primera pasada del catálogo
  if (path === '/v1/internal/verify-pass') {
    if (!c.env.INTERNAL_KEY || req.headers.get('x-internal-key') !== c.env.INTERNAL_KEY) return fail(404, 'not_found', 'Ruta no encontrada');
    return json(await verifyStep(c));
  }
  // Una ficha armada de antemano (warm.js): la llama el cron, con el cupo de subpeticiones de esta invocación
  if (path === '/v1/internal/warm') {
    if (req.method !== 'POST' || !c.env.INTERNAL_KEY || req.headers.get('x-internal-key') !== c.env.INTERNAL_KEY) return fail(404, 'not_found', 'Ruta no encontrada');
    const body = await req.json();
    return json(await warmOne(c, body.type === 'series' ? 'series' : 'movie', String(body.id || '')));
  }
  // FuegoCine (fuegocine.js): un paso del índice TMDB → Videro; lo llama el cron con el cupo de esta invocación
  if (path === '/v1/internal/fuegocine') {
    if (req.method !== 'POST' || !c.env.INTERNAL_KEY || req.headers.get('x-internal-key') !== c.env.INTERNAL_KEY) return fail(404, 'not_found', 'Ruta no encontrada');
    return json(await fuegocineStep(c));
  }
  // AllCalidad (allcalidad.js, 12-12): suma al catálogo los títulos latinos de su listado que falten; lo llama el cron
  if (path === '/v1/internal/allcalidad') {
    if (req.method !== 'POST' || !c.env.INTERNAL_KEY || req.headers.get('x-internal-key') !== c.env.INTERNAL_KEY) return fail(404, 'not_found', 'Ruta no encontrada');
    return json(await allcalidadStep(c));
  }
  // Catálogo de Netflix y Prime a D1 (netmirrorcat.js): suma por TMDB lo que falte; lo llama el cron
  if (path === '/v1/internal/netmirrorcat') {
    if (req.method !== 'POST' || !c.env.INTERNAL_KEY || req.headers.get('x-internal-key') !== c.env.INTERNAL_KEY) return fail(404, 'not_found', 'Ruta no encontrada');
    return json(await netmirrorCatStep(c));
  }
  // AnimeAV1 (animeav1.js): suma al catálogo los animes del índice que falten; lo llama el cron
  if (path === '/v1/internal/animeav1') {
    if (req.method !== 'POST' || !c.env.INTERNAL_KEY || req.headers.get('x-internal-key') !== c.env.INTERNAL_KEY) return fail(404, 'not_found', 'Ruta no encontrada');
    return json(await animeav1Step(c));
  }
  // LatAnime (latanime.js): suma al catálogo los animes de su índice que falten; lo llama el cron
  if (path === '/v1/internal/latanime') {
    if (req.method !== 'POST' || !c.env.INTERNAL_KEY || req.headers.get('x-internal-key') !== c.env.INTERNAL_KEY) return fail(404, 'not_found', 'Ruta no encontrada');
    return json(await latanimeStep(c));
  }
  // Pro Flixs (proflix.js, 13-12): suma al catálogo los títulos de su índice que falten; lo llama el cron
  if (path === '/v1/internal/proflix') {
    if (req.method !== 'POST' || !c.env.INTERNAL_KEY || req.headers.get('x-internal-key') !== c.env.INTERNAL_KEY) return fail(404, 'not_found', 'Ruta no encontrada');
    return json(await proflixStep(c));
  }
  // VerCineCalidad (vercine.js, 26-12): suma al catálogo los títulos de su índice que falten; lo llama el cron
  if (path === '/v1/internal/vercine') {
    if (!c.env.INTERNAL_KEY || req.headers.get('x-internal-key') !== c.env.INTERNAL_KEY) return fail(404, 'not_found', 'Ruta no encontrada');
    return json(await vercineStep(c).catch((err) => ({ error: err.message })));
  }
  // AnimeNeon (animeneon.js): lo mismo con su índice
  if (path === '/v1/internal/animeneon') {
    if (req.method !== 'POST' || !c.env.INTERNAL_KEY || req.headers.get('x-internal-key') !== c.env.INTERNAL_KEY) return fail(404, 'not_found', 'Ruta no encontrada');
    return json(await animeneonStep(c));
  }
  // JKAnime y MonosChinos (animesitios.js): lo mismo con sus índices (de a un sitio por vuelta)
  if (path === '/v1/internal/animesitios') {
    if (req.method !== 'POST' || !c.env.INTERNAL_KEY || req.headers.get('x-internal-key') !== c.env.INTERNAL_KEY) return fail(404, 'not_found', 'Ruta no encontrada');
    return json(await animeSitesStep(c));
  }
  // Un paso del índice a pedido (el mismo del cron): recorre catálogos y marca lo de Nuve+ (verify.js)
  if (path === '/v1/internal/crawl') {
    if (!c.env.INTERNAL_KEY || req.headers.get('x-internal-key') !== c.env.INTERNAL_KEY) return fail(404, 'not_found', 'Ruta no encontrada');
    return json(await crawlStep(c, await readState(c.db)));
  }
  // Prueba de un manifiesto/segmento DRM desde los nodos de Cloudflare (ver drmcheck.js)
  if (path === '/v1/internal/drmcheck') return drmCheck(c, req);
  // Siembra del token admin para drmcheck (requiere API_KEY; una sola vez)
  if (path === '/v1/internal/admin-token') return adminToken(c, req);

  // Fotos de la programación propia (epgman.js): públicas, llevan versión
  if ((m = /^\/v1\/epgman\/img\/(\d+)$/.exec(path))) return epgmanImage(c, Number(m[1]), Number(q.get('v')) || 0);

  // Clave opcional: cabecera X-Api-Key o ?key=
  if (c.cfg.apiKey && req.headers.get('x-api-key') !== c.cfg.apiKey && q.get('key') !== c.cfg.apiKey) {
    return fail(401, 'unauthorized', 'API key inválida');
  }
  // CineCalidad.am y PlayLatinSRC (15-12): diagnóstico de un título. /v1/cinecalidadam?type=movie&id=tt… (o series, tt…:t:c)
  if (path === '/v1/cinecalidadam') {
    return json(await cinecalidadAmProbe(c, url.searchParams.get('type') === 'series' ? 'series' : 'movie', String(url.searchParams.get('id') || '').slice(0, 40)));
  }
  if (path === '/v1/embed69') {
    return json(await embed69Probe(c, url.searchParams.get('type') === 'series' ? 'series' : 'movie', String(url.searchParams.get('id') || '').slice(0, 40)));
  }
  if (path === '/v1/playlatinsrc') {
    return json(await playlatinsrcProbe(c, url.searchParams.get('type') === 'series' ? 'series' : 'movie', String(url.searchParams.get('id') || '').slice(0, 40)));
  }
  // AllCalidad: diagnóstico paso a paso de un título (tmdb → buscar → player → códigos). /v1/allcalidad?type=movie&id=tt…
  if (path === '/v1/allcalidad') {
    return json(await allcalidadProbe(c, url.searchParams.get('type') === 'series' ? 'series' : 'movie', String(url.searchParams.get('id') || '')));
  }
  // AnimeAV1: diagnóstico de un título (1–2 subpeticiones; con la clave de la API, como todo /v1)
  if (path === '/v1/animeav1') {
    return json(await animeav1Probe(c, url.searchParams.get('type') === 'movie' ? 'movie' : 'series', String(url.searchParams.get('id') || '')));
  }

  // archive.org: diagnóstico de un título (la búsqueda la 1.ª vez + 1 byte). /v1/archive?type=movie&id=tt…
  if (path === '/v1/archive') {
    return json(await archiveProbe(c, url.searchParams.get('type') === 'series' ? 'series' : 'movie', String(url.searchParams.get('id') || '').slice(0, 40)));
  }
  // Pro Flixs: diagnóstico de un título (0–1 subpetición: 1 byte del archivo). /v1/proflix?type=movie&id=tt…
  if (path === '/v1/proflix') {
    return json(await proflixProbe(c, url.searchParams.get('type') === 'series' ? 'series' : 'movie', String(url.searchParams.get('id') || '').slice(0, 40)));
  }

  // LatAnime: diagnóstico de un título (1–3 subpeticiones; devuelve la dirección del video entera para probarla desde
  // otra conexión). /v1/latanime?type=series&id=tt…:1:3
  // AnimeNeon: diagnóstico de un título (0–4 subpeticiones). /v1/animeneon?type=series&id=tt…:1:3
  if (path === '/v1/animeneon') {
    return json(await animeneonProbe(c, url.searchParams.get('type') === 'movie' ? 'movie' : 'series', String(url.searchParams.get('id') || '')));
  }
  // JKAnime y MonosChinos: qué tiene cada sitio para un título (0–4 subpeticiones). /v1/animesitios?type=series&id=tt…:1:3
  if (path === '/v1/animesitios') {
    return json(await animeSitesProbe(c, url.searchParams.get('type') === 'movie' ? 'movie' : 'series', String(url.searchParams.get('id') || '')));
  }
  if (path === '/v1/latanime') {
    return json(await latanimeProbe(c, url.searchParams.get('type') === 'movie' ? 'movie' : 'series', String(url.searchParams.get('id') || ''), String(url.searchParams.get('code') || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 64)));
  }

  // Estado guardado de UN título (22-11, para saber por qué aparece): ok, cuándo se revisó y si es «de confianza» (catálogo
  // de Nuve+). 1 lectura por clave primaria. /v1/titlestate?type=series&id=tt…
  if (path === '/v1/titlestate') {
    const type = q.get('type') === 'series' ? 'series' : 'movie';
    const row = await c.db.prepare('SELECT type, id, title, year, ok, checked FROM titles WHERE type = ? AND id = ?').bind(type, q.get('id') || '').first();
    if (!row) return json({ found: false });
    const kind = row.checked >= TRUSTED ? { [TRUSTED]: 'nuve', [TRUSTED + 1]: 'nuve+otra', [TRUSTED + 2]: 'solo-nuve', [TRUSTED + 3]: 'nuve-sin-saber' }[row.checked] || 'nuve(?)' : null;
    // ?probar=1: qué fuente dice «lo tengo» ahora mismo (sin guardar nada; 1 vez por título cada 10 min)
    const probe = q.get('probar') === '1' ? await probeTitle(c, type, row.id) : undefined;
    // 08-12: &guardar=1 deja visible un título oculto si la prueba de ahora confirmó video (REGLA 2; 1 escritura)
    if (probe?.ok === 1 && row.ok === 0 && q.get('guardar') === '1') { await setPlayable(c, type, row.id, 1); row.ok = 1; }
    return json({ found: true, ...row, origen: kind, revisado: row.checked && row.checked < TRUSTED ? new Date(row.checked).toISOString() : null, probe });
  }

  if (path === '/v1/status') {
    const [pools, index, saved] = await Promise.all([
      getPools(c),
      indexStatus(c),
      c.db.prepare('SELECT pool, COUNT(*) as n FROM saved_links GROUP BY pool').all().then((r) => r.results),
    ]);
    const savedMap = new Map(saved.map((r) => [r.pool, r.n]));
    const sources = pools.map((p) => ({ ...p.status(), savedLinks: savedMap.get(p.id) || 0 }));
    // NetMirror apagada (NETMIRROR_ENABLED = "0"): no aparece en la lista de fuentes
    if (c.cfg.netmirrorEnabled) sources.push({ ...(await netmirrorStatus(c)), savedLinks: 0 });
    if (c.cfg.nasriplayEnabled) sources.push({ ...nasriplayStatus(c), savedLinks: 0 });
    if (c.cfg.tonplayerEnabled) sources.push({ ...tonplayerStatus(c), savedLinks: 0 });
    if (c.cfg.vidriftEnabled) sources.push({ ...(await vidriftStatus(c)), savedLinks: 0 });
    if (c.cfg.gnulaEnabled) sources.push({ ...(await gnulaStatus(c)), savedLinks: 0 });
    if (c.cfg.cinecalidadEnabled) sources.push({ ...(await cinecalidadStatus(c)), savedLinks: 0 });
    if (c.cfg.lamovieEnabled) sources.push({ ...(await lamovieStatus(c)), savedLinks: 0 });
    if (c.cfg.peerflixEnabled) sources.push({ ...peerflixStatus(c), savedLinks: 0 });
    if (c.cfg.moviedaysEnabled) sources.push({ ...(await moviedaysStatus(c)), savedLinks: 0 });
    if (c.cfg.mubiplexEnabled) sources.push({ ...mubiplexStatus(c), savedLinks: 0 });
    if (c.cfg.archiveEnabled) sources.push({ ...archiveStatus(c), savedLinks: 0 });
    if (c.cfg.fuegocineEnabled) sources.push({ ...(await fuegocineStatus(c)), savedLinks: 0 });
    if (c.cfg.animeav1Enabled) sources.push({ ...(await animeav1Status(c)), savedLinks: 0 });
    if (c.cfg.latanimeEnabled) sources.push({ ...(await latanimeStatus(c)), savedLinks: 0 });
    if (c.cfg.animeneonEnabled) sources.push({ ...(await animeneonStatus(c)), savedLinks: 0 });
    if (c.cfg.vercineEnabled) sources.push({ ...(await vercineStatus(c)), savedLinks: 0 });
    if (c.cfg.proflixEnabled) sources.push({ ...(await proflixStatus(c)), savedLinks: 0 });
    if (c.cfg.allcalidadEnabled) sources.push({ ...(await allcalidadStatus(c)), savedLinks: 0 });
    if (c.cfg.cinecalidadAmEnabled) sources.push({ ...cinecalidadAmStatus(c), savedLinks: 0 });
    if (c.cfg.playlatinsrcEnabled) sources.push({ ...playlatinsrcStatus(c), savedLinks: 0 });
    if (c.cfg.embed69Enabled) sources.push({ ...embed69Status(c), savedLinks: 0 });
    sources.push(...(await animeSitesStatus(c)).filter((s) => s.available));
    if (c.cfg.nuveDevice) sources.unshift({ ...(await nuveStatus(c)), savedLinks: 0 });
    const mine = await mifuenteStatus(c); // solo si hay buckets agregados
    if (mine) sources.unshift({ ...mine, savedLinks: 0 });
    await videoapiDown(c).catch(() => {}); // estado al día para mostrarlo
    sources.push({ ...videoapiStatus(c), savedLinks: 0 });
    // Catálogo de Nuve+ guardado en D1 (nuvecat.js): cuánto lleva bajado
    const nuveCatalog = c.cfg.nuveCatalog ? await nuveCatalogStatus(c).catch(() => null) : null;
    const netmirrorCatalog = c.cfg.netmirrorCatalog ? await netmirrorCatStatus(c).catch(() => null) : null;
    return json({ ok: true, index, nuveCatalog, netmirrorCatalog, traduccion: translateStatus(), fuentesSalud: await healthStatus(c).catch(() => ({})), sources, savedLinksTotal: saved.reduce((s, r) => s + r.n, 0) });
  }

  // Mi fuente (mifuente.js): la página /mifuente administra los buckets propios. POST con cuerpo text/plain (sin
  // consulta previa CORS). Sin clave propia (pedido del usuario): solo la API key, como el resto
  // Nuve+ (nuve.js): guardar la cuenta que usa la app, sin entrar a Cloudflare. Nunca devuelve el enlace
  // MovieDays (moviedays.js): guardar la clave del usuario (cifrada en D1). Nunca la devuelve
  if (path === '/v1/moviedays') {
    if (req.method !== 'POST') return fail(405, 'method', 'Usa POST');
    const r = await moviedaysAdmin(c, await req.json().catch(() => null));
    return json(r.body, r.status);
  }

  // Telegram (telegram.js): la página /telegram guarda la sesión de la API; la app pide aquí que se apruebe su
  // propio inicio de sesión (cada equipo con su sesión). El video nunca pasa por la API
  // Familias y perfiles (familias.js, 14-12; ver PERFILES.md). La app se identifica con X-Dev; el panel, con X-Admin
  if (path === '/v1/fam') {
    if (req.method !== 'POST') return fail(405, 'method', 'Usa POST');
    const r = await famApp(c, req, await req.json().catch(() => null));
    return json(r.body, r.status);
  }
  if (path === '/v1/fam/state') {
    if (req.method === 'POST') {
      const r = await famStatePush(c, req, await req.json().catch(() => null), famFeatures(c));
      return json(r.body, r.status);
    }
    const r = await famStateGet(c, req, q);
    return r.text ? tagged(req, r.text, 0, r.etag) : json(r.body, r.status);
  }
  if (path === '/v1/fam/avatars') {
    const text = await famAvatars(c);
    return tagged(req, text, 300);
  }
  if ((m = /^\/v1\/fam\/avatar\/(\d+)$/.exec(path))) return famAvatarImage(c, Number(m[1]), Number(q.get('v')) || 0);
  if (path === '/v1/famadmin') {
    if (req.method !== 'POST') return fail(405, 'method', 'Usa POST');
    const r = await famAdmin(c, req, await req.json().catch(() => null));
    return json(r.body, r.status);
  }

  if (path === '/v1/telegram') {
    if (req.method !== 'POST') return fail(405, 'method', 'Usa POST');
    const r = await telegramAdmin(c, await req.json().catch(() => null));
    return json(r.body, r.status);
  }

  if (path === '/v1/nuve') {
    if (req.method !== 'POST') return fail(405, 'method', 'Usa POST');
    const r = await nuveAdmin(c, await req.json().catch(() => null));
    return json(r.body, r.status);
  }

  // Actualizaciones de la app de LG (lgupdate.js): la TV pregunta qué versión instalar (la más nueva; sin aprobar desde el 19-12)
  if (path === '/v1/lgupdate') {
    if (req.method === 'POST') {
      const r = await lgUpdateAdmin(c, await req.json().catch(() => null));
      return json(r.body, r.status);
    }
    return json(await lgUpdateGet(c, q.get('full') === '1'));
  }

  // Trivia (trivia.js, 08-12): la página /trivia edita las preguntas; /v1/trivia las entrega a la app con huella
  if (path === '/v1/trivia') {
    if (req.method === 'POST') {
      const r = await triviaAdmin(c, await req.json().catch(() => null));
      return json(r.body, r.status);
    }
    const { text, etag } = await triviaText(c);
    return tagged(req, text, 300, etag);
  }
  // Programación propia (epgman.js, 09-12): se edita en /epg; Pages la entrega a la app en /epg/m/<id>.json
  if (path === '/v1/epgman') {
    if (req.method === 'POST') {
      const r = await epgmanAdmin(c, await req.json().catch(() => null));
      return json(r.body, r.status);
    }
    return json(await epgmanList(c, q.get('full') === '1'));
  }
  if ((m = /^\/v1\/epgman\/([a-z0-9-]+)\.json$/.exec(path))) {
    const f = await epgmanFile(c, m[1]);
    if (!f) return fail(404, 'not_found', 'No existe esa guía');
    return tagged(req, f.text, 60, f.etag);
  }
  // En vivo (livetv.js): la página /tv agrega canales m3u8; /v1/live los lista para la app. No son IPTV (REGLA 3)
  if (path === '/v1/tv') {
    if (req.method !== 'POST') return fail(405, 'method', 'Usa POST');
    const r = await liveAdmin(c, await req.json().catch(() => null));
    return json(r.body, r.status);
  }
  if (path === '/v1/live') {
    // Con huella (ETag): si la app ya tiene esta misma lista guardada, 304 sin cuerpo (17-11). Cloudflare puede
    // volver «débil» la huella al comprimir, por eso se compara sin el «W/»
    const { text, etag } = await liveListText(c, url.origin);
    return tagged(req, text, 60, etag);
  }
  // Canales simulados 24/7 (sim.js): creados o editados desde /tv; Pages Functions los sirve en /sim/<id>.json y /epg/s/<id>.json
  if (path === '/v1/sim') {
    if (req.method === 'POST') {
      const r = await simAdmin(c, await req.json().catch(() => null));
      return json(r.body, r.status);
    }
    const { text, etag } = await simListText(c);
    return tagged(req, text, 60, etag);
  }
  if ((m = /^\/v1\/sim\/([a-z0-9-]+)\.epg\.json$/.exec(path))) {
    const f = await simEpgFile(c, m[1]);
    if (!f) return fail(404, 'not_found', 'No existe esa guía simulada');
    return tagged(req, f.text, 60, f.etag);
  }
  if ((m = /^\/v1\/sim\/([a-z0-9-]+)\.json$/.exec(path))) {
    const f = await simFile(c, m[1]);
    if (!f) return fail(404, 'not_found', 'No existe ese canal simulado en la base');
    return tagged(req, f.text, 60, f.etag);
  }
  // Imagen de fondo de un canal en vivo (subida desde /tv). Se guarda un año en la caché del equipo (lleva versión)
  const liveImg = /^\/v1\/live\/img\/(\d+)$/.exec(path);
  if (liveImg) return liveImage(c, Number(liveImg[1]), Number(url.searchParams.get('v')) || 0);
  // Logo blanco de un canal en vivo (PNG subido desde /tv; va al lado de "ESTÁS VIENDO"). Igual que la imagen de fondo
  const liveWlogo = /^\/v1\/live\/wlogo\/(\d+)$/.exec(path);
  if (liveWlogo) return liveImage(c, Number(liveWlogo[1]), Number(url.searchParams.get('v')) || 0, 'wlogo');
  // El mismo logo blanco en vector (SVG, 07-12)
  const liveWsvg = /^\/v1\/live\/wsvg\/(\d+)$/.exec(path);
  if (liveWsvg) return liveImage(c, Number(liveWsvg[1]), Number(url.searchParams.get('v')) || 0, 'wsvg');
  // Logo normal SUBIDO de un canal en vivo (desde /tv, 09-11; le gana al logo por dirección). Igual que la imagen de fondo
  const liveLogo = /^\/v1\/live\/logo\/(\d+)$/.exec(path);
  if (liveLogo) return liveImage(c, Number(liveLogo[1]), Number(url.searchParams.get('v')) || 0, 'logo');

  // Imagen subida en /mifuente para cambiar el póster, el fondo o el logo de un título (edits.js, 19-11)
  if ((m = /^\/v1\/edit\/img\/(movie|series)\/(tt\d+|va-(?:movie|tv|anime|novel|wwe)-\d+)\/(poster|background|logo)$/.exec(path))) return editImage(c, m[1], m[2], m[3], Number(q.get('v')) || 0);

  // Diagnóstico de la app (1.9.195): por qué una fuente de la búsqueda en vivo falló o tardó en un equipo real
  // (GnulaHD/NetMirror no se pueden probar desde aquí igual que desde la casa). La app solo avisa cuando algo falla.
  // Se guardan los últimos 30 (1 escritura por aviso); ?list=1 los muestra
  if (path === '/v1/diag') {
    // Los cierres de la app (1.9.229) van en su propia lista: así los avisos de búsqueda no los empujan fuera
    const crash = q.get('src') === 'cierre';
    if (q.get('list') === '1') {
      const [items, crashes, stalls, tiempos] = await Promise.all(['diag:app', 'diag:cierre', 'diag:pegada', 'diag:tiempos'].map((k) => c.cache.get(k).then((r) => r?.value || []).catch(() => [])));
      return json({ resumen: timingSummary(tiempos), tiempos, items, crashes, stalls });
    }
    // Tiempos de la app (1.9.253, pedido del usuario: «reportes de todo: cuánto se demora en abrir cada ficha, en
    // reproducir cada título…»): la app manda los suyos juntos (como mucho 1 envío cada 3 min por equipo); se guardan
    // los últimos 500, 14 días (1 lectura y 1 escritura por envío). ?list=1 trae además un resumen por tipo
    if (q.get('src') === 'tiempos') {
      const body = req.method === 'POST' ? await req.text().catch(() => '') : '';
      let report = null;
      // 12-12: hasta 80.000 letras (los reportes «reproducir» lentos traen ahora los tiempos de red: `red`); antes, un
      // paquete de más de 40.000 se cortaba, no se podía leer y se perdía entero
      try { report = body ? JSON.parse(body.slice(0, 80000)) : null; } catch { report = null; }
      const evs = Array.isArray(report?.events) ? report.events.slice(0, 60) : [];
      if (!evs.length) return json({ ok: true });
      const device = String(report.device || '').slice(0, 80);
      const v = String(q.get('v') || '').slice(0, 20);
      const add = evs.filter((e) => e && typeof e === 'object' && typeof e.k === 'string')
        .map((e) => ({ ...e, at: new Date(Number(e.t) || Date.now()).toISOString(), t: undefined, device, v, ...(report.weak ? { weak: true } : {}) }));
      const cur = (await c.cache.get('diag:tiempos').catch(() => null))?.value || [];
      await c.cache.set('diag:tiempos', [...add.reverse(), ...cur].slice(0, 500), 14 * 24 * 3600 * 1000);
      return json({ ok: true });
    }
    // Trabadas viendo una película o serie (app 1.9.241, pedido del usuario: «saber por qué se pegan tanto»): cada
    // envío trae varias juntas (la app manda como mucho 1 por minuto); se guardan los últimos 100 envíos, 14 días
    if (q.get('src') === 'pegada') {
      const body = req.method === 'POST' ? await req.text().catch(() => '') : '';
      let report = null;
      try { report = body ? JSON.parse(body.slice(0, 20000)) : null; } catch { report = null; }
      const cur = (await c.cache.get('diag:pegada').catch(() => null))?.value || [];
      const item = { at: new Date().toISOString(), msg: String(q.get('msg') || '').slice(0, 300), v: String(q.get('v') || '').slice(0, 20), ...(report ? { report } : {}) };
      await c.cache.set('diag:pegada', [item, ...cur].slice(0, 100), 14 * 24 * 3600 * 1000);
      return json({ ok: true });
    }
    const key = crash ? 'diag:cierre' : 'diag:app';
    const cur = (await c.cache.get(key).catch(() => null))?.value || [];
    // Cierre con reporte completo (1.9.230, pedido del usuario: «que se envíe a la nube el problema con log y todo»):
    // llega por POST (error entero, pantallas, equipo, memoria y el registro de la app); se guardan los últimos 20
    const body = crash && req.method === 'POST' ? await req.text().catch(() => '') : '';
    let report = null;
    if (body) { try { report = JSON.parse(body.slice(0, 60000)); } catch { report = { raw: body.slice(0, 60000) }; } }
    const msg = String(report?.error || q.get('msg') || '').slice(0, crash || q.get('src') === 'reproducir' ? 1500 : 700); // 13-12: «reproducir» trae todas las fuentes probadas
    const item = { at: new Date().toISOString(), src: String(q.get('src') || '').slice(0, 30), msg, v: String(q.get('v') || report?.version || '').slice(0, 20), ...(report ? { report } : {}) };
    if (item.src) await c.cache.set(key, [item, ...cur].slice(0, crash ? 20 : 30), (crash ? 30 : 7) * 24 * 3600 * 1000);
    return json({ ok: true });
  }

  // Resultados que la app encontró directamente en las fuentes (búsqueda en vivo, 1.9.192): nombre/año/imagen → IMDb
  if (path === '/v1/resolve') {
    if (req.method !== 'POST') return fail(405, 'method', 'Usa POST');
    const body = await req.json().catch(() => null);
    return json(await resolveItems(c, body?.items));
  }
  // Fotos de películas de la guía de En vivo que no traen imagen (09-12; lo pide epg/movieart.js)
  if (path === '/v1/epgart') {
    if (req.method !== 'POST') return fail(405, 'method', 'Usa POST');
    const body = await req.json().catch(() => null);
    return json(await epgArt(c, body?.items));
  }

  if (path === '/v1/mifuente') {
    if (req.method !== 'POST') return fail(405, 'method', 'Usa POST');
    const body = await req.json().catch(() => null);
    const r = await mifuenteAdmin(c, body);
    return json(r.body, r.status);
  }

  // Fuentes desactivadas por el usuario (panel de la web): se excluyen del catálogo y del play
  const disabledList = (q.get('disabled') || '').split(',').map((x) => x.trim()).filter(Boolean);
  let disabled = disabledList.length ? new Set(disabledList) : undefined;

  if (path === '/v1/home') {
    // El inicio YA ARMADO como texto, 60 s por instancia (22-11, optimización extrema): antes, en cada pedido se revisaba
    // fila por fila qué se puede ver, se ponían los cambios de /mifuente y se convertía todo a texto. Un cambio de
    // /mifuente cambia la versión de los cambios (editsVersion, revisada como mucho cada 15 s) y con eso la memoria ya
    // no sirve: el cambio se ve igual que antes. Lo que deja de poder verse (REGLA 2) sale en ≤ 60 s
    // 02-12: filas largas como Netflix (30 títulos aunque la app pida 20; ≤ 40). v=2: app 1.9.314+ (Destacados del día)
    const limit = Math.min(40, Math.max(30, Number(q.get('limit')) || 30));
    const hv = Number(q.get('v')) || 1;
    const v2 = hv === 2;
    const v3 = hv >= 3; // 14-12: app 1.9.449+ / LG 1.11.31+: nombres finales de la API y plataformas ya juntas (daily.js)
    const memoKey = `${chileDay()}|${v3 ? 3 : v2 ? 2 : 1}|${limit}|${disabledList.slice().sort().join(',')}|${await editsVersion(c).catch(() => '')}`;
    // Perfiles (familias.js + recomienda.js, 14-12): con ?p=<perfil> y el equipo identificado (X-Dev), el inicio armado
    // para ese perfil encima del de todos. Sin historial suficiente o sin acceso, el de todos
    const pid = q.get('p');
    const personal = async (memo) => {
      if (!pid) return null;
      const dev = await deviceOf(c, req).catch(() => null);
      const prof = dev ? await profileFor(c, dev, pid, q.get('t')).catch(() => null) : null;
      if (!prof || prof.locked) return null;
      const { s, ver } = await famReadState(c, prof.id);
      return personalHome(c, prof.id, s, ver, memo.rows, memo.etag, disabled, { name: prof.house || prof.isDevice ? '' : prof.name, v3 }).catch((e) => { console.error('[perfil]', e.message); return null; });
    };
    const hit = homeMemo.get(memoKey);
    if (hit && Date.now() - hit.at < HOME_MEMO_MS) {
      const own = await personal(hit);
      return own ? tagged(req, own.text, 0, own.etag) : tagged(req, hit.text, 300, hit.etag);
    }
    // 02-12 (pedido del usuario: «Netflix lo cambia cada día»): además de las filas de siempre, las del día (daily.js:
    // temas y nuevos lanzamientos, ya solo con lo que se puede ver), y cada día otra mezcla y otro orden
    const day = chileDay();
    // 14-12 (el usuario: «que el top10 tenga sustento»): el Top 10 sale del Top 10 oficial de Netflix en Chile y de lo
    // que ven 2+ hogares en la app (top10.js; armado 1 vez al día para todos)
    const [rows, themes, top] = await Promise.all([getHome(c, 20), dailyRows(c, day).catch(() => []), top10Candidates(c, day).catch(() => null)]);
    const visible = (list) => Promise.all(
      list.map(async (r) => ({ ...r, items: await (isVideoapiCatalog(r.id) ? videoapiVisible(c, r.items, disabled) : playable(c, r.items, disabled)) })),
    );
    const [live, liveThemes, chileTop] = await Promise.all([visible(rows), visible(themes), top?.items?.length ? playable(c, top.items, disabled) : []]);
    // Mi fuente (lo agregado a mano en /mifuente). Ya salen solo los verificados (ok = 1, leído de D1:
    // no pasan por la memoria de playable, que en otra instancia podía tenerlos aún como ocultos). Sin nada, 0 lecturas
    const mine = disabled?.has('mifuente') ? [] : await mifuenteRows(c).catch(() => []);
    // Un título no se repite en las filas del tema (sí puede estar en populares y en su tema, como en Netflix, pero no
    // en dos temas a la vez)
    const used = new Set();
    const themed = liveThemes.map((r) => ({ ...r, items: r.items.filter((i) => !used.has(i.id) && used.add(i.id)) }));
    const dayRows = arrangeDay({ mine: mine.filter((r) => r.items.length), base: live.filter((r) => r.items.length), themes: themed, v2, v3, chileTop }, limit, day);
    // Nombre y póster cambiados a mano en /mifuente (edits.js; en memoria: 0 lecturas si no hay cambios)
    const out = await Promise.all(dayRows.map(async (r) => ({ ...r, items: await withEdits(c, r.items) })));
    const text = JSON.stringify({ rows: out });
    const memo = { text, etag: etagOf(text), at: Date.now(), rows: out };
    if (homeMemo.size > 16) homeMemo.clear();
    homeMemo.set(memoKey, memo);
    const own = await personal(memo);
    return own ? tagged(req, own.text, 0, own.etag) : tagged(req, text, 300, memo.etag);
  }

  if (path === '/v1/catalogs') return json({ catalogs: await catalogList(c) }, 200, 3600);

  if ((m = /^\/v1\/catalogs\/([^/]+)$/.exec(path))) {
    const catId = decodeURIComponent(m[1]);
    if (isThemeCatalog(catId)) {
      const pg = await themeCatalogPage(c, catId);
      if (!pg) return fail(404, 'not_found', 'Catálogo no encontrado');
      return json({ ...pg, items: await withEdits(c, await playable(c, pg.items, disabled)) }, 200, 600);
    }
    if (isMifuenteCatalog(catId)) { const pg = await mifuenteCatalogPage(c, catId); return json({ ...pg, items: await withEdits(c, pg.items) }, 200, 60); }
    const page = await getCatalogPage(c, catId, Number(q.get('page')) || 1);
    if (!page) return fail(404, 'not_found', 'Catálogo no encontrado');
    const items = isVideoapiCatalog(page.id) ? await videoapiVisible(c, page.items, disabled) : await playable(c, page.items, disabled);
    return json({ ...page, items: await withEdits(c, items) }, 200, 600);
  }

  if (path === '/v1/search') {
    const type = { movies: 'movie', movie: 'movie', series: 'series' }[q.get('type')] || undefined;
    const limit = Math.min(100, Number(q.get('limit')) || 30);
    const query = q.get('q') || '';
    // 21-11 (pedido del usuario: «arregla full la rapidez»): la búsqueda completa de lo mismo se recuerda 10 min en la
    // instancia: repetirla (otro equipo, volver a escribir lo mismo) responde al instante, sin consultas
    const memoKey = `${type || ''}|${limit}|${normalizeQ(query)}|${disabled ? [...disabled].sort().join(',') : ''}`;
    // 14-12 (como Netflix, searchplus.js): tras un título que calza, sus títulos relacionados; un tema («terror»), en el
    // orden de los gustos del perfil o equipo que busca (p + X-Dev)
    const plus = async (results, topical, corrected) => (topical
      ? tasteOrder(c, req, q.get('p'), q.get('t'), results, [query, corrected])
      : relatedTail(c, [query, corrected], results, disabled)).catch(() => results);
    const memoHit = searchDone.get(memoKey);
    if (memoHit && Date.now() - memoHit.at < SEARCH_DONE_MS) {
      // REGLA 2: lo que un play dio por caído desde entonces no sale (misma lectura de estados que una búsqueda normal;
      // lo de videoapi.la no está en titles y va como vino)
      const st = c.cfg.onlyPlayable ? await statuses(c, memoHit.results.filter((r) => !String(r.id).startsWith('va'))) : null;
      const alive = st ? memoHit.results.filter((r) => String(r.id).startsWith('va') || st.get(`${r.type}:${r.id}`)?.ok === 1 && !unreleased(r)) : memoHit.results;
      const results = await editedResults(c, await plus(alive, memoHit.topical, memoHit.corrected));
      if (q.get('stream') === '1') {
        return new Response(`${JSON.stringify({ query, corrected: memoHit.corrected, results, more: false })}\n`, {
          headers: { ...CORS, 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'public, max-age=300' },
        });
      }
      return json({ query, corrected: memoHit.corrected, results }, 200, 300);
    }
    // 22-11 (optimización extrema): parte ANTES del índice, a la vez (antes recién después del índice y de leer los
    // estados: su espera se sumaba a la del índice). Mismo pedido, mismos resultados
    // videoapi.la se consulta siempre (1 llamada interna, en memoria 30 min): su catálogo no está en el índice.
    // Lo que encuentra se muestra directo (excepción de la REGLA 2), sin escribir nada
    const withVa = query.trim().length >= 3 && !disabled?.has('videoapi.la');
    const vaP = withVa
      ? videoapiSearch(c, query, type ? [type] : ['movie', 'series']).then((l) => videoapiVisible(c, l.map(({ trusted, ...i }) => i), disabled)).catch(() => [])
      : Promise.resolve([]);
    const found = { ...(await search(c, query, { type, limit })) }; // copia: el resultado vive en la memoria del buscador
    // Solo lo que se puede reproducir (verify.js): lo ya verificado sale al instante; lo que nunca se verificó
    // se verifica ahora (en paralelo) y se agrega solo si funciona
    const k = (r) => `${r.type}:${r.id}`;
    const st = await statuses(c, found.results);
    // Pósters en latino (posters.js), de la misma lectura
    found.results = withPosters(found.results, st);
    const only = c.cfg.onlyPlayable;
    const trustedDisabled = disabled?.size && c.cfg.quickCheckAddons.every((id) => disabled.has(id));
    const okAndVisible = (r) => { const s = st.get(k(r)); return s?.ok === 1 && !unreleased(r) && !(trustedDisabled && onlyTrusted(s.checked)); };
    const local = { ...found, results: only ? found.results.filter(okAndVisible) : found.results };
    const pending = only ? found.results.filter((r) => !st.get(k(r))?.checked).slice(0, 20) : [];
    // Poco en el índice, o solo coincidencias flojas: se busca en vivo en Cinemeta, TMDB y las fuentes (como
    // Stremio)
    const needsLive = local.results.length < LIVE_MIN_RESULTS || local.partial || !hasStrongMatch([query, local.corrected], local.results);
    const more = needsLive || pending.length > 0 || withVa;
    // wait=<ms> (app 1.9.193): la app muestra todo junto y no quiere esperar los 3 s; lo que tarde más sigue de fondo y
    // queda guardado (índice, memoria) para la próxima vez, igual que antes
    const waitMs = Math.max(500, Math.min(SEARCH_WAIT_MS, Number(q.get('wait')) || SEARCH_WAIT_MS));
    const complete = async () => {
      // Tope de espera para la 2.ª parte: lo que tarde más sigue en segundo plano y queda guardado (índice,
      // memoria), así la misma búsqueda lo trae al instante la próxima vez
      let late = false; // algo no alcanzó a llegar: no se recuerda la respuesta (está incompleta)
      const upTo = (p, empty, ms = waitMs) => {
        c.ctx.waitUntil(Promise.resolve(p).catch(() => {}));
        return Promise.race([p, new Promise((r) => setTimeout(() => ((late = true), r(empty)), ms))]);
      };
      // Si el índice ya encontró bien lo buscado, videoapi.la (su catálogo no está en el índice) no hace esperar más de
      // VA_QUICK_MS: lo que traiga después queda en su memoria para la próxima vez (21-11, «arregla full la rapidez»)
      const [verified, live, va] = await Promise.all([
        // Lo sin verificar tampoco hace esperar si el índice ya encontró bien lo buscado (la verificación sigue de fondo
        // y lo que funcione sale la próxima vez)
        upTo(verifyMany(c, pending, { batch: 2, waitMs: waitMs, checkMs: QUICK_CHECK_MS }), new Map(), needsLive ? waitMs : Math.min(waitMs, VA_QUICK_MS)),
        needsLive ? upTo(liveSearch(c, query, type).catch(() => []), []) : [],
        upTo(vaP, [], needsLive ? waitMs : Math.min(waitMs, VA_QUICK_MS)),
      ]);
      // Lo del índice en su orden (ya pondera la popularidad), con lo recién verificado en su lugar
      const index = only ? found.results.filter((r) => okAndVisible(r) || verified.get(k(r)) === 1) : found.results;
      if (!needsLive && !va.length) return remember(index);
      const seen = new Set(index.map(k));
      const extra = [...live, ...va].filter((r) => !seen.has(k(r)) && seen.add(k(r)));
      // 20-11: el nombre en latino de TMDB (si llegó) también para lo que el índice tenía en inglés («Home Alone» →
      // «Mi pobre angelito»); así se ordena y se muestra con el nombre que se buscó
      const es = new Map(live.filter((r) => r._es).map((r) => [k(r), r.title]));
      const named = (r) => (es.has(k(r)) && es.get(k(r)) !== r.title ? { ...r, title: es.get(k(r)), _names: `${r._names || ''} | ${r.title}` } : r);
      // Todo lo que encontró videoapi.la va en la respuesta (no se corta en limit)
      return remember(rankByTitle([query, local.corrected], [...index, ...extra].map(named), { keepAll: !!found.topical }).slice(0, limit + va.length));
      function remember(results) {
        // Incompleta (algo no alcanzó a llegar): se recuerda solo 1 min (lo que faltaba sigue de fondo y queda en sus memorias)
        if (searchDone.size >= 300) searchDone.delete(searchDone.keys().next().value);
        searchDone.set(memoKey, { at: Date.now() - (late ? SEARCH_DONE_MS - 60000 : 0), results, corrected: local.corrected, topical: !!found.topical });
        return results;
      }
    };
    // stream=1 (la web): en la misma petición, primero lo del índice (al instante) y luego, en otra línea, lo
    // de la búsqueda en vivo. Sin stream=1 (apps): todo junto en un JSON, como siempre.
    if (q.get('stream') === '1') {
      const { readable, writable } = new TransformStream();
      const out = writable.getWriter();
      const line = (obj) => out.write(new TextEncoder().encode(`${JSON.stringify(obj)}\n`));
      c.ctx.waitUntil(
        (async () => {
          await line({ query, corrected: local.corrected, results: await editedResults(c, local.results), more });
          // Segunda parte: TODOS los resultados (lo recién verificado y lo de la búsqueda en vivo, que puede
          // parecerse más que lo del índice); la web reemplaza la lista
          if (more) await line({ more: false, replace: true, results: await editedResults(c, await plus(await complete().catch(() => local.results), found.topical, local.corrected)) });
          await out.close();
        })().catch(() => out.abort()),
      );
      return new Response(readable, {
        headers: { ...CORS, 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'public, max-age=300' },
      });
    }
    const results = await plus(more ? await complete().catch(() => local.results) : local.results, found.topical, local.corrected);
    return json({ query, corrected: local.corrected, results: await editedResults(c, results) }, 200, 300);
  }

  // «Omitir intro» (skip.js, 02-12): tiempos de intro, resumen y créditos de un capítulo (bases públicas + lo que la app
  // aprende escuchando). GET al empezar un capítulo; POST con las huellas del sonido (solo mientras falte aprender)
  if (path === '/v1/skip') {
    if (req.method === 'POST') {
      const text = await req.text().catch(() => '');
      let body = null;
      try { body = text.length <= 150000 ? JSON.parse(text) : null; } catch { body = null; }
      return json(body ? await skipPost(c, body) : { ok: false });
    }
    const r = await skipGet(c, q);
    return r.error ? fail(400, 'bad_request', 'Falta el id de IMDb') : json(r);
  }

  // Idioma real del audio de un enlace de NoTorrent (audiolang.js, 07-12): diagnóstico
  if (path === '/v1/audiolang') {
    const url = q.get('url');
    if (!url && q.get('id')) {
      const { latinoLinks } = await import('./streams.js');
      return json({ links: await latinoLinks(c, q.get('type') || 'movie', q.get('id')).catch((e) => String(e?.message || e)), lastError: audiolangLastError() });
    }
    if (!url) return json({ lastError: audiolangLastError() });
    return json({ ...(await audiolangDiag(c, url, q.get('probar') === '1')), lastError: audiolangLastError() });
  }

  // ¿Cuál «Spanish» de NetMirror es la latina? (spapick.js, 07-12): GET lo ya decidido; POST con ~1 min de audio de
  // cada pista (una vez en la vida por título, lo transcribe Workers AI y se guarda para todos)
  if (path === '/v1/spapick') {
    if (req.method === 'POST') {
      const text = await req.text().catch(() => '');
      let body = null;
      try { body = text.length <= 7_000_000 ? JSON.parse(text) : null; } catch { body = null; }
      return json(body ? await spapickPost(c, body) : { ok: false });
    }
    const r = await spapickGet(c, q);
    return r.error ? fail(400, 'bad_request', 'Falta la clave') : json(r);
  }

  // Cambios hechos en /mifuente (21-11): qué títulos y cuándo. La app lo consulta al abrir una ficha, el catálogo o la
  // búsqueda (máx. 1 vez cada 20 s) y borra lo que tenga guardado de los que cambiaron. 0 lecturas casi siempre (memoria)
  if (path === '/v1/edits') {
    return new Response(JSON.stringify(await editsIndex(c)), { headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
  }

  // Fichas por adelantado (22-11, el usuario: «en fichas no visitadas sigue siendo lentito»; eligió «pedirlas antes»): al
  // llegar a una fila, la app pide de una vez las fichas de las tarjetas que se ven (?ids=movie:tt1,series:tt2…, hasta 12)
  // y al hacer clic ya están en el equipo. Solo las YA ARMADAS (el cron las arma de antemano, warm.js); las que falten se
  // arman de fondo (hasta 2 por pedido) para la próxima vez. Consumo: 1 petición por fila visitada, 1 lectura de D1 con
  // todas las claves juntas (0 si están en memoria), 0 subpeticiones salvo las ≤ 2 que se arman de fondo
  if (path === '/v1/details') {
    const ids = (q.get('ids') || '').split(',').map((x) => x.trim()).filter((x) => /^(movie|series):[^:,]+$/.test(x)).slice(0, 12);
    const keys = ids.map((x) => `meta:es5:${x}`);
    const got = ids.length ? await c.cache.getMany(keys) : new Map();
    const items = {};
    const missing = [];
    for (let i = 0; i < ids.length; i++) {
      const d = got.get(keys[i])?.value;
      if (d && d.related?.length) {
        items[ids[i]] = d;
        // 15-12: armada antes de la carátula sin texto (keyArt, portada del celular): se entrega igual y se rearma de fondo
        if (keyArtOld(ids[i].split(':')[1], d)) missing.push(ids[i]);
      } else missing.push(ids[i]);
    }
    await Promise.all(Object.keys(items).map(async (k) => {
      const d = { ...(await withEdit(c, items[k])) }; // copia: no se toca la guardada en memoria
      if (d.related?.length) d.related = await withEdits(c, d.related);
      items[k] = d;
    }));
    if (missing.length && c.ctx?.waitUntil) {
      // 09-12: las que faltan se arman ENTERAS (ficha + sugerencias, como el cron) en una llamada a sí mismo cada una
      // (con su propio cupo de subpeticiones), hasta 3; sin SELF, solo la ficha como antes (hasta 2)
      const self = c.env.SELF, secret = c.env.INTERNAL_KEY;
      for (const k of missing.slice(0, self && secret ? 3 : 2)) {
        const [t, id] = k.split(':');
        if (!/^tt\d+$/.test(id)) continue;
        c.ctx.waitUntil(self && secret
          ? self.fetch('https://self/v1/internal/warm', { method: 'POST', headers: { 'x-internal-key': secret, 'content-type': 'application/json' }, body: JSON.stringify({ type: t, id }) }).catch(() => {})
          : getDetails(c, t, id).catch(() => {}));
      }
    }
    return json({ items }, 200, 300);
  }

  // Ficha
  if ((m = /^\/v1\/(movies|series)\/([^/]+)$/.exec(path))) {
    // Con lo cambiado a mano en /mifuente encima (edits.js); una ficha cambiada se guarda poco en el equipo
    const dtype = m[1] === 'movies' ? 'movie' : 'series';
    // 22-11 (el usuario: «la ficha tarda mucho en abrir»): la ficha y sus sugerencias guardadas se leen A LA VEZ (antes una
    // detrás de otra: desde Chile cada lectura de D1 es un viaje a EE. UU., ~150–300 ms). Mismas lecturas, menos espera
    const relP = savedRelated(c, dtype, m[2]).catch(() => null);
    const details = await withEdit(c, await getDetails(c, dtype, m[2]));
    // Sugerencias SIEMPRE listas en la ficha (22-11, el usuario: «esto lo debe tener ya listo la API, el esfuerzo de la app
    // debe ser nulo»). Casi siempre ya vienen (el cron las arma de antemano, related.js); si no, se arman aquí antes de
    // responder (una vez por título: ≤ 23 subpeticiones) y quedan guardadas
    // 22-11: las guardadas sin las candidatas de TMDB (antes de hoy) se rearman de fondo la primera vez que se pide la ficha
    const relSaved = details ? (details.id === m[2] && details.type === dtype ? await relP : await savedRelated(c, details.type, details.id).catch(() => null)) : null;
    if (details && ((details.related?.length || 0) < 12 || !relSaved?.cands)) {
      const fresh = await relatedFor(c, details.type, details.id, details.genres || []).catch(() => []);
      if (fresh.length >= (details.related?.length || 0)) details.related = fresh;
    }
    if (details?.related?.length) details.related = await withEdits(c, details.related); // con nombre y póster cambiados
    return details ? tagged(req, JSON.stringify(details), details.edited ? 60 : 3600) : fail(404, 'not_found', 'Título no encontrado');
  }

  // Sugerencias de una ficha (1.9.269, related.js): saga, recomendadas y parecidas de TMDB que se pueden ver
  if ((m = /^\/v1\/(movies|series)\/([^/]+)\/related$/.exec(path))) {
    const list = await relatedFor(c, m[1] === 'movies' ? 'movie' : 'series', m[2]);
    return json({ related: await withEdits(c, list) }, 200, 3600);
  }

  // Fondo elegido (1.9.222, pedido del usuario: «la elección debe compartirse entre equipos, para siempre»): el
  // primer equipo que elige el fondo con lo importante a la derecha lo avisa; queda guardado para siempre y la ficha lo
  // entrega a todos (backPick). Solo se acepta un fondo de la propia ficha. Consumo: 1 lectura + 1–2 escrituras por
  // título, una sola vez en la vida (si ya hay uno, 0 escrituras)
  if ((m = /^\/v1\/(movies|series)\/([^/]+)\/backpick$/.exec(path))) {
    const type = m[1] === 'movies' ? 'movie' : 'series';
    return json({ ok: await saveBackPick(c, type, m[2], q.get('u') || '', q.get('force') === '1') });
  }

  // La web probó TODOS los enlaces y ninguno reprodujo (ej. videoapi.la, que el Worker no puede verificar): el
  // título se oculta al instante (REGLA 2). Películas y el 1.er episodio de una serie (lo que se verifica)
  if ((m = /^\/v1\/(movies|series)\/([^/]+)\/dead(?:\/(\d+)\/(\d+))?$/.exec(path))) {
    const [, kind, titleId, season, episode] = m;
    const type = kind === 'series' ? 'series' : 'movie';
    if (type === 'movie' || (season === '1' && episode === '1')) {
      // 21-11: un título del catálogo de Nuve+ (de confianza) no se esconde por un aviso: el fallo puede ser del equipo
      // (ej. AV1 sin decodificador) y no del título. 1 lectura por aviso (pasa poco)
      // 05-12 (app 1.9.364, «Los padrinos mágicos»: en el catálogo de Nuve+ pero Nuve+ y todas las demás dijeron «no lo
      // tengo»): si el equipo avisa que Nuve+ RESPONDIÓ que no lo tiene (nv=miss: no es una falla del equipo), se oculta
      // igual (REGLA 2). El catálogo de Nuve+ no lo vuelve a mostrar por 7 días (trust en verify.js)
      // 11-12: igual para el catálogo de Netflix/Prime (netmirrorcat.js, de confianza): si la app avisa que NetMirror
      // RESPONDIÓ que no lo tiene (nm=miss) y ninguna otra fuente tampoco, se oculta (REGLA 2); una falla del equipo no.
      const row = await c.db.prepare('SELECT checked FROM titles WHERE type = ? AND id = ?').bind(type, titleId).first();
      if (!(row && row.checked >= TRUSTED) || q.get('nv') === 'miss' || q.get('nm') === 'miss') { await setPlayable(c, type, titleId, 0); homeMemo.clear(); }
    }
    return json({ ok: true });
  }

  // Cada verificación de un enlace es una reproducción de la cuenta: solo play verifica.
  //   prepare: opcional, al quedarse en la ficha. Solo pide la lista de enlaces (no gasta reproducciones).
  //   play:    al tocar Reproducir. Verifica el mejor enlace (1 reproducción) y lo entrega listo;
  //            con attempt=N pasa a la alternativa N (se verifica solo entonces).
  if (
    (m = /^\/v1\/(movies)\/([^/]+)\/(prepare|play|seen)$/.exec(path)) ||
    (m = /^\/v1\/(series)\/([^/]+)\/(prepare|play|seen)\/(\d+)\/(\d+)$/.exec(path))
  ) {
    const [, kind, titleId, action, season, episode] = m;
    const type = kind === 'series' ? 'series' : 'movie';
    const id = type === 'series' ? `${titleId}:${season}:${episode}` : titleId;
    const list = (k) => (q.get(k) || '').split(',').map((x) => x.trim()).filter(Boolean);
    const device = { codecs: list('codecs'), maxq: Number(q.get('maxq')) || 0, kbps: Number(q.get('kbps')) || 0, uhd: list('uhd') };
    // Fuentes suspendidas solas (srchealth.js): no se ofrecen al reproducir (en memoria: 0 lecturas casi siempre)
    const susp = await suspendedIds(c);
    if (susp.size) disabled = new Set([...(disabled || []), ...susp]);
    // Fuentes pausadas solo en este título (FUENTES_PAUSADAS_EN, 14-12): no se ofrecen al reproducir ni al preparar
    const paused = c.cfg.pausedIn.get(titleId);
    if (paused) disabled = new Set([...(disabled || []), ...paused]);
    if (action === 'prepare') return json(await prepareLinks(c, type, id, { disabled }));
    // La app avisa qué fuente lo reprodujo y cuáles no lo tenían (1.9.191): sirve a los demás equipos (reportSeen)
    if (action === 'seen') {
      if (q.get('won') || list('miss').length) await reportSeen(c, type, id, { won: q.get('won') || null, miss: list('miss') });
      // REGLA 6 (02-12): códigos de los videos en su servidor (emb) y los que ya no existen (embdead)
      if (list('emb').length || list('embdead').length) await reportEmbeds(c, type, id, { found: parseEmb(list('emb')), dead: parseEmb(list('embdead')) });
      // 02-12: fuentes que fallaron DE VERDAD en este título (404, caída; no por internet) → se suspenden solas si
      // fallan en varios títulos distintos (srchealth.js). Un éxito borra su cuenta
      if (q.get('won') || list('broken').length) await reportHealth(c, titleId, { worked: q.get('won') || null, broken: list('broken') });
      return json({ ok: true });
    }
    // Navegador (envía Origin o Sec-Fetch-Site): se prefiere https, que no necesita el proxy
    const web = Boolean(req.headers.get('origin') || req.headers.get('sec-fetch-site'));
    // ext=1: la web tiene la extensión que pone el Referer de NetMirror (netmirror.js); sin ella, NetMirror va al final.
    // nm=1: la app de Android sabe sacar NetMirror desde el teléfono
    // nmerr: por qué falló NetMirror en el teléfono en el intento anterior (solo al registro, para diagnosticar)
    if (q.get('nmerr')) {
      console.log('[netmirror] app', type, id, c.colo || '', q.get('nmerr').slice(0, 200));
      // Los fallos reales se ven en /v1/status (fuente netmirror, recentErrors)
      c.ctx.waitUntil(netmirrorReport(c, type, id, q.get('nmerr')).catch(() => {}));
    }
    // vrerr: por qué VidRift no dio el video en el teléfono (se ve en /v1/status, fuente vidrift)
    if (q.get('vrerr')) c.ctx.waitUntil(vidriftReport(c, type, id, q.get('vrerr')).catch(() => {}));
    // gnerr: por qué GnulaHD no dio el video en el teléfono (se ve en /v1/status, fuente gnula)
    if (q.get('gnerr')) c.ctx.waitUntil(gnulaReport(c, type, id, q.get('gnerr')).catch(() => {}));
    // ccerr: por qué CineCalidad (Filemoon) no dio el video en el teléfono (se ve en /v1/status, fuente cinecalidad)
    if (q.get('ccerr')) c.ctx.waitUntil(cinecalidadReport(c, type, id, q.get('ccerr')).catch(() => {}));
    // lmerr: por qué LaMovie no dio el torrent dual en el teléfono (/v1/status, fuente lamovie)
    if (q.get('lmerr')) c.ctx.waitUntil(lamovieReport(c, type, id, q.get('lmerr')).catch(() => {}));
    // np=1: el cliente (app/web) sabe sacar NasriPlay desde el dispositivo (el servidor no alcanza nsrplay)
    // pf=1: la app de Android sabe reproducir torrents de Peerflix desde el teléfono (Torrent.kt)
    // nv=1: la app le pide los enlaces a Nuve+ desde la casa (Nuve.kt); sin nv=1 (la web) no hay Nuve+
    // vr=1: la app de Android saca VidRift (audio dual) desde el teléfono (VidRift.kt)
    // vrfirst=1: ese equipo pidió probar VidRift antes que Nuve+ (Configuración de la app)
    // gn=1: la app busca en GnulaHD y saca el enlace latino desde el teléfono (Gnula.kt)
    // lm=1: la app busca en LaMovie y saca el magnet dual latino 1080p desde el teléfono (LaMovie.kt)
    // tp=1: el cliente sabe abrir TONPlayer (hoy ninguno: la app y la web mandaban np=1 y recibían un TONPlayer que no
    // sabían abrir, y ese intento fallaba siempre)
    // Preparación de la ficha (prep=1, sin hs=1): AllCalidad se resuelve de fondo para que al tocar Reproducir ya
    // esté guardado y aparezca desde la 1.ª vez (allcalidad.js, 12-12)
    if (q.get('prep') === '1' && !(Number(q.get('hs')) >= 1)) { allcalidadWarm(c, type, id); cinecalidadAmWarm(c, type, id); }
    const r = await autoPlay(c, type, id, { ...device, web, ext: q.get('ext') === '1', app: q.get('nm') === '1', np: q.get('np') === '1', pf: q.get('pf') === '1', nv: q.get('nv') === '1', vr: q.get('vr') === '1', vrfirst: q.get('vrfirst') === '1', gn: q.get('gn') === '1', cc: q.get('cc') === '1', lm: q.get('lm') === '1', va: q.get('va') === '1', md: q.get('md') === '1', tg: Number(q.get('tg')) || 0, hs: Number(q.get('hs')) || 0, pin: q.get('pin') === '1', fresh: q.get('fresh') === '1', tp: q.get('tp') === '1', prefer: q.get('prefer') || undefined, attempt: Number(q.get('attempt')) || 0, disabled });
    if (!r) {
      // Todas las cuentas en pausa: se dice cuándo vuelven (sin gastar nada más)
      const accounts = (await getPools(c)).flatMap((p) => p.accounts);
      if (accounts.length && accounts.every((a) => !a.available)) {
        const min = Math.ceil((Math.min(...accounts.map((a) => a.pausedUntil)) - Date.now()) / 60000);
        return fail(503, 'limited', `Las cuentas llegaron a su límite de reproducciones. Vuelve a intentarlo en ${min} min.`);
      }
      if (c.needsUpdate) return fail(503, 'update', 'Actualiza la app para ver este título');
      return fail(503, 'unavailable', 'No hay ningún enlace funcionando ahora mismo');
    }
    if (q.get('redirect') === '1') return new Response(null, { status: 302, headers: { ...CORS, Location: r.url, 'Cache-Control': 'no-store' } });
    // proxyUrl: alternativa para la web, solo si el CDN no permite CORS (no se usa en Android)
    return json({ ...r, validForSec: Math.round(c.cfg.playReuseMs / 1000), proxyUrl: await mediaPath(c.env, r.url) });
  }



  return fail(404, 'not_found', 'Ruta no encontrada');
}

export default {
  async fetch(req, env, ctx) {
    const c = context(env, ctx);
    c.colo = req.cf?.colo || null; // nodo de Cloudflare que atiende (para los registros: una fuente puede fallar solo en uno)
    const origin = req.headers.get('origin');
    // Otra web usando la API: se rechaza antes de hacer nada (no gasta fuentes ni D1)
    if (origin && !originAllowed(c.cfg, origin, req.url)) return fail(403, 'forbidden_origin', 'Origen no permitido');
    let res;
    try {
      res = await route(req, c);
    } catch (err) {
      console.error('[error]', err.stack || err);
      res = fail(500, 'internal', 'Error interno');
    }
    res = new Response(res.body, res); // cabeceras editables (también en redirecciones)
    res.headers.set('Access-Control-Allow-Origin', origin || '*');
    res.headers.append('Vary', 'Origin');
    // Nodo de Cloudflare que atendió (22-11): la app lo manda en sus reportes de tiempos para saber si a Chile la
    // atiende Santiago u otra ciudad (en el plan gratis a veces es São Paulo o Miami). 0 lecturas, 0 escrituras
    if (c.colo) res.headers.set('X-Colo', c.colo);
    return res;
  },

  // Cron: avanza el índice de búsqueda, lo enriquece (enrich.js) y limpia la caché vencida.
  // Si el índice está al día y no hay títulos en cola, termina tras una lectura (regla de consumo mínimo).
  async scheduled(event, env, ctx) {
    const c = context(env, ctx);
    // NetMirror (netmirror.js): refresca la URL de la API /newtv/ (1-2 subpeticiones cada 6 h; las demás vueltas, nada)
    const nm = await netmirrorStep(c).catch((err) => ({ error: err.message }));
    if (!nm.skipped) console.log('[netmirror]', JSON.stringify(nm));
    // Catálogo de Nuve+ a D1 (nuvecat.js, pedido del usuario 17-11): 3 páginas por vuelta hasta completarlo; luego,
    // las novedades una vez al día. Nunca videos ni enlaces
    const nc = await nuveCatalogStep(c).catch((err) => ({ error: err.message }));
    if (!nc.skipped) console.log('[catálogo Nuve+]', JSON.stringify(nc));
    // Catálogo de Netflix y Prime a D1 por TMDB (netmirrorcat.js, 11-12): de a ~20 títulos por vuelta hasta completarlo;
    // luego las novedades una vez al día. 0 subpeticiones a NetMirror (la app lo reproduce desde la casa)
    // 13-12: cada 15 min (antes cada 5) y con await (antes la promesa siempre contaba como «hay trabajo»): cada título
    // nuevo son ~6 escrituras de D1 (título, buscador, cola, confianza…) y junto al resto pasaba las 100.000 del día
    const slow = new Date(event.scheduledTime).getUTCMinutes() % 15 < 5;
    if (slow && c.env.SELF && env.INTERNAL_KEY && (await netmirrorCatDue(c).catch(() => false))) {
      const mc = await c.env.SELF.fetch('https://self/v1/internal/netmirrorcat', { method: 'POST', headers: { 'x-internal-key': env.INTERNAL_KEY } })
        .then((r) => r.json()).catch((err) => ({ error: err.message }));
      if (!mc.skipped) console.log('[catálogo Netflix/Prime]', JSON.stringify(mc));
    }
    // ¿videoapi.la contesta? (22-11): si se cae, sus filas y su búsqueda se esconden hasta que vuelva. 1 subpetición
    const va = await videoapiHealthStep(c).catch((err) => ({ error: err.message }));
    if (va.changed || va.error || !va.up) console.log('[videoapi.la]', JSON.stringify(va));
    // FuegoCine (02-12): índice TMDB → Videro de a poco. Solo con algo pendiente (1 lectura si no); el trabajo va en
    // una llamada a sí mismo (1 subpetición de esta vuelta; adentro, ≤ 17 con su propio cupo)
    if (c.env.SELF && env.INTERNAL_KEY && (await fuegocineDue(c).catch(() => false))) {
      const fc = await c.env.SELF.fetch('https://self/v1/internal/fuegocine', { method: 'POST', headers: { 'x-internal-key': env.INTERNAL_KEY } })
        .then((r) => r.json()).catch((err) => ({ error: err.message }));
      console.log('[fuegocine]', JSON.stringify(fc));
    }
    // AllCalidad (12-12): suma al catálogo los títulos latinos de su listado que falten (1 página de 16 por vuelta,
    // emparejados por nombre+año e IMDb con TMDB; el video es Vimeos, se confía y /dead oculta si falla, REGLA 2)
    // 13-12: también cada 15 min (2–3 escrituras de D1 por título de la página, ver arriba)
    if (slow && c.env.SELF && env.INTERNAL_KEY && (await allcalidadDue(c).catch(() => false))) {
      const ac = await c.env.SELF.fetch('https://self/v1/internal/allcalidad', { method: 'POST', headers: { 'x-internal-key': env.INTERNAL_KEY } })
        .then((r) => r.json()).catch((err) => ({ error: err.message }));
      console.log('[allcalidad]', JSON.stringify(ac));
    }
    // videoapi.la (26-12): los títulos que quedaron con su id propio aunque sí tienen IMDb (una sola pasada; después 1 lectura)
    if (c.env.SELF && env.INTERNAL_KEY && (await videoapiFixDue(c).catch(() => false))) {
      const vf = await c.env.SELF.fetch('https://self/v1/internal/videoapi', { method: 'POST', headers: { 'x-internal-key': env.INTERNAL_KEY, 'content-type': 'application/json' }, body: JSON.stringify({ op: 'fix' }) })
        .then((r) => r.json()).catch((err) => ({ error: err.message }));
      console.log('[videoapi ids]', JSON.stringify(vf));
    }
    // AnimeAV1 (02-12): suma al catálogo los animes de su índice que falten (de a 8 por vuelta; 1 lectura si no hay nada)
    if (c.env.SELF && env.INTERNAL_KEY && (await animeav1Due(c).catch(() => false))) {
      const av = await c.env.SELF.fetch('https://self/v1/internal/animeav1', { method: 'POST', headers: { 'x-internal-key': env.INTERNAL_KEY } })
        .then((r) => r.json()).catch((err) => ({ error: err.message }));
      console.log('[animeav1]', JSON.stringify(av));
    }
    // VerCineCalidad (26-12): su catálogo por IMDb, de a 12 títulos por vuelta (1 lectura si no hay nada pendiente)
    if (c.env.SELF && env.INTERNAL_KEY && (await vercineDue(c).catch(() => false))) {
      const vc = await c.env.SELF.fetch('https://self/v1/internal/vercine', { method: 'POST', headers: { 'x-internal-key': env.INTERNAL_KEY } })
        .then((r) => r.json()).catch((err) => ({ error: err.message }));
      console.log('[vercine]', JSON.stringify(vc));
    }
    // LatAnime (06-12): lo mismo con su índice (de a 8 por vuelta; 1 lectura si no hay nada)
    if (c.env.SELF && env.INTERNAL_KEY && (await latanimeDue(c).catch(() => false))) {
      const la = await c.env.SELF.fetch('https://self/v1/internal/latanime', { method: 'POST', headers: { 'x-internal-key': env.INTERNAL_KEY } })
        .then((r) => r.json()).catch((err) => ({ error: err.message }));
      console.log('[latanime]', JSON.stringify(la));
    }
    // Pro Flixs (13-12): suma al catálogo los títulos de su índice que falten (de a 8 por vuelta; 1 lectura si no hay nada)
    if (c.env.SELF && env.INTERNAL_KEY && (await proflixDue(c).catch(() => false))) {
      const px = await c.env.SELF.fetch('https://self/v1/internal/proflix', { method: 'POST', headers: { 'x-internal-key': env.INTERNAL_KEY } })
        .then((r) => r.json()).catch((err) => ({ error: err.message }));
      console.log('[proflix]', JSON.stringify(px));
    }
    // AnimeNeon (06-12): lo mismo con su índice (de a 8 por vuelta; 1 lectura si no hay nada)
    if (c.env.SELF && env.INTERNAL_KEY && (await animeneonDue(c).catch(() => false))) {
      const an = await c.env.SELF.fetch('https://self/v1/internal/animeneon', { method: 'POST', headers: { 'x-internal-key': env.INTERNAL_KEY } })
        .then((r) => r.json()).catch((err) => ({ error: err.message }));
      console.log('[animeneon]', JSON.stringify(an));
    }
    // JKAnime y MonosChinos (06-12): lo mismo con sus índices (de a 8 por vuelta; 1 lectura por sitio si no hay nada)
    if (c.env.SELF && env.INTERNAL_KEY && (await animeSitesDue(c).catch(() => false))) {
      const as = await c.env.SELF.fetch('https://self/v1/internal/animesitios', { method: 'POST', headers: { 'x-internal-key': env.INTERNAL_KEY } })
        .then((r) => r.json()).catch((err) => ({ error: err.message }));
      console.log('[animesitios]', JSON.stringify(as));
    }
    const state = await readState(env.DB);
    const result = await crawlStep(c, state).catch((err) => ({ error: err.message }));
    if (!result.skipped) console.log('[índice]', JSON.stringify(result));
    if (result.added || state.enrich) {
      const enriched = await enrichStep(c, state).catch((err) => ({ error: err.message }));
      console.log('[búsqueda]', JSON.stringify(enriched));
    } else if (await vocabStep(c, state).catch(() => false)) console.log('[búsqueda] vocabulario rearmado');
    // Descubrimiento y cosecha se turnan entre vueltas y no corren mientras se indexa el catálogo:
    // así una vuelta del cron nunca se acerca a las 50 subpeticiones
    // Verificación (verify.js): lo nunca verificado o vencido, en paralelo. Mientras tenga trabajo, va sola en
    // esta vuelta (sus llamadas a sí mismo usan el cupo de subpeticiones de la invocación)
    const verified = result.pages ? { skipped: 'indexando' } : await verifyStep(c).catch((err) => ({ error: err.message }));
    if (!verified.skipped) console.log('[verificación]', JSON.stringify(verified));
    // Fichas y sugerencias armadas de antemano (warm.js, 22-11): ≤ 4 llamadas a sí mismo (cada una con su cupo)
    if (!result.pages) {
      // con la verificación trabajando (hasta 25 llamadas a sí mismo; Cloudflare permite 32) solo 2
      const warmed = await warmStep(c, state, verified.skipped ? 4 : 2).catch((err) => ({ error: err.message }));
      if (!warmed.skipped) console.log('[fichas]', JSON.stringify(warmed));
    }
    // Carátulas apaisadas o rotas → la oficial vertical (posters.js, 21-11): ≤ 15 subpeticiones a la CDN de imágenes
    if (!result.pages) {
      const shape = await posterShapeStep(c, state).catch((err) => ({ error: err.message }));
      if (!shape.skipped) console.log('[carátulas]', JSON.stringify(shape));
    }
    if (!result.pages && verified.skipped) {
      // discover.js: títulos populares de Cinemeta que tiene alguna fuente sin límite entran al catálogo.
      // harvest.js: enlaces fijos de a poco, aunque nadie los haya reproducido.
      // posters.js: pósters en latino de a poco (una vez por título).
      // Va primero el que lleva más tiempo sin correr; si no le toca, el otro.
      const at = (k) => (state[k] ? JSON.parse(state[k]).at || 0 : 0);
      const steps = [
        ['[descubrimiento]', discoverStep, at('discover')],
        ['[enlaces fijos]', harvestStep, at('harvest')],
        ['[pósters]', posterStep, at('posters')],
      ].sort((a, b) => a[2] - b[2]);
      for (const [label, step] of steps) {
        const r = await step(c, state).catch((err) => ({ error: err.message }));
        if (r.skipped) continue;
        console.log(label, JSON.stringify(r));
        break;
      }
    }
    // Limpieza una vez por hora (usa el índice kv_expires), sea cual sea la frecuencia del cron
    if (new Date(event.scheduledTime).getMinutes() === 0) {
      await env.DB.prepare('DELETE FROM kv WHERE expires < ?').bind(Date.now()).run();
      // Familias (14-12): códigos, visitas e intentos vencidos (tablas chicas; 0 escrituras si no hay nada)
      await famCleanup(c).catch((err) => console.error('[familias]', err.message));
    }
  },
};

// Resumen de los tiempos de la app (1.9.253): por tipo, cuántos, la mediana y el 90 % (lo que tardan casi todos), y
// en «reproducir» lo mismo por fuente y por de dónde salió el enlace. Se calcula al pedir la lista (0 escrituras)
function timingSummary(list) {
  const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]; };
  const stats = (evs, field = 'ms') => {
    const ms = evs.map((e) => Number(e[field])).filter((n) => Number.isFinite(n) && n >= 0);
    return { n: evs.length, mediana: pct(ms, 0.5), p90: pct(ms, 0.9), max: ms.length ? Math.max(...ms) : null };
  };
  const by = (evs, key) => Object.fromEntries(Object.entries(evs.reduce((m, e) => { const k = String(e[key] ?? '?'); (m[k] ||= []).push(e); return m; }, {})).map(([k, a]) => [k, stats(a)]));
  const kind = (k) => list.filter((e) => e.k === k);
  const play = kind('reproducir');
  const ok = play.filter((e) => e.ok);
  return {
    reproducir: { ...stats(ok), fallidos: play.length - ok.length, porFuente: by(ok, 'fuente'), porVia: by(ok, 'via'), api: stats(ok, 'api'), carrera: stats(ok, 'carrera'), imagen: stats(ok, 'imagen'),
      // 1.9.278: cada paso del arranque (ms desde Reproducir) y lo leído del disco
      lista: stats(ok.filter((e) => e.lista != null), 'lista'), trozo1: stats(ok.filter((e) => e.trozo1 != null), 'trozo1'), deco: stats(ok.filter((e) => e.deco != null), 'deco'), decoMs: stats(ok.filter((e) => e.decoMs != null), 'decoMs'), listo: stats(ok.filter((e) => e.listo != null), 'listo'), discoKb: stats(ok.filter((e) => e.discoKb != null), 'discoKb') },
    ficha: { datos: stats(kind('ficha'), 'datos'), fondo: stats(kind('ficha'), 'fondo'), porColo: by(kind('ficha'), 'colo') },
    // 22-11: qué ciudad de Cloudflare atiende a cada equipo (API y web) y cuánto tarda el catálogo en cada una
    colo: { api: by(list, 'colo'), web: by(list, 'coloWeb') },
    busqueda: { primero: stats(kind('busqueda'), 'primero'), todo: stats(kind('busqueda')) },
    canal: { ...stats(kind('canal')), porComo: by(kind('canal'), 'como'), porCanal: by(kind('canal'), 'canal'),
      // 1.9.278: cada paso del arranque del canal (ms desde que se eligió)
      pasos: Object.fromEntries(['enlace', 'lista', 'trozo1', 'trozo1Ms', 'deco', 'decoMs'].map((f) => [f, stats(kind('canal').filter((e) => e[f] != null), f)])), alAbrir: stats(kind('canal').filter((e) => e.desdeAbrir != null), 'desdeAbrir') },
    catalogo: { guardado: stats(kind('catalogo').filter((e) => e.guardado >= 0), 'guardado'), internet: stats(kind('catalogo').filter((e) => e.internet >= 0), 'internet') },
    // 15-12 (REGLA 8): saltos fuera de lo cargado, juntados por título (ms hasta volver a verse); por tipo de fuente,
    // fuente y app (android / lg / samsung / web)
    saltos: (() => {
      const l = kind('saltos').filter((e) => e.mediana != null);
      const sum = (f) => kind('saltos').reduce((n, e) => n + (Number(e[f]) || 0), 0);
      return { titulos: l.length, n: sum('n'), memoria: sum('memoria'), disco: sum('disco'), red: sum('red'), lejos: sum('lejos'),
        mediana: stats(l, 'mediana'), p90: stats(l.filter((e) => e.p90 != null), 'p90'), lejosMediana: stats(l.filter((e) => e.lejosMediana != null), 'lejosMediana'),
        porTipo: by(l.map((e) => ({ ...e, ms: e.mediana })), 'tipo'), porFuente: by(l.map((e) => ({ ...e, ms: e.mediana })), 'fuente'), porApp: by(l.map((e) => ({ ...e, ms: e.mediana })), 'ui') };
    })(),
    // 22-11: arranque de la app (ms desde que Android lanzó el proceso): en frío y en tibio, y sus partes
    arranque: Object.fromEntries([['frio', true], ['tibio', false]].map(([k, f]) => {
      const l = kind('arranque').filter((e) => Boolean(e.frio) === f);
      return [k, { primerCuadro: stats(l, 'primerCuadro'), proceso: stats(l.filter((e) => e.proceso != null), 'proceso'), app: stats(l.filter((e) => e.app != null), 'app'), porPantalla: by(l, 'pantalla') }];
    })),
  };
}

