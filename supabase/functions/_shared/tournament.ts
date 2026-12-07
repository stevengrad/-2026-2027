// Pure tournament logic. The database/Edge Functions remain the source of truth;
// these functions are reused by Edge Functions (Deno) and unit-tested here.

export function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(items: readonly T[], seed: number): T[] {
  const a = [...items], rnd = mulberry32(seed);
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Fewest teams so none exceeds 7, split as evenly as possible. n<4 => []. */
export function teamSizes(n: number): number[] {
  if (n < 4) return [];
  const k = Math.ceil(n / 7), base = Math.floor(n / k), extra = n % k;
  return Array.from({ length: k }, (_, i) => base + (i < extra ? 1 : 0));
}

export function generateTeams(playerIds: readonly string[], seed: number) {
  const unique = [...new Set(playerIds)];
  const sizes = teamSizes(unique.length);
  if (!sizes.length) return { teams: [] as string[][], waiting: unique, seed };
  const mixed = shuffle(unique, seed);
  let off = 0;
  const teams = sizes.map((s) => { const t = mixed.slice(off, off + s); off += s; return t; });
  return { teams, waiting: [] as string[], seed };
}

/** Groups of 4 preferred, 3 allowed. null => no valid partition (e.g. 5 teams, <3 teams). */
export function groupSizes(n: number): number[] | null {
  if (n < 3) return null;
  const g = Math.ceil(n / 4);
  if (3 * g > n) return null;
  const fours = n - 3 * g;
  return Array.from({ length: g }, (_, i) => (i < fours ? 4 : 3));
}

export function generateGroups<T>(teamIds: readonly T[], seed: number) {
  const sizes = groupSizes(teamIds.length);
  if (!sizes) return { ok: false as const, reason: teamIds.length === 5 ? 'five_teams_needs_admin_choice' : 'invalid_team_count' };
  const mixed = shuffle(teamIds, seed);
  let off = 0;
  return { ok: true as const, seed, groups: sizes.map((s) => { const g = mixed.slice(off, off + s); off += s; return g; }) };
}

export function roundRobin<T>(teams: readonly T[]): [T, T][] {
  const out: [T, T][] = [];
  for (let i = 0; i < teams.length; i++) for (let j = i + 1; j < teams.length; j++) out.push([teams[i], teams[j]]);
  return out;
}

export interface Result { home: string; away: string; hs: number; as: number }
export interface Row { team: string; p: number; w: number; d: number; l: number; gf: number; ga: number; gd: number; pts: number; tied?: boolean }

function table(teams: string[], results: Result[]): Map<string, Row> {
  const m = new Map(teams.map((t) => [t, { team: t, p: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, gd: 0, pts: 0 } as Row]));
  for (const r of results) {
    const h = m.get(r.home), a = m.get(r.away);
    if (!h || !a) continue;
    h.p++; a.p++; h.gf += r.hs; h.ga += r.as; a.gf += r.as; a.ga += r.hs;
    if (r.hs > r.as) { h.w++; a.l++; h.pts += 3; }
    else if (r.hs < r.as) { a.w++; h.l++; a.pts += 3; }
    else { h.d++; a.d++; h.pts++; a.pts++; }
  }
  m.forEach((r) => (r.gd = r.gf - r.ga));
  return m;
}

/** Completed results only. Order: points, GD, GF, head-to-head points; leftovers flagged `tied` for admin. */
export function standings(teams: string[], results: Result[]): Row[] {
  const rows = [...table(teams, results).values()];
  const key = (r: Row) => `${r.pts}|${r.gd}|${r.gf}`;
  rows.sort((a, b) => b.pts - a.pts || b.gd - a.gd || b.gf - a.gf);
  const out: Row[] = [];
  for (let i = 0; i < rows.length;) {
    let j = i; while (j < rows.length && key(rows[j]) === key(rows[i])) j++;
    const cluster = rows.slice(i, j);
    if (cluster.length > 1) {
      const ids = cluster.map((c) => c.team);
      const h2h = table(ids, results.filter((r) => ids.includes(r.home) && ids.includes(r.away)));
      cluster.sort((a, b) => h2h.get(b.team)!.pts - h2h.get(a.team)!.pts);
      cluster.forEach((c, k) => {
        const pts = h2h.get(c.team)!.pts;
        c.tied = cluster.some((o, q) => q !== k && h2h.get(o.team)!.pts === pts);
      });
    }
    out.push(...cluster); i = j;
  }
  return out;
}

export interface GoalEvent { type: 'goal' | 'yellow_card' | 'red_card'; playerId: string | null; isOwnGoal: boolean }
/** Compare teams from groups with different numbers of matches on a per-match basis.
 * Positive return means b ranks ahead of a.
 */
export interface GroupPerformance {
  pts: number; gd: number; gf: number; yellowCards: number; redCards: number; played: number;
}

export function normalizedPerThree(value: number, played: number): number {
  return played > 0 ? (value * 3) / played : 0;
}

/** Points as a percentage of maximum possible points (3 per match played), 0..100. */
export function pointsPercentage(pts: number, played: number): number {
  return played > 0 ? Math.round((pts / (played * 3)) * 1000) / 10 : 0;
}

/** Per-match rate rounded to 2 decimals for display. */
export function perMatchRate(value: number, played: number): number {
  return played > 0 ? Math.round((value / played) * 100) / 100 : 0;
}

function compareRateDescending(aValue: number, aPlayed: number, bValue: number, bPlayed: number) {
  return bValue * aPlayed - aValue * bPlayed;
}
function compareRateAscending(aValue: number, aPlayed: number, bValue: number, bPlayed: number) {
  return aValue * bPlayed - bValue * aPlayed;
}

export function compareNormalizedPerformance(a: GroupPerformance, b: GroupPerformance): number {
  if (a.played <= 0 && b.played > 0) return 1;
  if (b.played <= 0 && a.played > 0) return -1;
  const ap = Math.max(1, a.played), bp = Math.max(1, b.played);
  return compareRateDescending(a.pts, ap, b.pts, bp)
    || compareRateDescending(a.gd, ap, b.gd, bp)
    || compareRateDescending(a.gf, ap, b.gf, bp)
    || compareRateAscending(a.yellowCards, ap, b.yellowCards, bp)
    || compareRateAscending(a.redCards, ap, b.redCards, bp);
}

export interface QualifiedSeed extends GroupPerformance {
  id: string; saintName: string; groupPosition: number;
}

/** Group winners are always seeded before runners-up, then third-place qualifiers.
 * Within each tier, normalized performance determines the seed.
 */
export function orderQualifiedSeeds<T extends QualifiedSeed>(teams: readonly T[]): T[] {
  return [...teams].sort((a, b) => a.groupPosition - b.groupPosition
    || compareNormalizedPerformance(a, b)
    || a.saintName.localeCompare(b.saintName, 'ar')
    || a.id.localeCompare(b.id));
}

function gcd(a: number, b: number): number {
  a = Math.abs(a); b = Math.abs(b);
  while (b) [a, b] = [b, a % b];
  return a || 1;
}

/** Stable key for detecting equal normalized records without floating-point rounding. */
export function normalizedPerformanceKey(team: GroupPerformance): string {
  const played = Math.max(1, team.played);
  return [team.pts, team.gd, team.gf, team.yellowCards, team.redCards]
    .map((value) => { const divisor = gcd(value, played); return `${value / divisor}/${played / divisor}`; })
    .join('|');
}

export function topScorers(events: GoalEvent[]) {
  const c = new Map<string, number>();
  for (const e of events) if (e.type === 'goal' && !e.isOwnGoal && e.playerId) c.set(e.playerId, (c.get(e.playerId) ?? 0) + 1);
  return [...c].map(([playerId, goals]) => ({ playerId, goals })).sort((a, b) => b.goals - a.goals);
}

/** Byes go to the highest seeds (seed 1 first). */
export function bracketPlan(qualified: number) {
  if (qualified < 2) throw new Error('need at least 2 qualified teams');
  const size = 2 ** Math.ceil(Math.log2(qualified)), byes = size - qualified;
  return { size, byes, byeSeeds: Array.from({ length: byes }, (_, i) => i + 1) };
}

export function bracketSeedOrder(size: number): number[] {
  let seeds = [1, 2];
  while (seeds.length < size) {
    const nextSize = seeds.length * 2;
    const next: number[] = [];
    for (const s of seeds) next.push(s, nextSize + 1 - s);
    seeds = next;
  }
  return seeds;
}

export function bracketPairings(qualifiedCount: number) {
  const plan = bracketPlan(qualifiedCount);
  const seeds = bracketSeedOrder(plan.size);
  const pairs: [number, number][] = [];
  for (let i = 0; i < seeds.length; i += 2) pairs.push([seeds[i], seeds[i + 1]]);
  return { ...plan, pairs };
}

export type TargetBracketSize = 2 | 4 | 8 | 16 | 32 | 64;
export type KnockoutStage = 'round_of_64' | 'round_of_32' | 'round_of_16' | 'quarter_final' | 'semi_final' | 'final';

export interface GroupStandingInput extends GroupPerformance {
  id: string;
  groupId: string;
  groupName: string;
  saintName: string;
  portraitPath: string | null;
  isWithdrawn?: boolean;
}

export interface PenaltyTiebreakInput {
  key: string;
  rankings: Array<{ teamId: string; rank: number }>;
}

export interface QualificationTeam extends GroupStandingInput {
  isWithdrawn: boolean;
  seed: number;
  qualification: string;
  groupPosition: number;
  normalizedPts: number;
  pointsPct: number;
  gdPerMatch: number;
  gfPerMatch: number;
}

export interface TieBreakInfo {
  key: string;
  label: string;
  teams: Array<Pick<GroupStandingInput, 'id' | 'saintName' | 'pts' | 'gd' | 'gf' | 'yellowCards' | 'redCards' | 'played'>>;
  resolved: boolean;
}

export interface FirstRoundMatchPreview {
  matchNumber: number;
  stage: KnockoutStage;
  seedA: number;
  seedB: number;
  homeTeam: QualificationTeam | null;
  awayTeam: QualificationTeam | null;
  isBye: boolean;
  winnerTeamId: string | null;
}

export function stagesForTargetSize(targetSize: TargetBracketSize): KnockoutStage[] {
  if (targetSize === 64) return ['round_of_64', 'round_of_32', 'round_of_16', 'quarter_final', 'semi_final', 'final'];
  if (targetSize === 32) return ['round_of_32', 'round_of_16', 'quarter_final', 'semi_final', 'final'];
  if (targetSize === 16) return ['round_of_16', 'quarter_final', 'semi_final', 'final'];
  if (targetSize === 8) return ['quarter_final', 'semi_final', 'final'];
  if (targetSize === 4) return ['semi_final', 'final'];
  return ['final'];
}

export function isByeMatch(match: {
  stage: string;
  home_team_id: string | null;
  away_team_id: string | null;
  winner_team_id: string | null;
}): boolean {
  return match.stage !== 'group' && Boolean(match.winner_team_id) && (
    (match.home_team_id !== null && match.away_team_id === null && match.winner_team_id === match.home_team_id) ||
    (match.away_team_id !== null && match.home_team_id === null && match.winner_team_id === match.away_team_id)
  );
}

type NormalizedStandingInput = GroupStandingInput & { isWithdrawn: boolean };

function placeLabel(position: number, best: boolean) {
  const label = position === 1 ? 'متصدر المجموعة' : position === 2 ? 'وصيف المجموعة' : `المركز ${position}`;
  return best ? `أفضل فرق ${label}` : label;
}

function teamMetricKey(team: NormalizedStandingInput, crossGroup = false) {
  return crossGroup
    ? `${team.played > 0 ? 1 : 0}:${normalizedPerformanceKey(team)}`
    : `${team.pts}|${team.gd}|${team.gf}|${team.yellowCards}|${team.redCards}`;
}

function compareGroupMetrics(a: NormalizedStandingInput, b: NormalizedStandingInput) {
  return b.pts - a.pts || b.gd - a.gd || b.gf - a.gf || a.yellowCards - b.yellowCards || a.redCards - b.redCards;
}

function fallbackStandingOrder(a: NormalizedStandingInput, b: NormalizedStandingInput) {
  return Number(a.isWithdrawn) - Number(b.isWithdrawn)
    || a.saintName.localeCompare(b.saintName, 'ar')
    || a.id.localeCompare(b.id);
}

function rankTiedStandingTeams(
  teams: NormalizedStandingInput[],
  scope: string,
  label: string,
  penaltyRanks: Map<string, Map<string, number>>,
  ties: Map<string, TieBreakInfo>,
  crossGroup = false,
) {
  const compare = (a: NormalizedStandingInput, b: NormalizedStandingInput) => crossGroup
    ? compareNormalizedPerformance(a, b)
    : compareGroupMetrics(a, b);
  const metricSorted = [...teams].sort((a, b) => compare(a, b) || fallbackStandingOrder(a, b));
  const ranked: NormalizedStandingInput[] = [];
  for (let start = 0; start < metricSorted.length;) {
    let end = start + 1;
    while (end < metricSorted.length && teamMetricKey(metricSorted[end], crossGroup) === teamMetricKey(metricSorted[start], crossGroup)) end++;
    const cluster = metricSorted.slice(start, end);
    const activeCluster = cluster.filter((team) => !team.isWithdrawn);
    if (activeCluster.length > 1) {
      const key = `${scope}:${teamMetricKey(cluster[0], crossGroup)}`;
      const ranks = penaltyRanks.get(key);
      const hasEveryRank = activeCluster.every((team) => ranks?.has(team.id));
      const resolved = Boolean(hasEveryRank && new Set(activeCluster.map((team) => ranks!.get(team.id))).size === activeCluster.length);
      ties.set(key, {
        key,
        label,
        teams: activeCluster.map(({ id, saintName, pts, gd, gf, yellowCards, redCards, played }) => ({
          id, saintName, pts, gd, gf, yellowCards, redCards, played,
        })),
        resolved,
      });
      cluster.sort((a, b) => {
        if (a.isWithdrawn !== b.isWithdrawn) return Number(a.isWithdrawn) - Number(b.isWithdrawn);
        if (resolved && !a.isWithdrawn && !b.isWithdrawn) return ranks!.get(a.id)! - ranks!.get(b.id)!;
        return fallbackStandingOrder(a, b);
      });
    }
    ranked.push(...cluster);
    start = end;
  }
  return ranked;
}

function minCostAssignment(cost: number[][]): number[] {
  const n = cost.length;
  const u = new Array<number>(n + 1).fill(0);
  const v = new Array<number>(n + 1).fill(0);
  const p = new Array<number>(n + 1).fill(0);
  const way = new Array<number>(n + 1).fill(0);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(n + 1).fill(Infinity);
    const used = new Array<boolean>(n + 1).fill(false);

    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;

      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }

      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const result = new Array<number>(n).fill(0);
  for (let j = 1; j <= n; j++) {
    if (p[j] > 0) result[p[j] - 1] = j - 1;
  }
  return result;
}

function avoidSameGroupFirstRound(matches: FirstRoundMatchPreview[]): FirstRoundMatchPreview[] {
  const activeIndices: number[] = [];
  for (let i = 0; i < matches.length; i++) {
    if (!matches[i].isBye && matches[i].homeTeam && matches[i].awayTeam) {
      activeIndices.push(i);
    }
  }
  if (activeIndices.length < 2) return matches;

  const hasConflict = activeIndices.some((idx) => matches[idx].homeTeam!.groupId === matches[idx].awayTeam!.groupId);
  if (!hasConflict) return matches;

  const homes = activeIndices.map((idx) => matches[idx].homeTeam!);
  const aways = activeIndices.map((idx) => ({ team: matches[idx].awayTeam!, seed: matches[idx].seedB }));

  const cost = homes.map((home, i) =>
    aways.map((away, j) => {
      const sameGroupPenalty = home.groupId === away.team.groupId ? 1_000_000 : 0;
      const movedPenalty = i === j ? 0 : 1_000;
      const seedDelta = Math.abs(away.seed - aways[i].seed);
      return sameGroupPenalty + movedPenalty + seedDelta;
    }),
  );

  const assignment = minCostAssignment(cost);
  const updated = [...matches];
  activeIndices.forEach((matchIdx, i) => {
    const picked = aways[assignment[i]];
    updated[matchIdx] = {
      ...updated[matchIdx],
      seedB: picked.seed,
      awayTeam: picked.team,
    };
  });
  return updated;
}

export function buildKnockoutBracket(params: {
  standings: readonly GroupStandingInput[];
  targetSize: TargetBracketSize;
  penaltyTiebreaks?: readonly PenaltyTiebreakInput[];
}) {
  const { standings: rawStandings, targetSize, penaltyTiebreaks = [] } = params;
  const rows: NormalizedStandingInput[] = rawStandings.map((row) => ({
    ...row,
    isWithdrawn: Boolean(row.isWithdrawn),
  }));

  const eligibleCount = rows.filter((row) => !row.isWithdrawn).length;
  const withdrawnCount = rows.length - eligibleCount;
  if (eligibleCount < 2) {
    return { ok: false as const, error: 'not_enough_qualifiers' as const, eligibleCount, withdrawnCount };
  }
  if (eligibleCount <= targetSize / 2) {
    return { ok: false as const, error: 'target_size_too_large' as const, eligibleCount, withdrawnCount };
  }

  const penaltyRanks = new Map<string, Map<string, number>>();
  for (const tiebreak of penaltyTiebreaks) {
    penaltyRanks.set(tiebreak.key, new Map(tiebreak.rankings.map((ranking) => [ranking.teamId, ranking.rank])));
  }

  const groups = new Map<string, NormalizedStandingInput[]>();
  for (const row of rows) {
    groups.set(row.groupId, [...(groups.get(row.groupId) ?? []), row]);
  }

  const groupCount = groups.size;
  const ties = new Map<string, TieBreakInfo>();
  const groupRankings = [...groups.values()].map((group) =>
    rankTiedStandingTeams(group, `group:${group[0].groupId}`, `ترتيب ${group[0].groupName}`, penaltyRanks, ties),
  );

  const desiredCount = Math.min(targetSize, eligibleCount);
  const maxGroupSize = Math.max(...groupRankings.map((group) => group.length));
  const selected: Array<{ team: NormalizedStandingInput; qualification: string; groupPosition: number }> = [];
  let remaining = desiredCount;

  for (let position = 0; remaining > 0 && position < maxGroupSize; position++) {
    const candidates = groupRankings
      .map((group) => group[position])
      .filter((team): team is NormalizedStandingInput => Boolean(team) && !team.isWithdrawn);
    if (!candidates.length) continue;
    if (remaining >= candidates.length) {
      selected.push(...candidates.map((team) => ({
        team,
        qualification: placeLabel(position + 1, false),
        groupPosition: position + 1,
      })));
      remaining -= candidates.length;
    } else {
      const best = rankTiedStandingTeams(
        candidates,
        `best:${position + 1}`,
        `مقارنة أفضل فرق ${placeLabel(position + 1, false)} (نسبة النقاط وفارق الأهداف لكل مباراة)`,
        penaltyRanks,
        ties,
        true,
      );
      selected.push(...best.slice(0, remaining).map((team) => ({
        team,
        qualification: placeLabel(position + 1, true),
        groupPosition: position + 1,
      })));
      remaining = 0;
    }
  }

  if (remaining > 0) {
    return { ok: false as const, error: 'not_enough_qualifiers' as const, eligibleCount, withdrawnCount };
  }

  const qualifiedTeams: QualificationTeam[] = orderQualifiedSeeds(selected.map(({ team, ...meta }) => ({ ...team, ...meta })))
    .map(({ qualification, ...team }, index) => ({
      ...team,
      qualification,
      seed: index + 1,
      normalizedPts: Math.round(normalizedPerThree(team.pts, team.played) * 100) / 100,
      pointsPct: pointsPercentage(team.pts, team.played),
      gdPerMatch: perMatchRate(team.gd, team.played),
      gfPerMatch: perMatchRate(team.gf, team.played),
    }));

  const qualifiedById = new Map(qualifiedTeams.map((team) => [team.id, team]));
  const tiebreaks = [...ties.values()].filter((tie) => {
    const selectedTeams = tie.teams
      .map((team) => qualifiedById.get(team.id))
      .filter((team): team is QualificationTeam => Boolean(team));
    if (selectedTeams.length > 0 && selectedTeams.length < tie.teams.length) return true;
    return tie.key.startsWith('group:') && new Set(selectedTeams.map((team) => team.groupPosition)).size > 1;
  });
  const unresolved = tiebreaks.filter((tie) => !tie.resolved);

  const pairings = bracketPairings(qualifiedTeams.length);
  const stages = stagesForTargetSize(targetSize);
  const teamBySeed = new Map(qualifiedTeams.map((team) => [team.seed, team]));
  const rawFirstRoundMatches: FirstRoundMatchPreview[] = pairings.pairs.map(([seedA, seedB], index) => {
    const homeTeam = teamBySeed.get(seedA) ?? null;
    const awayTeam = teamBySeed.get(seedB) ?? null;
    const byeWinner = (homeTeam && !awayTeam) ? homeTeam : (!homeTeam && awayTeam) ? awayTeam : null;
    return {
      matchNumber: index + 1,
      stage: stages[0],
      seedA,
      seedB,
      homeTeam,
      awayTeam,
      isBye: Boolean(byeWinner),
      winnerTeamId: byeWinner?.id ?? null,
    };
  });
  const firstRoundMatches = avoidSameGroupFirstRound(rawFirstRoundMatches);

  return {
    ok: true as const,
    targetSize,
    groupCount,
    eligibleCount,
    withdrawnCount,
    qualifiedCount: qualifiedTeams.length,
    bracketSize: pairings.size,
    byes: pairings.byes,
    byeSeeds: pairings.byeSeeds,
    stages,
    firstRoundStage: stages[0],
    firstRoundMatches,
    qualifiedTeams,
    tiebreaks,
    canExecute: unresolved.length === 0,
  };
}

// Extended to Saturday 14 Nov 2026 9:00 pm Cairo (UTC+2); the tournaments row in DB is authoritative
export const REGISTRATION_DEADLINE = new Date('2026-11-14T21:00:00+02:00');
export const isRegistrationOpen = (now: Date, deadline = REGISTRATION_DEADLINE) => now.getTime() < deadline.getTime();
export const isSundayInCairo = (d: Date) =>
  new Intl.DateTimeFormat('en-US', { timeZone: 'Africa/Cairo', weekday: 'short' }).format(d) === 'Sun';
