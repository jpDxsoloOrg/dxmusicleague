// Scheduled tick tests (SLK-01): with nobody reading the league, a tick
// advances a timed round whose deadline has passed (cascading to a banked
// reveal), leaves manual leagues and not-yet-due rounds alone, banks a round
// once when a tick races a league read, keeps going when one league fails,
// and runs hooks on every league's latest round (manual and finished ones
// too) without letting a failing hook stop it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository, MemoryUserDirectory } from "../data/memory.ts";
import type { Repository } from "../data/repository.ts";
import type { League, Round } from "../domain/types.ts";
import type { Deps } from "./leagues.ts";
import { createLeague, getLeagueDetail, joinLeague } from "./leagues.ts";
import { createRound, updateRound } from "./rounds.ts";
import { submitSong } from "./submissions.ts";
import { castBallot } from "./voting.ts";
import { runTick } from "./tick.ts";
import type { TickHook } from "./tick.ts";

const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const OWNER = "u-me";
const PLAYERS = ["u-me", "u-sarah", "u-james"];

interface Fixture {
  deps: Deps;
  repo: MemoryRepository;
  leagueId: string;
  roundId: string;
  song: Map<string, string>;
}

/** A league of PLAYERS with round 1 open, through the handlers. Timed
 *  leagues: every song in, so the round is previewing (everyone submitted
 *  closes submissions on its own). Manual leagues: still submitting. */
async function league(
  repo: MemoryRepository,
  name: string,
  progression: "timed" | "manual",
  submitAll = true,
): Promise<Fixture> {
  const deps: Deps = { repo, users: new MemoryUserDirectory() };
  const lg = await createLeague(deps, OWNER, {
    name, musicProvider: "mock", roundCount: 3, progression,
    ...(progression === "timed" ? { phaseDays: 1 } : {}),
  });
  for (const p of PLAYERS.slice(1)) await joinLeague(deps, p, lg.inviteCode);
  const r = await createRound(deps, OWNER, lg.id, { theme: "Openers" });
  await updateRound(deps, OWNER, lg.id, r.id, { status: "submitting" });
  const song = new Map<string, string>();
  if (submitAll) {
    for (const p of PLAYERS) {
      const sub = await submitSong(deps, p, r.id, {
        track: { id: `t-${p}`, provider: "mock", providerTrackId: `t-${p}`, title: `${p} anthem`, artists: [`Artist ${p}`] },
      });
      song.set(p, sub.id);
    }
  }
  return { deps, repo, leagueId: lg.id, roundId: r.id, song };
}

/** Move the stored round's deadlines into the past, as if time had passed. */
async function expire(f: Fixture, keys: ReadonlyArray<"submissionDeadline" | "previewDeadline" | "voteDeadline">): Promise<void> {
  const r = (await f.repo.getRound(f.roundId))!;
  const patch: Partial<Round> = {};
  keys.forEach((k, i) => { patch[k] = ago((keys.length - i) * HOUR); });
  await f.repo.updateRound({ ...r, ...patch });
}

const fiveAndFive = (f: Fixture, voter: string) => ({
  allocations: Object.fromEntries(PLAYERS.filter((p) => p !== voter).map((p) => [f.song.get(p)!, 5])),
});

async function pointsOf(f: Fixture): Promise<Record<string, number>> {
  return Object.fromEntries((await f.repo.getStandings(f.leagueId)).map((s) => [s.userId, s.points]));
}

const statusOf = async (f: Fixture) => (await f.repo.getRound(f.roundId))!.status;

test("a tick advances a timed round whose deadline passed, with nobody reading the league", async () => {
  const f = await league(new MemoryRepository(false), "Timed", "timed");
  assert.equal(await statusOf(f), "previewing");
  await expire(f, ["previewDeadline"]);

  const summary = await runTick(f.deps);
  assert.equal(await statusOf(f), "voting");
  assert.deepEqual(summary.advanced, [{ leagueId: f.leagueId, roundId: f.roundId, from: "previewing", to: "voting" }]);
  assert.equal(summary.leaguesChecked, 1);
  assert.equal(summary.roundsChecked, 1);
  assert.deepEqual(summary.errors, []);
});

test("a round past its vote deadline is revealed by the tick, and its points are banked", async () => {
  const f = await league(new MemoryRepository(false), "Timed", "timed");
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "voting" });
  await castBallot(f.deps, "u-me", f.roundId, fiveAndFive(f, "u-me"));
  await expire(f, ["voteDeadline"]);

  const summary = await runTick(f.deps);
  assert.equal(await statusOf(f), "revealed");
  assert.deepEqual(summary.advanced.map((a) => [a.from, a.to]), [["voting", "revealed"]]);
  assert.deepEqual(await pointsOf(f), { "u-me": 0, "u-sarah": 5, "u-james": 5 });
});

test("a dormant round cascades through every elapsed phase in one tick", async () => {
  const f = await league(new MemoryRepository(false), "Timed", "timed");
  await expire(f, ["previewDeadline", "voteDeadline"]);
  const summary = await runTick(f.deps);
  assert.equal(await statusOf(f), "revealed");
  assert.deepEqual(summary.advanced.map((a) => [a.from, a.to]), [["previewing", "revealed"]]);
});

test("a round that isn't due is left alone, and a second tick changes nothing", async () => {
  const f = await league(new MemoryRepository(false), "Timed", "timed");
  const before = await f.repo.getRound(f.roundId);
  const summary = await runTick(f.deps);
  assert.deepEqual(summary.advanced, []);
  assert.deepEqual(await f.repo.getRound(f.roundId), before);
  assert.equal(summary.roundsChecked, 1);
});

test("manual leagues never advance, even with deadlines in the past", async () => {
  const f = await league(new MemoryRepository(false), "Manual", "manual", false);
  await expire(f, ["submissionDeadline", "previewDeadline", "voteDeadline"]);
  const summary = await runTick(f.deps);
  assert.equal(await statusOf(f), "submitting");
  assert.equal(summary.leaguesChecked, 1);
  assert.equal(summary.roundsChecked, 0);
  assert.deepEqual(summary.advanced, []);
});

test("a finished or not-yet-opened round isn't checked", async () => {
  const repo = new MemoryRepository(false);
  const deps: Deps = { repo, users: new MemoryUserDirectory() };
  const lg = await createLeague(deps, OWNER, { name: "Draft", musicProvider: "mock", roundCount: 3, progression: "timed", phaseDays: 1 });
  await createRound(deps, OWNER, lg.id, { theme: "Not open yet" });
  const summary = await runTick(deps);
  assert.equal(summary.leaguesChecked, 1);
  assert.equal(summary.roundsChecked, 0);
});

test("a tick racing a league read after the vote deadline reveals the round once: every player's points banked once", async () => {
  const f = await league(new MemoryRepository(false), "Timed", "timed");
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "voting" });
  await castBallot(f.deps, "u-me", f.roundId, fiveAndFive(f, "u-me"));
  await castBallot(f.deps, "u-sarah", f.roundId, fiveAndFive(f, "u-sarah"));
  await expire(f, ["voteDeadline"]);

  const [summary, detail] = await Promise.all([
    runTick(f.deps),
    getLeagueDetail(f.deps, "u-james", f.leagueId),
  ]);
  assert.equal(detail.currentRound?.status, "revealed");
  assert.equal(await statusOf(f), "revealed");
  assert.deepEqual(await pointsOf(f), { "u-me": 5, "u-sarah": 5, "u-james": 10 });
  assert.deepEqual(summary.errors, []);

  // A later tick finds nothing left to do and banks nothing more.
  const again = await runTick(f.deps);
  assert.equal(again.roundsChecked, 0);
  assert.deepEqual(await pointsOf(f), { "u-me": 5, "u-sarah": 5, "u-james": 10 });
});

test("one league failing is recorded and the other leagues still advance", async () => {
  const repo = new MemoryRepository(false);
  const broken = await league(repo, "Broken", "timed");
  const healthy = await league(repo, "Healthy", "timed");
  await expire(broken, ["previewDeadline"]);
  await expire(healthy, ["previewDeadline"]);

  // A repository that fails reading one league's rounds.
  const failing: Repository = Object.create(repo);
  failing.getRoundsForLeague = async (leagueId: string) => {
    if (leagueId === broken.leagueId) throw new Error("throttled");
    return repo.getRoundsForLeague(leagueId);
  };
  const summary = await runTick({ repo: failing, users: new MemoryUserDirectory() });

  assert.equal(await statusOf(healthy), "voting");
  assert.equal(await statusOf(broken), "previewing");
  assert.deepEqual(summary.errors, [{ leagueId: broken.leagueId, stage: "advance", message: "throttled" }]);
  assert.deepEqual(summary.advanced.map((a) => a.leagueId), [healthy.leagueId]);
});

test("hooks run once per active round after the advance, and a failing hook doesn't stop the others", async () => {
  const repo = new MemoryRepository(false);
  const f = await league(repo, "Timed", "timed");
  await expire(f, ["previewDeadline"]);
  const now = new Date("2026-12-07T12:00:00Z");

  const seen: Array<{ hook: string; status: string; from: string; at: string }> = [];
  const hooks: TickHook[] = [
    { name: "boom", run: async () => { throw new Error("slack down"); } },
    {
      name: "record",
      run: async (_deps, _league: League, round: Round, ctx) => {
        seen.push({ hook: "record", status: round.status, from: ctx.from, at: ctx.now.toISOString() });
      },
    },
  ];
  const summary = await runTick(f.deps, { hooks, now: () => now });

  assert.deepEqual(seen, [{ hook: "record", status: "voting", from: "previewing", at: now.toISOString() }]);
  assert.deepEqual(summary.errors, [{ leagueId: f.leagueId, stage: "hook:boom", message: "slack down" }]);
  assert.equal(await statusOf(f), "voting", "the advance landed regardless of the hook");
});

test("hooks also see manual leagues and finished rounds, without advancing them", async () => {
  const repo = new MemoryRepository(false);
  const manual = await league(repo, "Manual", "manual", false);
  await expire(manual, ["submissionDeadline"]);
  const deps: Deps = { repo, users: new MemoryUserDirectory() };
  const draft = await createLeague(deps, OWNER, { name: "Draft", musicProvider: "mock", roundCount: 3 });
  await createRound(deps, OWNER, draft.id, { theme: "Not open yet" });

  const seen: string[] = [];
  const hooks: TickHook[] = [
    { name: "record", run: async (_deps, lg, round, ctx) => { seen.push(`${lg.name}:${ctx.from}->${round.status}`); } },
  ];
  const summary = await runTick(deps, { hooks });
  assert.deepEqual(seen.sort(), ["Draft:draft->draft", "Manual:submitting->submitting"]);
  assert.equal(summary.roundsChecked, 0);
  assert.equal(await statusOf(manual), "submitting");
});
