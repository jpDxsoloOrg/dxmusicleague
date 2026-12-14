import { test } from "node:test";
import assert from "node:assert/strict";
import type { Track } from "./types.ts";
import { BANNED_SONG_LINES, bannedSongMessage, findBannedTrack } from "./banned.ts";

const track = (over: Partial<Track> = {}): Track => ({
  id: "t1",
  provider: "spotify",
  providerTrackId: "sp1",
  title: "Mr. Brightside",
  artists: ["The Killers"],
  ...over,
});

const BANNED = [track()];

test("findBannedTrack: the same track on the same service", () => {
  assert.equal(findBannedTrack(track({ title: "renamed upstream" }), BANNED), BANNED[0]);
});

test("findBannedTrack: other versions of the song by the same artist", () => {
  for (const title of [
    "Mr. Brightside - Remastered 2019",
    "Mr Brightside (Live at Wembley)",
    "MR. BRIGHTSIDE [Radio Edit]",
    "Mr. Brightside feat. Someone",
  ]) {
    assert.ok(findBannedTrack(track({ providerTrackId: "sp-other", title }), BANNED), title);
  }
  // Another service, artist spelled without "The", among other artists.
  assert.ok(findBannedTrack(track({ provider: "youtube-music", providerTrackId: "yt9", artists: ["Killers", "Guest"] }), BANNED));
});

test("findBannedTrack: a cover by another artist or a different song is allowed", () => {
  assert.equal(findBannedTrack(track({ providerTrackId: "sp2", artists: ["Some Cover Band"] }), BANNED), undefined);
  assert.equal(findBannedTrack(track({ providerTrackId: "sp3", title: "Somebody Told Me" }), BANNED), undefined);
  // An empty track id on both sides is not a match by id.
  const noId = [track({ providerTrackId: "", title: "Other" })];
  assert.equal(findBannedTrack(track({ providerTrackId: "", title: "Different" }), noId), undefined);
});

test("bannedSongMessage names the song and picks a line by `pick`", () => {
  const first = bannedSongMessage(track(), 0);
  assert.equal(first, BANNED_SONG_LINES[0]!.replace("{song}", "“Mr. Brightside” by The Killers"));
  const last = bannedSongMessage(track(), 0.9999);
  assert.equal(last, BANNED_SONG_LINES.at(-1)!.replace("{song}", "“Mr. Brightside” by The Killers"));
  for (const line of BANNED_SONG_LINES) assert.equal(line.split("{song}").length, 2, line);
});
