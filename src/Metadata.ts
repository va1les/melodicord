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
    cover?: string | Buffer | readonly string[];
}

const maxCover = 5 * 1024 * 1024;

async function validateImage(data: Buffer, signal: AbortSignal) {
    const png = data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    const jpeg = data[0] === 255 && data[1] === 216 && data[2] === 255;
    if (!png && !jpeg) throw new Error('Expected a JPEG or PNG cover.');

    const child = spawn(process.env.MELODICORD_FFMPEG || 'ffmpeg', [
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
    constructor(private coverHosts: string[] = []) {}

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
            return validateImage(input, limit);
        }

        if (/^[\\/]{2}/.test(input)) throw new Error('Network file paths are not allowed.');
        const stream = /^[a-z]+:\/\//i.test(input)
            ? await openMedia(new URL(input), ['coverartarchive.org', 'archive.org', 'jamendo.com',
                'i1.sndcdn.com', 'a1.sndcdn.com', ...this.coverHosts], limit)
            : createReadStream(input, { signal: limit });
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of stream) {
            size += chunk.length;
            if (size > maxCover) throw new Error('Cover exceeds 5 MiB.');
            chunks.push(chunk);
        }
        return validateImage(Buffer.concat(chunks), limit);
    }

    async read(filename: string) {
        const { parseFile } = await import('music-metadata');
        const { common } = await parseFile(filename);
        const picture = common.picture?.find(image => image.type === 'Cover (front)') ?? common.picture?.[0];
        return {
            title: common.title, artist: common.artist, artists: common.artists ?? (common.artist ? [common.artist] : undefined),
            album: common.album, albumArtist: common.albumArtist,
            comment: common.comments?.find(item => !item.descriptor)?.text,
            year: common.year, releaseDate: common.date ?? common.releaseDate,
            trackNumber: common.trackNumber, discNumber: common.discNumber,
            genre: common.genres?.[0], genres: common.genres, isrc: common.isrcs?.[0],
            cover: picture && Buffer.from(picture.data), coverType: picture?.format
        };
    }

    async write(filename: string, tags: MetadataOptions, signal?: AbortSignal) {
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

    async remove(filename: string) {
        const { updateFile } = await import('music-metadata');
        await updateFile(filename, { native: null }, { replaceId3: true });
    }
}
