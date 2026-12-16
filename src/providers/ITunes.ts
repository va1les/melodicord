import { setTimeout as delay } from 'node:timers/promises';
import { readJson, retryAfter } from '../audio/HTTP';
import { Track } from '../Track';
import type { MetadataProvider, SearchOptions } from './types';

export interface ITunesOptions {
    country?: string;
}

export interface ITunesPurchaseOffer {
    source: 'itunes';
    trackId: string;
    url: string;
    country: string;
    price: number;
    currency: string;
}

interface AppleSong {
    track: Track;
    collectionId?: string;
    offer?: ITunesPurchaseOffer;
}

type LookupOptions = Pick<SearchOptions, 'market' | 'signal'>;

const api = 'https://itunes.apple.com';
const storefronts = new Set(['itunes.apple.com', 'music.apple.com']);
const identifier = /^[1-9]\d{0,14}$/;
const intervalMs = 3100;

function countryCode(value: string) {
    if (!/^[a-z]{2}$/i.test(value)) throw new RangeError('Invalid iTunes storefront country.');
    return value.toUpperCase();
}

function id(value: unknown): string | undefined {
    if (typeof value !== 'number' && typeof value !== 'string') return;
    const text = String(value);
    return identifier.test(text) ? text : undefined;
}

function text(value: unknown) {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function integer(value: unknown) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function storefrontLink(value: string) {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return;
    }
    if (url.protocol !== 'https:' || !storefronts.has(url.hostname) || url.username || url.password || url.port) return;
    const path = /^\/([a-z]{2})\/(song|album)\/(?:[^/]+\/)?(?:id)?([1-9]\d{0,14})\/?$/i.exec(url.pathname);
    if (!path) return;
    const store = path[1]!.toUpperCase();
    const kind = path[2]!.toLowerCase();
    const trackParameters = url.searchParams.getAll('i');
    if (trackParameters.length > 1 || (trackParameters.length && (kind !== 'album' || !id(trackParameters[0])))) return;
    const trackId = kind === 'song' ? path[3] : trackParameters[0];
    const albumId = kind === 'album' ? path[3] : undefined;

    url.search = kind === 'album' && trackId ? new URLSearchParams({ i: trackId }).toString() : '';
    url.hash = '';
    return { trackId, albumId, store, url: url.toString() };
}

function toSong(raw: unknown, country: string): AppleSong | undefined {
    if (!raw || typeof raw !== 'object') return;
    const item = raw as Record<string, unknown>;
    if (item.wrapperType !== 'track' || item.kind !== 'song') return;

    const trackId = id(item.trackId);
    const title = text(item.trackName);
    if (!trackId || !title) return;
    const artist = text(item.artistName);
    const suppliedLink = text(item.trackViewUrl);
    const link = suppliedLink ? storefrontLink(suppliedLink) : undefined;
    const url = link?.trackId === trackId && link?.store === country ? link.url : undefined;

    const price = item.trackPrice;
    const currency = item.currency;
    const offer = url && typeof price === 'number' && Number.isFinite(price) && price >= 0
        && typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)
        ? { source: 'itunes' as const, trackId, url, country, price, currency }
        : undefined;
    const genre = text(item.primaryGenreName);
    return {
        collectionId: id(item.collectionId),
        offer,
        track: new Track({
            from: 'itunes', id: trackId, title,
            artists: artist ? [{ name: artist }] : undefined,
            album: text(item.collectionName),
            milliseconds: integer(item.trackTimeMillis),
            discNumber: integer(item.discNumber),
            trackNumber: integer(item.trackNumber),
            releaseDate: /^\d{4}-\d{2}-\d{2}/.exec(text(item.releaseDate) ?? '')?.[0],
            genres: genre ? [genre] : undefined,
            url, downloadAllowed: false
        })
    };
}

/** iTunes Store catalog search. This provider never opens or exposes audio or previews. */
export class ITunes implements MetadataProvider {
    readonly name = 'itunes';
    readonly country: string;
    private pending = Promise.resolve();
    private nextRequest = 0;

    constructor({ country = 'US' }: ITunesOptions = {}) {
        this.country = countryCode(country);
    }

    private request(path: 'lookup' | 'search', params: Record<string, string>, signal?: AbortSignal): Promise<unknown[]> {
        const url = api + '/' + path + '?' + new URLSearchParams(params);
        const result = this.pending.then(async () => {
            signal?.throwIfAborted();
            const wait = this.nextRequest - Date.now();
            if (wait > 15000) throw new Error('iTunes rate limited. Retry in ' + Math.ceil(wait / 1000) + ' seconds.');
            if (wait > 0) await delay(wait, undefined, { signal });
            this.nextRequest = Date.now() + intervalMs;

            const timeout = AbortSignal.timeout(10000);
            const response = await fetch(url, {
                headers: { Accept: 'application/json' },
                redirect: 'error',
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout
            });
            if (!response.ok) {
                await response.body?.cancel();
                if (response.status === 429 || response.status === 503) {
                    const seconds = retryAfter(response.headers);
                    if (seconds !== undefined) this.nextRequest = Math.max(this.nextRequest, Date.now() + seconds * 1000);
                }
                throw new Error('iTunes HTTP ' + response.status);
            }
            const data = await readJson<{ results?: unknown } | null>(response);
            if (!Array.isArray(data?.results)) throw new Error('Invalid iTunes API response.');
            return data.results;
        });
        this.pending = result.then(() => {}, () => {});
        return result;
    }

    private async lookupSong(trackId: string, { market = this.country, signal }: LookupOptions) {
        if (!id(trackId)) throw new RangeError('Invalid iTunes track id.');
        const country = countryCode(market);
        const results = await this.request('lookup', { id: trackId, country, entity: 'song' }, signal);
        return results.map(item => toSong(item, country)).find(song => song?.track.id === trackId);
    }

    async lookup(trackId: string, options: LookupOptions = {}): Promise<Track | undefined> {
        return (await this.lookupSong(trackId, options))?.track;
    }

    /** A storefront listing, not a confirmed purchase, checkout, or permission to export the content. */
    async findPurchase(trackId: string, options: LookupOptions = {}): Promise<ITunesPurchaseOffer | undefined> {
        return (await this.lookupSong(trackId, options))?.offer;
    }

    async search(query: string, { limit = 10, market = this.country, signal }: SearchOptions = {}): Promise<Track[]> {
        if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Invalid search limit.');
        const country = countryCode(market);
        const resultLimit = Math.min(200, limit);
        const term = query.trim();
        if (!term) return [];
        const link = storefrontLink(term);
        const trackId = link?.trackId ?? /^itunes:([1-9]\d{0,14})$/i.exec(term)?.[1];
        if (trackId) {
            const track = await this.lookup(trackId, { market: country, signal });
            return track ? [track] : [];
        }

        const albumId = link?.albumId;
        if (!albumId && /^(?:[a-z][\w+.-]*:\/\/|(?:itunes|spotify|jamendo|musicbrainz|isrc|audius|archive):)/i.test(term)) return [];
        const results = albumId
            ? await this.request('lookup', { id: albumId, entity: 'song', country, limit: String(resultLimit) }, signal)
            : await this.request('search', { term, media: 'music', entity: 'song', country, limit: String(resultLimit) }, signal);
        const tracks = new Map<string, Track>();
        for (const raw of results) {
            const song = toSong(raw, country);
            if (!song?.track.id || (albumId && song.collectionId !== albumId) || tracks.has(song.track.id)) continue;
            tracks.set(song.track.id, song.track);
            if (tracks.size >= resultLimit) break;
        }
        return [...tracks.values()];
    }
}
