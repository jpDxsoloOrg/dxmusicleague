// Shame Post tests (SLK-04): who gets named (and who is only counted), when
// a timed warning fires (once per offset, only inside the phase, only the
// most urgent when several are due, never after the deadline, never when
// nobody is left), the owner's "Shame now" (owner-only, rate-limited,
// retryable after a failure), "Spare me", the settings, and the templates
// (grammar, no back-to-back repeats, nothing left unfilled).

import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository, MemoryUserDirectory } from "../data/memory.ts";
import { ApiError } from "../domain/errors.ts";
import type { SlackMessage } from "../domain/slack.ts";
import type { ShamePhase, ShameUrgency } from "../domain/shame.ts";
import {
  SHAME_NOW_COOLDOWN_MS,
  SHAME_TEMPLATES,
  parseShameOffsets,
  pickTemplate,
  shameTargets,
  shameText,
  timeLeft,
  whoPhrase,
} from "../domain/shame.ts";
import type { Deps } from "./leagues.ts";
import { createLeague, joinLeague } from "./leagues.ts";
import { createRound, updateRound } from "./rounds.ts";
import { submitSong } from "./submissions.ts";
import { castBallot } from "./voting.ts";
import { connectSlackBot, updateSlackSettings } from "./slack.ts";
import { dueOffset, getMyShameStatus, setMyShameOptOut, shameNow, shamePostHook } from "./shame.ts";
import type { SlackTransport } from "../slack/transport.ts";
import type { ShameLineRequest } from "../ai/shameWriter.ts";
import { acceptLine } from "../ai/shameWriter.ts";
import { SlackPostError } from "../slack/transport.ts";

const HOUR = 3_600_000;
const SHAME_URL = "https://hooks.slack.com/services/T0ABC123/B0SHAME2/zyxwVUTS9876qrst";
const OWNER = "u-me";
const PLAYERS = ["u-me", "u-sarah", "u-james"];
const status = (code: number) => (e: unknown) => e instanceof ApiError && e.statusCode === code;

/** Whether a post (after its @channel ping) is one of a bucket's templates,
 *  filled in. Round ids are random, so which line a post uses varies; its
 *  bucket doesn't. */
function fromBucket(post: string, phase: ShamePhase, urgency: ShameUrgency): boolean {
  if (!post.startsWith("<!channel> ")) return false;
  const text = post.slice("<!channel> ".length);
  const escapeRe = (part: string) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return SHAME_TEMPLATES[phase][urgency].some((line) =>
    new RegExp(`^${line.split(/\{\w+\}/).map(escapeRe).join(".*")}$`, "s").test(text),
  );
}

// ---- domain: who gets named ----

test("submitting: members missing a song are named; a spared member is only counted", () => {
  const t = shameTargets({
    phase: "submitting", format: "standard", memberIds: ["a", "b", "c", "d"], allowance: 2,
    submissions: [{ userId: "a" }, { userId: "a" }, { userId: "b" }], ballots: [], spared: new Set(["d"]),
  });
  assert.deepEqual(t, { named: ["b", "c"], anonymous: 1 }, "b used 1 of 2 slots; d is spared");
});

test("voting (standard): members without a ballot; nobody when there's nothing to vote on", () => {
  const base = { phase: "voting" as const, format: "standard" as const, memberIds: ["a", "b", "c"], allowance: 1, spared: new Set<string>() };
  assert.deepEqual(shameTargets({ ...base, submissions: [{ userId: "a" }], ballots: [{ voterId: "b" }] }), { named: ["a", "c"], anonymous: 0 });
  assert.deepEqual(shameTargets({ ...base, submissions: [], ballots: [] }), { named: [], anonymous: 0 });
});

test("voting (head to head): named while everyone can vote; only counted when the panel wouldn't name voters", () => {
  const base = { phase: "voting" as const, format: "headToHead" as const, allowance: 1, submissions: [], ballots: [], spared: new Set<string>() };
  // Four players, two contests: everyone can vote, so voters are nameable.
  assert.deepEqual(
    shameTargets({ ...base, memberIds: ["a", "b", "c", "d"], turnout: { eligible: ["a", "b", "c", "d"], voted: ["a"] } }),
    { named: ["b", "c", "d"], anonymous: 0 },
  );
  // Three players: one contest plus a bye, so only the bye player can vote.
  // Naming them would say who has the bye, so they're only counted.
  assert.deepEqual(
    shameTargets({ ...base, memberIds: ["a", "b", "c"], turnout: { eligible: ["c"], voted: [] } }),
    { named: [], anonymous: 1 },
  );
});

// ---- domain: when a timed warning fires ----

test("dueOffset: the most urgent offset whose time has come, inside the phase, before the deadline", () => {
  const deadline = Date.UTC(2026, 11, 12, 18);
  const at = (hoursLeft: number) => deadline - hoursLeft * HOUR;
  const offsets = [24, 6, 1];
  assert.equal(dueOffset(offsets, deadline, at(30), 3), undefined, "nothing due yet");
  assert.equal(dueOffset(offsets, deadline, at(23), 3), 24);
  assert.equal(dueOffset(offsets, deadline, at(5), 3), 6, "24h and 6h both passed: only the 6h");
  assert.equal(dueOffset(offsets, deadline, at(0.5), 3), 1);
  assert.equal(dueOffset(offsets, deadline, at(-0.1), 3), undefined, "deadline passed");
  // A 1-day phase: the 24h warning would land as the round opens, so it never counts.
  assert.equal(dueOffset(offsets, deadline, at(23), 1), undefined);
  assert.equal(dueOffset(offsets, deadline, at(5), 1), 6);
});

test("offsets: whole hours 1–168, 1 to 5 of them, deduplicated, largest first", () => {
  assert.deepEqual(parseShameOffsets([1, 24, 6, 6]), [24, 6, 1]);
  for (const bad of [[], [0], [169], [1.5], ["6"], [1, 2, 3, 4, 5, 6], "24", undefined]) {
    assert.equal(parseShameOffsets(bad), undefined, JSON.stringify(bad));
  }
});

// ---- domain: wording ----

test("templates: every bucket has at least 8 lines, every line fills in, and none assumes one straggler", () => {
  for (const [phase, buckets] of Object.entries(SHAME_TEMPLATES)) {
    for (const [urgency, pool] of Object.entries(buckets)) {
      assert.ok(pool.length >= 8, `${phase}/${urgency}`);
      assert.equal(new Set(pool).size, pool.length, `${phase}/${urgency} has duplicates`);
      for (const line of pool) {
        // {who} can be several people: verbs and possessives go through {has}/{is}/{hasnt}.
        assert.doesNotMatch(line, /\{who\}('s|-| has\b| is\b| hasn't\b| haven't\b)/, `singular-only grammar: ${line}`);
      }
      for (let slot = 0; slot < pool.length; slot++) {
        const text = shameText({
          roundId: "r1", phase: phase as "submitting", theme: "Rain", names: ["Sam"], anonymous: 1, slot,
          msLeft: urgency === "untimed" ? undefined : urgency === "gentle" ? 20 * HOUR : urgency === "snarky" ? 5 * HOUR : HOUR,
        });
        assert.doesNotMatch(text, /[{}]/, `unfilled placeholder: ${text}`);
      }
    }
  }
});

test("templates: consecutive warnings in a round never repeat a line", () => {
  for (const roundId of ["lg~0001", "lg~0002", "other~0007"]) {
    for (const urgency of ["gentle", "snarky", "dramatic", "untimed"] as const) {
      const picks = [0, 1, 2, 3].map((slot) => pickTemplate(roundId, "submitting", urgency, slot));
      for (let i = 1; i < picks.length; i++) assert.notEqual(picks[i], picks[i - 1]);
    }
  }
});

test("wording: names, mystery people, and grammar for one vs many", () => {
  assert.equal(whoPhrase(["A"], 0), "*A*");
  assert.equal(whoPhrase(["A", "B", "C"], 0), "*A*, *B* and *C*");
  assert.equal(whoPhrase([], 2), "2 mystery people");
  assert.equal(whoPhrase(["A"], 1), "*A* and 1 mystery person");
  assert.equal(timeLeft(5.5 * HOUR), "5 hours");
  assert.equal(timeLeft(30 * 60_000), "30 minutes");
  assert.equal(timeLeft(72 * HOUR), "3 days");
  const one = shameText({ roundId: "r", phase: "voting", theme: "T", names: ["A"], anonymous: 0, msLeft: HOUR, slot: 0 });
  const many = shameText({ roundId: "r", phase: "voting", theme: "T", names: ["A", "B"], anonymous: 0, msLeft: HOUR, slot: 0 });
  assert.doesNotMatch(one, /haven't|\bare\b/);
  assert.doesNotMatch(many, /hasn't|\bis\b(?! not)/);
});

// ---- integration ----

function recorder() {
  const sent: SlackMessage[] = [];
  let failing = false;
  const transport: SlackTransport = {
    async post(_url, message) {
      if (failing) throw new SlackPostError("Slack refused the message (channel_is_archived).");
      sent.push(message);
    },
  };
  return { transport, sent, fail: (on: boolean) => { failing = on; } };
}

async function league(opts: { progression?: "timed" | "manual"; format?: "standard" | "headToHead"; connect?: boolean } = {}) {
  const repo = new MemoryRepository(false);
  const rec = recorder();
  const deps: Deps = { repo, users: new MemoryUserDirectory(), slack: rec.transport };
  const lg = await createLeague(deps, OWNER, {
    name: "Friday Night", musicProvider: "mock", roundCount: 3,
    progression: opts.progression ?? "timed",
    ...(opts.progression === "manual" ? {} : { phaseDays: 2 }),
    ...(opts.format ? { format: opts.format } : {}),
  });
  for (const p of PLAYERS.slice(1)) await joinLeague(deps, p, lg.inviteCode);
  if (opts.connect !== false) await connectSlackBot(deps, OWNER, lg.id, "shamePost", SHAME_URL);
  const r = await createRound(deps, OWNER, lg.id, { theme: "Songs about weather" });
  await updateRound(deps, OWNER, lg.id, r.id, { status: "submitting" });
  return { deps, repo, sent: rec.sent, fail: rec.fail, leagueId: lg.id, roundId: r.id };
}

const submit = (deps: Deps, user: string, roundId: string) =>
  submitSong(deps, user, roundId, { track: { id: `t-${user}`, provider: "mock", providerTrackId: `t-${user}`, title: `Song ${user}`, artists: [`Artist ${user}`] } });

/** Run the hook as the tick would, `hoursLeft` before the submission deadline. */
async function tickAt(f: Awaited<ReturnType<typeof league>>, hoursLeft: number) {
  const lg = (await f.repo.getLeague(f.leagueId))!;
  const round = (await f.repo.getRound(f.roundId))!;
  const now = new Date(new Date(round.submissionDeadline!).getTime() - hoursLeft * HOUR);
  await shamePostHook.run(f.deps, lg, round, { from: round.status, now });
}

test("timed warning: names who hasn't submitted, once per offset, and never someone who has", async () => {
  const f = await league();
  await submit(f.deps, "u-me", f.roundId);
  await tickAt(f, 23); // the 24h warning (2-day phase)
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0]!.text, /\*Sarah\* and \*James\*/);
  assert.doesNotMatch(f.sent[0]!.text, /Curator Max/);
  assert.ok(fromBucket(f.sent[0]!.text, "submitting", "gentle"), "23 hours out is a gentle line");

  await tickAt(f, 22); // same offset again: nothing
  assert.equal(f.sent.length, 1);

  await submit(f.deps, "u-sarah", f.roundId);
  await tickAt(f, 5); // the 6h warning
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1]!.text, /\*James\*/);
  assert.doesNotMatch(f.sent[1]!.text, /Sarah/);
  assert.notEqual(f.sent[1]!.text, f.sent[0]!.text);
});

test("timed warning: nothing when everyone's in, after the deadline, when switched off, or with no Shame Post", async () => {
  const f = await league();
  for (const p of PLAYERS.slice(0, 2)) await submit(f.deps, p, f.roundId);
  await tickAt(f, -1); // deadline passed
  await updateSlackSettings(f.deps, OWNER, f.leagueId, { shamePost: { enabled: false } });
  await tickAt(f, 5);
  assert.equal(f.sent.length, 0);

  await updateSlackSettings(f.deps, OWNER, f.leagueId, { shamePost: { enabled: true } });
  await submit(f.deps, "u-james", f.roundId); // everyone's in (and the timed round moves on)
  const g = await league({ connect: false });
  await tickAt(g, 5);
  assert.equal(f.sent.length + g.sent.length, 0);
});

test("Spare me: a spared member is counted as a mystery person, never named", async () => {
  const f = await league();
  await setMyShameOptOut(f.deps, "u-james", f.leagueId, true);
  assert.deepEqual(await getMyShameStatus(f.deps, "u-james", f.leagueId), { connected: true, spared: true });
  await tickAt(f, 5);
  assert.match(f.sent[0]!.text, /\*Curator Max\*, \*Sarah\* and 1 mystery person/);
  assert.doesNotMatch(f.sent[0]!.text, /James/);

  await setMyShameOptOut(f.deps, "u-james", f.leagueId, false);
  assert.equal((await getMyShameStatus(f.deps, "u-james", f.leagueId)).spared, false);
  await assert.rejects(getMyShameStatus(f.deps, "u-stranger", f.leagueId), status(403));
  await assert.rejects(setMyShameOptOut(f.deps, "u-james", f.leagueId, "yes"), status(400));
});

test("Shame now: owner-only, needs the bot and someone to shame, at most once per 6 hours, and a failure can be retried", async () => {
  const f = await league({ progression: "manual" });
  await assert.rejects(shameNow(f.deps, "u-sarah", f.roundId), status(403));

  // 05:59 UTC, a minute before a 6-hour clock boundary: the cooldown rolls
  // from the post, so 06:01 is still too soon.
  const now = new Date("2026-12-07T05:59:00Z");
  const first = await shameNow(f.deps, OWNER, f.roundId, now);
  assert.deepEqual(first, { named: ["Curator Max", "Sarah", "James"], anonymous: 0 });
  assert.ok(fromBucket(f.sent[0]!.text, "submitting", "untimed"), "a manual league uses the no-deadline lines");
  await assert.rejects(shameNow(f.deps, OWNER, f.roundId, new Date(now.getTime() + 2 * 60_000)), status(409));
  await assert.rejects(shameNow(f.deps, OWNER, f.roundId, new Date(now.getTime() + SHAME_NOW_COOLDOWN_MS - 60_000)), status(409));

  // Six hours on: allowed again. A Slack failure answers 502 and can be retried straight away.
  const later = new Date(now.getTime() + SHAME_NOW_COOLDOWN_MS + 60_000);
  f.fail(true);
  await assert.rejects(shameNow(f.deps, OWNER, f.roundId, later), (e) => e instanceof ApiError && e.statusCode === 502 && /channel_is_archived/.test(e.message));
  f.fail(false);
  await shameNow(f.deps, OWNER, f.roundId, later);
  assert.equal(f.sent.length, 2);

  for (const p of PLAYERS) await submit(f.deps, p, f.roundId);
  await assert.rejects(shameNow(f.deps, OWNER, f.roundId, new Date(later.getTime() + SHAME_NOW_COOLDOWN_MS + 60_000)), status(409));
});

test("Shame now without a Shame Post, or outside submitting/voting, is a 409", async () => {
  const f = await league({ progression: "manual", connect: false });
  await assert.rejects(shameNow(f.deps, OWNER, f.roundId), status(409));
  const g = await league({ progression: "manual" });
  for (const p of PLAYERS) await submit(g.deps, p, g.roundId);
  await updateRound(g.deps, OWNER, g.leagueId, g.roundId, { status: "previewing" });
  await assert.rejects(shameNow(g.deps, OWNER, g.roundId), status(409));
});

test("head to head, 3 players: the voting warning never names the bye player, only counts them", async () => {
  const f = await league({ progression: "manual", format: "headToHead" });
  for (const p of PLAYERS) await submit(f.deps, p, f.roundId);
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "previewing" });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "voting" });
  const out = await shameNow(f.deps, OWNER, f.roundId);
  assert.deepEqual(out, { named: [], anonymous: 1 });
  for (const name of ["Curator Max", "Sarah", "James"]) assert.doesNotMatch(f.sent[0]!.text, new RegExp(name));
  assert.match(f.sent[0]!.text, /1 mystery person/);
});

test("standard voting: names members who haven't voted", async () => {
  const f = await league({ progression: "manual" });
  for (const p of PLAYERS) await submit(f.deps, p, f.roundId);
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "previewing" });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "voting" });
  const songs = await f.repo.getSubmissionsForRound(f.roundId);
  const others = songs.filter((s) => s.userId !== "u-me").map((s) => s.id);
  await castBallot(f.deps, "u-me", f.roundId, { allocations: { [others[0]!]: 5, [others[1]!]: 5 } });
  const out = await shameNow(f.deps, OWNER, f.roundId);
  assert.deepEqual(out, { named: ["Sarah", "James"], anonymous: 0 });
});

test("settings: owner-only, validated, and reported back without any webhook URL", async () => {
  const f = await league();
  await assert.rejects(updateSlackSettings(f.deps, "u-sarah", f.leagueId, { shamePost: { enabled: false } }), status(403));
  await assert.rejects(updateSlackSettings(f.deps, OWNER, f.leagueId, { shamePost: { offsetsHours: [0] } }), status(400));
  await assert.rejects(updateSlackSettings(f.deps, OWNER, f.leagueId, { shamePost: { enabled: "no" } }), status(400));
  const out = await updateSlackSettings(f.deps, OWNER, f.leagueId, { shamePost: { offsetsHours: [3, 12] } });
  assert.deepEqual(out.shamePostSettings, { enabled: true, offsetsHours: [12, 3] });
  assert.doesNotMatch(JSON.stringify(out), /hooks\.slack\.com/);
});

test("every warning carries a button to the league's page when APP_URL is set", async () => {
  const prev = process.env.APP_URL;
  process.env.APP_URL = "https://app.example/";
  try {
    const f = await league();
    await tickAt(f, 23);
    const button = `"url":"https://app.example/leagues/${f.leagueId}"`;
    assert.ok(JSON.stringify(f.sent[0]!.blocks).includes(button), "timed warning");
    assert.match(JSON.stringify(f.sent[0]!.blocks), /Submit a song/);
    await shameNow(f.deps, OWNER, f.roundId);
    assert.ok(JSON.stringify(f.sent[1]!.blocks).includes(button), "Shame now");
  } finally {
    if (prev === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prev;
  }
});

// ---- AI-written lines ----

test("acceptLine: one {who}, one line, no links or mentions, not too long", () => {
  assert.equal(acceptLine('  "🫵 THE SHAME POST sees you, {who}."  '), "🫵 THE SHAME POST sees you, {who}.");
  for (const bad of [
    "",
    "🫵 Nobody named here.",
    "🫵 {who} and {who} again.",
    "🫵 {who}\nsecond line",
    "🫵 {who}, see https://example.com",
    "🫵 {who}, ask @here",
    `🫵 {who} ${"x".repeat(300)}`,
  ]) {
    assert.equal(acceptLine(bad), undefined, bad);
  }
});

test("an AI line is used, with names filled in and everything escaped; the writer never sees a name", async () => {
  const f = await league();
  const seeded = f.deps.users;
  f.deps.users = { getDisplayName: async (id) => (id === "u-sarah" ? "<!everyone> Sarah" : seeded.getDisplayName(id)) };
  const requests: ShameLineRequest[] = [];
  f.deps.shameWriter = {
    async write(request) {
      requests.push(request);
      return '🫵 THE SHAME POST <!channel> & friends: {who} still owe "Songs about weather".';
    },
  };
  await tickAt(f, 5);
  const text = f.sent[0]!.text;
  assert.ok(text.startsWith("<!channel> 🫵 THE SHAME POST &lt;!channel&gt; &amp; friends: "), text);
  assert.equal(text.match(/<!channel>/g)?.length, 1, "the model's words can't ping");
  assert.doesNotMatch(text, /<!everyone>/, "nor can a display name");
  assert.doesNotMatch(text, /\{who\}/);
  assert.deepEqual(requests, [{ phase: "submitting", urgency: "snarky", theme: "Songs about weather", count: 3, timeLeft: "5 hours" }]);
  assert.doesNotMatch(JSON.stringify(requests), /Sarah|James|Max|u-/);
});

test("when the AI writer fails, the post uses a template", async () => {
  const f = await league();
  f.deps.shameWriter = {
    async write() {
      throw new Error("overloaded");
    },
  };
  await tickAt(f, 23);
  assert.equal(f.sent.length, 1);
  assert.ok(fromBucket(f.sent[0]!.text, "submitting", "gentle"));
});

test("no template mentions the league owner", () => {
  for (const phase of Object.values(SHAME_TEMPLATES)) {
    for (const pool of Object.values(phase)) for (const line of pool) assert.doesNotMatch(line, /owner/i, line);
  }
});
