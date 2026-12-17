import { basename, parse, relative } from 'node:path';
import { Files, type Conflict } from './Files';
import { Metadata, type MetadataOptions } from './Metadata';
import { Audio, type ProcessOptions } from './Audio';
import { Track } from './Track';

export class Tracks {
    constructor(readonly files = new Files(), private tags = new Metadata(), private audio = new Audio()) {}

    /** Read one saved recording from managed storage. */
    async get(input: string) {
        const path = await this.files.path(input);
        const tags = await this.tags.read(path);
        const id = relative(this.files.directory, path);
        const track = new Track({ id, from: 'local', title: tags.title || parse(path).name, album: tags.album,
            artists: tags.artists?.map(name => ({ name })), albumArtist: tags.albumArtist, genres: tags.genres,
            isrc: tags.isrc, milliseconds: await this.audio.getDuration(path), audio: { id, source: 'local' },
            trackTotal: tags.trackTotal, discTotal: tags.discTotal, composers: tags.composer,
            label: tags.publisher, copyright: tags.copyright, bpm: tags.bpm,
            trackNumber: tags.trackNumber, discNumber: tags.discNumber, releaseDate: tags.releaseDate });
        track.filename = path;
        return track;
    }
    /** List saved recordings. */
    async list(folder = '.') {
        const tracks: Track[] = [];
        for (const path of await this.files.scan(folder)) tracks.push(await this.get(path));
        return tracks;
    }
    /** Locate saved tracks by a case-insensitive substring. */
    async find(text: string) {
        return (await this.list()).filter(track => [track.title, track.author?.name, track.album, track.isrc]
            .some(value => value?.toLowerCase().includes(text.toLowerCase())));
    }
    /** Validate and copy an external recording into storage. */
    async import(source: string, name = basename(source), conflict?: Conflict) {
        await this.audio.validate(source);
        return this.get(await this.files.import(source, name, conflict));
    }
    /** Re-encode a saved track into a distinct file. */
    async export(input: string, options: ProcessOptions) { return this.audio.convert(await this.files.path(input), options); }
    /** Delete only the local file. */
    delete(input: string) { return this.files.delete(input); }
    /** Patch local metadata without contacting a catalog. */
    async update(input: string, patch: MetadataOptions) { return this.tags.write(await this.files.path(input), patch); }
    /** Copy a track to a new name. */
    async duplicate(input: string, target: string) { return this.get(await this.files.copy(input, target)); }
    /** Read common tags. */
    async getMetadata(input: string) { return this.tags.read(await this.files.path(input)); }
    /** Extract front artwork if present. */
    async getArtwork(input: string) { return (await this.getMetadata(input)).cover; }
    /** Read duration in milliseconds. */
    async getDuration(input: string) { return this.audio.getDuration(await this.files.path(input)); }
    /** Return filesystem attributes. */
    getFileInfo(input: string) { return this.files.stat(input); }
}
