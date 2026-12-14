// Banned songs: up to MAX_BANNED_SONGS tracks the league owner locks out of a
// round before it opens. Nobody can submit them, so they never reach the
// playlist. The list is the owner's secret (members only learn a song is
// banned by trying it), so it lives in its own item, never on the round.
//
// Shared with the frontend mock client, so it imports nothing from handlers.

import type { Track } from "./types.ts";

export const MAX_BANNED_SONGS = 3;

const fold = (s: string): string =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** The song's title without the version noise music services add, so
 *  "Hey Jude - Remastered 2015" and "Hey Jude (Live)" both read "hey jude". */
function titleKey(title: string): string {
  const stripped = title
    .replace(/\s*[([][^)\]]*[)\]]/g, " ")
    .replace(/\s+-\s+.*$/, "")
    .replace(/\s+(feat\.?|ft\.?|featuring)\s.*$/i, "");
  return fold(stripped) || fold(title);
}

const artistKey = (name: string): string => fold(name).replace(/^the /, "");

/** The banned track `track` is a version of, if any: the same track on the
 *  same service, or the same title (ignoring remaster/live/feat. tags) by an
 *  overlapping artist, which catches re-releases and alternate versions. */
export function findBannedTrack(track: Track, banned: readonly Track[]): Track | undefined {
  const title = titleKey(track.title);
  const artists = new Set(track.artists.map(artistKey));
  return banned.find(
    (b) =>
      (b.providerTrackId !== "" && b.provider === track.provider && b.providerTrackId === track.providerTrackId) ||
      (titleKey(b.title) === title && b.artists.some((a) => artists.has(artistKey(a)))),
  );
}

const BANNED_LINES = [
  "🚫 Haha, nice try. {song} was too obvious, so the host banned it this round. Dig a little deeper.",
  "🙅 {song}? The league runner saw that one coming and locked it out. Pick something else.",
  "🔒 Banned! The host had a feeling someone would go for {song}. You were that someone.",
  "🚨 Too-obvious alarm! {song} is on this round's banned list. Back to the crates.",
  "😏 Bold move, but {song} is banned this round. The host is one step ahead of you.",
  "📵 {song} has been benched by the league runner this round. Surprise us instead.",
  "🧐 We all knew someone would try {song}. It's banned this round, so show us a deep cut.",
  "🙃 Nope. {song} is off the menu this round, courtesy of the host. Nice try, though.",
] as const;

/** A playful refusal naming the song the player tried. `pick` (0 ≤ n < 1)
 *  chooses the line; tests pass a fixed value. */
export function bannedSongMessage(track: Track, pick: number = Math.random()): string {
  const index = Math.min(BANNED_LINES.length - 1, Math.floor(pick * BANNED_LINES.length));
  const by = track.artists.length ? ` by ${track.artists.join(", ")}` : "";
  return BANNED_LINES[index]!.replace("{song}", `“${track.title}”${by}`);
}

export const BANNED_SONG_LINES: readonly string[] = BANNED_LINES;
