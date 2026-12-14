// MockClient — wraps the in-memory mock store (mock.ts) as an async DataClient.
// Used for local development with no AWS. Round lifecycle ops mutate the mock
// `rounds` array so the demo stays coherent; for standard leagues the
// vote/reveal screens keep using the canned canonical submissions. Head-to-head
// leagues (HTH-09) dispatch to mock.ts's H2H section instead, which runs them
// for real over the backend's domain rules — same matchups, ballot referee,
// tally and W/L/D as the API, same error messages. Everything resolves
// instantly.

import type { League, Round, RoundStatus, Submission } from "../domain/types";
import type { Track } from "../music";
import type { CreateRoundInput, DataClient, EditableLeagueSettings, MyShameStatus, ReminderResult, ShameNowResult, SlackSettingsPatch } from "./client";
import type { SlackBot, SlackConnection, SlackStatus } from "../../backend/src/domain/slack.ts";
import { isNudgePace, isTimeZone, nudgeSettings } from "../../backend/src/domain/nudges.ts";
import { MAX_BANNED_SONGS, bannedSongMessage, findBannedTrack } from "../../backend/src/domain/banned.ts";
import { SHAME_NOW_COOLDOWN_MS, parseShameOffsets, shameSettings, shameText } from "../../backend/src/domain/shame.ts";
import { LEAGUE_BOT_EVENTS, REMINDER_COOLDOWN_MS, SLACK_BOT_NAMES, isSlackBot, leagueBotEvents, parseWebhookUrl, slackStatus } from "../../backend/src/domain/slack.ts";
import {
  advanceHeadToHeadRound,
  assertCanCreateHeadToHeadRound,
  castHeadToHeadBallot,
  claimPublicSpot,
  getBrowseLeagues,
  createLeague,
  currentUser,
  deleteLeague,
  getHeadToHeadResults,
  getHeadToHeadVotableSubmissions,
  getLeagueDetail,
  getShameTargets,
  getMatchups,
  getMyHeadToHeadBallot,
  getMyHeadToHeadSubmissions,
  getMyLeagueSummaries,
  getOpenPublicLeagues,
  getPublicLeaguePreview,
  getRoundResults,
  getStandings,
  getVotableSubmissions,
  isHeadToHeadLeague,
  isHeadToHeadRound,
  joinLeague,
  kickMember,
  leaveLeague,
  regenerateInvite,
  rejectPointsBallotOnHeadToHead,
  rejectSelfVotes,
  rematchLeague,
  removeHeadToHeadSubmission,
  revealHeadToHeadRound,
  rounds,
  saveVoteComments,
  submitHeadToHeadSong,
  updateLeagueSettings,
  type BrowseLeagueSummary,
  type CreateLeagueInput,
  type JoinResult,
  type LeagueDetail,
  type LeagueSummary,
  type MyBallot,
  type PublicLeaguePreview,
  type PublicLeagueSummary,
  type RoundMatchups,
  type RoundResults,
  type Standing,
  type VotableSubmission,
} from "./mock";

let mockRoundSeq = 0;

export class MockClient implements DataClient {
  async getMyLeagueSummaries(): Promise<LeagueSummary[]> {
    return getMyLeagueSummaries();
  }
  async getLeagueDetail(leagueId: string): Promise<LeagueDetail | undefined> {
    return getLeagueDetail(leagueId);
  }
  async createLeague(input: CreateLeagueInput): Promise<League> {
    return createLeague(input);
  }
  async joinLeague(code: string): Promise<JoinResult> {
    return joinLeague(code);
  }
  async getPublicLeagues(): Promise<PublicLeagueSummary[]> {
    return getOpenPublicLeagues();
  }
  async getPublicLeaguePreview(leagueId: string): Promise<PublicLeaguePreview | undefined> {
    return getPublicLeaguePreview(leagueId);
  }
  async claimSpot(leagueId: string): Promise<JoinResult> {
    return claimPublicSpot(leagueId);
  }
  async leaveLeague(leagueId: string): Promise<void> {
    leaveLeague(leagueId);
  }
  async getBrowseLeagues(): Promise<BrowseLeagueSummary[]> {
    return getBrowseLeagues();
  }
  async kickMember(leagueId: string, userId: string): Promise<void> {
    kickMember(leagueId, userId);
  }
  async regenerateInvite(leagueId: string): Promise<League> {
    return regenerateInvite(leagueId);
  }
  async updateLeagueSettings(leagueId: string, settings: EditableLeagueSettings): Promise<League> {
    return updateLeagueSettings(leagueId, settings);
  }
  async deleteLeague(leagueId: string): Promise<void> {
    deleteLeague(leagueId);
  }
  async rematchLeague(leagueId: string): Promise<League> {
    return rematchLeague(leagueId);
  }
  async getStandings(leagueId: string): Promise<Standing[]> {
    return getStandings(leagueId);
  }

  async createRound(leagueId: string, input: CreateRoundInput): Promise<Round> {
    const index = rounds.filter((r) => r.leagueId === leagueId).reduce((m, r) => Math.max(m, r.index), 0) + 1;
    assertCanCreateHeadToHeadRound(leagueId, index); // no-op for standard leagues
    mockRoundSeq += 1;
    const round: Round = {
      id: `r-mock-${mockRoundSeq}`,
      leagueId,
      index,
      theme: input.theme.trim(),
      description: input.description?.trim() || undefined,
      status: "draft",
    };
    rounds.push(round);
    return round;
  }
  async advanceRound(leagueId: string, roundId: string, status: RoundStatus): Promise<Round> {
    if (isHeadToHeadLeague(leagueId)) return advanceHeadToHeadRound(leagueId, roundId, status);
    const round = rounds.find((r) => r.id === roundId);
    if (!round) throw new Error("Round not found.");
    round.status = status;
    return round;
  }
  // The owner's banned songs per round, enforced on submit like the API.
  private banned = new Map<string, Track[]>();

  async getBannedSongs(leagueId: string, roundId: string): Promise<Track[]> {
    this.roundOwner(leagueId);
    return this.banned.get(roundId) ?? [];
  }
  async setBannedSongs(leagueId: string, roundId: string, tracks: Track[]): Promise<Track[]> {
    this.roundOwner(leagueId);
    if (rounds.find((r) => r.id === roundId)?.status !== "draft") {
      throw new Error("Banned songs are locked once the round opens for submissions.");
    }
    const kept: Track[] = [];
    for (const track of tracks) if (!findBannedTrack(track, kept)) kept.push(track);
    if (kept.length > MAX_BANNED_SONGS) throw new Error(`You can ban up to ${MAX_BANNED_SONGS} songs per round.`);
    this.banned.set(roundId, kept);
    return kept;
  }
  private roundOwner(leagueId: string): void {
    if (getLeagueDetail(leagueId)?.league.ownerId !== currentUser.id) {
      throw new Error("Only the league owner can manage rounds.");
    }
  }
  async revealRound(roundId: string): Promise<RoundResults> {
    if (isHeadToHeadRound(roundId)) return revealHeadToHeadRound(roundId);
    const round = rounds.find((r) => r.id === roundId);
    if (round) round.status = "revealed";
    return { format: "standard", results: getRoundResults(roundId) };
  }

  // Remembers the current user's picks per round so the round page can show
  // them back (the real backend persists these; the mock keeps them in memory).
  // Mirrors the backend rules: allowance 1 replaces, larger allowances add
  // until the cap, and a pick can be removed while submitting.
  private mySubs = new Map<string, Submission[]>();

  private allowanceForRound(roundId: string): number {
    const leagueId = rounds.find((r) => r.id === roundId)?.leagueId;
    const league = leagueId ? getLeagueDetail(leagueId)?.league : undefined;
    return league?.settings.submissionsPerPlayer || 1;
  }

  async submitSong(roundId: string, track: Track, comment?: string): Promise<Submission> {
    if (findBannedTrack(track, this.banned.get(roundId) ?? [])) throw new Error(bannedSongMessage(track));
    if (isHeadToHeadRound(roundId)) return submitHeadToHeadSong(roundId, track, comment);
    const mine = this.mySubs.get(roundId) ?? [];
    const allowance = this.allowanceForRound(roundId);
    if (allowance > 1 && mine.length >= allowance) {
      throw new Error(`You've already submitted ${allowance} songs for this round — remove one to change your picks.`);
    }
    const sub: Submission = {
      id: `sub-mock-${roundId}-${mine.length + 1}`,
      roundId,
      userId: currentUser.id,
      track,
      comment,
    };
    this.mySubs.set(roundId, allowance === 1 ? [{ ...sub, id: mine[0]?.id ?? sub.id }] : [...mine, sub]);
    return sub;
  }
  async getVotableSubmissions(roundId: string): Promise<VotableSubmission[]> {
    if (isHeadToHeadRound(roundId)) return getHeadToHeadVotableSubmissions(roundId);
    return getVotableSubmissions(roundId);
  }
  async getMySubmissions(roundId: string): Promise<Submission[]> {
    if (isHeadToHeadRound(roundId)) return getMyHeadToHeadSubmissions(roundId);
    return this.mySubs.get(roundId) ?? [];
  }
  async removeSubmission(roundId: string, submissionId: string): Promise<void> {
    if (isHeadToHeadRound(roundId)) return removeHeadToHeadSubmission(roundId, submissionId);
    const mine = this.mySubs.get(roundId) ?? [];
    this.mySubs.set(roundId, mine.filter((s) => s.id !== submissionId));
  }

  // Last cast ballot per round, so the vote page can pre-fill on a revisit.
  // (Standard rounds only — head-to-head ballots live in mock.ts's store.)
  private myBallots = new Map<
    string,
    { allocations: Record<string, number>; downvotes: Record<string, number>; comments: Record<string, string> }
  >();

  async castBallot(
    roundId: string,
    allocations: Record<string, number>,
    comments?: Record<string, string>,
    downvotes?: Record<string, number>,
  ): Promise<void> {
    if (isHeadToHeadRound(roundId)) {
      rejectPointsBallotOnHeadToHead(roundId, allocations, downvotes); // throws for any points
      return castHeadToHeadBallot(roundId, {}, comments); // an empty pick set — refereed like the API
    }
    // Never on any of the caller's own songs, in any league — as the API (BUG-17).
    rejectSelfVotes(allocations, downvotes, (this.mySubs.get(roundId) ?? []).map((s) => s.id));
    this.myBallots.set(roundId, { allocations, downvotes: downvotes ?? {}, comments: comments ?? {} });
    saveVoteComments(roundId, comments ?? {});
  }
  async castMatchupBallot(roundId: string, picks: Record<string, string>, comments?: Record<string, string>): Promise<void> {
    // The API's points path refuses picks only when there are some: an empty
    // pick set on a standard round is just an (empty) points ballot.
    if (!isHeadToHeadRound(roundId) && Object.keys(picks ?? {}).length === 0) {
      return this.castBallot(roundId, {}, comments);
    }
    castHeadToHeadBallot(roundId, picks, comments); // refuses picks on a standard round, as the API does
  }
  async getMyBallot(roundId: string): Promise<MyBallot | null> {
    if (isHeadToHeadRound(roundId)) return getMyHeadToHeadBallot(roundId);
    return this.myBallots.get(roundId) ?? null;
  }
  async getMatchups(roundId: string): Promise<RoundMatchups> {
    return getMatchups(roundId);
  }
  async getResults(roundId: string): Promise<RoundResults> {
    if (isHeadToHeadRound(roundId)) return getHeadToHeadResults(roundId);
    return { format: "standard", results: getRoundResults(roundId) };
  }

  // ---- Slack (SLK-02) ----
  // Same rules and messages as the API (owner-only, real webhook URLs only,
  // URLs never returned), built from the same backend/src/domain/slack.ts.
  // Nothing is ever sent: a test message is logged to the console.
  private slack = new Map<string, SlackConnection>();

  private slackOwner(leagueId: string, bot?: SlackBot | string): void {
    const detail = getLeagueDetail(leagueId);
    if (!detail) throw new Error("That league doesn't exist.");
    if (detail.league.ownerId !== currentUser.id) throw new Error("Only the league owner can do that.");
    if (bot !== undefined && !isSlackBot(bot)) throw new Error("Unknown Slack bot. Use leagueBot or shamePost.");
  }
  async getSlackStatus(leagueId: string): Promise<SlackStatus> {
    this.slackOwner(leagueId);
    return slackStatus(this.slack.get(leagueId));
  }
  async connectSlackBot(leagueId: string, bot: SlackBot, webhookUrl: string): Promise<SlackStatus> {
    this.slackOwner(leagueId, bot);
    const url = parseWebhookUrl(webhookUrl);
    if (!url) {
      throw new Error("That isn't a Slack webhook URL. It should look like https://hooks.slack.com/services/T…/B…/….");
    }
    const conn = this.slack.get(leagueId) ?? { leagueId };
    conn[bot] = { webhookUrl: url, connectedAt: new Date().toISOString() };
    this.slack.set(leagueId, conn);
    return slackStatus(conn);
  }
  async disconnectSlackBot(leagueId: string, bot: SlackBot): Promise<SlackStatus> {
    this.slackOwner(leagueId, bot);
    const conn = this.slack.get(leagueId);
    if (conn) delete conn[bot];
    return slackStatus(conn);
  }
  async testSlackBot(leagueId: string, bot: SlackBot): Promise<void> {
    this.slackOwner(leagueId, bot);
    const hook = this.slack.get(leagueId)?.[bot];
    if (!hook) throw new Error(`${SLACK_BOT_NAMES[bot]} isn't connected yet.`);
    console.log(`[mock slack → ${SLACK_BOT_NAMES[bot]} …${hook.webhookUrl.slice(-4)}] test message`);
  }
  async updateSlackSettings(leagueId: string, patch: SlackSettingsPatch): Promise<SlackStatus> {
    this.slackOwner(leagueId);
    const conn = this.slack.get(leagueId) ?? { leagueId };
    if (patch.leagueBotEvents) {
      const events = leagueBotEvents(conn);
      for (const key of LEAGUE_BOT_EVENTS) {
        const v = patch.leagueBotEvents[key];
        if (v === undefined) continue;
        if (typeof v !== "boolean") throw new Error(`${key} must be true or false.`);
        events[key] = v;
      }
      conn.leagueBotEvents = events;
    }
    if (patch.shamePost) {
      const shame = shameSettings(conn.shamePostSettings);
      if (patch.shamePost.enabled !== undefined) shame.enabled = patch.shamePost.enabled;
      if (patch.shamePost.offsetsHours !== undefined) {
        const offsets = parseShameOffsets(patch.shamePost.offsetsHours);
        if (!offsets) throw new Error("Warning times must be 1 to 5 whole hours, each between 1 and 168.");
        shame.offsetsHours = offsets;
      }
      conn.shamePostSettings = shame;
    }
    if (patch.nudges) {
      const nudges = nudgeSettings(conn.nudgeSettings);
      if (patch.nudges.pace !== undefined) {
        if (!isNudgePace(patch.nudges.pace)) throw new Error("Pick how often the nudges go out.");
        nudges.pace = patch.nudges.pace;
      }
      if (patch.nudges.timeZone !== undefined) {
        if (!isTimeZone(patch.nudges.timeZone)) throw new Error("That isn't a timezone.");
        nudges.timeZone = patch.nudges.timeZone;
      }
      conn.nudgeSettings = nudges;
    }
    this.slack.set(leagueId, conn);
    return slackStatus(conn);
  }

  // ---- The Shame Post (SLK-04): same rules as backend/src/handlers/shame.ts,
  // logged to the console instead of posted. ----
  private shameCooldown = new Map<string, number>();
  private reminderCooldown = new Map<string, number>();
  async sendReminder(leagueId: string, roundId: string): Promise<ReminderResult> {
    this.slackOwner(leagueId);
    const detail = getLeagueDetail(leagueId)!;
    const round = detail.rounds.find((r) => r.id === roundId);
    if (!round) throw new Error("That round doesn't exist.");
    const phase = round.status === "submitting" || round.status === "voting" ? round.status : undefined;
    if (!phase || round.id !== detail.currentRound?.id) {
      throw new Error("Reminders only work while a round is taking songs or votes.");
    }
    const conn = this.slack.get(leagueId);
    if (!conn?.leagueBot) throw new Error("Connect the Music League Bot in League settings → Slack first.");
    const { named, anonymous } = getShameTargets(detail.league, round, phase, new Set());
    const outstanding = named.length + anonymous;
    if (outstanding === 0) throw new Error("Everyone's in. There's nobody to remind.");
    const key = `${roundId}:${phase}`;
    const last = this.reminderCooldown.get(key);
    if (last !== undefined && Date.now() - last < REMINDER_COOLDOWN_MS) {
      throw new Error("A reminder already went out for this phase in the last hour.");
    }
    this.reminderCooldown.set(key, Date.now());
    console.log(`[mock slack → ${SLACK_BOT_NAMES.leagueBot} …${conn.leagueBot.webhookUrl.slice(-4)}] ⏰ Reminder: ${outstanding} still to ${phase === "submitting" ? "submit" : "vote"}.`);
    return { outstanding };
  }
  async shameNow(leagueId: string, roundId: string): Promise<ShameNowResult> {
    this.slackOwner(leagueId);
    const detail = getLeagueDetail(leagueId)!;
    const round = detail.rounds.find((r) => r.id === roundId);
    if (!round) throw new Error("That round doesn't exist.");
    const phase = round.status === "submitting" || round.status === "voting" ? round.status : undefined;
    if (!phase || round.id !== detail.currentRound?.id) {
      throw new Error("The Shame Post only works while a round is taking songs or votes.");
    }
    const conn = this.slack.get(leagueId);
    if (!conn?.shamePost) throw new Error("Connect the Shame Post in League settings → Slack first.");
    const { named, anonymous } = getShameTargets(detail.league, round, phase, new Set(conn.shameOptOuts ?? []));
    if (named.length + anonymous === 0) throw new Error("Everyone's in. The Shame Post has nobody to shame.");
    const key = `${roundId}:${phase}`;
    const last = this.shameCooldown.get(key);
    if (last !== undefined && Date.now() - last < SHAME_NOW_COOLDOWN_MS) {
      throw new Error("The Shame Post already went off for this phase in the last few hours. Give them a moment.");
    }
    this.shameCooldown.set(key, Date.now());
    const deadline = detail.league.progression === "timed"
      ? (phase === "submitting" ? round.submissionDeadline : round.voteDeadline)
      : undefined;
    const msLeft = deadline ? Math.max(0, new Date(deadline).getTime() - Date.now()) : undefined;
    const text = shameText({ roundId, phase, theme: round.theme, names: named, anonymous, msLeft, slot: 0 });
    console.log(`[mock slack → The Shame Post …${conn.shamePost.webhookUrl.slice(-4)}] ${text}`);
    return { named, anonymous };
  }
  private shameMember(leagueId: string): void {
    const detail = getLeagueDetail(leagueId);
    if (!detail) throw new Error("That league doesn't exist.");
    if (!detail.league.memberIds.includes(currentUser.id)) throw new Error("Only league members can do that.");
  }
  async getMyShameStatus(leagueId: string): Promise<MyShameStatus> {
    this.shameMember(leagueId);
    const conn = this.slack.get(leagueId);
    return { connected: Boolean(conn?.shamePost), spared: (conn?.shameOptOuts ?? []).includes(currentUser.id) };
  }
  async setShameSpared(leagueId: string, spared: boolean): Promise<MyShameStatus> {
    this.shameMember(leagueId);
    const conn = this.slack.get(leagueId) ?? { leagueId };
    const others = (conn.shameOptOuts ?? []).filter((id) => id !== currentUser.id);
    conn.shameOptOuts = spared ? [...others, currentUser.id] : others;
    this.slack.set(leagueId, conn);
    return this.getMyShameStatus(leagueId);
  }
}
