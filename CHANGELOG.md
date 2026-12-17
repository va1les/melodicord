# Changes

## Unreleased

- Public SoundCloud track searches now try JSON first. Set `soundCloud.api` to false for page-based search. Collection reads batch up to 50 missing IDs. HTML readers stop after the hydration script.
- Search, metadata and identifier lookups have separate cache lifetimes. Download routes share a fresh access check for up to 60 seconds. A native download verifies the selection and transfers in one yt-dlp process.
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
