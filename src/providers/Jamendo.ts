import { setTimeout as delay } from 'node:timers/promises';
import { openMedia, readJson, retryAfter } from '../audio/HTTP';
import { Matcher } from '../Matcher';
import { Track } from '../Track';
import type { AudioProvider, MetadataProvider, SearchOptions } from './types';

interface Item {
    id: string;
    name: string;
    artist_name?: string;
    album_name?: string;
    position?: number;
    releasedate?: string;
    duration?: number;
    shareurl?: string;
    image?: string;
    license_ccurl?: string;
    audiodownload_allowed?: boolean;
    audio?: string;
    audiodownload?: string;
    musicinfo?: { tags?: { genres?: string[] } };
}

interface JamendoResponse {
    headers: { status: string; code: number; error_message?: string };
    results: Item[];
}

function toTrack(item: Item) {
    return new Track({
        from: 'jamendo', id: String(item.id), title: item.name, url: item.shareurl,
        artists: item.artist_name ? [{ name: item.artist_name }] : [],
        album: item.album_name || undefined, releaseDate: item.releasedate || undefined,
        milliseconds: item.duration ? Math.round(item.duration * 1000) : undefined,
        trackNumber: item.position || undefined, genres: item.musicinfo?.tags?.genres,
        thumbnail: item.image || undefined, license: item.license_ccurl || undefined,
        downloadAllowed: item.audiodownload_allowed === true
    });
}

export class Jamendo implements MetadataProvider, AudioProvider {
    readonly name = 'jamendo';
    #clientId: string;

    constructor({ clientId }: { clientId: string }) {
        if (!clientId) throw new Error('Jamendo clientId is required.');
        this.#clientId = clientId;
    }

    private async request(params: Record<string, string>, signal?: AbortSignal, retry = true): Promise<Item[]> {
        const query = new URLSearchParams({
            client_id: this.#clientId, format: 'json', include: 'musicinfo',
            audioformat: 'mp32', ...params
        });
        const timeout = AbortSignal.timeout(15000);
        const response = await fetch('https://api.jamendo.com/v3.0/tracks/?' + query, {
            redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout
        });
        if (!response.ok) {
            await response.body?.cancel();
            const seconds = retryAfter(response.headers);
            if (retry && response.status === 429 && seconds !== undefined && seconds <= 15) {
                await delay(seconds * 1000, undefined, { signal });
                return this.request(params, signal, false);
            }
            throw new Error('Jamendo HTTP ' + response.status);
        }
        const data = await readJson<JamendoResponse>(response);
        if (data.headers.status !== 'success') throw new Error('Jamendo API error ' + data.headers.code);
        return data.results;
    }

    async search(query: string, { limit = 10, signal }: SearchOptions = {}) {
        const id = /^(?:https:\/\/(?:www\.)?jamendo\.com\/track\/|jamendo:)(\d+)(?:[/?#].*)?$/.exec(query)?.[1];
        if (id) return [toTrack(await this.getItem(id, signal))];
        if (/^(https?:\/\/|spotify:|isrc:)/i.test(query)) return [];
        const items = await this.request({ search: query, limit: String(Math.min(200, limit)) }, signal);
        return items.map(toTrack);
    }

    private async getItem(id: string, signal?: AbortSignal) {
        if (!/^\d+$/.test(id)) throw new Error('Invalid Jamendo track ID.');
        const [item] = await this.request({ id }, signal);
        if (!item || String(item.id) !== id) throw new Error('Jamendo track unavailable.');
        return item;
    }

    async resolve(track: Track, signal?: AbortSignal, purpose: 'playback' | 'export' = 'playback') {
        if (track.from === 'local') return;
        if (track.from === this.name && track.downloadAllowed === false) {
            throw new Error('Jamendo artist does not allow downloads.');
        }
        let id = track.ids.jamendo;
        if (!id) {
            if (!track.author) return;
            const candidates = await this.search(track.author.name + ' ' + track.title, { signal });
            id = Matcher.match(track, candidates).id!;
        }
        const item = await this.getItem(id, signal);
        if (item.audiodownload_allowed !== true) throw new Error('Jamendo artist does not allow downloads.');
        const link = purpose === 'export' ? item.audiodownload : item.audio;
        if (!link) throw new Error('Jamendo audio unavailable for ' + purpose + '.');
        return {
            source: this.name, id, license: item.license_ccurl, url: item.shareurl,
            async open(signal: AbortSignal) {
                const response = await openMedia(new URL(link), ['jamendo.com'], signal);
                if (!/^(audio\/|application\/octet-stream)/i.test(response.headers['content-type'] ?? '')) {
                    response.destroy();
                    throw new Error('Invalid Jamendo audio response.');
                }
                return response;
            }
        };
    }
}
