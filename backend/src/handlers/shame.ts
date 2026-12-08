// The Shame Post (SLK-04): deadline warnings that name the stragglers, on
// the league's second Slack bot. Who gets named and the wording live in
// domain/shame.ts (shared with the frontend mock). This file decides WHEN
// and does the posting.
//
// Timed leagues: the scheduled tick runs `shamePostHook` on every active
// round. It posts once per warning offset (default 24h, 6h and 1h before the
// submission and voting deadlines). Rules:
//   - only offsets that fall inside the phase count. A 24h warning in a
//     1-day phase would land at the moment the round opens, which is the
//     League Bot's job.
//   - when the tick finds several offsets due at once (it was down, or the
//     deadline moved), it posts only the most urgent and never goes back
//     for the older ones.
//   - nothing posts once the deadline has passed, or when nobody is left
//     to shame.
//   - each offset is claimed once (`shamePost:<phase>:<h>h`), so racing ticks
//     post once.
// Any league: the owner's "Shame now" button posts right away, then not again
// for that phase until 6 hours after its last post.
// Members: "Spare me" keeps their name out (they're still counted).

import { ApiError, conflict, forbidden, notFound } from "../domain/errors.ts";
import type { League, Round } from "../domain/types.ts";
import { leagueFormat } from "../domain/types.ts";
import type { SlackMessage } from "../domain/slack.ts";
import { CHANNEL_PING, slackEscape } from "../domain/slack.ts";
import type { ShamePhase, ShameTargets, ShameUrgency } from "../domain/shame.ts";
import { SHAME_NOW_COOLDOWN_MS, shameSettings, shameTargets, shameText, timeLeft, urgencyFor, whoPhrase } from "../domain/shame.ts";
import { shameWriterFor } from "../ai/shameWriter.ts";
import type { Deps } from "./leagues.ts";
import { loadVotingTurnout } from "./matchups.ts";
import type { TickHook } from "./tick.ts";
import { sendClaimed } from "./announce.ts";
import { SlackPostError, slackTransport } from "../slack/transport.ts";
import { leagueUrl } from "../slack/links.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const phaseOf = (round: Round): ShamePhase | undefined =>
  round.status === "submitting" ? "submitting" : round.status === "voting" ? "voting" : undefined;

const deadlineOf = (round: Round, phase: ShamePhase): string | undefined =>
  phase === "submitting" ? round.submissionDeadline : round.voteDeadline;

/** Who the Shame Post would name right now, as ids. */
export async function loadShameTargets(
  deps: Deps,
  league: League,
  round: Round,
  phase: ShamePhase,
  spared: readonly string[],
): Promise<ShameTargets> {
  const [submissions, ballots] = await Promise.all([
    deps.repo.getSubmissionsForRound(round.id),
    deps.repo.getBallotsForRound(round.id),
  ]);
  const format = leagueFormat(league);
  const turnout =
    phase === "voting" && format === "headToHead"
      ? await loadVotingTurnout(deps, league, round, { submissions, ballots })
      : undefined;
  return shameTargets({
    phase,
    format,
    memberIds: league.memberIds,
    allowance: league.settings.submissionsPerPlayer || 1,
    submissions,
    ballots,
    turnout,
    spared: new Set(spared),
  });
}

/** `urgency` overrides the tone the time left would pick (automatic nudges in
 *  a league without deadlines escalate by step instead). The template
 *  fallback keeps the time-based pool, whose lines quote the time left. */
export async function shameMessage(
  deps: Deps,
  round: Round,
  phase: ShamePhase,
  targets: ShameTargets,
  msLeft: number | undefined,
  slot: number,
  urgency: ShameUrgency = urgencyFor(msLeft),
): Promise<SlackMessage> {
  const names = await Promise.all(targets.named.map((id) => deps.users.getDisplayName(id)));
  const line =
    (await aiLine(deps, round, phase, names, targets.anonymous, msLeft, urgency)) ??
    shameText({ roundId: round.id, phase, theme: round.theme, names, anonymous: targets.anonymous, msLeft, slot, escape: slackEscape });
  const text = `${CHANNEL_PING} ${line}`;
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text } }];
  const link = leagueUrl(round.leagueId);
  if (link) {
    const label = phase === "submitting" ? "Submit a song" : "Vote";
    blocks.push({ type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: label, emoji: true }, url: link }] });
  }
  return { text, blocks };
}

/** A line written by Claude, with the names filled in, or undefined when
 *  there's no writer or it failed (the caller then uses a template). */
async function aiLine(
  deps: Deps,
  round: Round,
  phase: ShamePhase,
  names: readonly string[],
  anonymous: number,
  msLeft: number | undefined,
  urgency: ShameUrgency,
): Promise<string | undefined> {
  const writer = shameWriterFor(deps);
  if (!writer) return undefined;
  try {
    const line = await writer.write({
      phase,
      urgency,
      theme: round.theme,
      count: names.length + anonymous,
      timeLeft: msLeft === undefined ? undefined : timeLeft(msLeft),
    });
    // Escape the model's words first, then add the (separately escaped) names.
    const who = whoPhrase(names.map(slackEscape), anonymous);
    return slackEscape(line).replace("{who}", () => who);
  } catch (err) {
    console.warn(`AI Shame Post line for round ${round.id} failed, using a template:`, err instanceof Error ? err.message : err);
    return undefined;
  }
}

/** The offset to warn at now, if any: the most urgent one whose time has come
 *  and that falls inside the phase. */
export function dueOffset(
  offsetsHours: readonly number[],
  deadlineMs: number,
  nowMs: number,
  phaseDays: number,
): number | undefined {
  if (nowMs >= deadlineMs) return undefined;
  const phaseStart = deadlineMs - phaseDays * DAY;
  const due = offsetsHours.filter((h) => {
    const fireAt = deadlineMs - h * HOUR;
    return nowMs >= fireAt && fireAt > phaseStart;
  });
  return due.length ? Math.min(...due) : undefined;
}

/** Scheduled-tick hook: post the due deadline warning for a timed league. */
export const shamePostHook: TickHook = {
  name: "shame-post",
  async run(deps, league, round, { now }) {
    if (league.progression !== "timed" || !league.phaseDays) return;
    const phase = phaseOf(round);
    if (!phase) return;
    const deadline = deadlineOf(round, phase);
    if (!deadline) return;
    const conn = await deps.repo.getSlackConnection(league.id);
    const hook = conn?.shamePost;
    const settings = shameSettings(conn?.shamePostSettings);
    if (!hook || !settings.enabled) return;

    const deadlineMs = new Date(deadline).getTime();
    const nowMs = now.getTime();
    const hours = dueOffset(settings.offsetsHours, deadlineMs, nowMs, league.phaseDays);
    if (hours === undefined) return;
    const key = `shamePost:${phase}:${hours}h`;
    if (await deps.repo.getSlackNotice(round.id, key)) return; // already posted (or tried)

    const targets = await loadShameTargets(deps, league, round, phase, conn?.shameOptOuts ?? []);
    if (targets.named.length + targets.anonymous === 0) return; // everyone's in
    if (!(await deps.repo.claimSlackNotice(round.id, key, now.toISOString()))) return;
    const slot = settings.offsetsHours.indexOf(hours);
    await sendClaimed(deps, round.id, key, hook.webhookUrl, () =>
      shameMessage(deps, round, phase, targets, deadlineMs - nowMs, Math.max(0, slot)),
    );
  },
};

export interface ShameNowResult {
  /** Display names the post named. */
  named: string[];
  /** Stragglers counted but not named. */
  anonymous: number;
}

/** The owner's "📣 Shame now": post a warning right away. */
export async function shameNow(deps: Deps, caller: string, roundId: string, now = new Date()): Promise<ShameNowResult> {
  const round = await deps.repo.getRound(roundId);
  if (!round) throw notFound("That round doesn't exist.");
  const league = await deps.repo.getLeague(round.leagueId);
  if (!league) throw notFound("That league doesn't exist.");
  if (league.ownerId !== caller) throw forbidden("Only the league owner can summon the Shame Post.");
  const phase = phaseOf(round);
  if (!phase) throw conflict("The Shame Post only works while a round is taking songs or votes.");
  const conn = await deps.repo.getSlackConnection(league.id);
  const hook = conn?.shamePost;
  if (!hook) throw conflict("Connect the Shame Post in League settings → Slack first.");

  const targets = await loadShameTargets(deps, league, round, phase, conn?.shameOptOuts ?? []);
  if (targets.named.length + targets.anonymous === 0) throw conflict("Everyone's in. The Shame Post has nobody to shame.");

  // One notice per phase, re-claimable once the last post is 6 hours old (or
  // failed), so the cooldown rolls rather than resetting on the clock.
  const key = `shamePost:${phase}:now`;
  const cooldownStart = new Date(now.getTime() - SHAME_NOW_COOLDOWN_MS).toISOString();
  const claimed = await deps.repo.claimSlackNoticeAfterCooldown(round.id, key, now.toISOString(), cooldownStart);
  if (!claimed) throw conflict("The Shame Post already went off for this phase in the last few hours. Give them a moment.");

  const deadline = league.progression === "timed" ? deadlineOf(round, phase) : undefined;
  const msLeft = deadline ? Math.max(0, new Date(deadline).getTime() - now.getTime()) : undefined;
  // Rotate the wording between presses.
  const slot = Math.floor(now.getTime() / SHAME_NOW_COOLDOWN_MS);
  const message = await shameMessage(deps, round, phase, targets, msLeft, slot);
  try {
    await slackTransport(deps).post(hook.webhookUrl, message);
  } catch (err) {
    const reason = err instanceof SlackPostError ? err.message : "Couldn't reach Slack.";
    await deps.repo.finishSlackNotice(round.id, key, "failed", now.toISOString(), reason);
    throw new ApiError(502, reason);
  }
  await deps.repo.finishSlackNotice(round.id, key, "sent", now.toISOString());
  return {
    named: await Promise.all(targets.named.map((id) => deps.users.getDisplayName(id))),
    anonymous: targets.anonymous,
  };
}

export interface MyShameStatus {
  /** Whether this league's Shame Post is connected. */
  connected: boolean;
  /** Whether the caller chose "Spare me". */
  spared: boolean;
}

async function memberLeague(deps: Deps, caller: string, leagueId: string): Promise<League> {
  const league = await deps.repo.getLeague(leagueId);
  if (!league) throw notFound("That league doesn't exist.");
  if (!league.memberIds.includes(caller)) throw forbidden("Only league members can do that.");
  return league;
}

/** A member's own Shame Post status. */
export async function getMyShameStatus(deps: Deps, caller: string, leagueId: string): Promise<MyShameStatus> {
  await memberLeague(deps, caller, leagueId);
  const conn = await deps.repo.getSlackConnection(leagueId);
  return { connected: Boolean(conn?.shamePost), spared: (conn?.shameOptOuts ?? []).includes(caller) };
}

/** A member turns "Spare me" on or off for themselves. */
export async function setMyShameOptOut(deps: Deps, caller: string, leagueId: string, spared: unknown): Promise<MyShameStatus> {
  await memberLeague(deps, caller, leagueId);
  if (typeof spared !== "boolean") throw new ApiError(400, "spared must be true or false.");
  await deps.repo.setShameOptOut(leagueId, caller, spared);
  return getMyShameStatus(deps, caller, leagueId);
}
