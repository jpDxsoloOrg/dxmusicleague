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

import type { ShamePostSettings } from "./shame.ts";
import type { NudgeSettings } from "./nudges.ts";
import { nudgeSettings } from "./nudges.ts";
import { shameSettings } from "./shame.ts";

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
  /** Which round events the League Bot announces (SLK-03). Absent keys are on. */
  leagueBotEvents?: Partial<LeagueBotEvents>;
  /** The Shame Post's warning schedule (SLK-04). Absent → defaults. */
  shamePostSettings?: Partial<ShamePostSettings>;
  /** Members who chose "Spare me": counted by the Shame Post, never named (SLK-04). */
  shameOptOuts?: string[];
  /** Automatic nudges for leagues without a timer. Absent → defaults (on). */
  nudgeSettings?: Partial<NudgeSettings>;
}

/** The round events the League Bot can announce (SLK-03). All on by default. */
export interface LeagueBotEvents {
  /** A round opens for submissions. */
  roundOpen: boolean;
  /** Submissions close and listening starts. */
  listening: boolean;
  /** Voting opens. */
  voting: boolean;
  /** A round's results are revealed (and, after the final round, the season wrap-up). */
  results: boolean;
}
export const LEAGUE_BOT_EVENTS = ["roundOpen", "listening", "voting", "results"] as const satisfies ReadonlyArray<keyof LeagueBotEvents>;
export const DEFAULT_LEAGUE_BOT_EVENTS: LeagueBotEvents = { roundOpen: true, listening: true, voting: true, results: true };

export function leagueBotEvents(conn: SlackConnection | undefined): LeagueBotEvents {
  return { ...DEFAULT_LEAGUE_BOT_EVENTS, ...conn?.leagueBotEvents };
}

/** What a client sees about one bot. Never the URL. */
export interface SlackBotStatus {
  connected: boolean;
  /** e.g. "…/T0123/…a1b2": the workspace id and the URL's last 4 characters,
   *  enough for the owner to tell two webhooks apart. */
  hint?: string;
  connectedAt?: string;
}

export type SlackStatus = Record<SlackBot, SlackBotStatus> & {
  leagueBotEvents: LeagueBotEvents;
  shamePostSettings: ShamePostSettings;
  nudgeSettings: NudgeSettings;
};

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
  return {
    leagueBot: one(conn?.leagueBot),
    shamePost: one(conn?.shamePost),
    leagueBotEvents: leagueBotEvents(conn),
    shamePostSettings: shameSettings(conn?.shamePostSettings),
    nudgeSettings: nudgeSettings(conn?.nudgeSettings),
  };
}

/** A Slack message: plain-text fallback plus optional Block Kit blocks. */
export interface SlackMessage {
  text: string;
  blocks?: unknown[];
}

/** A once-only Slack post's record (SLK-03/04), one per round and key (e.g.
 *  `leagueBot:voting`). Whoever creates it is the one sender; a post that
 *  failed is retried by the scheduled tick, at most `MAX_NOTICE_ATTEMPTS`
 *  times in all. Server-only. */
export interface SlackNotice {
  roundId: string;
  key: string;
  status: "pending" | "sent" | "failed";
  attempts: number;
  updatedAt: string;
  error?: string;
}
export const MAX_NOTICE_ATTEMPTS = 3;

/** The @channel mention both bots open every post with, so the channel gets
 *  notified. Only the bots add it: user text is escaped (`slackEscape`), so
 *  nobody can smuggle one in through a name or theme. */
export const CHANNEL_PING = "<!channel>";

/** The owner's League Bot reminder rests this long per phase between posts. */
export const REMINDER_COOLDOWN_MS = 3_600_000;

/** Escape user text for Slack mrkdwn: `&`, `<` and `>` are control
 *  characters, so an unescaped `<!channel>` in a league name would ping the
 *  whole channel. */
export function slackEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
