// Every link a Slack bot posts goes to the league's page on the app's public
// URL (APP_URL), so one place builds it.

/** The league's page, or undefined when APP_URL isn't set (local runs). */
export function leagueUrl(leagueId: string): string | undefined {
  const base = process.env.APP_URL?.replace(/\/+$/, "");
  return base ? `${base}/leagues/${encodeURIComponent(leagueId)}` : undefined;
}
