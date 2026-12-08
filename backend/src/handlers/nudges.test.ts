// Automatic nudges in leagues without a timer: a reminder, then escalating
// Shame Post warnings, spaced by the pace, capped, never in quiet hours, reset
// by the owner's own presses, and an "everyone's in" ping for the host.

import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository, MemoryUserDirectory } from "../data/memory.ts";
import { ApiError } from "../domain/errors.ts";
import type { SlackMessage } from "../domain/slack.ts";
import type { Deps } from "./leagues.ts";
import { createLeague, joinLeague } from "./leagues.ts";
import { createRound, updateRound } from "./rounds.ts";
import { submitSong } from "./submissions.ts";
import { connectSlackBot, updateSlackSettings } from "./slack.ts";
import { sendReminder } from "./remind.ts";
import { nudgeHook } from "./nudges.ts";

const HOUR = 3_600_000;
const OWNER = "u-me";
const PLAYERS = ["u-me", "u-sarah", "u-james"];
const BOT_URL = "https://hooks.slack.com/services/T0ABC123/B0BOT111/abcdEFGH1234wxyz";
const SHAME_URL = "https://hooks.slack.com/services/T0ABC123/B0SHAME2/zyxwVUTS9876qrst";
/** Monday 10:00 in New York (UTC−5 in January). */
const T0 = new Date("2030-01-07T15:00:00Z").getTime();
const at = (hours: number) => new Date(T0 + hours * HOUR);
const status = (code: number) => (e: unknown) => e instanceof ApiError && e.statusCode === code;

async function league(opts: { progression?: "manual" | "timed"; shamePost?: boolean } = {}) {
  const sent: { url: string; message: SlackMessage }[] = [];
  const repo = new MemoryRepository(false);
  const deps: Deps = {
    repo,
    users: new MemoryUserDirectory(),
    slack: { post: async (url, message) => void sent.push({ url, message }) },
  };
  const progression = opts.progression ?? "manual";
  const lg = await createLeague(deps, OWNER, {
    name: "Friday Night", musicProvider: "mock", roundCount: 3, progression,
    ...(progression === "timed" ? { phaseDays: 3 } : {}),
  });
  for (const p of PLAYERS.slice(1)) await joinLeague(deps, p, lg.inviteCode);
  await connectSlackBot(deps, OWNER, lg.id, "leagueBot", BOT_URL);
  if (opts.shamePost !== false) await connectSlackBot(deps, OWNER, lg.id, "shamePost", SHAME_URL);
  const r = await createRound(deps, OWNER, lg.id, { theme: "Songs about weather" });
  await updateRound(deps, OWNER, lg.id, r.id, { status: "submitting" });
  sent.length = 0; // drop the round-open announcement
  const tick = async (hours: number) => {
    const lgNow = (await repo.getLeague(lg.id))!;
    const round = (await repo.getRound(r.id))!;
    await nudgeHook.run(deps, lgNow, round, { from: round.status, now: at(hours) });
  };
  const submit = (user: string) =>
    submitSong(deps, user, r.id, { track: { id: `t-${user}`, provider: "mock", providerTrackId: `t-${user}`, title: `Song ${user}`, artists: [`Artist ${user}`] } });
  return { deps, repo, sent, leagueId: lg.id, roundId: r.id, tick, submit };
}

const bots = (sent: { url: string }[]) => sent.map((s) => (s.url === BOT_URL ? "bot" : "shame"));

test("the ladder: a reminder at 48h, then three escalating Shame Posts 48h apart, then quiet", async () => {
  const f = await league();
  await f.tick(0); // starts the phase clock
  await f.tick(47);
  assert.equal(f.sent.length, 0, "nothing before the first gap");
  await f.tick(48);
  assert.deepEqual(bots(f.sent), ["bot"]);
  assert.match(f.sent[0]!.message.text, /3 people still need to submit a song/);
  await f.tick(48.2); // the next tick: same step already claimed
  await f.tick(95);
  assert.equal(f.sent.length, 1);
  await f.tick(96);
  await f.tick(144);
  await f.tick(192);
  assert.deepEqual(bots(f.sent), ["bot", "shame", "shame", "shame"]);
  assert.match(f.sent[1]!.message.text, /\*Curator Max\*, \*Sarah\* and \*James\*/);
  await f.tick(240);
  await f.tick(480);
  assert.equal(f.sent.length, 4, "capped at four per phase");
});

test("quiet hours: nothing posts at 3am league time; it waits for 9am", async () => {
  const f = await league();
  await f.tick(0);
  await f.tick(48 + 17); // Wednesday 03:00 in New York
  assert.equal(f.sent.length, 0);
  await f.tick(48 + 23); // Wednesday 09:00
  assert.equal(f.sent.length, 1);

  await updateSlackSettings(f.deps, OWNER, f.leagueId, { nudges: { timeZone: "Asia/Tokyo" } });
  await f.tick(96 + 23); // Friday 09:00 New York = 23:00 Tokyo
  assert.equal(f.sent.length, 1, "quiet hours follow the league's timezone");
});

test("the owner's own reminder resets the clock", async () => {
  const f = await league();
  await f.tick(0);
  await sendReminder(f.deps, OWNER, f.roundId, at(30)); // Tuesday 16:00
  assert.equal(f.sent.length, 1);
  await f.tick(48);
  assert.equal(f.sent.length, 1, "only 18 hours since the owner's reminder");
  await f.tick(77);
  assert.equal(f.sent.length, 1);
  await f.tick(78); // 48 hours after the owner's reminder
  assert.equal(f.sent.length, 2);
});

test("when most people are in, the first nudge is the Shame Post; without it, reminders only", async () => {
  const f = await league();
  await f.submit("u-me");
  await f.submit("u-sarah");
  await f.tick(0);
  await f.tick(48);
  assert.deepEqual(bots(f.sent), ["shame"]);
  assert.match(f.sent[0]!.message.text, /James/);
  assert.doesNotMatch(f.sent[0]!.message.text, /Sarah|Curator Max/);

  const g = await league({ shamePost: false });
  await g.tick(0);
  await g.tick(48);
  await g.tick(96);
  assert.deepEqual(bots(g.sent), ["bot", "bot"]);
});

test("everyone's in: the League Bot hands over to the host, once", async () => {
  const f = await league();
  await f.tick(0);
  for (const p of PLAYERS) await f.submit(p);
  await f.tick(1);
  await f.tick(2);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0]!.url, BOT_URL);
  assert.match(f.sent[0]!.message.text, /has every song in!.*All 3 songs are submitted\. Over to the host/s);
});

test("off, timed leagues and closed phases post nothing", async () => {
  const off = await league();
  await updateSlackSettings(off.deps, OWNER, off.leagueId, { nudges: { pace: "off" } });
  await off.tick(0);
  await off.tick(48);
  await off.tick(96);
  assert.equal(off.sent.length, 0);

  const timed = await league({ progression: "timed" });
  await timed.tick(0);
  await timed.tick(48);
  assert.equal(timed.sent.length, 0, "timed leagues have deadline warnings instead");

  const listening = await league();
  await updateRound(listening.deps, OWNER, listening.leagueId, listening.roundId, { status: "previewing" });
  listening.sent.length = 0;
  await listening.tick(0);
  await listening.tick(48);
  assert.equal(listening.sent.length, 0);
});

test("brisk pace is 36 hours; settings are validated and owner-only", async () => {
  const f = await league();
  const after = await updateSlackSettings(f.deps, OWNER, f.leagueId, { nudges: { pace: "brisk" } });
  assert.deepEqual(after.nudgeSettings, { pace: "brisk", timeZone: "America/New_York" });
  await f.tick(-12); // clock starts Sunday 22:00
  await f.tick(23); // Tuesday 09:00: 35 hours
  assert.equal(f.sent.length, 0);
  await f.tick(24); // 36 hours
  assert.equal(f.sent.length, 1);

  await assert.rejects(updateSlackSettings(f.deps, OWNER, f.leagueId, { nudges: { pace: "hourly" } }), status(400));
  await assert.rejects(updateSlackSettings(f.deps, OWNER, f.leagueId, { nudges: { timeZone: "Mars/Olympus" } }), status(400));
  await assert.rejects(updateSlackSettings(f.deps, "u-sarah", f.leagueId, { nudges: { pace: "off" } }), status(403));
});
