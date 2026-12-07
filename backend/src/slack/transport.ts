// Outbound Slack posts (SLK-02): the transport seam. Handlers post through
// `deps.slack` (or `slackTransport(deps)`), never through fetch directly, so
// tests use a recording fake and local dev logs to the console.
//
// The real transport POSTs JSON to an Incoming Webhook URL with a short
// timeout. Callers decide what a failure means: the "Send test message"
// button shows it to the owner, while announcements (SLK-03/04) only log it,
// so a Slack outage can never block or delay gameplay.

import type { SlackMessage } from "../domain/slack.ts";
import { parseWebhookUrl } from "../domain/slack.ts";

export interface SlackTransport {
  /** Resolves when Slack accepted the message; rejects with SlackPostError. */
  post(webhookUrl: string, message: SlackMessage): Promise<void>;
}

export class SlackPostError extends Error {
  /** Slack's HTTP status, when it answered at all. */
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "SlackPostError";
    this.status = status;
  }
}

/** Never wait on Slack longer than this. */
export const SLACK_TIMEOUT_MS = 3000;

/** The production transport: HTTPS POST to the webhook. */
export const httpsSlackTransport: SlackTransport = {
  async post(webhookUrl, message) {
    // Re-validated here too: nothing but a Slack webhook URL is ever fetched.
    if (!parseWebhookUrl(webhookUrl)) throw new SlackPostError("Not a Slack webhook URL.");
    let res: Response;
    try {
      res = await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
      });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      throw new SlackPostError(timedOut ? "Slack didn't answer in time." : "Couldn't reach Slack.");
    }
    if (!res.ok) {
      // Slack answers webhook errors in plain text: "invalid_token", "no_service", "channel_is_archived"...
      const reason = (await res.text().catch(() => "")).trim().slice(0, 80);
      throw new SlackPostError(reason ? `Slack refused the message (${reason}).` : `Slack refused the message (HTTP ${res.status}).`, res.status);
    }
  },
};

/** Local dev: print instead of posting. */
export const consoleSlackTransport: SlackTransport = {
  async post(webhookUrl, message) {
    console.log(`[slack → …${webhookUrl.slice(-4)}] ${message.text}`);
  },
};

/** A recording transport for tests. `fail` makes every post reject. */
export function recordingSlackTransport(opts: { fail?: string } = {}): SlackTransport & {
  sent: Array<{ webhookUrl: string; message: SlackMessage }>;
} {
  const sent: Array<{ webhookUrl: string; message: SlackMessage }> = [];
  return {
    sent,
    async post(webhookUrl, message) {
      if (opts.fail) throw new SlackPostError(opts.fail);
      sent.push({ webhookUrl, message });
    },
  };
}

export const slackTransport = (deps: { slack?: SlackTransport }): SlackTransport => deps.slack ?? httpsSlackTransport;
