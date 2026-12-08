// The owner's "⏰ Send reminder": a League Bot nudge that counts, never names.

import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository, MemoryUserDirectory } from "../data/memory.ts";
import { ApiError } from "../domain/errors.ts";
import type { SlackMessage } from "../domain/slack.ts";
import type { Deps } from "./leagues.ts";
import { createLeague, joinLeague } from "./leagues.ts";
import { createRound, updateRound } from "./rounds.ts";
import { submitSong } from "./submissions.ts";
import { connectSlackBot } from "./slack.ts";
import { REMINDER_COOLDOWN_MS } from "../domain/slack.ts";
import { sendReminder } from "./remind.ts";
import type { SlackTransport } from "../slack/transport.ts";
import { SlackPostError } from "../slack/transport.ts";

const OWNER = "u-me";
const PLAYERS = ["u-me", "u-sarah", "u-james"];
const BOT_URL = "https://hooks.slack.com/services/T0ABC123/B0BOT111/abcdEFGH1234wxyz";
const status = (code: number) => (e: unknown) => e instanceof ApiError && e.statusCode === code;

async function league(opts: { progression?: "timed" | "manual"; connect?: boolean } = {}) {
  const sent: SlackMessage[] = [];
  let failing = false;
  const slack: SlackTransport = {
    async post(_url, message) {
      if (failing) throw new SlackPostError("Slack refused the message (channel_is_archived).");
      sent.push(message);
    },
  };
  const repo = new MemoryRepository(false);
  const deps: Deps = { repo, users: new MemoryUserDirectory(), slack };
  const progression = opts.progression ?? "timed";
  const lg = await createLeague(deps, OWNER, {
    name: "Friday Night", musicProvider: "mock", roundCount: 3, progression,
    ...(progression === "timed" ? { phaseDays: 2 } : {}),
  });
  for (const p of PLAYERS.slice(1)) await joinLeague(deps, p, lg.inviteCode);
  if (opts.connect !== false) await connectSlackBot(deps, OWNER, lg.id, "leagueBot", BOT_URL);
  const r = await createRound(deps, OWNER, lg.id, { theme: "Songs about weather" });
  await updateRound(deps, OWNER, lg.id, r.id, { status: "submitting" });
  return { deps, repo, sent, fail: (on: boolean) => { failing = on; }, leagueId: lg.id, roundId: r.id };
}

const submit = (deps: Deps, user: string, roundId: string) =>
  submitSong(deps, user, roundId, { track: { id: `t-${user}`, provider: "mock", providerTrackId: `t-${user}`, title: `Song ${user}`, artists: [`Artist ${user}`] } });

test("a reminder pings @channel with a count and the deadline, names nobody, and links the league", async () => {
  const prev = process.env.APP_URL;
  process.env.APP_URL = "https://app.example";
  try {
    const f = await league();
    await submit(f.deps, "u-sarah", f.roundId);
    const before = f.sent.length; // the round-open announcement
    assert.deepEqual(await sendReminder(f.deps, OWNER, f.roundId), { outstanding: 2 });
    assert.equal(f.sent.length, before + 1);
    const post = f.sent.at(-1)!;
    assert.ok(post.text.startsWith("<!channel> ⏰"));
    assert.match(post.text, /2 people still need to submit a song/);
    assert.match(post.text, /Submissions close \*<!date\^/);
    assert.doesNotMatch(JSON.stringify(post), /Sarah|James|Max|u-sarah|u-james/);
    assert.ok(JSON.stringify(post.blocks).includes(`"url":"https://app.example/leagues/${f.leagueId}"`));
  } finally {
    if (prev === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prev;
  }
});

test("voting reminder in a manual league: no deadline line", async () => {
  const f = await league({ progression: "manual" });
  for (const p of PLAYERS) await submit(f.deps, p, f.roundId);
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "previewing" });
  await assert.rejects(sendReminder(f.deps, OWNER, f.roundId), status(409), "not while listening");
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "voting" });
  await sendReminder(f.deps, OWNER, f.roundId);
  const text = f.sent.at(-1)!.text;
  assert.match(text, /3 people still need to vote/);
  assert.doesNotMatch(text, /closes/);
});

test("one straggler reads as one person", async () => {
  const f = await league({ progression: "manual" });
  await submit(f.deps, "u-me", f.roundId);
  await submit(f.deps, "u-sarah", f.roundId);
  await sendReminder(f.deps, OWNER, f.roundId);
  assert.match(f.sent.at(-1)!.text, /1 person still needs to submit a song/);
});

test("owner-only, needs the League Bot and someone to remind, once an hour per phase, and a failure can be retried", async () => {
  const f = await league();
  await assert.rejects(sendReminder(f.deps, "u-sarah", f.roundId), status(403));
  const t0 = new Date("2030-01-01T10:00:00Z");
  f.fail(true);
  await assert.rejects(sendReminder(f.deps, OWNER, f.roundId, t0), status(502));
  f.fail(false);
  await sendReminder(f.deps, OWNER, f.roundId, t0); // straight after a failure
  await assert.rejects(sendReminder(f.deps, OWNER, f.roundId, new Date(t0.getTime() + REMINDER_COOLDOWN_MS - 1)), status(409));
  await sendReminder(f.deps, OWNER, f.roundId, new Date(t0.getTime() + REMINDER_COOLDOWN_MS + 1));

  const g = await league({ connect: false });
  await assert.rejects(sendReminder(g.deps, OWNER, g.roundId), status(409), "no League Bot");

  const h = await league({ progression: "manual" });
  for (const p of PLAYERS) await submit(h.deps, p, h.roundId);
  await assert.rejects(sendReminder(h.deps, OWNER, h.roundId), status(409), "everyone's in");
});
