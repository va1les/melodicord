# Melodicord

SoundCloud search, playback, temporary previews and audio export for Node.js. Discord support is optional.

## Run the demo

Use Node.js 22.12 or newer, FFmpeg with ffprobe, and [yt-dlp](https://github.com/yt-dlp/yt-dlp/releases). Add ffplay for preview playback. Install the tools on PATH or configure their paths in a local `.env` using [the example](.env.example). The demo also recognizes yt-dlp in `.cache/tools/`.

```sh
npm ci
npm run diagnose
npm run demo -- --preview --format=m4a
```

On Windows use `npm.cmd` if PowerShell blocks npm.ps1. Enter an artist, song title, `artist - title` or a public SoundCloud track URL. Select the recording by number. Use 0 for another search or a blank query to quit. The demo saves to `./downloads` by default. Omit `--preview` for silent downloads. Use `--debug` for transfer details.

## Search and download

```js
import { Melodicord } from 'melodicord';
import { readFile } from 'node:fs/promises';

const music = new Melodicord();
const tracks = await music.search('Gone Goose', { limit: 8 });
for (const track of tracks) console.log(track.title, track.author?.name, track.duration, track.url);

const [track] = tracks;
if (!track) throw new Error('No matches.');
const file = await music.download(track, {
    output: './downloads',
    format: 'mp3',
    onConflict: 'unique',
    cover: true,
    preview: true,
    async onPreview({ path, milliseconds }) {
        const mp3 = await readFile(path);
        console.log('Preview', milliseconds, mp3.length);
    }
});
console.log(file.path);
```

SoundCloud is the only built-in online catalog. Plain text, `sc:` and `soundcloud:` use the same search. Up to eight results are fetched from public pages, with yt-dlp as a fallback if the search page provides no track links. Successful text searches are cached for 60 seconds per instance, up to 64 queries. Direct links and access checks always fetch fresh metadata. Pass `signal` to cancel search or download. Set `soundCloud: { executable: '/path/to/yt-dlp' }` to use a custom binary.

### Temporary preview

`preview: true` sends the beginning of the incoming transfer to FFmpeg once. The result is a separate 128 kbps MP3 covering the first 30 seconds or the available duration of a shorter track. The engine emits `previewReady(track, { path, milliseconds })` and calls `onPreview` when the clip can be opened. Subscribe before starting the download. Use the callback for concurrent downloads so each handler belongs to one request.

Read the file immediately or return a promise from `onPreview` while playing or sending it. A successful export releases the temporary file once both the transfer and the callback are finished. An async callback does not delay delivery of the full file. Cancellation or a failed transfer can invalidate the clip. Handle errors from your own playback or upload in the callback.

Preview generation is optional and disabled by default. Timing depends on the transfer and container. A short or fast transfer can finish before the clip is ready. Some formats need the whole file to decode, so a preview may be unavailable. Local files skip preview generation. The full file is validated separately. See [SoundCloud download details](docs/soundcloud.md) for access and format checks.

## Local files

Set `localDir` to open a relative filename inside that directory. Use `new Melodicord({ localDir: './music', soundCloud: false })` for offline use. The directory is never indexed. See [local playback](examples/local.mjs). Release the temporary resource returned by `await music.getAudio(track)` with `await resource.release()` in a `finally` block.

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

Except in original mode, metadata defaults to enabled. Artwork is opt-in. The same `Metadata` module reads and patches tags including album artist, release date, disc number, genre and ISRC. Use `releaseDate` for a full date, `genre` or `artist` for one or more strings. Container support varies by field. Legacy ID3v2.2/2.3 writes migrate readable common fields to ID3v2.4. Unrecognized legacy frames may not survive migration.

`cover: true` uses an embedded local cover or artwork from an approved host. For SoundCloud track thumbnails ending in `-large.jpg`, Melodicord tries the original artwork, then the 1080×1080 and 500×500 versions of the same image before falling back to the thumbnail.

You can also supply a file path, Buffer or approved HTTPS URL. JPEG and PNG covers are limited to 5 MiB. Missing covers return `coverError` unless `requireCover: true` is set. Use only artwork you have permission to embed.

The built-in media client checks hosts, resolved public IPs and redirects. To allow other trusted cover domains, pass `coverHosts: ['images.example.org']` to the constructor. Treat local paths, custom providers and configuration as trusted application input. Catalog requests use Node's `fetch`. If your Node version supports [`--use-env-proxy`](https://nodejs.org/learn/http/enterprise-network-configuration), enable it explicitly to use configured environment proxies for catalog requests. The guarded media client connects directly with verified DNS and TLS. An API request succeeding through a proxy does not prove the cover or audio host is reachable.

## Custom providers

Pass custom providers in `metadataProviders` and `audioProviders` to either constructor. Passing either array replaces the default SoundCloud setup. Set `soundCloud: {}` alongside custom providers to include it explicitly. An empty search result or an undefined audio source lets the next provider try. Throw `AudioUnavailableError` from `resolve` or `open` for a missing recording or ambiguous match. Authentication, access denial, network failures, rate limits and cancellation must not be reported as misses.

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

Call `await play(channel, 'Gone Goose - Obviously (Original Mix)')` in your command handler and catch lookup or audio errors. Both leave options default to `true`. The empty-channel timeout is in milliseconds and defaults to zero. With `leaveOnEnd: false`, an exhausted queue stays connected and can play again.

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

Use `melodicord/discord` for typed imports. Legacy CommonJS `require('melodicord').Player` loads Discord lazily.

## License

[MIT](LICENSE)
