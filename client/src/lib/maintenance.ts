import { sanitizeNewsHtml, stripHtml } from './news-html';
import type { MaintenanceSection, MaintenanceSettings } from '../types';

/**
 * Режим технических работ: какие страницы закрыты и что показать вместо них.
 *
 * Правила зеркалят сервер (`api/lib/maintenance.php`): тот же список разделов,
 * тот же стандартный текст. Сервер отдаёт 503 на закрытые запросы, клиент
 * показывает экран — вместе это даёт предсказуемое поведение и без JS-гейта
 * в адресной строке.
 */

/** Стандартный заголовок, если владелец не написал свой. */
export const MAINTENANCE_DEFAULT_TITLE = 'Сайт временно закрыт';

/** Стандартный текст, если тело не заполнено. */
export const MAINTENANCE_DEFAULT_BODY =
  'Идёт обновление сайта: цены и правила пересчитываются. Скоро вернёмся.';

export interface MaintenanceSectionInfo {
  key: MaintenanceSection;
  label: string;
  hint: string;
  /** Куда ведёт раздел — для предпросмотра в админке. */
  path: string;
}

/** Разделы в том же порядке, что и на странице настроек. */
export const MAINTENANCE_SECTION_LIST: MaintenanceSectionInfo[] = [
  {
    key: 'trade',
    label: 'Трейд-калькулятор',
    hint: 'Страница /trade и расчёт сделок в API',
    path: '/trade',
  },
  {
    key: 'exchange',
    label: 'Обменник',
    hint: 'Витрина обмена /exchange',
    path: '/exchange',
  },
  {
    key: 'catalog',
    label: 'Каталог ресурсов',
    hint: 'Список предметов, поиск и карточки /resources',
    path: '/resources',
  },
  {
    key: 'support',
    label: 'Обращения',
    hint: 'Отправка репортов с /report',
    path: '/report',
  },
  {
    key: 'news',
    label: 'Новости',
    hint: 'Лента и посты /news',
    path: '/news',
  },
  {
    key: 'register',
    label: 'Регистрация',
    hint: 'Заявки новых администраторов',
    path: '/admin/login',
  },
];

/**
 * Настройки по умолчанию: режим выключен, но готов закрыть весь сайт —
 * включение рубильника должно показывать заглушку сразу при входе.
 */
export const DEFAULT_MAINTENANCE: MaintenanceSettings = {
  enabled: false,
  title: '',
  body: '',
  until: null,
  sections: MAINTENANCE_SECTION_LIST.map((section) => section.key),
  full: true,
};

/** Приводит ответ API к полному объекту — старый сервер поля не отдаёт. */
export function normalizeMaintenance(
  input: Partial<MaintenanceSettings> | null | undefined,
): MaintenanceSettings {
  const sections = Array.isArray(input?.sections)
    ? MAINTENANCE_SECTION_LIST.map((section) => section.key).filter((key) =>
        input!.sections!.includes(key),
      )
    : DEFAULT_MAINTENANCE.sections;

  return {
    enabled: input?.enabled === true,
    title: typeof input?.title === 'string' ? input.title : '',
    body: typeof input?.body === 'string' ? input.body : '',
    until: typeof input?.until === 'string' && input.until.trim() !== '' ? input.until : null,
    sections,
    // Сервер без поля `full` считается закрывающим весь сайт.
    full: input?.full !== false,
  };
}

/** Раздел текущей страницы. null — страница вне публичной части (админка). */
export function maintenanceSectionForPath(
  pathname: string,
): MaintenanceSection | 'home' | null {
  const path = pathname.toLowerCase().replace(/\/+$/, '') || '/';

  if (path === '/') return 'home';
  if (path === '/trade' || path.startsWith('/trade/')) return 'trade';
  if (path === '/exchange' || path.startsWith('/exchange/')) return 'exchange';
  if (path === '/resources' || path.startsWith('/resources/')) return 'catalog';
  if (path === '/report' || path.startsWith('/report/')) return 'support';
  if (path === '/news' || path.startsWith('/news/')) return 'news';

  return null;
}

/** Закрыта ли страница для обычного посетителя. */
export function isUnderMaintenance(
  pathname: string,
  maintenance: MaintenanceSettings,
): boolean {
  if (!maintenance.enabled) return false;

  const section = maintenanceSectionForPath(pathname);
  if (section === null) return false;

  if (maintenance.full) return true;
  if (section === 'home') return false;

  return maintenance.sections.includes(section);
}

/** Заголовок экрана: свой или стандартный. */
export function maintenanceTitle(maintenance: MaintenanceSettings): string {
  return maintenance.title.trim() || MAINTENANCE_DEFAULT_TITLE;
}

/**
 * HTML без видимого текста.
 *
 * Пустой редактор отдаёт `<br>` или `<p>&nbsp;</p>` — это не текст, а остаток
 * разметки. Такой ответ считаем пустым, иначе вместо стандартного сообщения
 * посетитель увидит пустую строку.
 */
export function isBlankHtml(value: string): boolean {
  const text = stripHtml(value).replace(/\u00a0/g, ' ').trim();

  return text === '';
}

/** Текст экрана в виде HTML — уже очищенный, как тело новости. */
export function maintenanceBodyHtml(maintenance: MaintenanceSettings): string {
  const body = isBlankHtml(maintenance.body) ? MAINTENANCE_DEFAULT_BODY : maintenance.body;

  return sanitizeNewsHtml(body);
}

/** Дата окончания работ в человеческом виде. */
export function formatMaintenanceUntil(until: string | null): string | null {
  if (!until) return null;

  const date = new Date(until);
  if (Number.isNaN(date.getTime())) return null;

  return date.toLocaleString('ru-RU', {
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Значение для <input type="datetime-local">. */
export function toDateTimeLocal(until: string | null): string {
  if (!until) return '';

  const date = new Date(until);
  if (Number.isNaN(date.getTime())) return '';

  const pad = (value: number) => String(value).padStart(2, '0');

  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

const STORAGE_KEY = 'mcskill.trader.maintenance';

/**
 * Последнее известное состояние техработ.
 *
 * Нужно, чтобы при повторном входе заглушка показывалась сразу, без вспышки
 * открытого сайта, пока грузится `/api/settings`. Источник истины — API.
 */
export function readStoredMaintenance(): MaintenanceSettings | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;

    const parsed = JSON.parse(raw) as Partial<MaintenanceSettings> | null;

    return parsed && typeof parsed === 'object' ? normalizeMaintenance(parsed) : null;
  } catch {
    return null;
  }
}

export function storeMaintenance(maintenance: MaintenanceSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(maintenance));
  } catch {
    // Приватный режим — обойдёмся без подсказки, экран появится после ответа API.
  }
}
