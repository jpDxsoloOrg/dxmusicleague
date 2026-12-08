// AI-written League Bot posts (see ai/postWriter.ts for the split): this file
// gathers the real facts for a post, asks the writer for the voice, and
// assembles the message. Fact lines (results, leaderboard, deadlines, the
// link) are rendered here from the database, so the numbers are always right.
//
// Returns undefined when there's no writer or it failed; the caller then
// posts the fixed message from slack/messages.ts.
//
// Anonymity is as strict as the fixed messages: before the reveal a post
// names nobody and says nothing about who sent which song. The listening post
// may riff on song titles, which members already see (anonymously) in the app.

import type { League, Round, RoundStatus } from "../domain/types.ts";
import { leagueFormat } from "../domain/types.ts";
import type { SlackMessage } from "../domain/slack.ts";
import { slackEscape as esc } from "../domain/slack.ts";
import { sortStandings } from "../domain/standings.ts";
import { departedParticipants, inAnonymousOrder } from "../domain/matchups.ts";
import type { PostFacts, PostKind, PostStory } from "../ai/postWriter.ts";
import { postWriterFor } from "../ai/postWriter.ts";
import type { RoundContext } from "../slack/messages.ts";
import { matchupLine, slackDate, storyBody } from "../slack/messages.ts";
import type { Deps } from "./leagues.ts";
import { isLeagueFinished } from "./leagues.ts";
import type { HeadToHeadResults, MatchupResult, RoundResult } from "./results.ts";
import { roundResults } from "./results.ts";

const KIND_FOR: Partial<Record<RoundStatus, PostKind>> = {
  submitting: "roundOpen",
  previewing: "listening",
  voting: "voting",
  revealed: "results",
};

const BUTTON: Record<PostKind, string> = {
  roundOpen: "Submit a song",
  listening: "Listen",
  voting: "Vote",
  results: "See the results",
  reminder: "Open the league",
};

/** Players as tokens: {P1}, {P2}, … in the order they're first mentioned. */
class Cast {
  private readonly tokens = new Map<string, string>();
  private readonly names = new Map<string, string>();
  private readonly deps: Deps;
  constructor(deps: Deps) {
    this.deps = deps;
  }
  token(userId: string): string {
    let token = this.tokens.get(userId);
    if (!token) {
      token = `{P${this.tokens.size + 1}}`;
      this.tokens.set(userId, token);
    }
    return token;
  }
  all(): string[] {
    return [...this.tokens.values()];
  }
  async load(): Promise<void> {
    await Promise.all(
      [...this.tokens].map(async ([userId, token]) => this.names.set(token, esc(await this.deps.users.getDisplayName(userId)))),
    );
  }
  /** Escape the model's text, then put the (escaped) names in. */
  fill(text: string): string {
    return esc(text).replace(/\{P\d+\}/g, (token) => this.names.get(token) ?? "someone");
  }
}

const pts = (n: number) => `${n} ${Math.abs(n) === 1 ? "pt" : "pts"}`;
const medal = (i: number) => ["🥇", "🥈", "🥉"][i] ?? "•";
const names = (list: string[]) =>
  list.length <= 1 ? (list[0] ?? "") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;

interface BoardGroup {
  userIds: string[];
  record: string;
  rank: number;
}

/** The league table, players with the same record grouped. */
async function leaderboard(deps: Deps, league: League): Promise<BoardGroup[]> {
  const members = new Set(league.memberIds);
  const format = leagueFormat(league);
  const named = await Promise.all(
    (await deps.repo.getStandings(league.id))
      .filter((s) => members.has(s.userId))
      .map(async (s) => ({ ...s, displayName: await deps.users.getDisplayName(s.userId) })),
  );
  const rows = sortStandings(format, named);
  const groups: BoardGroup[] = [];
  let seen = 0;
  for (const row of rows) {
    const record =
      format === "headToHead" ? `${row.wins}–${row.losses}${row.draws ? `–${row.draws}` : ""}` : pts(row.points);
    const last = groups.at(-1);
    if (last && last.record === record) last.userIds.push(row.userId);
    else groups.push({ userIds: [row.userId], record, rank: seen + 1 });
    seen += 1;
  }
  return groups;
}

interface Built {
  facts: PostFacts;
  /** Turns the story into the post's paragraphs, fact lines included. */
  assemble(story: PostStory, cast: Cast): string[];
}

function songLine(cast: Cast, r: RoundResult, filled: Map<string, string>): string {
  const who = filled.get(cast.token(r.submitter.id)) ?? "";
  return `${medal(r.rank - 1)} *${who}* with “${esc(r.track.title)}” by ${esc(r.track.artists.join(", "))}, ${pts(r.points)}`;
}

function matchupFact(cast: Cast, m: MatchupResult): string | undefined {
  const a = cast.token(m.a.player.id);
  const b = cast.token(m.b.player.id);
  const song = (s: MatchupResult["a"]) => (s.song ? ` (“${s.song.track.title}” by ${s.song.track.artists.join(", ")})` : "");
  switch (m.outcome) {
    case "win": {
      const [w, l] = m.winnerUserId === m.a.player.id ? [m.a, m.b] : [m.b, m.a];
      return `${cast.token(w.player.id)}${song(w)} beat ${cast.token(l.player.id)}${song(l)} ${w.votes}–${l.votes}`;
    }
    case "draw":
      return `${a}${song(m.a)} and ${b}${song(m.b)} drew ${m.a.votes}–${m.b.votes}`;
    case "walkover": {
      const [w, l] = m.winnerUserId === m.a.player.id ? [m.a, m.b] : [m.b, m.a];
      return `${cast.token(w.player.id)} won by walkover (${cast.token(l.player.id)} ${l.departed ? "left" : "didn't submit"})`;
    }
    default:
      return undefined;
  }
}

async function resultsPost(deps: Deps, league: League, round: Round, base: PostFacts, cast: Cast): Promise<Built> {
  const results = await roundResults(deps, round);
  const board = await leaderboard(deps, league);
  const finished = isLeagueFinished(league, await deps.repo.getRoundsForLeague(league.id));
  const standard = Array.isArray(results);
  const songs = standard ? (results as RoundResult[]) : [];
  const h2h = standard ? undefined : (results as HeadToHeadResults);

  // Tokens in a stable order: this round's ranking, then the table.
  for (const r of songs) cast.token(r.submitter.id);
  for (const m of h2h?.matchups ?? []) {
    cast.token(m.a.player.id);
    cast.token(m.b.player.id);
  }
  for (const g of board) for (const id of g.userIds) cast.token(id);

  const champions = finished ? (board[0]?.userIds ?? []) : [];
  const facts: PostFacts = {
    ...base,
    results: {
      format: standard ? "standard" : "headToHead",
      songs: standard
        ? songs.map((r) => ({
            player: cast.token(r.submitter.id),
            rank: r.rank,
            title: r.track.title,
            artists: r.track.artists.join(", "),
            points: r.points,
          }))
        : undefined,
      matchups: h2h?.matchups.flatMap((m) => {
        const summary = matchupFact(cast, m);
        return summary ? [{ summary }] : [];
      }),
      commentCount: songs.reduce((n, r) => n + r.comments.length, 0),
      leaderboard: board.flatMap((g) => g.userIds.map((id) => ({ player: cast.token(id), rank: g.rank, record: g.record }))),
      finalRound: finished,
      champions: finished ? champions.map((id) => cast.token(id)) : undefined,
      nextRound: finished ? undefined : round.index + 1,
      roundsLeft: league.roundCount ? Math.max(0, league.roundCount - round.index) : undefined,
    },
  };

  return {
    facts,
    assemble(story, c) {
      const filled = new Map(c.all().map((t) => [t, c.fill(t)]));
      const nameOf = (id: string) => `*${filled.get(c.token(id)) ?? ""}*`;
      let resultsBlock: string;
      if (standard) {
        const podium = songs.filter((r) => r.rank <= 3).slice(0, 6);
        const winners = podium.filter((r) => r.rank === 1);
        const rest = podium.filter((r) => r.rank > 1);
        resultsBlock = podium.length
          ? [
              `🏆 *Round ${round.index} ${winners.length > 1 ? "winners" : "winner"}:*`,
              ...winners.map((r) => songLine(c, r, filled)),
              ...(rest.length ? ["", "*The rest of the podium:*", ...rest.map((r) => songLine(c, r, filled))] : []),
            ].join("\n")
          : "Nobody submitted a song this round.";
      } else {
        const lines = (h2h?.matchups ?? []).map(matchupLine).filter((l): l is string => Boolean(l));
        resultsBlock = [`⚔️ *Round ${round.index} matchups:*`, ...(lines.length ? lines : ["No matchups were played this round."])].join("\n");
      }
      const boardBlock = board.length
        ? [
            `🏆 *Overall leaderboard after Round ${round.index}:*`,
            ...board.slice(0, 3).map((g, i) => `${medal(i)} ${names(g.userIds.map(nameOf))}, ${g.record}`),
          ].join("\n")
        : "";
      const championLine = finished && champions.length
        ? `🎉 That was the final round of *${esc(league.name)}*! ${champions.length > 1 ? "Co-champions" : "Champion"}: ${names(champions.map(nameOf))} (${board[0]!.record}).`
        : "";
      return [
        `*${c.fill(story.headline)}*`,
        ...story.intro.map((p) => c.fill(p)),
        resultsBlock,
        ...story.afterResults.map((p) => c.fill(p)),
        boardBlock,
        championLine,
        ...story.afterLeaderboard.map((p) => c.fill(p)),
        c.fill(story.signoff),
      ];
    },
  };
}

/** Extra facts for the owner's reminder. */
export interface ReminderFacts {
  phase: "submitting" | "voting";
  outstanding: number;
}

async function buildPost(
  deps: Deps,
  league: League,
  round: Round,
  kind: PostKind,
  cast: Cast,
  reminder?: ReminderFacts,
): Promise<Built> {
  const timed = league.progression === "timed";
  const deadline =
    kind === "roundOpen" ? round.submissionDeadline
    : kind === "listening" ? (timed ? round.previewDeadline : undefined)
    : kind === "voting" ? round.voteDeadline
    : kind === "reminder" && timed ? (reminder?.phase === "submitting" ? round.submissionDeadline : round.voteDeadline)
    : undefined;
  const base: PostFacts = {
    kind,
    leagueName: league.name,
    round: round.index,
    roundCount: league.roundCount,
    theme: round.theme,
    description: round.description,
    hasDeadline: Boolean(deadline),
  };
  const intro = (story: PostStory, c: Cast) => [`*${c.fill(story.headline)}*`, ...story.intro.map((p) => c.fill(p))];

  switch (kind) {
    case "results":
      return resultsPost(deps, league, round, base, cast);
    case "listening": {
      const subs = await deps.repo.getSubmissionsForRound(round.id);
      const departed = leagueFormat(league) === "headToHead" ? departedParticipants(league, round) : new Set<string>();
      const songs = inAnonymousOrder(subs.filter((s) => !departed.has(s.userId))).map((s) => ({
        title: s.track.title,
        artists: s.track.artists.join(", "),
      }));
      return {
        facts: { ...base, songs, songCount: songs.length },
        assemble: (story, c) => [
          ...intro(story, c),
          [
            round.playlistUrl ? `🎧 <${round.playlistUrl}|Open the playlist>` : "",
            `🎵 ${songs.length} ${songs.length === 1 ? "song" : "songs"} in the playlist.`,
            deadline ? `🗳️ Voting opens *${slackDate(deadline)}*.` : "🗳️ Voting opens soon.",
          ].filter(Boolean).join("\n"),
          c.fill(story.signoff),
        ],
      };
    }
    case "voting": {
      const songCount = (await deps.repo.getSubmissionsForRound(round.id)).length;
      return {
        facts: { ...base, songCount },
        assemble: (story, c) => [
          ...intro(story, c),
          deadline ? `🗳️ Vote by *${slackDate(deadline)}*.` : "🗳️ Get your votes in.",
          c.fill(story.signoff),
        ],
      };
    }
    case "reminder": {
      const owed = reminder?.phase === "voting" ? "a vote" : "a song";
      const people = reminder?.outstanding ?? 0;
      const verb = reminder?.phase === "voting" ? "vote" : "submit a song";
      return {
        facts: { ...base, reminder: { owed, people } },
        assemble: (story, c) => [
          ...intro(story, c),
          [
            `⏰ ${people === 1 ? "1 person still needs" : `${people} people still need`} to ${verb}.`,
            deadline ? `${reminder?.phase === "voting" ? "Voting closes" : "Submissions close"} *${slackDate(deadline)}*.` : "",
          ].filter(Boolean).join("\n"),
          c.fill(story.signoff),
        ],
      };
    }
    default:
      return {
        facts: base,
        assemble: (story, c) => [
          ...intro(story, c),
          [
            round.description ? `📝 _${esc(round.description)}_` : "",
            deadline ? `🎵 Submit your song by *${slackDate(deadline)}*.` : "🎵 Submit your song.",
          ].filter(Boolean).join("\n"),
          c.fill(story.signoff),
        ],
      };
  }
}

/** The AI-written post for `status` (or the reminder), or undefined when
 *  there's no writer or anything failed. */
export async function aiRoundMessage(
  deps: Deps,
  league: League,
  round: Round,
  ctx: RoundContext,
  request: { status: RoundStatus; timeoutMs: number } | { reminder: ReminderFacts; timeoutMs: number },
): Promise<SlackMessage | undefined> {
  const writer = postWriterFor(deps);
  const kind = "reminder" in request ? "reminder" : KIND_FOR[request.status];
  if (!writer || !kind) return undefined;
  try {
    const cast = new Cast(deps);
    const built = await buildPost(deps, league, round, kind, cast, "reminder" in request ? request.reminder : undefined);
    const [story] = await Promise.all([writer.write(built.facts, cast.all(), request.timeoutMs), cast.load()]);
    const button = kind === "results" && built.facts.results?.finalRound ? "See the final standings" : BUTTON[kind];
    return storyBody(ctx, built.assemble(story, cast), button);
  } catch (err) {
    console.warn(`AI ${kind} post for round ${round.id} failed, using the fixed message:`, err instanceof Error ? err.message : err);
    return undefined;
  }
}
