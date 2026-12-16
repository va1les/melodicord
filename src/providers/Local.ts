import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, parse, relative, resolve, sep } from 'node:path';
import { getDuration } from '../audio/FFmpeg';
import { Track } from '../Track';
import { Metadata } from '../Metadata';
import type { AudioProvider, MetadataProvider, SearchOptions } from './types';

export class Local implements MetadataProvider, AudioProvider {
    readonly name = 'local';
    readonly linkOnly = true;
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

    async search(query: string, { signal }: SearchOptions = {}) {
        if (/^https?:/i.test(query) || !/\.(aac|aiff?|flac|m4a|mp3|ogg|opus|wav|webm|wma)$/i.test(query)) return [];
        return [await this.track(query, signal)];
    }

    private async track(query: string, signal?: AbortSignal) {
        const filename = await this.file(query);
        const milliseconds = await getDuration(filename, signal);
        const tags = /\.(mp3|wav|flac|m4a|aac|ogg|opus)$/i.test(filename) ? await this.metadata.read(filename) : undefined;
        return new Track({
            id: query, title: tags?.title || parse(filename).name, from: 'local', milliseconds,
            artists: tags?.artists?.map(name => ({ name })), album: tags?.album, albumArtist: tags?.albumArtist,
            trackNumber: tags?.trackNumber, discNumber: tags?.discNumber, genres: tags?.genres,
            releaseDate: tags?.releaseDate ?? tags?.year?.toString(), isrc: tags?.isrc,
            playbackAvailable: true, audio: { source: 'local', id: query }
        });
    }

    async resolve(track: Track) {
        if (track.audio?.source !== 'local') return;
        try {
            return { ...track.audio, filename: await this.file(track.audio.id) };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
    }
}
