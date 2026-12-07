// League Bot announcement tests (SLK-03): every path a round changes phase
// through posts exactly once (owner PATCH, owner reveal, timed advance from a
// read or the scheduled tick, and races between them); a cascade announces
// only where it lands; nothing posts when the bot isn't connected or the event
// is switched off; a Slack outage never affects the game and is retried by the
// tick; messages before the reveal name no songs and no players; and the
// final reveal carries the season wrap-up.

import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository, MemoryUserDirectory } from "../data/memory.ts";
import { ApiError } from "../domain/errors.ts";
import type { Round } from "../domain/types.ts";
import type { Deps } from "./leagues.ts";
import { createLeague, getLeagueDetail, joinLeague } from "./leagues.ts";
import { createRound, updateRound } from "./rounds.ts";
import { submitSong } from "./submissions.ts";
import { castBallot, revealRound } from "./voting.ts";
import { connectSlackBot, updateSlackSettings } from "./slack.ts";
import { runTick } from "./tick.ts";
import { RETRY_AFTER_MS, STALE_PENDING_MS, leagueBotNoticeKey, slackRetryHook } from "./announce.ts";
import type { SlackMessage } from "../domain/slack.ts";
import type { SlackTransport } from "../slack/transport.ts";
import { SlackPostError } from "../slack/transport.ts";
import { headToHeadResultsMessage, slackDate } from "../slack/messages.ts";

const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const BOT_URL = "https://hooks.slack.com/services/T0ABC123/B0BOT111/abcdEFGH1234wxyz";

const OWNER = "u-me";
const PLAYERS = ["u-me", "u-sarah", "u-james"];
const NAMES = ["Curator Max", "Sarah", "James"]; // MemoryUserDirectory's seed names for PLAYERS

/** A transport whose failure can be switched on and off. */
function switchableTransport() {
  const sent: SlackMessage[] = [];
  let failing = false;
  const transport: SlackTransport = {
    async post(_url, message) {
      if (failing) throw new SlackPostError("Slack didn't answer in time.");
      sent.push(message);
    },
  };
  return { transport, sent, fail: (on: boolean) => { failing = on; } };
}

interface Fixture {
  deps: Deps;
  repo: MemoryRepository;
  leagueId: string;
  roundId: string;
  sent: SlackMessage[];
  fail: (on: boolean) => void;
  song: Map<string, string>;
}

async function fixture(opts: {
  progression?: "manual" | "timed";
  format?: "standard" | "headToHead";
  roundCount?: number;
  connect?: boolean;
} = {}): Promise<Fixture> {
  const repo = new MemoryRepository(false);
  const t = switchableTransport();
  const deps: Deps = { repo, users: new MemoryUserDirectory(), slack: t.transport };
  const lg = await createLeague(deps, OWNER, {
    name: "Friday Night",
    musicProvider: "mock",
    roundCount: opts.roundCount ?? 3,
    progression: opts.progression ?? "manual",
    ...(opts.progression === "timed" ? { phaseDays: 1 } : {}),
    ...(opts.format ? { format: opts.format } : {}),
  });
  for (const p of PLAYERS.slice(1)) await joinLeague(deps, p, lg.inviteCode);
  if (opts.connect !== false) await connectSlackBot(deps, OWNER, lg.id, "leagueBot", BOT_URL);
  const r = await createRound(deps, OWNER, lg.id, { theme: "Songs about weather", description: "Rain or shine" });
  return { deps, repo, leagueId: lg.id, roundId: r.id, sent: t.sent, fail: t.fail, song: new Map() };
}

async function submitAll(f: Fixture): Promise<void> {
  for (const p of PLAYERS) {
    const sub = await submitSong(f.deps, p, f.roundId, {
      track: { id: `t-${p}`, provider: "mock", providerTrackId: `t-${p}`, title: `Anthem of ${p}`, artists: [`Band ${p}`] },
    });
    f.song.set(p, sub.id);
  }
}

const fiveAndFive = (f: Fixture, voter: string) => ({
  allocations: Object.fromEntries(PLAYERS.filter((p) => p !== voter).map((p) => [f.song.get(p)!, 5])),
});

/** A post's text without mrkdwn bold/italic markers, for readable assertions. */
const unformatted = (text: string) => text.replace(/[*_]/g, "");
const texts = (f: Fixture) => f.sent.map((m) => unformatted(m.text));

test("manual league: each owner step posts once, in order, and the reveal names the winners", async () => {
  const f = await fixture();
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  await submitAll(f);
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "previewing" });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "voting" });
  await castBallot(f.deps, "u-me", f.roundId, fiveAndFive(f, "u-me"));
  await revealRound(f.deps, OWNER, f.roundId);

  assert.equal(f.sent.length, 4);
  assert.match(texts(f)[0]!, /Round 1 of 3: "Songs about weather" is open!/);
  assert.match(texts(f)[0]!, /Rain or shine/);
  assert.match(texts(f)[0]!, /Submit your song\./, "a manual round has no deadline to quote");
  assert.match(texts(f)[1]!, /closed for submissions/);
  assert.match(texts(f)[2]!, /open for voting/);
  assert.match(texts(f)[3]!, /results are in/);
  assert.match(texts(f)[3]!, /Anthem of u-sarah.*Sarah.*5 pts/s);
  assert.doesNotMatch(texts(f)[3]!, /final round/, "not the last round");

  // A theme edit (no status change) posts nothing.
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { theme: "Weather songs" });
  assert.equal(f.sent.length, 4);
});

test("before the reveal, messages name no songs and no players (standard and head-to-head)", async () => {
  for (const format of ["standard", "headToHead"] as const) {
    const f = await fixture({ format });
    await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
    await submitAll(f);
    await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "previewing" });
    await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "voting" });
    assert.equal(f.sent.length, 3, format);
    for (const m of f.sent) {
      const all = JSON.stringify(m);
      for (const p of PLAYERS) assert.doesNotMatch(all, new RegExp(`Anthem of ${p}|Band ${p}`), `${format}: song of ${p}`);
      for (const name of NAMES) assert.doesNotMatch(all, new RegExp(name), `${format}: player ${name}`);
    }
  }
});

test("nothing posts when the League Bot isn't connected, or the event is switched off", async () => {
  const off = await fixture({ connect: false });
  await updateRound(off.deps, OWNER, off.leagueId, off.roundId, { status: "submitting" });
  assert.equal(off.sent.length, 0);

  const f = await fixture();
  await updateSlackSettings(f.deps, OWNER, f.leagueId, { leagueBotEvents: { roundOpen: false, voting: false } });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  await submitAll(f);
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "previewing" });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "voting" });
  assert.equal(f.sent.length, 1);
  assert.match(texts(f)[0]!, /closed for submissions/);
});

test("event switches: owner-only, booleans only, and unknown keys are ignored", async () => {
  const f = await fixture();
  await assert.rejects(updateSlackSettings(f.deps, "u-sarah", f.leagueId, { leagueBotEvents: { results: false } }), (e) => e instanceof ApiError && e.statusCode === 403);
  await assert.rejects(updateSlackSettings(f.deps, OWNER, f.leagueId, { leagueBotEvents: { results: "no" } }), (e) => e instanceof ApiError && e.statusCode === 400);
  const status = await updateSlackSettings(f.deps, OWNER, f.leagueId, { leagueBotEvents: { results: false, bogus: true } });
  assert.deepEqual(status.leagueBotEvents, { roundOpen: true, listening: true, voting: true, results: false });
});

test("timed league: the advance a submission triggers posts once, with the deadline in Slack's date format", async () => {
  const f = await fixture({ progression: "timed" });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  const opened = (await f.repo.getRound(f.roundId))!;
  assert.ok(texts(f)[0]!.includes("Submit your song by"));
  assert.ok(JSON.stringify(f.sent[0]!.blocks).includes(slackDate(opened.submissionDeadline!).replace(/"/g, '\\"')));

  await submitAll(f); // everyone in → closes submissions early (timed)
  assert.equal(f.sent.length, 2);
  assert.match(texts(f)[1]!, /closed for submissions/);
  assert.match(texts(f)[1]!, /Voting opens/);
});

test("a tick and a league read racing over the same deadline post once", async () => {
  const f = await fixture({ progression: "timed" });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  await submitAll(f);
  const r = (await f.repo.getRound(f.roundId))!;
  await f.repo.updateRound({ ...r, previewDeadline: ago(HOUR) });
  f.sent.length = 0;

  await Promise.all([runTick(f.deps), getLeagueDetail(f.deps, "u-sarah", f.leagueId), getLeagueDetail(f.deps, "u-james", f.leagueId)]);
  assert.equal((await f.repo.getRound(f.roundId))!.status, "voting");
  assert.deepEqual(texts(f).map((t) => /open for voting/.test(t)), [true]);
});

test("an owner reveal racing the timed reveal posts the results once", async () => {
  const f = await fixture({ progression: "timed" });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  await submitAll(f);
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "voting" });
  await castBallot(f.deps, "u-me", f.roundId, fiveAndFive(f, "u-me"));
  const r = (await f.repo.getRound(f.roundId))!;
  await f.repo.updateRound({ ...r, voteDeadline: ago(HOUR) });
  f.sent.length = 0;

  await Promise.all([revealRound(f.deps, OWNER, f.roundId).catch(() => undefined), runTick(f.deps)]);
  assert.equal((await f.repo.getRound(f.roundId))!.status, "revealed");
  assert.equal(f.sent.filter((m) => /results are in/.test(m.text)).length, 1);
  assert.equal(f.sent.length, 1);
});

test("a dormant round that cascades through several phases announces only where it lands", async () => {
  const f = await fixture({ progression: "timed" });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  await submitAll(f);
  const r: Round = (await f.repo.getRound(f.roundId))!;
  await f.repo.updateRound({ ...r, previewDeadline: ago(2 * HOUR), voteDeadline: ago(HOUR) });
  f.sent.length = 0;

  await runTick(f.deps);
  assert.equal((await f.repo.getRound(f.roundId))!.status, "revealed");
  assert.equal(f.sent.length, 1);
  assert.match(texts(f)[0]!, /results are in/);
});

test("a Slack outage never blocks the round; the tick retries the post later, at most 3 attempts in all", async () => {
  const f = await fixture();
  f.fail(true);
  const opened = await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  assert.equal(opened.status, "submitting", "the phase change landed");
  const key = leagueBotNoticeKey("submitting");
  assert.equal((await f.repo.getSlackNotice(f.roundId, key))?.status, "failed");

  const league = (await f.repo.getLeague(f.leagueId))!;
  const round = (await f.repo.getRound(f.roundId))!;
  const later = (n: number) => ({ from: round.status, now: new Date(Date.now() + n * RETRY_AFTER_MS + 1000) });

  // Too soon after the failure: no retry yet.
  await slackRetryHook.run(f.deps, league, round, { from: round.status, now: new Date() });
  assert.equal((await f.repo.getSlackNotice(f.roundId, key))?.attempts, 1);

  await slackRetryHook.run(f.deps, league, round, later(1)); // attempt 2 fails
  await slackRetryHook.run(f.deps, league, round, later(2)); // attempt 3 fails
  await slackRetryHook.run(f.deps, league, round, later(3)); // no attempt 4
  const notice = (await f.repo.getSlackNotice(f.roundId, key))!;
  assert.equal(notice.attempts, 3);
  assert.equal(notice.status, "failed");
  assert.match(notice.error ?? "", /didn't answer/);
  assert.equal(f.sent.length, 0);
});

test("a retry that succeeds posts once and is marked sent", async () => {
  const f = await fixture();
  f.fail(true);
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  f.fail(false);
  const league = (await f.repo.getLeague(f.leagueId))!;
  const round = (await f.repo.getRound(f.roundId))!;
  const ctx = { from: round.status, now: new Date(Date.now() + RETRY_AFTER_MS + 1000) };
  await Promise.all([slackRetryHook.run(f.deps, league, round, ctx), slackRetryHook.run(f.deps, league, round, ctx)]);
  assert.equal(f.sent.length, 1, "two racing retries post once");
  assert.equal((await f.repo.getSlackNotice(f.roundId, leagueBotNoticeKey("submitting")))?.status, "sent");
});

test("the final round's results carry the season wrap-up with the champion", async () => {
  const f = await fixture({ roundCount: 1 });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  await submitAll(f);
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "previewing" });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "voting" });
  await castBallot(f.deps, "u-me", f.roundId, fiveAndFive(f, "u-me"));
  await castBallot(f.deps, "u-sarah", f.roundId, fiveAndFive(f, "u-sarah"));
  await revealRound(f.deps, OWNER, f.roundId);
  const last = texts(f).at(-1)!;
  assert.match(last, /final round of Friday Night! Champion: James \(10 pts\)/);
});

test("head-to-head results list every matchup's outcome", () => {
  const side = (id: string, name: string, votes: number, departed = false) => ({
    player: { id, displayName: name }, song: null, votes, departed,
  });
  const msg = headToHeadResultsMessage(
    { leagueName: "H2H", roundIndex: 2, roundCount: 4, theme: "Covers" },
    {
      format: "headToHead",
      matchups: [
        { matchupId: "r~M0", a: side("a", "Ann", 3), b: side("b", "Bo", 1), outcome: "win", winnerUserId: "a" },
        { matchupId: "r~M1", a: side("c", "Cy", 2), b: side("d", "Di", 2), outcome: "draw" },
        { matchupId: "r~M2", a: side("e", "Ed", 0), b: side("f", "Flo", 0, true), outcome: "walkover", winnerUserId: "e" },
        { matchupId: "r~M3", a: side("g", "Gus", 0), b: side("h", "Hal", 0), outcome: "noContest" },
      ],
      bye: null,
    },
    { champions: ["Ann", "Cy"], record: "3–1" },
  );
  assert.match(unformatted(msg.text), /Ann beat Bo 3–1/);
  assert.match(unformatted(msg.text), /Cy and Di drew 2–2/);
  assert.match(unformatted(msg.text), /Ed wins by walkover \(Flo left\)/);
  assert.doesNotMatch(unformatted(msg.text), /Gus|Hal/);
  assert.match(unformatted(msg.text), /Co-champions: Ann and Cy \(3–1\)/);
});

test("every post pings @channel once; names and themes are escaped; links appear only when APP_URL is set", async () => {
  const prev = process.env.APP_URL;
  process.env.APP_URL = "https://app.example/";
  try {
    const f = await fixture();
    await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { theme: "<!channel> & friends" });
    await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
    const blocks = JSON.stringify(f.sent[0]!.blocks);
    assert.ok(blocks.includes("&lt;!channel&gt; &amp; friends"), "no @channel ping from a theme");
    assert.ok(f.sent[0]!.text.includes("&lt;!channel&gt; &amp; friends"), "the notification text is escaped too");
    assert.ok(f.sent[0]!.text.startsWith("<!channel> "), "the bot pings @channel itself");
    assert.equal(f.sent[0]!.text.match(/<!channel>/g)?.length, 1, "and the theme adds no second ping");
    assert.ok(blocks.includes(`"url":"https://app.example/leagues/${f.leagueId}"`));
  } finally {
    if (prev === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prev;
  }
});

test("a results post escapes display names and song titles in the notification text too", async () => {
  const f = await fixture();
  f.deps.users = { getDisplayName: async () => "<!everyone>" };
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  for (const p of PLAYERS) {
    const sub = await submitSong(f.deps, p, f.roundId, {
      track: { id: `t-${p}`, provider: "mock", providerTrackId: `t-${p}`, title: `<!here> ${p}`, artists: [`Band ${p}`] },
    });
    f.song.set(p, sub.id);
  }
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "previewing" });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "voting" });
  await castBallot(f.deps, "u-me", f.roundId, fiveAndFive(f, "u-me"));
  await revealRound(f.deps, OWNER, f.roundId);
  const results = f.sent.at(-1)!;
  assert.match(results.text, /results are in/);
  for (const part of [results.text, JSON.stringify(results.blocks)]) {
    assert.doesNotMatch(part, /<!everyone>|<!here>/);
    assert.match(part, /&lt;!everyone&gt;/);
  }
});

test("the tick retries a failed results post after the reveal, in a manual league", async () => {
  const f = await fixture();
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  await submitAll(f);
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "previewing" });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "voting" });
  await castBallot(f.deps, "u-me", f.roundId, fiveAndFive(f, "u-me"));
  f.fail(true);
  await revealRound(f.deps, OWNER, f.roundId);
  f.fail(false);
  const before = f.sent.length;

  await runTick(f.deps, { hooks: [slackRetryHook], now: () => new Date(Date.now() + RETRY_AFTER_MS + 1000) });
  assert.equal(f.sent.length, before + 1);
  assert.match(texts(f).at(-1)!, /results are in/);
  assert.equal((await f.repo.getSlackNotice(f.roundId, leagueBotNoticeKey("revealed")))?.status, "sent");
});

test("a post left pending by a sender that died is retried once it's stale, not before", async () => {
  const f = await fixture({ connect: false });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  await connectSlackBot(f.deps, OWNER, f.leagueId, "leagueBot", BOT_URL);
  const key = leagueBotNoticeKey("submitting");
  assert.ok(await f.repo.claimSlackNotice(f.roundId, key, new Date().toISOString())); // claimed, never finished
  const league = (await f.repo.getLeague(f.leagueId))!;
  const round = (await f.repo.getRound(f.roundId))!;

  await slackRetryHook.run(f.deps, league, round, { from: round.status, now: new Date(Date.now() + RETRY_AFTER_MS + 1000) });
  assert.equal(f.sent.length, 0, "a recent pending post may still be in flight");

  await slackRetryHook.run(f.deps, league, round, { from: round.status, now: new Date(Date.now() + STALE_PENDING_MS + 1000) });
  assert.equal(f.sent.length, 1);
  const notice = (await f.repo.getSlackNotice(f.roundId, key))!;
  assert.deepEqual([notice.status, notice.attempts], ["sent", 2]);
});
