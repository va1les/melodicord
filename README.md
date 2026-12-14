# Melodicord

Melodicord searches music metadata, opens local audio and plays tracks in Discord voice channels. The core works without Discord.

## Installation

This README describes the source checkout. The changes are unreleased. To build and test locally, use Node.js 24 LTS (minimum 22.12) and npm.

```sh
npm ci
npm run typecheck
npm test
npm pack
```

Install the resulting archive in your application with `npm install /path/to/melodicord-1.0.3.tgz`. The core has no required npm runtime dependencies. TypeScript applications need Node types, for example `npm install -D @types/node@24`.

Install [FFmpeg](https://ffmpeg.org/download.html) on your PATH for audio. Local lookup uses `ffprobe`, Discord playback uses `ffmpeg` and the manual example uses `ffplay`. Tests use real FFmpeg and ffprobe with generated audio. Spotify lookup alone needs none of these binaries.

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

To hear a file without Discord, run `npm run build` and then `node examples/local.mjs "./music/live/session.flac"` from the checkout.

- `search(query, { limit, market, signal })` returns the first provider's non-empty `Track[]`. Provider errors propagate.
- `localDir` enables lookup by relative filename. Use a dedicated directory containing audio you can share. Absolute paths, traversal and links outside it are rejected. Supported extensions include MP3, FLAC, WAV, M4A, AAC, Ogg, Opus, AIFF, WebM and WMA. Local titles come from filenames.
- `getAudio(track, signal?)` returns a filename and an idempotent async `release()`. The caller owns local files. Streams are cached under `downloadDir` (default `melodicord` in the OS temp directory) until the last user releases them. Queues release their own files.
- Core events are `search(query, tracks)` and `audioReady(track, filename)`.
- Each track has `title`, `artists` and a metadata source `from`. When available, it also carries `id`, `album`, `milliseconds`, formatted `duration`, `releaseDate`, `thumbnail`, `isrc`, `url`, `playlist` and `audio` with its own source and ID.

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

Spotify provides metadata only. Playing a Spotify result requires a separate authorized audio source. There is no automatic matching or YouTube extraction.

### Providers

Pass custom providers in `metadataProviders` and `audioProviders` to either constructor. They run in array order before built-ins. An empty array of results or an undefined audio source lets the next provider try.

- `MetadataProvider.search(query, options)` returns a promise of `TrackOptions[]`.
- `AudioProvider.resolve(track, signal?)` returns a promise of `{ source, id, filename }`, `{ source, id, open }` or `undefined`. Use stable IDs within each source. `open(signal)` returns a promise of a Node readable stream and should respect cancellation. Only return files and streams you have permission to play.

## Discord

Install the optional peers in your bot project. [Discord Voice](https://discord.js.org/docs/packages/voice/stable) includes DAVE support. The queue enables it on join. The example uses the Opus version supported by prism-media 1.3.5.

```sh
npm install discord.js@^14.28.1 @discordjs/voice@^0.19.2 opusscript@0.0.8
```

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
| `queue.play(queryOrTrack, { requestedBy, onTrackDownloadStart })` | Enqueue tracks in call order. Resolves to `{ source, addedTracks, added_tracks }`. Options are optional. |
| `current()`, `size()`, `isEmpty()`, `tracks` | Inspect the queue. Read `track.positionMs` or `track.getCurrentDuration()` for playback position. |
| `skip()`, `skipTo(index)`, `remove(index)`, `shuffle()` | Skip the current track or edit upcoming tracks. Index 0 is current, index 1 is next. |
| `setPaused(boolean)`, `setPause(boolean)`, `seek(seconds)` | Pause, resume or seek within a known duration. Seeking preserves pause. |
| `setVolume(value)`, `setRepeatMode(mode)` | Volume ranges from 0 to 2. Repeat modes are 0 off, 1 current track and 2 queue. |
| `clear()`, `stop()`, `leave()` | Clear cancels pending additions and playback. Stop and leave also disconnect and destroy the queue. |
| `player.destroy()` | Stop every queue and detach the Discord listener. |

Player events include `songAdd`, `songStarted`, `songEnded` (queue, track), `playlistAdd` (queue, playlist with tracks), `playbackError` (queue, error), and `channelEmpty`, `clientDisconnect`, `queueEnd`, `queueDestroyed` (queue).

## Migrating from 1.x

- Use `melodicord/discord` for typed or ESM imports of `Player` and `Queue`. Legacy CommonJS `require('melodicord').Player` and `.Queue` load the integration lazily.
- `search` returns `Track` instances. `name` aliases `title`, and `author` is the optional first artist. `MelodicordSpotifyClient` aliases `Spotify`. Choose a market explicitly.
- Replace direct queue mutation or `add()` with `play(track)`. Use `getAudio()` for file access. `Downloader.downloadTrack()` now takes an audio source and returns a releasable file. HTML search, implicit Spotify-to-YouTube downloads and the old JSON cache have been removed.

## License

[MIT](LICENSE)
