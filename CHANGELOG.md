# Changes

## 2.4.0

- Added `stream(track, { signal })` for progressive playback. It passes the public stream on as it arrives, in the source's own container (`mp3`, `mp4` or `ogg`, with a matching `mime`), so a player can start on the first fragment. On a 2:48 SoundCloud track the first audio bytes arrived after 0.38–0.50 s; a full `download(..., { format: 'auto' })` of the same track was ready after 1.6–2.0 s. Only startup is bounded; cancel with the signal or by destroying the stream. Downloads are unchanged.

## 2.3.0

- Added [`waveform()`](docs/metadata.md#waveform) and `Track.waveform`: normalized loudness peaks from the public SoundCloud waveform, for progress bars and visualisers.
- Added [`warmupCatalog()`](docs/runtime.md#warmup), which prepares the catalog without starting ffmpeg, ffprobe or yt-dlp. On Windows it is ready in under a second instead of about 4 seconds.
- `SqliteCacheAdapter` commits queued writes in one transaction per event-loop turn and uses WAL. Ten searches of 50 tracks blocked the event loop for up to 679 ms before and 17 ms after; the same searches took 6.5 s before and 2.2 s after.
- A JSON catalog response with an unexpected schema now falls back to the HTML pages instead of failing the search.
- After three API failures the client still suspends the JSON catalog for five minutes, but lets one probe through every 30 seconds and resumes as soon as it succeeds.
- Downloads that cannot fit `maxBytes` even at 64 kbit/s (or at the requested MP3 bitrate) fail at once with `SIZE_LIMIT` instead of after the transfer. Transfers that exceed the limit also report `SIZE_LIMIT`.
- A failed or cancelled export no longer leaves the published preview file in the output directory.

## 2.2.0

- Added [`resolveUrl()`](docs/search.md#public-soundcloud-links) and the `ResolvedSoundCloudUrl` type for public SoundCloud tracks, artists, albums and playlists.
- Added mobile share links to search, details and collection methods. The SDK validates each redirect and shares successful link expansions for 120 seconds. Track lookups still check current availability.
- Profile links ending in `/tracks` resolve to the artist. Applications can load uploads and collection pages on demand.

## 2.1.0

- Added native SoundCloud streaming for supported public HLS and progressive formats, standalone 30-second previews and a fallback path for transient failures.
- Added JSON artist, album and playlist search, profile uploads, track pagination and optional SQLite catalog caching.
- Added startup warmup, background client refresh, API deadlines and a private yt-dlp cache.
- Added automatic container selection and validation during transfer. MP3 remains the default output format.
- See the [API examples](README.md), [preview lifecycle](docs/downloads.md) and [runtime settings](docs/runtime.md).

### SoundCloud delivery and search, Windows, 2026-12-18

Compared `037fe19` with the code at `2984f29` on Node 24.23.0, FFmpeg 9.1 and yt-dlp 2026.12.12. All live times below are milliseconds. Network and process startup vary.

| Public playback of [Дико, Например](https://soundcloud.com/deaddynastyph/diko-naprimer) | Before | After |
| --- | ---: | ---: |
| First byte, median of three | 4072.8 | 423.7 |
| Stream consumed, median of three | 4962.7 | 630.5 |
| yt-dlp processes per playback | 1 | 0 |

One client per build, details fetched before timing, same public recording ID and 3,396,268 bytes on every run. Playback data went to a byte counter without file output. The first native request took 700.7 ms to first byte and 1,352.2 ms overall. The two subsequent calls opened zero new CDN connections. An earlier three-run comparison measured 4,293 to 435 ms for first byte and 5,262 to 629 ms for completion.

| Live catalog, PHARAOH | Before ms / HTTP | After ms / HTTP |
| --- | ---: | ---: |
| Startup including tool checks | 2066 / 2 | 2008 / 2 |
| Tracks | 409 / 1 | 449 / 1 |
| Artists | 623 / 6 | 118 / 1 |
| Albums | 1107 / 11 | 220 / 1 |
| Playlists immediately after albums | 1 / 0 | 405 / 1 |
| Artist uploads | 628 / 8 | 102 / 1 |

Single observations in that order. The old playlist query reused the mixed HTML set search. Separate API endpoints now return each type independently. The top artist was `deaddynastyph`. Page two of a 20-track search returned 20 entries in one request. A separate yt-dlp traffic check on the field recording counted five GETs with an empty private cache and three on repeat, skipping the homepage and script.

| [Field recording – birds](https://soundcloud.com/charlie_grant/field-recording-birds), CC BY, ID 24523095 | Before | After |
| --- | ---: | ---: |
| Auto first byte | 4265 | 487 |
| Temporary preview during auto export | 5030 | 957 |
| M4A ready | 5891 | 1413 |
| MP3 first byte | 4161 | 408 |
| MP3 ready | 8640 | 3903 |

Single run per format with temporary preview, no cover. The new build ran standalone preview before export, so the CDN was already warm. The resulting M4A and MP3 measured 263,648 and 263,663 ms. Title and artist matched the selected track on readback. A separate fresh-client auto run without preview took 1,870 ms including 236 ms after transfer and validation. It used two FFmpeg processes, zero ffprobe, zero yt-dlp and nine media connections for 29 CDN requests. Later segment transfers still frequently exceeded 50 ms.

Standalone MP3 preview requested seven URLs (resolve, media lookup, playlist, initialization, three fragments). A 30-second clip took 1,267 / 808 / 779 ms with preview caching disabled. A separate cached repeat took 0.2 ms and zero HTTP calls. Cold-start latency remains above the one-second target.

Run `npm run build`, `npm test` and `node bench-search.mjs` for offline checks. Set `MELODICORD_NETWORK=1` for live runs. The following commands use an optional separately compiled baseline. The included playback command uses the CC BY field recording and counts bytes without saving them. Its timings will differ from the PHARAOH measurements above. Preview and native export use the same field recording and delete temporary files. Set `MELODICORD_BENCH_FORMAT=auto` for remux timing.

```sh
node bench-search.mjs 3 ./baseline/dist/index.js --baseline-first --playback
node bench-search.mjs 1 --artists --albums
node bench-search.mjs 1 --preview
node bench-search.mjs 1 --native
```

HTTP counts cover SDK requests only. A 429 stops the live benchmark. Tool-dependent tests skip when FFmpeg or ffprobe is missing. yt-dlp unit tests simulate the child process. The optional SQLite adapter needs a Node build with `node:sqlite`. See [runtime](docs/runtime.md) and [SoundCloud transport](docs/soundcloud.md).

### Earlier changes

- Public SoundCloud track searches now try JSON first. Set `soundCloud.api` to false for page-based search. Collection reads batch up to 50 missing IDs. HTML readers stop after the hydration script.
- Search, metadata and identifier lookups have separate cache lifetimes. Download routes share a fresh access check for up to 60 seconds. A platform-button download verifies the selection and transfers in one yt-dlp process.
- Opt in to `format: 'auto'` for compatible codec copies. MP3 remains the default. Each input still receives a full decode. Copied output gets a codec and duration check. Transcodes keep full output validation unless `verifyEncoded: false` is set.
- Added optional startup checks, an isolated Python launcher, a catalog user agent option and HLS preferences. See [runtime](docs/runtime.md) and [SoundCloud](docs/soundcloud.md).

### Performance checks on 2026-12-17

Compared `7fbc965` with `3da99d4` using Node 24.23.0 on Windows and Linux in Docker. The installed FFmpeg versions were 9.1 and 5.1.9 respectively. Each build ran three queries five times, with a new client per query and an immediate repeat after success. The local export control used five runs of a 210-second, 128 kbps MP3 test tone streamed from disk, including tagging, verification and file publication. Build order alternated. Values are medians in milliseconds unless marked otherwise.

| Offline control | Windows before | Windows after | Linux before | Linux after |
| --- | ---: | ---: | ---: | ---: |
| Synthetic catalog, cold | 1.9 | 0.8 | 2.8 | 1.0 |
| Synthetic catalog, repeat | 0.2 | 0.2 | 0.2 | 0.2 |
| Transport calls, fresh client | 9 | 3 | 9 | 3 |
| Transport calls, prepared catalog and new query | 9 | 1 | 9 | 1 |
| Transport calls, repeat | 0 | 0 | 0 | 0 |
| Track HTML read in forced HTML mode, KiB per page | 96 | 16 | 96 | 16 |
| Local MP3 export | 458.3 | 317.2 | 538.2 | 380.9 |
| Resolve | <0.1 | <0.1 | 0.1 | <0.1 |
| Transfer | 6.8 | 6.0 | 8.4 | 8.9 |
| Input and output checks | 356.3 | 216.9 | 448.0 | 282.6 |
| FFmpeg stream copy | 79.5 | 81.0 | 68.3 | 68.9 |
| Tags and publication | 9.6 | 12.2 | 12.7 | 13.0 |
| FFmpeg processes / full validation decodes | 3 / 2 | 2 / 1 | 3 / 2 | 2 / 1 |

The synthetic catalog used eight matching IDs per query and no simulated latency. All IDs matched across paths. Its hydration script fits in the first 16 KiB chunk. Actual byte savings depend on page layout and transport buffering. The Linux probe reported 210.051 seconds for the copied output, within tolerance of the 210-second decode. Stage medians are independent. Local export time fell by 30.8% on Windows and 29.2% on Linux. An isolated Windows tool check with JSON disabled took a median 1,950 ms using standalone yt-dlp and 423 ms using the Python module over three runs.

A separate sequential run alongside the network checks gave the following medians. Timeouts measure failed attempts. The local controls here ran between network attempts, separately from the paired comparison above.

| Network run | Windows before | Windows after | Linux before | Linux after |
| --- | ---: | ---: | ---: | ---: |
| Cold search timeout, ms | 8004.2 | 8007.2 | 8000.9 | 8000.4 |
| Remote metadata timeout, ms | 10010.0 | 20008.4 | 10000.7 | 19999.5 |
| Successful remote exports | 0/5 | 0/5 | 0/5 | 0/5 |
| Local control, ms | 577.8 | 399.9 | 643.4 | 370.3 |

**Live SoundCloud checks were blocked.** On each OS and each build, 15 of 15 cold searches timed out at eight seconds. No successful query could be repeated. All five remote control lookups per OS and build timed out before transfer. The lookup timeout increased from about 10 to 20 seconds when discovery and HTML both stalled. The intended control was a public bird field recording (ID 24523095, approximately 264 seconds). No live search latency, ID comparison, page byte ratio, yt-dlp launch count or remote export speedup could be established. The one-process native selection check uses a process fixture. The 50% remote speedup target remains unverified.

Run `npm run build` first. Supply a separate build of the baseline as the second positional argument for paired comparisons. Omit it for current-only runs.

```sh
node bench-search.mjs 5 ./baseline/dist/index.js --fixtures
node bench-search.mjs 5 ./baseline/dist/index.js --fixtures --search-only --warm-api
node bench-search.mjs 5 ./baseline/dist/index.js --fixtures --search-only --html
```

For network checks set `MELODICORD_NETWORK=1` in the process environment and run `node bench-search.mjs 5 --download`. Only use an authorized control. The harness stops on SDK HTTP 429 and removes temporary output. It counts SDK transport calls and process launches separately. Requests inside yt-dlp are outside that count. Without network opt-in, the default command runs only the local control.

## 2.0.0

- Added SoundCloud artist, album and playlist search, ordered collection pages and optional release lookup by track ID.
- Extended Track metadata and added a web JSON representation that excludes local filenames and audio transport details.
- Shared concurrent SoundCloud catalog reads and exposed permanent stream failures through structured errors.
- Preserved mixed SoundCloud set search and lazy collection pages, isolated temporary HLS files and fixed preview backpressure.
- Replaced platform-specific voice integration with a standalone TypeScript SDK.
- Added SoundCloud and local catalog providers, a registry for application adapters and explicit search controls.
- Added verified exports, silent preview files, typed editing operations, artwork and metadata updates.
- Added local collections, storage policies, cancellable tasks and client diagnostics.

This is a breaking API migration. The old implementation is available on [v1/old](https://github.com/va1les/melodicord/tree/v1/old). Use Node.js 22.12 or later. Replace Discord-specific imports with the SDK modules used by your application. Playback and voice connections belong to the host application. The SDK queue schedules tasks and does not manage a voice channel.
