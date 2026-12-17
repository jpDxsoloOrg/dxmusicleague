// Season awards (REC-02) — fun, positive end-of-season awards computed from the
// season recap (domain/recap.ts). Pure and deterministic, no I/O, no Node APIs
// (isomorphic, so the frontend mock gets exactly the server's awards).
//
// Rules every award follows:
//   - Ties share the award: every player on the top score wins it, with no
//     arbitrary tie-break.
//   - Each award has a threshold; one nobody qualifies for is left out.
//   - Nothing shames anyone (no "worst song", no last place).
//   - A departed player can win the stats awards for what they did before they
//     left, but not Champion (the final board lists current members only) and
//     not Perfect Attendance.
//   - Format-specific awards only run for their format (Crowd Divider also needs
//     anti-votes switched on in the league's settings).
//   - Fixed order, Champion first.
//
// Per-voter detail (where a voter's points went, what they picked) lives in
// `AwardBallot`, which stays on the server and is never serialised: only the
// finished `Award[]` reaches the browser.

import type { Ballot } from "./types.ts";
import type { RecapHeadToHeadSong, RecapMember, RecapSong, RecapStandardSong, RecapUser, SeasonRecap } from "./recap.ts";

/** What an award points at, by id, so the page can link it to its proof. */
export interface AwardRef {
  submissionId?: string;
  roundId?: string;
}

export interface Award {
  id: string;
  title: string;
  emoji: string;
  blurb: string;
  /** More than one when players tie. */
  winners: RecapUser[];
  /** What earned it, e.g. "14 comments" or "+23 in Round 4". */
  stat: string;
  refs: AwardRef[];
}

/** One voter's ballot in a revealed round, reduced to what awards read. Server
 *  only — never part of the payload. */
export interface AwardBallot {
  roundId: string;
  voterId: string;
  /** submissionId -> points the voter gave it (positive only). Empty on a
   *  head-to-head ballot. */
  given: Record<string, number>;
  /** Head-to-head: the submission ids the voter picked to win. */
  picked: string[];
}

/** The ballots of the revealed rounds as `AwardBallot`s. */
export function awardBallots(rounds: ReadonlyArray<{ ballots: readonly Ballot[] }>): AwardBallot[] {
  return rounds.flatMap((r) =>
    r.ballots.map((b) => ({
      roundId: b.roundId,
      voterId: b.voterId,
      given: Object.fromEntries(Object.entries(b.allocations).filter(([, points]) => points > 0)),
      picked: Object.values(b.picks ?? {}),
    })),
  );
}

// Thresholds: below these an award isn't given.
const MIN_ROUNDS_WON = 2;
const MIN_BLOWOUT_MARGIN = 2; // votes
const MAX_CLOSE_MARGIN = 1; // votes
const MIN_SPREAD_SONGS = 2;
const MIN_TASTEMAKER_PICKS = 3;
const TASTEMAKER_SHARE = 2 / 3;
const TOP_FINISH = 3;

const isStandard = (s: RecapSong): s is RecapStandardSong => "rank" in s;
const isHeadToHead = (s: RecapSong): s is RecapHeadToHeadSong => "outcome" in s;

/** The items on the extreme score (all of them on a tie); none for no items. */
function extreme<T>(items: readonly T[], score: (item: T) => number, want: "max" | "min"): T[] {
  if (items.length === 0) return [];
  const target = (want === "max" ? Math.max : Math.min)(...items.map(score));
  return items.filter((item) => score(item) === target);
}

const unique = <T>(items: readonly T[]): T[] => [...new Set(items)];
const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;
const roundsLabel = (numbers: readonly number[]): string => {
  const sorted = unique(numbers).sort((a, b) => a - b);
  return sorted.length === 1 ? `Round ${sorted[0]}` : `Rounds ${sorted.join(", ")}`;
};
const songRefs = (songs: readonly RecapSong[]): AwardRef[] =>
  songs.map((s) => ({ submissionId: s.submissionId, roundId: s.roundId }));

type Info = Pick<Award, "id" | "title" | "emoji" | "blurb">;

/** An award for `userIds` (members of the recap only, once each, in member
 *  order), or nothing when none of them resolves. */
function give(recap: SeasonRecap, info: Info, userIds: readonly string[], stat: string, refs: AwardRef[] = []): Award[] {
  const wanted = new Set(userIds);
  const winners = recap.members.filter((m) => wanted.has(m.id)).map(({ id, displayName }) => ({ id, displayName }));
  return winners.length === 0 ? [] : [{ ...info, winners, stat, refs }];
}

export function computeAwards(recap: SeasonRecap, ballots: readonly AwardBallot[]): Award[] {
  const headToHead = recap.league.format === "headToHead";
  const std = recap.songs.filter(isStandard);
  const h2h = recap.songs.filter(isHeadToHead);
  return [
    ...champion(recap, headToHead),
    ...mostComments(recap, "given"),
    ...mostComments(recap, "received"),
    ...songOfTheSeason(recap, std, h2h),
    ...roundCrusher(recap, std, h2h),
    ...(headToHead ? [] : steadyHand(recap, std)),
    ...(headToHead ? blowout(recap, h2h) : []),
    ...(headToHead ? closeCall(recap, h2h) : []),
    ...(!headToHead && recap.league.downvotePoolSize > 0 ? crowdDivider(recap, std) : []),
    ...(headToHead ? [] : spreadsTheLove(recap, ballots)),
    ...perfectAttendance(recap, ballots),
    ...tastemaker(recap, ballots),
  ];
}

// ---- both formats ------------------------------------------------------------

/** Top of the final board, as `buildSeasonRecap` ranked it with the league's own
 *  standings order (`sortStandings`). Players level on the board's own measure
 *  (points; wins and losses) share it. */
function champion(recap: SeasonRecap, headToHead: boolean): Award[] {
  const board = recap.members.filter((m): m is RecapMember & { standing: NonNullable<RecapMember["standing"]> } => !!m.standing);
  const top = board.find((m) => m.standing.rank === 1);
  if (!top) return [];
  const t = top.standing;
  if (headToHead ? t.wins < 1 : t.points < 1) return [];
  const level = board.filter((m) =>
    headToHead ? m.standing.wins === t.wins && m.standing.losses === t.losses : m.standing.points === t.points,
  );
  return give(
    recap,
    { id: "champion", title: "Champion", emoji: "🏆", blurb: "Finished on top of the final standings." },
    level.map((m) => m.id),
    headToHead ? `${t.wins}–${t.losses}–${t.draws}` : plural(t.points, "point"),
  );
}

function mostComments(recap: SeasonRecap, kind: "given" | "received"): Award[] {
  const info: Info =
    kind === "given"
      ? { id: "chatterbox", title: "Chatterbox", emoji: "💬", blurb: "Left the most comments on other people's songs." }
      : { id: "conversation-starter", title: "Conversation Starter", emoji: "🔥", blurb: "Got the most comments on their songs." };
  const top = extreme(recap.commentStats[kind].filter((c) => c.count >= 1), (c) => c.count, "max");
  return give(recap, info, top.map((c) => c.userId), plural(top[0]?.count ?? 0, "comment"));
}

/** Standard: the highest net score a song earned in a round. Head-to-head: the
 *  most votes a song won a matchup by (the widest margin is Biggest Blowout). */
function songOfTheSeason(recap: SeasonRecap, std: RecapStandardSong[], h2h: RecapHeadToHeadSong[]): Award[] {
  const info: Info = {
    id: "song-of-the-season",
    title: "Song of the Season",
    emoji: "🎯",
    blurb: "Picked the single best-scoring song of the season.",
  };
  if (recap.league.format === "headToHead") {
    const wins = extreme(h2h.filter((s) => s.outcome === "win"), (s) => s.votesFor, "max");
    if (wins.length === 0) return [];
    return give(
      recap,
      info,
      wins.map((s) => s.submitter.id),
      `${plural(wins[0]!.votesFor, "vote")} in ${roundsLabel(wins.map((s) => s.roundNumber))}`,
      songRefs(wins),
    );
  }
  const best = extreme(std, (s) => s.points, "max");
  if (best.length === 0 || best[0]!.points < 1) return [];
  return give(
    recap,
    info,
    best.map((s) => s.submitter.id),
    `+${best[0]!.points} in ${roundsLabel(best.map((s) => s.roundNumber))}`,
    songRefs(best),
  );
}

/** Standard: the top-scoring song of a round wins it, level scores sharing it.
 *  Head-to-head: a round is won with a matchup win (a walkover isn't earned). */
function roundCrusher(recap: SeasonRecap, std: RecapStandardSong[], h2h: RecapHeadToHeadSong[]): Award[] {
  const headToHead = recap.league.format === "headToHead";
  const won: Array<{ userId: string; roundId: string }> = [];
  if (headToHead) {
    for (const s of h2h) if (s.outcome === "win") won.push({ userId: s.submitter.id, roundId: s.roundId });
  } else {
    for (const round of recap.rounds) {
      const songs = std.filter((s) => s.roundId === round.roundId);
      const top = extreme(songs, (s) => s.points, "max").filter((s) => s.points > 0);
      for (const userId of unique(top.map((s) => s.submitter.id))) won.push({ userId, roundId: round.roundId });
    }
  }
  const counts = unique(won.map((w) => w.userId)).map((userId) => ({
    userId,
    rounds: won.filter((w) => w.userId === userId).map((w) => w.roundId),
  }));
  const top = extreme(counts.filter((c) => c.rounds.length >= MIN_ROUNDS_WON), (c) => c.rounds.length, "max");
  if (top.length === 0) return [];
  return give(
    recap,
    { id: "round-crusher", title: "Round Crusher", emoji: "👑", blurb: headToHead ? "Won the most matchups." : "Came first in the most rounds." },
    top.map((c) => c.userId),
    `${plural(top[0]!.rounds.length, headToHead ? "matchup" : "round")} won`,
    unique(top.flatMap((c) => c.rounds)).map((roundId) => ({ roundId })),
  );
}

/** Submitted and voted in every revealed round (there must be more than one),
 *  and still in the league. */
function perfectAttendance(recap: SeasonRecap, ballots: readonly AwardBallot[]): Award[] {
  if (recap.rounds.length < 2) return [];
  const present = recap.members.filter(
    (m) =>
      !m.departed &&
      recap.rounds.every(
        (r) =>
          recap.songs.some((s) => s.roundId === r.roundId && s.submitter.id === m.id) &&
          ballots.some((b) => b.roundId === r.roundId && b.voterId === m.id),
      ),
  );
  return give(
    recap,
    { id: "perfect-attendance", title: "Perfect Attendance", emoji: "📅", blurb: "Submitted and voted in every single round." },
    present.map((m) => m.id),
    `${recap.rounds.length} of ${recap.rounds.length} rounds`,
  );
}

/** Whose ballots agreed most with how the rounds turned out: standard, the share
 *  of songs they gave points to that finished in a round's top three;
 *  head-to-head, the share of decided matchups where they picked the winner. */
function tastemaker(recap: SeasonRecap, ballots: readonly AwardBallot[]): Award[] {
  const headToHead = recap.league.format === "headToHead";
  const songs = new Map(recap.songs.map((s) => [s.submissionId, s]));
  const tally = new Map<string, { hits: number; total: number }>();
  for (const b of ballots) {
    const mine = tally.get(b.voterId) ?? { hits: 0, total: 0 };
    tally.set(b.voterId, mine);
    if (headToHead) {
      for (const id of b.picked) {
        const s = songs.get(id);
        if (!s || !isHeadToHead(s) || (s.outcome !== "win" && s.outcome !== "loss")) continue;
        mine.total += 1;
        if (s.outcome === "win") mine.hits += 1;
      }
    } else {
      for (const id of Object.keys(b.given)) {
        const s = songs.get(id);
        if (!s || !isStandard(s)) continue;
        mine.total += 1;
        if (s.rank <= TOP_FINISH) mine.hits += 1;
      }
    }
  }
  const eligible = [...tally]
    .map(([userId, t]) => ({ userId, ...t, share: t.total === 0 ? 0 : t.hits / t.total }))
    .filter((t) => t.total >= MIN_TASTEMAKER_PICKS && t.share >= TASTEMAKER_SHARE);
  const top = extreme(eligible, (t) => t.share, "max");
  if (top.length === 0) return [];
  return give(
    recap,
    { id: "tastemaker", title: "Tastemaker", emoji: "🔮", blurb: "Their votes agreed most with how the rounds turned out." },
    top.map((t) => t.userId),
    `${top[0]!.hits} of ${plural(top[0]!.total, "pick")} on the money`,
  );
}

// ---- standard only -----------------------------------------------------------

/** Best average finish; needs at least half the rounds (and two). A player with
 *  several songs in a round counts their best finish. */
function steadyHand(recap: SeasonRecap, std: RecapStandardSong[]): Award[] {
  const minRounds = Math.max(2, Math.ceil(recap.rounds.length / 2));
  const finishes = new Map<string, number[]>();
  for (const round of recap.rounds) {
    const mine = new Map<string, number>();
    for (const s of std.filter((x) => x.roundId === round.roundId)) {
      mine.set(s.submitter.id, Math.min(mine.get(s.submitter.id) ?? Infinity, s.rank));
    }
    for (const [userId, rank] of mine) finishes.set(userId, [...(finishes.get(userId) ?? []), rank]);
  }
  const averages = [...finishes]
    .filter(([, ranks]) => ranks.length >= minRounds)
    .map(([userId, ranks]) => ({ userId, rounds: ranks.length, average: ranks.reduce((a, b) => a + b, 0) / ranks.length }));
  const top = extreme(averages, (a) => a.average, "min");
  if (top.length === 0) return [];
  return give(
    recap,
    { id: "steady-hand", title: "Steady Hand", emoji: "📈", blurb: "Finished high up, round after round." },
    top.map((a) => a.userId),
    `average finish ${top[0]!.average.toFixed(1)} over ${plural(top[0]!.rounds, "round")}`,
  );
}

/** Only with anti-votes switched on (checked by the caller). */
function crowdDivider(recap: SeasonRecap, std: RecapStandardSong[]): Award[] {
  const against = unique(std.map((s) => s.submitter.id)).map((userId) => ({
    userId,
    count: std.filter((s) => s.submitter.id === userId).reduce((n, s) => n + s.pointsAgainst, 0),
  }));
  const top = extreme(against.filter((a) => a.count >= 1), (a) => a.count, "max");
  return give(
    recap,
    { id: "crowd-divider", title: "Crowd Divider", emoji: "🌶️", blurb: "Their songs split the room the most." },
    top.map((a) => a.userId),
    plural(top[0]?.count ?? 0, "anti-vote"),
  );
}

/** Gave points to the most different songs across the season. */
function spreadsTheLove(recap: SeasonRecap, ballots: readonly AwardBallot[]): Award[] {
  const given = unique(ballots.map((b) => b.voterId)).map((userId) => ({
    userId,
    songs: new Set(ballots.filter((b) => b.voterId === userId).flatMap((b) => Object.keys(b.given))).size,
  }));
  const top = extreme(given.filter((g) => g.songs >= MIN_SPREAD_SONGS), (g) => g.songs, "max");
  return give(
    recap,
    { id: "spreads-the-love", title: "Spreads the Love", emoji: "🤝", blurb: "Gave points to the most different songs." },
    top.map((g) => g.userId),
    `${top[0]?.songs ?? 0} different songs`,
  );
}

// ---- head-to-head only -------------------------------------------------------

interface Contest {
  roundNumber: number;
  /** The players, and for a decided matchup the winner's votes first. */
  winnerId?: string;
  playerIds: string[];
  votesFor: number;
  votesAgainst: number;
  songs: RecapHeadToHeadSong[];
}

/** Every matchup that was a contest (two songs, a win or a draw), once. */
function contests(h2h: RecapHeadToHeadSong[]): Contest[] {
  const byId = new Map(h2h.map((s) => [s.submissionId, s]));
  const seen = new Set<string>();
  const out: Contest[] = [];
  for (const s of h2h) {
    const opponent = s.opponentSubmissionId ? byId.get(s.opponentSubmissionId) : undefined;
    if (!opponent || s.outcome === "loss") continue; // the winner's side stands for the pair
    const key = [s.submissionId, opponent.submissionId].sort().join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      roundNumber: s.roundNumber,
      ...(s.outcome === "win" ? { winnerId: s.submitter.id } : {}),
      playerIds: [s.submitter.id, opponent.submitter.id],
      votesFor: s.votesFor,
      votesAgainst: s.votesAgainst,
      songs: [s, opponent],
    });
  }
  return out;
}

/** The widest margin of victory. */
function blowout(recap: SeasonRecap, h2h: RecapHeadToHeadSong[]): Award[] {
  const decided = contests(h2h).filter((c) => c.winnerId && c.votesFor - c.votesAgainst >= MIN_BLOWOUT_MARGIN);
  const top = extreme(decided, (c) => c.votesFor - c.votesAgainst, "max");
  if (top.length === 0) return [];
  return give(
    recap,
    { id: "biggest-blowout", title: "Biggest Blowout", emoji: "⚔️", blurb: "Won a matchup by the widest margin." },
    top.map((c) => c.winnerId!),
    `won by ${plural(top[0]!.votesFor - top[0]!.votesAgainst, "vote")} in ${roundsLabel(top.map((c) => c.roundNumber))}`,
    songRefs(top.flatMap((c) => c.songs)),
  );
}

/** The narrowest contest (a draw or a single vote); both players share it. */
function closeCall(recap: SeasonRecap, h2h: RecapHeadToHeadSong[]): Award[] {
  const close = contests(h2h).filter((c) => Math.abs(c.votesFor - c.votesAgainst) <= MAX_CLOSE_MARGIN);
  const top = extreme(close, (c) => Math.abs(c.votesFor - c.votesAgainst), "min");
  if (top.length === 0) return [];
  const margin = Math.abs(top[0]!.votesFor - top[0]!.votesAgainst);
  return give(
    recap,
    { id: "closest-call", title: "Closest Call", emoji: "😅", blurb: "Went the distance in the tightest matchup." },
    top.flatMap((c) => c.playerIds),
    `${margin === 0 ? "a draw" : "decided by 1 vote"} in ${roundsLabel(top.map((c) => c.roundNumber))}`,
    songRefs(top.flatMap((c) => c.songs)),
  );
}
