import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, parse, relative, resolve, sep } from 'node:path';
import { getDuration } from '../audio/FFmpeg';
import { Track } from '../Track';
import { Metadata } from '../Metadata';
import { Files, audioPattern } from '../Files';
import type { AudioProvider, MetadataProvider, SearchOptions } from './types';

export class Local implements MetadataProvider, AudioProvider {
    readonly name = 'local';
    readonly linkOnly = true;
    readonly capabilities = ['search', 'metadata', 'download', 'artwork'] as const;
    readonly directory: string;

    constructor(directory: string, private metadata = new Metadata()) {
        this.directory = resolve(directory);
    }

    private async file(id: string) {
        if (isAbsolute(id) || id.includes(':') || id.split(/[\\/]/).includes('..')) {
            throw new Error('Use a relative audio filename inside the music directory.');
        }
        const root = await realpath(this.directory);
        const filename = await realpath(resolve(root, id));
        const path = relative(root, filename);
        if (isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) {
            throw new Error('File outside the music directory.');
        }
        if (!(await stat(filename)).isFile()) throw new Error('Expected an audio file.');
        return filename;
    }

    /** Open an exact relative filename or search the configured collection. */
    async search(query: string, { signal, field, limit = 100 }: SearchOptions = {}) {
        if (/^https?:/i.test(query)) return [];
        if (field === 'id' || (!field && audioPattern.test(query))) return [await this.track(query, signal)];
        const rows: Track[] = [];
        const terms = query.toLowerCase().split(/\s+-\s+/);
        for (const path of await new Files(this.directory).scan()) {
            signal?.throwIfAborted();
            if (/\((?:preview|\u043f\u0440\u0435\u0432\u044c\u044e)\)(?: \(\d+\))?$/i.test(parse(path).name)) continue;
            const tags = await this.metadata.read(path);
            const text = [tags.title, tags.album, tags.artist, tags.isrc, parse(path).name].join(' ').toLowerCase();
            if (!terms.every(term => text.includes(term))) continue;
            rows.push(await this.track(relative(this.directory, path), signal));
            if (rows.length >= limit) break;
        }
        return rows;
    }

    private async track(query: string, signal?: AbortSignal) {
        const filename = await this.file(query);
        const milliseconds = await getDuration(filename, signal);
        const tags = /\.(mp3|wav|flac|m4a|aac|ogg|opus)$/i.test(filename) ? await this.metadata.read(filename) : undefined;
        return new Track({
            id: query, title: tags?.title || parse(filename).name, from: 'local', milliseconds,
            artists: tags?.artists?.map(name => ({ name })), album: tags?.album, albumArtist: tags?.albumArtist,
            trackNumber: tags?.trackNumber, discNumber: tags?.discNumber, genres: tags?.genres,
            trackTotal: tags?.trackTotal, discTotal: tags?.discTotal, composers: tags?.composer,
            label: tags?.publisher, copyright: tags?.copyright, bpm: tags?.bpm,
            releaseDate: tags?.releaseDate ?? tags?.year?.toString(), isrc: tags?.isrc,
            playbackAvailable: true, audio: { source: 'local', id: query }
        });
    }

    /** Resolve only a local recording inside this directory. */
    async resolve(track: Track) {
        if (track.audio?.source !== 'local') return;
        try {
            return { ...track.audio, filename: await this.file(track.audio.id) };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
    }
}
