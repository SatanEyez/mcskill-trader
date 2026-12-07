import { useCallback, useEffect, useState } from 'react';
import { BookOpen, Check, Loader2, Pencil, Plus, Trash2, X } from 'lucide-react';
import clsx from 'clsx';
import {
  ApiError,
  createRule,
  deleteRule,
  fetchAllRules,
  updateRule,
} from '../lib/api';
import type { TradeRule, TradeRuleInput } from '../types';

interface RuleFormState {
  number: string;
  title: string;
  summary: string;
  details: string;
  sortOrder: string;
  isEnabled: boolean;
}

const EMPTY_FORM: RuleFormState = {
  number: '',
  title: '',
  summary: '',
  details: '',
  sortOrder: '0',
  isEnabled: true,
};

function toForm(rule: TradeRule): RuleFormState {
  return {
    number: rule.number,
    title: rule.title,
    summary: rule.summary ?? '',
    details: rule.details ?? '',
    sortOrder: String(rule.sort_order),
    isEnabled: rule.is_enabled,
  };
}

/** Раздел «Правила»: тексты правил экономики, их включение и порядок. */
export function AdminRulesPage() {
  const [rules, setRules] = useState<TradeRule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [editing, setEditing] = useState<TradeRule | null>(null);
  const [form, setForm] = useState<RuleFormState>(EMPTY_FORM);
  const [formOpen, setFormOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setRules(await fetchAllRules());
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof ApiError ? loadError.message : 'Не удалось загрузить правила');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openCreate = () => {
    setEditing(null);
    setForm(EMPTY_FORM);
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (rule: TradeRule) => {
    setEditing(rule);
    setForm(toForm(rule));
    setFormError(null);
    setFormOpen(true);
  };

  const save = async () => {
    const payload: TradeRuleInput = {
      number: form.number.trim(),
      title: form.title.trim(),
      summary: form.summary.trim() || null,
      details: form.details.trim() || null,
      is_enabled: form.isEnabled,
      sort_order: Number(form.sortOrder) || 0,
    };

    setSaving(true);
    setFormError(null);

    try {
      if (editing) {
        await updateRule(editing.id, payload);
      } else {
        await createRule(payload);
      }

      setFormOpen(false);
      setEditing(null);
      await load();
    } catch (saveError) {
      setFormError(saveError instanceof ApiError ? saveError.message : 'Не удалось сохранить правило');
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (rule: TradeRule) => {
    setBusyId(rule.id);
    try {
      await updateRule(rule.id, { is_enabled: !rule.is_enabled });
      setRules((current) =>
        current.map((item) =>
          item.id === rule.id ? { ...item, is_enabled: !item.is_enabled } : item,
        ),
      );
    } catch (toggleError) {
      setError(toggleError instanceof ApiError ? toggleError.message : 'Не удалось переключить правило');
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (rule: TradeRule) => {
    if (!window.confirm(`Удалить правило ${rule.number} «${rule.title}»?`)) return;

    setBusyId(rule.id);
    try {
      await deleteRule(rule.id);
      setRules((current) => current.filter((item) => item.id !== rule.id));
    } catch (removeError) {
      setError(removeError instanceof ApiError ? removeError.message : 'Не удалось удалить правило');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold text-white">
            <BookOpen className="h-4 w-4 text-accent" aria-hidden />
            Правила экономики
          </h1>
          <p className="mt-1 text-xs leading-relaxed text-slate-500">
            Эти тексты видит трейд-калькулятор. Выключенное правило не показывается и не проверяется.
          </p>
        </div>

        <button type="button" onClick={openCreate} className="btn btn-primary px-3.5 py-2 text-xs">
          <Plus className="mr-1.5 h-3.5 w-3.5" aria-hidden />
          Добавить правило
        </button>
      </div>

      {error && (
        <p className="rounded-xl border border-rose-500/25 bg-rose-500/[0.06] px-3.5 py-2.5 text-[11px] text-rose-200">
          {error}
        </p>
      )}

      {formOpen && (
        <section className="panel space-y-3 p-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">
              {editing ? `Правка правила ${editing.number}` : 'Новое правило'}
            </h2>
            <button
              type="button"
              onClick={() => setFormOpen(false)}
              className="grid h-7 w-7 place-items-center rounded-lg border border-white/[0.06] bg-white/[0.03] text-slate-500 hover:text-white"
              aria-label="Закрыть"
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </div>

          <div className="grid gap-3 sm:grid-cols-[120px_1fr_110px]">
            <div>
              <label htmlFor="rule-number" className="field-label">
                Номер
              </label>
              <input
                id="rule-number"
                value={form.number}
                onChange={(event) => setForm({ ...form, number: event.target.value })}
                placeholder="9.12"
                className="field"
              />
            </div>

            <div>
              <label htmlFor="rule-title" className="field-label">
                Заголовок
              </label>
              <input
                id="rule-title"
                value={form.title}
                onChange={(event) => setForm({ ...form, title: event.target.value })}
                placeholder="Коротко о сути"
                className="field"
              />
            </div>

            <div>
              <label htmlFor="rule-order" className="field-label">
                Порядок
              </label>
              <input
                id="rule-order"
                value={form.sortOrder}
                onChange={(event) => setForm({ ...form, sortOrder: event.target.value })}
                inputMode="numeric"
                className="field"
              />
            </div>
          </div>

          <div>
            <label htmlFor="rule-summary" className="field-label">
              Суть правила
            </label>
            <textarea
              id="rule-summary"
              value={form.summary}
              onChange={(event) => setForm({ ...form, summary: event.target.value })}
              rows={3}
              className="field resize-y"
              placeholder="Одно-два предложения, которые увидит игрок"
            />
          </div>

          <div>
            <label htmlFor="rule-details" className="field-label">
              Подробности (каждый пункт с новой строки)
            </label>
            <textarea
              id="rule-details"
              value={form.details}
              onChange={(event) => setForm({ ...form, details: event.target.value })}
              rows={6}
              className="field resize-y"
              placeholder="Лёгкодобываемое: …&#10;Труднодоступное: …&#10;Исключения: …"
            />
          </div>

          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={form.isEnabled}
              onChange={(event) => setForm({ ...form, isEnabled: event.target.checked })}
              className="h-4 w-4 rounded border-white/20 bg-white/[0.04]"
            />
            Правило включено
          </label>

          {formError && <p className="text-[11px] text-rose-300">{formError}</p>}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void save()}
              disabled={saving}
              className="btn btn-primary px-3.5 py-2 text-xs disabled:opacity-60"
            >
              {saving ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden />
              ) : (
                <Check className="mr-1.5 h-3.5 w-3.5" aria-hidden />
              )}
              Сохранить
            </button>
            <button
              type="button"
              onClick={() => setFormOpen(false)}
              className="btn btn-secondary px-3.5 py-2 text-xs"
            >
              Отмена
            </button>
          </div>
        </section>
      )}

      {loading ? (
        <p className="flex items-center gap-2 text-xs text-slate-500">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
          Загружаем правила…
        </p>
      ) : rules.length === 0 ? (
        <p className="panel px-4 py-6 text-center text-xs text-slate-500">
          Правил пока нет — добавьте первое.
        </p>
      ) : (
        <ul className="space-y-2">
          {rules.map((rule) => (
            <li
              key={rule.id}
              className={clsx(
                'panel p-4 transition',
                !rule.is_enabled && 'opacity-60',
              )}
            >
              <div className="flex flex-wrap items-start gap-3">
                <span className="rounded-full border border-accent/25 bg-accent/[0.08] px-2 py-0.5 text-[10px] font-semibold text-accent">
                  п. {rule.number}
                </span>

                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-white">{rule.title}</p>
                  {rule.summary && (
                    <p className="mt-1 break-words text-[11px] leading-relaxed text-slate-400">
                      {rule.summary}
                    </p>
                  )}
                  {rule.details && (
                    <p className="mt-1 whitespace-pre-line break-words text-[11px] leading-relaxed text-slate-500">
                      {rule.details}
                    </p>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void toggle(rule)}
                    disabled={busyId === rule.id}
                    className={clsx(
                      'rounded-lg border px-2.5 py-1.5 text-[10px] font-semibold transition disabled:opacity-50',
                      rule.is_enabled
                        ? 'border-emerald-400/30 bg-emerald-400/10 text-emerald-200 hover:border-emerald-400/50'
                        : 'border-white/[0.08] bg-white/[0.03] text-slate-400 hover:text-white',
                    )}
                  >
                    {rule.is_enabled ? 'Включено' : 'Выключено'}
                  </button>

                  <button
                    type="button"
                    onClick={() => openEdit(rule)}
                    className="grid h-8 w-8 place-items-center rounded-lg border border-white/[0.08] bg-white/[0.03] text-slate-400 transition hover:text-white"
                    aria-label={`Изменить правило ${rule.number}`}
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden />
                  </button>

                  <button
                    type="button"
                    onClick={() => void remove(rule)}
                    disabled={busyId === rule.id}
                    className="grid h-8 w-8 place-items-center rounded-lg border border-white/[0.08] bg-white/[0.03] text-slate-400 transition hover:border-rose-500/30 hover:text-rose-300 disabled:opacity-50"
                    aria-label={`Удалить правило ${rule.number}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden />
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
