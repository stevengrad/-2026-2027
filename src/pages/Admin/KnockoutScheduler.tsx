import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CalendarClock, CheckCircle2 } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import {
  DEFAULT_SCHEDULE,
  nextSunday,
  scheduleKnockoutRounds,
  slotsPerDay,
  validateSchedule,
  loadScheduleRules,
  loadScheduleRandomize,
  type Assigned,
  type KnockoutMatchInput,
  type KnockoutScheduleStage,
  type ScheduleOptions,
} from '../../lib/schedule';
import { dayLabel, num, timeLabel } from '../../lib/format';
import { STAGE_LABEL } from '../../lib/types';

export interface KnockoutSchedState {
  opts: ScheduleOptions;
  auto: boolean;
  targetStage: 'all' | KnockoutScheduleStage;
}

export const initialKnockoutSched = (): KnockoutSchedState => ({
  opts: { startDate: nextSunday(), ...DEFAULT_SCHEDULE },
  auto: true,
  targetStage: 'all',
});

export interface KnockoutPlanItem extends Assigned {
  stage: KnockoutScheduleStage;
  bracketOrder: number | null;
  home: string;
  away: string;
}

type Side = { saint?: { name_ar: string } | { name_ar: string }[] | null } | null;
const sideName = (t: Side, fallback: string) => {
  const s = Array.isArray(t?.saint) ? t?.saint[0] : t?.saint;
  return s?.name_ar ?? fallback;
};

const STAGE_OPTIONS: Array<{ value: 'all' | KnockoutScheduleStage; label: string }> = [
  { value: 'all', label: 'كل الأدوار الإقصائية (دور تلو الآخر)' },
  { value: 'round_of_64', label: STAGE_LABEL.round_of_64 },
  { value: 'round_of_32', label: STAGE_LABEL.round_of_32 },
  { value: 'round_of_16', label: STAGE_LABEL.round_of_16 },
  { value: 'quarter_final', label: STAGE_LABEL.quarter_final },
  { value: 'semi_final', label: STAGE_LABEL.semi_final },
  { value: 'third_place', label: STAGE_LABEL.third_place },
  { value: 'final', label: STAGE_LABEL.final },
];

export async function buildKnockoutPlan(
  opts: ScheduleOptions,
  onlyUnscheduled: boolean,
  targetStage: 'all' | KnockoutScheduleStage = 'all',
): Promise<KnockoutPlanItem[]> {
  const bad = validateSchedule(opts);
  if (bad) throw new Error(bad);

  const { data: rows, error } = await supabase!
    .from('matches')
    .select(`
      id, stage, bracket_order, status, scheduled_at, home_team_id, away_team_id, winner_team_id,
      home:teams!matches_home_team_id_fkey(saint:saints(name_ar)),
      away:teams!matches_away_team_id_fkey(saint:saints(name_ar))
    `)
    .neq('stage', 'group')
    .order('bracket_order', { ascending: true, nullsFirst: false })
    .order('created_at');

  if (error) throw error;

  const list = rows ?? [];
  const meta = new Map(
    list.map((m) => [
      m.id as string,
      {
        bracketOrder: (m.bracket_order as number | null) ?? null,
        home: m.home_team_id ? sideName(m.home as unknown as Side, 'فريق') : 'يُحدَّد لاحقاً',
        away: m.away_team_id ? sideName(m.away as unknown as Side, 'فريق') : 'يُحدَّد لاحقاً',
      },
    ]),
  );

  const inputs: KnockoutMatchInput[] = list.map((m) => ({
    id: m.id as string,
    stage: m.stage as KnockoutScheduleStage,
    bracketOrder: (m.bracket_order as number | null) ?? null,
    homeTeamId: (m.home_team_id as string | null) ?? null,
    awayTeamId: (m.away_team_id as string | null) ?? null,
    winnerTeamId: (m.winner_team_id as string | null) ?? null,
    scheduledAt: (m.scheduled_at as string | null) ?? null,
    status: m.status as string,
  }));

  return scheduleKnockoutRounds(inputs, opts, {
    onlyUnscheduled,
    targetStage,
    rules: loadScheduleRules(),
    randomize: loadScheduleRandomize(),
  }).map((item) => ({
    ...item,
    ...meta.get(item.id)!,
  }));
}

export async function applyKnockoutPlan(items: KnockoutPlanItem[]): Promise<number> {
  if (!items.length) return 0;
  const { data, error } = await supabase!.rpc('apply_knockout_schedule', {
    p_items: items.map((i) => ({ id: i.id, at: i.iso })),
  });
  if (!error) return Number(data ?? 0);

  // Graceful fallback if migration 0021 has not been pushed yet (admin RLS allows direct updates on matches).
  const missingRpc =
    error.code === 'PGRST202' ||
    (typeof error.message === 'string' && error.message.includes('apply_knockout_schedule'));
  if (!missingRpc) throw error;

  let updated = 0;
  for (const item of items) {
    const { error: upErr } = await supabase!
      .from('matches')
      .update({ scheduled_at: item.iso })
      .eq('id', item.id)
      .neq('stage', 'group')
      .in('status', ['scheduled', 'postponed']);
    if (upErr) throw upErr;
    updated++;
  }
  return updated;
}

export const knockoutRangeLabel = (items: KnockoutPlanItem[]) =>
  items.length ? `من ${dayLabel(items[0].iso)} إلى ${dayLabel(items[items.length - 1].iso)}` : '';

export function KnockoutSchedulePanel({
  state,
  onChange,
  hasMatches,
}: {
  state: KnockoutSchedState;
  onChange: (s: KnockoutSchedState) => void;
  hasMatches: boolean;
}) {
  const qc = useQueryClient();
  const { opts, auto, targetStage } = state;
  const set = (patch: Partial<ScheduleOptions>) => {
    onChange({ ...state, opts: { ...opts, ...patch } });
    setPlan(null);
  };
  const [plan, setPlan] = useState<KnockoutPlanItem[] | null>(null);
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const invalid = validateSchedule(opts);
  const perDay = invalid ? 0 : slotsPerDay(opts);

  const preview = async () => {
    setError(null);
    setDone(null);
    setBusy(true);
    try {
      const p = await buildKnockoutPlan(opts, !overwrite, targetStage);
      if (!p.length) {
        setError(
          overwrite
            ? 'لا توجد مباريات إقصائية قابلة للجدولة (يتم تخطي مباريات التأهل المباشر BYE والمباريات المنتهية).'
            : 'كل المباريات الإقصائية المحددة لها مواعيد بالفعل. فعّل «إعادة جدولة المباريات التي لها موعد بالفعل» لتغييرها.',
        );
      }
      setPlan(p);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذّرت معاينة جدولة الإقصائيات.');
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (!plan?.length) return;
    setError(null);
    setBusy(true);
    try {
      const n = await applyKnockoutPlan(plan);
      setDone(`تمت جدولة ${num(n)} مباراة إقصائية ${knockoutRangeLabel(plan)}.`);
      setPlan(null);
      await qc.invalidateQueries();
    } catch (e: unknown) {
      const msg =
        e && typeof e === 'object' && 'message' in e && typeof (e as { message: unknown }).message === 'string'
          ? (e as { message: string }).message
          : e instanceof Error
            ? e.message
            : 'تعذّر تطبيق الجدولة.';
      setError(msg);
    } finally {
      setBusy(false);
    }
  };

  const days = plan ? [...new Set(plan.map((p) => p.date))] : [];
  const input = 'field !min-h-10 text-xs';

  return (
    <section className="panel p-5 sm:p-6" aria-labelledby="ko-sched-title">
      <h2 id="ko-sched-title" className="mb-1 flex items-center gap-2 font-heading text-lg font-bold text-gold">
        <CalendarClock className="h-5 w-5" aria-hidden="true" />
        الجدولة التلقائية لمباريات الأدوار الإقصائية (أيام الأحد)
      </h2>
      <p className="mb-4 text-xs leading-6 text-ivory/70">
        يُجدول النظام مباريات الإقصائيات تلقائياً دوراً تلو الآخر (تُخصَّص أيام أحد متتالية لكل دور، مع وضع مباراة المركز الثالث قبل النهائي وتخطي مباريات التأهل المباشر BYE). الأوقات بتوقيت القاهرة.
      </p>

      {loadScheduleRules().length > 0 && (
        <div className="mb-4 rounded-xl border border-gold/30 bg-gold/10 p-3 text-xs text-gold">
          <span>يتم تطبيق <b>{num(loadScheduleRules().length)}</b> من قواعد مواعيد الفرق المحددة في شاشة الإعدادات على المباريات المعروف أطرافها.</span>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <label className="text-xs font-semibold">
          أول يوم للمباريات
          <input
            type="date"
            className={`${input} mt-1`}
            value={opts.startDate}
            onChange={(e) => set({ startDate: e.target.value })}
          />
        </label>
        <label className="text-xs font-semibold">
          أيام اللعب
          <select
            className={`${input} mt-1`}
            value={opts.days}
            onChange={(e) => set({ days: e.target.value as ScheduleOptions['days'] })}
          >
            <option value="sundays">أيام الأحد فقط</option>
            <option value="daily">كل يوم</option>
          </select>
        </label>
        <label className="text-xs font-semibold">
          الأدوار المستهدفة
          <select
            className={`${input} mt-1`}
            value={targetStage}
            onChange={(e) => {
              onChange({ ...state, targetStage: e.target.value as KnockoutSchedState['targetStage'] });
              setPlan(null);
            }}
          >
            {STAGE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        </label>
        <label className="text-xs font-semibold">
          بداية أول مباراة
          <input
            type="time"
            className={`${input} mt-1`}
            value={opts.dayStart}
            onChange={(e) => set({ dayStart: e.target.value })}
          />
        </label>
        <label className="text-xs font-semibold">
          أقصى وقت لانتهاء آخر مباراة
          <input
            type="time"
            className={`${input} mt-1`}
            value={opts.dayEnd}
            onChange={(e) => set({ dayEnd: e.target.value })}
          />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs font-semibold">
            مدة المباراة (د)
            <input
              type="number"
              min={1}
              max={120}
              className={`${input} mt-1`}
              value={opts.matchMinutes}
              onChange={(e) => set({ matchMinutes: Number(e.target.value) })}
            />
          </label>
          <label className="text-xs font-semibold">
            فاصل (د)
            <input
              type="number"
              min={0}
              max={60}
              className={`${input} mt-1`}
              value={opts.gapMinutes}
              onChange={(e) => set({ gapMinutes: Number(e.target.value) })}
            />
          </label>
        </div>
      </div>

      <p className="mt-3 text-xs text-ivory/70">
        {invalid ? (
          <span className="text-danger">{invalid}</span>
        ) : (
          <>يتسع اليوم الواحد لـ <b className="text-gold">{num(perDay)}</b> مباراة.</>
        )}
      </p>

      <label className="mt-3 flex items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={auto}
          onChange={(e) => onChange({ ...state, auto: e.target.checked })}
          className="h-4 w-4 rounded border-ivory/30 bg-midnight text-gold focus:ring-gold"
        />
        جدولة مباريات الإقصائيات تلقائياً على أيام الأحد عند إنشاء الشجرة
      </label>

      {hasMatches && (
        <div className="mt-5 border-t border-ivory/10 pt-4">
          <label className="mb-3 flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={overwrite}
              onChange={(e) => {
                setOverwrite(e.target.checked);
                setPlan(null);
              }}
              className="h-4 w-4 rounded border-ivory/30 bg-midnight text-gold focus:ring-gold"
            />
            إعادة جدولة المباريات التي لها موعد بالفعل
          </label>
          <div className="flex flex-wrap gap-3">
            <button onClick={preview} className="btn-ghost !min-h-10 text-xs" disabled={busy || !!invalid}>
              {busy && !plan ? 'جارٍ الحساب…' : 'معاينة جدولة الإقصائيات'}
            </button>
            {!!plan?.length && (
              <button onClick={apply} className="btn-gold !min-h-10 text-xs" disabled={busy}>
                {busy ? 'جارٍ التطبيق…' : `تطبيق الجدولة (${num(plan.length)} مباراة)`}
              </button>
            )}
          </div>
        </div>
      )}

      {error && (
        <div role="alert" className="mt-4 flex items-center gap-2 rounded-xl border border-danger/50 bg-danger/10 p-3 text-xs text-danger">
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
          {error}
        </div>
      )}
      {done && (
        <div role="status" className="mt-4 flex items-center gap-2 rounded-xl border border-gold/50 bg-gold/10 p-3 text-xs text-gold">
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          {done}
        </div>
      )}

      {!!plan?.length && (
        <div className="mt-5 space-y-4">
          {days.map((d) => (
            <div key={d}>
              <h3 className="mb-2 font-heading text-sm text-gold">
                {dayLabel(plan.find((p) => p.date === d)!.iso)}
              </h3>
              <ul className="divide-y divide-ivory/10 rounded-xl border border-ivory/10">
                {plan
                  .filter((p) => p.date === d)
                  .map((p) => (
                    <li key={p.id} className="flex flex-wrap items-center gap-3 px-3 py-2 text-xs">
                      <span className="num w-20 shrink-0 font-bold text-gold">{timeLabel(p.iso)}</span>
                      <span className="rounded bg-ivory/10 px-2 py-0.5 text-[11px] text-gold">
                        {STAGE_LABEL[p.stage]}
                        {p.bracketOrder != null ? ` #${num(p.bracketOrder)}` : ''}
                      </span>
                      <span className="font-heading">{p.home}</span>
                      <span className="text-ivory/50">ضد</span>
                      <span className="font-heading">{p.away}</span>
                    </li>
                  ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
