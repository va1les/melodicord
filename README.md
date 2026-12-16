# Melodicord

Melodicord searches catalogs, matches recordings across sources, downloads authorized audio and verifies the exported files. Discord playback is optional.

## Installation

This README describes the source checkout. The changes are unreleased. To build and test locally, use Node.js 24 LTS (minimum 22.12) and npm.

**Windows PowerShell:** use `npm.cmd` for every npm command if PowerShell blocks `npm.ps1`. The Windows launcher works without changing your execution policy.

```powershell
npm.cmd ci
npm.cmd run typecheck
npm.cmd test
npm.cmd pack
```

On macOS, Linux or in Windows Command Prompt:

```sh
npm ci
npm run typecheck
npm test
npm pack
```

Install the resulting archive in your application with `npm install /path/to/melodicord-1.0.3.tgz`. The version stays at 1.0.3 until release. The core uses `music-metadata` and `ipaddr.js`. TypeScript applications need Node types, for example `npm install -D @types/node@24`.

Put [FFmpeg](https://ffmpeg.org/download.html) with libmp3lame and `ffprobe` on PATH for audio, cover verification and tests. The standalone playback example also needs `ffplay`. Online metadata search needs none of these binaries.

## Console demo

In **Windows PowerShell**, open the repository root and run:

```powershell
npm.cmd ci
npm.cmd run demo
```

Run `ci` on first setup or when the lockfile changes. On macOS, Linux or in Command Prompt, use `npm ci` and `npm run demo` instead. The demo builds the package and starts [examples/search.mjs](examples/search.mjs).

The demo starts in **downloadable files** mode. Spotify and MusicBrainz cards do not count as files. No API keys are needed:

1. Enter `Спутник - волк` for a full, CC0 MP3 from Internet Archive, or `incompetech: Sneaky Snitch` for the full CC BY 4.0 recording.
2. Select a number to start an export to `./downloads`. For multiple offers choose a specific file or enter 0 for automatic matching. Existing filenames get a numeric suffix.
3. To check a track that is not available for export, use `all: Artist - Title`. For example, `all: NEWLIGHTCHILD - Rider` is a catalog search, not a promise of a file. You can also search one catalog with `musicbrainz:` or `spotify:`. A relative filename, e.g. `session.flac`, stays local.
4. Enter `0` to search again or submit an empty query to exit.

A downloadable file, a store page, streaming audio and a metadata-only record are different results. Melodicord does not export previews or replace an unavailable original with a cover or remix. The Internet Archive adapter searches for releases and checks individual audio files; items without recognized open download permission are excluded. Incompetech is a separate catalog by Kevin MacLeod, not an all-music catalog. Keep the creator, source link and license attribution when using a track. The demo needs `ffmpeg` and `ffprobe` on PATH for audio export.

For optional settings, copy [.env.example](.env.example) to `.env` only if you do not already have one. Leave keys blank for sources you do not use. Never commit or share the `.env` file. Jamendo needs `JAMENDO_CLIENT_ID`; Spotify requires both client credentials and a suitable account, and still supplies only metadata.

`itunes: Artist - Title` looks up Apple storefront links only; nothing is purchased and no preview is saved. Set `ITUNES_COUNTRY` to a two-letter storefront country or `off` to disable those lookups. A listing does not prove a user's access or payment options.

`OpenSubsonic` is an optional adapter for a library you control or your own collection on a compatible service. For the demo, set `OPEN_SUBSONIC_URL` to a trusted HTTPS server and supply `OPEN_SUBSONIC_API_KEY` or `OPEN_SUBSONIC_USERNAME` and `OPEN_SUBSONIC_PASSWORD`. Then use `subsonic: Artist - Title`. The server must support search and authorized original downloads. It is not a public catalog, and the Bandcamp beta was not tested with an account.

### SoundCloud

Use `sc: Artist - Title`, `soundcloud: Artist - Title` or a public SoundCloud track URL. Selecting a result checks the original file, publisher link and highest-bitrate full public stream for that exact recording before matching other sources. Try `sc: newlightchild` and select a song by number. The default output is MP3. Use `npm run demo -- --format=m4a` to keep AAC audio without re-encoding. See the [download guide](docs/soundcloud.md) for access requirements and limitations.

Run `npm run diagnose` to check the executables, extractor list and live searches. It exits with a nonzero status if a configured check fails. Use `npm run demo -- --debug --format=flac` to see attempts, formats and transfer progress. For a standalone yt-dlp release, `npm run update:yt-dlp` explicitly invokes its built-in updater. Use the original package manager for package-managed copies.

### Automatic downloads

```js
import { Melodicord, SoundCloud, Bandcamp, Audius, Incompetech, InternetArchive } from 'melodicord';

const sc = new SoundCloud({ executable: process.env.MELODICORD_YTDLP || 'yt-dlp' });
const providers = [sc, new Incompetech(), new InternetArchive(sc.ytDlp), new Audius(), new Bandcamp(sc.ytDlp)];
const music = new Melodicord({ metadataProviders: providers, audioProviders: providers });
const [track] = await music.search('sc: Kevin MacLeod - Sneaky Snitch');
if (!track) throw new Error('No track found.');
const saved = await music.download(track, {
    output: './downloads', format: 'mp3', onConflict: 'unique', cover: true,
    signal: AbortSignal.timeout(120000),
    onDebug: event => console.log(event.provider, event.loader, event.status, event.message),
    onTransfer: bytes => console.log(bytes),
    onProgress: stage => console.log(stage)
});
console.log(saved.path, saved.audio, saved.milliseconds, saved.attempts);
```

`download` checks the selected provider first. A failed transfer, checksum mismatch, decoding error, preview or duration mismatch releases the temporary input and advances to the next loader. Matching other catalogs requires artist, title, version compatibility and measured duration. A matching ISRC adds evidence. The selected track supplies the tags. The actual source, ID, public link and license are in `saved.audio`. Review the license before using or sharing a file.

The result includes the ordered `attempts`. For multiple failures, catch `DownloadError` and inspect `attempts` and `errors`. A single failure retains its original error. Network and access errors are also reported via `providerError`. Aborting the operation stops all attempts. Output errors such as a full disk or duplicate path are terminal. Set `fallback: false` to skip other catalogs. Local tracks stay local. For a strictly bound selection use `downloadOffer`.

## Core

```js
import { Melodicord } from 'melodicord';

const music = new Melodicord({ localDir: './music' });
const [track] = await music.search('live/session.flac');
if (!track) throw new Error('No matching track');

const file = await music.getAudio(track);
try {
    console.log(track.title, track.duration, file.filename);
} finally {
    await file.release();
}
```

To hear a file without Discord, run `npm run build` (`npm.cmd run build` in PowerShell) and then `node examples/local.mjs "./music/live/session.flac"` from the checkout.

- `localDir` enables lookup by relative filename. Use a dedicated directory containing audio you can share. Absolute paths, traversal and links outside it are rejected. MP3, FLAC, WAV, M4A, AAC, Ogg and Opus support text lookup by filename and tags. AIFF, WebM and WMA also support lookup by relative path.
- `getAudio(track, signal?)` returns a filename and an idempotent async `release()`. The caller owns local files. Only file-capable sources are cached under `downloadDir` (default `melodicord` in the OS temp directory) until the last user releases them. Queues release their own files. `getPlayback(track, signal)` returns either a releasable file or a Node readable for streaming-only sources; consume or destroy that stream instead of saving it.
- Core events are `search(query, tracks)`, `providerError(name, error)` and `audioReady(track, filename)`.
- Tracks have a `title`, `artists`, metadata source `from` and provider `ids`. Optional fields include `id`, `mbid`, `releaseMbid`, `album`, `albumArtist`, `trackNumber`, `discNumber`, `milliseconds`, `duration`, `releaseDate`, `genres`, `version`, `thumbnail`, `isrc`, `url`, `license`, `playbackAvailable`, `downloadAllowed`, `playlist` and the resolved `audio` source.

## Search and matching

```js
import { Melodicord } from 'melodicord';

const music = new Melodicord({
    musicBrainz: { appName: 'MyMusicApp', version: '1.0', contact: 'https://example.org/contact' },
    jamendo: { clientId: process.env.JAMENDO_CLIENT_ID }
});

const tracks = await music.search('Artist - Title', {
    providers: ['musicbrainz', 'jamendo'], limit: 10, deduplicate: true
});
for (const { provider, error } of tracks.errors) console.warn(provider, error.message);
for (const track of tracks) console.log(track.title, track.from, track.url);
```

By default, search tries providers in order until one returns results. Select a single source with `providers: 'spotify'`, an ordered set with an array, or every configured source with `mode: 'all'`. Arrays default to all selected providers. Set `mode: 'first'` to use fallback order. Both `mode: 'all'` and explicit `local` selection include text search directly under `localDir`. The default sequential search still uses local files only by relative filename.

Combined text results alternate between providers up to `limit`, respecting each provider's page size. Duplicate ISRCs or source IDs are filtered by default. Album and playlist queries return a separate ordered collection, including repetitions, without the text limit. First-mode errors propagate. Combined search exposes partial failures in `tracks.errors` and rejects if failures leave no results. Pass `signal` to cancel.

### Search for full files

```js
import { Incompetech, InternetArchive, Melodicord } from 'melodicord';

const providers = [new InternetArchive(), new Incompetech()];
const music = new Melodicord({ metadataProviders: providers, audioProviders: providers });
const results = await music.searchDownloadable('Спутник - волк', { limit: 5 });
const result = results.find(item => item.offers.length);
if (!result) throw new Error('No full file found');

// In an app, choose the exact offer after showing its source and license.
const file = await music.downloadOffer(result.offers[0], {
    output: './downloads', verifyDuration: true, onConflict: 'unique'
});
console.log(file.path);
```

Use `results.errors` to distinguish an offline source from a genuine miss. Download offers belong to the `Melodicord` instance that produced them. Keep the original offer until selection. On export the selected source and ID are rechecked. This path never switches providers. Use `search` and `download` for automatic alternatives, including records that have no initial offer.

### MusicBrainz

Use your application's name, version and public URL or email in the User-Agent. Each client serializes requests at [one per second](https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting). Reuse it across requests. Search accepts text, `isrc:GBAHT1600302`, a recording MBID, or a recording or release URL. `music.musicBrainz.getRecording(mbid)` returns one track and `getRelease(mbid)` returns album tracks with disc and track positions. If several releases exist, no particular album or cover is assumed. [MusicBrainz API](https://musicbrainz.org/doc/MusicBrainz_API)

### Jamendo

Search using text, a Jamendo track URL or `jamendo:12345`. `music.resolveAudio(track, 'playback')` checks the playback source. Use `'export'` to check the download source. For recordings from other catalogs, `music.candidates(track, 'jamendo')` returns ranked candidates. `Matcher.rank(track, candidates)` and `Matcher.match(track, candidates)` also work offline.

Matching compares ISRC, normalized title, primary artist, duration, album and version. Automatic selection needs at least 90 out of 100 and a lead of at least 10 points over the runner-up. For example, 95 versus 90 is ambiguous. Incompatible versions and weak matches are rejected. The matching score is a heuristic.

Jamendo exposes separate [stream and download URLs](https://developer.jamendo.com/v3.0/tracks). Treat the operations separately:

- **Playback:** the queue pipes `audio` directly into FFmpeg. It does not write a playback file. Seek and repeat open a fresh stream. The artist's download flag is not a streaming flag.
- **Temporary file:** `getAudio()` requests `'cache'`. Melodicord conservatively requires the same permission as a download, uses `audiodownload` and removes the cache file on the last release. Release it promptly; do not build offline access around a cache.
- **Export:** `download()` is an explicit, permanent operation. The provider rechecks `audiodownload_allowed === true` and requires an `audiodownload` URL. It never substitutes the stream. See [download permissions](https://developer.jamendo.com/v3.0/tracks/file).
- **Redistribution:** a download flag does not authorize redistribution, public playback or commercial use. Check the individual license, credit the artist and Jamendo, and link to the original track. Follow [Jamendo API terms §§3–4](https://devportal.jamendo.com/api_terms_of_use), including limits on caching, offline access and commercial applications. The demo does not grant any rights.

## Formats, validation and tags

```js
const saved = await music.download(track, {
    output: './downloads', format: 'mp3', bitrate: 320, metadata: true, cover: true
});
console.log(saved.path, saved.size, saved.audio, saved.coverError);

await music.metadata.write(saved.path, {
    title: 'Весна', artist: ['Свет', 'Étoile'], year: 2026,
    album: 'Небо', trackNumber: 1, cover: './cover.jpg'
});
console.log(await music.metadata.read(saved.path));
// To clear ID3 tags explicitly, use await music.metadata.remove(saved.path).
```

`format` accepts `mp3` (default), `wav`, `flac`, `m4a`, `aac`, `ogg`, `opus` and `original`. Original mode copies the verified input byte for byte unless tagging or artwork is explicitly requested. It returns the actual extension. Other formats reuse compatible audio when possible. Setting an explicit bitrate requests encoding for lossy output. The default lossy encoder rate is 192 kbps. A higher target bitrate cannot restore lost detail. Use an FFmpeg build with the encoders you need, including libmp3lame, libopus and libvorbis.

Both the input and final file pass ffprobe and a full decode before publication. The validator compares the decoded duration to the expected duration with 2% tolerance bounded to 150–3000 ms. Without a trusted reference, decoding alone cannot prove a recording is complete. The old `verifyDuration` flag is retained for compatibility. `probeAudio(path, signal?)` and `validateAudio(path, expectedMs, signal)` are also exported.

Set `onConflict` to `'error'` (default, `EEXIST`), `'unique'` (numeric suffix) or `'overwrite'` (explicit replacement only after processing succeeds). The first two policies use atomic hard links and require a supporting filesystem. Overwrite uses a same-directory rename and refuses to replace the input itself. Temporary inputs are released automatically. Defaults are 120000 ms total `timeout`, 60000 ms `transferTimeout` per loader and 100 MiB `maxBytes` for input and output.

Set `verifyDuration: true` to reject corrupt or truncated output and compare the saved audio with the expected recording duration, when known. The console demo enables it for downloads.

Except in original mode, metadata defaults to enabled. Artwork is opt-in. The same `Metadata` module reads and patches tags including album artist, release date, disc number, genre and ISRC. Use `releaseDate` for a full date, `genre` or `artist` for one or more strings. Container support varies by field. Legacy ID3v2.2/2.3 writes migrate readable common fields to ID3v2.4. Unrecognized legacy frames may not survive migration.

`cover: true` uses a specific [Cover Art Archive release](https://musicbrainz.org/doc/Cover_Art_Archive/API), an embedded local cover or artwork from an approved host. For SoundCloud track thumbnails ending in `-large.jpg`, Melodicord tries the original artwork, then the 1080×1080 and 500×500 versions of the same image before falling back to the thumbnail. Spotify thumbnails are excluded from automatic embedding.

You can also supply a file path, Buffer or approved HTTPS URL. JPEG and PNG covers are limited to 5 MiB. Missing covers return `coverError` unless `requireCover: true` is set. Use only artwork you have permission to embed.

The built-in media client checks hosts, resolved public IPs and redirects. Jamendo audio is restricted to Jamendo hosts. To allow other trusted cover domains, pass `coverHosts: ['images.example.org']` to the constructor. Treat local paths, custom providers and configuration as trusted application input. Catalog requests use Node's `fetch`. If your Node version supports [`--use-env-proxy`](https://nodejs.org/learn/http/enterprise-network-configuration), enable it explicitly to use configured environment proxies for catalog requests. The guarded media client connects directly with verified DNS and TLS; an API request succeeding through a proxy does not prove the cover or audio host is reachable.

### Spotify

```js
import { Melodicord } from 'melodicord';

const music = new Melodicord({
    spotifyClient: {
        clientId: process.env.SPOTIFY_CLIENT_ID,
        clientSecret: process.env.SPOTIFY_CLIENT_SECRET,
        market: 'GB'
    }
});

const tracks = await music.search('Miles Davis', { limit: 5 });
for (const track of tracks) console.log(track.title, track.url);
```

Keep [client credentials](https://developer.spotify.com/personal/documentation/web-api/concepts/client-credentials-flow) on the server. Set your own market. No country is assumed, and without one Spotify may mark content unavailable. Text search requests one track by default. Spotify track, album and playlist URLs and URIs are supported. Collections follow all available pages. Missing, local and unavailable Spotify entries are skipped.

Access depends on the app's [API tier and playlist permissions](https://developer.spotify.com/personal/documentation/web-api/references/changes/december-2026). Artist top tracks and user authorization are unsupported. HTTP failures raise `SpotifyError` with `status` and optional `retryAfter` in seconds. A 401 triggers one token refresh. Short [rate limits](https://developer.spotify.com/personal/documentation/web-api/concepts/rate-limits-personal) with Retry-After up to 30 seconds are retried once. Quota errors propagate immediately.

Spotify provides metadata only. Playing a Spotify result requires a separate authorized audio source. There is no YouTube extraction.

### Providers

Pass custom providers in `metadataProviders` and `audioProviders` to either constructor. They run in array order before built-ins. An empty search result or an undefined audio source lets the next provider try. Throw `AudioUnavailableError` from `resolve` or `open` for a missing recording or ambiguous match. Authentication, access denial, network failures, rate limits and cancellation must not be reported as misses: they stop the operation.

- `MetadataProvider.search(query, options)` returns a promise of `TrackOptions[]`. Specify `name` for explicit selection.
- `AudioProvider.resolve(track, signal?, purpose?)` returns a promise of `{ source, id, filename }`, `{ source, id, open }` or `undefined`. Check permission for `'playback'`, `'cache'` and `'export'` independently. Return `streamOnly: true` for a playback stream that must not be cached or exported. Use stable IDs within each source. `open(signal)` returns a promise of a Node readable stream and should respect cancellation. Custom providers must enforce their own network policy.

## Discord

Install the optional peers in your bot project. [Discord Voice](https://discord.js.org/docs/packages/voice/stable) includes DAVE support. The queue enables it on join. The example uses the Opus version supported by prism-media 1.3.5.

```sh
npm install discord.js@^14.28.1 @discordjs/voice@^0.19.2 opusscript@0.0.8
```

In PowerShell use `npm.cmd install` with the same arguments.

Use a client with the Guilds and GuildVoiceStates intents and a bot with Connect and Speak permissions. In a CommonJS bot with an existing client and a voice channel:

```js
const { Player } = require('melodicord/discord');

client.player = new Player(client, {
    localDir: './music',
    leaveOnEnd: false,
    leaveOnEmpty: true,
    timeout: 30000
});

client.player.on('songStarted', (queue, track) => console.log(track.title));
client.player.on('playbackError', (queue, error) => console.error(error));

async function play(channel, query) {
    const guildId = channel.guild.id;
    const queue = client.player.getQueue(guildId) ?? client.player.createQueue(guildId);
    if (!queue.connection) await queue.join(channel);
    return queue.play(query);
}
```

Call `await play(channel, 'live/session.flac')` in your command handler and catch lookup or audio errors. Both leave options default to `true`. The empty-channel timeout is in milliseconds and defaults to zero. With `leaveOnEnd: false`, an exhausted queue stays connected and can play again.

| API | Behavior |
| --- | --- |
| `player.search()`, `player.core` | Search with the same options as the core or access the core directly. |
| `player.createQueue(guildId, { data })`, `getQueue(guildId)`, `deleteQueue(guildId)` | Create or reuse a queue, look it up, or stop it. A missing lookup returns null. |
| `queue.play(queryOrTrack, { search, requestedBy, onTrackDownloadStart })` | Queue the first text result, an explicit track or a whole collection. Pass core search options in `search`. Resolves to `{ source, addedTracks, added_tracks }`. |
| `current()`, `size()`, `isEmpty()`, `tracks` | Inspect the queue. Read `track.positionMs` or `track.getCurrentDuration()` for playback position. |
| `skip()`, `skipTo(index)`, `remove(index)`, `shuffle()` | Skip the current track or edit upcoming tracks. Index 0 is current, index 1 is next. |
| `setPaused(boolean)`, `setPause(boolean)`, `seek(seconds)` | Pause, resume or seek within a known duration. Seeking preserves pause. |
| `setVolume(value)`, `setRepeatMode(mode)` | Volume ranges from 0 to 2. Repeat modes are 0 off, 1 current track and 2 queue. |
| `clear()`, `stop()`, `leave()` | Clear cancels pending additions and playback. Stop and leave also disconnect and destroy the queue. |
| `player.destroy()` | Stop every queue and detach the Discord listener. |

The queue prepares only the current track. Unavailable playlist items emit `playbackError` and playback advances. Skipping, clearing or stopping cancels pending preparation.

Player events include `songAdd`, `songStarted`, `songEnded` (queue, track), `playlistAdd` (queue, playlist with tracks), `playbackError` (queue, error), and `channelEmpty`, `clientDisconnect`, `queueEnd`, `queueDestroyed` (queue).

## Migrating from 1.x

- Use `melodicord/discord` for typed or ESM imports of `Player` and `Queue`. Legacy CommonJS `require('melodicord').Player` and `.Queue` load the integration lazily.
- `search` returns `Track` instances. `name` aliases `title`, and `author` is the optional first artist. `MelodicordSpotifyClient` aliases `Spotify`. Choose a market explicitly.
- Replace direct queue mutation or `add()` with `play(track)`. Use `getAudio()` for file access. `Downloader.downloadTrack()` now takes an audio source and returns a releasable file. HTML search, implicit Spotify-to-YouTube downloads and the old JSON cache have been removed.

## License

[MIT](LICENSE)
