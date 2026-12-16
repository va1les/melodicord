# SoundCloud search and artist-file export

Melodicord can find public SoundCloud tracks with `sc:`, `soundcloud:`, or a canonical `https://soundcloud.com/artist/track` URL. These commands do not consult any other catalog.

1. Install Node.js, FFmpeg with libmp3lame, ffprobe, and [yt-dlp](https://github.com/yt-dlp/yt-dlp/releases) for text search. Verify with `node --version`, `ffmpeg -version`, `ffprobe -version` and `yt-dlp --version`. yt-dlp is not required for opening canonical track links.
2. Place yt-dlp on PATH, set `MELODICORD_YTDLP` in `.env` to an absolute executable path, or place a verified binary in the checkout at `.cache/tools/yt-dlp.exe` (Windows) / `.cache/tools/yt-dlp` (Linux). The binary is not bundled or tracked. Use the demo with --check-tools to check versions. The optional MELODICORD_FFMPEG and MELODICORD_FFPROBE variables override the programs found on PATH.
3. Run `npm.cmd run demo` in Windows PowerShell, or `npm run demo` on Linux. Try `sc: newlightchild - roman` or `soundcloud: newlightchild - Let Me Know`. These recordings have no eligible author file in their SoundCloud descriptions. They are reported as such, never replaced with a preview or a remix.
4. To actually get a file, paste [Gone Goose — Obviously (Original Mix)](https://soundcloud.com/gonegoose/obviously-original-mix-free-download-in-description) or [Gone Goose — ALIZÉE (Original Mix)](https://soundcloud.com/gonegoose/alizee-original-mix-free-donwload). Pick a result and confirm with `y`. The console displays the source, license and format, and writes the completed MP3 to `downloads`. Use Ctrl+C to cancel an active operation.

## Which files are eligible?

The adapter only accepts a public SoundCloud track with explicit Creative Commons permission and a single explicit **free download** link published in its description. It supports artist files on approved Dropbox and Incompetech hosts (MP3, AAC/M4A, FLAC, WAV and Ogg/Opus). It rechecks the exact recording and published link before opening; IPs and redirects are guarded by the existing downloader, and the response is checked for its audio signature. The exporter checks duration, writes tags and an approved cover when available, and does not serve a partial file. SoundCloud audio URLs, protected playback, cookies, DRM and borrowed tokens are not used. If SoundCloud has its own Download file button, the console points to the official page, where SoundCloud may require signing in.

If the author file is already MP3 the demo preserves its compressed audio and rewrites metadata when necessary. Other accepted formats are converted to MP3; this mode does not promise a byte-identical original file for non-MP3 inputs. Use or share the file only as the artist's terms allow, with the attribution and source shown in the demo.

## Tool selection

| Project | License | Why used or not |
| --- | --- | --- |
| [yt-dlp](https://github.com/yt-dlp/yt-dlp) | Unlicense source; official Windows bundle GPLv3+ | Separate optional executable for bounded public text search. No audio download flags, bundled binaries or configuration/cookies. |
| [scdl](https://github.com/scdl-org/scdl) | GPL-2.0 | Current major release wraps yt-dlp; unnecessary additional Python CLI layer. |
| [Cobalt](https://github.com/imputnet/cobalt) | AGPL-3.0 repository | A separate self-hosted HTTP service, not an in-process search adapter. |
| [downcloud](https://github.com/yaaaarn/downcloud) | Could not independently verify at current repository | GitHub API returned 404 during verification; no dependency added. |
| [scdlbot](https://scdlbot.readthedocs.io/) | MIT | Telegram bot that already wraps yt-dlp; would bring in an unrelated service and runtime. |

| [soundcloud-api-ts](https://github.com/twin-paws/soundcloud-api-ts) | Public TypeScript client | Registered OAuth; useful for authorized catalog access, but not a source of export rights. |

The SoundCloud adapter is an optional `MetadataProvider` and `AudioProvider`, layered on the existing `searchDownloadable` and `downloadOffer` entry points. No runtime npm package or architectural migration is required. For Linux containers install or mount the three executables in the image and put the program's output on a writable volume; network access to the approved sources is needed. No SoundCloud account is needed for search or the artist's external free files. No Linux/Docker verification is claimed here.
