import { openMedia, readJson } from '../audio/HTTP';
import type { Track, TrackOptions } from '../Track';
import { AudioUnavailableError, type AudioProvider, type MetadataProvider, type SearchOptions } from './types';

const root = 'https://incompetech.com/music/royalty-free/';
const license = 'https://creativecommons.org/licenses/by/4.0/';
const author = { name: 'Kevin MacLeod', url: 'https://incompetech.com/' };
const isrcPattern = /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/;
const filenamePattern = /^[^/\\:%?#\u0000-\u001f\u007f]+\.mp3$/i;
const maxAge = 6 * 60 * 60 * 1000;
const maxRows = 10_000;

interface Row {
    isrc: string;
    title: string;
    filename: string;
    milliseconds?: number;
    searchTitle: string;
    searchText: string;
}

type Catalog = Map<string, Row>;

function trackPage(isrc: string) {
    return root + 'index.html?Search=Search&isrc=' + isrc;
}

function normalize(value: string) {
    return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function parseDuration(value: unknown) {
    if (typeof value !== 'string' || !/^\d{2}:[0-5]\d:[0-5]\d$/.test(value)) return;
    const [hours = 0, minutes = 0, seconds = 0] = value.split(':').map(Number);
    return ((hours * 60 + minutes) * 60 + seconds) * 1000 || undefined;
}

function toTrack(row: Row): TrackOptions {
    return {
        from: 'incompetech', id: row.isrc, title: row.title, artists: [{ ...author }],
        isrc: row.isrc, milliseconds: row.milliseconds, url: trackPage(row.isrc), license,
        playbackAvailable: true, downloadAllowed: true
    };
}

function waitFor<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        void promise.then(
            value => { signal.removeEventListener('abort', onAbort); resolve(value); },
            error => { signal.removeEventListener('abort', onAbort); reject(error); }
        );
    });
}

export class Incompetech implements MetadataProvider, AudioProvider {
    readonly name = 'incompetech';
    #cache?: { expires: number; catalog: Catalog };
    #pending?: Promise<Catalog>;

    private async load(): Promise<Catalog> {
        const response = await fetch(root + 'pieces.json', { redirect: 'error', signal: AbortSignal.timeout(15000) });
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error('Incompetech HTTP ' + response.status);
        }
        const data = await readJson<unknown>(response);
        if (!Array.isArray(data) || data.length > maxRows) throw new Error('Invalid Incompetech catalog.');

        const catalog: Catalog = new Map();
        const duplicate = new Set<string>();
        for (const value of data) {
            if (!value || typeof value !== 'object') continue;
            const { isrc, title, filename, length } = value as Record<string, unknown>;
            if (typeof isrc !== 'string' || !isrcPattern.test(isrc) || typeof title !== 'string'
                || title.length > 240 || typeof filename !== 'string' || filename.length > 240
                || !filenamePattern.test(filename) || filename.trim() !== filename
                || /[\p{Cc}\p{Cf}]/u.test(title)) continue;
            const searchTitle = normalize(title);
            if (!searchTitle || duplicate.has(isrc)) continue;
            const existing = catalog.get(isrc);
            if (existing) {
                if (existing.filename !== filename || existing.title !== title.trim()) {
                    catalog.delete(isrc);
                    duplicate.add(isrc);
                }
                continue;
            }
            catalog.set(isrc, {
                isrc, title: title.trim(), filename, milliseconds: parseDuration(length), searchTitle,
                searchText: searchTitle + ' ' + normalize(author.name)
            });
        }
        if (!catalog.size) throw new Error('Invalid Incompetech catalog: no usable recordings.');
        this.#cache = { expires: Date.now() + maxAge, catalog };
        return catalog;
    }

    private getCatalog(signal?: AbortSignal) {
        signal?.throwIfAborted();
        if (this.#cache && this.#cache.expires > Date.now()) return Promise.resolve(this.#cache.catalog);
        this.#pending ??= this.load().finally(() => { this.#pending = undefined; });
        // Cancelling one caller must not cancel a refresh another caller is waiting for.
        return waitFor(this.#pending, signal);
    }

    async search(query: string, { limit = 10, signal }: SearchOptions = {}): Promise<TrackOptions[]> {
        signal?.throwIfAborted();
        if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid limit.');
        const value = query.trim();
        if (!value || value.length > 250) return [];
        let lookup = /^(?:isrc:|incompetech:)(.*)$/i.exec(value)?.[1];
        if (/^https?:\/\//i.test(value)) {
            const url = URL.parse(value);
            if (!url) return [];
            if (url.protocol !== 'https:' || url.username || url.password || url.port
                || (url.hostname !== 'incompetech.com' && url.hostname !== 'www.incompetech.com')
                || url.pathname !== '/music/royalty-free/index.html') return [];
            lookup = url.searchParams.get('isrc') ?? '';
        } else if (lookup === undefined && /^[a-z][a-z0-9-]*:/i.test(value)) {
            return [];
        } else if (lookup === undefined && isrcPattern.test(value.toUpperCase())) {
            lookup = value;
        }
        if (lookup !== undefined) {
            const id = lookup.trim().toUpperCase().replace(/-/g, '');
            if (!isrcPattern.test(id)) return [];
            const row = (await this.getCatalog(signal)).get(id);
            signal?.throwIfAborted();
            return row ? [toTrack(row)] : [];
        }
        const words = normalize(value).split(' ').filter(Boolean);
        if (!words.length) return [];
        const catalog = await this.getCatalog(signal);
        signal?.throwIfAborted();
        const matching = [...catalog.values()].filter(row => words.every(word => row.searchText.includes(word)));
        const exactTitle = words.join(' ');
        const rank = (row: Row) => row.searchTitle === exactTitle ? 2 : row.searchTitle.includes(exactTitle) ? 1 : 0;
        matching.sort((a, b) => rank(b) - rank(a) || a.title.localeCompare(b.title) || a.isrc.localeCompare(b.isrc));
        return matching.slice(0, Math.min(100, limit)).map(toTrack);
    }

    async resolve(track: Track, signal?: AbortSignal) {
        signal?.throwIfAborted();
        const id = track.ids.incompetech;
        if (!id || !isrcPattern.test(id)) return;
        const row = (await this.getCatalog(signal)).get(id);
        signal?.throwIfAborted();
        if (!row) throw new AudioUnavailableError('Incompetech recording unavailable.');
        const url = new URL(root + 'mp3-royaltyfree/' + encodeURIComponent(row.filename));
        return {
            source: this.name, id, url: trackPage(id), license,
            async open(signal: AbortSignal) {
                const response = await openMedia(url, ['incompetech.com'], signal);
                if (!/^(?:audio\/(?:mpeg|mp3|x-mp3)|application\/octet-stream)(?:;|$)/i.test(response.headers['content-type'] ?? '')) {
                    response.destroy();
                    throw new Error('Invalid Incompetech audio response.');
                }
                return response;
            }
        };
    }
}
