// Season recap handler (REC-01) — GET /leagues/:leagueId/recap. Loads every
// round's submissions and ballots (one read each per round) and hands them to
// the pure aggregator in domain/recap.ts. Everything in it is already public
// once each round is revealed; this collects it in one place.
//
// Who can read: members always; any signed-in user for a public league; a
// non-member of a private league gets 403. Until the league is finished (its
// final round revealed, `isLeagueFinished`) it answers 409. The visibility
// check comes first, so a private league's progress isn't revealed to
// outsiders. A timed league whose last phase just ran out finishes on the next
// league read (the lazy advance), which the page that links here has done.

import { conflict, forbidden, notFound } from "../domain/errors.ts";
import { buildSeasonRecap, recapUserIds } from "../domain/recap.ts";
import type { SeasonRecap } from "../domain/recap.ts";
import { isLeagueFinished } from "./leagues.ts";
import type { Deps } from "./leagues.ts";

const unique = <T>(items: readonly T[]): T[] => [...new Set(items)];

export async function getRecap(deps: Deps, caller: string, leagueId: string): Promise<SeasonRecap> {
  const league = await deps.repo.getLeague(leagueId);
  if (!league) throw notFound("That league doesn't exist.");
  if (!league.memberIds.includes(caller) && league.visibility !== "public") {
    throw forbidden("Only league members can see this league's recap.");
  }

  const rounds = await deps.repo.getRoundsForLeague(leagueId);
  if (!isLeagueFinished(league, rounds)) {
    throw conflict("The season recap is ready once the final round has been revealed.");
  }

  const read = await Promise.all(
    rounds.map(async (round) => {
      const [submissions, ballots] = await Promise.all([
        deps.repo.getSubmissionsForRound(round.id),
        deps.repo.getBallotsForRound(round.id),
      ]);
      return { round, submissions, ballots };
    }),
  );
  // The banked standings feed each member's place and the Champion award.
  const standings = await deps.repo.getStandings(leagueId);
  const ids = unique([...recapUserIds(read), ...standings.map((s) => s.userId)]);
  const names = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await deps.users.getDisplayName(id)])));
  return buildSeasonRecap({ league, rounds: read, standings, names });
}
