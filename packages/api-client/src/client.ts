import type {
  User,
  NotificationPreferences,
  Subscription,
  PaymentMethodSummary,
  Video,
  VideoQuality,
  RelatedVideo,
  NextEpisode,
  Category,
  Series,
  SeriesDetail,
  SeriesCoverSummary,
  AdminSeries,
  WatchHistoryItem,
  WatchlistItem,
  AuthResponse,
  DashboardStats,
  RecentMembers,
  RecentCancellations,
  SubscriberEvolution,
  RevenueEvolution,
  PlaysToday,
  LoginHistoryResponse,
  LaunchMetrics,
  RecentActivity,
  AdminUser,
  PaymentRemindersResponse,
  AdminUserDetail,
  AdminCreateUserInput,
  AdminCreatedUser,
  AdminUserBasic,
  CourtesySubscriptionInput,
  AdminSubscription,
  UserStatusCounts,
  Payment,
  AdminVideoInput,
  AdminVideo,
  CategoryInput,
  SeriesInput,
  CrewMember,
  CrewMemberInput,
  Carousel,
  CarouselDetail,
  CarouselImage,
  CarouselInput,
  PublicCarousel,
  PublicPage,
  AdminPage,
  AdminMailFolder,
  AdminMailMessage,
  AdminMailMessagesResponse,
  AdminPageSummary,
  PageInput,
  ContactInput,
  ContactMessage,
} from './types.js';

// ─── Error tipado ────────────────────────────────────────────────────────────

export class ApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

// ─── Almacenamiento de tokens ────────────────────────────────────────────────

export interface TokenStorage {
  getRefreshToken(): string | null;
  setRefreshToken(token: string): void;
  clearRefreshToken(): void;
}

class BrowserStorage implements TokenStorage {
  private readonly key = 'cp_refresh_token';

  getRefreshToken(): string | null {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(this.key);
  }

  setRefreshToken(token: string): void {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(this.key, token);
  }

  clearRefreshToken(): void {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(this.key);
  }
}

// ─── Cliente principal ───────────────────────────────────────────────────────

export class ApiClient {
  private readonly baseUrl: string;
  private accessToken: string | null = null;
  private readonly storage: TokenStorage;
  private refreshPromise: Promise<void> | null = null;

  constructor(options?: { baseUrl?: string; storage?: TokenStorage }) {
    const envUrl = (typeof process !== 'undefined' && process.env.NEXT_PUBLIC_API_URL) || '';
    this.baseUrl = options?.baseUrl || envUrl || 'http://localhost:3001';
    this.storage = options?.storage ?? new BrowserStorage();
  }

  // ── Gestión de sesión ──────────────────────────────────────────────────────

  setTokens(accessToken: string, refreshToken: string): void {
    this.accessToken = accessToken;
    this.storage.setRefreshToken(refreshToken);
  }

  clearTokens(): void {
    this.accessToken = null;
    this.storage.clearRefreshToken();
  }

  /** Para llamadas nativas que no pueden pasar por `request`/`requestMultipart`
   *  (p. ej. expo-file-system en mobile, ver uploadAvatar en el caller). */
  getBaseUrl(): string {
    return this.baseUrl;
  }

  getAccessToken(): string | null {
    return this.accessToken;
  }

  hasSession(): boolean {
    return this.accessToken !== null || this.storage.getRefreshToken() !== null;
  }

  // Intenta recuperar la sesión al cargar la app usando el refreshToken guardado
  async restoreSession(): Promise<{ user: User; subscription: Subscription | null } | null> {
    if (!this.storage.getRefreshToken()) return null;
    try {
      await this.doRefresh();
      return this.getMe();
    } catch {
      return null;
    }
  }

  // ── Lógica de refresh ──────────────────────────────────────────────────────

  private async doRefresh(): Promise<void> {
    const refreshToken = this.storage.getRefreshToken();
    if (!refreshToken) throw new ApiError('NO_REFRESH', 'Sin sesión activa', 401);

    const res = await fetch(`${this.baseUrl}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });

    if (!res.ok) {
      this.clearTokens();
      const data = await res.json().catch(() => ({}));
      throw new ApiError(
        data?.error?.code ?? 'REFRESH_FAILED',
        data?.error?.message ?? 'Sesión expirada',
        res.status,
      );
    }

    const data: AuthResponse = await res.json();
    this.setTokens(data.accessToken, data.refreshToken);
  }

  // ── Petición base ──────────────────────────────────────────────────────────

  // Envía FormData (sin Content-Type manual; el browser pone el boundary)
  private async requestMultipart<T>(
    method: string,
    path: string,
    formData: FormData,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;

    const makeHeaders = (): Record<string, string> => {
      const h: Record<string, string> = {};
      if (this.accessToken) h['Authorization'] = `Bearer ${this.accessToken}`;
      return h;
    };

    let res = await fetch(url, { method, headers: makeHeaders(), body: formData });

    if (res.status === 401) {
      if (!this.refreshPromise) {
        this.refreshPromise = this.doRefresh().finally(() => { this.refreshPromise = null; });
      }
      await this.refreshPromise;
      res = await fetch(url, { method, headers: makeHeaders(), body: formData });
    }

    if (res.status === 204) return undefined as T;

    const responseData = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new ApiError(
        responseData?.error?.code ?? 'API_ERROR',
        responseData?.error?.message ?? `Error ${res.status}`,
        res.status,
      );
    }
    return responseData as T;
  }

  private async request<T>(
    method: string,
    path: string,
    options?: {
      body?: unknown;
      auth?: boolean;
      query?: Record<string, string | number | boolean | undefined>;
      /** Permite que la petición sobreviva a que el usuario navegue fuera de la
       *  página (cierre de pestaña, recarga) — usado por saveProgress para no
       *  perder el último tramo de progreso al salir del reproductor. */
      keepalive?: boolean;
    },
  ): Promise<T> {
    const { body, auth = true, query, keepalive } = options ?? {};

    let url = `${this.baseUrl}${path}`;
    if (query) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) params.set(k, String(v));
      }
      const qs = params.toString();
      if (qs) url += `?${qs}`;
    }

    const makeHeaders = (): Record<string, string> => {
      const h: Record<string, string> = { 'Content-Type': 'application/json' };
      if (auth && this.accessToken) h['Authorization'] = `Bearer ${this.accessToken}`;
      return h;
    };

    const fetchOptions = (): RequestInit => ({
      method,
      headers: makeHeaders(),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      ...(keepalive ? { keepalive: true } : {}),
    });

    let res = await fetch(url, fetchOptions());

    // Si 401, intentamos refresh una sola vez y reintentamos
    if (res.status === 401 && auth) {
      if (!this.refreshPromise) {
        this.refreshPromise = this.doRefresh().finally(() => {
          this.refreshPromise = null;
        });
      }
      try {
        await this.refreshPromise;
      } catch (e) {
        throw e;
      }
      res = await fetch(url, fetchOptions());
    }

    if (res.status === 204) return undefined as T;

    const responseData = await res.json().catch(() => ({}));

    if (!res.ok) {
      throw new ApiError(
        responseData?.error?.code ?? 'API_ERROR',
        responseData?.error?.message ?? `Error ${res.status}`,
        res.status,
      );
    }

    return responseData as T;
  }

  // ─── Auth ──────────────────────────────────────────────────────────────────

  async login(email: string, password: string): Promise<AuthResponse> {
    const data = await this.request<AuthResponse>('POST', '/auth/login', {
      body: { email, password },
      auth: false,
    });
    this.setTokens(data.accessToken, data.refreshToken);
    return data;
  }

  async register(email: string, password: string, name?: string): Promise<AuthResponse> {
    const data = await this.request<AuthResponse>('POST', '/auth/register', {
      body: { email, password, ...(name ? { name } : {}) },
      auth: false,
    });
    this.setTokens(data.accessToken, data.refreshToken);
    return data;
  }

  async logout(): Promise<void> {
    const refreshToken = this.storage.getRefreshToken();
    await this.request<void>('POST', '/auth/logout', {
      body: { refreshToken },
      auth: false,
    }).catch(() => {});
    this.clearTokens();
  }

  async getMe(): Promise<{ user: User; subscription: Subscription | null }> {
    return this.request('GET', '/auth/me');
  }

  async setPassword(token: string, password: string): Promise<{ ok: boolean }> {
    return this.request('POST', '/auth/set-password', {
      body: { token, password },
      auth: false,
    });
  }

  async forgotPassword(email: string): Promise<{ ok: boolean }> {
    return this.request('POST', '/auth/forgot-password', {
      body: { email },
      auth: false,
    });
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<{ ok: boolean }> {
    return this.request('POST', '/auth/change-password', {
      body: { currentPassword, newPassword },
    });
  }

  async updateProfile(name: string): Promise<{ user: User }> {
    return this.request('PUT', '/auth/me', { body: { name } });
  }

  async updateNotificationPreferences(prefs: NotificationPreferences): Promise<{ user: User }> {
    return this.request('PUT', '/auth/me/notification-preferences', { body: prefs });
  }

  async uploadAvatar(file: File): Promise<{ user: User }> {
    const fd = new FormData();
    fd.append('avatar', file);
    return this.requestMultipart('POST', '/auth/me/avatar', fd);
  }

  async deleteAvatar(): Promise<void> {
    return this.request('DELETE', '/auth/me/avatar');
  }

  // ─── Catálogo ──────────────────────────────────────────────────────────────

  async getVideos(params?: {
    limit?: number;
    offset?: number;
    category?: string;
    series?: string;
    q?: string;
    /** Filtra por slug de un miembro de la crew — "Vídeos con {nombre}" */
    crew?: string;
    /** 'recent' = todo el catálogo por created_at DESC, sin agrupar por serie — fila de Home "Añadido recientemente" */
    sort?: 'recent';
    /** Solo películas/vídeos sueltos sin serie — fila de Home "Películas" */
    standalone?: boolean;
    /** Solo marcados a mano desde /admin/videos — fila de Home "Tendencias en Carp Partners" */
    trending?: boolean;
  }): Promise<{ videos: Video[]; limit: number; offset: number }> {
    return this.request('GET', '/videos', { query: params });
  }

  async getVideo(id: string): Promise<{ video: Video; related: RelatedVideo[] }> {
    return this.request('GET', `/videos/${id}`);
  }

  /** Vídeo destacado en portada (hero de Home): el marcado manualmente en admin,
   *  o si no hay ninguno, el mismo criterio de siempre (primera categoría · primer vídeo). */
  async getFeaturedVideo(): Promise<{ video: Video | null }> {
    return this.request('GET', '/videos/featured');
  }

  async getVideoStream(id: string): Promise<{ hlsUrl: string; qualities: VideoQuality[]; expiresInSec: number }> {
    return this.request('GET', `/videos/${id}/stream`);
  }

  async getNextEpisode(id: string): Promise<{ next: NextEpisode | null }> {
    return this.request('GET', `/videos/${id}/next`);
  }

  // ─── Valoraciones ────────────────────────────────────────────────────────

  async getVideoRating(id: string): Promise<{ rating: -1 | 1 | 2 | null }> {
    return this.request('GET', `/videos/${id}/rating`);
  }

  async rateVideo(id: string, rating: -1 | 1 | 2): Promise<{ rating: -1 | 1 | 2 }> {
    return this.request('POST', `/videos/${id}/rating`, { body: { rating } });
  }

  async deleteVideoRating(id: string): Promise<void> {
    return this.request('DELETE', `/videos/${id}/rating`);
  }

  async getCategories(): Promise<{ categories: Category[] }> {
    return this.request('GET', '/categories');
  }

  async getSeries(params?: { category?: string; curated?: boolean }): Promise<{ series: Series[] }> {
    return this.request('GET', '/series', { query: params });
  }

  async getSeriesDetail(id: string): Promise<SeriesDetail> {
    return this.request('GET', `/series/${id}`);
  }

  /** Portadas públicas (sin sesión) para el bloque de catálogo de la landing. */
  async getPublicSeriesCovers(): Promise<{ series: SeriesCoverSummary[] }> {
    return this.request('GET', '/series/public/covers', { auth: false });
  }

  // ─── Historial ─────────────────────────────────────────────────────────────

  async saveProgress(videoId: string, progressSec: number, completed?: boolean): Promise<void> {
    return this.request('POST', '/watch-history', {
      body: { videoId, progressSec, ...(completed !== undefined ? { completed } : {}) },
      keepalive: true,
    });
  }

  async getContinueWatching(): Promise<{ items: WatchHistoryItem[] }> {
    return this.request('GET', '/watch-history/continue');
  }

  // ─── Watchlist ─────────────────────────────────────────────────────────────

  async getWatchlist(): Promise<{ items: WatchlistItem[] }> {
    return this.request('GET', '/watchlist');
  }

  async addToWatchlist(videoId: string): Promise<void> {
    return this.request('POST', `/watchlist/${videoId}`);
  }

  async removeFromWatchlist(videoId: string): Promise<void> {
    return this.request('DELETE', `/watchlist/${videoId}`);
  }

  // ─── Push tokens ───────────────────────────────────────────────────────────

  async registerPushToken(
    token: string,
    platform: 'ios' | 'android' | 'web',
  ): Promise<{ ok: boolean }> {
    return this.request('POST', '/push-tokens', { body: { token, platform } });
  }

  // ─── Actividad de sesión ─────────────────────────────────────────────────────

  /** "Sigo aquí" — llamado periódicamente mientras la pestaña está visible, para poder calcular cuánto dura una sesión real. */
  async sendHeartbeat(): Promise<void> {
    await this.request('POST', '/activity/heartbeat');
  }

  // ─── Billing ───────────────────────────────────────────────────────────────

  async createCheckoutSession(plan: 'monthly' | 'annual'): Promise<{ url: string }> {
    return this.request('POST', '/billing/checkout', { body: { plan } });
  }

  async getBillingPortal(): Promise<{ url: string }> {
    return this.request('POST', '/billing/portal');
  }

  async getBillingPaymentMethod(): Promise<{ paymentMethod: PaymentMethodSummary | null }> {
    return this.request('GET', '/billing/payment-method');
  }

  // ─── Admin ─────────────────────────────────────────────────────────────────

  async getAdminDashboard(): Promise<DashboardStats> {
    return this.request('GET', '/admin/dashboard');
  }

  async getAdminRecentMembers(): Promise<RecentMembers> {
    return this.request('GET', '/admin/dashboard/recent-members');
  }

  async getAdminRecentCancellations(): Promise<RecentCancellations> {
    return this.request('GET', '/admin/dashboard/recent-cancellations');
  }

  async getAdminPlaysToday(): Promise<PlaysToday> {
    return this.request('GET', '/admin/dashboard/plays-today');
  }

  async getAdminSubscriberEvolution(): Promise<SubscriberEvolution> {
    return this.request('GET', '/admin/dashboard/subscriber-evolution');
  }

  async getAdminRevenue(): Promise<RevenueEvolution> {
    return this.request('GET', '/admin/dashboard/revenue');
  }

  async getAdminLaunchMetrics(): Promise<LaunchMetrics> {
    return this.request('GET', '/admin/launch-metrics');
  }

  async getAdminRecentActivity(minutes?: number): Promise<RecentActivity> {
    return this.request('GET', '/admin/launch-metrics/recent-activity', { query: { minutes } });
  }

  async getAdminLoginHistory(): Promise<LoginHistoryResponse> {
    return this.request('GET', '/admin/launch-metrics/login-history');
  }

  async getAdminUserStats(): Promise<{ counts: UserStatusCounts }> {
    return this.request('GET', '/admin/users/stats');
  }

  async getAdminUsers(params?: {
    status?: string;
    q?: string;
    limit?: number;
    offset?: number;
    sort?: 'email' | 'plan' | 'status' | 'period_end' | 'created_at';
    order?: 'asc' | 'desc';
  }): Promise<{ users: AdminUser[]; limit: number; offset: number; total: number }> {
    return this.request('GET', '/admin/users', { query: params });
  }

  async getAdminUserDetail(id: string): Promise<AdminUserDetail> {
    return this.request('GET', `/admin/users/${id}/detail`);
  }

  async updateAdminUserEmail(id: string, email: string): Promise<{ user: AdminUserBasic }> {
    return this.request('PUT', `/admin/users/${id}`, { body: { email } });
  }

  async updateAdminUserName(id: string, name: string): Promise<{ user: AdminUserBasic }> {
    return this.request('PUT', `/admin/users/${id}`, { body: { name } });
  }

  async getAdminPayments(params?: { limit?: number }): Promise<{ payments: Payment[] }> {
    return this.request('GET', '/admin/payments', { query: params });
  }

  async createAdminUser(data: AdminCreateUserInput): Promise<{ user: AdminCreatedUser; setPasswordToken: string | null }> {
    return this.request('POST', '/admin/users', { body: data });
  }

  async grantCourtesySubscription(userId: string, data: CourtesySubscriptionInput): Promise<{ subscription: AdminSubscription }> {
    return this.request('POST', `/admin/users/${userId}/courtesy-subscription`, { body: data });
  }

  async sendPaymentReminder(userId: string): Promise<{ sentAt: string }> {
    return this.request('POST', `/admin/users/${userId}/payment-reminder`);
  }

  async getPaymentReminders(): Promise<PaymentRemindersResponse> {
    return this.request('GET', '/admin/payment-reminders');
  }

  async createAdminVideo(video: AdminVideoInput): Promise<{ video: Video }> {
    return this.request('POST', '/admin/videos', { body: video });
  }

  async updateAdminVideo(
    id: string,
    video: Partial<AdminVideoInput>,
  ): Promise<{ video: Video }> {
    return this.request('PUT', `/admin/videos/${id}`, { body: video });
  }

  async deleteAdminVideo(id: string): Promise<void> {
    return this.request('DELETE', `/admin/videos/${id}`);
  }

  async uploadVideoCoverVertical(id: string, file: File): Promise<{ video: Video }> {
    const fd = new FormData();
    fd.append('coverVertical', file);
    return this.requestMultipart('POST', `/admin/videos/${id}/cover-vertical`, fd);
  }

  async deleteVideoCoverVertical(id: string): Promise<void> {
    return this.request('DELETE', `/admin/videos/${id}/cover-vertical`);
  }

  async getAdminVideos(params?: {
    published?: boolean;
    /** Más fino que `published`: distingue programado (visible en el futuro) de publicado ya visible. Si se envía, manda sobre `published`. */
    status?: 'borrador' | 'programado' | 'publicado';
    category?: string;
    series?: string;
    q?: string;
    limit?: number;
    offset?: number;
    sort?: 'rated' | 'series';
  }): Promise<{ videos: AdminVideo[]; limit: number; offset: number; total: number }> {
    return this.request('GET', '/admin/videos', { query: params as Record<string, string | number | boolean | undefined> });
  }

  // ── Admin: categorías ──────────────────────────────────────────────────────

  async createAdminCategory(data: CategoryInput): Promise<{ category: Category }> {
    return this.request('POST', '/admin/categories', { body: data });
  }

  async updateAdminCategory(id: string, data: Partial<CategoryInput>): Promise<{ category: Category }> {
    return this.request('PUT', `/admin/categories/${id}`, { body: data });
  }

  async deleteAdminCategory(id: string): Promise<void> {
    return this.request('DELETE', `/admin/categories/${id}`);
  }

  // ── Admin: series ──────────────────────────────────────────────────────────

  async getAdminSeries(params?: { category?: string }): Promise<{ series: AdminSeries[] }> {
    return this.request('GET', '/admin/series', { query: params });
  }

  async createAdminSeries(data: SeriesInput): Promise<{ series: Series }> {
    return this.request('POST', '/admin/series', { body: data });
  }

  async updateAdminSeries(id: string, data: Partial<SeriesInput>): Promise<{ series: Series }> {
    return this.request('PUT', `/admin/series/${id}`, { body: data });
  }

  async deleteAdminSeries(id: string): Promise<void> {
    return this.request('DELETE', `/admin/series/${id}`);
  }

  async uploadSeriesCover(id: string, file: File): Promise<{ series: Series }> {
    const fd = new FormData();
    fd.append('cover', file);
    return this.requestMultipart('POST', `/admin/series/${id}/cover`, fd);
  }

  async deleteSeriesCover(id: string): Promise<void> {
    return this.request('DELETE', `/admin/series/${id}/cover`);
  }

  async uploadSeriesCoverVertical(id: string, file: File): Promise<{ series: Series }> {
    const fd = new FormData();
    fd.append('coverVertical', file);
    return this.requestMultipart('POST', `/admin/series/${id}/cover-vertical`, fd);
  }

  async deleteSeriesCoverVertical(id: string): Promise<void> {
    return this.request('DELETE', `/admin/series/${id}/cover-vertical`);
  }

  async getCrew(): Promise<{ crew: CrewMember[] }> {
    return this.request('GET', '/crew');
  }

  async getAdminCrew(): Promise<{ crew: CrewMember[] }> {
    return this.request('GET', '/admin/crew');
  }

  async createAdminCrewMember(data: CrewMemberInput): Promise<{ member: CrewMember }> {
    return this.request('POST', '/admin/crew', { body: data });
  }

  async updateAdminCrewMember(id: string, data: Partial<CrewMemberInput>): Promise<{ member: CrewMember }> {
    return this.request('PUT', `/admin/crew/${id}`, { body: data });
  }

  async deleteAdminCrewMember(id: string): Promise<void> {
    return this.request('DELETE', `/admin/crew/${id}`);
  }

  async uploadCrewAvatar(id: string, file: File): Promise<{ member: CrewMember }> {
    const fd = new FormData();
    fd.append('avatar', file);
    return this.requestMultipart('POST', `/admin/crew/${id}/avatar`, fd);
  }

  async deleteCrewAvatar(id: string): Promise<void> {
    return this.request('DELETE', `/admin/crew/${id}/avatar`);
  }

  // ── Carrousels ───────────────────────────────────────────────────────────────

  async getAdminCarousels(): Promise<{ carousels: Carousel[] }> {
    return this.request('GET', '/admin/carousels');
  }

  async getAdminCarousel(id: string): Promise<{ carousel: CarouselDetail }> {
    return this.request('GET', `/admin/carousels/${id}`);
  }

  async createAdminCarousel(data: CarouselInput): Promise<{ carousel: CarouselDetail }> {
    return this.request('POST', '/admin/carousels', { body: data });
  }

  async updateAdminCarousel(id: string, data: Partial<CarouselInput>): Promise<{ carousel: Carousel }> {
    return this.request('PUT', `/admin/carousels/${id}`, { body: data });
  }

  async deleteAdminCarousel(id: string): Promise<void> {
    return this.request('DELETE', `/admin/carousels/${id}`);
  }

  async uploadCarouselImage(id: string, file: File, altText?: string): Promise<{ image: CarouselImage }> {
    const fd = new FormData();
    fd.append('image', file);
    if (altText) fd.append('altText', altText);
    return this.requestMultipart('POST', `/admin/carousels/${id}/images`, fd);
  }

  async updateCarouselImageAlt(id: string, imageId: string, altText: string | null): Promise<{ image: CarouselImage }> {
    return this.request('PUT', `/admin/carousels/${id}/images/${imageId}`, { body: { altText } });
  }

  async deleteCarouselImage(id: string, imageId: string): Promise<void> {
    return this.request('DELETE', `/admin/carousels/${id}/images/${imageId}`);
  }

  async reorderCarouselImages(id: string, order: string[]): Promise<{ images: CarouselImage[] }> {
    return this.request('PUT', `/admin/carousels/${id}/images/reorder`, { body: { order } });
  }

  /** Carrousel público por slug (sin sesión) — hero de la landing, shortcode [carrousel:slug]. */
  async getPublicCarousel(slug: string): Promise<{ carousel: PublicCarousel }> {
    return this.request('GET', `/carousels/${encodeURIComponent(slug)}`, { auth: false });
  }

  // ─── Correo (pestaña "Correo" del admin) ──────────────────────────────────

  async getAdminMailStatus(): Promise<{ configured: boolean }> {
    return this.request('GET', '/admin/mail/status');
  }

  async getAdminMailFolders(): Promise<{ folders: AdminMailFolder[] }> {
    return this.request('GET', '/admin/mail/folders');
  }

  async getAdminMailMessages(params?: {
    folder?: string;
    limit?: number;
    offset?: number;
    q?: string;
    unreadOnly?: boolean;
  }): Promise<AdminMailMessagesResponse> {
    return this.request('GET', '/admin/mail/messages', { query: params });
  }

  async getAdminMailMessage(uid: number | string, folder?: string): Promise<{ message: AdminMailMessage }> {
    return this.request('GET', `/admin/mail/messages/${uid}`, { query: { folder } });
  }

  async setAdminMailSeen(uid: number | string, seen: boolean, folder?: string): Promise<void> {
    return this.request('PUT', `/admin/mail/messages/${uid}/seen`, { query: { folder }, body: { seen } });
  }

  async replyAdminMail(uid: number | string, text: string, folder?: string): Promise<{ ok: boolean }> {
    return this.request('POST', `/admin/mail/messages/${uid}/reply`, { query: { folder }, body: { text } });
  }

  async composeAdminMail(params: { to: string; subject: string; text: string }): Promise<{ ok: boolean }> {
    return this.request('POST', '/admin/mail/compose', { body: params });
  }

  async getVimeoMetadata(vimeoId: string): Promise<{
    title: string;
    durationSec: number;
    thumbnailUrl: string | null;
  }> {
    return this.request('GET', `/admin/vimeo/${encodeURIComponent(vimeoId)}/metadata`);
  }

  // ── Páginas de contenido fijo ────────────────────────────────────────────────

  async getPage(slug: string): Promise<{ page: PublicPage }> {
    return this.request('GET', `/pages/${slug}`, { auth: false });
  }

  async getAdminPages(): Promise<{ pages: AdminPageSummary[] }> {
    return this.request('GET', '/admin/pages');
  }

  async getAdminPage(slug: string): Promise<{ page: AdminPage }> {
    return this.request('GET', `/admin/pages/${slug}`);
  }

  async createAdminPage(data: PageInput): Promise<{ page: AdminPage }> {
    return this.request('POST', '/admin/pages', { body: data });
  }

  async updateAdminPage(slug: string, data: Partial<PageInput>): Promise<{ page: AdminPage }> {
    return this.request('PUT', `/admin/pages/${slug}`, { body: data });
  }

  async deleteAdminPage(id: string): Promise<void> {
    return this.request('DELETE', `/admin/pages/${id}`);
  }

  async uploadPageImage(slug: string, file: File): Promise<{ page: AdminPage }> {
    const fd = new FormData();
    fd.append('image', file);
    return this.requestMultipart('POST', `/admin/pages/${slug}/image`, fd);
  }

  async deletePageImage(slug: string): Promise<void> {
    return this.request('DELETE', `/admin/pages/${slug}/image`);
  }

  // ── Contacto ──────────────────────────────────────────────────────────────

  async submitContact(data: ContactInput): Promise<{ ok: boolean }> {
    return this.request('POST', '/contact', { body: data, auth: false });
  }

  async getAdminContactMessages(params?: {
    read?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<{ messages: ContactMessage[]; limit: number; offset: number; total: number; unread: number }> {
    return this.request('GET', '/admin/contact-messages', { query: params });
  }

  async markContactMessageRead(id: string, read: boolean): Promise<{ message: ContactMessage }> {
    return this.request('PUT', `/admin/contact-messages/${id}`, { body: { read } });
  }

  async replyToContactMessage(id: string, text: string): Promise<{ message: ContactMessage }> {
    return this.request('POST', `/admin/contact-messages/${id}/reply`, { body: { text } });
  }

  async deleteAdminContactMessage(id: string): Promise<void> {
    return this.request('DELETE', `/admin/contact-messages/${id}`);
  }
}

// Singleton para uso en la web (browser-side)
export const apiClient = new ApiClient();
