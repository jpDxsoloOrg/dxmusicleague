// The frontend data-access port. Pages talk to a `DataClient`, never to the
// mock store or fetch directly — the same seam pattern as the music providers
// and the auth backends. Two implementations (mockClient.ts, apiClient.ts) are
// chosen by env in data/index.ts, so the app runs fully on mock data locally
// and against the deployed API on AWS.
//
// Round/submission/vote operations are round-centric (they take a roundId — the
// league's current round, resolved from the league detail), matching the REST
// API. Return shapes match the view-model types in src/data/mock.ts.
//
// Head-to-head leagues (HTH-09) add matchups (`getMatchups`), winner-pick
// ballots (`castMatchupBallot`, `MyBallot.picks`) and matchup results: both
// results methods resolve to the `RoundResults` union — `format: "standard"`
// with the ranked list, or `format: "headToHead"` with matchups + bye — so
// pages branch on `results.format` (and on `leagueFormat(league)` elsewhere).

import type { League, LeagueSettings, Round, RoundStatus, Submission } from "../domain/types";
import type { Track } from "../music";
import type { LeagueBotEvents, SlackBot, SlackStatus } from "../../backend/src/domain/slack.ts";
import type { ShamePostSettings } from "../../backend/src/domain/shame.ts";
import type { NudgeSettings } from "../../backend/src/domain/nudges.ts";

export interface SlackSettingsPatch {
  leagueBotEvents?: Partial<LeagueBotEvents>;
  shamePost?: Partial<ShamePostSettings>;
  nudges?: Partial<NudgeSettings>;
}
export interface ShameNowResult {
  named: string[];
  anonymous: number;
}
export interface ReminderResult {
  /** How many members the reminder said still owe a song or vote. */
  outstanding: number;
}
export interface MyShameStatus {
  connected: boolean;
  spared: boolean;
}
import type {
  BrowseLeagueSummary,
  CreateLeagueInput,
  JoinResult,
  LeagueDetail,
  LeagueSummary,
  MyBallot,
  PublicLeaguePreview,
  PublicLeagueSummary,
  RoundMatchups,
  RoundResults,
  Standing,
  VotableSubmission,
} from "./mock";

export interface CreateRoundInput {
  theme: string;
  description?: string;
}

/** The league settings an owner can edit. Self-voting isn't one: it is never
 *  allowed (BUG-17), so `allowSelfVote` is never sent. */
export type EditableLeagueSettings = Pick<
  LeagueSettings,
  "votePoolSize" | "maxPointsPerSong" | "submissionsPerPlayer" | "downvotePoolSize"
>;

export interface DataClient {
  // ---- Leagues ----
  getMyLeagueSummaries(): Promise<LeagueSummary[]>;
  getLeagueDetail(leagueId: string): Promise<LeagueDetail | undefined>;
  createLeague(input: CreateLeagueInput): Promise<League>;
  joinLeague(code: string): Promise<JoinResult>;
  /** Discover open public leagues to claim a spot in (not-yet-started, has slots). */
  getPublicLeagues(): Promise<PublicLeagueSummary[]>;
  /** Leagues in progress (any visibility) the caller isn't in — spectate-only. */
  getBrowseLeagues(): Promise<BrowseLeagueSummary[]>;
  /** Non-member preview of one public league; undefined if private/missing. */
  getPublicLeaguePreview(leagueId: string): Promise<PublicLeaguePreview | undefined>;
  /** Claim a spot in an open public league (creates the caller's membership). */
  claimSpot(leagueId: string): Promise<JoinResult>;
  /** Leave a league — removes the caller's own membership. */
  leaveLeague(leagueId: string): Promise<void>;
  /** Owner-only: remove another member from the league. */
  kickMember(leagueId: string, userId: string): Promise<void>;
  /** Owner-only: mint a fresh invite code — the old code/link stops working. */
  regenerateInvite(leagueId: string): Promise<League>;
  getStandings(leagueId: string): Promise<Standing[]>;
  /** Owner-only: update the league's voting settings. */
  updateLeagueSettings(leagueId: string, settings: EditableLeagueSettings): Promise<League>;
  /** Owner-only: permanently delete a league and all its data. */
  deleteLeague(leagueId: string): Promise<void>;
  /** Owner-only, once a league has finished: create a fresh league with the
   *  same players + settings (standings reset). Returns the new league. */
  rematchLeague(leagueId: string): Promise<League>;

  // ---- Rounds (league owner) ----
  createRound(leagueId: string, input: CreateRoundInput): Promise<Round>;
  advanceRound(leagueId: string, roundId: string, status: RoundStatus): Promise<Round>;
  /** Owner-only: close voting and reveal — resolves to the round's results
   *  (same union as `getResults`). */
  revealRound(roundId: string): Promise<RoundResults>;
  /** Owner only: the round's banned songs (secret from members). */
  getBannedSongs(leagueId: string, roundId: string): Promise<Track[]>;
  /** Owner only, draft rounds only: replace the banned songs (up to 3). */
  setBannedSongs(leagueId: string, roundId: string, tracks: Track[]): Promise<Track[]>;

  // ---- Submissions ----
  /** Submit a pick. Allowance 1 → replaces the existing pick; larger → adds
   *  one until the league's submissionsPerPlayer cap is reached. */
  submitSong(roundId: string, track: Track, comment?: string): Promise<Submission>;
  getVotableSubmissions(roundId: string): Promise<VotableSubmission[]>;
  /** The caller's own picks for a round (empty if none) — shown while awaiting others. */
  getMySubmissions(roundId: string): Promise<Submission[]>;
  /** Remove one of the caller's own picks while the round is still submitting. */
  removeSubmission(roundId: string, submissionId: string): Promise<void>;

  // ---- Voting + results ----
  /** Standard (points) ballot. A head-to-head round refuses it. */
  castBallot(
    roundId: string,
    allocations: Record<string, number>,
    comments?: Record<string, string>,
    downvotes?: Record<string, number>,
  ): Promise<void>;
  /** Head-to-head ballot: `picks` maps each matchupId to the submission id
   *  picked to win it — one per votable matchup (both songs present, not the
   *  caller's own). Comments may go on any song of the round. Re-casting
   *  overwrites. The server referees (400 with a readable message); a
   *  standard round refuses it. */
  castMatchupBallot(roundId: string, picks: Record<string, string>, comments?: Record<string, string>): Promise<void>;
  /** The caller's cast ballot for a round (null until they've voted) —
   *  pre-fills the vote page so an edit doesn't silently wipe earlier
   *  points/comments (or, head-to-head, picks). */
  getMyBallot(roundId: string): Promise<MyBallot | null>;
  /** Head-to-head only: the round's matchups, anonymous, with the caller's
   *  own flagged `isMine`, plus the bye's exhibition song. Members from
   *  voting on; anyone once revealed. Rejects for a standard round. */
  getMatchups(roundId: string): Promise<RoundMatchups>;
  /** A revealed round's results, either format. */
  getResults(roundId: string): Promise<RoundResults>;

  // ---- Slack (SLK-02; owner-only) ----
  // Webhook URLs go in and never come back: every call resolves to the
  // league's `SlackStatus` (connected + a short hint per bot).
  getSlackStatus(leagueId: string): Promise<SlackStatus>;
  connectSlackBot(leagueId: string, bot: SlackBot, webhookUrl: string): Promise<SlackStatus>;
  disconnectSlackBot(leagueId: string, bot: SlackBot): Promise<SlackStatus>;
  /** Post a test message through the bot. Rejects with Slack's reason. */
  testSlackBot(leagueId: string, bot: SlackBot): Promise<void>;
  /** League Bot events (SLK-03) and/or the Shame Post schedule (SLK-04). */
  updateSlackSettings(leagueId: string, patch: SlackSettingsPatch): Promise<SlackStatus>;

  /** Owner: post a League Bot reminder (a count, no names) for the current round. */
  sendReminder(leagueId: string, roundId: string): Promise<ReminderResult>;

  // ---- The Shame Post (SLK-04) ----
  /** Owner: post a Shame Post warning for the current round right now. */
  shameNow(leagueId: string, roundId: string): Promise<ShameNowResult>;
  /** Member: is the Shame Post connected, and have I chosen "Spare me"? */
  getMyShameStatus(leagueId: string): Promise<MyShameStatus>;
  setShameSpared(leagueId: string, spared: boolean): Promise<MyShameStatus>;
}
