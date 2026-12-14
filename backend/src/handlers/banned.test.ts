import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository, MemoryUserDirectory } from "../data/memory.ts";
import { DEFAULT_LEAGUE_SETTINGS } from "../domain/types.ts";
import type { RoundStatus, Track } from "../domain/types.ts";
import { BANNED_SONG_LINES } from "../domain/banned.ts";
import { getBannedSongs, setBannedSongs } from "./banned.ts";
import { submitSong } from "./submissions.ts";
import { updateRound } from "./rounds.ts";
import { getLeagueDetail } from "./leagues.ts";
import type { Deps } from "./leagues.ts";

const LEAGUE = "lg-test";
const ROUND = "r-test";
const OWNER = "u-sarah";
const MEMBER = "u-james";

async function deps(status: RoundStatus = "draft"): Promise<Deps> {
  const repo = new MemoryRepository(false);
  await repo.createLeague({
    id: LEAGUE, name: "Test", ownerId: OWNER, musicProvider: "spotify", format: "standard",
    settings: DEFAULT_LEAGUE_SETTINGS, memberIds: [OWNER, MEMBER], inviteCode: "TEST-1",
    visibility: "private", roundCount: 5, progression: "manual",
  });
  await repo.createRound({ id: ROUND, leagueId: LEAGUE, index: 1, theme: "Anthems", status });
  return { repo, users: new MemoryUserDirectory() };
}

const song = (n: number, over: Partial<Track> = {}): Track => ({
  id: `t${n}`,
  provider: "spotify",
  providerTrackId: `sp${n}`,
  title: `Song ${n}`,
  artists: [`Artist ${n}`],
  ...over,
});

test("the owner bans up to 3 songs on a draft round and reads them back", async () => {
  const d = await deps();
  const saved = await setBannedSongs(d, OWNER, LEAGUE, ROUND, [song(1), song(2), song(3)]);
  assert.deepEqual(saved.map((t) => t.title), ["Song 1", "Song 2", "Song 3"]);
  assert.deepEqual(await getBannedSongs(d, OWNER, LEAGUE, ROUND), saved);

  await assert.rejects(() => setBannedSongs(d, OWNER, LEAGUE, ROUND, [song(1), song(2), song(3), song(4)]), /up to 3 songs/);
  // Versions of one song count once, so they don't use up the limit.
  const deduped = await setBannedSongs(d, OWNER, LEAGUE, ROUND, [song(1), song(1, { providerTrackId: "x", title: "Song 1 - Live" }), song(2), song(3)]);
  assert.equal(deduped.length, 3);

  await setBannedSongs(d, OWNER, LEAGUE, ROUND, []);
  assert.deepEqual(await getBannedSongs(d, OWNER, LEAGUE, ROUND), []);
});

test("only the owner can read or change the list, and only while the round is a draft", async () => {
  const d = await deps();
  await setBannedSongs(d, OWNER, LEAGUE, ROUND, [song(1)]);
  await assert.rejects(() => getBannedSongs(d, MEMBER, LEAGUE, ROUND), /Only the league owner/);
  await assert.rejects(() => setBannedSongs(d, MEMBER, LEAGUE, ROUND, []), /Only the league owner/);
  await assert.rejects(() => setBannedSongs(d, OWNER, LEAGUE, ROUND, "nope"), /as a list/);

  await updateRound(d, OWNER, LEAGUE, ROUND, { status: "submitting" });
  await assert.rejects(() => setBannedSongs(d, OWNER, LEAGUE, ROUND, []), /locked once the round opens/);
  assert.equal((await getBannedSongs(d, OWNER, LEAGUE, ROUND)).length, 1, "the owner can still see it");
});

test("submitting a banned song (or a version of it) is refused with a playful message", async () => {
  const d = await deps();
  await setBannedSongs(d, OWNER, LEAGUE, ROUND, [song(1, { title: "Wonderwall", artists: ["Oasis"] })]);
  await updateRound(d, OWNER, LEAGUE, ROUND, { status: "submitting" });

  const tries = [
    song(1, { title: "Wonderwall", artists: ["Oasis"] }),
    song(9, { provider: "youtube-music", providerTrackId: "yt9", title: "Wonderwall - Remastered", artists: ["Oasis"] }),
  ];
  for (const track of tries) {
    for (const who of [MEMBER, OWNER]) {
      await assert.rejects(
        () => submitSong(d, who, ROUND, { track }),
        (err: Error) => {
          assert.ok(BANNED_SONG_LINES.some((line) => err.message === line.replace("{song}", `“${track.title}” by Oasis`)), err.message);
          return true;
        },
      );
    }
  }
  assert.deepEqual(await d.repo.getSubmissionsForRound(ROUND), [], "nothing reached the round, so nothing reaches the playlist");

  const ok = await submitSong(d, MEMBER, ROUND, { track: song(2) });
  assert.equal(ok.track.title, "Song 2");
});

test("the list never rides along on round or league payloads, and goes with the league", async () => {
  const d = await deps();
  await setBannedSongs(d, OWNER, LEAGUE, ROUND, [song(1, { title: "Secret Banned Tune" })]);
  const opened = await updateRound(d, OWNER, LEAGUE, ROUND, { status: "submitting" });
  assert.doesNotMatch(JSON.stringify(opened), /Secret Banned Tune/);
  assert.doesNotMatch(JSON.stringify(await getLeagueDetail(d, MEMBER, LEAGUE)), /Secret Banned Tune/);

  await d.repo.deleteLeague(LEAGUE);
  assert.deepEqual(await d.repo.getBannedTracks(ROUND), []);
});
