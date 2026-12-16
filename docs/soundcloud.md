# Downloading a recording

Install [yt-dlp](https://github.com/yt-dlp/yt-dlp/releases) as a separate executable. Set `MELODICORD_YTDLP` to its absolute path, place a verified binary in `.cache/tools/yt-dlp.exe` on Windows or `.cache/tools/yt-dlp` on Linux, or use PATH. Set `MELODICORD_FFMPEG` and `MELODICORD_FFPROBE` if needed.

```sh
npm run diagnose
npm run demo -- --debug --format=mp3
```

On Windows PowerShell use `npm.cmd` if the execution policy blocks `npm.ps1`. The demo accepts Ctrl+C during an operation. Enter a blank query to exit.

## SoundCloud

Try `sc: newlightchild`, `sc: newlightchild - roman`, `sc: newlightchild - SIGNAL`, `soundcloud: newlightchild - Let Me Know` or a public permalink. Check the URL before selecting one of several uploads. The console displays the metadata provider separately from the available audio.

1. The SoundCloud provider rechecks the public permalink and recording ID. It distinguishes the original download, previews, protected formats and playback streams. An entry such as `hls_aac_160k` indicates a playback format. Its bitrate says nothing about export permission.
2. The native file path requires an enabled download, remaining downloads and the exact `download` format returned by the extractor. Use this path only with appropriate permission from the service and rightsholder. [SoundCloud's download help](https://help.soundcloud.com/hc/en-us/articles/115003448787-Downloading-tracks) describes account requirements. The [API terms](https://developers.soundcloud.com/docs/api/terms-of-use) restrict caching and persistent storage.
3. For an authorized session, the optional `MELODICORD_SOUNDCLOUD_COOKIES` variable points to a dedicated Netscape-format file outside the repository. Treat it as a secret. yt-dlp can update that file. No browser profile is read. Public stream selection and transfer always run without cookies.
4. The publisher loader checks for a single explicit free download on approved Dropbox or Incompetech hosts under a supported open license. It rechecks the declaration at transfer time. Try [Gone Goose — Obviously](https://soundcloud.com/gonegoose/obviously-original-mix-free-download-in-description).
5. If a full public stream is available, the stream loader selects the highest reported audio bitrate, checks the exact recording ID and duration, and fails on missing fragments. It excludes previews, private pages, DRM and blocked tracks. `downloadAccess: 'public-stream'` describes technical availability. It does not grant rights to save or distribute audio. Use only material you are entitled to save. The `original` output mode preserves the received bytes, which may be a platform transcode. For AAC, `m4a` preserves audio and allows tagging.
6. If those routes fail, the resolver checks other configured catalogs. An alternate source supplies its own license. A denied or ambiguous match is reported, and no unrelated recording is selected.

## Other sources

| Source | Available route |
| --- | --- |
| Bandcamp | Paste a canonical [track URL](https://benprunty.bandcamp.com/track/lanius-battle). The provider uses explicit free download formats. It prefers a compatible download such as MP3 320 for MP3 export and lossless FLAC for original mode. Store previews and purchases are excluded. There is no Bandcamp text search. |
| Internet Archive | Use `ia: artist - title`, an item link or an exact file URL. The adapter checks original files, restriction flags and CC0 or CC BY terms. With a published SHA-1 it can use yt-dlp first, then guarded HTTPS. Both transfers verify the hash when present. Text discovery is limited to the netlabels collection. |
| Audius | Use `audius: artist - title` or `audius:jaKgV`. The adapter requires availability, explicit download permission, positive download access and no gate or conditions. Only the download endpoint and approved validator hosts are used. |
| Jamendo | The provider checks [download permission](https://developer.jamendo.com/v3.0/tracks) separately for each file. MP3 export prefers the service's MP3 file. Other formats prefer FLAC. |
| Artist catalog | Configure `DirectAudio` with approved HTTPS files or full-length audio streams that the publisher permits you to save. The demo reads a JSON array from the local path specified by `MELODICORD_DIRECT_CATALOG`. Use `direct: artist - title` or paste a registered URL. |
| Local and OpenSubsonic | Use a relative filename in your library or an account with download permission. |
| iTunes, Spotify, MusicBrainz | Use the selected metadata as the matching reference. The resolver checks other sources for audio. |

Example entry for a trusted artist catalog, with duration in milliseconds:

```json
[
    {
        "artist": "Kevin MacLeod",
        "title": "Sneaky Snitch",
        "milliseconds": 136552,
        "url": "https://incompetech.com/music/royalty-free/mp3-royaltyfree/Sneaky%20Snitch.mp3",
        "license": "https://creativecommons.org/licenses/by/4.0/"
    }
]
```

Keep these URLs public and free of credentials. The Node media transport checks HTTPS hosts, public IPs and redirects at connection time. External yt-dlp handles its own networking for a fixed set of canonical site URLs. It runs without a shell, user configuration, third-party plugins or a generic extractor. Apply an outbound network policy to the child process in server deployments. Do not let end users supply executable paths, session files or catalog configuration.

## Public adapter and extension points

```js
import { YtDlp } from 'melodicord';

const yt = new YtDlp({ executable: 'yt-dlp' });
console.log(await yt.diagnose());
const rows = await yt.search('Kevin MacLeod Sneaky Snitch', { limit: 3 });
if (rows[0]?.webpage_url) console.log(await yt.inspect(rows[0].webpage_url));
```

`inspect` exposes format IDs, extensions, available bitrates and kinds. For a known authorized file, `yt.openDownload(url, id, signal, report?)` returns a readable stream. Consume or destroy it. Use `music.download` for the integrated limits, matching, progress, conversion, tags, validation and cleanup. `yt.update(signal?)` explicitly requests an update of the standalone binary.

Register a named `MetadataProvider` and `AudioProvider` with the same name for automatic matching. A provider can implement `loaders(track, format)` returning ordered `{ name, resolve(signal, report) }` entries for export. Without it the engine uses `resolve(track, signal, 'export')`. A link-only provider can set `linkOnly = true`. Custom providers must validate permission, the returned ID and their network destinations. Return `streamOnly: true` for playback-only streams.

## Tool selection

| Source reviewed | Decision |
| --- | --- |
| [yt-dlp SoundCloud](https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/soundcloud.py), [Bandcamp](https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/bandcamp.py), [Archive](https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/archiveorg.py) | The extractors distinguish native downloads, free formats and original files. The adapter selects explicit formats and checks process exit even after receiving bytes. |
| [scdl](https://github.com/scdl-org/scdl/blob/master/scdl/scdl.py) | Wraps yt-dlp with format filters, playlists and CLI error handling. Direct use of yt-dlp avoids another Python application. |
| [scdloader](https://github.com/yurisum/scdloader/blob/master/scdl.py) | Uses best-audio selection, FFmpeg extraction and MP3 tagging. Melodicord needs a source-specific permission check before choosing a format. |
| [cobalt](https://github.com/imputnet/cobalt/blob/main/api/src/processing/services/soundcloud.js) | Resolves transcodings and reports regional, paid and empty results. A separate service and its streaming policy are unnecessary here. |
| [Audius extractor](https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/audius.py) and [Audius developer API](https://docs.audius.org/developers/introduction/overview/) | The extractor targets streaming. The adapter uses the API's download authorization and file endpoint. |
