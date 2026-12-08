// Scheduled-tick Lambda (SLK-01). An EventBridge rule (infra/stack.ts) invokes
// this every few minutes. It runs the timed-league auto-advance against the
// real DynamoDB table, so a deadline that passes while nobody has the app open
// still advances the round on time. See handlers/tick.ts for the why. It is
// also the background worker for AI-written League Bot announcements, which
// the API Lambda hands off here (slack/handoff.ts).
//
// It logs ONE summary line per run (CloudWatch: filter on `"tick"`) and one
// error line per failing league. It never throws for a league's failure, so
// EventBridge doesn't retry the whole run. The next tick simply tries again.

import { DynamoRepository } from "../data/dynamo.ts";
import { CognitoUserDirectory } from "../data/users.ts";
import { runTick } from "../handlers/tick.ts";
import { runAnnouncementJob, slackRetryHook } from "../handlers/announce.ts";
import type { AnnouncementJob } from "../slack/handoff.ts";
import { shamePostHook } from "../handlers/shame.ts";
import { nudgeHook } from "../handlers/nudges.ts";
import type { TickSummary } from "../handlers/tick.ts";

// Built once per cold start and reused across invocations.
const deps = {
  repo: new DynamoRepository(process.env.TABLE_NAME ?? "MusicLeague"),
  users: new CognitoUserDirectory(),
};

/** The scheduled run gets EventBridge's event; a hand-off from the API
 *  Lambda (slack/handoff.ts) gets `{ announce: job }`. */
export async function handler(event?: { announce?: AnnouncementJob }): Promise<TickSummary | void> {
  if (event?.announce) {
    await runAnnouncementJob(deps, event.announce);
    return;
  }
  const summary = await runTick(deps, { hooks: [slackRetryHook, shamePostHook, nudgeHook] });
  for (const err of summary.errors) {
    console.error(JSON.stringify({ tick: "error", ...err }));
  }
  console.log(
    JSON.stringify({
      tick: "summary",
      leaguesChecked: summary.leaguesChecked,
      roundsChecked: summary.roundsChecked,
      advanced: summary.advanced.length,
      errors: summary.errors.length,
      durationMs: summary.durationMs,
      transitions: summary.advanced,
    }),
  );
  return summary;
}
