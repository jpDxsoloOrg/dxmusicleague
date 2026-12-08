// Slack connection tests (SLK-02): an owner connects, tests and disconnects
// each bot independently; nobody else can touch or even read the connection;
// only real Slack webhook URLs are accepted; a Slack failure on "test" comes
// back as a readable 502; deleting the league removes the webhooks; and no
// API response ever carries a webhook URL.

import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository, MemoryUserDirectory } from "../data/memory.ts";
import { ApiError } from "../domain/errors.ts";
import { parseWebhookUrl, webhookHint } from "../domain/slack.ts";
import type { Deps } from "./leagues.ts";
import { createLeague, deleteLeague, joinLeague } from "./leagues.ts";
import { createRound, updateRound } from "./rounds.ts";
import { submitSong } from "./submissions.ts";
import { connectSlackBot, disconnectSlackBot, getSlackStatus, testSlackBot } from "./slack.ts";
import { recordingSlackTransport } from "../slack/transport.ts";
import { buildRoutes, matchRoute } from "../http/routes.ts";

const OWNER = "u-me";
const MEMBER = "u-sarah";
const BOT_URL = "https://hooks.slack.com/services/T0ABC123/B0BOT111/abcdEFGH1234wxyz";
const SHAME_URL = "https://hooks.slack.com/services/T0ABC123/B0SHAME2/zyxwVUTS9876qrst";

async function fixture(opts: { fail?: string } = {}) {
  const slack = recordingSlackTransport(opts);
  const deps: Deps = { repo: new MemoryRepository(false), users: new MemoryUserDirectory(), slack };
  const lg = await createLeague(deps, OWNER, { name: "Friday Night", musicProvider: "mock", roundCount: 3 });
  await joinLeague(deps, MEMBER, lg.inviteCode);
  return { deps, slack, leagueId: lg.id, inviteCode: lg.inviteCode };
}

const status = (code: number) => (e: unknown) => e instanceof ApiError && e.statusCode === code;

test("webhook URLs: only https://hooks.slack.com/services/T…/B…/… is accepted", () => {
  assert.equal(parseWebhookUrl(BOT_URL), BOT_URL);
  assert.equal(parseWebhookUrl(`  ${BOT_URL}\n`), BOT_URL, "trimmed");
  for (const bad of [
    "",
    "http://hooks.slack.com/services/T0ABC123/B0BOT111/abcd",
    "https://hooks.slack.com.evil.example/services/T0ABC123/B0BOT111/abcd",
    "https://evil.example/https://hooks.slack.com/services/T0ABC123/B0BOT111/abcd",
    "https://hooks.slack.com/services/T0ABC123/B0BOT111/abcd/../../x",
    "https://hooks.slack.com/services/T0ABC123/B0BOT111/abcd?x=1",
    "https://hooks.slack.com/workflows/T0ABC123/B0BOT111/abcd",
    "https://user@hooks.slack.com/services/T0ABC123/B0BOT111/abcd",
    42,
    undefined,
  ]) {
    assert.equal(parseWebhookUrl(bad), undefined, String(bad));
  }
  assert.equal(webhookHint(BOT_URL), "…/T0ABC123/…wxyz");
});

test("connect, test and disconnect each bot independently", async () => {
  const f = await fixture();
  assert.deepEqual(await getSlackStatus(f.deps, OWNER, f.leagueId), {
    leagueBot: { connected: false },
    shamePost: { connected: false },
    leagueBotEvents: { roundOpen: true, listening: true, voting: true, results: true },
    shamePostSettings: { enabled: true, offsetsHours: [24, 6, 1] },
    nudgeSettings: { pace: "normal", timeZone: "America/New_York" },
  });

  const afterBot = await connectSlackBot(f.deps, OWNER, f.leagueId, "leagueBot", BOT_URL);
  assert.equal(afterBot.leagueBot.connected, true);
  assert.equal(afterBot.leagueBot.hint, "…/T0ABC123/…wxyz");
  assert.equal(afterBot.shamePost.connected, false);

  const both = await connectSlackBot(f.deps, OWNER, f.leagueId, "shamePost", SHAME_URL);
  assert.equal(both.leagueBot.connected, true, "connecting one bot leaves the other");
  assert.equal(both.shamePost.hint, "…/T0ABC123/…qrst");

  await testSlackBot(f.deps, OWNER, f.leagueId, "leagueBot");
  await testSlackBot(f.deps, OWNER, f.leagueId, "shamePost");
  assert.deepEqual(f.slack.sent.map((s) => s.webhookUrl), [BOT_URL, SHAME_URL], "each bot posts to its own webhook");
  assert.match(f.slack.sent[0]!.message.text, /Music League Bot.*Friday Night/);
  assert.match(f.slack.sent[1]!.message.text, /Shame Post.*Friday Night/);

  const afterDisconnect = await disconnectSlackBot(f.deps, OWNER, f.leagueId, "leagueBot");
  assert.deepEqual(afterDisconnect.leagueBot, { connected: false });
  assert.equal(afterDisconnect.shamePost.connected, true, "disconnecting one bot leaves the other");
  await assert.rejects(testSlackBot(f.deps, OWNER, f.leagueId, "leagueBot"), status(409));
});

test("reconnecting replaces the webhook", async () => {
  const f = await fixture();
  await connectSlackBot(f.deps, OWNER, f.leagueId, "leagueBot", BOT_URL);
  await connectSlackBot(f.deps, OWNER, f.leagueId, "leagueBot", SHAME_URL);
  await testSlackBot(f.deps, OWNER, f.leagueId, "leagueBot");
  assert.equal(f.slack.sent[0]!.webhookUrl, SHAME_URL);
});

test("a bad URL or an unknown bot is a 400, and stores nothing", async () => {
  const f = await fixture();
  await assert.rejects(connectSlackBot(f.deps, OWNER, f.leagueId, "leagueBot", "https://example.com/hook"), status(400));
  await assert.rejects(connectSlackBot(f.deps, OWNER, f.leagueId, "spamBot", BOT_URL), status(400));
  await assert.rejects(testSlackBot(f.deps, OWNER, f.leagueId, "spamBot"), status(400));
  assert.equal(await f.deps.repo.getSlackConnection(f.leagueId), undefined);
});

test("only the owner can read, connect, test or disconnect", async () => {
  const f = await fixture();
  await connectSlackBot(f.deps, OWNER, f.leagueId, "leagueBot", BOT_URL);
  for (const who of [MEMBER, "u-stranger"]) {
    await assert.rejects(getSlackStatus(f.deps, who, f.leagueId), status(403));
    await assert.rejects(connectSlackBot(f.deps, who, f.leagueId, "leagueBot", SHAME_URL), status(403));
    await assert.rejects(testSlackBot(f.deps, who, f.leagueId, "leagueBot"), status(403));
    await assert.rejects(disconnectSlackBot(f.deps, who, f.leagueId, "leagueBot"), status(403));
  }
  assert.equal((await f.deps.repo.getSlackConnection(f.leagueId))?.leagueBot?.webhookUrl, BOT_URL, "unchanged");
  assert.equal(f.slack.sent.length, 0);
  await assert.rejects(getSlackStatus(f.deps, OWNER, "no-such-league"), status(404));
});

test("a Slack failure on test is a 502 with Slack's reason, and the connection stays", async () => {
  const f = await fixture({ fail: "Slack refused the message (channel_is_archived)." });
  await connectSlackBot(f.deps, OWNER, f.leagueId, "shamePost", SHAME_URL);
  await assert.rejects(
    testSlackBot(f.deps, OWNER, f.leagueId, "shamePost"),
    (e: unknown) => e instanceof ApiError && e.statusCode === 502 && /channel_is_archived/.test(e.message),
  );
  assert.equal((await getSlackStatus(f.deps, OWNER, f.leagueId)).shamePost.connected, true);
});

test("deleting the league deletes its webhooks", async () => {
  const f = await fixture();
  await connectSlackBot(f.deps, OWNER, f.leagueId, "leagueBot", BOT_URL);
  await deleteLeague(f.deps, OWNER, f.leagueId);
  assert.equal(await f.deps.repo.getSlackConnection(f.leagueId), undefined);
});

test("no API response carries a webhook URL: every GET, for the owner, a member and a stranger, plus the Slack writes", async () => {
  const f = await fixture();
  const r = await createRound(f.deps, OWNER, f.leagueId, { theme: "Openers" });
  await updateRound(f.deps, OWNER, f.leagueId, r.id, { status: "submitting" });
  await submitSong(f.deps, OWNER, r.id, {
    track: { id: "t-1", provider: "mock", providerTrackId: "t-1", title: "Song", artists: ["A"] },
  });

  const routes = buildRoutes(f.deps);
  const call = async (caller: string, method: string, path: string, body?: unknown): Promise<string> => {
    const match = matchRoute(routes, method, path);
    assert.ok(match, `${method} ${path} is a route`);
    try {
      return JSON.stringify(await match.route.handler({ caller, params: match.params, query: {}, body }));
    } catch (err) {
      return JSON.stringify(err instanceof ApiError ? { error: err.message } : { error: String(err) });
    }
  };

  const bodies: string[] = [
    await call(OWNER, "PUT", `/leagues/${f.leagueId}/slack/leagueBot`, { webhookUrl: BOT_URL }),
    await call(OWNER, "PUT", `/leagues/${f.leagueId}/slack/shamePost`, { webhookUrl: SHAME_URL }),
    await call(OWNER, "POST", `/leagues/${f.leagueId}/slack/leagueBot/test`),
  ];
  const gets = [
    "/leagues",
    "/leagues/browse",
    "/leagues/public",
    `/leagues/${f.leagueId}`,
    `/leagues/${f.leagueId}/public`,
    `/leagues/${f.leagueId}/slack`,
    `/rounds/${r.id}/submissions`,
    `/rounds/${r.id}/my-submissions`,
    `/rounds/${r.id}/submission`,
    `/rounds/${r.id}/my-ballot`,
  ];
  for (const who of [OWNER, MEMBER, "u-stranger"]) {
    for (const path of gets) bodies.push(await call(who, "GET", path));
  }
  bodies.push(await call(OWNER, "PATCH", `/leagues/${f.leagueId}/settings`, { votePoolSize: 10, maxPointsPerSong: 5 }));
  bodies.push(await call(OWNER, "POST", `/leagues/${f.leagueId}/invite`));
  bodies.push(await call(OWNER, "DELETE", `/leagues/${f.leagueId}/slack/shamePost`));

  for (const body of bodies) {
    assert.doesNotMatch(body, /hooks\.slack\.com/);
    assert.doesNotMatch(body, /abcdEFGH1234wxyz|zyxwVUTS9876qrst/);
  }
  // Sanity: the owner's status read did answer (it isn't empty because it failed).
  assert.match(bodies.find((b) => b.includes("leagueBot") && b.includes("connected")) ?? "", /"connected":true/);
});

test("the test message escapes the league name, so it can't ping the channel", async () => {
  const f = await fixture();
  const lg = await createLeague(f.deps, OWNER, { name: "<!channel> & <https://evil.example|pals>", musicProvider: "mock", roundCount: 3 });
  await connectSlackBot(f.deps, OWNER, lg.id, "leagueBot", BOT_URL);
  await testSlackBot(f.deps, OWNER, lg.id, "leagueBot");
  const text = f.slack.sent[0]!.message.text;
  assert.match(text, /&lt;!channel&gt; &amp; &lt;https:\/\/evil.example\|pals&gt;/);
  assert.doesNotMatch(text, /<!channel>|<https:/);
});

test("both test messages link to the league's page when APP_URL is set", async () => {
  const prev = process.env.APP_URL;
  process.env.APP_URL = "https://app.example";
  try {
    const f = await fixture();
    await connectSlackBot(f.deps, OWNER, f.leagueId, "leagueBot", BOT_URL);
    await connectSlackBot(f.deps, OWNER, f.leagueId, "shamePost", SHAME_URL);
    await testSlackBot(f.deps, OWNER, f.leagueId, "leagueBot");
    await testSlackBot(f.deps, OWNER, f.leagueId, "shamePost");
    for (const sent of f.slack.sent) {
      assert.ok(sent.message.text.includes(`<https://app.example/leagues/${f.leagueId}|Friday Night>`), sent.message.text);
    }
  } finally {
    if (prev === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prev;
  }
});
