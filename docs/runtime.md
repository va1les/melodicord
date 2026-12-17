# Runtime, configuration and events

Each client has independent providers, task queues, cache and storage leases. `initialize()` creates the storage root. `health()` reports installed tool versions, capabilities and queue/cache statistics. `providers.check(name)` performs an optional network health check. Always await `dispose()` in a finally block to cancel queues, release resources and clean up temporary files. User-provided tasks must honor AbortSignal.

```js
const music = new Melodicord({
    tools: { ffmpeg: '/usr/bin/ffmpeg', ffprobe: '/usr/bin/ffprobe', ytDlp: '/usr/local/bin/yt-dlp' },
    storage: { directory: './music', strategy: 'ttl', ttl: 3600000 },
    downloads: { concurrency: 3, format: 'mp3', retries: 0, timeout: 120000 },
    providers: { soundcloud: { priority: 1, interval: 500, timeout: 32000 } },
    audio: { concurrency: 2 },
    cache: { ttl: 60000, maxBytes: 16777216, maxEntries: 128, disabled: ['artwork'] },
    logger: { level: 'info', json: true }
});
```

Times are in milliseconds. `soundCloud: false` disables the built-in catalog. Set `soundCloud.executable` or `tools.ytDlp` for a trusted binary. `downloadDir` controls transfer staging. `downloads.directory` overrides the final output directory. Set `storage.directory` to the same directory if files should be managed there. Unknown configuration fields are rejected. `config` exposes resolved runtime defaults. Credentials are supplied directly by the application.

## Optional startup checks

Call `await music.warmup(signal)` during application startup. The result includes `tools` with versions or undefined for unavailable tools, and `api` indicating whether the client prepared public JSON requests. API discovery is shared and stays in memory for eight hours. A disabled or unreachable catalog can return false. Rate limits and cancellation propagate. The checks start short-lived processes and never keep a worker running.

On Windows, standalone `yt-dlp.exe` can take 1–3 seconds per launch. In a trusted virtual environment run `python -m pip install yt-dlp`, then configure `soundCloud: { python: 'C:/tools/venv/Scripts/python.exe' }`. This takes precedence over the executable and runs `python -I -m yt_dlp` with isolated imports. A user-site installation may be invisible in isolated mode. On Linux use an interpreter such as `/opt/venv/bin/python`. Supply a path without arguments. Keep interpreter and executable configuration under application control.

## Cache and storage

The defaults are 2,000 entries and 16 MiB. Search results last ten minutes, metadata lasts thirty minutes, and SoundCloud ID, ISRC and set ID mappings last one day. An explicit `cache.ttl` overrides these defaults. Partial HTML results after a transient failure use a short 60-second lifetime. Reads reject expired entries immediately and a periodic sweep reclaims them.

`cache.get`, `set`, `has`, `delete`, `clear`, `prune` and `stats` use LRU order, TTL timers and a serialized byte budget. Pass `enabled: false` to disable storage or `disabled` with search, metadata, artwork, audio or preview. Use an application-owned Map-compatible `adapter` for cache entries. Keep it private to the client. Audio and preview caching uses references to saved files. Set `reuse: true` for permanent downloads to reuse a matching path after a stat check. This opt-in bypasses fresh provider access checks. Metadata reads account for filesystem changes. The cache byte limit does not include exported files.

Permanent exports remain after disposal. Temporary files are cleaned by `file.release()` or disposal. TTL adds a process-local expiry timer. The none strategy skips saved-file reuse and keeps only a releasable output for the caller. Release it promptly, or use `resolveAudio` with an authorized stream to avoid writing a file. The retention system only manages client downloads, not arbitrary audio edits or imports. Process crashes can leave files behind. Use a private staging directory. A custom Files instance can be supplied as `storage.adapter`. Processing still needs a local filesystem.

## Tasks and events

`queue.add(async (signal, progress) => value, { key, priority, retries })` returns `{ id, result }`. Await result. Explicit keys coalesce work. Downloads also share identical eligible permanent requests. Requests with independent cancellation, callbacks or unique names run separately. Use `queue.list`, `get`, `cancel`, `pause`, `resume`, `clear` and `stats`. `audio.queue` schedules processing independently. `history` reports the last 100 completed downloads in memory.

Use `client.on` or `client.events.on`. Events include search:start (query), search:complete (results), search:error (error), providerError (name, error), download:start (track), download:progress (track, bytes), download:complete (track, file), download:error (error), previewReady (track, clip), audio:progress (input, percentage estimate), audio:complete (path), cache:hit and cache:miss (kind), file:deleted (path). Keep handlers fast and handle their exceptions.

## Errors and logging

SDK failures expose `code`, `operation` and applicable details such as `parameter`, `expected`, `received`, `provider`, `hint` and `cause`. Use `node --enable-source-maps` for mapped stacks. Preserve the original cause privately. Do not send raw error chains or user metadata to logs. Native Node filesystem errors, AbortSignal reasons and third-party errors can also surface.

| Code | Response |
| --- | --- |
| UNKNOWN_OPTION, INVALID_CONFIG, INVALID_PARAMETER | Fix the option or numeric bounds. |
| PROVIDER_UNAVAILABLE, UNSUPPORTED | Configure an adapter with the required method. |
| RATE_LIMIT, NETWORK_ERROR, TIMEOUT | Check connectivity and retry only when the provider allows it. |
| DRM_PROTECTED | The full stream is protected. Stop retrying this operation. |
| FORMAT_UNAVAILABLE, ACCESS_DENIED, TLS_ERROR | Check the available formats, authorization or certificate configuration before retrying. |
| EXTRACTION_FAILED | The extractor failed without a recognized terminal diagnostic. Check the extractor version and provider status. |
| TRACK_NOT_FOUND, AUDIO_UNAVAILABLE | Select another recording or check availability. |
| DOWNLOAD_FAILED | Inspect DownloadError.attempts and errors. |
| INVALID_AUDIO_RANGE, INVALID_FORMAT, AUDIO_FAILED | Check the interval, encoder and input file. |
| MISSING_TOOL | Install or configure the executable. |
| OUTSIDE_STORAGE, UNSAFE_LINK, INVALID_NAME, EEXIST | Use a safe path and explicit conflict policy. |
| METADATA_FAILED, NO_ARTWORK | Check container support or supply artwork. |
| CANCELLED, DISPOSED, QUEUE_FULL | Respect cancellation and queue limits. |

Logging defaults to silent. Levels are silent, error, warn, info, debug and trace. Set `logger.json` or provide `logger.write(entry)` to integrate a sink. The SDK redacts URLs and common credential patterns. Custom providers must never include secrets in errors.

## Deployment

Run as a non-root user on Windows or Linux with private writable directories. In Docker mount persistent storage and a separate temporary directory, install FFmpeg and ffprobe in the image and supply a verified yt-dlp binary if needed. Limit CPU, memory, process count and outbound network access. No server, shared API key or database is required. The Node media transport verifies HTTPS and public address ranges. yt-dlp handles its own networking in a child process. Do not expose local paths, command options, cookies or trusted provider configuration to remote users.
