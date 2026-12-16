# Downloading a recording

Install [yt-dlp](https://github.com/yt-dlp/yt-dlp/releases) as a separate executable. Set `MELODICORD_YTDLP` to its absolute path, place a verified binary in `.cache/tools/yt-dlp.exe` on Windows or `.cache/tools/yt-dlp` on Linux, or use PATH. Set `MELODICORD_FFMPEG` and `MELODICORD_FFPROBE` if needed.

```sh
npm run diagnose
npm run demo -- --preview --debug --format=mp3
```

On Windows PowerShell use `npm.cmd` if the execution policy blocks `npm.ps1`. The demo accepts Ctrl+C during an operation. Enter a blank query to exit.

## SoundCloud

Try `sc: newlightchild`, `sc: newlightchild - roman`, `sc: newlightchild - SIGNAL`, `soundcloud: newlightchild - Let Me Know` or a public permalink. Check the URL before selecting one of several uploads. The console shows the available audio route for each result.

1. The SoundCloud provider rechecks the public permalink and recording ID. It distinguishes the original download, previews, protected formats and playback streams. An entry such as `hls_aac_160k` indicates a playback format. Its bitrate says nothing about export permission.
2. The native file path requires an enabled download, remaining downloads and the exact `download` format returned by the extractor. Use this path only with appropriate permission from the service and rightsholder. [SoundCloud's download help](https://help.soundcloud.com/hc/en-us/articles/115003448787-Downloading-tracks) describes account requirements. The [API terms](https://developers.soundcloud.com/docs/api/terms-of-use) restrict caching and persistent storage.
3. For an authorized session, the optional `MELODICORD_SOUNDCLOUD_COOKIES` variable points to a dedicated Netscape-format file outside the repository. Treat it as a secret. yt-dlp can update that file. No browser profile is read. Public stream selection and transfer always run without cookies.
4. The publisher loader checks for a single explicit free download on approved Dropbox or Incompetech hosts under a supported open license. It rechecks the declaration at transfer time. Try [Gone Goose — Obviously](https://soundcloud.com/gonegoose/obviously-original-mix-free-download-in-description).
5. If a full public stream is available, the stream loader selects the highest reported audio bitrate, checks the exact recording ID and duration, and fails on missing fragments. It excludes previews, private pages, DRM and blocked tracks. `downloadAccess: 'public-stream'` describes technical availability. It does not grant rights to save or distribute audio. Use only material you are entitled to save. The `original` output mode preserves the received bytes, which may be a platform transcode. For AAC, `m4a` preserves audio and allows tagging.

The Node media transport checks HTTPS hosts, public IPs and redirects at connection time. External yt-dlp handles its own networking for a fixed set of canonical site URLs. It runs without a shell, user configuration, third-party plugins or a generic extractor. Apply an outbound network policy to the child process in server deployments. Do not let end users supply executable paths, session files or network configuration.
