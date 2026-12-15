require('dotenv').config();
const express   = require('express');
const twilio    = require('twilio');
const { createClient } = require('@supabase/supabase-js');
const WebSocket        = require('ws');
const Anthropic = require('@anthropic-ai/sdk');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const axios     = require('axios');
const crypto    = require('crypto');

const app = express();
app.use(express.urlencoded({ extended: false }));
// Los correos que manda el script de Gmail traen el HTML completo: esa ruta acepta cuerpos grandes
// Rutas que reciben lotes grandes: correos completos, el índice de correos (25 × 6,000 caracteres) y la lista del
// Google Calendar. Con 100 kb el índice respondía 413 y el script de Gmail reintentaba la misma ventana para siempre
// (la cuenta principal se quedó en el 6-ago del 27-nov al 4-dic).
const _JSON_GRANDE = new Set(['/api/correo/ingest', '/api/chat-web', '/api/correo/indice', '/api/cal/sync', '/api/cal/hechos']);
app.use((req, res, next) => express.json({ limit: _JSON_GRANDE.has(req.path) ? '12mb' : '100kb' })(req, res, next));

// ── BLOQUEO DE ACCESO ────────────────────────────────────────────────────────
// Suspende el acceso de una cuenta NO admin (p. ej. Alicia) sin borrar nada: external_refs.acceso_bloqueado = true.
// Es reversible (poner el flag en false). Nunca aplica a ADMIN_A (Ángel) ni al modo fantasma (Ángel viéndola, solo lectura).
let _bloqueoCache = { t: 0, set: new Set() };
async function _bloqueos() {
  if (Date.now() - _bloqueoCache.t < 30000) return _bloqueoCache.set;
  _bloqueoCache.t = Date.now();
  try {
    const { data } = await sb.from('usuarios').select('telefono, external_refs, role').neq('role', 'ADMIN_A');
    _bloqueoCache.set = new Set((data || []).filter(u => (u.external_refs || {}).acceso_bloqueado === true).map(u => u.telefono));
  } catch (e) { console.error('[bloqueo] cargar:', e.message); }
  return _bloqueoCache.set;
}
function _invalidarBloqueos() { _bloqueoCache.t = 0; }
const _telNorm = p => { p = decodeURIComponent(String(p || '')); return /^whatsapp:/.test(p) ? p : 'whatsapp:+' + p.replace(/\D/g, ''); };
app.use(async (req, res, next) => {
  try {
    if (!/^\/api\//.test(req.path) || _esGhost(req)) return next();
    const set = await _bloqueos();
    if (!set.size) return next();
    let p = (req.body && (req.body.user_phone || req.body.phone)) || req.query.phone;
    if (!p) { const m = req.path.match(/^\/api\/(?:dashboard|whoami)\/(.+)$/); if (m) p = m[1]; }   // teléfono en la ruta
    if (p && set.has(_telNorm(p))) return res.status(403).json({ success: false, error: 'Acceso suspendido. Contacta a Ángel.', bloqueado: true });
    return next();
  } catch (e) { return next(); }
});
// Versión de los datos: cualquier escritura (de cualquiera de los dos, del webhook o de un cron) la sube y así el Inicio
// en caché deja de valer. El Inicio se sondea cada 2 s; sin esto cada sondeo recalculaba todo (1.5–3 s de servidor).
let _dashVer = 0;
const _dashCache = new Map();
const _NO_CAMBIA_INICIO = /^\/api\/(pareja\/(escribiendo|presencia|leido|visto)|correo\/token)/;   // avisos efímeros: no tocan los datos del Inicio
app.use((req, res, next) => { if ((req.method !== 'GET' && !_NO_CAMBIA_INICIO.test(req.path)) || req.path.startsWith('/cron')) _dashVer++; next(); });

// ── Validación de variables de entorno ──────────────────────────────────────
const REQUIRED_ENV = ['TWILIO_SID','TWILIO_TOKEN','GEMINI_API_KEY','SUPABASE_URL','SUPABASE_KEY'];
const _missingEnv  = REQUIRED_ENV.filter(k => !process.env[k]);
if (_missingEnv.length) {
  console.error('[FATAL] Missing env vars:', _missingEnv.join(', '));
  process.exit(1);
}

// ── Clientes ────────────────────────────────────────────────────────────────
const sb        = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
  realtime: { transport: WebSocket }
});
const anthropic = process.env.ANTHROPIC_KEY ? new Anthropic({ apiKey: process.env.ANTHROPIC_KEY }) : null;
const gemini    = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const twl       = twilio(process.env.TWILIO_SID, process.env.TWILIO_TOKEN);
const WA_FROM   = process.env.TWILIO_WHATSAPP_FROM;

// ── Helper: reintentar llamadas Gemini ante errores 503/429 ─────────────────
async function geminiWithRetry(fn, maxRetries = 3) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const msg = err?.message || '';
      const isRetryable = msg.includes('503') || msg.includes('429') ||
                          msg.includes('Service Unavailable') || msg.includes('overloaded');
      if (isRetryable && attempt < maxRetries) {
        // On 429, check if it's a daily quota (no point retrying until tomorrow)
        let isDailyQuota = false;
        let delay = (attempt + 1) * 2000;
        if (msg.includes('429')) {
          try {
            const details = err.errorDetails || [];
            isDailyQuota = details.some(d =>
              (d.violations || []).some(v => String(v.quotaId || '').includes('PerDay'))
            );
            if (!isDailyQuota) {
              const retryInfo = details.find(
                d => typeof d['@type'] === 'string' && d['@type'].includes('RetryInfo')
              );
              if (retryInfo?.retryDelay) {
                const secs = parseFloat(retryInfo.retryDelay);
                if (secs > 0) delay = Math.min((secs + 5) * 1000, 90_000);
              }
            }
          } catch {}
        }
        if (isDailyQuota) throw err;  // cuota diaria — no reintentar
        console.warn(`[Gemini] ${err.message.slice(0,80)} — reintento ${attempt + 1}/${maxRetries} en ${delay}ms`);
        await new Promise(r => setTimeout(r, delay));
      } else {
        throw err;
      }
    }
  }
}

// ── Helper: enviar WhatsApp ──────────────────────────────────────────────────
async function enviarWhatsApp(to, body) {
  try {
    await twl.messages.create({ from: WA_FROM, to, body });
  } catch (e) {
    console.error('Error enviando WA:', e.message);
  }
}

// ── Helpers: formato y fechas ────────────────────────────────────────────────
// Nunca redondear centavos: mostrar SIEMPRE los 2 decimales exactos del monto real.
const fmt       = n => '$' + Math.abs(+n || 0).toLocaleString('es-MX', {minimumFractionDigits:2, maximumFractionDigits:2});
const hoy       = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date());
const mesActual = () => hoy().slice(0, 7);

function getQuincena(fecha) {
  const d   = (fecha instanceof Date) ? fecha : new Date(fecha + 'T12:00:00');
  const day = d.getDate();
  const y   = d.getFullYear();
  const m   = d.getMonth(); // 0-indexed
  if (day >= 10 && day <= 24) {
    const mm = String(m + 1).padStart(2, '0');
    return { key: `${y}-${mm}-A`, inicio: `${y}-${mm}-10`, fin: `${y}-${mm}-24` };
  }
  if (day >= 25) {
    const mm  = String(m + 1).padStart(2, '0');
    const nm  = m === 11 ? 0 : m + 1;
    const ny  = m === 11 ? y + 1 : y;
    const nmm = String(nm + 1).padStart(2, '0');
    return { key: `${y}-${mm}-B`, inicio: `${y}-${mm}-25`, fin: `${ny}-${nmm}-09` };
  }
  // day 01-09 → quincena B del mes anterior
  const pm  = m === 0 ? 11 : m - 1;
  const py  = m === 0 ? y - 1 : y;
  const pmm = String(pm + 1).padStart(2, '0');
  const mm  = String(m + 1).padStart(2, '0');
  return { key: `${py}-${pmm}-B`, inicio: `${py}-${pmm}-25`, fin: `${y}-${mm}-09` };
}
const getQuincenaActual = () => getQuincena(hoy());

// Asserts de quincena — lanzan en startup si hay regresión
;[
  ['2026-06-15', '2026-06-A'], ['2026-06-10', '2026-06-A'], ['2026-06-24', '2026-06-A'],
  ['2026-06-05', '2026-05-B'], ['2026-01-03', '2025-12-B'],
  ['2026-06-25', '2026-06-B'], ['2026-06-30', '2026-06-B'],
].forEach(([f, k]) => {
  const got = getQuincena(f).key;
  if (got !== k) throw new Error(`getQuincena assert: ${f} → ${got} (esperado ${k})`);
});

// ── Compatibilidad con código existente ──────────────────────────────────────
const path    = require('path');
const fs      = require('fs');
// Identificador de build: usa el commit de git que Render inyecta automáticamente
// (RENDER_GIT_COMMIT — idéntico en TODAS las instancias que corren el mismo deploy)
// cuando existe; si no (desarrollo local), cae a un timestamp de arranque.
// Antes usábamos solo Date.now(), que genera un valor DISTINTO en cada proceso —
// con eso, un reinicio sin deploy real (Render free plan: suspensión por
// inactividad, reinicio por crash, o dos instancias solapadas unos segundos
// durante un rolling deploy) hacía que el cliente detectara "nueva versión" sin
// que hubiera código nuevo, disparando recargas de página (a veces en bucle).
// Con el commit de git, un simple reinicio del mismo código ya no dispara nada.
const DEPLOY_TS = process.env.RENDER_GIT_COMMIT || Date.now().toString(36);

// Headers que previenen caché en browser, CDN Railway (Hikari) y proxies intermedios
app.set('etag', false); // nunca enviar ETag — evita que CDNs interpreten respuestas como cacheables

const NO_CACHE_HEADERS = {
  'Cache-Control'    : 'no-store, no-cache, must-revalidate, proxy-revalidate',
  'Pragma'           : 'no-cache',
  'Expires'          : '0',
  'Surrogate-Control': 'no-store',   // Railway Hikari CDN
  'CDN-Cache-Control': 'no-store',   // Cloudflare / genérico
};

// index.html con _BUILD_TS inyectado — cargado una vez en memoria por deploy
// Inyectar el timestamp en el HTML permite que el cliente detecte un deploy nuevo
// aunque el CDN sirva HTML cacheado (el polling compara _BUILD_TS con /api/version)
const _rawHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const _injectedHtml = _rawHtml.replace(
  '<meta charset="UTF-8">',
  `<meta charset="UTF-8"><script>window._BUILD_TS='${DEPLOY_TS}';</script>`
);

// sw.js con DEPLOY_TS inyectado — debe ir ANTES de express.static
app.get('/sw.js', (_req, res) => {
  const sw = fs.readFileSync(path.join(__dirname, 'public', 'sw.js'), 'utf8')
               .replace(/DEPLOY_TS/g, DEPLOY_TS);
  res.set({ ...NO_CACHE_HEADERS, 'Content-Type': 'application/javascript; charset=utf-8', 'Service-Worker-Allowed': '/' });
  res.send(sw);
});

// Versión actual — el cliente consulta esto para detectar deploys nuevos
app.get('/api/version', (_req, res) => {
  res.set(NO_CACHE_HEADERS);
  res.json({ v: DEPLOY_TS, ts: Date.now() });
});

// index.html — sin ETag, sin caché, con _BUILD_TS inyectado
app.get('/', (_req, res) => {
  res.set(NO_CACHE_HEADERS);
  res.send(_injectedHtml);
});
// manifest.json: con ?t=<token válido de una cuenta NO admin, la PWA instalada arranca en /?t=<token>.
// Así Alicia no tiene que escribir su número al instalar la app (en iPhone la PWA no comparte
// almacenamiento con Safari). Sin token (o con uno inválido) se sirve el manifest normal.
app.get('/manifest.json', (req, res) => {
  const base = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'manifest.json'), 'utf8'));
  const t = String(req.query.t || '');
  if (t && verifyShareToken(t)) base.start_url = '/?t=' + encodeURIComponent(t);
  res.set({ ...NO_CACHE_HEADERS, 'Content-Type': 'application/manifest+json; charset=utf-8' });
  res.send(JSON.stringify(base));
});
app.use(express.static(path.join(__dirname, 'public'), { etag: false, lastModified: false }));
const genAI   = gemini;      // alias — código legacy usa genAI
const mes     = mesActual;   // alias — código legacy usa mes()
const CATEGORIAS  = ['Hogar','Comida','TDC','Despensa','Alicia','Ocio','Personales','Platina','Transporte','OTROS'];
const _catKeySrv = s => String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
function canonCategoria(c) {
  const t = String(c == null ? '' : c).trim();
  if (!t) return 'OTROS';
  const k = _catKeySrv(t);
  return k === 'pasajes' ? 'Transporte' : (CATEGORIAS.find(x => _catKeySrv(x) === k) || t);
}
const MEDIOS_PAGO = ['efectivo','transferencia','débito','Débito Banamex','Débito Revolut','Pluxee'];

// Corre `promise` pero si tarda más de `ms` devuelve `fallback` en lugar de colgar.
const withTimeout = (promise, ms, fallback) =>
  Promise.race([promise, new Promise(resolve => setTimeout(() => resolve(fallback), ms))]);

// ── Identificar usuario por número de teléfono ──────────────────────────────
async function identificarUsuario(phoneFrom) {
  let { data: usuario } = await sb
    .from('usuarios')
    .select('*')
    .eq('telefono', phoneFrom)
    .single();

  if (!usuario) {
    const esAngel = phoneFrom.includes(process.env.PHONE_ANGEL || 'XXXXX');
    const nuevoUsuario = {
      telefono:      phoneFrom,
      nombre:        esAngel ? 'Angel' : 'Usuario',
      role:          esAngel ? 'ADMIN_A' : 'USER_B',
      ai_preference: 'GEMINI',
      ai_model:      'gemini-2.5-flash',
    };
    const { data } = await sb.from('usuarios').insert(nuevoUsuario).select().single();
    return data || nuevoUsuario;
  }
  return usuario;
}

// ── Cargar contexto financiero completo del usuario ──────────────────────────
async function cargarContexto(userPhone, role) {
  const esAngel = role === 'ADMIN_A';
  const inicio  = mesActual() + '-01';

  const [
    { data: movs },
    { data: tdcs },
    { data: metasInd },
    { data: metasNidito },
    { data: presupuesto },
    { data: patrones },
  ] = await Promise.all([
    sb.from('movimientos').select('*').eq('user_phone', userPhone).gte('fecha', inicio).is('deleted_at', null).order('fecha', { ascending: false }).limit(30),
    esAngel ? sb.from('tdc').select('*').order('prioridad') : Promise.resolve({ data: [] }),
    sb.from('metas').select('*').eq('user_phone', userPhone).eq('tipo_meta', 'individual').is('deleted_at', null),
    sb.from('metas').select('*').eq('tipo_meta', 'nidito').is('deleted_at', null),
    sb.from('presupuesto').select('*').eq('user_phone', userPhone).eq('mes', mesActual()),
    sb.from('patrones_ia').select('*').eq('user_phone', userPhone).order('contador', { ascending: false }).limit(10),
  ]);

  return {
    movs:         movs || [],
    tdcs:         tdcs || [],
    metasInd:     metasInd || [],
    metasNidito:  metasNidito || [],
    presupuesto:  presupuesto || [],
    patrones:     patrones || [],
    gastosMes:    (movs || []).filter(m => m.tipo === 'GASTO').reduce((a, m) => a + (m.monto || 0), 0),
    ingresosMes:  (movs || []).filter(m => m.tipo === 'INGRESO').reduce((a, m) => a + (m.monto || 0), 0),
  };
}

// ── Historial de conversación persistente en Supabase ───────────────────────
// Los mensajes del chat IA viven 24 h: después se borran (pedido de Ángel, 2026-11-18). La app solo muestra el
// último intercambio; la IA recuerda lo de las últimas 24 h.
const CHAT_TTL_MS = 24 * 60 * 60 * 1000;
const chatCorte = () => new Date(Date.now() - CHAT_TTL_MS).toISOString();
async function purgarChatViejo(userPhone = null) {
  try {
    let q = sb.from('historial_chat').delete().lt('created_at', chatCorte());
    if (userPhone) q = q.eq('user_phone', userPhone);
    const { error } = await q;
    if (error) console.error('purgarChatViejo:', error.message);
  } catch (e) { console.error('purgarChatViejo:', e.message); }
}
setTimeout(() => purgarChatViejo(), 20000);
setInterval(() => purgarChatViejo(), 30 * 60 * 1000).unref?.();

async function cargarHistorial(userPhone, limite = 20) {
  const { data } = await sb.from('historial_chat')
    .select('role, content')
    .eq('user_phone', userPhone)
    .gte('created_at', chatCorte())
    .order('created_at', { ascending: false })
    .limit(limite);
  return (data || []).reverse(); // orden cronológico ascendente
}

async function guardarMensaje(userPhone, role, content) {
  await sb.from('historial_chat').insert({ user_phone: userPhone, role, content });
  purgarChatViejo(userPhone);

  // Mantener solo los últimos 50 mensajes por usuario (limpieza automática)
  const { data: todos } = await sb.from('historial_chat')
    .select('id')
    .eq('user_phone', userPhone)
    .order('created_at', { ascending: true });

  if (todos && todos.length > 50) {
    const idsViejos = todos.slice(0, todos.length - 50).map(r => r.id);
    await sb.from('historial_chat').delete().in('id', idsViejos);
  }
}

// ── Audit log ─────────────────────────────────────────────────────────────────
async function writeAuditLog(phone, tabla, accion, registroId, datosBefore, datosAfter, origen = 'whatsapp', texto_original = null) {
  try {
    await sb.from('audit_log').insert({
      user_phone:    phone,
      tabla,
      accion,
      registro_id:   registroId != null ? String(registroId) : null,
      datos_antes:   datosBefore  || null,
      datos_despues: datosAfter   || null,
      origen,
      texto_original,
    });
  } catch (e) { console.error('audit_log write error:', e.message); }
}

// ── USAGE LOGGING ─────────────────────────────────────────────────────────────
const PRECIOS_IA = {
  'claude-haiku-4-5-20251001': { input: 1.00,  output:  5.00, cacheRead: 0.10 },
  'claude-sonnet-4-6':         { input: 3.00,  output: 15.00, cacheRead: 0.30 },
  'gemini-2.5-flash':          { input: 0.15,  output:  0.60, cacheRead: 0    },
  'gemini-1.5-flash':          { input: 0.075, output:  0.30, cacheRead: 0    },
};

function logUsage(phone, modelo, usage, etapa) {
  if (!usage || !phone) return;
  const input_tokens       = usage.input_tokens       || usage.promptTokenCount           || 0;
  const output_tokens      = usage.output_tokens      || usage.candidatesTokenCount       || 0;
  const cache_read_tokens  = usage.cache_read_input_tokens || usage.cache_read_tokens     || 0;
  sb.from('usage_log').insert({ user_phone: phone, modelo, input_tokens, output_tokens, cache_read_tokens, etapa })
    .then(() => {}).catch(e => console.error('logUsage:', e.message));
}

// ── Acciones pendientes helpers ───────────────────────────────────────────────
async function getLastPendingAction(phone, estado = 'pending') {
  const { data } = await sb.from('acciones_pendientes')
    .select('*')
    .eq('user_phone', phone)
    .eq('estado', estado)
    .gt('expira_at', new Date().toISOString())
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return data || null;
}

async function undoLastAction(phone) {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data: entry } = await sb.from('audit_log')
    .select('*')
    .eq('user_phone', phone)
    .neq('accion', 'undo')
    .gt('created_at', cutoff)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!entry) return '❌ No hay acción reciente para deshacer (límite: 24h).';

  const now = new Date().toISOString();
  if (entry.accion === 'crear') {
    await sb.from(entry.tabla).update({ deleted_at: now }).eq('id', entry.registro_id);
    await writeAuditLog(phone, entry.tabla, 'undo', entry.registro_id, entry.datos_despues, null, 'undo');
  } else if (entry.accion === 'editar') {
    await sb.from(entry.tabla).update(entry.datos_antes).eq('id', entry.registro_id);
    await writeAuditLog(phone, entry.tabla, 'undo', entry.registro_id, entry.datos_despues, entry.datos_antes, 'undo');
  } else if (entry.accion === 'eliminar') {
    await sb.from(entry.tabla).update({ deleted_at: null }).eq('id', entry.registro_id);
    await writeAuditLog(phone, entry.tabla, 'undo', entry.registro_id, entry.datos_antes, null, 'undo');
  }
  if (entry.tabla === 'movimientos') programarMama(phone, entry.datos_antes, entry.datos_despues);   // el ingreso «Mamá» sigue al gasto
  return '↩️ Deshecho. El registro fue revertido.';
}

// ── BORRADO DE DATOS ─────────────────────────────────────────────────────────
async function ejecutarBorradoDatos(phone) {
  const now = new Date().toISOString();
  const purgeAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  // Soft-delete tablas operativas
  await Promise.all([
    sb.from('movimientos').update({ deleted_at: now }).eq('user_phone', phone).is('deleted_at', null),
    sb.from('metas').update({ deleted_at: now }).eq('user_phone', phone).is('deleted_at', null),
    // google_id:null + google_updated: borrar los datos de US NO borra tus eventos de Google Calendar (el trigger lo ve como sincronización)
    sb.from('calendario').update({ deleted_at: now, google_id: null, google_sync: 'ok', google_updated: now }).eq('user_phone', phone).is('deleted_at', null),
    sb.from('nidito').update({ deleted_at: now }).eq('created_by', phone).is('deleted_at', null),
  ]);
  // Hard-delete tablas sin soft-delete
  await Promise.all([
    sb.from('tdc').delete().eq('user_phone', phone),
    sb.from('presupuesto').delete().eq('user_phone', phone),
    sb.from('patrones_ia').delete().eq('user_phone', phone),
    sb.from('despensa').delete().eq('user_phone', phone),
    sb.from('acciones_pendientes').update({ estado: 'cancelled' }).eq('user_phone', phone).eq('estado', 'pending'),
  ]);
  // Marcar usuario para purga en 30 días
  const { data: cur } = await sb.from('usuarios').select('external_refs').eq('telefono', phone).single();
  const refs = { ...(cur?.external_refs || {}), borrar_definitivo_at: purgeAt };
  await sb.from('usuarios').update({ external_refs: refs }).eq('telefono', phone);
  await writeAuditLog(phone, 'usuarios', 'eliminar', phone, cur?.external_refs, { borrar_definitivo_at: purgeAt }, 'whatsapp');
  return `🗑 Datos eliminados.\nPurga definitiva programada: *${purgeAt.split('T')[0]}*.\nEscribe *deshacer* en las próximas 24h si fue un error.`;
}

async function purgarDatosVencidos() {
  try {
    const now = new Date().toISOString();
    const { data: users } = await sb.from('usuarios').select('telefono, external_refs');
    for (const u of (users || [])) {
      const purgeAt = u.external_refs?.borrar_definitivo_at;
      if (!purgeAt || purgeAt > now) continue;
      const p = u.telefono;
      await Promise.all([
        sb.from('movimientos').delete().eq('user_phone', p).not('deleted_at', 'is', null),
        sb.from('metas').delete().eq('user_phone', p).not('deleted_at', 'is', null),
        sb.from('calendario').delete().eq('user_phone', p).not('deleted_at', 'is', null),
        sb.from('nidito').delete().eq('created_by', p).not('deleted_at', 'is', null),
        sb.from('acciones_pendientes').delete().eq('user_phone', p),
        sb.from('audit_log').delete().eq('user_phone', p),
      ]);
      const refs = { ...(u.external_refs || {}) };
      delete refs.borrar_definitivo_at;
      refs.borrado_definitivo_at = now;
      await sb.from('usuarios').update({ external_refs: refs }).eq('telefono', p);
      console.log(`[PURGA] ${p} purgado definitivamente.`);
    }
  } catch (e) { console.error('Error en purga:', e.message); }
}
setInterval(purgarDatosVencidos, 24 * 60 * 60 * 1000);
purgarDatosVencidos().catch(() => {});

async function expirarAccionesPendientes() {
  try {
    const { count } = await sb.from('acciones_pendientes')
      .update({ estado: 'expirada' })
      .in('estado', ['pending', 'editing'])
      .lt('expira_at', new Date().toISOString())
      .select('id', { count: 'exact', head: true });
    if (count > 0) console.log(`[EXPIRY] ${count} acción(es) expiradas.`);
  } catch (e) { console.error('expirarAccionesPendientes:', e.message); }
}
setInterval(expirarAccionesPendientes, 15 * 60 * 1000);
expirarAccionesPendientes().catch(() => {});

// Parsea "mejor 450", "categoría comida", etc. y los fusiona con los datos existentes
function mergeEditIntent(datosActuales, editText) {
  const d = { ...datosActuales };

  const montoM = editText.match(/(?:mejor|monto|son|cuesta|fue|costó|pagué)\s*\$?\s*([\d,]+(?:\.\d+)?)/i)
               || editText.match(/^\$?\s*([\d,]+(?:\.\d+)?)$/);
  if (montoM) d.monto = parseFloat(montoM[1].replace(/,/g, ''));

  const catM = editText.match(/(?:categoría|categoria|cat)\s+(\w+)/i);
  if (catM) {
    const ci = catM[1].toLowerCase();
    const match = CATEGORIAS.find(c => c.toLowerCase().startsWith(ci));
    if (match) d.categoria = match;
  }

  const conceptoM = editText.match(/(?:concepto|fue en|en el|en la|en)\s+(.+)/i);
  if (conceptoM) d.concepto = conceptoM[1].trim();

  const medioM = editText.match(/(?:con|medio|pago con|pagué con)\s+(.+)/i);
  if (medioM) {
    const mi = medioM[1].toLowerCase();
    const match = MEDIOS_PAGO.find(m => m.toLowerCase().includes(mi));
    if (match) d.medio_pago = match;
  }
  return d;
}

// Intercept para comandos de confirmación/cancelación ANTES de llamar a la IA
async function handlePendingCommand(phone, lower) {
  const isConfirm = /^(1|si|sí|ok|✓|confirmo)$/i.test(lower);
  const isCancel  = /^(3|no|cancela|cancelar)$/i.test(lower);
  const isEdit    = /^(2|editar)$/i.test(lower);
  const isUndo    = /^deshacer$/i.test(lower);

  if (!isConfirm && !isCancel && !isEdit && !isUndo) return null;

  if (isUndo) return undoLastAction(phone);

  const pending = await getLastPendingAction(phone);

  if (isEdit) {
    if (!pending) return '⚠️ No hay acción pendiente para editar.';
    await sb.from('acciones_pendientes').update({ estado: 'editing' }).eq('id', pending.id);
    return 'Dime qué cambio (ej: *"mejor 450"* o *"categoría transporte"*)';
  }
  if (isConfirm) {
    if (!pending) return '⚠️ No hay acción pendiente por confirmar.';
    // Doble confirmación para borrar datos
    if (pending.datos?.accion === 'borrar_datos') {
      await sb.from('acciones_pendientes').update({ estado: 'done' }).eq('id', pending.id);
      if (pending.datos.paso === 1) {
        await sb.from('acciones_pendientes').insert({
          user_phone: phone, tipo: 'db_action',
          datos: { accion: 'borrar_datos', paso: 2 },
          estado: 'pending',
          expira_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        });
        return `⚠️ *ÚLTIMA CONFIRMACIÓN*\n\nSe eliminarán: movimientos, metas, TDC, calendario, presupuesto y patrones. Los datos con soft-delete se purgarán definitivamente en 30 días.\n\n¿Confirmas?\n*1* Sí, borrar todo · *3* Cancelar`;
      }
      if (pending.datos.paso === 2) {
        return await ejecutarBorradoDatos(phone);
      }
    }
    const dbRes = await executeDbAction(phone, pending.datos, 'whatsapp');
    await sb.from('acciones_pendientes').update({ estado: 'done' }).eq('id', pending.id);
    return `✓ Hecho. ${dbRes.startsWith('✅') ? '' : dbRes}`.trim();
  }
  if (isCancel) {
    if (!pending) return '⚠️ No hay acción pendiente por cancelar.';
    await sb.from('acciones_pendientes').update({ estado: 'cancelled' }).eq('id', pending.id);
    return '✗ Cancelado.';
  }
  return null;
}

// ── Verificar y alertar límite de presupuesto ────────────────────────────────
async function verificarLimitePresupuesto(userPhone, categoria, mes) {
  const { data: pres } = await sb.from('presupuesto')
    .select('limite').eq('user_phone', userPhone)
    .eq('categoria', categoria).eq('mes', mes).maybeSingle();
  if (!pres || pres.limite <= 0) return;

  const inicio = mes + '-01';
  const { data: movs } = await sb.from('movimientos').select('monto')
    .eq('user_phone', userPhone).eq('categoria', categoria)
    .eq('tipo', 'GASTO').gte('fecha', inicio).is('deleted_at', null);
  const total = (movs || []).reduce((a, m) => a + (m.monto || 0), 0);
  const pct   = Math.round(total / pres.limite * 100);

  const umbral = pct >= 100 ? 100 : pct >= 80 ? 80 : 0;
  if (!umbral) return;

  const ref = `limite-${categoria}-${mes}-${umbral}`;
  const { data: ya } = await sb.from('notificaciones_log')
    .select('id').eq('user_phone', userPhone).eq('referencia', ref).maybeSingle();
  if (ya) return;

  const icon = umbral >= 100 ? '🔴' : '🟡';
  const msg  = umbral >= 100
    ? `${icon} *¡Límite alcanzado en ${categoria}!*\n${fmt(total)} gastados de ${fmt(pres.limite)}. ¿Lo ajustamos?`
    : `${icon} *${categoria} al ${pct}%* de tu presupuesto (${fmt(total)} / ${fmt(pres.limite)})`;

  await enviarWhatsApp(userPhone, msg);
  await sb.from('notificaciones_log').insert({ user_phone: userPhone, tipo: 'limite', referencia: ref });
}

// ── Endpoints de cron jobs ────────────────────────────────────────────────────
app.post('/cron/:tipo', async (req, res) => {
  if (req.headers['x-cron-token'] !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'No autorizado' });
  }
  if (!RECORDATORIOS_WA) return res.status(200).json({ ok: true, desactivado: true });   // recordatorios por WhatsApp cancelados
  res.status(200).json({ ok: true });

  const tipo = req.params.tipo;
  const { data: usuarios } = await sb.from('usuarios').select('*');

  for (const u of (usuarios || [])) {
    try {
      if (tipo === 'resumen-diario') {
        const ctx = await cargarContexto(u.telefono, u.role);
        const neto = ctx.ingresosMes - ctx.gastosMes;
        const tdcPend = ctx.tdcs.reduce((a, t) => a + Math.max(0, (t.a_pagar || 0) - (t.pagado || 0)), 0);
        let msg = `🌙 *Resumen de hoy, ${u.nombre}*\n\n`;
        msg += `💸 Gastado hoy: ${fmt(ctx.movs.filter(m => m.fecha === hoy() && m.tipo === 'GASTO').reduce((a,m)=>a+m.monto,0))}\n`;
        msg += `📊 Neto del mes: ${fmt(neto)}\n`;
        if (u.role === 'ADMIN_A' && tdcPend > 0) {
          msg += `💳 TDC pendiente: ${fmt(tdcPend)}\n`;
        }
        if (ctx.metasNidito.length) {
          msg += `\n🏠 *Nidito:* ${ctx.metasNidito.map(m => {
            const pct = m.meta > 0 ? Math.round((m.actual||0)/m.meta*100) : 0;
            return `${m.nombre} ${pct}%`;
          }).join(' · ')}`;
        }
        await enviarWhatsApp(u.telefono, msg);

      } else if (tipo === 'recordatorio-tdc' && u.role === 'ADMIN_A') {
        const { data: amex } = await sb.from('tdc').select('*').eq('nombre', 'AMEX').single();
        if (amex) {
          const msg = `💳 *Recordatorio AMEX, ${u.nombre}*\n\nCuota mensual: ${fmt(904)}\nSaldo restante: ${fmt(Math.max(0,(amex.a_pagar||0)-(amex.pagado||0)))}\n\nRecuerda hacer la transferencia antes del día 30.`;
          await enviarWhatsApp(u.telefono, msg);
        }

      } else if (tipo === 'recordatorio-vales' && u.role === 'ADMIN_A') {
        const msg = `🛒 *¡Hoy llegan tus vales, ${u.nombre}!*\n\n${fmt(3566)} de despensa disponibles.\nRecuerda registrar cuando los uses: *"gasté X en despensa"*`;
        await enviarWhatsApp(u.telefono, msg);
      }
    } catch (e) {
      console.error(`Error en cron ${tipo} para ${u.telefono}:`, e.message);
    }
  }
});

// ── USER ───────────────────────────────────────────────────────────────────
async function getOrCreateUser(phone) {
  let { data: u } = await sb.from('usuarios').select('*').eq('telefono', phone).single();
  if (!u) {
    const { data: n } = await sb.from('usuarios').insert([{ telefono: phone, role: 'USER_B', ai_preference: 'GEMINI' }]).select().single();
    u = n;
  }
  return u;
}

// ── PATTERN LEARNING ───────────────────────────────────────────────────────
async function learnPattern(phone, mov) {
  if (!mov.concepto || mov.tipo !== 'GASTO') return;
  const key = mov.concepto.toLowerCase().trim();
  const { data: ex } = await sb.from('patrones_ia').select('*').eq('user_phone', phone).eq('concepto_clave', key).single();
  if (ex) {
    const n = (ex.contador || 1) + 1;
    const avg = ((ex.monto_promedio * (n - 1)) + (mov.monto || 0)) / n;
    await sb.from('patrones_ia').update({
      contador: n, monto_promedio: Math.round(avg * 100) / 100,
      medio_pago_usual: mov.medio_pago || ex.medio_pago_usual,
      categoria: mov.categoria || ex.categoria,
      ultima_vez: mov.fecha || hoy(), updated_at: new Date().toISOString()
    }).eq('id', ex.id);
  } else {
    await sb.from('patrones_ia').insert([{
      user_phone: phone, concepto_clave: key,
      categoria: mov.categoria, medio_pago_usual: mov.medio_pago || 'efectivo',
      monto_promedio: mov.monto, ultima_vez: mov.fecha || hoy()
    }]);
  }
}

// ── AUDIO TRANSCRIPTION (Gemini multimodal) ───────────────────────────────
async function transcribeAudio(mediaBuf, contentType, phone = '') {
  try {
    const base64 = mediaBuf.toString('base64');
    const mime   = contentType || 'audio/ogg';
    const model  = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });
    const result = await geminiWithRetry(() => model.generateContent([
      { inlineData: { mimeType: mime, data: base64 } },
      'Transcribe exactamente este audio en español. Devuelve solo el texto transcrito, sin comentarios adicionales.'
    ]));
    logUsage(phone, 'gemini-2.5-flash', result.response.usageMetadata, 'vision');
    return result.response.text().trim();
  } catch (e) {
    console.error('Audio transcription error:', e.message);
    return null;
  }
}

// ── PROACTIVE REMINDERS ────────────────────────────────────────────────────
const RECORDATORIOS_WA = process.env.RECORDATORIOS_WA === '1';   // cancelados: recordatorios de eventos, resumen diario, TDC y vales
async function checkAndSendReminders(phone) {
  if (!RECORDATORIOS_WA) return;
  const _tm = new Date(hoy() + 'T12:00:00'); _tm.setDate(_tm.getDate() + 1);
  const tStr = _tm.toISOString().split('T')[0];
  const { data: evs } = await sb.from('calendario').select('*')
    .eq('user_phone', phone).eq('fecha', tStr).eq('notificado', false);
  for (const ev of (evs || [])) {
    try {
      await twl.messages.create({
        from: WA_FROM, to: phone,
        body: `🔔 *Us — Recordatorio*\nMañana: *${ev.titulo}*\n📅 ${ev.fecha}${ev.hora ? ' a las ' + ev.hora : ''}\n${ev.descripcion || ''}`
      });
      await sb.from('calendario').update({ notificado: true }).eq('id', ev.id);
    } catch (e) { console.error('reminder err:', e.message); }
  }
}

// ── DB ACTION EXECUTOR ─────────────────────────────────────────────────────
const TABLAS_VALIDAS = ['movimientos','metas','calendario','tdc','presupuesto','nidito','usuarios','neg_transacciones','despensa','gastos_fijos'];
const TABLAS_SOFT_DELETE = ['movimientos','metas','calendario','nidito'];

// Texto "MEDIOS PAGO" para los prompts de extracción, con las cuentas de esa persona
function promptMedios(defs) {
  const lista = mediosDe(defs || CUENTAS_BASE), vales = (defs || []).find(d => d.tipo === 'vales' && d.medio);
  const bancos = (defs || []).filter(d => d.medio && d.tipo !== 'vales').map(d => '"' + d.medio + '"');
  return 'MEDIOS PAGO: ' + lista.join(', ')
    + (vales ? ' ("' + vales.medio + '" es la tarjeta de VALES DE DESPENSA: úsalo SIEMPRE que el usuario mencione ' + vales.medio + ', vales o vales de despensa — en gastos Y en ingresos, p.ej. "llegaron los vales" es un INGRESO con medio "' + vales.medio + '")' : '')
    + (bancos.length ? '; usa ' + bancos.join('/') + ' SOLO si el usuario nombra esa cuenta explícitamente' : '')
    + '; si solo dice "débito" sin banco, usa el genérico "débito". NO existen tarjetas de crédito como medio de pago: si el usuario menciona una TDC, usa "débito"';
}

// ── GASTOS PROGRAMADOS → PRESUPUESTO (no movimientos) ────────────────────────
// Un gasto futuro o explícitamente "programado" NO es un movimiento ya hecho:
// se guarda en external_refs.budget_q[quincena].gastos para que aparezca en
// "Presupuesto y Metas" en la quincena correspondiente, hasta que el usuario lo
// registre como gasto realizado (chat IA o manual) en su debido momento.
// Forma de pago de un gasto de Presupuesto = el método OFICIAL (efectivo, Débito Banamex, Pluxee, Otros…).
function medioToFormaPago(medio, defs) {
  if (medio) return medioCanon(medio, defs);
  const m = (medio || '').toLowerCase();
  if (m === 'efectivo') return 'efectivo';
  if (/\b(pluxee|vales)\b/.test(m)) return 'pluxee';
  if (m.includes('débito') || m.includes('debito')) return 'tarjeta_debito';
  return ''; // TDC / transferencia → no afecta el cálculo de retiro de efectivo
}

// ── GASTOS FIJOS (plantilla recurrente por quincena) ──────────────────────────────
// external_refs.gastos_esperados = [{_id, descripcion, monto, categoria, forma_pago, dias?, desde?}]. Sin "dias" el gasto
// aplica en TODAS las quincenas; con dias:[10] solo en la 1ª (10–24) y con dias:[25] solo en la 2ª (25–9). "desde" (clave
// de quincena) evita que aparezca en quincenas anteriores. El chat IA lo maneja con tabla "gastos_fijos"
// (crear / editar / eliminar) sin tener que reenviar la lista completa, y el Presupuesto lo pinta en cada quincena que toque.
const GF_DIAS = { A: [10], B: [25] };
const _gfNorm = s => String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
function gfAlcance(g) {   // 'todas' | 'A' | 'B'
  if (!((g && g.dias) || []).length) return 'todas';
  const a = _aplicaEnQuincena({ dias: g.dias }, 'A'), b = _aplicaEnQuincena({ dias: g.dias }, 'B');
  return a && b ? 'todas' : (a ? 'A' : 'B');
}
const gfLetras = alc => (alc === 'todas' ? ['A', 'B'] : [alc]);
// Acepta lo que mande la IA o el usuario: todas | ambas | primeras | 1ª | segundas | 2 | "1a y 2a"…
function gfParseQuincenas(v) {
  const t = _gfNorm(v);
  if (!t) return null;
  const hayA = t === 'a' || /(^|\s)(1|1as?|1ras?|1eras?|1ª|1°|uno|primer\w*)(\s|$)/.test(t);
  const hayB = t === 'b' || /(^|\s)(2|2as?|2das?|2ª|2°|dos|segund\w*)(\s|$)/.test(t);
  if (/\b(todas?|ambas|cada|siempre|las dos|los dos)\b/.test(t) || (hayA && hayB)) return 'todas';
  return hayA ? 'A' : (hayB ? 'B' : null);
}
const gfPalabra = alc => (alc === 'A' ? 'primeras' : alc === 'B' ? 'segundas' : 'todas');
function gfEtiqueta(g, semanal) {
  const a = gfAlcance(g);
  if (semanal) return a === 'todas' ? 'cada semana' : `la semana en que cae el día ${a === 'A' ? 10 : 25} de cada mes`;
  return a === 'todas' ? 'cada quincena' : (a === 'A' ? 'la 1ª quincena de cada mes (días 10–24)' : 'la 2ª quincena de cada mes (días 25–9)');
}
const _gfSlug = s => _gfNorm(s).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'gasto';
const _gfDesc = d => String((d && (d.descripcion || d.concepto || d.nombre || d.titulo)) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
const _gfCategoria = v => { const t = _gfNorm(v); return t ? (CATEGORIAS.find(c => _gfNorm(c) === t) || null) : null; };
function _gfInferCat(desc) {
  const t = String(desc || '').toLowerCase();
  if (/\b(gasolina|aceite|afina|suspensi|verificaci|tenencia|seguro.?coche|seguro.?auto|llanta|freno|bater[ií]a|refacci|platina)/.test(t)) return 'Platina';
  if (/\b(uber|didi|beat|lyft|cabify|metro\b|metrobus|metrobús|combi\b|cami[oó]n\b|taxi\b|caseta|transporte)/.test(t)) return 'Transporte';
  if (/\b(taco|restaur|fonda|torta|burger|hambur|sushi|pizza|caf[eé]\b|starbucks|comida|desayuno|cena\b)/.test(t)) return 'Comida';
  if (/\b(walmart|wally|chedraui|soriana|costco|oxxo|mercado\b|tianguis|abarrotes|super\b|súper\b|despensa|internet|cable)/.test(t)) return 'Despensa';
  if (/\b(apple.?music|claude|chatgpt|icloud|psico|doctor|dentista|farmacia|gym\b|gimnasio|spa\b|barber|peluquer|ropa\b|lentes\b)/.test(t)) return 'Personales';
  if (/\b(netflix|spotify|disney|hbo|prime.?video|apple.?tv|youtube|cine\b|concierto|videojuego|steam\b|playstation|xbox|viaje)/.test(t)) return 'Ocio';
  if (/\b(renta\b|luz\b|agua\b|gas\b|predial|mantenimiento)/.test(t)) return 'Hogar';
  if (/\b(m[ií]nimo|abono.?tdc|pago.?tarjeta|tdc\b)/.test(t)) return 'TDC';
  if (/\balicia\b/.test(t)) return 'Alicia';
  return 'OTROS';
}
// Perfil y lista de gastos fijos (lee también el formato antiguo gastos_fijos {nombre: monto})
async function _gfLeer(phone) {
  const { data: cur, error } = await sb.from('usuarios').select('external_refs').eq('telefono', phone).single();
  if (error || !cur) return null;
  const refs = { ...(cur.external_refs || {}) };
  const lista = (Array.isArray(refs.gastos_esperados) && refs.gastos_esperados.length ? refs.gastos_esperados
    : Object.entries(refs.gastos_fijos || {}).map(([k, v]) => ({ _id: 'lg-' + k, descripcion: k, monto: Number(v) || 0 }))).map(g => ({ ...g }));
  const semanal = /-W\d{2}$/.test(await claveUnidad(phone, hoy()).catch(() => ''));
  return { before: cur.external_refs || {}, refs, lista, semanal };
}
// ¿La clave de quincena/semana es la actual o una futura? (lo ya pasado no se toca)
function _gfVigente(key) {
  const sr = semanaRango(key);
  if (sr) return sr.to >= hoy();
  return /^\d{4}-\d{2}-[AB]$/.test(key) && key >= getQuincena(hoy()).key;
}
// Un gasto agendado de la quincena en curso ya se pagó si existe su movimiento "[Ppto] nombre" de esta quincena
async function _gfPagadoAhora(phone, desc) {
  try {
    const q = getQuincena(hoy());
    const { data } = await sb.from('movimientos').select('concepto').eq('user_phone', phone).eq('tipo', 'GASTO').is('deleted_at', null)
      .gte('fecha', q.inicio).lte('fecha', q.fin).ilike('concepto', '[Ppto] %');
    return (data || []).some(m => _gfNorm(String(m.concepto).replace(/^\[Ppto\]\s*/i, '')) === _gfNorm(desc));
  } catch { return false; }
}
const _gfRegistroAuditoria = (phone, antes, despues, origen, texto) =>
  writeAuditLog(phone, 'usuarios', 'gasto_fijo', phone, antes, despues, origen, texto).catch(() => {});

// Agenda (o actualiza) un gasto fijo. Devuelve el texto de confirmación, o un "❌ …" si no se guardó.
async function gastoFijoGuardar(phone, datos, origen = 'web', texto = null) {
  const d = datos || {}, desc = _gfDesc(d);
  if (!desc) return '❌ ¿Cómo se llama el gasto fijo? (ej. "Netflix")';
  const st = await _gfLeer(phone);
  if (!st) return '❌ No pude leer tu perfil, intenta de nuevo.';
  const { refs, lista, before, semanal } = st;
  const k = _gfNorm(desc);
  const idx = lista.findIndex(g => _gfNorm(g.descripcion) === k);
  const monto = Math.round((parseFloat(String(d.monto == null ? '' : d.monto).replace(/[$,\s]/g, '')) || 0) * 100) / 100;
  const alc = gfParseQuincenas(d.quincenas != null ? d.quincenas : (d.alcance != null ? d.alcance : d.quincena));
  const cat = _gfCategoria(d.categoria);
  const fpRaw = d.forma_pago || d.medio_pago || '';
  const fp = fpRaw ? medioToFormaPago(fpRaw, await cuentasDefPorTelefono(phone)) : '';
  let item, nuevo = false, propagadas = 0;
  if (idx < 0) {
    if (!(monto > 0)) return `❌ ¿De cuánto es el gasto fijo "${desc}"? Dime el monto.`;
    let id = 'gf-' + _gfSlug(desc);
    if (lista.some(g => g._id === id)) id += '-' + Date.now().toString(36).slice(-4);
    item = { _id: id, descripcion: desc, monto, categoria: cat || _gfInferCat(desc), ...(fp ? { forma_pago: fp } : {}), desde: getQuincena(hoy()).key };
    if (alc && alc !== 'todas') item.dias = GF_DIAS[alc];
    lista.push(item); nuevo = true;
  } else {
    item = { ...lista[idx] };
    if (monto > 0) item.monto = monto;
    if (cat) item.categoria = cat;
    if (fp) item.forma_pago = fp;
    if (alc) { if (alc === 'todas') delete item.dias; else item.dias = GF_DIAS[alc]; }
    if (!item._id) item._id = 'gf-' + _gfSlug(desc);
    lista[idx] = item;
    // Lo ya agendado (quincena en curso sin pagar y las siguientes) toma el cambio
    const letras = gfLetras(gfAlcance(item)), bq = { ...(refs.budget_q || {}) }, keyAhora = getQuincena(hoy()).key;
    const pagado = await _gfPagadoAhora(phone, item.descripcion);
    for (const key of Object.keys(bq)) {
      if (!_gfVigente(key)) continue;
      const lt = (/^\d{4}-\d{2}-([AB])$/.exec(key) || [])[1];
      if (lt && !letras.includes(lt)) continue;
      const qb = bq[key];
      if (!qb || !Array.isArray(qb.gastos)) continue;
      let cambio = false;
      const gs = qb.gastos.map(g => {
        if (_gfNorm(g.descripcion) !== k || (key === keyAhora && pagado)) return g;
        cambio = true; propagadas++;
        return { ...g, monto: item.monto, ...(item.categoria ? { categoria: item.categoria } : {}), ...(item.forma_pago ? { forma_pago: item.forma_pago } : {}) };
      });
      if (cambio) bq[key] = { ...qb, gastos: gs };
    }
    if (propagadas) refs.budget_q = bq;
  }
  refs.gastos_esperados = lista;
  const { error } = await sb.from('usuarios').update({ external_refs: refs }).eq('telefono', phone);
  if (error) return `❌ No se guardó el gasto fijo: ${error.message}`;
  await _gfRegistroAuditoria(phone, before, refs, origen, texto);
  const donde = gfEtiqueta(item, semanal);
  return `✅ Gasto fijo ${nuevo ? 'agendado' : 'actualizado'}: ${item.descripcion} · ${fmt(item.monto)}${item.categoria ? ' · ' + item.categoria : ''} → ${donde}.`
    + (nuevo ? ` Ya aparece en tu Presupuesto${item.desde && !semanal ? ' desde la ' + labelQuincena(item.desde) : ''}.` : (propagadas ? ` Lo ajusté también en ${propagadas} ${semanal ? 'semana' : 'quincena'}${propagadas !== 1 ? 's' : ''} ya agendada${propagadas !== 1 ? 's' : ''}.` : ''));
}

// Quita un gasto fijo de todas las quincenas, o solo de las primeras / segundas
async function gastoFijoEliminar(phone, datos, origen = 'web', texto = null) {
  const d = datos || {}, desc = _gfDesc(d);
  if (!desc) return '❌ ¿Cuál gasto fijo quito? Dime su nombre (ej. "Netflix").';
  const st = await _gfLeer(phone);
  if (!st) return '❌ No pude leer tu perfil, intenta de nuevo.';
  const { refs, lista, before, semanal } = st;
  const alc = gfParseQuincenas(d.quincenas != null ? d.quincenas : (d.alcance != null ? d.alcance : d.quincena)) || 'todas';
  const quitar = gfLetras(alc), k = _gfNorm(desc);
  let hits = lista.filter(g => _gfNorm(g.descripcion) === k);
  if (!hits.length) hits = lista.filter(g => { const n = _gfNorm(g.descripcion); return n && (n.includes(k) || k.includes(n)); });
  if (hits.length > 1) return `❌ Hay varios gastos fijos que coinciden con "${desc}": ${hits.map(g => g.descripcion).join(', ')}. ¿Cuál quito?`;
  const item = hits[0] || null, nombre = item ? item.descripcion : desc, nk = _gfNorm(nombre);
  let plantilla = false, queda = [];
  if (item) {
    const tenia = gfLetras(gfAlcance(item));
    queda = tenia.filter(l => !quitar.includes(l));
    if (queda.length !== tenia.length) {
      plantilla = true;
      if (!queda.length) refs.gastos_esperados = lista.filter(g => g !== item);
      else { item.dias = GF_DIAS[queda[0]]; refs.gastos_esperados = lista; }
    }
  }
  // Lo ya agendado en Presupuesto (quincena en curso sin pagar y las siguientes)
  const bq = { ...(refs.budget_q || {}) }, keyAhora = getQuincena(hoy()).key, pagado = await _gfPagadoAhora(phone, nombre);
  let purgadas = 0;
  for (const key of Object.keys(bq)) {
    if (!_gfVigente(key)) continue;
    const lt = (/^\d{4}-\d{2}-([AB])$/.exec(key) || [])[1];
    if (lt && !quitar.includes(lt)) continue;
    const qb = bq[key];
    if (!qb || !Array.isArray(qb.gastos)) continue;
    const gs = qb.gastos.filter(g => !(_gfNorm(g.descripcion) === nk && !(key === keyAhora && pagado)));
    if (gs.length !== qb.gastos.length) { purgadas += qb.gastos.length - gs.length; bq[key] = { ...qb, gastos: gs }; }
  }
  if (purgadas) refs.budget_q = bq;
  if (!plantilla && !purgadas) {
    if (item) return `ℹ️ "${nombre}" no estaba agendado en ${alc === 'todas' ? 'ninguna quincena' : (alc === 'A' ? 'las 1ª quincenas' : 'las 2ª quincenas')}: aplica en ${gfEtiqueta(item, semanal)}.`;
    const nombres = lista.map(g => g.descripcion).slice(0, 14).join(', ');
    return `❌ No encontré un gasto fijo llamado "${desc}".${nombres ? ' Tus gastos fijos: ' + nombres + '.' : ''}`;
  }
  const { error } = await sb.from('usuarios').update({ external_refs: refs }).eq('telefono', phone);
  if (error) return `❌ No se quitó el gasto fijo: ${error.message}`;
  await _gfRegistroAuditoria(phone, before, refs, origen, texto);
  const de = alc === 'todas' ? (semanal ? 'todas las semanas' : 'todas las quincenas') : (alc === 'A' ? 'las 1ª quincenas' : 'las 2ª quincenas');
  return `🗑️ Gasto fijo "${nombre}" quitado de ${de}.`
    + (queda.length && plantilla ? ` Sigue en ${queda[0] === 'A' ? 'las 1ª quincenas' : 'las 2ª quincenas'}.` : '')
    + (purgadas ? ` También lo saqué de ${purgadas} ${semanal ? 'semana' : 'quincena'}${purgadas !== 1 ? 's' : ''} ya agendada${purgadas !== 1 ? 's' : ''} en tu Presupuesto.` : '');
}

// Lista legible de los gastos fijos (para "¿cuáles son mis gastos fijos?")
function gastosFijosTexto(refs, semanal) {
  const l = (Array.isArray(refs.gastos_esperados) && refs.gastos_esperados.length ? refs.gastos_esperados
    : Object.entries(refs.gastos_fijos || {}).map(([k, v]) => ({ descripcion: k, monto: Number(v) || 0 })));
  if (!l.length) return 'Aún no tienes gastos fijos. Dime, por ejemplo: "agrega gasto fijo Netflix $199 en las segundas quincenas".';
  const linea = g => `  • ${g.descripcion} · ${fmt(g.monto)}${g.categoria ? ' (' + g.categoria + ')' : ''}`;
  const por = { todas: [], A: [], B: [] };
  l.forEach(g => por[gfAlcance(g)].push(g));
  const sum = a => a.reduce((s, g) => s + (Number(g.monto) || 0), 0);
  const out = ['📌 Tus gastos fijos:'];
  if (por.todas.length) out.push(`${semanal ? 'Cada semana' : 'Cada quincena'}:`, ...por.todas.map(linea));
  if (por.A.length) out.push(semanal ? 'Semana del día 10:' : '1ª quincena (días 10–24):', ...por.A.map(linea));
  if (por.B.length) out.push(semanal ? 'Semana del día 25:' : '2ª quincena (días 25–9):', ...por.B.map(linea));
  if (!semanal) out.push(`Total al mes: ${fmt(sum(por.todas) * 2 + sum(por.A) + sum(por.B))}`);
  if (refs.transporte_auto === true || refs.transporte_diario) out.push('Aparte, el Transporte se calcula solo por días hábiles.');
  return out.join('\n');
}

// Minúsculas sin acentos y de la MISMA longitud que el original, para recortar el texto original con los mismos índices
const _gfAlinear = s => Array.from(String(s || '')).map(c => { const n = c.normalize('NFD').replace(/[̀-ͯ]/g, ''); return (n.length === 1 ? n : c).toLowerCase(); }).join('');
// Reconoce "agrega/quita/sube el gasto fijo X $N en las primeras/segundas/todas las quincenas". Solo actúa si el mensaje dice
// "gasto fijo" (así no confunde "borra el último gasto" con esto). Devuelve null | {listar} | {error} | {accion, datos}.
function parseGastoFijoTexto(text) {
  const orig = String(text || '').trim();
  let a = _gfAlinear(orig), work = orig;
  const dice = /\bgastos?\s+fij[oa]s?\b/.test(a);
  // Sin decir "gasto fijo" basta una frase que solo tiene sentido para algo recurrente ("todas las quincenas", "las segundas quincenas", "cada quincena"…)
  const recurrente = /\b(?:primer[ao]s|segund[ao]s|1(?:ras|eras|as)|2(?:das|as)|todas|ambas|cada)\s+(?:las\s+)?quincenas\b|\bcada\s+quincena\b|\bquincenas?\s+de\s+cada\s+mes\b|\b(?:primer[ao]|segund[ao]|1(?:ra|era|a|ª)?|2(?:da|a|ª)?)\s+quincena\s+de\s+cada\s+mes\b/.test(a);
  if (!dice && !recurrente) return null;
  const RE_DEL  = /\b(quita|quitar|quitame|elimina|eliminar|eliminame|borra|borrar|borrame|cancela|cancelar|saca|sacar|remueve|remover|ya no pago|ya no tengo|deja de|dejar de)\b/;
  const RE_EDIT = /\b(sube|subir|baja|bajar|cambia|cambiar|actualiza|actualizar|edita|editar|modifica|modificar|ajusta|ajustar|aumenta|aumentar|reduce|reducir)\b/;
  const RE_ADD  = /\b(agrega|agregar|agregame|anade|anadir|registra|registrar|registrame|pon|poner|ponme|crea|crear|programa|programar|agenda|agendar|guarda|guardar|apunta|apuntar|incluye|incluir|nuevo|nueva|suma|sumar)\b/;
  const del = RE_DEL.test(a), edit = RE_EDIT.test(a), add = RE_ADD.test(a);
  if (!del && !edit && !add) {
    return dice && /\b(cuales|cuanto|cuantos|que|mis|lista|listar|muestra|muestrame|ver|dime|revisa|tengo)\b/.test(a) ? { listar: true } : null;
  }
  const blank = re => {
    const m = re.exec(a); if (!m) return null;
    const pad = ' '.repeat(m[0].length);
    a = a.slice(0, m.index) + pad + a.slice(m.index + m[0].length);
    work = work.slice(0, m.index) + pad + work.slice(m.index + m[0].length);
    return m;
  };
  // En qué quincenas
  const RE_TODAS = /\b(?:en\s+)?(?:todas|cada|ambas)\s+(?:las\s+)?quincenas?\b|\b(?:en\s+)?(?:las\s+)?dos\s+quincenas\b|\bambas\b/;
  const RE_A = /\b(?:en\s+)?(?:las?\s+)?(?:primer[ao]s?|1(?:ras?|eras?|as?|ª|°)?)\s+quincenas?\b/;
  const RE_B = /\b(?:en\s+)?(?:las?\s+)?(?:segund[ao]s?|2(?:das?|as?|ª|°)?)\s+quincenas?\b/;
  const hTodas = !!blank(RE_TODAS), hA = !!blank(RE_A), hB = !!blank(RE_B);
  const alc = hTodas || (hA && hB) ? 'todas' : (hA ? 'A' : (hB ? 'B' : null));
  blank(/\b(?:de\s+)?cada\s+mes\b|\btodos\s+los\s+meses\b|\bal\s+mes\b|\bmensual(?:es)?\b/);
  blank(/\bgastos?\s+fij[oa]s?\b/);
  [RE_DEL, RE_EDIT, RE_ADD].forEach(re => blank(re));
  // Monto: el que lleva "$", o el primer número
  let monto = 0;
  const RE_NUM = /(\$\s*)?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/g;
  let mm, mejor = null;
  while ((mm = RE_NUM.exec(a))) { if (mm[1]) { mejor = mm; break; } if (!mejor) mejor = mm; }
  if (mejor) {
    monto = parseFloat(mejor[2].replace(/,/g, '')) || 0;
    const pad = ' '.repeat(mejor[0].length);
    a = a.slice(0, mejor.index) + pad + a.slice(mejor.index + mejor[0].length);
    work = work.slice(0, mejor.index) + pad + work.slice(mejor.index + mejor[0].length);
  }
  blank(/\b(pesos|mxn|varos|lana)\b/);
  // Medio de pago y categoría
  let medio = '', categoria = null;
  const mp = blank(/\b(?:con|en|por|pago\s+con|pagado\s+con)\s+(?:la\s+)?(?:tarjeta\s+(?:de\s+)?)?(debito|efectivo|pluxee|vales)\b/);
  if (mp) medio = mp[1] === 'vales' ? 'pluxee' : mp[1];
  let par;
  while ((par = blank(/\(([^)]*)\)/))) {
    const inner = par[1];
    const c = _gfCategoria(inner);
    if (c) categoria = c;
    else if (/^(debito|efectivo|pluxee|vales)$/.test(inner.trim())) medio = inner.trim() === 'vales' ? 'pluxee' : inner.trim();
  }
  const cm = blank(/\bcategoria\s+([a-z]+)/);
  if (cm) categoria = _gfCategoria(cm[1]) || categoria;
  // Lo que queda es el nombre
  const STOP = /^(?:de|del|el|la|los|las|un|una|unos|unas|mi|mis|tu|en|para|a|al|por|que|se|llama|llamado|llamada|con|y|o|esa|ese|eso|todas|todos|cada|ambas|nuevo|nueva|recurrente|fijo|fija)$/;
  const words = work.replace(/[$,;:]/g, ' ').split(/\s+/).filter(Boolean);
  while (words.length && STOP.test(_gfAlinear(words[0]))) words.shift();
  while (words.length && STOP.test(_gfAlinear(words[words.length - 1]))) words.pop();
  let desc = words.join(' ').replace(/^[\s."'“”-]+|[\s."'“”-]+$/g, '');
  if (desc && desc === desc.toLowerCase()) desc = desc.charAt(0).toUpperCase() + desc.slice(1);   // "comida" → "Comida"
  if (!desc) return { error: '❌ ¿Cuál gasto fijo? Dime su nombre (ej. "Netflix").' };
  const accion = del ? 'eliminar' : (edit ? 'editar' : 'crear');
  const datos = { descripcion: desc };
  if (accion !== 'eliminar') {
    if (monto > 0) datos.monto = monto;
    if (categoria) datos.categoria = categoria;
    if (medio) datos.medio_pago = medio === 'debito' ? 'débito' : medio;
  }
  if (alc) datos.quincenas = gfPalabra(alc);
  else if (accion === 'crear') datos.quincenas = 'todas';
  return { accion, datos };
}
// Punto de entrada del chat: texto (lista o error) | { arg } listo para ejecutar/proponer | null si el mensaje no trata de gastos fijos
async function gastosFijosLocal(phone, text) {
  const p = parseGastoFijoTexto(text);
  if (!p) return null;
  if (p.error) return p.error;
  if (p.listar) { const st = await _gfLeer(phone); return st ? gastosFijosTexto(st.refs, st.semanal) : null; }
  return { arg: { tabla: 'gastos_fijos', accion: p.accion, datos: p.datos, texto_original: text } };
}

// ── SALDOS DE CUENTAS (monitoreo) ─────────────────────────────────────────────
// Cada persona tiene SUS cuentas (Ángel y Alicia no usan los mismos bancos): external_refs.cuentas_def es la lista
// [{key,label,tipo,color,medio,match}], external_refs.cuentas los saldos por key y cuentas_tasa el rendimiento anual.
// Sin lista guardada se usan los valores de origen: las 5 cuentas históricas de Ángel, y solo Efectivo para el resto.
// Un movimiento cuyo medio de pago corresponde a una cuenta ajusta AUTOMÁTICAMENTE su saldo, ADEMÁS de registrarse
// como gasto/ingreso normal — el saldo es solo un espejo de "cuánto dinero real queda ahí".
// tipo: efectivo | debito | ahorro | vales | otro. Solo las de ahorro reciben las "transferencias a ahorro".
const CUENTAS_ANGEL = [
  { key: 'efectivo',       label: 'Efectivo',         tipo: 'efectivo', color: '#22c55e' },
  { key: 'banamex',        label: 'Banamex · Débito', tipo: 'debito',   color: '#0ea5e9', medio: 'Débito Banamex', match: ['banamex'] },
  { key: 'revolut_debito', label: 'Revolut · Débito', tipo: 'debito',   color: '#14b8a6', medio: 'Débito Revolut', match: ['revolut'] },
  { key: 'revolut',        label: 'Revolut · Ahorro', tipo: 'ahorro',   color: '#8b5cf6' },
  { key: 'pluxee',         label: 'Pluxee · Vales',   tipo: 'vales',    color: '#f97316', medio: 'Pluxee', match: ['pluxee', 'vales'] },
];
const CUENTAS_BASE = [{ key: 'efectivo', label: 'Efectivo', tipo: 'efectivo', color: '#22c55e' }];
const CUENTA_TIPOS = ['efectivo', 'debito', 'ahorro', 'vales', 'otro'];
const CUENTA_COLORES = ['#0ea5e9', '#14b8a6', '#8b5cf6', '#f97316', '#ec4899', '#eab308', '#6366f1', '#10b981', '#f43f5e', '#06b6d4'];
const _ctaNorm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const _CTA_GENERICAS = new Set(['debito', 'ahorro', 'ahorros', 'tarjeta', 'cuenta', 'banco', 'vales', 'credito', 'nomina', 'inversion', 'para', 'del', 'las', 'los']);
function tokensCuenta(label) { return [...new Set(_ctaNorm(label).split(/[^a-z0-9]+/).filter(w => w.length >= 2 && !_CTA_GENERICAS.has(w)))]; }
function cuentasDefDe(refs, role) {
  const l = refs && refs.cuentas_def;
  if (Array.isArray(l)) return l;   // una lista vacía es válida: la persona quitó todas sus cuentas
  return role === 'ADMIN_A' ? CUENTAS_ANGEL : CUENTAS_BASE;
}
async function cuentasDefPorTelefono(phone) {
  try { const { data } = await sb.from('usuarios').select('external_refs, role').eq('telefono', phone).maybeSingle(); return cuentasDefDe(data?.external_refs || {}, data?.role); }
  catch { return CUENTAS_BASE; }
}
// Historial de saldos por cuenta (para seguir el rendimiento de ahorro/inversión): un punto por día, los últimos 120.
function _histCuenta(hist, key, saldo) {
  const mapa = { ...(hist || {}) }, hoyS = hoy();
  const lista = (Array.isArray(mapa[key]) ? mapa[key] : []).filter(p => p && p.f !== hoyS);
  mapa[key] = [...lista, { f: hoyS, s: Math.round((Number(saldo) || 0) * 100) / 100 }].slice(-120);
  return mapa;
}
const cuentasLabelDe = defs => Object.fromEntries(defs.map(d => [d.key, d.label]));
const saldoPorTipo = (refs, defs, tipo) => defs.filter(d => d.tipo === tipo).reduce((a, d) => a + (Number((refs.cuentas || {})[d.key]) || 0), 0);
const totalCuentas = (refs, defs) => defs.reduce((a, d) => a + (Number((refs.cuentas || {})[d.key]) || 0), 0);
// Medios de pago que ofrece una persona: los básicos + el medio de cada una de sus cuentas
// Métodos de pago OFICIALES = las cuentas de la persona (menos las de ahorro) + "Otros" (tarjetas de regalo, cupones,
// créditos…). Ángel: efectivo, Débito Banamex, Débito Revolut, Pluxee, Otros. Una cuenta nueva (Klar, Amazon…) se vuelve
// método de pago en toda la app sin tocar código.
const MEDIO_OTROS = 'Otros';
const medioDeCuenta = d => d.key === 'efectivo' ? 'efectivo' : (d.medio || d.label);
const mediosDe = defs => [...new Set([...(defs.some(d => d.key === 'efectivo') ? [] : ['efectivo']), ...defs.filter(d => d.tipo !== 'ahorro').map(medioDeCuenta), MEDIO_OTROS])];
// Cualquier texto de medio de pago ("débito", "transferencia", "tarjeta_debito", "vales", "AMEX"…) → uno de los oficiales.
// Débito/transferencia genéricos → la primera cuenta de débito (la de nómina); lo que no sea una cuenta propia → "Otros".
function medioCanon(medio, defs) {
  defs = defs || CUENTAS_ANGEL;
  const m = _ctaNorm(medio).replace(/_/g, ' ');
  if (!m) return 'efectivo';
  if (m === 'otros' || m === 'otro') return MEDIO_OTROS;
  const key = medioPagoACuentaKey(medio, defs) || medioPagoACuentaKey(m, defs);
  const d = key && defs.find(x => x.key === key);
  if (d && d.tipo !== 'ahorro') return medioDeCuenta(d);
  if (m === 'efectivo' || m === 'cash') return 'efectivo';
  if (/^(tarjeta (de )?)?debito$|^t\.? ?debito$|transfer|^spei$|^tarjeta$|^nomina$/.test(m)) { const db = defs.find(x => x.tipo === 'debito'); return db ? medioDeCuenta(db) : MEDIO_OTROS; }
  return MEDIO_OTROS;
}
async function medioCanonDe(phone, medio) { return medioCanon(medio, await cuentasDefPorTelefono(phone)); }
const _reCuenta = d => { const t = (d.match && d.match.length ? d.match : tokensCuenta(d.label)).map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')); return t.length ? new RegExp('\\b(' + t.join('|') + ')\\b') : null; };

// Tolerante a variantes ("Débito Banamex", "banamex débito", "tarjeta de vales", etc.) — no depende de que la IA
// (o el usuario) use el string exacto del medio. Las cuentas de ahorro nunca se eligen por el medio de pago.
function medioPagoACuentaKey(medioPago, defs) {
  const m = _ctaNorm(medioPago);
  if (!m) return null;
  defs = defs || CUENTAS_ANGEL;
  const ef = defs.find(d => d.key === 'efectivo');
  if (m === 'efectivo') return ef ? ef.key : null;
  for (const d of defs) { if (d.medio && _ctaNorm(d.medio) === m) return d.key; }
  if (/\b(pluxee|vales)\b/.test(m)) { const v = defs.find(d => d.tipo === 'vales'); if (v) return v.key; }
  for (const d of defs) {
    if (d.key === 'efectivo' || d.tipo === 'ahorro' || d.tipo === 'efectivo') continue;
    const re = _reCuenta(d); if (re && re.test(m)) return d.key;
  }
  return null;
}
// Cuenta de ahorro destino de una transferencia: la que el texto nombre, o la primera de ahorro
function cuentaAhorroKey(mov, defs) {
  const aho = (defs || CUENTAS_ANGEL).filter(d => d.tipo === 'ahorro');
  if (!aho.length) return null;
  const txt = _ctaNorm(`${mov?.concepto || ''} ${mov?.comentarios || ''}`);
  const hit = aho.find(d => { const re = _reCuenta(d); return re && re.test(txt); });
  return (hit || aho[0]).key;
}

// Mismo criterio que el resaltado "Ahorro" de la gráfica de dona (frontend, esAhorro()): "ahorro"
// en el concepto o los comentarios marca al GASTO como una TRANSFERENCIA a la cuenta de ahorro,
// no un gasto real.
function esTransferenciaAhorro(mov) {
  return /\bahorro\b/i.test(mov?.concepto || '') || /\bahorro\b/i.test(mov?.comentarios || '');
}

async function ajustarSaldoCuentaKey(phone, key, delta) {
  if (!key || !delta) return;
  try {
    const { data: cur } = await sb.from('usuarios').select('external_refs').eq('telefono', phone).single();
    const refs    = { ...(cur?.external_refs || {}) };
    const cuentas = { ...(refs.cuentas || {}) };
    cuentas[key]  = Math.round(((Number(cuentas[key]) || 0) + delta) * 100) / 100;
    refs.cuentas  = cuentas;
    await sb.from('usuarios').update({ external_refs: refs }).eq('telefono', phone);
  } catch (e) { console.error('ajustarSaldoCuentaKey error:', e.message); }
}

// Traduce un movimiento a su(s) efecto(s) en cuentas: [] si no aplica (monto 0, o su medio_pago
// no corresponde a ninguna cuenta monitoreada Y tampoco es una transferencia a ahorro).
// - GASTO: resta de la cuenta de origen (medio_pago). Si ADEMÁS es una transferencia a ahorro,
//   suma a la cuenta de ahorro — refleja ambos lados de la transferencia interna.
// - INGRESO: suma a la cuenta nombrada (p.ej. vales → Pluxee), EXCEPTO efectivo: el extractor
//   usa "efectivo" como valor por defecto cuando el usuario no dice el medio, y sueldos o
//   aguinaldos que llegan por banco terminarían inflando el efectivo con dinero que no existe.
// Un ingreso confirmado con el botón de "Ingresos esta quincena" (Presupuesto) SÍ es una señal explícita del destino,
// así que ese sí puede sumar al efectivo (p. ej. la beca que llega en efectivo).
const MARCA_INGRESO_RECIBIDO = 'Recibido (Presupuesto)';
const esIngresoConfirmado = m => m?.tipo === 'INGRESO' && String(m?.comentarios || '').includes(MARCA_INGRESO_RECIBIDO);
function impactoCuenta(mov, defs) {
  if (!mov || (mov.tipo !== 'GASTO' && mov.tipo !== 'INGRESO')) return [];
  const monto = Number(mov.monto) || 0;
  if (!monto) return [];
  const key = medioPagoACuentaKey(mov.medio_pago, defs);
  if (mov.tipo === 'INGRESO') return key && (key !== 'efectivo' || esIngresoConfirmado(mov)) ? [{ key, delta: +monto }] : [];
  const efectos = [];
  if (key) efectos.push({ key, delta: -monto });
  if (esTransferenciaAhorro(mov)) { const ak = cuentaAhorroKey(mov, defs); if (ak) efectos.push({ key: ak, delta: +monto }); }
  return efectos;
}

// Revierte el/los efecto(s) de "before" (estado previo, o null si es un alta) y aplica el/los de
// "after" (estado nuevo, o null si es baja). Cubre crear/editar/eliminar con una sola función,
// incluyendo cambios de banco, de monto, o que el texto deje de/empiece a mencionar "ahorro".
// Los movimientos creados ANTES de refs.cuentas_desde (momento en que se capturaron los saldos
// reales) ya están reflejados en esos saldos: editarlos o borrarlos no debe moverlos.
async function aplicarImpactoCuentas(phone, before, after) {
  let desde = null, defs = CUENTAS_BASE;
  try {
    const { data: u } = await sb.from('usuarios').select('external_refs, role').eq('telefono', phone).maybeSingle();
    desde = u?.external_refs?.cuentas_desde || null;
    defs = cuentasDefDe(u?.external_refs || {}, u?.role);
  } catch { /* sin línea base: se aplica todo, como antes */ }
  const cuenta = m => !(desde && m?.created_at && new Date(m.created_at) < new Date(desde));
  const efectos = [
    ...(cuenta(before) ? impactoCuenta(before, defs) : []).map(e => ({ key: e.key, delta: -e.delta })), // revertir lo anterior
    ...(cuenta(after)  ? impactoCuenta(after, defs)  : []),                                              // aplicar lo nuevo
  ];
  for (const e of efectos) await ajustarSaldoCuentaKey(phone, e.key, e.delta);
  programarMama(phone, before, after);   // gastos con «Mamá» en Notas → ingreso «Mamá» de la quincena
  await ajustarMetasPorAbono(phone, before, after).catch(e => console.error('[metas] abono:', e.message));
}

// ── ABONOS PROGRAMADOS DE METAS ───────────────────────────────────────────────
// Un abono programado es un gasto de Presupuesto «Abono <meta>» con «meta #<id>» en sus notas (ver POST /api/metas/:id/abonos).
// Al marcarlo como hecho se crea su movimiento con esas mismas notas: aquí lo efectuado se suma a lo ahorrado de la meta
// (y se resta si se desmarca, se borra o cambia de monto), así «lo que falta» siempre cuadra con los movimientos.
// Meta de AHORRO: las notas dicen «Ahorro», así que el abono es un traspaso a la cuenta de ahorro (no cuenta como gasto).
// Meta de COMPRA: es un pago real y cuenta como gasto. (Decisión de Ángel, 2026-12-04.)
const _metaDeMov = m => (m && !m.deleted_at && m.tipo === 'GASTO') ? Number((String(m.comentarios || '').match(/\bmeta #(\d+)\b/) || [])[1] || 0) : 0;
async function ajustarMetasPorAbono(phone, before, after) {
  const d = new Map(), a = _metaDeMov(before), b = _metaDeMov(after);
  if (a) d.set(a, (d.get(a) || 0) - (Number(before.monto) || 0));
  if (b) d.set(b, (d.get(b) || 0) + (Number(after.monto) || 0));
  for (const [id, delta] of d) {
    if (Math.abs(delta) < 0.005) continue;
    const ac = await _metaAcceso(id, phone);
    if (ac.err) continue;
    const actual = Math.max(0, Math.round(((Number(ac.m.actual) || 0) + delta) * 100) / 100);
    await sb.from('metas').update({ actual, updated_at: new Date().toISOString() }).eq('id', id);
  }
}

// ── GASTOS PAGADOS POR MAMÁ ──────────────────────────────────────────────────
// Un gasto con la palabra «Mamá» (o «Mama») en Notas lo pagó la mamá: entra también como ingreso por el mismo monto y en
// la MISMA fecha (un ingreso por gasto; desde 2026-12-04, antes uno agrupado por quincena). Se recalcula la quincena cada vez
// que se crea, edita o borra un gasto así. El ingreso va en efectivo y sin la marca «Recibido», así que no mueve saldos de cuentas
// (el gasto ya restó de la cuenta con que se pagó y el ingreso lo compensa en el balance). Solo desde MAMA_DESDE: antes
// de esa quincena los ingresos «Mamá» se capturaban a mano junto a cada gasto.
const RE_MAMA = /(^|[^a-záéíóúüñ])mam[aá]([^a-záéíóúüñ]|$)/i;
// Suscripciones y servicios que también paga Mamá aunque la nota no lo diga (pedido de Ángel, 2026-11-19): se reconocen
// por el concepto o la descripción (que trae el comercio cuando viene de un correo, de cualquiera de sus Gmail).
const RE_MAMA_SERV = /(^|[^a-z0-9])(disney|claude|anthropic|hbo|telcel|google|apple\s*music)([^a-z0-9]|$)/i;
const MARCA_MAMA = 'Auto · gastos pagados por Mamá';
const MAMA_DESDE = '2026-11-10';
const _sinAcento = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
const esServMama = m => RE_MAMA_SERV.test(_sinAcento(`${m.concepto || ''} · ${m.descripcion || ''}`));
const esGastoMama = m => !!m && m.tipo === 'GASTO' && !m.deleted_at && (RE_MAMA.test(String(m.comentarios || '')) || esServMama(m));
// Ingreso «Mamá» capturado a mano (o desde Presupuesto): cubre el gasto de Mamá del mismo monto, que ya no se suma al automático
const esIngresoMamaManual = m => !!m && m.tipo === 'INGRESO' && !m.deleted_at && RE_MAMA.test(String(m.concepto || '')) && !String(m.comentarios || '').startsWith(MARCA_MAMA);
const _mamaPend = new Map();
function programarMama(phone, ...movs) {
  for (const m of movs) {
    if (!m || !m.fecha) continue;
    const toca = m.tipo === 'GASTO' ? (RE_MAMA.test(String(m.comentarios || '')) || esServMama(m))
      : m.tipo === 'INGRESO' && RE_MAMA.test(String(m.concepto || '')) && !String(m.comentarios || '').startsWith(MARCA_MAMA);
    if (!toca) continue;
    const q = getQuincena(String(m.fecha).slice(0, 10));
    if (q.fin < MAMA_DESDE) continue;
    const k = phone + '|' + q.key;
    clearTimeout(_mamaPend.get(k));   // varios gastos seguidos (ticket, correo) → un solo recálculo
    _mamaPend.set(k, setTimeout(() => { _mamaPend.delete(k); recalcularMama(phone, q).catch(e => console.error('[mamá]', e.message)); }, 400));
  }
}
async function recalcularMama(phone, q) {
  const ini = q.inicio < MAMA_DESDE ? MAMA_DESDE : q.inicio;
  const { data: rows, error } = await sb.from('movimientos').select('id, tipo, concepto, descripcion, monto, fecha, comentarios, deleted_at')
    .eq('user_phone', phone).is('deleted_at', null).gte('fecha', ini).lte('fecha', q.fin);
  if (error) throw new Error(error.message);
  let gastos = (rows || []).filter(esGastoMama).sort((a, b) => a.id - b.id);
  // Lo que ya tiene su ingreso «Mamá» a mano (mismo monto) no se cuenta dos veces
  for (const im of (rows || []).filter(esIngresoMamaManual)) {
    const i = gastos.findIndex(g => Math.abs(Number(g.monto) - Number(im.monto)) <= 0.5);
    if (i >= 0) gastos.splice(i, 1);
  }
  // UN ingreso por CADA gasto de Mamá, con la fecha y el monto de ese gasto (pedido de Ángel, 2026-12-04: antes se
  // agrupaban en uno por quincena con la fecha del último gasto). El ingreso lleva el id del gasto en comentarios
  // («… · gasto #1234») para seguirlo si el gasto cambia de monto o fecha, o se borra.
  const autos = (rows || []).filter(m => m.tipo === 'INGRESO' && String(m.comentarios || '').startsWith(MARCA_MAMA)).sort((a, b) => a.id - b.id);
  const porGasto = new Map();
  autos.forEach(a => { const k = (String(a.comentarios).match(/gasto #(\d+)/) || [])[1]; if (k && !porGasto.has(+k)) porGasto.set(+k, a); });
  const usados = new Set(), ahora = new Date().toISOString();
  for (const g of gastos) {
    const d = { tipo: 'INGRESO', concepto: 'Mamá', categoria: 'Ingresos', monto: Math.round(Number(g.monto || 0) * 100) / 100, medio_pago: 'efectivo',
      fecha: String(g.fecha).slice(0, 10), descripcion: `Pagado por Mamá · ${String(g.concepto || 'gasto').replace(/^\[ppto\]\s*/i, '')}`.slice(0, 200),
      comentarios: `${MARCA_MAMA} · gasto #${g.id}` };
    const a = porGasto.get(g.id);
    if (a) {
      usados.add(a.id);
      if (Number(a.monto) !== d.monto || String(a.fecha).slice(0, 10) !== d.fecha || a.descripcion !== d.descripcion) await sb.from('movimientos').update(d).eq('id', a.id);
    } else await sb.from('movimientos').insert({ ...d, user_phone: phone });
  }
  const sobran = autos.filter(a => !usados.has(a.id)).map(a => a.id);   // agrupados viejos y los de gastos que ya no son de Mamá
  if (sobran.length) await sb.from('movimientos').update({ deleted_at: ahora }).in('id', sobran);
  _dashVer++;   // el Inicio en caché ya no vale
}
app.post('/api/mama/recalcular', async (req, res) => {   // recalcula las quincenas desde MAMA_DESDE (uso de mantenimiento)
  try {
    const phone = req.body?.user_phone; if (!phone) return res.status(400).json({ success: false, error: 'Falta user_phone' });
    const { data } = await sb.from('movimientos').select('fecha').eq('user_phone', phone).is('deleted_at', null).gte('fecha', MAMA_DESDE);
    const qs = {}; (data || []).forEach(m => { const q = getQuincena(String(m.fecha).slice(0, 10)); qs[q.key] = q; });
    for (const q of Object.values(qs)) await recalcularMama(phone, q);
    res.json({ success: true, quincenas: Object.keys(qs) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// El remanente (sobrante de la quincena anterior) lo calcula la app sola y ya se suma a los ingresos de la siguiente
// quincena. Registrarlo además como un ingreso lo contaría DOS veces e inflaría el balance (caso real: "Remanente"
// $308.50 capturado el 25-oct → la app mostraba +$258.78 cuando la quincena en realidad cerró en −$49.72).
const _esIngresoRemanente = d => d && d.tipo === 'INGRESO' && /^\s*(\[ppto\]\s*)?remanente\b/i.test(String(d.concepto || '').normalize('NFD').replace(/[̀-ͯ]/g, ''));
const MSG_REMANENTE_AUTO = 'El remanente de la quincena anterior ya se suma solo a tus ingresos: registrarlo como ingreso lo contaría dos veces. No se guardó.';

// Detecta si un GASTO debe tratarse como programado (presupuesto) y no como movimiento real.
function esGastoProgramado(datos, today) {
  if (!datos || datos.tipo !== 'GASTO') return false;
  if (datos.programado === true) return true;
  // Un gasto con fecha futura no puede ser un movimiento "ya hecho".
  if (datos.fecha && datos.fecha > today) return true;
  return false;
}

// Reglas DETERMINISTAS de categorización por palabra clave (chat IA web + WhatsApp).
// Se aplican a GASTOS sin importar lo que devuelva Gemini, para garantizar consistencia.
// Mutan `datos` en sitio. Precedencia: Alicia (siempre) > transporte (concreto) > Platina > golosinas.
function aplicarReglasCategoria(datos, textoOriginal = '') {
  if (!datos) return datos;
  const norm = s => String(s || '').toLowerCase()
    .replace(/[áàä]/g,'a').replace(/[éèë]/g,'e').replace(/[íìï]/g,'i')
    .replace(/[óòö]/g,'o').replace(/[úùü]/g,'u');   // minúsculas + sin acentos

  // 0) Pluxee (tarjeta de vales de despensa) — gastos E ingresos. "vales" en plural: "vale"
  //    en singular suele ser "ok". El texto completo del mensaje solo se usa si trae un único
  //    monto; en un mensaje con varios gastos, que UNA línea diga "vales" no debe marcar a todos.
  const propio = norm(`${datos.concepto || ''} ${datos.comentarios || ''} ${datos.medio_pago || ''}`);
  const unSoloMonto = (String(textoOriginal || '').match(/\d+(?:[.,]\d+)?/g) || []).length <= 1;
  const RE_VALES = /\b(pluxee|vales)\b/;
  const esPluxee = RE_VALES.test(propio) || (unSoloMonto && RE_VALES.test(norm(textoOriginal)));

  if (datos.tipo !== 'GASTO') {
    if (esPluxee) datos.medio_pago = 'Pluxee';
    return datos;
  }
  const blob = norm(`${datos.concepto || ''} ${datos.comentarios || ''} ${textoOriginal || ''}`);
  const has  = re => re.test(blob);

  // 1) Transporte público — define categoría Y medio de pago
  if (has(/\b(camion|micro|combi)\b/)) {
    datos.categoria  = 'Transporte';
    datos.medio_pago = 'efectivo';
  } else if (has(/\b(metro|metrobus)\b/)) {
    datos.categoria  = 'Transporte';
    datos.medio_pago = 'débito';
  }

  // 2) Golosinas → Ocio (salvo gasto de la Platina o ya marcado Transporte)
  if (has(/\b(golosina|golosinas)\b/) &&
      datos.categoria !== 'Platina' && datos.categoria !== 'Transporte') {
    datos.categoria = 'Ocio';
  }
  // 2b) Alicia → categoría propia "Alicia", gane a cualquier otra (el medio de pago de las
  //     reglas de transporte se conserva: "camión con Alicia" sigue siendo en efectivo).
  //     Igual que Pluxee: el mensaje completo solo cuenta si trae un único monto, para que
  //     en una lista de gastos la línea "… con Alicia" no arrastre a las demás.
  const RE_ALICIA = /\balicia\b/;
  const esAlicia = RE_ALICIA.test(propio) || (unSoloMonto && RE_ALICIA.test(norm(textoOriginal)));
  if (esAlicia) datos.categoria = 'Alicia';
  // "alicia" siempre deja rastro en comentarios (contexto pareja)
  if (esAlicia && !datos.comentarios) datos.comentarios = 'Alicia';

  // 3) "transferencia" → siempre se guarda como pagado con tarjeta de débito
  if (has(/\btransfer(?:encia|i)\b/)) datos.medio_pago = 'débito';

  // 4) Vales → Pluxee (va al final: nombrar la tarjeta de vales es la señal más explícita)
  if (esPluxee) datos.medio_pago = 'Pluxee';

  return datos;
}

// ── Semanas ISO 'YYYY-Www' (lunes a domingo): la unidad de presupuesto de Alicia ───────────────
function _lunesUTC(d) { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); const w = x.getUTCDay(); x.setUTCDate(x.getUTCDate() - (w === 0 ? 6 : w - 1)); return x; }
const _isoD = d => d.toISOString().slice(0, 10);
function semanaKey(fechaISO) {
  const lun = _lunesUTC(new Date(String(fechaISO).slice(0, 10) + 'T12:00:00Z'));
  const jue = new Date(lun); jue.setUTCDate(lun.getUTCDate() + 3);
  const y = jue.getUTCFullYear(), lun1 = _lunesUTC(new Date(Date.UTC(y, 0, 4)));
  return `${y}-W${String(1 + Math.round((jue - lun1) / 864e5 / 7 - 3 / 7)).padStart(2, '0')}`;
}
function semanaRango(qKey) {
  const m = String(qKey || '').match(/^(\d{4})-W(\d{2})$/); if (!m) return null;
  const lun = _lunesUTC(new Date(Date.UTC(+m[1], 0, 4))); lun.setUTCDate(lun.getUTCDate() + (+m[2] - 1) * 7);
  const dom = new Date(lun); dom.setUTCDate(lun.getUTCDate() + 6);
  return { from: _isoD(lun), to: _isoD(dom) };
}
// Clave del periodo de presupuesto de una cuenta para una fecha: semana (USER_B) o quincena (resto)
const _rolCache = new Map();
async function claveUnidad(phone, fecha) {
  let rol = _rolCache.get(phone);
  if (!rol || Date.now() - rol.t > 300000) {
    const { data } = await sb.from('usuarios').select('role').eq('telefono', phone).maybeSingle();
    rol = { v: data?.role || '', t: Date.now() }; _rolCache.set(phone, rol);
  }
  return rol.v === 'USER_B' ? semanaKey(fecha) : getQuincena(fecha).key;
}

// Etiqueta legible de quincena: "2026-06-B" → "2ª quincena de junio"
function labelQuincena(qKey) {
  const sr = semanaRango(qKey);
  if (sr) { const d = new Date(sr.from + 'T12:00:00Z'); return `semana del ${d.getUTCDate()} de ${['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'][d.getUTCMonth()]}`; }
  const m = String(qKey || '').match(/^(\d{4})-(\d{2})-([AB])$/);
  if (!m) return qKey;
  const meses = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  const nom = meses[parseInt(m[2], 10) - 1] || m[2];
  return (m[3] === 'A' ? '1ª' : '2ª') + ` quincena de ${nom}`;
}

async function addGastoProgramado(phone, datos, origen, texto_original) {
  const fecha = datos.fecha || hoy();
  const qKey  = await claveUnidad(phone, fecha);   // semana para Alicia, quincena para Ángel
  const { data: cur } = await sb.from('usuarios').select('external_refs').eq('telefono', phone).single();
  const refs = { ...(cur?.external_refs || {}) };
  if (!refs.budget_q) refs.budget_q = {};
  if (!refs.budget_q[qKey]) refs.budget_q[qKey] = { gastos: [], ingresos: [] };
  if (!Array.isArray(refs.budget_q[qKey].gastos)) refs.budget_q[qKey].gastos = [];
  const item = {
    _id: 'pg-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
    descripcion: datos.concepto || datos.descripcion || 'Gasto programado',
    monto: Number(datos.monto) || 0,
  };
  const fp = medioToFormaPago(datos.medio_pago, await cuentasDefPorTelefono(phone));
  if (fp) item.forma_pago = fp;
  refs.budget_q[qKey].gastos.push(item);
  const { error } = await sb.from('usuarios').update({ external_refs: refs }).eq('telefono', phone);
  if (error) return { error: error.message };
  await writeAuditLog(phone, 'usuarios', 'gasto_programado', phone, null, { qKey, item }, origen, texto_original);
  return { qKey, item, fecha };
}

// ── WISHLIST — reparto automático entre quincenas ────────────────────────────
// El usuario manda una lista de deseos por chat y el algoritmo la acomoda en las
// próximas quincenas según lo que realmente le quepa a cada una.
// Reglas acordadas con el usuario: arranca en la quincena SIGUIENTE (la actual ya
// está planeada), mete primero los artículos más baratos, y de lo libre de cada
// quincena solo ocupa el 80% — el 20% restante queda como colchón.
const WISHLIST_RESERVA       = 0.20;
const WISHLIST_INGRESO_BASE  = 14100;  // ingreso quincenal promedio, para quincenas aún sin ingresos capturados
const WISHLIST_MAX_QUINCENAS = 48;     // tope de seguridad: un artículo más caro que cualquier quincena no debe iterar al infinito

function siguienteQuincena(q) {
  const d = new Date(q.fin + 'T12:00:00');
  d.setDate(d.getDate() + 1);
  return getQuincena(d);
}

function _aplicaEnQuincena(item, letra, qKey) {
  if (item.desde && /^\d{4}-\d{2}-[AB]$/.test(qKey || '') && qKey < item.desde) return false;   // aún no empezaba
  const dias = item.dias || [];
  if (!dias.length) return true;
  return dias.some(d => letra === 'A' ? (d >= 10 && d <= 24) : (d >= 25 || d <= 9));
}

// ── Días hábiles (espejo del cliente): feriados de descanso obligatorio (LFT art. 74) + fines de semana ──
const _FER_SRV = {};
function feriadosMX(y) {
  if (_FER_SRV[y]) return _FER_SRV[y];
  const f = new Set(), p2 = n => String(n).padStart(2, '0');
  const lunes = (m, n) => 1 + ((1 - new Date(y, m, 1).getDay() + 7) % 7) + 7 * (n - 1);
  const add = (m, d) => f.add(`${y}-${p2(m + 1)}-${p2(d)}`);
  add(0, 1); add(1, lunes(1, 1)); add(2, lunes(2, 3)); add(4, 1); add(8, 16); add(10, lunes(10, 3)); add(11, 25);
  if (y >= 2024 && (y - 2024) % 6 === 0) add(11, 1);
  if (y >= 2021 && (y - 2021) % 3 === 0) add(5, 1 + ((7 - new Date(y, 5, 1).getDay()) % 7));
  return (_FER_SRV[y] = f);
}
const _esHabil = ds => { const w = new Date(ds + 'T12:00:00').getDay(); return w !== 0 && w !== 6 && !feriadosMX(+ds.slice(0, 4)).has(ds); };
function diasHabilesQuincena(q) {
  let n = 0; const d = new Date(q.inicio + 'T12:00:00'), fin = new Date(q.fin + 'T12:00:00');
  for (; d <= fin; d.setDate(d.getDate() + 1)) if (_esHabil(d.toISOString().slice(0, 10))) n++;
  return n;
}
// Transporte automático: gasto diario de lunes a viernes en días hábiles (combi + camión + metro).
const TRANSPORTE_DEF = { combi: 28, camion: 20, metro: 10 };
function transporteQuincena(refs, q) {
  const t = { ...TRANSPORTE_DEF, ...(refs.transporte_diario || {}) };
  const diario = (Number(t.combi) || 0) + (Number(t.camion) || 0) + (Number(t.metro) || 0), dias = diasHabilesQuincena(q);
  return { dias, diario, monto: Math.round(dias * diario * 100) / 100, tarifas: t };
}
// Ingresos predeterminados: 1ª quincena (10–24) y 2ª (25–9). La beca es mensual (día 1 → cae en la 2ª).
const INGRESOS_PRED = {
  A: [{ k: 'sueldo', descripcion: 'Sueldo', monto: 13776.37, dias: [10] }, { k: 'vales', descripcion: 'Vales', monto: 3566.22, dias: [10] }],
  B: [{ k: 'sueldo', descripcion: 'Sueldo', monto: 14202.37, dias: [25] }, { k: 'beca', descripcion: 'Beca', monto: 500, dias: [1] }],
};
const _sembrando = new Set();
// Pone los ingresos predeterminados en las quincenas que no tienen ninguno (la actual y las 11 siguientes), UNA vez
// por quincena: se vuelven datos reales (editables y borrables) y lo que borres no se vuelve a sembrar.
async function sembrarIngresosPred(phone, refs) {
  if (!refs || _sembrando.has(phone)) return refs;
  const hechos = new Set(Array.isArray(refs.ingresos_pred_sembrados) ? refs.ingresos_pred_sembrados : []);
  const claves = []; let q = getQuincena(hoy());
  for (let i = 0; i < 12; i++) { claves.push(q.key); q = siguienteQuincena(q); }
  const faltan = claves.filter(k => !hechos.has(k));
  if (!faltan.length && refs.transporte_auto !== undefined) return refs;
  _sembrando.add(phone);
  try {
    const nuevo = { ...refs, budget_q: { ...(refs.budget_q || {}) } };
    for (const k of faltan) {
      const qb = nuevo.budget_q[k] || { gastos: [], ingresos: [] };
      const hay = Array.isArray(qb.ingresos) && qb.ingresos.length;
      if (!hay) nuevo.budget_q[k] = { ...qb, gastos: Array.isArray(qb.gastos) ? qb.gastos : [], ingresos: INGRESOS_PRED[k.slice(-1)].map(it => ({ _id: `pd-${k}-${it.k}`, descripcion: it.descripcion, monto: it.monto, dias: it.dias })) };
      hechos.add(k);
    }
    nuevo.ingresos_pred_sembrados = [...hechos].sort();
    if (nuevo.transporte_auto === undefined) nuevo.transporte_auto = true;   // Transporte automático solo para esta cuenta
    const { error } = await sb.from('usuarios').update({ external_refs: nuevo }).eq('telefono', phone);
    return error ? refs : nuevo;
  } finally { _sembrando.delete(phone); }
}

// Espejo server-side de getGastosEsperados() del frontend: los gastos propios de la
// quincena (budget_q) mandan, y la plantilla global rellena lo que no esté cubierto.
function gastosEsperadosQuincena(refs, qKey) {
  const base = _gastosEsperadosBase(refs, qKey), q = _quincenaDeKey(qKey);
  if (!(refs.transporte_auto === true || refs.transporte_diario)) return base;   // sin transporte automático: tal cual
  const sin = base.filter(g => !/^transporte$/i.test((g.descripcion || '').trim()));
  if (!q) return base;
  const t = transporteQuincena(refs, q);
  return t.monto > 0 ? [...sin, { _id: '_transporte_', descripcion: 'Transporte', monto: t.monto, categoria: 'Transporte', forma_pago: 'efectivo' }] : sin;
}
function _quincenaDeKey(qKey) {
  const m = String(qKey || '').match(/^(\d{4})-(\d{2})-([AB])$/);
  return m ? getQuincena(`${m[1]}-${m[2]}-${m[3] === 'A' ? '15' : '28'}`) : null;
}
function _gastosEsperadosBase(refs, qKey) {
  const letra  = String(qKey || '').slice(-1);
  const global = (Array.isArray(refs.gastos_esperados) ? refs.gastos_esperados : [])
    .filter(g => _aplicaEnQuincena(g, letra, qKey));
  const qb = (refs.budget_q || {})[qKey];
  if (!qb) return global;
  const qItems = Array.isArray(qb.gastos) ? qb.gastos : [];
  const descs  = new Set(qItems.map(g => (g.descripcion || '').toLowerCase().trim()));
  return [...qItems, ...global.filter(g => !descs.has((g.descripcion || '').toLowerCase().trim()))];
}

// Ingreso de la quincena: el capturado para ESA quincena si existe; si no, el promedio.
function ingresoEsperadoQuincena(refs, qKey) {
  const qb = (refs.budget_q || {})[qKey];
  if (qb && Array.isArray(qb.ingresos) && qb.ingresos.length)
    return qb.ingresos.reduce((a, i) => a + (Number(i.monto) || 0), 0);
  return WISHLIST_INGRESO_BASE;
}

// Cuánto puede ocupar la wishlist en una quincena: lo libre, menos el colchón del 20%.
function capacidadWishlist(refs, qKey) {
  const ingreso = ingresoEsperadoQuincena(refs, qKey);
  const gastos  = gastosEsperadosQuincena(refs, qKey).reduce((a, g) => a + (Number(g.monto) || 0), 0);
  const libre   = ingreso - gastos;
  if (libre <= 0) return 0;
  return Math.round(libre * (1 - WISHLIST_RESERVA) * 100) / 100;
}

// Arma el plan de reparto sin escribir nada. Los artículos van ordenados de menor a
// mayor monto, así que en cuanto uno no quepa en la quincena, ninguno de los
// siguientes cabe tampoco y se pasa a la quincena que sigue.
function planearWishlist(refs, items, desdeQuincena) {
  const pendientes = [...items].sort((a, b) => (Number(a.monto) || 0) - (Number(b.monto) || 0));
  const plan = [];
  let q = desdeQuincena;
  for (let i = 0; i < WISHLIST_MAX_QUINCENAS && pendientes.length; i++) {
    let libre = capacidadWishlist(refs, q.key);
    const asignados = [];
    while (pendientes.length && (Number(pendientes[0].monto) || 0) <= libre) {
      const it = pendientes.shift();
      libre -= Number(it.monto) || 0;
      asignados.push(it);
    }
    if (asignados.length) plan.push({ qKey: q.key, items: asignados, sobrante: libre });
    q = siguienteQuincena(q);
  }
  return { plan, sinAcomodar: pendientes };
}

// Detecta y parsea una wishlist. Devuelve null si el texto no es una wishlist.
function parseWishlist(text) {
  const t = String(text || '').trim();
  if (!/\b(wish\s*list|lista\s+de\s+deseos)\b/i.test(t)) return null;
  let cuerpo = t.replace(/^[^\n:]*\b(wish\s*list|lista\s+de\s+deseos)\b[^\n:]*:?/i, '').trim();
  if (!cuerpo) return null;
  // La coma separa artículos, pero también es separador de miles ("2,300"). Se quitan
  // primero las comas que van entre dígitos para no partir un monto a la mitad.
  cuerpo = cuerpo.replace(/(\d),(?=\d{3}\b)/g, '$1');
  const items = [];
  for (const linea of cuerpo.split(/\n|,|;|·|•/).map(s => s.trim()).filter(Boolean)) {
    // El monto es el último número del renglón; todo lo anterior es la descripción.
    const m = linea.match(/^(.*?)[\s:–-]*\$?\s*(\d[\d,.]*)\s*(?:pesos|mxn|mx)?$/i);
    if (!m) continue;
    const descripcion = m[1].replace(/^[-*•\d.)\s]+/, '').trim();
    const monto       = parseFloat(m[2].replace(/,/g, ''));
    if (!descripcion || !isFinite(monto) || monto <= 0) continue;
    const cat = aplicarReglasCategoria({ tipo: 'GASTO', concepto: descripcion, categoria: 'Personales' }, descripcion);
    items.push({ descripcion, monto, categoria: cat.categoria || 'Personales' });
  }
  return items.length ? items : null;
}


// Reintenta una operación de Supabase ante fallas transitorias del lado de PostgREST/red.
// Visto en producción: bajo carga, el pool de conexiones mata el hilo a medio camino y el
// insert nunca llega a comprometerse — pero sin reintento, executeDbAction no se entera y
// termina confirmándole al usuario un registro que en realidad jamás se guardó.
async function conReintentos(fn, intentos = 3, esperaMs = 400) {
  let ultimoError;
  for (let i = 0; i < intentos; i++) {
    try {
      const r = await fn();
      if (r?.error) ultimoError = r.error;
      else return r;
    } catch (e) { ultimoError = e; }
    if (i < intentos - 1) await new Promise(res => setTimeout(res, esperaMs * (i + 1)));
  }
  return { data: null, error: ultimoError || new Error('Operación fallida tras reintentos') };
}

// ── RECURRENTES (modelo "perezoso", como MonAi) ──────────────────────────────
// No hay cron: cada vez que se abre la app se revisa si algún recurrente ya venció
// y se registra en ese momento. Si estuviste una semana sin entrar, al volver se
// crean todos los que tocaban, uno por fecha.
const _recEnCurso = new Set();    // evita que dos peticiones simultáneas dupliquen
const _recUltimaRev = new Map();  // phone -> timestamp de la última revisión
const REC_INTERVALO_MS = 10 * 60 * 1000;   // el dashboard se consulta cada 2s por la
// sincronización en vivo; sin este freno haríamos una consulta extra cada 2 segundos.

function _avanzarFecha(iso, frecuencia) {
  const d = new Date(iso + 'T12:00:00');
  if (frecuencia === 'diario')         d.setDate(d.getDate() + 1);
  else if (frecuencia === 'semanal')   d.setDate(d.getDate() + 7);
  else if (frecuencia === 'quincenal') d.setDate(d.getDate() + 15);
  else if (frecuencia === 'anual')     d.setFullYear(d.getFullYear() + 1);
  else                                 d.setMonth(d.getMonth() + 1);   // mensual
  return d.toISOString().slice(0, 10);
}

// Eventos de calendario recurrentes (columna `recurrente`: diario/semanal/mensual/anual)
// cuya fecha ya pasó: a diferencia de procesarRecurrentes (que CREA una fila de
// movimiento nueva por cada vencimiento), aquí el recordatorio vive en una sola
// fila y su `fecha` se adelanta en el lugar hasta quedar en el futuro — no hace
// falta conservar cada ocurrencia pasada de "cambiar el filtro del agua".
async function procesarEventosRecurrentes(phone) {
  const hoyStr = hoy();
  const { data: evts } = await sb.from('calendario')
    .select('id, fecha, recurrente')
    .eq('user_phone', phone).is('deleted_at', null)
    .not('recurrente', 'is', null).neq('recurrente', 'no')
    .lt('fecha', hoyStr);
  if (!evts?.length) return 0;
  let avanzados = 0;
  for (const e of evts) {
    let f = e.fecha, vueltas = 0;
    while (f < hoyStr && vueltas < 60) { f = _avanzarFecha(f, e.recurrente); vueltas++; }
    if (f !== e.fecha) {
      const { error } = await sb.from('calendario').update({ fecha: f }).eq('id', e.id);
      if (!error) avanzados++;
    }
  }
  return avanzados;
}

async function procesarRecurrentes(phone, forzar = false) {
  if (_recEnCurso.has(phone)) return 0;
  const ultima = _recUltimaRev.get(phone) || 0;
  if (!forzar && Date.now() - ultima < REC_INTERVALO_MS) return 0;
  _recUltimaRev.set(phone, Date.now());
  _recEnCurso.add(phone);
  try {
    // Eventos de calendario (columna propia `recurrente`) — independiente de los
    // recurrentes de movimientos de abajo, así que corre aunque `recs` esté vacío.
    await procesarEventosRecurrentes(phone).catch(e => console.error('eventos recurrentes:', e.message));

    const { data: cur } = await sb.from('usuarios').select('external_refs').eq('telefono', phone).single();
    const refs = { ...(cur?.external_refs || {}) };
    const recs = Array.isArray(refs.recurrentes) ? refs.recurrentes : [];
    if (!recs.length) return 0;

    const hoyStr = hoy();
    let creados = 0, cambio = false;

    for (const rec of recs) {
      if (rec.activo === false || !rec.proxima || !(Number(rec.monto) > 0)) continue;
      // Tope de seguridad: si lleva meses sin abrirse, no crear cientos de golpe.
      let vueltas = 0;
      while (rec.proxima <= hoyStr && vueltas < 24) {
        const payload = {
          user_phone: phone,
          tipo:       rec.tipo || 'GASTO',
          categoria:  rec.categoria || 'OTROS',
          concepto:   rec.concepto || 'Recurrente',
          monto:      Number(rec.monto) || 0,
          medio_pago: medioCanon(rec.medio_pago, cuentasDefDe(refs, null)),
          fecha:      rec.proxima,
          comentarios: 'Recurrente',
        };
        const { data, error } = await conReintentos(() =>
          sb.from('movimientos').insert(payload).select().single()
        );
        if (error || !data?.id) { console.error('recurrente falló:', error?.message); break; }
        await aplicarImpactoCuentas(phone, null, data).catch(() => null);
        await writeAuditLog(phone, 'movimientos', 'crear', data.id, null, data, 'recurrente', rec.concepto);
        creados++; cambio = true; vueltas++;
        rec.proxima = _avanzarFecha(rec.proxima, rec.frecuencia || 'mensual');
      }
    }

    if (cambio) {
      refs.recurrentes = recs;
      await sb.from('usuarios').update({ external_refs: refs }).eq('telefono', phone);
      console.log(`🔁 Recurrentes: ${creados} movimiento(s) creados para ${phone}`);
    }
    return creados;
  } catch (e) {
    console.error('procesarRecurrentes error:', e.message);
    return 0;
  } finally {
    _recEnCurso.delete(phone);
  }
}

async function executeDbAction(phone, arg, origen = 'whatsapp') {
  const { tabla, accion, id, datos, texto_original } = arg;
  try {
    if (!TABLAS_VALIDAS.includes(tabla)) {
      return `❌ Tabla '${tabla}' no existe. Tablas válidas: ${TABLAS_VALIDAS.join(', ')}`;
    }

    // ── gastos_fijos — plantilla recurrente por quincena (todas / primeras / segundas) ──
    if (tabla === 'gastos_fijos') {
      if (accion === 'eliminar') return await gastoFijoEliminar(phone, datos, origen, texto_original);
      return await gastoFijoGuardar(phone, datos, origen, texto_original);   // crear | editar
    }

    if (tabla === 'movimientos' && accion !== 'eliminar' && _esIngresoRemanente(datos)) return `❌ ${MSG_REMANENTE_AUTO}`;

    // Snapshot previo para editar/eliminar
    let snapshotBefore = null;
    if ((accion === 'editar' || accion === 'eliminar') && id) {
      const { data } = await sb.from(tabla).select('*').eq('id', id).maybeSingle();
      snapshotBefore = data;
    }

    // ── nidito — tabla compartida sin user_phone ─────────────────────────────
    if (tabla === 'nidito') {
      if (accion === 'crear') {
        const { data, error } = await sb.from('nidito').insert({ ...datos, created_by: phone }).select().single();
        if (error) return `❌ Error: ${error.message}`;
        await writeAuditLog(phone, tabla, accion, data?.id, null, data, origen, texto_original);
        return `✅ Agregado al Nidito ✓ ID: ${data?.id}`;
      }
      if (accion === 'editar') {
        const { data, error } = await sb.from('nidito').update({ ...datos, updated_at: new Date().toISOString() }).eq('id', id).select().single();
        if (error) return `❌ Error: ${error.message}`;
        await writeAuditLog(phone, tabla, accion, id, snapshotBefore, data, origen, texto_original);
        return `✅ Nidito #${id} actualizado.`;
      }
      if (accion === 'eliminar') {
        const { error } = await sb.from('nidito').update({ deleted_at: new Date().toISOString() }).eq('id', id);
        if (error) return `❌ Error: ${error.message}`;
        await writeAuditLog(phone, tabla, accion, id, snapshotBefore, null, origen, texto_original);
        return `🗑️ Eliminado del Nidito #${id}.`;
      }
    }

    // ── neg_transacciones — transacciones de negocios/proyectos ─────────────
    if (tabla === 'neg_transacciones') {
      if (accion === 'crear') {
        const { proyecto_id, ...rest } = datos || {};
        if (!proyecto_id) return `❌ neg_transacciones requiere proyecto_id. Especifica el proyecto.`;
        // Auto-calcular quincena_key desde fecha
        const fechaTx = rest.fecha || hoy();
        const d = new Date(fechaTx + 'T12:00:00');
        const qk = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${d.getDate()<=15?'1':'2'}`;
        const payload = { ...rest, proyecto_id, fecha: fechaTx, quincena_key: qk };
        const { data, error } = await sb.from('neg_transacciones').insert(payload).select().single();
        if (error) return `❌ Error: ${error.message}`;
        await writeAuditLog(phone, tabla, accion, data?.id, null, data, origen, texto_original);
        return `✅ Transacción registrada en negocio ✓ ID: ${data?.id}`;
      }
      if (accion === 'editar') {
        const { data, error } = await sb.from('neg_transacciones').update(datos).eq('id', id).select().single();
        if (error) return `❌ Error: ${error.message}`;
        await writeAuditLog(phone, tabla, accion, id, snapshotBefore, data, origen, texto_original);
        return `✅ Transacción #${id} actualizada.`;
      }
      if (accion === 'eliminar') {
        const { error } = await sb.from('neg_transacciones').delete().eq('id', id);
        if (error) return `❌ Error: ${error.message}`;
        await writeAuditLog(phone, tabla, accion, id, snapshotBefore, null, origen, texto_original);
        return `🗑️ Transacción #${id} eliminada.`;
      }
    }

    // ── despensa — lista de compras ───────────────────────────────────────────
    if (tabla === 'despensa') {
      if (accion === 'crear') {
        const { data, error } = await sb.from('despensa').insert({ ...datos, user_phone: phone }).select().single();
        if (error) return `❌ Error: ${error.message}`;
        await writeAuditLog(phone, tabla, accion, data?.id, null, data, origen, texto_original);
        if (data?.compra_quincena !== false) await marcarDespensaQ(phone);   // la Despensa vuelve a la quincena en curso
        return `✅ Agregado a la despensa ✓ ID: ${data?.id}`;
      }
      if (accion === 'editar') {
        const { data, error } = await sb.from('despensa').update(datos).eq('id', id).eq('user_phone', phone).select().single();
        if (error) return `❌ Error: ${error.message}`;
        await writeAuditLog(phone, tabla, accion, id, snapshotBefore, data, origen, texto_original);
        if (datos?.compra_quincena === true) await marcarDespensaQ(phone);
        return `✅ Despensa #${id} actualizado.`;
      }
      if (accion === 'eliminar') {
        const { error } = await sb.from('despensa').delete().eq('id', id).eq('user_phone', phone);
        if (error) return `❌ Error: ${error.message}`;
        await writeAuditLog(phone, tabla, accion, id, snapshotBefore, null, origen, texto_original);
        return `🗑️ Item #${id} eliminado de despensa.`;
      }
    }

    // ── usuarios — merge en external_refs ────────────────────────────────────
    if (tabla === 'usuarios') {
      const { data: cur } = await sb.from('usuarios').select('external_refs').eq('telefono', phone).single();
      const nuevos = { ...(datos || {}) };
      if (Array.isArray(nuevos.gastos_esperados)) {
        // Se une por nombre con lo que ya existe: reenviar la lista incompleta no borra gastos fijos (para quitar uno: tabla gastos_fijos)
        const prev = Array.isArray(cur?.external_refs?.gastos_esperados) ? cur.external_refs.gastos_esperados : [];
        const uni = prev.map(g => ({ ...g }));
        nuevos.gastos_esperados.forEach(g => {
          const i = uni.findIndex(x => _gfNorm(x.descripcion) === _gfNorm(g.descripcion));
          if (i >= 0) uni[i] = { ...uni[i], ...g }; else uni.push({ ...g, desde: g.desde || getQuincena(hoy()).key });
        });
        nuevos.gastos_esperados = uni;
      }
      const refs = { ...(cur?.external_refs || {}), ...nuevos };
      const { error } = await sb.from('usuarios').update({ external_refs: refs }).eq('telefono', phone);
      if (error) return `❌ Error: ${error.message}`;
      await writeAuditLog(phone, tabla, 'editar', phone, cur?.external_refs, refs, origen, texto_original);
      return `✅ Perfil personal actualizado.`;
    }

    // ── presupuesto — redirect si la IA usa campos de gasto en lugar de {categoria,limite,mes} ─
    // Ocurre cuando el modelo confunde "gastos fijos a todas las quincenas" con tabla presupuesto.
    if (tabla === 'presupuesto' && accion === 'crear' && (datos?.concepto || datos?.descripcion)) {
      return await gastoFijoGuardar(phone, { ...datos, medio_pago: datos.medio_pago || datos.forma_pago }, origen, texto_original);
    }

    if (accion === 'crear') {
      // ── Reglas deterministas de categorización (palabras clave) ────────────
      if (tabla === 'movimientos') aplicarReglasCategoria(datos, texto_original);
      if (tabla === 'movimientos' && datos && datos.categoria !== undefined) datos.categoria = canonCategoria(datos.categoria);
      if (tabla === 'movimientos' && datos && (accion === 'crear' || datos.medio_pago !== undefined)) datos.medio_pago = await medioCanonDe(phone, datos.medio_pago);
      // ── Gasto programado/futuro → Presupuesto, NO movimiento real ──────────
      if (tabla === 'movimientos' && esGastoProgramado(datos, hoy())) {
        const r = await addGastoProgramado(phone, datos, origen, texto_original);
        if (r.error) return `❌ Error: ${r.error}`;
        arg._programado = true; arg._qKey = r.qKey;   // marca para el resumen del chat
        return `✅📅 Gasto programado en Presupuesto: ${datos.concepto || ''} · ${fmt(datos.monto || 0)} → ${labelQuincena(r.qKey)}`;
      }
      const { programado, ...cleanDatos } = datos || {};   // 'programado' no es columna de la tabla
      // Anti-duplicado SOLO para reintentos internos: si un intento falla con error pero el
      // insert ya se había comprometido, el reintento metería la fila dos veces. Antes de
      // reintentar se busca una fila idéntica creada DESPUÉS de empezar esta operación.
      // No se compara contra movimientos previos: lo que el usuario escribe (incluso dos
      // líneas idénticas en un mismo mensaje) se registra siempre; el reenvío accidental del
      // mismo texto ya lo cubre el dedup de /api/chat-web.
      const t0 = new Date(Date.now() - 1000).toISOString();
      let intento = 0;
      const { data, error } = await conReintentos(async () => {
        if (intento++ > 0 && tabla === 'movimientos' && cleanDatos?.concepto != null) {
          const { data: previo } = await sb.from('movimientos')
            .select('*').eq('user_phone', phone)
            .eq('monto', cleanDatos.monto).eq('tipo', cleanDatos.tipo)
            .eq('concepto', cleanDatos.concepto)
            .is('deleted_at', null).gte('created_at', t0)
            .limit(1).maybeSingle();
          if (previo?.id) return { data: previo, error: null };
        }
        return sb.from(tabla).insert({ ...cleanDatos, user_phone: phone }).select().single();
      });
      // Sin fila+id de vuelta NO se considera exitoso, aunque no haya `error` explícito —
      // así nunca se le confirma al usuario un registro que en realidad no quedó guardado.
      if (error || !data?.id) return `❌ Error: ${error?.message || 'no se pudo confirmar el registro, intenta de nuevo'}`;
      if (tabla === 'movimientos' && cleanDatos?.tipo === 'GASTO') {
        await learnPattern(phone, cleanDatos);
        await verificarLimitePresupuesto(phone, cleanDatos.categoria, mesActual()).catch(() => null);
      }
      if (tabla === 'movimientos') await aplicarImpactoCuentas(phone, null, data);
      await writeAuditLog(phone, tabla, accion, data?.id, null, data, origen, texto_original);
      return `✅ ${tabla === 'calendario' ? 'Evento agendado' : 'Registrado'} ✓ ID: ${data?.id}`;
    }
    if (accion === 'editar') {
      const { data, error } = await sb.from(tabla).update(datos).eq('id', id).eq('user_phone', phone).select().single();
      if (error) return `❌ Error: ${error.message}`;
      if (tabla === 'movimientos') await aplicarImpactoCuentas(phone, snapshotBefore, data);
      await writeAuditLog(phone, tabla, accion, id, snapshotBefore, data, origen, texto_original);
      return `✅ Registro ${id} actualizado.`;
    }
    if (accion === 'eliminar') {
      if (TABLAS_SOFT_DELETE.includes(tabla)) {
        const { error } = await sb.from(tabla).update({ deleted_at: new Date().toISOString() }).eq('id', id).eq('user_phone', phone);
        if (error) return `❌ Error: ${error.message}`;
      } else {
        const { error } = await sb.from(tabla).delete().eq('id', id).eq('user_phone', phone);
        if (error) return `❌ Error: ${error.message}`;
      }
      if (tabla === 'movimientos') await aplicarImpactoCuentas(phone, snapshotBefore, null);
      await writeAuditLog(phone, tabla, accion, id, snapshotBefore, null, origen, texto_original);
      return `🗑️ Registro ${id} eliminado.`;
    }
    return '❌ Acción no reconocida.';
  } catch (e) { return `❌ DB error: ${e.message}`; }
}

// ── INTENT EXTRACTION (Gemini Flash — todos los usuarios) ────────────────────
// extractIntent usa siempre Gemini con JSON estructurado, sin depender de Anthropic.
// Solo la CONVERSACIÓN (CONSULTA/CHARLA) respeta ai_preference del usuario.
const _extractIntentStaticPrompt = `Eres un extractor de intents para una app de finanzas personales de una pareja mexicana (Ángel y Alicia).
Analiza el mensaje del usuario y responde ÚNICAMENTE con JSON válido (sin texto adicional).

FECHA ACTUAL: FECHA_HOY (año FECHA_YEAR)
- "hoy" o sin fecha → FECHA_HOY
- Fechas sin año ("25 de julio") → usa año FECHA_YEAR

VOCABULARIO COLOQUIAL MX:
- "varo/lana/feria/bil/billete" → dinero/monto
- "hay que sacar/le saqué/le metí/le di" → gasto
- "me cayeron/me cayó" → ingreso
- "agarré la BBVA/cargué a la AMEX" → medio de pago
- Tolerar errores ortográficos: "gaste/pague" sin acento = equivalente

CONTEXTO DE PAREJA:
- Solo si el usuario menciona EXPLÍCITAMENTE el nombre "Alicia" → comentarios:"Alicia" + categoria:"Alicia" automático
- NUNCA infieras a Alicia de "nosotros/fuimos/fueron/ella": son palabras ambiguas (p.ej. "fueron 80 pesos" = costaron 80 pesos, no implica a Alicia)
- "Platina" → coche de la pareja → categoria:"Platina" (tiene prioridad sobre Ocio)
- Alicia/Ángel/Angel como (paréntesis) → NO son medios de pago

REGLAS FIJAS POR PALABRA (obligatorias):
- "alicia" → categoria:"Alicia" (siempre, aunque sea comida, pasaje o Platina)
- "golosinas" → categoria:"Ocio"
- "camión/camion", "micro" o "combi" → categoria:"Transporte" + medio_pago:"efectivo"
- "metro" o "metrobús" → categoria:"Transporte" + medio_pago:"débito"
- "transferencia" (en un gasto) → medio_pago:"débito"

CATEGORIZACIÓN:
Transporte: Uber, DiDi, Beat, Lyft, metro, metrobús, combi, taxi, caseta
Platina:    gasolina, aceite, afinación, suspensión, verificación, tenencia, seguro coche, llanta, refacción auto
Comida:     tacos, taquería, restaurante, fonda, torta, burger, sushi, pizza, café, McDonald's, KFC, Starbucks, antojitos, alitas
Despensa:   Walmart/Wally, Chedraui, Soriana, Costco, Oxxo, 7-Eleven, mercado, abarrotes, súper, frutas, verduras
Hogar:      renta, luz, agua, gas hogar, internet, cable, predial, mueble, electrodoméstico
Ocio:       Netflix, Spotify, Disney+, HBO, cine, teatro, concierto, bar, antro, videojuego, Steam
Personales: doctor, farmacia, medicina, gym, spa, peluquería, barbería, cosméticos, ropa, zapatos
TDC:        pago mínimo tarjeta, abono TDC
Alicia:     cualquier gasto que mencione EXPLÍCITAMENTE a Alicia (salidas, regalos, comidas o pasajes con ella)
OTROS:      Amazon, Mercado Libre, Shein, suscripción, app, compra online pequeña

INTENTS disponibles:
- REGISTRO   → el usuario reporta un gasto, ingreso u operación con monto explícito
- EDICION    → quiere corregir/modificar un registro existente (menciona ID o "el último")
- ELIMINACION→ quiere borrar un registro específico
- CONSULTA   → pregunta por sus finanzas, pide análisis o resúmenes
- CHARLA     → saludo, agradecimiento, conversación casual
- COMANDO    → palabras clave: resumen, deudas, metas, historial, presupuesto, calendario, ayuda, nidito

Para REGISTRO/EDICION/ELIMINACION con datos suficientes: incluye tabla, accion, datos (y id si aplica).
Si faltan datos críticos (ej: "gasté en el súper" sin monto) → {"intent":"CONSULTA"}.

TABLAS: movimientos | metas | calendario | tdc | presupuesto | nidito | gastos_fijos
ACCIONES: crear | editar | eliminar
CATEGORÍAS: Hogar, Comida, TDC, Despensa, Alicia, Ocio, Personales, Platina, Transporte, OTROS
MEDIOS_PAGO_LINEA
Tipo GASTO requiere: tipo="GASTO", categoria, concepto, monto, comentarios (opcional, ej "Alicia"), medio_pago (default "efectivo"), fecha (YYYY-MM-DD)
Tipo INGRESO: tipo="INGRESO", categoria="OTROS", concepto, monto, fecha

GASTOS FIJOS (¡NO son movimientos!): un gasto FIJO se REPITE cada quincena o cada mes (renta, internet, Netflix, gasolina, psicólogo…). Señales: "gasto fijo", "cada quincena", "todas las quincenas", "las primeras/segundas quincenas", "cada mes", "suscripción mensual".
→ Usa tabla:"gastos_fijos" (NUNCA "movimientos", "presupuesto" ni "usuarios" para esto):
  · accion:"crear" agenda uno nuevo (si ya existe con ese nombre lo actualiza); accion:"editar" cambia monto/categoría/en qué quincenas; accion:"eliminar" lo quita.
  · datos:{descripcion, monto, categoria, medio_pago, quincenas}. quincenas = "todas" (cada quincena; es el valor por defecto) | "primeras" (solo la 1ª quincena de cada mes, días 10-24) | "segundas" (solo la 2ª, días 25 al 9).
  · eliminar: datos:{descripcion, quincenas} SIN id. "todas" lo quita por completo; "primeras"/"segundas" lo quita solo de esas (si estaba en todas, queda en las otras).
  · Intent: crear → REGISTRO; editar/cambiar monto → EDICION; quitar/eliminar → ELIMINACION (siempre con tabla:"gastos_fijos").

GASTO PROGRAMADO vs GASTO HECHO (¡MUY IMPORTANTE!):
- Gasto YA HECHO (pasado/hoy): "gasté/pagué/compré 200 en tacos" → registro normal de movimiento.
- Gasto PROGRAMADO/FUTURO: el usuario PLANEA un gasto que aún NO ocurre. Señales: "voy a / planeo / programa / presupuesta / agenda / para la quincena del X / el 25 de junio pago / próximo mes / en julio", o cualquier fecha FUTURA (posterior a FECHA_HOY).
  → Agrega "programado":true en datos. NO es un movimiento ya hecho; el sistema lo guarda en el Presupuesto de la quincena correspondiente a su fecha.
  → Usa la fecha del gasto. "quincena del 25 de junio" → fecha "FECHA_YEAR-06-25". "quincena del 10 de julio" → "FECHA_YEAR-07-10".

EJEMPLOS:
"agrega gasto fijo Netflix 199 en las segundas quincenas" → {"intent":"REGISTRO","tabla":"gastos_fijos","accion":"crear","datos":{"descripcion":"Netflix","monto":199,"categoria":"Ocio","quincenas":"segundas"}}
"pon la comida como gasto fijo de 1500 todas las quincenas" → {"intent":"REGISTRO","tabla":"gastos_fijos","accion":"crear","datos":{"descripcion":"Comida","monto":1500,"categoria":"Comida","quincenas":"todas"}}
"quita el gasto fijo de Claude de las segundas quincenas" → {"intent":"ELIMINACION","tabla":"gastos_fijos","accion":"eliminar","datos":{"descripcion":"Claude","quincenas":"segundas"}}
"elimina el gasto fijo de Apple Music" → {"intent":"ELIMINACION","tabla":"gastos_fijos","accion":"eliminar","datos":{"descripcion":"Apple Music","quincenas":"todas"}}
"sube el gasto fijo de gasolina a 500" → {"intent":"EDICION","tabla":"gastos_fijos","accion":"editar","datos":{"descripcion":"Gasolina","monto":500}}
"50 tacos" → {"intent":"REGISTRO","tabla":"movimientos","accion":"crear","datos":{"tipo":"GASTO","categoria":"Comida","concepto":"tacos","monto":50,"medio_pago":"efectivo","fecha":"FECHA_HOY"}}
"gasté 350 con débito banamex en super" → {"intent":"REGISTRO","tabla":"movimientos","accion":"crear","datos":{"tipo":"GASTO","categoria":"Despensa","concepto":"super","monto":350,"medio_pago":"Débito Banamex","fecha":"FECHA_HOY"}}
"programa airbnb 8000 para la quincena del 25 de junio" → {"intent":"REGISTRO","tabla":"movimientos","accion":"crear","datos":{"tipo":"GASTO","categoria":"Ocio","concepto":"AIRBNB / HOTEL","monto":8000,"programado":true,"fecha":"FECHA_YEAR-06-25"}}
"voy a pagar 2500 de afinación de la platina el 25 de junio en efectivo" → {"intent":"REGISTRO","tabla":"movimientos","accion":"crear","datos":{"tipo":"GASTO","categoria":"Platina","concepto":"Afinacion platina","monto":2500,"medio_pago":"efectivo","programado":true,"fecha":"FECHA_YEAR-06-25"}}
"gasté 350 uber con débito" → {"intent":"REGISTRO","tabla":"movimientos","accion":"crear","datos":{"tipo":"GASTO","categoria":"Transporte","concepto":"uber","monto":350,"medio_pago":"débito","fecha":"FECHA_HOY"}}
"350 de gasolina" → {"intent":"REGISTRO","tabla":"movimientos","accion":"crear","datos":{"tipo":"GASTO","categoria":"Platina","concepto":"gasolina","monto":350,"medio_pago":"efectivo","fecha":"FECHA_HOY"}}
"fuimos al cine con alicia 280" → {"intent":"REGISTRO","tabla":"movimientos","accion":"crear","datos":{"tipo":"GASTO","categoria":"Alicia","concepto":"cine","monto":280,"medio_pago":"efectivo","comentarios":"Alicia","fecha":"FECHA_HOY"}}
"recibí mi sueldo $14,000" → {"intent":"REGISTRO","tabla":"movimientos","accion":"crear","datos":{"tipo":"INGRESO","categoria":"OTROS","concepto":"Sueldo","monto":14000,"fecha":"FECHA_HOY"}}
"cuánto gasté este mes" → {"intent":"CONSULTA"}
"hola cómo estás" → {"intent":"CHARLA"}`;

async function extractIntent(text, phone = '') {
  const today = hoy();

  // Fast path: handle unambiguous simple patterns without calling Gemini (avoids rate limits)
  const t = text.trim();
  const SPEND_CON = /^(?:gasté|gaste|pagué|pague)\s+(\d+(?:\.\d+)?)\s+(?:en|de)\s+(.+?)\s+con\s+(.+)$/i;
  const SPEND     = /^(?:gasté|gaste|pagué|pague)\s+(\d+(?:\.\d+)?)\s+(?:en|de)\s+(.+)$/i;
  const DEL_MOV   = /^borrar\s+(?:el\s+)?movimiento\s+(\S+)\s*$/i;
  let m;
  if ((m = t.match(SPEND_CON))) {
    return { intent: 'REGISTRO', toolArgs: { tabla: 'movimientos', accion: 'crear', datos: { tipo: 'GASTO', categoria: 'OTROS', concepto: m[2].trim(), monto: parseFloat(m[1]), medio_pago: m[3].trim(), fecha: today } } };
  }
  if ((m = t.match(SPEND))) {
    return { intent: 'REGISTRO', toolArgs: { tabla: 'movimientos', accion: 'crear', datos: { tipo: 'GASTO', categoria: 'OTROS', concepto: m[2].trim(), monto: parseFloat(m[1]), medio_pago: 'efectivo', fecha: today } } };
  }
  if ((m = t.match(DEL_MOV))) {
    return { intent: 'ELIMINACION', toolArgs: { tabla: 'movimientos', accion: 'eliminar', id: m[1], datos: {} } };
  }

  try {
    const model = genAI.getGenerativeModel({
      model:            'gemini-2.5-flash',
      generationConfig: { responseMimeType: 'application/json', thinkingConfig: { thinkingBudget: 0 } },
      systemInstruction: _extractIntentStaticPrompt
        .replace('MEDIOS_PAGO_LINEA', promptMedios(await cuentasDefPorTelefono(phone)))
        .replace(/FECHA_HOY/g, today)
        .replace(/FECHA_YEAR/g, today.slice(0, 4)),
    });
    const result = await geminiWithRetry(() => model.generateContent(text));
    logUsage(phone, 'gemini-2.5-flash', result.response.usageMetadata, 'extractor');

    const json    = JSON.parse(result.response.text());
    const intent  = (json.intent || 'CONSULTA').toUpperCase();
    let toolArgs  = null;

    if (['REGISTRO','EDICION','ELIMINACION'].includes(intent) && json.tabla && json.accion) {
      const datos = { ...(json.datos || {}) };
      if (!datos.fecha) {
        datos.fecha = today;
      } else if (json.accion === 'crear' && json.tabla === 'movimientos') {
        const itemYear = parseInt(datos.fecha.slice(0, 4), 10);
        if (itemYear < parseInt(today.slice(0, 4), 10)) {
          datos.fecha = today.slice(0, 4) + datos.fecha.slice(4);
        }
      }
      toolArgs = { tabla: json.tabla, accion: json.accion, id: json.id || undefined, datos };
    }

    return { intent, toolArgs };
  } catch (e) {
    console.error('extractIntent error:', e.message);
    return { intent: 'CONSULTA', toolArgs: null };
  }
}

// ── BATCH INTENT EXTRACTION (web chat — extrae TODAS las operaciones de un mensaje) ──
const _batchIntentPrompt = `Eres un extractor de intents para una app de finanzas personales de una pareja mexicana (Ángel y Alicia).
Analiza el mensaje y extrae TODAS las operaciones mencionadas.
Responde ÚNICAMENTE con JSON válido (sin texto adicional).

FECHA ACTUAL: FECHA_HOY (año FECHA_YEAR)
- "hoy" o sin fecha especificada → FECHA_HOY
- "ayer" → FECHA_AYER
- Fechas sin año ("25 de julio", "quincena 10 de agosto") → usa año FECHA_YEAR
- Fechas futuras ("quincena 10 de julio siguiente") → FECHA_YEAR si el mes aún no pasó, FECHA_YEAR+1 si ya pasó

VOCABULARIO COLOQUIAL MX:
- "varo/lana/feria/bil/billete/biyuyo" → dinero; interpreta como monto en contexto
- "hay que sacar/le saqué/le metí/le di/le eché" → gasto
- "me cayeron/me cayó/me entraron" → ingreso
- "agarré la BBVA/cargué a la AMEX/lo puse en la NU" → medio de pago específico
- "del súper/del Wally/del Oxxo" → Despensa
- Tolerar errores ortográficos: "gaste/pague/compre" sin acento = equivalente con acento

CONTEXTO DE PAREJA:
- Solo si el usuario menciona EXPLÍCITAMENTE el nombre "Alicia" → comentarios:"Alicia" + categoria:"Alicia" automático
- "le presté/le di a Alicia" → comentarios:"Alicia", categoria "Alicia"
- NUNCA infieras a Alicia de "nosotros/fuimos/fueron/ella/mi novia": son palabras ambiguas (p.ej. "fueron 80 pesos" = costaron 80 pesos, no implica a Alicia)
- "Platina" → coche de la pareja → categoria:"Platina" siempre (tiene prioridad sobre Ocio)
- Nombres propios (Alicia, Ángel, Angel) como (paréntesis) → NO son medios de pago, ignorarlos

REGLAS FIJAS POR PALABRA (obligatorias, anulan otra categorización salvo Platina):
- "alicia" → categoria:"Alicia" (siempre, aunque sea comida, pasaje o Platina)
- "golosinas" → categoria:"Ocio"
- "camión/camion", "micro" o "combi" → categoria:"Transporte" + medio_pago:"efectivo"
- "metro" o "metrobús" → categoria:"Transporte" + medio_pago:"débito"
- "transferencia" (en un gasto) → medio_pago:"débito"

CATEGORIZACIÓN AUTOMÁTICA:
Transporte:  Uber, DiDi, Beat, Lyft, Cabify, Rappi traslado, metro, metrobús, tren suburbano, combi, camión, taxi, caseta (sin Platina)
Platina:     gasolina, aceite, afinación, suspensión, verificación, tenencia, seguro auto, llanta, frenos, batería, refacción carro
Comida:      tacos, taquería, restaurante, fonda, comida corrida, torta, burger, hamburguesa, sushi, pizza, café, Starbucks, McDonald's, KFC, Domino's, Subway, antojitos, alitas, helado, nieve, panadería, VIPS, El Portón, Wings
Despensa:    Walmart/Wally, Chedraui, Soriana, Costco, Sam's, Bodega Aurrera, La Comer, City Market, Oxxo, 7-Eleven, Circle K, mercado, tianguis, abarrotes, súper, frutas, verduras, papel de baño, limpieza
Hogar:       renta, luz, agua, gas (hogar), internet, cable, teléfono fijo, predial, mantenimiento depto, mueble, electrodoméstico, HomeDepot, Sodimac, IKEA
Ocio:        Netflix, Spotify, Disney+, HBO, Prime Video, Apple TV, YouTube Premium, Paramount+, cine, teatro, concierto, bar, antro, botanero, cover, videojuego, Steam, PlayStation, Xbox, viaje, hotel, Airbnb, parque, excursión, regalo, flores
Personales:  doctor, dentista, psicólogo/psico, farmacia, medicina, pastilla, gym, gimnasio, spa, peluquería, barbería, cosméticos, ropa, zapatos, lentes, Farmacias del Ahorro, Simi, Benavides
TDC:         pago mínimo tarjeta, abono TDC, pago [banco] tarjeta, corte
Alicia:      cualquier gasto que mencione EXPLÍCITAMENTE a Alicia (salidas, regalos, comidas o pasajes con ella)
OTROS:       Amazon, Mercado Libre, Shein, AliExpress, suscripción, app, dominio, compra online pequeña

INTENTS:
- REGISTRO    → el usuario reporta uno o MÁS gastos/ingresos con monto explícito
- EDICION     → quiere corregir un registro existente
- ELIMINACION → quiere borrar un registro específico
- CONSULTA    → pregunta por sus finanzas, pide análisis o resúmenes
- CHARLA      → saludo, agradecimiento, conversación casual

Si el intent es REGISTRO/EDICION/ELIMINACION incluye un array "items" con CADA operación por separado.
Si es CONSULTA o CHARLA devuelve solo {"intent":"CONSULTA"} o {"intent":"CHARLA"}.
Si faltan datos críticos (ej: "gasté en el súper" sin monto) → {"intent":"CONSULTA"}.

TABLAS: movimientos | metas | calendario | tdc | presupuesto | nidito | gastos_fijos
ACCIONES: crear | editar | eliminar
CATEGORÍAS: Hogar, Comida, TDC, Despensa, Alicia, Ocio, Personales, Platina, Transporte, OTROS
MEDIOS_PAGO_LINEA
Tipo GASTO: tipo="GASTO", categoria, concepto, monto, comentarios (opcional, ej: "Alicia"), medio_pago (default "efectivo"), fecha (YYYY-MM-DD)
Tipo INGRESO: tipo="INGRESO", categoria="OTROS", concepto, monto, fecha

GASTOS FIJOS (¡NO son movimientos!): un gasto FIJO se REPITE cada quincena o cada mes (renta, internet, Netflix, gasolina, psicólogo…). Señales: "gasto fijo", "cada quincena", "todas las quincenas", "las primeras/segundas quincenas", "cada mes", "suscripción mensual".
→ Usa tabla:"gastos_fijos" (NUNCA "movimientos", "presupuesto" ni "usuarios" para esto):
  · accion:"crear" agenda uno nuevo (si ya existe con ese nombre lo actualiza); accion:"editar" cambia monto/categoría/en qué quincenas; accion:"eliminar" lo quita.
  · datos:{descripcion, monto, categoria, medio_pago, quincenas}. quincenas = "todas" (cada quincena; es el valor por defecto) | "primeras" (solo la 1ª quincena de cada mes, días 10-24) | "segundas" (solo la 2ª, días 25 al 9).
  · eliminar: datos:{descripcion, quincenas} SIN id. "todas" lo quita por completo; "primeras"/"segundas" lo quita solo de esas (si estaba en todas, queda en las otras).
  · Intent: crear → REGISTRO; editar/cambiar monto → EDICION; quitar/eliminar → ELIMINACION (siempre con tabla:"gastos_fijos").

GASTO PROGRAMADO vs GASTO HECHO (¡CRÍTICO — no confundir!):
- Gasto YA HECHO (pasado/hoy): "gasté/pagué/compré/le saqué" → movimiento normal.
- Gasto PROGRAMADO/FUTURO: el usuario PLANEA o PRESUPUESTA un gasto que aún NO ocurre. Señales: "programa(dos)/voy a/planeo/presupuesta/agenda/para la quincena del X/el 25 de junio pago/próximo mes/en julio", encabezados como "Gastos PROGRAMADOS:", o CUALQUIER fecha posterior a FECHA_HOY.
  → Añade "programado":true en datos de ese item. NO es un movimiento ya hecho.
  → El sistema lo guarda en el Presupuesto de la quincena correspondiente a su fecha (hasta que el usuario lo registre como gasto realizado).
  → Mapea la fecha al día indicado: "quincena 25 de junio" → "FECHA_YEAR-06-25"; "quincena 10 de julio" → "FECHA_YEAR-07-10"; "quincena 10 de agosto" → "FECHA_YEAR-08-10".
  → forma de pago entre paréntesis ("(efectivo)", "(tarjeta débito)") → medio_pago correspondiente.

EJEMPLOS:
"gasté 350 con débito banamex en super" → {"intent":"REGISTRO","items":[
  {"tabla":"movimientos","accion":"crear","datos":{"tipo":"GASTO","categoria":"Despensa","concepto":"super","monto":350,"medio_pago":"Débito Banamex","fecha":"FECHA_HOY"}}
]}
"Ayer gasté 50 en tacos y 80 en uber con débito" →
{"intent":"REGISTRO","items":[
  {"tabla":"movimientos","accion":"crear","datos":{"tipo":"GASTO","categoria":"Comida","concepto":"tacos","monto":50,"medio_pago":"efectivo","fecha":"FECHA_AYER"}},
  {"tabla":"movimientos","accion":"crear","datos":{"tipo":"GASTO","categoria":"Transporte","concepto":"uber","monto":80,"medio_pago":"débito","fecha":"FECHA_AYER"}}
]}
"Gastos PROGRAMADOS:\nAIRBNB 8000 (quincena 25 de junio)\nAfinacion platina 2500 (quincena 25 de junio) (efectivo)\nEscritorio 6100 (quincena 10 de septiembre) (tarjeta débito)" →
{"intent":"REGISTRO","items":[
  {"tabla":"movimientos","accion":"crear","datos":{"tipo":"GASTO","categoria":"Ocio","concepto":"AIRBNB / HOTEL","monto":8000,"programado":true,"fecha":"FECHA_YEAR-06-25"}},
  {"tabla":"movimientos","accion":"crear","datos":{"tipo":"GASTO","categoria":"Platina","concepto":"Afinacion platina","monto":2500,"medio_pago":"efectivo","programado":true,"fecha":"FECHA_YEAR-06-25"}},
  {"tabla":"movimientos","accion":"crear","datos":{"tipo":"GASTO","categoria":"Hogar","concepto":"Escritorio","monto":6100,"medio_pago":"débito","programado":true,"fecha":"FECHA_YEAR-09-10"}}
]}
"350 de gasolina para el carro" →
{"intent":"REGISTRO","items":[
  {"tabla":"movimientos","accion":"crear","datos":{"tipo":"GASTO","categoria":"Platina","concepto":"gasolina","monto":350,"medio_pago":"efectivo","fecha":"FECHA_HOY"}}
]}
"fuimos al cine con alicia 280 pesos" →
{"intent":"REGISTRO","items":[
  {"tabla":"movimientos","accion":"crear","datos":{"tipo":"GASTO","categoria":"Alicia","concepto":"cine","monto":280,"medio_pago":"efectivo","comentarios":"Alicia","fecha":"FECHA_HOY"}}
]}
"50 tacos" →
{"intent":"REGISTRO","items":[
  {"tabla":"movimientos","accion":"crear","datos":{"tipo":"GASTO","categoria":"Comida","concepto":"tacos","monto":50,"medio_pago":"efectivo","fecha":"FECHA_HOY"}}
]}
"agrega gasto fijo Netflix 199 en las segundas quincenas" →
{"intent":"REGISTRO","items":[
  {"tabla":"gastos_fijos","accion":"crear","datos":{"descripcion":"Netflix","monto":199,"categoria":"Ocio","quincenas":"segundas"}}
]}
"gastos fijos: Internet 389 (Despensa) segundas quincenas y Apple Music 139 (Personales) primeras quincenas" →
{"intent":"REGISTRO","items":[
  {"tabla":"gastos_fijos","accion":"crear","datos":{"descripcion":"Internet","monto":389,"categoria":"Despensa","quincenas":"segundas"}},
  {"tabla":"gastos_fijos","accion":"crear","datos":{"descripcion":"Apple Music","monto":139,"categoria":"Personales","quincenas":"primeras"}}
]}
"quita el gasto fijo de Claude de las segundas quincenas" →
{"intent":"ELIMINACION","items":[
  {"tabla":"gastos_fijos","accion":"eliminar","datos":{"descripcion":"Claude","quincenas":"segundas"}}
]}
"elimina el gasto fijo de Psico en todas las quincenas" →
{"intent":"ELIMINACION","items":[
  {"tabla":"gastos_fijos","accion":"eliminar","datos":{"descripcion":"Psico","quincenas":"todas"}}
]}
"cuánto gasté este mes" → {"intent":"CONSULTA"}
"hola cómo estás" → {"intent":"CHARLA"}`;

// Fast path for multi-line gasto lists:  "-112 helados con alicia (débito)\n-216 tacos (efectivo)"
function tryParseBatch(text, today, defs) {
  defs = defs || CUENTAS_ANGEL;
  const _ctasMedio = defs.filter(d => d.key !== 'efectivo' && d.tipo !== 'ahorro' && d.medio).map(d => ({ medio: d.medio, re: _reCuenta(d) })).filter(x => x.re);
  const _vales = defs.find(d => d.tipo === 'vales');
  const MESES_NUM = { enero:1,febrero:2,marzo:3,abril:4,mayo:5,junio:6,
    julio:7,agosto:8,septiembre:9,octubre:10,noviembre:11,diciembre:12 };
  const CATS_KNOWN = ['Hogar','Comida','TDC','Despensa','Alicia','Ocio','Personales','Platina','Transporte'];

  function normMedio(s) {
    const r = s.toLowerCase().trim();
    // Banco específico ANTES del genérico "débito" — si no, "débito banamex" caía
    // en la rama genérica y se perdía la mención del banco (y con ella, el ajuste
    // automático del saldo monitoreado de esa cuenta).
    const _hit = _ctasMedio.find(x => x.re.test(_ctaNorm(r)));
    if (_hit) return _hit.medio;   // una cuenta propia (BBVA, Nu, Banamex…) antes que el genérico "débito"
    if (/\b(pluxee|vales)\b/.test(r) && _vales) return _vales.medio || 'Pluxee';
    if (/tarjeta\s+d[eé]bito|t\.?\s*d[eé]bito|d[eé]bito/.test(r)) return 'débito';
    if (/efectivo/.test(r))      return 'efectivo';
    if (/transferencia/.test(r)) return 'transferencia';
    // Las tarjetas de credito dejaron de ser medio de pago: se normalizan a debito.
    if (/bbva|\bhey\b|liverpool|amex|\bnu\b|rappi|palacio/.test(r)) return 'débito';
    if (/tarjeta/.test(r))       return 'débito';
    return s.trim();
  }

  function normCat(s) {
    const r = s.toLowerCase().trim();
    return CATS_KNOWN.find(c => c.toLowerCase() === r) || 'OTROS';
  }

  function inferCatFromText(text) {
    const t = text.toLowerCase();
    if (/\b(gasolina|aceite|afina|suspensi|verificaci|tenencia|seguro.?coche|seguro.?auto|llanta|freno|bater[ií]a|refacci|platina)\b/.test(t)) return 'Platina';
    if (/\b(uber|didi|beat|lyft|cabify|metro\b|metrobus|metrobús|tren\b|combi\b|cami[oó]n\b|taxi\b|caseta)\b/.test(t)) return 'Transporte';
    if (/\b(taco|taqueria|taquería|restaur|fonda|torta|burger|hambur|sushi|pizza|café|cafe\b|starbucks|mc|kfc|domin|subway|antojito|alita|helado|nieve|pastor|carnitas|birria)\b/.test(t)) return 'Comida';
    if (/\b(walmart|wally|walties|chedraui|soriana|costco|sam.?s|bodega aurrera|la comer|city market|oxxo|7.?eleven|circle.?k|mercado\b|tianguis|abarrotes|super\b|súper\b|frutas|verduras|papel\b|jabón|jab[oó]n)\b/.test(t)) return 'Despensa';
    if (/\b(netflix|spotify|disney|hbo|prime.?video|apple.?tv|youtube.?premium|cine\b|teatro\b|concierto|bar\b|antro\b|botanero|cover\b|videojuego|steam\b|playstation|xbox|viaje\b|hotel\b|airbnb|regalo\b|flores\b)\b/.test(t)) return 'Ocio';
    if (/\b(doctor|dentista|psico|farmacia|medicina|pastilla|gym\b|gimnasio|spa\b|peluquer|barber|cosm[eé]tico|ropa\b|zapato|lentes\b|farmacias.?del.?ahorro|simi\b)\b/.test(t)) return 'Personales';
    if (/\b(renta\b|luz\b|agua\b|gas\b|internet\b|cable\b|predial|mantenimiento|home.?depot|ikea\b)\b/.test(t)) return 'Hogar';
    if (/\b(amazon\b|mercado.?libre|shein\b|aliexpress|suscripci[oó]n|app\b|dominio)\b/.test(t)) return 'OTROS';
    if (/\b(m[ií]nimo|abono.?tdc|pago.?tarjeta|corte\b|adeudo)\b/.test(t)) return 'TDC';
    return 'OTROS';
  }

  function parseMonto(s) {
    // "3,458.10" → remove thousands comma → "3458.10"
    let c = s.replace(/,(\d{3}(?:[.,]|$))/g, '$1');
    // leftover decimal comma "3,45" → "3.45"
    c = c.replace(',', '.');
    return parseFloat(c);
  }

  // Reconoce una fecha dentro de un texto: "quincena 25 de junio", "10 de agosto", "10 agosto 2026"
  function parseFechaEnTexto(s) {
    const m = s.match(/(\d{1,2})\s+(?:de\s+)?([a-záéíóú]+)(?:\s+(\d{4}))?/i);
    if (!m) return null;
    const mes = MESES_NUM[m[2].toLowerCase()];
    if (!mes) return null;
    const y = m[3] || today.slice(0, 4);
    return `${y}-${String(mes).padStart(2,'0')}-${String(parseInt(m[1])).padStart(2,'0')}`;
  }

  // ── Inline format: "hoy/ayer gasté $X en Y [con Z], $A en B, ..." ──────────
  {
    const _yd2 = new Date(today + 'T12:00:00'); _yd2.setDate(_yd2.getDate() - 1);
    const yd2  = _yd2.toISOString().split('T')[0];
    let tInl = text.trim();
    let inlFecha = today;
    if (/^hoy\s+/i.test(tInl))  tInl = tInl.replace(/^hoy\s+/i, '');
    else if (/^ayer\s+/i.test(tInl)) { tInl = tInl.replace(/^ayer\s+/i, ''); inlFecha = yd2; }
    if (/^(?:gasté|gaste|pagué|pague)\s+/i.test(tInl)) {
      tInl = tInl.replace(/^(?:gasté|gaste|pagué|pague)\s+/i, '');
      // Split "X, $N" and "X y $N" boundaries
      const rawSegs = [];
      for (const part of tInl.split(/,\s+/))
        for (const sub of part.split(/\s+y\s+(?=\$?\d)/)) rawSegs.push(sub.trim());
      const segs = rawSegs.filter(s => /^\$?\d/.test(s));
      if (segs.length >= 1) {
        const inlItems = [];
        for (const seg of segs) {
          const sm = seg.match(/^\$?(\d[\d.,]*)\s+en\s+(.+?)(?:\s+con\s+(.+?))?$/i);
          if (!sm) continue;
          const monto = parseMonto(sm[1]);
          if (isNaN(monto) || monto <= 0) continue;
          let concepto = sm[2].trim();
          const medioStr = sm[3] ? sm[3].trim() : '';
          let categoria = 'OTROS';
          let medio_pago = medioStr ? normMedio(medioStr) : 'efectivo';
          let conAlicia = false;
          concepto = concepto.replace(/\(([^)]+)\)/g, (_, inner) => {
            const c = normCat(inner.trim());
            if (c !== 'OTROS') { categoria = c; return ''; }
            if (/efectivo|d[eé]bito|transferencia|tdc|bbva|hey|amex|\bnu\b|rappi|palacio|liverpool/i.test(inner)) { medio_pago = normMedio(inner.trim()); return ''; }
            return '';
          }).trim();
          if (/\balicia\b/i.test(concepto)) conAlicia = true;
          concepto = concepto.replace(/\bcon\s+(alicia|angel|ángel)\b/i, '').trim();
          if (categoria === 'OTROS') categoria = inferCatFromText(concepto);
          if (conAlicia) categoria = 'Alicia';
          const datos = { tipo:'GASTO', categoria, concepto: concepto || 'Gasto', monto, medio_pago, fecha: inlFecha };
          if (conAlicia) datos.comentarios = 'Alicia';
          inlItems.push({ tabla:'movimientos', accion:'crear', datos });
        }
        if (inlItems.length >= 1) return { intent:'REGISTRO', items: inlItems };
      }
    }
  }

  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  // Detect any list line: "N.-" prefix or leading "-"
  if (!lines.some(l => /^(?:\d+\.-?\s+|-\s*)\d/.test(l))) return null;

  // ¿El bloque completo habla de gastos programados/presupuestados?
  const programadoCtx = /\bprogramad|\bpresupuest|\bplaneado|\bagendad|\bpr[oó]xim/i.test(text);

  const items = [];
  let currentDate = today;

  for (const line of lines) {
    // Date header: "11 de junio 2026", "13 junio 2026", "13 junio"
    const dateM = line.match(/^(\d{1,2})\s+(?:de\s+)?([a-záéíóú]+)(?:\s+(\d{4}))?$/i);
    if (dateM) {
      const m = MESES_NUM[dateM[2].toLowerCase()];
      if (m) {
        const y = dateM[3] || today.slice(0, 4);
        currentDate = `${y}-${String(m).padStart(2,'0')}-${String(parseInt(dateM[1])).padStart(2,'0')}`;
        continue;
      }
    }

    // List line: "N.- MONTO rest" or "- MONTO rest"
    const lineM = line.match(/^(?:\d+\.-?\s+|-\s*)(\d[\d.,]*)\s+(.+)$/);
    if (!lineM) continue;

    const monto = parseMonto(lineM[1]);
    if (isNaN(monto) || monto <= 0) continue;

    let rest = lineM[2].trim();
    let categoria = 'OTROS';
    let medio_pago = 'efectivo';

    // Extract all (...) groups
    const parens = [];
    rest = rest.replace(/\(([^)]+)\)/g, (_, inner) => { parens.push(inner.trim()); return ''; }).trim();

    // Strip trailing "Categoria WORD" or "categoria WORD"
    const catTrail = rest.match(/\s+[Cc]ategor[ií]a\s+(\w+)$/);
    if (catTrail) {
      const c = normCat(catTrail[1]);
      if (c !== 'OTROS') categoria = c;
      rest = rest.slice(0, -catTrail[0].length).trim();
    } else {
      // Trailing standalone word that matches a category (e.g. "… Ocio", "… PLATINA")
      const trailCap = rest.match(/\s+([A-ZÁÉÍÓÚa-záéíóú]{3,})$/);
      if (trailCap) {
        const c = normCat(trailCap[1]);
        if (c !== 'OTROS') { categoria = c; rest = rest.slice(0, -trailCap[0].length).trim(); }
      }
    }

    // Track Alicia mention for couple context
    let conAlicia = false;
    let itemDate = currentDate;   // fecha específica de este renglón (puede venir en paréntesis)

    // Classify each parenthesised group as medio, categoria o fecha
    for (const p of parens) {
      if (/^(alicia)$/i.test(p)) { conAlicia = true; continue; }
      if (/^(angel|ángel)$/i.test(p)) continue;
      const pLow = p.toLowerCase();
      // Fecha en paréntesis: "(quincena 25 de junio)", "(10 de agosto)"
      const fp = parseFechaEnTexto(p);
      if (fp && /quincena|\d{1,2}\s+(?:de\s+)?[a-záéíóú]+/i.test(pLow)) { itemDate = fp; continue; }
      if (/efectivo|d[eé]bito|transferencia|tdc|tarjeta|bbva|liverpool|amex|\bnu\b|rappi|palacio|\bhey\b/.test(pLow) || _ctasMedio.some(x => x.re.test(_ctaNorm(pLow)))) {
        medio_pago = normMedio(p);
      } else {
        const c = normCat(p);
        if (c !== 'OTROS') categoria = c;
      }
    }

    // Infer category from concepto when still unknown
    if (categoria === 'OTROS') {
      const fw = rest.split(/\s+/)[0];
      const c = normCat(fw);
      if (c !== 'OTROS') categoria = c;
      else categoria = inferCatFromText(rest);
    }

    // Clean concepto: strip trailing "con alicia/angel" and detect Alicia mention
    if (/\balicia\b/i.test(rest)) conAlicia = true;
    const concepto = rest.replace(/\s+con\s+(alicia|angel|ángel)\s*$/i, '').trim() || 'Gasto';

    // Alicia → categoría propia "Alicia" (gana a cualquier otra)
    if (conAlicia) categoria = 'Alicia';

    const datos = { tipo:'GASTO', categoria, concepto, monto, medio_pago, fecha: itemDate };
    if (conAlicia) datos.comentarios = 'Alicia';
    // Gasto programado: contexto explícito o fecha futura → va al Presupuesto, no a movimientos
    if (programadoCtx || itemDate > today) datos.programado = true;
    items.push({ tabla:'movimientos', accion:'crear', datos });
  }

  return items.length ? { intent:'REGISTRO', items } : null;
}

async function extractIntentBatch(text, phone = '') {
  const today     = hoy();
  const _yd = new Date(today + 'T12:00:00'); _yd.setDate(_yd.getDate() - 1);
  const yesterday = _yd.toISOString().split('T')[0];

  const _defsU = await cuentasDefPorTelefono(phone);
  // Fast path: list of gastos — no Gemini needed
  const fastBatch = tryParseBatch(text, today, _defsU);
  if (fastBatch) return fastBatch;

  // Fast path: single gasté / borrar — regex only, no Gemini
  const t = text.trim();
  const SPEND_CON = /^(?:gasté|gaste|pagué|pague)\s+(\d+(?:\.\d+)?)\s+(?:en|de)\s+(.+?)\s+con\s+(.+)$/i;
  const SPEND     = /^(?:gasté|gaste|pagué|pague)\s+(\d+(?:\.\d+)?)\s+(?:en|de)\s+(.+)$/i;
  const DEL_MOV   = /^borrar\s+(?:el\s+)?movimiento\s+(\S+)\s*$/i;
  let mm;
  if ((mm = t.match(SPEND_CON))) return { intent:'REGISTRO', items:[{ tabla:'movimientos', accion:'crear', datos:{ tipo:'GASTO', categoria:'OTROS', concepto:mm[2].trim(), monto:parseFloat(mm[1]), medio_pago:mm[3].trim(), fecha:today } }] };
  if ((mm = t.match(SPEND)))     return { intent:'REGISTRO', items:[{ tabla:'movimientos', accion:'crear', datos:{ tipo:'GASTO', categoria:'OTROS', concepto:mm[2].trim(), monto:parseFloat(mm[1]), medio_pago:'efectivo', fecha:today } }] };
  if ((mm = t.match(DEL_MOV)))   return { intent:'ELIMINACION', items:[{ tabla:'movimientos', accion:'eliminar', id:mm[1], datos:{} }] };

  const currentYear = today.slice(0, 4);

  try {
    const model = genAI.getGenerativeModel({
      model:            'gemini-2.5-flash',
      generationConfig: { responseMimeType: 'application/json', thinkingConfig: { thinkingBudget: 0 } },
      systemInstruction: _batchIntentPrompt
        .replace('MEDIOS_PAGO_LINEA', promptMedios(_defsU))
        .replace(/FECHA_HOY/g, today)
        .replace(/FECHA_AYER/g, yesterday)
        .replace(/FECHA_YEAR/g, currentYear),
    });
    const result = await geminiWithRetry(() => model.generateContent(text));
    logUsage(phone, 'gemini-2.5-flash', result.response.usageMetadata, 'batch-extractor');

    const json   = JSON.parse(result.response.text());
    const intent = (json.intent || 'CONSULTA').toUpperCase();
    let items    = [];

    if (['REGISTRO','EDICION','ELIMINACION'].includes(intent) && Array.isArray(json.items)) {
      items = json.items
        .filter(it => it.tabla && it.accion)
        .map(it => {
          const datos = { ...(it.datos || {}) };
          // Fallback: si no tiene fecha, usar hoy
          if (!datos.fecha) datos.fecha = today;
          // Corrección de año: si Gemini devuelve un año anterior al actual en un mov nuevo, corregir
          else if (datos.fecha && it.accion === 'crear' && it.tabla === 'movimientos') {
            const itemYear = parseInt(datos.fecha.slice(0, 4), 10);
            if (itemYear < parseInt(currentYear, 10)) {
              datos.fecha = currentYear + datos.fecha.slice(4);
            }
          }
          return { tabla: it.tabla, accion: it.accion, id: it.id || undefined, datos };
        });
    }

    return { intent, items };
  } catch (e) {
    console.error('extractIntentBatch error:', e.message);
    return { intent: 'CONSULTA', items: [], iaError: e.message };
  }
}

function buildWebChatReply(execs) {
  const ok  = execs.filter(e => !e.result.startsWith('❌'));
  const err = execs.filter(e => e.result.startsWith('❌'));

  if (ok.length === 0) return err.map(e => e.result).join('\n');

  // Gastos programados (van a Presupuesto, no a movimientos)
  const prog = ok.filter(e => e.item._programado);
  // Movimientos reales (ya hechos)
  const movs = ok.filter(e => e.item.tabla === 'movimientos' && e.item.accion === 'crear'
                           && !e.item._programado);

  const sections = [];

  if (movs.length === 1) {
    const d      = movs[0].item.datos;
    const icon   = d.tipo === 'INGRESO' ? '💰' : '💸';
    const cuando = d.fecha === hoy() ? 'hoy' : (d.fecha || 'hoy');
    sections.push(`Listo, registré: ${icon} ${fmt(d.monto)} · ${d.categoria} · ${d.concepto} · ${d.medio_pago || 'efectivo'} (${cuando}).`);
  } else if (movs.length > 1) {
    const lines = [`Listo, registré ${movs.length} movimientos:`];
    movs.forEach(e => {
      const d    = e.item.datos;
      const icon = d.tipo === 'INGRESO' ? '💰' : '💸';
      const cuando = d.fecha === hoy() ? 'hoy' : (d.fecha || 'hoy');
      lines.push(`  ${icon} ${fmt(d.monto)} · ${d.categoria} · ${d.concepto} · ${d.medio_pago || 'efectivo'} (${cuando})`);
    });
    sections.push(lines.join('\n'));
  }

  if (prog.length === 1) {
    const d = prog[0].item.datos;
    sections.push(`📅 Programé en tu Presupuesto: ${fmt(d.monto)} · ${d.concepto} → ${labelQuincena(prog[0].item._qKey)}.\n_Aún no cuenta como gasto hecho; cuando lo pagues, dímelo y lo registro._`);
  } else if (prog.length > 1) {
    const lines = [`📅 Programé ${prog.length} gastos en tu Presupuesto:`];
    prog.forEach(e => {
      const d = e.item.datos;
      lines.push(`  ${fmt(d.monto)} · ${d.concepto} → ${labelQuincena(e.item._qKey)}`);
    });
    lines.push('_Aún no cuentan como gastos hechos; cuando los pagues, dímelo y los registro._');
    sections.push(lines.join('\n'));
  }

  // Otras operaciones (metas, calendario, nidito, ediciones, etc.) sin resumen específico
  if (!movs.length && !prog.length) sections.push(ok.map(e => e.result).join('\n'));

  let reply = sections.join('\n\n');
  if (err.length) reply += `\n\n⚠️ No pude procesar ${err.length} operación(es): ${err.map(e => e.result).join(', ')}`;
  return reply;
}

// ── PROPOSE → CONFIRM ─────────────────────────────────────────────────────
async function proposeDbAction(phone, arg, textoOriginal) {
  // Si el texto menciona "Alicia" y es un gasto nuevo, anotarlo en comentarios
  if (
    arg.tabla === 'movimientos' && arg.accion === 'crear' &&
    /alicia/i.test(textoOriginal || '')
  ) {
    arg = { ...arg, datos: { ...arg.datos, comentarios: 'Alicia' } };
  }

  const { tabla, accion, datos } = arg;

  const programado = accion === 'crear' && tabla === 'movimientos' && esGastoProgramado(datos, hoy());

  // Auto-confirm: crear movimiento con patrón conocido (contador≥5, diff≤30%, monto<5000)
  // Nunca auto-confirmar un gasto programado: siempre se confirma explícitamente.
  if (!programado && accion === 'crear' && tabla === 'movimientos' && (datos?.monto || 0) < 5000) {
    const concepto = (datos?.concepto || '').toLowerCase().trim();
    if (concepto) {
      const { data: patron } = await sb.from('patrones_ia')
        .select('*').eq('user_phone', phone).eq('concepto_clave', concepto).maybeSingle();
      if (patron && patron.contador >= 5 && patron.monto_promedio > 0) {
        const diff = Math.abs(((datos.monto || 0) - patron.monto_promedio) / patron.monto_promedio);
        if (diff <= 0.30) {
          await executeDbAction(phone, arg, 'auto_confirm');
          return {
            auto: true,
            msg: `✓ ${fmt(datos.monto)} · ${datos.categoria || 'OTROS'} · responde *deshacer* para revertir`,
          };
        }
      }
    }
  }

  // Construir texto de propuesta según accion/tabla
  let propuesta;
  if (tabla === 'gastos_fijos') {
    const d = datos || {}, alc = gfParseQuincenas(d.quincenas), nom = _gfDesc(d) || '(sin nombre)';
    const donde = alc === 'A' ? 'las 1ª quincenas' : alc === 'B' ? 'las 2ª quincenas' : 'todas las quincenas';
    propuesta = accion === 'eliminar'
      ? `¿Quitar el gasto fijo *${nom}* de ${donde}?\n\n*1* Sí · *3* No`
      : `Voy a ${accion === 'editar' ? 'actualizar' : 'agendar'} este gasto fijo:\n📌 ${nom}${Number(d.monto) > 0 ? ' · ' + fmt(d.monto) : ''}${d.categoria ? ' · ' + d.categoria : ''} → ${donde}\n\n*1* Sí · *2* Editar · *3* No`;
  } else if (accion === 'crear') {
    let resumen;
    const d = datos || {};
    if (tabla === 'movimientos' && programado) {
      resumen = `📅 Gasto PROGRAMADO (va a tu Presupuesto, no como gasto hecho):\n${fmt(d.monto || 0)} · ${d.concepto || ''} → ${labelQuincena(getQuincena(d.fecha || hoy()).key)}`;
    } else if (tabla === 'movimientos') {
      const fechaStr = d.fecha === hoy() ? 'hoy' : (d.fecha || hoy());
      const icon = d.tipo === 'INGRESO' ? '💰' : '💸';
      resumen = `${icon} ${fmt(d.monto || 0)} · ${d.categoria || 'OTROS'} · ${d.concepto || ''} · ${d.medio_pago || 'efectivo'} · ${fechaStr}`;
    } else if (tabla === 'calendario') {
      resumen = `📅 ${d.fecha || ''} ${d.hora || ''} — ${d.titulo || ''}`;
    } else if (tabla === 'metas') {
      resumen = `🎯 Meta: ${d.nombre || ''} — ${fmt(d.meta || 0)}`;
    } else if (tabla === 'nidito') {
      const { data: usr } = await sb.from('usuarios').select('nombre').eq('telefono', phone).maybeSingle();
      const nombreCreador = usr?.nombre || 'tú';
      resumen = `💫 Nidito (${d.tipo || 'idea'}): ${d.titulo || ''}${d.monto > 0 ? ' · ' + fmt(d.monto) : ''}\n_Compartido — visible para ambos. Crea: ${nombreCreador}_`;
    } else {
      resumen = `${tabla}: ${JSON.stringify(d)}`;
    }
    propuesta = `Voy a registrar:\n${resumen}\n\n*1* Sí · *2* Editar · *3* No`;
  } else if (accion === 'editar') {
    const { id } = arg;
    const { data: before } = await sb.from(tabla).select('*').eq('id', id).maybeSingle();
    let changes = '(sin cambios detectados)';
    if (before && datos) {
      const lines = Object.entries(datos)
        .filter(([k, v]) => before[k] !== v && k !== 'updated_at')
        .map(([k, v]) => `  ${k}: *${before[k]}* → *${v}*`);
      if (lines.length) changes = lines.join('\n');
    }
    propuesta = `¿Editar ${tabla}#${id}?\n${changes}\n\n*1* Sí · *2* Editar · *3* No`;
  } else if (accion === 'eliminar') {
    const { id } = arg;
    const { data: before } = await sb.from(tabla).select('*').eq('id', id).maybeSingle();
    let detalle = `${tabla}#${id}`;
    if (before && tabla === 'movimientos') {
      detalle = `${before.tipo === 'GASTO' ? '💸' : '💰'} ${before.fecha} | ${before.categoria} | ${before.concepto || ''} | ${fmt(before.monto)}`;
    } else if (before) {
      detalle = JSON.stringify(before, null, 2);
    }
    propuesta = `¿Eliminar este registro?\n${detalle}\n\n*1* Sí · *3* No`;
  } else {
    propuesta = `Ejecutar: ${tabla}.${accion}\n\n*1* Sí · *3* No`;
  }

  const { error: insertErr } = await sb.from('acciones_pendientes').insert({
    user_phone: phone,
    tipo:       'db_action',
    datos:      { ...arg, texto_original: textoOriginal },
    estado:     'pending',
    expira_at:  new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  });
  if (insertErr) console.error('[proposeDbAction] insert error:', insertErr.message, JSON.stringify(arg).slice(0,120));

  return { auto: false, msg: propuesta };
}

// ── RECEIPT EXTRACTOR (Gemini Flash + imagen) ────────────────────────────────
// Intenta extraer datos de un ticket/recibo simple. Devuelve null si no es recibo.
async function extractReceiptInfo(b64, mime, phone = '') {
  try {
    const model = genAI.getGenerativeModel({
      model:            'gemini-2.5-flash',
      generationConfig: { responseMimeType: 'application/json' },
    });
    const result = await geminiWithRetry(() => model.generateContent([
      { inlineData: { mimeType: mime, data: b64 } },
      'Extrae datos de este ticket/recibo de compra. Si la imagen NO es un recibo o ticket simple (es estado de cuenta bancario, screenshot, foto de comida, etc.) responde {"es_recibo":false}. Si SÍ es un recibo con monto visible responde: {"es_recibo":true,"monto_total":número,"comercio":"nombre","fecha":"YYYY-MM-DD"}',
    ]));
    logUsage(phone, 'gemini-2.5-flash', result.response.usageMetadata, 'vision');
    const data = JSON.parse(result.response.text());
    if (!data.es_recibo || !data.monto_total) return null;
    return data;
  } catch (e) {
    console.error('extractReceiptInfo error:', e.message);
    return null;
  }
}

// ── SYSTEM PROMPT ──────────────────────────────────────────────────────────
// Devuelve { static, dynamic } para que los callers apliquen cache_control
// en el bloque estático. intent='CONSULTA' incluye últimos 10 movimientos.
async function buildSystemPrompt(user, intent = 'CONSULTA') {
  const today = hoy();
  const phone = user.telefono;
  const mesStr = mes();

  // Fetches paralelos — movimientos y datos extra solo en CONSULTA
  const movsLimit = intent === 'CONSULTA' ? 10 : 0;
  const extLimit  = intent === 'CONSULTA' ? 1  : 0;  // negocios/despensa solo para consultas
  const [tdcR, movsR, metasR, calR, patrR, prspR, niditoR, negR, despR, aliciaR] = await Promise.all([
    sb.from('tdc').select('*').eq('user_phone', phone).order('prioridad'),
    movsLimit > 0
      ? sb.from('movimientos').select('*').eq('user_phone', phone).is('deleted_at', null)
          .order('created_at', { ascending: false }).limit(movsLimit)
      : Promise.resolve({ data: [] }),
    sb.from('metas').select('*').eq('user_phone', phone).is('deleted_at', null),
    sb.from('calendario').select('*').eq('user_phone', phone).is('deleted_at', null)
        .gte('fecha', today).order('fecha').limit(10),
    sb.from('patrones_ia').select('*').eq('user_phone', phone)
        .order('contador', { ascending: false }).limit(10),
    sb.from('presupuesto').select('*').eq('user_phone', phone).eq('mes', mesStr),
    sb.from('nidito').select('*').is('deleted_at', null)
        .order('prioridad', { ascending: false }).limit(20),
    extLimit > 0
      ? sb.from('neg_proyectos').select('id,nombre,tipo,estado,monto_meta,capital_inicial')
          .eq('user_phone', phone).is('deleted_at', null).order('orden').limit(10)
      : Promise.resolve({ data: [] }),
    extLimit > 0
      ? sb.from('despensa').select('id,nombre,cantidad,unidad,categoria,comprado')
          .eq('user_phone', phone).eq('comprado', false).limit(20)
      : Promise.resolve({ data: [] }),
    // TODOS los gastos etiquetados con Alicia (no solo los últimos 10) — para que
    // preguntas de suma/promedio se calculen en JS, nunca adivinadas por el modelo.
    extLimit > 0
      ? sb.from('movimientos').select('fecha,monto').eq('user_phone', phone).eq('tipo', 'GASTO')
          .is('deleted_at', null).ilike('comentarios', '%alicia%')
      : Promise.resolve({ data: [] }),
  ]);

  const qi = getQuincenaActual(); // { key, inicio, fin } de la quincena en curso HOY

  // Para gastos/ingresos del mes y de la quincena actual siempre necesitamos un agregado ligero
  const [aggrR, quincenaR] = await Promise.all([
    sb.from('movimientos').select('tipo,categoria,monto,fecha')
      .eq('user_phone', phone).is('deleted_at', null)
      .gte('fecha', mesStr + '-01'),
    sb.from('movimientos').select('tipo,monto')
      .eq('user_phone', phone).is('deleted_at', null)
      .gte('fecha', qi.inicio).lte('fecha', qi.fin),
  ]);

  const tdcs     = tdcR.data    || [];
  const movs     = movsR.data   || [];
  const metas    = metasR.data  || [];
  const eventos  = calR.data    || [];
  const patrones = patrR.data   || [];
  const presp    = prspR.data   || [];
  const nidito   = niditoR.data || [];
  const negocios = negR.data    || [];
  const despensa = despR.data   || [];
  const aggrMovs     = aggrR.data     || [];
  const quincenaMovs = quincenaR.data || [];
  const aliciaMovs   = aliciaR.data   || [];
  const refs         = user.external_refs || {};

  const gastMes = aggrMovs.filter(m => m.tipo === 'GASTO').reduce((a, m) => a + (m.monto || 0), 0);
  const ingrMes = aggrMovs.filter(m => m.tipo === 'INGRESO').reduce((a, m) => a + (m.monto || 0), 0);

  // "esta quincena" ≠ "este mes": se calcula aparte para no confundirlos en el prompt
  const gastoQuincena   = quincenaMovs.filter(m => m.tipo === 'GASTO').reduce((a, m) => a + (m.monto || 0), 0);
  const ingresoQuincena = quincenaMovs.filter(m => m.tipo === 'INGRESO').reduce((a, m) => a + (m.monto || 0), 0);

  // Agregados de "gastos con Alicia" (comentarios menciona "alicia") — calculados aquí,
  // NUNCA por el modelo, para que sumas/promedios por quincena sean siempre exactos.
  const qActualKey        = getQuincenaActual().key;
  const aliciaPorQuincena = {};
  aliciaMovs.forEach(m => {
    const qk = getQuincena(m.fecha).key;
    aliciaPorQuincena[qk] = (aliciaPorQuincena[qk] || 0) + (m.monto || 0);
  });
  const aliciaQuincenas          = Object.keys(aliciaPorQuincena);
  const aliciaEstaQuincena       = aliciaPorQuincena[qActualKey] || 0;
  const aliciaTotalHistorico     = aliciaMovs.reduce((a, m) => a + (m.monto || 0), 0);
  const aliciaPromedioPorQuincena = aliciaQuincenas.length ? aliciaTotalHistorico / aliciaQuincenas.length : 0;

  const catLines = CATEGORIAS.map(cat => {
    const tot = aggrMovs.filter(m => m.tipo === 'GASTO' && m.categoria === cat)
                        .reduce((a, m) => a + (m.monto || 0), 0);
    if (!tot) return null;
    const lim    = presp.find(p => p.categoria === cat)?.limite || 0;
    const alerta = lim > 0 && tot > lim * 0.85 ? ' ⚠️ CERCA DEL LÍMITE' : '';
    return `  ${cat}: ${fmt(tot)}${lim > 0 ? ` / límite ${fmt(lim)}` : ''}${alerta}`;
  }).filter(Boolean).join('\n');

  let ghost = '';
  if (user.role === 'ADMIN_A') {
    const { data: otros } = await sb.from('movimientos').select('*')
      .neq('user_phone', phone).is('deleted_at', null)
      .order('created_at', { ascending: false }).limit(20);
    ghost = `\n[MODO FANTASMA — últimos movs Sujeto B]\n${JSON.stringify(otros)}`;
  }

  // ── Bloque estático (cacheable) — reglas y esquemas que no cambian ─────────
  const staticBlock = `Eres el asistente de Us, la app financiera personal de Ángel.

CONTEXTO DE PAREJA:
- Usuario: Ángel. Novia: Alicia. Comparten vida y gastos cotidianos.
- "Platina" = su coche (Nissan). Gasolina, aceite, afinación, refacciones, verificación → categoria:"Platina".
- Solo si el usuario menciona EXPLÍCITAMENTE el nombre "Alicia" → comentarios:"Alicia" + categoria:"Alicia" automático.
- NUNCA infieras a Alicia de "nosotros/fuimos/fueron/ella/mi novia": son palabras ambiguas (p.ej. "fueron 80 pesos" = costaron 80 pesos, no implica a Alicia).
- "Platina" tiene prioridad sobre la regla de Ocio (un gasto de coche no es Ocio).
- Nunca trates a Alicia o Ángel como medio de pago; son personas mencionadas en el contexto.

VOCABULARIO COLOQUIAL MX:
- "varo/lana/feria/bil/billete/biyuyo" = dinero; interpreta como monto en contexto.
- "hay que sacar/le saqué/le metí/le di/le eché" = gasto.
- "me cayeron/me cayó/me entraron" = ingreso.
- "agarré la BBVA/cargué a la AMEX/lo puse en la NU" = medio de pago concreto.
- "del Wally/del Walties" = Walmart → Despensa.
- Tolerar ortografía: "gaste/pague/compre" (sin acento) = equivalente con acento.

CATEGORIZACIÓN AUTOMÁTICA:
Transporte:  Uber, DiDi, Beat, Lyft, Cabify, metro, metrobús, tren, combi, camión, taxi, caseta peaje
Platina:     gasolina, aceite, afinación, suspensión, verificación, tenencia, seguro coche, llanta, frenos, batería, refacción auto
Comida:      tacos, taquería, restaurante, fonda, comida corrida, torta, burger, sushi, pizza, café, Starbucks, McDonald's, KFC, Domino's, antojitos, alitas, helado, panadería
Despensa:    Walmart, Wally, Chedraui, Soriana, Costco, Sam's, Bodega Aurrera, La Comer, City Market, Oxxo, 7-Eleven, mercado, abarrotes, súper, frutas, verduras, papel, limpieza hogar
Hogar:       renta, luz, agua, gas (hogar), internet, cable, teléfono, predial, mantenimiento depto, mueble, electrodoméstico, HomeDepot, IKEA
Ocio:        Netflix, Spotify, Disney+, HBO, Prime, Apple TV, YouTube Premium, cine, teatro, concierto, bar, antro, botanero, cover, videojuego, Steam, PlayStation, Xbox, viaje, hotel, Airbnb, regalo, flores
Personales:  doctor, dentista, psicólogo, farmacia, medicina, pastilla, gym, spa, peluquería, barbería, cosméticos, ropa, zapatos, lentes, Farmacias del Ahorro, Simi
TDC:         pago mínimo tarjeta, abono TDC, corte [banco]
Alicia:      cualquier gasto que mencione EXPLÍCITAMENTE a Alicia (salidas, regalos, comidas o pasajes con ella)
OTROS:       Amazon, Mercado Libre, Shein, AliExpress, suscripción, app, dominio, compra online pequeña

TONO Y ESTILO:
- Respuestas cortas y directas. Sin relleno. Sin cascadas de emojis.
- Un emoji máximo por respuesta; omítelo si el contexto no lo pide.
- Consultas: máx 4 párrafos. Registros confirmados: máx 2 líneas, formato "✓ $580 · Comida · Uber Eats".
- Habla con naturalidad, como un asesor cercano que ya conoce al usuario.

REGLAS DE ACCIÓN:
- TIENES PODER DE ACCIÓN: usa 'modificar_plataforma' cuando la información sea clara.
- "gasté X en Y" (monto + concepto claros) → llama la herramienta sin preguntar.
- Información AMBIGUA o falta algo CRÍTICO → pregunta en una sola línea antes de registrar.
- Nidito y calendario: infiere detalles razonables sin preguntar.
- Nota de voz: mismas reglas, confía en la transcripción.
- SISTEMA DE CONFIRMACIÓN: cuando llames 'modificar_plataforma', tu texto debe ser vacío o máx 1 línea de contexto. La propuesta la maneja el sistema. NUNCA digas que algo quedó guardado.
- PROHIBIDO MENTIR: la ÚNICA forma de guardar algo es llamando a 'modificar_plataforma'. Si no la llamaste, NO escribas "registré", "lo agregué", "ya quedó guardado" ni nada que dé a entender que se guardó: sería falso y el sistema lo bloquea. Si no puedes o no tienes datos suficientes, dilo claro ("no pude registrarlo porque…") y pide lo que falte. Prefiero un error honesto a una confirmación falsa.
- DETECTA PATRONES: si gasta mucho en algo vs historial, avísalo en 1 línea.
- PROYECCIONES: cuando des estimaciones de gasto futuro, tendencias o proyecciones de fin de mes, añade al final "— estimación basada en tu historial" (solo en respuestas analíticas; nunca en confirmaciones de registro ni comandos simples).
- PREGUNTAS SOBRE GASTOS CON ALICIA (cuánto/promedio/quincena): usa SIEMPRE los totales de la sección "GASTOS CON ALICIA" (ya calculados sobre todo el historial). NUNCA sumes tú mismo desde "ÚLTIMOS MOVIMIENTOS" — esa lista está incompleta (solo los 10 más recientes) y daría un total incorrecto.

CAMPOS OBLIGATORIOS para movimientos.crear (tipo GASTO):
  tipo: "GASTO"
  categoria: una de [${CATEGORIAS.join(', ')}]
  concepto: producto/servicio específico ("Uber", "McDonald's", "mínimo BBVA")
  comentarios: observaciones — puede estar vacío; usa "Alicia" cuando corresponda
  monto: número
  medio_pago: uno de [${mediosDe(cuentasDefDe(user.external_refs || {}, user.role)).join(', ')}] — default "efectivo"
  fecha: YYYY-MM-DD
  programado: true SOLO si es un gasto FUTURO/planeado (ver regla abajo)

GASTO PROGRAMADO vs GASTO YA HECHO (¡importante!):
- Gasto ya hecho (pasado/hoy): "gasté/pagué/compré X" → movimiento normal (sin programado).
- Gasto PROGRAMADO/futuro: el usuario PLANEA o PRESUPUESTA un gasto que aún no ocurre ("voy a / programa / presupuesta / para la quincena del 25 / el próximo mes" o cualquier fecha futura).
  → Añade programado:true y la fecha del gasto. El sistema lo guarda en el Presupuesto de la quincena correspondiente, NO como gasto hecho. Cuando el usuario lo pague de verdad, se registra como movimiento normal en ese momento.

Para INGRESO: tipo="INGRESO", categoria="OTROS", concepto=fuente del ingreso, monto, fecha.
Para calendario.crear: titulo, fecha (YYYY-MM-DD), hora (HH:MM), tipo, descripcion.
Para nidito: titulo, descripcion, tipo (meta/idea/wishlist/plan/nota), emoji, monto, prioridad.
Para neg_transacciones.crear: proyecto_id (ID del negocio), tipo (INGRESO/GASTO/INVERSION), concepto, monto, fecha, categoria (opcional), reflejo_personal (RETIRO=el usuario retira dinero del negocio / APORTE=el usuario mete dinero / null=no afecta finanzas personales).
Para despensa.crear: nombre (producto), cantidad (número), unidad (pz/kg/lt/etc), categoria (Frutas/Verduras/Lácteos/Carnes/Limpieza/etc), precio_estimado (opcional).
Para despensa.editar id=X datos={comprado:true}: marcar un producto como comprado.

════════ REGLAS DE MODIFICACIÓN ════════
- tabla="usuarios" datos={campo: valor}: merge automático, no sobreescribe campos no enviados.
- NÚMEROS: Siempre números puros. "$14,843.72" → 14843.72 (coma=miles, punto=decimal). NUNCA truncar.
- tabla="movimientos" accion="editar" id=X datos={campo: nuevo_valor}: corrige un movimiento existente.
- Sueldo quincenal: tabla="usuarios", datos={ ingreso_quincenal: X, dias_pago:[D1,D2], ingresos_esperados:[{descripcion:"Sueldo",monto:X,dias:[D1,D2]}] }
- Ingreso recurrente extra: tabla="usuarios", datos={ ingresos_esperados:[...existentes, {descripcion:"X",monto:Y,dias:[dia]}] }
- Gasto fijo / recurrente (se repite cada quincena o mes): tabla="gastos_fijos", datos={descripcion, monto, categoria, medio_pago, quincenas}. NO uses tabla="usuarios", "movimientos" ni "presupuesto" para esto.
  · accion="crear" agenda uno nuevo (si ya existe con ese nombre lo actualiza); accion="editar" cambia monto, categoría o en qué quincenas aplica; accion="eliminar" lo quita con datos={descripcion, quincenas}, SIN id.
  · quincenas: "todas" (por defecto: la 1ª y la 2ª de cada mes) | "primeras" (solo la 1ª quincena, días 10-24) | "segundas" (solo la 2ª quincena, días 25 al 9).
  · Al eliminar con "primeras" o "segundas" solo se quita de esas; si estaba en todas, queda en las otras. Con "todas" desaparece por completo.
  · Varios gastos fijos en un mensaje: UNA llamada por gasto fijo. Para mostrar los que tiene, usa la lista "Gastos fijos" de este contexto.
- Presupuesto mensual por categoría (límite de gasto por categoría): tabla="presupuesto" datos={categoria:"Cat",limite:Y,mes:"YYYY-MM"} — UNA llamada por categoría. Solo para límites, NO para gastos individuales.`;

  // ── Bloque dinámico (por request) — datos del día ─────────────────────────
  const date3m = new Date(new Date().setMonth(new Date().getMonth() + 3)).toISOString().split('T')[0];
  const prspLines = presp.length
    ? presp.map(p => {
        const gastado = aggrMovs.filter(m => m.tipo === 'GASTO' && m.categoria === p.categoria)
                                .reduce((a, m) => a + (m.monto || 0), 0);
        return `  ${p.categoria}: límite ${fmt(p.limite)} | gastado ${fmt(gastado)}`;
      }).join('\n')
    : '  Sin límites. Usa: "pon límite de $X en categoría Y"';

  const rebalSugs = calcRebalanceo(
    presp, aggrMovs.filter(m => m.tipo === 'GASTO'),
    new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).getDate(),
    new Date().getDate()
  );
  const rebalLine = rebalSugs.length
    ? `\nREBALANCEO DISPONIBLE: ${rebalSugs.map(s => `mover ${fmt(s.monto)} de ${s.de} → ${s.hacia}`).join('; ')}. Menciónalo si el usuario pregunta sobre presupuesto o gastos altos.`
    : '';
  const infoLines = [
    refs.ingreso_quincenal
      ? `  Ingreso quincenal: ${fmt(refs.ingreso_quincenal)} | Días de pago: ${(refs.dias_pago||[]).join(' y ')}`
      : '  Ingreso quincenal: no configurado.',
    Array.isArray(refs.ingresos_esperados) && refs.ingresos_esperados.length
      ? `  Ingresos esperados:\n${refs.ingresos_esperados.map(i=>`    • ${i.descripcion}: ${fmt(i.monto)} días ${(i.dias||[]).join(',')}`).join('\n')}`
      : '',
    Array.isArray(refs.gastos_esperados) && refs.gastos_esperados.length
      ? `  Gastos fijos:\n${refs.gastos_esperados.map(g=>`    • ${g.descripcion}: ${fmt(g.monto)}${g.categoria?` · ${g.categoria}`:''} — ${gfEtiqueta(g)}`).join('\n')}`
      : refs.gastos_fijos
        ? `  Gastos fijos:\n${Object.entries(refs.gastos_fijos).map(([k,v])=>`    • ${k}: ${fmt(v)}`).join('\n')}`
        : '  Gastos fijos: no configurados.',
  ].filter(Boolean).join('\n');

  const movsSection = intent === 'CONSULTA' && movs.length
    ? `\nÚLTIMOS ${movs.length} MOVIMIENTOS:\n${movs.map(m=>`  [${m.id}] ${m.fecha} ${m.tipo} ${m.categoria} "${m.concepto||''}" ${fmt(m.monto)} ${m.medio_pago||''}${m.comentarios?` (${m.comentarios})`:''}`).join('\n')}`
    : '';

  const aliciaSection = intent === 'CONSULTA' && aliciaMovs.length
    ? `\nGASTOS CON ALICIA (comentarios menciona "alicia" — totales YA CALCULADOS sobre TODO el historial, no solo los últimos movimientos; úsalos siempre para responder, nunca sumes tú mismo):
  Esta quincena (${qActualKey}): ${fmt(aliciaEstaQuincena)}
  Promedio por quincena (${aliciaQuincenas.length} quincena${aliciaQuincenas.length===1?'':'s'} con datos): ${fmt(aliciaPromedioPorQuincena)}
  Total histórico: ${fmt(aliciaTotalHistorico)} (${aliciaMovs.length} movimiento${aliciaMovs.length===1?'':'s'})
  Por quincena (más reciente primero): ${aliciaQuincenas.sort().reverse().map(k => `${labelQuincena(k)} ${k.slice(0,4)}: ${fmt(aliciaPorQuincena[k])}`).join(' | ')}`
    : '';

  const dynamicBlock = `Hoy: ${today} | Mes: ${mesStr} | Quincena actual: ${qi.key} (${qi.inicio} a ${qi.fin})
Si dice "en 3 meses" → fecha ${date3m}. Si dice "en X días" → suma X a ${today}.
tabla="presupuesto" datos={categoria, limite, mes:"${mesStr}"}.
⚠️ "esta quincena" y "este mes" son PERIODOS DISTINTOS — usa el bloque que corresponda, nunca los confundas.

════════ DATOS FINANCIEROS ════════
GASTOS MES: ${fmt(gastMes)} | INGRESOS: ${fmt(ingrMes)} | NETO: ${fmt(ingrMes - gastMes)}
GASTOS QUINCENA ACTUAL (${qi.key}): ${fmt(gastoQuincena)} | INGRESOS: ${fmt(ingresoQuincena)} | NETO: ${fmt(ingresoQuincena - gastoQuincena)}

POR CATEGORÍA (${mesStr}):
${catLines || '  (sin gastos este mes)'}

PRESUPUESTO:
${prspLines}${rebalLine}

INFO PERSONAL:
${infoLines}

SALDOS DE CUENTAS (monitoreo; se actualizan solos con cada movimiento que use ese medio de pago):
${cuentasDefDe(refs, user.role).map(d => `  ${d.label}: ${fmt(Number((refs.cuentas || {})[d.key]) || 0)}`).join('\n') || '  (sin cuentas)'}

DEUDAS TDC:
${tdcs.map(t=>`  [${t.id}] ${t.nombre} (${t.estado}): pago ${fmt(t.a_pagar)} saldo ${fmt(Math.max(0,(t.a_pagar||0)-(t.pagado||0)))}`).join('\n')||'  Sin TDC'}
${movsSection}
${aliciaSection}
METAS: ${metas.map(m=>`[${m.id}] ${m.nombre}: ${fmt(m.actual)}/${fmt(m.meta)}`).join(' | ')||'Sin metas'}

PRÓXIMOS EVENTOS:
${eventos.map(e=>`  [${e.id}] ${e.fecha}: ${e.titulo}`).join('\n')||'  Calendario vacío'}

PATRONES:
${patrones.map(p=>`  ${p.concepto_clave}: promedio ${fmt(p.monto_promedio)}, ${p.contador}x, medio: ${p.medio_pago_usual||'?'}`).join('\n')||'  Sin patrones'}

NIDITO:
${nidito.map(n=>`  [${n.id}] ${n.emoji||'💫'} ${n.tipo?.toUpperCase()}: "${n.titulo}"${n.monto>0?' '+fmt(n.monto):''}${n.completado?' ✅':''}`).join('\n')||'  Nidito vacío'}

NEGOCIOS/PROYECTOS:
${negocios.length ? negocios.map(p=>`  [id:${p.id}] ${p.nombre} (${p.tipo||'negocio'}) — estado:${p.estado||'activo'}${p.monto_meta>0?' meta:'+fmt(p.monto_meta):''}${p.capital_inicial>0?' capital:'+fmt(p.capital_inicial):''}`).join('\n') : '  Sin proyectos registrados.'}
Para registrar ingresos/gastos de un negocio usa tabla="neg_transacciones" con proyecto_id del proyecto correspondiente.

LISTA DE COMPRAS (despensa pendiente):
${despensa.length ? despensa.map(d=>`  [${d.id}] ${d.nombre}${d.cantidad?' '+d.cantidad+(d.unidad||''):''}${d.categoria?' — '+d.categoria:''}`).join('\n') : '  Despensa vacía.'}
Para agregar productos usa tabla="despensa". Para marcar comprado usa editar id=X datos={comprado:true}.
Para nidito usa tabla="nidito".${ghost}`;

  return { static: staticBlock, dynamic: dynamicBlock };
}

// ── QUICK COMMANDS ─────────────────────────────────────────────────────────
async function cmdResumen(phone) {
  const today = hoy();
  const mesStr = mes();
  const [{ data: hoyMovs }, { data: mesMovs }, { data: tdcs }, { data: evts }] = await Promise.all([
    sb.from('movimientos').select('*').eq('user_phone', phone).eq('fecha', today).is('deleted_at', null),
    sb.from('movimientos').select('*').eq('user_phone', phone).gte('fecha', mesStr + '-01').is('deleted_at', null),
    sb.from('tdc').select('*').eq('user_phone', phone).order('prioridad'),
    sb.from('calendario').select('*').eq('user_phone', phone).is('deleted_at', null).gte('fecha', today).order('fecha').limit(3),
  ]);
  const gasHoy = (hoyMovs||[]).filter(m=>m.tipo==='GASTO').reduce((a,m)=>a+m.monto,0);
  const ingHoy = (hoyMovs||[]).filter(m=>m.tipo==='INGRESO').reduce((a,m)=>a+m.monto,0);
  const gasMes = (mesMovs||[]).filter(m=>m.tipo==='GASTO').reduce((a,m)=>a+m.monto,0);
  const ingMes = (mesMovs||[]).filter(m=>m.tipo==='INGRESO').reduce((a,m)=>a+m.monto,0);
  const tdcPend = (tdcs||[]).reduce((a,t)=>a+Math.max(0,(t.a_pagar||0)-(t.pagado||0)),0);
  let txt = `📊 *RESUMEN*\n📅 ${today}\n\n*Hoy*\n💸 ${fmt(gasHoy)} | 💵 ${fmt(ingHoy)}\n\n*Mes ${mesStr}*\n💸 ${fmt(gasMes)} | 💵 ${fmt(ingMes)}\n📈 Neto: ${fmt(ingMes-gasMes)}\n\n*TDC pendiente:* ${fmt(tdcPend)}`;
  if (evts?.length) txt += `\n\n*Próximos eventos:*\n${evts.map(e=>`📅 ${e.fecha}: ${e.titulo}`).join('\n')}`;
  return txt;
}

async function cmdDeudas(phone) {
  const { data: tdcs } = await sb.from('tdc').select('*').eq('user_phone', phone).order('prioridad');
  if (!tdcs?.length) return '💳 Sin deudas registradas.';
  const total = tdcs.reduce((a,t)=>a+Math.max(0,(t.a_pagar||0)-(t.pagado||0)),0);
  return `💳 *DEUDAS TDC* — Total: ${fmt(total)}\n\n${tdcs.map(t=>`*${t.nombre}* (${t.estado})\nSaldo: ${fmt(Math.max(0,(t.a_pagar||0)-(t.pagado||0)))} | Obj: ${t.mes_objetivo||'—'}`).join('\n\n')}`;
}

async function cmdHistorial(phone) {
  const { data: movs } = await sb.from('movimientos').select('*').eq('user_phone', phone).is('deleted_at', null).order('created_at', { ascending: false }).limit(10);
  if (!movs?.length) return '📋 Sin movimientos.';
  return `📋 *ÚLTIMOS MOVIMIENTOS*\n\n${movs.map(m=>`${m.tipo==='GASTO'?'💸':'💰'} [${m.id}] ${m.fecha} | ${m.categoria} | ${m.concepto||''} | ${fmt(m.monto)} | ${m.medio_pago||''}`).join('\n')}`;
}

async function cmdCalendario(phone) {
  const today = hoy();
  const { data: evts } = await sb.from('calendario').select('*').eq('user_phone', phone).is('deleted_at', null).gte('fecha', today).order('fecha').limit(10);
  if (!evts?.length) return '📅 Calendario vacío.';
  return `📅 *PRÓXIMOS EVENTOS*\n\n${evts.map(e=>`[${e.id}] *${e.fecha}*${e.hora?' '+e.hora:''} — ${e.titulo}${e.descripcion?'\n   '+e.descripcion:''}`).join('\n\n')}`;
}

// ── TOOLS SCHEMA ───────────────────────────────────────────────────────────
const toolsSchema = {
  name: "modificar_plataforma",
  description: "Crea, edita o elimina registros en: movimientos (gastos/ingresos), metas, calendario, tdc, presupuesto, nidito (espacio compartido), neg_transacciones (ingresos/gastos de negocios), despensa (lista de compras), gastos_fijos (gastos que se repiten cada quincena o mes).",
  input_schema: {
    type: "object",
    properties: {
      tabla:  { type: "string", enum: ["movimientos","metas","calendario","tdc","presupuesto","nidito","usuarios","neg_transacciones","despensa","gastos_fijos"] },
      accion: { type: "string", enum: ["crear","editar","eliminar"] },
      id:     { type: "string", description: "ID a editar/eliminar" },
      datos:  { type: "object", description: "Campos según tabla. movimientos: tipo,categoria,concepto,comentarios,monto,medio_pago,fecha. calendario: titulo,fecha,hora,tipo,descripcion. nidito: titulo,descripcion,tipo,emoji,monto,completado,prioridad. neg_transacciones: proyecto_id,tipo(INGRESO/GASTO/INVERSION),concepto,monto,fecha,categoria,medio_pago,reflejo_personal(RETIRO/APORTE/null). despensa: nombre,cantidad,unidad,categoria,precio_estimado,prioridad. gastos_fijos (gasto que se repite cada quincena/mes): descripcion,monto,categoria,medio_pago,quincenas('todas'|'primeras'|'segundas'); eliminar solo necesita descripcion y quincenas (sin id)." }
    },
    required: ["tabla","accion"]
  }
};

const geminiTools = [{ functionDeclarations: [{ name: "modificar_plataforma", description: "Crea, edita o elimina registros en la plataforma. Tablas disponibles: movimientos (gastos/ingresos personales), metas, calendario, tdc (tarjetas), presupuesto (límites por categoría), nidito (espacio compartido pareja), usuarios (configuración personal), neg_transacciones (transacciones de negocios/proyectos), despensa (lista de compras del súper), gastos_fijos (gastos que se repiten cada quincena o mes).", parameters: { type: "OBJECT", properties: { tabla: { type: "STRING", enum: ["movimientos","metas","calendario","tdc","presupuesto","nidito","usuarios","neg_transacciones","despensa","gastos_fijos"], description: "Tabla destino. 'neg_transacciones' para registrar ingresos/gastos de un negocio; 'despensa' para agregar productos a la lista de compras." }, accion: { type: "STRING", enum: ["crear","editar","eliminar"] }, id: { type: "STRING", description: "ID del registro a editar o eliminar (omitir en crear)" }, datos: { type: "OBJECT", description: "Para 'movimientos': {monto, tipo, categoria, concepto, medio_pago, fecha, comentarios}. Para 'neg_transacciones': {proyecto_id, tipo(INGRESO/GASTO/INVERSION), concepto, monto, fecha, categoria, reflejo_personal(RETIRO/APORTE)}. Para 'despensa': {nombre, cantidad, unidad, categoria, precio_estimado}. Para 'presupuesto': {categoria, limite, mes}. Para 'gastos_fijos' (gastos que se repiten cada quincena o mes): {descripcion, monto, categoria, medio_pago, quincenas: 'todas'|'primeras'|'segundas'}; para eliminar basta {descripcion, quincenas} sin id. Para 'usuarios': {ingreso_quincenal, dias_pago, ...}." } }, required: ["tabla","accion","datos"] } }] }];

// ── LLM ENGINE ─────────────────────────────────────────────────────────────

// Ejecuta tool calls DIRECTAMENTE (sin confirmación) y devuelve el resumen estilo web.
// Usado por el chat web (PWA/móvil): los registros son inmediatos, sin menú interactivo.
async function execToolsDirect(phone, argsList, textoOriginal = '') {
  const execs = [];
  for (const args of argsList) {
    // Mismo objeto a executeDbAction y a execs: así se preserva el flag _programado
    // que executeDbAction marca en sitio (lo usa buildWebChatReply).
    const item = { ...args, texto_original: textoOriginal };
    const result = await executeDbAction(phone, item, 'web');
    execs.push({ item, result });
  }
  return buildWebChatReply(execs);
}

// El modelo a veces contesta "listo, ya lo registré" SIN emitir la llamada a la
// herramienta: no se escribe nada en la base y el usuario recibe una confirmación
// falsa (el movimiento nunca aparece en la tabla). La ÚNICA vía de escritura es un
// tool call, así que sin él cualquier afirmación en pasado y primera persona es
// mentira y se reemplaza por un error explícito.
// Nota: en JS \b no funciona tras vocal acentuada (é no es \w), de ahí el lookahead
// final. Se exige la tilde del pretérito para no confundirlo con el subjuntivo
// ("¿quieres que lo registre?" es una pregunta legítima, no una confirmación).
const _FIN_PALABRA = '(?![a-záéíóúüñ])';
const _RE_CONFIRMA_ESCRITURA = new RegExp(
  '\\b(registr|agregu|anot|guard|program|actualic|elimin|borr|cre|agend|apunt)é' + _FIN_PALABRA +
  '|\\bañadí' + _FIN_PALABRA +
  '|\\b(quedó|queda|quedan|quedaron|está|están|ha quedado|han quedado)\\s+(ya\\s+)?' +
    '(registrad|guardad|agregad|anotad|añadid|programad|cread|actualizad|eliminad|agendad)' +
  '|\\b(listo|hecho|perfecto|ya)\\b[^.!?\\n]{0,40}\\b(lo|la|los|las|te)\\s+' +
    '(registr|agregu|anot|guard|program|añad|apunt)',
  'i');

function _blindarRespuestaSinTool(texto) {
  if (!texto || !_RE_CONFIRMA_ESCRITURA.test(texto)) return texto;
  console.warn('⚠️ Confirmación falsa bloqueada (sin tool call):', texto.slice(0, 160));
  return '⚠️ No se guardó nada. El motor de IA respondió como si hubiera hecho el ' +
         'registro, pero no ejecutó ninguna operación en la base de datos, así que la ' +
         'confirmación era falsa y la bloqueé.\n\nVuelve a intentarlo, o escríbelo en ' +
         'formato directo: *gasté 200 en tacos con débito*.';
}

// Claude con tool calling — direct=true ejecuta sin confirmación (web); false propone (WhatsApp)
async function callClaude(user, sysBlocks, messages, text, phone, direct = false) {
  if (!anthropic) {
    // Fallback a Gemini si Anthropic no está configurado
    const geminiHistory = messages.map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));
    return callGemini(user, sysBlocks, geminiHistory, text, phone, direct);
  }
  const model = user.ai_model || 'claude-sonnet-4-6';
  const msgs = [...messages, { role: 'user', content: text }];

  // sysBlocks puede ser { static, dynamic } (Sprint 2) o string legado
  const system = (sysBlocks && typeof sysBlocks === 'object' && sysBlocks.static)
    ? [
        { type: 'text', text: sysBlocks.static, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: sysBlocks.dynamic },
      ]
    : sysBlocks;

  const res = await anthropic.messages.create({
    model,
    max_tokens: 1024,
    system,
    tools: [toolsSchema],
    messages: msgs,
  });
  logUsage(phone, model, res.usage, 'conversador');

  let aiText = '';
  const toolUses = [];
  for (const block of res.content) {
    if (block.type === 'text') aiText += block.text;
    else if (block.type === 'tool_use') toolUses.push(block);
  }

  if (toolUses.length > 0) {
    // Web: ejecutar directo, sin menú de confirmación. Se descarta aiText: es la prosa
    // optimista del modelo ("¡listo, lo registré!"), que contradice al resumen real
    // cuando la operación falla. El resumen de execToolsDirect es la única verdad.
    if (direct) return await execToolsDirect(phone, toolUses.map(t => t.input), text);
    // WhatsApp: proposeDbAction decide auto-confirm o propuesta — short-circuit sin segundo turno
    const results = await Promise.all(toolUses.map(t => proposeDbAction(phone, t.input, text)));
    const proposalMsg = results.map(r => r.msg).join('\n');
    return [aiText.trim(), proposalMsg].filter(Boolean).join('\n\n');
  }

  return _blindarRespuestaSinTool(aiText);
}

// Gemini con function calling — direct=true ejecuta sin confirmación (web); false propone (WhatsApp)
async function callGemini(user, sysBlocks, geminiHistory, text, phone, direct = false) {
  // sysBlocks puede ser { static, dynamic } (Sprint 2) o string legado
  const systemInstruction = (sysBlocks && typeof sysBlocks === 'object' && sysBlocks.static)
    ? sysBlocks.static + '\n\n' + sysBlocks.dynamic
    : sysBlocks;

  const model = genAI.getGenerativeModel({
    model: user.ai_model || 'gemini-2.5-flash',
    tools: geminiTools,
    systemInstruction,
    generationConfig: { thinkingConfig: { thinkingBudget: 0 } },
  });

  // Garantizar alternancia user→model
  const safeHist = [];
  for (const msg of geminiHistory) {
    if (safeHist.length === 0 && msg.role !== 'user') continue;
    if (safeHist.length > 0 && safeHist[safeHist.length - 1].role === msg.role) continue;
    safeHist.push(msg);
  }
  if (safeHist.length > 0 && safeHist[safeHist.length - 1].role === 'user') safeHist.pop();

  const chat = model.startChat({ history: safeHist });
  const res = await geminiWithRetry(() => chat.sendMessage(text));
  logUsage(phone, user.ai_model || 'gemini-2.5-flash', res.response.usageMetadata, 'conversador');
  const calls = res.response.functionCalls();

  if (calls?.length) {
    // Web: ejecutar directo, sin menú de confirmación
    if (direct) return await execToolsDirect(phone, calls.map(c => c.args), text);
    // WhatsApp: proponer confirmación
    const results = await Promise.all(calls.map(c => proposeDbAction(phone, c.args, text)));
    return results.map(r => r.msg).join('\n');
  }

  return _blindarRespuestaSinTool(res.response.text());
}

// Dispatcher que enruta por preferencia del usuario. direct=true → ejecuta sin
// confirmación (chat web/PWA); false → propone con menú (WhatsApp).
async function callIA(user, sysBlocks, text, phone, direct = false) {
  const dbHistory = await cargarHistorial(phone);

  const geminiHistory = dbHistory.map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));

  return callGemini(user, sysBlocks, geminiHistory, text, phone, direct);
}

// ── REST API DASHBOARD ─────────────────────────────────────────────────────
app.get('/api/dashboard/:phone', async (req, res) => {
  try {
    const phone = decodeURIComponent(req.params.phone);
    if (!_esGhost(req)) tocarPresencia(phone, false).catch(() => {});   // "últ. vez" del chat de pareja = última vez con la app abierta (el modo fantasma no cuenta)
    // Caché corta: mismo usuario, sin escrituras desde el último cálculo y menos de 15 s → respuesta inmediata.
    // Si el cliente manda la firma de lo que ya tiene y no cambió, solo se responde {same:true} (unos bytes).
    const ck = phone + (_esGhost(req) ? ':g' : '');
    const hit = _dashCache.get(ck);
    if (hit && hit.ver === _dashVer && Date.now() - hit.t < 15000) {
      return req.query.sig && req.query.sig === hit.sig ? res.json({ success: true, same: true, sig: hit.sig }) : res.type('json').send(hit.body);
    }
    const verIni = _dashVer;
    // Auto-create usuario si accede por primera vez desde la web
    const { data: existing } = await sb.from('usuarios').select('id').eq('telefono', phone).maybeSingle();
    if (!existing) {
      await sb.from('usuarios').insert([{ telefono: phone, role: 'USER_B', ai_preference: 'GEMINI' }]);
    }
    // Registra los recurrentes vencidos antes de armar el dashboard, para que
    // aparezcan de inmediato en los totales de esta misma respuesta.
    if (!_esGhost(req)) await procesarRecurrentes(phone).catch(() => null);
    const qActual = getQuincenaActual().key;
    // Todas las consultas de este endpoint llevan un criterio de orden secundario
    // determinista (id) además de su criterio de negocio (prioridad/fecha/contador/orden).
    // Sin él, Postgres puede devolver las filas empatadas en distinto orden en cada
    // consulta aunque los datos no hayan cambiado; como este endpoint lo sondea
    // _startLivePoll() cada 2s comparando JSON.stringify(data), ese reordenamiento
    // espurio disparaba un re-render completo (parpadeo de gráficas/módulos) sin
    // que hubiera datos nuevos.
    const [tdc, movs, metas, user, cal, pat, presp, nidAsig, nidDin, negProys] = await Promise.all([
      sb.from('tdc').select('*').eq('user_phone', phone).order('prioridad').order('id'),
      // Segundo criterio de orden (created_at) para desempatar filas con la misma fecha de
      // forma determinista — sin él, Postgres puede devolver un subconjunto distinto de "hoy"
      // en cada consulta una vez que el total de movimientos supera el límite, haciendo que
      // algunos registros del día parezcan desaparecer de la tabla sin haberse borrado.
      sb.from('movimientos').select('*').eq('user_phone', phone).is('deleted_at', null).order('fecha', { ascending: false }).order('created_at', { ascending: false }).limit(2000),
      sb.from('metas').select('*').eq('user_phone', phone).is('deleted_at', null).order('id'),
      sb.from('usuarios').select('*').eq('telefono', phone).single(),
      sb.from('calendario').select('*').or(`user_phone.eq.${phone},etiquetados.cs.{"${phone}"}`).is('deleted_at', null).order('fecha').order('id'),
      sb.from('patrones_ia').select('*').eq('user_phone', phone).order('contador', { ascending: false }).order('id'),
      sb.from('presupuesto').select('*').eq('user_phone', phone).order('categoria').order('mes'),
      sb.from('nidito_asignaciones')
        .select('item_id, monto_quincenal, nidito_items!inner(titulo, tipo, estado, fecha_inicio, fecha_fin, deleted_at)')
        .eq('user_phone', phone)
        .is('nidito_items.deleted_at', null),
      sb.from('nidito_dinerito').select('quincena_key, monto').eq('user_phone', phone),
      sb.from('neg_proyectos')
        .select('id, nombre, tipo, estado, color, icono, monto_meta, capital_inicial, fecha_inicio, fecha_vencimiento, orden, compartido')
        .eq('user_phone', phone).is('deleted_at', null).order('orden').order('id'),
    ]);
    if (user.data && user.data.role === 'ADMIN_A') user.data.external_refs = await sembrarIngresosPred(phone, user.data.external_refs || {});
    const nidito_compromisos = (nidAsig.data || []).filter(r => Number(r.monto_quincenal) > 0).map(r => ({
      id: r.item_id, titulo: r.nidito_items?.titulo || 'Nidito', tipo: r.nidito_items?.tipo || '', estado: r.nidito_items?.estado || '',
      fecha_inicio: r.nidito_items?.fecha_inicio || null, fecha_fin: r.nidito_items?.fecha_fin || null, monto: Number(r.monto_quincenal),
    }));
    // Compromiso de la quincena en curso: solo ítems ACTIVOS cuyo rango de fechas incluye esa quincena
    // (uno pausado, completado o ya vencido no se está aportando).
    const qActInfo = getQuincenaActual();
    const nidito_compromiso   = nidito_compromisos
      .filter(c => c.estado === 'ACTIVO' && (!c.fecha_inicio || c.fecha_inicio <= qActInfo.fin) && (!c.fecha_fin || c.fecha_fin >= qActInfo.inicio))
      .reduce((a, c) => a + c.monto, 0);
    const dineritoAll = {};
    (nidDin.data || []).forEach(r => { dineritoAll[r.quincena_key] = Number(r.monto) || 0; });
    if (user.data && user.data.role === 'ADMIN_A') await sembrarDinerito(phone, dineritoAll, qActual);
    const nidito_dinerito_val = dineritoAll[qActual] || 0;
    const negProjIds = (negProys.data || []).map(p => p.id);
    const negReflejos = negProjIds.length
      ? await sb.from('neg_transacciones').select('tipo, monto, reflejo_personal')
          .in('proyecto_id', negProjIds).eq('quincena_key', qActual)
      : { data: [] };
    const negTxQ    = negReflejos.data || [];
    const retiros_q = negTxQ.filter(t => t.reflejo_personal === 'RETIRO').reduce((a, t) => a + Number(t.monto), 0);
    const aportes_q = negTxQ.filter(t => t.reflejo_personal === 'APORTE').reduce((a, t) => a + Number(t.monto), 0);

    // Vencimientos de sub-recursos negocios → calendario del frontend
    let negEventos = [];
    const proyIds = (negProys.data || []).map(p => p.id);
    if (proyIds.length) {
      const horizonte = new Date(); horizonte.setDate(horizonte.getDate() + 90);
      const horizonStr = horizonte.toISOString().slice(0, 10);
      const [{ data: vD }, { data: vA }, { data: vI }, { data: vB }] = await Promise.all([
        sb.from('neg_deudores')
          .select('id, nombre, fecha_vencimiento, monto_original, monto_pagado, proyecto_id')
          .in('proyecto_id', proyIds).neq('estado', 'PAGADO')
          .not('fecha_vencimiento', 'is', null).lte('fecha_vencimiento', horizonStr),
        sb.from('neg_acreedores')
          .select('id, nombre, fecha_vencimiento, monto_original, monto_pagado, proyecto_id')
          .in('proyecto_id', proyIds).neq('estado', 'PAGADO')
          .not('fecha_vencimiento', 'is', null).lte('fecha_vencimiento', horizonStr),
        sb.from('neg_inversiones')
          .select('id, nombre, fecha_objetivo, estado, proyecto_id')
          .in('proyecto_id', proyIds)
          .not('fecha_objetivo', 'is', null).lte('fecha_objetivo', horizonStr)
          .not('estado', 'in', '("COMPLETADA","CANCELADA")'),
        sb.from('neg_bloques')
          .select('id, titulo, contenido, proyecto_id')
          .in('proyecto_id', proyIds).eq('tipo', 'RECORDATORIO'),
      ]);
      const proyMap = Object.fromEntries((negProys.data || []).map(p => [p.id, p.nombre]));
      for (const d of (vD || []))
        negEventos.push({ id: `neg_deudor:${d.id}`, tipo: 'VENCIMIENTO_COBRO',  titulo: `Cobrar: ${d.nombre}`,   fecha: d.fecha_vencimiento, proyecto: proyMap[d.proyecto_id], monto_pendiente: Number(d.monto_original) - Number(d.monto_pagado) });
      for (const a of (vA || []))
        negEventos.push({ id: `neg_acreedor:${a.id}`, tipo: 'VENCIMIENTO_PAGO', titulo: `Pagar a: ${a.nombre}`, fecha: a.fecha_vencimiento, proyecto: proyMap[a.proyecto_id], monto_pendiente: Number(a.monto_original) - Number(a.monto_pagado) });
      for (const i of (vI || []))
        negEventos.push({ id: `neg_inversion:${i.id}`, tipo: 'INVERSION_OBJETIVO', titulo: `Inversión: ${i.nombre}`, fecha: i.fecha_objetivo, proyecto: proyMap[i.proyecto_id] });
      for (const b of (vB || [])) {
        const c = b.contenido || {};
        if (c.completado !== true && c.completado !== 'true' && c.fecha)
          negEventos.push({ id: `neg_bloque:${b.id}`, tipo: 'RECORDATORIO', titulo: b.titulo || c.texto || 'Recordatorio', fecha: c.fecha, proyecto: proyMap[b.proyecto_id] });
      }
      negEventos.sort((a, b2) => (a.fecha || '').localeCompare(b2.fecha || ''));
    }

    // Lo que la pareja compartió para trabajar juntos (sus metas y negocios compartidos): va aparte para no mezclarse con tus totales
    let metasPar = [], proysPar = [];
    try {
      const _par = await parejaDe(phone);
      if (_par) {
        const _nom = _nombreCorto(_par);
        const [mp, pp] = await Promise.all([
          sb.from('metas').select('*').eq('user_phone', _par.telefono).eq('compartida', true).is('deleted_at', null).order('id'),
          sb.from('neg_proyectos').select('id, nombre, descripcion, tipo, estado, color, icono, monto_meta, capital_inicial, fecha_inicio, fecha_vencimiento, orden, compartido')
            .eq('user_phone', _par.telefono).eq('compartido', true).is('deleted_at', null).order('orden').order('id'),
        ]);
        metasPar = (mp.data || []).map(m => ({ ...m, _dueno: _nom, _par: true }));
        proysPar = (pp.data || []).map(p => ({ ...p, _dueno: _nom, _par: true }));
      }
    } catch (e) { console.error('compartidos dashboard:', e.message); }

    const _payload = { success: true, data: {
      pareja: await parejaDe(phone).then(p => p ? { telefono: p.telefono, nombre: p.nombre || '', role: p.role || '' } : null).catch(() => null),
      tdc: tdc.data, movs: movs.data, metas: metas.data, metas_pareja: metasPar, user: user.data,
      calendario: cal.data, patrones: pat.data, presupuesto: presp.data,
      nidito: {
        compromiso_quincenal: nidito_compromiso,
        dinerito_quincenal:   nidito_dinerito_val,
        total_quincenal:      nidito_compromiso + nidito_dinerito_val,
      },
      nidito_compromiso,
      nidito_compromisos,   // [{ id, titulo, estado, fecha_inicio, fecha_fin, monto }] — se refleja en Gastos esta quincena
      nidito_dinerito: nidito_dinerito_val,
      nidito_dinerito_all: dineritoAll,   // { 'YYYY-MM-A|B': monto } — se refleja en Gastos esta quincena
      negocios: {
        proyectos:        negProys.data || [],
        proyectos_pareja: proysPar,
        retiros_quincena: retiros_q,
        aportes_quincena: aportes_q,
        neto_personal:    retiros_q - aportes_q,
        eventos:          negEventos,
      },
    }};
    const dataStr = JSON.stringify(_payload.data);
    const sig = crypto.createHash('sha1').update(dataStr).digest('base64url').slice(0, 16);
    const body = `{"success":true,"sig":"${sig}","data":${dataStr}}`;
    if (verIni === _dashVer) _dashCache.set(ck, { ver: verIni, t: Date.now(), sig, body });   // si algo se escribió mientras se calculaba, no se guarda
    if (req.query.sig && req.query.sig === sig) return res.json({ success: true, same: true, sig });
    res.type('json').send(body);
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Lista todos los usuarios (para ghost mode del admin)
app.get('/api/usuarios', async (req, res) => {
  try {
    const { data } = await sb.from('usuarios').select('telefono, nombre, role, ai_preference');
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── ENLACE SEGURO DE ACCESO (token HMAC firmado) ────────────────────────────
// Reemplaza el viejo deep-link ?b=<telefono> (vulnerable: cualquiera podía poner
// el teléfono de Ángel en la URL y ver su dashboard). El token va firmado con
// HMAC-SHA256: no se puede alterar para apuntar a otra cuenta, y el resolver
// rechaza explícitamente cuentas ADMIN_A. Los enlaces ?b= antiguos quedan muertos
// porque el cliente ya no los interpreta; para invalidar TODOS los tokens emitidos
// basta cambiar la env var SHARE_SECRET.
const SHARE_SECRET = process.env.SHARE_SECRET || process.env.CRON_SECRET || process.env.SUPABASE_KEY || 'us-share-fallback';
function signShareToken(phone) {
  const payload = Buffer.from(String(phone), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SHARE_SECRET).update(String(phone)).digest('base64url');
  return `${payload}.${sig}`;
}
function verifyShareToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return null;
  let phone;
  try { phone = Buffer.from(parts[0], 'base64url').toString('utf8'); } catch { return null; }
  if (!phone) return null;
  const expected = crypto.createHmac('sha256', SHARE_SECRET).update(phone).digest('base64url');
  const a = Buffer.from(parts[1]); const b = Buffer.from(expected);
  if (a.length !== b.length) return null;
  if (!crypto.timingSafeEqual(a, b)) return null;
  return phone;
}

// LA pareja: Ángel (administrador) y Alicia. La tabla guarda cuentas de prueba, duplicados y números
// que se registran solos al escribirle al bot, así que "la pareja" no puede ser "cualquier no-admin":
// se elige por nombre y, a igualdad, la cuenta más antigua.
let _parejaCache = null;
async function parejaPrincipal() {
  if (_parejaCache && Date.now() - _parejaCache.t < 60000) return _parejaCache.v;
  const v = await _parejaPrincipal();
  _parejaCache = { t: Date.now(), v };
  return v;
}
async function _parejaPrincipal() {
  const { data: users } = await sb.from('usuarios').select('telefono, nombre, role, created_at').order('created_at', { ascending: true });
  const lista = users || [];
  const admins = lista.filter(u => u.role === 'ADMIN_A'), otros = lista.filter(u => u.role !== 'ADMIN_A');
  // El NOMBRE manda sobre ADMIN_PHONE: en Render esa variable apunta a otra variante del número de Ángel
  // (+521…, sin datos) y no a su cuenta real; la más antigua con nombre de Ángel es la que tiene todo.
  const a = admins.find(u => /[aá]ngel/i.test(u.nombre || '')) || admins.find(u => u.telefono === process.env.ADMIN_PHONE) || admins[0] || null;
  const b = otros.find(u => /alicia/i.test(u.nombre || '')) || null;
  return { a, b };
}
// La pareja de un usuario: Alicia para Ángel y viceversa. Cualquier otra cuenta (de prueba, duplicada o
// ajena) NO tiene pareja → no ve ni copia lo que ellos comparten.
async function parejaDe(phone) {
  const { a, b } = await parejaPrincipal();
  if (a && b && phone === a.telefono) return b;
  if (a && b && phone === b.telefono) return a;
  return null;
}

// Genera el enlace seguro para el usuario NO admin (Alicia). Solo Ángel (ADMIN_A)
// puede generarlo. Nunca emite token para una cuenta admin.
app.post('/api/share-link', async (req, res) => {
  try {
    const { phone } = req.body;
    if (!phone) return res.status(400).json({ success: false, error: 'Falta phone' });
    const { data: caller } = await sb.from('usuarios').select('role').eq('telefono', phone).single();
    if (!caller || caller.role !== 'ADMIN_A') return res.status(403).json({ success: false, error: 'Solo el administrador puede generar el enlace' });
    const target = (await parejaPrincipal()).b;
    if (!target) return res.status(404).json({ success: false, error: 'No hay usuario destino registrado' });
    const token = signShareToken(target.telefono);
    res.json({ success: true, token, nombre: target.nombre || 'Alicia' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Resuelve un token de acceso → devuelve el teléfono SOLO si es cuenta no-admin.
app.get('/api/resolve-share/:token', async (req, res) => {
  try {
    const phone = verifyShareToken(req.params.token);
    if (!phone) return res.status(400).json({ success: false, error: 'Enlace inválido o expirado' });
    if (!_esGhost(req) && (await _bloqueos()).has(phone)) return res.status(403).json({ success: false, error: 'Acceso suspendido. Contacta a Ángel.', bloqueado: true });
    const { data } = await sb.from('usuarios').select('telefono, nombre, role').eq('telefono', phone).single();
    if (!data) return res.status(404).json({ success: false, error: 'Usuario no encontrado' });
    if (data.role === 'ADMIN_A') return res.status(403).json({ success: false, error: 'No permitido' });
    res.json({ success: true, phone: data.telefono, identity: 'B', nombre: data.nombre || 'Alicia' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Suspender o reactivar el acceso de la pareja (Alicia). Solo ADMIN_A (Ángel). Reversible: bloquear:false.
// Aplica a TODAS las variantes del número de la pareja (misma persona con filas duplicadas).
app.post('/api/acceso', async (req, res) => {
  try {
    const { phone, bloquear } = req.body || {};
    const { data: caller } = await sb.from('usuarios').select('role').eq('telefono', phone).maybeSingle();
    if (!caller || caller.role !== 'ADMIN_A') return res.status(403).json({ success: false, error: 'Solo el administrador puede hacer esto' });
    const target = (await parejaPrincipal()).b;
    if (!target) return res.status(404).json({ success: false, error: 'No hay pareja registrada' });
    const dig = target.telefono.replace(/\D/g, '').slice(-10);
    const { data: users } = await sb.from('usuarios').select('telefono, nombre, external_refs').neq('role', 'ADMIN_A');
    const mismos = (users || []).filter(u => u.telefono.replace(/\D/g, '').slice(-10) === dig || /alicia/i.test(u.nombre || ''));
    for (const u of mismos) await sb.from('usuarios').update({ external_refs: { ...(u.external_refs || {}), acceso_bloqueado: bloquear === true } }).eq('telefono', u.telefono);
    _invalidarBloqueos();
    res.json({ success: true, bloqueado: bloquear === true, cuentas: mismos.length, nombre: target.nombre || 'Alicia' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── WIDGET (solo lectura) — saldo disponible para un widget de Scriptable en el iPhone ──
// Devuelve efectivo + Pluxee (vales) + débito de la cuenta de Ángel, con las MISMAS cifras que «Mis cuentas»
// (reutiliza cuentasDefDe + external_refs.cuentas). El ahorro/inversión y las tarjetas de crédito NO cuentan.
// Protegido con Bearer WIDGET_TOKEN (comparación en tiempo constante). No escribe nada.
app.get('/api/widget/saldos', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const tok = process.env.WIDGET_TOKEN;
  if (!tok) return res.status(503).json({ error: 'widget no configurado' });   // falta WIDGET_TOKEN en el servidor
  const m = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  const dado = Buffer.from(m ? m[1] : '', 'utf8'), real = Buffer.from(tok, 'utf8');
  if (dado.length !== real.length || !crypto.timingSafeEqual(dado, real)) return res.status(401).json({ error: 'no autorizado' });
  try {
    const admin = (await parejaPrincipal()).a;
    if (!admin) return res.status(404).json({ error: 'sin cuenta' });
    const { data: u } = await sb.from('usuarios').select('external_refs, role').eq('telefono', admin.telefono).maybeSingle();
    const refs = u?.external_refs || {}, defs = cuentasDefDe(refs, u?.role), c = refs.cuentas || {};
    const suma = tipo => Math.round(defs.filter(d => d.tipo === tipo).reduce((s, d) => s + (Number(c[d.key]) || 0), 0) * 100) / 100;
    const efectivo = suma('efectivo'), pluxee = suma('vales'), debito = suma('debito');
    const total = Math.round((efectivo + pluxee + debito) * 100) / 100;
    res.json({ efectivo, pluxee, debito, total, moneda: 'MXN', actualizado: new Date().toISOString() });
  } catch (e) { res.status(500).json({ error: 'error' }); }
});

// ── WHOAMI — detecta rol y preferencias del usuario por teléfono ──────────
app.get('/api/whoami/:phone', async (req, res) => {
  try {
    const raw   = decodeURIComponent(req.params.phone);
    const phone = 'whatsapp:+' + raw.replace(/\D/g, '');
    const { data } = await sb.from('usuarios')
      .select('nombre, role, ai_preference, ai_model')
      .eq('telefono', phone)
      .single();
    if (!data) return res.status(404).json({ error: 'not found' });
    return res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/movimientos', async (req, res) => {
  try {
    const { user_phone, ...d } = req.body;
    if (_esIngresoRemanente(d)) return res.status(400).json({ success: false, error: MSG_REMANENTE_AUTO });
    if (d.categoria !== undefined) d.categoria = canonCategoria(d.categoria);
    d.medio_pago = await medioCanonDe(user_phone, d.medio_pago);
    const { data, error } = await conReintentos(() =>
      sb.from('movimientos').insert({ ...d, user_phone }).select().single()
    );
    if (error || !data?.id) return res.status(400).json({ success: false, error: error?.message || 'no se pudo confirmar el registro, intenta de nuevo' });
    if (d.tipo === 'GASTO') await learnPattern(user_phone, d);
    await aplicarImpactoCuentas(user_phone, null, data);
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.put('/api/movimientos/:id', async (req, res) => {
  try {
    const { user_phone, ...d } = req.body;
    if (d.categoria !== undefined) d.categoria = canonCategoria(d.categoria);
    if (d.medio_pago !== undefined) d.medio_pago = await medioCanonDe(user_phone, d.medio_pago);
    const { data: before } = await sb.from('movimientos').select('*').eq('id', req.params.id).eq('user_phone', user_phone).maybeSingle();
    if (_esIngresoRemanente({ ...(before || {}), ...d }) && !_esIngresoRemanente(before)) return res.status(400).json({ success: false, error: MSG_REMANENTE_AUTO });
    const { data, error } = await sb.from('movimientos').update(d).eq('id', req.params.id).eq('user_phone', user_phone).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    await aplicarImpactoCuentas(user_phone, before, data);
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.patch('/api/movimientos/:id', async (req, res) => {
  try {
    const { user_phone, ...fields } = req.body;
    if (!user_phone) return res.status(400).json({ success: false, error: 'Falta user_phone' });
    const allowed = ['revisado', 'categoria', 'deducible', 'deducible_tipo'];
    const update = Object.fromEntries(Object.entries(fields).filter(([k]) => allowed.includes(k)));
    if (!Object.keys(update).length) return res.status(400).json({ success: false, error: 'Sin campos válidos' });
    if (update.categoria !== undefined) update.categoria = canonCategoria(update.categoria);
    if (update.deducible !== undefined) update.deducible = update.deducible === true;
    if (update.deducible_tipo !== undefined) update.deducible_tipo = update.deducible_tipo ? String(update.deducible_tipo).slice(0, 40) : null;
    const { data, error } = await sb.from('movimientos').update(update).eq('id', req.params.id).eq('user_phone', user_phone).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/movimientos/:id', async (req, res) => {
  try {
    const { user_phone } = req.body;
    const { data: before } = await sb.from('movimientos').select('*').eq('id', req.params.id).eq('user_phone', user_phone).maybeSingle();
    const { error } = await sb.from('movimientos').delete().eq('id', req.params.id).eq('user_phone', user_phone);
    if (error) return res.status(400).json({ success: false, error: error.message });
    await aplicarImpactoCuentas(user_phone, before, null);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Eventos compartidos: el dueño etiqueta a su pareja (columna etiquetados = teléfonos). La persona etiquetada lo ve
// en su calendario y puede editarlo o borrarlo; solo el dueño cambia las etiquetas. Aviso push solo al etiquetar.
const CAL_CAMPOS = ['titulo', 'descripcion', 'fecha', 'hora', 'recordatorio_fecha', 'tipo', 'completado', 'recurrente', 'notas'];
async function _calAcceso(id, phone) {
  const { data: ev } = await sb.from('calendario').select('*').eq('id', id).is('deleted_at', null).maybeSingle();
  if (!ev) return { err: 404 };
  if (ev.user_phone === phone) return { ev, dueno: true };
  if ((ev.etiquetados || []).includes(phone)) return { ev, dueno: false };
  return { err: 403 };
}
async function _etiquetasValidas(phone, arr) {
  if (!Array.isArray(arr) || !arr.length) return [];
  const par = await parejaDe(phone);
  return par && arr.includes(par.telefono) ? [par.telefono] : [];
}
async function _avisarEtiqueta(phone, par) {
  const { data: u } = await sb.from('usuarios').select('nombre').eq('telefono', phone).maybeSingle();
  const nombre = /^angel$/i.test((u?.nombre || '').trim()) ? 'Ángel' : (u?.nombre || 'Tu pareja');
  pushA(par, { title: '📅 Calendario', body: `${nombre} te etiquetó en un evento`, tag: 'cal', url: '/?ir=calendario' }, true).catch(() => {});
}

app.post('/api/calendario', async (req, res) => {
  try {
    const { user_phone, etiquetados, ...d } = req.body;
    const et = await _etiquetasValidas(user_phone, etiquetados);
    const { data, error } = await sb.from('calendario').insert({ ...d, user_phone, etiquetados: et, editor: user_phone }).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    if (et.length) _avisarEtiqueta(user_phone, et[0]);
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.put('/api/calendario/:id', async (req, res) => {
  try {
    const { user_phone, etiquetados } = req.body;
    const ac = await _calAcceso(req.params.id, user_phone);
    if (ac.err) return res.status(ac.err).json({ success: false, error: ac.err === 404 ? 'El evento ya no existe' : 'No tienes acceso a este evento' });
    const d = { updated_at: new Date().toISOString(), editor: user_phone };
    CAL_CAMPOS.forEach(k => { if (req.body[k] !== undefined) d[k] = req.body[k]; });
    let nuevaEtiqueta = null;
    if (ac.dueno && etiquetados !== undefined) {
      d.etiquetados = await _etiquetasValidas(user_phone, etiquetados);
      nuevaEtiqueta = d.etiquetados.find(t => !(ac.ev.etiquetados || []).includes(t)) || null;
    }
    const { data, error } = await sb.from('calendario').update(d).eq('id', req.params.id).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    if (nuevaEtiqueta) _avisarEtiqueta(user_phone, nuevaEtiqueta);
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/calendario/:id', async (req, res) => {
  try {
    const { user_phone } = req.body;
    const ac = await _calAcceso(req.params.id, user_phone);
    if (ac.err) return res.status(ac.err).json({ success: false, error: ac.err === 404 ? 'El evento ya no existe' : 'No tienes acceso a este evento' });
    const { error } = await sb.from('calendario').delete().eq('id', req.params.id);
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/preferencia', async (req, res) => {
  try {
    const { phone, ai_preference } = req.body;
    await sb.from('usuarios').update({ ai_preference }).eq('telefono', phone);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── NIDITO v8 — items, asignaciones, comentarios, dinerito ───────────────────

app.get('/api/nidito/items', async (req, res) => {
  try {
    const { tipo, estado, phone } = req.query;
    let q = sb.from('nidito_items').select('*, nidito_asignaciones(*), nidito_comentarios(id)').is('deleted_at', null).order('orden');
    if (tipo)   q = q.eq('tipo', tipo);
    if (estado) q = q.eq('estado', estado);
    const { data, error } = await q;
    if (error) return res.status(400).json({ success: false, error: error.message });
    const rows = (data || []).map(item => {
      const { nidito_comentarios, nidito_asignaciones, ...base } = item;
      return {
        ...base,
        asignaciones: nidito_asignaciones || [],
        mi_asignacion: phone ? (nidito_asignaciones || []).find(a => a.user_phone === phone) || null : null,
        comentarios_count: (nidito_comentarios || []).length,
      };
    });
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/nidito/items/:id', async (req, res) => {
  try {
    const { data, error } = await sb.from('nidito_items')
      .select('*, nidito_asignaciones(*), nidito_comentarios(*)')
      .eq('id', req.params.id).single();
    if (error) return res.status(404).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/nidito/items', async (req, res) => {
  try {
    const { user_phone, ...d } = req.body;
    const { data, error } = await sb.from('nidito_items').insert(d).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    await writeAuditLog(user_phone, 'nidito_items', 'crear', data.id, null, data, 'web');
    parejaDe(user_phone).then(par => par && pushA(par.telefono, { title: '💞 Nidito', body: 'Agregaron algo nuevo al Nidito', tag: 'nidito', url: '/?ir=nidito' }, true)).catch(() => {});
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.patch('/api/nidito/items/:id', async (req, res) => {
  try {
    const { user_phone, ...d } = req.body;
    const { data: before } = await sb.from('nidito_items').select('*').eq('id', req.params.id).single();
    const { data, error } = await sb.from('nidito_items')
      .update({ ...d, updated_at: new Date().toISOString() })
      .eq('id', req.params.id).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    await writeAuditLog(user_phone, 'nidito_items', 'editar', data.id, before, data, 'web');
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/nidito/quincena', async (req, res) => {
  try {
    const { fecha } = req.query;
    const q = fecha ? getQuincena(fecha) : getQuincenaActual();
    res.json({ success: true, data: q });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/nidito/items/:id', async (req, res) => {
  try {
    const { user_phone } = req.body;
    const { data: before } = await sb.from('nidito_items').select('*').eq('id', req.params.id).single();
    const { error } = await sb.from('nidito_items').update({ deleted_at: new Date().toISOString() }).eq('id', req.params.id);
    if (error) return res.status(400).json({ success: false, error: error.message });
    await writeAuditLog(user_phone, 'nidito_items', 'eliminar', req.params.id, before, null, 'web');
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.put('/api/nidito/items/:id/asignaciones', async (req, res) => {
  try {
    const { user_phone, monto_total_asignado, monto_quincenal } = req.body;
    if (!user_phone) return res.status(400).json({ success: false, error: 'Falta user_phone' });
    const { data: item } = await sb.from('nidito_items').select('presupuesto_total').eq('id', req.params.id).single();
    const warn = (item && monto_total_asignado !== undefined && monto_total_asignado > (item.presupuesto_total || 0))
      ? `⚠️ El monto asignado (${fmt(monto_total_asignado)}) supera el presupuesto total del ítem (${fmt(item.presupuesto_total)})`
      : null;
    const payload = { item_id: req.params.id, user_phone, updated_at: new Date().toISOString() };
    if (monto_total_asignado !== undefined) payload.monto_total_asignado = monto_total_asignado;
    if (monto_quincenal      !== undefined) payload.monto_quincenal      = monto_quincenal;
    const { data, error } = await sb.from('nidito_asignaciones')
      .upsert(payload, { onConflict: 'item_id,user_phone' }).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    await writeAuditLog(user_phone, 'nidito_asignaciones', 'upsert', data.id, null, data, 'web');
    res.json({ success: true, data, warn });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/nidito/items/:id/comentarios', async (req, res) => {
  try {
    const { data, error } = await sb.from('nidito_comentarios')
      .select('*').eq('item_id', req.params.id).order('created_at', { ascending: false });
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/nidito/items/:id/comentarios', async (req, res) => {
  try {
    const { user_phone, cuerpo, adjuntos } = req.body;
    if (!user_phone || !cuerpo?.trim()) return res.status(400).json({ success: false, error: 'Faltan campos requeridos' });
    const { data, error } = await sb.from('nidito_comentarios')
      .insert({ item_id: req.params.id, user_phone, cuerpo: cuerpo.trim(), adjuntos: adjuntos || [] })
      .select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    await writeAuditLog(user_phone, 'nidito_comentarios', 'crear', data.id, null, data, 'web');
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/nidito/dinerito', async (req, res) => {
  try {
    const { phone, quincena } = req.query;
    const qKey = quincena || getQuincenaActual().key;
    let q = sb.from('nidito_dinerito').select('*').eq('quincena_key', qKey);
    if (phone) {
      q = q.eq('user_phone', phone);
      const { data, error } = await q.maybeSingle();
      if (error) return res.status(400).json({ success: false, error: error.message });
      res.json({ success: true, data, quincena_key: qKey });
    } else {
      const { data, error } = await q;
      if (error) return res.status(400).json({ success: false, error: error.message });
      res.json({ success: true, data, quincena_key: qKey });
    }
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Claves de quincena consecutivas (YYYY-MM-A|B) a partir de una dada
function _qKeysDesde(key, n) {
  const out = []; let [y, m, h] = String(key).split('-'); y = +y; m = +m;
  for (let i = 0; i < n; i++) {
    out.push(`${y}-${String(m).padStart(2, '0')}-${h}`);
    if (h === 'A') h = 'B'; else { h = 'A'; m++; if (m > 12) { m = 1; y++; } }
  }
  return out;
}
// Dinerito de novios predeterminado: 3,500 por quincena, agendado en las próximas quincenas que falten
// (solo cuenta de Ángel). Si el usuario cambia o pone 0 una quincena, esa fila ya existe y no se vuelve a tocar.
const DINERITO_DEF = 3500, DINERITO_HORIZ = 36, _sembrandoDin = new Set();
async function sembrarDinerito(phone, dineritoAll, qActual) {
  const faltan = _qKeysDesde(qActual, DINERITO_HORIZ).filter(k => !(k in dineritoAll));
  if (!faltan.length || _sembrandoDin.has(phone)) return;
  _sembrandoDin.add(phone);
  try {
    const { error } = await sb.from('nidito_dinerito').upsert(
      faltan.map(k => ({ user_phone: phone, quincena_key: k, monto: DINERITO_DEF, updated_at: new Date().toISOString() })),
      { onConflict: 'user_phone,quincena_key', ignoreDuplicates: true });
    if (!error) faltan.forEach(k => { dineritoAll[k] = DINERITO_DEF; });
  } catch (e) { console.error('sembrarDinerito:', e.message); }
  finally { _sembrandoDin.delete(phone); }
}

app.put('/api/nidito/dinerito', async (req, res) => {
  try {
    const { user_phone, monto, quincena, desde_aqui } = req.body;
    if (!user_phone) return res.status(400).json({ success: false, error: 'Falta user_phone' });
    const qKey = quincena || getQuincenaActual().key;
    if (desde_aqui) {   // esta quincena y las siguientes
      const m = Math.max(0, parseFloat(monto) || 0), now = new Date().toISOString();
      const { error } = await sb.from('nidito_dinerito').upsert(
        _qKeysDesde(qKey, DINERITO_HORIZ).map(k => ({ user_phone, quincena_key: k, monto: m, updated_at: now })),
        { onConflict: 'user_phone,quincena_key' });
      if (error) return res.status(400).json({ success: false, error: error.message });
      return res.json({ success: true, desde_aqui: true, keys: DINERITO_HORIZ });
    }
    const { data, error } = await sb.from('nidito_dinerito')
      .upsert({ user_phone, quincena_key: qKey, monto: monto || 0, updated_at: new Date().toISOString() },
               { onConflict: 'user_phone,quincena_key' })
      .select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    await writeAuditLog(user_phone, 'nidito_dinerito', 'upsert', data.id, null, data, 'web');
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── NIDITO (espacio compartido — tabla legacy) ────────────────────────────────
app.get('/api/nidito', async (_req, res) => {
  try {
    const { data, error } = await sb.from('nidito').select('*').order('completado').order('prioridad', { ascending: false });
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/nidito', async (req, res) => {
  try {
    const { created_by, ...d } = req.body;
    const { data, error } = await sb.from('nidito').insert({ ...d, created_by: created_by || '' }).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.put('/api/nidito/:id', async (req, res) => {
  try {
    const { data, error } = await sb.from('nidito').update({ ...req.body, updated_at: new Date().toISOString() }).eq('id', req.params.id).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/nidito/:id', async (req, res) => {
  try {
    const { error } = await sb.from('nidito').update({ deleted_at: new Date().toISOString() }).eq('id', req.params.id);
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── METAS (objetivos de ahorro) ───────────────────────────────────────────────
app.post('/api/metas', async (req, res) => {
  try {
    const { user_phone, ...d } = req.body;
    const { data, error } = await sb.from('metas').insert({ ...d, user_phone }).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.put('/api/metas/:id', async (req, res) => {
  try {
    const { user_phone, abono } = req.body || {};
    const ac = await _metaAcceso(req.params.id, user_phone);
    if (ac.err) return res.status(ac.err).json({ success: false, error: ac.err === 404 ? 'La meta ya no existe' : 'No tienes acceso a esta meta' });
    const d = { updated_at: new Date().toISOString() };
    ['nombre', 'tipo', 'meta', 'actual', 'fecha_objetivo', 'tipo_meta'].forEach(k => { if (req.body[k] !== undefined) d[k] = req.body[k]; });
    if (abono !== undefined) d.actual = Math.max(0, Math.round(((Number(ac.m.actual) || 0) + (Number(abono) || 0)) * 100) / 100);
    const { data, error } = await sb.from('metas').update(d).eq('id', req.params.id).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Programar abonos de una meta: un gasto «Abono <meta>» en Presupuesto por cada quincena (o semana) indicada, con
// «meta #<id>» en las notas. Reemplaza los abonos de esa meta desde `desde`, salvo los de `conservar` (ya pagados).
// body: { user_phone, desde: qKey, abonos: [{ qKey, monto }], conservar: [qKey] }  ·  abonos: [] = quitar los programados
app.post('/api/metas/:id/abonos', async (req, res) => {
  try {
    if (_esGhost(req)) return res.status(403).json({ success: false, error: 'Modo fantasma: solo lectura' });
    const { user_phone, desde } = req.body || {};
    const ac = await _metaAcceso(req.params.id, user_phone);
    if (ac.err) return res.status(ac.err).json({ success: false, error: ac.err === 404 ? 'La meta ya no existe' : 'No tienes acceso a esta meta' });
    const m = ac.m, pref = `mt-${m.id}-`, qOk = k => /^\d{4}-(\d{2}-[AB]|W\d{2})$/.test(String(k || ''));
    if (!qOk(desde)) return res.status(400).json({ success: false, error: 'Falta la quincena de inicio' });
    const conservar = new Set((Array.isArray(req.body.conservar) ? req.body.conservar : []).filter(qOk));
    const abonos = (Array.isArray(req.body.abonos) ? req.body.abonos : []).filter(a => qOk(a.qKey) && Number(a.monto) > 0 && !conservar.has(a.qKey)).slice(0, 60);
    const { data: u } = await sb.from('usuarios').select('external_refs, role').eq('telefono', user_phone).maybeSingle();
    if (!u) return res.status(404).json({ success: false, error: 'Usuario no encontrado' });
    const refs = { ...(u.external_refs || {}), budget_q: { ...((u.external_refs || {}).budget_q || {}) } };
    // 1) Quitar los abonos de esta meta desde esa quincena (los pagados se quedan)
    for (const k of Object.keys(refs.budget_q)) {
      if (k < desde || k.length !== desde.length || conservar.has(k)) continue;
      const q = refs.budget_q[k];
      if (!q || !Array.isArray(q.gastos) || !q.gastos.some(g => String(g._id || '').startsWith(pref))) continue;
      refs.budget_q[k] = { ...q, gastos: q.gastos.filter(g => !String(g._id || '').startsWith(pref)) };
    }
    // 2) Poner los nuevos. Una quincena sin Presupuesto propio nace con sus ingresos: semana (USER_B) → los de la plantilla;
    //    quincena → vacíos, y sembrarIngresosPred los llena al entrar a las próximas 12 (igual que la Wishlist).
    const compra = m.tipo === 'compra';
    for (const a of abonos) {
      const q = refs.budget_q[a.qKey] || { gastos: [], ingresos: /W/.test(a.qKey) ? (refs.ingresos_esperados || []).map(x => ({ ...x })) : [] };
      const gastos = (Array.isArray(q.gastos) ? q.gastos : []).filter(g => g._id !== pref + a.qKey);
      gastos.push({ _id: pref + a.qKey, descripcion: `Abono ${m.nombre}`.slice(0, 80), monto: Math.round(Number(a.monto) * 100) / 100,
        categoria: 'Personales', forma_pago: '', comentarios: `${compra ? 'Abono' : 'Ahorro'} · meta #${m.id}`, meta_id: m.id });
      refs.budget_q[a.qKey] = { ...q, gastos };
    }
    const { error } = await sb.from('usuarios').update({ external_refs: refs }).eq('telefono', user_phone);
    if (error) return res.status(400).json({ success: false, error: error.message });
    _dashVer++;
    res.json({ success: true, programados: abonos.length });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/metas/:id', async (req, res) => {
  try {
    const { user_phone } = req.body;
    const { data, error } = await sb.from('metas').delete().eq('id', req.params.id).eq('user_phone', user_phone).select('id');
    if (error) return res.status(400).json({ success: false, error: error.message });
    if (!(data || []).length) return res.status(403).json({ success: false, error: 'Solo quien creó la meta puede eliminarla' });
    // Sus abonos programados que faltan (de la quincena en curso en adelante) salen del Presupuesto
    try {
      const { data: u } = await sb.from('usuarios').select('external_refs').eq('telefono', user_phone).maybeSingle();
      const bq = { ...((u?.external_refs || {}).budget_q || {}) }, pref = `mt-${req.params.id}-`, hoyK = await claveUnidad(user_phone, hoy());
      let cambio = false;
      for (const k of Object.keys(bq)) {
        if (k < hoyK || k.length !== hoyK.length || !(bq[k]?.gastos || []).some(g => String(g._id || '').startsWith(pref))) continue;
        bq[k] = { ...bq[k], gastos: bq[k].gastos.filter(g => !String(g._id || '').startsWith(pref)) }; cambio = true;
      }
      if (cambio) await sb.from('usuarios').update({ external_refs: { ...u.external_refs, budget_q: bq } }).eq('telefono', user_phone);
    } catch (e) { console.error('[metas] limpiar abonos:', e.message); }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── TDC CRUD ──────────────────────────────────────────────────────────────────
app.post('/api/tdc', async (req, res) => {
  try {
    const { user_phone, ...d } = req.body;
    if (!user_phone) return res.status(400).json({ success: false, error: 'Falta user_phone' });
    const { data, error } = await sb.from('tdc').insert({ user_phone, ...d }).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.put('/api/tdc/:id', async (req, res) => {
  try {
    const { user_phone, ...d } = req.body;
    const { data, error } = await sb.from('tdc').update(d).eq('id', req.params.id).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.put('/api/patrones/:id', async (req, res) => {
  try {
    const { user_phone, ...d } = req.body;
    const { data, error } = await sb.from('patrones_ia').update(d).eq('id', req.params.id).eq('user_phone', user_phone).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/tdc/:id', async (req, res) => {
  try {
    const { error } = await sb.from('tdc').delete().eq('id', req.params.id);
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── REBALANCEO ───────────────────────────────────────────────────────────────
// Pure function — no I/O. presupuesto: [{categoria,limite}], gastos: [{categoria,monto}]
function calcRebalanceo(presupuesto, gastos, diasMes, diaActual) {
  if (!diasMes || !diaActual || !presupuesto.length) return [];
  const rows = presupuesto
    .filter(p => p.limite > 0)
    .map(p => {
      const gastado = gastos.filter(m => m.categoria === p.categoria).reduce((a, m) => a + (m.monto || 0), 0);
      const ritmo = diaActual > 0 ? gastado / diaActual : 0;
      const proyectado = Math.round(ritmo * diasMes);
      const margen = p.limite - proyectado;   // positive = surplus at month end
      return { categoria: p.categoria, limite: p.limite, gastado, proyectado, margen };
    });

  const necesitadas = rows.filter(r => r.proyectado > r.limite)
    .sort((a, b) => (a.limite - a.proyectado) - (b.limite - b.proyectado));
  const sobrantes = rows.filter(r => r.margen > 100)
    .sort((a, b) => b.margen - a.margen);

  const sugerencias = [];
  const comprometido = {};

  for (const nec of necesitadas.slice(0, 2)) {
    const sobrante = sobrantes.find(s =>
      s.categoria !== nec.categoria &&
      s.margen - 100 - (comprometido[s.categoria] || 0) >= 50
    );
    if (!sobrante) continue;
    const disponible = sobrante.margen - 100 - (comprometido[sobrante.categoria] || 0);
    const deficit = nec.proyectado - nec.limite;
    const monto = Math.min(disponible, deficit);
    if (monto < 50) continue;
    const montoR = Math.round(monto / 50) * 50;
    comprometido[sobrante.categoria] = (comprometido[sobrante.categoria] || 0) + montoR;
    sugerencias.push({ de: sobrante.categoria, hacia: nec.categoria, monto: montoR,
      deMargen: Math.round(sobrante.margen), haciaDeficit: Math.round(deficit) });
  }
  return sugerencias;
}

app.get('/api/rebalanceo/:phone', async (req, res) => {
  try {
    const phone = decodeURIComponent(req.params.phone);
    const mesStr = mes();
    const now = new Date();
    const diaActual = now.getDate();
    const diasMes = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const [{ data: presp }, { data: gastos }] = await Promise.all([
      sb.from('presupuesto').select('*').eq('user_phone', phone).eq('mes', mesStr),
      sb.from('movimientos').select('categoria,monto').eq('user_phone', phone)
        .eq('tipo', 'GASTO').gte('fecha', mesStr + '-01').is('deleted_at', null),
    ]);
    const sugerencias = calcRebalanceo(presp || [], gastos || [], diasMes, diaActual);
    res.json({ success: true, data: { sugerencias, diasMes, diaActual, mes: mesStr } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/rebalanceo/apply', async (req, res) => {
  try {
    const { user_phone, de, hacia, monto, mes: mesReq } = req.body;
    if (!user_phone || !de || !hacia || !monto) return res.status(400).json({ success: false, error: 'Faltan campos' });
    const mesStr = mesReq || mes();
    const { data: rows } = await sb.from('presupuesto').select('*').eq('user_phone', user_phone).eq('mes', mesStr).in('categoria', [de, hacia]);
    const rowDe    = rows?.find(r => r.categoria === de)    || { limite: 0 };
    const rowHacia = rows?.find(r => r.categoria === hacia) || { limite: 0 };
    const nuevoLimiteDe    = Math.max(0, rowDe.limite - monto);
    const nuevoLimiteHacia = rowHacia.limite + monto;
    const [r1, r2] = await Promise.all([
      sb.from('presupuesto').upsert({ user_phone, categoria: de, limite: nuevoLimiteDe, mes: mesStr }, { onConflict: 'user_phone,categoria,mes' }).select().single(),
      sb.from('presupuesto').upsert({ user_phone, categoria: hacia, limite: nuevoLimiteHacia, mes: mesStr }, { onConflict: 'user_phone,categoria,mes' }).select().single(),
    ]);
    if (r1.error) return res.status(400).json({ success: false, error: r1.error.message });
    if (r2.error) return res.status(400).json({ success: false, error: r2.error.message });
    await Promise.all([
      writeAuditLog(user_phone, 'presupuesto', 'editar', r1.data?.id, rowDe,    r1.data, 'pwa'),
      writeAuditLog(user_phone, 'presupuesto', 'editar', r2.data?.id, rowHacia, r2.data, 'pwa'),
    ]);
    res.json({ success: true, data: { de: r1.data, hacia: r2.data } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── PRESUPUESTO CRUD ──────────────────────────────────────────────────────────
app.put('/api/presupuesto', async (req, res) => {
  try {
    const { user_phone, categoria, limite, mes } = req.body;
    if (!user_phone || !categoria || !mes) return res.status(400).json({ success: false, error: 'Faltan campos' });
    const { data, error } = await sb.from('presupuesto')
      .upsert({ user_phone, categoria, limite: parseFloat(limite) || 0, mes }, { onConflict: 'user_phone,categoria,mes' })
      .select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── COSTOS IA ─────────────────────────────────────────────────────────────────
app.get('/api/costos/:mes', async (req, res) => {
  try {
    const mesStr = req.params.mes;                          // YYYY-MM
    const phone  = req.query.phone ? decodeURIComponent(req.query.phone) : null;
    if (!phone) return res.status(400).json({ success: false, error: 'Falta phone' });

    const { data: usr, error: usrErr } = await sb.from('usuarios').select('role').eq('telefono', phone).maybeSingle();
    if (usrErr || !usr) return res.status(404).json({ success: false, error: 'usuario no encontrado' });
    if (usr.role !== 'ADMIN_A') return res.status(403).json({ success: false, error: 'Solo ADMIN_A' });

    const [y, m] = mesStr.split('-').map(Number);
    const nextMes = new Date(y, m, 1).toISOString().slice(0, 7);   // month is 1-indexed here

    let rows = [];
    try {
      const { data: logRows, error: logErr } = await sb.from('usage_log')
        .select('modelo, input_tokens, output_tokens, cache_read_tokens, etapa')
        .gte('created_at', mesStr + '-01T00:00:00')
        .lt('created_at',  nextMes  + '-01T00:00:00');
      if (logErr) throw logErr;
      rows = logRows || [];
    } catch (_e) {
      return res.json({ success: true, data: { totalUSD: 0, breakdown: [], totalCalls: 0, mes: mesStr } });
    }

    const agg = {};
    for (const r of (rows || [])) {
      if (!agg[r.modelo]) agg[r.modelo] = { input: 0, output: 0, cacheRead: 0, calls: 0 };
      agg[r.modelo].input    += r.input_tokens      || 0;
      agg[r.modelo].output   += r.output_tokens     || 0;
      agg[r.modelo].cacheRead += r.cache_read_tokens || 0;
      agg[r.modelo].calls    += 1;
    }

    let totalUSD = 0;
    const breakdown = Object.entries(agg).map(([modelo, t]) => {
      const p = PRECIOS_IA[modelo] || { input: 0, output: 0, cacheRead: 0 };
      const costUSD = (t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead) / 1e6;
      totalUSD += costUSD;
      return { modelo, ...t, costUSD: +costUSD.toFixed(5) };
    }).sort((a, b) => b.costUSD - a.costUSD);

    res.json({ success: true, data: { mes: mesStr, totalUSD: +totalUSD.toFixed(5), breakdown, totalCalls: rows?.length || 0 } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── DESPENSA CRUD ─────────────────────────────────────────────────────────────
app.get('/api/despensa/:phone', async (req, res) => {
  try {
    const phone = decodeURIComponent(req.params.phone);
    const { data, error } = await sb.from('despensa').select('*').eq('user_phone', phone).order('comprado').order('prioridad', { ascending: false }).order('created_at', { ascending: false });
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data: data || [] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// La tarjeta «Despensa» de Presupuesto vive en UNA quincena (semana para USER_B): la que estaba en curso la última vez
// que se palomeó o agregó un artículo para comprar (refs.despensa_q). Las siguientes ya no la muestran hasta que se
// vuelva a palomear algo; antes la lista (que es una sola) aparecía repetida en todas las quincenas futuras.
async function marcarDespensaQ(phone) {
  try {
    const q = await claveUnidad(phone, hoy());
    const { data: u } = await sb.from('usuarios').select('external_refs').eq('telefono', phone).maybeSingle();
    if (!u) return null;
    const refs = u.external_refs || {};
    if (refs.despensa_q !== q) await sb.from('usuarios').update({ external_refs: { ...refs, despensa_q: q } }).eq('telefono', phone);
    return q;
  } catch { return null; }
}

app.post('/api/despensa', async (req, res) => {
  try {
    const { user_phone, nombre, nombre_oficial, cantidad, precio_est, prioridad } = req.body;
    if (!user_phone || !nombre) return res.status(400).json({ success: false, error: 'Faltan campos' });
    const { data, error } = await sb.from('despensa').insert({ user_phone, nombre, nombre_oficial: nombre_oficial || null, cantidad: cantidad || '', precio_est: parseFloat(precio_est) || 0, prioridad: parseInt(prioridad) || 0, comprado: false, compra_quincena: true }).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data, despensa_q: await marcarDespensaQ(user_phone) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.put('/api/despensa/:id', async (req, res) => {
  try {
    const { user_phone, ...d } = req.body;
    const { data, error } = await sb.from('despensa').update({ ...d, updated_at: new Date().toISOString() }).eq('id', req.params.id).eq('user_phone', user_phone).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data, despensa_q: d.compra_quincena === true ? await marcarDespensaQ(user_phone) : undefined });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/despensa/:id', async (req, res) => {
  try {
    const { user_phone } = req.body;
    const { error } = await sb.from('despensa').delete().eq('id', req.params.id).eq('user_phone', user_phone);
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/despensa/buscar-precios', async (req, res) => {
  const { phone, ids = [] } = req.body;
  if (!phone) return res.status(400).json({ success: false, error: 'Missing phone' });
  if (!ids.length) return res.json({ success: true, data: [] });
  try {
    // Only fetch items belonging to this user and in the requested IDs list
    const { data: allItems } = await sb.from('despensa')
      .select('id, nombre')
      .eq('user_phone', phone)
      .in('id', ids);
    const items = (allItems || []).slice(0, 8);
    if (!items.length) return res.json({ success: true, data: [] });

    const mkModel = () => genAI.getGenerativeModel({
      model: 'gemini-2.5-flash',
      tools: [{ googleSearch: {} }],
      generationConfig: { thinkingConfig: { thinkingBudget: 0 } },
    });

    // Use sequential 1-based indices — simpler for the model, avoids UUID confusion
    const itemList = items.map((it, i) => `${i + 1}. ${it.nombre}`).join('\n');

    // Two focused calls in parallel — one per store — so Google Search doesn't ignore Amazon
    const promptW = `Busca en Google el precio actual en Walmart México (walmart.com.mx) para cada artículo de la lista.

REGLAS ESTRICTAS:
- Busca SOLO en walmart.com.mx
- URL DEBE contener /ip/ (página directa del producto en Walmart). NUNCA /search ni ?s= ni /browse
- Precio en MXN, número sin símbolo $ ni comas de miles
- Si no encuentras precio o URL válida en Walmart, usa null para ese campo

Artículos (usa el número como "idx" en tu respuesta):
${itemList}

Responde ÚNICAMENTE con JSON array, sin texto ni bloques de código:
[{"idx":1,"precio":99.90,"url":"https://www.walmart.com.mx/ip/leche-lala-entera/00750105647820"},{"idx":2,"precio":null,"url":null}]`;

    const promptA = `Busca en Google el precio actual en Amazon México (amazon.com.mx) para cada artículo de la lista.

REGLAS ESTRICTAS:
- Busca SOLO en amazon.com.mx
- URL DEBE contener /dp/ (página directa del producto en Amazon). NUNCA /s? ni /s/ ni /search
- Precio en MXN, número sin símbolo $ ni comas de miles
- Si no encuentras precio o URL válida en Amazon, usa null para ese campo

Artículos (usa el número como "idx" en tu respuesta):
${itemList}

Responde ÚNICAMENTE con JSON array, sin texto ni bloques de código:
[{"idx":1,"precio":109.00,"url":"https://www.amazon.com.mx/Lala-Leche-Entera/dp/B01ABC1234"},{"idx":2,"precio":null,"url":null}]`;

    const [wRes, aRes] = await Promise.all([
      mkModel().generateContent(promptW),
      mkModel().generateContent(promptA),
    ]);

    const parseArr = text => {
      const m = text.match(/\[[\s\S]*\]/);
      if (!m) return [];
      try { return JSON.parse(m[0]); } catch { return []; }
    };

    const cleanUrl = (url, pattern) => {
      if (!url || typeof url !== 'string') return null;
      if (/[?&](s|k|q|query|keywords)=/i.test(url)) return null;
      if (/\/(search|buscar|results|browse|listing)(\/|$|\?)/i.test(url)) return null;
      if (!url.includes(pattern)) return null;
      return url;
    };

    const wData = parseArr(wRes.response.text());
    const aData = parseArr(aRes.response.text());

    // Index by sequential idx (1-based) to avoid UUID confusion
    const wByIdx = Object.fromEntries(wData.map(p => [p.idx ?? p.id, p]));
    const aByIdx = Object.fromEntries(aData.map(p => [p.idx ?? p.id, p]));

    const now = new Date().toISOString();
    const updates = await Promise.all(items.map(async (it, i) => {
      const w = wByIdx[i + 1];
      const a = aByIdx[i + 1];
      const { data } = await sb.from('despensa')
        .update({
          precio_walmart:  w?.precio  ?? null,
          url_walmart:     cleanUrl(w?.url, '/ip/'),
          precio_amazon:   a?.precio  ?? null,
          url_amazon:      cleanUrl(a?.url, '/dp/'),
          ultima_consulta: now
        })
        .eq('id', it.id).eq('user_phone', phone).select().single();
      return data;
    }));

    res.json({ success: true, data: updates.filter(Boolean) });
  } catch (e) {
    console.error('buscar-precios error:', e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/send-whatsapp-invite', async (req, res) => {
  try {
    const { phone } = req.body;
    if (!phone) return res.status(400).json({ success: false, error: 'Phone required' });
    const msg = `Hola 👋 Desde *Us* 💑\n\nPara conectarte al asistente y gestionar tus finanzas, responde a este mensaje o envía:\n\n*join everywhere-shot*\n\nLuego puedes hablar naturalmente: "gasté 250 en comida", "recibí $8000 de sueldo", "agrega a wishlist un sillón", etc.`;
    await twl.messages.create({ from: WA_FROM, to: phone, body: msg });
    res.json({ success: true, message: 'Invitación enviada a WhatsApp' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── NEGOCIOS Y PROYECTOS ─────────────────────────────────────────────────
// Rutas específicas van ANTES que las paramétricas para evitar conflictos Express

// ── neg_proyectos sub-recursos (deben preceder a /proyecto/:id) ──────────

app.get('/api/negocios/proyecto/:id/grafica', async (req, res) => {
  try {
    const { id } = req.params;
    const { fuente = 'flujo', rango } = req.query;
    let txQuery = sb.from('neg_transacciones')
      .select('tipo, monto, categoria, quincena_key, fecha').eq('proyecto_id', id).order('fecha');
    if (rango) {
      const nQ = Math.min(Math.max(parseInt(rango) || 6, 1), 24);
      const keys = new Set();
      const base = new Date();
      for (let i = nQ - 1; i >= 0; i--) {
        const d = new Date(base); d.setDate(d.getDate() - i * 14);
        keys.add(getQuincena(d).key);
      }
      txQuery = txQuery.in('quincena_key', [...keys]);
    }
    const { data: tx, error: txErr } = await txQuery;
    if (txErr) throw txErr;

    if (fuente === 'flujo') {
      const map = {};
      for (const t of (tx || [])) {
        const k = t.quincena_key || 'SIN_QUINCENA';
        map[k] ??= { ingresos: 0, gastos: 0 };
        if (t.tipo === 'INGRESO') map[k].ingresos += Number(t.monto);
        if (t.tipo === 'GASTO')   map[k].gastos   += Number(t.monto);
      }
      const labels = Object.keys(map).sort();
      return res.json({ labels, datasets: [
        { label: 'Ingresos', data: labels.map(k => map[k].ingresos) },
        { label: 'Gastos',   data: labels.map(k => map[k].gastos)   },
      ]});
    }

    if (fuente === 'categorias') {
      const catMap = {};
      for (const t of (tx || []).filter(t => t.tipo === 'GASTO' && t.categoria))
        catMap[t.categoria] = (catMap[t.categoria] || 0) + Number(t.monto);
      const sorted = Object.entries(catMap).sort((a, b) => b[1] - a[1]);
      return res.json({
        labels: sorted.map(([cat]) => cat),
        datasets: [{ label: 'Gastos por categoría', data: sorted.map(([, m]) => m) }],
      });
    }

    if (fuente === 'cartera') {
      const [{ data: deus }, { data: acrs }] = await Promise.all([
        sb.from('neg_deudores').select('monto_original, monto_pagado').eq('proyecto_id', id).neq('estado', 'PAGADO'),
        sb.from('neg_acreedores').select('monto_original, monto_pagado').eq('proyecto_id', id).neq('estado', 'PAGADO'),
      ]);
      const saldo = (arr) => (arr || []).reduce((a, r) => a + Number(r.monto_original) - Number(r.monto_pagado), 0);
      return res.json({
        labels: ['Por cobrar', 'Por pagar'],
        datasets: [{ label: 'Cartera', data: [saldo(deus), saldo(acrs)] }],
      });
    }

    return res.status(400).json({ error: `fuente desconocida: ${fuente}. Usa flujo|categorias|cartera` });
  } catch (err) {
    console.error('Error en gráfica de negocio', err);
    return res.status(500).json({ error: 'No se pudo generar la gráfica' });
  }
});

app.get('/api/negocios/proyecto/:id/resumen', async (req, res) => {
  try {
    const { id } = req.params;
    const { desde, hasta, quincena } = req.query;
    let txQuery = sb.from('neg_transacciones').select('*').eq('proyecto_id', id);
    if (quincena) txQuery = txQuery.eq('quincena_key', quincena);
    if (desde)    txQuery = txQuery.gte('fecha', desde);
    if (hasta)    txQuery = txQuery.lte('fecha', hasta);
    const { data: tx, error: txErr } = await txQuery;
    if (txErr) throw txErr;
    const sum = (arr) => arr.reduce((a, t) => a + Number(t.monto), 0);
    const ingresos    = sum(tx.filter(t => t.tipo === 'INGRESO'));
    const gastos      = sum(tx.filter(t => t.tipo === 'GASTO'));
    const inversiones = sum(tx.filter(t => t.tipo === 'INVERSION'));
    const utilidadBruta = ingresos - gastos;
    const utilidadNeta  = utilidadBruta - inversiones;
    const margenPct     = ingresos > 0 ? utilidadBruta / ingresos : 0;
    const flujoPorQuincena = {};
    for (const t of tx) {
      const k = t.quincena_key || 'SIN_QUINCENA';
      flujoPorQuincena[k] ??= { ingresos: 0, gastos: 0, inversiones: 0 };
      flujoPorQuincena[k][t.tipo === 'INGRESO' ? 'ingresos' : t.tipo === 'GASTO' ? 'gastos' : 'inversiones'] += Number(t.monto);
    }
    const [{ data: deudores }, { data: acreedores }] = await Promise.all([
      sb.from('neg_deudores').select('monto_original, monto_pagado, fecha_vencimiento, estado').eq('proyecto_id', id).neq('estado', 'PAGADO'),
      sb.from('neg_acreedores').select('monto_original, monto_pagado').eq('proyecto_id', id).neq('estado', 'PAGADO'),
    ]);
    const saldoPend  = (r) => Number(r.monto_original) - Number(r.monto_pagado);
    const porCobrar  = (deudores  || []).reduce((a, d) => a + saldoPend(d), 0);
    const porPagar   = (acreedores|| []).reduce((a, a2) => a + saldoPend(a2), 0);
    const hoyD = new Date();
    const diasVenc = (f) => f ? Math.floor((hoyD - new Date(f + 'T12:00:00')) / 86400000) : -1;
    const aging = { vigente: 0, v1_30: 0, v31_60: 0, v60_mas: 0 };
    for (const d of (deudores || [])) {
      const dias = diasVenc(d.fecha_vencimiento), saldo = saldoPend(d);
      if (dias <= 0)       aging.vigente  += saldo;
      else if (dias <= 30) aging.v1_30    += saldo;
      else if (dias <= 60) aging.v31_60   += saldo;
      else                 aging.v60_mas  += saldo;
    }
    return res.json({
      financiero: { ingresos, gastos, inversiones, utilidad_bruta: utilidadBruta, utilidad_neta: utilidadNeta, margen_pct: Number(margenPct.toFixed(4)) },
      flujo_por_quincena: flujoPorQuincena,
      cartera: { por_cobrar_total: porCobrar, por_pagar_total: porPagar, posicion_neta: porCobrar - porPagar, aging_deudores: aging },
    });
  } catch (err) {
    console.error('Error en resumen de negocio', err);
    return res.status(500).json({ error: 'No se pudo calcular el resumen' });
  }
});

app.get('/api/negocios/proyecto/:id/transacciones', async (req, res) => {
  try {
    const { quincena, tipo } = req.query;
    let q = sb.from('neg_transacciones').select('*').eq('proyecto_id', req.params.id).order('fecha', { ascending: false });
    if (quincena) q = q.eq('quincena_key', quincena);
    if (tipo)     q = q.eq('tipo', tipo);
    const { data, error } = await q;
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data: data || [] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/negocios/proyecto/:id/transacciones', async (req, res) => {
  try {
    const { fecha, user_phone: _up, ...rest } = req.body;
    if (!fecha) return res.status(400).json({ success: false, error: 'Falta fecha' });
    const quincena_key = getQuincena(fecha).key;
    const { data, error } = await sb.from('neg_transacciones')
      .insert({ ...rest, proyecto_id: req.params.id, fecha, quincena_key })
      .select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/negocios/proyecto/:id/deudores', async (req, res) => {
  try {
    const { data, error } = await sb.from('neg_deudores').select('*').eq('proyecto_id', req.params.id).order('fecha_vencimiento');
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data: data || [] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/negocios/proyecto/:id/deudores', async (req, res) => {
  try {
    const { data, error } = await sb.from('neg_deudores').insert({ ...req.body, proyecto_id: req.params.id }).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/negocios/proyecto/:id/acreedores', async (req, res) => {
  try {
    const { data, error } = await sb.from('neg_acreedores').select('*').eq('proyecto_id', req.params.id).order('fecha_vencimiento');
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data: data || [] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/negocios/proyecto/:id/acreedores', async (req, res) => {
  try {
    const { data, error } = await sb.from('neg_acreedores').insert({ ...req.body, proyecto_id: req.params.id }).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/negocios/proyecto/:id/inversiones', async (req, res) => {
  try {
    const { data, error } = await sb.from('neg_inversiones').select('*').eq('proyecto_id', req.params.id).order('prioridad').order('fecha_objetivo');
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data: data || [] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/negocios/proyecto/:id/inversiones', async (req, res) => {
  try {
    const { data, error } = await sb.from('neg_inversiones').insert({ ...req.body, proyecto_id: req.params.id }).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/negocios/proyecto/:id/bloques', async (req, res) => {
  try {
    const { data, error } = await sb.from('neg_bloques').select('*').eq('proyecto_id', req.params.id).order('orden');
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data: data || [] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/negocios/proyecto/:id/bloques', async (req, res) => {
  try {
    const { tipo, contenido } = req.body;
    if (!tipo) return res.status(400).json({ success: false, error: 'Falta tipo de bloque' });
    const shapeErr = validarBloqueContenido(tipo, contenido || {});
    if (shapeErr) return res.status(400).json({ success: false, error: shapeErr });
    const { data, error } = await sb.from('neg_bloques').insert({ ...req.body, proyecto_id: req.params.id }).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── neg_proyectos item ────────────────────────────────────────────────────

app.get('/api/negocios/proyecto/:id', async (req, res) => {
  try {
    const { data, error } = await sb.from('neg_proyectos').select('*').eq('id', req.params.id).is('deleted_at', null).single();
    if (error) return res.status(404).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.put('/api/negocios/proyecto/:id', async (req, res) => {
  try {
    const { compartido: _c, user_phone: _u, id: _i, ...cambios } = req.body || {};   // "compartido" solo cambia con /api/compartir
    const { data, error } = await sb.from('neg_proyectos')
      .update({ ...cambios, updated_at: new Date().toISOString() })
      .eq('id', req.params.id).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/negocios/proyecto/:id', async (req, res) => {
  try {
    const { data: p0 } = await sb.from('neg_proyectos').select('user_phone, compartido').eq('id', req.params.id).maybeSingle();
    if (p0?.compartido && (req.body || {}).user_phone !== p0.user_phone) return res.status(403).json({ success: false, error: 'Solo quien creó el negocio puede eliminarlo' });
    const { error } = await sb.from('neg_proyectos')
      .update({ deleted_at: new Date().toISOString() }).eq('id', req.params.id);
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── neg_transacciones item ────────────────────────────────────────────────

app.put('/api/negocios/transaccion/:id', async (req, res) => {
  try {
    const { fecha, ...rest } = req.body;
    const upd = { ...rest };
    if (fecha) { upd.fecha = fecha; upd.quincena_key = getQuincena(fecha).key; }
    const { data, error } = await sb.from('neg_transacciones').update(upd).eq('id', req.params.id).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/negocios/transaccion/:id', async (req, res) => {
  try {
    const { error } = await sb.from('neg_transacciones').delete().eq('id', req.params.id);
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── Helpers negocios ──────────────────────────────────────────────────────

function calcEstadoPago(monto_original, monto_pagado) {
  const saldo = Number(monto_original) - Number(monto_pagado);
  if (saldo <= 0)                   return 'PAGADO';
  if (Number(monto_pagado) > 0)     return 'PARCIAL';
  return 'PENDIENTE';
}

function validarBloqueContenido(tipo, contenido) {
  if (!contenido || typeof contenido !== 'object') return 'contenido debe ser un objeto';
  switch (tipo) {
    case 'TABLA':
      if (!Array.isArray(contenido.columns)) return 'TABLA requiere contenido.columns (array)';
      if (!Array.isArray(contenido.rows))    return 'TABLA requiere contenido.rows (array)';
      break;
    case 'LISTA':
      if (!Array.isArray(contenido.items))   return 'LISTA requiere contenido.items (array de {text,done})';
      break;
    case 'NOTA':
      if (typeof contenido.texto !== 'string') return 'NOTA requiere contenido.texto (string)';
      break;
    case 'RECORDATORIO':
      if (typeof contenido.texto !== 'string') return 'RECORDATORIO requiere contenido.texto (string)';
      if (!contenido.fecha)                    return 'RECORDATORIO requiere contenido.fecha (YYYY-MM-DD)';
      break;
    case 'GRAFICA':
      if (!contenido.chartType) return 'GRAFICA requiere contenido.chartType';
      if (!contenido.fuente)    return 'GRAFICA requiere contenido.fuente';
      break;
    default:
      return `tipo desconocido: ${tipo}`;
  }
  return null;
}

// ── neg_deudores item ─────────────────────────────────────────────────────

app.put('/api/negocios/deudor/:id', async (req, res) => {
  try {
    const { data: cur, error: fErr } = await sb.from('neg_deudores').select('monto_original, monto_pagado').eq('id', req.params.id).single();
    if (fErr) return res.status(404).json({ success: false, error: fErr.message });
    const monto_original = req.body.monto_original ?? cur.monto_original;
    const monto_pagado   = req.body.monto_pagado   ?? cur.monto_pagado;
    const estado = req.body.estado ?? calcEstadoPago(monto_original, monto_pagado);
    const { data, error } = await sb.from('neg_deudores').update({ ...req.body, monto_pagado, estado }).eq('id', req.params.id).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/negocios/deudor/:id/pago', async (req, res) => {
  try {
    const { monto } = req.body;
    if (!monto || Number(monto) <= 0) return res.status(400).json({ success: false, error: 'monto debe ser positivo' });
    const { data: cur, error: fErr } = await sb.from('neg_deudores').select('monto_original, monto_pagado').eq('id', req.params.id).single();
    if (fErr) return res.status(404).json({ success: false, error: fErr.message });
    const nuevo_pagado = Math.min(Number(cur.monto_pagado) + Number(monto), Number(cur.monto_original));
    const estado = calcEstadoPago(cur.monto_original, nuevo_pagado);
    const { data, error } = await sb.from('neg_deudores').update({ monto_pagado: nuevo_pagado, estado }).eq('id', req.params.id).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data, saldo_restante: Number(cur.monto_original) - nuevo_pagado });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/negocios/deudor/:id', async (req, res) => {
  try {
    const { error } = await sb.from('neg_deudores').delete().eq('id', req.params.id);
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── neg_acreedores item ───────────────────────────────────────────────────

app.put('/api/negocios/acreedor/:id', async (req, res) => {
  try {
    const { data: cur, error: fErr } = await sb.from('neg_acreedores').select('monto_original, monto_pagado').eq('id', req.params.id).single();
    if (fErr) return res.status(404).json({ success: false, error: fErr.message });
    const monto_original = req.body.monto_original ?? cur.monto_original;
    const monto_pagado   = req.body.monto_pagado   ?? cur.monto_pagado;
    const estado = req.body.estado ?? calcEstadoPago(monto_original, monto_pagado);
    const { data, error } = await sb.from('neg_acreedores').update({ ...req.body, monto_pagado, estado }).eq('id', req.params.id).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/negocios/acreedor/:id/pago', async (req, res) => {
  try {
    const { monto } = req.body;
    if (!monto || Number(monto) <= 0) return res.status(400).json({ success: false, error: 'monto debe ser positivo' });
    const { data: cur, error: fErr } = await sb.from('neg_acreedores').select('monto_original, monto_pagado').eq('id', req.params.id).single();
    if (fErr) return res.status(404).json({ success: false, error: fErr.message });
    const nuevo_pagado = Math.min(Number(cur.monto_pagado) + Number(monto), Number(cur.monto_original));
    const estado = calcEstadoPago(cur.monto_original, nuevo_pagado);
    const { data, error } = await sb.from('neg_acreedores').update({ monto_pagado: nuevo_pagado, estado }).eq('id', req.params.id).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data, saldo_restante: Number(cur.monto_original) - nuevo_pagado });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/negocios/acreedor/:id', async (req, res) => {
  try {
    const { error } = await sb.from('neg_acreedores').delete().eq('id', req.params.id);
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── neg_inversiones item ──────────────────────────────────────────────────

app.put('/api/negocios/inversion/:id', async (req, res) => {
  try {
    const { data, error } = await sb.from('neg_inversiones').update(req.body).eq('id', req.params.id).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/negocios/inversion/:id', async (req, res) => {
  try {
    const { error } = await sb.from('neg_inversiones').delete().eq('id', req.params.id);
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── neg_bloques item ──────────────────────────────────────────────────────

app.put('/api/negocios/bloque/:id', async (req, res) => {
  try {
    if (req.body.contenido !== undefined) {
      const tipoToValidate = req.body.tipo || (await sb.from('neg_bloques').select('tipo').eq('id', req.params.id).single()).data?.tipo;
      if (tipoToValidate) {
        const shapeErr = validarBloqueContenido(tipoToValidate, req.body.contenido);
        if (shapeErr) return res.status(400).json({ success: false, error: shapeErr });
      }
    }
    const { data, error } = await sb.from('neg_bloques')
      .update({ ...req.body, updated_at: new Date().toISOString() }).eq('id', req.params.id).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/negocios/bloque/:id', async (req, res) => {
  try {
    const { error } = await sb.from('neg_bloques').delete().eq('id', req.params.id);
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── neg_proyectos colección (/:phone al final para no tragarse literales) ─

app.post('/api/negocios', async (req, res) => {
  try {
    const { user_phone, ...d } = req.body;
    if (!user_phone) return res.status(400).json({ success: false, error: 'Falta user_phone' });
    const { data, error } = await sb.from('neg_proyectos').insert({ ...d, user_phone }).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/negocios/:phone', async (req, res) => {
  try {
    const phone = decodeURIComponent(req.params.phone);
    const { estado } = req.query;
    let q = sb.from('neg_proyectos').select('*').eq('user_phone', phone).is('deleted_at', null).order('orden');
    if (estado) q = q.eq('estado', estado);
    const { data, error } = await q;
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data: data || [] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── WEBHOOK ────────────────────────────────────────────────────────────────
app.post('/webhook', async (req, res) => {
  res.status(200).send('OK'); // Responder inmediatamente a Twilio

  const { Body, From, MediaUrl0, MediaContentType0, NumMedia } = req.body;
  if (!From) return;

  const hasMedia = parseInt(NumMedia || 0) > 0;

  // FIX 1: Descargar el media buffer AHORA, antes de cualquier otro await,
  // para no depender de que la URL de Twilio siga viva (~4 h de TTL).
  let mediaBuf = null;
  if (hasMedia && MediaUrl0) {
    try {
      const mr = await axios.get(MediaUrl0, {
        auth: { username: process.env.TWILIO_SID, password: process.env.TWILIO_TOKEN },
        responseType: 'arraybuffer',
      });
      mediaBuf = Buffer.from(mr.data);
    } catch (e) {
      console.error('[media-download]', e.message);
    }
  }

  let reply = '';
  let replySaved = false;
  try {
    const usuario = await identificarUsuario(From);
    const lower   = (Body || '').trim().toLowerCase();
    const wishWA  = /wish\s*list|lista\s+de\s+deseos/i.test(Body || '');   // módulo Wishlist 🎁

    if (lower === 'ayuda' || lower === 'help') {
      reply = `🤖 *Hola ${usuario.nombre}, soy tu asistente Us*\n\nTus comandos:\n` +
        `📊 *resumen* — resumen del día y mes\n` +
        `💳 *deudas* — estado de tus TDC\n` +
        `🎯 *metas* — tus objetivos de ahorro\n` +
        `🏠 *nidito* — metas compartidas con tu pareja\n` +
        `📋 *presupuesto* — avance por categoría\n` +
        `📂 *historial* — últimos 10 movimientos\n` +
        `🗑 *borrar ultimo* — eliminar el último registro\n` +
        `🔒 *privacidad* — qué datos guardo y cómo borrarlos\n\n` +
        `También puedes escribirme en lenguaje natural o mandarme foto/PDF de un estado de cuenta 📄`;

    } else if (lower === 'privacidad' || lower === 'privacy') {
      const aiModel = (usuario.ai_preference || '').toUpperCase() === 'CLAUDE' ? 'Anthropic Claude' : 'Google Gemini';
      reply =
        `🔒 *Privacidad — FinanceOS*\n\n` +
        `*Datos guardados:* movimientos, metas, TDC, calendario, presupuesto y perfil — en Supabase (servidores en la nube).\n` +
        `*IA que procesa tus mensajes:* ${aiModel}.\n` +
        `*Sin vinculación bancaria* ni contraseñas: solo datos que tú registras explícitamente.\n` +
        `*${aiModel.split(' ')[0]} no entrena sus modelos* con datos enviados por API por defecto.\n` +
        `*Para borrar todo:* escribe *borrar mis datos* (soft-delete inmediato, purga definitiva en 30 días).`;

    } else if (lower === 'resumen') {
      const ctx = await cargarContexto(From, usuario.role);
      const neto = ctx.ingresosMes - ctx.gastosMes;
      const gastoHoy = ctx.movs.filter(m => m.fecha === hoy() && m.tipo === 'GASTO').reduce((a,m)=>a+m.monto,0);
      const tdcPend  = ctx.tdcs.reduce((a,t)=>a+Math.max(0,(t.a_pagar||0)-(t.pagado||0)),0);
      reply = `📊 *Resumen financiero, ${usuario.nombre}*\n📅 ${hoy()}\n\n` +
        `*HOY*\n💸 ${fmt(gastoHoy)} gastados\n\n` +
        `*ESTE MES (${mesActual()})*\n` +
        `💰 Ingresos: ${fmt(ctx.ingresosMes)}\n` +
        `💸 Gastos: ${fmt(ctx.gastosMes)}\n` +
        `📈 Neto: ${fmt(neto)}\n` +
        (tdcPend > 0 ? `\n💳 TDC pendiente: ${fmt(tdcPend)}` : '');

    } else if (lower === 'deudas') {
      const ctx = await cargarContexto(From, usuario.role);
      if (!ctx.tdcs.length) {
        reply = `💳 ${usuario.nombre}, no tengo deudas TDC registradas para ti.`;
      } else {
        const rows = ctx.tdcs.map(t => {
          const saldo = Math.max(0,(t.a_pagar||0)-(t.pagado||0));
          const pct   = t.a_pagar > 0 ? Math.round((t.pagado||0)/t.a_pagar*100) : 0;
          const bar   = '█'.repeat(Math.round(pct/20)).padEnd(5,'░');
          return `*${t.nombre}* ${t.estado.toUpperCase()}\n  ${bar} ${fmt(saldo)} pendiente · meta: ${t.mes_objetivo}`;
        }).join('\n\n');
        const total = ctx.tdcs.reduce((a,t)=>a+Math.max(0,(t.a_pagar||0)-(t.pagado||0)),0);
        reply = `💳 *Deudas TDC, ${usuario.nombre}*\n\n${rows}\n\n📌 Total: *${fmt(total)}*\n🎯 Meta: deuda cero Feb 2027`;
      }

    } else if (lower === 'metas') {
      const ctx = await cargarContexto(From, usuario.role);
      if (!ctx.metasInd.length) {
        reply = `🎯 Sin metas individuales aún, ${usuario.nombre}. Escríbeme: *"quiero ahorrar X para [nombre]"*`;
      } else {
        const rows = ctx.metasInd.map(m => {
          const pct = m.meta > 0 ? Math.min(100,Math.round((m.actual||0)/m.meta*100)) : 0;
          const bar = '█'.repeat(Math.round(pct/20)).padEnd(5,'░');
          return `*${m.nombre}*\n  ${bar} ${fmt(m.actual)} / ${fmt(m.meta)} (${pct}%)`;
        }).join('\n\n');
        reply = `🎯 *Metas de ${usuario.nombre}*\n\n${rows}`;
      }

    } else if (lower === 'nidito') {
      const ctx = await cargarContexto(From, usuario.role);
      if (!ctx.metasNidito.length) {
        reply = `🏠 Sin metas de Nidito aún. Crea una: *"quiero ahorrar X para [viaje/casa/etc] juntos"*`;
      } else {
        const rows = ctx.metasNidito.map(m => {
          const pct = m.meta > 0 ? Math.min(100,Math.round((m.actual||0)/m.meta*100)) : 0;
          const bar = '█'.repeat(Math.round(pct/20)).padEnd(5,'░');
          return `🏠 *${m.nombre}*\n  ${bar} ${fmt(m.actual)} / ${fmt(m.meta)} (${pct}%)`;
        }).join('\n\n');
        const totalNidito = ctx.metasNidito.reduce((a,m)=>a+(m.actual||0),0);
        reply = `🏠 *Nidito — metas de pareja*\n\n${rows}\n\n💪 Total ahorrado juntos: ${fmt(totalNidito)}`;
      }

    } else if (lower === 'presupuesto') {
      const ctx = await cargarContexto(From, usuario.role);
      if (!ctx.presupuesto.length) {
        reply = `📋 Sin presupuesto configurado, ${usuario.nombre}.\nEjemplo: *"mi presupuesto de ocio es 2000"*`;
      } else {
        const rows = ctx.presupuesto.map(p => {
          const gastado = ctx.movs.filter(m => m.categoria===p.categoria && m.tipo==='GASTO').reduce((a,m)=>a+m.monto,0);
          const pct  = p.limite>0 ? Math.round(gastado/p.limite*100) : 0;
          const bar  = '█'.repeat(Math.round(Math.min(pct,100)/20)).padEnd(5,'░');
          const icon = pct>=100?'🔴':pct>=80?'🟡':'✅';
          return `${icon} *${p.categoria}*\n  ${bar} ${fmt(gastado)} / ${fmt(p.limite)} (${pct}%)`;
        }).join('\n\n');
        reply = `📋 *Presupuesto ${mesActual()}, ${usuario.nombre}*\n\n${rows}`;
      }

    } else if (lower === 'historial') {
      const ctx = await cargarContexto(From, usuario.role);
      if (!ctx.movs.length) {
        reply = `📂 Sin movimientos registrados este mes, ${usuario.nombre}.`;
      } else {
        const rows = ctx.movs.slice(0,10).map(m =>
          `${m.tipo==='GASTO'?'💸':'💰'} ${m.fecha} | ${m.categoria} | ${m.descripcion} | ${fmt(m.monto)}`
        ).join('\n');
        reply = `📂 *Últimos movimientos, ${usuario.nombre}*\n\n${rows}`;
      }

    } else if (lower === 'borrar mis datos' || lower === 'eliminar mis datos') {
      await sb.from('acciones_pendientes').update({ estado: 'cancelled' })
        .eq('user_phone', From).eq('estado', 'pending');
      await sb.from('acciones_pendientes').insert({
        user_phone: From, tipo: 'db_action',
        datos: { accion: 'borrar_datos', paso: 1 },
        estado: 'pending',
        expira_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      });
      reply =
        `⚠️ *¿Borrar todos tus datos?*\n\n` +
        `Se eliminarán: movimientos, metas, TDC, calendario, presupuesto y patrones de ${usuario.nombre}.\n` +
        `Los registros con soft-delete se purgarán definitivamente en 30 días.\n` +
        `Esta acción requiere doble confirmación.\n\n` +
        `*1* Sí, continuar · *3* Cancelar`;

    } else if (wishWA) {
      reply = (await asesorLocal(From, Body || '')) || _asAyuda(false);

    } else if (lower === 'borrar ultimo') {
      const { data: ultimo } = await sb.from('movimientos')
        .select('*').eq('user_phone', From).is('deleted_at', null)
        .order('created_at', { ascending: false }).limit(1).maybeSingle();
      if (ultimo) {
        await sb.from('movimientos').update({ deleted_at: new Date().toISOString() }).eq('id', ultimo.id);
        programarMama(From, ultimo);
        await writeAuditLog(From, 'movimientos', 'eliminar', ultimo.id, ultimo, null, 'whatsapp');
        reply = `🗑 Eliminado: ${ultimo.tipo} | ${ultimo.categoria} | ${ultimo.concepto || ultimo.descripcion || ''} | ${fmt(ultimo.monto)}\nResponde *deshacer* para revertirlo.`;
      } else {
        reply = `No encontré ningún movimiento para eliminar.`;
      }

    } else if (hasMedia && mediaBuf) {
      const mime = MediaContentType0 || 'application/octet-stream';

      if (mime.startsWith('audio/')) {
        // ── Nota de voz → transcribir → flujo idéntico al texto ──────────────
        const transcribed = await transcribeAudio(mediaBuf, mime, From);
        if (!transcribed) {
          reply = '⚠️ No pude transcribir el audio. Intenta de nuevo.';
        } else {
          const voiceText = `[🎤 Nota de voz] ${transcribed}`;
          const intercepted = await handlePendingCommand(From, voiceText.toLowerCase());
          if (intercepted !== null) {
            reply = intercepted;
          } else {
            const pendingEdit = await getLastPendingAction(From, 'editing');
            if (pendingEdit) {
              const mergedDatos = mergeEditIntent(pendingEdit.datos?.datos || {}, voiceText);
              const newArg = { ...pendingEdit.datos, datos: mergedDatos };
              await sb.from('acciones_pendientes').update({ estado: 'cancelled' }).eq('id', pendingEdit.id);
              const { msg } = await proposeDbAction(From, newArg, voiceText);
              reply = msg;
            } else {
              const { intent, toolArgs } = await extractIntent(voiceText, From);
              if ((intent === 'REGISTRO' || intent === 'EDICION' || intent === 'ELIMINACION') && toolArgs) {
                await guardarMensaje(From, 'user', voiceText);
                const { msg } = await proposeDbAction(From, toolArgs, voiceText);
                await guardarMensaje(From, 'assistant', msg);
                reply = msg; replySaved = true;
              } else {
                const sysBlocks = await buildSystemPrompt(usuario, intent);
                await guardarMensaje(From, 'user', voiceText);
                reply = await callIA(usuario, sysBlocks, voiceText, From);
                await guardarMensaje(From, 'assistant', reply);
                replySaved = true;
              }
            }
          }
        }

      } else {
        // ── Imagen o PDF — buffer ya descargado arriba ────────────────────────
        const b64 = mediaBuf.toString('base64');

        if (mime.startsWith('image/')) {
          // Intento rápido de extracción de recibo con Haiku
          const recibo = await extractReceiptInfo(b64, mime, From);
          if (recibo) {
            const toolArg = {
              tabla: 'movimientos', accion: 'crear',
              datos: {
                tipo: 'GASTO', categoria: 'OTROS',
                concepto: recibo.comercio || 'Compra',
                monto: recibo.monto_total,
                medio_pago: 'efectivo',
                fecha: recibo.fecha || hoy(),
              },
            };
            await guardarMensaje(From, 'user', '[📷 Foto de recibo]');
            const { msg } = await proposeDbAction(From, toolArg, '[foto recibo]');
            await guardarMensaje(From, 'assistant', msg);
            reply = msg;
          } else {
            // Imagen no reconocida como recibo → análisis Gemini
            reply = '🔍 Analizando imagen...';
            await enviarWhatsApp(From, reply);
            const sysBlocks  = await buildSystemPrompt(usuario, 'CONSULTA');
            const imageModel = genAI.getGenerativeModel({
              model: 'gemini-2.5-flash',
              systemInstruction: sysBlocks.static + '\n\n' + sysBlocks.dynamic,
            });
            const imgResult = await geminiWithRetry(() => imageModel.generateContent([
              { inlineData: { mimeType: mime, data: b64 } },
              'Analiza esta imagen y dime qué relevancia tiene para mis finanzas.',
            ]));
            logUsage(From, 'gemini-2.5-flash', imgResult.response.usageMetadata, 'vision');
            reply = imgResult.response.text();
          }

        } else {
          // PDF — análisis profundo Gemini (estados de cuenta multipágina)
          reply = '📄 Analizando estado de cuenta...';
          await enviarWhatsApp(From, reply);
          const sysBlocks  = await buildSystemPrompt(usuario, 'CONSULTA');
          const pdfModel   = genAI.getGenerativeModel({
            model: 'gemini-2.5-flash',
            systemInstruction: sysBlocks.static + '\n\n' + sysBlocks.dynamic,
          });
          const pdfResult = await geminiWithRetry(() => pdfModel.generateContent([
            { inlineData: { mimeType: mime, data: b64 } },
            'Analiza este estado de cuenta. Dame: banco y período, cargos principales, intereses cobrados, algo disputable, y la acción concreta que debo tomar esta semana según mi plan de finanzas.',
          ]));
          logUsage(From, 'gemini-2.5-flash', pdfResult.response.usageMetadata, 'vision');
          reply = pdfResult.response.text();
        }
      }

    } else {
      // 1) Intercept comandos de confirmación / cancelación / deshacer
      const intercepted = await handlePendingCommand(From, lower);
      if (intercepted !== null) {
        reply = intercepted;
      } else {
        // 2) Verificar si hay una acción en estado 'editing' (usuario responde "2" y luego edita)
        const pendingEdit = await getLastPendingAction(From, 'editing');
        if (pendingEdit) {
          const mergedDatos = mergeEditIntent(pendingEdit.datos?.datos || {}, Body || '');
          const newArg = { ...pendingEdit.datos, datos: mergedDatos };
          await sb.from('acciones_pendientes').update({ estado: 'cancelled' }).eq('id', pendingEdit.id);
          const { msg } = await proposeDbAction(From, newArg, Body || '');
          reply = msg;
        } else {
          // 3) Si hay acción pendiente y el mensaje no es respuesta a ella → cancelar y proceder
          const existingPending = await getLastPendingAction(From, 'pending');
          if (existingPending) {
            await sb.from('acciones_pendientes').update({ estado: 'cancelada' }).eq('id', existingPending.id);
          }

          // Preguntas frecuentes: respuesta exacta de la base, sin IA (solo lectura)
          // Gastos fijos: se reconocen sin IA y se confirman con el menú 1/2/3 como cualquier registro
          const gfWA = await gastosFijosLocal(From, Body || '').catch(() => null);
          const faqWA = typeof gfWA === 'string' ? gfWA : (gfWA ? null
            : (GOOGLE ? await GOOGLE.faqCorreo(From, Body || '').catch(() => null) : null) || await faqFinanciero(From, Body || '').catch(() => null));
          // extractIntent → REGISTRO/EDICION/ELIMINACION → proposeDbAction directo (sin Sonnet/Gemini)
          const { intent, toolArgs } = gfWA && gfWA.arg ? { intent: gfWA.arg.accion === 'eliminar' ? 'ELIMINACION' : 'REGISTRO', toolArgs: gfWA.arg }
            : (faqWA ? { intent: 'CONSULTA', toolArgs: null } : await extractIntent(Body || '', From));
          if (faqWA) {
            await guardarMensaje(From, 'user', Body || '');
            reply = faqWA;
            await guardarMensaje(From, 'assistant', reply);
            replySaved = true;
          } else if ((intent === 'REGISTRO' || intent === 'EDICION' || intent === 'ELIMINACION') && toolArgs) {
            await guardarMensaje(From, 'user', Body || '');
            const { msg } = await proposeDbAction(From, toolArgs, Body || '');
            await guardarMensaje(From, 'assistant', msg);
            reply = msg; replySaved = true;
          } else {
            const sysBlocks = await buildSystemPrompt(usuario, intent);
            await guardarMensaje(From, 'user', Body || '');
            try { reply = await callIA(usuario, sysBlocks, Body || '', From); }
            catch (e) {
              console.error('callIA (WhatsApp):', e.message);
              reply = (await asesorLocal(From, Body || '', { soloConsulta: true, sinIA: true }).catch(() => null)) || _asAyuda(true);
            }
            await guardarMensaje(From, 'assistant', reply);
            replySaved = true;
          }
        }
      }
    }

  } catch (err) {
    console.error('Webhook error:', err);
    reply = '❌ Algo salió mal. Intenta de nuevo o escribe *ayuda*.';
  }

  if (reply && From) {
    if (!replySaved) await guardarMensaje(From, 'assistant', reply);
    await enviarWhatsApp(From, reply);
  }
});

// ── CHAT WEB (PWA) ────────────────────────────────────────────────────────────
// Mismo motor que WhatsApp pero para el chat integrado en el dashboard
// ── DEDUP chat-web: evita reprocesar (y duplicar registros) si el mismo teléfono
// reenvía el TEXTO EXACTO en una ventana corta. Caso típico: el fetch del navegador
// aborta por su propio timeout mientras el servidor sigue trabajando un lote grande
// (extractIntentBatch + N inserts secuenciales), el usuario ve "intenta de nuevo" y
// reenvía — sin esto, la solicitud original igual termina insertando todo.
const _chatInFlight = new Map(); // phone -> { text, ts, promise }
const CHAT_DEDUP_WINDOW_MS = 5 * 60 * 1000; // 5 min — cubre el peor caso observado
let CORREO = null;   // { ticketDesdeFoto } — lo llena el montaje de correo.js al final del archivo
let GOOGLE = null;   // { faqCorreo, cuentaPrincipal } — google.js (índice de correos y Google Calendar)

const _colaHechos = new Map();   // cola_id → respuesta: un mensaje guardado sin conexión se procesa una sola vez
const _MESES_ES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
app.post('/api/chat-web', async (req, res) => {
  const { phone, message, audio_b64, audio_mime, image_b64, image_mime, cola_id, cola_at } = req.body;
  if (!phone) return res.status(400).json({ error: 'Missing phone' });
  // Mensaje escrito sin conexión y enviado al volver la red: si ya se procesó, se devuelve la misma respuesta
  if (cola_id) {
    const k = phone + ':' + String(cola_id).slice(0, 40);
    const ya = _colaHechos.get(k);
    if (ya) return res.json({ reply: ya.r, deduped: true });
    const json0 = res.json.bind(res);
    res.json = o => {
      if (o && o.reply && !o.error) {
        _colaHechos.set(k, { r: o.reply, t: Date.now() });
        if (_colaHechos.size > 500) for (const [kk, v] of _colaHechos) if (Date.now() - v.t > 864e5 * 3) _colaHechos.delete(kk);
      }
      return json0(o);
    };
  }

  // El dedup solo aplica a texto (el audio no siempre serializa idéntico y su
  // transcripción ya es no-determinista, así que no hay riesgo real de duplicar ahí).
  const dedupText = (!audio_b64 && !image_b64) ? (message || '').trim() : null;
  if (dedupText) {
    const prev = _chatInFlight.get(phone);
    if (prev && prev.text === dedupText && (Date.now() - prev.ts) < CHAT_DEDUP_WINDOW_MS) {
      try {
        const reply = await prev.promise;
        return res.json({ reply, deduped: true });
      } catch { /* la solicitud original falló: cae al procesamiento normal abajo */ }
    }
  }
  let _resolveInFlight = () => {}, _rejectInFlight = () => {};
  if (dedupText) {
    const inFlight = new Promise((res2, rej2) => { _resolveInFlight = res2; _rejectInFlight = rej2; });
    inFlight.catch(() => {}); // evita UnhandledPromiseRejection si nadie más la consume
    _chatInFlight.set(phone, { text: dedupText, ts: Date.now(), promise: inFlight });
  }

  try {

    let text    = (message || '').trim();
    let isAudio = false;
    // Escrito sin conexión otro día: se registra con la fecha en que se escribió, no la de hoy
    let fechaCola = null;
    if (text && cola_at) {
      const dCola = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date(Number(cola_at) || Date.now()));
      if (/^\d{4}-\d{2}-\d{2}$/.test(dCola) && dCola < hoy()) {
        fechaCola = dCola;
        const [y, m, d] = dCola.split('-');
        text += ` (lo escribí sin conexión el ${+d} de ${_MESES_ES[+m - 1]} de ${y}: usa esa fecha)`;
      }
    }

    // Transcribir audio si viene en base64 (desde grabación web)
    if (audio_b64) {
      isAudio = true;
      const sizeKB = Math.round(audio_b64.length * 0.75 / 1024);
      console.log(`🎤 Audio recibido | mime=${audio_mime} | size≈${sizeKB}KB`);
      try {
        const model  = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });
        const result = await model.generateContent([
          { inlineData: { mimeType: audio_mime || 'audio/wav', data: audio_b64 } },
          'Transcribe exactamente este audio en español. Solo devuelve el texto transcrito.'
        ]);
        logUsage(phone, 'gemini-2.5-flash', result.response.usageMetadata, 'vision');
        text = result.response.text().trim();
        console.log(`🎤 Transcripción OK: "${text}"`);
      } catch (e) {
        console.error(`🎤 Error Gemini transcripción: ${e.message} | status=${e.status} | code=${e.code}`);
        return res.json({ reply: `⚠️ Error de transcripción: ${e.message?.slice(0,80) || 'desconocido'}. Escribe tu mensaje.` });
      }
    }

    // Foto de ticket → se desglosa producto por producto (con promociones aplicadas y cuadrando con el total) y se
    // abre el menú de registro (misma tarjeta que Compras del correo). Nada se registra hasta que la persona confirma.
    if (image_b64 && CORREO) {
      const sizeKB = Math.round(image_b64.length * 0.75 / 1024);
      console.log(`🧾 Ticket recibido | mime=${image_mime} | size≈${sizeKB}KB`);
      try {
        const tk = await CORREO.ticketDesdeFoto(phone, image_b64, image_mime);
        if (tk && tk.es_ticket !== false) {
          const f = n => '$' + Number(n).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
          const [y, m, d] = String(tk.fecha || '').split('-');
          let reply;
          if (tk.repetido && tk.estado !== 'pendiente') reply = `🧾 Este ticket de **${tk.comercio}** (${f(tk.total)}) ya lo habías ${tk.estado === 'registrado' ? 'registrado' : 'revisado'}.`;
          else {
            reply = `🧾 **${tk.comercio}** · ${d}/${m}/${y}\n${tk.n} productos · total **${f(tk.total)}**`
              + (tk.cuadra ? ' ✓ cuadra con el ticket' : `\n⚠️ La suma no cuadró exacto: agregué una diferencia de ${f(Math.abs(tk.dif || 0))} para que la revises.`)
              + (tk.ahorro ? `\nAhorraste ${f(tk.ahorro)} en promociones (ya aplicadas a cada producto).` : '')
              + (tk.reemplaza ? `\nEs el mismo cargo de ${f(tk.reemplaza.total)} que avisó el banco: lo sustituye, no se registra dos veces.` : '')
              + `\nRevisa categorías, medio de pago y notas, y registra. (También queda en 📨 Compras por revisar.)`;
          }
          await guardarMensaje(phone, 'user', '[🧾 Foto de ticket]');
          await guardarMensaje(phone, 'assistant', reply);
          return res.json({ reply, ticket: tk.repetido && tk.estado !== 'pendiente' ? null : { id: tk.id } });
        }
        if (!message || !message.trim()) return res.json({ reply: '📷 No veo un ticket de compra en la foto. Si es un ticket, intenta con mejor luz y que se vea completo, de arriba abajo.' });
      } catch (e) {
        console.error(`🧾 Error ticket: ${e.message}`);
        return res.json({ reply: `⚠️ No pude leer el ticket: ${e.message?.slice(0, 80) || 'error'}. Intenta de nuevo o con otra foto.` });
      }
    }
    if (image_b64 && !CORREO) {
      const sizeKB = Math.round(image_b64.length * 0.75 / 1024);
      console.log(`📷 Imagen recibida | mime=${image_mime} | size≈${sizeKB}KB`);
      try {
        const model  = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });
        const result = await model.generateContent([
          { inlineData: { mimeType: image_mime || 'image/jpeg', data: image_b64 } },
          `Eres un lector de tickets/recibos mexicanos. Extrae los gastos de esta imagen y
devuélvelos como UNA SOLA LÍNEA de texto natural en español, con este formato exacto:
"gasté <monto> en <concepto>, <monto> en <concepto>"
Reglas:
- Usa el TOTAL del ticket si es una compra única; si el ticket detalla productos de
  categorías claramente distintas, sepáralos.
- Solo números, sin símbolo de moneda ni comas de miles.
- Si el ticket indica el establecimiento, úsalo como concepto (ej: "Oxxo", "Walmart").
- Si NO logras leer ningún monto, responde exactamente: SIN_MONTO
No expliques nada, devuelve solo esa línea.`
        ]);
        logUsage(phone, 'gemini-2.5-flash', result.response.usageMetadata, 'vision');
        const leido = result.response.text().trim();
        console.log(`📷 OCR: "${leido}"`);
        if (/SIN_MONTO/i.test(leido) || !leido) {
          return res.json({ reply: '📷 No pude leer un monto en la foto. Intenta con mejor luz o escríbelo.' });
        }
        // Si el usuario escribió algo junto a la foto, se respeta como contexto extra.
        text = message && message.trim() ? `${leido}. ${message.trim()}` : leido;
      } catch (e) {
        console.error(`📷 Error Gemini visión: ${e.message}`);
        return res.json({ reply: `⚠️ No pude leer la foto: ${e.message?.slice(0,80) || 'error'}. Escribe el gasto.` });
      }
    }

    if (!text) return res.json({ reply: '⚠️ Mensaje vacío.' });

    const lower = text.toLowerCase().trim();
    // El chat web SIEMPRE usa Gemini (gratis), sin importar la preferencia guardada.
    const user  = { ...(await getOrCreateUser(phone)), ai_preference: 'GEMINI' };
    checkAndSendReminders(phone).catch(() => {});   // no-bloqueante: no retrasa la respuesta del chat

    // Guardar mensaje del usuario SIEMPRE (para sincronización cross-device)
    await guardarMensaje(phone, 'user', text);

    let reply = '';
    if (['resumen','summary','balance'].includes(lower))         reply = await cmdResumen(phone);
    else if (['deudas','tdc'].includes(lower))                   reply = await cmdDeudas(phone);
    else if (['historial','movimientos'].includes(lower))        reply = await cmdHistorial(phone);
    else if (['calendario','agenda','eventos'].includes(lower))  reply = await cmdCalendario(phone);
    else {
      const input = isAudio ? `[🎤 Nota de voz web] ${text}` : text;

      // Wishlist (módulo 🎁): agregar, quitar, ver o repartir — determinista, sin IA.
      if (/wish\s*list|lista\s+de\s+deseos/i.test(input)) {
        const wl = await asesorLocal(phone, input);
        if (wl) {
          reply = wl;
          await guardarMensaje(phone, 'assistant', reply);
          _resolveInFlight(reply);
          return res.json({ reply, transcription: isAudio ? text : undefined });
        }
      }

      // Gastos fijos (agregar / quitar / cambiar / listar, en todas, primeras o segundas quincenas): determinista, sin IA
      const gf = await gastosFijosLocal(phone, input).catch(e => { console.error('gastos fijos:', e.message); return null; });
      if (gf) {
        reply = typeof gf === 'string' ? gf : buildWebChatReply([{ item: gf.arg, result: await executeDbAction(phone, gf.arg, 'web') }]);
        await guardarMensaje(phone, 'assistant', reply);
        _resolveInFlight(reply);
        return res.json({ reply, transcription: isAudio ? text : undefined });
      }

      // Preguntas frecuentes: respuesta exacta calculada de la base, sin IA (más rápida y sin inventar). Primero las de
      // tu correo (cobros de suscripciones, promociones, códigos de descuento), luego las financieras.
      const faq = (GOOGLE ? await GOOGLE.faqCorreo(phone, text).catch(e => { console.error('faq correo:', e.message); return null; }) : null)
        || await faqFinanciero(phone, text).catch(e => { console.error('faq:', e.message); return null; });
      if (faq) {
        reply = faq;
        await guardarMensaje(phone, 'assistant', reply);
        _resolveInFlight(reply);
        return res.json({ reply, transcription: isAudio ? text : undefined });
      }

      const ext = await withTimeout(
        extractIntentBatch(input, phone),
        45000, // lotes grandes (10+ gastos en un solo mensaje) pueden tardar más de 12s en Gemini
        { intent: 'CONSULTA', items: [], iaError: 'timeout' }
      );
      const { intent, items } = ext;

      if (['REGISTRO', 'EDICION', 'ELIMINACION'].includes(intent) && items.length > 0) {
        const execs = [];
        for (const item of items) {
          // Por ITEM, no por batch completo: en un mensaje de varias líneas, que UNA
          // mencione a Alicia no debe contaminar a las demás (p.ej. "internet (despensa)"
          // no debe volverse "Alicia" solo porque otra línea del mismo mensaje sí la menciona).
          if (item.tabla === 'movimientos' && item.accion === 'crear') {
            const blobItem = `${item.datos?.concepto || ''} ${item.datos?.comentarios || ''}`;
            if (/\balicia\b/i.test(blobItem)) {
              item.datos = { ...item.datos, comentarios: 'Alicia' };
            }
            // Escrito sin conexión otro día: la fecha es la del día en que se escribió (no se deja a la IA)
            if (fechaCola && (!item.datos?.fecha || item.datos.fecha >= hoy())) item.datos = { ...item.datos, fecha: fechaCola };
          }
          const result = await executeDbAction(phone, item, 'web');
          execs.push({ item, result });
        }
        reply = buildWebChatReply(execs);
      } else if (ext.iaError) {
        // La IA no respondió: el asesor local toma el mensaje (registra, borra, Wishlist, estadísticas, consejos)
        reply = (await asesorLocal(phone, input, { sinIA: true })) || _asAyuda(true);
      } else {
        const sysBlocks = await buildSystemPrompt(user, intent);
        let ia = null;
        try { ia = await withTimeout(callIA(user, sysBlocks, input, phone, true), 22000, null); }   // direct=true → registros sin menú
        catch (e) { console.error('callIA (chat-web):', e.message); }
        reply = ia || (await asesorLocal(phone, input, { sinIA: true })) || _asAyuda(true);
      }
    }

    // Guardar respuesta del bot SIEMPRE (para sincronización cross-device)
    await guardarMensaje(phone, 'assistant', reply);
    _resolveInFlight(reply);
    res.json({ reply, transcription: isAudio ? text : undefined });
  } catch (e) {
    const detail = `${e.message || e} | status=${e.status} | code=${e.code}`;
    console.error('chat-web error:', detail);
    const is429 = /429|quota|Too Many Requests/i.test(e.message || '');
    if (is429) {
      const local = await asesorLocal(phone, (message || '').trim(), { sinIA: true }).catch(() => null);
      const friendlyMsg = local || _asAyuda(true);
      try { await guardarMensaje(phone, 'assistant', friendlyMsg); } catch {}
      _resolveInFlight(friendlyMsg);
      return res.json({ reply: friendlyMsg });
    }
    // Error genérico: no cachear — puede ser transitorio, un reenvío merece reintentar de cero.
    _rejectInFlight(e);
    _chatInFlight.delete(phone);
    res.status(500).json({ error: detail.slice(0, 200) });
  }
});

// ── HISTORIAL DE CHAT (para sincronización cross-device) ─────────────────────
app.get('/api/chat-history/:phone', async (req, res) => {
  try {
    const phone = decodeURIComponent(req.params.phone);
    const { data, error } = await sb.from('historial_chat')
      .select('role, content, created_at')
      .eq('user_phone', phone)
      .gte('created_at', chatCorte())   // solo lo de las últimas 24 h (lo demás se borra)
      .order('created_at', { ascending: false })
      .limit(60);
    if (data) data.reverse();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data: data || [] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── ATAJO DE IPHONE ──────────────────────────────────────────────────────────
// El atajo «Registrar Gasto» (triple toque atrás) pregunta «¿Qué gastaste?» y manda el texto aquí; US lo registra igual
// que el chat IA (mismas reglas de categoría, medio de pago, «Mamá», etc.) y responde en texto plano para la notificación.
// La URL lleva un token firmado por persona (no el teléfono). Acepta el texto como JSON {texto}, formulario o texto plano.
const firmarAtajo = phone => crypto.createHmac('sha256', SHARE_SECRET).update('atajo:' + String(phone)).digest('base64url').slice(0, 32);
let _atajoTels = { t: 0, mapa: new Map() };
async function telDeAtajo(token) {
  const busca = () => _atajoTels.mapa.get(String(token || ''));
  if (busca()) return busca();
  if (Date.now() - _atajoTels.t > 60000) {   // usuarios nuevos: se recalcula como mucho una vez por minuto
    const { data } = await sb.from('usuarios').select('telefono');
    _atajoTels = { t: Date.now(), mapa: new Map((data || []).map(u => [firmarAtajo(u.telefono), u.telefono])) };
  }
  return busca() || null;
}
// Además de la URL, las listas de un toque del atajo ordenadas por lo que más usa la persona: conceptos frecuentes,
// categorías y medios de pago (los oficiales de sus cuentas).
app.post('/api/atajo-token', async (req, res) => {
  if (_esGhost(req)) return res.status(403).json({ success: false, error: 'Modo fantasma: solo lectura' });
  const phone = req.body?.user_phone;
  if (!phone) return res.status(400).json({ success: false, error: 'Falta user_phone' });
  const url = `${req.protocol === 'http' && !/localhost/.test(req.get('host')) ? 'https' : req.protocol}://${req.get('host')}/api/atajo/${firmarAtajo(phone)}`;
  try {
    const desde = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
    const [{ data: pats }, { data: movs }, defs] = await Promise.all([
      sb.from('patrones_ia').select('concepto_clave, contador').eq('user_phone', phone).order('contador', { ascending: false }).limit(80),
      sb.from('movimientos').select('categoria, medio_pago').eq('user_phone', phone).eq('tipo', 'GASTO').is('deleted_at', null).gte('fecha', desde).limit(5000),
      cuentasDefPorTelefono(phone),
    ]);
    // Conceptos: se juntan variantes («camion»/«camión») y se prefiere la que lleva acento
    const grupos = new Map();
    (pats || []).forEach(p => {
      const c = String(p.concepto_clave || '').trim();
      if (!c || c.startsWith('[') || c.length > 28) return;
      const k = _catKeySrv(c), g = grupos.get(k) || { n: 0, txt: c };
      g.n += p.contador || 1;
      if (/[^\x00-\x7f]/.test(c) && !/[^\x00-\x7f]/.test(g.txt)) g.txt = c;
      grupos.set(k, g);
    });
    const conceptos = [...grupos.values()].sort((a, b) => b.n - a.n).slice(0, 12).map(g => g.txt.charAt(0).toUpperCase() + g.txt.slice(1));
    const cuenta = (arr, f) => { const m = new Map(); arr.forEach(x => { const k = f(x); m.set(k, (m.get(k) || 0) + 1); }); return m; };
    const nCat = cuenta(movs || [], m => canonCategoria(m.categoria));
    const categorias = CATEGORIAS.map((c, i) => [c, nCat.get(c) || 0, i]).sort((a, b) => b[1] - a[1] || a[2] - b[2]).map(x => x[0]);
    const nMed = cuenta(movs || [], m => medioCanon(m.medio_pago, defs));
    const medios = mediosDe(defs).map((m, i) => [m, nMed.get(m) || 0, i]).sort((a, b) => b[1] - a[1] || a[2] - b[2]).map(x => x[0].charAt(0).toUpperCase() + x[0].slice(1));
    res.json({ success: true, url, conceptos, categorias, medios });
  } catch (e) { res.json({ success: true, url, conceptos: [], categorias: CATEGORIAS, medios: ['Efectivo', 'Otros'] }); }
});
// ── Registro directo (sin IA): el atajo manda «monto | concepto | categoría | medio» — o la cola guardada sin conexión,
// una línea por gasto con la fecha/hora en que se capturó: «2026-11-21 12:45:03|200|Tacos|Alicia|Efectivo». Cada línea
// con fecha se registra UNA sola vez (aunque el atajo reenvíe la cola completa): se busca en audit_log por su texto exacto.
const _atajoLock = new Map();   // phone → promesa: una descarga de cola a la vez por persona
function _lev(a, b) {
  const m = a.length, n = b.length; if (!m) return n; if (!n) return m;
  let p = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) { const c = [i]; for (let j = 1; j <= n; j++) c[j] = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); p = c; }
  return p[n];
}
// Categoría escrita a mano → una de las oficiales (tolera acentos, mayúsculas, abreviaturas y errores de dedo)
function catAtajo(txt) {
  const k = _catKeySrv(txt);
  if (!k) return { cat: '' };
  if (/^mam[a]$/.test(k)) return { cat: '', mama: true };
  if (/^pasajes?$/.test(k)) return { cat: 'Transporte' };
  if (/^otros?$/.test(k)) return { cat: 'OTROS' };
  const exacta = CATEGORIAS.find(c => _catKeySrv(c) === k); if (exacta) return { cat: exacta };
  const pref = k.length >= 3 && CATEGORIAS.find(c => _catKeySrv(c).startsWith(k)); if (pref) return { cat: pref };
  let mejor = null, dist = 9;
  CATEGORIAS.forEach(c => { const d = _lev(k, _catKeySrv(c)); if (d < dist) { dist = d; mejor = c; } });
  if (mejor && dist <= (k.length >= 6 ? 2 : 1)) return { cat: mejor };
  return { cat: 'OTROS', desconocida: String(txt).trim() };
}
function _montoAtajo(s) {
  let t = String(s || '').replace(/[$\s]/g, '').replace(/mxn|pesos?/ig, '');
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) t = t.replace(/,/g, '');          // 1,200.50
  else if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');   // 1.200,50
  else t = t.replace(',', '.');                                               // 200,5
  return /^\d+(\.\d+)?$/.test(t) ? Math.round(parseFloat(t) * 100) / 100 : NaN;
}
function _fechaAtajo(s) {
  let m = String(s || '').match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = String(s || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) return `${m[3].length === 2 ? '20' + m[3] : m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}
// Una línea → { fecha, monto, concepto, categoria, medio } o null si no tiene la forma estructurada (va al chat IA)
function lineaAtajo(linea) {
  let partes = linea.includes('|') ? linea.split('|') : linea.split(/\.\s+|\s+·\s+|;\s*/);
  partes = partes.map(x => x.trim());
  let fecha = null, sello = null;
  if (partes.length > 1 && _fechaAtajo(partes[0])) { sello = partes[0].replace(/\s+/g, ' '); fecha = _fechaAtajo(partes.shift()); }
  while (partes.length && partes[partes.length - 1] === '') partes.pop();
  if (partes.length < 2) return null;
  const monto = _montoAtajo(partes[0].replace(/\.$/, ''));
  if (!(monto > 0)) return null;
  return { fecha, sello, monto, concepto: partes[1].replace(/\.$/, ''), categoria: (partes[2] || '').replace(/\.$/, ''), medio: (partes[3] || '').replace(/\.$/, ''), conFecha: !!fecha };
}
// La cola del iPhone es un archivo al que el atajo solo AGREGA renglones; «vaciarla» es escribir «#». Atajos (o su
// asistente al armar el atajo) a veces pega ese «#» al final del último renglón («…|Efectivo#») en lugar de reescribir
// el archivo, y entonces la cola llega completa una y otra vez. Por eso: todo «#» seguido de fecha o de fin de renglón
// cuenta como salto de renglón, y un gasto ya registrado se reconoce por su SELLO (fecha y hora de captura, al segundo)
// + monto, no por el texto exacto (el 21-nov «…|Efectivo» y «…|Efectivo#» entraron como dos gastos).
function _lineasAtajo(texto) {
  return String(texto || '').replace(/\r/g, '').replace(/#+(?=[ \t]*(?:\d{4}-\d{1,2}-\d{1,2}|$))/gm, '\n')
    .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
}
// Clave de «ya llegó»: sello con hora + monto; sin hora (solo fecha) se compara el renglón exacto
const _claveAtajo = (p, linea) => !p?.conFecha ? null : /\d{1,2}:\d{2}/.test(p.sello || '') ? `K|${p.sello}|${p.monto}` : `L|${linea}`;
// Todo lo que el atajo ya registró desde (fecha de captura más vieja − 2 días): cualquier registro de un renglón es
// posterior a su captura. Si no se puede leer, falla (el atajo reintenta) antes que arriesgar un duplicado.
async function _atajoYaRegistrados(phone, fechaMin) {
  const vistos = new Set();
  const desde = new Date(Date.parse(fechaMin + 'T00:00:00Z') - 2 * 864e5).toISOString();
  for (let off = 0; ; off += 1000) {
    const { data, error } = await sb.from('audit_log').select('texto_original').eq('user_phone', phone).eq('origen', 'atajo')
      .gte('created_at', desde).order('id', { ascending: true }).range(off, off + 999);
    if (error) throw new Error('no pude revisar qué gastos ya estaban registrados');
    (data || []).forEach(r => _lineasAtajo(r.texto_original).forEach(l => { const k = _claveAtajo(lineaAtajo(l), l); if (k) vistos.add(k); }));
    if (!data || data.length < 1000) break;
  }
  return vistos;
}
const _atajoVistos = new Map();   // phone|clave → hora: segundo candado por si la auditoría no se pudo escribir
async function registrarLineaAtajo(phone, linea, p, vistos = new Set()) {
  const clave = _claveAtajo(p, linea);
  if (clave && (vistos.has(clave) || _atajoVistos.has(phone + '|' + clave))) return { ok: true, repetido: true };
  const hoyMx = hoy();
  const fecha = p.fecha && p.fecha <= hoyMx ? p.fecha : hoyMx;   // nunca a futuro: eso sería un gasto programado
  const concepto = p.concepto ? p.concepto.charAt(0).toUpperCase() + p.concepto.slice(1) : 'Gasto';
  const c = catAtajo(p.categoria);
  let categoria = c.cat, medio = p.medio;
  if (!categoria || !medio) {   // lo que no escribiste se toma de cómo registras ese concepto normalmente
    const { data: pat } = await sb.from('patrones_ia').select('categoria, medio_pago_usual').eq('user_phone', phone).eq('concepto_clave', concepto.toLowerCase().trim()).maybeSingle();
    if (!categoria) categoria = pat?.categoria || 'OTROS';
    if (!medio) medio = pat?.medio_pago_usual || 'efectivo';
  }
  const datos = { tipo: 'GASTO', monto: p.monto, concepto, categoria, medio_pago: medio, fecha };
  if (c.mama) datos.comentarios = 'Mamá';
  const r = await executeDbAction(phone, { tabla: 'movimientos', accion: 'crear', datos, texto_original: linea }, 'atajo');
  if (String(r).startsWith('❌')) return { ok: false, error: String(r).replace(/^❌\s*/, '') };
  if (clave) {   // el mismo gasto dos veces en la misma cola («…|Efectivo» y «…|Efectivo#») cuenta una vez
    vistos.add(clave);
    _atajoVistos.set(phone + '|' + clave, Date.now());
    if (_atajoVistos.size > 2000) for (const [k, t] of _atajoVistos) if (Date.now() - t > 864e5 * 30) _atajoVistos.delete(k);
  }
  return { ok: true, datos, desconocida: c.desconocida };
}
const _fmtCorto = n => '$' + Number(n).toLocaleString('es-MX', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
function _resumenAtajo(d) {
  const [, m, dd] = d.fecha.split('-');
  const medio = String(d.medio_pago || '');
  return `${_fmtCorto(d.monto)} · ${d.concepto} · ${d.categoria} · ${medio.charAt(0).toUpperCase() + medio.slice(1)}${d.fecha !== hoy() ? ` (${dd}/${m})` : ''}`;
}
async function procesarAtajo(phone, texto) {
  const lineas = _lineasAtajo(texto);   // «#» = cola vaciada por el atajo
  if (!lineas.length) return { txt: '✅', ok: true, hechos: [] };
  const estruct = lineas.map(l => ({ l, p: lineaAtajo(l) }));
  if (estruct.every(x => !x.p)) return null;   // texto libre: lo resuelve el chat IA
  const fechas = estruct.filter(x => x.p?.conFecha).map(x => x.p.fecha).sort();
  const vistos = fechas.length ? await _atajoYaRegistrados(phone, fechas[0]) : new Set();
  const hechos = [], repetidos = [], fallas = [], avisos = [];
  for (const { l, p } of estruct) {
    if (!p) { avisos.push(`no entendí «${l.slice(0, 40)}»`); continue; }   // se descarta para no atorar la cola
    const r = await registrarLineaAtajo(phone, l, p, vistos);
    if (!r.ok) fallas.push(r.error);
    else if (r.repetido) repetidos.push(l);
    else { hechos.push(r.datos); if (r.desconocida) avisos.push(`«${r.desconocida}» no es una categoría, quedó en OTROS`); }
  }
  let txt;
  if (hechos.length === 1) txt = `✅ ${_resumenAtajo(hechos[0])}`;
  else if (hechos.length > 1) txt = `✅ ${hechos.length} gastos registrados (${_fmtCorto(hechos.reduce((a, d) => a + d.monto, 0))})\n` + hechos.map(d => '• ' + _resumenAtajo(d)).join('\n');
  else if (!fallas.length) txt = repetidos.length ? '✅ Nada nuevo: esos gastos ya estaban registrados.' : '✅';
  if (fallas.length) txt = (txt && hechos.length ? txt.replace(/^✅/, '⚠️') + '\n' : '') + `⚠️ No se pudo registrar ${fallas.length === 1 ? 'un gasto' : fallas.length + ' gastos'}: ${fallas[0]}. Quedan guardados en el iPhone y se reintentan la próxima vez.`;
  if (avisos.length) txt += '\n' + avisos.map(a => '⚠️ ' + a[0].toUpperCase() + a.slice(1)).join('\n');
  return { txt, ok: !fallas.length, hechos };
}
// Aviso con el logo de US (push de la app instalada) en lugar de la notificación de Atajos. true si llegó a algún equipo.
async function pushAtajo(phone, body) {
  if (!webpush || !VAPID) return false;
  const { data: subs } = await sb.from('push_subs').select('*').eq('phone', phone);
  const rs = await Promise.all((subs || []).map(s => webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys },
      JSON.stringify({ title: 'US', body, tag: 'atajo', url: '/?ir=movimientos' }), { TTL: 3600, urgency: 'high' })
    .then(() => true)
    .catch(async err => { if (err.statusCode === 404 || err.statusCode === 410) await sb.from('push_subs').delete().eq('endpoint', s.endpoint); return false; })));
  return rs.some(Boolean);
}
app.post('/api/atajo/:token', express.text({ type: ['text/*', 'application/octet-stream'], limit: '50kb' }), async (req, res) => {
  const plano = (txt, st = 200) => res.status(st).type('text/plain; charset=utf-8').send(txt);
  try {
    const phone = await telDeAtajo(req.params.token);
    if (!phone) return plano('⚠️ El atajo no está vinculado a US. En US escribe «atajo» en el Chat IA y copia las instrucciones de nuevo.', 401);
    const b = req.body;
    let texto = String((typeof b === 'string' ? b : (b && (b.texto || b.text || b.gasto || b.mensaje))) || req.query.texto || '').trim().slice(0, 20000);
    if (!texto) return plano('⚠️ No escribiste nada. Ejemplo: «200 · Tacos · Alicia · Efectivo».', 400);
    // 1) Forma estructurada (monto | concepto | categoría | medio, o la cola sin conexión): directo a la base, sin IA
    const previa = _atajoLock.get(phone) || Promise.resolve();
    const tarea = previa.catch(() => {}).then(() => procesarAtajo(phone, texto));
    _atajoLock.set(phone, tarea);
    const r = await tarea.finally(() => { if (_atajoLock.get(phone) === tarea) _atajoLock.delete(phone); });
    if (r) {
      const conPush = /^(push|1|si|sí)$/i.test(String(req.query.aviso || ''));
      const avisado = conPush && (r.hechos.length || !r.ok) ? await pushAtajo(phone, r.txt).catch(() => false) : false;
      if (r.hechos.length) {   // también queda como último intercambio del Chat IA
        guardarMensaje(phone, 'user', '📱 ' + r.hechos.map(d => `${_fmtCorto(d.monto)} · ${d.concepto} · ${d.categoria} · ${d.medio_pago}`).join('\n'))
          .then(() => guardarMensaje(phone, 'assistant', r.txt)).catch(() => {});
      }
      // Con ?aviso=push y el aviso ya entregado por US, el atajo recibe solo «✅» (no muestra su propia notificación)
      return plano(conPush && r.ok && (avisado || !r.hechos.length) ? '✅' : r.txt);
    }
    // 2) Texto libre o dictado («80 tacos efectivo»): lo interpreta el chat IA
    if (/^\$?\s*\d/.test(texto)) texto = 'gasté ' + texto;   // «80 tacos» → «gasté 80 tacos»
    const rc = await fetch(`http://127.0.0.1:${PORT}/api/chat-web`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, message: texto }) }).then(x => x.json());
    const reply = String(rc.reply || rc.error || '...').replace(/\*\*(.*?)\*\*/g, '$1').replace(/\*(.*?)\*/g, '$1').trim();
    plano(reply);
  } catch (e) { console.error('atajo:', e.message); plano('⚠️ US no pudo registrar el gasto: ' + String(e.message || e).slice(0, 80), 500); }
});

// ── INSIGHTS IA — consejos financieros personalizados (Dashboard) ─────────────
app.post('/api/insights', async (req, res) => {
  try {
    const { phone } = req.body;
    if (!phone) return res.status(400).json({ error: 'phone required' });

    const mes = mesActual();
    const [patrR, movR, prspR, tdcR] = await Promise.all([
      sb.from('patrones_ia').select('*').eq('user_phone', phone).order('contador', { ascending: false }).limit(15),
      sb.from('movimientos').select('*').eq('user_phone', phone).gte('fecha', mes + '-01').is('deleted_at', null),
      sb.from('presupuesto').select('*').eq('user_phone', phone),
      sb.from('tdc').select('*').eq('user_phone', phone).is('deleted_at', null),
    ]);

    const patrones = patrR.data || [];
    const movs     = movR.data  || [];
    const presp    = prspR.data || [];
    const tdc      = tdcR.data  || [];

    const gastos   = movs.filter(m => m.tipo === 'GASTO');
    const gastoTotal = gastos.reduce((a, m) => a + (m.monto || 0), 0);
    const ingTotal   = movs.filter(m => m.tipo === 'INGRESO').reduce((a, m) => a + (m.monto || 0), 0);
    const deudaTDC   = tdc.reduce((a, t) => a + Math.max(0, (t.a_pagar || 0) - (t.pagado || 0)), 0);

    const porCat = {};
    gastos.forEach(m => { porCat[m.categoria] = (porCat[m.categoria] || 0) + (m.monto || 0); });
    const topCats = Object.entries(porCat).sort((a, b) => b[1] - a[1]).slice(0, 6)
      .map(([k, v]) => `${k}: ${fmt(v)}`).join(', ');

    const prspLines = presp.length
      ? presp.map(p => {
          const gastadoCat = porCat[p.categoria] || 0;
          const pct = p.monto_limite > 0 ? Math.round(gastadoCat / p.monto_limite * 100) : 0;
          return `${p.categoria}: gastado ${fmt(gastadoCat)} de ${fmt(p.monto_limite)} (${pct}%)`;
        }).join(', ')
      : 'sin presupuesto configurado';

    const patronLines = patrones.length
      ? patrones.slice(0, 10).map(p =>
          `${p.concepto_clave}: promedio ${fmt(p.monto_promedio)}, ${p.contador} veces, ${p.medio_pago_usual || '?'}`
        ).join('\n')
      : 'sin patrones detectados aún';

    const prompt = `Eres el asistente de Us, asesor financiero personal amigable en México.
Con los datos reales del usuario genera EXACTAMENTE 4 consejos financieros personalizados, concretos y útiles.
Responde ÚNICAMENTE con JSON válido (sin texto adicional, sin markdown): {"consejos":[...]}

Cada consejo tiene:
- tipo: "ahorro" | "alerta" | "habito" | "logro"  (elige el que mejor aplique)
- titulo: máximo 6 palabras, directo y claro
- cuerpo: 2-3 oraciones en español amigable, menciona cifras reales cuando ayude, da un paso accionable

DATOS DEL USUARIO ESTE MES (${mes}):
- Gasto total: ${fmt(gastoTotal)}
- Ingreso registrado: ${fmt(ingTotal)}
- Balance: ${fmt(ingTotal - gastoTotal)}
- Deuda TDC actual: ${fmt(deudaTDC)}
- Gasto por categoría: ${topCats || 'sin movimientos'}
- Presupuesto vs real: ${prspLines}
- Hábitos detectados (patrones repetidos):
${patronLines}

Prioriza: "alerta" si hay categoría excedida o deuda alta, "logro" si el balance es positivo o hay ahorro real, "habito" para mejorar comportamientos recurrentes, "ahorro" para oportunidades concretas de reducir gasto.`;

    const model = genAI.getGenerativeModel({
      model: 'gemini-2.5-flash',
      generationConfig: { responseMimeType: 'application/json' },
    });
    const result = await geminiWithRetry(() => model.generateContent(prompt));
    logUsage(phone, 'gemini-2.5-flash', result.response.usageMetadata, 'insights');

    const json = JSON.parse(result.response.text());
    res.json({ success: true, consejos: json.consejos || [] });
  } catch (e) {
    console.error('insights error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── NIDITO STORAGE ─────────────────────────────────────────────────────────
const UPLOAD_ALLOWED = new Set(['image/jpeg','image/png','image/gif','image/webp','application/pdf']);
app.post('/api/nidito/upload-url', async (req, res) => {
  try {
    const { nombre, tipo, itemId } = req.body;
    if (!nombre || !tipo || !itemId) return res.status(400).json({ error: 'nombre, tipo, itemId requeridos' });
    if (!UPLOAD_ALLOWED.has(tipo)) return res.status(400).json({ error: 'Tipo no permitido (imagen o PDF)' });
    const ext = (nombre.split('.').pop()||'bin').toLowerCase().slice(0,10);
    const path = `${itemId}/${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;
    const { data, error } = await sb.storage.from('nidito-adjuntos').createSignedUploadUrl(path);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true, uploadUrl: data.signedUrl, path });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/nidito/upload-confirm', async (req, res) => {
  try {
    const { path, nombre, tipo } = req.body;
    if (!path) return res.status(400).json({ error: 'path requerido' });
    const { data, error } = await sb.storage.from('nidito-adjuntos').createSignedUrl(path, 315360000);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true, url: data.signedUrl, path, nombre: nombre || path.split('/').pop(), tipo: tipo || 'application/octet-stream' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── NOTAS DE INICIO — notas ilimitadas con título e imágenes (solo Inicio;
// las otras 5 pestañas conservan su nota única de texto libre en external_refs) ─
const IMG_UPLOAD_ALLOWED = new Set(['image/jpeg','image/png','image/gif','image/webp']);
// Edición conjunta: el servidor solo cuida el orden (bloqueo optimista por versión). Si alguien guardó antes, responde 409
// con la versión actual y es el CLIENTE quien fusiona por bloques (ver niSave) y reintenta.
async function _notaAcceso(id, phone) {
  const { data: n } = await sb.from('notas_inicio').select('*').eq('id', id).is('deleted_at', null).maybeSingle();
  if (!n) return { err: 404 };
  if (n.user_phone === phone) return { n, dueno: true };
  const par = await parejaDe(phone);
  if (par && par.telefono === n.user_phone && n.compartida) return { n, dueno: false, par };
  return { err: 403 };
}
const _editandoPor = (n, phone) => !!(n.editando_por && n.editando_por !== phone && n.editando_hasta && new Date(n.editando_hasta) > new Date());

app.get('/api/notas-inicio', async (req, res) => {
  try {
    const { phone } = req.query;
    if (!phone) return res.status(400).json({ success: false, error: 'phone requerido' });
    const par = await parejaDe(phone);
    const [mias, suyas] = await Promise.all([
      sb.from('notas_inicio').select('*').eq('user_phone', phone).is('deleted_at', null),
      par ? sb.from('notas_inicio').select('*').eq('user_phone', par.telefono).eq('compartida', true).is('deleted_at', null) : Promise.resolve({ data: [] }),
    ]);
    if (mias.error) return res.status(400).json({ success: false, error: mias.error.message });
    const autor = /^angel$/i.test((par?.nombre || '').trim()) ? 'Ángel' : (par?.nombre || 'Tu pareja');
    const data = [...(mias.data || []).map(n => ({ ...n, editando: _editandoPor(n, phone) })),
                  ...(suyas.data || []).map(n => ({ ...n, de_pareja: true, autor, editando: _editandoPor(n, phone) }))]
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/notas-inicio', async (req, res) => {
  try {
    const { user_phone, titulo, contenido } = req.body;
    if (!user_phone) return res.status(400).json({ success: false, error: 'user_phone requerido' });
    const { data, error } = await sb.from('notas_inicio')
      .insert({ user_phone, titulo: titulo || '', contenido: contenido || '' }).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.put('/api/notas-inicio/:id', async (req, res) => {
  try {
    const { user_phone, titulo, contenido, imagenes, compartida, base_version } = req.body;
    if (!user_phone) return res.status(400).json({ success: false, error: 'user_phone requerido' });
    for (let intento = 0; intento < 3; intento++) {
      const ac = await _notaAcceso(req.params.id, user_phone);
      if (ac.err) return res.status(ac.err).json({ success: false, error: ac.err === 404 ? 'La nota ya no existe' : 'No tienes acceso a esta nota' });
      const { n, dueno } = ac;
      if ((contenido !== undefined || titulo !== undefined) && base_version !== undefined && Number(base_version) !== n.version)
        return res.status(409).json({ success: false, conflict: true, error: 'La nota cambió', data: n });
      const cont = contenido, tit = titulo;
      const d = { updated_at: new Date().toISOString(), editor: user_phone, editando_por: user_phone, editando_hasta: new Date(Date.now() + 6000).toISOString() };
      if (cont !== undefined) d.contenido = cont;
      if (tit !== undefined) d.titulo = tit;
      if (imagenes !== undefined && dueno) d.imagenes = imagenes;
      if (dueno && compartida !== undefined) d.compartida = compartida === true;
      if ((d.contenido !== undefined && d.contenido !== n.contenido) || (d.titulo !== undefined && d.titulo !== n.titulo) || d.compartida !== undefined) d.version = n.version + 1;
      const { data, error } = await sb.from('notas_inicio').update(d).eq('id', n.id).eq('version', n.version).select().maybeSingle();
      if (error) return res.status(400).json({ success: false, error: error.message });
      if (!data) continue;   // otra persona guardó en el mismo instante: se reintenta con lo último
      if (dueno && d.compartida === true && !n.compartida) {
        const par = await parejaDe(user_phone);
        if (par) pushA(par.telefono, { title: '📝 Nota compartida', body: 'Te compartieron una nota para editar juntos', tag: 'nota', url: '/?ir=notas' }, true).catch(() => {});
      }
      return res.json({ success: true, data });
    }
    res.status(409).json({ success: false, error: 'La nota cambió muchas veces seguidas; intenta de nuevo' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Latido mientras la nota está abierta: avisa "estoy editando" y trae lo nuevo si la versión cambió
app.post('/api/notas-inicio/:id/ping', async (req, res) => {
  try {
    const { phone, v } = req.body || {};
    const ac = await _notaAcceso(req.params.id, phone || '');
    if (ac.err) return res.status(ac.err).json({ success: false, error: ac.err === 404 ? 'La nota ya no existe' : 'Esta nota dejó de estar compartida' });
    const { n } = ac, otro = _editandoPor(n, phone);
    if (n.compartida) sb.from('notas_inicio').update({ editando_por: phone, editando_hasta: new Date(Date.now() + 6000).toISOString() }).eq('id', n.id).then(() => {}, () => {});
    const cambio = Number(v) !== n.version;
    res.json({ success: true, version: n.version, cambio, editando: otro, compartida: n.compartida, ...(cambio ? { titulo: n.titulo, contenido: n.contenido, updated_at: n.updated_at } : {}) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/notas-inicio/:id', async (req, res) => {
  try {
    const { user_phone } = req.body;
    const { data, error } = await sb.from('notas_inicio')
      .update({ deleted_at: new Date().toISOString() }).eq('id', req.params.id).eq('user_phone', user_phone).select('id');
    if (error) return res.status(400).json({ success: false, error: error.message });
    if (!data?.length) return res.status(403).json({ success: false, error: 'Solo quien creó la nota puede eliminarla' });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/notas-inicio/upload-url', async (req, res) => {
  try {
    const { nombre, tipo, notaId } = req.body;
    if (!nombre || !tipo || !notaId) return res.status(400).json({ error: 'nombre, tipo, notaId requeridos' });
    if (!IMG_UPLOAD_ALLOWED.has(tipo)) return res.status(400).json({ error: 'Solo imágenes (jpg, png, gif, webp)' });
    const ext = (nombre.split('.').pop()||'jpg').toLowerCase().slice(0,10);
    const path = `${notaId}/${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;
    const { data, error } = await sb.storage.from('notas-adjuntos').createSignedUploadUrl(path);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true, uploadUrl: data.signedUrl, path });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/notas-inicio/upload-confirm', async (req, res) => {
  try {
    const { path, nombre, tipo } = req.body;
    if (!path) return res.status(400).json({ error: 'path requerido' });
    const { data, error } = await sb.storage.from('notas-adjuntos').createSignedUrl(path, 315360000);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true, url: data.signedUrl, path, nombre: nombre || path.split('/').pop(), tipo: tipo || 'image/jpeg' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── WISHLIST (lista de deseos) ───────────────────────────────────────────────
// Un deseo puede estar: pendiente → agendado (programado como gasto de una quincena en
// Presupuesto, vía external_refs.budget_q) → comprado. Agendar reutiliza el mismo mecanismo
// que los gastos programados del chat: el gasto aparece en "Gastos esta quincena" de esa
// quincena y, al marcarse como pagado ahí, el deseo pasa a comprado (ver wlConciliar).
const WL_RE_QKEY = /^\d{4}-((0[1-9]|1[0-2])-[AB]|W(0[1-9]|[1-4]\d|5[0-3]))$/;
// Formas de pago de un deseo = las de "Gastos esta quincena"; WL_MEDIO las traduce al medio_pago
// de un movimiento (así el saldo de la cuenta correcta se ajusta al registrarlo).
const WL_FORMAS = ['', 'efectivo', 'tarjeta_debito', 'pluxee'];
const WL_MEDIO  = { efectivo: 'efectivo', tarjeta_debito: 'débito', pluxee: 'Pluxee' };   // valores viejos; hoy se guarda el medio oficial
// La forma de pago puesta en la tarjeta de la quincena (forma_pago_gastos, por nombre) manda sobre la del deseo.
const wlMedio = (refs, row, defs) => { const v = (refs.forma_pago_gastos || {})[row.nombre] || row.forma_pago; return medioCanon(WL_MEDIO[v] || v, defs); };

// 'YYYY-MM-A' = días 10–24; 'YYYY-MM-B' = día 25 a 9 del mes siguiente (igual que getQuincena).
function wlRangoQuincena(qKey) {
  const sr = semanaRango(qKey); if (sr) return sr;
  const [y, m, l] = qKey.split('-');
  if (l === 'A') return { from: `${y}-${m}-10`, to: `${y}-${m}-24` };
  const M = Number(m), nm = M === 12 ? 1 : M + 1, ny = M === 12 ? Number(y) + 1 : Number(y);
  return { from: `${y}-${m}-25`, to: `${ny}-${String(nm).padStart(2, '0')}-09` };
}

// Solo los campos presentes, validados: nada del cliente llega a la base sin pasar por aquí.
function wlLimpiar(b = {}) {
  const d = {};
  if (b.nombre    !== undefined) d.nombre    = String(b.nombre).trim().slice(0, 200);
  if (b.precio    !== undefined) d.precio    = Math.min(1e9, Math.max(0, Math.round((Number(b.precio) || 0) * 100) / 100));
  if (b.prioridad !== undefined) d.prioridad = ['alta', 'media', 'baja'].includes(b.prioridad) ? b.prioridad : 'media';
  if (b.categoria !== undefined) d.categoria = CATEGORIAS.includes(b.categoria) ? b.categoria : 'OTROS';
  if (b.notas     !== undefined) d.notas     = String(b.notas).slice(0, 2000);
  if (b.forma_pago !== undefined) d.forma_pago = String(b.forma_pago || '').trim().slice(0, 60);   // medio oficial (efectivo, Débito Banamex, Pluxee, Otros…)
  if (b.compartido !== undefined) d.compartido = b.compartido === true;
  if (b.enlace    !== undefined) {
    let e = String(b.enlace).trim().slice(0, 500);
    if (/^(javascript|data|vbscript):/i.test(e)) e = '';
    else if (e && !/^https?:\/\//i.test(e)) e = 'https://' + e;
    d.enlace = e;
  }
  return d;
}

async function wlGetRefs(phone) {
  const { data } = await sb.from('usuarios').select('external_refs').eq('telefono', phone).maybeSingle();
  return { ...(data?.external_refs || {}) };
}
const wlSaveRefs = (phone, refs) => sb.from('usuarios').update({ external_refs: refs }).eq('telefono', phone);

function wlEnPresupuesto(refs, qKey, wid) {
  const g = refs.budget_q?.[qKey]?.gastos;
  return Array.isArray(g) && g.some(x => x._id === 'wl-' + wid);
}
function wlQuitarDePresupuesto(refs, qKey, wid) {
  const q = refs.budget_q?.[qKey];
  if (!q || !Array.isArray(q.gastos)) return false;
  const antes = q.gastos.length;
  q.gastos = q.gastos.filter(x => x._id !== 'wl-' + wid);
  return q.gastos.length !== antes;
}
// Dónde está cada deseo en Presupuesto: id del deseo → claves (quincena o semana, ordenadas) con un gasto "wl-<id>".
// Es la verdad de a dónde se mandó el gasto, aunque el deseo apunte a otra clave (p. ej. tras "Posponer" en Gastos esta quincena).
function wlMapaPresupuesto(refs) {
  const mapa = {};
  for (const [k, q] of Object.entries(refs.budget_q || {}))
    for (const g of (Array.isArray(q?.gastos) ? q.gastos : []))
      if (typeof g?._id === 'string' && g._id.startsWith('wl-')) (mapa[g._id.slice(3)] = mapa[g._id.slice(3)] || []).push(k);
  Object.values(mapa).forEach(l => l.sort());
  return mapa;
}
// Saca el gasto del deseo de TODAS las quincenas/semanas donde esté (no solo de la que el deseo recuerda).
function wlQuitarDeTodoPresupuesto(refs, wid) {
  let quito = false;
  for (const k of wlMapaPresupuesto(refs)[wid] || []) if (wlQuitarDePresupuesto(refs, k, wid)) quito = true;
  return quito;
}
// Un gasto de Presupuesto agregado A MANO (desde "Gastos esta quincena" o por chat) que no está ligado a ningún deseo:
// ni de la Wishlist (wl-), ni un gasto fijo (gf-), ni un ingreso sembrado (pd-), ni uno recurrente por días.
const wlNombreNorm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
const wlEsManual = g => !!g && !/^(wl-|gf-|pd-)/.test(String(g._id || '')) && !(Array.isArray(g.dias) && g.dias.length) && !g.compartido_de;
// Mismo deseo = mismo nombre (sin importar mayúsculas ni acentos) y mismo monto
const wlMismoDeseo = (g, row) => wlEsManual(g) && wlNombreNorm(g.descripcion) === wlNombreNorm(row.nombre) && Math.abs((Number(g.monto) || 0) - (Number(row.precio) || 0)) < 0.5;
function wlPonerEnPresupuesto(refs, qKey, row) {
  if (!refs.budget_q) refs.budget_q = {};
  const q = refs.budget_q[qKey] || (refs.budget_q[qKey] = { gastos: [], ingresos: [] });
  if (!Array.isArray(q.gastos)) q.gastos = [];
  const item = { _id: 'wl-' + row.id, descripcion: row.nombre, monto: Number(row.precio) || 0, categoria: row.categoria, forma_pago: row.forma_pago || '', comentarios: 'Wishlist' };
  let i = q.gastos.findIndex(x => x._id === item._id);
  if (i < 0) i = q.gastos.findIndex(g => wlMismoDeseo(g, row));   // ya estaba a mano en esa quincena: se liga en vez de duplicarlo
  if (i >= 0) q.gastos[i] = { ...q.gastos[i], ...item }; else q.gastos.push(item);
}

// Movimientos "[Ppto] nombre" de la quincena: así queda marcado un gasto agendado en "Gastos esta quincena".
async function wlPagosQ(phone, r) {
  const { from, to } = wlRangoQuincena(r.quincena_key);
  const { data } = await sb.from('movimientos').select('*')
    .eq('user_phone', phone).eq('tipo', 'GASTO').eq('concepto', '[Ppto] ' + r.nombre)
    .is('deleted_at', null).gte('fecha', from).lte('fecha', to);
  return data || [];
}

// Pone al día los deseos con su gasto en Presupuesto. El gasto "wl-<id>" de Presupuesto manda: si el deseo apunta a una
// quincena pero su gasto se movió a otra (Posponer en "Gastos esta quincena"), se re-liga en vez de soltarlo; y si el gasto
// sigue en Presupuesto pero el deseo figuraba como pendiente (quedó huérfano), vuelve a verse como agendado.
//  · agendado y su gasto ya no está en ninguna quincena → pendiente
//  · agendado y ya se marcó pagado en esa quincena ("[Ppto] nombre") → comprado (tachado)
//  · comprado desde la quincena y luego se desmarcó ahí → vuelve a agendado
async function wlConciliar(phone, rows) {
  if (!rows.length) return rows;
  const refs = await wlGetRefs(phone), mapa = wlMapaPresupuesto(refs);

  // 1) Deseo pendiente cuyo gasto ya está en Presupuesto agregado a mano (mismo nombre y monto, sin ligar): se liga.
  //    Si el mismo gasto aparece en varias quincenas no se adivina cuál es: se deja como está.
  const adopciones = [];
  for (const r of rows) {
    if (r.estado !== 'pendiente' || !(Number(r.precio) > 0) || mapa[r.id]) continue;
    const hallados = [];
    for (const [k, q] of Object.entries(refs.budget_q || {}))
      (Array.isArray(q?.gastos) ? q.gastos : []).forEach(g => { if (wlMismoDeseo(g, r)) hallados.push({ k, g }); });
    if (hallados.length !== 1) continue;
    adopciones.push({ ...hallados[0], idAntes: hallados[0].g._id, descAntes: hallados[0].g.descripcion, wid: r.id, nombre: r.nombre });
  }
  if (adopciones.length) {
    for (const a of adopciones) { a.g._id = 'wl-' + a.wid; a.g.descripcion = a.nombre; (mapa[a.wid] = mapa[a.wid] || []).push(a.k); }   // mismo nombre exacto: así "[Ppto] nombre" siempre coincide
    const rs = await wlSaveRefs(phone, refs);
    if (rs.error) { for (const a of adopciones) { a.g._id = a.idAntes; a.g.descripcion = a.descAntes; delete mapa[a.wid]; } }   // no se pudo guardar: todo queda como estaba
  }

  // Clave donde vive de verdad el gasto del deseo: la suya si está ahí; si no, la siguiente que lo tenga (o la primera)
  const vive = r => {
    const ks = mapa[r.id] || [];
    if (r.quincena_key && ks.includes(r.quincena_key)) return r.quincena_key;
    return (r.quincena_key && ks.find(k => k >= r.quincena_key)) || ks[0] || null;
  };
  const cand = [];
  for (const r of rows) {
    if (r.estado === 'comprado' && !r.quincena_key) continue;   // comprado por fuera de la agenda: no se toca
    const k = vive(r);
    if (k || ((r.estado === 'agendado' || r.estado === 'comprado') && r.quincena_key)) cand.push({ r, k });
  }
  if (!cand.length) return rows;
  const conK = cand.filter(c => c.k);
  let pagos = [];
  if (conK.length) {
    const rangos = conK.map(c => wlRangoQuincena(c.k));
    const desde = rangos.reduce((a, x) => (x.from < a ? x.from : a), '9999-12-31'), hasta = rangos.reduce((a, x) => (x.to > a ? x.to : a), '0000-01-01');
    const { data } = await sb.from('movimientos').select('concepto, fecha').eq('user_phone', phone).eq('tipo', 'GASTO')
      .in('concepto', [...new Set(conK.map(c => '[Ppto] ' + c.r.nombre))]).is('deleted_at', null).gte('fecha', desde).lte('fecha', hasta);
    pagos = data || [];
  }
  const cambios = [];
  for (const { r, k } of cand) {
    let cambio = null;
    if (!k) {
      if (r.estado === 'agendado') cambio = { estado: 'pendiente', quincena_key: null };
    } else {
      const { from, to } = wlRangoQuincena(k);
      const pagado = pagos.some(p => p.concepto === '[Ppto] ' + r.nombre && p.fecha >= from && p.fecha <= to);
      const c = {};
      if (k !== r.quincena_key) c.quincena_key = k;
      // Lo editado directo en "Gastos esta quincena" (nombre, monto, categoría) se refleja en el deseo agendado
      const bi = ((refs.budget_q || {})[k]?.gastos || []).find(g => g._id === 'wl-' + r.id);
      if (bi && r.estado !== 'comprado') {
        const d = wlLimpiar({ nombre: bi.descripcion, precio: Number(bi.monto) > 0 ? bi.monto : undefined, categoria: bi.categoria || undefined });
        if (d.nombre && d.nombre !== r.nombre) c.nombre = d.nombre;
        if (d.precio !== undefined && Math.abs(d.precio - (Number(r.precio) || 0)) >= 0.005) c.precio = d.precio;
        if (d.categoria && d.categoria !== r.categoria) c.categoria = d.categoria;
      }
      let estado = r.estado;
      if (estado === 'pendiente') { estado = 'agendado'; c.estado = 'agendado'; }
      if (estado === 'agendado' && pagado)   { c.estado = 'comprado'; c.comprado_at = new Date().toISOString(); }
      if (estado === 'comprado' && !pagado)  { c.estado = 'agendado'; c.comprado_at = null; }
      if (Object.keys(c).length) cambio = c;
    }
    if (cambio) {
      cambios.push(sb.from('wishlist').update({ ...cambio, updated_at: new Date().toISOString() }).eq('id', r.id));
      Object.assign(r, cambio);
    }
  }
  await Promise.all(cambios);
  return rows;
}

const wlFila = (id, phone) => sb.from('wishlist').select('*').eq('id', id).eq('user_phone', phone).is('deleted_at', null).maybeSingle();

app.get('/api/wishlist', async (req, res) => {
  try {
    const { phone } = req.query;
    if (!phone) return res.status(400).json({ success: false, error: 'phone requerido' });
    const [{ data, error }, par] = await Promise.all([
      sb.from('wishlist').select('*').eq('user_phone', phone).is('deleted_at', null).order('orden', { ascending: false }).order('created_at', { ascending: false }),
      req.query.par ? wlCompartidosDe(phone) : Promise.resolve(undefined),
    ]);
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data: await wlConciliar(phone, data || []), ...(par ? { par } : {}) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Deseos que la PAREJA marcó como compartidos. Solo lectura; el servidor decide quién es la pareja
// (nunca se acepta un teléfono de otro usuario), así que solo se ve lo que ella eligió compartir.
const WL_PUBLICO = 'id,nombre,precio,prioridad,categoria,enlace,notas,estado,comprado_at,created_at';
async function wlCompartidosDe(phone) {
  const par = await parejaDe(phone);
  if (!par) return { de: '', data: [], copiados: [] };
  const { data, error } = await sb.from('wishlist').select(WL_PUBLICO + ',quincena_key')
    .eq('user_phone', par.telefono).eq('compartido', true).is('deleted_at', null)
    .order('created_at', { ascending: false });
  if (error) throw new Error(error.message);
  const ids = (data || []).map(r => r.id);
  const [rows, { data: mias }] = await Promise.all([
    wlConciliar(par.telefono, data || []),   // "comprado" al día, como lo ve su dueña
    ids.length ? sb.from('wishlist').select('origen_id').eq('user_phone', phone).is('deleted_at', null).in('origen_id', ids) : Promise.resolve({ data: [] }),
  ]);
  return { de: par.nombre || '', data: rows.map(({ quincena_key, ...r }) => r), copiados: (mias || []).map(m => m.origen_id) };
}
app.get('/api/wishlist/compartidos', async (req, res) => {
  try {
    const { phone } = req.query;
    if (!phone) return res.status(400).json({ success: false, error: 'phone requerido' });
    res.json({ success: true, ...(await wlCompartidosDe(phone)) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/wishlist/:id/copiar', async (req, res) => {
  try {
    const { user_phone } = req.body;
    if (!user_phone) return res.status(400).json({ success: false, error: 'user_phone requerido' });
    const par = await parejaDe(user_phone);
    if (!par) return res.status(404).json({ success: false, error: 'No hay pareja registrada' });
    const { data: src } = await sb.from('wishlist').select('*').eq('id', req.params.id).eq('user_phone', par.telefono)
      .eq('compartido', true).is('deleted_at', null).maybeSingle();
    if (!src) return res.status(404).json({ success: false, error: 'Ese deseo ya no está compartido' });
    const { data: ya } = await sb.from('wishlist').select('id').eq('user_phone', user_phone).eq('origen_id', src.id).is('deleted_at', null).limit(1);
    if (ya?.length) return res.status(409).json({ success: false, error: 'Ya está en tu lista' });
    const { data, error } = await sb.from('wishlist').insert({
      user_phone, origen_id: src.id, nombre: src.nombre, precio: src.precio, prioridad: src.prioridad,
      categoria: src.categoria, enlace: src.enlace, notas: src.notas,
    }).select().single();
    if (error || !data?.id) return res.status(400).json({ success: false, error: error?.message || 'No se pudo copiar' });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/wishlist', async (req, res) => {
  try {
    const { user_phone } = req.body;
    if (!user_phone) return res.status(400).json({ success: false, error: 'user_phone requerido' });
    const d = wlLimpiar(req.body);
    if (!d.nombre) return res.status(400).json({ success: false, error: 'Escribe qué deseas' });
    const { data, error } = await sb.from('wishlist').insert({ user_phone, ...d }).select().single();
    if (error || !data?.id) return res.status(400).json({ success: false, error: error?.message || 'No se pudo guardar el deseo' });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.put('/api/wishlist/:id', async (req, res) => {
  try {
    const { user_phone, estado } = req.body;
    if (!user_phone) return res.status(400).json({ success: false, error: 'user_phone requerido' });
    const { data: row } = await wlFila(req.params.id, user_phone);
    if (!row) return res.status(404).json({ success: false, error: 'Deseo no encontrado' });
    const d = wlLimpiar(req.body);
    if (d.nombre === '') delete d.nombre;   // un deseo nunca se queda sin nombre
    let refs = null, refsCambiaron = false;

    // Estado manual: solo pendiente/comprado. "agendado" únicamente por /agendar.
    if ((estado === 'pendiente' || estado === 'comprado') && estado !== row.estado) {
      d.estado = estado;
      d.comprado_at = estado === 'comprado' ? new Date().toISOString() : null;
      // Con quincena_key hay gasto presupuestado: agendado, o ya pagado y conciliado como comprado.
      refs = await wlGetRefs(user_phone);
      refsCambiaron = wlQuitarDeTodoPresupuesto(refs, row.id);
      d.quincena_key = null;
    } else if (row.estado === 'agendado' && row.quincena_key && (d.nombre !== undefined || d.precio !== undefined || d.categoria !== undefined || d.forma_pago !== undefined)) {
      // Lo agendado vive en Presupuesto: mantenerlo igual al deseo editado.
      refs = await wlGetRefs(user_phone);
      if (wlEnPresupuesto(refs, row.quincena_key, row.id)) { wlPonerEnPresupuesto(refs, row.quincena_key, { ...row, ...d }); refsCambiaron = true; }
    }
    if (refsCambiaron) { const r = await wlSaveRefs(user_phone, refs); if (r.error) return res.status(400).json({ success: false, error: r.error.message }); }
    const { data, error } = await sb.from('wishlist').update({ ...d, updated_at: new Date().toISOString() })
      .eq('id', row.id).eq('user_phone', user_phone).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/wishlist/:id', async (req, res) => {
  try {
    const { user_phone } = req.body;
    if (!user_phone) return res.status(400).json({ success: false, error: 'user_phone requerido' });
    const { data: row } = await wlFila(req.params.id, user_phone);
    if (!row) return res.json({ success: true });
    {
      const refs = await wlGetRefs(user_phone);
      if (wlQuitarDeTodoPresupuesto(refs, row.id)) await wlSaveRefs(user_phone, refs);
    }
    const { error } = await sb.from('wishlist').update({ deleted_at: new Date().toISOString() }).eq('id', row.id).eq('user_phone', user_phone);
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/wishlist/:id/agendar', async (req, res) => {
  try {
    const { user_phone, qKey } = req.body;
    if (!user_phone) return res.status(400).json({ success: false, error: 'user_phone requerido' });
    if (!WL_RE_QKEY.test(String(qKey || ''))) return res.status(400).json({ success: false, error: 'Quincena inválida' });
    const { data: row } = await wlFila(req.params.id, user_phone);
    if (!row) return res.status(404).json({ success: false, error: 'Deseo no encontrado' });
    if (row.estado === 'comprado') return res.status(400).json({ success: false, error: 'Ya está comprado: reábrelo para agendarlo de nuevo' });
    if (!(Number(row.precio) > 0)) return res.status(400).json({ success: false, error: 'Ponle un precio antes de agendarlo' });
    const refs = await wlGetRefs(user_phone);
    for (const k of wlMapaPresupuesto(refs)[row.id] || []) if (k !== qKey) wlQuitarDePresupuesto(refs, k, row.id);   // un deseo vive en UNA sola quincena
    wlPonerEnPresupuesto(refs, qKey, row);
    const r = await wlSaveRefs(user_phone, refs);
    if (r.error) return res.status(400).json({ success: false, error: r.error.message });
    const { data, error } = await sb.from('wishlist').update({ estado: 'agendado', quincena_key: qKey, updated_at: new Date().toISOString() })
      .eq('id', row.id).eq('user_phone', user_phone).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    await writeAuditLog(user_phone, 'wishlist', 'agendar', row.id, row, data, 'web', row.nombre);
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/wishlist/:id/desagendar', async (req, res) => {
  try {
    const { user_phone } = req.body;
    if (!user_phone) return res.status(400).json({ success: false, error: 'user_phone requerido' });
    const { data: row } = await wlFila(req.params.id, user_phone);
    if (!row) return res.status(404).json({ success: false, error: 'Deseo no encontrado' });
    {
      const refs = await wlGetRefs(user_phone);
      if (wlQuitarDeTodoPresupuesto(refs, row.id)) await wlSaveRefs(user_phone, refs);
    }
    const { data, error } = await sb.from('wishlist').update({ estado: row.estado === 'agendado' ? 'pendiente' : row.estado, quincena_key: null, updated_at: new Date().toISOString() })
      .eq('id', row.id).eq('user_phone', user_phone).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Casilla de la tarjeta: tachar / destachar. Si el deseo está agendado en una quincena que ya
// empezó, marcarlo equivale a palomearlo en "Gastos esta quincena" (registra el "[Ppto] nombre"
// con su forma de pago) y desmarcarlo borra ese registro: los dos lados quedan siempre iguales.
// Sin quincena (o una quincena futura) solo cambia el estado, no mueve dinero.
app.post('/api/wishlist/:id/check', async (req, res) => {
  try {
    const { user_phone, hecho } = req.body;
    if (!user_phone) return res.status(400).json({ success: false, error: 'user_phone requerido' });
    const { data: row } = await wlFila(req.params.id, user_phone);
    if (!row) return res.status(404).json({ success: false, error: 'Deseo no encontrado' });
    const refs  = row.quincena_key ? await wlGetRefs(user_phone) : null;
    const ligado = !!(row.quincena_key && wlEnPresupuesto(refs, row.quincena_key, row.id));   // wlConciliar ya re-ligó el deseo a donde esté su gasto
    const ahora = new Date().toISOString();
    let d, movimiento = null;
    if (hecho) {
      if (row.estado === 'comprado') return res.json({ success: true, data: row });
      d = { estado: 'comprado', comprado_at: ahora };
      const { from, to } = ligado ? wlRangoQuincena(row.quincena_key) : {};
      if (ligado && hoy() >= from) {
        if (!(Number(row.precio) > 0)) return res.status(400).json({ success: false, error: 'Ponle un precio para marcarlo como pagado' });
        if (!(await wlPagosQ(user_phone, row)).length) {
          const medioWl = wlMedio(refs, row, await cuentasDefPorTelefono(user_phone));
          const { data, error } = await conReintentos(() => sb.from('movimientos').insert({
            user_phone, tipo: 'GASTO', categoria: row.categoria || 'OTROS', concepto: '[Ppto] ' + row.nombre, descripcion: '',
            monto: Number(row.precio), medio_pago: medioWl, fecha: hoy() <= to ? hoy() : to, comentarios: 'Wishlist',
          }).select().single());
          if (error || !data?.id) return res.status(400).json({ success: false, error: error?.message || 'No se pudo registrar el gasto' });
          movimiento = data;
          await aplicarImpactoCuentas(user_phone, null, data);
          await writeAuditLog(user_phone, 'movimientos', 'crear', data.id, null, data, 'web', `wishlist: ${row.nombre}`);
        }
      } else if (ligado) {
        // Quincena futura: ya se consiguió, deja de ser un gasto pendiente de esa quincena.
        wlQuitarDePresupuesto(refs, row.quincena_key, row.id);
        const r = await wlSaveRefs(user_phone, refs);
        if (r.error) return res.status(400).json({ success: false, error: r.error.message });
        d.quincena_key = null;
      }
    } else {
      if (row.estado !== 'comprado') return res.json({ success: true, data: row });
      d = { estado: ligado ? 'agendado' : 'pendiente', comprado_at: null };
      if (ligado) {
        for (const m of await wlPagosQ(user_phone, row)) {
          const { error } = await sb.from('movimientos').delete().eq('id', m.id).eq('user_phone', user_phone);
          if (error) return res.status(400).json({ success: false, error: error.message });
          await aplicarImpactoCuentas(user_phone, m, null);
          await writeAuditLog(user_phone, 'movimientos', 'eliminar', m.id, m, null, 'web', `wishlist: ${row.nombre}`);
        }
      } else d.quincena_key = null;
    }
    const { data, error } = await sb.from('wishlist').update({ ...d, updated_at: ahora })
      .eq('id', row.id).eq('user_phone', user_phone).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data, movimiento });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Comprar: marca el deseo como comprado y, si se pide, registra el gasto real (con su medio de
// pago, así Efectivo/Pluxee/etc. se descuentan igual que cualquier otro movimiento).
app.post('/api/wishlist/:id/comprar', async (req, res) => {
  try {
    const { user_phone, registrar, medio_pago } = req.body;
    if (!user_phone) return res.status(400).json({ success: false, error: 'user_phone requerido' });
    const { data: row } = await wlFila(req.params.id, user_phone);
    if (!row) return res.status(404).json({ success: false, error: 'Deseo no encontrado' });
    if (row.estado === 'comprado') return res.status(400).json({ success: false, error: 'Ya estaba marcado como comprado' });
    let mov = null;
    if (registrar) {
      if (!(Number(row.precio) > 0)) return res.status(400).json({ success: false, error: 'Ponle un precio para registrar el gasto' });
      const medio = mediosDe(await cuentasDefPorTelefono(user_phone)).includes(medio_pago) ? medio_pago : 'efectivo';
      const { data, error } = await conReintentos(() => sb.from('movimientos').insert({
        user_phone, tipo: 'GASTO', categoria: row.categoria, concepto: row.nombre, descripcion: '',
        monto: Number(row.precio), medio_pago: medio, fecha: hoy(), comentarios: 'Wishlist',
      }).select().single());
      if (error || !data?.id) return res.status(400).json({ success: false, error: error?.message || 'No se pudo registrar el gasto' });
      mov = data;
      await aplicarImpactoCuentas(user_phone, null, data);
      await writeAuditLog(user_phone, 'movimientos', 'crear', data.id, null, data, 'web', `wishlist: ${row.nombre}`);
    }
    {
      const refs = await wlGetRefs(user_phone);
      if (wlQuitarDeTodoPresupuesto(refs, row.id)) await wlSaveRefs(user_phone, refs);
    }
    const { data, error } = await sb.from('wishlist').update({ estado: 'comprado', quincena_key: null, comprado_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', row.id).eq('user_phone', user_phone).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data, movimiento: mov });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── ASESOR LOCAL (funciona SIN IA) ───────────────────────────────────────────
// Si Gemini (o cualquier IA) no responde, el chat sigue funcionando como asesor: registra y borra
// movimientos, maneja la Wishlist, da estadísticas y recomendaciones calculadas directo de la base.
// Todo es determinista: solo confirma lo que la base devolvió (ver feedback "Chat IA sin mentiras").
const _anrm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
const _amoney = n => (n < 0 ? '−' : '') + fmt(Math.abs(n));
const _anum = s => { const n = parseFloat(String(s).replace(/[$\s]/g, '').replace(/,(?=\d{3}\b)/g, '')); return isFinite(n) ? n : null; };
const _aiso = d => d.toISOString().slice(0, 10);

function _asRango(t) {
  const hs = hoy(), d = new Date(hs + 'T12:00:00'), y = d.getFullYear(), mm = String(d.getMonth() + 1).padStart(2, '0');
  if (/\bhoy\b/.test(t)) return { from: hs, to: hs, label: 'hoy' };
  if (/\bayer\b/.test(t)) { const x = new Date(d); x.setDate(x.getDate() - 1); return { from: _aiso(x), to: _aiso(x), label: 'ayer' }; }
  if (/semana pasada|semana anterior/.test(t)) {
    const l = new Date(d); l.setDate(l.getDate() - ((l.getDay() + 6) % 7) - 7); const dm = new Date(l); dm.setDate(dm.getDate() + 6);
    return { from: _aiso(l), to: _aiso(dm), label: 'la semana pasada' };
  }
  if (/\bsemana\b/.test(t)) { const l = new Date(d); l.setDate(l.getDate() - ((l.getDay() + 6) % 7)); return { from: _aiso(l), to: hs, label: 'esta semana' }; }
  if (/quincena pasada|quincena anterior/.test(t)) {
    const q = getQuincena(hs), x = new Date(q.inicio + 'T12:00:00'); x.setDate(x.getDate() - 1);
    const p = getQuincena(_aiso(x)); return { from: p.inicio, to: p.fin, label: labelQuincena(p.key) };
  }
  if (/mes pasado|mes anterior/.test(t)) {
    const p = new Date(y, d.getMonth() - 1, 1), u = new Date(y, d.getMonth(), 0);
    return { from: `${p.getFullYear()}-${String(p.getMonth() + 1).padStart(2, '0')}-01`, to: `${u.getFullYear()}-${String(u.getMonth() + 1).padStart(2, '0')}-${String(u.getDate()).padStart(2, '0')}`, label: 'el mes pasado' };
  }
  if (/\b(mes|mensual)\b/.test(t)) return { from: `${y}-${mm}-01`, to: hs, label: 'este mes' };
  if (/\b(ano|anual)\b/.test(t)) return { from: `${y}-01-01`, to: hs, label: 'este año' };
  const q = getQuincena(hs);
  return { from: q.inicio, to: q.fin, label: 'esta quincena' };
}

async function _asDatos(phone) {
  const d = new Date(hoy() + 'T12:00:00'); d.setMonth(d.getMonth() - 13);
  const [{ data: movs }, { data: u }] = await Promise.all([
    sb.from('movimientos').select('id,tipo,monto,categoria,concepto,comentarios,medio_pago,fecha,created_at')
      .eq('user_phone', phone).is('deleted_at', null).gte('fecha', _aiso(d)).lte('fecha', hoy()).limit(5000),
    sb.from('usuarios').select('external_refs, nombre, role').eq('telefono', phone).maybeSingle(),
  ]);
  const refs = u?.external_refs || {};
  return { movs: (movs || []).map(m => ({ ...m, monto: Number(m.monto) || 0 })), refs, nombre: u?.nombre || '', defs: cuentasDefDe(refs, u?.role) };
}
const _asEsAhorro = m => /\bahorro\b/i.test(m.concepto || '') || /\bahorro\b/i.test(m.comentarios || '');
const _asSum = a => a.reduce((s, m) => s + (m.monto || 0), 0);
const _asEn = (movs, r) => movs.filter(m => m.fecha >= r.from && m.fecha <= r.to);

// Sobrante real acumulado de quincenas cerradas desde refs.remanente_desde (mismo criterio que la app).
function _asRemanente(D) {
  const actual = getQuincena(hoy());
  let q = getQuincena(D.refs.remanente_desde || actual.inicio), rem = 0;
  for (let i = 0; i < 48 && q.key !== actual.key && q.inicio < actual.inicio; i++) {
    const m = _asEn(D.movs, { from: q.inicio, to: q.fin });
    rem = Math.max(0, rem + _asSum(m.filter(x => x.tipo === 'INGRESO')) - _asSum(m.filter(x => x.tipo === 'GASTO')));
    q = siguienteQuincena(q);
  }
  return Math.round(rem * 100) / 100;
}

function _asAyuda(sinIA) {
  return `${sinIA ? '⚠️ La IA no está disponible ahorita, pero sigo funcionando como tu asesor. ' : ''}Puedo ayudarte con:
• *Registrar*: "gasté 120 en tacos con débito", "me pagaron 14200 de sueldo", varias líneas a la vez
• *Borrar*: "borra el último gasto", "elimina el gasto de tacos", "deshacer"
• *Wishlist*: "agrega a mi wishlist audífonos 1500", "quita audífonos de la wishlist", "mi wishlist"
• *Estadísticas*: "¿cuánto gasté en comida este mes?", "¿cómo voy?", "¿en qué gasto más?", "mis saldos"
• *Consejos*: "dame recomendaciones"
• *Preguntas frecuentes*: "¿cuánto he gastado con Alicia por quincena?", "¿qué me falta pagar?", "¿me alcanza para 1500?", "compara esta quincena con la pasada", "¿cómo voy a cerrar el mes?", "¿cuánto he ahorrado?", "mis suscripciones", "gastos hormiga", "¿cuánto debo?"`;
}

// Gastos/ingresos que se pueden registrar sin IA. Devuelve items de executeDbAction o null.
function _asItemsRegistro(text, defs) {
  const hs = hoy();
  const batch = tryParseBatch(text, hs, defs);
  if (batch?.items?.length) return batch.items;
  const t = text.trim();
  let m;
  const SPEND = /^(?:hoy\s+)?(?:gast[eé]|pagu[eé]|compr[eé])\s+\$?\s*([\d.,]+)\s+(?:en|de|por)\s+(.+?)(?:\s+con\s+(.+))?$/i;
  if ((m = t.match(SPEND))) {
    const monto = _anum(m[1]); if (!monto) return null;
    const medio = m[3] ? (/(pluxee|vales)/i.test(m[3]) ? 'Pluxee' : /banamex/i.test(m[3]) ? 'Débito Banamex' : /revolut/i.test(m[3]) ? 'Débito Revolut' : /d[eé]bito|tarjeta/i.test(m[3]) ? 'débito' : /transfer/i.test(m[3]) ? 'transferencia' : 'efectivo') : 'efectivo';
    return [{ tabla: 'movimientos', accion: 'crear', datos: { tipo: 'GASTO', categoria: 'OTROS', concepto: m[2].trim(), monto, medio_pago: medio, fecha: hs } }];
  }
  const INC = /^(?:me\s+(?:pagaron|depositaron|transfirieron|dieron|lleg[oó]|llegaron)|recib[ií]|cobr[eé]|ingres[eé]|ingreso\s+de|entr[oó]|llegaron)\s+(?:(?:el|la|los|las|mi)\s+)?(?:\w+\s+)?\$?\s*([\d.,]+)(?:\s+(?:de|del|por|en)\s+(.+))?$/i;
  if ((m = t.match(INC))) {
    const monto = _anum(m[1]); if (!monto) return null;
    const desc = (m[2] || (/\bvales\b/i.test(t) ? 'Vales' : /sueldo|quincena|n[oó]mina/i.test(t) ? 'Sueldo' : 'Ingreso')).trim();
    const medio = /(pluxee|vales)/i.test(t) ? 'Pluxee' : /efectivo/i.test(t) ? 'efectivo' : 'transferencia';
    return [{ tabla: 'movimientos', accion: 'crear', datos: { tipo: 'INGRESO', categoria: 'Ingresos', concepto: desc.charAt(0).toUpperCase() + desc.slice(1), monto, medio_pago: medio, fecha: hs } }];
  }
  return null;
}

async function _asBorrar(phone, text, t) {
  if (/^(deshacer|deshaz|undo)\b/.test(t)) return await undoLastAction(phone);
  const tipo = /\bingreso/.test(t) ? 'INGRESO' : /\bgasto/.test(t) ? 'GASTO' : null;
  let q = sb.from('movimientos').select('id,tipo,monto,concepto,fecha,created_at').eq('user_phone', phone).is('deleted_at', null).order('created_at', { ascending: false }).limit(200);
  if (tipo) q = q.eq('tipo', tipo);
  const { data: rows } = await q;
  if (!rows?.length) return '❌ No encontré movimientos para borrar.';
  let obj = null;
  if (/\b(ultimo|ultima)\b/.test(t)) obj = rows[0];
  else {
    const monto = (t.match(/\b(\d+(?:\.\d+)?)\b/) || [])[1];
    const term = t.replace(/\b(borra|borrar|elimina|eliminar|quita|quitar|el|la|los|las|un|una|de|del|gasto|ingreso|movimiento|registro|por|\d+(?:\.\d+)?)\b/g, ' ').replace(/\s+/g, ' ').trim();
    if (!term && !monto) return '¿Cuál borro? Dime "borra el último gasto" o "elimina el gasto de tacos".';
    const cand = rows.filter(r => (!term || _anrm(r.concepto).includes(term)) && (!monto || Number(r.monto) === Number(monto)));
    if (!cand.length) return `❌ No encontré un movimiento que coincida con "${term || monto}". No borré nada.`;
    obj = cand[0];
  }
  const res = await executeDbAction(phone, { tabla: 'movimientos', accion: 'eliminar', id: obj.id, texto_original: text }, 'web');
  if (String(res).startsWith('❌')) return res;
  return `🗑️ Borré: ${obj.tipo === 'INGRESO' ? 'ingreso' : 'gasto'} "${obj.concepto || '—'}" de ${fmt(obj.monto)} (${obj.fecha}). Escribe *deshacer* si fue un error.`;
}

async function _asWishlist(phone, text, t) {
  const quitar = /\b(quita|quitar|elimina|eliminar|borra|borrar|saca|sacar)\b/.test(t);
  const listar = /\b(muestra|mostrar|ver|mira|cual|cuales|que hay|lista|mi|mis)\b/.test(t) && !/\d/.test(t) && !quitar;
  const repartir = /\b(reparte|repartir|distribuye|distribuir|agenda|agendar|acomoda)\b/.test(t);
  const { data: rows } = await sb.from('wishlist').select('*').eq('user_phone', phone).is('deleted_at', null).order('created_at', { ascending: false });
  const vivos = (rows || []).filter(r => r.estado !== 'comprado');

  if (quitar) {
    const term = t.replace(/\b(quita|quitar|elimina|eliminar|borra|borrar|saca|sacar|de|del|la|el|mi|wish\s*list|lista de deseos)\b/g, ' ').replace(/\s+/g, ' ').trim();
    const cand = vivos.filter(r => term && _anrm(r.nombre).includes(term));
    if (!cand.length) return `❌ No encontré "${term}" en tu Wishlist. No borré nada.`;
    if (cand.length > 1) return `Encontré ${cand.length}: ${cand.map(c => `"${c.nombre}"`).join(', ')}. ¿Cuál quito? Escribe el nombre completo.`;
    const row = cand[0];
    { const refs = await wlGetRefs(phone); if (wlQuitarDeTodoPresupuesto(refs, row.id)) await wlSaveRefs(phone, refs); }
    const { error } = await sb.from('wishlist').update({ deleted_at: new Date().toISOString() }).eq('id', row.id).eq('user_phone', phone);
    if (error) return `❌ No pude quitarlo: ${error.message}`;
    return `🗑️ Quité "${row.nombre}" de tu Wishlist${row.quincena_key ? ` (y de ${labelQuincena(row.quincena_key)} en Presupuesto)` : ''}.`;
  }

  const items = parseWishlist(text) || (() => {
    const m = text.match(/(?:agrega|agregar|anota|anotar|añade|añadir|pon|mete)\s+(?:a|en)\s+(?:mi\s+)?(?:wish\s*list|lista de deseos)\s*:?\s*(.+)$/i)
          || text.match(/(?:agrega|agregar|anota|añade|pon|mete)\s+(.+?)\s+(?:a|en)\s+(?:mi\s+)?(?:wish\s*list|lista de deseos)$/i);
    if (!m) return null;
    return m[1].replace(/(\d),(?=\d{3}\b)/g, '$1').split(/,|;|\n| y (?=[^\d]*\d)/).map(s => s.trim()).filter(Boolean).map(l => {
      const mm = l.match(/^(.*?)[\s:–-]*\$?\s*(\d[\d.]*)\s*(?:pesos|mxn)?$/i);
      return mm ? { descripcion: mm[1].trim(), monto: parseFloat(mm[2]) } : { descripcion: l, monto: 0 };
    }).filter(x => x.descripcion);
  })();

  if (items && items.length) {
    const nuevos = [];
    for (const it of items) {
      const d = wlLimpiar({ nombre: it.descripcion, precio: it.monto, categoria: it.categoria || 'Personales' });
      if (!d.nombre) continue;
      const { data, error } = await sb.from('wishlist').insert({ user_phone: phone, ...d }).select().single();
      if (error || !data?.id) return `❌ No pude agregar "${d.nombre}" a tu Wishlist${nuevos.length ? ` (sí agregué: ${nuevos.map(n => n.nombre).join(', ')})` : ''}. ${error?.message || ''}`;
      nuevos.push(data);
    }
    let out = `🎁 Agregué ${nuevos.length} a tu Wishlist:\n${nuevos.map(n => `  • ${n.nombre}${Number(n.precio) ? ` — ${fmt(n.precio)}` : ' — sin precio'}`).join('\n')}`;
    if (repartir) out += '\n\n' + await _asRepartirWishlist(phone, nuevos);
    else out += '\n_Ábrela con el 🎁 de Inicio para agendarlos en una quincena._';
    return out;
  }
  if (repartir) return await _asRepartirWishlist(phone, vivos.filter(r => r.estado === 'pendiente'));
  if (listar || /wish\s*list|lista de deseos/.test(t)) {
    if (!rows?.length) return '🎁 Tu Wishlist está vacía. Agrega algo: "agrega a mi wishlist audífonos 1500".';
    const tot = e => (rows || []).filter(r => r.estado === e).reduce((a, r) => a + Number(r.precio || 0), 0);
    return `🎁 *Tu Wishlist*\n${vivos.map(r => `  • ${r.nombre}${Number(r.precio) ? ` — ${fmt(r.precio)}` : ''}${r.estado === 'agendado' ? ` (📅 ${labelQuincena(r.quincena_key)})` : ''}`).join('\n') || '  (todo comprado)'}\nPendiente ${fmt(tot('pendiente'))} · Agendado ${fmt(tot('agendado'))} · Comprado ${fmt(tot('comprado'))}`;
  }
  return null;
}

// Reparte deseos pendientes en las próximas quincenas sin pasar del 80% de lo libre (mismo
// criterio de siempre) y los deja AGENDADOS en el módulo Wishlist + Presupuesto.
async function _asRepartirWishlist(phone, pendientes) {
  const conPrecio = pendientes.filter(r => Number(r.precio) > 0);
  if (!conPrecio.length) return 'No hay deseos pendientes con precio para repartir.';
  const refs = await wlGetRefs(phone);
  const { plan, sinAcomodar } = planearWishlist(refs, conPrecio.map(r => ({ ...r, monto: Number(r.precio), descripcion: r.nombre })), siguienteQuincena(getQuincena(hoy())));
  for (const p of plan) for (const it of p.items) wlPonerEnPresupuesto(refs, p.qKey, it);
  const { error } = await wlSaveRefs(phone, refs);
  if (error) return `❌ No pude agendarlos: ${error.message}`;
  for (const p of plan) for (const it of p.items)
    await sb.from('wishlist').update({ estado: 'agendado', quincena_key: p.qKey, updated_at: new Date().toISOString() }).eq('id', it.id).eq('user_phone', phone);
  let out = plan.length ? `📅 Los agendé así:\n${plan.map(p => `  • ${labelQuincena(p.qKey)}: ${p.items.map(i => i.nombre).join(', ')}`).join('\n')}` : '';
  if (sinAcomodar.length) out += `${out ? '\n' : ''}⚠️ Sin espacio en las próximas quincenas: ${sinAcomodar.map(i => i.nombre).join(', ')} (siguen pendientes).`;
  return out;
}

async function _asEstadistica(phone, t) {
  const D = await _asDatos(phone);
  const r = _asRango(t);
  const en = _asEn(D.movs, r);
  const gas = en.filter(m => m.tipo === 'GASTO'), ing = en.filter(m => m.tipo === 'INGRESO');

  // Saldos de cuentas
  if (/\b(saldo|saldos|cuentas|cuanto tengo|efectivo|banamex|revolut|vales|pluxee)\b/.test(t) && !/\bgast/.test(t)) {
    const c = D.refs.cuentas || {};
    const todas = Object.entries(cuentasLabelDe(D.defs));
    if (!todas.length) return '💳 Aún no tienes cuentas registradas. Agrégalas en Inicio → Cuentas.';
    const filtro = todas.filter(([k, l]) => _anrm(l).split(/[ ·]+/).some(w => w.length > 3 && t.includes(w)) || (D.defs.find(d => d.key === k)?.tipo === 'ahorro' && /ahorro/.test(t)));
    const lista = (filtro.length ? filtro : todas).map(([k, l]) => `  • ${l}: ${_amoney(Number(c[k]) || 0)}`);
    const total = totalCuentas(D.refs, D.defs);
    return `💳 *Tus saldos*\n${lista.join('\n')}${filtro.length ? '' : `\n  Total: ${fmt(total)}`}`;
  }
  // ¿En qué gasto más?
  if (/(en que gasto mas|en que se me va|top|mas gasto|gasto mas|mayores gastos)/.test(t)) {
    const real = gas.filter(m => !_asEsAhorro(m)), ahoT = _asSum(gas.filter(_asEsAhorro));
    if (!real.length) return `Sin egresos registrados ${r.label}.`;
    const tot = _asSum(real);
    const cats = {}; real.forEach(m => { cats[m.categoria || 'OTROS'] = (cats[m.categoria || 'OTROS'] || 0) + m.monto; });
    const conc = {}; real.forEach(m => { const k = (m.concepto || '—').replace(/^\[ppto\]\s*/i, ''); conc[k] = (conc[k] || 0) + m.monto; });
    const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);
    return `📊 *¿En qué se va tu dinero?* (${r.label}, ${fmt(tot)})\nPor categoría:\n${top(cats, 5).map(([k, v]) => `  • ${k}: ${fmt(v)} (${Math.round(v / tot * 100)}%)`).join('\n')}\nConceptos más caros:\n${top(conc, 5).map(([k, v]) => `  • ${k}: ${fmt(v)}`).join('\n')}${ahoT > 0 ? `\nAdemás apartaste ${fmt(ahoT)} a ahorro (no cuenta como gasto).` : ''}`;
  }
  // ¿Cuánto gasté (en X)?
  if (/\bgast|\begres|\bpague|\bcompre/.test(t)) {
    const cat = CATEGORIAS.find(c => t.includes(_anrm(c)));
    const mEn = t.match(/\ben\s+(?:el\s+|la\s+|los\s+|las\s+)?([a-z0-9ñ ]+?)(?:\s+(?:hoy|ayer|esta|este|el|la|en|del|de)\b|[?¿.!]|$)/);
    const term = !cat && mEn ? mEn[1].trim() : '';
    const f = cat ? gas.filter(m => (m.categoria || '') === cat) : term && !/^(total|general)$/.test(term) ? gas.filter(m => _anrm(`${m.concepto} ${m.comentarios}`).includes(term)) : gas;
    const etiqueta = cat ? `en ${cat}` : term ? `en "${term}"` : 'en total';
    if (!f.length) return `No encontré egresos ${etiqueta} ${r.label}.`;
    const tot = _asSum(f), dias = Math.max(1, Math.round((Math.min(new Date(r.to + 'T12:00:00'), new Date(hoy() + 'T12:00:00')) - new Date(r.from + 'T12:00:00')) / 86400000) + 1);
    const aho = _asSum(f.filter(_asEsAhorro));
    return `💸 Gastaste ${fmt(tot)} ${etiqueta} ${r.label} (${f.length} movimiento${f.length !== 1 ? 's' : ''}, ≈ ${fmt(tot / dias)} por día).${aho > 0 ? `\nDe eso, ${fmt(aho)} fue transferencia a ahorro.` : ''}`;
  }
  // ¿Cuánto me entró?
  if (/\bingres|\bgane|\bentro|\bme pagaron|\bcobre/.test(t)) {
    if (!ing.length) return `Sin ingresos registrados ${r.label}.`;
    const tot = _asSum(ing);
    return `💰 Ingresaron ${fmt(tot)} ${r.label}:\n${ing.sort((a, b) => b.monto - a.monto).slice(0, 8).map(m => `  • ${m.concepto || 'Ingreso'}: ${fmt(m.monto)} (${m.fecha})`).join('\n')}`;
  }
  // ¿Cómo voy? / balance / resumen (quincena actual)
  if (/(como voy|balance|resumen|cuanto me queda|me alcanza|como estoy|estado)/.test(t)) {
    const q = getQuincena(hoy()), qm = _asEn(D.movs, { from: q.inicio, to: q.fin });
    const i = _asSum(qm.filter(m => m.tipo === 'INGRESO')), g = _asSum(qm.filter(m => m.tipo === 'GASTO')), rem = _asRemanente(D), bal = i + rem - g;
    const esp = gastosEsperadosQuincena(D.refs, q.key).reduce((a, x) => a + (Number(x.monto) || 0), 0);
    const diasRest = Math.max(1, Math.round((new Date(q.fin + 'T12:00:00') - new Date(hoy() + 'T12:00:00')) / 86400000) + 1);
    return `📌 *${labelQuincena(q.key)}*\n  Ingresos: ${fmt(i)}${rem > 0 ? ` + remanente ${fmt(rem)}` : ''}\n  Egresos: ${fmt(g)}${esp > 0 ? ` (presupuesto ${fmt(esp)})` : ''}\n  *Balance: ${_amoney(bal)}*\n${bal > 0 ? `Te quedan ${diasRest} día${diasRest !== 1 ? 's' : ''}: puedes gastar ≈ ${fmt(bal / diasRest)} por día sin quedar en negativo.` : `Vas en negativo: evita gastos no esenciales los ${diasRest} días que faltan.`}`;
  }
  return null;
}

async function _asConsejos(phone) {
  const D = await _asDatos(phone);
  const q = getQuincena(hoy()), qm = _asEn(D.movs, { from: q.inicio, to: q.fin });
  const ing = _asSum(qm.filter(m => m.tipo === 'INGRESO')), gAll = qm.filter(m => m.tipo === 'GASTO');
  const aho = _asSum(gAll.filter(_asEsAhorro)), gas = _asSum(gAll) - aho, rem = _asRemanente(D), bal = ing + rem - gas - aho;
  const diasRest = Math.max(1, Math.round((new Date(q.fin + 'T12:00:00') - new Date(hoy() + 'T12:00:00')) / 86400000) + 1);
  const tips = [];
  if (bal < 0) tips.push(`🔴 Vas ${fmt(-bal)} en negativo esta quincena. Prioriza solo lo esencial los ${diasRest} días que faltan.`);
  else tips.push(`🟢 Te quedan ${fmt(bal)}: ≈ ${fmt(bal / diasRest)} por día hasta el ${q.fin.slice(8)} sin quedar en negativo.`);
  const cats = {}; gAll.filter(m => !_asEsAhorro(m)).forEach(m => { cats[m.categoria || 'OTROS'] = (cats[m.categoria || 'OTROS'] || 0) + m.monto; });
  const top = Object.entries(cats).sort((a, b) => b[1] - a[1])[0];
  if (top && gas > 0 && top[1] / gas > 0.35) tips.push(`📌 ${top[0]} se lleva el ${Math.round(top[1] / gas * 100)}% de tus egresos (${fmt(top[1])}). Ponle un tope esta quincena.`);
  const mesIni = hoy().slice(0, 8) + '01', mesM = _asEn(D.movs, { from: mesIni, to: hoy() });
  const hormiga = mesM.filter(m => m.tipo === 'GASTO' && m.monto < 100 && !_asEsAhorro(m));
  if (hormiga.length >= 8) tips.push(`🐜 ${hormiga.length} compras chicas suman ${fmt(_asSum(hormiga))} este mes. Juntas pesan más de lo que parece.`);
  if (ing > 0) {
    const tasa = Math.min(100, aho / ing * 100);
    tips.push(tasa >= 20 ? `💚 Esta quincena apartaste el ${tasa.toFixed(0)}% de tus ingresos a ahorro. ¡Excelente ritmo!`
                         : `💡 Esta quincena apartaste el ${tasa.toFixed(0)}% de tus ingresos a ahorro. Apunta al 10–20% apenas cobres.`);
  }
  const dinero = totalCuentas(D.refs, D.defs);
  const tres = [1, 2, 3].map(k => { const x = new Date(hoy() + 'T12:00:00'); x.setMonth(x.getMonth() - k, 1); const ini = _aiso(x).slice(0, 8) + '01'; const fin = _aiso(new Date(x.getFullYear(), x.getMonth() + 1, 0)); return _asSum(_asEn(D.movs, { from: ini, to: fin }).filter(m => m.tipo === 'GASTO' && !_asEsAhorro(m))); }).filter(v => v > 0);
  if (tres.length && dinero > 0) {
    const meses = dinero / (tres.reduce((a, v) => a + v, 0) / tres.length);
    if (meses < 3) tips.push(`🛟 Tu dinero en cuentas cubre ${meses.toFixed(1)} meses de gasto. La meta sana es un colchón de 3 a 6 meses.`);
  }
  const { data: wl } = await sb.from('wishlist').select('precio,estado,created_at').eq('user_phone', phone).is('deleted_at', null).eq('estado', 'pendiente');
  if (wl?.length) tips.push(`🎁 Tienes ${wl.length} deseo${wl.length !== 1 ? 's' : ''} pendiente${wl.length !== 1 ? 's' : ''} (${fmt(wl.reduce((a, w) => a + Number(w.precio || 0), 0))}). Regla de 30 días: compra solo lo que sigas queriendo después de un mes.`);
  return `🧭 *Recomendaciones de tu asesor*\n${tips.slice(0, 6).map(x => `• ${x}`).join('\n')}`;
}

// ── PREGUNTAS FRECUENTES (respuestas exactas, SIN IA) ─────────────────────────
// Lo que más se pregunta un asesor financiero personal, contestado con cálculos directos sobre la
// base: nunca inventa ni estima lo que sí se puede contar. Corre ANTES de la IA (más rápido y exacto)
// y también cuando la IA falla. Si la pregunta no encaja, devuelve null y la IA responde como siempre.
const _FQ_MES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const _fqMesLbl = k => { const [y, m] = k.split('-'); return `${_FQ_MES[+m - 1]} ${y}`; };
const _fqQLbl   = k => { const m = String(k).match(/^(\d{4})-(\d{2})-([AB])$/); return m ? `${m[3] === 'A' ? '1ª' : '2ª'} ${_FQ_MES[+m[2] - 1]} ${m[1]}` : k; };
const _fqBar    = (v, max) => max > 0 && v > 0 ? ' ' + '▇'.repeat(Math.max(1, Math.round(v / max * 8))) : '';
const _fqPct    = (a, b) => b > 0 ? Math.round(a / b * 100) : 0;
const _fqEsAlicia = m => m.categoria === 'Alicia' || /\balicia\b/i.test(`${m.concepto || ''} ${m.comentarios || ''}`);
const _fqConcepto = m => (m.concepto || '—').replace(/^\[ppto\]\s*/i, '').trim() || '—';
const _fqQAnterior = q => { const x = new Date(q.inicio + 'T12:00:00'); x.setDate(x.getDate() - 1); return getQuincena(_aiso(x)); };
const _fqDias = (from, to) => Math.max(1, Math.round((new Date(to + 'T12:00:00') - new Date(from + 'T12:00:00')) / 86400000) + 1);
const _fqRegistro = /^(?:hoy\s+|ayer\s+)?(gaste|pague|compre|me pagaron|me depositaron|recibi|cobre|agrega|agregar|anota|anotar|registra|registrar|borra|borrar|elimina|eliminar|programa|programar|quita|quitar|deshacer|deshaz)\b/;

// ¿Es una pregunta / consulta? (no un registro: "gasté 120 en tacos" nunca entra aquí)
function _fqEsPregunta(text) {
  const t = _anrm(text);
  if (!t || t.length > 240) return false;
  if (_fqRegistro.test(t) && !/\?/.test(text)) return false;
  return /\?/.test(text)
    || /^(cuanto|cuantos|cuantas|cual|cuales|que|como|cuando|donde|en que|dame|dime|muestrame|muestra|ensename|lista|listame|quiero saber|quiero ver|necesito saber|compara|comparame|tengo|me alcanza|puedo|hay|ver|mis|mi|resumen|desglose|historial|proyecta|calcula)\b/.test(t)
    || /\b(por quincena|por mes|cada quincena|cada mes|mes a mes|quincena a quincena)\b/.test(t)
    || /\b(hormiga|suscripciones?|colchon|fondo de emergencia|dinerito|recurrentes?)\b/.test(t);   // temas claros aunque no sea pregunta
}

// Qué movimientos cuentan: con Alicia, una categoría, un medio de pago, ingresos, ahorro o todo.
function _fqFiltro(t) {
  if (/\balicia\b/.test(t)) return { lbl: 'con Alicia', fn: m => m.tipo === 'GASTO' && _fqEsAlicia(m), alicia: true };
  if (/\b(ingreso|ingresos|gane|me pagaron|entradas|cobre|me entro|me entraron)\b/.test(t)) return { lbl: 'de ingresos', fn: m => m.tipo === 'INGRESO', ingreso: true };
  if (/\b(ahorre|ahorrado|ahorro|ahorros)\b/.test(t)) return { lbl: 'a ahorro', fn: m => m.tipo === 'GASTO' && _asEsAhorro(m) };
  const cat = CATEGORIAS.find(c => c !== 'Alicia' && new RegExp(`\\b${_anrm(c)}\\b`).test(t));
  if (cat) return { lbl: `en ${cat}`, fn: m => m.tipo === 'GASTO' && m.categoria === cat };
  const medios = [
    [/\b(pluxee|vales)\b/, 'con Pluxee', m => /pluxee|vales/i.test(m.medio_pago || '')],
    [/\befectivo\b/, 'en efectivo', m => /efectivo/i.test(m.medio_pago || '')],
    [/\bbanamex\b/, 'con Banamex', m => /banamex/i.test(m.medio_pago || '')],
    [/\brevolut\b/, 'con Revolut', m => /revolut/i.test(m.medio_pago || '')],
    [/\btransferencia\b/, 'por transferencia', m => /transfer/i.test(m.medio_pago || '')],
    [/\b(debito|tarjeta)\b/, 'con débito', m => /d[eé]bito|banamex|revolut/i.test(m.medio_pago || '')],
  ].find(([re]) => re.test(t));
  if (medios) return { lbl: medios[1], fn: m => m.tipo === 'GASTO' && medios[2](m), medio: true };
  return { lbl: 'en total', fn: m => m.tipo === 'GASTO', todo: true };
}
const _fqAgrupa = t => /\b(por quincena|por quincenas|cada quincena|quincenas|quincenal|quincenales|quincena a quincena)\b/.test(t) ? 'q'
  : /\b(por mes|por meses|cada mes|mensual|mensuales|mes a mes|meses)\b/.test(t) ? 'm'
  : /\b(por semana|por semanas|cada semana|semanal|semanales)\b/.test(t) ? 's' : null;

// Serie por quincena / mes / semana (con barras), p. ej. "lo que he gastado con Alicia por quincena"
async function _fqSerie(phone, D, agr, f) {
  const hs = hoy(), movs = D.movs.filter(f.fn);
  const periodos = [];
  if (agr === 'q') { let q = getQuincena(hs); for (let i = 0; i < 12; i++) { periodos.push({ k: q.key, from: q.inicio, to: q.fin, lbl: _fqQLbl(q.key) }); q = _fqQAnterior(q); } }
  else if (agr === 'm') { const d = new Date(hs + 'T12:00:00'); for (let i = 0; i < 12; i++) { const x = new Date(d.getFullYear(), d.getMonth() - i, 1); const k = `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}`; periodos.push({ k, from: k + '-01', to: _aiso(new Date(x.getFullYear(), x.getMonth() + 1, 0)), lbl: _fqMesLbl(k) }); } }
  else { const l = new Date(hs + 'T12:00:00'); l.setDate(l.getDate() - ((l.getDay() + 6) % 7)); for (let i = 0; i < 8; i++) { const a = new Date(l); a.setDate(a.getDate() - 7 * i); const b = new Date(a); b.setDate(b.getDate() + 6); periodos.push({ k: _aiso(a), from: _aiso(a), to: _aiso(b), lbl: `sem. ${a.getDate()} ${_FQ_MES[a.getMonth()]}` }); } }
  periodos.forEach(p => { const en = movs.filter(m => m.fecha >= p.from && m.fecha <= p.to); p.v = _asSum(en); p.n = en.length; p.actual = p.from <= hs && hs <= p.to; });
  while (periodos.length && periodos[periodos.length - 1].v === 0) periodos.pop();   // sin datos antes del primero
  if (!periodos.length) return `No encontré ${f.ingreso ? 'ingresos' : 'gastos'} ${f.lbl} en los últimos meses.`;
  periodos.reverse();
  let din = {};
  if (f.alicia && agr === 'q') {
    const { data } = await sb.from('nidito_dinerito').select('quincena_key, monto').eq('user_phone', phone);
    (data || []).forEach(r => { din[r.quincena_key] = Number(r.monto) || 0; });
  }
  const max = Math.max(...periodos.map(p => p.v)), cerrados = periodos.filter(p => !p.actual);
  const prom = cerrados.length ? _asSum(cerrados.map(p => ({ monto: p.v }))) / cerrados.length : 0;
  const total = _asSum(periodos.map(p => ({ monto: p.v }))), top = periodos.reduce((a, p) => p.v > a.v ? p : a, periodos[0]);
  const unidad = { q: 'quincena', m: 'mes', s: 'semana' }[agr];
  const lineas = periodos.map(p => {
    const d = din[p.k];
    const extra = d ? ` de ${fmt(d)} ${p.v > d ? '⚠️' : '✅'}` : '';
    return `• ${p.lbl}${p.actual ? ' (en curso)' : ''}: *${fmt(p.v)}*${extra}${_fqBar(p.v, max)}`;
  });
  return `${f.ingreso ? '💰' : f.alicia ? '🩵' : '📊'} *${f.ingreso ? 'Ingresos' : 'Gastos ' + f.lbl} por ${unidad}*\n${lineas.join('\n')}\n`
    + `Total: ${fmt(total)} · Promedio por ${unidad}${cerrados.length !== periodos.length ? ' cerrad' + (unidad === 'mes' ? 'o' : 'a') : ''}: ${fmt(prom)}\n`
    + `Más alto: ${top.lbl} (${fmt(top.v)})${Object.keys(din).length ? '\n✅/⚠️ = dentro / por encima del Dinerito de novios asignado' : ''}`;
}

// "¿Cuánto he gastado con Alicia?" (sin pedir agrupación): resumen + guía
function _fqAlicia(D) {
  const hs = hoy(), q = getQuincena(hs), qa = _fqQAnterior(q), mesIni = hs.slice(0, 8) + '01';
  const al = D.movs.filter(m => m.tipo === 'GASTO' && _fqEsAlicia(m));
  if (!al.length) return 'No encontré gastos con Alicia en los últimos meses.';
  const en = (from, to) => _asSum(al.filter(m => m.fecha >= from && m.fecha <= to));
  const qs = new Set(al.map(m => getQuincena(m.fecha).key)); qs.delete(q.key);
  const cerr = al.filter(m => getQuincena(m.fecha).key !== q.key);
  const conc = {}; al.filter(m => m.fecha >= mesIni).forEach(m => { const k = _fqConcepto(m); conc[k] = (conc[k] || 0) + m.monto; });
  const top = Object.entries(conc).sort((a, b) => b[1] - a[1]).slice(0, 3);
  return `🩵 *Gastos con Alicia*\n• Esta quincena: *${fmt(en(q.inicio, q.fin))}*\n• Quincena pasada: ${fmt(en(qa.inicio, qa.fin))}\n• Este mes: ${fmt(en(mesIni, hs))}\n`
    + `• Promedio por quincena: ${fmt(qs.size ? _asSum(cerr) / qs.size : 0)}\n• Total registrado: ${fmt(_asSum(al))} (${al.length} gastos)`
    + (top.length ? `\nEn qué, este mes: ${top.map(([k, v]) => `${k} ${fmt(v)}`).join(' · ')}` : '')
    + `\n_Pídeme "por quincena" o "por mes" para ver el detalle._`;
}

async function _fqDinerito(phone, D) {
  const q = getQuincena(hoy()), sig = siguienteQuincena(q);
  const { data } = await sb.from('nidito_dinerito').select('quincena_key, monto').eq('user_phone', phone).in('quincena_key', [q.key, sig.key]);
  const asig = k => Number((data || []).find(r => r.quincena_key === k)?.monto) || 0;
  const gastado = _asSum(D.movs.filter(m => m.tipo === 'GASTO' && _fqEsAlicia(m) && m.fecha >= q.inicio && m.fecha <= q.fin));
  const a = asig(q.key), rest = a - gastado;
  if (!a) return `💕 No tienes Dinerito de novios asignado para la ${_fqQLbl(q.key)}. Llevas ${fmt(gastado)} gastado con Alicia. Asígnalo en Nidito.`;
  return `💕 *Dinerito de novios — ${_fqQLbl(q.key)}*\n• Asignado: ${fmt(a)}\n• Gastado con Alicia: ${fmt(gastado)} (${_fqPct(gastado, a)}%)\n• ${rest >= 0 ? `Te quedan *${fmt(rest)}*` : `Te pasaste por *${fmt(-rest)}*`}`
    + (asig(sig.key) ? `\nPara la ${_fqQLbl(sig.key)} tienes ${fmt(asig(sig.key))} asignado.` : '');
}

// Lo planeado de la quincena que aún no se palomea, y si cada cuenta alcanza para pagarlo
async function _fqPendientesData(phone, D) {
  const q = getQuincena(hoy()), fpMap = D.refs.forma_pago_gastos || {};
  const pagados = new Set(D.movs.filter(m => m.tipo === 'GASTO' && /^\[ppto\]/i.test(m.concepto || '') && m.fecha >= q.inicio && m.fecha <= q.fin).map(m => _anrm(_fqConcepto(m))));
  const items = gastosEsperadosQuincena(D.refs, q.key).filter(g => Number(g.monto) > 0 && !pagados.has(_anrm(g.descripcion)))
    .map(g => ({ desc: g.descripcion, monto: Number(g.monto), fp: fpMap[g.descripcion] || g.forma_pago || '' }));
  const { data: dn } = await sb.from('nidito_dinerito').select('monto').eq('user_phone', phone).eq('quincena_key', q.key).maybeSingle();
  const din = Number(dn?.monto) || 0;
  if (din > 0) {
    const resto = din - _asSum(D.movs.filter(m => m.tipo === 'GASTO' && _fqEsAlicia(m) && m.fecha >= q.inicio && m.fecha <= q.fin));
    if (resto > 0) items.push({ desc: '💕 Dinerito de novios (por gastar)', monto: resto, fp: '', din: true });
  }
  return { q, items, total: _asSum(items.map(i => ({ monto: i.monto }))) };
}
async function _fqPendientes(phone, D) {
  const { q, items, total } = await _fqPendientesData(phone, D);
  if (!items.length) return `✅ No te falta pagar nada de lo planeado en la ${_fqQLbl(q.key)}.`;
  // Agrupado por método de pago OFICIAL; cada uno se compara con el saldo de su cuenta (Otros no tiene cuenta)
  const c = D.refs.cuentas || {}, canon = v => v ? medioCanon(v, D.defs) : '';
  items.forEach(i => { if (!i.din) i.fp = canon(i.fp); });
  const porFp = {}; items.filter(i => !i.din).forEach(i => { porFp[i.fp] = (porFp[i.fp] || 0) + i.monto; });
  const chequeo = Object.entries(porFp).filter(([k]) => k && k !== MEDIO_OTROS).map(([k, v]) => {
    const key = medioPagoACuentaKey(k, D.defs), s = Number(c[key]) || 0, lbl = k === 'efectivo' ? 'Efectivo' : k;
    return `  ${lbl}: ${fmt(v)} · saldo ${fmt(s)} ${s >= v ? '✅' : `⚠️ faltan ${fmt(v - s)}`}`; });
  return `🧾 *Te falta pagar en la ${_fqQLbl(q.key)}: ${fmt(total)}*\n${items.sort((a, b) => b.monto - a.monto).map(i => `• ${i.desc}: ${fmt(i.monto)}${i.fp ? ` (${i.fp})` : ''}`).join('\n')}`
    + (chequeo.length ? `\n¿Alcanza el saldo?\n${chequeo.join('\n')}` : '') + (porFp[''] ? `\n_${fmt(porFp[''])} sin forma de pago asignada._` : '');
}

// "¿Me alcanza para X?" / "¿Cuánto puedo gastar?": balance de la quincena menos lo que falta pagar
async function _fqAlcanza(phone, D, text) {
  const q = getQuincena(hoy()), qm = _asEn(D.movs, { from: q.inicio, to: q.fin });
  const bal = _asSum(qm.filter(m => m.tipo === 'INGRESO')) + _asRemanente(D) - _asSum(qm.filter(m => m.tipo === 'GASTO'));
  const pend = (await _fqPendientesData(phone, D)).total, libre = bal - pend, dias = _fqDias(hoy(), q.fin);
  const monto = _anum((text.match(/\$?\s*(\d[\d,]*(?:\.\d+)?)/) || [])[1] || '');
  let out = `🧮 *${_fqQLbl(q.key)}*\n• Balance: ${_amoney(bal)}\n• Falta pagar de lo planeado: ${fmt(pend)}\n• *Libre de verdad: ${_amoney(libre)}*`;
  if (monto) out += libre >= monto ? `\n✅ Sí te alcanza para ${fmt(monto)}: te quedarían ${fmt(libre - monto)} (≈ ${fmt((libre - monto) / dias)} por día los ${dias} días que faltan).`
                                   : `\n❌ No te alcanza para ${fmt(monto)}: te faltarían ${fmt(monto - libre)}. Puedes agendarlo en tu Wishlist para otra quincena.`;
  else out += libre > 0 ? `\nPuedes gastar ≈ *${fmt(libre / dias)} por día* los ${dias} días que faltan.` : `\nNo hay margen: cualquier gasto extra te deja en negativo.`;
  return out;
}

// Esta quincena (o mes / semana) contra la anterior, en el MISMO número de días para que sea justo
function _fqComparar(D, t) {
  const hs = hoy(); let act, ant, nom;
  if (/\bmes\b/.test(t)) {
    const d = new Date(hs + 'T12:00:00'), p = new Date(d.getFullYear(), d.getMonth() - 1, 1);
    act = { from: hs.slice(0, 8) + '01', to: hs }; ant = { from: _aiso(p).slice(0, 8) + '01', to: _aiso(new Date(p.getFullYear(), p.getMonth() + 1, 0)) }; nom = ['este mes', 'el mes pasado'];
  } else if (/\bsemana\b/.test(t)) {
    const l = new Date(hs + 'T12:00:00'); l.setDate(l.getDate() - ((l.getDay() + 6) % 7)); const pl = new Date(l); pl.setDate(pl.getDate() - 7); const pf = new Date(pl); pf.setDate(pf.getDate() + 6);
    act = { from: _aiso(l), to: hs }; ant = { from: _aiso(pl), to: _aiso(pf) }; nom = ['esta semana', 'la semana pasada'];
  } else {
    const q = getQuincena(hs), qa = _fqQAnterior(q); act = { from: q.inicio, to: hs }; ant = { from: qa.inicio, to: qa.fin }; nom = ['esta quincena', 'la quincena pasada'];
  }
  const dias = _fqDias(act.from, act.to), antMismo = { from: ant.from, to: _aiso(new Date(new Date(ant.from + 'T12:00:00').getTime() + (dias - 1) * 86400000)) };
  const real = r => _asEn(D.movs, r).filter(m => m.tipo === 'GASTO' && !_asEsAhorro(m));
  const a = _asSum(real(act)), b = _asSum(real(antMismo)), bTot = _asSum(real(ant));
  const cat = r => { const o = {}; real(r).forEach(m => { o[m.categoria || 'OTROS'] = (o[m.categoria || 'OTROS'] || 0) + m.monto; }); return o; };
  const ca = cat(act), cb = cat(antMismo);
  const cambios = [...new Set([...Object.keys(ca), ...Object.keys(cb)])].map(k => [k, (ca[k] || 0) - (cb[k] || 0)]).filter(([, v]) => Math.abs(v) >= 1).sort((x, y) => Math.abs(y[1]) - Math.abs(x[1])).slice(0, 3);
  const dif = a - b;
  return `⚖️ *${nom[0][0].toUpperCase() + nom[0].slice(1)} vs ${nom[1]}* (primeros ${dias} día${dias !== 1 ? 's' : ''} de cada ${nom[0] === 'este mes' ? 'uno' : 'una'})\n• ${nom[0]}: *${fmt(a)}*\n• ${nom[1]}: ${fmt(b)}${bTot !== b ? ` (completa: ${fmt(bTot)})` : ''}\n`
    + `${dif > 0 ? `🔺 Vas ${fmt(dif)} arriba` : dif < 0 ? `🔻 Vas ${fmt(-dif)} abajo` : 'Vas igual'}${b > 0 ? ` (${dif > 0 ? '+' : ''}${_fqPct(dif, b)}%)` : ''}.`
    + (cambios.length ? `\nLo que más cambió: ${cambios.map(([k, v]) => `${k} ${v > 0 ? '+' : '−'}${fmt(Math.abs(v))}`).join(' · ')}` : '') + '\n_Sin contar transferencias a ahorro._';
}

// A este ritmo, ¿cómo cierro el mes / la quincena?
function _fqProyeccion(D, t) {
  const hs = hoy(), mes = /\bmes\b/.test(t);
  const q = getQuincena(hs), r = mes ? { from: hs.slice(0, 8) + '01', to: _aiso(new Date(+hs.slice(0, 4), +hs.slice(5, 7), 0)) } : { from: q.inicio, to: q.fin };
  const en = _asEn(D.movs, { from: r.from, to: hs }), real = en.filter(m => m.tipo === 'GASTO' && !_asEsAhorro(m));
  const pasados = _fqDias(r.from, hs), total = _fqDias(r.from, r.to), g = _asSum(real), ritmo = g / pasados, proy = ritmo * total;
  const ing = _asSum(en.filter(m => m.tipo === 'INGRESO')) + (mes ? 0 : _asRemanente(D)), aho = _asSum(en.filter(m => m.tipo === 'GASTO' && _asEsAhorro(m)));
  const cierre = ing - aho - proy;
  return `🔮 *Proyección de ${mes ? 'este mes' : 'esta quincena'}* (día ${pasados} de ${total})\n• Llevas ${fmt(g)} gastado · ritmo ${fmt(ritmo)} por día\n• Al mismo ritmo cerrarías en *${fmt(proy)}*\n`
    + `• Con ${fmt(ing)} de ingresos${aho ? ` y ${fmt(aho)} ya apartado a ahorro` : ''}, el cierre sería ≈ *${_amoney(cierre)}*\n`
    + (cierre < 0 ? `⚠️ Para no cerrar en negativo, baja tu gasto a ≈ ${fmt(Math.max(0, (ing - aho - g) / Math.max(1, total - pasados)))} por día.` : `✅ Vas bien: te sobraría dinero si mantienes el ritmo.`);
}

function _fqAhorro(D) {
  const hs = hoy(), q = getQuincena(hs), mesIni = hs.slice(0, 8) + '01', ano = hs.slice(0, 4) + '-01-01';
  const aho = D.movs.filter(m => m.tipo === 'GASTO' && _asEsAhorro(m)), en = r => _asSum(_asEn(aho, r));
  const meses = []; const d = new Date(hs + 'T12:00:00');
  for (let i = 5; i >= 0; i--) { const x = new Date(d.getFullYear(), d.getMonth() - i, 1); const k = _aiso(x).slice(0, 7); const r = { from: k + '-01', to: _aiso(new Date(x.getFullYear(), x.getMonth() + 1, 0)) };
    const ing = _asSum(_asEn(D.movs, r).filter(m => m.tipo === 'INGRESO')), a = en(r); if (a || ing) meses.push([_fqMesLbl(k), a, ing]); }
  const max = Math.max(0, ...meses.map(m => m[1]));
  const ahoCtas = D.defs.filter(d => d.tipo === 'ahorro'), saldo = ahoCtas.reduce((a, d) => a + (Number((D.refs.cuentas || {})[d.key]) || 0), 0);
  const tasa = Number(ahoCtas.map(d => Number((D.refs.cuentas_tasa || {})[d.key]) || 0).find(x => x > 0)) || 0;
  const ingMes = _asSum(_asEn(D.movs, { from: mesIni, to: hs }).filter(m => m.tipo === 'INGRESO')), ahoMes = en({ from: mesIni, to: hs });
  return `🐷 *Tu ahorro*\n• Esta quincena: ${fmt(en({ from: q.inicio, to: q.fin }))}\n• Este mes: *${fmt(ahoMes)}*${ingMes ? ` (${_fqPct(ahoMes, ingMes)}% de tus ingresos)` : ''}\n• En el año: ${fmt(en({ from: ano, to: hs }))}\n`
    + (meses.length ? `Por mes:\n${meses.map(([l, a, i]) => `  • ${l}: ${fmt(a)}${i ? ` (${_fqPct(a, i)}%)` : ''}${_fqBar(a, max)}`).join('\n')}\n` : '')
    + (ahoCtas.length ? `💜 Saldo en ${ahoCtas.map(d => d.label).join(' + ')}: *${fmt(saldo)}*${tasa ? ` · rinde ≈ ${fmt(saldo * tasa / 100 / 12)} al mes (${tasa}% anual)` : ''}\n` : '')
    + (ingMes && ahoMes / ingMes < 0.1 ? '💡 Lo sano es apartar 10–20% apenas cobras.' : ahoMes ? '💚 Buen ritmo de ahorro.' : '💡 Aparta aunque sea 10% apenas cobres: lo que no ves, no lo gastas.');
}

async function _fqDeudas(phone) {
  const { data } = await sb.from('tdc').select('nombre, a_pagar, pagado, estado, mes_objetivo').eq('user_phone', phone);
  const vivas = (data || []).map(t => ({ ...t, saldo: Math.max(0, (Number(t.a_pagar) || 0) - (Number(t.pagado) || 0)) })).filter(t => t.saldo > 0);
  if (!vivas.length) return '🎉 No tienes deudas de tarjeta registradas con saldo pendiente.';
  const total = _asSum(vivas.map(t => ({ monto: t.saldo }))), pagado = _asSum((data || []).map(t => ({ monto: Number(t.pagado) || 0 }))), aPagar = _asSum((data || []).map(t => ({ monto: Number(t.a_pagar) || 0 })));
  const orden = [...vivas].sort((a, b) => a.saldo - b.saldo);
  return `💳 *Debes ${fmt(total)}* en ${vivas.length} tarjeta${vivas.length !== 1 ? 's' : ''} (llevas ${_fqPct(pagado, aPagar)}% pagado)\n${vivas.sort((a, b) => b.saldo - a.saldo).map(t => `• ${t.nombre}: ${fmt(t.saldo)}${t.estado && t.estado !== 'activo' ? ` · ${t.estado}` : ''}${t.mes_objetivo ? ` · meta ${t.mes_objetivo}` : ''}`).join('\n')}\n`
    + `💡 Método bola de nieve: paga el mínimo en todas y todo lo extra a *${orden[0].nombre}* (${fmt(orden[0].saldo)}), la más chica. Al liquidarla, pasa ese pago a ${orden[1] ? orden[1].nombre : 'la siguiente'}.`;
}

// Gastos que se repiten en varios meses (suscripciones, servicios, rutina)
function _fqRecurrentes(D) {
  const hs = hoy(), d = new Date(hs + 'T12:00:00'), desde = _aiso(new Date(d.getFullYear(), d.getMonth() - 5, 1));
  const g = {}; D.movs.filter(m => m.tipo === 'GASTO' && m.fecha >= desde && !_asEsAhorro(m)).forEach(m => {
    const k = _anrm(_fqConcepto(m)); if (!k || k === '—') return;
    (g[k] = g[k] || { nombre: _fqConcepto(m), meses: new Set(), total: 0, n: 0 }); g[k].meses.add(m.fecha.slice(0, 7)); g[k].total += m.monto; g[k].n++;
  });
  const rec = Object.values(g).filter(x => x.meses.size >= 3).map(x => ({ ...x, prom: x.total / x.meses.size })).sort((a, b) => b.prom - a.prom).slice(0, 10);
  if (!rec.length) return 'No encontré gastos que se repitan en 3 o más meses (en los últimos 6).';
  const tot = _asSum(rec.map(x => ({ monto: x.prom })));
  return `🔁 *Gastos que se repiten cada mes* (aparecen en 3+ de los últimos 6 meses)\n${rec.map(x => `• ${x.nombre}: ≈ ${fmt(x.prom)}/mes · ${x.meses.size} meses`).join('\n')}\nSuman ≈ *${fmt(tot)} al mes* (${fmt(tot * 12)} al año). 💡 Revisa cuáles ya no usas.`;
}

function _fqHormiga(D, t) {
  const r = /\b(quincena|semana|hoy|ayer|ano)\b/.test(t) ? _asRango(t) : { from: hoy().slice(0, 8) + '01', to: hoy(), label: 'este mes' };
  const h = _asEn(D.movs, r).filter(m => m.tipo === 'GASTO' && m.monto < 100 && !_asEsAhorro(m));
  if (!h.length) return `🐜 Sin gastos hormiga (menores a $100) ${r.label}.`;
  const tot = _asSum(h), dias = _fqDias(r.from, r.to < hoy() ? r.to : hoy());
  const c = {}; h.forEach(m => { const k = _fqConcepto(m); c[k] = (c[k] || 0) + m.monto; });
  return `🐜 *Gastos hormiga ${r.label}* (menores a $100)\n• ${h.length} compras · *${fmt(tot)}*\n• Los que más suman: ${Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${k} ${fmt(v)}`).join(' · ')}\nA este ritmo serían ≈ ${fmt(tot / dias * 365)} al año.`;
}

function _fqColchon(D) {
  const dinero = totalCuentas(D.refs, D.defs);
  const tres = [1, 2, 3].map(k => { const x = new Date(hoy() + 'T12:00:00'); x.setMonth(x.getMonth() - k, 1); const r = { from: _aiso(x).slice(0, 8) + '01', to: _aiso(new Date(x.getFullYear(), x.getMonth() + 1, 0)) }; return _asSum(_asEn(D.movs, r).filter(m => m.tipo === 'GASTO' && !_asEsAhorro(m))); }).filter(v => v > 0);
  if (!tres.length) return 'Aún no tengo meses completos de gastos para calcular tu colchón.';
  const prom = tres.reduce((a, v) => a + v, 0) / tres.length, meses = dinero / prom;
  return `🛟 *Tu colchón de emergencia*\n• Dinero en cuentas: ${fmt(dinero)}\n• Gasto mensual promedio (${tres.length} meses): ${fmt(prom)}\n• Te alcanza para *${meses.toFixed(1)} meses* sin ingresos\n`
    + (meses >= 6 ? '✅ Excelente: arriba de 6 meses.' : meses >= 3 ? '🟡 Bien: la meta ideal es 6 meses.' : `🔴 Por debajo de 3 meses: faltan ${fmt(3 * prom - dinero)} para el mínimo sano.`);
}

function _fqMayores(D, t) {
  const r = /\b(hoy|ayer|semana|quincena|mes|ano)\b/.test(t) ? _asRango(t) : { from: hoy().slice(0, 8) + '01', to: hoy(), label: 'este mes' };
  const g = _asEn(D.movs, r).filter(m => m.tipo === 'GASTO').sort((a, b) => b.monto - a.monto).slice(0, 5);
  if (!g.length) return `Sin gastos ${r.label}.`;
  return `💸 *Tus gastos más grandes ${r.label}*\n${g.map((m, i) => `${i + 1}. ${_fqConcepto(m)}: *${fmt(m.monto)}* · ${m.categoria || 'OTROS'} · ${m.fecha.slice(8)}/${m.fecha.slice(5, 7)}${_asEsAhorro(m) ? ' 🐷' : ''}`).join('\n')}`;
}

function _fqUltimos(D, t) {
  const dia = /\bhoy\b/.test(t) ? hoy() : /\bayer\b/.test(t) ? _asRango(t).from : null;
  const l = (dia ? D.movs.filter(m => m.fecha === dia) : D.movs).sort((a, b) => (b.fecha + (b.created_at || '')).localeCompare(a.fecha + (a.created_at || ''))).slice(0, 10);
  if (!l.length) return `Sin movimientos ${dia ? (dia === hoy() ? 'hoy' : 'ayer') : 'registrados'}.`;
  return `🧾 *${dia ? `Movimientos de ${dia === hoy() ? 'hoy' : 'ayer'}` : 'Tus últimos movimientos'}*\n${l.map(m => `• ${m.fecha.slice(8)}/${m.fecha.slice(5, 7)} ${m.tipo === 'INGRESO' ? '➕' : '➖'} ${_fqConcepto(m)}: ${fmt(m.monto)}${m.medio_pago ? ` · ${m.medio_pago}` : ''}`).join('\n')}`
    + (dia ? `\nTotal gastado: ${fmt(_asSum(l.filter(m => m.tipo === 'GASTO')))}` : '');
}

function _fqPromedio(D) {
  const hs = hoy(), q = getQuincena(hs), d = new Date(hs + 'T12:00:00'), p = new Date(d.getFullYear(), d.getMonth() - 1, 1);
  const real = r => _asSum(_asEn(D.movs, r).filter(m => m.tipo === 'GASTO' && !_asEsAhorro(m)));
  const mesR = { from: hs.slice(0, 8) + '01', to: hs }, antR = { from: _aiso(p).slice(0, 8) + '01', to: _aiso(new Date(p.getFullYear(), p.getMonth() + 1, 0)) };
  const pq = real({ from: q.inicio, to: hs }) / _fqDias(q.inicio, hs), pm = real(mesR) / _fqDias(mesR.from, hs), pa = real(antR) / _fqDias(antR.from, antR.to);
  return `📅 *Tu gasto promedio por día*\n• Esta quincena: *${fmt(pq)}*\n• Este mes: ${fmt(pm)}\n• Mes pasado: ${fmt(pa)}\n${pa > 0 ? (pm > pa ? `🔺 Este mes vas ${_fqPct(pm - pa, pa)}% arriba del mes pasado.` : `🔻 Este mes vas ${_fqPct(pa - pm, pa)}% abajo del mes pasado.`) : ''}\n_Sin contar transferencias a ahorro._`;
}

function _fqCategorias(D, t) {
  const r = _asRango(t), g = _asEn(D.movs, r).filter(m => m.tipo === 'GASTO');
  const real = g.filter(m => !_asEsAhorro(m)), tot = _asSum(real), aho = _asSum(g.filter(_asEsAhorro));
  if (!real.length) return `Sin gastos ${r.label}.`;
  const o = {}; real.forEach(m => { o[m.categoria || 'OTROS'] = (o[m.categoria || 'OTROS'] || 0) + m.monto; });
  const filas = Object.entries(o).sort((a, b) => b[1] - a[1]), max = filas[0][1];
  return `📊 *Gastos por categoría ${r.label}* (${fmt(tot)})\n${filas.map(([k, v]) => `• ${k}: ${fmt(v)} (${_fqPct(v, tot)}%)${_fqBar(v, max)}`).join('\n')}${aho ? `\n🐷 Además apartaste ${fmt(aho)} a ahorro.` : ''}`;
}

function _fqTotal(D, t, f) {
  const r = _asRango(t), en = _asEn(D.movs, r).filter(f.fn);
  if (!en.length) return `No encontré ${f.ingreso ? 'ingresos' : 'gastos'} ${f.lbl} ${r.label}.`;
  const c = {}; en.forEach(m => { const k = _fqConcepto(m); c[k] = (c[k] || 0) + m.monto; });
  return `${f.ingreso ? '💰' : '💸'} ${f.ingreso ? 'Ingresos' : 'Gastaste'} ${f.lbl} ${r.label}: *${fmt(_asSum(en))}* (${en.length} movimiento${en.length !== 1 ? 's' : ''})\nLo principal: ${Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${k} ${fmt(v)}`).join(' · ')}`;
}

// Punto de entrada: texto de respuesta o null si no es una pregunta frecuente
async function faqFinanciero(phone, text) {
  if (!_fqEsPregunta(text)) return null;
  const t = _anrm(text);
  const D = await _asDatos(phone);
  const agr = _fqAgrupa(t);
  if (/\bdinerito\b/.test(t) && !agr) return await _fqDinerito(phone, D);
  if (/(me falta pagar|por pagar|pendientes? de pago|pagos pendientes|debo pagar|tengo que pagar|proximos pagos|que me falta)/.test(t)) return await _fqPendientes(phone, D);
  if (/(cuanto puedo gastar|me alcanza|puedo comprar|puedo gastar|cuanto tengo libre|cuanto me sobra)/.test(t)) return await _fqAlcanza(phone, D, text);
  if (/(cuanto debo|mis deudas|\bdeudas?\b|tarjetas de credito|\btdc\b)/.test(t)) return await _fqDeudas(phone);
  if (/(suscripcion|suscripciones|recurrente|recurrentes|cargos fijos|pagos fijos|que pago cada mes)/.test(t)) return _fqRecurrentes(D);
  if (/(hormiga|gastos chicos|gastos pequenos|compras chicas|gastitos)/.test(t)) return _fqHormiga(D, t);
  if (/(fondo de emergencia|colchon|cuantos meses aguanto|cuanto tiempo aguanto)/.test(t)) return _fqColchon(D);
  if (/(compar|\bvs\b|contra (la|el)|diferencia con|\b(mas|menos)\b.*\b(pasad[oa]|anterior)\b)/.test(t)) return _fqComparar(D, t);
  if (/(voy a gastar|proyecc|al ritmo|a este ritmo|cuanto gastare|como cerrare|como voy a cerrar|como terminare|como voy a terminar)/.test(t)) return _fqProyeccion(D, t);
  if (/(ahorrad|cuanto ahorro|mi ahorro|mis ahorros|tasa de ahorro|cuanto llevo ahorrado|cuanto he ahorrado|rendimiento)/.test(t) && !agr) return _fqAhorro(D);
  if (/(gasto mas grande|mayor gasto|mayores gastos|lo mas caro|gastos mas grandes|mas caro)/.test(t)) return _fqMayores(D, t);
  if (/(ultimos (gastos|movimientos|registros)|movimientos recientes|gastos recientes|que gaste (hoy|ayer)|gastos de (hoy|ayer))/.test(t)) return _fqUltimos(D, t);
  if (/(promedio|al dia|diario|por dia)/.test(t) && /gast/.test(t) && !agr) return _fqPromedio(D);
  const f = _fqFiltro(t);
  if (agr) return await _fqSerie(phone, D, agr, f);
  if (f.alicia) return _fqAlicia(D);
  if (/(por categoria|categorias|desglose)/.test(t)) return _fqCategorias(D, t);
  if ((f.medio || f.ingreso) && /(gast|pag|ingres|gane|cobre|entro|entraron)/.test(t)) return _fqTotal(D, t, f);
  return null;   // el resto lo resuelven _asEstadistica o la IA
}

// Punto de entrada. opts.soloConsulta: no escribe nada (WhatsApp sin IA). Devuelve texto o null.
async function asesorLocal(phone, text, opts = {}) {
  const t = _anrm(text);
  if (!t) return null;
  if (/^(ayuda|help|menu|\?|que puedes hacer|comandos|como te uso)\b/.test(t)) return _asAyuda(opts.sinIA);
  {   // antes que "borrar gasto": "quita el gasto fijo X" no debe borrar un movimiento
    const gf = await gastosFijosLocal(phone, text);
    if (typeof gf === 'string') return gf;
    if (gf) return opts.soloConsulta ? 'Para agendar o quitar gastos fijos usa el chat de la app (aquí solo puedo consultarlos).' : buildWebChatReply([{ item: gf.arg, result: await executeDbAction(phone, gf.arg, 'web') }]);
  }
  if (/wish\s*list|lista de deseos/.test(t) && !opts.soloConsulta) {
    const r = await _asWishlist(phone, text, t); if (r) return r;
  }
  if (/^(deshacer|deshaz|undo)\b/.test(t) || (/\b(borra|borrar|elimina|eliminar)\b/.test(t) && /\b(gasto|ingreso|movimiento|ultimo|ultima)\b/.test(t))) {
    return opts.soloConsulta ? null : await _asBorrar(phone, text, t);
  }
  if (/\b(consejo|consejos|recomienda|recomendacion|recomendaciones|tips?|como ahorro|ayudame a ahorrar|que me recomiendas)\b/.test(t)) return await _asConsejos(phone);
  if (!opts.soloConsulta) {
    const items = _asItemsRegistro(text, await cuentasDefPorTelefono(phone));
    if (items) {
      const execs = [];
      for (const it of items) { const item = { ...it, texto_original: text }; execs.push({ item, result: await executeDbAction(phone, item, 'web') }); }
      return buildWebChatReply(execs);
    }
  }
  const faq = await faqFinanciero(phone, text);
  if (faq) return faq;
  const est = await _asEstadistica(phone, t);
  if (est) return est;
  return null;
}

app.get('/api/health', (_req, res) => res.json({ status: 'Us v6 ✅', build: 'quincenal-panel-full' }));

// ── QUINCENAL IA — genera recomendaciones para una quincena ──────────────────
app.post('/api/quincenal-ia', async (req, res) => {
  try {
    const { phone, qLabel, qFrom, qTo, espIngreso, realIngreso, espGasto, realGasto, items } = req.body;
    const fmt2 = n => '$' + (+n||0).toLocaleString('es-MX', {minimumFractionDigits:2, maximumFractionDigits:2});
    const prompt = `Eres el asistente de Us, asesor financiero personal cercano. Analiza este período financiero y da 3-4 recomendaciones concretas y accionables:

Período: ${qLabel} (${qFrom} al ${qTo})
━━━ INGRESOS ━━━
  Esperado: ${fmt2(espIngreso)}  |  Real: ${fmt2(realIngreso)}  |  Dif: ${fmt2(realIngreso-espIngreso)}
━━━ GASTOS ━━━
  Esperado: ${fmt2(espGasto)}  |  Real: ${fmt2(realGasto)}  |  Dif: ${fmt2(realGasto-espGasto)}
━━━ BALANCE ━━━
  Esperado: ${fmt2(espIngreso-espGasto)}  |  Real: ${fmt2(realIngreso-realGasto)}

Detalle gastos fijos vs real:
${(items||[]).map(i=>`  • ${i.desc}: esp ${fmt2(i.esp)}, real ${fmt2(i.real)}`).join('\n')||'  (sin detalle)'}

Instrucciones: sé específico con los números. Si hay overspending en alguna categoría, menciónalo. Usa emojis. Máx 4 puntos breves. No uses markdown de encabezados.`;

    const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });
    const result = await geminiWithRetry(() => model.generateContent(prompt));
    res.json({ success: true, text: result.response.text() });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── UPDATE REFS — actualiza external_refs directamente (sin IA) ──────────────
// ── RECURRENTES ───────────────────────────────────────────────────────────────
app.post('/api/recurrentes', async (req, res) => {
  try {
    const { phone, recurrente } = req.body;
    if (!phone || !recurrente?.frecuencia) {
      return res.status(400).json({ success: false, error: 'Faltan phone o frecuencia' });
    }
    const { data: cur } = await sb.from('usuarios').select('external_refs').eq('telefono', phone).single();
    const refs = { ...(cur?.external_refs || {}) };
    const recs = Array.isArray(refs.recurrentes) ? [...refs.recurrentes] : [];
    // La primera repetición cae UNA frecuencia después de la fecha capturada: el
    // movimiento de hoy ya se registró por separado, no hay que duplicarlo.
    const desde = recurrente.desde || hoy();
    recs.push({
      _id:        'rec-' + Date.now(),
      tipo:       recurrente.tipo || 'GASTO',
      categoria:  recurrente.categoria || 'OTROS',
      concepto:   recurrente.concepto || 'Recurrente',
      monto:      Number(recurrente.monto) || 0,
      medio_pago: recurrente.medio_pago || 'efectivo',
      frecuencia: recurrente.frecuencia,
      desde,
      proxima:    _avanzarFecha(desde, recurrente.frecuencia),
      activo:     true,
    });
    refs.recurrentes = recs;
    const { error } = await sb.from('usuarios').update({ external_refs: refs }).eq('telefono', phone);
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data: recs[recs.length - 1] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/recurrentes/:id', async (req, res) => {
  try {
    const { phone } = req.body;
    const { data: cur } = await sb.from('usuarios').select('external_refs').eq('telefono', phone).single();
    const refs = { ...(cur?.external_refs || {}) };
    refs.recurrentes = (Array.isArray(refs.recurrentes) ? refs.recurrentes : [])
      .filter(r => r._id !== req.params.id);
    const { error } = await sb.from('usuarios').update({ external_refs: refs }).eq('telefono', phone);
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/update-refs', async (req, res) => {
  try {
    const { phone, field, action, item, itemId } = req.body;
    const { data: cur, error: selErr } = await sb.from('usuarios').select('external_refs, role').eq('telefono', phone).single();
    if (selErr && selErr.code !== 'PGRST116') return res.status(500).json({ success: false, error: selErr.message });
    const refs = { ...(cur?.external_refs || {}) };
    const defs = cuentasDefDe(refs, cur?.role);

    if (field === 'cuentas_def') {
      const lista = defs.map(d => ({ ...d }));
      const lim = (x, n) => String(x || '').trim().slice(0, n);
      if (action === 'add') {
        const it = item || {}, label = lim(it.label, 40);
        if (!label) return res.status(400).json({ success: false, error: 'Ponle un nombre a la cuenta' });
        if (lista.length >= 15) return res.status(400).json({ success: false, error: 'Máximo 15 cuentas' });
        const tipo = CUENTA_TIPOS.includes(it.tipo) ? it.tipo : 'debito';
        if (tipo === 'efectivo' && lista.some(d => d.key === 'efectivo')) return res.status(400).json({ success: false, error: 'Ya tienes la cuenta de efectivo' });
        let base = tipo === 'efectivo' ? 'efectivo' : (_ctaNorm(label).replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'cuenta'), key = base, n = 2;
        while (lista.some(d => d.key === key)) key = base + '_' + (n++);
        lista.push({ key, label, tipo, color: CUENTA_COLORES[lista.length % CUENTA_COLORES.length],
          ...(tipo === 'efectivo' ? {} : { medio: label }) });
        refs.cuentas_def = lista;
        refs.cuentas = { ...(refs.cuentas || {}), [key]: Math.round((Number(it.saldo) || 0) * 100) / 100 };
        if (Number(it.tasa) > 0) refs.cuentas_tasa = { ...(refs.cuentas_tasa || {}), [key]: Math.min(100, Number(it.tasa)) };
      } else if (action === 'update') {
        const d = lista.find(x => x.key === itemId), it = item || {};
        if (!d) return res.status(404).json({ success: false, error: 'Esa cuenta ya no existe' });
        if (it.label !== undefined) { const l = lim(it.label, 40); if (l) { d.label = l; if (d.key !== 'efectivo' && d.medio && !d.match) d.medio = l; } }
        if (it.tipo !== undefined && CUENTA_TIPOS.includes(it.tipo) && d.key !== 'efectivo' && it.tipo !== 'efectivo') d.tipo = it.tipo;
        refs.cuentas_def = lista;
        if (it.tasa !== undefined) { const t = Math.max(0, Math.min(100, Number(it.tasa) || 0)); const ts = { ...(refs.cuentas_tasa || {}) }; if (t) ts[d.key] = t; else delete ts[d.key]; refs.cuentas_tasa = ts; }
      } else if (action === 'remove') {
        if (!lista.some(x => x.key === itemId)) return res.status(404).json({ success: false, error: 'Esa cuenta ya no existe' });
        refs.cuentas_def = lista.filter(x => x.key !== itemId);
        const c = { ...(refs.cuentas || {}) }; delete c[itemId]; refs.cuentas = c;
        const ts = { ...(refs.cuentas_tasa || {}) }; delete ts[itemId]; refs.cuentas_tasa = ts;
      } else return res.status(400).json({ success: false, error: 'Acción inválida' });
    } else if (field === 'transporte_diario' && action === 'set') {
      const v = req.body.value || {}, num = x => Math.max(0, Math.min(10000, Number(x) || 0));
      refs.transporte_diario = { combi: num(v.combi), camion: num(v.camion), metro: num(v.metro) };
    } else if (field === 'hide_despensa_gastos') {
      refs.hide_despensa_gastos = req.body.value === true;   // antiguo (valía para todas las quincenas): el cliente nuevo ya no lo usa
    } else if (field === 'orden_q') {
      // Prioridad de los gastos planeados de UNA quincena/semana (el usuario los ordena arrastrando las tarjetas)
      const q = String(req.body.qKey || '').trim().slice(0, 20);
      if (!q) return res.status(400).json({ success: false, error: 'qKey requerida' });
      const v = Array.isArray(req.body.value) ? req.body.value : [];
      const claves = [...new Set(v.map(x => String(x || '').slice(0, 120)).filter(Boolean))].slice(0, 300);
      const mapa = { ...(refs.orden_q || {}) };
      if (claves.length) mapa[q] = claves; else delete mapa[q];
      refs.orden_q = mapa;
    } else if (field === 'despensa_q') {
      // Quincena/semana donde vive la Despensa (la en curso al palomear artículos); el cliente la pasa al activarla a mano
      const q = String(req.body.qKey || '').trim().slice(0, 20);
      if (!q) return res.status(400).json({ success: false, error: 'qKey requerida' });
      refs.despensa_q = q;
    } else if (field === 'hide_despensa_q') {
      // Despensa oculta en UNA quincena/semana (qKey); value:true la oculta, false la vuelve a mostrar
      const q = String(req.body.qKey || '').trim().slice(0, 20);
      if (!q) return res.status(400).json({ success: false, error: 'qKey requerida' });
      const mapa = { ...(refs.hide_despensa_q || {}) };
      if (req.body.value === true) mapa[q] = true; else delete mapa[q];
      refs.hide_despensa_q = mapa;
    } else if (field === 'cuentas' && action === 'set') {
      // Saldos de cuentas para MONITOREO (Banamex débito, Revolut ahorro).
      // No son movimientos: nunca entran en gastos/ingresos ni en ningún cálculo de balance.
      if (!refs.cuentas) refs.cuentas = {};
      if (!defs.some(d => d.key === itemId)) return res.status(404).json({ success: false, error: 'Esa cuenta ya no existe' });
      refs.cuentas[itemId] = Number(req.body.value) || 0;   // itemId = clave de la cuenta
      refs.cuentas_hist = _histCuenta(refs.cuentas_hist, itemId, refs.cuentas[itemId]);   // historial para seguir el rendimiento
    } else if (field === 'cuentas' && action === 'rendimiento') {
      // Interés ganado en una cuenta de ahorro/inversión (CETES, Nu, Revolut): se SUMA al saldo y se registra en el
      // historial de rendimiento (refs.cuentas_rend[key]). No es un ingreso ni mueve el balance de gastos/ingresos.
      const monto = Math.round((Number(req.body.value) || 0) * 100) / 100;
      const d = defs.find(x => x.key === itemId);
      if (!d) return res.status(404).json({ success: false, error: 'Esa cuenta ya no existe' });
      if (!monto) return res.status(400).json({ success: false, error: 'Escribe el rendimiento' });
      if (!refs.cuentas) refs.cuentas = {};
      refs.cuentas[itemId] = Math.round(((Number(refs.cuentas[itemId]) || 0) + monto) * 100) / 100;
      const f = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.fecha || '')) ? req.body.fecha : hoy();
      const mapa = { ...(refs.cuentas_rend || {}) };
      mapa[itemId] = [...(Array.isArray(mapa[itemId]) ? mapa[itemId] : []), { f, m: monto }].slice(-240);
      refs.cuentas_rend = mapa;
      refs.cuentas_hist = _histCuenta(refs.cuentas_hist, itemId, refs.cuentas[itemId]);
    } else if (field === 'cuentas' && action === 'retiro') {
      // Retiro de cajero: el dinero cambia de lugar (cuenta → efectivo), no es gasto. En una sola
      // escritura para que nunca quede restado de un lado sin haberse sumado al otro.
      const monto = Math.abs(Number(req.body.value) || 0);
      const orig = defs.find(d => d.key === itemId);
      if (!orig || orig.tipo === 'efectivo' || orig.tipo === 'vales' || !monto) return res.status(400).json({ success: false, error: 'Retiro inválido' });
      if (!defs.some(d => d.key === 'efectivo')) return res.status(400).json({ success: false, error: 'Primero crea tu cuenta de efectivo' });
      const c = { ...(refs.cuentas || {}) };
      c[itemId]  = Math.round(((Number(c[itemId])  || 0) - monto) * 100) / 100;
      c.efectivo = Math.round(((Number(c.efectivo) || 0) + monto) * 100) / 100;
      refs.cuentas = c;
    } else if (field === 'notas' && action === 'set') {
      // Notas libres por pestaña (HTML enriquecido del editor tipo Notas de iPhone)
      if (!refs.notas) refs.notas = {};
      refs.notas[itemId] = typeof req.body.value === 'string' ? req.body.value.slice(0, 100000) : '';
    } else if (field === 'cuenta_ingresos' && action === 'set') {
      // Cuenta a la que llega cada ingreso esperado (por nombre): al confirmarlo se suma a esa cuenta. '' = la sugerida.
      const k = String(item || '');
      if (k && !defs.some(d => d.key === k)) return res.status(404).json({ success: false, error: 'Esa cuenta ya no existe' });
      const mapa = { ...(refs.cuenta_ingresos || {}) };
      if (k) mapa[String(itemId || '').slice(0, 120)] = k; else delete mapa[String(itemId || '').slice(0, 120)];
      refs.cuenta_ingresos = mapa;
    } else if (field === 'forma_pago_gastos' && action === 'set') {
      if (!refs.forma_pago_gastos) refs.forma_pago_gastos = {};
      refs.forma_pago_gastos[itemId] = item || '';  // itemId=descripcion, item='efectivo'|'tarjeta_debito'|''
    } else if (field === 'budget_q') {
      const { qKey, tipo } = req.body;
      if (!qKey || !tipo) return res.status(400).json({ success: false, error: 'qKey and tipo required for budget_q' });
      if (!refs.budget_q) refs.budget_q = {};
      if (!refs.budget_q[qKey]) refs.budget_q[qKey] = { gastos: [], ingresos: [] };
      const { items: replaceItems } = req.body;
      if (action === 'replace' && Array.isArray(replaceItems)) {
        refs.budget_q[qKey][tipo] = replaceItems;
      } else {
        let arr = Array.isArray(refs.budget_q[qKey][tipo]) ? [...refs.budget_q[qKey][tipo]] : [];
        if (action === 'add') {
          // Auto-init from global template on first add
          if (arr.length === 0 && tipo === 'gastos' && Array.isArray(refs.gastos_esperados) && refs.gastos_esperados.length) {
            arr = refs.gastos_esperados.filter(g => _aplicaEnQuincena(g, String(qKey).slice(-1), qKey)).map(g => ({ ...g }));
          }
          if (arr.length === 0 && tipo === 'ingresos' && Array.isArray(refs.ingresos_esperados) && refs.ingresos_esperados.length) {
            arr = refs.ingresos_esperados.map(i => ({ ...i }));
          }
          arr.push({ ...item, _id: Date.now().toString() });
          refs.budget_q[qKey][tipo] = arr;
        } else if (action === 'remove') {
          let idx = arr.findIndex(x => (x._id || x.id) === itemId);
          if (idx === -1) idx = arr.findIndex(x => x.descripcion === itemId);
          if (idx > -1) { arr.splice(idx, 1); refs.budget_q[qKey][tipo] = arr; }
        } else if (action === 'update') {
          let idx = arr.findIndex(x => (x._id || x.id) === itemId);
          if (idx === -1) idx = arr.findIndex(x => x.descripcion === itemId);
          if (idx > -1) {
            arr[idx] = { _id: arr[idx]._id || arr[idx].id || Date.now().toString(), ...arr[idx], ...item };
            refs.budget_q[qKey][tipo] = arr;
          }
        }
      }
    } else if (field === 'ingresos_esperados' || field === 'gastos_esperados') {
      const { items: replaceItems } = req.body;
      if (action === 'replace' && Array.isArray(replaceItems)) {
        refs[field] = replaceItems;
      }
      const arr = Array.isArray(refs[field]) ? [...refs[field]] : [];
      if (action === 'add') {
        arr.push({ ...item, _id: Date.now().toString() });
        refs[field] = arr;
      } else if (action === 'remove') {
        let idx = arr.findIndex(x => (x._id || x.id) === itemId);
        if (idx === -1) idx = arr.findIndex(x => x.descripcion === itemId);
        if (idx > -1) { arr.splice(idx, 1); refs[field] = arr; }
      } else if (action === 'update') {
        let idx = arr.findIndex(x => (x._id || x.id) === itemId);
        if (idx === -1) idx = arr.findIndex(x => x.descripcion === itemId);
        if (idx > -1) {
          // Ensure item gets an _id so future lookups use the proper path
          arr[idx] = { _id: arr[idx]._id || arr[idx].id || Date.now().toString(), ...arr[idx], ...item };
          refs[field] = arr;
        } else if (typeof itemId === 'string' && itemId.startsWith('lg-') && field === 'gastos_esperados') {
          // legacy gastos_fijos format
          const key = itemId.slice(3);
          if (refs.gastos_fijos && key in refs.gastos_fijos) {
            refs.gastos_fijos = { ...refs.gastos_fijos, [key]: item.monto ?? refs.gastos_fijos[key] };
          }
        } else if (itemId === 'legacy-sueldo' && field === 'ingresos_esperados') {
          // legacy ingreso_quincenal format
          if ('ingreso_quincenal' in refs) refs.ingreso_quincenal = item.monto ?? refs.ingreso_quincenal;
        }
      }
    }

    const { error } = await sb.from('usuarios').update({ external_refs: refs }).eq('telefono', phone);
    if (error) return res.status(500).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── CHAT DE PAREJA (Ángel ↔ Alicia) ──────────────────────────────────────────────────────────────
// Solo la pareja registrada (parejaDe) puede leer o escribir. Texto y archivos se cifran con AES-256-GCM
// antes de guardarse; la llave se deriva de un secreto del entorno (CHAT_KEY o SHARE_SECRET) y NO está en
// la base de datos. Ojo: si ese secreto cambia, lo guardado antes ya no se puede leer.
// Avisos push (Web Push/VAPID): el aviso solo dice "Nuevo mensaje de …", nunca el contenido.
const webpush = (() => { try { return require('web-push'); } catch (e) { console.error('web-push no instalado:', e.message); return null; } })();
const _chatSecreto = process.env.CHAT_KEY || SHARE_SECRET;
const CHAT_KEY = crypto.createHash('sha256').update('pareja-chat:' + _chatSecreto).digest();
const PAREJA_BUCKET = 'pareja-chat', PAREJA_MAX = 25 * 1024 * 1024;
function _cifrar(buf) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', CHAT_KEY, iv);
  const d = Buffer.concat([c.update(buf), c.final()]);
  return { iv, tag: c.getAuthTag(), d };
}
const cifrarTxt = t => { const { iv, tag, d } = _cifrar(Buffer.from(String(t), 'utf8')); return `v1.${iv.toString('base64')}.${tag.toString('base64')}.${d.toString('base64')}`; };
function descifrarTxt(s) {
  try {
    const [, iv, tag, d] = String(s).split('.');
    const c = crypto.createDecipheriv('aes-256-gcm', CHAT_KEY, Buffer.from(iv, 'base64'));
    c.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([c.update(Buffer.from(d, 'base64')), c.final()]).toString('utf8');
  } catch { return '🔒 Mensaje que no se pudo descifrar'; }
}
const cifrarBuf = b => { const { iv, tag, d } = _cifrar(b); return Buffer.concat([Buffer.from('FOS1'), iv, tag, d]); };
function descifrarBuf(b) {
  const c = crypto.createDecipheriv('aes-256-gcm', CHAT_KEY, b.subarray(4, 16));
  c.setAuthTag(b.subarray(16, 32));
  return Buffer.concat([c.update(b.subarray(32)), c.final()]);
}
// Llaves VAPID deterministas (derivadas del mismo secreto): no hay que guardarlas en ningún lado.
const VAPID = (() => {
  try {
    const priv = crypto.createHash('sha256').update('vapid:' + _chatSecreto).digest();
    const e = crypto.createECDH('prime256v1'); e.setPrivateKey(priv);
    return { pub: e.getPublicKey().toString('base64url'), priv: priv.toString('base64url') };
  } catch (e) { console.error('VAPID:', e.message); return null; }
})();
if (webpush && VAPID) webpush.setVapidDetails('mailto:avisos@us-finanzas.app', VAPID.pub, VAPID.priv);

const PAREJA_COLORES = ['#ec4899', '#8b5cf6', '#3b82f6', '#06b6d4', '#10b981', '#f59e0b', '#ef4444', '#64748b'];
const PAREJA_FONDOS  = ['liso', 'puntos', 'rosa', 'cielo', 'noche', 'papel', 'corazones', 'atardecer', 'menta', 'lavanda', 'oceano', 'grafito', 'foto', 'color'];
// Personalización del chat (como WhatsApp): fondo = diseño | color sólido | foto propia (cifrada en el bucket), atenuar, desenfocar y tamaño de letra
const _perfilOut = p => ({
  color: p.color || '', fondo: p.fondo || '', fondo_color: p.fondo_color || '', fondo_v: p.fondo_v || 0,
  atenuar: Math.max(0, Math.min(80, Math.round(Number(p.atenuar) || 0))), desenfocar: Math.max(0, Math.min(12, Math.round(Number(p.desenfocar) || 0))),
  fuente: ['s', 'm', 'l'].includes(p.fuente) ? p.fuente : 'm', foto_v: p.foto ? (p.foto_v || 1) : 0,
});
// Cada foto de fondo va en su propia ruta (con su versión): el almacenamiento guarda copias en caché y reutilizar la ruta serviría la foto vieja
const _fondoPath = (phone, v) => 'fondos/' + crypto.createHash('sha256').update('fondo:' + phone).digest('hex').slice(0, 32) + '-' + v;
const _quitarFondoArchivo = (phone, v) => (v ? sb.storage.from(PAREJA_BUCKET).remove([_fondoPath(phone, v)]).catch(() => {}) : Promise.resolve());
const _iso = () => new Date().toISOString();
async function _parejaO403(phone, res) {
  if (!phone) { res.status(400).json({ success: false, error: 'phone requerido' }); return null; }
  const par = await parejaDe(phone);
  if (!par) { res.status(403).json({ success: false, error: 'Este chat es solo para la pareja registrada' }); return null; }
  return par;
}
const _presW = new Map();
const _esGhost = req => String((req && req.headers && req.headers['x-ghost']) || '') === '1';
async function tocarPresencia(phone, enChat) {
  const t = Date.now();
  if (!enChat && t - (_presW.get(phone) || 0) < 20000) return;   // sin escribir a la base en cada sondeo
  _presW.set(phone, t);
  const row = { phone, last_seen: new Date(t).toISOString() };
  if (enChat) row.en_chat_hasta = new Date(t + 9000).toISOString();
  await sb.from('pareja_presencia').upsert(row, { onConflict: 'phone' });
}
async function _perfiles(phones) {
  const { data } = await sb.from('usuarios').select('telefono, nombre, external_refs').in('telefono', phones);
  const out = {};
  (data || []).forEach(u => { const p = (u.external_refs || {}).chat_perfil || {}; out[u.telefono] = { nombre: u.nombre || '', ..._perfilOut(p) }; });
  return out;
}
// El nombre del archivo también va cifrado ("v1.…"); los mensajes viejos sin cifrar se leen tal cual.
const _nombreArch = a => /^v1./.test(a?.nombre || '') ? descifrarTxt(a.nombre) : (a?.nombre || 'archivo');
function _msgOut(m, phone) {
  return { id: m.id, mio: m.de === phone, tipo: m.tipo, texto: m.cuerpo ? descifrarTxt(m.cuerpo) : '',
           archivo: m.archivo ? { nombre: _nombreArch(m.archivo), mime: m.archivo.mime, tamano: m.archivo.tamano } : null,
           meta: m.meta || null, at: m.created_at, leido: !!m.leido_at };
}
async function pushA(phone, payload, siempre) {
  if (!webpush || !VAPID) return;
  if (!siempre) {   // aviso de chat: no se manda si ya está viendo el chat
    const { data: pres } = await sb.from('pareja_presencia').select('en_chat_hasta').eq('phone', phone).maybeSingle();
    if (pres?.en_chat_hasta && new Date(pres.en_chat_hasta) > new Date()) return;
  }
  const { data: subs } = await sb.from('push_subs').select('*').eq('phone', phone);
  await Promise.all((subs || []).map(s => webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify(payload), { TTL: 86400 })
    .catch(async err => { if (err.statusCode === 404 || err.statusCode === 410) await sb.from('push_subs').delete().eq('endpoint', s.endpoint); })));
}
async function _avisarPar(de, par) {
  const { data: u } = await sb.from('usuarios').select('nombre').eq('telefono', de).maybeSingle();
  const nombre = /^angel$/i.test((u?.nombre || '').trim()) ? 'Ángel' : (u?.nombre || 'Tu pareja');
  pushA(par.telefono, { title: `💬 ${nombre}`, body: 'Nuevo mensaje', tag: 'pareja-chat', url: '/?chat=pareja' }).catch(() => {});
}

app.use(['/api/pareja', '/api/push/suscribir'], (req, res, next) => (_esGhost(req) && req.method !== 'GET')
  ? res.status(403).json({ success: false, error: 'Modo fantasma: solo lectura' }) : next());

// Mensajes (los últimos 80, o los nuevos desde ?desde=id, o anteriores con ?antes=id) + presencia de la pareja
app.get('/api/pareja/chat', async (req, res) => {
  try {
    const { phone } = req.query;
    const par = await _parejaO403(phone, res); if (!par) return;
    const ghost = _esGhost(req);
    const desde = parseInt(req.query.desde) || 0, antes = parseInt(req.query.antes) || 0, visto = req.query.visto === '1' && !ghost;   // fantasma: nunca marca leído
    const pares = [phone, par.telefono];
    let q = sb.from('pareja_mensajes').select('*').in('de', pares).in('para', pares).is('deleted_at', null);
    if (desde) q = q.gt('id', desde).order('id', { ascending: true }).limit(200);
    else if (antes) q = q.lt('id', antes).order('id', { ascending: false }).limit(60);
    else q = q.order('id', { ascending: false }).limit(80);
    if (visto) await sb.from('pareja_mensajes').update({ leido_at: _iso() }).eq('para', phone).eq('de', par.telefono).is('leido_at', null);
    const [{ data, error }, { data: pres }, perf, { data: ul }, { data: borr }] = await Promise.all([
      q,
      sb.from('pareja_presencia').select('*').eq('phone', par.telefono).maybeSingle(),
      _perfiles(pares),
      sb.from('pareja_mensajes').select('id').eq('de', phone).eq('para', par.telefono).not('leido_at', 'is', null).order('id', { ascending: false }).limit(1),
      desde ? sb.from('pareja_mensajes').select('id').in('de', pares).in('para', pares).not('deleted_at', 'is', null).gte('deleted_at', new Date(Date.now() - 120000).toISOString()) : Promise.resolve({ data: [] }),
    ]);
    if (error) return res.status(400).json({ success: false, error: error.message });
    if (!ghost) tocarPresencia(phone, visto).catch(() => {});
    const ahora = Date.now(), ls = pres?.last_seen ? new Date(pres.last_seen).getTime() : 0;
    const rows = (data || []).sort((a, b) => a.id - b.id).map(m => _msgOut(m, phone));
    const pp = perf[par.telefono] || {};
    res.json({ success: true,
      par: { nombre: /^angel$/i.test((par.nombre || '').trim()) ? 'Ángel' : (par.nombre || 'Tu pareja'), last_seen: pres?.last_seen || null,
             en_linea: ahora - ls < 45000, escribiendo: !!(pres?.escribiendo_hasta && new Date(pres.escribiendo_hasta).getTime() > ahora), foto_v: pp.foto_v || 0 },
      yo: perf[phone] || {}, mensajes: rows, ultimoLeido: ul?.[0]?.id || 0, borrados: (borr || []).map(b => b.id) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/pareja/no-leidos', async (req, res) => {
  try {
    const { phone } = req.query;
    const par = phone ? await parejaDe(phone) : null;
    if (!par) return res.json({ success: true, n: 0 });
    const { count } = await sb.from('pareja_mensajes').select('id', { count: 'exact', head: true })
      .eq('para', phone).eq('de', par.telefono).is('leido_at', null).is('deleted_at', null);
    res.json({ success: true, n: count || 0 });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/pareja/mensaje', async (req, res) => {
  try {
    const { phone, texto, meta } = req.body || {};
    const par = await _parejaO403(phone, res); if (!par) return;
    const t = String(texto || '').trim().slice(0, 4000);
    let m = null;
    if (meta && typeof meta === 'object' && ['nidito', 'wishlist'].includes(meta.kind)) {
      m = { kind: meta.kind, id: String(meta.id || '').slice(0, 64), titulo: String(meta.titulo || '').slice(0, 120),
            monto: Number(meta.monto) || 0, emoji: String(meta.emoji || '').slice(0, 8), detalle: String(meta.detalle || '').slice(0, 120) };
    }
    if (!t && !m) return res.status(400).json({ success: false, error: 'Mensaje vacío' });
    const { data, error } = await sb.from('pareja_mensajes').insert({ de: phone, para: par.telefono, tipo: m ? 'tarjeta' : 'texto', cuerpo: t ? cifrarTxt(t) : null, meta: m }).select().single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    tocarPresencia(phone, true).catch(() => {});
    sb.from('pareja_presencia').update({ escribiendo_hasta: null }).eq('phone', phone).then(() => {}, () => {});
    _avisarPar(phone, par);
    res.json({ success: true, data: _msgOut(data, phone) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Archivo de cualquier tipo (máx. 25 MB): llega crudo, se cifra y se guarda en un bucket privado
app.post('/api/pareja/archivo', express.raw({ type: () => true, limit: '26mb' }), async (req, res) => {
  try {
    const phone = String(req.headers['x-phone'] || '');
    const par = await _parejaO403(phone, res); if (!par) return;
    const buf = Buffer.isBuffer(req.body) ? req.body : null;
    if (!buf || !buf.length) return res.status(400).json({ success: false, error: 'Archivo vacío' });
    if (buf.length > PAREJA_MAX) return res.status(413).json({ success: false, error: 'El archivo pesa más de 25 MB' });
    const nombre = decodeURIComponent(String(req.headers['x-nombre'] || 'archivo')).replace(/[\\/\r\n]/g, '_').slice(0, 160) || 'archivo';
    const mime = String(req.headers['x-mime'] || 'application/octet-stream').split(';')[0].slice(0, 100);   // el cuerpo llega como octet-stream (así express.json no lo intercepta)
    const texto = decodeURIComponent(String(req.headers['x-texto'] || '')).trim().slice(0, 1000);
    const path = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
    const up = await sb.storage.from(PAREJA_BUCKET).upload(path, cifrarBuf(buf), { contentType: 'application/octet-stream', upsert: false });
    if (up.error) return res.status(400).json({ success: false, error: up.error.message });
    const { data, error } = await sb.from('pareja_mensajes').insert({ de: phone, para: par.telefono, tipo: 'archivo', cuerpo: texto ? cifrarTxt(texto) : null,
      archivo: { path, nombre: cifrarTxt(nombre), mime, tamano: buf.length } }).select().single();
    if (error) { await sb.storage.from(PAREJA_BUCKET).remove([path]); return res.status(400).json({ success: false, error: error.message }); }
    tocarPresencia(phone, true).catch(() => {});
    _avisarPar(phone, par);
    res.json({ success: true, data: _msgOut(data, phone) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Descarga: solo quien envió o recibió el mensaje. Solo imágenes/PDF/audio/video se muestran en línea;
// lo demás siempre se descarga (un HTML subido nunca se ejecuta dentro de la app).
const _MIME_INLINE = /^(image\/(png|jpe?g|gif|webp|heic|heif|avif)|application\/pdf|audio\/|video\/)/i;
app.get('/api/pareja/archivo/:id', async (req, res) => {
  try {
    const phone = String(req.query.phone || '');
    const par = await _parejaO403(phone, res); if (!par) return;
    const { data: m } = await sb.from('pareja_mensajes').select('de, para, archivo, deleted_at').eq('id', req.params.id).maybeSingle();
    if (!m || m.deleted_at || !m.archivo || ![m.de, m.para].includes(phone) || ![m.de, m.para].includes(par.telefono)) return res.status(404).send('No encontrado');
    const dl = await sb.storage.from(PAREJA_BUCKET).download(m.archivo.path);
    if (dl.error) return res.status(404).send('No encontrado');
    const plano = descifrarBuf(Buffer.from(await dl.data.arrayBuffer()));
    const inline = !req.query.dl && _MIME_INLINE.test(m.archivo.mime || '');
    res.set({ 'Content-Type': inline ? m.archivo.mime : (m.archivo.mime || 'application/octet-stream'), 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(_nombreArch(m.archivo))}`,
      'Cache-Control': 'private, max-age=86400' });
    res.send(plano);
  } catch (e) { res.status(500).send('Error'); }
});

app.delete('/api/pareja/mensaje/:id', async (req, res) => {
  try {
    const { phone } = req.body || {};
    const par = await _parejaO403(phone, res); if (!par) return;
    const { data: m } = await sb.from('pareja_mensajes').select('de, archivo').eq('id', req.params.id).maybeSingle();
    if (!m || m.de !== phone) return res.status(403).json({ success: false, error: 'Solo puedes borrar tus mensajes' });
    await sb.from('pareja_mensajes').update({ deleted_at: _iso(), cuerpo: null }).eq('id', req.params.id);
    if (m.archivo?.path) await sb.storage.from(PAREJA_BUCKET).remove([m.archivo.path]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/pareja/escribiendo', async (req, res) => {
  try {
    const { phone } = req.body || {};
    const par = await _parejaO403(phone, res); if (!par) return;
    await sb.from('pareja_presencia').upsert({ phone, last_seen: _iso(), escribiendo_hasta: new Date(Date.now() + 5000).toISOString() }, { onConflict: 'phone' });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Personalización: color y fondo (cómo lo ve cada quien) y foto de perfil (la ve la pareja)
app.post('/api/pareja/perfil', async (req, res) => {
  try {
    const { phone, perfil } = req.body || {};
    const par = await _parejaO403(phone, res); if (!par) return;
    const { data: u } = await sb.from('usuarios').select('external_refs').eq('telefono', phone).maybeSingle();
    const refs = { ...(u?.external_refs || {}) }, cur = { ...(refs.chat_perfil || {}) };
    if (perfil?.quitar_fondo_foto === true) {
      await _quitarFondoArchivo(phone, cur.fondo_v);
      delete cur.fondo_v; if (cur.fondo === 'foto') cur.fondo = '';
    }
    if (perfil?.restablecer === true) { cur.fondo = ''; cur.fondo_color = ''; cur.atenuar = 0; cur.desenfocar = 0; cur.fuente = 'm'; }
    if (perfil?.color !== undefined) cur.color = PAREJA_COLORES.includes(perfil.color) ? perfil.color : '';
    if (perfil?.fondo !== undefined) {
      const f = PAREJA_FONDOS.includes(perfil.fondo) ? perfil.fondo : '';
      if (f === 'foto' && !cur.fondo_v) return res.status(400).json({ success: false, error: 'Primero elige una foto de la galería' });
      cur.fondo = f;
    }
    if (perfil?.fondo_color !== undefined) cur.fondo_color = /^#[0-9a-f]{6}$/i.test(String(perfil.fondo_color)) ? String(perfil.fondo_color).toLowerCase() : '';
    if (perfil?.atenuar !== undefined) cur.atenuar = Math.max(0, Math.min(80, Math.round(Number(perfil.atenuar) || 0)));
    if (perfil?.desenfocar !== undefined) cur.desenfocar = Math.max(0, Math.min(12, Math.round(Number(perfil.desenfocar) || 0)));
    if (perfil?.fuente !== undefined) cur.fuente = ['s', 'm', 'l'].includes(perfil.fuente) ? perfil.fuente : 'm';
    if (perfil?.foto !== undefined) {
      if (perfil.foto === null) { delete cur.foto; cur.foto_v = Date.now(); }
      else if (/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(perfil.foto) && perfil.foto.length < 400000) { cur.foto = perfil.foto; cur.foto_v = Date.now(); }
      else return res.status(400).json({ success: false, error: 'Foto inválida (usa JPG, PNG o WebP)' });
    }
    refs.chat_perfil = cur;
    const { error } = await sb.from('usuarios').update({ external_refs: refs }).eq('telefono', phone);
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, perfil: _perfilOut(cur) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Foto de fondo del chat: llega ya recortada/comprimida como JPEG, se cifra y se guarda en el bucket privado. Solo la ve su dueño.
app.post('/api/pareja/fondo', express.raw({ type: () => true, limit: '3mb' }), async (req, res) => {
  try {
    const phone = String(req.headers['x-phone'] || '');
    const par = await _parejaO403(phone, res); if (!par) return;
    const buf = Buffer.isBuffer(req.body) ? req.body : null;
    if (!buf || buf.length < 200) return res.status(400).json({ success: false, error: 'Imagen vacía' });
    if (buf.length > 2.5 * 1024 * 1024) return res.status(413).json({ success: false, error: 'La imagen pesa demasiado' });
    if (!(buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF)) return res.status(400).json({ success: false, error: 'Formato no válido (usa una foto JPG)' });
    const nuevaV = Date.now();
    const up = await sb.storage.from(PAREJA_BUCKET).upload(_fondoPath(phone, nuevaV), cifrarBuf(buf), { contentType: 'application/octet-stream', upsert: true });
    if (up.error) return res.status(400).json({ success: false, error: up.error.message });
    const { data: u } = await sb.from('usuarios').select('external_refs').eq('telefono', phone).maybeSingle();
    const refs = { ...(u?.external_refs || {}) }, cur = { ...(refs.chat_perfil || {}) }, vieja = cur.fondo_v;
    cur.fondo_v = nuevaV; cur.fondo = 'foto';
    refs.chat_perfil = cur;
    const { error } = await sb.from('usuarios').update({ external_refs: refs }).eq('telefono', phone);
    if (error) { await _quitarFondoArchivo(phone, nuevaV); return res.status(400).json({ success: false, error: error.message }); }
    if (vieja && vieja !== nuevaV) await _quitarFondoArchivo(phone, vieja);   // la foto anterior ya no se usa
    res.json({ success: true, perfil: _perfilOut(cur) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.get('/api/pareja/fondo', async (req, res) => {
  try {
    const phone = String(req.query.phone || '');
    const par = await _parejaO403(phone, res); if (!par) return;
    const { data: u } = await sb.from('usuarios').select('external_refs').eq('telefono', phone).maybeSingle();
    const v = u?.external_refs?.chat_perfil?.fondo_v;
    if (!v) return res.status(404).send('Sin fondo');
    const dl = await sb.storage.from(PAREJA_BUCKET).download(_fondoPath(phone, v));
    if (dl.error) return res.status(404).send('Sin fondo');
    res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=604800', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; sandbox" });
    res.send(descifrarBuf(Buffer.from(await dl.data.arrayBuffer())));
  } catch (e) { res.status(500).send('Error'); }
});
app.get('/api/pareja/foto', async (req, res) => {
  try {
    const phone = String(req.query.phone || '');
    const par = await _parejaO403(phone, res); if (!par) return;
    const de = req.query.de === 'yo' ? phone : par.telefono;
    const { data: u } = await sb.from('usuarios').select('external_refs').eq('telefono', de).maybeSingle();
    const m = String(u?.external_refs?.chat_perfil?.foto || '').match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
    if (!m) return res.status(404).send('Sin foto');
    res.set({ 'Content-Type': m[1], 'Cache-Control': 'private, max-age=604800', 'X-Content-Type-Options': 'nosniff' });
    res.send(Buffer.from(m[2], 'base64'));
  } catch (e) { res.status(500).send('Error'); }
});

// ── COMPARTIR CON LA PAREJA (movimientos, gastos de la quincena, metas y negocios) ─────────────────────────────
// Cada quien decide qué comparte con su pareja (parejaDe: Ángel ↔ Alicia). Según la sección:
//  · metas y negocios se comparten para TRABAJAR JUNTOS (los dos ven y editan; solo quien los creó los elimina o deja de compartirlos);
//  · movimientos y gastos de la quincena se comparten para VER (la pareja los ve sin editar y puede copiarlos a lo suyo).
// Al compartir, la pareja recibe un aviso push. El calendario ya usa "etiquetados" y el Nidito comparte tarjeta por el chat.
const _nombreCorto = u => /^angel$/i.test(String(u?.nombre || '').trim()) ? 'Ángel' : (u?.nombre || 'Tu pareja');
async function _avisarCompartido(phone, par, titulo, cuerpo, ir) {
  try {
    const { data: u } = await sb.from('usuarios').select('nombre').eq('telefono', phone).maybeSingle();
    pushA(par.telefono, { title: titulo, body: cuerpo.replace('{n}', _nombreCorto(u)), tag: 'compartido-' + ir, url: '/?ir=' + ir }, true).catch(() => {});
  } catch { /* el aviso es opcional */ }
}
// Acceso a una meta: la dueña, o su pareja si la compartió
async function _metaAcceso(id, phone) {
  const { data: m } = await sb.from('metas').select('*').eq('id', id).is('deleted_at', null).maybeSingle();
  if (!m) return { err: 404 };
  if (m.user_phone === phone) return { m, dueno: true };
  if (m.compartida) { const par = await parejaDe(phone); if (par && par.telefono === m.user_phone) return { m, dueno: false }; }
  return { err: 403 };
}
const _gastoId = g => String(g._id || g.id || g.descripcion || '');

// Compartir / dejar de compartir. body: { phone, tipo: movimiento|meta|negocio|gasto, id, compartido, qKey?, origen?: 'q'|'plantilla' }
app.post('/api/compartir', async (req, res) => {
  try {
    const { phone, tipo, id, compartido, qKey, origen } = req.body || {};
    const par = await _parejaO403(phone, res); if (!par) return;
    const val = compartido === true;
    let titulo = '', cuerpo = '', ir = '';
    if (tipo === 'movimiento') {
      const { data, error } = await sb.from('movimientos').update({ compartido: val }).eq('id', id).eq('user_phone', phone).is('deleted_at', null).select('id').maybeSingle();
      if (error) return res.status(400).json({ success: false, error: error.message });
      if (!data) return res.status(404).json({ success: false, error: 'Ese movimiento ya no existe' });
      titulo = '💞 Movimiento compartido'; cuerpo = '{n} compartió un movimiento contigo'; ir = 'movimientos';
    } else if (tipo === 'meta') {
      const { data, error } = await sb.from('metas').update({ compartida: val, updated_at: new Date().toISOString() }).eq('id', id).eq('user_phone', phone).is('deleted_at', null).select('id, nombre').maybeSingle();
      if (error) return res.status(400).json({ success: false, error: error.message });
      if (!data) return res.status(404).json({ success: false, error: 'Esa meta ya no existe' });
      titulo = '🎯 Meta compartida'; cuerpo = `{n} compartió la meta «${String(data.nombre || '').slice(0, 60)}» para lograrla juntos`; ir = 'metas';
    } else if (tipo === 'negocio') {
      const { data, error } = await sb.from('neg_proyectos').update({ compartido: val, updated_at: new Date().toISOString() }).eq('id', id).eq('user_phone', phone).is('deleted_at', null).select('id, nombre').maybeSingle();
      if (error) return res.status(400).json({ success: false, error: error.message });
      if (!data) return res.status(404).json({ success: false, error: 'Ese negocio ya no existe' });
      titulo = '💼 Negocio compartido'; cuerpo = `{n} compartió el negocio «${String(data.nombre || '').slice(0, 60)}» para llevarlo juntos`; ir = 'negocios';
    } else if (tipo === 'gasto') {
      const { data: u } = await sb.from('usuarios').select('external_refs').eq('telefono', phone).maybeSingle();
      const refs = { ...(u?.external_refs || {}) };
      let lista = origen === 'plantilla' ? refs.gastos_esperados : (refs.budget_q || {})[qKey]?.gastos;
      if (!Array.isArray(lista)) return res.status(404).json({ success: false, error: 'Ese gasto ya no está en tu lista' });
      const i = lista.findIndex(g => _gastoId(g) === String(id));
      if (i < 0) return res.status(404).json({ success: false, error: 'Ese gasto ya no está en tu lista' });
      const g = { ...lista[i] }; if (val) g.compartido = true; else delete g.compartido;
      lista = [...lista]; lista[i] = g;
      if (origen === 'plantilla') refs.gastos_esperados = lista; else refs.budget_q = { ...(refs.budget_q || {}), [qKey]: { ...refs.budget_q[qKey], gastos: lista } };
      const { error } = await sb.from('usuarios').update({ external_refs: refs }).eq('telefono', phone);
      if (error) return res.status(400).json({ success: false, error: error.message });
      titulo = '💸 Gasto compartido'; cuerpo = `{n} compartió un gasto de su ${/-W/.test(String(qKey || '')) ? 'semana' : 'quincena'} contigo`; ir = 'quincena';
    } else return res.status(400).json({ success: false, error: 'Tipo no válido' });
    if (val) _avisarCompartido(phone, par, titulo, cuerpo, ir);
    res.json({ success: true, compartido: val });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Movimientos que la pareja compartió (solo lectura, sin medio de pago ni comentarios) y copia a los propios
app.get('/api/compartidos/movimientos', async (req, res) => {
  try {
    const phone = String(req.query.phone || '');
    const par = await _parejaO403(phone, res); if (!par) return;
    const f = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
    const hasta = f(req.query.hasta) || hoy(), desde = f(req.query.desde) || new Date(new Date(hasta + 'T12:00:00').getTime() - 60 * 864e5).toISOString().slice(0, 10);
    const [{ data: rows, error }, { data: mias }] = await Promise.all([
      sb.from('movimientos').select('id, fecha, tipo, concepto, categoria, monto').eq('user_phone', par.telefono).eq('compartido', true).is('deleted_at', null)
        .gte('fecha', desde).lte('fecha', hasta).order('fecha', { ascending: false }).order('id', { ascending: false }).limit(300),
      sb.from('movimientos').select('origen_compartido').eq('user_phone', phone).like('origen_compartido', par.telefono + ':%').is('deleted_at', null),
    ]);
    if (error) return res.status(400).json({ success: false, error: error.message });
    const copiados = new Set((mias || []).map(m => m.origen_compartido));
    res.json({ success: true, nombre: _nombreCorto(par), data: (rows || []).map(r => ({ ...r, copiado: copiados.has(par.telefono + ':' + r.id) })) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/compartidos/movimientos/copiar', async (req, res) => {
  try {
    const { phone, id, medio_pago } = req.body || {};
    const par = await _parejaO403(phone, res); if (!par) return;
    const { data: m } = await sb.from('movimientos').select('tipo, categoria, concepto, monto, fecha').eq('id', id).eq('user_phone', par.telefono).eq('compartido', true).is('deleted_at', null).maybeSingle();
    if (!m) return res.status(404).json({ success: false, error: 'Ese movimiento ya no está compartido' });
    const medio = mediosDe(await cuentasDefPorTelefono(phone)).includes(medio_pago) ? medio_pago : 'efectivo';
    const { data, error } = await sb.from('movimientos').insert({ user_phone: phone, tipo: m.tipo, categoria: m.categoria, concepto: m.concepto, monto: m.monto, fecha: m.fecha,
      medio_pago: medio, comentarios: 'Compartido por ' + _nombreCorto(par), origen_compartido: par.telefono + ':' + id }).select().single();
    if (error) return res.status(/duplicate|unique/i.test(error.message) ? 409 : 400).json({ success: false, error: /duplicate|unique/i.test(error.message) ? 'Ya lo agregaste a tus movimientos' : error.message });
    await aplicarImpactoCuentas(phone, null, data);
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Gastos de la quincena (o semana) que la pareja compartió, en el rango pedido, y copia a la propia
async function _clavesRango(phone, from, to) {
  const keys = [], d = new Date(from + 'T12:00:00'), fin = new Date(to + 'T12:00:00');
  for (let n = 0; d <= fin && n < 62; d.setDate(d.getDate() + 1), n++) { const k = await claveUnidad(phone, d.toISOString().slice(0, 10)); if (!keys.includes(k)) keys.push(k); }
  return keys;
}
app.get('/api/compartidos/gastos', async (req, res) => {
  try {
    const phone = String(req.query.phone || '');
    const par = await _parejaO403(phone, res); if (!par) return;
    const f = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : hoy();
    const from = f(req.query.from), to = f(req.query.to);
    const [{ data: up }, { data: yo }] = await Promise.all([
      sb.from('usuarios').select('external_refs').eq('telefono', par.telefono).maybeSingle(),
      sb.from('usuarios').select('external_refs').eq('telefono', phone).maybeSingle(),
    ]);
    const refsPar = up?.external_refs || {};
    const mios = new Set(Object.values((yo?.external_refs || {}).budget_q || {}).flatMap(q => (q.gastos || []).map(g => g.compartido_de).filter(Boolean)));
    const out = [];
    for (const key of await _clavesRango(par.telefono, from, to)) {
      gastosEsperadosQuincena(refsPar, key).filter(g => g.compartido === true && !String(g._id || '').startsWith('_')).forEach(g => {
        const cid = `${par.telefono}:${key}:${_gastoId(g)}`;
        out.push({ key, label: labelQuincena(key), id: _gastoId(g), descripcion: g.descripcion, monto: Number(g.monto) || 0, categoria: g.categoria || '', forma_pago: g.forma_pago || '', copiado: mios.has(cid) });
      });
    }
    res.json({ success: true, nombre: _nombreCorto(par), data: out });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/compartidos/gastos/copiar', async (req, res) => {
  try {
    const { phone, qKey, id, qKeyDestino } = req.body || {};
    const par = await _parejaO403(phone, res); if (!par) return;
    const { data: up } = await sb.from('usuarios').select('external_refs').eq('telefono', par.telefono).maybeSingle();
    const it = gastosEsperadosQuincena(up?.external_refs || {}, qKey).find(g => g.compartido === true && _gastoId(g) === String(id));
    if (!it) return res.status(404).json({ success: false, error: 'Ese gasto ya no está compartido' });
    const dest = /^\d{4}-(\d{2}-[AB]|W\d{2})$/.test(String(qKeyDestino || '')) ? qKeyDestino : await claveUnidad(phone, hoy());
    const { data: yo } = await sb.from('usuarios').select('external_refs').eq('telefono', phone).maybeSingle();
    const refs = { ...(yo?.external_refs || {}) }, bq = { ...(refs.budget_q || {}) }, cid = `${par.telefono}:${qKey}:${_gastoId(it)}`;
    if (Object.values(bq).some(q => (q.gastos || []).some(g => g.compartido_de === cid))) return res.status(409).json({ success: false, error: 'Ya lo agregaste a tus gastos' });
    const q = bq[dest] || { gastos: [], ingresos: [] };
    const nuevo = { _id: 'cp-' + Date.now().toString(36), descripcion: it.descripcion, monto: Number(it.monto) || 0, ...(it.categoria ? { categoria: it.categoria } : {}),
      ...(it.forma_pago ? { forma_pago: it.forma_pago } : {}), comentarios: 'Compartido por ' + _nombreCorto(par), compartido_de: cid };
    bq[dest] = { ...q, gastos: [...(Array.isArray(q.gastos) ? q.gastos : []), nuevo] };
    refs.budget_q = bq;
    const { error } = await sb.from('usuarios').update({ external_refs: refs }).eq('telefono', phone);
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true, data: nuevo });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Avisos push
app.get('/api/push/vapid', (_req, res) => res.json({ success: !!(webpush && VAPID), key: VAPID?.pub || '' }));
app.post('/api/push/suscribir', async (req, res) => {
  try {
    const { phone, sub } = req.body || {};
    if (!phone || !sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return res.status(400).json({ success: false, error: 'Suscripción inválida' });
    if (!/^https:\/\//.test(sub.endpoint)) return res.status(400).json({ success: false, error: 'Endpoint inválido' });
    const { error } = await sb.from('push_subs').upsert({ endpoint: sub.endpoint, phone, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }, { onConflict: 'endpoint' });
    if (error) return res.status(400).json({ success: false, error: error.message });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/push/baja', async (req, res) => {
  try { const { endpoint } = req.body || {}; if (endpoint) await sb.from('push_subs').delete().eq('endpoint', endpoint); res.json({ success: true }); }
  catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── SEED ADMIN AL STARTUP ──────────────────────────────────────────────────
// Si ADMIN_PHONE está definido, asigna automáticamente los registros huérfanos
// (TDC y metas sin user_phone) al admin. Configura en Railway env vars:
// ADMIN_PHONE=whatsapp:+521XXXXXXXXXX
async function seedAdminOnStartup() {
  const envPhone = process.env.ADMIN_PHONE;
  if (!envPhone) return;
  try {
    // El mismo número puede venir con otra forma (+52…, +521…, sin 52): se compara por sus últimos 10 dígitos
    // para no crear un usuario fantasma. Si ya existe un admin con ese número, se usa SU teléfono.
    const d10 = String(envPhone).replace(/D/g, '').slice(-10);
    const { data: admins } = await sb.from('usuarios').select('id, telefono, role');
    const mismos = (admins || []).filter(u => String(u.telefono || '').replace(/D/g, '').slice(-10) === d10);
    const canon = mismos.find(u => u.telefono === 'whatsapp:+52' + d10) || mismos.find(u => u.telefono === envPhone) || mismos[0];
    const adminPhone = canon ? canon.telefono : envPhone;
    const existing = canon;
    if (!existing) {
      await sb.from('usuarios').insert([{ telefono: adminPhone, role: 'ADMIN_A', ai_preference: 'GEMINI', ai_model: 'gemini-2.5-flash' }]);
    }
    const [r1, r2] = await Promise.all([
      sb.from('tdc').update({ user_phone: adminPhone }).eq('user_phone', ''),
      sb.from('metas').update({ user_phone: adminPhone }).eq('user_phone', ''),
    ]);
    const tdcCount = r1.count || 0, metasCount = r2.count || 0;
    console.log(`✅ Admin seeded: ${adminPhone} | TDC: ${tdcCount} | Metas: ${metasCount}`);
  } catch (e) { console.error('seedAdmin error:', e.message); }
}

// ── Compras desde Gmail (Apps Script → /api/correo/ingest → pop-up en la app) ──
const _correoDeps = { sb, genAI, geminiWithRetry, logUsage, SHARE_SECRET, pushA, medioCanonDe, canonCategoria,
  aplicarImpactoCuentas, conReintentos, learnPattern, esGhost: _esGhost };
CORREO = require('./correo')(app, _correoDeps);
// Gmail (índice de recibos/promociones/códigos) y Google Calendar en ambos sentidos, por el mismo script v3 de cada cuenta.
// Comparte deps con correo.js: google.js deja ahí calPendiente, que el latido usa para pedir la sincronización del calendario.
GOOGLE = require('./google')(app, Object.assign(_correoDeps, { tokenOk: CORREO.tokenOk, hoy, fmt }));

const PORT   = process.env.PORT || 3000;
const server = app.listen(PORT, async () => {
  console.log('[Us] v6 ready on port', PORT);
  await seedAdminOnStartup();
});

process.on('SIGTERM', () => {
  console.log('[shutdown] SIGTERM received');
  server.close(() => { console.log('[shutdown] HTTP closed'); process.exit(0); });
  setTimeout(() => process.exit(1), 10_000).unref();
});
