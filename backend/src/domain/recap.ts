// Season recap (REC-01) — a finished league's revealed rounds gathered into one
// read-only picture: every revealed song with its result, every voter comment,
// who gave and received them. Pure, no I/O, no Node APIs (isomorphic like
// domain/matchups.ts, so the frontend mock builds its recap with this very
// function and the two payloads can't drift, as in BUG-07).
//
// Results are what the reveal banked, not a fresh count: a round's pinned tally
// (`pointsTally` for a standard round, BUG-18; `h2hTally` for a head-to-head
// one, HTH-07) is read when it exists, so the recap always agrees with the
// standings. A revealed round without a pin (seeded data, or one revealed before
// the pin existed) is re-tallied from its ballots, as GET results does.
//
// Which songs count:
//   - only revealed rounds (`revealed` / `complete`);
//   - a standard round with a pin counts the songs the reveal ranked (the pin
//     lists every one); a departed player's song there still ranked and scored,
//     so it stays, and its owner is flagged `departed`;
//   - a head-to-head round counts the songs its matchups carry. A player who
//     left before the reveal has their song withdrawn (the round's pinned
//     `h2hDeparted`), and it is left out; the bye's song is an exhibition and
//     comes with outcome `bye`.
// Only voters' `Ballot.comments` are comments. A submitter's own note rides on
// the song as `submitterNote` and is never counted. A voter's comment on their
// own song is ignored.
//
// Re-ranking a standard round here (`rankSubmissions`) uses the same tie-break
// as the results handler, which is left alone: points → distinct voters →
// title.
//
// Cost note: building this reads every round's submissions and ballots (one
// query each per round). Fine at beta size; a finished league is closed, so the
// payload could be cached or snapshotted later. Not built.

import type { Ballot, League, Round, Submission, Track } from "./types.ts";
import { leagueFormat } from "./types.ts";
import type { LeagueFormat, LeagueSettings } from "./types.ts";
import { deriveRoundMatchups, roundSettled } from "./matchups.ts";
import { rankSubmissions, resolveMatchups, settleMatchups, tallySongs } from "./rules.ts";
import type { SettledSide } from "./rules.ts";
import { sortStandings } from "./standings.ts";
import type { StandingTotals } from "./standings.ts";
import { awardBallots, computeAwards } from "./awards.ts";
import type { Award } from "./awards.ts";

export type { Award, AwardRef } from "./awards.ts";

export interface RecapUser {
  id: string;
  displayName: string;
}

/** A player's place on the final board, as the league page shows it. Only
 *  current members have one (the board lists members only). */
export interface RecapStanding {
  rank: number;
  points: number;
  wins: number;
  losses: number;
  draws: number;
}

/** A player in the season: everyone who submitted a song in a revealed round
 *  or left a comment on one. `departed` = no longer a member of the league. */
export interface RecapMember extends RecapUser {
  departed: boolean;
  standing?: RecapStanding;
  /** Not stored anywhere yet; the UI draws initials from the name. */
  avatarUrl?: string;
}

/** A revealed round, in round order. */
export interface RecapRound {
  roundId: string;
  roundNumber: number;
  theme: string;
}

interface RecapSongBase {
  roundId: string;
  roundNumber: number;
  roundTheme: string;
  /** The anchor awards and comments point at. */
  submissionId: string;
  submitter: RecapUser;
  track: Track;
  /** The submitter's own note about their pick, written at submit time. */
  submitterNote?: string;
}

/** A song of a standard (points) round. `points` is the net total. */
export interface RecapStandardSong extends RecapSongBase {
  points: number;
  pointsFor: number;
  pointsAgainst: number;
  rank: number;
  /** Distinct voters who gave it points. */
  distinctVoters: number;
}

/** How a head-to-head song's matchup ended, for the song's own player.
 *  `walkover` = won because the opponent had no song; `bye` = the exhibition. */
export type RecapOutcome = "win" | "loss" | "draw" | "walkover" | "bye";

/** A song of a head-to-head round. Votes are 0 outside a contest. */
export interface RecapHeadToHeadSong extends RecapSongBase {
  /** The other song in the matchup; absent for a walkover or the bye. */
  opponentSubmissionId?: string;
  votesFor: number;
  votesAgainst: number;
  outcome: RecapOutcome;
}

export type RecapSong = RecapStandardSong | RecapHeadToHeadSong;

export interface RecapComment {
  roundId: string;
  submissionId: string;
  voter: RecapUser;
  songSubmitterId: string;
  text: string;
}

export interface RecapCount {
  userId: string;
  count: number;
}

export interface SeasonRecap {
  /** `downvotePoolSize` is the anti-votes each voter had per round (0 = off). */
  league: { id: string; name: string; format: LeagueFormat; roundCount: number; downvotePoolSize: number };
  /** The revealed rounds, in round order. */
  rounds: RecapRound[];
  members: RecapMember[];
  songs: RecapSong[];
  comments: RecapComment[];
  commentStats: { given: RecapCount[]; received: RecapCount[] };
  awards: Award[];
}

/** One round with everything the recap reads from it. */
export interface RecapRoundInput {
  round: Round;
  submissions: readonly Submission[];
  ballots: readonly Ballot[];
}

export interface RecapInput {
  league: Pick<League, "id" | "name" | "format" | "roundCount" | "memberIds" | "h2hParticipants" | "h2hSalt"> & {
    settings?: Pick<LeagueSettings, "downvotePoolSize">;
  };
  rounds: readonly RecapRoundInput[];
  /** The league's standing rows (ex-members' too; only members make the board). */
  standings?: readonly StandingTotals[];
  /** Display names by user id; an id without one reads as itself. */
  names: Readonly<Record<string, string>>;
}

/** The league feed's "season recap is ready" row (REC-04): what a finished
 *  league's activity list starts with, exactly once. No author and no time,
 *  just a link to the recap. Built here so the API (`getLeagueDetail`) and
 *  the frontend mock return the very same row. */
export interface RecapFeedItem {
  id: "recap";
  kind: "recap";
  text: string;
  timeAgo: "";
  href: string;
}

export function recapFeedItem(leagueId: string): RecapFeedItem {
  return {
    id: "recap",
    kind: "recap",
    text: "🎉 Season recap is ready",
    timeAgo: "",
    href: `/leagues/${encodeURIComponent(leagueId)}/recap`,
  };
}

/** Every user id a recap may name — what the caller resolves names for. */
export function recapUserIds(rounds: readonly RecapRoundInput[]): string[] {
  const ids = new Set<string>();
  for (const r of rounds) {
    for (const s of r.submissions) ids.add(s.userId);
    for (const b of r.ballots) ids.add(b.voterId);
  }
  return [...ids];
}

export function buildSeasonRecap(input: RecapInput): SeasonRecap {
  const { league } = input;
  const format = leagueFormat(league);
  const user = (id: string): RecapUser => ({ id, displayName: input.names[id] ?? id });

  const revealed = input.rounds
    .filter((r) => roundSettled(r.round))
    .sort((a, b) => a.round.index - b.round.index);

  const songs: RecapSong[] = [];
  const comments: RecapComment[] = [];
  const submitters: string[] = [];
  for (const { round, submissions, ballots } of revealed) {
    const base = (sub: Submission): RecapSongBase => ({
      roundId: round.id,
      roundNumber: round.index,
      roundTheme: round.theme,
      submissionId: sub.id,
      submitter: user(sub.userId),
      track: sub.track,
      ...(sub.comment ? { submitterNote: sub.comment } : {}),
    });
    const roundSongs =
      format === "headToHead"
        ? headToHeadSongs(league, round, submissions, ballots, base)
        : standardSongs(round, submissions, ballots, base);
    songs.push(...roundSongs);

    const orderedBallots = [...ballots].sort(
      (a, b) => (a.castAt < b.castAt ? -1 : a.castAt > b.castAt ? 1 : 0) || (a.voterId < b.voterId ? -1 : 1),
    );
    for (const song of roundSongs) {
      for (const ballot of orderedBallots) {
        const text = ballot.comments?.[song.submissionId]?.trim();
        if (!text || ballot.voterId === song.submitter.id) continue;
        comments.push({
          roundId: round.id,
          submissionId: song.submissionId,
          voter: user(ballot.voterId),
          songSubmitterId: song.submitter.id,
          text,
        });
      }
    }
    // A withdrawn song's player still played the season.
    submitters.push(...submissions.map((s) => s.userId));
  }

  const memberIds = [...new Set([...submitters, ...songs.map((s) => s.submitter.id), ...comments.map((c) => c.voter.id)])];
  const current = new Set(league.memberIds);
  // The final board, ordered by the league's own standings rule (as the league
  // page does): current members only, rank = position.
  const board = sortStandings(
    format,
    (input.standings ?? []).filter((s) => current.has(s.userId)).map((s) => ({ ...s, displayName: user(s.userId).displayName })),
  );
  const standing = new Map<string, RecapStanding>(
    board.map((s, i) => [s.userId, { rank: i + 1, points: s.points, wins: s.wins, losses: s.losses, draws: s.draws }]),
  );
  const members: RecapMember[] = memberIds.map((id) => ({
    ...user(id),
    departed: !current.has(id),
    ...(standing.has(id) ? { standing: standing.get(id)! } : {}),
  }));

  const recap: SeasonRecap = {
    league: {
      id: league.id,
      name: league.name,
      format,
      roundCount: league.roundCount || revealed.length,
      downvotePoolSize: league.settings?.downvotePoolSize ?? 0,
    },
    rounds: revealed.map(({ round }) => ({ roundId: round.id, roundNumber: round.index, theme: round.theme })),
    members,
    songs,
    comments,
    commentStats: {
      given: countBy(comments.map((c) => c.voter.id)),
      received: countBy(comments.map((c) => c.songSubmitterId)),
    },
    awards: [],
  };
  // The per-voter ballots feed the awards here and go no further.
  return { ...recap, awards: computeAwards(recap, awardBallots(revealed)) };
}

/** Counts per user, biggest first; equal counts by user id so it is stable. */
function countBy(userIds: readonly string[]): RecapCount[] {
  const counts = new Map<string, number>();
  for (const id of userIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  return [...counts]
    .map(([userId, count]) => ({ userId, count }))
    .sort((a, b) => b.count - a.count || (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
}

/** A standard round's songs, ranked, from the pinned tally or a re-tally. */
function standardSongs(
  round: Round,
  submissions: readonly Submission[],
  ballots: readonly Ballot[],
  base: (sub: Submission) => RecapSongBase,
): RecapStandardSong[] {
  const pinned = round.pointsTally;
  const tally = pinned ?? tallySongs(submissions.map((s) => s.id), [...ballots]);
  const byId = new Map(tally.map((t) => [t.submissionId, t]));
  // With a pin the songs are the ones the reveal ranked.
  const counted = pinned ? submissions.filter((s) => byId.has(s.id)) : submissions;
  return rankSubmissions(
    counted.map((sub) => {
      const t = byId.get(sub.id);
      const pointsFor = t?.pointsFor ?? 0;
      const pointsAgainst = t?.pointsAgainst ?? 0;
      return {
        submissionId: sub.id,
        title: sub.track.title,
        points: pointsFor - pointsAgainst,
        distinctVoters: t?.distinctVoters ?? 0,
        sub,
      };
    }),
  ).map(({ sub, points, rank }) => {
    const t = byId.get(sub.id);
    return {
      ...base(sub),
      points,
      pointsFor: t?.pointsFor ?? 0,
      pointsAgainst: t?.pointsAgainst ?? 0,
      rank,
      distinctVoters: t?.distinctVoters ?? 0,
    };
  });
}

/** A head-to-head round's songs, in matchup order (a, then b), then the bye. */
function headToHeadSongs(
  league: RecapInput["league"],
  round: Round,
  submissions: readonly Submission[],
  ballots: readonly Ballot[],
  base: (sub: Submission) => RecapSongBase,
): RecapHeadToHeadSong[] {
  // A revealed round withdraws exactly the players its reveal pinned as departed.
  const set = deriveRoundMatchups(league, round, submissions);
  const settled = round.h2hTally ? resolveMatchups(set, round.h2hTally) : settleMatchups(set, ballots);

  const out: RecapHeadToHeadSong[] = [];
  for (const m of settled.matchups) {
    const side = (me: SettledSide, other: SettledSide): void => {
      if (!me.submission) return;
      const contest = m.outcome === "win" || m.outcome === "draw";
      const outcome: RecapOutcome =
        m.outcome === "draw"
          ? "draw"
          : m.outcome === "walkover"
            ? "walkover"
            : m.winnerUserId === me.userId
              ? "win"
              : "loss";
      out.push({
        ...base(me.submission),
        ...(other.submission ? { opponentSubmissionId: other.submission.id } : {}),
        votesFor: contest ? me.votes : 0,
        votesAgainst: contest ? other.votes : 0,
        outcome,
      });
    };
    side(m.a, m.b);
    side(m.b, m.a);
  }
  if (settled.bye?.submission) {
    out.push({ ...base(settled.bye.submission), votesFor: 0, votesAgainst: 0, outcome: "bye" });
  }
  return out;
}
