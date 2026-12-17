# Files and music collections

`client.files` and `client.tracks` use `storage.directory`. Paths may be absolute within that root or relative to it. Parent traversal, symbolic links within the root, root deletion and recursive deletion are rejected. Keep the root and its parent directories private to the application. File checks cannot prevent malicious concurrent changes by another local account with write access.

```js
const song = await client.tracks.import('/path/to/song.mp3', 'collection/song.mp3');
const copies = await client.files.findDuplicates();
const playlist = client.playlists.create('Favorites', [song]);
const text = client.playlists.export(playlist.id, 'json');
const restored = client.playlists.import(text);
console.log(restored.tracks);
await client.files.delete(song.filename);
```

Use `files.exists`, `access`, `stat`, `getSize`, `hash`, `validate`, `list` and recursive `scan` to inspect files. `read` defaults to 16 MiB. Await `createReadStream` before consuming large files. `copy`, `rename` and `move` default to exclusive creation. Use `delete` or `deleteMany` only for regular files. `cleanup` operates on files explicitly registered for retention. Duplicate detection uses SHA-256. A batch or cross-device move can partially succeed. No operation deletes a remote recording.

Search results refer to catalog tracks. A managed local Track has a relative ID, a local audio reference and a filename. `tracks.get`, `list`, `find`, `getMetadata`, `getArtwork`, `getDuration` and `getFileInfo` inspect storage. `import` verifies an external audio file before copying. `export` processes a separate output. `duplicate` copies bytes, `update` patches tags, and `delete` unlinks the local file. Set `localDir` separately to enable catalog searches against saved music.

## Playlists

`create`, `list`, `get`, `rename`, `delete`, `addTrack`, `removeTrack`, `moveTrack`, `reorder` and `shuffle` operate on in-memory collections. Positions start at zero. Reorder requires a complete permutation. Track repetitions are intentional. Deleting a list leaves its audio intact.

Use `export(id, format)` and `import(text, format, name)` to persist snapshots. JSON restores basic recording identities and tags. M3U and M3U8 are UTF-8 lists with optional EXTINF lines. CSV uses title, artist and location columns with quoted single-line fields. Locations are relative local names or public SoundCloud permalinks. CSV exports escape formula-leading text. These text formats cannot represent every catalog tag. Imported text alone never opens URLs or files. Review imported locations before calling `playlists.download`. That operation re-resolves tracks using configured providers. A local list requires `localDir` pointing at its source files and a distinct output or unique naming.
