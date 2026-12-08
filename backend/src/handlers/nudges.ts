// Automatic nudges for leagues without a timer (manual progression). Timed
// leagues have deadlines and the Shame Post's deadline warnings instead.
//
// Per phase (submitting, voting), on the scheduled tick:
//   - The phase clock starts the first time the tick sees the phase (a
//     once-only notice, `nudge:<phase>:start`), so a round already open when
//     this shipped starts counting then.
//   - Every gap (72/48/36 hours by pace) the next step posts: step 1 is a
//     friendly League Bot reminder (a count, no names), steps 2-4 are Shame
//     Post warnings that escalate gentle → snarky → dramatic. Step 1 goes
//     straight to the Shame Post when most people are already in, so the
//     whole channel isn't pinged on behalf of a few.
//   - The gap counts from the last post of either bot in this phase,
//     including the owner's own "Send reminder" and "Shame now" presses.
//   - At most MAX_AUTO_NUDGES posts per phase; then it goes quiet.
//   - Nothing posts outside 9:00-21:00 in the league's timezone, or when
//     nobody is late. A missing bot is replaced by the other one.
//   - When everyone is in, the League Bot says so once ("over to the host"),
//     since in these leagues only the owner can move the round on.
// Each step is claimed once (`nudge:<phase>:<n>`), so racing ticks post once.

import type { League, Round } from "../domain/types.ts";
import type { ShamePhase, ShameUrgency } from "../domain/shame.ts";
import { shameSettings } from "../domain/shame.ts";
import { MAX_AUTO_NUDGES, NUDGE_GAP_HOURS, inNudgeHours, nudgeSettings } from "../domain/nudges.ts";
import type { SlackConnection } from "../domain/slack.ts";
import type { Deps } from "./leagues.ts";
import type { TickHook } from "./tick.ts";
import { ANNOUNCE_AI_TIMEOUT_MS, roundContext, sendClaimed } from "./announce.ts";
import { loadShameTargets, shameMessage } from "./shame.ts";
import { aiRoundMessage } from "./stories.ts";
import { allInMessage, reminderMessage } from "../slack/messages.ts";

const HOUR = 3_600_000;

/** The Shame Post's tone for each step it posts. */
const SHAME_TONE: Record<number, ShameUrgency> = { 1: "gentle", 2: "gentle", 3: "snarky", 4: "dramatic" };

const nudgeKey = (phase: ShamePhase, step: number) => `nudge:${phase}:${step}`;

/** When the last post of either bot went out in this phase (the clock start
 *  if none). */
async function lastPostAt(deps: Deps, round: Round, phase: ShamePhase, clockAt: string): Promise<number> {
  const keys = [
    `leagueBot:${phase}:reminder`,
    `shamePost:${phase}:now`,
    ...Array.from({ length: MAX_AUTO_NUDGES }, (_, i) => nudgeKey(phase, i + 1)),
  ];
  const notices = await Promise.all(keys.map((key) => deps.repo.getSlackNotice(round.id, key)));
  return Math.max(new Date(clockAt).getTime(), ...notices.map((n) => (n ? new Date(n.updatedAt).getTime() : 0)));
}

async function sentSteps(deps: Deps, round: Round, phase: ShamePhase): Promise<number> {
  const notices = await Promise.all(
    Array.from({ length: MAX_AUTO_NUDGES }, (_, i) => deps.repo.getSlackNotice(round.id, nudgeKey(phase, i + 1))),
  );
  return notices.filter(Boolean).length;
}

async function postEveryoneIn(deps: Deps, league: League, round: Round, phase: ShamePhase, conn: SlackConnection, now: Date) {
  const hook = conn.leagueBot;
  const key = `leagueBot:${phase}:allIn`;
  if (!hook || (await deps.repo.getSlackNotice(round.id, key))) return;
  if (!(await deps.repo.claimSlackNotice(round.id, key, now.toISOString()))) return;
  const songs = phase === "submitting" ? (await deps.repo.getSubmissionsForRound(round.id)).length : 0;
  await sendClaimed(deps, round.id, key, hook.webhookUrl, async () => allInMessage(roundContext(league, round), phase, songs), () => now.toISOString());
}

export const nudgeHook: TickHook = {
  name: "nudges",
  async run(deps, league, round, { now }) {
    if (league.progression === "timed") return;
    const phase: ShamePhase | undefined =
      round.status === "submitting" ? "submitting" : round.status === "voting" ? "voting" : undefined;
    if (!phase) return;
    const conn = await deps.repo.getSlackConnection(league.id);
    const settings = nudgeSettings(conn?.nudgeSettings);
    if (!conn || settings.pace === "off" || (!conn.leagueBot && !conn.shamePost)) return;

    const clockKey = `nudge:${phase}:start`;
    const clock = await deps.repo.getSlackNotice(round.id, clockKey);
    if (!clock) {
      await deps.repo.claimSlackNotice(round.id, clockKey, now.toISOString());
      return;
    }
    if (!inNudgeHours(now, settings.timeZone)) return;

    const targets = await loadShameTargets(deps, league, round, phase, conn.shameOptOuts ?? []);
    const outstanding = targets.named.length + targets.anonymous;
    if (outstanding === 0) {
      await postEveryoneIn(deps, league, round, phase, conn, now);
      return;
    }

    const sent = await sentSteps(deps, round, phase);
    if (sent >= MAX_AUTO_NUDGES) return;
    const gapMs = NUDGE_GAP_HOURS[settings.pace] * HOUR;
    if (now.getTime() - (await lastPostAt(deps, round, phase, clock.updatedAt)) < gapMs) return;

    const step = sent + 1;
    const mostlyIn = outstanding * 2 < league.memberIds.length;
    const shameHook = conn.shamePost && shameSettings(conn.shamePostSettings).enabled ? conn.shamePost : undefined;
    // The preferred bot for this step, or the other one if it isn't available.
    const order: ("reminder" | "shame")[] = step === 1 && !mostlyIn ? ["reminder", "shame"] : ["shame", "reminder"];
    const bot = order.find((b) => (b === "reminder" ? conn.leagueBot : shameHook));
    if (!bot) return;

    const key = nudgeKey(phase, step);
    if (!(await deps.repo.claimSlackNotice(round.id, key, now.toISOString()))) return;
    if (bot === "reminder") {
      const ctx = roundContext(league, round);
      await sendClaimed(deps, round.id, key, conn.leagueBot!.webhookUrl, async () =>
        (await aiRoundMessage(deps, league, round, ctx, { reminder: { phase, outstanding }, timeoutMs: ANNOUNCE_AI_TIMEOUT_MS })) ??
        reminderMessage(ctx, phase, outstanding),
      () => now.toISOString(),
      );
    } else {
      await sendClaimed(deps, round.id, key, shameHook!.webhookUrl, () =>
        shameMessage(deps, round, phase, targets, undefined, step, SHAME_TONE[step] ?? "dramatic"),
      () => now.toISOString(),
      );
    }
  },
};
