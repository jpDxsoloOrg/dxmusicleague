# Slack bots

A league can post to Slack through two separate Slack apps, so the announcements
and the jokes come from different "people":

| App | Manifest | Posts |
|---|---|---|
| 🎵 **Music League Bot** | [`league-bot.manifest.yml`](league-bot.manifest.yml) | Round updates: submissions open, listening, voting open, results, season over |
| 🫵 **The Shame Post** | [`shame-post.manifest.yml`](shame-post.manifest.yml) | Silly warnings as deadlines get close, naming who hasn't submitted or voted |

Both use Slack **Incoming Webhooks**: no OAuth and no tokens. Each app gets one
webhook URL per channel, and the league owner pastes it into the app.

## Set up a bot (repeat for each)

1. Go to <https://api.slack.com/apps> → **Create New App** → **From a manifest**.
2. Pick your workspace and paste the manifest (YAML) from this folder, then click **Create**.
3. *(Optional)* Under **Basic Information → Display Information**, upload an icon.
   Manifests can't set one.
4. Open **Incoming Webhooks**. It's already on, because the manifest asks for it.
   Click **Add New Webhook to Workspace**, pick the channel, and click **Allow**.
5. Copy the webhook URL. It looks like `https://hooks.slack.com/services/T…/B…/…`.
6. In the app, open your league → **Settings → Slack**, paste the URL into that bot's
   field, click **Connect**, then **Send test message**.

Both bots can post to the same channel or to different ones.

## Keep the URL secret

Anyone who has a webhook URL can post to that channel. The app stores it server-side
only and never shows it again, not even to the owner; you'll see a hint like
`…/T0ABC/…wxyz`. If a URL leaks, delete that webhook in Slack (**Incoming Webhooks** →
remove it), create a new one, and use **Replace URL** in the league settings.

## Local development

`npm run dev` in `backend/` (the in-memory server) and mock mode in the frontend
never send anything to Slack. They print the message to the console instead.
