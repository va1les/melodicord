import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, parse, relative, resolve, sep } from 'node:path';
import { getDuration } from '../audio/FFmpeg';
import { Track } from '../Track';
import type { AudioProvider, MetadataProvider, SearchOptions } from './types';

export class Local implements MetadataProvider, AudioProvider {
    readonly directory: string;

    constructor(directory: string) {
        this.directory = resolve(directory);
    }

    private async file(id: string) {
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
        if (!/\.(aac|aiff?|flac|m4a|mp3|ogg|opus|wav|webm|wma)$/i.test(query)) return [];
        if (isAbsolute(query) || query.includes(':') || query.split(/[\\/]/).includes('..')) {
            throw new Error('Use a relative audio filename inside the music directory.');
        }

        const filename = await this.file(query);
        const milliseconds = await getDuration(filename, signal);
        return [new Track({
            id: query, title: parse(filename).name, from: 'local', milliseconds,
            audio: { source: 'local', id: query }
        })];
    }

    async resolve(track: Track) {
        if (track.audio?.source !== 'local') return;
        return { ...track.audio, filename: await this.file(track.audio.id) };
    }
}
