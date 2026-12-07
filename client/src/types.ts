export interface ResourceCategoryRef {
  id: string;
  name: string;
}

export interface Resource {
  id: string;
  name: string;
  /** HEX-цвет названия (#RRGGBB) из Minecraft-кодов; null — цвет темы по умолчанию. */
  name_color: string | null;
  min_price: number;
  image_url: string;
  category_id: string | null;
  /** Название категории для отображения («Без категории» при category_id = null). */
  category: string;
  /** Все категории предмета: основная первой. */
  categories: ResourceCategoryRef[];
  /** Идентификаторы всех категорий в том же порядке. */
  category_ids: string[];
  /** Тег правила 9.11 (easy/hard/derived) или null — тогда классификация по названию. */
  trade_tag?: TradeTag | null;
  created_at: string;
  updated_at: string;
}

/** Удалённый предмет из стоп-листа импорта: пока он тут, импорт его не вернёт. */
export interface ExcludedResource {
  id: string;
  name: string;
  min_price: number;
  image_url: string;
  name_color: string | null;
  /** Название категории для отображения. */
  category: string;
  /** Логин того, кто удалил предмет. */
  created_by_login: string | null;
  created_at: string;
}

/** Тег правила 9.11: лёгкое, труднодоступное или производное от лёгкого. */
export type TradeTag = 'easy' | 'hard' | 'derived';

export interface ResourceInput {
  name: string;
  name_color: string | null;
  min_price: number;
  image_url: string;
  category_id: string | null;
  /** Все категории предмета (основная первой). Если передано — важнее category_id. */
  category_ids?: string[];
  /** Тег 9.11: важнее автоматической классификации по названию. */
  trade_tag?: TradeTag | null;
}

export interface ResourceStats {
  total: number;
  min_price: number | null;
  avg_price: number | null;
  most_expensive: { name: string; min_price: number } | null;
  categories: Array<{ id: string; name: string; count: number }>;
}

/* ── Служебный чат администраторов ─────────────────────────────────── */

export interface ChatRoomLastMessage {
  login: string;
  message: string;
  created_at: string;
}

export interface ChatRoom {
  id: string;
  name: string;
  /** Аватар комнаты: `/uploads/...` или внешний http(s)-адрес. */
  avatar_url: string | null;
  created_by_login: string | null;
  created_at: string;
  /** Минимальный уровень доступа, который видит комнату (0 — все с правом chat.use). */
  access_level: number;
  /** С какого уровня доступа в комнате видны префиксы (0 — всем участникам). */
  prefix_level: number;
  /** Сколько сообщений пользователь ещё не прочитал. */
  unread_count: number;
  last_message: ChatRoomLastMessage | null;
}

/** Уровень доступа роли для выбора в форме создания комнаты. */
export interface ChatAccessLevel {
  level: number;
  label: string;
}

export interface ChatMessage {
  id: string;
  room_id: string;
  user_id: string | null;
  user_login: string;
  avatar_url: string | null;
  /** Префикс (должность) автора на момент сообщения. */
  user_prefix: { name: string; color: string; is_shiny: boolean } | null;
  /** Прикреплённое фото (`/uploads/...`) или null. */
  image_url: string | null;
  message: string;
  created_at: string;
}

export interface Category {
  id: string;
  name: string;
  resource_count: number;
  created_at: string;
  updated_at: string;
}

export interface LoginResponse {
  token: string;
  token_type: 'Bearer';
  expires_in: string;
  user: AdminUser;
}

export type AdminRole = 'owner' | 'admin';
export type AdminStatus = 'pending' | 'approved' | 'rejected';

export interface AdminPrefix {
  id: string;
  name: string;
  color: string;
  /** «Shiny»-эффект: по тексту префикса бежит светлая полоса. */
  is_shiny: boolean;
}

export interface AdminUser {
  id: string;
  login: string;
  role: AdminRole;
  status: AdminStatus;
  role_id: string | null;
  role_code: string | null;
  role_name: string | null;
  /** Уровень доступа роли: чем больше, тем выше должность. */
  access_level: number;
  permissions: string[];
  prefix: AdminPrefix | null;
  is_system: boolean;
  discord: string | null;
  avatar_url: string | null;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
  reviewed_by: string | null;
  reviewed_by_login: string | null;
  /** Кто последним менял роль и префикс (из журнала действий). */
  role_assigned_by_login: string | null;
  role_assigned_at: string | null;
  prefix_assigned_by_login: string | null;
  prefix_assigned_at: string | null;
  last_login_at: string | null;
  last_seen_at: string | null;
  /** Накопленное время в сети, секунды. */
  online_seconds: number;
  /** Начало текущей непрерывной сессии (для «в сети сейчас»). */
  session_started_at: string | null;
  /** Был в панели последние 10 минут. */
  is_online: boolean;
}

/** Сводка по полному списку администрации. */
export interface AdminStaffMeta {
  total: number;
  online: number;
  total_online_seconds: number;
}

export interface AdminUserCounts {
  total: number;
  pending: number;
  approved: number;
  rejected: number;
}

export interface RegisterResponse {
  login: string;
  status: AdminStatus;
  created_at: string;
}

export type AuditGroup =
  | 'resources'
  | 'categories'
  | 'users'
  | 'access'
  | 'import'
  | 'support'
  | 'news'
  | 'settings'
  | 'auth';
export type AuditPeriod = '24h' | '7d' | '30d' | 'all';

/** Действие администратора из журнала. */
export interface AuditLogEntry {
  id: string;
  created_at: string;
  user_id: string | null;
  user_login: string;
  user_avatar_url: string | null;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  entity_label: string | null;
  details: Record<string, unknown> | null;
  ip: string | null;
  user_agent: string | null;
}

export interface AuditLogMeta {
  total: number;
  count: number;
  limit: number;
  offset: number;
}

export type ResourceSort = 'name_asc' | 'price_asc' | 'price_desc' | 'newest';

export interface ApiMeta {
  total: number;
  count: number;
  page?: number;
  limit?: number;
  pages?: number;
}

export interface TradeLineInput {
  resource_id: string;
  quantity: number;
}

export interface TradeCalculationInput {
  side_a: TradeLineInput[];
  side_b: TradeLineInput[];
  /** Монеты, которые сторона добавляет к предметам. */
  coins_a?: number;
  coins_b?: number;
}

export interface TradeLineResult {
  resource_id: string;
  name: string;
  image_url: string;
  category: string;
  unit_price: number;
  quantity: number;
  total: number;
}

export interface TradeSideResult {
  lines: TradeLineResult[];
  /** Стоимость только предметов, без монет. */
  items_total: number;
  /** Монеты, добавленные к стороне. */
  coins: number;
  /** Стоимость стороны целиком: предметы + монеты. */
  total: number;
  items_count: number;
  total_quantity: number;
}

export type TradeFavoredSide = 'a' | 'b' | 'balanced';

export interface TradeCalculationResult {
  side_a: TradeSideResult;
  side_b: TradeSideResult;
  delta: number;
  favored_side: TradeFavoredSide;
  ratio: number | null;
}

// ── RBAC ─────────────────────────────────────────────────────

export interface PermissionMeta {
  key: string;
  group: string;
  label: string;
}

export interface AdminRoleInfo {
  id: string;
  code: string;
  name: string;
  description: string | null;
  permissions: string[];
  /** Уровень доступа роли: чем выше, тем больше разделов открыто. */
  access_level: number;
  is_system: boolean;
  user_count: number;
  created_at: string;
  updated_at: string;
}

export interface AdminPrefixInfo {
  id: string;
  name: string;
  color: string;
  priority: number;
  /** Включён «shiny»-эффект (переливающийся блеск по тексту). */
  is_shiny: boolean;
  is_system: boolean;
  user_count: number;
  created_at: string;
  updated_at: string;
}

export interface OnlineAdmin {
  id: string;
  login: string;
  role_name: string | null;
  prefix: AdminPrefix | null;
  avatar_url: string | null;
  last_seen_at: string;
}

// ── Обращения ────────────────────────────────────────────────

export type TicketKind = 'item' | 'price' | 'error' | 'other';
export type TicketStatus = 'new' | 'in_progress' | 'answered' | 'closed';

export interface SupportTicket {
  id: string;
  ticket_no: number;
  kind: TicketKind;
  nick: string;
  discord: string;
  target: string | null;
  message: string;
  status: TicketStatus;
  admin_reply: string | null;
  replied_by: string | null;
  replied_by_login: string | null;
  replied_by_avatar_url: string | null;
  replied_at: string | null;
  created_at: string;
  updated_at: string;
  ip: string | null;
  user_agent: string | null;
}

export interface TicketCounts {
  total: number;
  new: number;
  in_progress: number;
  answered: number;
  closed: number;
}

export interface ReportInput {
  kind: TicketKind;
  nick: string;
  discord: string;
  target: string;
  message: string;
}

// ── Импорт ───────────────────────────────────────────────────

export interface ImportJob {
  id: string;
  actor_login: string;
  actor_avatar_url: string | null;
  status: 'running' | 'done' | 'failed';
  source_name: string | null;
  total_items: number;
  created_count: number;
  updated_count: number;
  skipped_count: number;
  image_count: number;
  error_count: number;
  errors: string[] | null;
  started_at: string;
  finished_at: string | null;
}

export interface ImportSummary {
  job_id: string;
  status: 'done';
  total: number;
  created: number;
  updated: number;
  skipped: number;
  images: number;
  errors: string[];
}

// ── Новости ──────────────────────────────────────────────────

export interface NewsPost {
  id: string;
  title: string;
  body: string;
  image_url: string | null;
  is_published: boolean;
  views: number;
  created_by_login: string | null;
  created_at: string;
  updated_at: string;
  published_at: string | null;
}

export interface NewsInput {
  title: string;
  body: string;
  image_url: string;
  is_published: boolean;
}

/**
 * Тема оформления сайта. Активна ровно одна: обычная, хэллоуин или новый год.
 * Сезонная тема перекрашивает интерфейс, включает фоновый декор и меняет
 * оформление префиксов администраторов.
 */
export type SiteTheme = 'default' | 'halloween' | 'newyear';

/** Публичные настройки оформления сайта. */
export interface SiteSettings {
  theme: SiteTheme;
  /** Производные от `theme` — оставлены для совместимости. */
  halloween_enabled: boolean;
  new_year_enabled: boolean;
  /** Режим технических работ: что закрыто и с каким текстом. */
  maintenance: MaintenanceSettings;
}

/** Разделы, которые можно закрыть по отдельности в режиме техработ. */
export type MaintenanceSection = 'trade' | 'exchange' | 'catalog' | 'support' | 'news' | 'register';

/** Состояние режима технических работ. */
export interface MaintenanceSettings {
  /** Главный рубильник. Выключен — разделы открыты, даже если отмечены. */
  enabled: boolean;
  /** Заголовок экрана. Пустая строка — стандартный. */
  title: string;
  /** Текст с разметкой — тот же формат, что тело новости. */
  body: string;
  /** ISO-время ожидаемого окончания работ или null. */
  until: string | null;
  /** Какие разделы закрыты (при `enabled`). */
  sections: MaintenanceSection[];
  /** Закрыт весь публичный сайт, включая главную. */
  full: boolean;
}

// ── Статистика посещений ─────────────────────────────────────

export type VisitPeriod = '24h' | '7d' | '30d' | 'all';

export interface VisitSeriesPoint {
  bucket: string;
  visits: number;
  visitors: number;
}

export interface VisitPageStat {
  path: string;
  visits: number;
}

export interface VisitStats {
  period: VisitPeriod;
  visits: number;
  visitors: number;
  new_visitors: number;
  returning_visitors: number;
  online_now: number;
  total_visits: number;
  total_visitors: number;
  first_visit_at: string | null;
  last_visit_at: string | null;
  series: VisitSeriesPoint[];
  pages: VisitPageStat[];
}

export interface VisitorEntry {
  id: string;
  visits: number;
  first_seen: string;
  last_seen: string;
  last_path: string;
}

/** Правило экономики из админки (раздел «Правила»). */
export interface TradeRule {
  id: string;
  number: string;
  title: string;
  summary: string | null;
  details: string | null;
  is_enabled: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface TradeRuleInput {
  number: string;
  title: string;
  summary?: string | null;
  details?: string | null;
  is_enabled?: boolean;
  sort_order?: number;
}
