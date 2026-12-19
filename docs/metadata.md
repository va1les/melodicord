# Metadata and artwork

Use `Metadata` from `melodicord/metadata` and `Artwork` from `melodicord/artwork` independently. The SDK uses music-metadata for reading and writing. Encoding, picture types and tag mappings differ between ID3, Vorbis, MP4 and other containers.

```js
const tags = await client.metadata.read(file);
await client.metadata.update(file, {
    title: 'Nocturne', artist: ['Ana', 'Kai'], composer: 'Ana',
    releaseDate: '2026-02-20', trackNumber: 1, trackTotal: 7, bpm: 105
});
const json = await client.metadata.export(file);
await client.metadata.import(otherFile, json);
await client.metadata.remove(otherFile, ['comment']);
const picture = await client.artwork.search(track);
if (picture) {
    const bytes = await client.artwork.resize(picture.data, 512, 512, 'jpeg');
    await client.artwork.embed(file, bytes);
}
```

`write` and `update` patch supplied fields in place. `update(file, tags, true)` explicitly replaces tags using a staged copy. `remove(file, fields)` removes selected fields. Omitting fields or using `clear` clears editable tags. `merge` combines objects, `copy` transfers common fields, `batchUpdate` writes sequentially, and `fill(file, track)` uses selected catalog metadata. JSON stores artwork as base64. Keep backups before bulk updates. Editing older ID3 versions may migrate fields and lose unknown frames. Support for custom fields, lyrics, totals, publisher and ISRC depends on the container. Verify critical tags with a read after writing.

`artwork.get` accepts JPEG or PNG bytes, a trusted path, or an approved HTTPS URL. `extract` reads embedded artwork, `embed` and `replace` update front artwork, `remove` clears pictures and `export` writes a new file. `convert` and `resize` return encoded buffers. The image limit is 5 MiB and FFmpeg limits decoded pixels. The SoundCloud loader prefers the original artwork, falling back to 1080, 500 and the same track thumbnail. Supply extra trusted image domains via `coverHosts`. The Node media client checks public addresses and redirects. Respect image licenses.

## Waveform

`await music.waveform(trackOrUrl, { points, signal })` returns loudness peaks from the public SoundCloud waveform: `points` values (8–1000, default 200) between 0 and 1, scaled so the loudest bucket is 1. Search results carry the waveform address in `track.waveform`. For an older `Track` or a bare URL the SDK resolves the track page first. Waveforms are cached like other catalog data. A track without a waveform, or a failed request, returns an empty list; cancellation still rejects.

```js
const peaks = await music.waveform(track, { points: 64 });
```
