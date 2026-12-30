// Tipos que reflejan exactamente lo que devuelve el backend (snake_case de PostgreSQL)
// Excepción: accessToken/refreshToken vienen en camelCase desde el backend

export interface NotificationPreferences {
  estrenos: boolean;
  recomendaciones: boolean;
  promos: boolean;
  push: boolean;
}

export interface User {
  id: string;
  email: string;
  name: string | null;
  role: 'user' | 'admin';
  avatar_url: string | null;
  stripe_customer_id: string | null;
  notification_preferences: NotificationPreferences;
}

export interface Subscription {
  plan: string;
  status: 'active' | 'cancelled' | 'past_due' | 'trialing';
  period_end: string | null;
  cancelled_at: string | null;
  /** true si el usuario ya canceló desde el Customer Portal pero aún conserva
   *  acceso hasta period_end (Stripe no cambia `status` hasta entonces). */
  cancel_at_period_end: boolean;
}

export interface PaymentMethodSummary {
  /** Marca tal cual la devuelve Stripe, en minúsculas: 'visa', 'mastercard', 'amex'... */
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
}

/** Calidad fija (MP4 progressive) disponible para un vídeo, además del HLS
 *  adaptativo por defecto — ver GET /videos/:id/stream. */
export interface VideoQuality {
  label: string;
  height: number;
  width: number | null;
  url: string;
}

export interface Video {
  id: string;
  title: string;
  slug: string;
  description: string | null;
  duration_sec: number;
  thumbnail_url: string | null;
  /** Portada vertical 2:3 opcional (Fase C: preferida en móvil, cae a thumbnail_url si no existe). */
  cover_vertical_url?: string | null;
  category_id: string | null;
  series_id: string | null;
  episode_num: number | null;
  created_at: string;
  /** Presente en /videos; ausente en vídeos "sintéticos" derivados de historial/watchlist y en /videos/:id */
  series_title?: string | null;
  season_num?: number | null;
  /** Presente en /videos y /videos/:id; ausente en vídeos "sintéticos" derivados de historial/watchlist */
  crew?: Pick<CrewMember, 'id' | 'name' | 'slug' | 'role' | 'avatar_url'>[];
}

// Forma real (más reducida que Video) que devuelve /videos/:id en "related",
// con el progreso de visionado del usuario actual para esa tarjeta.
export interface RelatedVideo {
  id: string;
  title: string;
  slug: string;
  thumbnail_url: string | null;
  cover_vertical_url?: string | null;
  duration_sec: number;
  episode_num: number | null;
  progress_sec: number | null;
  completed: boolean | null;
}

/** Siguiente episodio dentro de la MISMA temporada/serie — null si es el
 *  último (de la temporada o de la serie) o si el vídeo no tiene serie. */
export interface NextEpisode {
  id: string;
  title: string;
  slug: string;
  thumbnail_url: string | null;
  cover_vertical_url?: string | null;
  duration_sec: number;
  episode_num: number | null;
  season_num: number | null;
  progress_sec: number | null;
  completed: boolean | null;
}

export interface Category {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  cover_url: string | null;
  order_index: number;
}

export interface Series {
  id: string;
  title: string;
  slug: string;
  description: string | null;
  category_id: string | null;
  season_num: number | null;
  cover_url: string | null;
  cover_vertical_url?: string | null;
  order_index: number;
  created_at: string;
  /** Marcada a mano desde /admin/series — alimenta "Mejores seleccionados para ti" en Home. */
  is_curated: boolean;
  season_count: number;
  episode_count: number;
}

// Portada pública mínima para GET /series/public/covers (landing, sin sesión).
export interface SeriesCoverSummary {
  id: string;
  title: string;
  cover_url: string;
}

// Temporada = fila de `series` con parent_series_id apuntando a la serie
// madre. Un array vacío en SeriesDetail.seasons significa serie "plana".
export interface SeriesSeason {
  id: string;
  title: string;
  slug: string;
  season_num: number | null;
  cover_url: string | null;
  cover_vertical_url?: string | null;
  order_index: number;
  episode_count: number;
}

export interface SeriesDetail {
  series: {
    id: string;
    title: string;
    slug: string;
    description: string | null;
    category_id: string | null;
    season_num: number | null;
    cover_url: string | null;
    cover_vertical_url?: string | null;
    order_index: number;
    parent_series_id: string | null;
  };
  seasons: SeriesSeason[];
}

export interface AdminSeries {
  id: string;
  title: string;
  slug: string;
  description: string | null;
  category_id: string | null;
  season_num: number | null;
  cover_url: string | null;
  cover_vertical_url: string | null;
  order_index: number;
  parent_series_id: string | null;
  created_at: string;
  is_curated: boolean;
  category_name: string | null;
  parent_title: string | null;
  season_count: number;
  video_count: number;
}

export interface WatchHistoryItem {
  id: string;
  title: string;
  slug: string;
  thumbnail_url: string | null;
  cover_vertical_url?: string | null;
  duration_sec: number;
  progress_sec: number;
  last_watched_at: string;
}

export interface WatchlistItem {
  id: string;
  title: string;
  slug: string;
  thumbnail_url: string | null;
  cover_vertical_url?: string | null;
  duration_sec: number;
  added_at: string;
}

export interface AuthResponse {
  user: User;
  accessToken: string;
  refreshToken: string;
}

export interface DashboardStats {
  activeSubscribers: number;
  publishedVideos: number;
  scheduledVideos: number;
  unreadMessages: number;
}

export interface PlaysTodayHour {
  hour: number;
  count: number;
}

export interface PlaysTodayRecentItem {
  watchedAt: string;
  title: string;
  email: string;
  name: string | null;
}

export interface PlaysToday {
  total: number;
  hourly: PlaysTodayHour[];
  recent: PlaysTodayRecentItem[];
}

export interface RecentMembersDay {
  date: string;
  count: number;
}

export interface RecentMember {
  email: string;
  name: string | null;
  plan: string | null;
  createdAt: string;
}

export interface RecentMembers {
  series: RecentMembersDay[];
  recent: RecentMember[];
}

export interface RecentCancellation {
  email: string;
  name: string | null;
  plan: string | null;
  source: 'stripe' | 'courtesy';
  cancelledAt: string;
  /** Nº de facturas pagadas en Stripe — null si no se pudo determinar (cortesía, o fallo puntual de Stripe) */
  paidInstalments: number | null;
}

export interface RecentCancellations {
  series: RecentMembersDay[];
  recent: RecentCancellation[];
}

export interface SubscriberEvolutionMonth {
  /** "YYYY-MM" */
  month: string;
  newCount: number;
  cancelledCount: number;
  /** De Stripe (billing_reason='subscription_cycle'), no de nuestra BD */
  renewalCount: number;
  /** Acumulado aproximado, anclado al número real de hoy — ver comentario del endpoint. */
  total: number;
}

export interface SubscriberEvolution {
  months: SubscriberEvolutionMonth[];
}

export interface RevenueMonth {
  /** "YYYY-MM" */
  month: string;
  revenueCents: number;
  /** Facturas con billing_reason='subscription_create' — aún no usado en el frontend */
  newCount: number;
  /** Facturas con billing_reason='subscription_cycle' (renovación) — aún no usado en el frontend */
  renewalCount: number;
}

export interface RevenueEvolution {
  months: RevenueMonth[];
}

export interface LaunchMetrics {
  funnel: {
    migrated: number;
    withPassword: number;
    withoutPassword: number;
    hasAccessed: number;
    hasWatched: number;
    hasRated: number;
  };
  subscriptions: {
    active: number;
    inactive: number;
    activeWithPassword: number;
    activeWithoutPassword: number;
  };
  topWatched: { id: string; title: string; viewers: number }[];
  topRated: { id: string; title: string; avgRating: number | null; votes: number }[];
}

export interface RecentActivity {
  minutes: number;
  /** Total real — puede ser mayor que users.length si se supera el límite de 200 filas */
  total: number;
  users: { email: string; name: string | null; last_login_at: string }[];
}

export interface LoginHistoryEntry {
  loggedInAt: string;
  /** Última señal de actividad (heartbeat) de esa sesión — null si la sesión fue muy corta o es anterior a esta funcionalidad. */
  lastSeenAt: string | null;
  email: string;
  name: string | null;
}

export interface LoginHistoryResponse {
  logins: LoginHistoryEntry[];
}

export interface UserStatusCounts {
  active: number;
  trialing: number;
  past_due: number;
  cancelled: number;
  /** Suscriptores cuya suscripción más reciente es de cortesía (source='courtesy'), no un status real */
  courtesy: number;
  /** Usuarios con role='admin' — excluidos de todas las demás pestañas de estado */
  admin: number;
  with_subscription: number;
  /** Sin ninguna fila en subscriptions (excluye admins) */
  no_plan: number;
  total: number;
}

export interface AdminUser {
  id: string;
  email: string;
  name: string | null;
  created_at: string;
  plan: string | null;
  status: string | null;
  period_end: string | null;
  source: 'stripe' | 'courtesy' | null;
  /** Último envío del recordatorio de "sin plan" (POST .../payment-reminder), null si nunca se envió. */
  reminder_sent_at: string | null;
  /** Nº de Customer de Stripe con este email — null si aún no se ha comprobado (ver scripts/flag-duplicate-stripe-customers.js), >1 = WordPress creó duplicados */
  stripe_duplicate_count: number | null;
}

export interface PaymentReminderEntry {
  id: string;
  email: string;
  name: string | null;
  reminderSentAt: string;
  /** True si se suscribió DESPUÉS de recibir el recordatorio. */
  converted: boolean;
  subscribedAt: string | null;
  plan: string | null;
  status: string | null;
}

export interface PaymentRemindersResponse {
  reminders: PaymentReminderEntry[];
}

export interface AdminUserSubscriptionHistoryItem {
  id: string;
  source: 'stripe' | 'courtesy';
  plan: string | null;
  status: string;
  periodStart: string | null;
  periodEnd: string | null;
  cancelledAt: string | null;
  cancelAtPeriodEnd: boolean;
  createdAt: string;
  /** Precio de referencia del plan (9.99/89.99) — null para cortesía */
  amount: number | null;
}

export interface AdminUserPaymentHistoryItem {
  id: string;
  amount: number;
  currency: string;
  status: string;
  refunded: boolean;
  created: string;
  /** De qué Customer de Stripe viene — relevante solo si stripeCustomerIds tiene más de uno */
  stripeCustomerId: string;
}

export interface AdminUserLoginHistoryItem {
  loggedInAt: string;
  /** Última señal de actividad (heartbeat) de esa sesión — null si la sesión fue muy corta o es anterior a esta funcionalidad. */
  lastSeenAt: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  /** Navegador legible, p. ej. "Chrome (128.0.0.0)" — derivado del user-agent */
  browser: string | null;
  /** Nombre del país en español, p. ej. "España" — derivado de la IP */
  country: string | null;
}

export interface AdminUserWatchHistoryItem {
  videoId: string;
  title: string;
  slug: string;
  progressSec: number;
  completed: boolean;
  lastWatchedAt: string;
}

export interface AdminUserDetail {
  user: {
    id: string;
    email: string;
    name: string | null;
    avatarUrl: string | null;
    createdAt: string;
    lastLoginAt: string | null;
    stripeCustomerId: string | null;
    stripeCreatedAt: string | null;
    /** Todos los Customer de Stripe encontrados con este email — más de uno = WordPress creó duplicados */
    stripeCustomerIds: string[];
  };
  subscriptions: AdminUserSubscriptionHistoryItem[];
  payments: AdminUserPaymentHistoryItem[];
  loginHistory: AdminUserLoginHistoryItem[];
  watchHistory: AdminUserWatchHistoryItem[];
}

export interface AdminCreateUserInput {
  email: string;
  name?: string;
  /** Si se omite, el usuario queda sin contraseña y se devuelve `setPasswordToken`. */
  password?: string;
}

export interface AdminCreatedUser {
  id: string;
  email: string;
  name: string | null;
  role: 'user' | 'admin';
  avatar_url: string | null;
  created_at: string;
}

export interface AdminUserBasic {
  id: string;
  email: string;
  name: string | null;
  role: 'user' | 'admin';
  avatar_url: string | null;
  stripe_customer_id: string | null;
}

// Exactamente una de las tres opciones.
export type CourtesySubscriptionInput =
  | { durationMonths: number; endDate?: never; indefinite?: never }
  | { endDate: string; durationMonths?: never; indefinite?: never }
  | { indefinite: true; durationMonths?: never; endDate?: never };

export interface AdminSubscription {
  id: string;
  user_id: string;
  stripe_sub_id: string | null;
  plan: string | null;
  status: 'active' | 'cancelled' | 'past_due' | 'trialing' | 'incomplete';
  period_start: string | null;
  period_end: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
  source: 'stripe' | 'courtesy';
}

// Página de contenido fijo (Sobre nosotros, legales, Contacto...), tal y
// como la devuelve el endpoint público GET /pages/:slug (sin login).
export interface PublicPage {
  slug: string;
  title: string;
  content: string | null;
  meta_title: string | null;
  meta_description: string | null;
  og_image: string | null;
  updated_at: string;
}

export interface AdminPage extends PublicPage {
  id: string;
  created_at: string;
}

// Forma que devuelve GET /admin/pages (listado): sin el HTML del content.
export type AdminPageSummary = Omit<AdminPage, 'content' | 'created_at'>;

export interface PageInput {
  slug: string;
  title: string;
  content?: string;
  metaTitle?: string;
  metaDescription?: string;
}

export interface ContactInput {
  name: string;
  email: string;
  subject?: string;
  message: string;
  marketingOptIn?: boolean;
}

export interface ContactMessage {
  id: string;
  name: string;
  email: string;
  subject: string | null;
  message: string;
  marketing_opt_in: boolean;
  read_at: string | null;
  replied_at: string | null;
  reply_text: string | null;
  created_at: string;
}

export interface Payment {
  id: string;
  amount: number;
  currency: string;
  status: string;
  email: string | null;
  refunded: boolean;
  created: string;
}

export interface AdminVideoInput {
  title: string;
  slug: string;
  vimeoId: string;
  description?: string;
  durationSec?: number;
  thumbnailUrl?: string;
  categoryId?: string;
  seriesId?: string;
  episodeNum?: number | null;
  published?: boolean;
  publishedAt?: string | null;
  crewMemberIds?: string[];
  /** Destacado en la portada (hero) de Home. Solo un vídeo puede estarlo a la vez. */
  isFeatured?: boolean;
  /** Fila de Home "Tendencias en Carp Partners" — pueden estar varios a la vez. */
  isTrending?: boolean;
}

export interface RatingsSummary {
  love: number;
  like: number;
  down: number;
  total: number;
  avg: number | null;
}

// GET /admin/videos devuelve campos extra respecto al Video público
export interface AdminVideo extends Video {
  vimeo_id: string;
  published: boolean;
  published_at: string | null;
  status: 'borrador' | 'programado' | 'publicado';
  updated_at: string;
  category_name: string | null;
  series_title: string | null;
  /** Temporada (de la fila de `series` a la que pertenece el vídeo) — null si no tiene serie */
  season_num: number | null;
  /** Título de la serie madre si series_id es una temporada; null si es plana o sin serie */
  series_parent_title: string | null;
  // crew hereda de Video (incluye avatar_url)
  ratings: RatingsSummary;
  is_featured: boolean;
  is_trending: boolean;
}

export interface CrewMember {
  id: string;
  name: string;
  slug: string;
  role: 'socio' | 'crew';
  bio: string | null;
  avatar_url: string | null;
  order_index: number;
  created_at?: string;
}

export interface CrewMemberInput {
  name: string;
  slug: string;
  role?: 'socio' | 'crew';
  bio?: string;
  avatarUrl?: string;
  orderIndex?: number;
}

export interface CategoryInput {
  name: string;
  slug: string;
  description?: string;
  coverUrl?: string;
  orderIndex?: number;
}

export interface SeriesInput {
  title: string;
  slug: string;
  description?: string;
  categoryId?: string;
  seasonNum?: number;
  coverUrl?: string;
  orderIndex?: number;
  // uuid de la serie madre para convertir esta serie en una temporada suya,
  // o null para quitarle la serie madre (solo se permite un nivel).
  parentSeriesId?: string | null;
  isCurated?: boolean;
}

// ─── Carrousels de imágenes (hero de la landing, shortcode [carrousel:slug]
// en el contenido de una página) ──────────────────────────────────────────

export interface CarouselImage {
  id: string;
  image_url: string;
  /** Texto alternativo (accesibilidad/SEO), editable por imagen desde /admin/carrousels. */
  alt_text: string | null;
  order_index: number;
}

export interface Carousel {
  id: string;
  name: string;
  slug: string;
  created_at?: string;
  image_count: number;
}

export interface CarouselDetail {
  id: string;
  name: string;
  slug: string;
  created_at?: string;
  images: CarouselImage[];
}

/** Respuesta pública de GET /carousels/:slug — sin sesión, solo lo necesario para pintar el carrousel. */
export interface PublicCarousel {
  id: string;
  name: string;
  slug: string;
  images: CarouselImage[];
}

export interface CarouselInput {
  name: string;
  slug: string;
}

// ─── Correo (pestaña "Correo" del admin — buzón real por IMAP) ──────────────

export interface AdminMailFolder {
  path: string;
  name: string;
  specialUse: string | null;
}

export interface AdminMailMessageSummary {
  uid: number;
  subject: string;
  from: string | null;
  fromAddress: string | null;
  date: string | null;
  seen: boolean;
  size: number | null;
}

export interface AdminMailMessagesResponse {
  messages: AdminMailMessageSummary[];
  total: number;
  limit: number;
  offset: number;
}

export interface AdminMailAttachment {
  filename: string | null;
  contentType: string;
  size: number;
}

export interface AdminMailMessage {
  uid: number;
  messageId: string | null;
  subject: string;
  from: string | null;
  fromAddress: string | null;
  to: string | null;
  date: string | null;
  /** Ya saneado en el backend — seguro para dangerouslySetInnerHTML */
  html: string | null;
  text: string | null;
  attachments: AdminMailAttachment[];
}
