# Downloading a recording

Install [yt-dlp](https://github.com/yt-dlp/yt-dlp/releases) as a separate executable. Set `MELODICORD_YTDLP` to its absolute path, place a verified binary in `.cache/tools/yt-dlp.exe` on Windows or `.cache/tools/yt-dlp` on Linux, or use PATH. Set `MELODICORD_FFMPEG` and `MELODICORD_FFPROBE` if needed.

```sh
npm run diagnose
npm run demo -- --preview --debug --format=mp3
```

On Windows PowerShell use `npm.cmd` if the execution policy blocks `npm.ps1`. The demo accepts Ctrl+C during an operation. Enter a blank query to exit.

## SoundCloud

`playbackAvailable` reflects the platform's player flag. Use `streamStatus` for the stream route. A `candidate` has a recognized full format. An `unknown` status defers verification until selection. An all-protected or preview-only list has status `protected` or `preview`. A disabled stream is `unavailable`. Mixed lists keep eligible formats. A separate publisher file or enabled original can still be available. Neither the license name nor missing format metadata establishes DRM.

The adapter treats the SoundCloud-specific `cbc-` and `ctr-` protocol prefixes as protected, following [yt-dlp's SoundCloud extractor](https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/soundcloud.py). The extractor can still reject a candidate at selection time. Fresh access checks bypass the search cache. If a previously saved record reports a stream and the latest page shows protection, the SDK rejects it before opening media.

When an application owns the retry loop, disable SDK retries to avoid multiplying attempts. This example checks the structured error in the application's catch block **before** its retry delay.

```js
async function save(music, track, signal, onPreview) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await music.download(track, {
                format: 'mp3', fallback: false, cover: true, preview: 'temporary',
                retries: 0, onPreview, signal
            });
        } catch (error) {
            if (signal.aborted || error?.code === 'DRM_PROTECTED' || error?.retryable === false ||
                error?.code === 'RATE_LIMIT' || attempt >= 2) throw error;
            await new Promise(resolve => setTimeout(resolve, 500));
        }
    }
}
```

The SDK emits the same error through `download:error`. `retryable: false` stops automatic retries for this operation. An absent flag leaves the existing retry policy in effect. A mixed failure can expose `DOWNLOAD_FAILED` with individual causes in `errors`. A temporary alternative can be retried without reopening an already rejected stream. The SDK cannot stop an application from calling `download` again.

Try `sc: newlightchild`, `sc: newlightchild - roman`, `sc: newlightchild - SIGNAL`, `soundcloud: newlightchild - Let Me Know` or a public permalink. Check the URL before selecting one of several uploads. The console shows the available audio route for each result.

1. The SoundCloud provider rechecks the public permalink and recording ID. It distinguishes the original download, previews, protected formats and playback streams. An entry such as `hls_aac_160k` indicates a playback format. Its bitrate says nothing about export permission.
2. The platform-button file path requires an enabled download, remaining downloads and the exact `download` format returned by the extractor. Use this path only with appropriate permission from the service and rightsholder. [SoundCloud's download help](https://help.soundcloud.com/hc/en-us/articles/115003448787-Downloading-tracks) describes account requirements. The [API terms](https://developers.soundcloud.com/docs/api/terms-of-use) restrict caching and persistent storage.
3. For an authorized session, the optional `MELODICORD_SOUNDCLOUD_COOKIES` variable points to a dedicated Netscape-format file outside the repository. Treat it as a secret. yt-dlp can update that file. No browser profile is read. Public stream selection and transfer always run without cookies.
4. The publisher loader checks for a single explicit free download on approved Dropbox or Incompetech hosts under a supported open license. The loaders share one fresh metadata lookup for a download. The publisher checks the declaration again at transfer time and fetches fresh data if the snapshot is at least 60 seconds old. Try [Gone Goose — Obviously](https://soundcloud.com/gonegoose/obviously-original-mix-free-download-in-description).
5. The native loader prefers progressive MP3, then HLS AAC at 160 or 256 kbps, AAC at 96 kbps, then HLS MP3 or Opus. It checks the recording ID and duration and fails on missing fragments. It excludes previews, private pages, DRM and blocked tracks. `downloadAccess: 'public-stream'` describes technical availability. It does not grant rights to save or distribute audio. Use only material you are entitled to save. The `original` output mode preserves the received bytes, which may be a platform transcode. For AAC, `m4a` preserves audio and allows tagging.

Native streaming is enabled by default. Set `soundCloud.native: false` to use yt-dlp for public streams. Disabling the API also disables native media lookup. Native requests use HTTPS, reject redirects and accept media only on subdomains of `sndcdn.com` and `media-streaming.soundcloud.cloud`. Encrypted playlists, missing fMP4 initialization data, untrusted hosts and duration mismatches fail closed. The manifest limit is 1 MiB and the fragment limit is 4 MiB. Transfer byte limits still apply. The SDK can retry a full download with yt-dlp on transport errors, unavailable API or expired CDN access. It never switches sources halfway through playback.

Set `soundCloud.hlsConcurrency` from 1 to 8. Its default follows `soundCloud.concurrentFragments` (8 by default), which controls yt-dlp. `soundCloud.concurrency` caps shared catalog and native media work. `soundCloud.preferProgressive` applies to yt-dlp. The SDK Web API is unofficial and subject to change.

The publisher-file transport checks HTTPS hosts, public IPs and redirects at connection time. External yt-dlp handles its own networking for a fixed set of canonical site URLs. It runs without a shell, user configuration, third-party plugins or a generic extractor. Apply an outbound network policy to the child process in server deployments. Do not let end users supply executable paths, session files or network configuration.
