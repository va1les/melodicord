import { openMedia } from '../audio/HTTP';
import type { Track, TrackOptions } from '../Track';
import type { AudioProvider, MetadataProvider } from './types';

export interface DirectRecording {
    url: string;
    title: string;
    artist: string;
    milliseconds: number;
    license?: string;
}

/** The application supplies individual authorized files, never a user-controlled host list. */
export class DirectAudio implements MetadataProvider, AudioProvider {
    readonly name = 'direct';
    private readonly files = new Map<string, DirectRecording>();

    constructor(recordings: DirectRecording[]) {
        for (const row of recordings) {
            const url = new URL(row.url);
            if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
                || !row.title || !row.artist || !Number.isSafeInteger(row.milliseconds) || row.milliseconds <= 0
                || /\b(preview|snippet|excerpt)\b/i.test(decodeURIComponent(url.pathname).replace(/_/g, ' '))) {
                throw new Error('Expected an authorized full-length HTTPS recording.');
            }
            this.files.set(url.href, { ...row, url: url.href });
        }
    }

    async search(query: string): Promise<TrackOptions[]> {
        return [...this.files.values()].filter(row => row.url === query ||
            (row.artist + ' - ' + row.title).toLowerCase().includes(query.toLowerCase()))
            .map(row => ({ from: this.name, id: row.url, title: row.title, artists: [{ name: row.artist }],
                milliseconds: row.milliseconds, url: row.url, downloadAllowed: true, license: row.license }));
    }

    async resolve(track: Track) {
        const row = this.files.get(track.ids.direct ?? '');
        if (!row) return;
        const url = new URL(row.url);
        return { source: this.name, id: row.url, url: row.url, license: row.license,
            open: (signal: AbortSignal) => openMedia(url, [url.hostname], signal) };
    }
}
