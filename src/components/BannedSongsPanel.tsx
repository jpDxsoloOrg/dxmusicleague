import { useEffect, useMemo, useState } from "react";
import { data } from "../data";
import type { League, Round } from "../domain/types";
import { getProvider } from "../music";
import type { Track } from "../music";
import { useAsync } from "../lib/useAsync";
import { TrackArt } from "./TrackArt";
import "./BannedSongsPanel.css";

const MAX_BANNED = 3;

/** Owner only: songs locked out of a round. Editable while the round is a
 *  draft; afterwards a read-only reminder. Members never see the list, only a
 *  playful refusal if they try to submit one. */
export function BannedSongsPanel({ league, round }: { league: League; round: Round }) {
  const editable = round.status === "draft";
  const { data: loaded } = useAsync(() => data.getBannedSongs(league.id, round.id), [league.id, round.id]);
  const [banned, setBanned] = useState<Track[] | null>(null);
  const list = banned ?? loaded ?? [];
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(next: Track[]) {
    setSaving(true);
    setError(null);
    try {
      setBanned(await data.setBannedSongs(league.id, round.id, next));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save the banned songs.");
    } finally {
      setSaving(false);
    }
  }

  if (!editable && list.length === 0) return null;

  return (
    <section className="banned-songs">
      <h3 className="banned-title">🚫 Banned songs</h3>
      <p className="banned-hint">
        {editable
          ? `Lock up to ${MAX_BANNED} too-obvious songs out of this round. Only you can see this list. Players find out when they try to pick one.`
          : "Locked in for this round. Only you can see this list."}
      </p>

      {list.length > 0 && (
        <ul className="banned-list">
          {list.map((track) => (
            <li key={track.id} className="banned-row">
              <TrackArt track={track} size={36} />
              <div className="banned-info">
                <strong>{track.title}</strong>
                <span>{track.artists.join(", ")}</span>
              </div>
              {editable && (
                <button
                  type="button"
                  className="banned-remove"
                  aria-label={`Unban ${track.title}`}
                  disabled={saving}
                  onClick={() => save(list.filter((t) => t.id !== track.id))}
                >
                  ✕
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {editable && list.length < MAX_BANNED && (
        <BanSearch league={league} disabled={saving} bannedIds={list.map((t) => t.id)} onBan={(t) => save([...list, t])} />
      )}
      {error && <p className="owner-error" role="alert">{error}</p>}
    </section>
  );
}

function BanSearch({
  league,
  disabled,
  bannedIds,
  onBan,
}: {
  league: League;
  disabled: boolean;
  bannedIds: string[];
  onBan: (track: Track) => void;
}) {
  const provider = useMemo(() => getProvider(league.musicProvider), [league.musicProvider]);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Track[]>([]);

  useEffect(() => {
    if (query.trim().length < 2) {
      setResults([]);
      return;
    }
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const tracks = await provider.searchTracks(query, { limit: 5, market: "US" });
        if (active) setResults(tracks);
      } catch {
        if (active) setResults([]);
      }
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [provider, query]);

  return (
    <div className="banned-search">
      <input
        className="owner-input"
        placeholder="Search for a song to ban…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {results.length > 0 && (
        <ul className="banned-list">
          {results.map((track) => (
            <li key={track.id} className="banned-row">
              <TrackArt track={track} size={36} />
              <div className="banned-info">
                <strong>{track.title}</strong>
                <span>{track.artists.join(", ")}</span>
              </div>
              <button
                type="button"
                className="btn"
                disabled={disabled || bannedIds.includes(track.id)}
                onClick={() => {
                  onBan(track);
                  setQuery("");
                }}
              >
                {bannedIds.includes(track.id) ? "Banned" : "Ban"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
