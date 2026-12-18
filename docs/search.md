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

Use one-based `page` with `limit`, or zero-based `offset`. Limits apply after deduplication (by ISRC, otherwise source and ID). Use `deduplicate: false` to keep repeated search entries. Sorting supports title, artist, duration and relevance. Filtering, sorting, version markers and pagination operate on the provider's returned window, so a page may be short. SoundCloud defaults to eight tracks. A single-source API query accepts up to 50 tracks per page and sends the offset to SoundCloud. HTML fallback covers only the first eight results. ID and ISRC lookups there require a previously observed recording in the metadata cache. Direct links recheck current data. Album search needs a provider that supplies album metadata. Local text search scans the configured directory and skips labeled previews. Explicit filenames still work.

`Matcher.score`, `rank` and `match` use declared version, title, artist, duration, album and ISRC. The automatic match needs 90 points with a 10-point margin. This is a heuristic. Inspect candidate URLs before choosing a recording.

## Public SoundCloud links

Pass one URL to `client.resolveUrl(url, { signal })`. The signal is optional. The result always includes the canonical HTTPS permalink and an exact catalog entry. The `ResolvedSoundCloudUrl` type is exported from both `melodicord` and `melodicord/soundcloud`.

```ts
import { Melodicord, type ResolvedSoundCloudUrl } from 'melodicord';

async function card(client: Melodicord, url: string, signal?: AbortSignal) {
    const item: ResolvedSoundCloudUrl = await client.resolveUrl(url, { signal });
    switch (item.type) {
        case 'track':
            return { url: item.url, title: item.track.title, id: item.track.id };
        case 'artist':
            return { url: item.url, name: item.artist.name, id: item.artist.id };
        case 'album':
            return { url: item.url, album: item.collection.title, tracks: item.collection.trackIds };
        case 'playlist':
            return { url: item.url, playlist: item.collection.title, tracks: item.collection.trackIds };
    }
}
```

Both `/owner` and `/owner/tracks` identify the profile. Request uploads with `client.artistTracks(item.url)` when needed. For `/owner/sets/slug`, SoundCloud's album flag determines the type. The collection preserves public IDs in order, including duplicates, within the first 500 entries. Load a page with `client.soundCloud?.collectionPage(item.url, item.type, 0, 10, signal)` after narrowing to an album or playlist. Resolution does no text search, individual song lookups for a set, audio transfer or image download.

Use HTTPS links on `soundcloud.com`, `www.soundcloud.com`, `m.soundcloud.com` or `on.soundcloud.com/<code>`. The SDK removes tracking parameters, fragments and a trailing slash. It follows up to three validated redirects via the configured SoundCloud fetch function. Concurrent callers share the expansion. A successful mapping is cached for 120 seconds per case-sensitive code when the metadata cache is enabled. Direct links skip this step. Track availability is checked again on each subsequent lookup.

Short links also work in `search`, `details`, `searchArtists`, `artistTracks`, `searchAlbums`, `searchPlaylists`, `collection`, `soundCloud.searchCollections` and `soundCloud.collectionPage`. Each method handles the expanded URL as it would the equivalent direct link. For example, searching playlists with an album URL returns an empty list.

Catch `MelodicordError` from `client.resolveUrl()` and inspect `error.code`.

| Code | Meaning |
| --- | --- |
| `INVALID_URL` | Invalid or private URL, secret token, credentials, unsafe destination, missing redirect, cycle or too many hops. |
| `NOT_FOUND` | HTTP 404/410, unavailable resource or metadata that fails the exact public URL check. |
| `ACCESS_DENIED` | SoundCloud denied the request (HTTP 401/403). |
| `RATE_LIMIT` | HTTP 429 or an active Retry-After pause shared with other catalog requests. |
| `TIMEOUT` | The request deadline expired. |
| `CANCELLED` | The caller cancelled the operation. Other subscribers continue. |
| `NETWORK_ERROR` | A transport or upstream server failure prevented resolution. |
| `PROVIDER_UNAVAILABLE` | The SoundCloud provider is disabled or absent. |

## Albums, playlists and artists

For applications using mixed SoundCloud results, `client.soundCloud.searchCollections(query, signal)` returns `SoundCloudSet[]` with `id`, `type`, `url`, `title`, `artist` and ordered `trackIds` from the first 500 entries. Check that SoundCloud is enabled first. Use `client.soundCloud.collectionPage(url, type, offset, limit, signal)` for up to 12 items from that filtered list. Offset starts at zero. Missing or changed recordings can shorten a page. Use the client-level collection API for strict validation of every entry.

The unofficial JSON catalog covers tracks, artists, albums, playlists and profile uploads. Artist lookup also caches the profile-to-user-ID mapping for one day by default. Catalog lists return up to 50 entries. The API deadline is 3000 ms by default, configurable via `soundCloud.apiTimeout`. Three consecutive availability failures pause API calls for five minutes. Disable it with `soundCloud.api: false`. An empty response stays empty. Network and HTTP failures can fall back to HTML, with yt-dlp for missing search links. A 429 pauses catalog requests. Track, artist and set pages stop reading after the hydration script, subject to a 4 MiB limit. A trusted `soundCloud.userAgent` overrides the default browser string.

The SoundCloud catalog shares in-flight reads per client. `soundCloud.concurrency` sets the request limit from 1 to 8, default 8. Completion order does not affect result order. Cancelling one caller leaves other readers active. A 429 response blocks further page requests for the Retry-After interval, or one second if omitted. Successful normalized track metadata is cached by canonical URL. A failed page stays out of that cache. Partial queries can be reused for 60 seconds. Direct links and access checks still revalidate.

These queries return separate typed lists. Each accepts `{ source, limit, signal }` and uses the first capable catalog by default. Use `source: 'soundcloud'` to select it explicitly.

```js
const albums = await client.searchAlbums('NEWLIGHTCHILD');
const playlists = await client.searchPlaylists('NEWLIGHTCHILD', { limit: 3 });
const profiles = await client.searchArtists('smazzi');
const artist = profiles.find(row => row.url === 'https://soundcloud.com/smazzi-raxat');
if (artist) {
    const uploads = await client.artistTracks(artist.url);
    const releases = await client.searchAlbums(artist.url);
    console.log(artist.followers, uploads.length, releases.length);
}
const album = albums[0];
if (album) {
    const page = await client.collection(album.from, album.url, album.type, { offset: 0, limit: 5 });
    const picture = await client.artwork.search(album);
    console.log(album.trackCount, picture?.data.length, page.map(track => track.toJSON()));
}
```

SoundCloud API lists accept up to 50 entries for artists, profile uploads and sets. The HTML fallback exposes up to ten links and searches playlists and releases together. Results are filtered by the platform's album flag. The album list includes EPs and singles when marked as releases. Use `releaseType` for the supplied category. A profile URL scopes the search to that account. A public set URL selects a single collection. Check the URL and owner when names collide.

Call `client.collection(from, url, type)` for the full list or pass a zero-based offset and limit. A numeric set ID works while the matching URL is cached in the catalog. Keep the public permalink for later visits. The fourth argument also accepts an AbortSignal directly. SoundCloud typically embeds the first five records. Missing records are fetched in batches of up to 50 distinct IDs and matched in the requested order. The fallback uses public permalink resolution and track page checks. Large lists can exceed the provider timeout. Request pages of 5–10 items for interactive UIs. Missing, restricted or changed entries fail the requested page with `INCOMPLETE_COLLECTION`. A missing or mismatched set raises `COLLECTION_NOT_FOUND`. Repetitions and provider order are preserved. Album tracks carry one-based track numbers and release tags. Playlist position is separate in `track.playlist.position`.

### Track details for web applications

```js
const track = await client.details('https://soundcloud.com/newlightchildsss/signal', { includeAlbum: true });
const response = Response.json(track);
```

The optional album lookup checks the uploader's visible releases for a unique exact track ID. It skips ambiguous matches and adds no catalog requests to ordinary track searches. A publication timestamp (`publishedAt`) is distinct from a declared release date. Uploader and credited artist can differ. Stats, tags, explicit flag, label, rights, composers, artist profile, identifiers and artwork depend on the source. Missing fields are omitted in JSON. `thumbnail` is the catalog image, and `artwork.search` tries higher-resolution versions.

`JSON.stringify(track)` calls `track.toJSON()`. Its type is always `track`, with collection context under `playlist`. The output includes formatted duration and milliseconds. It leaves out local file identifiers, absolute filenames, requester identity, playback clock and private audio transport objects. Keep the original Track on the server for audio operations. Re-resolve user selections by public URL and verify IDs. Use trusted providers and render all catalog text as plain text. See [the Fetch route](https://github.com/va1les/melodicord/blob/dev/v2/examples/web.mjs) for `?q=...&type=track|album|playlist|artist`.

## Implementing a provider

Register an object with a unique `name` and an async `search(query, options)` returning TrackOptions. Always return stable `id` and `from`. `capabilities` lists supported features, including search, metadata, download, preview, artwork, album, playlist, artist, lyrics and similar. Capability labels describe the adapter. They do not automatically provide endpoints.

- Implement `resolve(track, signal, purpose)` to return an authorized local filename or a source with `open(signal)` returning a Node readable. Include source, ID, license and public attribution URL where available. A missing recording returns undefined. Throw for denied access, timeouts and failed requests. Mark playback-only streams `streamOnly: true`.
- Implement `searchCollections`, `searchArtists`, `artistTracks` and `albumFor` as supported. `client.collection(name, id, 'playlist' | 'album')` requires the matching capability and a provider collection method. Honor its optional offset and limit for paging. Pass its results to `downloadMany`. `client.similar(track)` requires a similar method.
- `providers.register(adapter, { priority, timeout, interval, retries })`, `configure`, `enable`, `disable`, `remove`, `get` and `list` control selection. Higher priority runs first. `check(name)` runs the adapter's health probe, or returns undefined when unsupported.
- Request intervals, timeouts and transient retries apply to registry catalog calls. Adapters manage their own internal HTTP limits and cancellation. Handle 429 responses in the adapter and respect the service's retry policy. SoundCloud accepts a trusted `fetch` function and timeout. Custom providers must enforce URL, network and authorization rules.
- Providing either constructor provider array replaces automatic SoundCloud registration. Use `soundCloud: {}` to include it explicitly.
