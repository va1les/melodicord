import { setTimeout as delay } from 'node:timers/promises';
import { readJson, retryAfter } from '../audio/HTTP';
import { Track, type PlaylistInfo } from '../Track';
import type { MetadataProvider, SearchOptions } from './types';

export interface SpotifyClientOptions {
    clientId: string;
    clientSecret: string;
    market?: string;
}

interface SpotifyItem {
    id?: string;
    name?: string;
    type?: string;
    external_urls?: { spotify?: string };
    images?: { url: string }[];
    artists?: SpotifyItem[];
    album?: SpotifyItem;
    owner?: { display_name?: string; external_urls?: { spotify?: string } };
    duration_ms?: number;
    track_number?: number;
    disc_number?: number;
    release_date?: string;
    external_ids?: { isrc?: string };
    is_playable?: boolean;
    is_local?: boolean;
    restrictions?: { reason?: string };
    item?: SpotifyItem | null;
    track?: SpotifyItem | null;
}

interface Page {
    items: (SpotifyItem | null)[];
    next?: string | null;
}

export class SpotifyError extends Error {
    constructor(readonly status: number, readonly retryAfter?: number, detail?: string) {
        super('Spotify HTTP ' + status + (detail ? ': ' + detail : ''));
    }
}

function toTrack(item: SpotifyItem | null | undefined, playlist?: PlaylistInfo, album = item?.album) {
    if (!item?.id || !item.name || item.is_local || item.is_playable === false || item.restrictions?.reason) return;
    if (item.type && item.type !== 'track') return;

    return new Track({
        id: item.id,
        title: item.name,
        artists: item.artists?.flatMap(artist => artist?.name
            ? [{ name: artist.name, url: artist.external_urls?.spotify }] : []),
        album: album?.name,
        albumArtist: album?.artists?.map(artist => artist.name).filter(Boolean).join(', ') || undefined,
        trackNumber: item.track_number,
        discNumber: item.disc_number,
        milliseconds: item.duration_ms,
        releaseDate: album?.release_date,
        thumbnail: album?.images?.[0]?.url,
        isrc: item.external_ids?.isrc,
        from: 'spotify',
        url: item.external_urls?.spotify,
        playlist
    });
}

const api = 'https://api.spotify.com/v1/';

export class Spotify implements MetadataProvider {
    readonly name = 'spotify';
    #authorization: string;
    private market?: string;
    #token?: string;
    private expires = 0;
    private refreshing?: Promise<string>;

    constructor({ clientId, clientSecret, market }: SpotifyClientOptions) {
        if (!clientId || !clientSecret) throw new Error('Spotify clientId and clientSecret are required.');
        this.#authorization = 'Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64');
        this.market = market;
    }

    private async request<T>(url: string, init: RequestInit, retry = true): Promise<T> {
        const timeout = AbortSignal.timeout(15000);
        const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
        const response = await fetch(url, { ...init, signal, redirect: 'error' });
        if (response.ok) return readJson<T>(response);

        const body = await readJson<{
            error?: string | { reason?: string; message?: string };
        }>(response).catch(() => null);
        const detail = typeof body?.error === 'string' ? body.error : body?.error?.reason ?? body?.error?.message;
        const seconds = retryAfter(response.headers);

        if (response.status === 429 && retry && seconds !== undefined && seconds <= 30 && detail !== 'QUOTA_EXCEEDED') {
            await delay(seconds * 1000, undefined, { signal: init.signal ?? undefined });
            return this.request<T>(url, init, false);
        }
        throw new SpotifyError(response.status, Number.isFinite(seconds) ? seconds : undefined, detail);
    }

    async getAccessToken(): Promise<string> {
        if (this.#token && Date.now() < this.expires) return this.#token;
        if (!this.refreshing) {
            this.refreshing = this.request<{ access_token: string; expires_in: number }>(
                'https://accounts.spotify.com/api/token', {
                    method: 'POST',
                    headers: {
                        Authorization: this.#authorization,
                        'Content-Type': 'application/x-www-form-urlencoded'
                    },
                    body: 'grant_type=client_credentials'
                }
            ).then(({ access_token, expires_in }) => {
                if (!access_token || !(expires_in > 0)) throw new Error('Invalid Spotify token response.');
                this.#token = access_token;
                this.expires = Date.now() + expires_in * 1000;
                return access_token;
            }).finally(() => this.refreshing = undefined);
        }
        return this.refreshing;
    }

    private async get<T>(url: string, signal?: AbortSignal, retry = true): Promise<T> {
        if (!url.startsWith(api)) throw new Error('Invalid Spotify page URL.');
        signal?.throwIfAborted();
        const token = await this.getAccessToken();

        try {
            return await this.request<T>(url, { headers: { Authorization: 'Bearer ' + token }, signal });
        } catch (error) {
            if (!(error instanceof SpotifyError) || error.status !== 401) throw error;
            if (this.#token === token) this.#token = undefined;
            if (!retry) throw error;
            return this.get<T>(url, signal, false);
        }
    }

    async search(query: string, { market = this.market, limit = 1, signal }: SearchOptions = {}) {
        if (!Number.isInteger(limit) || limit < 1 || limit > 1010) throw new RangeError('Invalid search limit.');
        const params = new URLSearchParams();
        if (market) params.set('market', market);
        const match = /^(?:https:\/\/open\.spotify\.com\/(?:intl-[a-z]+\/)?|spotify:)(track|album|playlist|artist)[/:]([a-zA-Z0-9]{22})(?:[/?#].*)?$/.exec(query);
        const type = match?.[1];
        const path = match ? api + type + 's/' + match[2] : api + 'search';
        const tracks: Track[] = [];
        let playlist: PlaylistInfo | undefined;
        let album: SpotifyItem | undefined;
        let next: string | null | undefined;

        if (type === 'artist') throw new Error('Spotify artist top tracks are not available in the Personal API.');
        if (type === 'track') {
            const track = toTrack(await this.get<SpotifyItem>(path + '?' + params, signal));
            return track ? [track] : [];
        }
        if (type === 'album' || type === 'playlist') {
            const info = await this.get<SpotifyItem>(path + '?' + params, signal);
            if (type === 'album') album = info;
            const name = info.owner?.display_name ?? info.artists?.[0]?.name;
            playlist = {
                type, name: info.name, url: info.external_urls?.spotify, thumbnail: info.images?.[0]?.url,
                author: name ? { name, url: info.owner?.external_urls?.spotify ?? info.artists?.[0]?.external_urls?.spotify } : undefined
            };
            params.set('limit', '50');
            next = path + (album ? '/tracks?' : '/items?') + params;
        } else {
            if (/^(?:https:\/\/(?:musicbrainz\.org|(?:www\.)?jamendo\.com)\/|jamendo:|isrc:)/i.test(query)) return [];
            if (/^(https?:\/\/|spotify:)/i.test(query)) throw new Error('Unsupported music URL.');
            params.set('q', query);
            params.set('type', 'track');
            params.set('limit', String(Math.min(10, limit)));
            next = path + '?' + params;
        }

        const visited = new Set<string>();
        let scanned = 0;
        while (next) {
            if (visited.has(next)) throw new Error('Repeated Spotify page.');
            visited.add(next);
            const page: Page = type ? await this.get<Page>(next, signal)
                : (await this.get<{ tracks: Page }>(next, signal)).tracks;
            if (!Array.isArray(page?.items)) throw new Error('Missing Spotify items.');

            const items = type ? page.items : page.items.slice(0, limit - scanned);
            scanned += items.length;
            for (const entry of items) {
                if (!entry || entry.is_local) continue;
                const item = type === 'playlist' ? entry.item ?? entry.track : entry;
                const track = toTrack(item, playlist, album ?? item?.album);
                if (track) tracks.push(track);
            }
            if (!type && scanned >= limit) break;
            next = page.next;
            if (!type && next && Number(new URL(next).searchParams.get('offset')) > 1000) break;
        }
        return tracks;
    }
}
