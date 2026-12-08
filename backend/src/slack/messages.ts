// League Bot messages (SLK-03): pure renderers, one per round event. Each
// returns a Slack message with a `text` fallback (which notifications and
// screen readers use) and Block Kit blocks.
//
// Anonymity: before the reveal a message names no songs, no submitters and no
// voters, and never says who plays whom in a head-to-head round. A Spotify
// playlist link is fine because the playlist is already anonymous. Results
// messages can name everyone, because the reveal made the results public.

import type { SlackMessage } from "../domain/slack.ts";
import { CHANNEL_PING, slackEscape as esc } from "../domain/slack.ts";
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

function build(ctx: RoundContext, lines: string[], button: string): SlackMessage {
  const body = `${CHANNEL_PING} ${lines.filter(Boolean).join("\n")}`;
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
  // Slack reads the top-level `text` as mrkdwn too (it's what notifications
  // show), so it carries the same escaped body: un-escaping it would let a
  // display name like "<!everyone>" ping alongside the bot's own @channel.
  return { text: body, blocks };
}

/** Slack refuses a section longer than this. */
const SECTION_LIMIT = 3000;

/** A multi-paragraph post (the AI-written ones): @channel, the paragraphs in
 *  as few sections as fit, the league name, and the button to the league. */
export function storyBody(ctx: RoundContext, paragraphs: string[], button: string): SlackMessage {
  const parts = paragraphs.filter(Boolean);
  parts[0] = `${CHANNEL_PING} ${parts[0] ?? ""}`;
  const sections: string[] = [];
  for (const part of parts) {
    const last = sections.at(-1);
    if (last !== undefined && last.length + 2 + part.length <= SECTION_LIMIT) sections[sections.length - 1] = `${last}\n\n${part}`;
    else sections.push(part.slice(0, SECTION_LIMIT));
  }
  const blocks: unknown[] = [
    ...sections.map((text) => ({ type: "section", text: { type: "mrkdwn", text } })),
    { type: "context", elements: [{ type: "mrkdwn", text: `🎵 ${esc(ctx.leagueName)}` }] },
  ];
  if (ctx.link) {
    blocks.push({
      type: "actions",
      elements: [{ type: "button", text: { type: "plain_text", text: button, emoji: true }, url: ctx.link }],
    });
  }
  return { text: parts.join("\n\n"), blocks };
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

/** Everyone has submitted (or voted) in a league without a timer, so the
 *  round waits on the host to move it on. */
export function allInMessage(ctx: RoundContext, phase: "submitting" | "voting", songs: number): SlackMessage {
  const submitting = phase === "submitting";
  return build(
    ctx,
    [
      header("🙌", ctx, submitting ? "has every song in!" : "has every vote in!"),
      submitting
        ? `All ${songs} ${songs === 1 ? "song is" : "songs are"} submitted. Over to the host to close submissions. 👀`
        : "Everyone has voted. Over to the host to reveal the results. 👀",
    ],
    "Open the league",
  );
}

/** The owner's manual reminder: the round, how many still owe a song or a
 *  vote (a count, never names), and the deadline. */
export function reminderMessage(
  ctx: RoundContext,
  phase: "submitting" | "voting",
  outstanding: number,
  deadline?: string,
): SlackMessage {
  const people = outstanding === 1 ? "1 person still needs" : `${outstanding} people still need`;
  const submitting = phase === "submitting";
  return build(
    ctx,
    [
      header("⏰", ctx, submitting ? "is still taking songs." : "is still open for voting."),
      `Reminder: ${people} to ${submitting ? "submit a song" : "vote"}.`,
      deadline ? `${submitting ? "Submissions close" : "Voting closes"} *${slackDate(deadline)}*.` : "",
    ],
    submitting ? "Submit a song" : "Vote",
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

export function matchupLine(m: MatchupResult): string | undefined {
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
