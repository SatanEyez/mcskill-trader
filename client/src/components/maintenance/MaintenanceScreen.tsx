import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { Clock3, LockKeyhole, Wrench } from 'lucide-react';
import { Logo } from '../layout/Logo';
import {
  formatMaintenanceUntil,
  maintenanceBodyHtml,
  maintenanceTitle,
} from '../../lib/maintenance';
import type { MaintenanceSettings } from '../../types';

/**
 * Экран технических работ для посетителей.
 *
 * Заменяет содержимое закрытого раздела: администраторы сюда не попадают
 * (гейт пропускает их на страницу), остальные видят заголовок, текст
 * в формате новости и ожидаемое время.
 */
export function MaintenanceScreen({ maintenance }: { maintenance: MaintenanceSettings }) {
  const until = formatMaintenanceUntil(maintenance.until);
  const title = maintenanceTitle(maintenance);

  useEffect(() => {
    const previousTitle = document.title;
    document.title = `${title} — McSkill Trader`;
    return () => {
      document.title = previousTitle;
    };
  }, [title]);

  return (
    <div className="relative flex min-h-screen flex-col overflow-hidden">
      <div
        className="bg-grid bg-grid-mask pointer-events-none absolute inset-0 opacity-60"
        aria-hidden
      />

      <div className="container-page relative flex flex-1 flex-col">
        <div className="py-6">
          <Logo />
        </div>

        <div className="flex flex-1 items-center justify-center pb-24">
          <div className="panel w-full max-w-2xl px-6 py-9 sm:px-10">
            <div className="text-center">
              <span className="mx-auto grid h-14 w-14 place-items-center rounded-2xl border border-amber-400/25 bg-amber-400/[0.08] text-amber-300 shadow-[0_0_30px_rgba(251,191,36,0.12)]">
                <Wrench className="h-7 w-7" aria-hidden />
              </span>

              <p className="mt-5 font-pixel text-[10px] uppercase tracking-[0.28em] text-amber-300/90">
                Технические работы
              </p>
              <h1 className="mt-3 text-2xl font-semibold text-white sm:text-3xl">{title}</h1>
            </div>

            <div
              className="news-prose mx-auto mt-5 max-w-xl text-left text-sm"
              // Текст приходит из админки и проходит ту же очистку, что новости.
              dangerouslySetInnerHTML={{ __html: maintenanceBodyHtml(maintenance) }}
            />

            {until && (
              <div className="mt-6 text-center">
                <p className="inline-flex items-center gap-2 rounded-full border border-white/[0.08] bg-white/[0.03] px-3.5 py-1.5 text-[11px] font-medium text-slate-300">
                  <Clock3 className="h-3.5 w-3.5 text-slate-500" aria-hidden />
                  Планируем открыть: {until}
                </p>
              </div>
            )}

            <div className="mt-7 flex flex-col items-center justify-center gap-2.5 border-t border-white/[0.06] pt-6 sm:flex-row">
              <Link to="/admin/login" className="btn btn-secondary px-4 py-2 text-xs">
                <LockKeyhole className="h-3.5 w-3.5" aria-hidden />
                Вход для администрации
              </Link>
              <span className="text-[10px] leading-relaxed text-slate-600">
                Администраторы с действующим доступом видят сайт как обычно.
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
