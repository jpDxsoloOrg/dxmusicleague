// Slack integration (SLK-02): the pure parts, shared by the handlers and the
// frontend mock. No Node APIs.
//
// A league can connect two separate Slack apps, each through its own Incoming
// Webhook URL:
//   - leagueBot  — "Music League Bot": round status announcements (SLK-03)
//   - shamePost  — "The Shame Post": deadline warnings (SLK-04)
//
// A webhook URL is a SECRET: anyone holding it can post to that channel. It is
// stored server-side only (its own item, never on the league row) and no API
// response ever carries it, owner included. Clients only see `SlackBotStatus`,
// which has a short hint of the URL's last characters.

export const SLACK_BOTS = ["leagueBot", "shamePost"] as const;
export type SlackBot = (typeof SLACK_BOTS)[number];

export const SLACK_BOT_NAMES: Record<SlackBot, string> = {
  leagueBot: "Music League Bot",
  shamePost: "The Shame Post",
};

export const isSlackBot = (v: unknown): v is SlackBot => typeof v === "string" && (SLACK_BOTS as readonly string[]).includes(v);

/** One bot's stored connection. Server-only. */
export interface SlackWebhook {
  webhookUrl: string;
  connectedAt: string;
}

/** A league's stored Slack connection. Server-only. */
export interface SlackConnection {
  leagueId: string;
  leagueBot?: SlackWebhook;
  shamePost?: SlackWebhook;
}

/** What a client sees about one bot. Never the URL. */
export interface SlackBotStatus {
  connected: boolean;
  /** e.g. "…/T0123/…a1b2": the workspace id and the URL's last 4 characters,
   *  enough for the owner to tell two webhooks apart. */
  hint?: string;
  connectedAt?: string;
}

export type SlackStatus = Record<SlackBot, SlackBotStatus>;

// https://hooks.slack.com/services/T…/B…/secret — the only shape accepted, so a
// stored URL can never point the server's outbound post anywhere but Slack.
const WEBHOOK_RE = /^https:\/\/hooks\.slack\.com\/services\/(T[A-Z0-9]+)\/(B[A-Z0-9]+)\/([A-Za-z0-9]+)$/;

/** The trimmed URL if it is a Slack Incoming Webhook URL, else undefined. */
export function parseWebhookUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const url = raw.trim();
  return WEBHOOK_RE.test(url) ? url : undefined;
}

export function webhookHint(url: string): string {
  const m = WEBHOOK_RE.exec(url);
  return m ? `…/${m[1]}/…${m[3]!.slice(-4)}` : "…";
}

export function slackStatus(conn: SlackConnection | undefined): SlackStatus {
  const one = (hook: SlackWebhook | undefined): SlackBotStatus =>
    hook ? { connected: true, hint: webhookHint(hook.webhookUrl), connectedAt: hook.connectedAt } : { connected: false };
  return { leagueBot: one(conn?.leagueBot), shamePost: one(conn?.shamePost) };
}

/** A Slack message: plain-text fallback plus optional Block Kit blocks. */
export interface SlackMessage {
  text: string;
  blocks?: unknown[];
}

/** Escape user text for Slack mrkdwn: `&`, `<` and `>` are control
 *  characters, so an unescaped `<!channel>` in a league name would ping the
 *  whole channel. */
export function slackEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
