// AI-written League Bot posts: the facts come from the database and the
// numbers in the post are rendered by code; Claude only writes the voice, and
// sees players only as tokens. Any failure posts the fixed message. Phase
// changes hand the post to the background worker.

import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository, MemoryUserDirectory } from "../data/memory.ts";
import type { SlackMessage } from "../domain/slack.ts";
import type { Deps } from "./leagues.ts";
import { createLeague, joinLeague } from "./leagues.ts";
import { createRound, updateRound } from "./rounds.ts";
import { submitSong } from "./submissions.ts";
import { castBallot, revealRound } from "./voting.ts";
import { connectSlackBot } from "./slack.ts";
import { runAnnouncementJob } from "./announce.ts";
import { sendReminder } from "./remind.ts";
import type { PostFacts, PostStory, PostWriter } from "../ai/postWriter.ts";
import { acceptStory } from "../ai/postWriter.ts";
import type { AnnouncementJob } from "../slack/handoff.ts";

import { setBannedSongs } from "./banned.ts";

const OWNER = "u-me";
const PLAYERS = ["u-me", "u-sarah", "u-james"];
const BOT_URL = "https://hooks.slack.com/services/T0ABC123/B0BOT111/abcdEFGH1234wxyz";

const STORY: PostStory = {
  headline: "⛈️ ROUND 1 IS DONE ⛈️",
  intro: ["{P1} brought the thunder <!channel>."],
  afterResults: ["Honourable mention to {P2}."],
  afterLeaderboard: ["{P1} leads the pack."],
  signoff: "Round 2 is next!",
};

function recordingWriter(story: PostStory = STORY) {
  const calls: { facts: PostFacts; players: readonly string[] }[] = [];
  const writer: PostWriter = {
    async write(facts, players) {
      calls.push({ facts, players });
      return story;
    },
  };
  return { writer, calls };
}

async function fixture(writer?: PostWriter) {
  const sent: SlackMessage[] = [];
  const repo = new MemoryRepository(false);
  const deps: Deps = {
    repo,
    users: new MemoryUserDirectory(),
    slack: { post: async (_url, message) => void sent.push(message) },
    postWriter: writer,
  };
  const lg = await createLeague(deps, OWNER, { name: "Friday Night", musicProvider: "mock", roundCount: 3, progression: "manual" });
  for (const p of PLAYERS.slice(1)) await joinLeague(deps, p, lg.inviteCode);
  await connectSlackBot(deps, OWNER, lg.id, "leagueBot", BOT_URL);
  const r = await createRound(deps, OWNER, lg.id, { theme: "Songs about weather", description: "Rain or shine" });
  const song = new Map<string, string>();
  const submitAll = async () => {
    for (const p of PLAYERS) {
      const sub = await submitSong(deps, p, r.id, {
        track: { id: `t-${p}`, provider: "mock", providerTrackId: `t-${p}`, title: `Anthem of ${p}`, artists: [`Band ${p}`] },
      });
      song.set(p, sub.id);
    }
  };
  return { deps, repo, sent, leagueId: lg.id, roundId: r.id, song, submitAll };
}

test("acceptStory: valid JSON with known tokens only, no links, sections the kind doesn't use emptied", () => {
  const ok = JSON.stringify(STORY);
  assert.deepEqual(acceptStory(ok, "results", ["{P1}", "{P2}"]), STORY);
  const opening = acceptStory(ok, "roundOpen", ["{P1}", "{P2}"]);
  assert.deepEqual(opening?.afterResults, []);
  assert.deepEqual(opening?.afterLeaderboard, []);
  const bad = (patch: Partial<PostStory>) => JSON.stringify({ ...STORY, ...patch });
  for (const [why, raw, players] of [
    ["not JSON", "{oops", ["{P1}", "{P2}"]],
    ["a token for nobody", ok, ["{P1}"]],
    ["no tokens before the reveal", ok, []],
    ["a stray placeholder", bad({ signoff: "See you {soon}" }), ["{P1}", "{P2}"]],
    ["a link", bad({ signoff: "https://evil.example" }), ["{P1}", "{P2}"]],
    ["a mention", bad({ signoff: "ping @everyone" }), ["{P1}", "{P2}"]],
    ["a line break", bad({ intro: ["one\ntwo"] }), ["{P1}", "{P2}"]],
    ["no intro", bad({ intro: [] }), ["{P1}", "{P2}"]],
    ["too many paragraphs", bad({ intro: ["a", "b", "c", "d", "e"] }), ["{P1}", "{P2}"]],
    ["a paragraph too long", bad({ intro: ["x".repeat(700)] }), ["{P1}", "{P2}"]],
  ] as const) {
    assert.equal(acceptStory(raw, "results", players), undefined, why);
  }
});

test("results: real numbers in code-rendered lines, AI words around them, names filled in, nothing escapes", async () => {
  const { writer, calls } = recordingWriter();
  const f = await fixture(writer);
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  await f.submitAll();
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "previewing" });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "voting" });
  // James 10, Sarah 5, Max 5.
  await castBallot(f.deps, "u-me", f.roundId, { allocations: { [f.song.get("u-sarah")!]: 5, [f.song.get("u-james")!]: 5 } });
  await castBallot(f.deps, "u-sarah", f.roundId, { allocations: { [f.song.get("u-me")!]: 5, [f.song.get("u-james")!]: 5 } });
  await revealRound(f.deps, OWNER, f.roundId);

  const results = calls.at(-1)!;
  assert.equal(results.facts.kind, "results");
  assert.deepEqual(results.players, ["{P1}", "{P2}", "{P3}"]);
  assert.deepEqual(results.facts.results?.songs?.map((s) => [s.player, s.rank, s.points]), [
    ["{P1}", 1, 10],
    ["{P2}", 2, 5],
    ["{P3}", 3, 5],
  ]);
  assert.equal(results.facts.results?.nextRound, 2);
  assert.doesNotMatch(JSON.stringify(calls), /Sarah|James|Curator Max/, "the writer never sees a display name");

  const text = f.sent.at(-1)!.text;
  assert.ok(text.startsWith("<!channel> *⛈️ ROUND 1 IS DONE ⛈️*"), text);
  assert.equal(text.match(/<!channel>/g)?.length, 1, "the model's words can't ping");
  assert.match(text, /James brought the thunder &lt;!channel&gt;\./);
  assert.match(text, /🏆 \*Round 1 winner:\*\n🥇 \*James\* with “Anthem of u-james” by Band u-james, 10 pts/);
  assert.match(text, /\*The rest of the podium:\*\n🥈 \*\w[\w ]*\* with .*, 5 pts\n🥉 \*\w[\w ]*\* with .*, 5 pts/);
  assert.match(text, /🏆 \*Overall leaderboard after Round 1:\*\n🥇 \*James\*, 10 pts\n🥈 \*Curator Max\* and \*Sarah\*, 5 pts/);
  assert.match(text, /James leads the pack\.\n\nRound 2 is next!$/);
});

test("before the reveal: no players, no tokens; listening gets the song titles members already see", async () => {
  const { writer, calls } = recordingWriter({ ...STORY, intro: ["Get ready."], afterResults: [], afterLeaderboard: [] });
  const f = await fixture(writer);
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  await f.submitAll();
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "previewing" });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "voting" });

  assert.deepEqual(calls.map((c) => c.facts.kind), ["roundOpen", "listening", "voting"]);
  for (const c of calls) assert.deepEqual(c.players, []);
  assert.deepEqual(calls[1]!.facts.songs?.map((s) => s.title).sort(), ["Anthem of u-james", "Anthem of u-me", "Anthem of u-sarah"]);
  assert.doesNotMatch(JSON.stringify(calls), /Sarah|James|Curator|"player"|userId/, "no names, no players");
  assert.match(f.sent[0]!.text, /Get ready\.\n\n📝 _Rain or shine_\n🎵 Submit your song\./);
  assert.match(f.sent[1]!.text, /🎵 3 songs in the playlist\./);
  assert.match(f.sent[2]!.text, /🗳️ Get your votes in\./);
});

test("round open: banned songs stay a surprise — no count, no titles, in the AI facts or the post", async () => {
  const banned = [1, 2].map((n) => ({ id: `b${n}`, provider: "mock", providerTrackId: `b${n}`, title: `Forbidden ${n}`, artists: [`Nope ${n}`] }));
  const { writer, calls } = recordingWriter({ ...STORY, intro: ["Get ready."], afterResults: [], afterLeaderboard: [] });
  const f = await fixture(writer);
  await setBannedSongs(f.deps, OWNER, f.leagueId, f.roundId, banned);
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  assert.doesNotMatch(JSON.stringify(calls), /Forbidden|Nope|banned/i);
  assert.doesNotMatch(f.sent[0]!.text, /Forbidden|Nope|banned|🚫/i);
});

test("when the writer fails, the fixed message goes out", async () => {
  const f = await fixture({
    async write() {
      throw new Error("overloaded");
    },
  });
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  assert.match(f.sent[0]!.text, /Round 1 of 3: "Songs about weather"\* is open!/);
});

test("a phase change hands the post off; the worker writes it once; a failed hand-off posts the fixed message", async () => {
  const { writer, calls } = recordingWriter({ ...STORY, intro: ["Get ready."] });
  const f = await fixture(writer);
  const jobs: AnnouncementJob[] = [];
  f.deps.handoff = async (job) => void jobs.push(job);
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  assert.deepEqual(jobs, [{ roundId: f.roundId, status: "submitting" }]);
  assert.equal(f.sent.length, 0, "nothing posted in the request");

  await runAnnouncementJob(f.deps, jobs[0]!);
  await runAnnouncementJob(f.deps, jobs[0]!); // a duplicate delivery
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0]!.text, /Get ready\./);

  f.deps.handoff = async () => {
    throw new Error("Lambda said no");
  };
  const before = calls.length;
  await f.submitAll();
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "previewing" });
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1]!.text, /closed for submissions/, "the fixed message, posted inline");
  assert.equal(calls.length, before, "the writer isn't called inside the request");
});

test("the owner's reminder is AI-written around a code-rendered count", async () => {
  const { writer, calls } = recordingWriter({ ...STORY, intro: ["Clock's ticking."], afterResults: [], afterLeaderboard: [] });
  const f = await fixture(writer);
  await updateRound(f.deps, OWNER, f.leagueId, f.roundId, { status: "submitting" });
  await sendReminder(f.deps, OWNER, f.roundId);
  const reminder = calls.at(-1)!;
  assert.equal(reminder.facts.kind, "reminder");
  assert.deepEqual(reminder.facts.reminder, { owed: "a song", people: 3 });
  assert.match(f.sent.at(-1)!.text, /Clock's ticking\.\n\n⏰ 3 people still need to submit a song\./);
});
