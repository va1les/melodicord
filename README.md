# Melodicord

**Open-source modular music engine for TypeScript.** Search catalogs, download authorized audio, edit recordings and organize local collections with Node.js. Processing and network access run on your machine. The SDK needs no Melodicord account, server, proxy or telemetry.

Version 2 replaces the original Discord API with a standalone SDK. Projects using the old Player or Queue should review the [migration notes](https://github.com/va1les/melodicord/blob/dev/v2/CHANGELOG.md) before upgrading.

## Installation

Use Node.js 22.12 or later. Install FFmpeg and ffprobe for processing, validation and file export. Install [yt-dlp](https://github.com/yt-dlp/yt-dlp/releases) for platform downloads and fallback search or streaming. The SDK does not download tools or change PATH.

```sh
npm install melodicord@2
```

TypeScript users should install `@types/node`. Named ESM imports and CommonJS `require('melodicord')` are supported. Import a single module with `import { Audio } from 'melodicord/audio'`.

On Windows use `npm.cmd` if PowerShell blocks npm.ps1. Run `npm run diagnose` or `npm run demo -- --preview` in the checkout. The demo reads an optional [.env](https://github.com/va1les/melodicord/blob/dev/v2/.env.example). The library does not load it. Enter a query or a public permalink, choose a track by number and check the output path. No player starts.

Starting with version 2.1, call `await music.warmup(signal)` at startup to check tools and prepare the public catalog. Since 2.3, `await music.warmupCatalog(signal)` prepares only the catalog and skips the tool checks. On Windows the standalone yt-dlp executable can take 1–3 seconds to start. Installing with `python -m pip install yt-dlp` in a virtual environment and setting `soundCloud.python` to that interpreter can reduce startup time. See [runtime options](docs/runtime.md).

## Quick start

```js
import { Melodicord, MelodicordError } from 'melodicord';

const music = new Melodicord({
    storage: { directory: './music' },
    downloads: { concurrency: 2, format: 'auto', onConflict: 'unique' },
    logger: { level: 'silent' }
});

music.on('download:progress', (track, bytes) => console.log(track.title, bytes));
music.on('cache:hit', kind => console.log('Cache hit', kind));

try {
    await music.initialize();
    await music.warmup();
    const tracks = await music.search('sc: Gone Goose', { limit: 5 });
    for (const track of tracks) console.log(track.title, track.author?.name, track.url);
    const [track] = tracks;
    if (track) {
        const file = await music.download(track, {
            preview: true,
            onPreview: clip => console.log('Preview ready', clip.path),
            cover: true
        });
        console.log(file.path, file.audio?.source, file.milliseconds);
    }
} catch (error) {
    if (error instanceof MelodicordError) console.error(error.operation, error.code, error.message);
    else throw error;
} finally {
    await music.dispose();
}
```

For bots, use `format: 'auto'` to keep AAC, MP3 or Opus audio without re-encoding. Check `file.format` for the actual container. The default remains MP3. Only save recordings and images you have permission to use. Availability can change between search and transfer. A public stream alone does not grant redistribution rights. See [SoundCloud behavior](docs/soundcloud.md).

## Low-latency playback and previews

Keep one client alive across requests and call `await music.warmup()` at bot startup. Call `await music.dispose()` on shutdown. Use a Python virtual environment with `soundCloud.python` on Windows to reduce startup costs for fallback transfers. The native public stream path needs no yt-dlp process.

```js
const clip = await music.preview(track, { previewFormat: 'auto', signal });
console.log(clip.path, clip.milliseconds);
```

This creates a temporary file of up to 30 seconds. The default format is MP3. The `auto` option can remux AAC to M4A. A second request can reuse the file until expiry or disposal. To save a permanent preview with a full download, use `download(track, { preview: true })` as shown above. See [preview lifetime](docs/downloads.md) and [persistent catalog caching](docs/runtime.md).

For a web or app player, `stream()` returns the audio while it is still arriving:

```js
const { stream, mime, container, milliseconds } = await music.stream(track, { signal });
stream.pipe(response); // send mime as Content-Type; the length is not known yet
```

The bytes are the source's own container (no conversion). Use `milliseconds` for the duration while the stream is open: a fragmented MP4 only reports the fragments received so far. To seek freely, save the bytes as they arrive and serve the finished file with ranges.

For an optional custom connection pool, install `undici` in your application. Built-in fetch already reuses connections. The SDK schedules at most eight simultaneous SoundCloud operations per client.

```js
import { Agent, fetch as uFetch } from 'undici';

const agent = new Agent({ connections: 16, keepAliveTimeout: 30_000 });
const sdk = new Melodicord({
    soundCloud: { fetch: (url, init) => uFetch(url, { ...init, dispatcher: agent }) }
});
try {
    await sdk.warmup();
    // Serve requests with sdk.
} finally {
    await sdk.dispose();
    await agent.close();
}
```

## Browse a catalog

```js
import { Melodicord } from 'melodicord';

const music = new Melodicord();
try {
    const [artist] = await music.searchArtists('NEWLIGHTCHILD', { limit: 1 });
    if (artist) {
        const albums = await music.searchAlbums(artist.url);
        const album = albums.find(item => item.title === 'PROJECT PRIZRAK');
        if (album) {
            const tracks = await music.collection(album.from, album.url, album.type, { limit: 5 });
            console.log(JSON.stringify({ artist, album, tracks }));
        }
    }
} finally {
    await music.dispose();
}
```

For a public SoundCloud link, including a mobile share link, call [`music.resolveUrl(url, { signal })`](docs/search.md#public-soundcloud-links). The result identifies a track, artist, album or playlist and includes its canonical URL.

Use `searchPlaylists` for curated sets and `artistTracks` for uploads by profile URL. The demo understands `album: NEWLIGHTCHILD`, `playlist: NEWLIGHTCHILD` and `artist: smazzi`. See [catalog details and JSON](docs/search.md#albums-playlists-and-artists) for pagination and exact release matching.

## Local workflow

```js
import { Melodicord } from 'melodicord';

const library = new Melodicord({ soundCloud: false, storage: { directory: './music' } });
try {
    await library.initialize();
    const track = await library.tracks.import('./source.mp3', 'session.mp3', 'unique');
    await library.metadata.update(track.filename, { title: 'Session', artist: ['Ana', 'Kai'] });
    const clip = await library.audio.preview(track.filename, { start: 5, duration: 20, fadeOut: 1 });
    const mix = await library.audio.process(track.filename, {
        operations: [{ type: 'trim', start: 0, end: 15 }, { type: 'normalize' }],
        output: './music/mix.flac'
    });
    const list = library.playlists.create('Sessions', [track]);
    console.log(library.playlists.export(list.id, 'm3u8'));
    console.log(await library.metadata.read(mix.path));
    await library.files.delete(clip.path);
} finally {
    await library.dispose();
}
```

Use source recordings long enough for the chosen intervals. Editing produces a new file, while metadata updates modify the selected file. Managed deletion never recurses. Use `localDir` to enable the local search provider explicitly.

## Extend the catalog

```js
import { Melodicord } from 'melodicord';

const client = new Melodicord({ soundCloud: false });
client.providers.register({
    name: 'collection',
    capabilities: ['search', 'metadata'],
    async search(query) {
        const records = [{ id: '1', from: 'collection', title: 'Night Train' }];
        return records.filter(item => item.title.toLowerCase().includes(query.toLowerCase()));
    }
});
console.log(await client.search('night', { source: 'collection' }));
client.cache.set('recent', ['1'], 'metadata', 30000);
console.log(client.cache.get('recent'));
await client.dispose();
```

SoundCloud is the only built-in online provider. Register additional adapters to enable other catalog prefixes. Provider support for IDs, metadata, availability and collection types varies. SoundCloud text search uses an unofficial public JSON endpoint with HTML fallback. Set `soundCloud.api` to `false` to use the page-based path. It exposes up to eight track results per query. Recommendations and lyrics lookup require a custom adapter.

## Modules

| Guide | Topics |
| --- | --- |
| [Providers and search](docs/search.md) | Capabilities, filters, identifiers, parallel search and custom providers |
| [Downloads](docs/downloads.md) | Full audio, preview timing, conflicts, progress and cancellation |
| [Audio](docs/audio.md) | FFmpeg operations, formats, limits and waveform |
| [Metadata and artwork](docs/metadata.md) | Tag patches, images and format limitations |
| [Files, tracks and playlists](docs/library.md) | Managed paths, external imports, collection exchange |
| [Runtime](docs/runtime.md) | Configuration, storage, cache, tasks, events, errors, lifecycle and deployment |

See [Node.js](https://github.com/va1les/melodicord/blob/dev/v2/examples/local.mjs), [TypeScript](https://github.com/va1les/melodicord/blob/dev/v2/examples/library.ts), [Telegram integration](https://github.com/va1les/melodicord/blob/dev/v2/examples/telegram.mjs) and [Web API integration](https://github.com/va1les/melodicord/blob/dev/v2/examples/web.mjs). No platform dependencies are required by the core.

## Development

```sh
git clone --branch dev/v2 https://github.com/va1les/melodicord.git
cd melodicord
npm ci
npm test
npm pack
```

Run `npm run typecheck`, `npm test`, `npm run build` and `npm pack --dry-run`. See [contributing](https://github.com/va1les/melodicord/blob/dev/v2/CONTRIBUTING.md), [security](https://github.com/va1les/melodicord/blob/dev/v2/SECURITY.md) and [changes](https://github.com/va1les/melodicord/blob/dev/v2/CHANGELOG.md).

## License

[MIT](LICENSE). External executables have their own licenses.
