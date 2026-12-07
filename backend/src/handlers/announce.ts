// League Bot announcements (SLK-03): post to the league's Slack channel when a
// round changes phase.
//
// A round changes phase in several code paths, and all of them call
// `announceRoundChange` once the change is committed:
//   - the owner's PATCH (rounds.updateRound), including a head-to-head round
//     nobody can vote in that is revealed as voting opens
//   - the owner's reveal (voting.revealRound)
//   - the timed auto-advance (progression.autoAdvanceRound), however it was
//     triggered: a league read, a submission, a ballot, or the scheduled tick
//
// Exactly once: before posting, the caller must claim the round's notice for
// that phase (`claimSlackNotice`, a conditional create). Of any number of
// racing paths (a read and the tick, an owner click and a deadline) only the
// claimer posts.
//
// Never blocking: an announcement runs only AFTER the change is written,
// and nothing in here throws. A Slack failure is logged and recorded on the
// notice, and the scheduled tick retries it (`slackRetryHook`, at most
// MAX_NOTICE_ATTEMPTS attempts in all, while the round is still in the phase
// the post announces; a results post stays retryable after the reveal, and
// manual leagues are covered too). A post left `pending` by a sender that
// died is retried the same way once it is clearly abandoned. The phase change itself never waits
// on Slack for longer than the transport's 3-second timeout.
//
// Cascades: one advance that crosses several phases at once (a dormant timed
// round read long after two deadlines) announces only the phase it lands in.
// "Voting is open" for a round that is already revealed would just be noise.

import type { League, Round, RoundStatus } from "../domain/types.ts";
import { leagueFormat } from "../domain/types.ts";
import type { LeagueBotEvents, SlackMessage } from "../domain/slack.ts";
import { MAX_NOTICE_ATTEMPTS, leagueBotEvents } from "../domain/slack.ts";
import { sortStandings } from "../domain/standings.ts";
import type { Deps } from "./leagues.ts";
import { isLeagueFinished } from "./leagues.ts";
import { roundResults } from "./results.ts";
import type { TickHook } from "./tick.ts";
import { slackTransport } from "../slack/transport.ts";
import type { RoundContext, SeasonWrap } from "../slack/messages.ts";
import {
  headToHeadResultsMessage,
  listeningMessage,
  roundOpenMessage,
  standardResultsMessage,
  votingMessage,
} from "../slack/messages.ts";

/** Which League Bot event each phase a round enters announces. */
const EVENT_FOR: Partial<Record<RoundStatus, keyof LeagueBotEvents>> = {
  submitting: "roundOpen",
  previewing: "listening",
  voting: "voting",
  revealed: "results",
};

/** A failed post is retried no sooner than this after it failed. */
export const RETRY_AFTER_MS = 5 * 60_000;
/** A post still `pending` this long after its claim lost its sender (the
 *  Lambda died mid-post; the longest Lambda timeout is 2 minutes), so it is
 *  retried like a failure. */
export const STALE_PENDING_MS = 10 * 60_000;

export const leagueBotNoticeKey = (status: RoundStatus): string => `leagueBot:${status}`;

/** The app's base URL for deep links (the CloudFront site), if configured. */
const appUrl = (): string | undefined => process.env.APP_URL?.replace(/\/+$/, "") || undefined;

const nowIso = () => new Date().toISOString();

/** Announce `round`'s phase if it changed from `from`. Never throws. */
export async function announceRoundChange(deps: Deps, league: League, round: Round, from: RoundStatus): Promise<void> {
  if (round.status === from) return;
  await announceRoundStatus(deps, league, round);
}

/** Announce the phase `round` is in now, once per round and phase, if the
 *  League Bot is connected and that event is switched on. Never throws. */
export async function announceRoundStatus(deps: Deps, league: League, round: Round): Promise<void> {
  const event = EVENT_FOR[round.status];
  if (!event) return;
  const key = leagueBotNoticeKey(round.status);
  try {
    const conn = await deps.repo.getSlackConnection(league.id);
    const hook = conn?.leagueBot;
    if (!hook || !leagueBotEvents(conn)[event]) return;
    if (!(await deps.repo.claimSlackNotice(round.id, key, nowIso()))) return; // someone else announced it
    await sendClaimed(deps, round.id, key, hook.webhookUrl, () => renderRoundMessage(deps, league, round));
  } catch (err) {
    console.error(`Slack announcement ${key} for round ${round.id} failed:`, err);
  }
}

/** Post a claimed notice and record the outcome. Never throws. */
export async function sendClaimed(
  deps: Deps,
  roundId: string,
  key: string,
  webhookUrl: string,
  render: () => Promise<SlackMessage>,
): Promise<void> {
  try {
    await slackTransport(deps).post(webhookUrl, await render());
    await deps.repo.finishSlackNotice(roundId, key, "sent", nowIso());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Slack post ${key} for round ${roundId} failed: ${message}`);
    try {
      await deps.repo.finishSlackNotice(roundId, key, "failed", nowIso(), message.slice(0, 200));
    } catch (recordErr) {
      console.error(`Couldn't record the failed Slack post ${key} for round ${roundId}:`, recordErr);
    }
  }
}

function roundContext(league: League, round: Round): RoundContext {
  const base = appUrl();
  return {
    leagueName: league.name,
    roundIndex: round.index,
    roundCount: league.roundCount,
    theme: round.theme,
    description: round.description,
    link: base ? `${base}/leagues/${encodeURIComponent(league.id)}` : undefined,
    playlistUrl: round.playlistUrl,
  };
}

/** The message for the phase `round` is in now. */
export async function renderRoundMessage(deps: Deps, league: League, round: Round): Promise<SlackMessage> {
  const ctx = roundContext(league, round);
  switch (round.status) {
    case "submitting":
      return roundOpenMessage(ctx, round.submissionDeadline);
    case "previewing":
      return listeningMessage(ctx, league.progression === "timed" ? round.previewDeadline : undefined);
    case "voting":
      return votingMessage(ctx, round.voteDeadline);
    default: {
      const results = await roundResults(deps, round);
      const wrap = await seasonWrap(deps, league);
      return Array.isArray(results)
        ? standardResultsMessage(ctx, results, wrap)
        : headToHeadResultsMessage(ctx, results, wrap);
    }
  }
}

/** The champion line, when this reveal finished the league. Ties at the top
 *  of the board share the title. */
async function seasonWrap(deps: Deps, league: League): Promise<SeasonWrap | undefined> {
  const rounds = await deps.repo.getRoundsForLeague(league.id);
  if (!isLeagueFinished(league, rounds)) return undefined;
  const members = new Set(league.memberIds);
  const named = await Promise.all(
    (await deps.repo.getStandings(league.id))
      .filter((s) => members.has(s.userId))
      .map(async (s) => ({ ...s, displayName: await deps.users.getDisplayName(s.userId) })),
  );
  const format = leagueFormat(league);
  const board = sortStandings(format, named);
  const top = board[0];
  if (!top) return undefined;
  const tied = board.filter((s) =>
    format === "headToHead" ? s.wins === top.wins && s.losses === top.losses : s.points === top.points,
  );
  const record =
    format === "headToHead"
      ? `${top.wins}–${top.losses}${top.draws ? `–${top.draws}` : ""}`
      : `${top.points} ${Math.abs(top.points) === 1 ? "pt" : "pts"}`;
  return { champions: tied.map((s) => s.displayName), record };
}

/** Scheduled-tick hook: retry a League Bot post that failed for the phase the
 *  round is in now, up to MAX_NOTICE_ATTEMPTS attempts in all. A post for a
 *  phase the round has since left is dropped; it would be out of date. */
export const slackRetryHook: TickHook = {
  name: "slack-retry",
  async run(deps, league, round, { now }) {
    const event = EVENT_FOR[round.status];
    if (!event) return;
    const key = leagueBotNoticeKey(round.status);
    const notice = await deps.repo.getSlackNotice(round.id, key);
    if (!notice || notice.status === "sent" || notice.attempts >= MAX_NOTICE_ATTEMPTS) return;
    // Give Slack a breather after a failure, and a live sender time to finish.
    const age = now.getTime() - new Date(notice.updatedAt).getTime();
    if (age < (notice.status === "failed" ? RETRY_AFTER_MS : STALE_PENDING_MS)) return;
    const conn = await deps.repo.getSlackConnection(league.id);
    const hook = conn?.leagueBot;
    if (!hook || !leagueBotEvents(conn)[event]) return;
    if (!(await deps.repo.retrySlackNotice(round.id, key, notice.attempts, nowIso()))) return;
    await sendClaimed(deps, round.id, key, hook.webhookUrl, () => renderRoundMessage(deps, league, round));
  },
};
