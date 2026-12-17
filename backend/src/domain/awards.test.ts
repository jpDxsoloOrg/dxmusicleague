// Season award tests (REC-02): every award's normal case, a tie, below its
// threshold (hidden) and a departed player; the format / settings gating; the
// fixed order; and the awards inside a recap built by `buildSeasonRecap`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { awardBallots, computeAwards } from "./awards.ts";
import type { Award, AwardBallot } from "./awards.ts";
import { buildSeasonRecap } from "./recap.ts";
import type { RecapHeadToHeadSong, RecapMember, RecapOutcome, RecapStandardSong, RecapStanding, SeasonRecap } from "./recap.ts";
import { DEFAULT_LEAGUE_SETTINGS } from "./types.ts";
import type { League, Round, Submission } from "./types.ts";

const track = { id: "t", provider: "mock" as const, providerTrackId: "t", title: "T", artists: ["X"] };

function member(id: string, opts: { departed?: boolean; standing?: Partial<RecapStanding> & { rank: number } } = {}): RecapMember {
  const standing = opts.standing && { points: 0, wins: 0, losses: 0, draws: 0, ...opts.standing };
  return { id, displayName: id.toUpperCase(), departed: opts.departed ?? false, ...(standing ? { standing } : {}) };
}

let n = 0;
function stdSong(round: number, userId: string, points: number, rank: number, against = 0): RecapStandardSong {
  return {
    roundId: `r${round}`, roundNumber: round, roundTheme: `Theme ${round}`, submissionId: `s${++n}`,
    submitter: { id: userId, displayName: userId.toUpperCase() }, track,
    points, pointsFor: points + against, pointsAgainst: against, rank, distinctVoters: 1,
  };
}
function h2hSong(round: number, userId: string, outcome: RecapOutcome, votesFor: number, votesAgainst: number, opponent?: string): RecapHeadToHeadSong {
  return {
    roundId: `r${round}`, roundNumber: round, roundTheme: `Theme ${round}`, submissionId: `h${++n}`,
    submitter: { id: userId, displayName: userId.toUpperCase() }, track,
    ...(opponent ? { opponentSubmissionId: opponent } : {}), votesFor, votesAgainst, outcome,
  };
}
/** Both sides of one contest; `a` is the winner when decided. */
function contest(round: number, a: string, b: string, votesA: number, votesB: number): RecapHeadToHeadSong[] {
  const sa = h2hSong(round, a, votesA > votesB ? "win" : votesA === votesB ? "draw" : "loss", votesA, votesB);
  const sb = h2hSong(round, b, votesB > votesA ? "win" : votesA === votesB ? "draw" : "loss", votesB, votesA, sa.submissionId);
  sa.opponentSubmissionId = sb.submissionId;
  return [sa, sb];
}

function recapOf(
  format: "standard" | "headToHead",
  members: RecapMember[],
  songs: Array<RecapStandardSong | RecapHeadToHeadSong>,
  extra: { given?: Array<[string, number]>; received?: Array<[string, number]>; downvotePoolSize?: number } = {},
): SeasonRecap {
  const rounds = [...new Set(songs.map((s) => s.roundNumber))].sort((a, b) => a - b);
  const count = (rows: Array<[string, number]> = []) => rows.map(([userId, c]) => ({ userId, count: c }));
  return {
    league: { id: "lg", name: "L", format, roundCount: rounds.length, downvotePoolSize: extra.downvotePoolSize ?? 0 },
    rounds: rounds.map((r) => ({ roundId: `r${r}`, roundNumber: r, theme: `Theme ${r}` })),
    members, songs, comments: [],
    commentStats: { given: count(extra.given), received: count(extra.received) },
    awards: [],
  };
}

const vote = (roundNumber: number, voterId: string, given: Record<string, number> = {}, picked: string[] = []): AwardBallot => ({
  roundId: `r${roundNumber}`, voterId, given, picked,
});

function find(awards: Award[], id: string): Award | undefined {
  return awards.find((a) => a.id === id);
}
const winnerIds = (awards: Award[], id: string): string[] | undefined => find(awards, id)?.winners.map((w) => w.id);

// ---- Champion ----------------------------------------------------------------

test("Champion: the top of the standings, first in the list", () => {
  const recap = recapOf("standard", [member("a", { standing: { rank: 2, points: 5 } }), member("b", { standing: { rank: 1, points: 9 } })], [stdSong(1, "a", 5, 2), stdSong(1, "b", 9, 1)]);
  const awards = computeAwards(recap, []);
  assert.equal(awards[0]!.id, "champion");
  assert.deepEqual(winnerIds(awards, "champion"), ["b"]);
  assert.equal(find(awards, "champion")!.stat, "9 points");
});

test("Champion: players level on points share it", () => {
  const recap = recapOf("standard", [member("a", { standing: { rank: 1, points: 7 } }), member("b", { standing: { rank: 2, points: 7 } }), member("c", { standing: { rank: 3, points: 2 } })], []);
  assert.deepEqual(winnerIds(computeAwards(recap, []), "champion"), ["a", "b"]);
});

test("Champion: head-to-head shares on wins and losses; draws don't split it", () => {
  const recap = recapOf("headToHead", [
    member("a", { standing: { rank: 1, wins: 3, losses: 1, draws: 0 } }),
    member("b", { standing: { rank: 2, wins: 3, losses: 1, draws: 2 } }),
    member("c", { standing: { rank: 3, wins: 2, losses: 2, draws: 0 } }),
  ], []);
  const champion = find(computeAwards(recap, []), "champion")!;
  assert.deepEqual(champion.winners.map((w) => w.id), ["a", "b"]);
  assert.equal(champion.stat, "3–1–0");
});

test("Champion: hidden with nobody on the board or nobody on a point", () => {
  assert.equal(find(computeAwards(recapOf("standard", [member("a")], []), []), "champion"), undefined);
  assert.equal(find(computeAwards(recapOf("standard", [member("a", { standing: { rank: 1, points: 0 } })], []), []), "champion"), undefined);
  assert.equal(find(computeAwards(recapOf("headToHead", [member("a", { standing: { rank: 1, wins: 0, draws: 2 } })], []), []), "champion"), undefined);
});

test("Champion: a departed player is off the board, so can't win it", () => {
  const recap = recapOf("standard", [member("a", { departed: true }), member("b", { standing: { rank: 1, points: 3 } })], []);
  assert.deepEqual(winnerIds(computeAwards(recap, []), "champion"), ["b"]);
});

// ---- Chatterbox / Conversation Starter -----------------------------------------

test("Chatterbox and Conversation Starter: the most given / received", () => {
  const recap = recapOf("standard", [member("a"), member("b")], [], { given: [["a", 4], ["b", 1]], received: [["b", 3], ["a", 1]] });
  const awards = computeAwards(recap, []);
  assert.deepEqual(winnerIds(awards, "chatterbox"), ["a"]);
  assert.equal(find(awards, "chatterbox")!.stat, "4 comments");
  assert.deepEqual(winnerIds(awards, "conversation-starter"), ["b"]);
  assert.equal(find(awards, "conversation-starter")!.stat, "3 comments");
});

test("Chatterbox: ties share, a single comment is singular", () => {
  const recap = recapOf("standard", [member("a"), member("b")], [], { given: [["a", 1], ["b", 1]], received: [["a", 2], ["b", 2]] });
  const awards = computeAwards(recap, []);
  assert.deepEqual(winnerIds(awards, "chatterbox"), ["a", "b"]);
  assert.equal(find(awards, "chatterbox")!.stat, "1 comment");
  assert.deepEqual(winnerIds(awards, "conversation-starter"), ["a", "b"]);
});

test("Chatterbox and Conversation Starter: hidden when there are no comments", () => {
  const awards = computeAwards(recapOf("standard", [member("a")], []), []);
  assert.equal(find(awards, "chatterbox"), undefined);
  assert.equal(find(awards, "conversation-starter"), undefined);
});

test("Chatterbox and Conversation Starter: a departed player keeps what they earned", () => {
  const recap = recapOf("standard", [member("a", { departed: true }), member("b")], [], { given: [["a", 5], ["b", 2]], received: [["a", 5]] });
  const awards = computeAwards(recap, []);
  assert.deepEqual(winnerIds(awards, "chatterbox"), ["a"]);
  assert.deepEqual(winnerIds(awards, "conversation-starter"), ["a"]);
});

// ---- Song of the Season ----------------------------------------------------------

test("Song of the Season (standard): the highest single-round score, with its proof", () => {
  const best = stdSong(2, "b", 12, 1);
  const recap = recapOf("standard", [member("a"), member("b")], [stdSong(1, "a", 8, 1), best]);
  const award = find(computeAwards(recap, []), "song-of-the-season")!;
  assert.deepEqual(award.winners.map((w) => w.id), ["b"]);
  assert.equal(award.stat, "+12 in Round 2");
  assert.deepEqual(award.refs, [{ submissionId: best.submissionId, roundId: "r2" }]);
});

test("Song of the Season (standard): tied songs share it, one winner listed once", () => {
  const recap = recapOf("standard", [member("a"), member("b")], [stdSong(1, "a", 8, 1), stdSong(2, "a", 8, 1), stdSong(3, "b", 8, 1)]);
  const award = find(computeAwards(recap, []), "song-of-the-season")!;
  assert.deepEqual(award.winners.map((w) => w.id), ["a", "b"]);
  assert.equal(award.stat, "+8 in Rounds 1, 2, 3");
  assert.equal(award.refs.length, 3);
});

test("Song of the Season (standard): hidden when no song scored above zero", () => {
  const recap = recapOf("standard", [member("a")], [stdSong(1, "a", 0, 1), stdSong(2, "a", -2, 1, 2)]);
  assert.equal(find(computeAwards(recap, []), "song-of-the-season"), undefined);
});

test("Song of the Season (standard): a departed player's song still counts", () => {
  const recap = recapOf("standard", [member("a", { departed: true }), member("b")], [stdSong(1, "a", 9, 1), stdSong(1, "b", 3, 2)]);
  assert.deepEqual(winnerIds(computeAwards(recap, []), "song-of-the-season"), ["a"]);
});

test("Song of the Season (head-to-head): the most votes a song won a matchup with", () => {
  const recap = recapOf("headToHead", [member("a"), member("b"), member("c"), member("d")], [...contest(1, "a", "b", 3, 1), ...contest(1, "c", "d", 4, 3)]);
  const award = find(computeAwards(recap, []), "song-of-the-season")!;
  assert.deepEqual(award.winners.map((w) => w.id), ["c"]);
  assert.equal(award.stat, "4 votes in Round 1");
});

test("Song of the Season (head-to-head): ties share; hidden with no decided matchup; departed can win", () => {
  const tied = recapOf("headToHead", [member("a"), member("b", { departed: true }), member("c"), member("d")], [...contest(1, "a", "c", 3, 1), ...contest(2, "b", "d", 3, 0)]);
  assert.deepEqual(winnerIds(computeAwards(tied, []), "song-of-the-season"), ["a", "b"]);
  const draws = recapOf("headToHead", [member("a"), member("b")], contest(1, "a", "b", 2, 2));
  assert.equal(find(computeAwards(draws, []), "song-of-the-season"), undefined);
});

// ---- Round Crusher ---------------------------------------------------------------

test("Round Crusher (standard): the most rounds won, with those rounds as refs", () => {
  const recap = recapOf("standard", [member("a"), member("b")], [
    stdSong(1, "a", 9, 1), stdSong(1, "b", 4, 2),
    stdSong(2, "a", 7, 1), stdSong(2, "b", 6, 2),
    stdSong(3, "b", 8, 1), stdSong(3, "a", 1, 2),
  ]);
  const award = find(computeAwards(recap, []), "round-crusher")!;
  assert.deepEqual(award.winners.map((w) => w.id), ["a"]);
  assert.equal(award.stat, "2 rounds won");
  assert.deepEqual(award.refs, [{ roundId: "r1" }, { roundId: "r2" }]);
});

test("Round Crusher (standard): level scores share a round, ties share the award", () => {
  const recap = recapOf("standard", [member("a"), member("b")], [
    stdSong(1, "a", 5, 1), stdSong(1, "b", 5, 2),
    stdSong(2, "a", 5, 1), stdSong(2, "b", 5, 2),
  ]);
  assert.deepEqual(winnerIds(computeAwards(recap, []), "round-crusher"), ["a", "b"]);
});

test("Round Crusher: hidden below two rounds won, and a zero-point round isn't won", () => {
  const recap = recapOf("standard", [member("a"), member("b")], [
    stdSong(1, "a", 9, 1), stdSong(1, "b", 4, 2),
    stdSong(2, "b", 7, 1), stdSong(2, "a", 6, 2),
    stdSong(3, "a", 0, 1), stdSong(3, "b", 0, 2),
  ]);
  assert.equal(find(computeAwards(recap, []), "round-crusher"), undefined);
});

test("Round Crusher (head-to-head): matchup wins count; a walkover doesn't; departed can win", () => {
  const walkover = h2hSong(3, "b", "walkover", 0, 0);
  const recap = recapOf("headToHead", [member("a", { departed: true }), member("b"), member("c")], [
    ...contest(1, "a", "b", 2, 1), ...contest(2, "a", "c", 3, 0), walkover,
  ]);
  const award = find(computeAwards(recap, []), "round-crusher")!;
  assert.deepEqual(award.winners.map((w) => w.id), ["a"]);
  assert.equal(award.stat, "2 matchups won");
});

test("Round Crusher (standard): a departed player keeps the rounds they won", () => {
  const recap = recapOf("standard", [member("a", { departed: true }), member("b")], [
    stdSong(1, "a", 9, 1), stdSong(1, "b", 4, 2),
    stdSong(2, "a", 7, 1), stdSong(2, "b", 6, 2),
    stdSong(3, "b", 8, 1),
  ]);
  assert.deepEqual(winnerIds(computeAwards(recap, []), "round-crusher"), ["a"]);
});

test("Round Crusher (head-to-head): equal matchup wins share it; one win each is hidden", () => {
  const tied = recapOf("headToHead", [member("a"), member("b"), member("c"), member("d")], [
    ...contest(1, "a", "b", 3, 1), ...contest(1, "c", "d", 2, 0),
    ...contest(2, "a", "d", 2, 1), ...contest(2, "c", "b", 4, 2),
  ]);
  const award = find(computeAwards(tied, []), "round-crusher")!;
  assert.deepEqual(award.winners.map((w) => w.id), ["a", "c"]);
  assert.equal(award.stat, "2 matchups won");
  const once = recapOf("headToHead", [member("a"), member("b"), member("c"), member("d")], [
    ...contest(1, "a", "b", 3, 1), ...contest(1, "c", "d", 2, 0),
  ]);
  assert.equal(find(computeAwards(once, []), "round-crusher"), undefined);
});

// ---- Steady Hand -----------------------------------------------------------------

test("Steady Hand: the best average finish, standard only", () => {
  // Finishes: a 2, 3, 1 (2.0); b 1, 1, 2 (1.3); c 3, 2, 3 (2.7).
  const songs = [
    stdSong(1, "b", 9, 1), stdSong(1, "a", 5, 2), stdSong(1, "c", 1, 3),
    stdSong(2, "b", 9, 1), stdSong(2, "c", 5, 2), stdSong(2, "a", 1, 3),
    stdSong(3, "a", 9, 1), stdSong(3, "b", 5, 2), stdSong(3, "c", 1, 3),
  ];
  const recap = recapOf("standard", [member("a"), member("b"), member("c")], songs);
  const award = find(computeAwards(recap, []), "steady-hand")!;
  assert.deepEqual(award.winners.map((w) => w.id), ["b"]);
  assert.equal(award.stat, "average finish 1.3 over 3 rounds");
});

test("Steady Hand: ties share; players below the minimum rounds are out", () => {
  const songs = [
    stdSong(1, "a", 9, 1), stdSong(1, "b", 5, 2), stdSong(1, "c", 8, 1),
    stdSong(2, "a", 5, 2), stdSong(2, "b", 9, 1),
    stdSong(3, "a", 9, 1), stdSong(3, "b", 5, 2),
  ];
  // c played one round of three (the minimum is two), so is out whatever the finish; a: 1, 2, 1 beats b: 2, 1, 2.
  const recap = recapOf("standard", [member("a"), member("b"), member("c")], songs);
  assert.deepEqual(winnerIds(computeAwards(recap, []), "steady-hand"), ["a"]);
  const level = recapOf("standard", [member("a"), member("b")], [
    stdSong(1, "a", 9, 1), stdSong(1, "b", 5, 2), stdSong(2, "b", 9, 1), stdSong(2, "a", 5, 2),
  ]);
  assert.deepEqual(winnerIds(computeAwards(level, []), "steady-hand"), ["a", "b"]);
});

test("Steady Hand: hidden when nobody played enough rounds; a departed player can win it", () => {
  const one = recapOf("standard", [member("a")], [stdSong(1, "a", 3, 1)]);
  assert.equal(find(computeAwards(one, []), "steady-hand"), undefined);
  const departed = recapOf("standard", [member("a", { departed: true }), member("b")], [
    stdSong(1, "a", 9, 1), stdSong(1, "b", 5, 2), stdSong(2, "a", 9, 1), stdSong(2, "b", 5, 2),
  ]);
  assert.deepEqual(winnerIds(computeAwards(departed, []), "steady-hand"), ["a"]);
});

// ---- Biggest Blowout / Closest Call ------------------------------------------------

test("Biggest Blowout: the widest margin of victory goes to the winner", () => {
  const recap = recapOf("headToHead", [member("a"), member("b"), member("c"), member("d")], [...contest(1, "a", "b", 5, 1), ...contest(2, "c", "d", 3, 2)]);
  const award = find(computeAwards(recap, []), "biggest-blowout")!;
  assert.deepEqual(award.winners.map((w) => w.id), ["a"]);
  assert.equal(award.stat, "won by 4 votes in Round 1");
  assert.equal(award.refs.length, 2);
});

test("Biggest Blowout: equal margins share; below two votes it is hidden; a departed winner counts", () => {
  const tied = recapOf("headToHead", [member("a"), member("b", { departed: true }), member("c"), member("d")], [...contest(1, "a", "c", 4, 1), ...contest(2, "b", "d", 3, 0)]);
  assert.deepEqual(winnerIds(computeAwards(tied, []), "biggest-blowout"), ["a", "b"]);
  const narrow = recapOf("headToHead", [member("a"), member("b")], contest(1, "a", "b", 2, 1));
  assert.equal(find(computeAwards(narrow, []), "biggest-blowout"), undefined);
});

test("Closest Call: both players of the narrowest contest share it", () => {
  const recap = recapOf("headToHead", [member("a"), member("b"), member("c"), member("d")], [...contest(1, "a", "b", 3, 2), ...contest(1, "c", "d", 5, 0)]);
  const award = find(computeAwards(recap, []), "closest-call")!;
  assert.deepEqual(award.winners.map((w) => w.id), ["a", "b"]);
  assert.equal(award.stat, "decided by 1 vote in Round 1");
});

test("Closest Call: a draw is the closest; ties between matchups share; wide margins are hidden; departed can win", () => {
  const draws = recapOf("headToHead", [member("a", { departed: true }), member("b"), member("c"), member("d")], [...contest(1, "a", "b", 2, 2), ...contest(2, "c", "d", 3, 3)]);
  const award = find(computeAwards(draws, []), "closest-call")!;
  assert.deepEqual(award.winners.map((w) => w.id), ["a", "b", "c", "d"]);
  assert.equal(award.stat, "a draw in Rounds 1, 2");
  const wide = recapOf("headToHead", [member("a"), member("b")], contest(1, "a", "b", 5, 1));
  assert.equal(find(computeAwards(wide, []), "closest-call"), undefined);
});

// ---- Crowd Divider -------------------------------------------------------------------

test("Crowd Divider: the most anti-votes received, only when anti-votes are on", () => {
  const songs = [stdSong(1, "a", 3, 1, 3), stdSong(1, "b", 2, 2, 1)];
  const on = computeAwards(recapOf("standard", [member("a"), member("b")], songs, { downvotePoolSize: 2 }), []);
  assert.deepEqual(winnerIds(on, "crowd-divider"), ["a"]);
  assert.equal(find(on, "crowd-divider")!.stat, "3 anti-votes");
  const off = computeAwards(recapOf("standard", [member("a"), member("b")], songs, { downvotePoolSize: 0 }), []);
  assert.equal(find(off, "crowd-divider"), undefined);
});

test("Crowd Divider: ties share; hidden with no anti-votes; a departed player can win it", () => {
  const tied = recapOf("standard", [member("a", { departed: true }), member("b")], [stdSong(1, "a", 3, 1, 2), stdSong(1, "b", 2, 2, 2)], { downvotePoolSize: 1 });
  assert.deepEqual(winnerIds(computeAwards(tied, []), "crowd-divider"), ["a", "b"]);
  const none = recapOf("standard", [member("a")], [stdSong(1, "a", 3, 1)], { downvotePoolSize: 1 });
  assert.equal(find(computeAwards(none, []), "crowd-divider"), undefined);
});

// ---- Spreads the Love -------------------------------------------------------------------

test("Spreads the Love: the most different songs given points to", () => {
  const recap = recapOf("standard", [member("a"), member("b")], []);
  const ballots = [
    vote(1, "a", { s1: 3, s2: 3, s3: 4 }), vote(2, "a", { s4: 5 }),
    vote(1, "b", { s1: 5, s2: 5 }), vote(2, "b", { s1: 2 }),
  ];
  const award = find(computeAwards(recap, ballots), "spreads-the-love")!;
  assert.deepEqual(award.winners.map((w) => w.id), ["a"]);
  assert.equal(award.stat, "4 different songs");
});

test("Spreads the Love: ties share; one song is below the threshold; a departed voter can win", () => {
  const recap = recapOf("standard", [member("a", { departed: true }), member("b")], []);
  const tied = [vote(1, "a", { s1: 5, s2: 5 }), vote(1, "b", { s1: 5, s3: 5 })];
  assert.deepEqual(winnerIds(computeAwards(recap, tied), "spreads-the-love"), ["a", "b"]);
  assert.equal(find(computeAwards(recap, [vote(1, "a", { s1: 10 })]), "spreads-the-love"), undefined);
});

test("Spreads the Love: not a head-to-head award", () => {
  const recap = recapOf("headToHead", [member("a")], []);
  assert.equal(find(computeAwards(recap, [vote(1, "a", { s1: 1, s2: 1, s3: 1 })]), "spreads-the-love"), undefined);
});

// ---- Perfect Attendance -----------------------------------------------------------------

test("Perfect Attendance: submitted and voted in every round", () => {
  const recap = recapOf("standard", [member("a"), member("b")], [
    stdSong(1, "a", 1, 1), stdSong(1, "b", 1, 2), stdSong(2, "a", 1, 1), stdSong(2, "b", 1, 2),
  ]);
  const ballots = [vote(1, "a"), vote(2, "a"), vote(1, "b")];
  const award = find(computeAwards(recap, ballots), "perfect-attendance")!;
  assert.deepEqual(award.winners.map((w) => w.id), ["a"]);
  assert.equal(award.stat, "2 of 2 rounds");
});

test("Perfect Attendance: everyone who was there shares it; hidden for a single round or no-one", () => {
  const songs = [stdSong(1, "a", 1, 1), stdSong(1, "b", 1, 2), stdSong(2, "a", 1, 1), stdSong(2, "b", 1, 2)];
  const recap = recapOf("standard", [member("a"), member("b")], songs);
  const all = [vote(1, "a"), vote(2, "a"), vote(1, "b"), vote(2, "b")];
  assert.deepEqual(winnerIds(computeAwards(recap, all), "perfect-attendance"), ["a", "b"]);
  assert.equal(find(computeAwards(recap, []), "perfect-attendance"), undefined);
  const single = recapOf("standard", [member("a")], [stdSong(1, "a", 1, 1)]);
  assert.equal(find(computeAwards(single, [vote(1, "a")]), "perfect-attendance"), undefined);
});

test("Perfect Attendance: a departed player never wins it, a missing song or ballot rules you out", () => {
  const songs = [stdSong(1, "a", 1, 1), stdSong(1, "b", 1, 2), stdSong(2, "a", 1, 1), stdSong(2, "b", 1, 2), stdSong(2, "c", 1, 3)];
  const recap = recapOf("standard", [member("a", { departed: true }), member("b"), member("c")], songs);
  const ballots = ["a", "b", "c"].flatMap((id) => [vote(1, id), vote(2, id)]);
  // c has no song in round 1.
  assert.deepEqual(winnerIds(computeAwards(recap, ballots), "perfect-attendance"), ["b"]);
});

// ---- Tastemaker ---------------------------------------------------------------------------

test("Tastemaker (standard): the best share of points that landed on top-three songs", () => {
  const songs = [stdSong(1, "a", 9, 1), stdSong(1, "b", 5, 2), stdSong(1, "c", 3, 3), stdSong(1, "d", 1, 4)];
  const recap = recapOf("standard", [member("a"), member("b"), member("c"), member("d")], songs);
  const [s1, s2, s3, s4] = songs.map((s) => s.submissionId) as [string, string, string, string];
  const ballots = [vote(1, "a", { [s2]: 4, [s3]: 3, [s1]: 3 }), vote(1, "b", { [s4]: 5, [s3]: 3, [s1]: 2 })];
  const award = find(computeAwards(recap, ballots), "tastemaker")!;
  assert.deepEqual(award.winners.map((w) => w.id), ["a"]);
  assert.equal(award.stat, "3 of 3 picks on the money");
});

test("Tastemaker: ties share; hidden below three picks or two-thirds; a departed voter can win", () => {
  const songs = [stdSong(1, "a", 9, 1), stdSong(1, "b", 5, 2), stdSong(1, "c", 3, 3), stdSong(1, "d", 1, 4), stdSong(1, "e", 0, 5)];
  const [s1, s2, s3, s4, s5] = songs.map((s) => s.submissionId) as [string, string, string, string, string];
  const recap = recapOf("standard", [member("a", { departed: true }), member("b"), member("c")], songs);
  const tied = [vote(1, "a", { [s1]: 1, [s2]: 1, [s3]: 1 }), vote(1, "b", { [s1]: 1, [s2]: 1, [s3]: 1 })];
  assert.deepEqual(winnerIds(computeAwards(recap, tied), "tastemaker"), ["a", "b"]);
  assert.equal(find(computeAwards(recap, [vote(1, "a", { [s1]: 1, [s2]: 1 })]), "tastemaker"), undefined);
  const misses = [vote(1, "a", { [s4]: 1, [s5]: 1, [s1]: 1 }), vote(1, "b", { [s4]: 1, [s5]: 1, [s3]: 1 })];
  assert.equal(find(computeAwards(recap, misses), "tastemaker"), undefined);
});

test("Tastemaker (head-to-head): picked the matchup winners; draws don't count", () => {
  const m1 = contest(1, "a", "b", 3, 1);
  const m2 = contest(2, "c", "d", 2, 1);
  const m3 = contest(3, "a", "c", 2, 2);
  const m4 = contest(3, "b", "d", 1, 2);
  const recap = recapOf("headToHead", [member("a"), member("b"), member("c"), member("d")], [...m1, ...m2, ...m3, ...m4]);
  const winnerOf = (pair: RecapHeadToHeadSong[]) => pair.find((s) => s.outcome === "win")!.submissionId;
  const loserOf = (pair: RecapHeadToHeadSong[]) => pair.find((s) => s.outcome === "loss")!.submissionId;
  const ballots = [
    vote(1, "x", {}, [winnerOf(m1), winnerOf(m2), winnerOf(m4), m3[0]!.submissionId]),
    vote(1, "y", {}, [winnerOf(m1), loserOf(m2), loserOf(m4)]),
  ];
  const award = find(computeAwards(recap, ballots), "tastemaker");
  // x only has members in the recap for display; x isn't one, so nobody is named.
  assert.equal(award, undefined);
  const named = recapOf("headToHead", [member("x"), member("y"), member("a"), member("b"), member("c"), member("d")], [...m1, ...m2, ...m3, ...m4]);
  const found = find(computeAwards(named, ballots), "tastemaker")!;
  assert.deepEqual(found.winners.map((w) => w.id), ["x"]);
  assert.equal(found.stat, "3 of 3 picks on the money");
});

test("Tastemaker (head-to-head): ties share; hidden below three picks or two-thirds; a departed voter can win", () => {
  const m1 = contest(1, "a", "b", 3, 1);
  const m2 = contest(1, "c", "d", 2, 1);
  const m3 = contest(2, "a", "c", 2, 0);
  const songs = [...m1, ...m2, ...m3];
  const winnerOf = (pair: RecapHeadToHeadSong[]) => pair.find((s) => s.outcome === "win")!.submissionId;
  const loserOf = (pair: RecapHeadToHeadSong[]) => pair.find((s) => s.outcome === "loss")!.submissionId;
  const recap = recapOf("headToHead", [member("x", { departed: true }), member("y"), member("a"), member("b"), member("c"), member("d")], songs);
  const allRight = [winnerOf(m1), winnerOf(m2), winnerOf(m3)];

  const tied = [vote(1, "x", {}, allRight), vote(1, "y", {}, allRight)];
  assert.deepEqual(winnerIds(computeAwards(recap, tied), "tastemaker"), ["x", "y"]);

  const twoPicks = [vote(1, "y", {}, [winnerOf(m1), winnerOf(m2)])];
  assert.equal(find(computeAwards(recap, twoPicks), "tastemaker"), undefined);

  const oneInThree = [vote(1, "y", {}, [winnerOf(m1), loserOf(m2), loserOf(m3)])];
  assert.equal(find(computeAwards(recap, oneInThree), "tastemaker"), undefined);
});

// ---- gating, order, no shaming ----------------------------------------------------------

test("format gating: standard-only and head-to-head-only awards never cross over", () => {
  const standardOnly = ["steady-hand", "crowd-divider", "spreads-the-love"];
  const h2hOnly = ["biggest-blowout", "closest-call"];

  const std = recapOf("standard", [member("a"), member("b")], [
    stdSong(1, "a", 6, 1, 2), stdSong(1, "b", 3, 2), stdSong(2, "a", 6, 1, 2), stdSong(2, "b", 3, 2),
  ], { downvotePoolSize: 2 });
  const stdIds = computeAwards(std, [vote(1, "a", { x: 1, y: 1 }), vote(1, "b", { x: 1, y: 1 })]).map((a) => a.id);
  for (const id of standardOnly) assert.ok(stdIds.includes(id), id);
  for (const id of h2hOnly) assert.ok(!stdIds.includes(id), id);

  const h2h = recapOf("headToHead", [member("a"), member("b"), member("c"), member("d")], [...contest(1, "a", "b", 5, 0), ...contest(1, "c", "d", 2, 2)], { downvotePoolSize: 2 });
  const h2hIds = computeAwards(h2h, [vote(1, "a", { x: 1, y: 1 })]).map((a) => a.id);
  for (const id of h2hOnly) assert.ok(h2hIds.includes(id), id);
  for (const id of standardOnly) assert.ok(!h2hIds.includes(id), id);
});

test("settings gating: Crowd Divider needs anti-votes switched on", () => {
  const songs = [stdSong(1, "a", 3, 1, 2), stdSong(1, "b", 1, 2)];
  const ids = (pool: number) => computeAwards(recapOf("standard", [member("a"), member("b")], songs, { downvotePoolSize: pool }), []).map((a) => a.id);
  assert.ok(ids(1).includes("crowd-divider"));
  assert.ok(!ids(0).includes("crowd-divider"));
});

test("awards come in a fixed order with Champion first, and each carries its display fields", () => {
  const songs = [
    stdSong(1, "a", 9, 1, 1), stdSong(1, "b", 4, 2), stdSong(2, "a", 9, 1), stdSong(2, "b", 4, 2),
  ];
  const [s1, s2] = [songs[0]!.submissionId, songs[1]!.submissionId];
  const recap = recapOf("standard", [member("a", { standing: { rank: 1, points: 18 } }), member("b", { standing: { rank: 2, points: 8 } })], songs, {
    given: [["a", 2]], received: [["b", 2]], downvotePoolSize: 1,
  });
  const ballots = ["a", "b"].flatMap((id) => [vote(1, id, { [s1]: 1, [s2]: 1 }), vote(2, id, { [s1]: 1, [s2]: 1 })]);
  const awards = computeAwards(recap, ballots);
  assert.deepEqual(awards.map((a) => a.id), [
    "champion", "chatterbox", "conversation-starter", "song-of-the-season", "round-crusher",
    "steady-hand", "crowd-divider", "spreads-the-love", "perfect-attendance", "tastemaker",
  ]);
  for (const a of awards) {
    assert.ok(a.title && a.emoji && a.blurb && a.stat, a.id);
    assert.ok(a.winners.length >= 1, a.id);
  }
  // Same input, same answer.
  assert.deepEqual(computeAwards(recap, ballots), awards);
});

test("no shaming: every title and blurb is positive", () => {
  const recap = recapOf("headToHead", [member("a"), member("b")], contest(1, "a", "b", 5, 0));
  const text = computeAwards(recap, []).map((a) => `${a.title} ${a.blurb}`.toLowerCase()).join(" ");
  for (const word of ["worst", "last place", "bottom", "loser"]) assert.ok(!text.includes(word), word);
});

// ---- awardBallots and the recap ---------------------------------------------------------

test("awardBallots keeps positive points and the head-to-head picks only", () => {
  const out = awardBallots([{
    ballots: [{ roundId: "r1", voterId: "a", allocations: { s1: 4, s2: 0 }, downvotes: { s3: 1 }, picks: { "r1~M0": "s9" }, comments: { s1: "hi" }, castAt: "x" }],
  }]);
  assert.deepEqual(out, [{ roundId: "r1", voterId: "a", given: { s1: 4 }, picked: ["s9"] }]);
});

test("buildSeasonRecap fills in awards, and the ballots never appear in the payload", () => {
  const league: League = {
    id: "lg", name: "L", ownerId: "a", musicProvider: "mock", format: "standard",
    settings: { ...DEFAULT_LEAGUE_SETTINGS, downvotePoolSize: 1 }, memberIds: ["a", "b"],
    inviteCode: "X", visibility: "private", roundCount: 2, progression: "manual",
  };
  const round = (index: number): Round => ({ id: `r${index}`, leagueId: "lg", index, theme: `T${index}`, status: "revealed" });
  const sub = (id: string, roundId: string, userId: string): Submission => ({ id, roundId, userId, track });
  const ballot = (roundId: string, voterId: string, allocations: Record<string, number>) => ({ roundId, voterId, allocations, castAt: "2026-01-01T00:00:00.000Z" });
  const recap = buildSeasonRecap({
    league,
    rounds: [1, 2].map((i) => ({
      round: round(i),
      submissions: [sub(`a${i}`, `r${i}`, "a"), sub(`b${i}`, `r${i}`, "b")],
      ballots: [ballot(`r${i}`, "a", { [`b${i}`]: 5 }), ballot(`r${i}`, "b", { [`a${i}`]: 7 })],
    })),
    standings: [
      { userId: "a", points: 14, wins: 0, losses: 0, draws: 0 },
      { userId: "b", points: 10, wins: 0, losses: 0, draws: 0 },
    ],
    names: { a: "Ann", b: "Ben" },
  });
  assert.equal(recap.league.downvotePoolSize, 1);
  assert.deepEqual(recap.rounds.map((r) => r.roundNumber), [1, 2]);
  assert.deepEqual(recap.members.map((m) => [m.id, m.standing?.rank]), [["a", 1], ["b", 2]]);
  assert.deepEqual(recap.awards.find((a) => a.id === "champion")!.winners, [{ id: "a", displayName: "Ann" }]);
  assert.ok(recap.awards.some((a) => a.id === "perfect-attendance"));
  assert.ok(!recap.awards.some((a) => a.id === "crowd-divider"), "nobody was anti-voted");
  const json = JSON.stringify(recap);
  assert.ok(!json.includes("picked") && !json.includes("allocations"), "per-voter detail stays on the server");
});

test("buildSeasonRecap: a player who left mid-season keeps stats awards but not Champion or Perfect Attendance", () => {
  // c played and voted in both rounds and has the biggest standing row, then left.
  const league: League = {
    id: "lg", name: "L", ownerId: "a", musicProvider: "mock", format: "standard",
    settings: DEFAULT_LEAGUE_SETTINGS, memberIds: ["a", "b"],
    inviteCode: "X", visibility: "private", roundCount: 2, progression: "manual",
  };
  const round = (index: number): Round => ({ id: `r${index}`, leagueId: "lg", index, theme: `T${index}`, status: "revealed" });
  const sub = (id: string, roundId: string, userId: string): Submission => ({ id, roundId, userId, track });
  const ballot = (roundId: string, voterId: string, allocations: Record<string, number>) => ({ roundId, voterId, allocations, castAt: "2026-01-01T00:00:00.000Z" });
  const recap = buildSeasonRecap({
    league,
    rounds: [1, 2].map((i) => ({
      round: round(i),
      submissions: [sub(`a${i}`, `r${i}`, "a"), sub(`b${i}`, `r${i}`, "b"), sub(`c${i}`, `r${i}`, "c")],
      ballots: [
        ballot(`r${i}`, "a", { [`c${i}`]: 5 }),
        ballot(`r${i}`, "b", { [`c${i}`]: 4, [`a${i}`]: 1 }),
        ballot(`r${i}`, "c", { [`a${i}`]: 3, [`b${i}`]: 2 }),
      ],
    })),
    standings: [
      { userId: "c", points: 18, wins: 0, losses: 0, draws: 0 },
      { userId: "a", points: 8, wins: 0, losses: 0, draws: 0 },
      { userId: "b", points: 4, wins: 0, losses: 0, draws: 0 },
    ],
    names: { a: "Ann", b: "Ben", c: "Cy" },
  });
  const c = recap.members.find((m) => m.id === "c")!;
  assert.equal(c.departed, true);
  assert.equal(c.standing, undefined, "a departed player is off the final board");
  assert.deepEqual(winnerIds(recap.awards, "champion"), ["a"]);
  assert.deepEqual(winnerIds(recap.awards, "perfect-attendance"), ["a", "b"]);
  // c's songs topped both rounds, so the stats awards are still theirs.
  assert.deepEqual(winnerIds(recap.awards, "round-crusher"), ["c"]);
  assert.deepEqual(winnerIds(recap.awards, "song-of-the-season"), ["c"]);
});
