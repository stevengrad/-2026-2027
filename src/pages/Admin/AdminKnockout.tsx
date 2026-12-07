import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Ban, CheckCircle2, RefreshCw, RotateCcw, Trophy, Trash2 } from 'lucide-react';
import { callFunction, supabase } from '../../lib/supabase';
import { Empty, Skeleton } from '../../components/ui/States';
import { SaintAvatar } from '../../components/ui/SaintAvatar';
import { STAGE_LABEL, type Stage } from '../../lib/types';
import { num } from '../../lib/format';
import { isByeMatch } from '../../lib/tournament';
import {
  KnockoutSchedulePanel,
  applyKnockoutPlan,
  buildKnockoutPlan,
  initialKnockoutSched,
  knockoutRangeLabel,
  type KnockoutSchedState,
} from './KnockoutScheduler';

type TargetSize = 2 | 4 | 8 | 16 | 32 | 64;
const TARGETS: Array<{ value: TargetSize; label: string }> = [
  { value: 64, label: 'دور الـ٦٤ — ٦٤ فريقاً' }, { value: 32, label: 'دور الـ٣٢ — ٣٢ فريقاً' },
  { value: 16, label: 'دور الـ١٦ — ١٦ فريقاً' }, { value: 8, label: 'ربع النهائي — ٨ فرق' },
  { value: 4, label: 'نصف النهائي — ٤ فرق' }, { value: 2, label: 'النهائي — فريقان' },
];

interface PreviewTeam {
  id: string; saintName: string; portraitPath: string | null; seed: number; qualification: string;
  pts: number; gd: number; gf: number; yellowCards: number; redCards: number; played: number;
  normalizedPts: number; pointsPct: number; gdPerMatch: number; gfPerMatch: number; groupPosition: number;
}
interface TieTeam { id: string; saintName: string; pts: number; gd: number; gf: number; yellowCards: number; redCards: number; played: number }
interface PenaltyTie { key: string; label: string; teams: TieTeam[]; resolved: boolean }
interface PreviewMatch {
  matchNumber: number; stage: Stage; seedA: number; seedB: number;
  homeTeam: PreviewTeam | null; awayTeam: PreviewTeam | null; isBye?: boolean;
}
interface KnockoutPreviewResponse {
  targetSize: TargetSize; groupCount: number; eligibleCount: number; withdrawnCount: number;
  qualifiedCount: number; bracketSize: number; byes: number; byeSeeds: number[];
  stages: Stage[]; firstRoundStage: Stage; firstRoundMatches: PreviewMatch[]; qualifiedTeams: PreviewTeam[];
  tiebreaks: PenaltyTie[]; canExecute: boolean; includeThirdPlace: boolean;
}
interface PenaltyTiebreak { key: string; rankings: Array<{ teamId: string; rank: number }> }
interface ExistingMatch {
  id: string; stage: Stage; status: string; bracket_order: number | null;
  home_score: number | null; away_score: number | null; winner_team_id: string | null;
  home_team_id: string | null; away_team_id: string | null;
  home_team: { saint: { name_ar: string; portrait_path: string | null } | null } | null;
  away_team: { saint: { name_ar: string; portrait_path: string | null } | null } | null;
}
interface KnockoutTeamStatus {
  id: string;
  team_number: number;
  is_withdrawn: boolean;
  saint: { name_ar: string; portrait_path: string | null } | null;
}

function orderedRanks(tie: PenaltyTie, saved: PenaltyTiebreak[]) {
  const current = saved.find((item) => item.key === tie.key);
  return tie.teams.map((team, index) => ({ teamId: team.id, rank: current?.rankings.find((rank) => rank.teamId === team.id)?.rank ?? index + 1 }));
}

export default function AdminKnockout() {
  const [targetSize, setTargetSize] = useState<TargetSize>(8);
  const [includeThirdPlace, setIncludeThirdPlace] = useState(true);
  const [clearExisting, setClearExisting] = useState(false);
  const [penaltyTiebreaks, setPenaltyTiebreaks] = useState<PenaltyTiebreak[]>([]);
  const [preview, setPreview] = useState<KnockoutPreviewResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [showResetConfirmation, setShowResetConfirmation] = useState(false);
  const [sched, setSched] = useState<KnockoutSchedState>(initialKnockoutSched);
  const queryClient = useQueryClient();

  const { data: existing, isLoading: existingLoading, refetch } = useQuery({
    queryKey: ['admin_existing_knockout'],
    refetchInterval: 5_000,
    refetchOnReconnect: true,
    queryFn: async () => {
      if (!supabase) return [];
      const { data, error: requestError } = await supabase.from('matches').select(`
        id, stage, status, home_score, away_score, winner_team_id, bracket_order, home_team_id, away_team_id,
        home_team:teams!matches_home_team_id_fkey(saint:saints(name_ar, portrait_path)),
        away_team:teams!matches_away_team_id_fkey(saint:saints(name_ar, portrait_path))
      `).neq('stage', 'group').order('stage').order('bracket_order', { ascending: true, nullsFirst: false });
      if (requestError) throw requestError;
      return (data as unknown as ExistingMatch[]) ?? [];
    },
  });
  const { data: standings } = useQuery({
    queryKey: ['admin_group_standings_preview'],
    queryFn: async () => {
      if (!supabase) return [];
      const { data, error: requestError } = await supabase.from('public_group_standings').select('group_id');
      if (requestError) throw requestError;
      return data ?? [];
    },
  });
  const { data: approvedTeams, refetch: refetchTeams } = useQuery({
    queryKey: ['admin_knockout_teams'],
    queryFn: async () => {
      if (!supabase) return [];
      const { data, error: requestError } = await supabase
        .from('teams')
        .select('id, team_number, is_withdrawn, saint:saints(name_ar, portrait_path)')
        .eq('status', 'approved')
        .order('team_number');
      if (requestError) throw requestError;
      return (data as unknown as KnockoutTeamStatus[]) ?? [];
    },
  });

  const payload = (action: 'preview' | 'execute') => ({ action, targetSize, includeThirdPlace, clearExisting, penaltyTiebreaks });
  const displayError = (err: unknown) => {
    const message = err instanceof Error ? err.message : '';
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : '';
    if (code === 'groups_not_finished' || message.includes('groups_not_finished')) return 'لا يمكن إنشاء الأدوار الإقصائية قبل انتهاء جميع مباريات دور المجموعات وتسجيل نتائجها.';
    if (code === 'target_size_exceeds_teams' || message.includes('target_size_exceeds_teams')) return 'الحجم الذي اخترته أكبر من عدد فرق المجموعات المتاحة.';
    if (code === 'target_size_too_large' || message.includes('target_size_too_large')) return message || 'عدد الفرق المتاحة أقل من نصف حجم الدور المختار؛ اختر دوراً أصغر.';
    if (code === 'not_enough_qualifiers' || message.includes('not_enough_qualifiers')) return 'لا يوجد عدد كافٍ من الفرق غير المنسحبة لإنشاء الأدوار الإقصائية.';
    if (code === 'penalty_tiebreak_required' || message.includes('penalty_tiebreak_required')) return 'هناك تعادل مؤثر. حدّد ترتيب ركلات الترجيح أدناه ثم اضغط «معاينة المتأهلين والشجرة».';
    if (code === 'knockout_locked_results_exist' || message.includes('knockout_locked_results_exist')) return 'توجد مباريات إقصائية منتهية. فعّل خيار حذف الشجرة الحالية فقط إذا كنت متأكداً.';
    return message || 'تعذّر إكمال هذا الإجراء.';
  };
  const showPreview = async () => {
    setError(null); setSuccess(null); setBusy(true);
    try { setPreview(await callFunction<KnockoutPreviewResponse>('generate-knockout', payload('preview'))); }
    catch (err) { setError(displayError(err)); }
    finally { setBusy(false); }
  };
  const createBracket = async () => {
    setError(null); setSuccess(null); setBusy(true);
    try {
      const result = await callFunction<{ ok: boolean; matchesCreated: number }>('generate-knockout', payload('execute'));
      if (result.ok) {
        let schedNote = '';
        if (sched.auto) {
          try {
            const plan = await buildKnockoutPlan(sched.opts, false, sched.targetStage);
            if (plan.length) {
              const scheduledCount = await applyKnockoutPlan(plan);
              schedNote = ` وتمت جدولة ${num(scheduledCount)} مباراة ${knockoutRangeLabel(plan)}.`;
            }
          } catch (se: unknown) {
            const msg =
              se && typeof se === 'object' && 'message' in se && typeof (se as { message: unknown }).message === 'string'
                ? (se as { message: string }).message
                : se instanceof Error
                  ? se.message
                  : 'خطأ غير معروف';
            setError(`تم إنشاء الشجرة لكن تعذّرت الجدولة التلقائية: ${msg}. يمكنك إعادة المحاولة من قسم «الجدولة التلقائية» أدناه.`);
          }
        }
        setSuccess(`تم إنشاء شجرة الإقصائيات (${num(result.matchesCreated)} مباراة)${schedNote}`);
        setPreview(null);
        await refetch();
        await queryClient.invalidateQueries({ queryKey: ['public_matches'] });
      }
    } catch (err) { setError(displayError(err)); }
    finally { setBusy(false); }
  };
  const toggleTeamWithdrawn = async (team: KnockoutTeamStatus) => {
    if (!supabase) return;
    setError(null); setSuccess(null); setBusy(true);
    const nextWithdrawn = !team.is_withdrawn;
    try {
      const { error: rpcError } = await supabase.rpc('set_team_withdrawn', {
        p_team: team.id,
        p_withdrawn: nextWithdrawn,
      });
      if (rpcError) throw rpcError;
      setPreview(null);
      setPenaltyTiebreaks([]);
      const saint = Array.isArray(team.saint) ? team.saint[0] : team.saint;
      const name = saint?.name_ar ?? `#${num(team.team_number)}`;
      setSuccess(
        nextWithdrawn
          ? `تم استبعاد فريق "${name}" كفريق منسحب من التأهل.`
          : `تمت إعادة فريق "${name}" إلى قائمة الفرق المؤهلة للتأهل.`,
      );
      await Promise.all([
        refetchTeams(),
        queryClient.invalidateQueries({ queryKey: ['admin_teams'] }),
        queryClient.invalidateQueries({ queryKey: ['public_teams'] }),
        queryClient.invalidateQueries({ queryKey: ['public_standings'] }),
      ]);
    } catch (err) {
      setError(displayError(err));
    } finally {
      setBusy(false);
    }
  };
  const updatePenaltyRank = (tie: PenaltyTie, teamId: string, rank: number) => {
    setPenaltyTiebreaks((current) => {
      const rankings = orderedRanks(tie, current).map((item) => item.teamId === teamId ? { ...item, rank } : item);
      return [...current.filter((item) => item.key !== tie.key), { key: tie.key, rankings }];
    });
  };
  const tieIsOrdered = (tie: PenaltyTie) => {
    const ranks = orderedRanks(tie, penaltyTiebreaks).map((item) => item.rank);
    return new Set(ranks).size === tie.teams.length && ranks.every((rank) => rank >= 1 && rank <= tie.teams.length);
  };
  const resetCompetitionData = async () => {
    if (!supabase) { setError('الموقع غير مُهيّأ.'); return; }
    setBusy(true); setError(null); setSuccess(null);
    try {
      const { data, error: resetError } = await supabase.rpc('reset_tournament_competition_data');
      if (resetError) throw resetError;
      setShowResetConfirmation(false);
      setPreview(null); setPenaltyTiebreaks([]); setClearExisting(false);
      await queryClient.invalidateQueries();
      await refetch();
      const deletedMatches = Number((data as { matchesDeleted?: number } | null)?.matchesDeleted ?? 0);
      setSuccess(`تم مسح بيانات المسابقة بنجاح. حُذفت ${num(deletedMatches)} مباراة، مع نتائجها وأهدافها ومباريات الشجرة والمجموعات. تم الاحتفاظ بالفرق واللاعبين والتسجيلات.`);
    } catch (err) {
      const message = err && typeof err === 'object' && 'message' in err ? String(err.message) : '';
      setError(message.includes('forbidden') ? 'غير مصرّح لك بهذا الإجراء.' : message || 'تعذّر مسح بيانات المسابقة.');
    } finally { setBusy(false); }
  };
  const hasExisting = (existing ?? []).length > 0;
  const hasCompleted = (existing ?? []).some((match) => match.status === 'completed');
  const withdrawnTeams = (approvedTeams ?? []).filter((team) => team.is_withdrawn);
  const activeTeamsCount = (approvedTeams ?? []).length - withdrawnTeams.length;

  return <div className="space-y-6">
    <div className="flex flex-wrap items-center justify-between gap-4 border-b border-ivory/10 pb-4">
      <div><h1 className="font-heading text-2xl font-bold sm:text-3xl">الأدوار الإقصائية</h1>
        <p className="mt-1 text-sm text-ivory/70">اختر حجم الشجرة بعد انتهاء المجموعات، واستبعد أي فريق منسحب، ثم راجع التصنيف والمواجهات والتأهل المباشر (BYE) قبل الإنشاء.</p></div>
      <button onClick={() => { refetch(); refetchTeams(); }} className="btn-ghost !min-h-9 !px-3 text-xs" disabled={busy || existingLoading}><RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />تحديث</button>
    </div>
    {error && <div role="alert" className="flex items-center gap-2 rounded-xl border border-danger/50 bg-danger/10 p-4 text-sm text-danger"><AlertTriangle className="h-5 w-5 shrink-0" /><span>{error}</span></div>}
    {success && <div role="status" className="flex items-center gap-2 rounded-xl border border-gold/50 bg-gold/10 p-4 text-sm text-gold"><CheckCircle2 className="h-5 w-5 shrink-0" /><span>{success}</span></div>}

    {(approvedTeams ?? []).length > 0 && (
      <details className="panel p-4 sm:p-5" open={withdrawnTeams.length > 0}>
        <summary className="flex cursor-pointer select-none flex-wrap items-center justify-between gap-2 text-sm font-bold text-gold">
          <span>حالة الفرق واستبعاد المنسحبين ({num(activeTeamsCount)} متاح · {num(withdrawnTeams.length)} منسحب)</span>
          <span className="text-xs font-normal text-ivory/65">الفريق المنسحب يُستبعد من التأهل حتى لو احتل مركزاً مؤهلاً</span>
        </summary>
        <div className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {(approvedTeams ?? []).map((team) => {
            const saint = Array.isArray(team.saint) ? team.saint[0] : team.saint;
            const saintName = saint?.name_ar ?? `فريق #${num(team.team_number)}`;
            return (
              <div
                key={team.id}
                className={`flex items-center justify-between gap-2 rounded-xl border p-2.5 text-xs ${
                  team.is_withdrawn ? 'border-danger/45 bg-danger/10' : 'border-ivory/10 bg-emerald/25'
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <SaintAvatar name={saintName} path={saint?.portrait_path} className="h-8 w-8 shrink-0" shape="circle" fit="cover" />
                  <div className="min-w-0">
                    <p className="truncate font-heading font-semibold text-ivory">{saintName}</p>
                    <p className={`text-[11px] ${team.is_withdrawn ? 'text-danger' : 'text-ivory/60'}`}>
                      {team.is_withdrawn ? 'منسحب — مستبعد من التأهل' : 'مشارك'}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => toggleTeamWithdrawn(team)}
                  className={`btn-ghost !min-h-8 !px-2.5 text-[11px] shrink-0 ${
                    team.is_withdrawn ? 'border-gold/40 text-gold' : 'text-yellow-300 hover:border-yellow-300'
                  }`}
                >
                  {team.is_withdrawn ? <RotateCcw className="h-3 w-3" /> : <Ban className="h-3 w-3" />}
                  {team.is_withdrawn ? 'إلغاء' : 'انسحاب'}
                </button>
              </div>
            );
          })}
        </div>
      </details>
    )}

    <section className="panel p-5 sm:p-6">
      <h2 className="font-heading text-lg font-bold text-gold">اختيار المتأهلين</h2>
      <p className="mt-2 max-w-3xl text-sm leading-7 text-ivory/75">يختار النظام العدد المطلوب بالترتيب من الفرق غير المنسحبة: أبطال المجموعات، ثم الوصافة، ثم المركز الثالث، ثم المركز الرابع عند الحاجة (فمثلاً عند استبعاد فريقين وبقاء ١٦ فريقاً يتأهل الجميع حتى أصحاب المركز الرابع). ولمساواة مجموعات الـ٣ فرق (مباراتان فقط) بمجموعات الـ٤ فرق (٣ مباريات)، تُحسب المقارنة بنسب المباريات: نسبة النقاط من المتاح = النقاط ÷ (المباريات × ٣) × ١٠٠٪، ثم فارق الأهداف لكل مباراة، ثم الأهداف المسجلة لكل مباراة، ثم أقل بطاقات لكل مباراة. وإذا قلّ عدد المتأهلين عن حجم الدور المختار (مثل ١٥ أو ١٤ أو ١٣ فريقاً في دور الـ١٦)، يحصل أعلى التصنيفات (#١ ثم #٢ ثم #٣...) على تأهل مباشر (BYE) للدور التالي. كما يمنع النظام تلقائياً مواجهة فريقين من نفس المجموعة في الدور الإقصائي الأول مع الحفاظ على أقرب توزيع ممكن للتصنيف.</p>
      <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <div><label htmlFor="target-size" className="mb-1 block text-xs font-semibold">بداية الإقصائيات</label>
          <select id="target-size" className="field text-sm" value={targetSize} onChange={(event) => { setTargetSize(Number(event.target.value) as TargetSize); setPreview(null); setPenaltyTiebreaks([]); }}>
            {TARGETS.map((target) => <option key={target.value} value={target.value}>{target.label}</option>)}
          </select>
        </div>
        <label className="flex items-end gap-2 pb-2 text-xs text-ivory/90"><input type="checkbox" checked={includeThirdPlace} onChange={(event) => { setIncludeThirdPlace(event.target.checked); setPreview(null); }} className="h-4 w-4 rounded border-ivory/30 bg-midnight text-gold focus:ring-gold" />إضافة مباراة المركز الثالث</label>
        {hasExisting && <label className="flex items-end gap-2 pb-2 text-xs text-danger"><input type="checkbox" checked={clearExisting} onChange={(event) => setClearExisting(event.target.checked)} className="h-4 w-4 rounded border-danger/40 bg-midnight text-danger focus:ring-danger" />حذف شجرة الإقصائيات الحالية وإعادة إنشائها</label>}
      </div>
      <div className="mt-5 flex flex-wrap items-center gap-3"><button onClick={showPreview} className="btn-ghost text-sm" disabled={busy || !standings?.length}>{busy ? 'جارٍ الحساب…' : 'معاينة المتأهلين والشجرة'}</button>
        {preview && <button onClick={createBracket} className="btn-gold text-sm" disabled={busy || !preview.canExecute || (hasCompleted && !clearExisting)}>{busy ? 'جارٍ الإنشاء…' : 'تأكيد وإنشاء الشجرة'}</button>}</div>
      {hasCompleted && !clearExisting && <p className="mt-3 text-xs text-yellow-300">توجد مباريات إقصائية منتهية؛ لا يمكن استبدالها دون تفعيل خيار الحذف أعلاه.</p>}
    </section>

    {preview && <>
      <section className="panel border-gold/40 p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-ivory/10 pb-3">
          <h2 className="font-heading text-lg font-bold text-gold">المتأهلون ({num(preview.qualifiedCount)})</h2>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded bg-ivory/10 px-3 py-1">{num(preview.groupCount)} مجموعات ← {TARGETS.find((target) => target.value === preview.targetSize)?.label}</span>
            {preview.withdrawnCount > 0 && <span className="rounded bg-danger/20 px-3 py-1 text-danger">مستبعد (منسحب): {num(preview.withdrawnCount)}</span>}
            {preview.byes > 0 && <span className="rounded bg-gold/20 px-3 py-1 text-gold">تأهل مباشر (BYE): {num(preview.byes)} · التصنيف {preview.byeSeeds.map((s) => `#${num(s)}`).join('، ')}</span>}
          </div>
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{preview.qualifiedTeams.map((team) => <div key={team.id} className="card flex items-center gap-3 !p-3"><SaintAvatar name={team.saintName} path={team.portraitPath} className="h-12 w-12" shape="circle" fit="cover" /><div className="min-w-0"><p className="font-heading text-sm">{team.saintName}</p><p className="text-xs text-gold">#{num(team.seed)} · {team.qualification}</p><p className="mt-1 text-[11px] text-ivory/70">{num(team.pts)} ن / {num(team.played)} م · نسبة النقاط: {num(team.pointsPct)}٪</p><p className="text-[11px] text-ivory/60">المعدل/٣م: {num(team.normalizedPts)} · ف.أ/م: {num(team.gdPerMatch)} · هـ/م: {num(team.gfPerMatch)}</p></div></div>)}</div>
      </section>

      {preview.tiebreaks.length > 0 && <section className="rounded-2xl border border-yellow-400/45 bg-yellow-400/10 p-5 sm:p-6"><h2 className="font-heading text-lg font-bold text-yellow-300">تعادل يحتاج إلى ركلات ترجيح</h2><p className="mt-1 text-sm text-ivory/75">بعد تطبيق المعايير، هذا التعادل يؤثر في التأهل أو ترتيب الفريق داخل الشجرة. نفّذ ركلات الترجيح ثم سجّل ترتيبها أدناه، وبعدها اضغط «معاينة المتأهلين والشجرة» مرة أخرى.</p>
        <div className="mt-4 space-y-4">{preview.tiebreaks.map((tie) => <div key={tie.key} className="rounded-xl border border-yellow-300/30 bg-midnight/50 p-4"><h3 className="font-heading text-sm text-gold">{tie.label}</h3><div className="mt-3 grid gap-2 sm:grid-cols-2">{tie.teams.map((team) => <label key={team.id} className="flex items-center justify-between gap-3 rounded-lg border border-ivory/10 bg-emerald/40 p-2 text-xs"><span className="min-w-0"><b className="font-heading">{team.saintName}</b><span className="mt-1 block text-ivory/60">{num(team.pts)} ن / {num(team.played)} م · نسبة النقاط: {num(Math.round((team.pts / Math.max(1, team.played * 3)) * 1000) / 10)}٪ · ف.أ/م: {num(Math.round((team.gd / Math.max(1, team.played)) * 100) / 100)} · هـ/م: {num(Math.round((team.gf / Math.max(1, team.played)) * 100) / 100)} · صفراء/م: {num(Math.round((team.yellowCards / Math.max(1, team.played)) * 100) / 100)} · حمراء/م: {num(Math.round((team.redCards / Math.max(1, team.played)) * 100) / 100)}</span></span>
          <select className="field !min-h-9 !w-24 !px-2 text-xs" value={orderedRanks(tie, penaltyTiebreaks).find((rank) => rank.teamId === team.id)?.rank ?? 1} onChange={(event) => updatePenaltyRank(tie, team.id, Number(event.target.value))}>{tie.teams.map((_, index) => <option key={index + 1} value={index + 1}>ترتيب {num(index + 1)}</option>)}</select></label>)}</div>
          {!tieIsOrdered(tie) && <p className="mt-2 text-xs text-danger">لكل فريق يجب اختيار ترتيب مختلف.</p>}</div>)}</div>
      </section>}

      <section className="panel p-5 sm:p-6"><div className="flex flex-wrap items-center justify-between gap-3 border-b border-ivory/10 pb-3"><h2 className="font-heading text-lg font-bold text-gold">معاينة {STAGE_LABEL[preview.firstRoundStage]}</h2><span className="text-xs text-ivory/70">{num(preview.firstRoundMatches.length)} مواجهات ({num(preview.byes)} تأهل مباشر)</span></div>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{preview.firstRoundMatches.map((match) => <div key={match.matchNumber} className={`card !p-3 text-xs ${match.isBye ? 'border-gold/45 bg-gold/10' : ''}`}><div className="mb-2 flex justify-between text-ivory/60"><span>مباراة #{num(match.matchNumber)}</span><span>{match.isBye ? 'تأهل مباشر (BYE)' : STAGE_LABEL[match.stage]}</span></div><div className="space-y-2"><p><b className="text-gold">#{num(match.seedA)}</b> {match.homeTeam?.saintName ?? 'تأهل مباشر (BYE)'}</p><div className="h-px bg-ivory/10" /><p>{match.awayTeam ? <><b className="text-gold">#{num(match.seedB)}</b> {match.awayTeam.saintName}</> : <span className="text-gold">تأهل مباشر تلقائياً للدور التالي (BYE)</span>}</p></div></div>)}</div>
      </section>
    </>}

    <KnockoutSchedulePanel state={sched} onChange={setSched} hasMatches={hasExisting} />

    <section className="panel p-5 sm:p-6"><h2 className="font-heading text-lg font-bold">شجرة الإقصائيات الحالية ({num(existing?.length ?? 0)})</h2>
      {existingLoading ? <Skeleton className="mt-4 h-36" /> : !existing?.length ? <div className="mt-4"><Empty>لم تُنشأ أي مباريات إقصائية بعد.</Empty></div> : <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{existing.map((match) => {
        const bye = isByeMatch(match);
        return (
          <div key={match.id} className="card !p-4">
            <div className="mb-2 flex items-center justify-between text-xs">
              <span className="font-heading text-gold">{STAGE_LABEL[match.stage]}{match.bracket_order != null ? ` — مباراة #${num(match.bracket_order)}` : ''}</span>
              <span className="text-ivory/60">{bye ? 'تأهل مباشر (BYE)' : match.status}</span>
            </div>
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="flex items-center gap-2"><SaintAvatar name={match.home_team?.saint?.name_ar ?? 'فريق'} path={match.home_team?.saint?.portrait_path} className="h-8 w-8" shape="circle" fit="cover" />{match.home_team?.saint?.name_ar ?? (bye ? 'تأهل مباشر (BYE)' : 'يُحدَّد لاحقاً')}</span>
              <b className="text-gold">{match.home_score == null ? (bye ? 'BYE' : 'ضد') : `${num(match.home_score)} - ${num(match.away_score ?? 0)}`}</b>
              <span className="flex items-center gap-2">{match.away_team?.saint?.name_ar ?? (bye ? 'تأهل مباشر (BYE)' : 'يُحدَّد لاحقاً')}<SaintAvatar name={match.away_team?.saint?.name_ar ?? 'فريق'} path={match.away_team?.saint?.portrait_path} className="h-8 w-8" shape="circle" fit="cover" /></span>
            </div>
            {match.winner_team_id && <p className="mt-2 flex items-center gap-1 border-t border-ivory/10 pt-2 text-[11px] text-gold"><Trophy className="h-3.5 w-3.5" />{bye ? 'تأهل تلقائي للدور التالي' : 'الفائز يتأهل للدور التالي'}</p>}
          </div>
        );
      })}</div>}
    </section>

    <details className="rounded-2xl border border-danger/25 bg-danger/5 p-4">
      <summary className="cursor-pointer select-none text-sm font-semibold text-danger">إعدادات متقدمة — مسح بيانات المسابقة</summary>
      <div className="mt-4 border-t border-danger/15 pt-4">
        <p className="text-sm leading-6 text-ivory/75">هذا الإجراء مخفي داخل القائمة المتقدمة. استخدمه فقط عند الرغبة في بدء البطولة من جديد؛ فهو يمسح نتائج المباريات والأهداف والبطاقات والهدافين ومباريات الأدوار الإقصائية والمجموعات وتاريخ توليدها.</p>
        <p className="mt-2 text-xs text-gold">لن يتم حذف الفرق أو اللاعبين أو بيانات التسجيل والقديسين.</p>
        <button type="button" onClick={() => setShowResetConfirmation(true)} disabled={busy} className="mt-4 inline-flex items-center gap-2 rounded-xl border border-danger/60 px-4 py-2.5 text-sm font-semibold text-danger transition hover:bg-danger/10 disabled:opacity-50">
          <Trash2 className="h-4 w-4" /> مسح كل بيانات المباريات والمجموعات
        </button>
        {showResetConfirmation && <div role="alertdialog" aria-labelledby="reset-confirm-title" className="mt-4 rounded-xl border border-danger/50 bg-midnight p-4">
          <h3 id="reset-confirm-title" className="font-heading font-bold text-danger">تأكيد نهائي: هل تريد مسح بيانات المسابقة؟</h3>
          <p className="mt-2 text-sm leading-6 text-ivory/80">سيتم حذف جميع مباريات المجموعات والإقصائيات، النتائج، مسجلي الأهداف والبطاقات، الهدافين، المجموعات وتوزيع الفرق عليها. لا يمكن التراجع عن هذا الإجراء. ستظل الفرق واللاعبون والتسجيلات موجودة.</p>
          <div className="mt-4 flex flex-wrap gap-3">
            <button type="button" onClick={() => setShowResetConfirmation(false)} disabled={busy} className="btn-ghost text-sm">إلغاء</button>
            <button type="button" onClick={resetCompetitionData} disabled={busy} className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-danger px-4 py-2 text-sm font-bold text-white disabled:opacity-50">{busy ? 'جارٍ المسح…' : 'نعم، امسح كل البيانات'}</button>
          </div>
        </div>}
      </div>
    </details>
  </div>;
}
