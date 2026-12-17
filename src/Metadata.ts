import { binary, tools, type Tools } from './audio/Tools';
import { copyFile, lstat, rename, rm } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Cache } from './Cache';
import type { Track } from './Track';
import { failure, MetadataError } from './Runtime';
import { createReadStream } from 'node:fs';
import { spawn } from 'node:child_process';
import type { TagPatch } from 'music-metadata' with { 'resolution-mode': 'import' };
import { openMedia } from './audio/HTTP';

export interface MetadataOptions {
    title?: string;
    artist?: string | string[];
    album?: string;
    albumArtist?: string;
    comment?: string;
    year?: number;
    releaseDate?: string;
    trackNumber?: number;
    discNumber?: number;
    genre?: string | string[];
    isrc?: string;
    composer?: string | string[];
    copyright?: string;
    publisher?: string;
    lyrics?: string;
    trackTotal?: number;
    discTotal?: number;
    bpm?: number;
    customTags?: { name: string; value: string }[];
    cover?: string | Buffer | readonly string[];
}

const maxCover = 5 * 1024 * 1024;

async function validateImage(data: Buffer, signal: AbortSignal) {
    const png = data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    const jpeg = data[0] === 255 && data[1] === 216 && data[2] === 255;
    if (!png && !jpeg) throw new Error('Expected a JPEG or PNG cover.');

    const child = spawn(binary('ffmpeg'), [
        '-v', 'error', '-xerror', '-protocol_whitelist', 'pipe', '-max_pixels', '25000000',
        '-f', 'image2pipe', '-c:v', png ? 'png' : 'mjpeg', '-i', 'pipe:0', '-frames:v', '1', '-f', 'null', '-'
    ], { windowsHide: true, signal, stdio: ['pipe', 'ignore', 'ignore'] });
    await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.stdin.on('error', reject);
        child.once('close', code => code === 0 ? resolve() : reject(new Error('Invalid cover image.')));
        child.stdin.end(data);
    });
    return { data, format: png ? 'image/png' : 'image/jpeg', type: 'Cover (front)' };
}

export class Metadata {
    constructor(private coverHosts: string[] = [], private paths: Tools = {}, private cache?: Cache) {}

    /** Validate a JPEG or PNG and try approved alternatives in order. */
    async cover(input: string | Buffer | readonly string[], signal?: AbortSignal) {
        const timeout = AbortSignal.timeout(15000);
        const limit = signal ? AbortSignal.any([signal, timeout]) : timeout;
        limit.throwIfAborted();
        if (typeof input === 'string' || Buffer.isBuffer(input)) return this.loadCover(input, limit);
        let failure: unknown = new Error('No cover available.');
        for (const url of input) {
            try {
                return await this.loadCover(url, AbortSignal.any([limit, AbortSignal.timeout(5000)]));
            } catch (error) {
                limit.throwIfAborted();
                failure = error;
            }
        }
        throw failure;
    }

    private async loadCover(input: string | Buffer, limit: AbortSignal) {
        if (Buffer.isBuffer(input)) {
            if (input.length > maxCover) throw new Error('Cover exceeds 5 MiB.');
            return tools.run(this.paths, () => validateImage(input, limit));
        }

        if (/^[\\/]{2}/.test(input)) throw new Error('Network file paths are not allowed.');
        const remote = /^[a-z]+:\/\//i.test(input);
        const cached = remote && this.cache?.get<Uint8Array>(input, 'artwork');
        if (cached) return tools.run(this.paths, () => validateImage(Buffer.from(cached), limit));
        const stream = remote
            ? await openMedia(new URL(input), ['i1.sndcdn.com', 'a1.sndcdn.com', ...this.coverHosts], limit)
            : createReadStream(input, { signal: limit });
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of stream) {
            size += chunk.length;
            if (size > maxCover) throw new Error('Cover exceeds 5 MiB.');
            chunks.push(chunk);
        }
        const image = await tools.run(this.paths, () => validateImage(Buffer.concat(chunks), limit));
        if (remote) this.cache?.set(input, image.data, 'artwork');
        return image;
    }

    /** Read normalized common tags, keeping Unicode artists and binary artwork. */
    async read(filename: string) {
        try {
            const stat = await lstat(filename, { bigint: true });
            if (!stat.isFile() || stat.size > 1073741824n) throw new MetadataError('INVALID_FILE', 'metadata.read', 'Expected a regular file up to 1 GiB.');
            const key = [filename, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join(':');
            const cached = this.cache?.get<Awaited<ReturnType<Metadata['parse']>>>(key);
            if (cached) return { ...cached, cover: cached.cover && Buffer.from(cached.cover) };
            const tags = await this.parse(filename);
            this.cache?.set(key, tags);
            return tags;
        } catch (error) { throw failure('metadata.read', error); }
    }

    private async parse(filename: string) {
        const { parseFile } = await import('music-metadata');
        const { common } = await parseFile(filename);
        const picture = common.picture?.find(image => image.type === 'Cover (front)') ?? common.picture?.[0];
        return {
            title: common.title, artist: common.artist, artists: common.artists ?? (common.artist ? [common.artist] : undefined),
            album: common.album, albumArtist: common.albumArtist,
            comment: common.comments?.find(item => !item.descriptor)?.text,
            year: common.year, releaseDate: common.date ?? common.releaseDate,
            trackNumber: common.trackNumber, discNumber: common.discNumber,
            trackTotal: common.trackTotal, discTotal: common.discTotal, composer: common.composers,
            publisher: common.labels?.[0], copyright: common.copyright, lyrics: common.lyrics?.[0]?.text,
            bpm: common.bpm, customTags: common.customTags,
            genre: common.genres?.[0], genres: common.genres, isrc: common.isrcs?.[0],
            cover: picture && Buffer.from(picture.data), coverType: picture?.format
        };
    }

    /** Patch only supplied fields. */
    async write(filename: string, tags: MetadataOptions, signal?: AbortSignal) {
        try { await this.patch(filename, tags, signal); }
        catch (error) { throw failure('metadata.write', error); }
    }

    private async patch(filename: string, tags: MetadataOptions, signal?: AbortSignal) {
        signal?.throwIfAborted();
        const { parseFile, updateFile } = await import('music-metadata');
        const { common, format } = await parseFile(filename, { includeChapters: true });
        const legacy = format.tagTypes?.some(type => type === 'ID3v2.2' || type === 'ID3v2.3');
        const patch: TagPatch = legacy ? { ...common } : {};
        if (tags.title !== undefined) patch.title = tags.title;
        if (tags.artist !== undefined) {
            patch.artists = typeof tags.artist === 'string' ? [tags.artist] : tags.artist;
            patch.artist = patch.artists.join(', ');
        }
        if (tags.album !== undefined) patch.album = tags.album;
        if (tags.comment !== undefined) patch.comments = [
            ...(tags.comment ? [{ text: tags.comment, language: 'eng', descriptor: '' }] : []),
            ...(common.comments ?? []).filter(item => item.descriptor)
        ];
        if (tags.albumArtist !== undefined) {
            patch.albumArtists = [tags.albumArtist];
            patch.albumArtist = tags.albumArtist;
        }
        if (tags.year !== undefined || tags.releaseDate) {
            delete patch.year;
            patch.date = tags.releaseDate || String(tags.year);
        }
        if (tags.trackNumber !== undefined) patch.trackNumber = tags.trackNumber;
        if (tags.discNumber !== undefined) patch.discNumber = tags.discNumber;
        if (tags.genre !== undefined) patch.genres = tags.genre;
        if (tags.isrc !== undefined) patch.isrcs = [tags.isrc];
        if (tags.composer !== undefined) patch.composers = [tags.composer].flat();
        if (tags.copyright !== undefined) patch.copyright = tags.copyright;
        if (tags.publisher !== undefined) patch.labels = [tags.publisher];
        if (tags.bpm !== undefined) patch.bpm = tags.bpm;
        if (tags.lyrics !== undefined) patch.lyrics = tags.lyrics;
        if (tags.trackTotal !== undefined) patch.trackTotal = tags.trackTotal;
        if (tags.discTotal !== undefined) patch.discTotal = tags.discTotal;
        if (tags.customTags !== undefined) patch.customTags = tags.customTags;
        if (tags.cover !== undefined) {
            const front = await this.cover(tags.cover, signal);
            // M4A covr entries have no picture type. Replace the first untyped cover on update.
            const pictures = common.picture ?? [];
            const untyped = format.container?.startsWith('M4A') && !pictures[0]?.type;
            patch.picture = [front, ...pictures.filter((item, index) =>
                item.type !== 'Cover (front)' && !(untyped && index === 0))];
        }
        signal?.throwIfAborted();
        await updateFile(filename, patch, { replaceId3: legacy });
    }

    /** Update selected fields, or explicitly replace the entire tag set on a staged copy. */
    async update(filename: string, tags: MetadataOptions, replace = false) {
        if (!replace) return this.write(filename, tags);
        const staged = join(dirname(filename), '.' + randomUUID() + extname(filename));
        await copyFile(filename, staged);
        try {
            await this.remove(staged);
            await this.write(staged, tags);
            await rename(staged, filename);
        } finally { await rm(staged, { force: true }); }
    }

    /** Remove specified common fields, or clear native tags when omitted. */
    async remove(filename: string, fields?: (keyof MetadataOptions)[]) {
        const { updateFile } = await import('music-metadata');
        const keys: Partial<Record<keyof MetadataOptions, string[]>> = {
            artist: ['artists', 'artist'], albumArtist: ['albumArtist', 'albumArtists'], comment: ['comments'],
            cover: ['picture'], composer: ['composers'], genre: ['genres'], isrc: ['isrcs'], publisher: ['labels'],
            year: ['date', 'year'], releaseDate: ['date', 'releaseDate', 'year']
        };
        const patch = fields ? Object.fromEntries(fields.flatMap(field => (keys[field] ?? [field]).map(k => [k, null]))) : { native: null };
        try { await updateFile(filename, patch, { replaceId3: !fields }); }
        catch (error) { throw failure('metadata.remove', error); }
    }

    /** Clear all editable tags. */
    clear(filename: string) { return this.remove(filename); }
    /** Combine tag sets in order, ignoring absent values. */
    merge(...tags: MetadataOptions[]): MetadataOptions {
        return Object.fromEntries(tags.flatMap(item => Object.entries(item).filter(([, value]) => value !== undefined)));
    }
    /** Serialize supported fields and base64 artwork to a JSON string. */
    async export(filename: string) {
        const { artists, genres, cover, ...tags } = await this.read(filename);
        return JSON.stringify({ ...tags, artist: artists ?? tags.artist, genre: genres ?? tags.genre, cover: cover?.toString('base64') });
    }
    /** Import JSON. Cover data is always treated as base64, never as a path. */
    async import(filename: string, json: string) {
        if (Buffer.byteLength(json) > 8388608) throw new MetadataError('SIZE_LIMIT', 'metadata.import', 'Tag JSON too large.');
        const data = JSON.parse(json);
        if (!data || Array.isArray(data) || typeof data !== 'object' || (data.cover !== undefined && typeof data.cover !== 'string')) {
            throw new MetadataError('INVALID_TAGS', 'metadata.import', 'Invalid tag JSON.');
        }
        if (data.cover !== undefined) data.cover = Buffer.from(data.cover, 'base64');
        await this.write(filename, data);
    }
    /** Copy normalized tags between containers. */
    async copy(source: string, target: string) { await this.import(target, await this.export(source)); }
    /** Update files sequentially to bound open file handles. */
    async batchUpdate(files: string[], tags: MetadataOptions) {
        for (const file of files) await this.write(file, tags);
    }
    /** Map a selected recording to editable tags. */
    static fromTrack(track: Track): MetadataOptions {
        return { title: track.title, artist: track.artists.length ? track.artists.map(a => a.name) : undefined,
            album: track.album, albumArtist: track.albumArtist, genre: track.genres, isrc: track.isrc,
            trackTotal: track.trackTotal, discTotal: track.discTotal, composer: track.composers,
            publisher: track.label, copyright: track.copyright, bpm: track.bpm,
            trackNumber: track.trackNumber, discNumber: track.discNumber, releaseDate: track.releaseDate };
    }

    /** Apply fields from a developer-selected catalog result. */
    async fill(filename: string, track: Track) {
        await this.write(filename, Metadata.fromTrack(track));
    }
}
