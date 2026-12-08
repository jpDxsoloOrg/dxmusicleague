// The owner's "⏰ Send reminder": a manual nudge through the League Bot, for
// leagues that want a reminder without the Shame Post's name-calling. It
// gives only a count of who still owes a song or vote, never names, so it
// leaks nothing about who has submitted or (in head to head) who plays whom.
// The wording is AI-written when a writer is available (handlers/stories.ts),
// with the fixed `reminderMessage` as the fallback.
//
// Like "Shame now" it rests between presses: one notice per phase
// (`leagueBot:<phase>:reminder`), re-claimable once the last post is an hour
// old or failed. The tick's retry hook only retries the phase announcements,
// so a failed reminder is simply pressed again.

import { ApiError, conflict, forbidden, notFound } from "../domain/errors.ts";
import { REMINDER_COOLDOWN_MS } from "../domain/slack.ts";
import type { Deps } from "./leagues.ts";
import { roundContext } from "./announce.ts";
import { loadShameTargets } from "./shame.ts";
import { reminderMessage } from "../slack/messages.ts";
import { aiRoundMessage } from "./stories.ts";

/** The owner waits on the button, inside a 15-second API Lambda, with a
 *  Slack post of up to 3 seconds still to come. */
const REMINDER_AI_TIMEOUT_MS = 9000;
import { SlackPostError, slackTransport } from "../slack/transport.ts";

export interface ReminderResult {
  /** How many members the reminder said still owe a song or vote. */
  outstanding: number;
}

export async function sendReminder(deps: Deps, caller: string, roundId: string, now = new Date()): Promise<ReminderResult> {
  const round = await deps.repo.getRound(roundId);
  if (!round) throw notFound("That round doesn't exist.");
  const league = await deps.repo.getLeague(round.leagueId);
  if (!league) throw notFound("That league doesn't exist.");
  if (league.ownerId !== caller) throw forbidden("Only the league owner can send a reminder.");
  const phase = round.status === "submitting" || round.status === "voting" ? round.status : undefined;
  if (!phase) throw conflict("Reminders only work while a round is taking songs or votes.");
  const hook = (await deps.repo.getSlackConnection(league.id))?.leagueBot;
  if (!hook) throw conflict("Connect the Music League Bot in League settings → Slack first.");

  // Counted like the Shame Post's stragglers, but nobody is spared from a count.
  const targets = await loadShameTargets(deps, league, round, phase, []);
  const outstanding = targets.named.length + targets.anonymous;
  if (outstanding === 0) throw conflict("Everyone's in. There's nobody to remind.");

  const key = `leagueBot:${phase}:reminder`;
  const cooldownStart = new Date(now.getTime() - REMINDER_COOLDOWN_MS).toISOString();
  if (!(await deps.repo.claimSlackNoticeAfterCooldown(round.id, key, now.toISOString(), cooldownStart))) {
    throw conflict("A reminder already went out for this phase in the last hour.");
  }

  const deadline =
    league.progression === "timed" ? (phase === "submitting" ? round.submissionDeadline : round.voteDeadline) : undefined;
  const ctx = roundContext(league, round);
  const message =
    (await aiRoundMessage(deps, league, round, ctx, { reminder: { phase, outstanding }, timeoutMs: REMINDER_AI_TIMEOUT_MS })) ??
    reminderMessage(ctx, phase, outstanding, deadline);
  try {
    await slackTransport(deps).post(hook.webhookUrl, message);
  } catch (err) {
    const reason = err instanceof SlackPostError ? err.message : "Couldn't reach Slack.";
    await deps.repo.finishSlackNotice(round.id, key, "failed", now.toISOString(), reason);
    throw new ApiError(502, reason);
  }
  await deps.repo.finishSlackNotice(round.id, key, "sent", now.toISOString());
  return { outstanding };
}
