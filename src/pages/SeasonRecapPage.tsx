import { Link, useParams } from "react-router-dom";
import { data } from "../data";
import { useAsync } from "../lib/useAsync";
import "./SeasonRecapPage.css";

export function SeasonRecapPage() {
  const { leagueId = "" } = useParams();
  const { data: detail, loading } = useAsync(() => data.getLeagueDetail(leagueId), [leagueId]);

  if (loading) {
    return <div className="recap-page"><p className="page-loading">Loading…</p></div>;
  }

  if (!detail) {
    return (
      <div className="recap-page">
        <h2>League not found</h2>
        <Link to="/" className="link-muted">← Back to dashboard</Link>
      </div>
    );
  }

  const backLink = (
    <Link to={`/leagues/${detail.league.id}`} className="link-muted">← Back to {detail.league.name}</Link>
  );

  if (!detail.finished) {
    return (
      <div className="recap-page">
        <section className="recap-locked">
          <span className="recap-locked-icon" aria-hidden="true">🔒</span>
          <h2>The recap unlocks when the season ends</h2>
          <p>Once every round has been played, the awards, songs and comments will show up here.</p>
          {backLink}
        </section>
      </div>
    );
  }

  return (
    <div className="recap-page">
      {backLink}
      <h1 className="recap-title">Season recap · {detail.league.name}</h1>
      <section className="recap-placeholder">
        <p>The awards, who-submitted-what, comments and final standings are coming soon.</p>
      </section>
    </div>
  );
}
