import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import { fetchSiteSettings, updateSiteSettings as saveSiteSettings, type SiteSettingsPatch } from '../lib/api';
import {
  DEFAULT_MAINTENANCE,
  normalizeMaintenance,
  readStoredMaintenance,
  storeMaintenance,
} from '../lib/maintenance';
import { readStoredTheme, storeTheme } from '../lib/theme';
import type { MaintenanceSettings, SiteSettings, SiteTheme } from '../types';

const DEFAULT_THEME: SiteTheme = 'default';

const DEFAULT_SETTINGS: SiteSettings = {
  theme: DEFAULT_THEME,
  halloween_enabled: false,
  new_year_enabled: false,
  maintenance: DEFAULT_MAINTENANCE,
};

interface SiteSettingsContextValue {
  settings: SiteSettings;
  loading: boolean;
  error: string | null;
  /** Активная тема — основной флаг для декора и префиксов. */
  theme: SiteTheme;
  /** Совместимость с местами, где проверялся только хэллоуин. */
  halloween: boolean;
  newYear: boolean;
  /** Режим технических работ — читается на каждом переходе по сайту. */
  maintenance: MaintenanceSettings;
  /**
   * Известно ли состояние техработ. `false` — первый визит, ответ API ещё
   * не пришёл: показывать страницу нельзя, иначе мелькнёт закрытый контент.
   */
  settingsKnown: boolean;
  updateSettings: (patch: SiteSettingsPatch) => Promise<SiteSettings>;
  /** Перечитать настройки с сервера (например, после выхода из техработ). */
  refreshSettings: () => Promise<void>;
}

const SiteSettingsContext = createContext<SiteSettingsContextValue | null>(null);

/**
 * Приводит ответ API к полному набору полей.
 *
 * Старый сервер отдаёт только `halloween_enabled` — на этот случай выводим
 * тему из флага, чтобы клиент и сервер можно было обновлять по отдельности.
 */
function normalizeSettings(data: Partial<SiteSettings> | null | undefined): SiteSettings {
  const theme: SiteTheme =
    data?.theme ??
    (data?.new_year_enabled ? 'newyear' : data?.halloween_enabled ? 'halloween' : DEFAULT_THEME);

  return {
    theme,
    halloween_enabled: theme === 'halloween',
    new_year_enabled: theme === 'newyear',
    maintenance: normalizeMaintenance(data?.maintenance),
  };
}

/**
 * Глобальные настройки оформления.
 *
 * Последнюю известную тему храним в localStorage, чтобы сезонное оформление
 * не мигало при перезагрузке. Источник истины — API, после ответа состояние
 * синхронизируется. Классы `halloween` / `newyear` на <html> включают CSS-тему
 * и декор, `data-theme` — общий признак для новых стилей.
 */
export function SiteSettingsProvider({ children }: PropsWithChildren) {
  const [settings, setSettings] = useState<SiteSettings>(() => {
    const stored = readStoredTheme();
    const storedMaintenance = readStoredMaintenance();

    return {
      ...(stored ? normalizeSettings({ theme: stored }) : DEFAULT_SETTINGS),
      maintenance: storedMaintenance ?? DEFAULT_MAINTENANCE,
    };
  });
  const [loading, setLoading] = useState(true);
  // Есть подсказка из прошлого визита — можно рисовать страницу сразу.
  const [settingsKnown, setSettingsKnown] = useState(() => readStoredMaintenance() !== null);
  const [error, setError] = useState<string | null>(null);
  // Время последнего чтения настроек: техработы включают из админки в любой
  // момент, но дёргать API на каждый переход нельзя — у хостинга лимит хитов.
  const lastLoadedAt = useRef(0);

  useLayoutEffect(() => {
    const root = document.documentElement;

    root.classList.toggle('halloween', settings.theme === 'halloween');
    root.classList.toggle('newyear', settings.theme === 'newyear');
    root.dataset.theme = settings.theme;
  }, [settings.theme]);

  const applySettings = useCallback((data: Partial<SiteSettings>) => {
    const normalized = normalizeSettings(data);
    lastLoadedAt.current = Date.now();
    setSettings(normalized);
    setSettingsKnown(true);
    storeTheme(normalized.theme);
    storeMaintenance(normalized.maintenance);
    setError(null);

    return normalized;
  }, []);

  useEffect(() => {
    let active = true;

    fetchSiteSettings()
      .then((data) => {
        if (active) applySettings(data);
      })
      .catch((cause) => {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : 'Не удалось загрузить настройки');
      })
      .finally(() => {
        if (!active) return;
        setLoading(false);
        // API не ответил — не держим посетителя на заглушке-лоадере.
        setSettingsKnown(true);
      });

    // Возврат на вкладку — самый частый случай «включили техработы, пока я
    // был на другой странице». Отдельный таймер не нужен.
    const handleVisible = () => {
      if (document.visibilityState !== 'visible' || !active) return;
      if (Date.now() - lastLoadedAt.current < 15_000) return;

      void fetchSiteSettings()
        .then((data) => {
          if (active) applySettings(data);
        })
        .catch(() => {
          // Молча: фоновая проверка не должна показывать ошибку поверх сайта.
        });
    };

    document.addEventListener('visibilitychange', handleVisible);

    return () => {
      active = false;
      document.removeEventListener('visibilitychange', handleVisible);
    };
  }, [applySettings]);

  /** Перечитать настройки, если с прошлого раза прошло больше 45 секунд. */
  const refreshSettings = useCallback(async () => {
    if (Date.now() - lastLoadedAt.current < 45_000) return;

    try {
      applySettings(await fetchSiteSettings());
    } catch {
      // Не смогли — работаем на известном состоянии.
    }
  }, [applySettings]);

  const updateSettings = useCallback(async (patch: SiteSettingsPatch) => {
    const data = applySettings(await saveSiteSettings(patch));
    return data;
  }, [applySettings]);

  const value = useMemo<SiteSettingsContextValue>(
    () => ({
      settings,
      loading,
      error,
      theme: settings.theme,
      halloween: settings.theme === 'halloween',
      newYear: settings.theme === 'newyear',
      maintenance: settings.maintenance,
      settingsKnown,
      updateSettings,
      refreshSettings,
    }),
    [settings, loading, error, settingsKnown, updateSettings, refreshSettings],
  );

  return (
    <SiteSettingsContext.Provider value={value}>{children}</SiteSettingsContext.Provider>
  );
}

export function useSiteSettings(): SiteSettingsContextValue {
  const context = useContext(SiteSettingsContext);

  if (!context) {
    throw new Error('useSiteSettings должен использоваться внутри SiteSettingsProvider');
  }

  return context;
}
