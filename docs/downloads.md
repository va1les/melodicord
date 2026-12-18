# Downloads and previews

Pass a Track, permalink or identifier such as `id:123` to `client.download`. A text input resolves to the first result. Select an explicit Track when ambiguity matters. `downloadMany` returns files in input order and shares the client's download queue. An error rejects the batch while independent tasks continue. Pass a shared AbortSignal for cancellation.

```js
const controller = new AbortController();
const file = await client.download(track, {
    output: './downloads', filename: 'session', format: 'm4a',
    metadata: true, cover: true, preview: true, signal: controller.signal,
    timeout: 120000, transferTimeout: 60000, maxBytes: 104857600,
    onConflict: 'unique', onTransfer: bytes => console.log(bytes),
    onProgress: stage => console.log(stage),
    onPreview: clip => console.log(clip.path, clip.milliseconds)
});
console.log(file.path, file.audio, file.attempts, file.coverError);
```

The filename is a base name without extension. Output paths are trusted application configuration. The default conflict policy is `error`. Use `unique` for a numeric suffix or `overwrite` for explicit replacement after validation. Exclusive publication uses a hard link on the target filesystem. `fallback: false` restricts attempts to the origin and unnamed resolvers. `searchDownloadable` and `downloadOffer` bind an offer to one provider and recording in the current client. Offers expire when the provider is removed or disabled.

`format` accepts mp3, wav, flac, m4a, aac, ogg, opus, original or auto. The default is mp3. Use `auto` to remux AAC to M4A, MP3 to MP3 and Opus to Ogg Opus. Other codecs are converted to MP3. In auto mode bitrate applies only to conversion. Original preserves the verified input when no tags or cover are requested. Compatible streams can be remuxed. The default encoding rate is 192 kbps for lossy output. A higher bitrate cannot restore lost detail. The SDK fully decodes the input and compares duration to the reference when available. For supported streams FFmpeg decodes during transfer. Copy mode checks remux progress and reads back the tagged container for duration and codec, falling back to ffprobe when needed. Local and seek-dependent files retain file validation. Converted output is decoded again by default. Set `verifyEncoded: false` to use only an output probe, which cannot detect every corrupted frame. Without trusted duration or checksum data, successful decoding alone cannot prove completeness. A preview is never counted as a complete transfer.

## Preview lifecycle

Use `await client.preview(track, { signal, previewFormat: 'mp3' })` for a standalone SoundCloud clip. It returns `{ path, milliseconds }` and emits `previewReady`. Native HLS validates the full manifest and requests the initialization fragment plus enough segments for the first 30 seconds. Progressive MP3 reads a bounded prefix. `previewFormat: 'auto'` can copy AAC into M4A. A legacy stream may transfer additional data before FFmpeg stops.

Simultaneous requests for the same recording and format share work. Cancelling one caller leaves the others running. Preview files live in the storage directory for `storage.ttl` milliseconds (one hour by default) or until disposal. Copy the file before then if you need longer retention and have permission. This method never starts a player.

`preview: true` creates `Artist - Title (preview).mp3` alongside the download with a unique suffix if needed. FFmpeg reads the same stream once. The 128 kbps clip contains up to 30 seconds. `previewReady` and `onPreview` receive a readable file as soon as possible. `file.preview` references the saved clip. Preview failure appears in attempts. Very fast transfers or non-streamable containers can delay or prevent preview delivery. A failed transfer can invalidate a previously announced clip.

`preview: 'temporary'` creates a disposable clip. Return a promise from `onPreview` to keep it through an upload. The complete download does not wait for that promise. Handle callback errors in the application. For a local file or custom timing and encoding, use `client.audio.preview`.

`getAudio` returns a temporary resource with `filename` and `release()`. Call release in a finally block. `resolveAudio` accepts playback, cache or export as purpose. `getPlayback` returns a resource or readable, never a player. Close streams and release files promptly.
