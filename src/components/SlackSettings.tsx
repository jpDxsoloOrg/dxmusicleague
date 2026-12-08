import { useEffect, useState } from "react";
import { data } from "../data";
import type { LeagueBotEvents, SlackBot, SlackStatus } from "../../backend/src/domain/slack.ts";
import { LEAGUE_BOT_EVENTS, SLACK_BOTS, SLACK_BOT_NAMES } from "../../backend/src/domain/slack.ts";
import { SHAME_OFFSET_CHOICES } from "../../backend/src/domain/shame.ts";
import type { NudgePace } from "../../backend/src/domain/nudges.ts";
import { NUDGE_GAP_HOURS, NUDGE_PACES, isNudgePace } from "../../backend/src/domain/nudges.ts";
import "./SlackSettings.css";

// League settings → Slack (SLK-02). The owner connects each of the league's
// two Slack bots by pasting the bot's Incoming Webhook URL, can send a test
// message, and can disconnect it. The URL is write-only: the server never
// sends it back, so a connected bot shows only a short hint ("…/T0ABC/…wxyz").

const EVENT_LABELS: Record<keyof LeagueBotEvents, string> = {
  roundOpen: "Round opens",
  listening: "Listening starts",
  voting: "Voting opens",
  results: "Results are in",
};

const BOT_COPY: Record<SlackBot, { emoji: string; blurb: string }> = {
  leagueBot: {
    emoji: "🎵",
    blurb: "Posts when a round opens, when listening and voting start, and when results are in.",
  },
  shamePost: {
    emoji: "🫵",
    blurb: "Posts silly warnings as deadlines get close, naming whoever hasn't submitted or voted yet.",
  },
};

type BusyKind = "connect" | "test" | "disconnect" | "settings";

export function SlackSettings({ leagueId, timed }: { leagueId: string; timed: boolean }) {
  const [status, setStatus] = useState<SlackStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    data.getSlackStatus(leagueId).then(
      (s) => live && setStatus(s),
      (err: unknown) => live && setLoadError(err instanceof Error ? err.message : "Couldn't load the Slack settings."),
    );
    return () => {
      live = false;
    };
  }, [leagueId]);

  return (
    <section className="settings-card">
      <h3 className="settings-card-title">Slack</h3>
      <p className="field-hint">
        Connect your league's Slack channel. Each bot is its own Slack app with its own webhook URL.
        See <a href="/help#slack" className="link-muted">Help → Slack</a> for how to set one up.
      </p>
      {loadError && <span className="field-error">{loadError}</span>}
      {!status && !loadError && <p className="field-hint">Loading…</p>}
      {status &&
        SLACK_BOTS.map((bot) => (
          <SlackBotRow key={bot} leagueId={leagueId} bot={bot} status={status} onStatus={setStatus} />
        ))}
      {status && !timed && (status.leagueBot.connected || status.shamePost.connected) && (
        <NudgeSettings leagueId={leagueId} status={status} onStatus={setStatus} />
      )}
    </section>
  );
}

const PACE_LABELS: Record<NudgePace, string> = {
  off: "Off",
  relaxed: `Relaxed (every ${NUDGE_GAP_HOURS.relaxed} hours)`,
  normal: `Normal (every ${NUDGE_GAP_HOURS.normal} hours)`,
  brisk: `Brisk (every ${NUDGE_GAP_HOURS.brisk} hours)`,
};

function timeZones(current: string): string[] {
  const all = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  return all.includes(current) ? all : [current, ...all];
}

/** Automatic nudges, for leagues without a timer: a reminder, then escalating
 *  Shame Post warnings, never during the league's night. */
function NudgeSettings({
  leagueId,
  status,
  onStatus,
}: {
  leagueId: string;
  status: SlackStatus;
  onStatus: (s: SlackStatus) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { pace, timeZone } = status.nudgeSettings;
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  async function save(patch: { pace?: NudgePace; timeZone?: string }) {
    setBusy(true);
    setError(null);
    try {
      onStatus(await data.updateSlackSettings(leagueId, { nudges: patch }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset className="slack-bot slack-nudges">
      <legend className="setting-label slack-events-legend">⏰ Automatic nudges</legend>
      <p className="field-hint">
        Your league has no timer, so the bots keep things moving: a friendly reminder after the first wait, then
        up to three Shame Post warnings, each one cheekier. At most 4 per phase, only between 9am and 9pm, and
        nothing once everyone's in. When everyone is in, the League Bot tells the channel it's over to you.
      </p>
      <div className="slack-nudge-fields">
        <label className="slack-nudge-field">
          <span>How often</span>
          <select
            value={pace}
            disabled={busy}
            onChange={(e) => isNudgePace(e.target.value) && void save({ pace: e.target.value })}
          >
            {NUDGE_PACES.map((p) => (
              <option key={p} value={p}>
                {PACE_LABELS[p]}
              </option>
            ))}
          </select>
        </label>
        <label className="slack-nudge-field">
          <span>League timezone</span>
          <select value={timeZone} disabled={busy || pace === "off"} onChange={(e) => void save({ timeZone: e.target.value })}>
            {timeZones(timeZone).map((tz) => (
              <option key={tz} value={tz}>
                {tz.replace(/_/g, " ")}
              </option>
            ))}
          </select>
        </label>
      </div>
      {pace !== "off" && browserZone && browserZone !== timeZone && (
        <button type="button" className="btn slack-nudge-zone" disabled={busy} onClick={() => void save({ timeZone: browserZone })}>
          Use my timezone ({browserZone.replace(/_/g, " ")})
        </button>
      )}
      {error && <span className="field-error slack-msg">{error}</span>}
    </fieldset>
  );
}

function SlackBotRow({
  leagueId,
  bot,
  status,
  onStatus,
}: {
  leagueId: string;
  bot: SlackBot;
  status: SlackStatus;
  onStatus: (s: SlackStatus) => void;
}) {
  const mine = status[bot];
  const [url, setUrl] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<null | BusyKind>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const showForm = !mine.connected || editing;
  const inputId = `slack-url-${bot}`;

  async function run(kind: BusyKind, action: () => Promise<string | null>) {
    setBusy(kind);
    setError(null);
    setNote(null);
    try {
      setNote(await action());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setBusy(null);
    }
  }

  const connect = () =>
    run("connect", async () => {
      onStatus(await data.connectSlackBot(leagueId, bot, url));
      setUrl("");
      setEditing(false);
      return "Connected ✓ Send a test message to check it reaches your channel.";
    });
  const test = () =>
    run("test", async () => {
      await data.testSlackBot(leagueId, bot);
      return "Test message sent ✓ Check your Slack channel.";
    });
  const disconnect = () => {
    if (!window.confirm(`Disconnect ${SLACK_BOT_NAMES[bot]}? It will stop posting to Slack.`)) return;
    void run("disconnect", async () => {
      onStatus(await data.disconnectSlackBot(leagueId, bot));
      setEditing(false);
      return null;
    });
  };

  return (
    <div className="slack-bot">
      <div className="setting-row slack-bot-head">
        <div className="setting-text">
          <span className="setting-label">
            <span aria-hidden>{BOT_COPY[bot].emoji}</span> {SLACK_BOT_NAMES[bot]}
          </span>
          <span className="field-hint">{BOT_COPY[bot].blurb}</span>
        </div>
        <span className={`slack-pill ${mine.connected ? "slack-pill-on" : ""}`}>
          {mine.connected ? "Connected" : "Not connected"}
        </span>
      </div>

      {mine.connected && !editing && (
        <div className="slack-connected">
          <code className="slack-hint" title="The webhook URL itself is never shown">
            {mine.hint}
          </code>
          <div className="slack-actions">
            <button type="button" className="btn" disabled={busy !== null} onClick={test}>
              {busy === "test" ? "Sending…" : "Send test message"}
            </button>
            <button type="button" className="btn" disabled={busy !== null} onClick={() => setEditing(true)}>
              Replace URL
            </button>
            <button type="button" className="btn btn-danger" disabled={busy !== null} onClick={disconnect}>
              {busy === "disconnect" ? "Disconnecting…" : "Disconnect"}
            </button>
          </div>
        </div>
      )}

      {bot === "leagueBot" && mine.connected && !editing && (
        <fieldset className="slack-events">
          <legend className="setting-label slack-events-legend">Announce when…</legend>
          {LEAGUE_BOT_EVENTS.map((ev) => (
            <label key={ev} className="slack-event">
              <input
                type="checkbox"
                checked={status.leagueBotEvents[ev]}
                disabled={busy !== null}
                onChange={(e) => {
                  const on = e.target.checked;
                  void run("settings", async () => {
                    onStatus(await data.updateSlackSettings(leagueId, { leagueBotEvents: { [ev]: on } }));
                    return null;
                  });
                }}
              />
              {EVENT_LABELS[ev]}
            </label>
          ))}
        </fieldset>
      )}

      {bot === "shamePost" && mine.connected && !editing && (
        <fieldset className="slack-events">
          <legend className="setting-label slack-events-legend">Deadline warnings</legend>
          <label className="slack-event">
            <input
              type="checkbox"
              checked={status.shamePostSettings.enabled}
              disabled={busy !== null}
              onChange={(e) => {
                const on = e.target.checked;
                void run("settings", async () => {
                  onStatus(await data.updateSlackSettings(leagueId, { shamePost: { enabled: on } }));
                  return null;
                });
              }}
            />
            Warn automatically before each deadline
          </label>
          {status.shamePostSettings.enabled && (
            <div className="slack-offsets" role="group" aria-label="Hours before the deadline">
              {SHAME_OFFSET_CHOICES.map((h) => {
                const offsets = status.shamePostSettings.offsetsHours;
                const checked = offsets.includes(h);
                const locked = (checked && offsets.length === 1) || (!checked && offsets.length >= 5);
                return (
                  <label key={h} className="slack-event slack-offset">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy !== null || locked}
                      onChange={(e) => {
                        const next = e.target.checked ? [...offsets, h] : offsets.filter((o) => o !== h);
                        void run("settings", async () => {
                          onStatus(await data.updateSlackSettings(leagueId, { shamePost: { offsetsHours: next } }));
                          return null;
                        });
                      }}
                    />
                    {h}h before
                  </label>
                );
              })}
            </div>
          )}
          <p className="field-hint">
            Automatic warnings need a league with deadlines. In any league you can also press{" "}
            <strong>📣 Shame now</strong> on the round page. Members can choose “Spare me” on the league page to be
            counted but not named.
          </p>
        </fieldset>
      )}

      {showForm && (
        <form
          className="slack-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (url.trim()) void connect();
          }}
        >
          <label className="visually-hidden" htmlFor={inputId}>
            {SLACK_BOT_NAMES[bot]} webhook URL
          </label>
          <input
            id={inputId}
            className="field-input slack-url-input"
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://hooks.slack.com/services/…"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
          <div className="slack-actions">
            <button type="submit" className="btn btn-primary" disabled={busy !== null || !url.trim()}>
              {busy === "connect" ? "Connecting…" : mine.connected ? "Save new URL" : "Connect"}
            </button>
            {editing && (
              <button type="button" className="btn" onClick={() => { setEditing(false); setUrl(""); setError(null); }}>
                Cancel
              </button>
            )}
          </div>
        </form>
      )}

      {error && <span className="field-error slack-msg">{error}</span>}
      {note && !error && <span className="settings-saved slack-msg">{note}</span>}
    </div>
  );
}
