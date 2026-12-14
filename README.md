# youtube-events

Watches YouTube channels and logs stream and upload events. It needs no API key and uses no quota, because it reads YouTube's public pages.

```bash
cp config.example.json config.json   # edit the channel list
bun index.ts
# or skip the config file and pass channels as arguments
bun index.ts @NASA @LofiGirl
```

Channels can be `@handle`, `UC…` channel ids, or channel URLs.

## Events

| type                 | when                                                     |
| -------------------- | -------------------------------------------------------- |
| `stream_scheduled`   | a scheduled (upcoming) stream or premiere appears        |
| `stream_rescheduled` | its scheduled start time changes                         |
| `stream_live`        | a stream goes live, scheduled or not                     |
| `stream_ended`       | a live stream ends                                       |
| `stream_canceled`    | a scheduled stream is deleted or turned into a plain VOD |
| `video_uploaded`     | a regular video is published                             |

Each event is printed to the console and appended to `events.jsonl` as one JSON object per line. When `notify` is true, a `stream_live` event also shows a macOS notification. When `webhook` is set, every event is POSTed to that URL. A `stream_live` event includes `actualStart` (YouTube's own start time) and `detectionDelay` (how many seconds after that start the event was seen).

## How it detects live streams

- **Unscheduled streams:** each channel's `/live` page is checked every `liveCheckInterval` seconds (default 30). The page redirects to whatever the channel is streaming, so a stream is caught at most one interval after it starts.
- **Scheduled streams:** these are found through the `/live` page and through the channel's RSS feed, which is checked every `feedCheckInterval` seconds. Once a scheduled stream is known, its watch page is checked slowly. From `upcomingFastWindow` seconds before the scheduled start, it is checked every `upcomingFastInterval` seconds (default 5) until it goes live. Fast checks continue for an hour past the scheduled time, because streams often start late.

`state.json` stores what is already known, so a restart doesn't repeat events. Streams that were already live or scheduled the first time a channel is seen are logged with `"initial": true`, and they trigger no notification.
