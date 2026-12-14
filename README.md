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
   cp config.example.json config.json       # add apiKey, publicUrl
   cp channels.example.json channels.json   # add channels
   bun index.ts
   ```
   `YOUTUBE_API_KEY`, `PUBLIC_URL`, `WEBSUB_SECRET`, `PORT` and `CHANNELS_FILE` environment variables override the config file.

### Channels

The channels to watch go in `channels.json`, next to `config.json`. To use another file, set `channelsFile` in the config (relative to the config file) or the `CHANNELS_FILE` env var. The file is a JSON array, and each entry names the Lichess user the channel belongs to:

```json
[
  { "lichess": "username", "channel": "UCBJycsmduvYEL83R_U4JriQ", "type": "youtube" }
]
```

- `lichess` is the Lichess username. It's included in every event (`lichess`) and in log lines about that channel.
- `channel` is a `UC…` channel id, an `@handle`, or a channel URL. Ids are cheapest: they're resolved 50 per API call, while each handle costs a call of its own. Both are resolved only once and then cached in `state.json`.
- `type` is the platform. Only `youtube` entries are monitored; others are skipped. If it's left out, `youtube` is assumed.

If the same channel is listed for two Lichess users, the first entry wins and a warning is logged.

### Checking the channel list

```bash
devenv shell -- validate              # or: bun validate.ts [config.json]
```

This looks up every entry in `channels.json` and prints a report: a summary, counts by problem type, and every problem entry with its position in the list and the reason. It uses the API key but not `publicUrl`, so you can run it before setting up the tunnel.

| problem             | severity | meaning                                                            |
| ------------------- | -------- | ------------------------------------------------------------------ |
| `invalid_format`    | error    | missing `lichess` or `channel`, or `channel` isn't a `@handle`, `UC…` id or channel URL (the reason says why) |
| `not_found`         | error    | no channel has this handle or id                                   |
| `lookup_failed`     | error    | the API request failed (e.g. a network error)                      |
| `not_checked`       | error    | the daily API quota ran out first                                  |
| `duplicate_entry`   | warning  | the same entry is listed twice                                     |
| `duplicate_channel` | warning  | a different entry already points to the same channel              |
| `no_videos`         | warning  | the channel exists but has no public videos                        |
| `other_type`        | warning  | `type` isn't `youtube`, so the entry is skipped                    |

- `--verbose` also lists every valid channel, with its name, id, handle and video count.
- `--json` prints the report as JSON, for scripts. Combined with `--verbose`, it gives you every channel's id, so you can replace handles with ids.

The exit code is 0 when there are no errors (warnings are allowed), 1 when any entry has an error, and 2 when the check couldn't run, for example because the API key is invalid. Validation costs the same quota as the monitor's first lookup: 1 unit per 50 ids, plus 1 per handle.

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

Every event has the streamer's Lichess username in `lichess`, plus the YouTube `channelId` and `channelName`. Each event is logged (see below) and appended to `events.jsonl` (`eventFile`). When `notify` is true, a `stream_live` event also shows a macOS notification. When `webhook` is set, every event is POSTed to that URL. A `stream_live` event includes `actualStart`, which is YouTube's own start time, and `detectionDelay`, the number of seconds between that start and the moment this monitor saw it. Streams that were already live or scheduled the first time a channel is seen are marked `"initial": true` and trigger no notification.

## Quota

Each API call costs 1 unit, and the default quota is 10,000 a day (it resets at midnight Pacific time). For 3000 channels, expect roughly 5–7k units a day, mostly from the fast checks near stream starts. The first run costs more: up to ~900 units for the sweep's backlog, plus 1 unit per `@handle`. A warning is logged at 8,000 units, and when the quota runs out, checks pause for 30 minutes and then retry. If you need more, raise `upcomingFastInterval`, or request more quota from Google (it's free).

## Logging

Logs go to stdout, one JSON object per line, so Loki can ingest them as is (through Alloy, Promtail, the Docker driver, etc.):

```json
{"ts":"2026-11-28T12:03:12.009Z","level":"info","msg":"stream went live","service":"youtube-events","component":"events","event_type":"stream_live","lichess":"example-user","channel_id":"UC…","channel_name":"NASA","video_id":"YLrybIli73I","title":"…","url":"…","scheduled_start":"…","actual_start":"…","detection_delay_s":4}
```

- `LOG_LEVEL` (or `logLevel` in the config) sets the minimum level: `debug`, `info` (the default), `warn` or `error`. `debug` adds a line for every API call, HTTP request, check, state save and schedule change.
- `LOG_FORMAT=pretty` prints colored, human-readable lines instead of JSON. Use it for running in a terminal.
- Every line has `ts`, `level`, `msg`, `service` and `component`. Keys are snake_case. Durations are `duration_ms`.
- The API key is never logged. The push secret is never logged either.

**Components:** `main`, `monitor`, `api`, `websub`, `http`, `sweep`, `checks`, `events`, `state`.

**Stats:** every `statsInterval` seconds (60 by default), a `msg="stats"` line reports subscription health (`subs_active`, `subs_awaiting_verification`, `subs_expired`, `subs_never_verified`). It also reports the number of tracked streams, the lookup backlog and API units used today. It includes counters since the previous stats line: `pushes_received`, `pushes_rejected`, `push_entries`, `verifications`, `hub_requests`, `hub_errors`, `video_lookups`, `api_errors` and `events`.

### Loki

Keep labels low-cardinality: `level` and `component` are good labels. Leave channel and video ids as fields, and extract them at query time. For example, with Alloy:

```alloy
loki.process "youtube_events" {
  stage.json {
    expressions = { ts = "ts", level = "level", component = "component" }
  }
  stage.labels {
    values = { level = "", component = "" }
  }
  stage.timestamp {
    source = "ts"
    format = "RFC3339Nano"
  }
  forward_to = [loki.write.default.receiver]
}
```

Useful queries:

```logql
# every go-live, with how late we saw it
{service_name="youtube-events"} | json | event_type="stream_live" | line_format "{{.lichess}} ({{.channel_name}}): {{.title}} ({{.detection_delay_s}}s)"

# warnings and errors
{service_name="youtube-events"} | json | level=~"warn|error"

# subscription health over time
{service_name="youtube-events"} | json | msg="stats" | unwrap subs_expired | max_over_time([5m])

# API quota use
{service_name="youtube-events"} | json | msg="stats" | unwrap api_units_today | max_over_time([1h])

# median detection delay for scheduled streams
quantile_over_time(0.5, {service_name="youtube-events"} | json | event_type="stream_live" | unscheduled!="true" | unwrap detection_delay_s [1h])
```

Swap `service_name` for whichever label your shipper adds, such as `job` or `container`.
