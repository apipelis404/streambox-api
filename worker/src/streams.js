import { getPools } from './accounts.js';
import { checkStream, isDecoyFp, isIptv, isForeignAccount, streamAllowed } from './health.js';
import { langFilter } from './audiolang.js';
import { setPlayable } from './verify.js';
import { isVideoapiId, videoapiStream, videoapiTarget } from './videoapi.js';
import { NETMIRROR_ID, netmirrorCandidate } from './netmirror.js';
import { NASRIPLAY_ID, nasriplayCandidate } from './nasriplay.js';
import { TONPLAYER_ID, tonplayerCandidate } from './tonplayer.js';
import { VIDRIFT_ID, vidriftCandidate } from './vidrift.js';
import { GNULA_ID, gnulaCandidate } from './gnula.js';
import { CINECALIDAD_ID, cinecalidadCandidate } from './cinecalidad.js';
import { hosterCandidates, needsNewer } from './hosters.js';
import { LAMOVIE_ID, lamovieCandidate } from './lamovie.js';
import { MOVIEDAYS_ID, moviedaysCandidates, moviedaysDevice } from './moviedays.js';
import { MUBIPLEX_ID, mubiplexCandidates } from './mubiplex.js';
import { ARCHIVE_ID, archiveCandidates, archivePlaceholder } from './archive.js';
import { FUEGOCINE_ID, fuegocineCandidates } from './fuegocine.js';
import { ANIMEAV1_ID, animeav1Candidates } from './animeav1.js';
import { LATANIME_ID, latanimeCandidates } from './latanime.js';
import { ANIMENEON_ID, animeneonCandidates } from './animeneon.js';
import { ANIME_SITES, animeSitesCandidates } from './animesitios.js';
import { VERCINE_ID, vercineCandidates } from './vercine.js';
import { PROFLIX_ID, proflixCandidates } from './proflix.js';
import { ALLCALIDAD_ID, allcalidadCandidates } from './allcalidad.js';
import { CINECALIDADAM_ID, cinecalidadAmCandidates } from './cinecalidadam.js';
import { PLAYLATINSRC_ID, playlatinsrcCandidates } from './playlatinsrc.js';
import { EMBED69_ID, embed69Candidates } from './embed69.js';
import { MIFUENTE_ID, mifuenteCandidates } from './mifuente.js';
import { PEERFLIX_ID, peerflixStart } from './peerflix.js';
import { NUVE_ID, nuveCandidate } from './nuve.js';

// ---------- Datos del stream a partir de su texto ----------

function qualityOf(text) {
  if (/2160p|\b4k\b|uhd/i.test(text)) return 2160;
  if (/1440p|\b2k\b/i.test(text)) return 1440;
  if (/1080p|full ?hd|fhd/i.test(text)) return 1080;
  if (/720p|\bhd\b/i.test(text)) return 720;
  if (/480p|\bsd\b/i.test(text)) return 480;
  return 0;
}

const LANGS = { ES: 'es', LAT: 'es', CAST: 'es', EN: 'en', PT: 'pt', FR: 'fr', IT: 'it', DE: 'de', JA: 'ja', KO: 'ko' };

// Tamaño del archivo si la fuente lo dice (behaviorHints.videoSize o "7.1GB" en el texto)
function sizeOf(stream, text) {
  const hinted = Number(stream.behaviorHints?.videoSize);
  if (hinted > 0) return hinted;
  const m = /(\d+(?:[.,]\d+)?)\s*(GB|MB)\b/i.exec(text);
  return m ? Number(m[1].replace(',', '.')) * (m[2].toUpperCase() === 'GB' ? 1e9 : 1e6) : null;
}

export function describe(stream) {
  const text = `${stream.name || ''} ${stream.title || ''} ${stream.description || ''}`;
  return {
    quality: qualityOf(text),
    sizeBytes: sizeOf(stream, text),
    codec: /\b(h\.?265|hevc|x265)\b/i.test(text) ? 'H265'
      : /\b(h\.?264|avc|x264)\b/i.test(text) ? 'H264'
      : /\bav1\b/i.test(text) ? 'AV1' : null,
    hdr: /dolby ?vision|\bdv\b/i.test(text) ? 'DV'
      : /hdr10\+/i.test(text) ? 'HDR10+'
      : /hdr10/i.test(text) ? 'HDR10'
      : /\bhdr\b/i.test(text) ? 'HDR' : 'SDR',
    languages: [
      ...new Set([
        ...[...text.matchAll(/\b(ES|LAT|CAST|EN|PT|FR|IT|DE|JA|KO)\b/g)].map((m) => LANGS[m[1]]),
        ...(/latino|español|castellano/i.test(text) ? ['es'] : []),
        ...(/inglés|english/i.test(text) ? ['en'] : []),
      ]),
    ],
  };
}

// ---------- Lista de enlaces (una petición a la fuente, cacheada) ----------

// Si una fuente ya respondió con enlaces, a las demás se las espera como mucho LATE_MS más (no los 5 s de
// listTimeoutMs): una fuente lenta no demora el play. Lo que llegue después completa la caché (onLate).
const LATE_MS = 1200;

async function fetchList(c, type, id, { disabled, onLate, capMs = 0 } = {}) {
  const pools = await getPools(c);
  const path = `/stream/${type}/${encodeURIComponent(id)}.json`;
  const eligible = pools.filter((p) => p.available && p.supports('stream', type, id) && !(disabled?.has(p.id)));
  const tasks = eligible.map(async (pool) => {
    // Tope corto: una fuente caída no hace esperar el play (están las demás y los enlaces guardados)
    const { data, account } = await pool.request(path, undefined, c.cfg.listTimeoutMs);
    return (data.streams || [])
      .filter((s) => streamAllowed(pool, s)) // solo HTTP; sin IPTV ni cuentas ajenas; "+latino": solo latinos (health.js)
      .map((stream) => ({ accountId: account.id, stream, info: describe(stream) }));
  });
  const merge = (results) => {
    const seen = new Set();
    const list = [];
    for (const r of results) {
      if (r?.status !== 'fulfilled') continue;
      for (const s of r.value) {
        if (seen.has(s.stream.url)) continue;
        seen.add(s.stream.url);
        list.push(s);
      }
    }
    return list.sort((a, b) => b.info.quality - a.info.quality);
  };
  const all = Promise.allSettled(tasks);
  const results = tasks.map(() => null);
  tasks.forEach((t, i) => t.then((v) => (results[i] = { status: 'fulfilled', value: v }), (e) => (results[i] = { status: 'rejected', reason: e })));
  // La primera fuente con enlaces abre una ventana de LATE_MS para las demás
  const firstWithLinks = new Promise((resolve) => {
    let left = tasks.length;
    if (!left) resolve();
    tasks.forEach((t) => t.then((v) => v.length && resolve(), () => {}).finally(() => --left === 0 && resolve()));
  });
  // 19-12 (el usuario: «tarda demasiado en iniciar, quiero que sea prácticamente instantánea»): en el play de la app
  // esta lista (hoy solo NoTorrent y DeepFlix, de prioridad baja) hacía esperar a TODO el play hasta 5 s cuando ninguna
  // tenía el título (anime, series sin ellas: ~2,8 s medido). Con capMs se responde con lo que haya a esa altura; lo
  // que llegue después queda guardado igual (onLate) para el próximo play
  const waits = [all, firstWithLinks.then(() => Promise.race([all, new Promise((r) => setTimeout(r, LATE_MS))]))];
  if (capMs > 0) waits.push(new Promise((r) => setTimeout(r, capMs)));
  await Promise.race(waits);
  const done = results.every(Boolean);
  if (!done && onLate) c.ctx.waitUntil(all.then((full) => onLate(merge(full))).catch(() => {}));
  return merge(results);
}

// Une la lista guardada con las cuentas vivas de esta petición
async function hydrate(c, list) {
  const pools = await getPools(c);
  // priority: posición de la fuente en la configuración (0 = la preferida)
  const byId = new Map(pools.flatMap((p, priority) => p.accounts.map((a) => [a.id, { src: a, pool: p, priority }])));
  // IPTV excluidos también de lo guardado en caché antes de excluirlos
  return list.filter((s) => byId.has(s.accountId) && !isIptv(s.stream.url)).map((s) => ({ ...s, ...byId.get(s.accountId) }));
}

async function listStreams(c, type, id, { refresh = false, disabled, capMs = 0 } = {}) {
  // Títulos propios de videoapi.la (sin IMDb): las demás fuentes no los conocen; no se les pregunta (ni se escribe)
  if (isVideoapiId(id)) return [];
  // Con fuentes apagadas la lista sale sin ellas: va en su propia clave, para no dejar incompleta la de todos
  const key = `streams:${type}:${id}${disabled?.size ? `:-${[...disabled].sort().join(',')}` : ''}`;
  if (!refresh) {
    const cached = await c.cache.get(key);
    if (cached) {
      let list = await hydrate(c, cached.value);
      if (disabled?.size) list = list.filter((s) => !disabled.has(s.pool.id));
      // Si los enlaces de una fuente son de una cuenta en pausa y esa fuente tiene otra libre,
      // se piden de nuevo (con la libre): no se baja a una fuente peor teniendo cuentas de la mejor
      const stale = list.some((s) => !s.src.available && s.pool.available && !list.some((o) => o.pool === s.pool && o.src.available));
      // 07-12: lo de fuentes «+latino» cuyo audio resultó no ser español no se ofrece (audiolang.js)
      if (list.length && !stale) return langFilter(c, list);
    }
  }
  const fresh = await fetchList(c, type, id, {
    disabled,
    capMs,
    // Las fuentes que respondieron tarde completan la caché para el próximo play
    onLate: (full) => full.length && c.cache.set(key, full, c.cfg.streamCacheTtl),
  });
  // Cortada por capMs y sin nada todavía: no se guarda «vacía» (onLate guarda lo que llegue)
  if (fresh.length || !capMs) await c.cache.set(key, fresh, fresh.length ? c.cfg.streamCacheTtl : 30000);
  let result = await hydrate(c, fresh);
  if (disabled?.size) result = result.filter((s) => !disabled.has(s.pool.id));
  return langFilter(c, result);
}

// Opcional para los clientes: deja pedida la lista de enlaces (no cuenta como reproducción). El play
// funciona igual sin esto: resuelve todo en la misma petición.
// Diagnóstico de audiolang (07-12): los enlaces de fuentes «+latino» tal como vienen de la fuente
export async function latinoLinks(c, type, id) {
  const { videoKey, knownLangs } = await import('./audiolang.js');
  const list = (await listStreams(c, type, id)).filter((s) => s.pool?.latinoOnly);
  const known = await knownLangs(c, list.map((s) => s.stream.url));
  return list.map((s) => ({ url: s.stream.url.replace(/(hdnts|hdntl|token|sig)=[^&]+/g, '$1=…').slice(0, 200), key: videoKey(s.stream.url), lang: known.get(s.stream.url) ?? null }));
}

export async function prepareLinks(c, type, id, { disabled } = {}) {
  const list = await listStreams(c, type, id, { disabled });
  return { ready: list.some((s) => s.src.available), links: list.length };
}

// ---------- Verificación ----------

async function verify(c, s, titleKey, force = false) {
  const quick = c.cfg.quickCheckAddons.includes(s.pool.id);
  const check = await checkStream(c, s.stream, { force, titleKey, quick, shouldRun: () => s.src.available });
  if (check.limited) s.src.limit(check.resetAt, check.reason);
  else if (check.ok && Date.now() - check.checkedAt < 30000) s.src.recovered(); // verificación recién hecha
  if (!check.skipped) s.check = check;
  if (titleKey && !check.skipped && !check.limited) c.ctx.waitUntil(keepLink(c, s, check, titleKey).catch(() => {}));
  return check;
}

// ---------- Enlaces guardados ----------
// Un video con dirección fija (https, sin token, sin vencimiento y sin cuenta en la ruta) de una fuente sin
// límite se guarda al verificarlo, y
// se sigue ofreciendo aunque la fuente se caiga, mientras responda. Si deja de responder, se borra.

const TOKEN_PARAM = /^(t|e|st|tok|token|exp|expires?|expiry|sig|signature|hash|hmac|auth|key|policy|x-amz-.+|valid.*)$/i;
// Segmento de ruta con pinta de token: largo, solo letras/números/-_ y con mayúsculas, minúsculas y dígitos
const RANDOM_SEGMENT = (seg) => seg.length >= 20 && /^[\w-]+$/.test(seg) && /\d/.test(seg) && /[A-Z]/.test(seg) && /[a-z]/.test(seg);

// Servidores IPTV (Xtream y parecidos): /movie/<usuario>/<contraseña>/<id>.mkv. No vencen por token, pero
// llevan una cuenta que puede caducar o bloquearse: no son fijos.
const ACCOUNT_PATH = /^\/(movie|movies|series|live|vod|descargador|get|play)\/[^/]+\/[^/]+\/[^/]+$/i;

export function permanentUrl(url, addonUrl) {
  try {
    const u = new URL(url);
    // Solo https: en http el navegador lo bloquea desde la web y habría que pasarlo por el proxy (caro)
    if (u.protocol !== 'https:') return false;
    if (u.host === new URL(addonUrl).host) return false; // pasa por el servidor del addon (depende de él)
    if (u.username || u.password || ACCOUNT_PATH.test(u.pathname)) return false; // lleva una cuenta
    if ([...u.searchParams.keys()].some((k) => TOKEN_PARAM.test(k))) return false;
    return !u.pathname.split('/').some(RANDOM_SEGMENT);
  } catch {
    return false;
  }
}

async function keepLink(c, s, check, titleKey) {
  if (s.saved) {
    // Un guardado que ya no da video (no por tiempo de espera, que puede ser pasajero) se borra
    if (!check.ok && !/tiempo de espera/.test(check.reason || '')) {
      await c.db.prepare('DELETE FROM saved_links WHERE title_key = ? AND url = ?').bind(titleKey, s.stream.url).run();
    }
    return;
  }
  if (!check.ok || s.noSave || !free(c, s) || s.stream.behaviorHints?.proxyHeaders || !permanentUrl(check.finalUrl, s.src.baseUrl)) return;
  await saveLink(c, titleKey, check.finalUrl, s.pool.id, s);
}

// INSERT OR IGNORE: solo escribe la primera vez que se ve ese video para ese título
export async function saveLink(c, titleKey, url, poolId, s) {
  const info = { name: s.stream.name || null, title: s.stream.title || null, ...s.info };
  await c.db
    .prepare('INSERT OR IGNORE INTO saved_links (title_key, url, pool, info) VALUES (?, ?, ?, ?)')
    .bind(titleKey, url, poolId, JSON.stringify(info))
    .run();
}

// Los guardados de un título como enlaces más (1 lectura por clave). Conservan la preferencia de su fuente;
// si la fuente ya no está, van al final. Siempre disponibles: no dependen de ninguna cuenta.
const SAVED_SRC = { id: 'saved', available: true, limit() {}, recovered() {} };

// "Enlace guardado de Addon Latam": el nombre que traía el enlace (1.ª línea) o, si no, el id de su fuente
function savedName(info, poolId) {
  const from = String(info?.name || '').split('\n')[0].replace(/[^\p{L}\p{N} +._-]/gu, '').trim() || String(poolId || '').replace(/^[a-z]+\./, '');
  return from ? `enlace guardado de ${from}` : 'enlace guardado';
}

async function savedLinks(c, titleKey, list, disabled) {
  const { results } = await c.db.prepare('SELECT url, pool, info FROM saved_links WHERE title_key = ?').bind(titleKey).all();
  if (!results.length) return [];
  const pools = await getPools(c);
  const known = new Set(list.flatMap((s) => [s.stream.url, s.check?.finalUrl]));
  return results
    .filter((r) => !known.has(r.url) && !disabled?.has(r.pool) && !isIptv(r.url) && !isForeignAccount(r.url))
    .map((r) => {
      const info = JSON.parse(r.info);
      const at = pools.findIndex((p) => p.id === r.pool);
      return {
        stream: { url: r.url, name: info.name, title: info.title },
        info: { quality: info.quality, codec: info.codec, hdr: info.hdr, languages: info.languages || [] },
        accountId: SAVED_SRC.id,
        src: SAVED_SRC,
        // Fuente que ya no está (p. ej. Addon Latam): se nombra por la de origen, no "Guardado" a secas
        pool: at >= 0 ? pools[at] : { id: r.pool, name: savedName(info, r.pool), available: true },
        priority: at >= 0 ? at : pools.length,
        saved: true,
      };
    });
}

// videoapi.la: enlace HLS gratuito (sin cuenta, sin límite). Se trata como un candidato más, con prioridad
// baja (después de las fuentes configuradas) para que solo se use si las demás fallan o están en pausa.
const VIDEOAPI_SRC = { id: 'videoapi', available: true, limit() {}, recovered() {} };
const VIDEOAPI_POOL = { id: 'videoapi.la', name: 'videoapi.la', available: true };

async function videoapiCandidate(c, type, id, target) {
  const result = await videoapiStream(c, type, id, target).catch(() => null);
  if (!result) return [];
  const pools = await getPools(c);
  const extract = !result.url; // sin enlace libre: lo saca la extensión de la web desde el navegador
  return [{
    stream: { url: result.url || result.player, name: 'videoapi.la HLS', player: result.player },
    info: { quality: 0, codec: null, hdr: 'SDR', languages: ['es'] },
    accountId: VIDEOAPI_SRC.id,
    src: VIDEOAPI_SRC,
    pool: VIDEOAPI_POOL,
    priority: pools.length + 1,
    extract,
    // Último recurso: nunca le gana a un enlace de otra fuente (no es respaldo del play: así Heidi 2015 abría
    // con él teniendo otros). Su CDN responde 403 a Cloudflare: no se verifica aquí; lo prueba el navegador y,
    // si no reproduce, la web pide la siguiente alternativa
    last: true,
    check: { ok: true, checkedAt: Date.now(), finalUrl: result.url || result.player, contentType: extract ? 'text/html' : 'application/vnd.apple.mpegurl' },
  }];
}

// videoapi.la para la app: se pide igual (queda en caché para cuando haga falta), pero el play no la espera. Devuelve
// una función: al llamarla (cuando lo demás ya está listo) da lo que haya llegado o, si no llegó, un lugar reservado
// (la app nunca la mete en la carrera; si llega a pedirla con attempt=N, ese pedido la saca de verdad)
// 1.9.203: el lugar reservado lleva dónde está su página (`vaTarget`, solo de la caché): así la carrera de la app la
// saca desde el teléfono A LA VEZ que las demás, en vez de esperar a que todo lo de arriba falle
function lateVideoapi(c, type, id, timed, onLate) {
  const target = videoapiTarget(c, type, id).catch(() => null);
  const p = timed('videoapi', target.then((t) => (t ? videoapiCandidate(c, type, id, t) : []))).catch(() => []);
  let got = null;
  p.then((v) => (got = v));
  c.ctx.waitUntil(p);
  const take = async (alone) => {
    await new Promise((r) => setTimeout(r, 0));
    if (got) return got;
    if (alone) return p; // no hay nada más: se la espera (es lo único)
    const t = await target;
    if (!t) return []; // ya se sabe que no lo tiene
    onLate();
    return [{
      vaTarget: { embed: t.embed, referer: t.referer },
      stream: { url: 'https://videoapi.la/', name: 'videoapi.la HLS (pendiente)' },
      info: { quality: 0, codec: null, hdr: 'SDR', languages: ['es'] },
      accountId: VIDEOAPI_SRC.id, src: VIDEOAPI_SRC, pool: VIDEOAPI_POOL, priority: 99, extract: true, last: true, pending: true,
      check: { ok: true, checkedAt: Date.now(), finalUrl: 'https://videoapi.la/', contentType: 'text/html' },
    }];
  };
  take.full = p;
  return Promise.resolve(take);
}

// Carga las verificaciones ya guardadas (sin gastar reproducciones)
async function attachChecks(c, list) {
  await Promise.all(
    list.map(async (s) => {
      const cached = await checkStream(c, s.stream, { shouldRun: () => false });
      if (!cached.skipped) s.check = cached;
    }),
  );
}

const isUsable = (s) => s.src.available && (!s.check || s.check.ok);

// Fuentes sin límite de reproducciones (Addon Latam): verificar sus enlaces no gasta cupo de ninguna cuenta
const free = (c, s) => !c.cfg.playLimitedAddons.includes(s.pool.id);
const isDecoy = async (c, check) => !check.ok || (await isDecoyFp(c.db, check.fingerprint));

// Elige en orden de preferencia en UNA sola vuelta: el mejor enlace de una fuente sin límite (respaldo) se
// verifica al mismo tiempo que el de la preferida. Si la preferida avisa límite, da error o tarda más de
// failoverMs, se entrega el respaldo ya verificado, sin probar más mientras el usuario espera (la API
// recuerda la pausa y el próximo play ya usa la siguiente cuenta). Sin respaldo, se prueba lo siguiente.
const MAX_CHECKS = 6;

async function pick(c, candidates, titleKey) {
  const backup = candidates.find((s) => isUsable(s) && free(c, s) && !s.last);
  const backupCheck = !backup ? null : backup.check?.ok ? Promise.resolve(backup.check) : verify(c, backup, titleKey, true);
  // Termina aunque se responda antes con la preferida: queda en caché y, si es fijo, se guarda
  if (backupCheck) c.ctx.waitUntil(backupCheck.catch(() => {}));
  let budget = MAX_CHECKS - (backupCheck && !backup.check?.ok ? 1 : 0);
  for (const s of candidates) {
    if (!isUsable(s)) continue;
    if (s === backup) {
      if (!(await isDecoy(c, await backupCheck))) return s;
      continue;
    }
    const fresh = s.check?.ok && Date.now() - s.check.checkedAt < c.cfg.playReuseMs;
    if (!fresh && budget-- <= 0) break; // tope de verificaciones por play (cada una son 1-4 subpeticiones)
    const pending = fresh ? Promise.resolve(s.check) : verify(c, s, titleKey, true);
    let check;
    if (backup) {
      // Precaución: si la preferida tarda más de failoverMs, se entrega el respaldo (si está bien) y la
      // verificación sigue en segundo plano, para registrar un posible límite de la cuenta
      const first = await Promise.race([pending, new Promise((r) => setTimeout(() => r(null), c.cfg.failoverMs))]);
      if (!first) {
        c.ctx.waitUntil(pending.catch(() => {}));
        if (!(await isDecoy(c, await backupCheck))) return backup;
      }
      check = first || (await pending);
    } else check = await pending;
    if (!(await isDecoy(c, check))) return s;
    // Falló (límite o cualquier error): el respaldo ya verificado, sin probar más enlaces de esta fuente
    if (backup && !(await isDecoy(c, await backupCheck))) return backup;
    // Sin respaldo: si la cuenta llegó a su límite y la fuente tiene otra libre, se pide con esa (siguiente ronda)
    if (check.limited && s.pool.available) return null;
  }
  return null;
}

// Carrera en el teléfono (app 1.9.172, pedido del usuario 16-11: «que reproduzca de forma instantánea»): las opciones
// siguientes que la app puede probar al mismo tiempo que la elegida, con sus datos (sin volver a pedirle a la API):
// las que saca el teléfono sin cuenta (NetMirror, GnulaHD, VidRift) y los enlaces directos de las fuentes. Nunca Nuve+
// (REGLA 4: solo si todas las demás fallan), ni torrents, ni videoapi.la. Se arma con lo ya calculado: 0 subpeticiones.
const RACE_MAX = 6;
const DIRECT_MEDIA = /\.(m3u8|mpd|mp4|mkv|ts|webm|mov|avi)(\?|#|$)/i;
// va: la app sabe sacar videoapi.la en la carrera (1.9.203+, va=1); las versiones viejas la darían por probada
// NoTorrent (SOURCES_PUBLIC): fuente de muy baja prioridad (07-12)
const isNoTorrent = (s) => Boolean(s.pool?.accounts?.some((a) => /notorrent/i.test(a.baseUrl || '')));

function raceEntries(usable, attempt, va = false) {
  const out = [];
  for (let i = attempt + 1; i < usable.length; i++) {
    const s = usable[i];
    // Tope de 6 (las versiones viejas); con va=1 van todas: la app las saca todas a la vez
    if (!va && out.length >= RACE_MAX) continue;
    if (s.arPending) continue; // archive.org: solo si se llega a él (lo busca la API en ese intento)
    const base = { attempt: i, source: s.pool?.name || null, sourceId: s.pool?.id || null };
    if (s.tgExtract) out.push({ ...base, telegram: s.tgExtract }); // Mi fuente en Telegram (01-12): lo baja la app
    else if (s.nmExtract) out.push({ ...base, netmirror: s.nmExtract });
    // videoapi.la (1.9.203): el teléfono abre su reproductor y saca el m3u8 a la vez que las demás (~1 s). Va última en la
    // carrera (solo gana si las de arriba fallan) y la app no la deja ganarle a Nuve+ (que queda de respaldo, arriba)
    // NasriPlay (1.9.203): 1 pedido desde el teléfono; también a la vez (antes iba sola, con otra vuelta a la API)
    else if (s.npExtract) { if (va) out.push({ ...base, nasriplay: s.npExtract }); }
    // Torrents (1.9.203): también en la carrera (la app los conecta solo si a los 2,5 s nada más está listo)
    else if (s.lmExtract) { if (va) out.push({ ...base, lamovie: s.lmExtract }); }
    else if (s.pfExtract) { if (va) out.push({ ...base, peerflix: s.pfExtract }); }
    else if (s.pool?.id === VIDEOAPI_POOL.id) {
      if (!va) continue;
      const v = s.pending ? s.vaTarget : s.extract ? { player: s.stream.url } : { url: s.stream.url, player: s.stream.player || null };
      if (v) out.push({ ...base, videoapi: v });
    }
    else if (s.gnExtract) out.push({ ...base, gnula: s.gnExtract });
    else if (s.ccExtract) out.push({ ...base, cinecalidad: s.ccExtract }); // 02-12: Filemoon, lo saca la app (~6 s)
    else if (s.hsExtract) out.push({ ...base, hoster: s.hsExtract }); // REGLA 6: el video guardado en su servidor
    else if (s.mdExtract) out.push({ ...base, moviedays: s.mdExtract }); // 1.9.272: el MP4 lo saca la app
    else if (s.vrExtract) out.push({ ...base, vidrift: s.vrExtract });
    // Enlaces directos: también los que la API aún no revisó (1.9.173): el teléfono los prueba con un pedido chico
    // antes de darlos por buenos (PlayerActivity.probe). Los que ya fallaron no van
    // 1.9.194 (pedido del usuario: «aparece pero no reproduce, eso jamás debe pasar»): un enlace SIN revisar solo va si
    // ya es el video (m3u8/mp4/mkv/ts…). Los que pasan por un intermediario (DeepFlix: /resolve/…, que responde 403 a todo
    // lo que no sea el servidor) los resuelve la API al pedir ese intento (attempt=N) y entrega el video final; si iban
    // a la carrera, la app los probaba, fallaban y daba la fuente por perdida aunque el video existía
    else if (!s.extract && !s.needsExtension && !s.nvExtract && !s.npExtract && !s.tpExtract && !s.pfExtract && !s.lmExtract &&
      s.pool?.id !== VIDEOAPI_POOL.id && s.check?.ok !== false && (s.check?.ok || DIRECT_MEDIA.test(s.check?.finalUrl || s.stream.url))) {
      out.push({ ...base, url: s.check?.finalUrl || s.stream.url, contentType: s.check?.contentType || null, verified: Boolean(s.check?.ok),
        headers: s.stream.behaviorHints?.proxyHeaders?.request || s.headers || null });
    }
  }
  return out;
}

// Pista de audio recomendada: español primero; entre varias en español, la marcada por defecto
const SPANISH = /^(spa|es|esp|lat|spa-419|es-419|es-mx|es-la)$/i;
function preferredAudio(tracks) {
  if (!tracks?.length) return null;
  let best = 0;
  let bestScore = -1;
  tracks.forEach((t, i) => {
    const score = (SPANISH.test(t.lang) ? 4 : 0) + (/latino|latam/i.test(t.name || '') ? 2 : 0) + (t.default ? 1 : 0);
    if (score > bestScore) (bestScore = score), (best = i);
  });
  return best;
}

// Primero lo que el dispositivo puede reproducir, sin pasar de su calidad máxima (maxq) y que su red
// aguanta; luego la MEJOR CALIDAD (pedido del usuario, 20-10: siempre la mejor), y a igual calidad la mejor
// fuente (el orden de SOURCES y después SOURCES_EXTRA: Nuve+ antes que Addon Latam), luego verificado y
// rápido. videoapi.la (máx. 720p, last) siempre al final; en la web, a igual todo lo anterior, https antes
// que la calidad (un http necesita el proxy, caro: regla 13b). Si la mejor fuente no puede (cuentas
// en límite, enlace caído), se pasa sola a la siguiente.
// kbps: velocidad medida por el cliente. Se prefiere lo que su red puede reproducir sin trabarse
// (tasa de bits medida al verificar o estimada por el tamaño del archivo, con 25 % de margen).
// uhd: códecs que el dispositivo reproduce fluidos en 4K. Sin eso, nunca se elige 4K (máximo 1080p).
// web: el pedido viene de un navegador. Ahí, a igual fuente, se prefiere lo que ya es https: un http
// necesitaría el proxy de la API (caro). Las apps reproducen http directo y no tienen esta preferencia.
function rank(list, codecs, maxq, kbps, uhd, web = false, type = 'movie') {
  const supported = codecs?.length ? new Set(codecs.map((x) => x.toUpperCase())) : null;
  const playable = (s) => (!supported ? 1 : !s.info.codec ? 0.5 : supported.has(s.info.codec) ? 1 : 0);
  const uhdOk = new Set((uhd || []).map((x) => x.toUpperCase()));
  const limit = (s) => (s.info.quality > 1080 ? (uhdOk.has(s.info.codec) ? maxq || 2160 : 1080) : maxq || 1080);
  const fits = (s) => (s.info.quality <= limit(s) ? 1 : 0);
  // Medida al verificar, o estimada por el tamaño y una duración típica (sin gastar reproducciones)
  const minutes = type === 'series' ? 45 : 110;
  const bitrate = (s) => s.check?.media?.bitrateKbps || (s.info.sizeBytes ? (s.info.sizeBytes * 8) / (minutes * 60) / 1000 : null);
  const priority = (s) => s.priority;
  const secure = (s) => (web && /^https:/.test(s.check?.finalUrl || s.stream.url) ? 1 : 0);
  const flows = (s) => (!kbps || !bitrate(s) || bitrate(s) <= kbps * 0.75 ? 1 : 0);
  return [...list].sort(
    (a, b) =>
      playable(b) - playable(a) ||
      fits(b) - fits(a) ||
      flows(b) - flows(a) ||
      Number(Boolean(a.last)) - Number(Boolean(b.last)) ||
      secure(b) - secure(a) ||
      b.info.quality - a.info.quality ||
      priority(a) - priority(b) ||
      Number(Boolean(b.check?.ok)) - Number(Boolean(a.check?.ok)) ||
      (a.check?.latencyMs ?? 1e9) - (b.check?.latencyMs ?? 1e9),
  );
}

// ---------- API pública ----------

// Elige el mejor enlace que funcione ahora para este dispositivo.
// attempt=N salta los N primeros (la app lo usa si el anterior no se pudo reproducir).
// ---------- Quién tiene cada título, para TODOS los equipos (1.9.191, pedido del usuario 17-11: «títulos no antes
// reproducidos tardan un montón, y los de Nuve+ también») ----------
// Cuando un equipo descubre que NetMirror/GnulaHD/VidRift no tienen un título (en latino), o cuál fuente lo reprodujo,
// lo avisa una vez (`/seen`). La API lo recuerda y al próximo play de CUALQUIER equipo salta las que no lo tienen
// (7 días: después se vuelven a probar) y pone primera la que funcionó (30 días). Así un título que solo está en
// Nuve+ va directo a Nuve+ desde la 2.ª vez en toda la casa, sin la carrera de ~8 s. A Nuve+ no se le pide nada nuevo.
// Consumo: 1 lectura de D1 por play (con memoria de la instancia) y 1 escritura solo cuando algo cambia.
const SEEN_SKIPPABLE = new Set([NETMIRROR_ID, GNULA_ID, VIDRIFT_ID]);
// 2 días (1.9.204; antes 7): un estreno que la fuente sube después no queda escondido una semana
const SEEN_MISS_MS = 2 * 24 * 3600 * 1000;
const GNULA_FIXED_AT = 1794980676999;
const SEEN_WON_MS = 30 * 24 * 3600 * 1000;
const seenKey = (type, id) => `seen:${type}:${id}`;

async function sharedSeen(c, type, id) {
  const e = await c.cache.get(seenKey(type, id)).catch(() => null);
  const v = e?.value;
  if (!v) return { won: null, miss: new Set() };
  const now = Date.now();
  const won = v.w && now - (v.wt || 0) < SEEN_WON_MS ? v.w : null;
  // Los «GnulaHD no lo tiene» de antes del 18-11 05:45 UTC eran falsos (la app no leía sus tarjetas nuevas, 1.9.205)
  const miss = new Set(Object.entries(v.m || {}).filter(([k, t]) => SEEN_SKIPPABLE.has(k) && k !== won && now - t < SEEN_MISS_MS && !(k === GNULA_ID && t < GNULA_FIXED_AT)).map(([k]) => k));
  return { won, miss };
}

export async function reportSeen(c, type, id, { won, miss = [] }) {
  const key = seenKey(type, id);
  const cur = (await c.cache.get(key).catch(() => null))?.value || { m: {} };
  cur.m ||= {};
  const now = Date.now();
  let changed = false;
  if (won && /^[\w.#-]{1,60}$/.test(won)) {
    // Ya anotada hace menos de 1 día: no se vuelve a escribir
    if (cur.w !== won || now - (cur.wt || 0) > 24 * 3600 * 1000) (cur.w = won), (cur.wt = now), (changed = true);
    if (cur.m[won]) delete cur.m[won], (changed = true);
  }
  for (const m of miss) {
    if (!SEEN_SKIPPABLE.has(m) || m === won) continue;
    if (cur.m[m] && now - cur.m[m] < 24 * 3600 * 1000) continue;
    cur.m[m] = now;
    changed = true;
  }
  if (changed) await c.cache.set(key, cur, SEEN_WON_MS);
  return changed;
}

export async function autoPlay(c, type, id, { codecs, maxq, kbps, uhd, web, ext, app, np, pf, nv, vr, vrfirst, gn, cc, lm, va, md, tp, tg, prefer, pin, fresh, hs, attempt = 0, disabled } = {}) {
  const titleKey = `${type}:${id}`;
  // Lo que ya saben los otros equipos de la casa (solo la app: la web no saca fuentes desde el equipo)
  // fresh=1 (app 1.9.204): última pasada cuando nada reprodujo: sin la memoria (puede que la fuente lo haya agregado)
  const seen = app && !fresh ? await sharedSeen(c, type, id) : { won: null, miss: new Set() };
  if (!prefer && seen.won) prefer = seen.won;
  // Una ronda por cuenta: si la cuenta usada entra en límite, la siguiente ronda pide los enlaces con otra.
  // Termina en cuanto no queden cuentas disponibles (no se insiste contra cuentas en pausa).
  const pools = await getPools(c);
  const rounds = 1 + pools.reduce((n, p) => n + p.accounts.length, 0);
  // Las películas y el 1.er episodio de una serie (lo que se verifica) actualizan si se pueden reproducir: si
  // no queda ningún enlace que funcione, el título deja de mostrarse al instante (ver verify.js)
  const deadKey = type === 'movie' ? id : /:1:1$/.test(id) ? id.slice(0, -4) : null;
  let tried = [];
  let nmUnknown = false; // NetMirror no se pudo consultar (sin pase, red): no se sabe si lo tiene
  let nmExtract = null; // NetMirror para que lo saque la app desde el teléfono (netmirror.js)
  const free = () => pools.reduce((n, p) => n + p.accounts.filter((a) => a.available).length, 0);
  // Cuánto tarda cada parte del play (pedido del usuario 17-11: «optimiza al máximo»): va en la respuesta (`timing`,
  // y en la cabecera Server-Timing) para medir sin adivinar. 0 subpeticiones, 0 lecturas
  const t0 = Date.now();
  const timing = [];
  const timed = (name, p) => Promise.resolve(p).then((v) => (timing.push(`${name};dur=${Date.now() - t0}`), v), (e) => (timing.push(`${name};dur=${Date.now() - t0}`), Promise.reject(e)));
  // App (nm=1), 1.er pedido: videoapi.la va siempre ÚLTIMA y la app nunca la mete en la carrera, así que no se la espera
  // (tardaba ~1 s en cada play). Si aún no respondió cuando lo demás está listo, va un lugar reservado al final con los
  // mismos números de intento; si la app llega a pedirla (attempt=N), ese pedido la saca de verdad
  let vapiLate = false;
  // 11-12 (el usuario: «se demora harto en reproducir una película… la idea que ninguno tarde tanto»): las fuentes
  // opcionales que pueden tardar (VerCineCalidad, anime, Mubiplex, FuegoCine) esperan como mucho su tope; lo que no
  // alcance termina de fondo (queda guardado) y, en la app, va en `skipped`: si nada reproduce, la app hace la última
  // pasada (fresh=1) y ahí sí entra. En la app el tope es 1 s (antes 1,5 s: VerCineCalidad con UFOLoad caído hacía
  // esperar 1,5 s CADA play). 0 subpeticiones nuevas
  const late = [];
  const capWait = (name, full, ms) => {
    let done = false;
    const p = full.then((v) => ((done = true), v), () => ((done = true), []));
    c.ctx.waitUntil(p);
    return Promise.race([p, new Promise((r) => setTimeout(() => { if (!done) late.push(name); r([]); }, ms))]);
  };
  const optMs = (ms) => (app ? Math.min(ms, 1000) : ms);
  for (let round = 0; round < rounds; round++) {
    if (round > 0 && !pools.some((p) => p.available)) break;
    const before = free();
    // MovieDays (moviedays.js, 21-11): MP4 latino de CineLink, comprobable desde aquí. A la vez que lo demás, tope 1,5 s (no hace esperar al play)
    // 22-11: con la app 1.9.272+ (md=1) solo los reproductores (guardados 12 h): el MP4 lo saca el teléfono en la carrera
    // y el play ya no espera hasta 1,5 s. La primera vez de un título (sin lista guardada) se espera como mucho 0,5 s;
    // si no alcanzó, termina de fondo y queda para el próximo
    const mdPromise = round === 0 && !disabled?.has(MOVIEDAYS_ID)
      ? (app && md
        ? capWait(MOVIEDAYS_ID, moviedaysDevice(c, type, id, { priority: pools.length }).catch(() => []), 500)
        : Promise.race([moviedaysCandidates(c, type, id, { priority: pools.length }).catch(() => []), new Promise((r) => setTimeout(() => r([]), 1500))]))
      : null;
    // Mubiplex (mubiplex.js, 02-12): MP4 directo, solo películas, baja prioridad. A la vez que lo demás; como mucho 1,2 s
    // (lo que no alcance termina de fondo y queda guardado para el próximo play)
    const mbPromise = round === 0 && type === 'movie' && !disabled?.has(MUBIPLEX_ID)
      ? capWait(MUBIPLEX_ID, mubiplexCandidates(c, type, id, { priority: pools.length + 1 }).catch(() => []), optMs(1200))
      : null;
    // FuegoCine (fuegocine.js, 02-12): Drive (rápido) y Videro (lento, al final), películas y series. A la vez que lo
    // demás; como mucho 1 s
    const fcPromise = round === 0 && !disabled?.has(FUEGOCINE_ID)
      ? capWait(FUEGOCINE_ID, fuegocineCandidates(c, type, id, { priority: pools.length }).catch(() => []), optMs(1000))
      : null;
    // VerCineCalidad (vercine.js, 05-12): UFOLoad, latino + inglés 1080p, películas y series. A la vez que lo demás;
    // como mucho 1,5 s (lo que no alcance termina de fondo y queda guardado: la 2.ª vez es 1 subpetición)
    const vcPromise = round === 0 && !disabled?.has(VERCINE_ID)
      ? capWait(VERCINE_ID, vercineCandidates(c, type, id, { priority: pools.length }).catch(() => []), optMs(1500))
      : null;
    // Pro Flixs (proflix.js, 13-12): Pixeldrain, MKV latino 1080p directo. Índice en memoria: 0 subpeticiones (1 a
    // Pages cada 6 h por instancia); como mucho 1 s
    const pxPromise = round === 0 && !disabled?.has(PROFLIX_ID)
      ? capWait(PROFLIX_ID, proflixCandidates(c, type, id, { priority: pools.length }).catch(() => []), optMs(1000))
      : null;
    // AnimeAV1 (animeav1.js, 02-12): anime en latino y japonés subtitulado. A la vez que lo demás; como mucho 1,5 s
    const avPromise = round === 0 && !disabled?.has(ANIMEAV1_ID)
      ? capWait(ANIMEAV1_ID, animeav1Candidates(c, type, id, { priority: pools.length }).catch(() => []), optMs(1500))
      : null;
    // LatAnime (latanime.js, 06-12): anime en latino; Filemoon/Byse resuelto en el Worker. A la vez que lo demás;
    // como mucho 1,5 s (lo que no alcance termina de fondo y la página del capítulo queda guardada)
    const laPromise = round === 0 && !disabled?.has(LATANIME_ID)
      ? capWait(LATANIME_ID, latanimeCandidates(c, type, id, { priority: pools.length, hs }).catch(() => []), optMs(1500))
      : null;
    // AnimeNeon (animeneon.js, 06-12): anime latino (y japonés subtitulado al final), Filemoon por código; solo la app
    // (hs=1). 0 subpeticiones (índice en memoria; 1 a Pages por archivo cada 6 h)
    const anPromise = round === 0 && hs && !disabled?.has(ANIMENEON_ID)
      ? capWait(ANIMENEON_ID, animeneonCandidates(c, type, id, { priority: pools.length, hs }).catch(() => []), optMs(1500))
      : null;
    // JKAnime y MonosChinos (animesitios.js, 06-12): anime latino y japonés subtitulado, Filemoon/Savefiles por código;
    // solo la app (hs=1). 0 subpeticiones (índices en memoria; 1 a Pages por archivo cada 6 h)
    const asPromise = round === 0 && hs && ANIME_SITES.some((s) => !disabled?.has(s.id))
      ? capWait('animesitios', animeSitesCandidates(c, type, id, { priority: pools.length, hs }).catch(() => []), optMs(1500))
      : null;
    // Peerflix se pide a la vez que lo demás (no suma espera al play)
    // CineCalidad (cinecalidad.js, 02-12): solo películas, lo saca la app (cc=1). 0 subpeticiones (TMDB de la caché)
    const ccPromise = round === 0 && cc && type === 'movie' && !disabled?.has(CINECALIDAD_ID) ? cinecalidadCandidate(c, type, id, { priority: pools.length }).catch(() => []) : null;
    // REGLA 6 (02-12): los videos guardados en su servidor (Filemoon, Vidara, Savefiles), sin pasar por el sitio (hs=1)
    const hsPromise = round === 0 && hs ? hosterCandidates(c, type, id, { priority: pools.length }).catch(() => []) : null;
    // AllCalidad (allcalidad.js, 12-12): sitio latino (gomovies) que responde al Worker; busca por su API y da el código
    // de Vimeos, la app lo abre (hs=1). Prioridad media, con las fuentes gratis (pedido del usuario 12-12). Máx. 1,5 s
    const acPromise = round === 0 && hs && !disabled?.has(ALLCALIDAD_ID)
      ? capWait(ALLCALIDAD_ID, allcalidadCandidates(c, type, id, { priority: pools.length, hs }).catch(() => []), optMs(1500))
      : null;
    // CineCalidad.am (cinecalidadam.js, 15-12): como AllCalidad (código de Vimeos, la app lo abre; hs=1). Máx. 1,5 s
    const camPromise = round === 0 && hs && !disabled?.has(CINECALIDADAM_ID)
      ? capWait(CINECALIDADAM_ID, cinecalidadAmCandidates(c, type, id, { priority: pools.length, hs }).catch(() => []), optMs(1500))
      : null;
    // PlayLatinSRC (playlatinsrc.js, 15-12): embeds por IMDb; da el código de Dropload/SuperVideo y la app lo saca desde
    // la casa (hs=1). 0 subpeticiones por play (2 la 1.ª vez por título, guardadas). Máx. 1,5 s
    const plsPromise = round === 0 && hs && !disabled?.has(PLAYLATINSRC_ID)
      ? capWait(PLAYLATINSRC_ID, playlatinsrcCandidates(c, type, id, { priority: pools.length, hs }).catch(() => []), optMs(1500))
      : null;
    // embed69 (embed69.js, 15-12): embeds por IMDb; da el código de StreamWish/Vidhide/Voe y la app lo abre desde la
    // casa (hs=1). 0 subpeticiones por play (1 la 1.ª vez por título o capítulo, guardada). Máx. 1,5 s
    const e69Promise = round === 0 && hs && !disabled?.has(EMBED69_ID)
      ? capWait(EMBED69_ID, embed69Candidates(c, type, id, { priority: pools.length, hs }).catch(() => []), optMs(1500))
      : null;
    const pfTake = round === 0 && pf && !disabled?.has(PEERFLIX_ID) ? peerflixStart(c, type, id, { priority: pools.length + 1 }) : null;
    // 25-12: Mi fuente y los datos de Nuve+ (solo D1) también parten a la vez que lo demás (antes, uno detrás de otro)
    const minePromise = round === 0 && !disabled?.has(MIFUENTE_ID) ? mifuenteCandidates(c, type, id, { tg }).catch(() => []) : null;
    const nvPromise = round === 0 && nv && !disabled?.has(NUVE_ID) ? nuveCandidate(c, type, id).catch(() => []) : null;
    let [live, vapi, nm, npItems, tpItems, vrItems, gnItems, lmItems] = await Promise.all([
      timed('fuentes', listStreams(c, type, id, { refresh: round > 0, disabled, capMs: app && !fresh ? 1200 : 0 })),
      round === 0 && !disabled?.has(VIDEOAPI_POOL.id) ? (app && attempt === 0 ? lateVideoapi(c, type, id, timed, () => (vapiLate = true)) : timed('videoapi', videoapiCandidate(c, type, id))) : [],
      // NetMirror (netmirror.js): solo si trae audio latino. Después de las fuentes configuradas, antes de videoapi.la
      round === 0 && !disabled?.has(NETMIRROR_ID) ? timed('netmirror', netmirrorCandidate(c, type, id, { web, ext, app, priority: pools.length })) : { items: [] },
      // NasriPlay (nasriplay.js): lo resuelve el dispositivo (np=1). Después de las configuradas, antes de videoapi.la
      round === 0 && np && !disabled?.has(NASRIPLAY_ID) ? nasriplayCandidate(c, type, id, { priority: pools.length }) : [],
      // TONPlayer (tonplayer.js): servidores latinos por TMDB, sin clave. Solo si el cliente sabe abrirlo (tp=1)
      round === 0 && tp && !disabled?.has(TONPLAYER_ID) ? tonplayerCandidate(c, type, id, { priority: pools.length }) : [],
      // VidRift (vidrift.js): audio dual, lo saca la app de Android (vr=1). 0 subpeticiones a VidRift
      round === 0 && vr && !disabled?.has(VIDRIFT_ID) ? timed('vidrift', vidriftCandidate(c, type, id, { priority: pools.length })) : [],
      // GnulaHD (gnula.js): latino hasta 1080p, lo saca la app de Android (gn=1). 0 subpeticiones a GnulaHD
      round === 0 && gn && !disabled?.has(GNULA_ID) ? timed('gnula', gnulaCandidate(c, type, id, { gn, priority: pools.length })).catch(() => []) : [],
      // LaMovie (lamovie.js): torrents dual latino+inglés 1080p, lo saca la app (lm=1). 0 subpeticiones
      round === 0 && lm && !disabled?.has(LAMOVIE_ID) ? lamovieCandidate(c, type, id, { lm, hs, priority: pools.length + 1, onlinePriority: pools.length }).catch(() => []) : [],
    ]).then(([l, v, n, p, t, r, g, lmItems]) => ((nmUnknown ||= Boolean(n.unknown)), (nmExtract ||= n.extract || null), [l, v, n.items, p, t, r, g, lmItems]));
    // videoapi.la sin respuesta aún (app): espera hasta que lo demás esté listo, no más
    const vapiItems = typeof vapi === 'function' ? await vapi(!(live.length || nm.length || npItems.length || tpItems.length || vrItems.length || gnItems.length || lmItems.length || nmExtract)) : vapi;
    await timed('verificadas', attachChecks(c, live));
    // 07-12: los guardados de fuentes «+latino» también pasan por el idioma real del audio (audiolang.js)
    const saved = await langFilter(c, await savedLinks(c, titleKey, live, disabled));
    await attachChecks(c, saved);
    // Mi fuente (mifuente.js): videos propios en buckets R2/B2. Sin buckets, ni una lectura
    const mine = minePromise ? await minePromise : [];
    await attachChecks(c, mine);
    const mdItems = mdPromise ? await timed('moviedays', mdPromise) : [];
    await attachChecks(c, mdItems);
    const mbItems = mbPromise ? await timed('mubiplex', mbPromise) : [];
    const fcItems = fcPromise ? await timed('fuegocine', fcPromise) : [];
    await attachChecks(c, fcItems);
    await attachChecks(c, mbItems);
    const vcItems = vcPromise ? await timed('vercine', vcPromise) : [];
    await attachChecks(c, vcItems);
    // Sin attachChecks: lo guardado de una prueba desde Cloudflare es un 403 de Pixeldrain (no dice nada del video)
    const pxItems = pxPromise ? await timed('proflix', pxPromise) : [];
    const avItems = avPromise ? await timed('animeav1', avPromise) : [];
    await attachChecks(c, avItems);
    const laItems = laPromise ? await timed('latanime', laPromise) : [];
    await attachChecks(c, laItems);
    const anItems = anPromise ? await timed('animeneon', anPromise) : [];
    // El mismo video de Filemoon que ya trae AnimeNeon/LatAnime no se repite
    const asSeen = new Set([...anItems, ...laItems].map((s) => s.stream?.url));
    const asItems = (asPromise ? await timed('animesitios', asPromise) : []).filter((s) => !disabled?.has(s.pool.id) && !asSeen.has(s.stream.url));
    // Nuve+ (nuve.js): lo resuelve la app de la casa (nv=1); el Worker no le pide nada. Siempre primero
    const nvItems = nvPromise ? await nvPromise : [];
    const ccItems = ccPromise ? await timed('cinecalidad', ccPromise) : [];
    // 06-12: los servidores en línea de LaMovie (Vimeos) van con los videos guardados, no al final con los torrents.
    // Si el mismo video ya estaba guardado en el título («Vimeos guardado»), queda UNO con el nombre LaMovie
    // (el usuario no veía LaMovie en la lista de fuentes del modo prueba)
    const lmOnline = lmItems.filter((s) => s.hsExtract && !s.lmSub && !disabled?.has(s.pool.id));
    // AllCalidad (códigos de Vimeos) se calcula ANTES que «Vimeos guardado»: cuando AllCalidad resuelve el código, su
    // ítem con el nombre «AllCalidad» gana al guardado del mismo video (el guardado queda de respaldo si AllCalidad cae,
    // REGLA 6). Así el usuario ve «AllCalidad» en la lista de fuentes y no «Vimeos guardado» (12-12)
    const acItems = (acPromise ? await timed('allcalidad', acPromise) : []).filter((s) => !disabled?.has(s.pool.id)
      && !lmOnline.some((l) => l.stream.url === s.stream.url) && !(s.subbed && lmItems.some((l) => l.stream.url === s.stream.url)));
    // El mismo Vimeos que ya trae AllCalidad o LaMovie no se repite con el nombre CineCalidad.am
    const camItems = (camPromise ? await timed('cinecalidadam', camPromise) : []).filter((s) => !disabled?.has(s.pool.id)
      && !lmOnline.some((l) => l.stream.url === s.stream.url) && !acItems.some((a) => a.stream.url === s.stream.url));
    const plsItems = plsPromise ? await timed('playlatinsrc', plsPromise) : [];
    const e69Items = e69Promise ? await timed('embed69', e69Promise) : [];
    const hsItems = (hsPromise ? await hsPromise : []).filter((s) => !disabled?.has(s.pool.id)
      && !lmOnline.some((l) => l.stream.url === s.stream.url) && !acItems.some((a) => a.stream.url === s.stream.url)
      && !camItems.some((a) => a.stream.url === s.stream.url) && !plsItems.some((a) => a.stream.url === s.stream.url)
      && !e69Items.some((a) => a.stream.url === s.stream.url));
    lmItems = lmItems.filter((s) => !s.hsExtract || (s.lmSub && !disabled?.has(s.pool.id)));
    // Peerflix (peerflix.js): torrents latinos que reproduce la app (pf=1). La lista la pide la API (21-11); con lo que
    // haya llegado hasta aquí, sin hacer esperar al play (25-12)
    const pfItems = pfTake ? pfTake() : [];
    let list = [...nvItems, ...mine, ...vrItems, ...gnItems, ...ccItems, ...live, ...saved, ...hsItems, ...lmOnline, ...acItems, ...camItems, ...fcItems, ...plsItems, ...e69Items, ...vcItems, ...pxItems, ...laItems, ...anItems, ...asItems.filter((s) => !hsItems.some((h) => h.stream.url === s.stream.url) && !acItems.some((a) => a.stream.url === s.stream.url)), ...avItems, ...mdItems, ...mbItems, ...nm, ...npItems, ...tpItems, ...lmItems, ...pfItems, ...vapiItems];
    // 26-12: lo que está en un servidor que esta app todavía no sabe abrir (hs=1) no se le manda; va en `late` para que no
    // dé el título por caído, y si no queda nada más la respuesta es «actualiza la app» (code: update), nunca /dead
    if (list.some((s) => needsNewer(s, hs))) {
      list = list.filter((s) => !needsNewer(s, hs));
      late.push('version');
      c.needsUpdate = true;
    }
    // NetMirror en el teléfono (app, Netflix y Prime): el Worker no puede preguntarle (le responde 403), así que va
    // siempre como opción; con NETMIRROR_FIRST, primera de todas (pedido del usuario 15-11: «si funciona, que quede de
    // primera»). Si no lo tiene o no trae latino, la app pasa sola a la siguiente (attempt+1)
    if (nmExtract) list.push(nmExtract);
    const ranked = rank(list, codecs, maxq, kbps, uhd, web, type).filter(isUsable);
    // Mi fuente primero (pedido del usuario, 04-11: verlo desde el bucket y dejar Nuve+ de respaldo), sin mirar la
    // calidad (de un video propio casi nunca se sabe); luego Nuve+ y después el resto. Sin Mi fuente para el título,
    // Nuve+ sigue yendo primero. Además, un título propio ya no gasta una reproducción de Nuve+ (REGLA 1 y 4).
    // VidRift (audio dual latino + inglés, pedido del usuario 11-11) va justo después: antes que las fuentes de un solo
    // idioma. Si no trae latino, la app pasa sola a la siguiente (attempt+1)
    // Para probarlo (VIDRIFT_FIRST o vrfirst=1 del equipo) VidRift va antes que Nuve+; si no trae latino, la app sigue con Nuve+
    const vrAhead = vrfirst || c.cfg.vidriftFirst;
    const nuveItems = ranked.filter((s) => s.nuve);
    const vrList = ranked.filter((s) => s.vrExtract);
    // GnulaHD (latino 1080p; pedido del usuario 12-11) justo después de VidRift: antes que las demás fuentes. Si no lo
    // tiene en latino, la app pasa sola a la siguiente (attempt+1)
    const gnList = ranked.filter((s) => s.gnula);
    // Para probarla (GNULA_FIRST, pedido del usuario 13-11) va primera de todas; si no lo tiene en latino, la app sigue
    // con la siguiente (Mi fuente, Nuve+…)
    const gnFirst = c.cfg.gnulaFirst ? gnList : [];
    const gnAfter = c.cfg.gnulaFirst ? [] : gnList;
    // NetMirror primero (NETMIRROR_FIRST): el que saca la app y, si algún día el Worker vuelve a alcanzarlo, el suyo
    const isNm = (s) => Boolean(s.nmExtract) || s.pool?.id === NETMIRROR_ID;
    const nmFirst = c.cfg.netmirrorFirst ? ranked.filter(isNm) : [];
    // REGLA (pedido del usuario 18-11): «Mi fuente debe ser la primera opción SIEMPRE, solo si Mi fuente la tiene».
    // Va antes que todo: antes de NETMIRROR_FIRST/GNULA_FIRST y de la fuente recordada del equipo (prefer, más abajo)
    const mineList = ranked.filter((s) => s.mine);
    // CineCalidad (02-12, pedido del usuario: «alta prioridad pero debajo de Mi fuente y NetMirror»): justo después de
    // ellas, antes de GnulaHD, Nuve+, VidRift y el resto
    const ccList = ranked.filter((s) => s.ccExtract);
    const usable = [...mineList, ...nmFirst, ...ccList, ...gnFirst, ...(vrAhead ? [...vrList, ...nuveItems] : [...nuveItems, ...vrList]), ...gnAfter, ...ranked.filter((s) => !s.mine && !s.nuve && !s.vrExtract && !s.gnula && !s.ccExtract && !(nmFirst.length && isNm(s)))];
    // 19-12 (el usuario: «obtener el video reproducible lo antes posible de cada fuente»; REGLA 6): un video guardado en
    // su servidor («Vidara/Savefiles/Filemoon guardado») es el MISMO video que entrega su sitio (GnulaHD, CineCalidad),
    // pero se abre directo, sin buscar en el sitio (~0,5–1 s contra 5–20 s). Va justo antes de la primera opción de su
    // sitio, con su misma prioridad (antes iba detrás de todas las fuentes en vivo y su sitio la hacía esperar). Nunca
    // sube por encima de Mi fuente ni de NetMirror: el sitio ya va después de ellas
    const savedHs = new Set(hsItems);
    const savedFrom = (x) => (!savedHs.has(x) ? [] : x.hsExtract?.host === 'filemoon' ? ['cinecalidad', 'gnula'] : ['vidara', 'savefiles'].includes(x.hsExtract?.host) ? ['gnula'] : []);
    const fromSite = (x, site) => (site === 'gnula' ? Boolean(x.gnula) : site === 'cinecalidad' ? Boolean(x.ccExtract) : false);
    for (const h of usable.filter((x) => savedFrom(x).length)) {
      const sites = savedFrom(h);
      const at = usable.findIndex((x) => sites.some((site) => fromSite(x, site)));
      const cur = usable.indexOf(h);
      if (at >= 0 && at < cur) { usable.splice(cur, 1); usable.splice(at, 0, h); }
    }
    // 1.9.203 (pedido del usuario 18-11: «tarda una barbaridad en reproducir un título»): en la app los torrents
    // (LaMovie, Peerflix) van SIEMPRE al final, después de todo lo demás (también de videoapi.la). Un torrent sin gente
    // compartiendo hacía esperar hasta 50 s cada uno antes de pasar a lo siguiente. Quedan de último respaldo
    // Mubiplex: baja prioridad (pedido del usuario 02-12): al final, después de todo lo demás salvo los torrents
    // Videro de FuegoCine (02-12, el usuario: «se pega mucho»: entrega 10–450 KB/s): también al final
    // NoTorrent (07-12, pedido del usuario: «prioridad muy baja, debajo de GnulaHD, de Videoapi…»): también al final
    const low = (s) => s.mubiplex || s.slowSource || isNoTorrent(s);
    if (usable.some(low)) usable.splice(0, usable.length, ...usable.filter((s) => !low(s)), ...usable.filter(low));
    // AnimeAV1 en japonés con subtítulos (02-12, pedido del usuario: «idealmente latino, si no en su idioma original»):
    // detrás de todo lo latino (antes solo de los torrents)
    if (usable.some((s) => s.subbed)) usable.splice(0, usable.length, ...usable.filter((s) => !s.subbed), ...usable.filter((s) => s.subbed));
    if (app) {
      const isTorrent = (s) => Boolean(s.pfExtract || s.lmExtract);
      if (usable.some(isTorrent)) usable.splice(0, usable.length, ...usable.filter((s) => !isTorrent(s)), ...usable.filter(isTorrent));
    }
    // Las que otro equipo ya vio que no lo tienen se saltan (siempre las mismas en todos los intentos de este play)
    if (seen.miss.size) usable.splice(0, usable.length, ...usable.filter((x) => !seen.miss.has(x.pool?.id)));
    // La fuente que ya funcionó en este título en el equipo (prefer=<id>, app 1.9.172) va primera: se va directo a ella
    if (prefer) {
      // Lo lento (Videro de FuegoCine) no se adelanta por recordado, salvo elegido a mano
      // 19-12: lo guardado de la fuente recordada (su mismo video, directo en el servidor) va con ella, justo antes
      const isPref = (x) => ((x.pool?.id === prefer || x.accountId === prefer) || (!pin && savedFrom(x).includes(prefer))) && (pin || !(x.slowSource || isNoTorrent(x)));
      const pref = usable.filter(isPref);
      // …pero nunca delante de Mi fuente (regla de arriba) ni de NetMirror (02-12, pedido del usuario: «NetMirror alta
      // prioridad, no más que Mi fuente»): con NETMIRROR_FIRST queda justo después de Mi fuente aunque el equipo (o otro
      // de la casa) recuerde otra fuente para este título
      // Salvo que el equipo la haya ELEGIDO A MANO (pin=1, app 1.9.315: botón «Fuente» del modo prueba): esa manda
      const nmTop = c.cfg.netmirrorFirst && !pin ? usable.filter((x) => !x.mine && isNm(x) && !isPref(x)) : [];
      // CineCalidad también va delante de la recordada (salvo elegida a mano)
      if (!pin) nmTop.push(...usable.filter((x) => x.ccExtract && !isPref(x)));
      if (pref.length) usable.splice(0, usable.length, ...mineList, ...nmTop, ...pref, ...usable.filter((x) => !isPref(x) && !x.mine && !nmTop.includes(x)));
    }
    // archive.org (archive.js, 14-12, pedido del usuario: «última opción de servidor»): un lugar reservado al final de
    // todo (después de los torrents y de la fuente recordada). No le pide nada a archive.org; recién si se llega a él
    // (todo lo demás falló) se busca de verdad. 0 subpeticiones en los demás plays
    if (round === 0 && c.cfg.archiveEnabled && !disabled?.has(ARCHIVE_ID)) usable.push(archivePlaceholder());
    let chosen = await timed('elegir', pick(c, usable.slice(attempt), titleKey));
    if (chosen?.arPending) {
      const real = await timed('archive', archiveCandidates(c, type, id).catch(() => []));
      chosen = real.length ? await pick(c, real, titleKey) : null;
    }
    // Se llegó al lugar reservado de videoapi.la (todo lo demás falló): ahora sí se espera la de verdad
    if (chosen?.pending) chosen = (await vapi.full)[0] || null;
    tried = list;
    // NetMirror/NasriPlay/TONPlayer/VidRift/Peerflix en el dispositivo: aún no se sabe si reproduce (lo dice la app/web con /dead si no)
    if (chosen && deadKey && !chosen.archive && !chosen.nmExtract && !chosen.npExtract && !chosen.tpExtract && !chosen.pfExtract && !chosen.nvExtract && !chosen.vrExtract && !chosen.gnExtract && !chosen.ccExtract && !chosen.lmExtract && !chosen.mdExtract && !chosen.pool?.playOnly) c.ctx.waitUntil(setPlayable(c, type, deadKey, 1, !c.cfg.quickCheckAddons.includes(chosen.pool?.id)).catch(() => {}));
    if (chosen) {
      const media = chosen.check?.media || null;
      return {
        url: chosen.check?.finalUrl || chosen.stream.url,
        // Nombre de la fuente, para que la app muestre de dónde sale el video ("Fuente: VidRift")
        source: chosen.pool?.name || null,
        // Id de la fuente: la app recuerda cuál funcionó en cada título (prefer=) y cuál no lo tiene (disabled=)
        sourceId: chosen.pool?.id || null,
        headers: chosen.stream.behaviorHints?.proxyHeaders?.request || chosen.headers || null,
        quality: chosen.info.quality ? `${chosen.info.quality}p` : null,
        codec: media?.video?.codec || chosen.info.codec,
        hdr: chosen.info.hdr,
        languages: chosen.info.languages,
        contentType: chosen.check?.contentType || null,
        sizeBytes: chosen.check?.size ?? null,
        durationSec: media?.durationSec ?? null,
        bitrateKbps: media?.bitrateKbps ?? null,
        video: media?.video ?? null,
        audioTracks: media?.audio ?? [],
        subtitles: media?.subtitles ?? [],
        // videoapi.la sin enlace libre: la web le pide a su extensión que saque el m3u8 de este reproductor
        extract: chosen.extract ? { player: chosen.stream.url } : null,
        // NetMirror: su CDN exige un Referer que la web no puede poner; lo pone la extensión (extension/rules.json)
        needsExtension: chosen.needsExtension ? NETMIRROR_ID : null,
        // Telegram (Mi fuente, 01-12): la app lo baja con su propia sesión de Telegram ({ channel, chat, msg })
        telegram: chosen.tgExtract || null,
        // NetMirror: la app lo saca desde el teléfono con estos datos (NetMirror.kt)
        netmirror: chosen.nmExtract || null,
        // NasriPlay: la app/web lo saca desde el dispositivo con estos datos (NasriPlay.kt / app.js)
        nasriplay: chosen.npExtract || null,
        // TONPlayer: la app/web resuelve el embed desde el dispositivo con estos datos
        tonplayer: chosen.tpExtract || null,
        // VidRift: la app de Android saca el m3u8 dual desde el teléfono con estos datos (VidRift.kt)
        vidrift: chosen.vrExtract || null,
        // GnulaHD: la app busca el título y saca el enlace latino desde el teléfono con estos datos (Gnula.kt)
        gnula: chosen.gnExtract || null,
        // CineCalidad: la app busca la película y saca el video de Filemoon desde el teléfono (CineCalidad.kt)
        cinecalidad: chosen.ccExtract || null,
        // REGLA 6: el video guardado en su servidor (Filemoon/Vidara/Savefiles), lo abre la app sin pasar por el sitio
        hoster: chosen.hsExtract || null,
        // MovieDays (app 1.9.272+): la app abre el reproductor y saca el MP4 desde el teléfono (MovieDays.kt)
        moviedays: chosen.mdExtract || null,
        // LaMovie: la app saca el magnet y lo reproduce con Peerflix (LaMovie.kt)
        lamovie: chosen.lmExtract || null,
        // Peerflix: la app de Android pide los torrents latinos y los reproduce desde el teléfono (Torrent.kt)
        peerflix: chosen.pfExtract || null,
        // Nuve+: la app de la casa le pide los enlaces y sigue la redirección (Nuve.kt). El Worker no lo toca
        nuve: chosen.nvExtract || null,
        // videoapi.la: su reproductor, para que la app pida otro servidor si este se traba (sin pasar por la API)
        videoapiPlayer: chosen.pool?.id === VIDEOAPI_POOL.id ? chosen.stream.player || null : null,
        preferredAudio: preferredAudio(media?.audio),
        attempt,
        timing: timing.join(', '),
        remaining: Math.max(0, usable.length - attempt - 1),
        // Las demás opciones, en orden: el cliente cambia al instante (attempt=N) si una falla o si
        // la red no alcanza para su tasa de bits, sin tener que adivinar
        // Carrera (app 1.9.172): las opciones que la app prueba A LA VEZ que esta (raceEntries). 0 subpeticiones
        race: app ? raceEntries(usable, attempt, va) : [],
        // Fuentes saltadas porque otro equipo vio que no lo tenían (si nada reproduce, la app las prueba igual: fresh=1)
        // 11-12: y las que no alcanzaron a responder a tiempo (capWait): en la última pasada sí entran
        skipped: app ? [...new Set([...seen.miss, ...late])] : [],
        // 12-12: solo las que no alcanzaron (la LG, que no hace la última pasada, no da el título por caído si hubo alguna)
        late,
        // Nuve+ de respaldo (1.9.191): sus datos ya van aquí, así si la carrera falla la app va directo a Nuve+ sin
        // volver a preguntarle a la API (~1 s menos). No le pide nada a Nuve+: solo se usa si se llega a ella
        standby: app ? usable.map((s, i) => [s, i]).filter(([s, i]) => i > attempt && s.nvExtract)
          .map(([s, i]) => ({ attempt: i, source: s.pool?.name || 'Nuve+', sourceId: s.pool?.id || NUVE_ID, nuve: s.nvExtract }))
          // 14-12: archive.org (último lugar, aún sin buscar) solo con su nombre, para que la lista «Fuente» del modo
          // prueba lo muestre. Solo Android (lm=1): la app usa de standby solo lo que trae `nuve`; la LG no lo recibe
          .concat(lm ? usable.map((s, i) => [s, i]).filter(([s, i]) => i > attempt && s.arPending)
            .map(([, i]) => ({ attempt: i, source: 'archive.org', sourceId: ARCHIVE_ID })) : []) : [],
        alternatives: usable.slice(attempt + 1).map((s, i) => ({
          attempt: attempt + 1 + i,
          quality: s.info.quality ? `${s.info.quality}p` : null,
          codec: s.check?.media?.video?.codec || s.info.codec,
          bitrateKbps: s.check?.media?.bitrateKbps ?? null,
          verified: Boolean(s.check?.ok),
        })),
      };
    }
    if (attempt > 0) return null; // ya no quedan alternativas
    // Otra vuelta solo si en esta una cuenta entró en límite (se piden los enlaces con otra); si no, no hay
    // nada nuevo que probar y repetir solo gastaría subpeticiones (tope de 50 por invocación)
    // Excepción: tras la 1.ª vuelta (lista quizá de caché) se pide una vez la lista nueva a las fuentes, por si
    // a la guardada le faltaba una (respondió tarde): las verificaciones fallidas siguen en caché y no se repiten
    if (free() === before && round > 0) break;
  }
  // Todos sus enlaces probados y fallidos, con sus fuentes disponibles (no es un límite de cuentas) y habiendo
  // enlaces (una lista vacía puede ser una fuente que no respondió): el título se oculta por un tiempo
  console.log('play sin enlace', titleKey, JSON.stringify(tried.map((s) => [s.pool.id, s.src.available, s.check?.reason || (s.check ? 'ok' : 'sin verificar')])));
  // Si NetMirror no se pudo consultar, tampoco: puede ser lo único que lo tiene (pasó con "El dinero, en pocas palabras")
  if (deadKey && attempt === 0 && !nmUnknown && tried.length && tried.every((s) => s.src.available && s.check && !s.check.ok)) {
    c.ctx.waitUntil(setPlayable(c, type, deadKey, 0).catch(() => {}));
  }
  return null;
}
