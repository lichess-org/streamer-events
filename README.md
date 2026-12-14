# youtube-events

Watches YouTube channels (thousands of them) and logs when streams are scheduled, go live and end, and when videos are uploaded. It uses only official endpoints: YouTube's push notifications (WebSub) and the YouTube Data API. No pages are scraped.

## Setup

1. **API key.** In [Google Cloud Console](https://console.cloud.google.com/), enable **YouTube Data API v3** and create an API key. A plain key is enough; you don't need OAuth.
2. **Public callback URL.** YouTube's hub has to reach this process over HTTPS. Run it on a server behind a reverse proxy, or expose it from your machine with a tunnel, for example:
   ```bash
   cloudflared tunnel --url http://localhost:8080
   ```
   Set `publicUrl` to the resulting URL. Any path works (e.g. `https://…/websub`), and the server only answers on that path.
3. **Config.**
   ```bash
   cp config.example.json config.json   # add channels, apiKey, publicUrl
   bun index.ts
   ```
   `YOUTUBE_API_KEY`, `PUBLIC_URL`, `WEBSUB_SECRET` and `PORT` environment variables override the config file.

Channels can be `@handle`, `UC…` channel ids, or channel URLs. Ids are cheapest: they're resolved 50 per API call, while each handle costs a call of its own. Both are resolved only once and then cached in `state.json`.

## How it works

1. **Push notifications.** On startup it subscribes every channel at `pubsubhubbub.appspot.com`. The hub then POSTs to `publicUrl` whenever a channel publishes, updates or deletes a video. This includes scheduling a stream and starting an unscheduled one. Pushes are signed with a secret (generated and saved in `state.json`, unless you set `secret`), and unsigned ones are ignored. Subscriptions are renewed before their lease expires, at randomized times so renewals don't arrive in bursts. Subscriptions that the hub never confirms are retried.
2. **Batched checks.** Every video announced by a push is looked up with `videos.list`, 50 per call. Scheduled streams are rechecked every `upcomingSlowInterval` (30 min). From `upcomingFastWindow` (10 min) before the start, they're rechecked every `upcomingFastInterval` (10s), and this continues for an hour past the scheduled time. Live streams are rechecked every `liveCheckInterval` (2 min) to catch when they end. All checks that are due at the same moment share one API call.
3. **Startup sweep.** On startup it reads each channel's public RSS feed, which lists the latest ~15 videos, to find anything missed while the monitor wasn't running.

So scheduled streams are detected within about `upcomingFastInterval` of going live. Unscheduled streams are detected as soon as the push arrives, typically seconds to a minute after they start.

## Events

| type                 | when                                              |
| -------------------- | ------------------------------------------------- |
| `stream_scheduled`   | a scheduled stream or premiere appears            |
| `stream_rescheduled` | its scheduled start changes                       |
| `stream_live`        | a stream goes live                                |
| `stream_ended`       | a live stream ends                                |
| `stream_canceled`    | a scheduled stream is deleted, made private, or turned into a regular video |
| `video_uploaded`     | a regular video is published                      |

Each event is printed to the console and appended to `events.jsonl`. When `notify` is true, a `stream_live` event also shows a macOS notification. When `webhook` is set, every event is POSTed to that URL. A `stream_live` event includes `actualStart`, which is YouTube's own start time, and `detectionDelay`, the number of seconds between that start and the moment this monitor saw it. Streams that were already live or scheduled the first time a channel is seen are marked `"initial": true` and trigger no notification.

## Quota

Each API call costs 1 unit, and the default quota is 10,000 a day (it resets at midnight Pacific time). For 3000 channels, expect roughly 5–7k units a day, mostly from the fast checks near stream starts. The first run costs more: up to ~900 units for the sweep's backlog, plus 1 unit per `@handle`. A warning is logged at 8,000 units, and when the quota runs out, checks pause for 30 minutes and then retry. If you need more, raise `upcomingFastInterval`, or request more quota from Google (it's free).
