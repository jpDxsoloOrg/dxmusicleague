// Slack connection (SLK-02): an owner connects, tests and disconnects each of
// the league's two Slack bots. Owner-only, all of it, including reading the
// status. Webhook URLs go in and never come out: every response is a
// `SlackStatus` (connected + a short hint), built by `slackStatus`.

import { ApiError, badRequest, conflict } from "../domain/errors.ts";
import type { LeagueBotEvents, SlackBot, SlackMessage, SlackStatus } from "../domain/slack.ts";
import { parseShameOffsets, shameSettings } from "../domain/shame.ts";
import { LEAGUE_BOT_EVENTS, SLACK_BOT_NAMES, isSlackBot, leagueBotEvents, parseWebhookUrl, slackEscape, slackStatus } from "../domain/slack.ts";
import type { League } from "../domain/types.ts";
import type { Deps } from "./leagues.ts";
import { ownedLeague } from "./leagues.ts";
import { SlackPostError, slackTransport } from "../slack/transport.ts";

function asBot(raw: string | undefined): SlackBot {
  if (!isSlackBot(raw)) throw badRequest("Unknown Slack bot. Use leagueBot or shamePost.");
  return raw;
}

export async function getSlackStatus(deps: Deps, caller: string, leagueId: string): Promise<SlackStatus> {
  await ownedLeague(deps, caller, leagueId);
  return slackStatus(await deps.repo.getSlackConnection(leagueId));
}

export async function connectSlackBot(
  deps: Deps,
  caller: string,
  leagueId: string,
  rawBot: string | undefined,
  rawUrl: unknown,
): Promise<SlackStatus> {
  const bot = asBot(rawBot);
  await ownedLeague(deps, caller, leagueId);
  const webhookUrl = parseWebhookUrl(rawUrl);
  if (!webhookUrl) {
    throw badRequest("That isn't a Slack webhook URL. It should look like https://hooks.slack.com/services/T…/B…/….");
  }
  await deps.repo.setSlackWebhook(leagueId, bot, webhookUrl, new Date().toISOString());
  return slackStatus(await deps.repo.getSlackConnection(leagueId));
}

export async function disconnectSlackBot(
  deps: Deps,
  caller: string,
  leagueId: string,
  rawBot: string | undefined,
): Promise<SlackStatus> {
  const bot = asBot(rawBot);
  await ownedLeague(deps, caller, leagueId);
  await deps.repo.setSlackWebhook(leagueId, bot, null, new Date().toISOString());
  return slackStatus(await deps.repo.getSlackConnection(leagueId));
}

export function testMessage(bot: SlackBot, league: League): SlackMessage {
  const name = slackEscape(league.name);
  const text =
    bot === "leagueBot"
      ? `🎵 ${SLACK_BOT_NAMES.leagueBot} is connected to "${name}". Round updates will show up here.`
      : `🫵 ${SLACK_BOT_NAMES.shamePost} is now watching "${name}". Miss a deadline and everyone will know. This was only a test. Next time it won't be.`;
  return { text };
}

/** Post a test message through one bot. Unlike announcements, a failure is
 *  the point of the button, so it comes back to the owner as a 502 with
 *  Slack's reason. */
export async function testSlackBot(
  deps: Deps,
  caller: string,
  leagueId: string,
  rawBot: string | undefined,
): Promise<{ ok: true }> {
  const bot = asBot(rawBot);
  const league = await ownedLeague(deps, caller, leagueId);
  const hook = (await deps.repo.getSlackConnection(leagueId))?.[bot];
  if (!hook) throw conflict(`${SLACK_BOT_NAMES[bot]} isn't connected yet.`);
  try {
    await slackTransport(deps).post(hook.webhookUrl, testMessage(bot, league));
  } catch (err) {
    const reason = err instanceof SlackPostError ? err.message : "Couldn't reach Slack.";
    throw new ApiError(502, reason);
  }
  return { ok: true };
}

/** Switch League Bot announcements on or off per event (SLK-03). Only the
 *  booleans sent change; anything else in the body is ignored. */
export async function updateLeagueBotEvents(
  deps: Deps,
  caller: string,
  leagueId: string,
  raw: unknown,
): Promise<SlackStatus> {
  await ownedLeague(deps, caller, leagueId);
  if (!raw || typeof raw !== "object") throw badRequest("Send leagueBotEvents as an object of on/off switches.");
  const patch = raw as Record<string, unknown>;
  const events: LeagueBotEvents = leagueBotEvents(await deps.repo.getSlackConnection(leagueId));
  for (const key of LEAGUE_BOT_EVENTS) {
    if (patch[key] === undefined) continue;
    if (typeof patch[key] !== "boolean") throw badRequest(`${key} must be true or false.`);
    events[key] = patch[key];
  }
  await deps.repo.setLeagueBotEvents(leagueId, events);
  return slackStatus(await deps.repo.getSlackConnection(leagueId));
}

/** PATCH /leagues/{id}/slack: either or both of `leagueBotEvents` (SLK-03)
 *  and `shamePost` (`{ enabled?, offsetsHours? }`, SLK-04). Each part is
 *  validated before anything is saved. */
export async function updateSlackSettings(
  deps: Deps,
  caller: string,
  leagueId: string,
  body: Record<string, unknown>,
): Promise<SlackStatus> {
  await ownedLeague(deps, caller, leagueId);
  const shameRaw = body.shamePost;
  let shame;
  if (shameRaw !== undefined) {
    if (!shameRaw || typeof shameRaw !== "object") throw badRequest("Send shamePost as an object.");
    const patch = shameRaw as Record<string, unknown>;
    shame = shameSettings((await deps.repo.getSlackConnection(leagueId))?.shamePostSettings);
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== "boolean") throw badRequest("shamePost.enabled must be true or false.");
      shame.enabled = patch.enabled;
    }
    if (patch.offsetsHours !== undefined) {
      const offsets = parseShameOffsets(patch.offsetsHours);
      if (!offsets) throw badRequest("Warning times must be 1 to 5 whole hours, each between 1 and 168.");
      shame.offsetsHours = offsets;
    }
  }
  if (body.leagueBotEvents !== undefined) await updateLeagueBotEvents(deps, caller, leagueId, body.leagueBotEvents);
  if (shame) await deps.repo.setShamePostSettings(leagueId, shame);
  return slackStatus(await deps.repo.getSlackConnection(leagueId));
}
