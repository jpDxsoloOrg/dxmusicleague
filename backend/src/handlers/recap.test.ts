// Recap handler tests (REC-01): 409 until the league is finished, who may read
// it (members always, any signed-in user for a public league, 403 for a
// non-member of a private one), the route, and a recap built from a real
// reveal so it agrees with the standings.

import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository, MemoryUserDirectory } from "../data/memory.ts";
import { DEFAULT_LEAGUE_SETTINGS } from "../domain/types.ts";
import type { LeagueVisibility, RoundStatus } from "../domain/types.ts";
import { ApiError } from "../domain/errors.ts";
import type { RecapStandardSong, SeasonRecap } from "../domain/recap.ts";
import { getRecap } from "./recap.ts";
import { castBallot } from "./voting.ts";
import { finalizeReveal } from "./results.ts";
import { getLeagueDetail } from "./leagues.ts";
import type { Deps } from "./leagues.ts";
import { buildRoutes, matchRoute } from "../http/routes.ts";

const LEAGUE = "lg-recap";
const ROUND = "r-recap-1";

async function setup(opts: { visibility?: LeagueVisibility; status?: RoundStatus } = {}): Promise<Deps> {
  const repo = new MemoryRepository(false);
  await repo.createLeague({
    id: LEAGUE, name: "Recap League", ownerId: "u-sarah", musicProvider: "spotify", format: "standard",
    settings: DEFAULT_LEAGUE_SETTINGS, memberIds: ["u-sarah", "u-james"], inviteCode: "REC-1",
    visibility: opts.visibility ?? "private", roundCount: 1, progression: "manual",
  });
  await repo.createRound({ id: ROUND, leagueId: LEAGUE, index: 1, theme: "Only round", status: opts.status ?? "voting" });
  const track = (id: string, title: string) => ({ id, provider: "spotify" as const, providerTrackId: id, title, artists: ["A"] });
  await repo.putSubmission({ id: "sub-a", roundId: ROUND, userId: "u-sarah", track: track("t1", "Song A"), comment: "My note" });
  await repo.putSubmission({ id: "sub-b", roundId: ROUND, userId: "u-james", track: track("t2", "Song B") });
  await repo.putSubmission({ id: "sub-c", roundId: ROUND, userId: "u-3", track: track("t3", "Song C") });
  return { repo, users: new MemoryUserDirectory() };
}

async function status(run: () => Promise<unknown>): Promise<number> {
  try {
    await run();
    return 200;
  } catch (err) {
    assert.ok(err instanceof ApiError, `expected an ApiError, got ${String(err)}`);
    return err.statusCode;
  }
}

test("409 until the final round is revealed, then 200", async () => {
  const d = await setup({ status: "voting" });
  assert.equal(await status(() => getRecap(d, "u-sarah", LEAGUE)), 409);

  const round = (await d.repo.getRound(ROUND))!;
  await d.repo.updateRound({ ...round, status: "revealed" });
  assert.equal(await status(() => getRecap(d, "u-sarah", LEAGUE)), 200);
});

test("409 while earlier rounds are revealed but the final one isn't", async () => {
  const d = await setup({ status: "revealed" });
  const lg = (await d.repo.getLeague(LEAGUE))!;
  assert.equal(lg.roundCount, 1);
  // Plan a second round: the league isn't finished until round 2 is revealed.
  await d.repo.createLeague({ ...lg, id: "lg-two", roundCount: 2, inviteCode: "REC-2" });
  await d.repo.createRound({ id: "r-two-1", leagueId: "lg-two", index: 1, theme: "One", status: "revealed" });
  assert.equal(await status(() => getRecap(d, "u-sarah", "lg-two")), 409);
});

test("a missing league is 404", async () => {
  const d = await setup({ status: "revealed" });
  assert.equal(await status(() => getRecap(d, "u-sarah", "lg-nope")), 404);
});

test("a private league's recap is members only: 403 for anyone else", async () => {
  const d = await setup({ visibility: "private", status: "revealed" });
  assert.equal(await status(() => getRecap(d, "u-james", LEAGUE)), 200);
  assert.equal(await status(() => getRecap(d, "u-outsider", LEAGUE)), 403);
});

test("the visibility check comes before the 409, so an outsider learns nothing about a private league", async () => {
  const d = await setup({ visibility: "private", status: "voting" });
  assert.equal(await status(() => getRecap(d, "u-outsider", LEAGUE)), 403);
  assert.equal(await status(() => getRecap(d, "u-james", LEAGUE)), 409);
});

test("any signed-in user can read a public league's recap once it's finished", async () => {
  const d = await setup({ visibility: "public", status: "revealed" });
  assert.equal(await status(() => getRecap(d, "u-outsider", LEAGUE)), 200);
  const open = await setup({ visibility: "public", status: "voting" });
  assert.equal(await status(() => getRecap(open, "u-outsider", LEAGUE)), 409);
});

test("GET /leagues/:leagueId/recap is routed and doesn't shadow the league routes", async () => {
  const d = await setup({ visibility: "private", status: "revealed" });
  const routes = buildRoutes(d);
  const hit = matchRoute(routes, "GET", `/leagues/${LEAGUE}/recap`);
  assert.ok(hit);
  assert.equal(hit.params.leagueId, LEAGUE);
  const recap = (await hit.route.handler({ caller: "u-sarah", params: hit.params, query: {}, body: undefined })) as SeasonRecap;
  assert.equal(recap.league.id, LEAGUE);
  assert.equal(matchRoute(routes, "GET", `/leagues/${LEAGUE}`)?.route.pattern, "/leagues/:leagueId");
  assert.equal(matchRoute(routes, "POST", `/leagues/${LEAGUE}/recap`), undefined);
});

test("a recap built from a real reveal agrees with the banked standings", async () => {
  const d = await setup({ status: "voting" });
  await castBallot(d, "u-james", ROUND, { allocations: { "sub-a": 5, "sub-c": 5 }, comments: { "sub-a": "Great pick!" } });
  await castBallot(d, "u-sarah", ROUND, { allocations: { "sub-b": 5, "sub-c": 5 }, comments: { "sub-c": "Who is this?" } });
  await finalizeReveal(d, (await d.repo.getRound(ROUND))!);

  const recap = await getRecap(d, "u-james", LEAGUE);
  assert.equal(recap.league.name, "Recap League");
  const songs = recap.songs as RecapStandardSong[];
  assert.deepEqual(songs.map((s) => [s.rank, s.submissionId, s.points]), [[1, "sub-c", 10], [2, "sub-a", 5], [3, "sub-b", 5]]);
  assert.deepEqual(songs.map((s) => s.submitter.id), ["u-3", "u-sarah", "u-james"]);
  assert.equal(songs.find((s) => s.submissionId === "sub-a")!.submitterNote, "My note");

  // The recap's points are what the reveal banked.
  const standings = await d.repo.getStandings(LEAGUE);
  for (const row of standings.filter((r) => r.points)) {
    const total = songs.filter((s) => s.submitter.id === row.userId).reduce((n, s) => n + s.points, 0);
    assert.equal(total, row.points, row.userId);
  }

  // In song order: the top-ranked song's comments first.
  assert.deepEqual(recap.comments.map((c) => [c.voter.id, c.songSubmitterId, c.text]), [
    ["u-sarah", "u-3", "Who is this?"],
    ["u-james", "u-sarah", "Great pick!"],
  ]);
  assert.deepEqual(recap.commentStats.given.map((c) => c.userId).sort(), ["u-james", "u-sarah"]);
  // u-3 isn't a member: a departed player's song still ranked.
  assert.deepEqual(recap.members.map((m) => [m.id, m.departed]), [["u-sarah", false], ["u-james", false], ["u-3", true]]);
});

test("the recap's awards are filled in, and Champion agrees with the league board", async () => {
  const d = await setup({ status: "voting" });
  await castBallot(d, "u-james", ROUND, { allocations: { "sub-a": 5, "sub-c": 5 }, comments: { "sub-a": "Great pick!" } });
  await castBallot(d, "u-sarah", ROUND, { allocations: { "sub-b": 5, "sub-c": 5 } });
  await finalizeReveal(d, (await d.repo.getRound(ROUND))!);

  const recap = await getRecap(d, "u-james", LEAGUE);
  assert.ok(recap.awards.length > 0);
  assert.equal(recap.awards[0]!.id, "champion");
  assert.deepEqual(recap.awards.find((a) => a.id === "chatterbox")!.winners.map((w) => w.id), ["u-james"]);
  assert.equal(recap.league.downvotePoolSize, 0);
  assert.ok(!recap.awards.some((a) => a.id === "crowd-divider"), "anti-votes are off in this league");

  // Champion is the top of the league page's own board (members only: u-3 left).
  // The two members finish level on 5 points here, so they share it.
  const board = (await getLeagueDetail(d, "u-james", LEAGUE)).standings;
  assert.deepEqual(board.map((s) => s.points), [5, 5]);
  assert.deepEqual(recap.awards[0]!.winners.map((w) => w.id).sort(), board.map((s) => s.user.id).sort());
  const ranks = (rows: Array<[string, number]>) => rows.sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  assert.deepEqual(
    ranks(recap.members.filter((m) => m.standing).map((m): [string, number] => [m.id, m.standing!.rank])),
    ranks(board.map((s): [string, number] => [s.user.id, s.rank])),
  );
});
