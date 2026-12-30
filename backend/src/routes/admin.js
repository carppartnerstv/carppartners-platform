// =====================================================================
// Rutas del panel de administración.  (Briefing 4.1, 5.4)
// Todas exigen JWT + role = 'admin'.
//   GET    /admin/dashboard      métricas (suscriptores activos, MRR, etc.)
//   GET    /admin/users          listado de suscriptores con filtros
//   POST   /admin/users          alta manual de suscriptor (sin Stripe)
//   POST   /admin/users/:id/courtesy-subscription  otorga/extiende cortesía
//   POST   /admin/users/:id/payment-reminder  recordatorio manual (sin plan)
//   GET    /admin/payment-reminders  a quién y si se suscribió después
//   GET    /admin/payments       historial de pagos (desde Stripe)
//   POST   /admin/videos         crea vídeo en catálogo
//   PUT    /admin/videos/:id     edita metadatos
//   DELETE /admin/videos/:id     despublica
// =====================================================================
import { Router } from 'express';
import { z } from 'zod';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import bcrypt from 'bcryptjs';
import { query, queryOne, withTransaction } from '../config/db.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { asyncHandler, badRequest, notFound, HttpError } from '../utils/errors.js';
import { stripe } from '../services/stripe.js';
import { getVideoMetadata } from '../services/vimeo.js';
import { sendMail } from '../services/mail.js';
import { setPasswordEmail, completeSignupReminderEmail, contactReplyEmail, inboxReplyEmail, composeEmail } from '../services/mailTemplates.js';
import { config } from '../config/index.js';
import sanitizeHtml from 'sanitize-html';
import { UAParser } from 'ua-parser-js';
import geoip from 'geoip-lite';
import { makeImageUpload } from '../utils/imageUpload.js';
import * as imap from '../services/imap.js';

// Nombre de país en español a partir del código ISO de geoip-lite (p. ej.
// "ES" -> "España") — Intl.DisplayNames es nativo de Node, no hace falta
// ninguna dependencia ni base de datos extra para esta parte.
const countryNames = new Intl.DisplayNames(['es'], { type: 'region' });

// ─── Configuración de subida de imágenes (avatares de crew, portadas de series,
// imagen social de páginas de contenido) ──────────────────────────────────────

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CREW_UPLOADS_DIR      = path.resolve(__dirname, '../../uploads/crew');
const SERIES_UPLOADS_DIR    = path.resolve(__dirname, '../../uploads/series');
const VIDEOS_UPLOADS_DIR    = path.resolve(__dirname, '../../uploads/videos');
const PAGES_UPLOADS_DIR     = path.resolve(__dirname, '../../uploads/pages');
const CAROUSELS_UPLOADS_DIR = path.resolve(__dirname, '../../uploads/carousels');
fs.mkdirSync(CREW_UPLOADS_DIR, { recursive: true });
fs.mkdirSync(SERIES_UPLOADS_DIR, { recursive: true });
fs.mkdirSync(VIDEOS_UPLOADS_DIR, { recursive: true });
fs.mkdirSync(PAGES_UPLOADS_DIR, { recursive: true });
fs.mkdirSync(CAROUSELS_UPLOADS_DIR, { recursive: true });

// makeImageUpload (JPG/PNG/WebP, máx 5 MB, redimensiona+comprime al vuelo)
// vive en utils/imageUpload.js — compartida con auth.js (avatar propio del
// usuario), antes duplicada entera en los dos sitios.
//
// Tamaños máximos por tipo: avatares siempre se ven pequeños y redondos;
// las portadas horizontales están pensadas para 16:9 1920×1080 (briefing)
// así que ese es también su tope; las verticales (2:3, carátula tipo
// póster) necesitan menos ancho pero más alto.
// El avatar de crew NO siempre se ve pequeño y redondo: en /crew/[slug] se
// reutiliza como portada a pantalla completa (ver comentario en esa página)
// — por eso lleva el mismo tope que las portadas, no el de un avatar normal.
const avatarUpload = makeImageUpload(CREW_UPLOADS_DIR, 'avatar', { maxWidth: 1920, maxHeight: 1080 });
const seriesCoverUpload = makeImageUpload(SERIES_UPLOADS_DIR, 'cover', { maxWidth: 1920, maxHeight: 1080 });
// Portada vertical (2:3): misma carpeta que la horizontal en series (nombres
// de archivo únicos, no colisionan); vídeos no tenían carpeta de subida
// propia hasta ahora (la miniatura horizontal siempre fue una URL pegada/
// autorellenada desde Vimeo, nunca un archivo subido).
const seriesCoverVerticalUpload = makeImageUpload(SERIES_UPLOADS_DIR, 'coverVertical', { maxWidth: 1200, maxHeight: 1800 });
const videoCoverVerticalUpload = makeImageUpload(VIDEOS_UPLOADS_DIR, 'coverVertical', { maxWidth: 1200, maxHeight: 1800 });
const pageImageUpload = makeImageUpload(PAGES_UPLOADS_DIR, 'image', { maxWidth: 1920, maxHeight: 1080 });
const carouselImageUpload = makeImageUpload(CAROUSELS_UPLOADS_DIR, 'image', { maxWidth: 1920, maxHeight: 1080 });

function deleteFileIfExists(filePath) {
  fs.unlink(filePath, () => {}); // fire-and-forget; si no existe, sin error
}

// Etiquetas y atributos permitidos en campos de texto enriquecido (bio de
// crew, descripción de series/películas)
const RICH_TEXT_SANITIZE_OPTIONS = {
  allowedTags: ['p', 'br', 'strong', 'b', 'em', 'i', 's', 'u', 'a', 'ul', 'ol', 'li'],
  allowedAttributes: { a: ['href', 'target', 'rel'] },
  allowedSchemes: ['http', 'https', 'mailto'],
  transformTags: {
    // Fuerza rel="noopener noreferrer" en todos los enlaces externos
    a: (_tagName, attribs) => ({
      tagName: 'a',
      attribs: { ...attribs, rel: 'noopener noreferrer' },
    }),
  },
};

export const adminRouter = Router();
adminRouter.use(requireAuth, requireAdmin);

// --- Dashboard --------------------------------------------------------
adminRouter.get(
  '/dashboard',
  asyncHandler(async (_req, res) => {
    // Misma definición exacta que la pestaña "Activos" de /admin/users
    // (SUB_LATERAL: una fila por usuario, status='active', sin admins) —
    // para que este número y el de esa pestaña coincidan siempre.
    const activeSubs = await queryOne(
      `SELECT COUNT(*)::int AS n FROM users u ${SUB_LATERAL} WHERE u.role <> 'admin' AND s.status = 'active'`,
    );
    // Misma definición exacta que status=publicado/programado en GET
    // /admin/videos — "publicado" excluye los programados a futuro (aunque
    // published=true), para que el número coincida con el filtro del listado.
    const publishedVideos = await queryOne(
      `SELECT COUNT(*)::int AS n FROM videos v
        WHERE v.published = true AND (v.published_at IS NULL OR v.published_at <= now())`,
    );
    const scheduledVideos = await queryOne(
      `SELECT COUNT(*)::int AS n FROM videos v
        WHERE v.published = true AND v.published_at IS NOT NULL AND v.published_at > now()`,
    );
    // Misma definición que "unread" de GET /admin/contact-messages, para que
    // el número coincida siempre con el de esa bandeja.
    const unreadMessages = await queryOne(
      `SELECT COUNT(*)::int AS n FROM contact_messages WHERE read_at IS NULL`,
    );
    // MRR oculto por ahora (a petición) — mrr: eliminado de la query y de la
    // respuesta. La lógica (deduplicada con SUB_LATERAL, ver historial de
    // git) sigue disponible si hay que recuperarla.

    res.json({
      activeSubscribers: activeSubs.n,
      publishedVideos: publishedVideos.n,
      scheduledVideos: scheduledVideos.n,
      unreadMessages: unreadMessages.n,
    });
  }),
);

// "Medianoche de hoy en Madrid", como timestamptz absoluto — NO se usa
// current_date ni current_timestamp::date a secas: el servidor corre en
// Etc/UTC, así que ambos calculan la medianoche en UTC, no en Madrid (~2h
// de desfase en verano/CEST). Esta expresión da el resultado correcto sin
// depender de qué timezone tenga configurada la sesión de Postgres.
const MADRID_TODAY_START_SQL = `(date_trunc('day', now() AT TIME ZONE 'Europe/Madrid') AT TIME ZONE 'Europe/Madrid')`;

// GET /admin/dashboard/plays-today — desglose por hora (0-23, hora de
// Madrid) de la actividad de visionado de hoy + listado de detalle. OJO:
// watch_history es un UPSERT por (user_id, video_id) — progreso, no un log
// de reproducciones — así que esto cuenta "vídeos con actividad hoy", no
// cada pulsación de play. Suficientemente preciso para el uso que se le da
// (pulso de actividad diaria), pero no es un contador de eventos exacto.
adminRouter.get(
  '/dashboard/plays-today',
  asyncHandler(async (_req, res) => {
    const { rows: hourlyRows } = await query(
      `SELECT EXTRACT(HOUR FROM (last_watched_at AT TIME ZONE 'Europe/Madrid'))::int AS hour, COUNT(*)::int AS count
         FROM watch_history
        WHERE last_watched_at >= ${MADRID_TODAY_START_SQL}
        GROUP BY hour`,
    );
    const byHour = Object.fromEntries(hourlyRows.map((r) => [r.hour, r.count]));
    const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, count: byHour[hour] ?? 0 }));

    const { rows: recent } = await query(
      `SELECT wh.last_watched_at, v.title, u.email, u.name
         FROM watch_history wh
         JOIN videos v ON v.id = wh.video_id
         JOIN users u ON u.id = wh.user_id
        WHERE wh.last_watched_at >= ${MADRID_TODAY_START_SQL}
        ORDER BY wh.last_watched_at DESC
        LIMIT 100`,
    );

    res.json({
      total: hourly.reduce((sum, h) => sum + h.count, 0),
      hourly,
      recent: recent.map((r) => ({ watchedAt: r.last_watched_at, title: r.title, email: r.email, name: r.name })),
    });
  }),
);

// GET /admin/dashboard/subscriber-evolution — altas y bajas por mes (últimos
// 12 meses) + evolución del total acumulado. "Altas" reutiliza
// MEMBER_SINCE_SQL (mismo criterio que "Miembros recientes": la fecha real
// de alta en Stripe, no subscriptions.created_at, por el mismo sesgo de
// WordPress creando una Suscripción nueva en cada renovación — ver más
// abajo). "Bajas" son usuarios cuya suscripción pasó a status='cancelled'
// ese mes: cancelled_at se refresca al momento real de baja EFECTIVA en
// markSubscriptionCancelled (services/subscriptions.js, dispara con
// customer.subscription.deleted) — no se confunde con una cancelación
// programada pero aún vigente, que se queda en status='active' con solo
// cancel_at_period_end=true.
//
// El "total" no se puede reconstruir con exactitud histórica: `subscriptions`
// solo guarda el periodo ACTUAL de cada suscripción (se sobreescribe en cada
// renovación, no hay un log de cada ciclo) — por eso se calcula como
// acumulado neto (altas - bajas) y se ancla al número real de HOY (misma
// query que "Suscriptores activos" más arriba), para que el último punto
// siempre coincida con esa tarjeta. Los meses más antiguos son una
// aproximación razonable, no un recuento exacto mes a mes.
//
// Nota: "renovaciones" NO está aquí — no hay ningún evento de renovación
// guardado hoy (ver el punto preparado-sin-implementar de
// invoice.billing_reason='subscription_cycle' en routes/stripe.js); haría
// falta una tabla de eventos nueva alimentada por el webhook para poder
// mostrarlo con datos reales.
const EVOLUTION_MONTHS = 11; // + el mes actual = 12 puntos

// Facturas pagadas de Stripe por mes (ingresos + billing_reason), compartido
// entre /dashboard/revenue y /dashboard/subscriber-evolution (esta última
// necesita `renewalCount` para apilarlo junto a altas/bajas). Paginar
// facturas vía `for await` es una serie de round-trips secuenciales a la
// API de Stripe — antes cada endpoint tiraba de Stripe por su cuenta, así
// que cargar el dashboard (los dos widgets casi a la vez) lo pedía DOS
// veces seguidas, duplicando la espera.
//
// OJO: cachear solo el RESULTADO ya resuelto no basta — si las dos
// peticiones llegan antes de que la primera termine (justo lo que pasa al
// cargar el dashboard, los dos widgets casi a la vez), ambas ven la caché
// vacía y lanzan su propia paginación completa igualmente. Por eso se
// cachea la PROMESA en curso (no el valor), asignada de forma síncrona
// antes del primer `await` — así la segunda petición, aunque llegue
// milisegundos después, reutiliza la misma promesa en vez de arrancar una
// paginación nueva.
let billingCache = null; // { expiresAt: number, promise: Promise<Map> }
async function fetchMonthlyBilling() {
  const now = Date.now();
  if (billingCache && billingCache.expiresAt > now) return billingCache.promise;

  const promise = (async () => {
    const sinceSec = Math.floor(now / 1000) - EVOLUTION_MONTHS * 31 * 86_400;
    const byMonth = new Map();
    for await (const invoice of stripe.invoices.list({ status: 'paid', created: { gte: sinceSec }, limit: 100 })) {
      const month = new Date(invoice.created * 1000).toISOString().slice(0, 7);
      const bucket = byMonth.get(month) ?? { revenueCents: 0, newCount: 0, renewalCount: 0 };
      bucket.revenueCents += invoice.amount_paid;
      if (invoice.billing_reason === 'subscription_create') bucket.newCount += 1;
      else if (invoice.billing_reason === 'subscription_cycle') bucket.renewalCount += 1;
      byMonth.set(month, bucket);
    }
    return byMonth;
  })();

  // Si Stripe falla, no queremos quedarnos devolviendo ese mismo error
  // durante 60s — se limpia la caché para que la siguiente petición reintente.
  promise.catch(() => { billingCache = null; });

  billingCache = { expiresAt: now + 60_000, promise };
  return promise;
}

adminRouter.get(
  '/dashboard/subscriber-evolution',
  asyncHandler(async (_req, res) => {
    const { rows } = await query(
      `WITH months AS (
         SELECT generate_series(
           date_trunc('month', current_date) - interval '${EVOLUTION_MONTHS} months',
           date_trunc('month', current_date),
           interval '1 month'
         ) AS month_start
       ),
       altas AS (
         SELECT date_trunc('month', ${MEMBER_SINCE_SQL}) AS month_start, COUNT(*)::int AS n
           FROM users u
          WHERE u.role <> 'admin'
          GROUP BY 1
       ),
       -- OJO: un usuario puede tener VARIAS filas en subscriptions a lo largo
       -- del tiempo (WordPress creaba un Customer/Suscripción nuevo en cada
       -- ciclo — ver MEMBER_SINCE_SQL más arriba). Contar cualquier fila con
       -- status='cancelled' sin más infla brutalmente las bajas con
       -- suscripciones antiguas ya abandonadas de gente que SIGUE siendo
       -- suscriptora (con otra fila vigente aparte) — por eso aquí se usa la
       -- misma fila "representativa" por usuario que SUB_LATERAL (prioriza una
       -- fila vigente ahora si existe) y solo cuenta como baja si ESA fila,
       -- la que de verdad decide su acceso hoy, es la cancelada.
       bajas AS (
         SELECT date_trunc('month', s.cancelled_at) AS month_start, COUNT(*)::int AS n
           FROM users u
           JOIN LATERAL (
             SELECT status, cancelled_at FROM subscriptions
              WHERE user_id = u.id
              ORDER BY
                (status IN ('active','trialing','past_due') AND (period_end IS NULL OR period_end > now())) DESC,
                period_end DESC NULLS FIRST
              LIMIT 1
           ) s ON true
          WHERE u.role <> 'admin' AND s.status = 'cancelled' AND s.cancelled_at IS NOT NULL
          GROUP BY 1
       )
       SELECT to_char(m.month_start, 'YYYY-MM') AS month,
              COALESCE(a.n, 0) AS new_count,
              COALESCE(b.n, 0) AS cancelled_count
         FROM months m
         LEFT JOIN altas a ON a.month_start = m.month_start
         LEFT JOIN bajas b ON b.month_start = m.month_start
        ORDER BY m.month_start`,
    );

    // Mismo criterio exacto que "Suscriptores activos" de GET /admin/dashboard.
    const activeToday = await queryOne(
      `SELECT COUNT(*)::int AS n FROM users u ${SUB_LATERAL} WHERE u.role <> 'admin' AND s.status = 'active'`,
    );

    // Renovaciones: de Stripe (billing_reason), no de nuestra BD — ver
    // fetchMonthlyBilling. Llamada en proceso (no HTTP), así no duplica la
    // espera de Stripe que ya paga /dashboard/revenue.
    const billingByMonth = await fetchMonthlyBilling();

    let net = 0;
    const withNet = rows.map((r) => {
      net += r.new_count - r.cancelled_count;
      return {
        month: r.month,
        newCount: r.new_count,
        cancelledCount: r.cancelled_count,
        renewalCount: billingByMonth.get(r.month)?.renewalCount ?? 0,
        net,
      };
    });
    const offset = activeToday.n - (withNet[withNet.length - 1]?.net ?? 0);

    res.json({
      months: withNet.map((r) => ({
        month: r.month,
        newCount: r.newCount,
        cancelledCount: r.cancelledCount,
        renewalCount: r.renewalCount,
        // El acumulado es una aproximación (ver comentario de arriba) — nunca
        // tiene sentido mostrar un total negativo, así que se recorta a 0 por
        // si el desfase de algún mes antiguo empuja la cuenta por debajo.
        total: Math.max(0, r.net + offset),
      })),
    });
  }),
);

// GET /admin/dashboard/revenue — ingresos reales por mes (últimos 12 meses),
// directo de Stripe (facturas pagadas), no de nuestra BD: es la única fuente
// que de verdad distingue cobro de alta nueva (`billing_reason:
// 'subscription_create'`) de cobro de renovación (`'subscription_cycle'`) —
// nuestra tabla `subscriptions` no lo puede dar (ver comentario de
// subscriber-evolution más arriba). `newCount`/`renewalCount` quedan listos
// para enlazarlos más adelante al portlet de evolución como tercera serie
// apilada; de momento el frontend solo usa `revenueCents`.
// OJO: `amount_paid` es lo cobrado en el momento de la factura — un reembolso
// posterior no lo resta aquí (simplificación aceptada para una gráfica de
// tendencia, no para contabilidad exacta). Solo cubre suscripciones de
// Stripe: las de cortesía no generan factura.
adminRouter.get(
  '/dashboard/revenue',
  asyncHandler(async (_req, res) => {
    const byMonth = await fetchMonthlyBilling();

    const months = [];
    const cursor = new Date();
    cursor.setUTCDate(1);
    for (let i = EVOLUTION_MONTHS; i >= 0; i--) {
      const d = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() - i, 1));
      const month = d.toISOString().slice(0, 7);
      const bucket = byMonth.get(month) ?? { revenueCents: 0, newCount: 0, renewalCount: 0 };
      months.push({ month, ...bucket });
    }

    res.json({ months });
  }),
);

// Ventana de ambos widgets "recientes" del dashboard — 1 mes.
const RECENT_WINDOW_DAYS = 29;

// Fecha de referencia para "cuándo se hizo miembro" — el mismo COALESCE que
// ya usa el ORDER BY de /admin/users (sort=created_at). Usar solo
// users.created_at (cuándo insertamos NOSOTROS la fila) provocaba un pico
// gigante y falso el día de la migración masiva a producción — cientos de
// personas que llevaban meses siendo clientes de Stripe aparecían como
// "altas nuevas" solo porque ese día las sincronizamos. stripe_created_at
// es la fecha real de alta en Stripe (rellenada por migrate-stripe.js y por
// el propio webhook al crear una cuenta), así que no tiene ese sesgo.
const MEMBER_SINCE_SQL = 'COALESCE(u.stripe_created_at, u.created_at)';

// GET /admin/dashboard/recent-members — equivalente al widget "Miembros
// recientes" del panel de ARMember en WordPress. NO cuenta
// subscriptions.created_at — el sistema antiguo de WordPress crea una
// Suscripción de Stripe NUEVA en cada renovación (no reutiliza la misma,
// visto durante toda la incidencia de agosto), así que contar filas de
// `subscriptions` inflaba brutalmente el número (cientos de "altas" que en
// realidad eran renovaciones de la misma gente).
adminRouter.get(
  '/dashboard/recent-members',
  asyncHandler(async (_req, res) => {
    const { rows: series } = await query(
      `SELECT to_char(d::date, 'YYYY-MM-DD') AS date, COUNT(u.id)::int AS count
         FROM generate_series(current_date - interval '${RECENT_WINDOW_DAYS} days', current_date, interval '1 day') d
         LEFT JOIN users u ON ${MEMBER_SINCE_SQL}::date = d::date AND u.role <> 'admin'
        GROUP BY d
        ORDER BY d`,
    );

    const { rows: recent } = await query(
      `SELECT u.email, u.name, s.plan, ${MEMBER_SINCE_SQL} AS member_since
         FROM users u
         LEFT JOIN LATERAL (
           SELECT plan FROM subscriptions WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1
         ) s ON true
        WHERE u.role <> 'admin'
        ORDER BY member_since DESC
        LIMIT 10`,
    );

    res.json({
      series: series.map((r) => ({ date: r.date, count: r.count })),
      recent: recent.map((r) => ({ email: r.email, name: r.name, plan: r.plan, createdAt: r.member_since })),
    });
  }),
);

// GET /admin/dashboard/recent-cancellations — espejo de "Miembros
// recientes" pero de bajas: serie diaria (misma ventana de 29 días) +
// listado de las últimas bajas reales. Mismo cuidado que en
// subscriber-evolution: se usa la suscripción "representativa" de cada
// usuario (prioriza una vigente si existe) y solo cuenta como baja si ESA
// fila es la cancelada — evita contar restos de Customers duplicados de
// WordPress de gente que en realidad sigue siendo suscriptora.
//
// "Cuotas pagadas": nº de facturas pagadas en Stripe de ese cliente — para
// cortesías (sin stripe_customer_id, nunca facturan) queda null, el
// frontend lo muestra como "Cortesía" en vez de un número.
adminRouter.get(
  '/dashboard/recent-cancellations',
  asyncHandler(async (_req, res) => {
    const CANCELLED_LATERAL = `JOIN LATERAL (
      SELECT plan, status, cancelled_at, source FROM subscriptions
       WHERE user_id = u.id
       ORDER BY
         (status IN ('active','trialing','past_due') AND (period_end IS NULL OR period_end > now())) DESC,
         period_end DESC NULLS FIRST
       LIMIT 1
    ) s ON true`;

    const { rows: series } = await query(
      `SELECT to_char(d::date, 'YYYY-MM-DD') AS date, COUNT(c.id)::int AS count
         FROM generate_series(current_date - interval '${RECENT_WINDOW_DAYS} days', current_date, interval '1 day') d
         LEFT JOIN (
           SELECT u.id, s.cancelled_at
             FROM users u ${CANCELLED_LATERAL}
            WHERE u.role <> 'admin' AND s.status = 'cancelled' AND s.cancelled_at IS NOT NULL
         ) c ON c.cancelled_at::date = d::date
        GROUP BY d
        ORDER BY d`,
    );

    const { rows: recent } = await query(
      `SELECT u.email, u.name, u.stripe_customer_id, s.plan, s.source, s.cancelled_at
         FROM users u ${CANCELLED_LATERAL}
        WHERE u.role <> 'admin' AND s.status = 'cancelled' AND s.cancelled_at IS NOT NULL
        ORDER BY s.cancelled_at DESC
        LIMIT 10`,
    );

    // Una llamada a Stripe por persona de la lista (como mucho 10, en
    // paralelo) — no se guarda en nuestra BD cuántas cuotas pagó, así que
    // no hay forma de sacarlo sin preguntarle a Stripe directamente.
    const paidInstalments = await Promise.all(
      recent.map(async (r) => {
        if (r.source !== 'stripe' || !r.stripe_customer_id) return null;
        try {
          const invoices = await stripe.invoices.list({ customer: r.stripe_customer_id, status: 'paid', limit: 100 });
          return invoices.data.length;
        } catch {
          return null; // no bloquea el listado si Stripe falla puntualmente para una fila
        }
      }),
    );

    res.json({
      series: series.map((r) => ({ date: r.date, count: r.count })),
      recent: recent.map((r, i) => ({
        email: r.email,
        name: r.name,
        plan: r.plan,
        source: r.source,
        cancelledAt: r.cancelled_at,
        paidInstalments: paidInstalments[i],
      })),
    });
  }),
);

// GET /admin/dashboard/recent-payments — RETIRADO, sustituido por
// /admin/dashboard/revenue (ingresos reales por mes desde Stripe). La
// lógica sigue en el historial de git si hace falta recuperarla.
// `fetchRecentPayments` se mantiene: la sigue usando GET /admin/payments.

// --- Métricas de lanzamiento -------------------------------------------
// Embudo de activación de los suscriptores migrados desde WordPress/Stripe
// — solo lectura, no modifica nada. Excluye role='admin' de TODOS los
// conteos. La misma condición de acceso que requireSubscription (auth.js)
// se repite aquí a propósito (igual que en scripts/send-launch-campaign.js)
// para que "activo" signifique siempre lo mismo en todo el proyecto.
//
// "Han accedido alguna vez" usa users.last_login_at (migración 020),
// actualizado en cada POST /auth/login correcto — exacto, ya no es un proxy.
// La apertura de email NO se puede medir (SMTP sin tracking), así que el
// embudo empieza en "creó contraseña", no antes.
const LAUNCH_ACCESS_SQL = `
  EXISTS (
    SELECT 1 FROM subscriptions s
     WHERE s.user_id = u.id
       AND s.status IN ('active', 'trialing', 'past_due')
       AND (s.period_end IS NULL OR s.period_end > now())
  )
`;

adminRouter.get(
  '/launch-metrics',
  asyncHandler(async (_req, res) => {
    const funnel = await queryOne(
      `WITH base AS (
         SELECT
           u.id,
           u.password_hash IS NOT NULL AS has_password,
           u.last_login_at IS NOT NULL AS logged_in,
           EXISTS (SELECT 1 FROM watch_history wh WHERE wh.user_id = u.id) AS watched,
           EXISTS (SELECT 1 FROM video_ratings vr WHERE vr.user_id = u.id) AS rated
         FROM users u
         WHERE u.role <> 'admin'
       )
       SELECT
         COUNT(*)::int AS migrated,
         COUNT(*) FILTER (WHERE has_password)::int AS with_password,
         COUNT(*) FILTER (WHERE NOT has_password)::int AS without_password,
         COUNT(*) FILTER (WHERE logged_in)::int AS has_accessed,
         COUNT(*) FILTER (WHERE watched)::int AS has_watched,
         COUNT(*) FILTER (WHERE rated)::int AS has_rated
       FROM base`,
    );

    const subs = await queryOne(
      `WITH base AS (
         SELECT u.id, u.password_hash IS NOT NULL AS has_password, ${LAUNCH_ACCESS_SQL} AS has_access
         FROM users u
         WHERE u.role <> 'admin'
       )
       SELECT
         COUNT(*) FILTER (WHERE has_access)::int AS active,
         COUNT(*) FILTER (WHERE NOT has_access)::int AS inactive,
         COUNT(*) FILTER (WHERE has_access AND has_password)::int AS active_with_password,
         COUNT(*) FILTER (WHERE has_access AND NOT has_password)::int AS active_without_password
       FROM base`,
    );

    const { rows: topWatched } = await query(
      `SELECT v.id, v.title, COUNT(wh.id)::int AS viewers
         FROM watch_history wh
         JOIN videos v ON v.id = wh.video_id
         JOIN users u ON u.id = wh.user_id
        WHERE u.role <> 'admin'
        GROUP BY v.id, v.title
        ORDER BY viewers DESC, v.title
        LIMIT 10`,
    );

    const { rows: topRated } = await query(
      `SELECT v.id, v.title, ROUND(AVG(vr.rating)::numeric, 2) AS avg_rating, COUNT(*)::int AS votes
         FROM video_ratings vr
         JOIN videos v ON v.id = vr.video_id
         JOIN users u ON u.id = vr.user_id
        WHERE u.role <> 'admin'
        GROUP BY v.id, v.title
        ORDER BY avg_rating DESC, votes DESC, v.title
        LIMIT 10`,
    );

    res.json({
      funnel: {
        migrated: funnel.migrated,
        withPassword: funnel.with_password,
        withoutPassword: funnel.without_password,
        hasAccessed: funnel.has_accessed,
        hasWatched: funnel.has_watched,
        hasRated: funnel.has_rated,
      },
      subscriptions: {
        active: subs.active,
        inactive: subs.inactive,
        activeWithPassword: subs.active_with_password,
        activeWithoutPassword: subs.active_without_password,
      },
      topWatched: topWatched.map((r) => ({ id: r.id, title: r.title, viewers: r.viewers })),
      topRated: topRated.map((r) => ({
        id: r.id,
        title: r.title,
        avgRating: r.avg_rating === null ? null : Number(r.avg_rating),
        votes: r.votes,
      })),
    });
  }),
);

// GET /admin/launch-metrics/recent-activity?minutes=30 — quién ha iniciado
// sesión en los últimos N minutos (ventana configurable desde el panel).
// Señal exacta (users.last_login_at), no un proxy — excluye admins. Tope
// subido a 10080 (7 días) — con 1440 (24h) de tope, la vista salía casi
// vacía casi siempre por el poco tráfico y había que ir a ampliarla a mano
// cada vez que se entraba a mirar el panel.
adminRouter.get(
  '/launch-metrics/recent-activity',
  asyncHandler(async (req, res) => {
    const minutes = Math.min(Math.max(parseInt(req.query.minutes ?? '30', 10) || 30, 1), 10080);

    const countRow = await queryOne(
      `SELECT COUNT(*)::int AS n FROM users
        WHERE role <> 'admin' AND last_login_at >= now() - (interval '1 minute' * $1::int)`,
      [minutes],
    );
    const { rows } = await query(
      `SELECT email, name, last_login_at FROM users
        WHERE role <> 'admin' AND last_login_at >= now() - (interval '1 minute' * $1::int)
        ORDER BY last_login_at DESC
        LIMIT 200`,
      [minutes],
    );

    res.json({ minutes, total: countRow.n, users: rows });
  }),
);

// GET /admin/launch-metrics/login-history — últimos 100 inicios de sesión
// reales (login_history, historial completo — a diferencia de
// users.last_login_at, que solo guarda el último). Excluye admins, igual
// que el resto de este panel.
adminRouter.get(
  '/launch-metrics/login-history',
  asyncHandler(async (_req, res) => {
    const { rows } = await query(
      `SELECT lh.logged_in_at, lh.last_seen_at, u.email, u.name
         FROM login_history lh
         JOIN users u ON u.id = lh.user_id
        WHERE u.role <> 'admin'
        ORDER BY lh.logged_in_at DESC
        LIMIT 100`,
    );
    res.json({
      logins: rows.map((r) => ({
        loggedInAt: r.logged_in_at,
        lastSeenAt: r.last_seen_at,
        email: r.email,
        name: r.name,
      })),
    });
  }),
);

// --- Suscriptores -----------------------------------------------------

// Lateral reutilizable para "la" suscripción de cada usuario a mostrar en el
// panel: prioriza una fila vigente ahora mismo (status válido y no caducada,
// incluida la cortesía indefinida con period_end NULL) sobre cualquier otra
// fila con fecha pero ya caducada — si no, un ORDER BY period_end normal
// puede elegir un Stripe antiguo y caducado en vez de una cortesía indefinida
// vigente, mostrando una fecha de fin desactualizada. Si ninguna fila está
// vigente (usuario sin acceso), cae en la más reciente para poder mostrar su
// último estado (p. ej. "cancelled").
const SUB_LATERAL = `LEFT JOIN LATERAL (
  SELECT plan, status, period_end, source FROM subscriptions
   WHERE user_id = u.id
   ORDER BY
     (status IN ('active','trialing','past_due') AND (period_end IS NULL OR period_end > now())) DESC,
     period_end DESC NULLS FIRST
   LIMIT 1
) s ON true`;

// Contadores por estado (para las pestañas del panel). Los admins (role=
// 'admin') quedan fuera de todas las pestañas de estado de suscripción
// (activos, vencidos, cancelados, cortesía, con suscripción) — tienen su
// propia pestaña "Administradores". "Todos" sigue siendo literalmente
// todos los usuarios, admins incluidos.
adminRouter.get(
  '/users/stats',
  asyncHandler(async (_req, res) => {
    const { rows } = await query(
      `SELECT COALESCE(s.status, '__none__') AS status, COUNT(*)::int AS count
         FROM users u ${SUB_LATERAL}
        WHERE u.role <> 'admin'
        GROUP BY s.status`,
    );
    const counts = { active: 0, trialing: 0, past_due: 0, cancelled: 0, courtesy: 0, admin: 0, with_subscription: 0, no_plan: 0, total: 0 };
    for (const r of rows) {
      if (r.status !== '__none__') {
        counts[r.status] = r.count;
        counts.with_subscription += r.count;
      } else {
        counts.no_plan = r.count;
      }
    }
    // Cortesía es una dimensión aparte (source, no status) — se cuenta por
    // separado en vez de agruparla con el resto.
    const courtesyRow = await queryOne(
      `SELECT COUNT(*)::int AS n FROM users u ${SUB_LATERAL} WHERE s.source = 'courtesy' AND u.role <> 'admin'`,
    );
    counts.courtesy = courtesyRow.n;

    const adminRow = await queryOne(`SELECT COUNT(*)::int AS n FROM users WHERE role = 'admin'`);
    counts.admin = adminRow.n;

    const totalRow = await queryOne(`SELECT COUNT(*)::int AS n FROM users`);
    counts.total = totalRow.n;
    res.json({ counts });
  }),
);

adminRouter.get(
  '/users',
  asyncHandler(async (req, res) => {
    const limit = Math.min(parseInt(req.query.limit ?? '50', 10), 200);
    const offset = Math.max(parseInt(req.query.offset ?? '0', 10), 0);
    const { status, q, sort, order } = req.query;

    // Lista blanca de columnas ordenables — nunca interpolar el nombre de
    // columna directamente desde el query param (inyección SQL).
    const SORT_COLUMNS = {
      email:       'u.email',
      plan:        's.plan',
      status:      's.status',
      period_end:  's.period_end',
      created_at:  'COALESCE(u.stripe_created_at, u.created_at)',
    };
    const sortCol = SORT_COLUMNS[sort] ?? SORT_COLUMNS.created_at;
    const sortDir = order === 'asc' ? 'ASC' : 'DESC';

    const filters = [];
    const params = [];

    // 'with_subscription', 'courtesy' y 'admin' son valores especiales: no
    // son un status real, sino que filtran por otra columna (source / role).
    // 'admin' es la única pestaña que SÍ incluye administradores — el resto
    // de pestañas de estado los excluye (tienen su propia pestaña).
    if (status === 'admin') {
      filters.push(`u.role = 'admin'`);
    } else if (status === 'with_subscription') {
      filters.push(`s.status IS NOT NULL`);
      filters.push(`u.role <> 'admin'`);
    } else if (status === 'no_plan') {
      filters.push(`s.status IS NULL`);
      filters.push(`u.role <> 'admin'`);
    } else if (status === 'courtesy') {
      filters.push(`s.source = 'courtesy'`);
      filters.push(`u.role <> 'admin'`);
    } else if (status) {
      params.push(status);
      filters.push(`s.status = $${params.length}`);
      filters.push(`u.role <> 'admin'`);
    }
    if (q) {
      params.push(`%${q}%`);
      filters.push(`(u.email ILIKE $${params.length} OR u.name ILIKE $${params.length})`);
    }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';

    // Total de coincidencias (sin paginar)
    const countRow = await queryOne(
      `SELECT COUNT(*)::int AS total FROM users u ${SUB_LATERAL} ${where}`,
      params,
    );

    params.push(limit, offset);
    // created_at: fecha real de alta como cliente en Stripe si se conoce
    // (stripe_created_at, backfill/migración), si no la de registro en
    // nuestra BD (altas nuevas no migradas) — para los migrados evita
    // mostrar la fecha en que se ejecutó la migración como si fuera su
    // antigüedad real. Mismo criterio en el ORDER BY, para que el orden
    // coincida con lo mostrado.
    const { rows } = await query(
      `SELECT u.id, u.email, u.name, COALESCE(u.stripe_created_at, u.created_at) AS created_at,
              s.plan, s.status, s.period_end, s.source, ecl.sent_at AS reminder_sent_at,
              u.stripe_duplicate_count
         FROM users u ${SUB_LATERAL}
         LEFT JOIN LATERAL (
           SELECT sent_at FROM email_campaign_log
            WHERE user_id = u.id AND campaign = 'payment_reminder'
            LIMIT 1
         ) ecl ON true
        ${where}
        ORDER BY ${sortCol} ${sortDir} NULLS LAST
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    res.json({ users: rows, limit, offset, total: countRow.total });
  }),
);

// Precio de referencia por plan — mismo criterio que el MRR del dashboard
// (no hay tabla de precios propia, son los dos planes fijos del briefing).
const PLAN_AMOUNTS = { monthly: 9.99, annual: 89.99 };

// GET /admin/users/:id/detail — historial completo de un suscriptor para el
// popup de detalle: TODAS sus filas de subscriptions (no solo la vigente,
// a diferencia del listado), sus cargos reales de Stripe (si tiene
// stripe_customer_id) y su historial de inicio de sesión. Solo lectura.
adminRouter.get(
  '/users/:id/detail',
  asyncHandler(async (req, res) => {
    const user = await queryOne(
      `SELECT id, email, name, avatar_url, created_at, last_login_at, stripe_customer_id, stripe_created_at
         FROM users WHERE id = $1`,
      [req.params.id],
    );
    if (!user) throw notFound('Usuario no encontrado', 'USER_NOT_FOUND');

    const { rows: subscriptions } = await query(
      `SELECT id, source, plan, status, period_start, period_end, cancelled_at, cancel_at_period_end, created_at
         FROM subscriptions WHERE user_id = $1 ORDER BY created_at DESC`,
      [user.id],
    );

    const { rows: loginHistory } = await query(
      `SELECT logged_in_at, last_seen_at, ip_address, user_agent
         FROM login_history WHERE user_id = $1
        ORDER BY logged_in_at DESC LIMIT 20`,
      [user.id],
    );

    const { rows: watchHistory } = await query(
      `SELECT v.id AS video_id, v.title, v.slug, h.progress_sec, h.completed, h.last_watched_at
         FROM watch_history h
         JOIN videos v ON v.id = h.video_id
        WHERE h.user_id = $1
        ORDER BY h.last_watched_at DESC
        LIMIT 50`,
      [user.id],
    );

    // Busca TODOS los Customer de Stripe con este email (no solo el enlazado
    // en stripe_customer_id) — WordPress crea uno nuevo por ciclo/alta (ver
    // scripts/find-stale-customer-links.js), así que alguien con varios
    // Customer tenía su historial de pagos incompleto si solo mirábamos el
    // enlazado. search() es insensible a mayúsculas, a diferencia de list().
    let payments = [];
    let stripeCustomerIds = [];
    if (user.stripe_customer_id || user.email) {
      try {
        const escaped = user.email.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        const found = await stripe.customers.search({ query: `email:'${escaped}'`, limit: 10 });
        stripeCustomerIds = found.data.map((c) => c.id);
        // Por si el Customer enlazado no aparece en la búsqueda por email
        // (p. ej. se le cambió el email en Stripe por separado) — no debe
        // desaparecer de la lista ni perder sus cargos.
        if (user.stripe_customer_id && !stripeCustomerIds.includes(user.stripe_customer_id)) {
          stripeCustomerIds.push(user.stripe_customer_id);
        }

        const chargesByCustomer = await Promise.all(
          stripeCustomerIds.map((customerId) =>
            stripe.charges.list({ customer: customerId, limit: 20 })
              .then((r) => r.data.map((c) => ({ ...c, _customerId: customerId })))
              .catch((err) => {
                console.error(`[admin] No se pudieron leer los cargos de ${customerId}:`, err.message);
                return [];
              }),
          ),
        );

        payments = chargesByCustomer
          .flat()
          .sort((a, b) => b.created - a.created)
          .slice(0, 30)
          .map((c) => ({
            id: c.id,
            amount: c.amount,
            currency: c.currency,
            status: c.status,
            refunded: c.refunded,
            created: new Date(c.created * 1000).toISOString(),
            stripeCustomerId: c._customerId,
          }));
      } catch (err) {
        // No debe romper el popup si Stripe falla puntualmente — se
        // muestra el resto de la información igualmente.
        console.error(`[admin] No se pudo buscar Customers de Stripe para ${user.email}:`, err.message);
      }
    }

    res.json({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        avatarUrl: user.avatar_url,
        createdAt: user.created_at,
        lastLoginAt: user.last_login_at,
        stripeCustomerId: user.stripe_customer_id,
        stripeCreatedAt: user.stripe_created_at,
        // Todos los Customer de Stripe encontrados con este email — si hay
        // más de uno, el frontend avisa (ver find-stale-customer-links.js:
        // WordPress crea un Customer nuevo por ciclo/alta).
        stripeCustomerIds,
      },
      subscriptions: subscriptions.map((s) => ({
        id: s.id,
        source: s.source,
        plan: s.plan,
        status: s.status,
        periodStart: s.period_start,
        periodEnd: s.period_end,
        cancelledAt: s.cancelled_at,
        cancelAtPeriodEnd: s.cancel_at_period_end,
        createdAt: s.created_at,
        amount: PLAN_AMOUNTS[s.plan] ?? null,
      })),
      payments,
      loginHistory: loginHistory.map((l) => {
        const browserInfo = l.user_agent ? new UAParser(l.user_agent).getResult().browser : null;
        const browser = browserInfo?.name
          ? `${browserInfo.name}${browserInfo.version ? ` (${browserInfo.version})` : ''}`
          : null;
        const geo = l.ip_address ? geoip.lookup(l.ip_address) : null;
        let country = null;
        try {
          country = geo?.country ? countryNames.of(geo.country) : null;
        } catch {
          country = geo?.country ?? null; // código ISO no reconocido — mostramos el código tal cual
        }
        return {
          loggedInAt: l.logged_in_at,
          lastSeenAt: l.last_seen_at,
          ipAddress: l.ip_address,
          userAgent: l.user_agent,
          browser,
          country,
        };
      }),
      watchHistory: watchHistory.map((h) => ({
        videoId: h.video_id,
        title: h.title,
        slug: h.slug,
        progressSec: h.progress_sec,
        completed: h.completed,
        lastWatchedAt: h.last_watched_at,
      })),
    });
  }),
);

// PUT /admin/users/:id  { email?, name? } — corrige el email y/o el nombre de
// un suscriptor (p. ej. un error de tecleo en el registro que le deja sin
// recibir el correo de activación, o para editar su nombre igual que puede
// hacerlo él mismo desde Perfil → Editar perfil). Al cambiar el email,
// actualiza también el Customer de Stripe (si tiene stripe_customer_id) para
// que no se desincronice — el fallback del webhook (upsertSubscriptionFromStripe,
// re-enlace/creación automática por email) depende de que el email en Stripe
// y en nuestra BD coincidan; si Stripe falla al actualizar, no bloquea el
// cambio en nuestra BD, que es lo que de verdad importa para el login — solo
// se registra el aviso. El nombre no se toca en Stripe (no se usa para nada
// allí).
const updateUserSchema = z
  .object({
    email: z.string().email().optional(),
    name: z.string().trim().min(1).max(200).optional(),
  })
  .refine((data) => data.email !== undefined || data.name !== undefined, {
    message: 'Debes indicar email o nombre',
  });

adminRouter.put(
  '/users/:id',
  asyncHandler(async (req, res) => {
    const parsed = updateUserSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? 'Datos inválidos', 'VALIDATION');

    const target = await queryOne('SELECT id, stripe_customer_id FROM users WHERE id = $1', [req.params.id]);
    if (!target) throw notFound('Usuario no encontrado', 'USER_NOT_FOUND');

    let email;
    if (parsed.data.email !== undefined) {
      email = parsed.data.email.toLowerCase();
      const taken = await queryOne('SELECT id FROM users WHERE email = $1 AND id <> $2', [email, target.id]);
      if (taken) throw badRequest('Ese email ya está en uso por otro usuario', 'EMAIL_TAKEN');
    }

    const sets = [];
    const params = [];
    if (email !== undefined) { params.push(email); sets.push(`email = $${params.length}`); }
    if (parsed.data.name !== undefined) { params.push(parsed.data.name); sets.push(`name = $${params.length}`); }
    params.push(target.id);

    const user = await queryOne(
      `UPDATE users SET ${sets.join(', ')} WHERE id = $${params.length}
       RETURNING id, email, name, role, avatar_url, stripe_customer_id`,
      params,
    );

    if (email !== undefined && target.stripe_customer_id) {
      await stripe.customers.update(target.stripe_customer_id, { email }).catch((err) => {
        console.error(`[admin] No se pudo actualizar el email en Stripe (${target.stripe_customer_id}):`, err.message);
      });
    }

    res.json({ user });
  }),
);

// =====================================================================
// Alta manual de suscriptores + suscripciones de cortesía (sin Stripe).
// Pensado para familiares, sorteos, etc. Nunca tocan stripe_sub_id.
// =====================================================================
const createUserSchema = z.object({
  email: z.string().email(),
  name: z.string().min(1).optional(),
  // Si se omite, el usuario queda sin password_hash y se genera un token de
  // "establece tu contraseña" (mismo flujo que la migración desde WordPress).
  password: z.string().min(8, 'La contraseña debe tener al menos 8 caracteres').optional(),
});

const SET_PASSWORD_TTL_DAYS = 14;

// POST /admin/users — crea un suscriptor manualmente (sin pasar por /auth/register).
adminRouter.post(
  '/users',
  asyncHandler(async (req, res) => {
    const parsed = createUserSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');
    const d = parsed.data;
    const email = d.email.toLowerCase();

    const existing = await queryOne('SELECT id FROM users WHERE email = $1', [email]);
    if (existing) throw badRequest('Ese email ya está registrado', 'EMAIL_TAKEN');

    let passwordHash = null;
    let setPasswordToken = null;
    if (d.password) {
      passwordHash = await bcrypt.hash(d.password, 12);
    } else {
      setPasswordToken = crypto.randomBytes(32).toString('hex');
    }
    const setPasswordExpires = setPasswordToken
      ? new Date(Date.now() + SET_PASSWORD_TTL_DAYS * 86_400_000)
      : null;

    const user = await queryOne(
      `INSERT INTO users (email, name, password_hash, password_set_token, password_set_expires)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, email, name, role, avatar_url, created_at`,
      [email, d.name ?? null, passwordHash, setPasswordToken, setPasswordExpires],
    );

    if (setPasswordToken) {
      const setUrl = `${config.publicWebUrl}/set-password?token=${setPasswordToken}`;
      // No se espera: el admin ya recibe el enlace en la respuesta como respaldo,
      // así que un SMTP lento no debe retrasarla.
      sendMail({ to: user.email, ...setPasswordEmail({ name: user.name, setUrl }) });
    }

    res.status(201).json({ user, setPasswordToken });
  }),
);

// Calcula period_end a partir de exactamente una de las tres opciones.
const courtesySchema = z.object({
  durationMonths: z.number().int().min(1).max(60).optional(),
  endDate: z.string().datetime().optional(),
  indefinite: z.boolean().optional(),
}).refine(
  (d) => [d.durationMonths != null, d.endDate != null, d.indefinite === true].filter(Boolean).length === 1,
  { message: 'Indica exactamente una opción: duración en meses, fecha concreta, o indefinido' },
);

// POST /admin/users/:id/courtesy-subscription — otorga o extiende (upsert)
// la suscripción de cortesía de un usuario. Nunca crea/toca filas con
// source='stripe'; si el usuario ya tenía una cortesía previa, se actualiza
// esa misma fila en vez de acumular filas nuevas cada vez.
adminRouter.post(
  '/users/:id/courtesy-subscription',
  asyncHandler(async (req, res) => {
    const parsed = courtesySchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');
    const d = parsed.data;

    const user = await queryOne('SELECT id FROM users WHERE id = $1', [req.params.id]);
    if (!user) throw notFound('Usuario no encontrado', 'USER_NOT_FOUND');

    const periodEnd = d.indefinite
      ? null
      : d.endDate
        ? new Date(d.endDate)
        : new Date(Date.now() + d.durationMonths * 30 * 86_400_000);

    const existing = await queryOne(
      `SELECT id FROM subscriptions WHERE user_id = $1 AND source = 'courtesy' ORDER BY created_at DESC LIMIT 1`,
      [user.id],
    );

    const subscription = existing
      ? await queryOne(
          `UPDATE subscriptions
              SET status = 'active', period_end = $1, period_start = COALESCE(period_start, now()), cancelled_at = NULL
            WHERE id = $2
            RETURNING *`,
          [periodEnd, existing.id],
        )
      : await queryOne(
          `INSERT INTO subscriptions (user_id, stripe_sub_id, source, plan, status, period_start, period_end)
           VALUES ($1, NULL, 'courtesy', 'courtesy', 'active', now(), $2)
           RETURNING *`,
          [user.id, periodEnd],
        );

    res.status(existing ? 200 : 201).json({ subscription });
  }),
);

// POST /admin/users/:id/payment-reminder — envío MANUAL (un clic desde el
// panel, pestaña "Sin plan" de /admin/suscriptores) del recordatorio de
// "te falta elegir plan". Se registra en email_campaign_log (misma tabla
// que usa scripts/send-launch-campaign.js) con campaign='payment_reminder'
// — UPSERT porque, a diferencia de esa campaña puntual, este si se puede
// reenviar más de una vez a la misma persona; solo actualiza sent_at.
adminRouter.post(
  '/users/:id/payment-reminder',
  asyncHandler(async (req, res) => {
    const user = await queryOne('SELECT id, email, name FROM users WHERE id = $1', [req.params.id]);
    if (!user) throw notFound('Usuario no encontrado', 'USER_NOT_FOUND');

    const plansUrl = `${config.publicWebUrl}/planes`;
    const result = await sendMail({ to: user.email, ...completeSignupReminderEmail({ name: user.name, plansUrl }) });
    if (!result.sent) throw new HttpError(502, 'No se pudo enviar el correo (SMTP no disponible)', 'MAIL_FAILED');

    const { sent_at: sentAt } = await queryOne(
      `INSERT INTO email_campaign_log (user_id, campaign)
       VALUES ($1, 'payment_reminder')
       ON CONFLICT (user_id, campaign) DO UPDATE SET sent_at = now()
       RETURNING sent_at`,
      [user.id],
    );

    res.json({ sentAt });
  }),
);

// GET /admin/payment-reminders — a quién se le ha mandado el recordatorio de
// "sin plan" y qué pasó después: cruza email_campaign_log con la
// suscripción MÁS RECIENTE de cada uno. "converted" exige que esa
// suscripción se creara DESPUÉS del envío — esta audiencia parte siempre de
// "sin ninguna suscripción" (solo se manda desde la pestaña Sin plan), así
// que en la práctica cualquier suscripción que tengan ya sería posterior,
// pero la condición se deja explícita por si alguna vez se reenvía a
// alguien que ya hubiera convertido entretanto.
adminRouter.get(
  '/payment-reminders',
  asyncHandler(async (_req, res) => {
    const { rows } = await query(
      `SELECT u.id, u.email, u.name, ecl.sent_at AS reminder_sent_at,
              s.plan, s.status, s.created_at AS subscribed_at
         FROM email_campaign_log ecl
         JOIN users u ON u.id = ecl.user_id
         LEFT JOIN LATERAL (
           SELECT plan, status, created_at FROM subscriptions
            WHERE user_id = u.id
            ORDER BY created_at DESC LIMIT 1
         ) s ON true
        WHERE ecl.campaign = 'payment_reminder'
        ORDER BY ecl.sent_at DESC`,
    );
    res.json({
      reminders: rows.map((r) => ({
        id: r.id,
        email: r.email,
        name: r.name,
        reminderSentAt: r.reminder_sent_at,
        converted: !!r.subscribed_at && new Date(r.subscribed_at) > new Date(r.reminder_sent_at),
        subscribedAt: r.subscribed_at,
        plan: r.plan,
        status: r.status,
      })),
    });
  }),
);

// Cargos recientes de Stripe con el email resuelto — compartido entre el
// listado completo (/admin/payments) y la vista previa del dashboard
// (/admin/dashboard/recent-payments), para no duplicar la lógica de
// resolución de email (ver comentario de abajo).
async function fetchRecentPayments(limit) {
  // Pedimos más de la cuenta porque luego descartamos los que no se puedan
  // identificar (sin email) — así el listado sigue teniendo `limit` filas
  // útiles en vez de ir mermando según cuántos se filtren.
  const charges = await stripe.charges.list({ limit: Math.min(limit * 2, 100) });

  // billing_details.email de Stripe casi nunca viene relleno en cobros
  // automáticos de renovación (solo es fiable en altas nuevas vía
  // Checkout) — cruzamos por customer_id contra nuestra propia tabla de
  // usuarios, que sí tiene el email de cualquier suscriptor nuestro, haya
  // tenido éxito el cobro o no.
  const customerIds = [...new Set(
    charges.data.map((c) => (typeof c.customer === 'string' ? c.customer : c.customer?.id)).filter(Boolean),
  )];
  let emailByCustomer = {};
  if (customerIds.length > 0) {
    const { rows } = await query(
      `SELECT stripe_customer_id, email FROM users WHERE stripe_customer_id = ANY($1::text[])`,
      [customerIds],
    );
    emailByCustomer = Object.fromEntries(rows.map((r) => [r.stripe_customer_id, r.email]));
  }

  // amount en la unidad más pequeña de la divisa (céntimos), sin dividir —
  // el frontend (fmtAmount) es el único sitio que lo convierte a euros para
  // mostrarlo. Dividir aquí Y en el frontend duplicaba la división,
  // mostrando p. ej. un cobro real de 9,99€ como "0,10€".
  return charges.data
    .map((c) => {
      const customerId = typeof c.customer === 'string' ? c.customer : c.customer?.id ?? null;
      return {
        id: c.id,
        amount: c.amount,
        currency: c.currency,
        status: c.status,
        email: emailByCustomer[customerId] ?? c.billing_details?.email ?? c.receipt_email ?? null,
        refunded: c.refunded,
        created: new Date(c.created * 1000).toISOString(),
      };
    })
    // Un cargo que no se puede atribuir a nadie identificable no aporta
    // nada en un listado pensado para gestión — se descarta en vez de
    // mostrarlo con un "—" inexplicable.
    .filter((p) => p.email !== null)
    .slice(0, limit);
}

// --- Historial de pagos (desde Stripe) -------------------------------
adminRouter.get(
  '/payments',
  asyncHandler(async (req, res) => {
    const limit = Math.min(parseInt(req.query.limit ?? '50', 10), 100);
    const payments = await fetchRecentPayments(limit);
    res.json({ payments });
  }),
);

// --- Crear vídeo ------------------------------------------------------

// Sincroniza video_crew: borra las relaciones actuales e inserta las nuevas.
// Llamar dentro de una transacción.
async function syncVideoCrew(client, videoId, crewMemberIds) {
  await client.query('DELETE FROM video_crew WHERE video_id = $1', [videoId]);
  if (crewMemberIds.length > 0) {
    const placeholders = crewMemberIds.map((_, i) => `($1, $${i + 2})`).join(', ');
    await client.query(
      `INSERT INTO video_crew (video_id, crew_member_id) VALUES ${placeholders}`,
      [videoId, ...crewMemberIds],
    );
  }
}

// Subquery reutilizable para obtener la crew de un vídeo como array JSON
const CREW_SUBQUERY = `
  COALESCE(
    (SELECT json_agg(json_build_object('id', cm.id, 'name', cm.name, 'slug', cm.slug, 'role', cm.role, 'avatar_url', cm.avatar_url)
            ORDER BY cm.order_index, cm.name)
       FROM video_crew vc JOIN crew_members cm ON cm.id = vc.crew_member_id
      WHERE vc.video_id = v.id),
    '[]'::json
  ) AS crew`;

// Resumen de valoraciones de un vídeo: nº de votos por tipo + media.
// Siempre devuelve una fila (agregado sobre conjunto vacío = ceros/NULL), así
// que no hace falta el COALESCE que sí necesita CREW_SUBQUERY (json_agg).
const RATINGS_SUBQUERY = `
  (SELECT json_build_object(
      'love',  COUNT(*) FILTER (WHERE vr.rating = 2),
      'like',  COUNT(*) FILTER (WHERE vr.rating = 1),
      'down',  COUNT(*) FILTER (WHERE vr.rating = -1),
      'total', COUNT(*),
      'avg',   ROUND(AVG(vr.rating)::numeric, 2)
    )
     FROM video_ratings vr WHERE vr.video_id = v.id
  ) AS ratings`;

const videoSchema = z.object({
  title: z.string().min(1),
  slug: z.string().min(1),
  description: z.string().optional(),
  vimeoId: z.string().min(1),
  durationSec: z.number().int().min(0).optional(),
  thumbnailUrl: z.string().url().optional(),
  categoryId: z.string().uuid().optional(),
  seriesId: z.string().uuid().optional(),
  episodeNum: z.number().int().nullable().optional(),
  published: z.boolean().optional(),
  publishedAt: z.string().nullable().optional().refine(
    s => !s || !isNaN(Date.parse(s)),
    'publishedAt debe ser una fecha ISO 8601 válida',
  ),
  crewMemberIds: z.array(z.string().uuid()).optional(),
  isFeatured: z.boolean().optional(),
  // Fila de Home "Tendencias en Carp Partners" — a diferencia de isFeatured
  // (un único destacado, con lógica de "desmarcar los demás"), aquí pueden
  // marcarse varios vídeos a la vez, así que va en el `map` genérico del PUT.
  isTrending: z.boolean().optional(),
});

adminRouter.post(
  '/videos',
  asyncHandler(async (req, res) => {
    const parsed = videoSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');
    const v = parsed.data;

    // Determina published_at:
    // - Si se envía explícitamente, úsalo.
    // - Si published=true sin fecha, visible de inmediato → now().
    // - Si published=false, null (se asignará cuando se publique).
    const publishedAt = v.publishedAt
      ? new Date(v.publishedAt)
      : (v.published ? new Date() : null);

    const video = await withTransaction(async (client) => {
      // Solo puede haber un vídeo destacado a la vez.
      if (v.isFeatured === true) {
        await client.query('UPDATE videos SET is_featured = false WHERE is_featured = true');
      }

      const { rows } = await client.query(
        `INSERT INTO videos
          (title, slug, description, vimeo_id, duration_sec, thumbnail_url,
           category_id, series_id, episode_num, published, published_at, is_featured, is_trending)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         RETURNING *`,
        [
          v.title, v.slug, v.description ?? null, v.vimeoId, v.durationSec ?? 0,
          v.thumbnailUrl ?? null, v.categoryId ?? null, v.seriesId ?? null,
          v.episodeNum ?? null, v.published ?? false, publishedAt, v.isFeatured ?? false,
          v.isTrending ?? false,
        ],
      );
      const created = rows[0];
      if (v.crewMemberIds?.length) {
        await syncVideoCrew(client, created.id, v.crewMemberIds);
      }
      return created;
    });

    res.status(201).json({ video });
  }),
);

// --- Editar metadatos -------------------------------------------------
adminRouter.put(
  '/videos/:id',
  asyncHandler(async (req, res) => {
    const parsed = videoSchema.partial().safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');

    const map = {
      title: 'title', slug: 'slug', description: 'description', vimeoId: 'vimeo_id',
      durationSec: 'duration_sec', thumbnailUrl: 'thumbnail_url', categoryId: 'category_id',
      seriesId: 'series_id', episodeNum: 'episode_num', published: 'published',
      isTrending: 'is_trending',
    };
    const sets = [];
    const params = [];
    for (const [key, col] of Object.entries(map)) {
      if (parsed.data[key] !== undefined) {
        params.push(parsed.data[key]);
        sets.push(`${col} = $${params.length}`);
      }
    }

    // publishedAt: valor explícito → úsalo; published=true sin fecha → auto-asigna now() si aún es null
    const { publishedAt, crewMemberIds, isFeatured } = parsed.data;
    if (publishedAt !== undefined) {
      params.push(publishedAt ? new Date(publishedAt) : null);
      sets.push(`published_at = $${params.length}`);
    } else if (parsed.data.published === true) {
      sets.push(`published_at = COALESCE(published_at, now())`);
    }

    if (isFeatured !== undefined) {
      params.push(isFeatured);
      sets.push(`is_featured = $${params.length}`);
    }

    const hasMetaChanges = sets.length > 0;
    if (!hasMetaChanges && crewMemberIds === undefined) {
      throw badRequest('Nada que actualizar', 'EMPTY_UPDATE');
    }

    const video = await withTransaction(async (client) => {
      // Solo puede haber un vídeo destacado a la vez: al marcar este,
      // desmarcamos cualquier otro que lo estuviera.
      if (isFeatured === true) {
        await client.query(
          'UPDATE videos SET is_featured = false WHERE is_featured = true AND id <> $1',
          [req.params.id],
        );
      }

      let updated;
      if (hasMetaChanges) {
        params.push(req.params.id);
        const { rows } = await client.query(
          `UPDATE videos SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
          params,
        );
        updated = rows[0];
        if (!updated) throw notFound('Vídeo no encontrado', 'VIDEO_NOT_FOUND');
      } else {
        const { rows } = await client.query(
          'SELECT * FROM videos WHERE id = $1',
          [req.params.id],
        );
        updated = rows[0];
        if (!updated) throw notFound('Vídeo no encontrado', 'VIDEO_NOT_FOUND');
      }
      if (crewMemberIds !== undefined) {
        await syncVideoCrew(client, updated.id, crewMemberIds);
      }
      return updated;
    });

    res.json({ video });
  }),
);

// POST /admin/videos/:id/cover-vertical — sube o reemplaza la portada vertical (2:3)
adminRouter.post(
  '/videos/:id/cover-vertical',
  videoCoverVerticalUpload,
  asyncHandler(async (req, res) => {
    if (!req.file) throw badRequest('No se recibió ninguna imagen', 'NO_FILE');

    const current = await queryOne('SELECT id, cover_vertical_url FROM videos WHERE id = $1', [req.params.id]);
    if (!current) {
      deleteFileIfExists(req.file.path);
      throw notFound('Vídeo no encontrado', 'VIDEO_NOT_FOUND');
    }

    if (current.cover_vertical_url) {
      const oldFilename = path.basename(current.cover_vertical_url);
      deleteFileIfExists(path.join(VIDEOS_UPLOADS_DIR, oldFilename));
    }

    const coverVerticalUrl = `${req.protocol}://${req.get('host')}/uploads/videos/${req.file.filename}`;
    const video = await queryOne(
      'UPDATE videos SET cover_vertical_url = $1 WHERE id = $2 RETURNING *',
      [coverVerticalUrl, req.params.id],
    );
    res.json({ video });
  }),
);

// DELETE /admin/videos/:id/cover-vertical — elimina la portada vertical
adminRouter.delete(
  '/videos/:id/cover-vertical',
  asyncHandler(async (req, res) => {
    const current = await queryOne('SELECT id, cover_vertical_url FROM videos WHERE id = $1', [req.params.id]);
    if (!current) throw notFound('Vídeo no encontrado', 'VIDEO_NOT_FOUND');

    if (current.cover_vertical_url) {
      const filename = path.basename(current.cover_vertical_url);
      deleteFileIfExists(path.join(VIDEOS_UPLOADS_DIR, filename));
    }
    await queryOne('UPDATE videos SET cover_vertical_url = NULL WHERE id = $1 RETURNING id', [req.params.id]);
    res.status(204).end();
  }),
);

// --- Despublicar (no borra: pone published = false) ------------------
adminRouter.delete(
  '/videos/:id',
  asyncHandler(async (req, res) => {
    const video = await queryOne(
      `UPDATE videos SET published = false WHERE id = $1 RETURNING id`,
      [req.params.id],
    );
    if (!video) throw notFound('Vídeo no encontrado', 'VIDEO_NOT_FOUND');
    res.status(204).end();
  }),
);

// =====================================================================
// GET /admin/videos — lista TODOS los vídeos (incluye borradores).
// El GET /videos público exige suscripción y solo devuelve publicados;
// el panel admin necesita ver el catálogo completo.
// Filtros opcionales: published (true/false), status (borrador/programado/
// publicado — más fino que published, distingue programado de publicado ya
// visible), category, series, q. Si se envían los dos, status manda.
// sort=rated ordena por nº de votos descendente (para ver qué gusta más).
// sort=series ordena por serie madre (o la propia si es plana) · temporada ·
// episodio — pensado para revisar/corregir episode_num de una serie de un
// vistazo, sin entrar vídeo a vídeo. Cada vídeo incluye season_num y
// series_parent_title (título de la serie madre si series_id es una
// temporada; null si es una serie plana o si no tiene serie).
// =====================================================================
adminRouter.get(
  '/videos',
  asyncHandler(async (req, res) => {
    const limit  = Math.min(parseInt(req.query.limit  ?? '50', 10), 200);
    const offset = Math.max(parseInt(req.query.offset ?? '0',  10), 0);
    const { published, status, category, series, q, sort } = req.query;

    const filters = [];
    const params  = [];

    if (status === 'borrador') {
      filters.push(`v.published = false`);
    } else if (status === 'programado') {
      filters.push(`v.published = true AND v.published_at IS NOT NULL AND v.published_at > now()`);
    } else if (status === 'publicado') {
      filters.push(`v.published = true AND (v.published_at IS NULL OR v.published_at <= now())`);
    } else if (published !== undefined) {
      params.push(published === 'true');
      filters.push(`v.published = $${params.length}`);
    }
    if (category) {
      params.push(category);
      filters.push(`s.category_id = $${params.length}`);
    }
    if (series) {
      params.push(series);
      filters.push(`v.series_id = $${params.length}`);
    }
    if (q) {
      params.push(`%${q}%`);
      filters.push(`(v.title ILIKE $${params.length} OR v.description ILIKE $${params.length})`);
    }

    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';

    const countRow = await queryOne(
      `SELECT COUNT(*)::int AS total FROM videos v
         LEFT JOIN series s     ON s.id = v.series_id
         LEFT JOIN categories c ON c.id = s.category_id
        ${where}`,
      params,
    );

    params.push(limit, offset);

    const { rows } = await query(
      `SELECT v.id, v.title, v.slug, v.description, v.vimeo_id,
              v.duration_sec, v.thumbnail_url, v.cover_vertical_url, v.category_id,
              v.series_id, v.episode_num, v.published, v.published_at,
              v.is_featured, v.is_trending, v.created_at, v.updated_at,
              c.name AS category_name,
              s.title AS series_title,
              s.season_num,
              sp.title AS series_parent_title,
              CASE
                WHEN v.published = false                                       THEN 'borrador'
                WHEN v.published = true AND v.published_at IS NOT NULL
                     AND v.published_at > now()                                THEN 'programado'
                ELSE 'publicado'
              END AS status,
              ${CREW_SUBQUERY},
              ${RATINGS_SUBQUERY}
         FROM videos v
         LEFT JOIN series s     ON s.id = v.series_id
         LEFT JOIN categories c ON c.id = s.category_id
         LEFT JOIN series sp    ON sp.id = s.parent_series_id
        ${where}
        ORDER BY ${sort === 'rated'
          ? `(SELECT COUNT(*) FROM video_ratings vr WHERE vr.video_id = v.id) DESC, v.created_at DESC`
          : sort === 'series'
          ? `COALESCE(sp.title, s.title) NULLS LAST, s.season_num NULLS LAST, v.episode_num NULLS LAST, v.title`
          : `v.created_at DESC`}
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    res.json({ videos: rows, limit, offset, total: countRow.total });
  }),
);

// =====================================================================
// CRUD de categorías
// =====================================================================
const categorySchema = z.object({
  name:        z.string().min(1),
  slug:        z.string().min(1).regex(/^[a-z0-9-]+$/, 'slug solo puede contener a-z, 0-9 y guiones'),
  description: z.string().optional(),
  coverUrl:    z.string().url().optional(),
  orderIndex:  z.number().int().min(0).optional(),
});

adminRouter.post(
  '/categories',
  asyncHandler(async (req, res) => {
    const parsed = categorySchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');
    const d = parsed.data;

    const category = await queryOne(
      `INSERT INTO categories (name, slug, description, cover_url, order_index)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [d.name, d.slug, d.description ?? null, d.coverUrl ?? null, d.orderIndex ?? 0],
    );
    res.status(201).json({ category });
  }),
);

adminRouter.put(
  '/categories/:id',
  asyncHandler(async (req, res) => {
    const parsed = categorySchema.partial().safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');

    const map = {
      name: 'name', slug: 'slug', description: 'description',
      coverUrl: 'cover_url', orderIndex: 'order_index',
    };
    const sets   = [];
    const params = [];
    for (const [key, col] of Object.entries(map)) {
      if (parsed.data[key] !== undefined) {
        params.push(parsed.data[key]);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (sets.length === 0) throw badRequest('Nada que actualizar', 'EMPTY_UPDATE');

    params.push(req.params.id);
    const category = await queryOne(
      `UPDATE categories SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params,
    );
    if (!category) throw notFound('Categoría no encontrada', 'CATEGORY_NOT_FOUND');
    res.json({ category });
  }),
);

adminRouter.delete(
  '/categories/:id',
  asyncHandler(async (req, res) => {
    const category = await queryOne(
      `DELETE FROM categories WHERE id = $1 RETURNING id`,
      [req.params.id],
    );
    if (!category) throw notFound('Categoría no encontrada', 'CATEGORY_NOT_FOUND');
    res.status(204).end();
  }),
);

// =====================================================================
// CRUD de series
// Una serie puede tener una serie "padre" (parent_series_id) para modelar
// temporadas: la mayoría de series son planas (sin padre ni hijas), pero
// una serie puede agrupar varias "temporadas" que son a su vez filas de
// `series` con parent_series_id apuntando a ella. Solo se permite UN nivel
// de profundidad (una temporada no puede tener a su vez temporadas).
// =====================================================================
const seriesSchema = z.object({
  title:          z.string().min(1),
  slug:           z.string().min(1).regex(/^[a-z0-9-]+$/, 'slug solo puede contener a-z, 0-9 y guiones'),
  description:    z.string().optional(),
  categoryId:     z.string().uuid().optional(),
  seasonNum:      z.number().int().min(1).optional(),
  coverUrl:       z.string().url().optional(),
  orderIndex:     z.number().int().min(0).optional(),
  parentSeriesId: z.string().uuid().nullable().optional(),
  // Fila de Home "Mejores seleccionados para ti" — a diferencia de
  // videos.is_featured (un único destacado, con índice único parcial en
  // BD) aquí pueden marcarse varias series a la vez, así que no hay
  // ninguna lógica de "desmarcar las demás".
  isCurated:      z.boolean().optional(),
});

// Valida que `parentSeriesId` pueda usarse como padre de `currentSeriesId`
// (null si es una serie nueva): el padre debe existir, no ser la propia
// serie, no ser a su vez una temporada (ya tiene padre), y la serie que
// recibe el padre no debe tener ya temporadas propias (evita 2 niveles).
async function assertValidParentSeries(parentSeriesId, currentSeriesId) {
  if (!parentSeriesId) return;
  if (currentSeriesId && parentSeriesId === currentSeriesId) {
    throw badRequest('Una serie no puede ser temporada de sí misma', 'INVALID_PARENT_SERIES');
  }
  const parent = await queryOne(`SELECT id, parent_series_id FROM series WHERE id = $1`, [parentSeriesId]);
  if (!parent) throw badRequest('La serie padre indicada no existe', 'INVALID_PARENT_SERIES');
  if (parent.parent_series_id) {
    throw badRequest(
      'Solo se permite un nivel de temporadas: la serie padre no puede ser a su vez una temporada',
      'INVALID_PARENT_SERIES',
    );
  }
  if (currentSeriesId) {
    const child = await queryOne(`SELECT id FROM series WHERE parent_series_id = $1 LIMIT 1`, [currentSeriesId]);
    if (child) {
      throw badRequest(
        'Esta serie ya tiene temporadas propias y no puede convertirse en temporada de otra serie',
        'INVALID_PARENT_SERIES',
      );
    }
  }
}

// GET /admin/series — listado completo (incluye temporadas) para el panel.
// Añade season_count (nº de temporadas hijas) y parent_title para poder
// construir la UI de gestión sin peticiones adicionales.
adminRouter.get(
  '/series',
  asyncHandler(async (req, res) => {
    const { category } = req.query;
    const categoryFilter = category ? 'AND s.category_id = $1' : '';
    const params = category ? [category] : [];
    const { rows } = await query(
      `SELECT s.id, s.title, s.slug, s.description, s.category_id, s.season_num,
              s.cover_url, s.cover_vertical_url, s.order_index, s.parent_series_id, s.created_at, s.is_curated,
              c.name  AS category_name,
              p.title AS parent_title,
              COUNT(DISTINCT ch.id)::int AS season_count,
              COUNT(DISTINCT v.id)::int  AS video_count
         FROM series s
         LEFT JOIN categories c ON c.id = s.category_id
         LEFT JOIN series p     ON p.id = s.parent_series_id
         LEFT JOIN series ch    ON ch.parent_series_id = s.id
         LEFT JOIN videos v     ON v.series_id = s.id
        WHERE 1 = 1 ${categoryFilter}
        GROUP BY s.id, c.name, p.title
        ORDER BY s.order_index, s.title`,
      params,
    );
    res.json({ series: rows });
  }),
);

adminRouter.post(
  '/series',
  asyncHandler(async (req, res) => {
    const parsed = seriesSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');
    const d = parsed.data;
    await assertValidParentSeries(d.parentSeriesId, null);
    const safeDescription = d.description ? sanitizeHtml(d.description, RICH_TEXT_SANITIZE_OPTIONS) : null;

    const series = await queryOne(
      `INSERT INTO series (title, slug, description, category_id, season_num, cover_url, order_index, parent_series_id, is_curated)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [
        d.title, d.slug, safeDescription, d.categoryId ?? null,
        d.seasonNum ?? 1, d.coverUrl ?? null, d.orderIndex ?? 0, d.parentSeriesId ?? null,
        d.isCurated ?? false,
      ],
    );
    res.status(201).json({ series });
  }),
);

adminRouter.put(
  '/series/:id',
  asyncHandler(async (req, res) => {
    const parsed = seriesSchema.partial().safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');

    if (parsed.data.parentSeriesId) {
      await assertValidParentSeries(parsed.data.parentSeriesId, req.params.id);
    }

    if (parsed.data.description !== undefined) {
      parsed.data.description = parsed.data.description
        ? sanitizeHtml(parsed.data.description, RICH_TEXT_SANITIZE_OPTIONS)
        : '';
    }

    const map = {
      title: 'title', slug: 'slug', description: 'description',
      categoryId: 'category_id', seasonNum: 'season_num',
      coverUrl: 'cover_url', orderIndex: 'order_index',
      parentSeriesId: 'parent_series_id', isCurated: 'is_curated',
    };
    const sets   = [];
    const params = [];
    for (const [key, col] of Object.entries(map)) {
      if (parsed.data[key] !== undefined) {
        params.push(parsed.data[key]);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (sets.length === 0) throw badRequest('Nada que actualizar', 'EMPTY_UPDATE');

    params.push(req.params.id);
    const series = await queryOne(
      `UPDATE series SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params,
    );
    if (!series) throw notFound('Serie no encontrada', 'SERIES_NOT_FOUND');
    res.json({ series });
  }),
);

adminRouter.delete(
  '/series/:id',
  asyncHandler(async (req, res) => {
    const series = await queryOne(
      `DELETE FROM series WHERE id = $1 RETURNING id, cover_url, cover_vertical_url`,
      [req.params.id],
    );
    if (!series) throw notFound('Serie no encontrada', 'SERIES_NOT_FOUND');
    // Borra los archivos del disco si las portadas eran imágenes locales
    if (series.cover_url) {
      const filename = path.basename(series.cover_url);
      deleteFileIfExists(path.join(SERIES_UPLOADS_DIR, filename));
    }
    if (series.cover_vertical_url) {
      const filename = path.basename(series.cover_vertical_url);
      deleteFileIfExists(path.join(SERIES_UPLOADS_DIR, filename));
    }
    res.status(204).end();
  }),
);

// POST /admin/series/:id/cover — sube o reemplaza la portada (16:9)
adminRouter.post(
  '/series/:id/cover',
  seriesCoverUpload,
  asyncHandler(async (req, res) => {
    if (!req.file) throw badRequest('No se recibió ninguna imagen', 'NO_FILE');

    const current = await queryOne('SELECT id, cover_url FROM series WHERE id = $1', [req.params.id]);
    if (!current) {
      deleteFileIfExists(req.file.path); // limpia el archivo recién subido
      throw notFound('Serie no encontrada', 'SERIES_NOT_FOUND');
    }

    // Borra el archivo anterior si era una imagen local
    if (current.cover_url) {
      const oldFilename = path.basename(current.cover_url);
      deleteFileIfExists(path.join(SERIES_UPLOADS_DIR, oldFilename));
    }

    const coverUrl = `${req.protocol}://${req.get('host')}/uploads/series/${req.file.filename}`;
    const series = await queryOne(
      'UPDATE series SET cover_url = $1 WHERE id = $2 RETURNING *',
      [coverUrl, req.params.id],
    );
    res.json({ series });
  }),
);

// POST /admin/series/:id/cover-vertical — sube o reemplaza la portada vertical (2:3)
adminRouter.post(
  '/series/:id/cover-vertical',
  seriesCoverVerticalUpload,
  asyncHandler(async (req, res) => {
    if (!req.file) throw badRequest('No se recibió ninguna imagen', 'NO_FILE');

    const current = await queryOne('SELECT id, cover_vertical_url FROM series WHERE id = $1', [req.params.id]);
    if (!current) {
      deleteFileIfExists(req.file.path);
      throw notFound('Serie no encontrada', 'SERIES_NOT_FOUND');
    }

    if (current.cover_vertical_url) {
      const oldFilename = path.basename(current.cover_vertical_url);
      deleteFileIfExists(path.join(SERIES_UPLOADS_DIR, oldFilename));
    }

    const coverVerticalUrl = `${req.protocol}://${req.get('host')}/uploads/series/${req.file.filename}`;
    const series = await queryOne(
      'UPDATE series SET cover_vertical_url = $1 WHERE id = $2 RETURNING *',
      [coverVerticalUrl, req.params.id],
    );
    res.json({ series });
  }),
);

// DELETE /admin/series/:id/cover-vertical — elimina la portada vertical
adminRouter.delete(
  '/series/:id/cover-vertical',
  asyncHandler(async (req, res) => {
    const current = await queryOne('SELECT id, cover_vertical_url FROM series WHERE id = $1', [req.params.id]);
    if (!current) throw notFound('Serie no encontrada', 'SERIES_NOT_FOUND');

    if (current.cover_vertical_url) {
      const filename = path.basename(current.cover_vertical_url);
      deleteFileIfExists(path.join(SERIES_UPLOADS_DIR, filename));
    }
    await queryOne('UPDATE series SET cover_vertical_url = NULL WHERE id = $1 RETURNING id', [req.params.id]);
    res.status(204).end();
  }),
);

// DELETE /admin/series/:id/cover — elimina la portada
adminRouter.delete(
  '/series/:id/cover',
  asyncHandler(async (req, res) => {
    const current = await queryOne('SELECT id, cover_url FROM series WHERE id = $1', [req.params.id]);
    if (!current) throw notFound('Serie no encontrada', 'SERIES_NOT_FOUND');

    if (current.cover_url) {
      const filename = path.basename(current.cover_url);
      deleteFileIfExists(path.join(SERIES_UPLOADS_DIR, filename));
    }
    await queryOne('UPDATE series SET cover_url = NULL WHERE id = $1 RETURNING id', [req.params.id]);
    res.status(204).end();
  }),
);

// =====================================================================
// CRUD de crew_members
// =====================================================================
const crewSchema = z.object({
  name:       z.string().min(1),
  slug:       z.string().min(1).regex(/^[a-z0-9-]+$/, 'slug solo puede contener a-z, 0-9 y guiones'),
  role:       z.enum(['socio', 'crew']).default('crew'),
  bio:        z.string().optional(),
  avatarUrl:  z.string().url().optional(),
  orderIndex: z.number().int().min(0).optional(),
});

adminRouter.get(
  '/crew',
  asyncHandler(async (_req, res) => {
    const { rows } = await query(
      `SELECT id, name, slug, role, bio, avatar_url, order_index, created_at
         FROM crew_members ORDER BY order_index, name`,
    );
    res.json({ crew: rows });
  }),
);

adminRouter.post(
  '/crew',
  asyncHandler(async (req, res) => {
    const parsed = crewSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');
    const d = parsed.data;
    const safeBio = d.bio ? sanitizeHtml(d.bio, RICH_TEXT_SANITIZE_OPTIONS) : null;
    const member = await queryOne(
      `INSERT INTO crew_members (name, slug, role, bio, avatar_url, order_index)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [d.name, d.slug, d.role, safeBio, d.avatarUrl ?? null, d.orderIndex ?? 0],
    );
    res.status(201).json({ member });
  }),
);

adminRouter.put(
  '/crew/:id',
  asyncHandler(async (req, res) => {
    const parsed = crewSchema.partial().safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');

    // Sanitiza el HTML de bio antes de mapear los campos
    if (parsed.data.bio !== undefined) {
      parsed.data.bio = parsed.data.bio
        ? sanitizeHtml(parsed.data.bio, RICH_TEXT_SANITIZE_OPTIONS)
        : '';
    }

    const map = {
      name: 'name', slug: 'slug', role: 'role', bio: 'bio',
      avatarUrl: 'avatar_url', orderIndex: 'order_index',
    };
    const sets = [];
    const params = [];
    for (const [key, col] of Object.entries(map)) {
      if (parsed.data[key] !== undefined) {
        params.push(parsed.data[key]);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (sets.length === 0) throw badRequest('Nada que actualizar', 'EMPTY_UPDATE');

    params.push(req.params.id);
    const member = await queryOne(
      `UPDATE crew_members SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params,
    );
    if (!member) throw notFound('Miembro no encontrado', 'CREW_NOT_FOUND');
    res.json({ member });
  }),
);

adminRouter.delete(
  '/crew/:id',
  asyncHandler(async (req, res) => {
    const member = await queryOne(
      `DELETE FROM crew_members WHERE id = $1 RETURNING id, avatar_url`,
      [req.params.id],
    );
    if (!member) throw notFound('Miembro no encontrado', 'CREW_NOT_FOUND');
    // Borra el archivo del disco si era una imagen local
    if (member.avatar_url) {
      const filename = path.basename(member.avatar_url);
      deleteFileIfExists(path.join(CREW_UPLOADS_DIR, filename));
    }
    res.status(204).end();
  }),
);

// POST /admin/crew/:id/avatar — sube o reemplaza la imagen de perfil
adminRouter.post(
  '/crew/:id/avatar',
  avatarUpload,
  asyncHandler(async (req, res) => {
    if (!req.file) throw badRequest('No se recibió ninguna imagen', 'NO_FILE');

    const current = await queryOne(
      'SELECT id, avatar_url FROM crew_members WHERE id = $1',
      [req.params.id],
    );
    if (!current) {
      deleteFileIfExists(req.file.path); // limpia el archivo recién subido
      throw notFound('Miembro no encontrado', 'CREW_NOT_FOUND');
    }

    // Borra el archivo anterior si era una imagen local
    if (current.avatar_url) {
      const oldFilename = path.basename(current.avatar_url);
      deleteFileIfExists(path.join(CREW_UPLOADS_DIR, oldFilename));
    }

    const avatarUrl = `${req.protocol}://${req.get('host')}/uploads/crew/${req.file.filename}`;
    const member = await queryOne(
      'UPDATE crew_members SET avatar_url = $1 WHERE id = $2 RETURNING *',
      [avatarUrl, req.params.id],
    );
    res.json({ member });
  }),
);

// DELETE /admin/crew/:id/avatar — elimina la imagen de perfil
adminRouter.delete(
  '/crew/:id/avatar',
  asyncHandler(async (req, res) => {
    const current = await queryOne(
      'SELECT id, avatar_url FROM crew_members WHERE id = $1',
      [req.params.id],
    );
    if (!current) throw notFound('Miembro no encontrado', 'CREW_NOT_FOUND');

    if (current.avatar_url) {
      const filename = path.basename(current.avatar_url);
      deleteFileIfExists(path.join(CREW_UPLOADS_DIR, filename));
    }
    await queryOne(
      'UPDATE crew_members SET avatar_url = NULL WHERE id = $1 RETURNING id',
      [req.params.id],
    );
    res.status(204).end();
  }),
);

// =====================================================================
// CRUD de carousels + carousel_images
// Cada carousel es una lista ordenada de imágenes reutilizable en varios
// sitios: el hero de la landing (slug fijo) y el shortcode [carrousel:slug]
// dentro del contenido enriquecido de una página (ver pages.js/StaticPageContent).
// =====================================================================
const carouselSchema = z.object({
  name: z.string().min(1),
  slug: z.string().min(1).regex(/^[a-z0-9-]+$/, 'slug solo puede contener a-z, 0-9 y guiones'),
});

adminRouter.get(
  '/carousels',
  asyncHandler(async (_req, res) => {
    const { rows } = await query(
      `SELECT c.id, c.name, c.slug, c.created_at,
              COUNT(ci.id)::int AS image_count
         FROM carousels c
         LEFT JOIN carousel_images ci ON ci.carousel_id = c.id
        GROUP BY c.id
        ORDER BY c.created_at DESC`,
    );
    res.json({ carousels: rows });
  }),
);

adminRouter.get(
  '/carousels/:id',
  asyncHandler(async (req, res) => {
    const carousel = await queryOne(
      `SELECT id, name, slug, created_at FROM carousels WHERE id = $1`,
      [req.params.id],
    );
    if (!carousel) throw notFound('Carrousel no encontrado', 'CAROUSEL_NOT_FOUND');
    const { rows: images } = await query(
      `SELECT id, image_url, alt_text, order_index FROM carousel_images
        WHERE carousel_id = $1 ORDER BY order_index`,
      [req.params.id],
    );
    res.json({ carousel: { ...carousel, images } });
  }),
);

adminRouter.post(
  '/carousels',
  asyncHandler(async (req, res) => {
    const parsed = carouselSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');
    const carousel = await queryOne(
      `INSERT INTO carousels (name, slug) VALUES ($1, $2) RETURNING *`,
      [parsed.data.name, parsed.data.slug],
    );
    res.status(201).json({ carousel: { ...carousel, images: [] } });
  }),
);

adminRouter.put(
  '/carousels/:id',
  asyncHandler(async (req, res) => {
    const parsed = carouselSchema.partial().safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');

    const map = { name: 'name', slug: 'slug' };
    const sets = [];
    const params = [];
    for (const [key, col] of Object.entries(map)) {
      if (parsed.data[key] !== undefined) {
        params.push(parsed.data[key]);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (sets.length === 0) throw badRequest('Nada que actualizar', 'EMPTY_UPDATE');

    params.push(req.params.id);
    const carousel = await queryOne(
      `UPDATE carousels SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params,
    );
    if (!carousel) throw notFound('Carrousel no encontrado', 'CAROUSEL_NOT_FOUND');
    res.json({ carousel });
  }),
);

adminRouter.delete(
  '/carousels/:id',
  asyncHandler(async (req, res) => {
    const { rows: images } = await query(
      `SELECT image_url FROM carousel_images WHERE carousel_id = $1`,
      [req.params.id],
    );
    const carousel = await queryOne(
      `DELETE FROM carousels WHERE id = $1 RETURNING id`,
      [req.params.id],
    );
    if (!carousel) throw notFound('Carrousel no encontrado', 'CAROUSEL_NOT_FOUND');
    // Las filas de carousel_images ya se borraron en cascada; limpia también el disco.
    for (const img of images) {
      deleteFileIfExists(path.join(CAROUSELS_UPLOADS_DIR, path.basename(img.image_url)));
    }
    res.status(204).end();
  }),
);

// POST /admin/carousels/:id/images — añade una imagen al final del carrousel
adminRouter.post(
  '/carousels/:id/images',
  carouselImageUpload,
  asyncHandler(async (req, res) => {
    if (!req.file) throw badRequest('No se recibió ninguna imagen', 'NO_FILE');

    const carousel = await queryOne('SELECT id FROM carousels WHERE id = $1', [req.params.id]);
    if (!carousel) {
      deleteFileIfExists(req.file.path);
      throw notFound('Carrousel no encontrado', 'CAROUSEL_NOT_FOUND');
    }

    const { rows: maxRows } = await query(
      `SELECT COALESCE(MAX(order_index), -1) + 1 AS next FROM carousel_images WHERE carousel_id = $1`,
      [req.params.id],
    );
    const imageUrl = `${req.protocol}://${req.get('host')}/uploads/carousels/${req.file.filename}`;
    // multer deja los campos de texto del multipart (junto al archivo) en
    // req.body — altText es opcional, se puede rellenar luego con el PUT.
    const altText = typeof req.body.altText === 'string' && req.body.altText.trim() ? req.body.altText.trim() : null;
    const image = await queryOne(
      `INSERT INTO carousel_images (carousel_id, image_url, alt_text, order_index)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [req.params.id, imageUrl, altText, maxRows[0].next],
    );
    res.status(201).json({ image });
  }),
);

// PUT /admin/carousels/:id/images/:imageId — edita el texto alternativo de una imagen
adminRouter.put(
  '/carousels/:id/images/:imageId',
  asyncHandler(async (req, res) => {
    const parsed = z.object({ altText: z.string().nullable() }).safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');

    const image = await queryOne(
      `UPDATE carousel_images SET alt_text = $1 WHERE id = $2 AND carousel_id = $3 RETURNING *`,
      [parsed.data.altText, req.params.imageId, req.params.id],
    );
    if (!image) throw notFound('Imagen no encontrada', 'CAROUSEL_IMAGE_NOT_FOUND');
    res.json({ image });
  }),
);

// PUT /admin/carousels/:id/images/reorder — reordena todas las imágenes a la vez
adminRouter.put(
  '/carousels/:id/images/reorder',
  asyncHandler(async (req, res) => {
    const parsed = z.object({ order: z.array(z.string().uuid()).min(1) }).safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');

    const { rows: images } = await query(
      `SELECT id FROM carousel_images WHERE carousel_id = $1 ORDER BY order_index`,
      [req.params.id],
    );
    const currentIds = new Set(images.map((i) => i.id));
    const { order } = parsed.data;
    if (order.length !== currentIds.size || !order.every((id) => currentIds.has(id))) {
      throw badRequest('El orden debe incluir exactamente las imágenes del carrousel', 'INVALID_ORDER');
    }

    await withTransaction(async (client) => {
      for (let i = 0; i < order.length; i++) {
        await client.query('UPDATE carousel_images SET order_index = $1 WHERE id = $2', [i, order[i]]);
      }
    });

    const { rows: updated } = await query(
      `SELECT id, image_url, alt_text, order_index FROM carousel_images
        WHERE carousel_id = $1 ORDER BY order_index`,
      [req.params.id],
    );
    res.json({ images: updated });
  }),
);

// DELETE /admin/carousels/:id/images/:imageId — quita una imagen del carrousel
adminRouter.delete(
  '/carousels/:id/images/:imageId',
  asyncHandler(async (req, res) => {
    const image = await queryOne(
      `DELETE FROM carousel_images WHERE id = $1 AND carousel_id = $2 RETURNING image_url`,
      [req.params.imageId, req.params.id],
    );
    if (!image) throw notFound('Imagen no encontrada', 'CAROUSEL_IMAGE_NOT_FOUND');
    deleteFileIfExists(path.join(CAROUSELS_UPLOADS_DIR, path.basename(image.image_url)));
    res.status(204).end();
  }),
);

// =====================================================================
// GET /admin/vimeo/:vimeoId/metadata — Autorelleno de metadatos desde Vimeo.
// Llama a la API de Vimeo (con el token ya configurado) y devuelve título,
// duración y thumbnail para pre-rellenar el formulario del panel sin exponer
// las credenciales al cliente.
// =====================================================================
adminRouter.get(
  '/vimeo/:vimeoId/metadata',
  asyncHandler(async (req, res) => {
    const { vimeoId } = req.params;
    if (!/^\d+$/.test(vimeoId)) {
      throw badRequest('El ID de Vimeo debe ser numérico', 'INVALID_VIMEO_ID');
    }
    try {
      const metadata = await getVideoMetadata(vimeoId);
      res.json(metadata);
    } catch (err) {
      // Re-lanzamos HttpError propios (404 de VIMEO_NOT_FOUND); el resto los
      // convertimos en un error legible sin exponer el detalle interno de Vimeo.
      if (err instanceof HttpError) throw err;
      if (err.status === 404) throw notFound('Vídeo no encontrado en Vimeo', 'VIMEO_NOT_FOUND');
      throw badRequest(
        `No se pudieron obtener los metadatos de Vimeo: ${err.message}`,
        'VIMEO_ERROR',
      );
    }
  }),
);

// =====================================================================
// CRUD de páginas de contenido (Sobre nosotros, legales, Contacto...).
// Conjunto acotado de páginas fijas precargado por la migración 010; crear
// y borrar quedan disponibles pero no son el caso de uso principal — lo
// habitual es editar el contenido/SEO de las seis páginas ya existentes.
// =====================================================================
const pageSchema = z.object({
  slug:            z.string().min(1).regex(/^[a-z0-9-]+$/, 'slug solo puede contener a-z, 0-9 y guiones'),
  title:           z.string().min(1),
  content:         z.string().optional(),
  metaTitle:       z.string().optional(),
  metaDescription: z.string().optional(),
});

// GET /admin/pages — listado (sin el HTML completo, para la tabla del panel)
adminRouter.get(
  '/pages',
  asyncHandler(async (_req, res) => {
    const { rows } = await query(
      `SELECT id, slug, title, meta_title, meta_description, og_image, updated_at
         FROM pages ORDER BY title`,
    );
    res.json({ pages: rows });
  }),
);

// GET /admin/pages/:slug — página completa (con content) para el formulario de edición
adminRouter.get(
  '/pages/:slug',
  asyncHandler(async (req, res) => {
    const page = await queryOne(`SELECT * FROM pages WHERE slug = $1`, [req.params.slug]);
    if (!page) throw notFound('Página no encontrada', 'PAGE_NOT_FOUND');
    res.json({ page });
  }),
);

adminRouter.post(
  '/pages',
  asyncHandler(async (req, res) => {
    const parsed = pageSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');
    const d = parsed.data;

    const existing = await queryOne('SELECT id FROM pages WHERE slug = $1', [d.slug]);
    if (existing) throw badRequest('Ya existe una página con ese slug', 'SLUG_TAKEN');

    const safeContent = d.content ? sanitizeHtml(d.content, RICH_TEXT_SANITIZE_OPTIONS) : null;
    const page = await queryOne(
      `INSERT INTO pages (slug, title, content, meta_title, meta_description)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [d.slug, d.title, safeContent, d.metaTitle ?? null, d.metaDescription ?? null],
    );
    res.status(201).json({ page });
  }),
);

adminRouter.put(
  '/pages/:slug',
  asyncHandler(async (req, res) => {
    const parsed = pageSchema.partial().safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');

    if (parsed.data.content !== undefined) {
      parsed.data.content = parsed.data.content
        ? sanitizeHtml(parsed.data.content, RICH_TEXT_SANITIZE_OPTIONS)
        : '';
    }

    const map = {
      slug: 'slug', title: 'title', content: 'content',
      metaTitle: 'meta_title', metaDescription: 'meta_description',
    };
    const sets = []; const params = [];
    for (const [key, col] of Object.entries(map)) {
      if (parsed.data[key] !== undefined) {
        params.push(parsed.data[key]);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (sets.length === 0) throw badRequest('Nada que actualizar', 'EMPTY_UPDATE');

    params.push(req.params.slug);
    const page = await queryOne(
      `UPDATE pages SET ${sets.join(', ')} WHERE slug = $${params.length} RETURNING *`,
      params,
    );
    if (!page) throw notFound('Página no encontrada', 'PAGE_NOT_FOUND');
    res.json({ page });
  }),
);

adminRouter.delete(
  '/pages/:id',
  asyncHandler(async (req, res) => {
    const page = await queryOne(`DELETE FROM pages WHERE id = $1 RETURNING id, og_image`, [req.params.id]);
    if (!page) throw notFound('Página no encontrada', 'PAGE_NOT_FOUND');
    if (page.og_image) {
      const filename = path.basename(page.og_image);
      deleteFileIfExists(path.join(PAGES_UPLOADS_DIR, filename));
    }
    res.status(204).end();
  }),
);

// POST /admin/pages/:slug/image — sube/reemplaza la imagen social (og_image)
adminRouter.post(
  '/pages/:slug/image',
  pageImageUpload,
  asyncHandler(async (req, res) => {
    if (!req.file) throw badRequest('No se recibió ninguna imagen', 'NO_FILE');

    const current = await queryOne('SELECT id, og_image FROM pages WHERE slug = $1', [req.params.slug]);
    if (!current) {
      deleteFileIfExists(req.file.path);
      throw notFound('Página no encontrada', 'PAGE_NOT_FOUND');
    }

    if (current.og_image) {
      const oldFilename = path.basename(current.og_image);
      deleteFileIfExists(path.join(PAGES_UPLOADS_DIR, oldFilename));
    }

    const ogImage = `${req.protocol}://${req.get('host')}/uploads/pages/${req.file.filename}`;
    const page = await queryOne(
      'UPDATE pages SET og_image = $1 WHERE slug = $2 RETURNING *',
      [ogImage, req.params.slug],
    );
    res.json({ page });
  }),
);

// DELETE /admin/pages/:slug/image — elimina la imagen social
adminRouter.delete(
  '/pages/:slug/image',
  asyncHandler(async (req, res) => {
    const current = await queryOne('SELECT id, og_image FROM pages WHERE slug = $1', [req.params.slug]);
    if (!current) throw notFound('Página no encontrada', 'PAGE_NOT_FOUND');

    if (current.og_image) {
      const filename = path.basename(current.og_image);
      deleteFileIfExists(path.join(PAGES_UPLOADS_DIR, filename));
    }
    await queryOne('UPDATE pages SET og_image = NULL WHERE slug = $1 RETURNING id', [req.params.slug]);
    res.status(204).end();
  }),
);

// =====================================================================
// Bandeja de mensajes del formulario de contacto (guardados por POST /contact,
// endpoint público en routes/contact.js).
// =====================================================================

// GET /admin/contact-messages?read=true|false&limit&offset
adminRouter.get(
  '/contact-messages',
  asyncHandler(async (req, res) => {
    const limit = Math.min(parseInt(req.query.limit ?? '50', 10), 200);
    const offset = Math.max(parseInt(req.query.offset ?? '0', 10), 0);
    const { read } = req.query;

    const filters = [];
    const params = [];
    if (read === 'true') filters.push('read_at IS NOT NULL');
    else if (read === 'false') filters.push('read_at IS NULL');
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';

    const countRow = await queryOne(`SELECT COUNT(*)::int AS total FROM contact_messages ${where}`, params);
    const unreadRow = await queryOne(`SELECT COUNT(*)::int AS n FROM contact_messages WHERE read_at IS NULL`);

    params.push(limit, offset);
    const { rows } = await query(
      `SELECT id, name, email, subject, message, marketing_opt_in, read_at, created_at
         FROM contact_messages
        ${where}
        ORDER BY created_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    res.json({ messages: rows, limit, offset, total: countRow.total, unread: unreadRow.n });
  }),
);

// PUT /admin/contact-messages/:id  { read: boolean } — marca leído/no leído
adminRouter.put(
  '/contact-messages/:id',
  asyncHandler(async (req, res) => {
    const schema = z.object({ read: z.boolean() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');

    const message = await queryOne(
      `UPDATE contact_messages SET read_at = $1 WHERE id = $2 RETURNING *`,
      [parsed.data.read ? new Date() : null, req.params.id],
    );
    if (!message) throw notFound('Mensaje no encontrado', 'MESSAGE_NOT_FOUND');
    res.json({ message });
  }),
);

// POST /admin/contact-messages/:id/reply  { text }  — responde por email
// desde el propio panel (en vez de mailto:), para no depender del cliente
// de correo local del admin. Guarda replied_at/reply_text (solo la última
// respuesta, no un historial) y marca el mensaje como leído de paso, si no
// lo estaba ya.
adminRouter.post(
  '/contact-messages/:id/reply',
  asyncHandler(async (req, res) => {
    const schema = z.object({ text: z.string().trim().min(1, 'La respuesta no puede estar vacía') });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message, 'VALIDATION');

    const original = await queryOne('SELECT * FROM contact_messages WHERE id = $1', [req.params.id]);
    if (!original) throw notFound('Mensaje no encontrado', 'MESSAGE_NOT_FOUND');

    const result = await sendMail({
      to: original.email,
      ...contactReplyEmail({
        name: original.name,
        originalMessage: original.message,
        replyText: parsed.data.text,
      }),
    });
    if (!result.sent) throw new HttpError(502, 'No se pudo enviar el correo (SMTP no disponible)', 'MAIL_FAILED');

    const message = await queryOne(
      `UPDATE contact_messages
          SET replied_at = now(), reply_text = $1, read_at = COALESCE(read_at, now())
        WHERE id = $2
      RETURNING *`,
      [parsed.data.text, req.params.id],
    );
    res.json({ message });
  }),
);

// DELETE /admin/contact-messages/:id
adminRouter.delete(
  '/contact-messages/:id',
  asyncHandler(async (req, res) => {
    const message = await queryOne(
      `DELETE FROM contact_messages WHERE id = $1 RETURNING id`,
      [req.params.id],
    );
    if (!message) throw notFound('Mensaje no encontrado', 'MESSAGE_NOT_FOUND');
    res.status(204).end();
  }),
);

// --- Correo (IMAP del buzón real, ver services/imap.js) ---------------
// Pestaña "Correo" del panel: lista/lee/responde el buzón real por IMAP
// (no una tabla propia — todo en vivo contra el servidor de correo). Si
// IMAP_HOST/IMAP_USER/IMAP_PASS no están configurados, /status avisa y el
// frontend oculta la pestaña en vez de fallar.

adminRouter.get(
  '/mail/status',
  asyncHandler(async (_req, res) => {
    res.json({ configured: imap.isImapConfigured() });
  }),
);

adminRouter.get(
  '/mail/folders',
  asyncHandler(async (_req, res) => {
    res.json({ folders: await imap.listFolders() });
  }),
);

adminRouter.get(
  '/mail/messages',
  asyncHandler(async (req, res) => {
    const limit = Math.min(parseInt(req.query.limit ?? '30', 10), 100);
    const offset = Math.max(parseInt(req.query.offset ?? '0', 10), 0);
    const folder = typeof req.query.folder === 'string' && req.query.folder ? req.query.folder : 'INBOX';
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const unreadOnly = req.query.unreadOnly === 'true';
    const { messages, total } = await imap.listMessages({ folder, limit, offset, q, unreadOnly });
    res.json({ messages, total, limit, offset });
  }),
);

adminRouter.get(
  '/mail/messages/:uid',
  asyncHandler(async (req, res) => {
    const folder = typeof req.query.folder === 'string' && req.query.folder ? req.query.folder : 'INBOX';
    const message = await imap.getMessage({ folder, uid: req.params.uid });
    res.json({ message });
  }),
);

const setSeenSchema = z.object({ seen: z.boolean() });

adminRouter.put(
  '/mail/messages/:uid/seen',
  asyncHandler(async (req, res) => {
    const parsed = setSeenSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('Datos inválidos', 'VALIDATION');
    const folder = typeof req.query.folder === 'string' && req.query.folder ? req.query.folder : 'INBOX';
    await imap.setMessageSeen({ folder, uid: req.params.uid, seen: parsed.data.seen });
    res.status(204).end();
  }),
);

const mailReplySchema = z.object({ text: z.string().trim().min(1).max(10_000) });

adminRouter.post(
  '/mail/messages/:uid/reply',
  asyncHandler(async (req, res) => {
    const parsed = mailReplySchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('Datos inválidos', 'VALIDATION');
    const folder = typeof req.query.folder === 'string' && req.query.folder ? req.query.folder : 'INBOX';

    const original = await imap.getMessage({ folder, uid: req.params.uid });
    if (!original.fromAddress) throw badRequest('El mensaje original no tiene remitente', 'NO_SENDER');

    const { subject, html, text } = inboxReplyEmail({
      originalSubject: original.subject,
      replyText: parsed.data.text,
      quoteText: original.text || '(sin contenido en texto plano)',
    });
    const result = await sendMail({
      to: original.fromAddress,
      subject,
      html,
      text,
      inReplyTo: original.messageId ?? undefined,
      references: original.messageId ?? undefined,
    });
    if (!result.sent) throw new HttpError(502, 'No se pudo enviar la respuesta', 'SEND_FAILED');
    await imap.appendToSent(result.raw);

    // Se marca como leído/respondido (solo \Seen, IMAP estándar — no hay
    // flag universal de "respondido" que todos los clientes respeten igual,
    // \Answered si lo soporta el servidor).
    await imap.setMessageSeen({ folder, uid: req.params.uid, seen: true }).catch(() => {});
    res.json({ ok: true });
  }),
);

const mailComposeSchema = z.object({
  to: z.string().trim().email(),
  subject: z.string().trim().min(1).max(300),
  text: z.string().trim().min(1).max(10_000),
});

// POST /admin/mail/compose — correo nuevo (no una respuesta a nada
// existente), redactado desde la pestaña "Correo" del panel.
adminRouter.post(
  '/mail/compose',
  asyncHandler(async (req, res) => {
    const parsed = mailComposeSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest('Datos inválidos', 'VALIDATION');

    const { subject, html, text } = composeEmail({
      subject: parsed.data.subject,
      bodyText: parsed.data.text,
    });
    const result = await sendMail({ to: parsed.data.to, subject, html, text });
    if (!result.sent) throw new HttpError(502, 'No se pudo enviar el correo', 'SEND_FAILED');
    await imap.appendToSent(result.raw);

    res.status(201).json({ ok: true });
  }),
);
