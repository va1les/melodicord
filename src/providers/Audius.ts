import { openMedia, readJson } from '../audio/HTTP';
import type { Track, TrackOptions } from '../Track';
import type { AudioProvider, MetadataProvider, SearchOptions } from './types';

const api = 'https://api.audius.co/v1/tracks/';
const page = /^\/[\w.-]+\/[\w.-]+$/;
interface Song {
    id: string;
    title: string;
    duration: number;
    user?: { name: string };
    permalink: string;
    license?: string;
    is_available?: boolean;
    is_downloadable?: boolean;
    is_download_gated?: boolean;
    download_conditions?: unknown;
    access?: { download?: boolean };
}

function permitted(song: Song) {
    return song.is_available === true && song.is_downloadable === true && song.is_download_gated === false
        && !song.download_conditions && song.access?.download === true;
}

async function request<T>(path: string, signal?: AbortSignal) {
    const deadline = AbortSignal.timeout(12000);
    const response = await fetch(api + path, { redirect: 'error',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Audius HTTP ' + response.status);
    }
    return (await readJson<{ data: T }>(response)).data;
}

export class Audius implements MetadataProvider, AudioProvider {
    readonly name = 'audius';

    async search(query: string, { signal, limit = 10 }: SearchOptions = {}): Promise<TrackOptions[]> {
        const id = /^audius:([a-z0-9]+)$/i.exec(query)?.[1];
        if (!id && /^[\w-]+:/i.test(query)) return [];
        const songs = id ? [await request<Song>(id, signal)] : await request<Song[]>('search?' +
            new URLSearchParams({ query: query.replace(/\s+[-–—]\s+/, ' '), limit: String(Math.min(50, limit)) }), signal);
        return songs.flatMap(song => {
            if (!song?.is_available || !song.user?.name || !song.title || !/^[a-z0-9]+$/i.test(song.id)
                || !page.test(song.permalink) || !(song.duration > 0) || (id && song.id !== id)) return [];
            return [{ id: song.id, from: this.name, title: song.title, artists: [{ name: song.user.name }],
                milliseconds: Math.round(song.duration * 1000), license: song.license,
                url: 'https://audius.co' + song.permalink, downloadAllowed: permitted(song) }];
        });
    }

    async resolve(track: Track, signal?: AbortSignal) {
        const id = track.ids.audius;
        if (!id || !/^[a-z0-9]+$/i.test(id)) return;
        const song = await request<Song>(id, signal);
        if (!song || song.id !== id || !permitted(song) || !page.test(song.permalink)) return;
        return { source: this.name, id, url: 'https://audius.co' + song.permalink, license: song.license,
            open: (abort: AbortSignal) => openMedia(new URL(api + id + '/download'),
                ['api.audius.co', 'open-audio-validator.com'], abort) };
    }
}
