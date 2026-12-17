// The data-access PORT. Handlers depend only on this interface — never on
// DynamoDB or any in-memory store directly. Two implementations exist:
//   - MemoryRepository (data/memory.ts)  — local dev + tests, no AWS
//   - DynamoRepository (data/dynamo.ts)   — the real single-table backend
// Swapping which one a handler runs against is the whole point of the seam.

import type { Ballot, League, LeagueSettings, Round, Submission, Track } from "../domain/types.ts";
import type { StandingPointsDelta, StandingRecordDelta, StandingTotals } from "../domain/standings.ts";
import type { SeasonFreeze } from "../domain/freeze.ts";
import type { LeagueBotEvents, SlackBot, SlackConnection, SlackNotice } from "../domain/slack.ts";
import type { ShamePostSettings } from "../domain/shame.ts";
import type { NudgeSettings } from "../domain/nudges.ts";

export interface Repository {
  // ---- Leagues ----
  createLeague(league: League): Promise<void>;
  /** `consistent`: a strongly consistent read (DynamoDB's default reads are
   *  eventually consistent and can miss a write that just landed), for a
   *  caller that needs read-after-write: the head-to-head freeze, to see every
   *  member right after its conditional write (HTH-03); a head-to-head join
   *  the season gate refused, to answer from the league as it is now
   *  (HTH-14); and the rematch pointer's reads (BUG-13). Everything else
   *  reads as before (getRound, getBallotsForRound and deleteLeague have the
   *  same option). */
  getLeague(leagueId: string, opts?: { consistent?: boolean }): Promise<League | undefined>;
  /** Leagues the user is a member of. */
  getLeaguesForUser(userId: string): Promise<League[]>;
  /** All leagues with visibility "public" (fully hydrated with members).
   *  The service filters these down to the "open" ones. */
  getPublicLeagues(): Promise<League[]>;
  /** Every league, any visibility — powers the spectator browse list. */
  getAllLeagues(): Promise<League[]>;
  /** Add a member to a league (idempotent). Returns the updated league. */
  addMember(leagueId: string, userId: string): Promise<League>;
  /** Remove a member's membership (idempotent). Their standing row is kept,
   *  off the board (the board shows current members only) — a returning
   *  player gets it back, in a standard league or a head-to-head lobby; a
   *  locked head-to-head season can't be rejoined (HTH-14). Only
   *  deleteLeague's cascade removes standings. */
  removeMember(leagueId: string, userId: string): Promise<void>;
  /** Replace a league's settings. Returns the updated league. */
  updateLeagueSettings(leagueId: string, settings: LeagueSettings): Promise<League>;
  /** Head-to-head join (HTH-03): add a member ONLY while the season is open
   *  — not frozen yet (no, or an empty, `h2hParticipants`). Once frozen it
   *  refuses everyone, a participant who left or was kicked included
   *  (HTH-14: leaving a locked season is permanent). The check and
   *  the membership write are one atomic conditional write, so a join can
   *  never land after the freeze, however stale the caller's earlier read
   *  was. Resolves the updated league, or
   *  `undefined` (writing nothing) when the season lock refuses. Standard
   *  leagues use `addMember`. */
  addMemberUnlessSeasonLocked(leagueId: string, userId: string): Promise<League | undefined>;
  /** Head-to-head season freeze (HTH-03): write the frozen participant order,
   *  its secret schedule salt and the schedule-derived roundCount onto the
   *  league, as one conditional write. Resolves `true` when it landed,
   *  `false` (writing nothing) when its condition failed:
   *  - without `replacesSalt`: the initial freeze, write-once — refused when
   *    the season is already frozen (a non-empty `h2hParticipants`; e.g. a
   *    concurrent round-1 open won the race) or the league no longer exists;
   *  - with `replacesSalt`: the round-1 open re-planning its OWN freeze to
   *    take in a member whose join landed between its member snapshot and its
   *    freeze write — refused unless the stored salt is still exactly that
   *    one. Only the opening request does this, before round 1 is written;
   *    once a round has opened, the order never changes. */
  freezeH2HSeason(leagueId: string, freeze: SeasonFreeze, replacesSalt?: string): Promise<boolean>;
  /** Undo a head-to-head freeze that round 1's open can't go through with (a
   *  leave left fewer than the minimum players), as one conditional write:
   *  removes the frozen order and its salt and puts `roundCount` back to the
   *  value the freeze overwrote. Resolves `true` when it landed, `false`
   *  (writing nothing) when the stored salt isn't exactly `replacesSalt`
   *  (another request re-planned or unfroze first) or the league no longer
   *  exists. Only the opening request does this, while round 1 is still
   *  draft; once a round has opened, the order never changes. */
  unfreezeH2HSeason(leagueId: string, replacesSalt: string, roundCount: number): Promise<boolean>;
  /** Record `rematchId` as the league's rematch (`rematchLeagueId`, BUG-13),
   *  as one conditional write. Resolves `true` when it landed, `false`
   *  (writing nothing) when its condition failed:
   *  - without `replacesStale`: write-once — refused once any pointer is set
   *    (a concurrent rematch claimed first) or the league no longer exists;
   *  - with `replacesStale`: also lands over exactly that pointer — one the
   *    caller found pointing at a league that has since been deleted — and
   *    over none; refused over any other pointer.
   *  Losing is a normal outcome (the caller discards its own league and
   *  returns the winner's), not an error. */
  setRematchPointer(leagueId: string, rematchId: string, replacesStale?: string): Promise<boolean>;
  /** Delete a league and every record scoped to it (members, rounds, their
   *  submissions/ballots, standings, and invite codes). `consistent`: find
   *  those records with strongly consistent reads — a rematch discarding the
   *  league it wrote a moment ago (BUG-13), which an eventually consistent
   *  read could miss, leaving it orphaned. Every other delete reads as
   *  before. */
  deleteLeague(leagueId: string, opts?: { consistent?: boolean }): Promise<void>;

  // ---- Invites ----
  putInvite(code: string, leagueId: string): Promise<void>;
  deleteInvite(code: string): Promise<void>;
  /** Point the league's record at a new invite code (lookup rows are separate). */
  updateInviteCode(leagueId: string, code: string): Promise<void>;
  getLeagueIdForInvite(code: string): Promise<string | undefined>;

  // ---- Rounds ----
  createRound(round: Round): Promise<void>;
  /** `consistent`: a strongly consistent read — the re-read of a reveal,
   *  timed advance or round edit whose conditional write lost to another
   *  reveal (HTH-07; BUG-04 standard), so it sees that write. */
  getRound(roundId: string, opts?: { consistent?: boolean }): Promise<Round | undefined>;
  getRoundsForLeague(leagueId: string): Promise<Round[]>;
  updateRound(round: Round): Promise<void>;
  /** `updateRound`, but ONLY if the stored round exists and isn't settled
   *  (`revealed` / `complete`) — one conditional write. Resolves `true` when
   *  it landed, `false` (writing nothing) otherwise. Round edits of a round
   *  read unsettled and timed advances write through it, in either format
   *  (HTH-07 head-to-head; BUG-04 standard), so a request holding a copy
   *  read before the reveal can never put a revealed round back to `voting`
   *  (dropping an H2H round's pins) and let it be revealed — and banked — a
   *  second time. DynamoDB: a write refused only because another reveal's
   *  transaction is in flight on the round is sent again after a short
   *  backoff, so it still resolves `true`/`false`, not an error. */
  updateRoundUnlessSettled(round: Round): Promise<boolean>;
  /** Settle a round, once, and bank its head-to-head records (HTH-07): write
   *  `round` (the caller has set its status to `revealed`, plus what the
   *  reveal pins on it) ONLY if the stored round isn't settled already —
   *  `updateRoundUnlessSettled`'s condition — and, in the SAME atomic write,
   *  add every `records` entry to its player's standing row (as
   *  `addStandingRecord`; at most one entry per player). Of two concurrent
   *  reveals (the owner's and a timed auto-advance, say) exactly one lands
   *  and banks; and a write that fails part-way banks nothing and leaves the
   *  round in voting, so the reveal can simply be retried: exactly once.
   *  Resolves `true` when it landed, `false` (writing and banking nothing)
   *  when the stored round is already settled or doesn't exist.
   *  DynamoDB: one TransactWriteItems (round + up to 99 standing rows — a
   *  99-player league); a larger round falls back to the conditional round
   *  write followed by one standing write per player (at most once). Two
   *  overlapping transactions (two reveals of the round, or of two rounds
   *  banking the same players) get the later one cancelled for a
   *  transaction conflict, which writes nothing: it's sent again after a
   *  short backoff, so the loser of a race on one round still resolves
   *  `false` rather than an error. */
  revealRoundOnce(round: Round, records?: ReadonlyArray<{ userId: string; delta: StandingRecordDelta }>): Promise<boolean>;
  /** `revealRoundOnce` for a standard (points) round (BUG-04): write `round`
   *  (status `revealed`) ONLY if the stored round isn't settled, and in the
   *  SAME atomic write add every `points` entry to its player's standing
   *  `points` (as `addStandingPoints`). Entries for one player are summed
   *  first (`mergePointDeltas` — a submitter may have several songs, and a
   *  transaction can't touch a row twice); every increment is validated
   *  before anything is written. Same contract: of two concurrent reveals
   *  exactly one lands and banks; a write that fails part-way banks nothing
   *  and leaves the round in voting. Resolves `true` when it landed, `false`
   *  (writing and banking nothing) when the stored round is already settled
   *  or doesn't exist. No `points` → just the conditional round write.
   *  DynamoDB: one TransactWriteItems (round + up to 99 distinct players'
   *  rows); more falls back to the conditional round write followed by one
   *  points write per player (at most once); a transaction conflict is sent
   *  again, as for `revealRoundOnce`. */
  revealPointsRoundOnce(round: Round, points?: ReadonlyArray<StandingPointsDelta>): Promise<boolean>;

  // ---- Submissions ----
  /** Upsert by submission id — a player may hold several per round (the
   *  league's submissionsPerPlayer cap is enforced by the handler, not here). */
  putSubmission(submission: Submission): Promise<void>;
  /** All of one player's submissions for a round (empty if none yet). */
  getSubmissionsForUser(roundId: string, userId: string): Promise<Submission[]>;
  getSubmissionsForRound(roundId: string): Promise<Submission[]>;
  /** Delete one of a player's submissions; no-op if the id isn't theirs. */
  deleteSubmission(roundId: string, userId: string, submissionId: string): Promise<void>;

  // ---- Ballots ----
  putBallot(ballot: Ballot): Promise<void>;
  getBallot(roundId: string, voterId: string): Promise<Ballot | undefined>;
  /** `consistent`: a strongly consistent read — what both reveals tally
   *  (BUG-05), so the ballot whose write let a timed round reveal (it
   *  completed the turnout) is counted. Turnout, progress and results reads
   *  keep the default. */
  getBallotsForRound(roundId: string, opts?: { consistent?: boolean }): Promise<Ballot[]>;

  // ---- Standings (running season totals) ----
  /** Every standing row in the league (ex-members included — the board
   *  filters). Counters are always numbers: a row that never had a W/L/D
   *  written (standard leagues, legacy rows) reads back with zeros. */
  getStandings(leagueId: string): Promise<StandingTotals[]>;
  /** Add points to a member's running total (creates at 0 if absent). */
  addStandingPoints(leagueId: string, userId: string, delta: number): Promise<void>;
  /** Add to a member's head-to-head record on the same standing row (each
   *  counter created at 0 if absent; omitted fields add 0). One atomic write
   *  per call — no read-modify-write, so concurrent reveals can't lose a
   *  result. Leaves `points` untouched, as addStandingPoints leaves W/L/D. */
  addStandingRecord(leagueId: string, userId: string, delta: StandingRecordDelta): Promise<void>;

  // ---- Slack (SLK-02) ----
  /** The league's Slack webhooks, or undefined when none is connected. The
   *  URLs are secrets: only the Slack handlers read this, and nothing returns
   *  it to a client. Its own item, never on the league row, so no league
   *  payload can carry it. Removed with the league by `deleteLeague`. */
  getSlackConnection(leagueId: string): Promise<SlackConnection | undefined>;
  /** Set one bot's webhook (`webhookUrl`), or clear it (`null`). The other
   *  bot's webhook is left as it is. */
  setSlackWebhook(leagueId: string, bot: SlackBot, webhookUrl: string | null, at: string): Promise<void>;
  /** Replace which round events the League Bot announces (SLK-03). */
  setLeagueBotEvents(leagueId: string, events: LeagueBotEvents): Promise<void>;
  /** Replace the Shame Post's warning schedule (SLK-04). */
  setShamePostSettings(leagueId: string, settings: ShamePostSettings): Promise<void>;
  /** Replace the league's automatic-nudge settings. */
  setNudgeSettings(leagueId: string, settings: NudgeSettings): Promise<void>;
  /** Add (`spared`) or remove a member's "Spare me" opt-out (SLK-04). One
   *  atomic set update, so two members toggling at once don't lose either. */
  setShameOptOut(leagueId: string, userId: string, spared: boolean): Promise<void>;

  // ---- Banned songs ----
  /** The tracks the owner banned from this round (empty if none). Its own
   *  item, never on the round, so no round payload can carry the list.
   *  Removed with the league by `deleteLeague`. */
  getBannedTracks(roundId: string): Promise<Track[]>;
  /** Replace the round's banned tracks; an empty list removes them. */
  setBannedTracks(roundId: string, tracks: Track[]): Promise<void>;

  // ---- Once-only Slack posts (SLK-03/04) ----
  /** Claim the right to send the post `key` for this round: creates its
   *  notice (`pending`, attempt 1) ONLY if none exists, as one conditional
   *  write. Resolves `true` for the one caller that created it, `false` for
   *  everyone else, so of any number of racing transitions exactly one posts. */
  claimSlackNotice(roundId: string, key: string, at: string): Promise<boolean>;
  /** A repeatable notice (the Shame Post's "Shame now"): claim it fresh when
   *  it doesn't exist, when its last post failed, or when it was last touched
   *  before `cooldownStart`. Same one-winner contract as the claim. */
  claimSlackNoticeAfterCooldown(roundId: string, key: string, at: string, cooldownStart: string): Promise<boolean>;
  /** Re-claim an unsent notice (failed, or left pending by a sender that
   *  died) for a retry: `pending` again and one more attempt, ONLY if it is
   *  still unsent with exactly `attempts` attempts. Same once-only contract
   *  as the claim; the caller decides when a pending one counts as stale. */
  retrySlackNotice(roundId: string, key: string, attempts: number, at: string): Promise<boolean>;
  /** Record how the claimed post went. */
  finishSlackNotice(roundId: string, key: string, outcome: "sent" | "failed", at: string, error?: string): Promise<void>;
  getSlackNotice(roundId: string, key: string): Promise<SlackNotice | undefined>;
}

/** Lightweight directory of display names — real impl reads from Cognito/profile
 *  items; the memory impl seeds a fixed set. Kept off Repository so the league
 *  loop doesn't depend on a user store that doesn't exist yet. */
export interface UserDirectory {
  getDisplayName(userId: string): Promise<string>;
}
