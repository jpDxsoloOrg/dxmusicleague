// Slack connection (SLK-02): an owner connects, tests and disconnects each of
// the league's two Slack bots. Owner-only, all of it, including reading the
// status. Webhook URLs go in and never come out: every response is a
// `SlackStatus` (connected + a short hint), built by `slackStatus`.

import { ApiError, badRequest, conflict } from "../domain/errors.ts";
import type { LeagueBotEvents, SlackBot, SlackMessage, SlackStatus } from "../domain/slack.ts";
import type { ShamePostSettings } from "../domain/shame.ts";
import { parseShameOffsets, shameSettings } from "../domain/shame.ts";
import type { NudgeSettings } from "../domain/nudges.ts";
import { NUDGE_PACES, isNudgePace, isTimeZone, nudgeSettings } from "../domain/nudges.ts";
import { LEAGUE_BOT_EVENTS, SLACK_BOT_NAMES, isSlackBot, leagueBotEvents, parseWebhookUrl, slackEscape, slackStatus } from "../domain/slack.ts";
import type { League } from "../domain/types.ts";
import type { Deps } from "./leagues.ts";
import { ownedLeague } from "./leagues.ts";
import { SlackPostError, slackTransport } from "../slack/transport.ts";
import { leagueUrl } from "../slack/links.ts";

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
  const link = leagueUrl(league.id);
  const name = link ? `<${link}|${slackEscape(league.name)}>` : slackEscape(league.name);
  const text =
    bot === "leagueBot"
      ? `🎵 ${SLACK_BOT_NAMES.leagueBot} is connected to ${name}. Round updates will show up here.`
      : `🫵 ${SLACK_BOT_NAMES.shamePost} is now watching ${name}. Miss a deadline and everyone will know. This was only a test. Next time it won't be.`;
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

/** Only the League Bot switches sent change; unknown keys are ignored. */
function applyLeagueBotEvents(current: LeagueBotEvents, raw: unknown): LeagueBotEvents {
  if (!raw || typeof raw !== "object") throw badRequest("Send leagueBotEvents as an object of on/off switches.");
  const patch = raw as Record<string, unknown>;
  const events = { ...current };
  for (const key of LEAGUE_BOT_EVENTS) {
    const value = patch[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw badRequest(`${key} must be true or false.`);
    events[key] = value;
  }
  return events;
}

function applyShamePostSettings(current: ShamePostSettings, raw: unknown): ShamePostSettings {
  if (!raw || typeof raw !== "object") throw badRequest("Send shamePost as an object.");
  const patch = raw as Record<string, unknown>;
  const settings = { ...current };
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== "boolean") throw badRequest("shamePost.enabled must be true or false.");
    settings.enabled = patch.enabled;
  }
  if (patch.offsetsHours !== undefined) {
    const offsets = parseShameOffsets(patch.offsetsHours);
    if (!offsets) throw badRequest("Warning times must be 1 to 5 whole hours, each between 1 and 168.");
    settings.offsetsHours = offsets;
  }
  return settings;
}

function applyNudgeSettings(current: NudgeSettings, raw: unknown): NudgeSettings {
  if (!raw || typeof raw !== "object") throw badRequest("Send nudges as an object.");
  const patch = raw as Record<string, unknown>;
  const settings = { ...current };
  if (patch.pace !== undefined) {
    if (!isNudgePace(patch.pace)) throw badRequest(`nudges.pace must be one of ${NUDGE_PACES.join(", ")}.`);
    settings.pace = patch.pace;
  }
  if (patch.timeZone !== undefined) {
    if (!isTimeZone(patch.timeZone)) throw badRequest("nudges.timeZone must be a timezone like America/New_York.");
    settings.timeZone = patch.timeZone;
  }
  return settings;
}

/** PATCH /leagues/{id}/slack: any of `leagueBotEvents` (SLK-03), `shamePost`
 *  (`{ enabled?, offsetsHours? }`, SLK-04) and `nudges` (`{ pace?, timeZone? }`).
 *  Each part is validated before anything is saved. */
export async function updateSlackSettings(
  deps: Deps,
  caller: string,
  leagueId: string,
  body: Record<string, unknown>,
): Promise<SlackStatus> {
  await ownedLeague(deps, caller, leagueId);
  const conn = await deps.repo.getSlackConnection(leagueId);
  const events = body.leagueBotEvents === undefined ? undefined : applyLeagueBotEvents(leagueBotEvents(conn), body.leagueBotEvents);
  const shame = body.shamePost === undefined ? undefined : applyShamePostSettings(shameSettings(conn?.shamePostSettings), body.shamePost);
  const nudges = body.nudges === undefined ? undefined : applyNudgeSettings(nudgeSettings(conn?.nudgeSettings), body.nudges);
  if (events) await deps.repo.setLeagueBotEvents(leagueId, events);
  if (shame) await deps.repo.setShamePostSettings(leagueId, shame);
  if (nudges) await deps.repo.setNudgeSettings(leagueId, nudges);
  return slackStatus(await deps.repo.getSlackConnection(leagueId));
}
