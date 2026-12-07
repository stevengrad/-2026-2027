import { describe, it, expect } from 'vitest';
import * as T from './tournament';

const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);

describe('team generation', () => {
  const expected: Record<number, number[]> = { 4:[4],5:[5],7:[7],8:[4,4],9:[5,4],10:[5,5],11:[6,5],12:[6,6],13:[7,6],14:[7,7],15:[5,5,5],16:[6,5,5],17:[6,6,5],18:[6,6,6] };
  for (const [n, s] of Object.entries(expected)) it(`${n} players -> ${s.join('+')}`, () => {
    const r = T.generateTeams(ids(+n), 42);
    expect(r.teams.map((t) => t.length)).toEqual(s);
    expect(r.waiting).toEqual([]);
  });
  it('0-3 players wait', () => { for (const n of [0,1,2,3]) expect(T.generateTeams(ids(n), 1).teams).toEqual([]); });
  it('every n in 4..200 stays within 4..7, no duplicates, nobody lost', () => {
    for (let n = 4; n <= 200; n++) {
      const r = T.generateTeams(ids(n), n), flat = r.teams.flat();
      expect(r.teams.every((t) => t.length >= 4 && t.length <= 7)).toBe(true);
      expect(new Set(flat).size).toBe(n);
    }
  });
  it('is deterministic per seed and varies across seeds', () => {
    expect(T.generateTeams(ids(12), 7)).toEqual(T.generateTeams(ids(12), 7));
    expect(T.generateTeams(ids(12), 7).teams).not.toEqual(T.generateTeams(ids(12), 8).teams);
  });
});

describe('groups', () => {
  const exp: Record<number, number[]> = { 3:[3],4:[4],6:[3,3],7:[4,3],8:[4,4],9:[3,3,3],10:[4,3,3],11:[4,4,3],12:[4,4,4],13:[4,3,3,3],14:[4,4,3,3],15:[4,4,4,3] };
  for (const [n, s] of Object.entries(exp)) it(`${n} teams`, () => expect(T.groupSizes(+n)).toEqual(s));
  it('five teams stop for admin; <3 invalid', () => {
    expect(T.generateGroups(ids(5), 1)).toEqual({ ok: false, reason: 'five_teams_needs_admin_choice' });
    expect(T.groupSizes(2)).toBeNull();
  });
  it('never makes 1- or 2-team groups', () => { for (let n = 3; n <= 80; n++) { const s: number[] | null = T.groupSizes(n); if (s) expect(s.every((x: number) => x === 3 || x === 4) && s.reduce((a: number, b: number) => a + b, 0) === n).toBe(true); } });
  it('round robin size', () => expect(T.roundRobin(ids(4)).length).toBe(6));
});

describe('standings', () => {
  it('points, GD, GF', () => {
    const r = T.standings(['A','B','C'], [
      { home:'A', away:'B', hs:2, as:0 }, { home:'B', away:'C', hs:1, as:1 }, { home:'A', away:'C', hs:0, as:1 }]);
    expect(r.map((x) => x.team)).toEqual(['C','A','B']);
    expect(r[0]).toMatchObject({ pts: 4, gd: 1, p: 2 });
  });
  it('head-to-head breaks full ties; unresolved flagged', () => {
    const r = T.standings(['A','B'], [{ home:'A', away:'B', hs:1, as:0 }]);
    expect(r.map((x) => x.team)).toEqual(['A','B']);
    const d = T.standings(['A','B'], [{ home:'A', away:'B', hs:1, as:1 }]);
    expect(d.every((x) => x.tied)).toBe(true);
  });
});


describe('cross-group normalized comparison and bracket seeding metrics', () => {
  it('normalizes points for 3-team and 4-team groups using points per match', () => {
    const twoInTwo = { pts: 2, gd: 1, gf: 3, yellowCards: 1, redCards: 0, played: 2 };
    const threeInThree = { pts: 3, gd: 2, gf: 5, yellowCards: 1, redCards: 0, played: 3 };
    expect(T.normalizedPerThree(twoInTwo.pts, twoInTwo.played)).toBe(3);
    expect(T.normalizedPerThree(threeInThree.pts, threeInThree.played)).toBe(3);
    expect(T.compareNormalizedPerformance(twoInTwo, threeInThree)).toBeGreaterThan(0);
  });
  it('compares normalized goal difference, goals and fair play after points', () => {
    const base = { pts: 3, gd: 0, gf: 3, yellowCards: 1, redCards: 0, played: 3 };
    const betterGD = { ...base, gd: 2, played: 2, pts: 2, gf: 3 };
    expect(T.compareNormalizedPerformance(betterGD, base)).toBeLessThan(0);
    const moreCards = { ...base, yellowCards: 2 };
    expect(T.compareNormalizedPerformance(base, moreCards)).toBeLessThan(0);
  });
  it('seeds group winners ahead of runners-up and third-place teams, with deterministic order within each tier', () => {
    const teams = [
      { id: 'c', saintName: 'C', groupPosition: 3, pts: 9, gd: 9, gf: 9, yellowCards: 0, redCards: 0, played: 3 },
      { id: 'b', saintName: 'B', groupPosition: 1, pts: 2, gd: 0, gf: 2, yellowCards: 0, redCards: 0, played: 2 },
      { id: 'a', saintName: 'A', groupPosition: 1, pts: 3, gd: 1, gf: 3, yellowCards: 0, redCards: 0, played: 3 },
      { id: 'd', saintName: 'D', groupPosition: 2, pts: 9, gd: 9, gf: 9, yellowCards: 0, redCards: 0, played: 3 },
    ];
    expect(T.orderQualifiedSeeds(teams).map((team) => team.id)).toEqual(['a', 'b', 'd', 'c']);
  });
  it('uses exact ratio keys to detect equivalent records without rounding', () => {
    expect(T.normalizedPerformanceKey({ pts: 2, gd: 0, gf: 4, yellowCards: 2, redCards: 0, played: 2 }))
      .toBe(T.normalizedPerformanceKey({ pts: 3, gd: 0, gf: 6, yellowCards: 3, redCards: 0, played: 3 }));
  });
  it('computes points percentage and per-match rates accurately', () => {
    expect(T.pointsPercentage(4, 2)).toBe(66.7);
    expect(T.pointsPercentage(6, 3)).toBe(66.7);
    expect(T.pointsPercentage(3, 2)).toBe(50);
    expect(T.pointsPercentage(3, 3)).toBe(33.3);
    expect(T.perMatchRate(3, 2)).toBe(1.5);
  });
});

describe('knockout qualification with withdrawals, 3-vs-4 fairness, 4th-place inclusion, and byes', () => {
  const makeTeam = (
    id: string,
    groupId: string,
    groupName: string,
    pts: number,
    gd: number,
    gf: number,
    played: number,
    isWithdrawn = false,
  ): T.GroupStandingInput => ({
    id,
    groupId,
    groupName,
    saintName: `فريق ${id}`,
    portraitPath: null,
    pts,
    gd,
    gf,
    yellowCards: 0,
    redCards: 0,
    played,
    isWithdrawn,
  });

  // 18 teams across 5 groups: three 4-team groups (played=3) and two 3-team groups (played=2).
  const baseEighteen = (): T.GroupStandingInput[] => [
    // Group 1 (4 teams)
    makeTeam('g1_1', 'g1', 'المجموعة 1', 9, 6, 8, 3),
    makeTeam('g1_2', 'g1', 'المجموعة 1', 6, 2, 5, 3),
    makeTeam('g1_3', 'g1', 'المجموعة 1', 3, -1, 3, 3),
    makeTeam('g1_4', 'g1', 'المجموعة 1', 0, -7, 1, 3),
    // Group 2 (4 teams)
    makeTeam('g2_1', 'g2', 'المجموعة 2', 7, 4, 6, 3),
    makeTeam('g2_2', 'g2', 'المجموعة 2', 5, 1, 4, 3),
    makeTeam('g2_3', 'g2', 'المجموعة 2', 4, 0, 4, 3),
    makeTeam('g2_4', 'g2', 'المجموعة 2', 1, -5, 2, 3),
    // Group 3 (4 teams)
    makeTeam('g3_1', 'g3', 'المجموعة 3', 9, 5, 7, 3),
    makeTeam('g3_2', 'g3', 'المجموعة 3', 4, 0, 3, 3),
    makeTeam('g3_3', 'g3', 'المجموعة 3', 3, -2, 2, 3),
    makeTeam('g3_4', 'g3', 'المجموعة 3', 1, -3, 2, 3),
    // Group 4 (3 teams, 2 matches)
    makeTeam('g4_1', 'g4', 'المجموعة 4', 6, 4, 5, 2),
    makeTeam('g4_2', 'g4', 'المجموعة 4', 3, 0, 3, 2),
    makeTeam('g4_3', 'g4', 'المجموعة 4', 0, -4, 1, 2),
    // Group 5 (3 teams, 2 matches)
    makeTeam('g5_1', 'g5', 'المجموعة 5', 4, 2, 4, 2),
    makeTeam('g5_2', 'g5', 'المجموعة 5', 4, 1, 3, 2),
    makeTeam('g5_3', 'g5', 'المجموعة 5', 0, -3, 0, 2),
  ];

  it('excludes withdrawn teams even if they finished 1st, and qualifies all 16 remaining teams including 4th place', () => {
    const standings = baseEighteen().map((team) =>
      team.id === 'g1_1' || team.id === 'g4_1' ? { ...team, isWithdrawn: true } : team,
    );
    const res = T.buildKnockoutBracket({ standings, targetSize: 16 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.eligibleCount).toBe(16);
    expect(res.withdrawnCount).toBe(2);
    expect(res.qualifiedCount).toBe(16);
    expect(res.byes).toBe(0);
    const ids = new Set(res.qualifiedTeams.map((t) => t.id));
    expect(ids.has('g1_1')).toBe(false);
    expect(ids.has('g4_1')).toBe(false);
    // All three 4th-place teams must qualify since only 16 non-withdrawn teams remain.
    expect(ids.has('g1_4')).toBe(true);
    expect(ids.has('g2_4')).toBe(true);
    expect(ids.has('g3_4')).toBe(true);
  });

  it('ranks 3rd of 3-team group fairly against 3rd of 4-team group using points and goals per match', () => {
    // 6 groups (two 4-team + four 3-team) -> 6x1st + 6x2nd + 4 best 3rds = 16.
    const standings: T.GroupStandingInput[] = [
      makeTeam('a1', 'a', 'A', 9, 5, 6, 3), makeTeam('a2', 'a', 'A', 6, 2, 4, 3), makeTeam('a3', 'a', 'A', 3, -1, 3, 3), makeTeam('a4', 'a', 'A', 0, -6, 1, 3),
      makeTeam('b1', 'b', 'B', 9, 4, 5, 3), makeTeam('b2', 'b', 'B', 6, 1, 3, 3), makeTeam('b3', 'b', 'B', 3, 0, 2, 3), makeTeam('b4', 'b', 'B', 0, -5, 1, 3),
      makeTeam('c1', 'c', 'C', 6, 3, 4, 2), makeTeam('c2', 'c', 'C', 3, 1, 2, 2), makeTeam('c3', 'c', 'C', 3, 0, 3, 2),
      makeTeam('d1', 'd', 'D', 6, 2, 3, 2), makeTeam('d2', 'd', 'D', 3, 0, 2, 2), makeTeam('d3', 'd', 'D', 2, -1, 2, 2),
      makeTeam('e1', 'e', 'E', 6, 2, 3, 2), makeTeam('e2', 'e', 'E', 3, 0, 2, 2), makeTeam('e3', 'e', 'E', 1, -2, 1, 2),
      makeTeam('f1', 'f', 'F', 6, 2, 3, 2), makeTeam('f2', 'f', 'F', 3, 0, 2, 2), makeTeam('f3', 'f', 'F', 0, -3, 0, 2),
    ];
    const res = T.buildKnockoutBracket({ standings, targetSize: 16 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const thirds = res.qualifiedTeams.filter((t) => t.groupPosition === 3).map((t) => t.id);
    // c3 (3/6=50%), d3 (2/6=33.3%, gd -0.5, gf 1.0) and b3 (3/9=33.3%, gd 0) and a3 (3/9=33.3%, gd -0.33) beat e3 (1/6=16.7%) and f3 (0%).
    expect(thirds).toEqual(['c3', 'b3', 'a3', 'd3']);
  });

  it('gives byes to #1 for 15 teams, #1-#2 for 14 teams, and #1-#3 for 13 teams in Round of 16', () => {
    const withdrawSets: Array<{ out: string[]; expectedByes: number; expectedByeSeeds: number[] }> = [
      { out: ['g1_4', 'g2_4', 'g3_4'], expectedByes: 1, expectedByeSeeds: [1] },
      { out: ['g1_4', 'g2_4', 'g3_4', 'g4_3'], expectedByes: 2, expectedByeSeeds: [1, 2] },
      { out: ['g1_4', 'g2_4', 'g3_4', 'g4_3', 'g5_3'], expectedByes: 3, expectedByeSeeds: [1, 2, 3] },
    ];
    for (const { out, expectedByes, expectedByeSeeds } of withdrawSets) {
      const standings = baseEighteen().map((t) => (out.includes(t.id) ? { ...t, isWithdrawn: true } : t));
      const res = T.buildKnockoutBracket({ standings, targetSize: 16 });
      expect(res.ok).toBe(true);
      if (!res.ok) continue;
      expect(res.qualifiedCount).toBe(18 - out.length);
      expect(res.byes).toBe(expectedByes);
      expect(res.byeSeeds).toEqual(expectedByeSeeds);
      const byeMatches = res.firstRoundMatches.filter((m) => m.isBye);
      expect(byeMatches.length).toBe(expectedByes);
      expect(byeMatches.map((m) => m.seedA).sort((a, b) => a - b)).toEqual(expectedByeSeeds);
      for (const bm of byeMatches) {
        expect(bm.winnerTeamId).toBe(bm.homeTeam?.id);
        expect(bm.awayTeam).toBeNull();
      }
    }
  });

  it('rejects bracket size when eligible teams are <= half the target size', () => {
    const eightTeams = baseEighteen().slice(0, 8);
    const res = T.buildKnockoutBracket({ standings: eightTeams, targetSize: 16 });
    expect(res).toEqual({ ok: false, error: 'target_size_too_large', eligibleCount: 8, withdrawnCount: 0 });
  });

  it('detects bye matches accurately', () => {
    expect(T.isByeMatch({ stage: 'round_of_16', home_team_id: 't1', away_team_id: null, winner_team_id: 't1' })).toBe(true);
    expect(T.isByeMatch({ stage: 'round_of_16', home_team_id: 't1', away_team_id: 't2', winner_team_id: 't1' })).toBe(false);
    expect(T.isByeMatch({ stage: 'quarter_final', home_team_id: 't1', away_team_id: null, winner_team_id: null })).toBe(false);
  });

  it('never pairs two teams from the same group in the first knockout round when avoidable', () => {
    // Construct 4 groups of 4 (16 teams) where group 1 has #1, #5, #9, #16 so standard [1,16] would clash.
    const standings: T.GroupStandingInput[] = [
      makeTeam('g1_1', 'g1', 'G1', 9, 9, 9, 3),
      makeTeam('g2_1', 'g2', 'G2', 9, 7, 7, 3),
      makeTeam('g3_1', 'g3', 'G3', 9, 6, 6, 3),
      makeTeam('g4_1', 'g4', 'G4', 9, 5, 5, 3),

      makeTeam('g1_2', 'g1', 'G1', 6, 4, 5, 3),
      makeTeam('g2_2', 'g2', 'G2', 6, 3, 4, 3),
      makeTeam('g3_2', 'g3', 'G3', 6, 2, 4, 3),
      makeTeam('g4_2', 'g4', 'G4', 6, 1, 3, 3),

      makeTeam('g1_3', 'g1', 'G1', 3, 0, 3, 3),
      makeTeam('g2_3', 'g2', 'G2', 3, -1, 2, 3),
      makeTeam('g3_3', 'g3', 'G3', 3, -2, 2, 3),
      makeTeam('g4_3', 'g4', 'G4', 3, -3, 1, 3),

      makeTeam('g4_4', 'g4', 'G4', 1, -4, 1, 3),
      makeTeam('g3_4', 'g3', 'G3', 1, -5, 1, 3),
      makeTeam('g2_4', 'g2', 'G2', 1, -6, 1, 3),
      makeTeam('g1_4', 'g1', 'G1', 0, -9, 0, 3),
    ];

    const res16 = T.buildKnockoutBracket({ standings, targetSize: 16 });
    expect(res16.ok).toBe(true);
    if (res16.ok) {
      for (const m of res16.firstRoundMatches) {
        if (m.homeTeam && m.awayTeam) {
          expect(m.homeTeam.groupId).not.toBe(m.awayTeam.groupId);
        }
      }
      // Every seed 1..16 appears exactly once across the 8 matches
      const allSeeds = res16.firstRoundMatches.flatMap((m) => [m.homeTeam!.seed, m.awayTeam!.seed]).sort((a, b) => a - b);
      expect(allSeeds).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
    }

    // Also test QF (8 teams: top 2 per group -> seed 1 is g1_1, seed 8 is g4_2, wait if g1_2 is seed 8 -> clashes with #1)
    const standingsQfClash = standings.map((t) => {
      if (t.id === 'g1_2') return { ...t, pts: 4, gd: 0, gf: 2 }; // becomes #8
      if (t.id === 'g4_2') return { ...t, pts: 6, gd: 3, gf: 5 };
      return t;
    });
    const res8 = T.buildKnockoutBracket({ standings: standingsQfClash, targetSize: 8 });
    expect(res8.ok).toBe(true);
    if (res8.ok) {
      for (const m of res8.firstRoundMatches) {
        if (m.homeTeam && m.awayTeam) {
          expect(m.homeTeam.groupId).not.toBe(m.awayTeam.groupId);
        }
      }
    }
  });
});

describe('scorers', () => {
  it('excludes own goals, unattributed goals and cards', () => {
    const r = T.topScorers([
      { type:'goal', playerId:'a', isOwnGoal:false }, { type:'goal', playerId:'a', isOwnGoal:false },
      { type:'goal', playerId:'b', isOwnGoal:true }, { type:'goal', playerId:null, isOwnGoal:false },
      { type:'yellow_card', playerId:'c', isOwnGoal:false }]);
    expect(r).toEqual([{ playerId:'a', goals:2 }]);
  });
});

describe('knockout byes and bracket pairings', () => {
  it.each([[8,8,0],[6,8,2],[5,8,3],[3,4,1],[12,16,4],[2,2,0]])('%i teams', (q, size, byes) => {
    const p = T.bracketPlan(q); expect(p.size).toBe(size); expect(p.byes).toBe(byes);
    expect(p.byeSeeds).toEqual(Array.from({ length: byes }, (_, i) => i + 1));
  });
  it('bracketSeedOrder generates correct sequence', () => {
    expect(T.bracketSeedOrder(2)).toEqual([1, 2]);
    expect(T.bracketSeedOrder(4)).toEqual([1, 4, 2, 3]);
    expect(T.bracketSeedOrder(8)).toEqual([1, 8, 4, 5, 2, 7, 3, 6]);
    expect(T.bracketSeedOrder(16)).toEqual([1, 16, 8, 9, 4, 13, 5, 12, 2, 15, 7, 10, 3, 14, 6, 11]);
  });
  it('bracketPairings generates seeded matches', () => {
    const b8 = T.bracketPairings(8);
    expect(b8.pairs).toEqual([[1, 8], [4, 5], [2, 7], [3, 6]]);
    const b6 = T.bracketPairings(6);
    expect(b6.size).toBe(8);
    expect(b6.byes).toBe(2);
    expect(b6.byeSeeds).toEqual([1, 2]);
    expect(b6.pairs).toEqual([[1, 8], [4, 5], [2, 7], [3, 6]]);
  });
});

describe('deadline (Africa/Cairo)', () => {
  it('open 1s before, closed at and after', () => {
    expect(T.isRegistrationOpen(new Date('2026-11-14T18:59:59Z'))).toBe(true);     // Sat 20:59:59 Cairo (1s before 9pm)
    expect(T.isRegistrationOpen(new Date('2026-11-14T19:00:00Z'))).toBe(false);    // Sat 21:00:00 Cairo (9:00 pm)
    expect(T.isRegistrationOpen(new Date('2026-11-14T20:00:00Z'))).toBe(false);
  });
  it('Sunday in Cairo, not UTC', () => {
    expect(T.isSundayInCairo(new Date('2026-11-01T22:30:00Z'))).toBe(false); // Sun 22:30 UTC = Mon 00:30 Cairo
    expect(T.isSundayInCairo(new Date('2026-11-01T10:00:00Z'))).toBe(true);
  });
});
