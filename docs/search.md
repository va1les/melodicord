# Providers and search

`client.search(text, options)` returns an array of Track instances with a non-enumerable `errors` array. The default is sequential first-match search. `providers: ['a', 'b']`, `mode: 'all'` or `all: text` starts selected catalogs concurrently. Results interleave in priority order. A successful collection stays separate from song results. For partial failure inspect `results.errors` or listen to `providerError`. When all fail, catch the provider error or AggregateError.

```js
const rows = await client.search('local: Band', {
    field: 'artist', limit: 10, page: 1, original: true,
    filter: t => (t.milliseconds ?? 0) > 60000, sort: 'relevance'
});
const recording = await client.details('id:123', { source: 'soundcloud' });
const alternatives = await client.candidates(recording, 'local');
```

Fields are `title`, `artist`, `album`, `id` and `isrc`. IDs and ISRCs require exact matches. Use `isrc:GBABC1234567` or a dedicated field. Select by `source`, `providers` or `sc:`, `soundcloud:`, `local:`. The aliases `spotify:`, `musicbrainz:`, `itunes:` and `jamendo:` require an application-provided adapter of the same name. An unavailable alias raises `PROVIDER_UNAVAILABLE`.

Use one-based `page` with `limit`, or zero-based `offset`. Limits apply after deduplication (by ISRC, otherwise source and ID). Use `deduplicate: false` to keep repeated search entries. Sorting supports title, artist, duration and relevance. Filtering, sorting, version markers and pagination operate on the provider's returned window, so a page may be short. SoundCloud exposes up to eight public track pages per text query. ID and ISRC lookups there require a previously observed recording in the same instance's metadata cache. Direct links recheck current data. Album search needs a provider that supplies album metadata. Local text search scans the configured directory and skips labeled previews. Explicit filenames still work.

`Matcher.score`, `rank` and `match` use declared version, title, artist, duration, album and ISRC. The automatic match needs 90 points with a 10-point margin. This is a heuristic. Inspect candidate URLs before choosing a recording.

## Implementing a provider

Register an object with a unique `name` and an async `search(query, options)` returning TrackOptions. Always return stable `id` and `from`. `capabilities` lists supported features, including search, metadata, download, preview, artwork, album, playlist, artist, lyrics and similar. Capability labels describe the adapter. They do not automatically provide endpoints.

- Implement `resolve(track, signal, purpose)` to return an authorized local filename or a source with `open(signal)` returning a Node readable. Include source, ID, license and public attribution URL where available. A missing recording returns undefined. Throw for denied access, timeouts and failed requests. Mark playback-only streams `streamOnly: true`.
- `client.collection(name, id, 'playlist' | 'album')` requires the matching capability and a provider collection method. Pass its results to `downloadMany`. `client.similar(track)` requires a similar method.
- `providers.register(adapter, { priority, timeout, interval, retries })`, `configure`, `enable`, `disable`, `remove`, `get` and `list` control selection. Higher priority runs first. `check(name)` runs the adapter's health probe, or returns undefined when unsupported.
- Request intervals, timeouts and transient retries apply to registry catalog calls. Adapters manage their own internal HTTP limits and cancellation. Handle 429 responses in the adapter and respect the service's retry policy. SoundCloud accepts a trusted `fetch` function and timeout. Custom providers must enforce URL, network and authorization rules.
- Providing either constructor provider array replaces automatic SoundCloud registration. Use `soundCloud: {}` to include it explicitly.
