// The Shame Post (SLK-04): who to name, and what to say. Pure and isomorphic
// (no Node APIs), so the frontend mock renders exactly what the API posts.
//
// WHO: the members who still owe the current phase something.
//   - submitting: members who haven't used every song slot (head to head:
//     who have no song). The submissions panel already shows this, so naming
//     them reveals nothing new.
//   - voting: members who can vote and haven't. Head to head, that follows
//     the who-voted panel's rule (`votersNameable`): when the panel wouldn't
//     name voters (one contest only: in a 3-player league, naming them would
//     say who has the bye and who plays whom), nobody is named and the Shame
//     Post gives only a count.
//   - a member who chose "Spare me" is counted, never named.
//   - departed members are never in the list (only current members are).
// WHAT: a template picked from a pool by phase and urgency (24h+ gentle, 3h+
// snarky, under 3h dramatic). The pick rotates deterministically per round,
// so consecutive warnings in one round never repeat a line. Silly, never mean:
// the joke is always the Shame Post's own melodrama, never anyone's taste.

import type { Ballot, LeagueFormat, Submission } from "./types.ts";
import type { VotingTurnout } from "./matchups.ts";
import { membersWithAllSongs, membersWithBallot, membersWithSong, votersNameable } from "./matchups.ts";

export type ShamePhase = "submitting" | "voting";

export interface ShamePostSettings {
  /** Automatic deadline warnings (timed leagues). "Shame now" works either way. */
  enabled: boolean;
  /** Hours before each deadline to warn at, largest first. */
  offsetsHours: number[];
}

export const DEFAULT_SHAME_SETTINGS: ShamePostSettings = { enabled: true, offsetsHours: [24, 6, 1] };
export const SHAME_OFFSET_CHOICES = [48, 24, 12, 6, 3, 1] as const;
/** "Shame now" can post at most once per phase in this window. */
export const SHAME_NOW_COOLDOWN_MS = 6 * 3_600_000;

/** Validated offsets: whole hours 1–168, deduplicated, largest first, 1–5 of
 *  them. Undefined when the input isn't acceptable. */
export function parseShameOffsets(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 5) return undefined;
  const hours = new Set<number>();
  for (const h of raw) {
    if (typeof h !== "number" || !Number.isInteger(h) || h < 1 || h > 168) return undefined;
    hours.add(h);
  }
  return [...hours].sort((a, b) => b - a);
}

export function shameSettings(stored: Partial<ShamePostSettings> | undefined): ShamePostSettings {
  return {
    enabled: stored?.enabled ?? DEFAULT_SHAME_SETTINGS.enabled,
    offsetsHours: parseShameOffsets(stored?.offsetsHours) ?? [...DEFAULT_SHAME_SETTINGS.offsetsHours],
  };
}

export interface ShameTargets {
  /** Members to name, in member order. */
  named: string[];
  /** Stragglers counted but not named (spared, or not nameable). */
  anonymous: number;
}

export interface ShameInput {
  phase: ShamePhase;
  format: LeagueFormat;
  memberIds: readonly string[];
  /** Song slots per player (standard leagues). */
  allowance: number;
  submissions: ReadonlyArray<Pick<Submission, "userId">>;
  ballots: ReadonlyArray<Pick<Ballot, "voterId">>;
  /** Head-to-head voting only: the round's turnout. */
  turnout?: VotingTurnout;
  /** Members who asked not to be named. */
  spared: ReadonlySet<string>;
}

export function shameTargets(input: ShameInput): ShameTargets {
  const { phase, format, memberIds, spared } = input;
  let stragglers: string[];
  let nameable = true;
  if (phase === "submitting") {
    const done = new Set(
      format === "headToHead"
        ? membersWithSong(memberIds, input.submissions)
        : membersWithAllSongs(memberIds, input.submissions, input.allowance || 1),
    );
    stragglers = memberIds.filter((id) => !done.has(id));
  } else if (format === "headToHead") {
    const turnout = input.turnout ?? { eligible: [], voted: [] };
    const voted = new Set(turnout.voted);
    stragglers = turnout.eligible.filter((id) => !voted.has(id));
    nameable = votersNameable(turnout, memberIds);
  } else if (input.submissions.length === 0) {
    stragglers = []; // nothing to vote on
  } else {
    const voted = new Set(membersWithBallot(memberIds, input.ballots));
    stragglers = memberIds.filter((id) => !voted.has(id));
  }
  if (!nameable) return { named: [], anonymous: stragglers.length };
  const named = stragglers.filter((id) => !spared.has(id));
  return { named, anonymous: stragglers.length - named.length };
}

/** "Alex", "Alex and Sam", "Alex, Sam and Jo", plus any unnamed stragglers. */
export function whoPhrase(names: readonly string[], anonymous: number): string {
  const parts = names.map((n) => `*${n}*`);
  if (anonymous > 0) parts.push(anonymous === 1 ? "1 mystery person" : `${anonymous} mystery people`);
  if (parts.length <= 1) return parts[0] ?? "nobody";
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** "3 days", "6 hours", "45 minutes". Rounded down, at least 1 minute. */
export function timeLeft(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.floor(hours / 24);
  return `${days} days`;
}

/** `untimed`: an owner's "Shame now" in a league without deadlines. */
export type ShameUrgency = "gentle" | "snarky" | "dramatic" | "untimed";
export const urgencyFor = (msLeft: number | undefined): ShameUrgency =>
  msLeft === undefined
    ? "untimed"
    : msLeft >= 12 * 3_600_000
      ? "gentle"
      : msLeft >= 3 * 3_600_000
        ? "snarky"
        : "dramatic";

// Placeholders: {who} the stragglers, {hasnt} "hasn't"/"haven't", {has} "has"/"have", {is} "is"/"are",
// {time} time left, {theme} the round's theme.
export const SHAME_TEMPLATES: Record<ShamePhase, Record<ShameUrgency, readonly string[]>> = {
  submitting: {
    gentle: [
      "🫵 THE SHAME POST, early edition: {time} left to submit for \"{theme}\", and {who} {hasnt} picked a song yet. No pressure. Some pressure.",
      "🫵 A gentle tap on the shoulder from THE SHAME POST: {who} {hasnt} submitted for \"{theme}\". {time} to go. We believe in you. Mostly.",
      "🫵 THE SHAME POST notes, purely for the record, that {who} {hasnt} submitted yet. {time} remain. The record is long and the Shame Post never forgets.",
      "🫵 Good news, {who}: there are still {time} to submit for \"{theme}\". Bad news: THE SHAME POST has started taking notes.",
      "🫵 THE SHAME POST has been told to be nice this early. So: {who}, lovely to see you! Please submit for \"{theme}\" in the next {time}. 🌸",
      "🫵 Weather report from THE SHAME POST: clear skies, light breeze, and a 100% chance that {who} {hasnt} submitted for \"{theme}\". {time} left.",
      "🫵 THE SHAME POST is merely stretching before the real work begins. {who}: {time} left to submit for \"{theme}\".",
      "🫵 Friendly reminder (the last friendly one): {who} {hasnt} submitted for \"{theme}\". {time} on the clock. Signed, THE SHAME POST.",
    ],
    snarky: [
      "🫵 THE SHAME POST: {time} left and {who} {hasnt} submitted for \"{theme}\". Not a song. Not a hum. The silence is deafening. 🦗",
      "🫵 Breaking news from THE SHAME POST: {who} still {is} \"thinking about it\". {time} left for \"{theme}\". Think faster.",
      "🫵 THE SHAME POST has cleared a spot on the front page for {who}. {time} left to submit for \"{theme}\" and make it a puff piece instead.",
      "🫵 {who}: the playlist for \"{theme}\" has a hole in it shaped exactly like {who}. THE SHAME POST measures it at {time} wide and shrinking.",
      "🫵 Somewhere a DJ is crying because {who} {hasnt} submitted for \"{theme}\". {time} left. Do it for the DJ. — THE SHAME POST",
      "🫵 THE SHAME POST has drafted two headlines: \"{who} SAVES THE ROUND\" and \"{who} DOES NOT\". {time} to pick one.",
      "🫵 Roll call from THE SHAME POST: everyone else, present. {who}: …hello? {time} left to submit for \"{theme}\".",
      "🫵 THE SHAME POST is not angry, {who}. Just disappointed. {time} left for \"{theme}\". Prove us wrong.",
    ],
    dramatic: [
      "🚨🫵 STOP THE PRESSES. {time} left and {who} {hasnt} submitted for \"{theme}\". THE SHAME POST is warming up the printing press. 🗞️",
      "🚨🫵 THE SHAME POST, special edition: {who} {has} {time} to submit for \"{theme}\" or be immortalised in tomorrow's headline.",
      "🚨🫵 {time}. That's all that stands between {who} and eternal shame. Submit for \"{theme}\". THE SHAME POST is watching. 👀",
      "🚨🫵 This is not a drill. {who} {hasnt} submitted for \"{theme}\". {time} left. THE SHAME POST has its dramatic music cued up. 🎻",
      "🚨🫵 THE SHAME POST has written the obituary for the submission from {who}. There are {time} to make it fiction. \"{theme}\" awaits.",
      "🚨🫵 Final call for \"{theme}\"! {who}, please make your way to the submit button. Gate closes in {time}. — THE SHAME POST",
      "🚨🫵 {who}: any song. ANY song. THE SHAME POST will accept a kazoo cover at this point. {time} left for \"{theme}\".",
      "🚨🫵 The countdown has begun: {time}. THE SHAME POST has {who} set in 72-point type and its finger on the button.",
    ],
    untimed: [
      "🫵 THE SHAME POST has been summoned by the league owner. {who} {hasnt} submitted for \"{theme}\". The owner is tapping their foot. 🦶",
      "🫵 By order of the league owner, THE SHAME POST announces: {who} {hasnt} submitted for \"{theme}\". Consider yourselves announced.",
      "🫵 The league owner rang the bell. THE SHAME POST answered. {who}: \"{theme}\" needs your song. 🔔",
      "🫵 THE SHAME POST was having a nice nap until the owner woke it up to mention that {who} {hasnt} submitted for \"{theme}\". 😤",
      "🫵 Owner's orders: THE SHAME POST is to inform {who} that \"{theme}\" won't submit itself. Shame level: rising. 📈",
      "🫵 THE SHAME POST has been dispatched. Target: {who}. Mission: one song for \"{theme}\". Status: ongoing. 🕵️",
      "🫵 Hear ye, hear ye! {who} {hasnt} submitted for \"{theme}\". So sayeth the owner, so printeth THE SHAME POST. 📜",
      "🫵 The owner asked THE SHAME POST to say something nice about the submission from {who} for \"{theme}\". THE SHAME POST couldn't find it.",
    ],
  },
  voting: {
    gentle: [
      "🫵 THE SHAME POST, early edition: {time} left to vote, and {who} {hasnt} voted yet. The songs are waiting. Patiently. For now.",
      "🫵 A gentle nudge from THE SHAME POST: {who} {hasnt} voted on \"{theme}\". {time} to go. The ballot box misses you.",
      "🫵 THE SHAME POST notes, purely for the record, that {who} {hasnt} voted. {time} remain. The record is long and the Shame Post never forgets.",
      "🫵 {who}: everyone's songs for \"{theme}\" are lined up, hoping you'll pick them. {time} left to vote. Don't leave them hanging. — THE SHAME POST",
      "🫵 THE SHAME POST has been told to be nice this early. So: {who}, please vote on \"{theme}\" in the next {time}. 🌸",
      "🫵 Polls are open, birds are singing, and {who} {hasnt} voted on \"{theme}\". {time} left. — THE SHAME POST",
      "🫵 THE SHAME POST is merely stretching before the real work begins. {who}: {time} left to vote on \"{theme}\".",
      "🫵 Friendly reminder (the last friendly one): {who} {hasnt} voted on \"{theme}\". {time} on the clock. Signed, THE SHAME POST.",
    ],
    snarky: [
      "🫵 THE SHAME POST: {time} left to vote on \"{theme}\" and {who} {hasnt} cast a single vote. Democracy is crying. 😢",
      "🫵 Breaking news from THE SHAME POST: {who} {is} reportedly \"still listening\". {time} left. Listen faster.",
      "🫵 THE SHAME POST has a front page reserved for {who}. {time} left to vote on \"{theme}\" and turn it into a puff piece.",
      "🫵 Every song in \"{theme}\" is refreshing the page, waiting on {who}. {time} left to vote. Have a heart. — THE SHAME POST",
      "🫵 THE SHAME POST has drafted two headlines: \"{who} VOTES, CROWD GOES WILD\" and \"{who} GHOSTS THE BALLOT\". {time} to choose.",
      "🫵 Roll call from THE SHAME POST: ballots in from everyone except {who}. {time} left on \"{theme}\".",
      "🫵 THE SHAME POST is not angry, {who}. Just disappointed. {time} left to vote on \"{theme}\".",
      "🫵 Points don't spend themselves, {who}. THE SHAME POST checked. {time} left to vote on \"{theme}\".",
    ],
    dramatic: [
      "🚨🫵 STOP THE PRESSES. {time} left and {who} {hasnt} voted on \"{theme}\". THE SHAME POST is warming up the printing press. 🗞️",
      "🚨🫵 THE SHAME POST, special edition: {who} {has} {time} to vote on \"{theme}\" or be immortalised in tomorrow's headline.",
      "🚨🫵 {time}. That's all that stands between {who} and eternal shame. Vote on \"{theme}\". THE SHAME POST is watching. 👀",
      "🚨🫵 This is not a drill. {who} {hasnt} voted on \"{theme}\". {time} left. THE SHAME POST has its dramatic music cued up. 🎻",
      "🚨🫵 The ballot box for \"{theme}\" closes in {time} and {who} {is} still out there somewhere. THE SHAME POST has sent a search party. 🔦",
      "🚨🫵 Final call for votes on \"{theme}\"! {who}, please make your way to the ballot. Gate closes in {time}. — THE SHAME POST",
      "🚨🫵 {who}: just vote. Close your eyes and point. THE SHAME POST won't tell. (It will absolutely tell.) {time} left.",
      "🚨🫵 The countdown has begun: {time}. THE SHAME POST has {who} set in 72-point type and its finger on the button.",
    ],
    untimed: [
      "🫵 THE SHAME POST has been summoned by the league owner. {who} {hasnt} voted on \"{theme}\". The owner is tapping their foot. 🦶",
      "🫵 By order of the league owner, THE SHAME POST announces: {who} {hasnt} voted on \"{theme}\". Consider yourselves announced.",
      "🫵 The league owner rang the bell. THE SHAME POST answered. {who}: the \"{theme}\" ballot needs you. 🔔",
      "🫵 THE SHAME POST was having a nice nap until the owner woke it up to mention that {who} {hasnt} voted on \"{theme}\". 😤",
      "🫵 Owner's orders: THE SHAME POST is to inform {who} that votes for \"{theme}\" don't cast themselves. Shame level: rising. 📈",
      "🫵 THE SHAME POST has been dispatched. Target: {who}. Mission: one ballot for \"{theme}\". Status: ongoing. 🕵️",
      "🫵 Hear ye, hear ye! {who} {hasnt} voted on \"{theme}\". So sayeth the owner, so printeth THE SHAME POST. 📜",
      "🫵 The owner can't reveal \"{theme}\" until {who} {is} done voting. No pressure. (Pressure.) — THE SHAME POST",
    ],
  },
};

/** A small, stable string hash (FNV-1a). */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** The template for the `slot`-th warning of a round's phase: a per-round
 *  starting point plus the slot, so consecutive warnings in one round (and
 *  phase) never repeat a line within a bucket. */
export function pickTemplate(roundId: string, phase: ShamePhase, urgency: ShameUrgency, slot: number): string {
  const pool = SHAME_TEMPLATES[phase][urgency];
  const start = hash(`${roundId}|${phase}`) % pool.length;
  return pool[(start + slot) % pool.length]!;
}

export interface ShameMessageInput {
  roundId: string;
  phase: ShamePhase;
  theme: string;
  /** Display names to name (already filtered for opt-outs and anonymity). */
  names: readonly string[];
  anonymous: number;
  /** Time to the deadline; undefined for a league without deadlines. */
  msLeft?: number;
  /** Which warning of this phase this is (0, 1, 2…), for the rotation. */
  slot: number;
  /** Escape user-provided text for the destination (Slack mrkdwn). */
  escape?: (text: string) => string;
}

export function shameText(input: ShameMessageInput): string {
  const esc = input.escape ?? ((t: string) => t);
  const count = input.names.length + input.anonymous;
  const template = pickTemplate(input.roundId, input.phase, urgencyFor(input.msLeft), input.slot);
  const who = whoPhrase(input.names.map(esc), input.anonymous);
  return template
    .replaceAll("{who}", who)
    .replaceAll("{hasnt}", count === 1 ? "hasn't" : "haven't")
    .replaceAll("{has}", count === 1 ? "has" : "have")
    .replaceAll("{is}", count === 1 ? "is" : "are")
    .replaceAll("{time}", input.msLeft === undefined ? "" : timeLeft(input.msLeft))
    .replaceAll("{theme}", esc(input.theme));
}
