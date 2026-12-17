# Changes

## 2.0.0

- Added SoundCloud artist, album and playlist search, ordered collection pages and optional release lookup by track ID.
- Extended Track metadata and added a web JSON representation that excludes local filenames and audio transport details.
- Shared concurrent SoundCloud catalog reads and exposed permanent stream failures through structured errors.
- Preserved mixed SoundCloud set search and lazy collection pages, isolated temporary HLS files and fixed preview backpressure.
- Replaced platform-specific voice integration with a standalone TypeScript SDK.
- Added SoundCloud and local catalog providers, a registry for application adapters and explicit search controls.
- Added verified exports, silent preview files, typed editing operations, artwork and metadata updates.
- Added local collections, storage policies, cancellable tasks and client diagnostics.

This is a breaking API migration. The old implementation is available on [v1/old](https://github.com/va1les/melodicord/tree/v1/old). Use Node.js 22.12 or later. Replace Discord-specific imports with the SDK modules used by your application. Playback and voice connections belong to the host application. The SDK queue schedules tasks and does not manage a voice channel.
