import { setTimeout as delay } from 'node:timers/promises';
import { Track, type TrackAuthor } from '../Track';
import type { MetadataProvider, SearchOptions } from './types';
import { readJson, retryAfter } from '../audio/HTTP';

export interface MusicBrainzOptions {
    appName: string;
    version: string;
    contact: string;
}

interface Credit {
    name?: string;
    artist?: { id: string; name: string };
}

interface Release {
    id: string;
    title?: string;
    date?: string;
    'artist-credit'?: Credit[];
    media?: { position?: number; tracks?: { position?: number; recording?: Recording }[] }[];
}

interface Recording {
    id: string;
    title: string;
    length?: number;
    disambiguation?: string;
    'artist-credit'?: Credit[];
    'first-release-date'?: string;
    isrcs?: string[];
    releases?: Release[];
    genres?: { name: string }[];
}

const mbid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

function artists(credits: Credit[] = []): TrackAuthor[] {
    return credits.flatMap(({ name, artist }) => {
        const credit = name || artist?.name;
        return credit ? [{ name: credit, url: artist && 'https://musicbrainz.org/artist/' + artist.id }] : [];
    });
}

function recording(item: Recording, release?: Release, trackNumber?: number, discNumber?: number) {
    const album = release ?? (item.releases?.length === 1 ? item.releases[0] : undefined);
    const url = album && 'https://musicbrainz.org/release/' + album.id;
    return new Track({
        from: 'musicbrainz', id: item.id, title: item.title,
        url: 'https://musicbrainz.org/recording/' + item.id,
        artists: artists(item['artist-credit']),
        milliseconds: item.length ?? undefined,
        isrc: item.isrcs?.[0],
        version: item.disambiguation || undefined,
        genres: item.genres?.map(genre => genre.name),
        album: album?.title, releaseMbid: album?.id,
        albumArtist: artists(album?.['artist-credit']).map(artist => artist.name).join(', ') || undefined,
        releaseDate: album?.date || item['first-release-date'] || undefined,
        trackNumber, discNumber,
        playlist: release && { type: 'album', name: release.title, url }
    });
}

export class MusicBrainz implements MetadataProvider {
    readonly name = 'musicbrainz';
    readonly userAgent: string;
    private pending = Promise.resolve();
    private nextRequest = 0;

    constructor(options: MusicBrainzOptions) {
        const { appName, version, contact } = options;
        if (!appName || !version || !contact || /[\r\n]/.test(appName + version + contact)) {
            throw new Error('MusicBrainz requires appName, version and public contact.');
        }
        this.userAgent = appName + '/' + version + ' ( ' + contact + ' )';
    }

    private get<T>(path: string, params: Record<string, string>, signal?: AbortSignal): Promise<T> {
        const url = 'https://musicbrainz.org/ws/2/' + path + '?' + new URLSearchParams({ ...params, fmt: 'json' });
        const result = this.pending.then(async () => {
            for (let attempt = 0; ; attempt++) {
                signal?.throwIfAborted();
                const wait = this.nextRequest - Date.now();
                if (wait > 30000) throw new Error('MusicBrainz rate limited. Retry in ' + Math.ceil(wait / 1000) + ' seconds.');
                if (wait > 0) await delay(wait, undefined, { signal });
                this.nextRequest = Date.now() + 1010;
                const timeout = AbortSignal.timeout(15000);
                const response = await fetch(url, {
                    headers: { 'User-Agent': this.userAgent }, redirect: 'error',
                    signal: signal ? AbortSignal.any([signal, timeout]) : timeout
                });
                if (response.ok) return readJson<T>(response);
                await response.body?.cancel();
                if ([429, 503].includes(response.status)) {
                    const seconds = retryAfter(response.headers) ?? 2;
                    this.nextRequest = Math.max(this.nextRequest, Date.now() + seconds * 1000);
                    if (!attempt && seconds <= 15) continue;
                }
                throw new Error('MusicBrainz HTTP ' + response.status);
            }
        });
        this.pending = result.then(() => {}, () => {});
        return result;
    }

    async getRecording(id: string, signal?: AbortSignal) {
        if (!mbid.test(id)) throw new Error('Invalid recording MBID.');
        const item = await this.get<Recording>('recording/' + id, { inc: 'artist-credits releases isrcs genres' }, signal);
        return recording(item);
    }

    async getRelease(id: string, signal?: AbortSignal) {
        if (!mbid.test(id)) throw new Error('Invalid release MBID.');
        const album = await this.get<Release>('release/' + id, { inc: 'artist-credits recordings isrcs' }, signal);
        const tracks: Track[] = [];
        for (const medium of album.media ?? []) {
            for (const track of medium.tracks ?? []) {
                if (track.recording) tracks.push(recording(track.recording, album, track.position, medium.position));
            }
        }
        return tracks;
    }

    async search(query: string, { limit = 10, signal }: SearchOptions = {}) {
        const link = /^https:\/\/musicbrainz\.org\/(recording|release)\/([\da-f-]+)/i.exec(query);
        if (link?.[1] === 'release') return this.getRelease(link[2]!, signal);
        if (link || mbid.test(query)) return [await this.getRecording(link?.[2] ?? query, signal)];
        if (/^(https?:\/\/|spotify:|jamendo:)/i.test(query)) return [];
        const isrc = /^(?:isrc:)?([a-z]{2}[a-z0-9]{3}\d{7})$/i.exec(query)?.[1];
        const quote = (text: string) => '"' + text.replace(/["\\]/g, '\\$&') + '"';
        const split = query.indexOf(' - ');
        const search = isrc ? 'isrc:' + isrc.toUpperCase() : split > 0
            ? 'artist:' + quote(query.slice(0, split)) + ' AND recording:' + quote(query.slice(split + 3))
            : 'recording:' + quote(query) + ' OR artist:' + quote(query);
        const result = await this.get<{ recordings: Recording[] }>('recording', {
            query: search, limit: String(Math.min(100, limit))
        }, signal);
        return result.recordings.map(item => recording(item));
    }
}
