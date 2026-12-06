// Season recap tests (REC-01): the pure aggregator over standard and
// head-to-head fixtures — pinned tallies vs a re-tally, only revealed rounds,
// departed players, voter comments only (never submitter notes), and the given
// / received counts matching the comments list.

import { test } from "node:test";
import assert from "node:assert/strict";
import { headToHeadSeed } from "../data/seedHeadToHead.ts";
import { DEFAULT_LEAGUE_SETTINGS } from "./types.ts";
import type { Ballot, League, Round, Submission, Track } from "./types.ts";
import { buildSeasonRecap, recapUserIds } from "./recap.ts";
import type { RecapHeadToHeadSong, RecapInput, RecapRoundInput, RecapStandardSong } from "./recap.ts";

const NAMES = { "u-a": "Ann", "u-b": "Ben", "u-c": "Cal", "u-me": "Max", "u-sarah": "Sarah", "u-james": "James", "u-mia": "Mia" };

const track = (title: string): Track => ({ id: `t-${title}`, provider: "mock", providerTrackId: title, title, artists: ["X"] });
const sub = (id: string, roundId: string, userId: string, title: string, comment?: string): Submission => ({
  id, roundId, userId, track: track(title), ...(comment ? { comment } : {}),
});
const ballot = (
  roundId: string,
  voterId: string,
  allocations: Record<string, number>,
  comments?: Record<string, string>,
  downvotes?: Record<string, number>,
): Ballot => ({ roundId, voterId, allocations, ...(downvotes ? { downvotes } : {}), ...(comments ? { comments } : {}), castAt: "2026-01-01T00:00:00.000Z" });

// ---- a finished standard league ---------------------------------------------

const STD_LEAGUE: League = {
  id: "lg-std", name: "Std", ownerId: "u-a", musicProvider: "mock", format: "standard",
  settings: DEFAULT_LEAGUE_SETTINGS, memberIds: ["u-a", "u-b"], // u-c has left
  inviteCode: "STD-1", visibility: "private", roundCount: 3, progression: "manual",
};

function standardInput(): RecapInput {
  // Round 1 is pinned, and its ballots deliberately disagree with the pin: the
  // recap must follow the pin (what the reveal banked), not re-tally.
  const r1: Round = {
    id: "r1", leagueId: "lg-std", index: 1, theme: "One", status: "revealed",
    pointsTally: [
      { submissionId: "s1", pointsFor: 7, pointsAgainst: 2, distinctVoters: 3 },
      { submissionId: "s2", pointsFor: 8, pointsAgainst: 0, distinctVoters: 2 },
      { submissionId: "s3", pointsFor: 5, pointsAgainst: 0, distinctVoters: 1 },
    ],
  };
  // Round 2 has no pin (older round): re-tallied from its ballots.
  const r2: Round = { id: "r2", leagueId: "lg-std", index: 2, theme: "Two", status: "complete" };
  // Round 3 is still voting: not part of the recap.
  const r3: Round = { id: "r3", leagueId: "lg-std", index: 3, theme: "Three", status: "voting" };
  const rounds: RecapRoundInput[] = [
    {
      round: r3,
      submissions: [sub("s6", "r3", "u-a", "Six")],
      ballots: [ballot("r3", "u-b", { s6: 5 }, { s6: "too early" })],
    },
    {
      round: r2,
      submissions: [sub("s4", "r2", "u-a", "Four"), sub("s5", "r2", "u-b", "Five")],
      ballots: [
        ballot("r2", "u-a", { s5: 5 }),
        ballot("r2", "u-b", { s4: 5 }),
        ballot("r2", "u-c", { s4: 3, s5: 2 }, { s4: "c on four" }, { s5: 1 }),
      ],
    },
    {
      round: r1,
      submissions: [
        sub("s1", "r1", "u-a", "One", "note from Ann"),
        sub("s2", "r1", "u-b", "Two"),
        sub("s3", "r1", "u-c", "Three"),
      ],
      ballots: [
        ballot("r1", "u-a", { s3: 10 }, { s2: "a on two", s1: "Ann on her own song" }),
        ballot("r1", "u-b", { s3: 10 }, { s1: "b on one", s2: "Ben on his own song" }),
        ballot("r1", "u-c", { s3: 10 }, { s1: "c on one", s2: "   " }),
      ],
    },
  ];
  return { league: STD_LEAGUE, rounds, names: NAMES };
}

test("standard: only revealed rounds count, in round order", () => {
  const recap = buildSeasonRecap(standardInput());
  assert.deepEqual(recap.songs.map((s) => s.submissionId), ["s2", "s1", "s3", "s4", "s5"]);
  assert.deepEqual(recap.songs.map((s) => s.roundNumber), [1, 1, 1, 2, 2]);
  assert.equal(recap.songs[0]!.roundTheme, "One");
  assert.deepEqual(recap.league, { id: "lg-std", name: "Std", format: "standard", roundCount: 3, downvotePoolSize: 0 });
  assert.deepEqual(recap.rounds, [
    { roundId: "r1", roundNumber: 1, theme: "One" },
    { roundId: "r2", roundNumber: 2, theme: "Two" },
  ]);
});

test("standard: a pinned tally wins over the ballots, with the results tie-break", () => {
  const songs = buildSeasonRecap(standardInput()).songs as RecapStandardSong[];
  const byId = Object.fromEntries(songs.map((s) => [s.submissionId, s]));
  // s2 = 8; s1 and s3 tie on net 5, and s1 had more distinct voters.
  assert.deepEqual([byId.s2!.rank, byId.s1!.rank, byId.s3!.rank], [1, 2, 3]);
  assert.deepEqual(
    [byId.s1!.points, byId.s1!.pointsFor, byId.s1!.pointsAgainst],
    [5, 7, 2],
  );
  assert.deepEqual([byId.s2!.distinctVoters, byId.s1!.distinctVoters, byId.s3!.distinctVoters], [2, 3, 1]);
  assert.equal(byId.s3!.points, 5); // not the 30 its ballots would give
});

test("standard: an unpinned round is re-tallied, anti-votes included", () => {
  const songs = buildSeasonRecap(standardInput()).songs as RecapStandardSong[];
  const s4 = songs.find((s) => s.submissionId === "s4")!;
  const s5 = songs.find((s) => s.submissionId === "s5")!;
  assert.deepEqual([s4.rank, s4.points, s4.pointsFor, s4.pointsAgainst], [1, 8, 8, 0]);
  assert.deepEqual([s5.rank, s5.points, s5.pointsFor, s5.pointsAgainst], [2, 6, 7, 1]);
});

test("standard: songs name their round, submitter, track and the submitter's note", () => {
  const songs = buildSeasonRecap(standardInput()).songs;
  const s1 = songs.find((s) => s.submissionId === "s1")!;
  assert.equal(s1.roundId, "r1");
  assert.deepEqual(s1.submitter, { id: "u-a", displayName: "Ann" });
  assert.equal(s1.track.title, "One");
  assert.equal(s1.submitterNote, "note from Ann");
  assert.equal("submitterNote" in songs.find((s) => s.submissionId === "s2")!, false);
});

test("departed players stay in the recap, flagged", () => {
  const { members, songs } = buildSeasonRecap(standardInput());
  assert.deepEqual(
    members.map((m) => [m.id, m.displayName, m.departed]),
    [["u-a", "Ann", false], ["u-b", "Ben", false], ["u-c", "Cal", true]],
  );
  // Their song still ranked and scored, so it is there too.
  assert.ok(songs.some((s) => s.submitter.id === "u-c"));
});

test("comments are voters' ballot comments only, never self-comments or notes", () => {
  const { comments } = buildSeasonRecap(standardInput());
  assert.deepEqual(
    comments.map((c) => [c.submissionId, c.voter.id, c.songSubmitterId, c.text]),
    [
      ["s2", "u-a", "u-b", "a on two"],
      ["s1", "u-b", "u-a", "b on one"],
      ["s1", "u-c", "u-a", "c on one"],
      ["s4", "u-c", "u-a", "c on four"],
    ],
  );
  assert.ok(comments.every((c) => c.text !== "note from Ann" && c.text !== "too early"));
  assert.equal(comments[0]!.voter.displayName, "Ann");
  assert.equal(comments[0]!.roundId, "r1");
});

test("given / received counts match the comments list, biggest first", () => {
  const { comments, commentStats } = buildSeasonRecap(standardInput());
  assert.deepEqual(commentStats.given, [
    { userId: "u-c", count: 2 },
    { userId: "u-a", count: 1 },
    { userId: "u-b", count: 1 },
  ]);
  assert.deepEqual(commentStats.received, [
    { userId: "u-a", count: 3 },
    { userId: "u-b", count: 1 },
  ]);
  const total = (rows: Array<{ count: number }>) => rows.reduce((n, r) => n + r.count, 0);
  assert.equal(total(commentStats.given), comments.length);
  assert.equal(total(commentStats.received), comments.length);
});

test("a commenter who never submitted is still a member of the recap", () => {
  const input = standardInput();
  input.rounds[2]!.ballots = [...input.rounds[2]!.ballots, ballot("r1", "u-new", {}, { s2: "from a lurker" })];
  const { members } = buildSeasonRecap({ ...input, names: { ...NAMES, "u-new": "Nia" } });
  assert.deepEqual(members.find((m) => m.id === "u-new"), { id: "u-new", displayName: "Nia", departed: true });
});

test("an id without a name reads as itself", () => {
  const recap = buildSeasonRecap({ ...standardInput(), names: {} });
  assert.equal(recap.songs[0]!.submitter.displayName, "u-b");
});

test("recapUserIds lists every submitter and voter once", () => {
  assert.deepEqual([...recapUserIds(standardInput().rounds)].sort(), ["u-a", "u-b", "u-c"]);
});

// ---- a head-to-head league --------------------------------------------------
// The shared seed: round 1 revealed — Sarah vs Max a 1–1 draw (Mia and James
// split it), Mia's walkover over J-Pop (no song), James on the bye — and round
// 2 still voting.

function headToHeadInput(): { input: RecapInput; league: League } {
  const seed = headToHeadSeed(new Date("2026-01-01T00:00:00.000Z"));
  const rounds = seed.rounds.map((round) => ({
    round,
    submissions: seed.submissions.filter((s) => s.roundId === round.id),
    ballots: seed.ballots.filter((b) => b.roundId === round.id),
  }));
  return { input: { league: seed.league, rounds, names: NAMES }, league: seed.league };
}

test("head-to-head: each revealed song carries its matchup's result", () => {
  const { input } = headToHeadInput();
  const songs = buildSeasonRecap(input).songs as RecapHeadToHeadSong[];
  const byUser = Object.fromEntries(songs.map((s) => [s.submitter.id, s]));
  // Round 2 is still in voting: four songs, all from round 1.
  assert.equal(songs.length, 4);
  assert.ok(songs.every((s) => s.roundNumber === 1 && s.roundTheme === "Walk-out songs"));

  assert.deepEqual(
    [byUser["u-sarah"]!.outcome, byUser["u-sarah"]!.votesFor, byUser["u-sarah"]!.votesAgainst, byUser["u-sarah"]!.opponentSubmissionId],
    ["draw", 1, 1, "sub-ff1-19e4"],
  );
  assert.deepEqual(
    [byUser["u-me"]!.outcome, byUser["u-me"]!.opponentSubmissionId],
    ["draw", "sub-ff1-7c2a"],
  );
  // Walkover: the opponent had no song, so there is none to point at.
  assert.equal(byUser["u-mia"]!.outcome, "walkover");
  assert.equal(byUser["u-mia"]!.opponentSubmissionId, undefined);
  assert.deepEqual([byUser["u-mia"]!.votesFor, byUser["u-mia"]!.votesAgainst], [0, 0]);
  // The bye's exhibition song.
  assert.equal(byUser["u-james"]!.outcome, "bye");
  assert.equal(byUser["u-james"]!.opponentSubmissionId, undefined);
  assert.equal(byUser["u-james"]!.submitterNote, "Bye week, so here's a deep cut.");
});

test("head-to-head: results match the W/L/D the reveal banked", () => {
  const { input, league } = headToHeadInput();
  const seed = headToHeadSeed(new Date("2026-01-01T00:00:00.000Z"));
  const songs = buildSeasonRecap(input).songs as RecapHeadToHeadSong[];
  const record = (userId: string) => {
    const mine = songs.filter((s) => s.submitter.id === userId);
    return {
      wins: mine.filter((s) => s.outcome === "win" || s.outcome === "walkover").length,
      draws: mine.filter((s) => s.outcome === "draw").length,
    };
  };
  for (const row of seed.standings.filter((r) => r.userId !== "u-jpop")) {
    assert.deepEqual(record(row.userId), { wins: row.wins, draws: row.draws }, row.userId);
  }
  assert.equal(league.format, "headToHead");
});

test("head-to-head: a decided matchup reads win for one song and loss for the other", () => {
  const { input } = headToHeadInput();
  const r1 = input.rounds[0]!;
  // Re-pin round 1's contest 2–0 for Sarah's song.
  const tally = r1.round.h2hTally!.map((t) => (t.matchupId === "r-ff-1~M0" ? { ...t, votesA: 2, votesB: 0 } : t));
  const pinned = { ...r1, round: { ...r1.round, h2hTally: tally } };
  const recap = buildSeasonRecap({ ...input, rounds: [pinned, input.rounds[1]!] });
  const songs = recap.songs as RecapHeadToHeadSong[];
  const byUser = Object.fromEntries(songs.map((s) => [s.submitter.id, s]));
  const [winner, loser] = byUser["u-sarah"]!.outcome === "win" ? ["u-sarah", "u-me"] : ["u-me", "u-sarah"];
  assert.equal(byUser[winner!]!.outcome, "win");
  assert.equal(byUser[loser!]!.outcome, "loss");
  assert.deepEqual([byUser[winner!]!.votesFor, byUser[winner!]!.votesAgainst], [2, 0]);
  assert.deepEqual([byUser[loser!]!.votesFor, byUser[loser!]!.votesAgainst], [0, 2]);
});

test("head-to-head: a pinned tally is used over the ballots; without one it re-tallies", () => {
  const { input } = headToHeadInput();
  const r1 = input.rounds[0]!;
  const { h2hTally: _pin, ...unpinned } = r1.round;
  const recap = buildSeasonRecap({ ...input, rounds: [{ ...r1, round: unpinned }, input.rounds[1]!] });
  const sarah = (recap.songs as RecapHeadToHeadSong[]).find((s) => s.submitter.id === "u-sarah")!;
  // The ballots say 1–1, same as the pin.
  assert.deepEqual([sarah.outcome, sarah.votesFor, sarah.votesAgainst], ["draw", 1, 1]);

  const lopsided = { ...r1.round, h2hTally: [{ matchupId: "r-ff-1~M0", votesA: 0, votesB: 0 }] };
  const pinnedRecap = buildSeasonRecap({ ...input, rounds: [{ ...r1, round: lopsided }, input.rounds[1]!] });
  const pinnedSarah = (pinnedRecap.songs as RecapHeadToHeadSong[]).find((s) => s.submitter.id === "u-sarah")!;
  assert.deepEqual([pinnedSarah.outcome, pinnedSarah.votesFor, pinnedSarah.votesAgainst], ["draw", 0, 0]);
});

test("head-to-head: comments are the voters' only, with counts that match", () => {
  const { input } = headToHeadInput();
  const { comments, commentStats } = buildSeasonRecap(input);
  assert.deepEqual(
    comments.map((c) => [c.voter.id, c.songSubmitterId, c.text]).sort(),
    [
      ["u-james", "u-me", "A certified classic."],
      ["u-mia", "u-me", "So close — love this one too."],
      ["u-mia", "u-sarah", "Instant dancefloor filler."],
    ].sort(),
  );
  // Round 2's ballot comment is from an unrevealed round.
  assert.ok(comments.every((c) => c.roundId === "r-ff-1"));
  assert.deepEqual(commentStats.given, [{ userId: "u-mia", count: 2 }, { userId: "u-james", count: 1 }]);
  assert.deepEqual(commentStats.received, [{ userId: "u-me", count: 2 }, { userId: "u-sarah", count: 1 }]);
});

test("head-to-head: a departed player's song is withdrawn but they stay a flagged member", () => {
  const { input } = headToHeadInput();
  const r1 = input.rounds[0]!;
  // Sarah left before the reveal: pinned as departed, no longer a member.
  const round = { ...r1.round, h2hDeparted: ["u-sarah"] };
  const league = { ...input.league, memberIds: input.league.memberIds.filter((id) => id !== "u-sarah") };
  const recap = buildSeasonRecap({ ...input, league, rounds: [{ ...r1, round }, input.rounds[1]!] });
  const songs = recap.songs as RecapHeadToHeadSong[];

  assert.ok(!songs.some((s) => s.submitter.id === "u-sarah"), "her song is left out");
  const max = songs.find((s) => s.submitter.id === "u-me")!;
  assert.equal(max.outcome, "walkover");
  assert.equal(max.opponentSubmissionId, undefined);
  // Comments on her withdrawn song are gone with it.
  assert.ok(!recap.comments.some((c) => c.songSubmitterId === "u-sarah"));
  assert.deepEqual(recap.members.find((m) => m.id === "u-sarah"), { id: "u-sarah", displayName: "Sarah", departed: true });
});
