// Scheduled tick (SLK-01): run the timed-league auto-advance on a clock.
//
// Timed leagues already advance on their own (progression.ts
// `autoAdvanceRound`), but only when something runs it: a league read, a
// submission or a ballot. Players never notice, because the app catches up the
// moment it's opened. Anything that has to happen AT a deadline does notice,
// though: a Slack "voting is open" announcement (SLK-03) would post whenever
// someone next opened the app, and a Shame Post warning (SLK-04) has to fire
// BEFORE a deadline, when nothing would otherwise run.
//
// This doesn't change how rounds advance. An EventBridge rule
// (infra/stack.ts) invokes `runTick` every few minutes. It calls the SAME
// `autoAdvanceRound` on every timed league's active round, so a deadline that
// passes with nobody in the app advances within one tick. The on-read advance
// stays as it is. The two paths can run at once safely: every advance writes
// through `updateRoundUnlessSettled`, and every reveal goes through one
// conditional `revealRoundOnce` / `revealPointsRoundOnce`, so a round is
// banked exactly once whichever path wins (BUG-04, HTH-07).
//
// Every active round is handed to `autoAdvanceRound`, not just ones with a
// passed deadline. It's a no-op when nothing is due, and it also catches the
// cases with no deadline at all: a head-to-head round where departures mid-
// voting leave nobody who can vote reveals on the next run.
//
// Finding the rounds: `getAllLeagues` (the same read the spectator browse
// list uses), then one rounds query per league. That read is a filtered Scan,
// so DynamoDB reads (and bills) the WHOLE table, every submission, ballot and
// notice item, to return the league META rows. At beta scale that's a few
// hundred KB every 10 minutes and costs pennies. As the table grows, add a
// sparse GSI keyed on the active round's next deadline and query only what's
// due.
//
// `hooks` is how later features ride the tick. They see every league's
// latest round, manual leagues and finished rounds included, and pick what
// they care about themselves: SLK-03 retries failed Slack posts (a results
// post lands on a revealed round), SLK-04's Shame Post checks timed
// deadlines. A hook that throws is logged in the summary and never stops the
// advance or the other leagues.

import type { League, Round, RoundStatus } from "../domain/types.ts";
import type { Deps } from "./leagues.ts";
import { latestRound } from "./leagues.ts";
import { autoAdvanceRound } from "./progression.ts";

/** Round phases a timed league advances out of. */
const ACTIVE: ReadonlySet<RoundStatus> = new Set(["submitting", "previewing", "voting"]);

/** Work a later feature does on every tick, per league, after the advance.
 *  `round` is the league's latest round as it stands after this tick's
 *  advance, in any status and in manual leagues too; `from` is its status
 *  before the advance (the same as `round.status` when nothing moved). */
export interface TickHook {
  name: string;
  run(deps: Deps, league: League, round: Round, ctx: { from: RoundStatus; now: Date }): Promise<void>;
}

export interface TickAdvance {
  leagueId: string;
  roundId: string;
  from: RoundStatus;
  to: RoundStatus;
}

export interface TickError {
  leagueId: string;
  /** Which step failed: the league's own advance, or a hook by name. */
  stage: string;
  message: string;
}

export interface TickSummary {
  /** Leagues looked at. */
  leaguesChecked: number;
  /** Timed leagues whose latest round was in a phase that can advance. */
  roundsChecked: number;
  advanced: TickAdvance[];
  errors: TickError[];
  durationMs: number;
}

export interface TickOptions {
  hooks?: readonly TickHook[];
  /** Clock seam for hooks (tests); the advance itself reads `Date.now()`. */
  now?: () => Date;
}

const isTimed = (league: League): boolean => league.progression === "timed" && Boolean(league.phaseDays);

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** One tick: advance every timed league's active round that is due, then run
 *  the hooks on every league's latest round. Leagues are handled one at a time (bounded DynamoDB load). One
 *  league failing is recorded in `errors` and the rest carry on. */
export async function runTick(deps: Deps, opts: TickOptions = {}): Promise<TickSummary> {
  const started = Date.now();
  const now = opts.now ?? (() => new Date());
  const hooks = opts.hooks ?? [];
  const summary: TickSummary = { leaguesChecked: 0, roundsChecked: 0, advanced: [], errors: [], durationMs: 0 };

  const leagues = await deps.repo.getAllLeagues();
  for (const league of leagues) {
    summary.leaguesChecked++;
    let round: Round | undefined;
    let from: RoundStatus;
    try {
      const current = latestRound(await deps.repo.getRoundsForLeague(league.id));
      if (!current) continue;
      from = current.status;
      round = current;
      if (isTimed(league) && ACTIVE.has(current.status)) {
        summary.roundsChecked++;
        round = await autoAdvanceRound(deps, league, current);
        if (round && round.status !== from) {
          summary.advanced.push({ leagueId: league.id, roundId: round.id, from, to: round.status });
        }
      }
    } catch (err) {
      summary.errors.push({ leagueId: league.id, stage: "advance", message: messageOf(err) });
      continue;
    }
    if (!round) continue;
    for (const hook of hooks) {
      try {
        await hook.run(deps, league, round, { from, now: now() });
      } catch (err) {
        summary.errors.push({ leagueId: league.id, stage: `hook:${hook.name}`, message: messageOf(err) });
      }
    }
  }

  summary.durationMs = Date.now() - started;
  return summary;
}
