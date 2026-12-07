import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Construction,
  Eye,
  Info,
  Loader2,
  Power,
  ShieldCheck,
  Undo2,
} from 'lucide-react';
import clsx from 'clsx';
import { AdminHeader } from '../components/admin/AdminHeader';
import { AdminTabs } from '../components/admin/AdminTabs';
import { NewsEditor } from '../components/admin/NewsEditor';
import { PageLoader } from '../components/ui/Spinner';
import { useSiteSettings } from '../context/SiteSettingsContext';
import { useToast } from '../context/ToastContext';
import { sanitizeNewsHtml } from '../lib/news-html';
import {
  MAINTENANCE_DEFAULT_BODY,
  MAINTENANCE_DEFAULT_TITLE,
  MAINTENANCE_SECTION_LIST,
  formatMaintenanceUntil,
  isBlankHtml,
  maintenanceBodyHtml,
  maintenanceTitle,
  toDateTimeLocal,
} from '../lib/maintenance';
import type { MaintenanceSection, MaintenanceSettings } from '../types';

/**
 * Раздел «Тех работы».
 *
 * Рубильник сохраняется сразу — закрыть сайт нужно за один клик. Текст,
 * время и список разделов копятся в черновике и уходят по кнопке, чтобы
 * случайная правка не сломала экран посетителям.
 */
export function AdminMaintenancePage() {
  const { maintenance, loading, updateSettings } = useSiteSettings();
  const { notify } = useToast();

  const [draft, setDraft] = useState<MaintenanceSettings>(maintenance);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const previousTitle = document.title;
    document.title = 'Тех работы — McSkill Trader';
    return () => {
      document.title = previousTitle;
    };
  }, []);

  // Внешнее обновление настроек подхватываем, только если админ ничего не
  // правил: иначе фоновая перезагрузка затрёт набранный текст.
  useEffect(() => {
    if (!dirty) setDraft(maintenance);
  }, [maintenance, dirty]);

  const closedSections = useMemo(
    () =>
      MAINTENANCE_SECTION_LIST.filter((section) => draft.sections.includes(section.key)).map(
        (section) => section.label,
      ),
    [draft.sections],
  );

  const summary = !draft.enabled
    ? 'Сайт открыт для всех'
    : draft.full
      ? 'Закрыт весь сайт'
      : closedSections.length > 0
        ? `Закрыто: ${closedSections.join(', ')}`
        : 'Режим включён, но разделы не выбраны';

  const untilCaption = formatMaintenanceUntil(draft.until);

  async function persist(next: MaintenanceSettings, message: string) {
    setSaving(true);
    try {
      // Пустая разметка редактора (`<br>`) в базе не нужна — храним пустую строку.
      const body = isBlankHtml(next.body) ? '' : sanitizeNewsHtml(next.body);

      await updateSettings({ maintenance: { ...next, body } });
      setDraft({ ...next, body });
      setDirty(false);
      notify(message, 'success');
    } catch (cause) {
      notify(
        cause instanceof Error ? cause.message : 'Не удалось сохранить настройки',
        'error',
      );
    } finally {
      setSaving(false);
    }
  }

  function handlePower() {
    if (saving) return;

    const next = { ...draft, enabled: !draft.enabled };
    setDraft(next);
    void persist(
      next,
      next.enabled ? 'Техработы включены — посетители увидят заглушку' : 'Техработы выключены',
    );
  }

  function patch(part: Partial<MaintenanceSettings>) {
    setDraft((current) => ({ ...current, ...part }));
    setDirty(true);
  }

  function toggleSection(key: MaintenanceSection) {
    patch({
      sections: draft.sections.includes(key)
        ? draft.sections.filter((item) => item !== key)
        : [...draft.sections, key],
    });
  }

  /** «Весь сайт» отмечает все разделы: снятие галочки оставит их закрытыми. */
  function toggleFull(checked: boolean) {
    patch({
      full: checked,
      sections: checked ? MAINTENANCE_SECTION_LIST.map((section) => section.key) : draft.sections,
    });
  }

  return (
    <div className="min-h-screen bg-[#080c12]">
      <AdminHeader />
      <AdminTabs />

      <main className="container-page pb-16 pt-6">
        <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
          <div>
            <div className="flex items-center gap-2.5">
              <Construction className="h-5 w-5 text-accent" aria-hidden />
              <h1 className="text-xl font-bold text-white">Технические работы</h1>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-500">
              Закрывает выбранные разделы для посетителей: вместо страницы они видят заглушку
              с вашим заголовком и текстом. Администраторы заходят как обычно.
            </p>
          </div>

          <a
            href="/trade"
            target="_blank"
            rel="noreferrer"
            className="btn btn-secondary px-3.5 py-2 text-xs"
          >
            <Eye className="h-3.5 w-3.5" aria-hidden />
            Открыть сайт как посетитель
          </a>
        </div>

        {loading ? (
          <PageLoader label="Загружаем настройки…" />
        ) : (
          <div className="space-y-4">
            <section
              className={clsx(
                'panel p-4 transition',
                draft.enabled && 'border-amber-400/30 bg-amber-400/[0.03]',
              )}
            >
              <div className="flex flex-wrap items-center gap-4">
                <span
                  className={clsx(
                    'grid h-11 w-11 shrink-0 place-items-center rounded-xl border',
                    draft.enabled
                      ? 'border-amber-400/35 bg-amber-400/[0.12] text-amber-300'
                      : 'border-white/[0.08] bg-white/[0.03] text-slate-500',
                  )}
                  aria-hidden
                >
                  <Power className="h-5 w-5" />
                </span>

                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-white">
                    {draft.enabled ? 'Техработы включены' : 'Техработы выключены'}
                  </p>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-slate-400">{summary}</p>
                </div>

                <button
                  type="button"
                  onClick={handlePower}
                  disabled={saving}
                  aria-pressed={draft.enabled}
                  className={clsx(
                    'relative h-9 w-[68px] shrink-0 rounded-full border transition disabled:opacity-60',
                    draft.enabled
                      ? 'border-amber-400/40 bg-amber-400/25'
                      : 'border-white/[0.1] bg-white/[0.05]',
                  )}
                >
                  <span className="sr-only">Переключить режим технических работ</span>
                  <span
                    className={clsx(
                      'absolute top-1 h-7 w-7 rounded-full transition-all',
                      draft.enabled
                        ? 'left-[34px] bg-amber-300 shadow-[0_0_14px_rgba(251,191,36,0.55)]'
                        : 'left-1 bg-slate-400',
                    )}
                    aria-hidden
                  />
                </button>
              </div>

              {saving && (
                <p className="mt-3 flex items-center gap-2 text-[11px] text-slate-500">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                  Сохраняем…
                </p>
              )}
            </section>

            <section className="panel p-4">
              <div className="mb-1 flex items-center gap-2">
                <Info className="h-4 w-4 text-sky-300" aria-hidden />
                <h2 className="text-sm font-semibold text-white">Текст заглушки</h2>
              </div>
              <p className="mb-4 text-[11px] leading-relaxed text-slate-500">
                Как новость: заголовок и текст с форматированием. Пустые поля заменяются
                стандартными — их видно в предпросмотре ниже.
              </p>

              <label htmlFor="maintenance-title" className="field-label">
                Заголовок
              </label>
              <input
                id="maintenance-title"
                value={draft.title}
                onChange={(event) => patch({ title: event.target.value.slice(0, 120) })}
                className="field"
                placeholder={MAINTENANCE_DEFAULT_TITLE}
                maxLength={120}
              />
              <p className="mt-1 text-[10px] text-slate-600">{draft.title.length}/120</p>

              <label htmlFor="maintenance-body" className="field-label mt-4">
                Текст
              </label>
              <NewsEditor
                id="maintenance-body"
                value={draft.body}
                onChange={(html) => patch({ body: html })}
                placeholder={MAINTENANCE_DEFAULT_BODY}
              />
              <p className="mt-1 text-[10px] text-slate-600">
                Жирный, курсив, подчёркивание, шрифт и цвет — всё как в новостях.
              </p>

              <div className="mt-4 grid gap-3 sm:grid-cols-[220px_1fr] sm:items-end">
                <div>
                  <label htmlFor="maintenance-until" className="field-label">
                    Ожидаемое окончание
                  </label>
                  <input
                    id="maintenance-until"
                    type="datetime-local"
                    value={toDateTimeLocal(draft.until)}
                    onChange={(event) =>
                      patch({
                        until: event.target.value
                          ? new Date(event.target.value).toISOString()
                          : null,
                      })
                    }
                    className="field"
                  />
                </div>

                <p className="text-[11px] leading-relaxed text-slate-500">
                  {untilCaption
                    ? `Посетители увидят: «Планируем открыть: ${untilCaption}».`
                    : 'Необязательно. Без даты на экране будет только текст.'}
                </p>
              </div>
            </section>

            <section className="panel overflow-hidden">
              <div className="flex items-center gap-2 border-b border-white/[0.06] px-4 py-2.5">
                <Eye className="h-3.5 w-3.5 text-slate-500" aria-hidden />
                <h2 className="text-xs font-semibold text-white">Предпросмотр</h2>
                <span className="ml-auto text-[10px] text-slate-600">
                  Так это увидит посетитель
                </span>
              </div>

              <div className="bg-[#05080b] px-4 py-7">
                <div className="mx-auto max-w-xl text-center">
                  <p className="font-pixel text-[10px] uppercase tracking-[0.28em] text-amber-300/90">
                    Технические работы
                  </p>
                  <h3 className="mt-3 text-xl font-semibold text-white">
                    {maintenanceTitle(draft)}
                  </h3>
                </div>
                <div
                  className="news-prose mx-auto mt-4 max-w-xl text-left text-sm"
                  dangerouslySetInnerHTML={{ __html: maintenanceBodyHtml(draft) }}
                />
                {untilCaption && (
                  <p className="mt-5 text-center text-[11px] text-slate-400">
                    Планируем открыть: {untilCaption}
                  </p>
                )}
              </div>
            </section>

            <section className="panel p-4">
              <div className="mb-3 flex items-center gap-2">
                <Info className="h-4 w-4 text-sky-300" aria-hidden />
                <h2 className="text-sm font-semibold text-white">Что закрываем</h2>
              </div>

              <label className="mb-3 flex cursor-pointer items-start gap-2.5 rounded-xl border border-rose-400/20 bg-rose-400/[0.04] px-3 py-2.5">
                <input
                  type="checkbox"
                  checked={draft.full}
                  onChange={(event) => toggleFull(event.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-white/20 bg-white/[0.04]"
                />
                <span className="min-w-0">
                  <span className="block text-xs font-semibold text-white">
                    Весь сайт целиком
                  </span>
                  <span className="mt-0.5 block text-[11px] leading-relaxed text-slate-500">
                    Заглушка появится сразу при входе, включая главную. Снимите галочку,
                    чтобы оставить часть разделов открытой.
                  </span>
                </span>
              </label>

              <div className="grid gap-2 sm:grid-cols-2">
                {MAINTENANCE_SECTION_LIST.map((section) => {
                  const active = draft.sections.includes(section.key);

                  return (
                    <label
                      key={section.key}
                      className={clsx(
                        'flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 transition',
                        draft.full && 'opacity-50',
                        active
                          ? 'border-accent/30 bg-accent/[0.05]'
                          : 'border-white/[0.07] bg-white/[0.02] hover:border-white/15',
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={active}
                        disabled={draft.full}
                        onChange={() => toggleSection(section.key)}
                        className="mt-0.5 h-4 w-4 rounded border-white/20 bg-white/[0.04]"
                      />
                      <span className="min-w-0">
                        <span className="block text-xs font-semibold text-white">
                          {section.label}
                        </span>
                        <span className="mt-0.5 block text-[11px] leading-relaxed text-slate-500">
                          {section.hint}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </section>

            <section className="panel p-4">
              <div className="mb-2 flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-accent" aria-hidden />
                <h2 className="text-sm font-semibold text-white">Кого режим не касается</h2>
              </div>
              <ul className="space-y-1.5 text-[11px] leading-relaxed text-slate-400">
                <li>• Администраторы с действующей сессией видят сайт полностью.</li>
                <li>• Админ-панель, вход и загрузка картинок работают всегда.</li>
                <li>
                  • Закрытые разделы отвечают и на уровне API (код 503) — прямой запрос из
                  консоли браузера тоже не пройдёт.
                </li>
                <li>• Настройка хранится в базе и применяется у всех посетителей сразу.</li>
              </ul>
            </section>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  void persist(
                    draft,
                    draft.enabled ? 'Настройки техработ сохранены' : 'Настройки сохранены',
                  )
                }
                disabled={saving || !dirty}
                className="btn btn-primary px-3.5 py-2 text-xs disabled:opacity-50"
              >
                {saving ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden />
                ) : (
                  <Check className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                )}
                Сохранить изменения
              </button>

              <button
                type="button"
                onClick={() => {
                  setDraft(maintenance);
                  setDirty(false);
                }}
                disabled={!dirty || saving}
                className="btn btn-secondary px-3.5 py-2 text-xs disabled:opacity-50"
              >
                <Undo2 className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                Отменить правки
              </button>

              {dirty && (
                <span className="text-[11px] text-amber-300/90">Есть несохранённые правки</span>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
