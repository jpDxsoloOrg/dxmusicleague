// League Bot messages (SLK-03): pure renderers, one per round event. Each
// returns a Slack message with a plain-text fallback (`text`, which
// notifications and screen readers use) and Block Kit blocks.
//
// Anonymity: before the reveal a message names no songs, no submitters and no
// voters, and never says who plays whom in a head-to-head round. A Spotify
// playlist link is fine because the playlist is already anonymous. Results
// messages can name everyone, because the reveal made the results public.

import type { SlackMessage } from "../domain/slack.ts";
import type { HeadToHeadResults, MatchupResult, RoundResult } from "../handlers/results.ts";

export interface RoundContext {
  leagueName: string;
  roundIndex: number;
  /** The league's planned number of rounds, when it has one. */
  roundCount?: number;
  theme: string;
  description?: string;
  /** Deep link to the league in the app; absent when no app URL is configured. */
  link?: string;
  playlistUrl?: string;
}

/** One line of the season wrap-up: the champion(s) and their final record. */
export interface SeasonWrap {
  champions: string[];
  /** e.g. "42 pts" or "5–1". */
  record: string;
}

/** Escape text for Slack mrkdwn: `&`, `<` and `>` are control characters. */
export function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A deadline every reader sees in their own timezone, with a UTC fallback
 *  for clients that can't render Slack's date token. */
export function slackDate(iso: string): string {
  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) return esc(iso);
  const fallback = new Date(ms).toUTCString().replace(":00 GMT", " UTC");
  return `<!date^${Math.floor(ms / 1000)}^{date_short_pretty} at {time}|${fallback}>`;
}

const roundLabel = (ctx: RoundContext): string =>
  ctx.roundCount ? `Round ${ctx.roundIndex} of ${ctx.roundCount}` : `Round ${ctx.roundIndex}`;

/** Strip mrkdwn for the plain-text fallback. */
function plain(mrkdwn: string): string {
  return mrkdwn
    .replace(/<!date\^\d+\^[^|]*\|([^>]*)>/g, "$1")
    .replace(/<([^|>]+)\|([^>]+)>/g, "$2")
    .replace(/[*_]/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function build(ctx: RoundContext, lines: string[], button: string): SlackMessage {
  const body = lines.filter(Boolean).join("\n");
  const blocks: unknown[] = [
    { type: "section", text: { type: "mrkdwn", text: body } },
    { type: "context", elements: [{ type: "mrkdwn", text: `🎵 ${esc(ctx.leagueName)}` }] },
  ];
  if (ctx.link) {
    blocks.push({
      type: "actions",
      elements: [{ type: "button", text: { type: "plain_text", text: button, emoji: true }, url: ctx.link }],
    });
  }
  return { text: plain(body), blocks };
}

const header = (emoji: string, ctx: RoundContext, what: string): string =>
  `${emoji} *${roundLabel(ctx)}: "${esc(ctx.theme)}"* ${what}`;

export function roundOpenMessage(ctx: RoundContext, submitBy?: string): SlackMessage {
  return build(
    ctx,
    [
      header("🎵", ctx, "is open!"),
      ctx.description ? `_${esc(ctx.description)}_` : "",
      submitBy ? `Submit your song by *${slackDate(submitBy)}*.` : "Submit your song.",
    ],
    "Submit a song",
  );
}

export function listeningMessage(ctx: RoundContext, votingOpens?: string): SlackMessage {
  return build(
    ctx,
    [
      header("🎧", ctx, "is closed for submissions. Time to listen!"),
      ctx.playlistUrl ? `<${ctx.playlistUrl}|Open the playlist>` : "",
      votingOpens ? `Voting opens *${slackDate(votingOpens)}*.` : "Voting opens soon.",
    ],
    "Listen",
  );
}

export function votingMessage(ctx: RoundContext, voteBy?: string): SlackMessage {
  return build(
    ctx,
    [header("🗳️", ctx, "is open for voting!"), voteBy ? `Vote by *${slackDate(voteBy)}*.` : "Get your votes in."],
    "Vote",
  );
}

const pts = (n: number) => `${n} ${Math.abs(n) === 1 ? "pt" : "pts"}`;

function seasonLines(ctx: RoundContext, wrap?: SeasonWrap): string[] {
  if (!wrap || wrap.champions.length === 0) return [];
  const who = wrap.champions.map((c) => `*${esc(c)}*`).join(" and ");
  const title = wrap.champions.length > 1 ? "Co-champions" : "Champion";
  return ["", `🎉 That was the final round of *${esc(ctx.leagueName)}*! ${title}: ${who} (${esc(wrap.record)}).`];
}

/** A standard round's results: the top three songs with their submitters. */
export function standardResultsMessage(ctx: RoundContext, results: RoundResult[], wrap?: SeasonWrap): SlackMessage {
  const medals = ["🥇", "🥈", "🥉"];
  const top = results.slice(0, 3).map(
    (r, i) => `${medals[i]} "${esc(r.track.title)}" by ${esc(r.track.artists.join(", "))}, from *${esc(r.submitter.displayName)}* (${pts(r.points)})`,
  );
  return build(
    ctx,
    [header("🏆", ctx, "results are in!"), ...(top.length ? top : ["Nobody submitted a song this round."]), ...seasonLines(ctx, wrap)],
    wrap ? "See the final standings" : "See the results",
  );
}

function matchupLine(m: MatchupResult): string | undefined {
  const a = esc(m.a.player.displayName);
  const b = esc(m.b.player.displayName);
  switch (m.outcome) {
    case "win": {
      const [w, l] = m.winnerUserId === m.a.player.id ? [m.a, m.b] : [m.b, m.a];
      return `• *${esc(w.player.displayName)}* beat ${esc(l.player.displayName)} ${w.votes}–${l.votes}`;
    }
    case "draw":
      return `• ${a} and ${b} drew ${m.a.votes}–${m.b.votes}`;
    case "walkover": {
      const [w, l] = m.winnerUserId === m.a.player.id ? [m.a, m.b] : [m.b, m.a];
      return `• *${esc(w.player.displayName)}* wins by walkover (${esc(l.player.displayName)} ${l.departed ? "left" : "didn't submit"})`;
    }
    default:
      return undefined; // no contest (or an outcome added later): nothing to report
  }
}

/** A head-to-head round's results: every matchup's outcome. */
export function headToHeadResultsMessage(ctx: RoundContext, results: HeadToHeadResults, wrap?: SeasonWrap): SlackMessage {
  const lines = results.matchups.map(matchupLine).filter((l): l is string => Boolean(l));
  return build(
    ctx,
    [header("🏆", ctx, "results are in!"), ...(lines.length ? lines : ["No matchups were played this round."]), ...seasonLines(ctx, wrap)],
    wrap ? "See the final standings" : "See the results",
  );
}
