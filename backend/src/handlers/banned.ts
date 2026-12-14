// Banned songs: the owner locks up to MAX_BANNED_SONGS tracks out of a round
// while it's still a draft. submitSong refuses them (with a playful message),
// so they never reach the playlist. Only the owner can read the list.

import type { Track } from "../domain/types.ts";
import { badRequest, notFound } from "../domain/errors.ts";
import { MAX_BANNED_SONGS, findBannedTrack } from "../domain/banned.ts";
import { requireOwnedLeague } from "./rounds.ts";
import { normalizeTrack } from "./submissions.ts";
import type { Deps } from "./leagues.ts";

async function ownedRound(deps: Deps, caller: string, leagueId: string, roundId: string) {
  await requireOwnedLeague(deps, caller, leagueId);
  const round = await deps.repo.getRound(roundId);
  if (!round || round.leagueId !== leagueId) throw notFound("That round doesn't exist.");
  return round;
}

/** Owner only: the round's banned songs, in any status. */
export async function getBannedSongs(deps: Deps, caller: string, leagueId: string, roundId: string): Promise<Track[]> {
  await ownedRound(deps, caller, leagueId, roundId);
  return deps.repo.getBannedTracks(roundId);
}

/** Owner only, draft rounds only: replace the banned list. Versions of a
 *  song already on the list are dropped, so it holds distinct songs. */
export async function setBannedSongs(
  deps: Deps,
  caller: string,
  leagueId: string,
  roundId: string,
  rawTracks: unknown,
): Promise<Track[]> {
  const round = await ownedRound(deps, caller, leagueId, roundId);
  if (round.status !== "draft") {
    throw badRequest("Banned songs are locked once the round opens for submissions.");
  }
  if (!Array.isArray(rawTracks)) throw badRequest("Send the banned songs as a list.");

  const tracks: Track[] = [];
  for (const raw of rawTracks) {
    const track = normalizeTrack(raw);
    if (!findBannedTrack(track, tracks)) tracks.push(track);
  }
  if (tracks.length > MAX_BANNED_SONGS) {
    throw badRequest(`You can ban up to ${MAX_BANNED_SONGS} songs per round.`);
  }
  await deps.repo.setBannedTracks(roundId, tracks);
  return tracks;
}
