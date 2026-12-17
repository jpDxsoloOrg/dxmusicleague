import { useEffect, useId, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { data } from "../data";
import type { RoundParticipation, VotableSubmission } from "../data";
import type { MyShameStatus } from "../data/client";
import type { League, Round, RoundStatus } from "../domain/types";
import { h2hScheduleSet, leagueFormat } from "../domain/types";
import { getProvider } from "../music";
import { useAsync } from "../lib/useAsync";
import { useAuth } from "../auth/AuthContext";
import { formatCountdown } from "../lib/time";
import { listenUrl } from "../lib/listenUrl";
import { Avatar } from "../components/Avatar";
import { TrackArt } from "../components/TrackArt";
import { BannedSongsPanel } from "../components/BannedSongsPanel";
import { StandingsTable } from "../components/StandingsTable";
import { formatRecord, leagueHasDraws } from "../lib/record";
import "./RoundOverviewPage.css";

const STATUS_LABEL: Record<RoundStatus, string> = {
  draft: "Draft",
  submitting: "Submitting",
  previewing: "Listening",
  voting: "Voting",
  revealed: "Revealed",
  complete: "Complete",
};

// What the active round's primary button does, by status. `previewing` has no
// action — players just listen until voting opens. Head-to-head voting is
// picking a winner in each matchup; `canVote` is false for a member with no
// matchup to pick in (their own pair, walkovers, no contests), who can still
// look at the matchups.
function primaryAction(
  leagueId: string,
  round: Round,
  submittedCount: number,
  allowance: number,
  hasVoted: boolean,
  headToHead = false,
  canVote = true,
): { label: string; to: string } | undefined {
  switch (round.status) {
    case "submitting": {
      let label: string;
      if (allowance > 1) {
        label = submittedCount >= allowance
          ? "Change your picks"
          : `Add a song (${submittedCount} of ${allowance})`;
      } else {
        label = submittedCount > 0 ? "Change your song" : "Submit your song";
      }
      return { label, to: `/leagues/${leagueId}/submit` };
    }
    case "previewing":
      return undefined;
    case "voting":
      if (headToHead) {
        const label = !canVote ? "See the matchups" : hasVoted ? "Edit your picks" : "Pick your winners";
        return { label, to: `/leagues/${leagueId}/vote` };
      }
      return { label: hasVoted ? "Edit your votes" : "Vote now", to: `/leagues/${leagueId}/vote` };
    case "revealed":
    case "complete":
      return { label: "View results", to: `/leagues/${leagueId}/reveal` };
    default:
      // draft (and any future status): players wait for the owner — no action.
      return undefined;
  }
}

export function RoundOverviewPage() {
  const { leagueId = "" } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const { data: detail, loading, reload } = useAsync(() => data.getLeagueDetail(leagueId), [leagueId]);
  // The caller's own picks for the active round, so they can see them while
  // waiting. Spectators (non-members) skip the call — they have no picks.
  const activeRoundId = detail?.currentRound?.id;
  const isMember = Boolean(user && detail?.league.memberIds.includes(user.id));
  const { data: mySubmissions } = useAsync(
    () => (activeRoundId && isMember ? data.getMySubmissions(activeRoundId) : Promise.resolve([])),
    [activeRoundId, isMember],
  );
  // The round's songs, anonymous, so members have something to listen to in
  // Listening and Voting even with no playlist (only Spotify leagues get one,
  // and only best-effort). It is the vote page's own list (GET
  // /rounds/:id/submissions: everyone's songs but the caller's, in anonymous
  // order), read only where the API serves it: members, while the round is
  // previewing or voting. Standard leagues only — a head-to-head round's songs
  // are its matchups, which stay closed until voting. The status is a dep
  // because the owner's "Close submissions" only reload()s the same round;
  // the result names its round so a list never outlives the round it is for.
  const activeStatus = detail?.currentRound?.status;
  const songsRoundId =
    detail && isMember && !detail.finished && leagueFormat(detail.league) === "standard" &&
    (activeStatus === "previewing" || activeStatus === "voting")
      ? activeRoundId
      : undefined;
  const { data: roundSongs } = useAsync<{ roundId: string; songs: VotableSubmission[] } | null>(
    () =>
      songsRoundId
        ? data.getVotableSubmissions(songsRoundId).then((songs) => ({ roundId: songsRoundId, songs }))
        : Promise.resolve(null),
    [songsRoundId, activeStatus],
  );

  if (loading) {
    return <div className="round-overview"><p className="page-loading">Loading league…</p></div>;
  }

  if (!detail) {
    return (
      <div className="round-overview">
        <h2>League not found</h2>
        <Link to="/" className="link-muted">← Back to dashboard</Link>
      </div>
    );
  }

  const { league, rounds, currentRound, totalRounds, standings, submissionProgress, votingProgress, activity, finished } = detail;
  const providerName = getProvider(league.musicProvider).info.name;
  const isOwner = league.ownerId === user?.id;
  // A capped (public) league is full once every slot is taken; uncapped never is.
  const isFull = Boolean(league.maxMembers && league.memberIds.length >= league.maxMembers);
  const format = leagueFormat(league);
  const headToHead = format === "headToHead";
  // Head-to-head: until round 1 opens, the round count is only provisional
  // (the schedule is drawn then), and from then on the season is locked to
  // the players already in it.
  const scheduleSet = !headToHead || h2hScheduleSet(rounds);
  const seasonLocked = headToHead && scheduleSet;
  // A finished league's one live rematch (BUG-13). The detail carries it only
  // while that league exists and the viewer plays in it (checked with a
  // strongly consistent read), so it's safe to link; without it the owner
  // gets "Run it back" (again, if the rematch was deleted).
  const rematchId = league.rematchLeagueId;

  async function handleLeave() {
    // A locked head-to-head season can't be rejoined (HTH-14): say leaving is
    // permanent and, mid-season, what it does to the schedule — as the
    // owner's kick confirmation does (LeagueSettingsPage). Anywhere else
    // (standard leagues, the pre-season lobby) the player can come back.
    const prompt = seasonLocked
      ? `Leave ${league.name}? This head-to-head season is locked, so you won't be able to rejoin it.${
          finished ? "" : " Your remaining matchups become walkovers for your opponents."
        }`
      : `Leave ${league.name}? You can rejoin later with the invite code.`;
    if (!window.confirm(prompt)) return;
    try {
      await data.leaveLeague(league.id);
      navigate("/");
    } catch (err) {
      window.alert(err instanceof Error ? err.message : "Couldn't leave the league.");
    }
  }
  const deadline = currentRound?.status === "voting"
    ? currentRound?.voteDeadline
    : currentRound?.status === "previewing"
      ? currentRound?.previewDeadline
      : currentRound?.submissionDeadline;
  const countdown = formatCountdown(deadline);
  const allowance = league.settings.submissionsPerPlayer || 1;
  const myPicks = mySubmissions ?? [];
  // The voting-progress panel already knows who voted — reuse it for the CTA.
  const hasVoted = Boolean(user && votingProgress?.submitted.some((m) => m.id === user.id));
  // Head-to-head voting progress lists only the members with a matchup to
  // pick in; anyone else has nothing to vote on this round.
  const canVote =
    !votingProgress || [...votingProgress.submitted, ...votingProgress.waiting].some((m) => m.id === user?.id);
  const rawAction = currentRound
    ? primaryAction(league.id, currentRound, myPicks.length, allowance, hasVoted, headToHead, canVote)
    : undefined;
  // Spectators only get the read-only action (viewing revealed results).
  const action =
    isMember || currentRound?.status === "revealed" || currentRound?.status === "complete"
      ? rawAction
      : undefined;
  // Show the player's own picks while a round is live (submitting → voting).
  const showMyPicks =
    myPicks.length > 0 &&
    (currentRound?.status === "submitting" ||
      currentRound?.status === "previewing" ||
      currentRound?.status === "voting");
  // The anonymous song list (fetched above) — only ever the round on screen's.
  const songs = songsRoundId && roundSongs?.roundId === songsRoundId ? roundSongs.songs : [];

  // The wrap-up hero's headline: the top of the final board (a head-to-head
  // champion's record too — the board already ranks by it, wins first). A
  // head-to-head season in which nobody won a matchup (all no contests or
  // draws) has no champion to name, just a wrap.
  const champion = standings[0];
  const wrapUpHeadline = !champion || (headToHead && champion.wins === 0)
    ? "That's a wrap!"
    : headToHead
      ? `${champion.user.displayName} takes the league with a ${formatRecord(champion, leagueHasDraws(standings))} record!`
      : `${champion.user.displayName} takes the league!`;

  // Build the stepper: one node per round index up to totalRounds. Finished
  // rounds link to their results so past reveals stay reachable.
  const steps = Array.from({ length: totalRounds }, (_, i) => {
    const idx = i + 1;
    const round = rounds.find((r) => r.index === idx);
    const status: RoundStatus | "upcoming" = round?.status ?? "upcoming";
    const isCurrent = currentRound?.index === idx;
    const resultsTo =
      round && (status === "revealed" || status === "complete")
        ? `/leagues/${league.id}/reveal?round=${round.id}`
        : undefined;
    return { idx, status, isCurrent, resultsTo };
  });

  return (
    <div className="round-overview">
      <div className="ro-grid">
        {/* main column */}
        <div className="ro-main">
          <header className="ro-head">
            <div>
              <Link to="/" className="link-muted ro-back">← Leagues</Link>
              <h1>{league.name}</h1>
            </div>
            <div className="ro-head-actions">
              {isOwner ? (
                <Link to={`/leagues/${league.id}/settings`} className="ro-settings-link">⚙ Settings</Link>
              ) : isMember ? (
                <button className="ro-leave-link" onClick={handleLeave}>Leave league</button>
              ) : (
                <span className="spectator-badge">👀 Spectating</span>
              )}
              <span className="provider-badge">via {providerName}</span>
            </div>
          </header>

          {isOwner && !finished && (
            <OwnerRoundControl league={league} currentRound={currentRound} onChange={reload} />
          )}
          {isMember && !finished && <ShameSpareToggle leagueId={league.id} />}

          {/* Invite others. When a capped league is full it hides for members,
              but the owner keeps it — the cap only limits public claiming;
              invite-code joins still work. A locked head-to-head season takes
              nobody at all (HTH-14), so its members get a note saying so
              instead of a code that can't let anyone in. */}
          {league.inviteCode && !finished && seasonLocked ? (
            <p className="season-lock-note">
              🔒 <strong>Season locked.</strong> The schedule was set when round 1 opened, so this
              league can't take new players — and anyone who leaves can't rejoin.
            </p>
          ) : league.inviteCode && !finished && (isOwner || !isFull) && (
            <InvitePanel
              code={league.inviteCode}
              note={
                isOwner && isFull
                  ? "Your league is at its player cap, so it's hidden from public discovery — but this code still lets invited friends join."
                  : undefined
              }
            />
          )}

          {/* round stepper — finished rounds click through to their results.
              A head-to-head league has no round count to show until round 1
              opens and the schedule is drawn. */}
          {!scheduleSet ? (
            <p className="stepper-note">📅 The schedule is set when round 1 opens — everyone plays everyone once.</p>
          ) : (
            <div className="stepper">
              {steps.map((s) => {
                const content = (
                  <>
                    <span className="step-dot">
                      {s.status === "complete" || s.status === "revealed" ? "✓" : s.idx}
                    </span>
                    <span className="step-label">R{s.idx}</span>
                  </>
                );
                const cls = `step step-${s.status}${s.isCurrent ? " current" : ""}`;
                return s.resultsTo ? (
                  <Link key={s.idx} to={s.resultsTo} className={`${cls} step-clickable`} title={`Round ${s.idx} results`}>
                    {content}
                  </Link>
                ) : (
                  <div key={s.idx} className={cls}>{content}</div>
                );
              })}
            </div>
          )}

          {/* active round hero — or the wrap-up card once the league finishes */}
          {finished ? (
            <section className="hero-round finished">
              <div className="hero-round-top">
                <span className="round-tag">League complete</span>
                <span className="pill pill-complete">Finished</span>
              </div>
              <h2 className="hero-theme">
                🏆 {wrapUpHeadline}
              </h2>
              <p className="hero-desc">
                {totalRounds === 1 ? "The league's only round has" : `All ${totalRounds} rounds have`} been played and the final standings are locked in.
                {rematchId
                  ? " A rematch is underway — same settings, fresh standings."
                  : isOwner
                    ? " Fancy another run with the same crew?"
                    : ""}
              </p>
              <div className="hero-footer">
                <Link to={`/leagues/${league.id}/reveal`} className="btn hero-cta">View final results</Link>
                <Link to={`/leagues/${league.id}/recap`} className="btn hero-cta">See the season recap →</Link>
                {rematchId ? (
                  <Link to={`/leagues/${rematchId}`} className="btn btn-primary hero-cta">Go to the rematch →</Link>
                ) : (
                  isOwner && <RematchButton leagueId={league.id} />
                )}
              </div>
            </section>
          ) : currentRound ? (
            <section className="hero-round">
              <div className="hero-round-top">
                <span className="round-tag">Round {currentRound.index} · Active</span>
                <span className={`pill pill-${currentRound.status}`}>
                  {STATUS_LABEL[currentRound.status]}
                </span>
              </div>
              <h2 className="hero-theme">{currentRound.theme}</h2>
              {currentRound.description && <p className="hero-desc">{currentRound.description}</p>}

              {currentRound.status === "previewing" && (
                <p className="hero-desc">🎧 Submissions are in — give the songs a listen. Voting opens shortly.</p>
              )}

              {currentRound.status === "draft" && league.ownerId !== user?.id && (
                <p className="hero-desc">⏳ Waiting on the league owner to start this round.</p>
              )}

              {showMyPicks && (
                <div className="my-pick">
                  <span className="my-pick-label">
                    Your pick{myPicks.length > 1 ? "s" : ""}
                    {currentRound.status === "submitting" ? " — waiting for the other players" : ""}
                  </span>
                  {myPicks.map((pick) => (
                    <div key={pick.id} className="my-pick-card">
                      <TrackArt track={pick.track} size={48} />
                      <div className="my-pick-info">
                        <strong>{pick.track.title}</strong>
                        <span>{pick.track.artists.join(", ")}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Who's done vs. pending — names only; picks and votes stay secret. */}
              {currentRound.status === "submitting" && submissionProgress && (
                <ParticipationPanel icon="🎵" noun="songs" doneLabel="Submitted" progress={submissionProgress} />
              )}
              {currentRound.status === "voting" && votingProgress && (
                <ParticipationPanel icon="🗳️" noun="ballots" doneLabel="Voted" progress={votingProgress} />
              )}

              {/* Something to listen to: the round's songs, never who sent them. */}
              {songs.length > 0 && <RoundSongList key={songsRoundId} songs={songs} />}

              <div className="hero-footer">
                {countdown && (
                  <span className="countdown">
                    <span className="clock" aria-hidden /> {countdown} left
                  </span>
                )}
                {currentRound.playlistUrl &&
                  (currentRound.status === "previewing" || currentRound.status === "voting") && (
                    <a
                      className="btn hero-cta"
                      href={currentRound.playlistUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      🎧 Open playlist
                    </a>
                  )}
                {action && (
                  <Link to={action.to} className="btn btn-primary hero-cta">
                    {action.label} →
                  </Link>
                )}
              </div>
            </section>
          ) : (
            <section className="hero-round empty">
              <h2 className="hero-theme">No active round yet</h2>
              <p className="hero-desc">The league owner hasn't started the next round.</p>
            </section>
          )}

          {/* activity */}
          <section className="activity">
            <h3>Recent Activity</h3>
            <ul>
              {activity.map((a) => (
                <li key={a.id}>
                  <Avatar name={a.user.displayName} size={32} />
                  <span className="activity-text">
                    <strong>{a.user.displayName}</strong> {a.text}
                  </span>
                  <span className="activity-time">{a.timeAgo}</span>
                </li>
              ))}
              {activity.length === 0 && <li className="muted">No activity yet.</li>}
            </ul>
          </section>
        </div>

        {/* standings sidebar */}
        <aside className="standings">
          <div className="standings-head">
            <h3>Overall Leaderboard</h3>
            <Link to={`/leagues/${league.id}/reveal`} className="link-muted">Full</Link>
          </div>
          <StandingsTable standings={standings} format={format} avatarSize={34} showNotes />
        </aside>
      </div>
    </div>
  );
}

// Owner-only, shown once the league finishes and has no live rematch yet:
// creates a fresh league with the same players + settings (standings reset)
// and jumps straight to it. Clicked again from a stale page or a second tab,
// the API answers with the rematch that already exists (BUG-13), so it lands
// there instead of creating another.
function RematchButton({ leagueId }: { leagueId: string }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleRematch() {
    setBusy(true);
    setError(null);
    try {
      const next = await data.rematchLeague(leagueId);
      navigate(`/leagues/${next.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't start the new league.");
      setBusy(false);
    }
  }

  return (
    <>
      <button className="btn btn-primary hero-cta" disabled={busy} onClick={handleRematch}>
        {busy ? "Setting up…" : "Run it back — new league, same players →"}
      </button>
      {error && <span className="owner-error">{error}</span>}
    </>
  );
}

// Invite strip — shows the league's shareable code and a ready-to-send join
// link, each with a copy button. Any member can invite a friend. (Never shown
// for a locked head-to-head season: its code lets nobody in — HTH-14.)
function InvitePanel({ code, note }: { code: string; note?: string }) {
  const joinUrl = `${window.location.origin}/leagues/join?code=${encodeURIComponent(code)}`;
  const [copied, setCopied] = useState<"code" | "link" | null>(null);

  const copy = async (what: "code" | "link", text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
      setTimeout(() => setCopied((c) => (c === what ? null : c)), 1800);
    } catch {
      // Clipboard blocked (e.g. insecure context) — leave the value on screen to copy by hand.
    }
  };

  return (
    <div className="invite-panel">
      <div className="invite-info">
        <span className="invite-label">Invite code</span>
        <code className="invite-code">{code}</code>
      </div>
      <div className="invite-actions">
        <button className="btn invite-btn" onClick={() => copy("code", code)}>
          {copied === "code" ? "Copied ✓" : "Copy code"}
        </button>
        <button className="btn invite-btn" onClick={() => copy("link", joinUrl)}>
          {copied === "link" ? "Copied ✓" : "Copy invite link"}
        </button>
      </div>
      {note && <p className="invite-note">{note}</p>}
    </div>
  );
}

// Owner-only panel that drives the round lifecycle: create the next round, then
// advance draft -> submitting -> voting. (Reveal lives on the Results page.)
function OwnerRoundControl({
  league,
  currentRound,
  onChange,
}: {
  league: League;
  currentRound?: Round;
  onChange: () => void;
}) {
  const [theme, setTheme] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  };

  const status = currentRound?.status;
  const needsNewRound = !currentRound || status === "revealed" || status === "complete";
  // Timed leagues auto-advance the phases; the owner only creates + opens rounds.
  const timed = league.progression === "timed";
  // Head-to-head: opening round 1 draws the schedule and locks the season.
  const locksSeason = leagueFormat(league) === "headToHead" && currentRound?.index === 1 && status === "draft";

  return (
    <div className="owner-control">
      <span className="owner-tag">Owner controls</span>
      {needsNewRound ? (
        <div className="owner-create owner-create-stacked">
          <input
            className="owner-input"
            placeholder="Theme for the next round…"
            value={theme}
            onChange={(e) => setTheme(e.target.value)}
          />
          <input
            className="owner-input"
            placeholder="Subtitle (optional) — shown under the theme, e.g. rules or inspiration"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
          <button
            className="btn btn-primary"
            disabled={busy || theme.trim().length < 2}
            onClick={() =>
              run(async () => {
                await data.createRound(league.id, { theme, description: description.trim() || undefined });
                setTheme("");
                setDescription("");
              })
            }
          >
            {busy ? "Creating…" : "Create round"}
          </button>
        </div>
      ) : status === "draft" ? (
        <button
          className="btn btn-primary"
          disabled={busy}
          onClick={() => run(() => data.advanceRound(league.id, currentRound!.id, "submitting"))}
        >
          {busy ? "Opening…" : "Open for submissions →"}
        </button>
      ) : status === "submitting" ? (
        <button
          className="btn btn-primary"
          disabled={busy}
          onClick={() => run(() => data.advanceRound(league.id, currentRound!.id, "previewing"))}
        >
          {busy ? "Closing…" : "Close submissions & reveal songs →"}
        </button>
      ) : status === "previewing" ? (
        <button
          className="btn btn-primary"
          disabled={busy}
          onClick={() => run(() => data.advanceRound(league.id, currentRound!.id, "voting"))}
        >
          {busy ? "Opening…" : "Open voting →"}
        </button>
      ) : status === "voting" ? (
        <button
          className="btn btn-primary"
          disabled={busy}
          onClick={() => run(() => data.revealRound(currentRound!.id))}
        >
          {busy ? "Revealing…" : "Close voting & reveal results →"}
        </button>
      ) : (
        <span className="owner-hint">This round is complete.</span>
      )}
      {/* In timed leagues the owner may still advance manually; the timer (or
          everyone finishing) also advances it on its own. */}
      {timed && !needsNewRound && status !== "draft" && (
        <span className="owner-hint">⏱ Auto-advances when the timer ends or everyone's done — or move it on now.</span>
      )}
      {(status === "submitting" || status === "voting") && currentRound && (
        <>
          <ReminderButton leagueId={league.id} roundId={currentRound.id} />
          <ShameNowButton leagueId={league.id} roundId={currentRound.id} />
        </>
      )}
      {currentRound && (status === "draft" || status === "submitting") && (
        <BannedSongsPanel key={currentRound.id} league={league} round={currentRound} />
      )}
      {locksSeason && (
        <span className="owner-hint">🔒 Opening round 1 draws the schedule and closes the league to new players.</span>
      )}
      {error && <span className="owner-error">{error}</span>}
    </div>
  );
}

/** The owner's "⏰ Send reminder": the League Bot posts how many still owe a
 *  song or vote, naming nobody. The server refuses (with a readable reason)
 *  when the bot isn't connected, everyone's in, or it went out in the last hour. */
function ReminderButton({ leagueId, roundId }: { leagueId: string; roundId: string }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const remind = async () => {
    setBusy(true);
    setNote(null);
    try {
      const { outstanding } = await data.sendReminder(leagueId, roundId);
      setNote({ ok: true, text: `⏰ Reminder posted. ${outstanding} still to go.` });
    } catch (err) {
      setNote({ ok: false, text: err instanceof Error ? err.message : "Couldn't reach the League Bot." });
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="shame-now">
      <button type="button" className="btn" disabled={busy} onClick={remind}>
        {busy ? "Sending…" : "⏰ Send reminder"}
      </button>
      {note && <span className={note.ok ? "owner-hint" : "owner-error"} role="status">{note.text}</span>}
    </span>
  );
}

/** The owner's "📣 Shame now" (SLK-04): the Shame Post names whoever still
 *  owes songs or votes, right now. The server refuses (with a readable reason)
 *  when Slack isn't connected, nobody is late, or it already went off lately. */
function ShameNowButton({ leagueId, roundId }: { leagueId: string; roundId: string }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const shame = async () => {
    setBusy(true);
    setNote(null);
    try {
      const { named, anonymous } = await data.shameNow(leagueId, roundId);
      const count = named.length + anonymous;
      setNote({ ok: true, text: `📣 Posted. ${count} straggler${count === 1 ? "" : "s"} shamed.` });
    } catch (err) {
      setNote({ ok: false, text: err instanceof Error ? err.message : "Couldn't reach the Shame Post." });
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="shame-now">
      <button type="button" className="btn" disabled={busy} onClick={shame}>
        {busy ? "Shaming…" : "📣 Shame now"}
      </button>
      {note && <span className={note.ok ? "owner-hint" : "owner-error"} role="status">{note.text}</span>}
    </span>
  );
}

/** A member's "Spare me" (SLK-04): shown only when the league's Shame Post is
 *  connected. Spared members are still counted, never named. */
function ShameSpareToggle({ leagueId }: { leagueId: string }) {
  const [status, setStatus] = useState<MyShameStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    data.getMyShameStatus(leagueId).then(
      (s) => live && setStatus(s),
      () => live && setStatus(null),
    );
    return () => {
      live = false;
    };
  }, [leagueId]);
  if (!status?.connected) return null;
  return (
    <label className="shame-spare">
      <input
        type="checkbox"
        checked={status.spared}
        disabled={busy}
        onChange={async (e) => {
          const spared = e.target.checked;
          setBusy(true);
          setError(null);
          try {
            setStatus(await data.setShameSpared(leagueId, spared));
          } catch (err) {
            setError(err instanceof Error ? err.message : "Couldn't save that.");
          } finally {
            setBusy(false);
          }
        }}
      />
      <span>
        🫵 <strong>Spare me</strong> from the Shame Post. You'll be counted but not named.
      </span>
      {error && <span className="owner-error">{error}</span>}
    </label>
  );
}

// How many songs the list shows until "Show all", at every width (four rows in
// one column, two in the two-up grid), so a big ballot doesn't push the hero's
// "Vote now" far down the page. A list just one song longer shows in full (the
// button would only hide a single row).
const SONGS_SHOWN = 4;

/** The round's songs while players listen and vote (Listening, Voting):
 *  art, title, artists and a "▶ Listen" link when the track has one that
 *  passes `listenUrl` (https, a known music service). Anonymous — nothing says
 *  who submitted what; the list arrives in the API's anonymous order. A long
 *  list starts collapsed; its toggle stays put (and keeps focus) both ways. */
function RoundSongList({ songs }: { songs: VotableSubmission[] }) {
  const [showAll, setShowAll] = useState(false);
  const listId = useId();
  const collapsible = songs.length > SONGS_SHOWN + 1;
  const shown = collapsible && !showAll ? songs.slice(0, SONGS_SHOWN) : songs;
  return (
    <div className="round-songs">
      <span className="my-pick-label">
        On the ballot · {songs.length} song{songs.length === 1 ? "" : "s"}
      </span>
      <ul id={listId} className="round-songs-list">
        {shown.map((song) => {
          const listen = listenUrl(song.track);
          const artists = song.track.artists.join(", ");
          return (
            <li key={song.id} className="my-pick-card round-song">
              <TrackArt track={song.track} size={40} />
              {/* titles truncate on narrow cards; the tooltip has the full text */}
              <div className="my-pick-info">
                <strong title={song.track.title}>{song.track.title}</strong>
                <span title={artists}>{artists}</span>
              </div>
              {listen && (
                <a
                  className="round-song-listen"
                  href={listen}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Listen to ${song.track.title}${artists ? ` by ${artists}` : ""}`}
                >
                  <span aria-hidden>▶</span> Listen
                </a>
              )}
            </li>
          );
        })}
      </ul>
      {collapsible && (
        <button
          type="button"
          className="round-songs-all"
          aria-expanded={showAll}
          aria-controls={listId}
          onClick={() => setShowAll((all) => !all)}
        >
          {showAll ? "Show fewer" : `Show all ${songs.length} songs`}
        </button>
      )}
    </div>
  );
}

/** "X of N in" panel showing who's finished the live phase vs. who's pending.
 *  Names only — never shows what anyone submitted or how they voted. */
function ParticipationPanel({
  icon,
  noun,
  doneLabel,
  progress,
}: {
  icon: string;
  noun: string;
  doneLabel: string;
  progress: RoundParticipation;
}) {
  return (
    <div className="sub-progress">
      <span className="sub-progress-count">
        {icon} {progress.doneCount} of {progress.totalCount} {noun} in
      </span>
      {progress.submitted.length > 0 && (
        <div className="sub-progress-row">
          <span className="sub-progress-label">{doneLabel}</span>
          <span className="sub-progress-names">
            {progress.submitted.map((m) => (
              <span key={m.id} className="sub-chip sub-chip-in">
                <Avatar name={m.displayName} size={18} />
                {m.displayName}
              </span>
            ))}
          </span>
        </div>
      )}
      {progress.waiting.length > 0 && (
        <div className="sub-progress-row">
          <span className="sub-progress-label">Waiting on</span>
          <span className="sub-progress-names">
            {progress.waiting.map((m) => (
              <span key={m.id} className="sub-chip">
                <Avatar name={m.displayName} size={18} />
                {m.displayName}
              </span>
            ))}
          </span>
        </div>
      )}
    </div>
  );
}
