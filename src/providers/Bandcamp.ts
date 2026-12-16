import type { Track, TrackOptions } from '../Track';
import type { AudioLoader, AudioProvider, MetadataProvider, SearchOptions } from './types';
import { YtDlp } from './YtDlpSearch';

const page = /^https:\/\/[\w-]+\.bandcamp\.com\/track\/[\w-]+$/i;

export class Bandcamp implements MetadataProvider, AudioProvider {
    readonly name = 'bandcamp';
    readonly linkOnly = true;

    constructor(private readonly yt = new YtDlp()) {}

    async search(query: string, { signal }: SearchOptions = {}): Promise<TrackOptions[]> {
        if (!page.test(query)) return [];
        const info = await this.yt.inspect(query, signal);
        if (!info.title || !info.artist || !info.duration || info.duration <= 0) return [];
        return [{ from: this.name, id: info.id, url: query, title: info.title, artists: [{ name: info.artist }],
            milliseconds: Math.round(info.duration * 1000), album: info.album, releaseDate: info.releaseDate,
            downloadAllowed: info.formats.some(f => f.kind === 'download') }];
    }

    loaders(track: Track, format = 'mp3'): AudioLoader[] {
        const preferred = format === 'mp3' || format === 'wav' || format === 'm4a' || format === 'ogg' ? format : undefined;
        return [{ name: 'yt-dlp', resolve: (_, report) => this.source(track, report, preferred) }];
    }

    resolve(track: Track) {
        return this.source(track);
    }

    private async source(track: Track, report?: (message: string) => void, preferred?: 'mp3' | 'wav' | 'm4a' | 'ogg') {
        const { id, url } = track;
        if (track.from !== this.name || !track.downloadAllowed || !id || !url || !page.test(url)) return;
        return { source: this.name, id, url, open: (signal: AbortSignal) => this.yt.openDownload(url, id, signal, report, preferred) };
    }
}
