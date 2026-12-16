import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { openMedia, readJson } from '../audio/HTTP';
import { Matcher } from '../Matcher';
import { Track } from '../Track';
import { AudioUnavailableError, type AudioProvider, type AudioPurpose, type MetadataProvider, type SearchOptions } from './types';

export type OpenSubsonicOptions = { baseUrl: string; name?: string } & (
    { apiKey: string; username?: never; password?: never; legacyPassword?: never }
    | { apiKey?: never; username: string; password: string; legacyPassword?: boolean }
);

type Song = {
    id?: string;
    title?: string;
    artist?: string;
    artists?: { name?: string }[];
    album?: string;
    albumArtist?: string;
    duration?: number;
    year?: number;
    discNumber?: number;
    track?: number;
    genre?: string;
    isrc?: string | string[];
    isDir?: boolean;
    isVideo?: boolean;
    type?: string;
    mediaType?: string;
};

interface Envelope {
    'subsonic-response'?: {
        status?: string;
        error?: { code?: number };
        song?: Song;
        searchResult3?: { song?: Song[] };
    };
}

function text(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function trackId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(value);
}

function number(value?: number) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Authorized collection only. Use a distinct name per server/account if configuring more than one. */
export class OpenSubsonic implements MetadataProvider, AudioProvider {
    readonly name: string;
    #base: URL;
    #auth: () => Record<string, string>;

    constructor(options: OpenSubsonicOptions) {
        this.name = options.name ?? 'subsonic';
        if (!/^[a-z][a-z0-9-]{0,31}$/.test(this.name)) throw new TypeError('Invalid Subsonic provider name.');
        let base: URL;
        try {
            base = new URL(options.baseUrl);
        } catch {
            throw new TypeError('Subsonic requires a public HTTPS server URL.');
        }
        if (base.protocol !== 'https:' || base.username || base.password || base.port || base.search || base.hash
            || !base.hostname.includes('.') || base.hostname.endsWith('.') || isIP(base.hostname)) {
            throw new TypeError('Subsonic requires a public HTTPS server URL without credentials, query, fragment or custom port.');
        }
        base.pathname = base.pathname.replace(/\/+$/, '') + '/';
        this.#base = base;

        if (text(options.apiKey) && options.username === undefined && options.password === undefined) {
            const apiKey = options.apiKey;
            this.#auth = () => ({ apiKey: apiKey! });
        } else if (options.apiKey === undefined && text(options.username) && text(options.password)) {
            const { username, password, legacyPassword } = options;
            if (legacyPassword) {
                this.#auth = () => ({ u: username!, p: 'enc:' + Buffer.from(password!).toString('hex') });
            } else {
                this.#auth = () => {
                    const salt = randomBytes(16).toString('hex');
                    // Subsonic specifies MD5(password + salt); this is not password storage or TLS replacement.
                    const token = createHash('md5').update(password! + salt).digest('hex');
                    return { u: username!, t: token, s: salt };
                };
            }
        } else {
            throw new TypeError('Subsonic requires an API key or a username and dedicated Subsonic password.');
        }
    }

    private url(endpoint: 'search3' | 'getSong' | 'download', params: Record<string, string>) {
        const url = new URL('rest/' + endpoint + '.view', this.#base);
        url.search = new URLSearchParams({ ...params, ...this.#auth(), v: '1.16.1', c: 'Melodicord', f: 'json' }).toString();
        return url;
    }

    private async request(endpoint: 'search3' | 'getSong', params: Record<string, string>, signal?: AbortSignal) {
        const timeout = AbortSignal.timeout(15000);
        const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
        // Credentials are mandated query parameters. Never pass them to any redirect target.
        const response = await openMedia(this.url(endpoint, params), [this.#base.hostname], deadline, 0);
        let envelope: Envelope;
        try {
            const body = Readable.toWeb(response) as ReadableStream<Uint8Array>;
            envelope = await readJson<Envelope>(new Response(body));
        } catch {
            deadline.throwIfAborted();
            throw new Error('Invalid Subsonic API response.');
        }
        const payload = envelope?.['subsonic-response'];
        if (!payload || payload.status !== 'ok') {
            const error = payload?.error?.code;
            throw new Error('Subsonic API failure' + (Number.isSafeInteger(error) ? ' (' + error + ')' : '') + '.');
        }
        return payload;
    }

    private toTrack(song?: Song) {
        if (!song || !trackId(song.id) || song.isDir || song.isVideo || song.type && song.type !== 'music'
            || song.mediaType && song.mediaType !== 'song' && song.mediaType !== 'music') return;
        const title = text(song.title);
        if (!title) return;
        const artists = Array.isArray(song.artists)
            ? song.artists.flatMap(artist => text(artist?.name) ? [{ name: text(artist?.name)! }] : [])
            : [];
        const artist = text(song.artist);
        const duration = number(song.duration);
        const releaseDate = Number.isInteger(song.year) && song.year! >= 1000 && song.year! <= 9999 ? String(song.year) : undefined;
        const isrc = (Array.isArray(song.isrc) ? song.isrc : [song.isrc]).find(value =>
            typeof value === 'string' && /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/i.test(value));
        return new Track({
            id: song.id, from: this.name, title, artists: artists.length ? artists : artist ? [{ name: artist }] : [],
            album: text(song.album), albumArtist: text(song.albumArtist), releaseDate, isrc,
            milliseconds: duration ? Math.round(duration * 1000) : undefined,
            discNumber: number(song.discNumber), trackNumber: number(song.track),
            genres: text(song.genre) ? [text(song.genre)!] : undefined
            // Search result does not prove that the account may download, so do not mark downloadAllowed.
        });
    }

    async search(query: string, { limit = 10, signal }: SearchOptions = {}) {
        if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid Subsonic search limit.');
        const id = query.startsWith(this.name + ':') ? query.slice(this.name.length + 1) : undefined;
        if (id !== undefined) {
            const song = await this.song(id, signal);
            return song ? [song] : [];
        }
        if (!query.trim() || /^(https?:\/\/|spotify:|isrc:)/i.test(query)) return [];
        const songCount = Math.min(50, limit);
        const payload = await this.request('search3', { query, songCount: String(songCount), artistCount: '0', albumCount: '0' }, signal);
        const songs = payload.searchResult3?.song;
        if (songs === undefined) return [];
        if (!Array.isArray(songs)) throw new Error('Invalid Subsonic search response.');
        return songs.slice(0, songCount).flatMap(song => {
            const track = this.toTrack(song);
            return track ? [track] : [];
        });
    }

    private async song(id: string, signal?: AbortSignal) {
        if (!trackId(id)) throw new AudioUnavailableError('Invalid Subsonic track ID.');
        const result = await this.request('getSong', { id }, signal);
        if (!result.song) return;
        if (result.song.id !== id) throw new AudioUnavailableError('Unexpected Subsonic track ID.');
        return this.toTrack(result.song);
    }

    async resolve(track: Track, signal?: AbortSignal, purpose: AudioPurpose = 'playback') {
        if (track.from === 'local') return;
        let id = Object.hasOwn(track.ids, this.name) ? track.ids[this.name] : undefined;
        if (!id) {
            if (!track.author || track.playlist) return;
            const candidates = await this.search(track.author.name + ' ' + track.title, { signal });
            id = Matcher.match(track, candidates).id;
        }
        const candidate = id ? await this.song(id, signal) : undefined;
        if (!candidate?.id) throw new AudioUnavailableError('Subsonic track unavailable.');
        const downloadId = candidate.id;
        const open = async (abort: AbortSignal) => {
            const response = await openMedia(this.url('download', { id: downloadId }), [this.#base.hostname], abort, 0);
            if (!/^(?:audio\/[\w.+-]+|application\/(?:octet-stream|ogg))(?:$|[;\s])/i.test(response.headers['content-type'] ?? '')) {
                response.destroy();
                throw new AudioUnavailableError('Subsonic did not return an audio file. Check download permissions.');
            }
            return response;
        };
        if (purpose === 'export') {
            // Search metadata proves neither the account's download permission nor binary availability.
            const timeout = AbortSignal.timeout(15000);
            const probe = await open(signal ? AbortSignal.any([signal, timeout]) : timeout);
            probe.destroy();
        }
        return { source: this.name, id: downloadId, open };
    }
}