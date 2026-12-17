# Changes

## Unreleased v2

- Added SoundCloud artist, album and playlist search, ordered collection pages and optional release lookup by track ID.
- Extended Track metadata and added a web JSON representation that excludes local filenames and audio transport details.

- Replaced platform-specific voice integration with a standalone TypeScript SDK.
- Added SoundCloud and local catalog providers, a registry for application adapters and explicit search controls.
- Added verified exports, silent preview files, typed editing operations, artwork and metadata updates.
- Added local collections, storage policies, cancellable tasks and client diagnostics.

This is a breaking API migration. The old implementation is available on [v1/old](https://github.com/va1les/melodicord/tree/v1/old). The manifest version stays unchanged pending release approval.
