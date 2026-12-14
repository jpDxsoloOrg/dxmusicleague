// The route table — transport-agnostic. Maps METHOD + path pattern to a
// handler that takes a normalized request and returns a plain value (serialized
// as JSON by whichever adapter is in front: Lambda or the local dev server).
// Adding an endpoint = one entry here; both adapters pick it up for free.

import type { Deps } from "../handlers/leagues.ts";
import * as leagues from "../handlers/leagues.ts";
import * as rounds from "../handlers/rounds.ts";
import * as submissions from "../handlers/submissions.ts";
import * as voting from "../handlers/voting.ts";
import * as matchups from "../handlers/matchups.ts";
import * as providers from "../handlers/providers.ts";
import * as slack from "../handlers/slack.ts";
import * as shame from "../handlers/shame.ts";
import * as remind from "../handlers/remind.ts";
import * as banned from "../handlers/banned.ts";

export interface RouteRequest {
  /** The authenticated caller's user id (Cognito `sub`, or a dev stub locally). */
  caller: string;
  /** Path params, e.g. { leagueId } from `/leagues/:leagueId`. */
  params: Record<string, string>;
  query: Record<string, string>;
  body: unknown;
}

export interface Route {
  method: string;
  /** Pattern with `:name` segments, e.g. `/leagues/:leagueId`. */
  pattern: string;
  handler: (req: RouteRequest) => Promise<unknown>;
}

const asString = (v: unknown): string => (typeof v === "string" ? v : "");
const asOptString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

export function buildRoutes(deps: Deps): Route[] {
  return [
    {
      method: "POST",
      pattern: "/leagues",
      handler: (req) => {
        const body = asRecord(req.body);
        return leagues.createLeague(deps, req.caller, {
          name: asString(body.name),
          musicProvider: body.musicProvider as never,
          visibility: body.visibility as never,
          maxMembers: typeof body.maxMembers === "number" ? body.maxMembers : undefined,
          roundCount: typeof body.roundCount === "number" ? body.roundCount : undefined,
          progression: body.progression as never,
          startAt: asOptString(body.startAt),
          phaseDays: typeof body.phaseDays === "number" ? body.phaseDays : undefined,
          // Passed through raw — the handler 400s on anything but a known format.
          format: body.format as never,
        });
      },
    },
    {
      method: "GET",
      pattern: "/leagues",
      handler: (req) => leagues.listMyLeagues(deps, req.caller),
    },
    {
      method: "POST",
      pattern: "/leagues/join",
      handler: (req) => leagues.joinLeague(deps, req.caller, asString(asRecord(req.body).code)),
    },
    {
      // Leagues in progress the caller can spectate. Literal segments (`browse`,
      // `public`) are registered before the `:leagueId` param route so they win.
      method: "GET",
      pattern: "/leagues/browse",
      handler: (req) => leagues.listBrowseLeagues(deps, req.caller),
    },
    {
      // Discover open public leagues (joinable ones).
      method: "GET",
      pattern: "/leagues/public",
      handler: (req) => leagues.listOpenPublicLeagues(deps, req.caller, Number(req.query.limit) || 12),
    },
    {
      method: "GET",
      pattern: "/leagues/:leagueId",
      handler: (req) => leagues.getLeagueDetail(deps, req.caller, req.params.leagueId!),
    },
    {
      // Non-member preview of a public league (name, first-round theme, members,
      // open slots). Private/missing leagues 404. Distinct GET shape from the
      // member detail above.
      method: "GET",
      pattern: "/leagues/:leagueId/public",
      handler: (req) => leagues.getPublicLeaguePreview(deps, req.caller, req.params.leagueId!),
    },
    {
      // Claim a spot in an open public league = create the caller's membership.
      method: "POST",
      pattern: "/leagues/:leagueId/members",
      handler: (req) => leagues.claimPublicSpot(deps, req.caller, req.params.leagueId!),
    },
    {
      // Leave a league = delete your own membership. ":userId" may be "me".
      method: "DELETE",
      pattern: "/leagues/:leagueId/members/:userId",
      handler: (req) => {
        const target = req.params.userId === "me" ? req.caller : req.params.userId!;
        return leagues.leaveLeague(deps, req.caller, req.params.leagueId!, target);
      },
    },
    {
      // Owner-only: mint a fresh invite code (old code/links stop working).
      method: "POST",
      pattern: "/leagues/:leagueId/invite",
      handler: (req) => leagues.regenerateInvite(deps, req.caller, req.params.leagueId!),
    },
    {
      // Owner-only: after a league finishes, create a fresh league with the
      // same players + settings (standings reset to 0).
      method: "POST",
      pattern: "/leagues/:leagueId/rematch",
      handler: (req) => leagues.rematchLeague(deps, req.caller, req.params.leagueId!),
    },
    {
      // Explicit field list on purpose: `format` is creation-time only and
      // must never be forwarded here (it's immutable once the league exists),
      // and `allowSelfVote` — still sent by older frontends — is dropped:
      // self-voting is never allowed, so the save stores false (BUG-17).
      method: "PATCH",
      pattern: "/leagues/:leagueId/settings",
      handler: (req) => {
        const body = asRecord(req.body);
        return leagues.updateLeagueSettings(deps, req.caller, req.params.leagueId!, {
          votePoolSize: body.votePoolSize,
          maxPointsPerSong: body.maxPointsPerSong,
          submissionsPerPlayer: body.submissionsPerPlayer,
          downvotePoolSize: body.downvotePoolSize,
        });
      },
    },
    // ---- Slack (SLK-02): owner-only. Webhook URLs go in, never come out. ----
    {
      method: "GET",
      pattern: "/leagues/:leagueId/slack",
      handler: (req) => slack.getSlackStatus(deps, req.caller, req.params.leagueId!),
    },
    {
      // League Bot events (SLK-03) and the Shame Post schedule (SLK-04).
      method: "PATCH",
      pattern: "/leagues/:leagueId/slack",
      handler: (req) => slack.updateSlackSettings(deps, req.caller, req.params.leagueId!, asRecord(req.body)),
    },
    {
      // A member's own Shame Post status and "Spare me" (SLK-04).
      method: "GET",
      pattern: "/leagues/:leagueId/shame/me",
      handler: (req) => shame.getMyShameStatus(deps, req.caller, req.params.leagueId!),
    },
    {
      method: "PUT",
      pattern: "/leagues/:leagueId/shame/me",
      handler: (req) => shame.setMyShameOptOut(deps, req.caller, req.params.leagueId!, asRecord(req.body).spared),
    },
    {
      // Owner: "⏰ Send reminder" through the League Bot.
      method: "POST",
      pattern: "/rounds/:roundId/remind",
      handler: (req) => remind.sendReminder(deps, req.caller, req.params.roundId!),
    },
    {
      // Owner: "📣 Shame now" (SLK-04).
      method: "POST",
      pattern: "/rounds/:roundId/shame",
      handler: (req) => shame.shameNow(deps, req.caller, req.params.roundId!),
    },
    {
      method: "PUT",
      pattern: "/leagues/:leagueId/slack/:bot",
      handler: (req) =>
        slack.connectSlackBot(deps, req.caller, req.params.leagueId!, req.params.bot, asRecord(req.body).webhookUrl),
    },
    {
      method: "DELETE",
      pattern: "/leagues/:leagueId/slack/:bot",
      handler: (req) => slack.disconnectSlackBot(deps, req.caller, req.params.leagueId!, req.params.bot),
    },
    {
      method: "POST",
      pattern: "/leagues/:leagueId/slack/:bot/test",
      handler: (req) => slack.testSlackBot(deps, req.caller, req.params.leagueId!, req.params.bot),
    },
    {
      method: "DELETE",
      pattern: "/leagues/:leagueId",
      handler: (req) => leagues.deleteLeague(deps, req.caller, req.params.leagueId!),
    },
    {
      method: "POST",
      pattern: "/leagues/:leagueId/rounds",
      handler: (req) => {
        const body = asRecord(req.body);
        return rounds.createRound(deps, req.caller, req.params.leagueId!, {
          theme: asString(body.theme),
          description: asOptString(body.description),
          submissionDeadline: asOptString(body.submissionDeadline),
          voteDeadline: asOptString(body.voteDeadline),
        });
      },
    },
    {
      method: "PATCH",
      pattern: "/leagues/:leagueId/rounds/:roundId",
      handler: (req) => {
        const body = asRecord(req.body);
        return rounds.updateRound(deps, req.caller, req.params.leagueId!, req.params.roundId!, {
          status: asOptString(body.status) as never,
          theme: asOptString(body.theme),
          description: asOptString(body.description),
          submissionDeadline: asOptString(body.submissionDeadline),
          voteDeadline: asOptString(body.voteDeadline),
        });
      },
    },
    {
      // The owner's banned songs for a round (secret from members).
      method: "GET",
      pattern: "/leagues/:leagueId/rounds/:roundId/banned",
      handler: (req) => banned.getBannedSongs(deps, req.caller, req.params.leagueId!, req.params.roundId!),
    },
    {
      method: "PUT",
      pattern: "/leagues/:leagueId/rounds/:roundId/banned",
      handler: (req) =>
        banned.setBannedSongs(deps, req.caller, req.params.leagueId!, req.params.roundId!, asRecord(req.body).tracks),
    },
    {
      method: "POST",
      pattern: "/rounds/:roundId/submission",
      handler: (req) => {
        const body = asRecord(req.body);
        return submissions.submitSong(deps, req.caller, req.params.roundId!, {
          track: body.track,
          comment: asOptString(body.comment),
        });
      },
    },
    {
      method: "GET",
      pattern: "/rounds/:roundId/submissions",
      handler: (req) => submissions.listVotableSubmissions(deps, req.caller, req.params.roundId!),
    },
    {
      // The caller's own picks for a round — shown while they wait.
      method: "GET",
      pattern: "/rounds/:roundId/my-submissions",
      handler: (req) => submissions.getMySubmissions(deps, req.caller, req.params.roundId!),
    },
    {
      // Legacy singular shape (kept for cached frontends): first pick or null.
      method: "GET",
      pattern: "/rounds/:roundId/submission",
      handler: async (req) =>
        (await submissions.getMySubmissions(deps, req.caller, req.params.roundId!))[0] ?? null,
    },
    {
      // Remove one of the caller's own picks while the round is submitting.
      method: "DELETE",
      pattern: "/rounds/:roundId/submissions/:submissionId",
      handler: (req) =>
        submissions.removeSubmission(deps, req.caller, req.params.roundId!, req.params.submissionId!),
    },
    {
      // Explicit field list: a body field missing here is silently dropped.
      // `picks` = head-to-head winner picks (matchupId -> submissionId),
      // passed through raw — the rules engine validates its shape.
      method: "POST",
      pattern: "/rounds/:roundId/ballot",
      handler: (req) => {
        const body = asRecord(req.body);
        return voting.castBallot(deps, req.caller, req.params.roundId!, {
          allocations: body.allocations as Record<string, number>,
          downvotes: body.downvotes as Record<string, number> | undefined,
          comments: body.comments as Record<string, string> | undefined,
          picks: body.picks as Record<string, string> | undefined,
        });
      },
    },
    {
      method: "POST",
      pattern: "/rounds/:roundId/reveal",
      handler: (req) => voting.revealRound(deps, req.caller, req.params.roundId!),
    },
    {
      // The caller's own cast ballot — pre-fills the vote page for edits.
      method: "GET",
      pattern: "/rounds/:roundId/my-ballot",
      handler: (req) => voting.getMyBallot(deps, req.caller, req.params.roundId!),
    },
    {
      // Head-to-head rounds: the matchups (anonymous songs, the caller's own
      // pair flagged) + the bye's exhibition song. Members from voting on;
      // anyone signed in once revealed, like results.
      method: "GET",
      pattern: "/rounds/:roundId/matchups",
      handler: (req) => matchups.listMatchups(deps, req.caller, req.params.roundId!),
    },
    {
      method: "GET",
      pattern: "/rounds/:roundId/results",
      handler: (req) => voting.getResults(deps, req.caller, req.params.roundId!),
    },
    {
      method: "GET",
      pattern: "/spotify/search",
      handler: (req) =>
        providers.searchSpotify(req.query.q ?? "", req.query.market ?? "", Number(req.query.limit) || 10),
    },
  ];
}

/** Match a method+path against the table, extracting path params. `/leagues/join`
 *  is registered before `/leagues/:leagueId` so the literal wins over the param. */
export function matchRoute(
  routes: Route[],
  method: string,
  path: string,
): { route: Route; params: Record<string, string> } | undefined {
  const segments = path.replace(/\/+$/, "").split("/").filter(Boolean);
  for (const route of routes) {
    if (route.method !== method) continue;
    const patternSegs = route.pattern.split("/").filter(Boolean);
    if (patternSegs.length !== segments.length) continue;

    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < patternSegs.length; i++) {
      const p = patternSegs[i]!;
      const s = segments[i]!;
      if (p.startsWith(":")) params[p.slice(1)] = decodeURIComponent(s);
      else if (p !== s) { matched = false; break; }
    }
    if (matched) return { route, params };
  }
  return undefined;
}
