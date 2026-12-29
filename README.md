# streamer-events

Watches YouTube and Twitch channels (thousands of them) and logs when streams go live and end. For YouTube it also reports when streams are scheduled and when videos are uploaded. It uses only official endpoints: YouTube's push notifications (WebSub) and Data API, and Twitch's EventSub webhooks and Helix API. No pages are scraped.

## Setup

1. **YouTube API key** (if you watch YouTube channels). In [Google Cloud Console](https://console.cloud.google.com/), enable **YouTube Data API v3** and create an API key. A plain key is enough; you don't need OAuth.
2. **Twitch app** (if you watch Twitch channels). In the [Twitch developer console](https://dev.twitch.tv/console/apps), register an application (any OAuth redirect URL works, e.g. `http://localhost`, since it's never used) and create a client secret. Put them in `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET`. Use an app of its own rather than one another service already uses: all EventSub subscriptions of an app share one cost limit (see [Twitch limits](#twitch-limits)).
3. **Public callback URL.** YouTube and Twitch both have to reach this process over HTTPS. Run it on a server behind a reverse proxy, or expose it from your machine with a tunnel, for example:
   ```bash
   cloudflared tunnel --url http://localhost:8080
   ```
   Set `PUBLIC_URL` to the resulting URL plus a path, e.g. `https://…/websub`. YouTube notifications arrive on that path, and Twitch ones on `/eventsub` on the same host (set `TWITCH_PUBLIC_URL` to use another URL; Twitch requires HTTPS on port 443).
4. **Config.** Everything is set by environment variables; Bun also loads a `.env` file from the working directory.
   ```bash
   cp .env.example .env                     # add YOUTUBE_API_KEY, Twitch credentials, PUBLIC_URL
   cp channels.example.json channels.json   # add channels
   bun index.ts
   ```
   `bun run typecheck` checks the types and `bun test` runs the tests (CI runs both before building the image).

   `.env.example` lists every variable with its default. Only `PUBLIC_URL` is always required, plus `YOUTUBE_API_KEY` for YouTube channels and `TWITCH_CLIENT_ID`/`TWITCH_CLIENT_SECRET` for Twitch ones. Numbers are whole numbers (durations in seconds); booleans are `true`/`false`. An invalid value stops the monitor at startup.

### Channels

The channels to watch are given inline in `CHANNELS` or, when that's unset, read from the file `CHANNELS_FILE` (default `channels.json` in the working directory). The list is a JSON array, and each entry names the Lichess user the channel belongs to:

```json
[
  { "lichess": "username", "channel": "UCBJycsmduvYEL83R_U4JriQ", "type": "youtube" },
  { "lichess": "other-user", "channel": "12826", "type": "twitch" }
]
```

- `lichess` is the Lichess username. It's included in every event (`lichess`) and in log lines about that channel.
- `type` is `youtube` or `twitch`. Other types are skipped. If it's left out, `youtube` is assumed.
- `channel`, for YouTube, is a `UC…` channel id, an `@handle`, or a channel URL. Ids are cheapest: they're resolved 50 per API call, while each handle costs a call of its own. Both are resolved only once and then cached in `state.json`.
- `channel`, for Twitch, is the numeric user id, the login, or a `twitch.tv/login` URL. An all-digit value is always read as a user id. Ids are best, because logins can change. Either way, the monitor looks up every Twitch channel's current name on startup, 100 per call.

You only need credentials for the platforms you list: the YouTube API key for `youtube` entries, the Twitch app for `twitch` entries.

If the same channel is listed for two Lichess users, the first entry wins. The `channels resolved` log line counts these as `duplicate_channels`, and `validate` lists them.

### Checking the channel list

```bash
devenv shell -- validate              # or: bun validate.ts
```

This looks up every entry in the channel list and prints a report: a summary, counts by problem type, and every problem entry. Each problem entry shows its position in the list, the Lichess user, the platform and the channel as written, then what is wrong (e.g. which handle, id or login wasn't found, or which entry it duplicates) and a `fix:` line saying what to do. It uses the YouTube API key and the Twitch credentials but not `PUBLIC_URL`, so you can run it before setting up the tunnel.

| problem             | severity | meaning                                                            | what to do |
| ------------------- | -------- | ------------------------------------------------------------------ | ---------- |
| `invalid_format`    | error    | missing `lichess` or `channel`, or `channel` isn't valid for its type (the reason says why) | correct or remove the entry |
| `not_found`         | error    | no YouTube channel or Twitch user has this handle, id or login     | check the channel (the report gives its URL), then correct or remove the entry |
| `lookup_failed`     | error    | the API request failed (e.g. a network error)                      | run `validate` again |
| `not_checked`       | error    | the daily YouTube quota ran out first, or that platform's credentials aren't set | run again after the quota resets, or set the credentials |
| `duplicate_entry`   | warning  | the same channel, written the same way, is listed twice            | same user: delete the later entry. Different users: only the first gets the events, so keep the owner's entry |
| `duplicate_channel` | warning  | a different entry (e.g. the handle vs the id) points to the same channel | as for `duplicate_entry` |
| `no_videos`         | warning  | the channel exists but has no public videos                        | nothing, if it's the right channel |
| `other_type`        | warning  | `type` isn't `youtube` or `twitch`, so the entry is skipped        | set `type`, or remove the entry |

- `--verbose` also lists every valid channel, with its name and id, plus the handle and video count (YouTube) or login (Twitch).
- `--json` prints the report as JSON, for scripts. Each problem entry has `problem`, `reason` and `fix`. Combined with `--verbose`, it gives you every channel's id, so you can replace handles with ids.
- `--csv` prints the problem entries as CSV, one row each, for a spreadsheet: `devenv shell -- validate --csv > report.csv`. The columns are `index`, `lichess`, `platform`, `channel`, `status`, `problem`, `reason`, `fix`, `channel_id`, `channel_name`, `handle`, `login` and `video_count`. Add `--verbose` to include the valid channels. It has no summary, and can't be combined with `--json`.

The exit code is 0 when there are no errors (warnings are allowed), 1 when any entry has an error, and 2 when the check couldn't run, for example because the API key or Twitch credentials are invalid. Validation costs the same YouTube quota as the monitor's first lookup: 1 unit per 50 ids, plus 1 per handle. Twitch lookups take 1 call per 100 channels.

### Checking the credentials

```bash
devenv shell -- check-keys            # or: bun check-keys.ts
```

This checks that the YouTube API key and the Twitch client id and secret work, without looking at the channels. A platform is checked when it has credentials or channels in `channels.json`. For YouTube it makes one `videos.list` call (1 quota unit). For Twitch it requests an app access token, which costs nothing. Each platform's result is `ok`, `quota_exceeded` (the key works but today's quota is used up), `missing`, `invalid`, `api_error` or `unreachable`, with the platform's own error message. The credentials themselves are never printed.

`--json` prints the result as JSON. The exit code is 0 when every checked credential works (including a used-up quota), 1 when any is missing, rejected or couldn't be checked, and 2 when the config couldn't be loaded.

### Container image and deployment

`Dockerfile` builds an image that runs `bun /app/index.ts` as uid 1000, with `/data` as the working directory, so relative `STATE_FILE`, `TWITCH_STATE_FILE` and `EVENT_FILE` land on the volume mounted there. It takes all its config from the environment. The `image` workflow pushes `registry.lichess.ovh/streamer-events:main` for every push to `main`, and `X.Y.Z`, `X.Y` and `latest` for each `vX.Y.Z` tag; it needs the repo secrets `ZOT_USERNAME` and `ZOT_API_KEY`. The Lichess k8s cluster runs the newest `X.Y.Z`, with its environment (channel list and credentials included) from OpenBao: see `iac/baremetal/talos/streamer-events` in the sysadmin repo. To release:

```bash
git tag v1.0.0 && git push origin v1.0.0
```

`validate` and `check-keys` are on the image's `PATH`. They read the same environment as the monitor, so in the cluster you can run them in the monitor's pod:

```bash
kubectl exec <pod> -- check-keys
kubectl exec <pod> -- validate --verbose
```

Both take the same options as locally, and both use the production credentials and quota. Neither writes any files.

## How it works

### YouTube

1. **Push notifications.** On startup it subscribes every channel at `pubsubhubbub.appspot.com`. The hub then POSTs to `PUBLIC_URL` whenever a channel publishes, updates or deletes a video. This includes scheduling a stream and starting an unscheduled one. Pushes are signed with a secret (generated and saved in `state.json`, unless you set `WEBSUB_SECRET`), and unsigned ones are ignored. Subscriptions are renewed before their lease expires, at randomized times so renewals don't arrive in bursts. Subscriptions that the hub hasn't confirmed within 30 minutes are retried. If `PUBLIC_URL` changes between runs (e.g. a new tunnel URL), every channel is subscribed again with the new URL on startup.
2. **Batched checks.** Every video announced by a push is looked up with `videos.list`, 50 per call. Scheduled streams are rechecked every `UPCOMING_SLOW_INTERVAL` (30 min). From `UPCOMING_FAST_WINDOW` (10 min) before the start, they're rechecked every `UPCOMING_FAST_INTERVAL` (10s) until 10 minutes past the scheduled time. A stream that is later than that is rechecked every 30s until it's an hour late, then every 15 min, and hourly once it's a day late (it's dropped after 7 days). Its go-live push still announces it at once; these checks are only a backup. Live streams are rechecked every `LIVE_CHECK_INTERVAL` (2 min) to catch when they end. A call costs the same for 1 video as for 50, so every call also takes tracked streams that aren't due yet, soonest due first, to fill its places. Their timers then restart together, so later checks share calls instead of each making one.
   A broadcast created in YouTube Studio is pushed as soon as it's created, often hours before it goes live, and until then the API can show it as a plain video, without its stream details. So a pushed video that looks like a regular upload is looked up twice more, about 5 and 30 minutes later, and any later push for a video already looked up (YouTube pushes within seconds of a go-live) gets it looked up again. These relooks fill the spare places in calls made anyway, and get a call of their own only once 50 are due or one has waited 5 minutes, so they cost a few hundred units a day at most. A relook that finds the same plain video logs nothing new.
3. **Startup sweep.** On startup it reads each channel's public RSS feed, which lists the latest ~15 videos, to find anything missed while the monitor wasn't running.

YouTube pushes edits to existing videos the same way as new ones, so a video published more than 48 hours ago is never reported as `video_uploaded`. This also means uploads from more than 48 hours before a restart aren't reported.

So scheduled streams are detected within about `UPCOMING_FAST_INTERVAL` of going live. Unscheduled streams are detected as soon as the push arrives, typically seconds to a minute after they start.

### Twitch

1. **EventSub webhooks.** On startup it makes sure every channel has a `stream.online` and a `stream.offline` subscription pointing at the Twitch callback URL. Twitch POSTs to that URL within seconds of a stream starting or ending. Messages are signed with a secret (generated and saved in `twitch-state.json`, unless you set `TWITCH_SECRET`). Messages with a bad signature, older than 10 minutes, or already seen are rejected. A `stream.online` message has no title, so the monitor fetches the channel's title, category and language (1 API call) before reporting the event.
2. **Subscription upkeep.** Subscriptions stay on Twitch's side until deleted, so there's nothing to renew. On every startup, the monitor lists the app's subscriptions and fixes its own: it deletes those for channels you removed, those pointing at an old callback URL (e.g. after the tunnel URL changed), and those Twitch has disabled, and creates whatever is missing. It only ever deletes subscriptions it created (recorded in `twitch-state.json`) or that point at its own callback URL, so subscriptions made by other services using the same app are left alone. If Twitch revokes a subscription after repeated delivery failures, it's recreated a minute later.
3. **Live status check.** On startup, and then every `TWITCH_SYNC_INTERVAL` seconds (300 by default), it checks which channels are live (1 call per 100 channels). This catches streams that started or ended while the monitor was down or a notification was lost. It's also how changes to a live stream's title, category or language are found, so `stream_updated` comes up to `TWITCH_SYNC_INTERVAL` after the change (a little later for a change in the first 3 minutes of a stream, when Twitch's stream list may still have old details). A stream reported by a notification in the last 3 minutes isn't contradicted by this check, because Twitch's stream list can lag behind.

So Twitch streams are usually detected within seconds of going live, and at the latest at the next live status check.

### Twitch limits

- **Subscription cost.** Each app can hold EventSub subscriptions with a total cost of 10,000, and each channel takes 2 (online and offline). So one app covers up to about 5,000 channels, shared with anything else using the same app. When the limit is reached, a warning is logged and the remaining channels go unsubscribed (the live status check still covers them).
- **Rate limit.** 800 API calls a minute. The first run makes 2 calls per channel to create subscriptions, so 3,000 channels take a few minutes. The monitor slows down automatically when the limit runs low.

## Events

| type                 | when                                              |
| -------------------- | ------------------------------------------------- |
| `stream_scheduled`   | a scheduled stream or premiere appears (YouTube)  |
| `stream_rescheduled` | its scheduled start changes (YouTube)             |
| `stream_live`        | a stream goes live (YouTube and Twitch)           |
| `stream_updated`     | a live stream's title, category or language changes (Twitch) |
| `stream_ended`       | a live stream ends (YouTube and Twitch)           |
| `stream_canceled`    | a scheduled stream is deleted, made private, or turned into a regular video (YouTube) |
| `video_uploaded`     | a regular video is published (YouTube); not edits to old videos |

Every event has `type`, `platform` (`youtube` or `twitch`), `at` (when this monitor saw it), the streamer's Lichess username in `lichess`, `channelId` and `channelName` (for Twitch, the user id and display name), `title` and `url`, plus `language` when the platform reports one: Twitch's stream language (e.g. `en`, or `other`), or for YouTube the video's default audio language, else its default language (e.g. `en-US`; often unset). Fields that only one platform has are nested under an object named after it: YouTube events have `youtube.videoId`, plus `youtube.scheduledStart` for scheduled streams and `youtube.unscheduled` on `stream_live`. Twitch events have `twitch.login`, `twitch.streamId` and `twitch.category` (e.g. `Chess`; absent when the channel has none). Fields without a value are left out. A `stream_updated` has the same fields as the stream's `stream_live` (without `detectionDelay`), with the new values; match it to the stream by `twitch.streamId`. Its log line also has `changed` and the old values (`previous_title`, etc.). The shape is the `MonitorEvent` type in `src/events.ts`. A YouTube go-live:

```json
{"type":"stream_live","platform":"youtube","at":"2026-12-17T18:00:42.123Z","lichess":"example-user","channelId":"UC…","channelName":"Example","title":"…","url":"https://www.youtube.com/watch?v=…","actualStart":"2026-12-17T18:00:05Z","detectionDelay":37,"youtube":{"videoId":"…","scheduledStart":"2026-12-17T18:00:00Z","unscheduled":false}}
```

and a Twitch one:

```json
{"type":"stream_live","platform":"twitch","at":"2026-12-17T18:00:03.456Z","lichess":"example-user","channelId":"123456789","channelName":"Example","title":"…","language":"en","url":"https://www.twitch.tv/example","actualStart":"2026-12-17T18:00:01Z","detectionDelay":2,"twitch":{"login":"example","streamId":"40123456789","category":"Chess"}}
```

Each event is logged (see below) and appended to `events.jsonl` (`EVENT_FILE`). When `WEBHOOK` is set, every event is POSTed to that URL. When `NATS_URL` is set, every event is also [published to NATS](#nats). A `stream_live` event includes `actualStart`, which is the platform's own start time, and `detectionDelay`, the number of seconds between that start and the moment this monitor saw it. Streams that were already live or scheduled the first time a channel is seen are marked `"initial": true`.

## NATS

With `NATS_URL` set, every event is published with the same JSON body on `streamer-events.<platform>.<type>` (prefix from `NATS_SUBJECT`): subscribe to `streamer-events.*.stream_live` for go-lives only. It's core NATS, so only subscribers connected at the time get it.

- **Login:** set `NATS_USER` and `NATS_PASSWORD`, not `user:password@` in `NATS_URL`, which the client ignores and which would be logged.
- **TLS:** a `tls://` URL only connects over TLS, to a server whose cert is for that host name. With `nats://`, it uses TLS if the server offers it. To connect by another name than the cert's, such as a cluster-internal one, set `NATS_TLS_SERVERNAME` to the cert's name; that requires TLS too.
- **Outages:** the monitor doesn't wait for NATS at startup, and keeps retrying, also when the login is refused. Events from before the first connection, or during a reconnect, are buffered and sent once it's up.

## YouTube quota

Each API call costs 1 unit, and the default quota is 10,000 a day (it resets at midnight Pacific time). With checks sharing calls, the cost depends on how often a call is needed, not on how many streams are tracked: about 6 a minute while any scheduled stream is in its fast window, otherwise one per push and one every `LIVE_CHECK_INTERVAL` while anything is live. The first run costs more: up to ~900 units for the sweep's backlog, plus 1 unit per `@handle`. A warning is logged at 8,000 units, and when the quota runs out, checks pause until it resets. The count of units used today is kept in the state file, so it survives restarts. If you need more, raise `UPCOMING_FAST_INTERVAL`, or request more quota from Google (it's free).

## Logging

Logs go to stdout, one JSON object per line, so Loki can ingest them as is (through Alloy, Promtail, the Docker driver, etc.):

```json
{"ts":"2026-11-28T12:03:12.009Z","level":"info","msg":"stream went live","service":"streamer-events","component":"events","event_type":"stream_live","platform":"youtube","lichess":"example-user","channel_id":"UC…","channel_name":"NASA","video_id":"YLrybIli73I","title":"…","url":"…","scheduled_start":"…","actual_start":"…","detection_delay_s":4}
```

- `LOG_LEVEL` sets the minimum level: `debug`, `info` (the default), `warn` or `error`, in any case; an unknown value logs a warning. `debug` adds a line for every API call, HTTP request, check, state save and schedule change.
- `LOG_FORMAT=pretty` prints colored, human-readable lines instead of JSON. Use it for running in a terminal.
- Every line has `ts`, `level`, `msg`, `service` and `component`. Keys are snake_case. Durations are `duration_ms`.
- Errors carry `error` and `error_type`, plus `error_code` for network errors (`ECONNREFUSED`, `ENOTFOUND`…) and a `stack` when they point to a bug.
- Event lines say how the change was found: `detected_via` (YouTube: `push`, `sweep`, `recheck` or `relook`; Twitch: `notification` or `sync`). YouTube ones also have `queue_ms`, the time from the push, sweep or due time to the lookup.
- The API key, the Twitch client secret and access token, the NATS password and both signing secrets are never logged.

**Components:** `main`, `http`, `events`, `state`, `nats`; for YouTube `youtube`, `youtube_api`, `websub`, `sweep`, `checks`; for Twitch `twitch`, `twitch_api`, `eventsub`.

**Stats:** every `STATS_INTERVAL` seconds (60 by default), a `msg="stats"` line reports subscription health (`subs_active`, `subs_awaiting_verification`, `subs_expired`, `subs_never_verified`). It also reports the number of tracked streams, the lookup backlog, the relooks waiting (`relooks_waiting`) and API units used today. It includes counters since the previous stats line: `pushes_received`, `pushes_rejected`, `push_entries`, `verifications`, `hub_requests`, `hub_errors`, `video_lookups`, `api_errors`, `relooks`, `relook_streams_found` and `events`. A stream found by a relook also logs `stream found on a second look`. Twitch logs its own `stats` line (`component="twitch"`) with `channels`, `live`, `subscriptions` vs `subscriptions_expected`, `api_calls_total`, and counters for `notifications`, `notifications_rejected`, `verifications`, `revocations` and `events`. The outputs log one too (`component="events"`): `events`, `event_file_errors`, `webhook_delivered`, `webhook_failed`, `nats_published`, `nats_failed` and `nats_connected`.

**Probes:** for Kubernetes, the callback port answers `GET /livez` with 200 whenever the process responds, and `GET /readyz` with 200 while running and 503 once shutting down. The server starts only once the channels are resolved, so any answer means the monitor has started. Neither fails when a platform's API is down, since a restart wouldn't help.

**Metrics:** `GET /metrics?key=<METRICS_KEY>` on `METRICS_PORT` (9102 by default) serves gauges in the Prometheus text format, read when scraped. Without the right key it answers 403. `METRICS_KEY` must be at least 16 characters; when it's unset, or `METRICS_PORT` is 0, there's no `/metrics`. It's a port of its own because the callback port is public. The key is checked in constant time and never logged (request logs carry only the path). `platform` is `youtube` or `twitch`:

| metric | meaning |
| --- | --- |
| `streamer_events_channels{platform}` | channels watched |
| `streamer_events_subscriptions{platform}` | YouTube: verified WebSub leases not yet expired; Twitch: EventSub subscriptions held |
| `streamer_events_subscriptions_expected{platform}` | YouTube: one per channel; Twitch: two (online and offline) |
| `streamer_events_live_streams{platform}` | streams live now |
| `streamer_events_upcoming_streams{platform="youtube"}` | scheduled streams not yet live |
| `streamer_events_youtube_lookup_backlog` | videos waiting for a lookup |
| `streamer_events_youtube_api_units_today` | quota units used today |
| `streamer_events_youtube_api_paused` | 1 while lookups are paused (quota used up, or backing off after errors) |
| `streamer_events_youtube_lookup_failures` | lookups failed in a row |
| `streamer_events_nats_connected` | 1 while connected to NATS; only with `NATS_URL` |

Counters (pushes, notifications, API calls, events delivered) are in the `stats` log lines only.

### Loki

Keep labels low-cardinality: `level` and `component` are good labels. Leave channel and video ids as fields, and extract them at query time. For example, with Alloy:

```alloy
loki.process "streamer_events" {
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
{service_name="streamer-events"} | json | event_type="stream_live" | line_format "{{.lichess}} ({{.channel_name}}): {{.title}} ({{.detection_delay_s}}s)"

# warnings and errors
{service_name="streamer-events"} | json | level=~"warn|error"

# subscription health over time
{service_name="streamer-events"} | json | msg="stats" | unwrap subs_expired | max_over_time([5m])

# API quota use
{service_name="streamer-events"} | json | msg="stats" | unwrap api_units_today | max_over_time([1h])

# median detection delay for scheduled streams
quantile_over_time(0.5, {service_name="streamer-events"} | json | event_type="stream_live" | unscheduled!="true" | unwrap detection_delay_s [1h])
```

Swap `service_name` for whichever label your shipper adds, such as `job` or `container`.
