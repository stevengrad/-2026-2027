// Admin-only knockout generation. Qualification is computed only after every
// active group match is complete, excluding withdrawn teams, normalizing 3-team
// vs 4-team groups by points/goals per match, and assigning top-seed byes when
// fewer teams qualify than the bracket size.
import { z } from 'npm:zod@3';
import { cors, dbError, json, userClient } from '../_shared/http.ts';
import { buildKnockoutBracket, type GroupStandingInput, type KnockoutStage, type TargetBracketSize } from '../_shared/tournament.ts';

const body = z.object({
  action: z.enum(['preview', 'execute']),
  targetSize: z.union([z.literal(2), z.literal(4), z.literal(8), z.literal(16), z.literal(32), z.literal(64)]),
  penaltyTiebreaks: z.array(z.object({
    key: z.string().min(1).max(200),
    rankings: z.array(z.object({ teamId: z.string().uuid(), rank: z.number().int().min(1).max(64) })).min(2).max(64),
  })).max(32).default([]),
  includeThirdPlace: z.boolean().default(true),
  clearExisting: z.boolean().default(false),
}).strict();

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(req) });
  if (req.method !== 'POST') return json(req, { error: 'method_not_allowed' }, 405);
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return json(req, { error: 'validation', message: 'بيانات غير صالحة.' }, 400);

  const db = userClient(req);
  const { data: admin } = await db.rpc('is_admin');
  if (admin !== true) return json(req, { error: 'forbidden', message: 'غير مصرّح لك بهذا الإجراء.' }, 403);
  const { data: tournament } = await db.from('tournaments').select('id').limit(1).single();
  if (!tournament) return json(req, { error: 'server_error', message: 'البطولة غير مُعدّة بعد.' }, 500);

  const { data: groupMatches, error: groupMatchesError } = await db.from('matches')
    .select('id, status')
    .eq('tournament_id', tournament.id)
    .eq('stage', 'group');
  if (groupMatchesError) return dbError(req, groupMatchesError.message);

  const completedGroupMatches = (groupMatches ?? []).filter((match) => match.status === 'completed');
  const hasUnfinishedGroupMatch = (groupMatches ?? []).some((match) => match.status !== 'completed' && match.status !== 'cancelled');
  if (!groupMatches?.length || !completedGroupMatches.length || hasUnfinishedGroupMatch) {
    return json(req, { error: 'groups_not_finished', message: 'لا يمكن إنشاء الأدوار الإقصائية قبل انتهاء وتسجيل نتائج كل مباريات المجموعات.' }, 422);
  }

  const [{ data: rawStandings, error: standingsError }, { data: teamRows, error: teamError }] = await Promise.all([
    db.from('public_group_standings')
      .select('group_id, group_name, team_id, saint_name_ar, portrait_path, played, pts, gd, gf'),
    db.from('teams')
      .select('id, is_withdrawn')
      .eq('tournament_id', tournament.id)
      .eq('status', 'approved'),
  ]);
  if (standingsError) return dbError(req, standingsError.message);
  if (teamError) return dbError(req, teamError.message);
  if (!rawStandings?.length) {
    return json(req, { error: 'not_enough_qualifiers', message: 'لا توجد فرق في المجموعات بعد.' }, 422);
  }

  const { data: cardEvents, error: cardError } = await db.from('match_events')
    .select('team_id, event_type')
    .in('match_id', completedGroupMatches.map((match) => match.id))
    .in('event_type', ['yellow_card', 'red_card']);
  if (cardError) return dbError(req, cardError.message);

  const cards = new Map<string, { yellow: number; red: number }>();
  for (const event of cardEvents ?? []) {
    const count = cards.get(event.team_id) ?? { yellow: 0, red: 0 };
    if (event.event_type === 'yellow_card') count.yellow++;
    if (event.event_type === 'red_card') count.red++;
    cards.set(event.team_id, count);
  }

  const withdrawnSet = new Set((teamRows ?? []).filter((team) => team.is_withdrawn).map((team) => team.id));
  const standingInputs: GroupStandingInput[] = rawStandings.map((row) => {
    const rowCards = cards.get(row.team_id) ?? { yellow: 0, red: 0 };
    return {
      id: row.team_id,
      groupId: row.group_id,
      groupName: row.group_name,
      saintName: row.saint_name_ar,
      portraitPath: row.portrait_path ?? null,
      pts: Number(row.pts),
      gd: Number(row.gd),
      gf: Number(row.gf),
      yellowCards: rowCards.yellow,
      redCards: rowCards.red,
      played: Number(row.played),
      isWithdrawn: withdrawnSet.has(row.team_id),
    };
  });

  const targetSize = parsed.data.targetSize as TargetBracketSize;
  const bracket = buildKnockoutBracket({
    standings: standingInputs,
    targetSize,
    penaltyTiebreaks: parsed.data.penaltyTiebreaks,
  });

  if (!bracket.ok) {
    if (bracket.error === 'target_size_too_large') {
      return json(req, {
        error: 'target_size_too_large',
        message: `عدد الفرق المتاحة (${bracket.eligibleCount}) لا يكفي لبدء هذا الدور (يلزم أكثر من ${targetSize / 2} فرق). اختر دوراً أصغر.`,
      }, 422);
    }
    return json(req, {
      error: 'not_enough_qualifiers',
      message: 'لا يوجد عدد كافٍ من الفرق غير المنسحبة لإنشاء الأدوار الإقصائية.',
    }, 422);
  }

  const { data: existingMatches, error: existingError } = await db.from('matches')
    .select('id, stage, status')
    .eq('tournament_id', tournament.id)
    .neq('stage', 'group');
  if (existingError) return dbError(req, existingError.message);
  if ((existingMatches ?? []).some((match) => match.status === 'completed') && !parsed.data.clearExisting) {
    return json(req, { error: 'knockout_locked_results_exist', message: 'توجد مباريات إقصائية منتهية بالفعل. يلزم تأكيد الحذف لإعادة الإنشاء.' }, 409);
  }

  const preview = {
    targetSize: bracket.targetSize,
    groupCount: bracket.groupCount,
    eligibleCount: bracket.eligibleCount,
    withdrawnCount: bracket.withdrawnCount,
    qualifiedCount: bracket.qualifiedCount,
    bracketSize: bracket.bracketSize,
    byes: bracket.byes,
    byeSeeds: bracket.byeSeeds,
    stages: bracket.stages,
    firstRoundStage: bracket.firstRoundStage,
    firstRoundMatches: bracket.firstRoundMatches,
    qualifiedTeams: bracket.qualifiedTeams,
    tiebreaks: bracket.tiebreaks,
    canExecute: bracket.canExecute,
    includeThirdPlace: parsed.data.includeThirdPlace,
  };

  if (parsed.data.action === 'preview') return json(req, preview);
  if (!bracket.canExecute) {
    return json(req, {
      error: 'penalty_tiebreak_required',
      message: 'سجّل ترتيب ركلات الترجيح لكل تعادل مؤثر قبل إنشاء الشجرة.',
      tiebreaks: bracket.tiebreaks,
    }, 422);
  }

  if ((existingMatches ?? []).length > 0) {
    const ids = existingMatches!.map((match) => match.id);
    await db.from('match_events').delete().in('match_id', ids);
    const { error: deleteError } = await db.from('matches').delete().in('id', ids);
    if (deleteError) return dbError(req, deleteError.message);
  }

  interface MatchInsert {
    tournament_id: string;
    stage: KnockoutStage | 'third_place';
    home_team_id: string | null;
    away_team_id: string | null;
    winner_team_id: string | null;
    status: 'scheduled';
    bracket_order: number | null;
  }

  const matches: MatchInsert[] = bracket.firstRoundMatches.map((match) => ({
    tournament_id: tournament.id,
    stage: bracket.stages[0],
    home_team_id: match.homeTeam?.id ?? null,
    away_team_id: match.awayTeam?.id ?? null,
    winner_team_id: match.winnerTeamId ?? null,
    status: 'scheduled',
    bracket_order: match.matchNumber,
  }));

  // Advance first-round BYE winners directly into their second-round bracket slots.
  const round2PreFill = new Map<number, { home?: string; away?: string }>();
  for (const match of bracket.firstRoundMatches) {
    if (!match.isBye || !match.winnerTeamId) continue;
    const nextOrder = Math.floor((match.matchNumber + 1) / 2);
    const slot = round2PreFill.get(nextOrder) ?? {};
    if (match.matchNumber % 2 === 1) slot.home = match.winnerTeamId;
    else slot.away = match.winnerTeamId;
    round2PreFill.set(nextOrder, slot);
  }

  let matchesAtStage = targetSize / 4;
  for (let stageIndex = 1; stageIndex < bracket.stages.length; stageIndex++) {
    for (let match = 0; match < matchesAtStage; match++) {
      const order = match + 1;
      const pre = stageIndex === 1 ? round2PreFill.get(order) : undefined;
      matches.push({
        tournament_id: tournament.id,
        stage: bracket.stages[stageIndex],
        home_team_id: pre?.home ?? null,
        away_team_id: pre?.away ?? null,
        winner_team_id: null,
        status: 'scheduled',
        bracket_order: order,
      });
    }
    matchesAtStage /= 2;
  }

  if (parsed.data.includeThirdPlace && targetSize >= 4) {
    matches.push({
      tournament_id: tournament.id,
      stage: 'third_place',
      home_team_id: null,
      away_team_id: null,
      winner_team_id: null,
      status: 'scheduled',
      bracket_order: null,
    });
  }

  const { data: inserted, error: insertError } = await db.from('matches').insert(matches).select('id, stage');
  if (insertError) return dbError(req, insertError.message);
  return json(req, { ok: true, ...preview, matchesCreated: inserted?.length ?? 0 });
});
