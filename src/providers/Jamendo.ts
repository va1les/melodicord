import { setTimeout as delay } from 'node:timers/promises';
import { Readable } from 'node:stream';
import { openMedia, readJson, retryAfter } from '../audio/HTTP';
import { Matcher } from '../Matcher';
import { Track } from '../Track';
import { AudioUnavailableError, type AudioLoader, type AudioProvider, type AudioPurpose, type MetadataProvider, type SearchOptions } from './types';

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
        from: 'jamendo', id: String(item.id), title: item.name,
        url: item.shareurl || 'https://www.jamendo.com/track/' + item.id,
        artists: item.artist_name ? [{ name: item.artist_name }] : [],
        album: item.album_name || undefined, releaseDate: item.releasedate || undefined,
        milliseconds: item.duration ? Math.round(item.duration * 1000) : undefined,
        trackNumber: item.position || undefined, genres: item.musicinfo?.tags?.genres,
        thumbnail: item.image || undefined, license: item.license_ccurl || undefined,
        playbackAvailable: !!item.audio, downloadAllowed: item.audiodownload_allowed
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

    private async getItem(id: string, signal?: AbortSignal, audiodlformat = 'mp32') {
        if (!/^\d+$/.test(id)) throw new Error('Invalid Jamendo track ID.');
        const [item] = await this.request({ id, audiodlformat }, signal);
        if (!item) throw new AudioUnavailableError('Jamendo track unavailable.');
        if (String(item.id) !== id) throw new Error('Unexpected Jamendo track ID.');
        return item;
    }

    loaders(track: Track, format = 'mp3'): AudioLoader[] {
        const formats = track.downloadAllowed === false ? ['mp32'] : format === 'mp3' ? ['mp32', 'flac'] : ['flac', 'mp32'];
        return formats.map(name => ({ name, resolve: signal => this.resolve(track, signal, 'export', name) }));
    }

    async resolve(track: Track, signal?: AbortSignal, purpose: AudioPurpose = 'playback', format = 'mp32') {
        if (track.from === 'local') return;
        const streamOnly = purpose === 'playback';
        if (!streamOnly && track.from === this.name && track.downloadAllowed === false) {
            throw new Error('Jamendo artist does not allow downloads.');
        }
        let id = track.ids.jamendo;
        if (!id) {
            if (!track.author) return;
            const candidates = await this.search(track.author.name + ' ' + track.title, { signal });
            id = Matcher.match(track, candidates).id!;
        }
        const item = await this.getItem(id, signal, format);
        if (!streamOnly && item.audiodownload_allowed !== true) throw new Error('Jamendo artist does not allow downloads.');
        const link = streamOnly ? item.audio : item.audiodownload;
        if (!link) throw new AudioUnavailableError('Jamendo audio unavailable for ' + purpose + '.');
        return {
            source: this.name, id, streamOnly, license: item.license_ccurl,
            url: item.shareurl || 'https://www.jamendo.com/track/' + id,
            async open(signal: AbortSignal) {
                const response = await openMedia(new URL(link), ['jamendo.com'], signal);
                if (/^(audio\/|application\/octet-stream)/i.test(response.headers['content-type'] ?? '')) return response;
                // Some Jamendo storage nodes label binary downloads as text/html.
                return Readable.from((async function* () {
                    let header = Buffer.alloc(0);
                    let verified = false;
                    for await (const chunk of response) {
                        if (verified) { yield chunk; continue; }
                        header = Buffer.concat([header, chunk]);
                        if (header.length < 4) continue;
                        if (!header.subarray(0, 3).equals(Buffer.from('ID3')) && !header.subarray(0, 4).equals(Buffer.from('fLaC'))
                            && !(header[0] === 255 && (header[1]! & 0xe6) === 0xe2)) {
                            throw new Error('Invalid Jamendo audio response.');
                        }
                        verified = true;
                        yield header;
                    }
                    if (!verified) throw new Error('Empty Jamendo audio response.');
                })(), { objectMode: false });
            }
        };
    }
}
