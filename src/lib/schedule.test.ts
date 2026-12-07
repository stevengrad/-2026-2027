import { describe, it, expect } from 'vitest';
import * as S from './schedule';

const base: S.ScheduleOptions = { startDate: '2026-11-15', ...S.DEFAULT_SCHEDULE };   // 2026-11-15 is a Sunday
/** n teams, every team plays every other team once (round-robin) inside `groups` groups of `size`. */
const groupFixtures = (groups: number, size: number): S.Fixture[] => {
  const out: S.Fixture[] = [];
  for (let g = 0; g < groups; g++) for (let a = 0; a < size; a++) for (let b = a + 1; b < size; b++) out.push({ id: `g${g}-${a}-${b}`, home: `g${g}t${a}`, away: `g${g}t${b}` });
  return out;
};

describe('daily slots: 4:45 pm - 7:30 pm, 10 min match + 5 min spare', () => {
  it('11 matches fit in a day', () => expect(S.slotsPerDay(base)).toBe(11));
  it('first kick-off 16:45, last 19:15 (ends 19:25, before 19:30)', () => {
    const s = S.dayStarts(base);
    expect(s[0]).toBe(16 * 60 + 45); expect(s[s.length - 1]).toBe(19 * 60 + 15);
  });
  it('a 12th match would end after 7:30 pm, so it moves to the next day', () => {
    const slots = S.buildSlots(12, base);
    expect(slots[10].time).toBe('19:15'); expect(slots[11]).toMatchObject({ date: '2026-11-22', time: '16:45' });
  });
  it('kick-offs are exactly 15 minutes apart', () => {
    const slots = S.buildSlots(11, base);
    for (let i = 1; i < slots.length; i++) expect(Date.parse(slots[i].iso) - Date.parse(slots[i - 1].iso)).toBe(15 * 60000);
  });
});

describe('days and Cairo time', () => {
  it('Sundays only: a Wednesday start moves to the following Sunday', () => expect(S.buildSlots(1, { ...base, startDate: '2026-11-11' })[0].date).toBe('2026-11-15'));
  it('daily mode uses consecutive days', () => expect(S.buildSlots(12, { ...base, days: 'daily' })[11].date).toBe('2026-11-16'));
  it('winter (UTC+2): 16:45 Cairo = 14:45Z', () => expect(S.cairoToIso('2026-11-15', '16:45')).toBe('2026-11-15T14:45:00.000Z'));
  it('summer (UTC+3): 16:45 Cairo = 13:45Z', () => expect(S.cairoToIso('2026-07-05', '16:45')).toBe('2026-07-05T13:45:00.000Z'));
  it('nextSunday is strictly after today', () => { expect(S.nextSunday('2026-11-08')).toBe('2026-11-15'); expect(S.nextSunday('2026-11-11')).toBe('2026-11-15'); });
  it('next Friday (registration extension): from Sunday 8 Nov -> 13 Nov; from a Friday -> the following Friday', () => {
    expect(S.nextWeekday(5, '2026-11-08')).toBe('2026-11-13'); expect(S.nextWeekday(5, '2026-11-13')).toBe('2026-11-20');
  });
});

describe('assignment', () => {
  it('every fixture gets exactly one distinct slot', () => {
    const f = groupFixtures(2, 4), a = S.scheduleFixtures(f, base);
    expect(a).toHaveLength(12); expect(new Set(a.map((x) => x.id)).size).toBe(12); expect(new Set(a.map((x) => x.iso)).size).toBe(12);
    expect(a.filter((x) => x.date === '2026-11-15')).toHaveLength(11);
  });
  it('no team plays in two consecutive slots when avoidable (2 groups of 4)', () => {
    const f = groupFixtures(2, 4), byId = new Map(f.map((x) => [x.id, x])), a = S.scheduleFixtures(f, base);
    for (let i = 1; i < a.length; i++) {
      if (a[i].date !== a[i - 1].date) continue;
      const p = byId.get(a[i - 1].id)!, c = byId.get(a[i].id)!;
      expect([p.home, p.away].some((t) => t === c.home || t === c.away)).toBe(false);
    }
  });
  it('is deterministic', () => expect(S.scheduleFixtures(groupFixtures(3, 4), base)).toEqual(S.scheduleFixtures(groupFixtures(3, 4), base)));
  it('validation', () => {
    expect(S.validateSchedule(base)).toBeNull();
    expect(S.validateSchedule({ ...base, dayEnd: '16:50' })).not.toBeNull();   // 5 minutes cannot hold a 10-minute match
  });

  describe('team custom schedule constraints and randomize', () => {
    it('restricts a team to its specified interval (e.g. 16:45 to 17:30)', () => {
      const f = groupFixtures(2, 4);
      const rule: S.TeamScheduleRule = {
        id: 'r1',
        teamId: 'g0t0',
        teamName: 'داود النبي',
        type: 'interval',
        startTime: '16:45',
        endTime: '17:30',
      };
      const assigned = S.scheduleFixtures(f, base, [rule], false);
      const byId = new Map(f.map((x) => [x.id, x]));

      // Check all matches of g0t0
      const g0t0Matches = assigned.filter((a) => {
        const fixture = byId.get(a.id)!;
        return fixture.home === 'g0t0' || fixture.away === 'g0t0';
      });

      expect(g0t0Matches.length).toBeGreaterThan(0);
      for (const m of g0t0Matches) {
        // Kickoff must be >= 16:45 and end <= 17:30 (so kickoff <= 17:20)
        const [hh, mm] = m.time.split(':').map(Number);
        const min = hh * 60 + mm;
        expect(min).toBeGreaterThanOrEqual(16 * 60 + 45);
        expect(min + base.matchMinutes).toBeLessThanOrEqual(17 * 60 + 30);
      }
    });

    it('restricts a team only in its designated week (e.g. week 1 only)', () => {
      const f = groupFixtures(2, 4);
      const rule: S.TeamScheduleRule = {
        id: 'r2',
        teamId: 'g0t0',
        teamName: 'داود النبي',
        week: 1, // Only week 1
        type: 'interval',
        startTime: '16:45',
        endTime: '17:30',
      };
      const assigned = S.scheduleFixtures(f, base, [rule], false);
      const byId = new Map(f.map((x) => [x.id, x]));

      const g0t0Matches = assigned.filter((a) => {
        const fixture = byId.get(a.id)!;
        return fixture.home === 'g0t0' || fixture.away === 'g0t0';
      });

      // Matches in week 1 (2026-11-15) must be between 16:45 and 17:30
      const week1Matches = g0t0Matches.filter((m) => m.date === '2026-11-15');
      expect(week1Matches.length).toBeGreaterThan(0);
      for (const m of week1Matches) {
        const [hh, mm] = m.time.split(':').map(Number);
        const min = hh * 60 + mm;
        expect(min).toBeGreaterThanOrEqual(16 * 60 + 45);
        expect(min + base.matchMinutes).toBeLessThanOrEqual(17 * 60 + 30);
      }
    });

    it('supports randomize while keeping all slots valid and unique', () => {
      const f = groupFixtures(2, 4);
      const assigned = S.scheduleFixtures(f, base, [], true);
      expect(assigned).toHaveLength(12);
      expect(new Set(assigned.map((x) => x.id)).size).toBe(12);
      expect(new Set(assigned.map((x) => x.iso)).size).toBe(12);
    });
  });

  describe('knockout Sunday round-by-round scheduling', () => {
    it('schedules each knockout round on consecutive Sundays, skips BYEs, and puts 3rd place before final', () => {
      const matches: S.KnockoutMatchInput[] = [
        // Round of 16: 1 BYE + 7 real matches
        { id: 'r16-1', stage: 'round_of_16', bracketOrder: 1, homeTeamId: 't1', awayTeamId: null, winnerTeamId: 't1', scheduledAt: null, status: 'scheduled' },
        { id: 'r16-2', stage: 'round_of_16', bracketOrder: 2, homeTeamId: 't8', awayTeamId: 't9', winnerTeamId: null, scheduledAt: null, status: 'scheduled' },
        { id: 'r16-3', stage: 'round_of_16', bracketOrder: 3, homeTeamId: 't4', awayTeamId: 't13', winnerTeamId: null, scheduledAt: null, status: 'scheduled' },
        { id: 'r16-4', stage: 'round_of_16', bracketOrder: 4, homeTeamId: 't5', awayTeamId: 't12', winnerTeamId: null, scheduledAt: null, status: 'scheduled' },
        { id: 'r16-5', stage: 'round_of_16', bracketOrder: 5, homeTeamId: 't2', awayTeamId: 't15', winnerTeamId: null, scheduledAt: null, status: 'scheduled' },
        { id: 'r16-6', stage: 'round_of_16', bracketOrder: 6, homeTeamId: 't7', awayTeamId: 't10', winnerTeamId: null, scheduledAt: null, status: 'scheduled' },
        { id: 'r16-7', stage: 'round_of_16', bracketOrder: 7, homeTeamId: 't3', awayTeamId: 't14', winnerTeamId: null, scheduledAt: null, status: 'scheduled' },
        { id: 'r16-8', stage: 'round_of_16', bracketOrder: 8, homeTeamId: 't6', awayTeamId: 't11', winnerTeamId: null, scheduledAt: null, status: 'scheduled' },
        // Quarter-finals (4 matches, one pre-filled by BYE)
        { id: 'qf-1', stage: 'quarter_final', bracketOrder: 1, homeTeamId: 't1', awayTeamId: null, winnerTeamId: null, scheduledAt: null, status: 'scheduled' },
        { id: 'qf-2', stage: 'quarter_final', bracketOrder: 2, homeTeamId: null, awayTeamId: null, winnerTeamId: null, scheduledAt: null, status: 'scheduled' },
        { id: 'qf-3', stage: 'quarter_final', bracketOrder: 3, homeTeamId: null, awayTeamId: null, winnerTeamId: null, scheduledAt: null, status: 'scheduled' },
        { id: 'qf-4', stage: 'quarter_final', bracketOrder: 4, homeTeamId: null, awayTeamId: null, winnerTeamId: null, scheduledAt: null, status: 'scheduled' },
        // Semi-finals
        { id: 'sf-1', stage: 'semi_final', bracketOrder: 1, homeTeamId: null, awayTeamId: null, winnerTeamId: null, scheduledAt: null, status: 'scheduled' },
        { id: 'sf-2', stage: 'semi_final', bracketOrder: 2, homeTeamId: null, awayTeamId: null, winnerTeamId: null, scheduledAt: null, status: 'scheduled' },
        // Final & 3rd place
        { id: 'fin', stage: 'final', bracketOrder: 1, homeTeamId: null, awayTeamId: null, winnerTeamId: null, scheduledAt: null, status: 'scheduled' },
        { id: '3rd', stage: 'third_place', bracketOrder: null, homeTeamId: null, awayTeamId: null, winnerTeamId: null, scheduledAt: null, status: 'scheduled' },
      ];

      const plan = S.scheduleKnockoutRounds(matches, base);
      expect(plan.some((p) => p.id === 'r16-1')).toBe(false); // BYE skipped
      expect(plan).toHaveLength(15);

      const byId = new Map(plan.map((p) => [p.id, p]));
      expect(byId.get('r16-2')!.date).toBe('2026-11-15');
      expect(byId.get('qf-1')!.date).toBe('2026-11-22');
      expect(byId.get('sf-1')!.date).toBe('2026-11-29');
      expect(byId.get('3rd')!.date).toBe('2026-12-06');
      expect(byId.get('fin')!.date).toBe('2026-12-06');
      expect(byId.get('3rd')!.time < byId.get('fin')!.time).toBe(true);
    });

    it('advances past already-scheduled earlier rounds when scheduling remaining rounds', () => {
      const matches: S.KnockoutMatchInput[] = [
        { id: 'qf-1', stage: 'quarter_final', bracketOrder: 1, homeTeamId: 't1', awayTeamId: 't2', winnerTeamId: null, scheduledAt: '2026-11-15T14:45:00.000Z', status: 'scheduled' },
        { id: 'sf-1', stage: 'semi_final', bracketOrder: 1, homeTeamId: null, awayTeamId: null, winnerTeamId: null, scheduledAt: null, status: 'scheduled' },
      ];
      const plan = S.scheduleKnockoutRounds(matches, base, { onlyUnscheduled: true });
      expect(plan).toHaveLength(1);
      expect(plan[0]).toMatchObject({ id: 'sf-1', date: '2026-11-22', time: '16:45' });
    });
  });
});
