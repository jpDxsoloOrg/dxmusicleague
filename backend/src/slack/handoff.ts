// Background League Bot posts. An AI-written announcement can take many
// seconds, and a phase change runs inside someone's request (the owner's
// click, a member's read, a submission). So the API Lambda only claims the
// post and hands it to the tick Lambda with an async ("Event") invoke; the
// tick Lambda writes and posts it (http/tick.ts → runAnnouncementJob).
//
// If the hand-off fails, the caller posts the fixed message inline instead.

import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import type { RoundStatus } from "../domain/types.ts";

/** A claimed League Bot notice for `status`, to be written and posted. */
export interface AnnouncementJob {
  roundId: string;
  status: RoundStatus;
}

export type AnnouncementHandoff = (job: AnnouncementJob) => Promise<void>;

let fromEnv: AnnouncementHandoff | undefined;

/** `deps.handoff` if set (tests), else the tick Lambda when
 *  ANNOUNCE_FUNCTION_NAME is set (the API Lambda), else none (post inline). */
export function announcementHandoff(deps: { handoff?: AnnouncementHandoff }): AnnouncementHandoff | undefined {
  if (deps.handoff) return deps.handoff;
  const functionName = process.env.ANNOUNCE_FUNCTION_NAME;
  if (!functionName) return undefined;
  if (!fromEnv) {
    const lambda = new LambdaClient({});
    fromEnv = async (job) => {
      await lambda.send(
        new InvokeCommand({
          FunctionName: functionName,
          InvocationType: "Event",
          Payload: new TextEncoder().encode(JSON.stringify({ announce: job })),
        }),
      );
    };
  }
  return fromEnv;
}
