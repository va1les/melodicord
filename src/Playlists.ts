import { randomUUID } from 'node:crypto';
import { integer, ValidationError } from './Runtime';
import type { Melodicord } from './Melodicord';
import type { DownloadOptions } from './Downloader';
import { Track, type TrackOptions } from './Track';

export type PlaylistFormat = 'json' | 'm3u' | 'm3u8' | 'csv';
export interface Playlist {
    id: string;
    name: string;
    tracks: Track[];
}

function line(value: string) {
    if (!value?.trim() || value.length > 2048 || /[\r\n\0]/.test(value)) {
        throw new ValidationError('INVALID_PLAYLIST', 'playlists', 'Expected a non-empty single line.');
    }
    return value;
}

function csvRow(row: string) {
    const fields: string[] = [];
    let value = '';
    let quoted = false;
    for (let i = 0; i < row.length; i++) {
        const c = row[i];
        if (c === '"' && quoted && row[i + 1] === '"') { value += '"'; i++; }
        else if (c === '"') quoted = !quoted;
        else if (c === ',' && !quoted) { fields.push(value); value = ''; }
        else value += c;
    }
    if (quoted) throw new ValidationError('INVALID_CSV', 'playlists.import', 'Unterminated CSV field.');
    return [...fields, value];
}

/** In-memory collections. Persist snapshots with export/import or an application-owned map. */
export class Playlists {
    constructor(private client?: Melodicord, private items = new Map<string, Playlist>()) {}

    private item(id: string) {
        const entry = this.items.get(id);
        if (!entry) throw new ValidationError('UNKNOWN_PLAYLIST', 'playlists.get', 'Unknown playlist.');
        return entry;
    }
    /** Create an ordered collection that permits repeated tracks. */
    create(name: string, tracks: TrackOptions[] = []) {
        const id = randomUUID();
        integer(tracks.length, 'tracks', 0, 10000);
        this.items.set(id, { id, name: line(name), tracks: tracks.map(track => new Track(track)) });
        return this.get(id);
    }
    /** Read a snapshot by ID. */
    get(id: string) {
        const entry = this.item(id);
        return { ...entry, tracks: entry.tracks.map(track => new Track(track)) };
    }
    /** List all collections. */
    list() { return [...this.items.keys()].map(id => this.get(id)); }
    /** Change the display name. */
    rename(id: string, name: string) { this.item(id).name = line(name); }
    /** Forget a collection without deleting audio. */
    delete(id: string) { return this.items.delete(id); }
    /** Append a recording. */
    addTrack(id: string, track: TrackOptions) {
        const tracks = this.item(id).tracks;
        integer(tracks.length, 'tracks', 0, 9999);
        tracks.push(new Track(track));
    }
    /** Remove one occurrence by zero-based index. */
    removeTrack(id: string, index: number) {
        const tracks = this.item(id).tracks;
        return tracks.splice(integer(index, 'index', 0, tracks.length - 1), 1)[0]!;
    }
    /** Move one occurrence to a new index. */
    moveTrack(id: string, from: number, to: number) {
        const tracks = this.item(id).tracks;
        integer(to, 'to', 0, tracks.length - 1);
        tracks.splice(to, 0, this.removeTrack(id, from));
    }
    /** Apply an exact permutation of all positions. */
    reorder(id: string, order: number[]) {
        const entry = this.item(id);
        if (order.length !== entry.tracks.length || new Set(order).size !== order.length) {
            throw new ValidationError('INVALID_ORDER', 'playlists.reorder', 'Expected one position per track.');
        }
        entry.tracks = order.map(i => entry.tracks[integer(i, 'index', 0, order.length - 1)]!);
    }
    /** Shuffle the complete collection using Fisher-Yates. */
    shuffle(id: string) {
        const tracks = this.item(id).tracks;
        for (let i = tracks.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [tracks[i], tracks[j]] = [tracks[j]!, tracks[i]!];
        }
    }
    /** Export JSON, UTF-8 extended M3U or a CSV with title, artist and location. */
    export(id: string, format: PlaylistFormat = 'json') {
        const entry = this.item(id);
        if (format === 'json') return JSON.stringify({ ...entry,
            tracks: entry.tracks.map(track => ({ ...track.toJSON(), id: track.id })) });
        const csv = format === 'csv';
        const rows = [csv ? 'title,artist,location' : '#EXTM3U'];
        for (const track of entry.tracks) {
            const location = line(track.url ?? (track.from === 'local' ? track.id : undefined) ?? '');
            const title = line(track.title);
            const artist = line(track.author?.name || 'Unknown');
            if (csv) rows.push([title, artist, location].map(value =>
                '"' + value.replace(/^[=+\-@\t]/, "'$&").replaceAll('"', '""') + '"').join(','));
            else rows.push('#EXTINF:' + (track.milliseconds ? Math.round(track.milliseconds / 1000) : -1)
                + ',' + artist + ' - ' + title, location);
        }
        return rows.join('\n');
    }
    /** Parse text without opening files or making network requests. */
    import(data: string, format: PlaylistFormat = 'json', name = 'Imported') {
        if (Buffer.byteLength(data) > 8388608) throw new ValidationError('SIZE_LIMIT', 'playlists.import', 'Playlist too large.');
        if (format === 'json') {
            const item = JSON.parse(data);
            if (!Array.isArray(item?.tracks)) throw new ValidationError('INVALID_PLAYLIST', 'playlists.import', 'Missing tracks.');
            const tracks = item.tracks.map((t: TrackOptions) => ({
                title: line(t.title), from: line(t.from), artists: t.artists?.map(a => ({ name: line(a.name) })),
                album: t.album && line(t.album), id: t.id && line(t.id), url: t.url && line(t.url),
                milliseconds: t.milliseconds && integer(t.milliseconds, 'duration'), isrc: t.isrc && line(t.isrc)
            }));
            return this.create(item.name || name, tracks);
        }
        const rows = data.replace(/^\uFEFF/, '').split(/\r?\n/);
        const csv = format === 'csv';
        if (csv) rows.shift();
        let label = '';
        const tracks: TrackOptions[] = [];
        for (const row of rows) {
            if (!row.trim()) continue;
            if (row.startsWith('#EXTINF:')) { label = row.slice(row.indexOf(',') + 1); continue; }
            if (row.startsWith('#')) continue;
            const [author, ...titleParts] = label.split(' - ');
            const [title, artist, location] = csv ? csvRow(row) : [titleParts.join(' - ') || label, titleParts.length ? author : '', row];
            const path = line(location ?? '');
            const remote = /^https:\/\//i.test(path);
            tracks.push({ from: remote ? 'soundcloud' : 'local', url: remote ? path : undefined, id: remote ? undefined : path,
                title: line(title || path), artists: artist ? [{ name: line(artist) }] : [] });
            label = '';
        }
        return this.create(name, tracks);
    }
    /** Resolve imported entries through the configured catalogs and queue downloads. */
    async download(id: string, options: Partial<DownloadOptions> = {}) {
        if (!this.client) throw new ValidationError('NO_CLIENT', 'playlists.download', 'Supply a client to download playlists.');
        const tracks: Track[] = [];
        for (const item of this.item(id).tracks) {
            if (!item.id && !item.url) throw new ValidationError('MISSING_ID', 'playlists.download', 'Missing track location.');
            const track = await this.client.details(item.url ?? item.id!, {
                providers: item.from, field: item.url ? undefined : 'id', signal: options.signal
            });
            tracks.push(track);
        }
        return this.client.downloadMany(tracks, options);
    }
}
