import { Readable } from 'node:stream';
import { openSoundCloud, type StreamContainer } from './SoundCloudStream';
import { Cache } from '../Cache';
import { setTimeout as delay } from 'node:timers/promises';
import { openMedia } from '../audio/HTTP';
import { Track, type CatalogArtist, type CatalogCollection, type TrackAuthor, type TrackOptions } from '../Track';
import { failure, integer, sharedRead, type PendingReads, ProviderError, TaskQueue, ValidationError } from '../Runtime';
import { AudioUnavailableError, ProtectedStreamError, type AudioLoader, type AudioProvider, type AudioPurpose, type MetadataProvider, type SearchOptions } from './types';
import { searchSoundCloudMetadata, YtDlp, type YtDlpOptions } from './YtDlpSearch';
import { ApiUnavailable, SoundCloudApi } from './SoundCloudApi';
import { expandShare, invalidLink, missingResource, permalink, soundCloudLink } from './SoundCloudUrl';

export interface SoundCloudOptions extends YtDlpOptions {
    fetch?: typeof fetch;
    timeout?: number;
    apiTimeout?: number;
    concurrency?: number;
    api?: boolean;
    native?: boolean;
    hlsConcurrency?: number;
    userAgent?: string;
}

const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
type Row = Record<string, unknown>;
export interface SoundCloudSet {
    id: string;
    url: string;
    type: 'album' | 'playlist';
    title: string;
    artist: string;
    trackIds: string[];
}

export type ResolvedSoundCloudUrl =
    | { type: 'track'; url: string; track: Track }
    | { type: 'artist'; url: string; artist: CatalogArtist }
    | { type: 'album'; url: string; collection: SoundCloudSet }
    | { type: 'playlist'; url: string; collection: SoundCloudSet };

interface CachedSet {
    summary: CatalogCollection;
    tracks: { id?: string; track?: TrackOptions }[];
}

function publicSet(set: CachedSet): SoundCloudSet {
    const { id, url, type, title, author } = set.summary;
    const trackIds = set.tracks.slice(0, 500).flatMap(row => row.id ? [row.id] : []);
    return { id, url, type, title, artist: author.name, trackIds };
}

const audioHosts = ['www.dropbox.com', 'dropbox.com', 'dl.dropboxusercontent.com', 'incompetech.com'];
const types = new Set(['mp3', 'wav', 'flac', 'ogg', 'opus', 'm4a', 'aac']);
const openLicenses = new Set(['cc0', 'cc-by', 'cc-by-sa', 'cc-by-nc', 'cc-by-nc-sa']);
const tidy = (x: unknown, max = 240) => typeof x === 'string'
    ? x.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, max) : '';
const obj = (x: unknown): Row => x && typeof x === 'object' && !Array.isArray(x) ? x as Row : {};

const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const identifier = (value: unknown) => (typeof value === 'number' || typeof value === 'string') &&
    /^[1-9]\d{0,14}$/.test(String(value)) ? String(value) : undefined;
const date = (value: unknown) => /^\d{4}-\d{2}-\d{2}/.exec(tidy(value, 40))?.[0];
const isCatalog = (url: string) => url.startsWith('https://api-v2.soundcloud.com/') ||
    url === 'https://soundcloud.com/' || url.startsWith('https://a-v2.sndcdn.com/');
const address = /^(?:[a-z][\w+.-]*:|\/\/|(?:[\w.-]+\.)?soundcloud\.com\/)/i;

function artistFile(data: Row) {
    if (!openLicenses.has(tidy(data.license, 50).toLowerCase()) || typeof data.description !== 'string') return;
    const desc = data.description.slice(0, 8000);
    const matches = [...desc.matchAll(/(?:^|\n)[ \t]*(?:free download|download for free|\u0431\u0435\u0441\u043f\u043b\u0430\u0442\u043d\u043e \u0441\u043a\u0430\u0447\u0430\u0442\u044c)[ \t]*[:–—-][ \t]*(https:\/\/[^\s<>"]+)/gi)];
    const urls = new Map<string, { url: URL; ext: string }>();
    for (const match of matches) {
        try {
            const url = new URL(match[1]!);
            if (!['dropbox.com','www.dropbox.com','incompetech.com'].includes(url.hostname)
                || url.username || url.password || url.port || url.protocol !== 'https:') continue;
            const ext = /\.([a-z0-9]+)$/i.exec(decodeURIComponent(url.pathname))?.[1]?.toLowerCase();
            if (!ext || !types.has(ext)) continue;
            if (url.hostname.endsWith('dropbox.com')) {
                if (!/^\/(?:s\/[a-z0-9]+\/|scl\/fi\/[a-z0-9]+\/)/i.test(url.pathname)) continue;
                url.searchParams.delete('dl'); url.searchParams.set('raw', '1');
            }
            url.hash = '';
            urls.set(url.href, { url, ext });
        } catch { /* malformed or ambiguous author link */ }
    }
    return urls.size === 1 ? urls.values().next().value : undefined;
}

/** The public loudness profile SoundCloud draws under every track. */
function waveformLink(value: unknown) {
    return typeof value === 'string' && /^https:\/\/wave\.sndcdn\.com\/[\w-]{4,64}_m\.json$/.test(value) ? value : undefined;
}

/** Max-pool loudness samples into `points` buckets, scaled so the loudest bucket is 1. */
export function peaks(samples: readonly number[], points: number) {
    if (!samples.length) return [];
    const size = Math.min(points, samples.length);
    const out = Array.from({ length: size }, (_, i) => {
        let top = 0;
        const end = Math.max(Math.floor(((i + 1) * samples.length) / size), Math.floor((i * samples.length) / size) + 1);
        for (let j = Math.floor((i * samples.length) / size); j < end; j++) top = Math.max(top, samples[j] ?? 0);
        return top;
    });
    const loudest = Math.max(...out);
    return loudest > 0 ? out.map(v => Math.round((v / loudest) * 1000) / 1000) : out;
}

function cover(value: unknown) {
    if (typeof value !== 'string') return;
    try {
        const url = new URL(value);
        if (url.protocol === 'https:' && url.hostname.endsWith('.sndcdn.com') && !url.port &&
            !url.username && !url.password && !url.search && /\.(?:jpe?g|png)$/i.test(url.pathname)) return url.href;
    } catch { /* invalid address */ }
}

function author(data: Row): TrackAuthor | undefined {
    const name = tidy(data.username);
    if (name) return { name, id: identifier(data.id), url: permalink(data.permalink_url, 'profile'),
        avatar: cover(data.avatar_url), verified: typeof data.verified === 'boolean' ? data.verified : undefined };
}

function parsePage(html: string, type = 'sound'): Row | undefined {
    const raw = /window\.__sc_hydration\s*=\s*(\[[\s\S]*?\])\s*;?\s*<\/script>/i.exec(html)?.[1];
    if (!raw) return;
    let rows: unknown;
    try { rows = JSON.parse(raw); }
    catch { throw new ProviderError('INVALID_RESPONSE', 'soundcloud.page', 'Invalid catalog page data.'); }
    if (!Array.isArray(rows)) return;
    return rows.find(x => obj(x).hydratable === type)?.data as Row | undefined;
}

function permitted(data: Row) {
    return !data.secret_token && data.sharing !== 'private' && !!identifier(data.id)
        && data.policy !== 'BLOCK' && data.policy !== 'SNIP';
}

function streamStatus(data: Row): TrackOptions['streamStatus'] {
    if (data.has_drm === true || data.drm === true) return 'protected';
    if (data.streamable === false) return 'unavailable';
    const formats = obj(data.media).transcodings;
    if (!Array.isArray(formats) || !formats.length) return 'unknown';
    const full = formats.map(obj).filter(row => row.snipped !== true && row.is_preview !== true);
    if (!full.length) return 'preview';
    const protectedFormat = (row: Row) => row.has_drm === true || row.drm === true ||
        /^(?:cbc|ctr)-/i.test(tidy(obj(row.format).protocol));
    if (full.every(protectedFormat)) return 'protected';
    return data.streamable === true && full.some(row => !protectedFormat(row) && /^(?:hls|progressive|http)$/i.test(tidy(obj(row.format).protocol)))
        ? 'candidate' : 'unknown';
}

export function canRetryStream(error: unknown) {
    return error instanceof ApiUnavailable || (error instanceof Error && error.name === 'TimeoutError') ||
        (error instanceof ProviderError && ['NETWORK_ERROR', 'TIMEOUT'].includes(error.code));
}

function checkStream(status: TrackOptions['streamStatus']) {
    if (status === 'protected') throw new ProtectedStreamError();
    if (status === 'preview') throw new ProviderError('FORMAT_UNAVAILABLE', 'resolveAudio',
        'Only a preview is available.', { provider: 'soundcloud', retryable: false });
}

function visible(data: Row) {
    return data.public === true && permitted(data);
}

function inCollection(track: TrackOptions, summary: CatalogCollection, position: number): TrackOptions {
    const { type, id, title, url, author, thumbnail, trackCount } = summary;
    return {
        ...track, playlist: { type, id, name: title, url, author, thumbnail, trackCount, position },
        ...(type === 'album' && {
            album: title, albumArtist: author.name, trackNumber: position, trackTotal: trackCount,
            releaseDate: summary.releaseDate ?? track.releaseDate, label: track.label ?? summary.label,
            thumbnail: track.thumbnail ?? thumbnail
        })
    };
}

async function batch<T, U>(items: T[], read: (item: T) => Promise<U>, signal: AbortSignal, concurrency: number) {
    const rows: U[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (next < items.length) {
            signal.throwIfAborted();
            const index = next++;
            rows[index] = await read(items[index]!);
        }
    }));
    return rows;
}

const key = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\u0451/g, '\u0435').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const removeDownload = (s: string) => s.replace(/\s*[-–—]\s*\[?FREE\s+D(?:OWNLOAD|ONWLOAD)\b.*$/i,'').trim();

function hasSignature(bytes: Buffer, ext: string) {
    if (bytes.length < 12) return false;
    const tag = bytes.subarray(0, 4).toString('ascii');
    if (ext === 'mp3') return tag.startsWith('ID3') || (bytes[0] === 255 && (bytes[1]! & 0xe0) === 0xe0 && (bytes[1]! & 0x06) !== 0);
    if (ext === 'aac') return bytes[0] === 255 && (bytes[1]! & 0xf6) === 0xf0;
    if (ext === 'flac') return tag === 'fLaC';
    if (ext === 'ogg' || ext === 'opus') return tag === 'OggS';
    if (ext === 'wav') return tag === 'RIFF' && bytes.subarray(8,12).toString('ascii') === 'WAVE';
    return ext === 'm4a' && bytes.subarray(4,8).toString('ascii') === 'ftyp';
}

export class SoundCloud implements AudioProvider, MetadataProvider {
    readonly name = 'soundcloud';
    readonly ytDlp: YtDlp;
    private readonly requests: TaskQueue;
    readonly #api?: SoundCloudApi;
    private readonly pending: PendingReads = new Map();
    private retryAt = 0;
    private apiFailures = 0;
    private apiSkipUntil = 0;
    private apiProbeAt = 0;
    private readonly apiTimeout: number;
    readonly capabilities = ['search', 'metadata', 'download', 'preview', 'artwork', 'artist', 'album', 'playlist'] as const;

    constructor(private readonly options: SoundCloudOptions = {}, private cache = new Cache()) {
        integer(options.hlsConcurrency ?? 8, 'soundCloud.hlsConcurrency', 1, 8);
        this.apiTimeout = integer(options.apiTimeout ?? 3000, 'soundCloud.apiTimeout', 1, 2147483647);
        this.ytDlp = new YtDlp(options);
        this.requests = new TaskQueue(integer(options.concurrency ?? 8, 'soundCloud.concurrency', 1, 8));
        if (options.api !== false) this.#api = new SoundCloudApi((url, signal) => this.page(url, signal),
            refresh => this.requests.add(signal => refresh(AbortSignal.any([signal, AbortSignal.timeout(this.apiTimeout)]))).result);
    }

    async dispose() {
        this.#api?.dispose();
        await this.requests.dispose();
    }

    private async apiRead<T>(signal: AbortSignal, read: (api: SoundCloudApi, deadline: AbortSignal) => Promise<T>) {
        signal.throwIfAborted();
        if (!this.#api) return;
        if (Date.now() < this.apiSkipUntil) {
            // Half-open: while suspended, let one request through every 30 seconds to notice recovery.
            if (Date.now() < this.apiProbeAt) return;
            this.apiProbeAt = Date.now() + 30000;
        }
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.apiTimeout)]);
        try {
            const value = await read(this.#api, deadline);
            deadline.throwIfAborted();
            this.apiFailures = this.apiSkipUntil = this.apiProbeAt = 0;
            return { value };
        } catch (error) {
            signal.throwIfAborted();
            // A changed or broken JSON schema degrades to the HTML pages instead of failing the search.
            const schema = error instanceof ProviderError && error.code === 'INVALID_RESPONSE' && error.operation === 'soundcloud.api';
            if (!(schema || error instanceof ApiUnavailable || (error as Error).name === 'TimeoutError' ||
                (error instanceof ProviderError && ['ACCESS_DENIED', 'NETWORK_ERROR', 'TIMEOUT'].includes(error.code)))) throw error;
            if (++this.apiFailures >= 3) {
                this.apiSkipUntil = Date.now() + 300000;
                this.apiProbeAt = Date.now() + 30000;
            }
        }
    }

    /** Share catalog reads only. The last departing reader cancels the underlying request. */
    private async lookup<T>(key: string, signal: AbortSignal | undefined, read: (abort: AbortSignal) => Promise<T>): Promise<T> {
        return sharedRead(this.pending, key, signal, abort => this.requests.add(read, { signal: abort }).result);
    }

    async warmup(signal: AbortSignal) {
        if (!this.#api) return false;
        return !!await this.lookup('warmup', signal, abort => this.apiRead(abort, async (api, deadline) => {
            await api.getClientId(deadline);
            return true;
        }));
    }

    private checkRate(response?: Response) {
        if (response?.status === 429) {
            const after = response.headers.get('retry-after');
            const time = after && /^\d+$/.test(after) ? Date.now() + Number(after) * 1000 : Date.parse(after ?? '');
            this.retryAt = Math.max(this.retryAt, Number.isFinite(time) ? time : Date.now() + 1000);
        }
        const limited = () => new ProviderError('RATE_LIMIT', 'soundcloud.page', 'Public SoundCloud page HTTP 429.',
            { provider: this.name, retryable: true });
        if (response?.status === 429 || Date.now() < this.retryAt) throw limited();
    }

    private async request(url: string, signal: AbortSignal, redirect: 'manual' | 'error') {
        signal.throwIfAborted();
        this.checkRate();
        const api = url.startsWith('https://api-v2.soundcloud.com/');
        let response: Response;
        try {
            response = await (this.options.fetch ?? fetch)(url, {
                method: 'GET', signal, redirect,
                headers: { 'User-Agent': this.options.userAgent ?? userAgent, Accept: api ? 'application/json' : 'text/html' }
            });
        } catch (error) {
            signal.throwIfAborted();
            if (isCatalog(url)) throw new ApiUnavailable();
            throw failure('soundcloud.page', error, this.name);
        }
        if (redirect === 'manual' || !response.ok || !response.body || signal.aborted) {
            await response.body?.cancel().catch(() => {});
            signal.throwIfAborted();
            if (response.status === 404 || response.status === 410) return;
            this.checkRate(response);
            if (redirect === 'manual' && response.status < 400) return response;
            if (response.status === 401 || response.status === 403) {
                throw new ProviderError('ACCESS_DENIED', 'soundcloud.page', 'SoundCloud access denied.',
                    { provider: this.name, retryable: false });
            }
            throw new ProviderError('NETWORK_ERROR', 'soundcloud.page', 'Public SoundCloud page HTTP ' + response.status + '.',
                { provider: this.name, retryable: response.status >= 500 || response.status === 408 });
        }
        return response;
    }

    private async expand(input: string, signal?: AbortSignal) {
        signal?.throwIfAborted();
        const link = soundCloudLink(input);
        if (!link || link.type !== 'short') return link?.url ?? input;
        const key = 'share:' + link.url;
        const cached = this.cache.get<string>(key);
        if (cached) return cached;
        return this.lookup(key, signal, async abort => {
            const deadline = AbortSignal.any([abort, AbortSignal.timeout(this.options.timeout ?? 10_000)]);
            const url = await expandShare(link.url, target => this.request(target, deadline, 'manual'));
            deadline.throwIfAborted();
            this.cache.set(key, url, 'metadata', 120000);
            return url;
        });
    }

    private async page(url: string, parent?: AbortSignal, untilHydration = false) {
        const deadline = AbortSignal.timeout(this.options.timeout ?? 10_000);
        const signal = parent ? AbortSignal.any([parent,deadline]) : deadline;
        const response = await this.request(url, signal, 'error');
        if (!response?.body) return;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let body = '', size = 0, marker = -1;
        try {
            for (;;) {
                signal.throwIfAborted();
                const { done, value } = await reader.read();
                if (done) break;
                size += value.byteLength;
                if (size > 4 * 1024 * 1024) {
                    await reader.cancel();
                    throw new Error('SoundCloud metadata response too large.');
                }
                const start = Math.max(0, body.length - 24);
                body += decoder.decode(value, { stream: true });
                if (untilHydration) {
                    if (marker < 0) marker = body.indexOf('window.__sc_hydration', start);
                    if (marker >= 0) {
                        const end = body.indexOf('</script>', Math.max(marker, start));
                        if (end >= 0) {
                            await reader.cancel();
                            signal.throwIfAborted();
                            return body.slice(0, end + 9);
                        }
                    }
                }
            }
        } catch (error) {
            signal.throwIfAborted();
            if (isCatalog(url) && error instanceof TypeError) throw new ApiUnavailable();
            throw error;
        } finally { reader.releaseLock(); }
        return body + decoder.decode();
    }

    private async info(url: string, signal = new AbortController().signal, resolve = true) {
        const api = resolve && this.#api ? await this.apiRead(signal, (client, deadline) => client.resolve(url, deadline)) : undefined;
        const data = api ? api.value : parsePage(await this.page(url, signal, true) ?? '');
        if (data?.kind && data.kind !== 'track') return;
        if (!data || permalink(data.permalink_url) !== url || !visible(data)) return;
        return data;
    }

    private async directTrack(url: string, signal?: AbortSignal) {
        const data = await this.lookup('direct:' + url, signal, abort => this.info(url, abort));
        return data && this.toTrack(url, data);
    }

    /** Read one exact public resource without enumerating its tracks. */
    async resolveUrl(input: string, signal: AbortSignal = new AbortController().signal): Promise<ResolvedSoundCloudUrl> {
        if (typeof input !== 'string') throw invalidLink();
        const link = soundCloudLink(await this.expand(input.trim(), signal));
        if (!link || link.type === 'short') throw invalidLink();
        const { url } = link;
        if (link.type === 'track') {
            const row = await this.directTrack(url, signal);
            if (row) return { type: 'track', url, track: new Track(row) };
        } else if (link.type === 'profile') {
            const [artist] = await this.searchArtists(url, 1, signal);
            if (artist) return { type: 'artist', url, artist };
        } else {
            const set = await this.readSet(url, signal);
            if (set) return { type: set.summary.type, url, collection: publicSet(set) };
        }
        throw missingResource();
    }

    private async catalogTrack(url: string, signal?: AbortSignal, api = true) {
        const key = 'soundcloud:track:' + url;
        const cached = this.cache.get<TrackOptions>(key);
        if (cached) return cached;
        const shared = this.pending.has(key);
        const result = await this.lookup(key, signal, async abort => {
            const data = await this.info(url, abort, api);
            const track = data && this.toTrack(url, data);
            if (track) this.cache.set(key, track);
            return track;
        });
        return shared ? structuredClone(result) : result;
    }

    private toTrack(url: string, data: Row): TrackOptions | undefined {
        const id = String(data.id);
        const title = removeDownload(tidy(data.title)).normalize('NFC');
        const publisher = obj(data.publisher_metadata);
        const uploader = author(obj(data.user));
        const artist = tidy(publisher.artist) || uploader?.name;
        if (!title || !artist) return;
        const duration = Number(data.full_duration || data.duration);
        const milliseconds = Number.isSafeInteger(duration) && duration > 0 ? duration : undefined;
        const file = milliseconds ? artistFile(data) : undefined;
        const status = streamStatus(data);
        const native = data.downloadable === true && data.has_downloads_left === true;
        if ((data.has_drm === true || data.drm === true) && !file && !native) return;
        const license = tidy(data.license, 50) || undefined;
        const genre = tidy(data.genre);
        const isrc = tidy(obj(data.publisher_metadata).isrc, 16);
        const composer = tidy(publisher.writer_composer);
        const tags = tidy(data.tag_list, 2048).match(/"[^"]+"|[^\s"]+/g)?.map(tag => tag.replace(/^"|"$/g, ''));
        this.cache.set('soundcloud:id:' + id, url);
        if (isrc) this.cache.set('soundcloud:isrc:' + isrc.toUpperCase(), url);
        return { from: this.name, id, url, title, milliseconds, license, uploader,
            artists: [uploader && key(artist) === key(uploader.name) ? { ...uploader, name: artist } : { name: artist }],
            description: tidy(data.description, 8000) || undefined, tags, publishedAt: tidy(data.display_date, 40) || undefined,
            label: tidy(data.label_name) || undefined, composers: composer ? [composer] : undefined,
            explicit: typeof publisher.explicit === 'boolean' ? publisher.explicit : undefined,
            album: tidy(publisher.album_title) || undefined, copyright: tidy(publisher.p_line) || undefined,
            stats: { plays: count(data.playback_count), likes: count(data.likes_count), comments: count(data.comment_count),
                reposts: count(data.reposts_count), downloads: count(data.download_count) },
            thumbnail: cover(data.artwork_url), genres: genre ? [genre] : undefined,
            isrc: /^[A-Z0-9]{12}$/i.test(isrc) ? isrc : undefined,
            releaseDate: date(data.release_date),
            downloadAllowed: Boolean(file), downloadFormat: file?.ext, playbackAvailable: data.streamable === true, streamStatus: status,
            waveform: waveformLink(data.waveform_url),
            downloadAccess: file ? 'publisher-file' : native ? 'platform-button' : !milliseconds ? 'unavailable'
                : status === 'candidate' ? 'public-stream' : status === 'unknown' && data.streamable === true ? undefined : 'unavailable',
            audio: file ? { source: this.name, id, license, url } : undefined };
    }

    private async catalogLinks(query: string, type: 'album' | 'playlist' | 'artist' | 'track', signal: AbortSignal) {
        const profile = permalink(query, 'profile');
        const kind = type === 'artist' ? 'profile' : type === 'track' ? 'track' : 'set';
        const direct = permalink(query, kind);
        if (direct && type !== 'track') return [direct];
        if (!profile && (type === 'track' || address.test(query))) {
            throw new ValidationError('INVALID_QUERY', 'catalog', 'Expected a public SoundCloud profile or set URL.');
        }
        const path = type === 'album' ? 'albums' : type === 'track' ? 'tracks' : 'sets';
        const search = type === 'artist' ? 'people' : 'sets';
        const url = profile ? profile + '/' + path : 'https://soundcloud.com/search/' + search + '?q=' + encodeURIComponent(query);
        const cached = this.cache.get<string[]>(url, 'search');
        if (cached) return cached;
        const html = await this.lookup(url, signal, abort => this.page(url, abort));
        if (!html) return [];
        const links = new Set<string>();
        const pattern = profile ? /<a itemprop="url" href="(\/[\w/-]+)"/gi : /<h2>\s*<a href="(\/[\w/-]+)"/gi;
        for (const match of html.matchAll(pattern)) {
            const link = permalink('https://soundcloud.com' + match[1], kind);
            if (link && (!profile || link.startsWith(profile + '/'))) links.add(link);
            if (links.size === 10) break;
        }
        this.cache.set(url, [...links], 'search');
        return [...links];
    }

    private toArtist(url: string, data: Row) {
        const user = author(data);
        if (!permitted(data) || data.public === false || (data.kind && data.kind !== 'user') || !user || user.url !== url || !user.id) return;
        const artist: CatalogArtist = { ...user, type: 'artist', from: this.name, id: user.id, url,
            description: tidy(data.description, 8000) || undefined, followers: count(data.followers_count),
            trackCount: count(data.track_count), playlistCount: count(data.playlist_count),
            city: tidy(data.city) || undefined, countryCode: tidy(data.country_code) || undefined };
        this.cache.set(url, artist);
        this.cache.set('soundcloud:id:user:' + url, user.id);
        return artist;
    }

    private async userId(profile: string, signal: AbortSignal) {
        const cached = identifier(this.cache.get('soundcloud:id:user:' + profile));
        if (cached) return cached;
        const result = await this.lookup('profile:' + profile, signal, abort =>
            this.apiRead(abort, (api, deadline) => api.resolve(profile, deadline)));
        if (!result) return;
        return (result.value && this.toArtist(profile, result.value)?.id) ?? null;
    }

    async searchArtists(query: string, limit: number, signal: AbortSignal) {
        query = await this.expand(query, signal);
        const profile = permalink(query, 'profile');
        const key = 'soundcloud:artists:' + (profile ? 1 : limit) + ':' + query;
        if (profile || !address.test(query)) {
            const cached = this.cache.get<CatalogArtist[]>(key, 'search');
            if (cached) return cached;
            const result = await this.lookup(key, signal, abort => this.apiRead(abort, async (api, deadline) => {
                if (!profile) return api.searchUsers(query, Math.min(50, limit), deadline);
                const row = await api.resolve(profile, deadline);
                return row ? [row] : [];
            }));
            if (result) {
                const artists = result.value.map(data => {
                    const url = permalink(data.permalink_url, 'profile');
                    if (url && (!profile || profile === url)) return this.toArtist(url, data);
                }).filter(row => row !== undefined);
                if (!profile || artists.length) this.cache.set(key, artists, 'search');
                return artists;
            }
        }
        const links = await this.catalogLinks(query, 'artist', signal);
        const rows = await batch(links.slice(0, limit), async (url): Promise<CatalogArtist | undefined> => {
            const cached = this.cache.get<CatalogArtist>(url);
            if (cached) return cached;
            const html = await this.lookup(url, signal, abort => this.page(url, abort, true));
            const data = html && parsePage(html, 'user');
            return data ? this.toArtist(url, data) : undefined;
        }, signal, this.requests.concurrency);
        return rows.filter(row => row !== undefined);
    }

    async artistTracks(profile: string, limit: number, signal: AbortSignal) {
        profile = await this.expand(profile, signal);
        const url = permalink(profile, 'profile');
        const id = url && await this.userId(url, signal);
        if (id === null) return [];
        if (id) {
            const result = await this.lookup('uploads:' + id + ':' + limit, signal, abort =>
                this.apiRead(abort, (api, deadline) => api.userTracks(id, Math.min(50, limit), deadline)));
            if (result) return this.apiTracks(result.value.filter(row => identifier(obj(row.user).id) === id));
        }
        const links = await this.catalogLinks(profile, 'track', signal);
        const rows = await batch(links.slice(0, limit), url => this.catalogTrack(url, signal, false), signal, this.requests.concurrency);
        return rows.filter(row => row !== undefined).filter(row => !id || !row.uploader?.id || row.uploader.id === id);
    }

    private async readSet(url: string, signal: AbortSignal, resolve = true) {
        const cached = this.cache.get<CachedSet>(url);
        if (cached) return cached;
        const data = await this.lookup('set:' + url, signal, async abort => {
            const api = resolve && await this.apiRead(abort, (client, deadline) => client.resolve(url, deadline));
            return api ? api.value : parsePage(await this.page(url, abort, true) ?? '', 'playlist');
        });
        return data && this.toSet(url, data);
    }

    private toSet(url: string, data: Row) {
        if ((data.kind && data.kind !== 'playlist') || !visible(data) || permalink(data.permalink_url, 'set') !== url || !Array.isArray(data.tracks)) return;
        const owner = author(obj(data.user));
        const title = tidy(data.title);
        if (!owner || !title) return;
        const tracks = data.tracks.map(item => {
            const row = obj(item);
            const link = permalink(row.permalink_url);
            const track = link && visible(row) && (!row.kind || row.kind === 'track') ? this.toTrack(link, row) : undefined;
            const stub = !row.permalink_url && (row.kind === 'track' || row.kind === undefined) &&
                (row.public === undefined || row.public === true) &&
                permitted(row) && streamStatus(row) !== 'protected';
            return { id: track || stub ? identifier(row.id) : undefined, track };
        });
        const genre = tidy(data.genre);
        const summary: CatalogCollection = {
            type: data.is_album === true ? 'album' : 'playlist', from: this.name, id: String(data.id),
            title, url, author: owner, trackCount: count(data.track_count) ?? tracks.length,
            releaseType: tidy(data.set_type) || undefined, releaseDate: date(data.release_date),
            thumbnail: cover(data.artwork_url) ?? tracks[0]?.track?.thumbnail, milliseconds: count(data.duration),
            description: tidy(data.description, 8000) || undefined, genres: genre ? [genre] : undefined,
            label: tidy(data.label_name) || undefined, likes: count(data.likes_count)
        };
        this.cache.set('soundcloud:set:' + summary.id, url);
        this.cache.set(url, { summary, tracks });
        return { summary, tracks };
    }

    private async apiSets(query: string, type: 'album' | 'playlist' | 'mixed', limit: number, signal: AbortSignal) {
        const direct = permalink(query, 'set');
        if (direct) {
            const set = await this.readSet(direct, signal);
            return set ? [set] : [];
        }
        const profile = permalink(query, 'profile');
        if (!this.#api || (!profile && address.test(query))) return;
        const key = 'soundcloud:sets:' + type + ':' + limit + ':' + query;
        const cached = this.cache.get<string[]>(key, 'search');
        if (cached) {
            const sets = cached.map(url => this.cache.get<CachedSet>(url)).filter(row => row !== undefined);
            if (sets.length === cached.length) return sets;
        }
        const id = profile && await this.userId(profile, signal);
        if (id === null) return [];
        if (profile && !id) return;
        const result = await this.lookup(key, signal, abort => this.apiRead(abort, (api, deadline) => {
            const max = Math.min(50, limit);
            if (id) return type === 'album' ? api.userAlbums(id, max, deadline)
                : api.userPlaylists(id, max, deadline, type === 'mixed');
            return type === 'album' ? api.searchAlbums(query, max, deadline)
                : api.searchPlaylists(query, max, deadline, type === 'mixed');
        }));
        if (!result) return;
        const sets = result.value.map(data => {
            const url = permalink(data.permalink_url, 'set');
            if (url && (!id || identifier(obj(data.user).id) === id)) return this.toSet(url, data);
        }).filter(set => set !== undefined);
        this.cache.set(key, sets.map(set => set.summary.url), 'search');
        return sets;
    }

    async searchCollections(query: string, signal?: AbortSignal): Promise<SoundCloudSet[]>;
    async searchCollections(query: string, type: 'album' | 'playlist', limit: number, signal: AbortSignal): Promise<CatalogCollection[]>;
    async searchCollections(query: string, type?: 'album' | 'playlist' | AbortSignal, limit = 10,
        signal: AbortSignal = new AbortController().signal) {
        if (typeof type !== 'string') {
            const abort = type ?? signal;
            abort.throwIfAborted();
            const input = await this.expand(query.trim(), abort);
            if (!input || (input.length > 240 && !soundCloudLink(input)) || /\p{Cc}/u.test(input)) return [];
            const sets = await this.apiSets(input, 'mixed', limit, abort) ??
                await batch(await this.catalogLinks(input, 'playlist', abort), url => this.readSet(url, abort, false),
                    abort, this.requests.concurrency);
            return sets.flatMap(set => {
                if (!set) return [];
                const collection = publicSet(set);
                return collection.trackIds.length ? [collection] : [];
            });
        }
        query = await this.expand(query, signal);
        const api = await this.apiSets(query, type, limit, signal);
        if (api) return api.map(set => set.summary).filter(row => row.type === type).slice(0, limit);
        const links = await this.catalogLinks(query, type, signal);
        const results: CatalogCollection[] = [];
        for (let i = 0; i < links.length && results.length < limit; i += this.requests.concurrency) {
            signal.throwIfAborted();
            const sets = await Promise.all(links.slice(i, i + this.requests.concurrency).map(url => this.readSet(url, signal, false)));
            for (const set of sets) if (set?.summary.type === type) results.push(set.summary);
        }
        return results.slice(0, limit);
    }

    private async fillPage(items: CachedSet['tracks'], signal: AbortSignal) {
        if (!this.#api) return false;
        const ids = [...new Set(items.flatMap(item => item.id && !item.track ? [item.id] : []))];
        const found = new Map<string, TrackOptions>();
        for (let i = 0; i < ids.length; i += 50) {
            const part = ids.slice(i, i + 50);
            const response = await this.lookup('tracks:' + part.join(','), signal,
                abort => this.apiRead(abort, (api, deadline) => api.tracks(part, deadline)));
            if (!response) return false;
            for (const data of response.value) {
                const url = permalink(data.permalink_url);
                if (!url || !visible(data) || !part.includes(String(data.id)) || (data.kind && data.kind !== 'track')) continue;
                const track = this.toTrack(url, data);
                if (track?.id) {
                    this.cache.set('soundcloud:track:' + url, track);
                    found.set(track.id, track);
                }
            }
        }
        for (const item of items) if (!item.track && item.id) item.track = found.get(item.id);
        return true;
    }

    /** Read a page of the public track IDs returned by the mixed set search. */
    /**
     * Loudness peaks (0–1) from the track's public waveform. Resolves the track page when the
     * caller's Track predates the waveform field. Returns undefined when SoundCloud has none.
     */
    async waveform(track: { url?: string; waveform?: string }, points: number, signal: AbortSignal) {
        let link = waveformLink(track.waveform);
        const page = !link && track.url ? permalink(track.url, 'track') : undefined;
        if (page) link = waveformLink((await this.catalogTrack(page, signal))?.waveform);
        if (!link) return;
        const key = 'soundcloud:waveform:' + link;
        let samples = this.cache.get<number[]>(key);
        if (!samples) {
            samples = await this.lookup(key, signal, async abort => {
                const response = await (this.options.fetch ?? fetch)(link, {
                    method: 'GET', redirect: 'error', headers: { accept: 'application/json' },
                    signal: AbortSignal.any([abort, AbortSignal.timeout(this.apiTimeout)]),
                });
                if (!response.ok) return;
                const text = await response.text();
                if (text.length > 262144) return;
                const data = obj(JSON.parse(text));
                const height = Number(data.height) > 0 ? Number(data.height) : 140;
                if (!Array.isArray(data.samples) || !data.samples.length || data.samples.length > 20000) return;
                // Keep a compact copy: 1000 buckets resolve about a fifth of a second in a typical song.
                return peaks(data.samples.map(v => Math.min(1, Math.max(0, Number(v) / height || 0))), 1000);
            });
            if (samples) this.cache.set(key, samples);
        }
        return samples && peaks(samples, points);
    }

    async collectionPage(url: string, type: 'album' | 'playlist', offset: number, limit: number,
        signal: AbortSignal = new AbortController().signal) {
        integer(offset, 'offset', 0);
        integer(limit, 'limit', 1, 12);
        signal.throwIfAborted();
        const link = permalink(await this.expand(url, signal), 'set');
        if (!link) throw new ValidationError('INVALID_QUERY', 'collectionPage', 'Invalid public SoundCloud set URL.');
        const set = await this.readSet(link, signal);
        if (!set || set.summary.type !== type) return [];
        const entries = set.tracks.slice(0, 500).filter(row => row.id).slice(offset, offset + limit);
        if (await this.fillPage(entries, signal)) {
            this.cache.set(link, set);
            return entries.flatMap(item => item.track ? [inCollection(item.track, set.summary, set.tracks.indexOf(item) + 1)] : []);
        }
        const tracks = await batch(entries, async item => {
            const id = item.id!;
            let page = permalink(this.cache.get<string>('soundcloud:id:' + id)) ?? item.track?.url;
            if (!page) {
                const widget = 'https://w.soundcloud.com/player/?url=' + encodeURIComponent('https://api.soundcloud.com/tracks/' + id);
                const html = await this.lookup(widget, signal, abort => this.page(widget, abort));
                page = permalink(/<link\s+rel="canonical"\s+href="([^"]+)"/i.exec(html ?? '')?.[1]);
            }
            if (!page) return;
            const track = await this.catalogTrack(page, signal);
            if (track?.id === id) return inCollection(track, set.summary, set.tracks.indexOf(item) + 1);
        }, signal, this.requests.concurrency);
        return tracks.filter(track => track !== undefined);
    }

    /** Enrich only when one release from this uploader contains the exact track ID. */
    async albumFor(track: Track, signal: AbortSignal) {
        const profile = permalink(track.uploader?.url, 'profile');
        if (!profile || !track.id || track.from !== this.name) return;
        const sets = await this.apiSets(profile, 'album', 10, signal) ??
            await batch(await this.catalogLinks(profile, 'album', signal), url => this.readSet(url, signal, false),
                signal, this.requests.concurrency);
        const matches = sets.flatMap(set => {
            if (set?.summary.type !== 'album' || set.summary.author.url !== profile) return [];
            return set.tracks.flatMap((row, i) => row.id === track.id ? [inCollection(track, set.summary, i + 1)] : []);
        });
        if (matches.length === 1) return matches[0];
    }

    async collection(input: string, type: 'album' | 'playlist', signal: AbortSignal, offset = 0, limit?: number) {
        const id = identifier(input);
        const url = permalink(id ? this.cache.get<string>('soundcloud:set:' + id) : await this.expand(input, signal), 'set');
        const set = url && await this.readSet(url, signal);
        if (!set || set.summary.type !== type || (id && set.summary.id !== id)) {
            throw new ProviderError('COLLECTION_NOT_FOUND', 'collection', 'Use a public set URL or a known ID of the requested type.');
        }
        const { summary, tracks } = set;
        const end = Math.min(summary.trackCount, offset + (limit ?? summary.trackCount));
        const selected = tracks.slice(offset, end);
        if (selected.length < end - offset || selected.some(row => !row.id)) {
            throw new ProviderError('INCOMPLETE_COLLECTION', 'collection', 'A recording is private, restricted or missing.');
        }
        if (await this.fillPage(selected, signal) && selected.some(item => !item.track)) {
            throw new ProviderError('INCOMPLETE_COLLECTION', 'collection', 'A requested public recording was not returned.');
        }
        const missing = new Set<string>();
        const links = new Map<string, string>();
        for (const { id, track } of selected) {
            if (track || !id) continue;
            const known = permalink(this.cache.get<string>('soundcloud:id:' + id));
            if (known) links.set(id, known);
            else missing.add(id);
        }
        const ids = [...missing];
        for (let i = 0; i < ids.length; i += 25) {
            const resolved = await this.ytDlp.trackLinks(ids.slice(i, i + 25), signal);
            for (const [id, link] of resolved) links.set(id, link);
        }
        const rows = await batch(selected, async item => {
            if (item.track) return item.track;
            const link = permalink(links.get(item.id!));
            const track = link && await this.catalogTrack(link, signal);
            if (!track || track.id !== item.id) {
                throw new ProviderError('INCOMPLETE_COLLECTION', 'collection', 'Cannot verify SoundCloud track ' + item.id + '.');
            }
            item.track = track;
            return track;
        }, signal, this.requests.concurrency);
        this.cache.set(url, set);
        return rows.map((track, i) => inCollection(track, summary, offset + i + 1));
    }

    private async links(query: string, limit: number, signal?: AbortSignal) {
        const html = await this.page('https://soundcloud.com/search/sounds?q=' + encodeURIComponent(query), signal);
        const links = new Set<string>();
        for (const match of html?.matchAll(/<h2>\s*<a\s+href="(\/[\w-]+\/[\w-]+)"/gi) ?? []) {
            const url = permalink('https://soundcloud.com' + match[1]);
            if (url) links.add(url);
            if (links.size === limit) break;
        }
        if (links.size) return [...links];
        const rows = await searchSoundCloudMetadata(query, { executable: this.options.executable,
            python: this.options.python, ytDlpCacheDir: this.options.ytDlpCacheDir, signal, limit });
        for (const row of rows) {
            const url = permalink(row.webpage_url);
            if (url) links.add(url);
        }
        return [...links].slice(0, limit);
    }

    /** Check public search connectivity without starting a download. */
    async check(signal: AbortSignal) {
        return !!await this.page('https://soundcloud.com/search/sounds?q=music', signal);
    }

    private apiTracks(rows: Row[]) {
        const tracks: TrackOptions[] = [];
        for (const data of rows) {
            const url = permalink(data.permalink_url);
            if (!url || !visible(data) || (data.kind && data.kind !== 'track')) continue;
            const track = this.toTrack(url, data);
            if (!track) continue;
            this.cache.set('soundcloud:track:' + url, track);
            tracks.push(track);
        }
        return tracks;
    }

    /** Search public links or recheck previously encountered IDs. */
    async search(query: string, { limit = 8, signal, field, offset = 0 }: SearchOptions = {}): Promise<TrackOptions[]> {
        signal?.throwIfAborted();
        if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid SoundCloud search limit.');
        integer(offset, 'offset', 0, 10000);
        const text = query.trim().replace(/^(?:soundcloud|sc):\s*/i, '');
        const byId = field === 'id' || field === 'isrc';
        const input = byId ? text : await this.expand(text, signal);
        if (!input || /\p{Cc}/u.test(input)) return [];
        const direct = byId ? permalink(this.cache.get<string>('soundcloud:' + field + ':' + input.toUpperCase())) : permalink(input);
        if (direct) {
            if (offset) return [];
            const track = await this.directTrack(direct, signal);
            return track ? [track] : [];
        }
        if (byId || input.length > 240 || /^(?:[a-z][\w+.-]*:\/\/|\/\/|(?:[\w.-]+\.)?soundcloud\.com\/|scsearch\d*:)/i.test(input)) return [];
        const split = /^(.+?)\s+[-–—]\s+(.+)$/.exec(input);
        const lookup = split ? (split[1] + ' ' + split[2]) : input;
        const maximum = Math.min(50, limit);
        const cacheKey = 'soundcloud:' + offset + ':' + maximum + ':' + input.toLowerCase();
        const cached = this.cache.get<TrackOptions[]>(cacheKey, 'search');
        if (cached) return cached;
        const matches = (row: TrackOptions) => !split || (key(row.artists?.[0]?.name ?? '') === key(split[1]!) &&
            key(row.title) === key(split[2]!));
        if (this.#api) {
            const response = await this.lookup('api:' + offset + ':' + maximum + ':' + lookup, signal,
                abort => this.apiRead(abort, (api, deadline) => api.searchTracks(lookup, maximum, deadline, offset)));
            if (response) {
                const tracks = this.apiTracks(response.value).filter(matches);
                this.cache.set(cacheKey, tracks, 'search');
                return tracks;
            }
        }
        if (offset >= 8) return [];
        const window = Math.min(8, maximum + offset);
        const urls = (await this.lookup('links:' + window + ':' + lookup, signal,
            abort => this.links(lookup, window, abort))).slice(offset);
        const page = await Promise.allSettled(urls.map(url => this.catalogTrack(url, signal, false)));
        signal?.throwIfAborted();
        const tracks: TrackOptions[] = [];
        let failure: unknown;
        for (const result of page) {
            if (result.status === 'rejected') {
                if (!failure || result.reason?.code === 'RATE_LIMIT') failure = result.reason;
                continue;
            }
            const row = result.value;
            if (!row) continue;
            if (matches(row)) tracks.push(row);
        }
        if (!tracks.length && failure) throw failure;
        if (tracks.length && !(failure instanceof ProviderError && failure.code === 'RATE_LIMIT')) {
            this.cache.set(cacheKey, tracks, 'search', failure ? 60000 : undefined);
        }
        return tracks;
    }

    /** Build the eligible routes for this recording. */
    loaders(track: Track): AudioLoader[] {
        const loaders: AudioLoader[] = [];
        let snapshot: { url: string; created: number; data?: Row };
        const read = async (url: string, signal?: AbortSignal) => {
            signal?.throwIfAborted();
            if (snapshot?.url === url && Date.now() - snapshot.created < 60000) return snapshot.data;
            const data = await this.lookup('direct:' + url, signal, abort => this.info(url, abort));
            snapshot = { url, created: Date.now(), data };
            return data;
        };
        if (track.downloadAccess === 'platform-button' || track.downloadAllowed) {
            loaders.push({ name: 'yt-dlp', resolve: async (signal, report) => {
                const url = permalink(track.url);
                if (!url || !track.id || track.from !== this.name) return;
                const data = await read(url, signal);
                if (!data || String(data.id) !== track.id || !track.milliseconds) {
                    throw new AudioUnavailableError('Missing, restricted or changed SoundCloud recording.');
                }
                if (data.downloadable !== true || data.has_downloads_left !== true) return;
                const id = track.id;
                return { source: this.name, id, url, license: tidy(data.license, 50),
                    open: (abort: AbortSignal) => this.ytDlp.openDownload(url, id, abort, report, track.milliseconds) };
            } });
        }
        if (track.downloadAllowed) loaders.push({ name: 'publisher', resolve: signal => this.publisher(track, signal, read) });
        if (!loaders.length && track.streamStatus === 'preview') checkStream(track.streamStatus);
        if (track.playbackAvailable && track.streamStatus !== 'protected' && track.streamStatus !== 'preview') {
            if (this.#api && this.options.native !== false) loaders.push({
                name: 'native', resolve: signal => this.stream(track, signal, 'export', undefined, read, 'native')
            });
            loaders.push({ name: 'yt-dlp/stream', resolve: (signal, report) =>
                this.stream(track, signal, 'export', report, read, 'legacy') });
        }
        return loaders;
    }

    async previewStream(track: Track, signal: AbortSignal) {
        const url = permalink(track.url);
        if (!url || !track.id || !track.milliseconds || track.from !== this.name || !track.playbackAvailable) {
            throw new AudioUnavailableError('Missing SoundCloud recording.');
        }
        checkStream(track.streamStatus);
        const data = await this.lookup('direct:' + url, signal, abort => this.info(url, abort));
        if (!data || String(data.id) !== track.id || data.streamable !== true || data.snipped || data.is_preview) {
            throw new AudioUnavailableError('Missing, restricted or changed SoundCloud recording.');
        }
        checkStream(streamStatus(data));
        if (this.#api && this.options.native !== false) {
            try { return await this.nativeStream(data, track.milliseconds, signal, true); }
            catch (error) {
                signal.throwIfAborted();
                if (!canRetryStream(error)) throw error;
            }
        }
        this.checkRate();
        return { stream: await this.ytDlp.openSoundCloudStream(url, track.id, track.milliseconds, signal), aac: false };
    }

    /**
     * The full public stream for progressive playback: bytes are passed on as they arrive, so a
     * player starts on the first fragment. Same checks as playback; nothing is saved or converted.
     */
    async playbackStream(track: Track, signal: AbortSignal): Promise<{ stream: Readable; container: StreamContainer }> {
        const url = permalink(track.url);
        if (!url || !track.id || !track.milliseconds || track.from !== this.name || !track.playbackAvailable) {
            throw new AudioUnavailableError('Missing SoundCloud recording.');
        }
        checkStream(track.streamStatus);
        const data = await this.lookup('direct:' + url, signal, abort => this.info(url, abort));
        if (!data || String(data.id) !== track.id || data.streamable !== true || data.snipped || data.is_preview) {
            throw new AudioUnavailableError('Missing, restricted or changed SoundCloud recording.');
        }
        checkStream(streamStatus(data));
        if (this.#api && this.options.native !== false) {
            try {
                const { stream, container } = await this.nativeStream(data, track.milliseconds, signal);
                return { stream, container };
            } catch (error) {
                signal.throwIfAborted();
                if (!canRetryStream(error)) throw error;
            }
        }
        this.checkRate();
        let selected = '';
        const stream = await this.ytDlp.openSoundCloudStream(url, track.id, track.milliseconds, signal,
            format => selected = format);
        const container: StreamContainer | undefined = /mp3/i.test(selected) ? 'mp3'
            : /aac|m4a/i.test(selected) ? 'mp4' : /opus|ogg/i.test(selected) ? 'ogg' : undefined;
        if (!container) {
            stream.destroy();
            throw new AudioUnavailableError('Unknown SoundCloud stream container.');
        }
        return { stream, container };
    }

    private nativeStream(data: Row, milliseconds: number, signal: AbortSignal, preview = false) {
        return openSoundCloud(data, milliseconds, signal, {
            pool: this.requests, fetch: this.options.fetch ?? fetch, timeout: this.options.timeout ?? 10000,
            concurrency: this.options.hlsConcurrency ?? this.options.concurrentFragments ?? 8,
            check: response => this.checkRate(response),
            sign: async (target, abort) => {
                const result = await this.apiRead(abort, (api, deadline) =>
                    api.streamUrl(target, String(data.id), data.track_authorization, deadline));
                if (!result) throw new ApiUnavailable('SoundCloud media lookup unavailable.');
                return result.value;
            }
        }, preview);
    }

    private async stream(track: Track, signal?: AbortSignal, purpose?: AudioPurpose,
        report?: (message: string) => void, read = this.info.bind(this), mode?: 'legacy' | 'native') {
        const url = permalink(track.url);
        const { id, milliseconds } = track;
        if (!url || !id || !milliseconds || track.from !== this.name) return;
        checkStream(track.streamStatus);
        if (!track.playbackAvailable) return;
        const data = await read(url, signal);
        if (!data || String(data.id) !== id) return;
        checkStream(streamStatus(data));
        if (data.streamable !== true || data.snipped === true || data.is_preview === true) return;
        return { source: this.name, id, url, license: tidy(data.license, 50), streamOnly: purpose === 'playback',
            open: async (abort: AbortSignal) => {
                this.checkRate();
                if (mode !== 'legacy' && this.#api && this.options.native !== false) {
                    try { return (await this.nativeStream(data, milliseconds, abort)).stream; }
                    catch (error) {
                        abort.throwIfAborted();
                        if (mode === 'native' || !canRetryStream(error)) throw error;
                    }
                }
                return this.ytDlp.openSoundCloudStream(url, id, milliseconds, abort, report);
            } };
    }

    /** Recheck a recording before use. */
    async resolve(track: Track, signal?: AbortSignal, purpose: AudioPurpose = 'playback') {
        return await this.publisher(track, signal) ?? this.stream(track, signal, purpose);
    }

    private async publisher(track: Track, signal?: AbortSignal, read = this.info.bind(this)) {
        if (track.from !== this.name || !track.id || !track.downloadAllowed) return;
        const url = permalink(track.url);
        if (!url) return;
        const data = await read(url, signal);
        const granted = data ? this.toTrack(url,data) : undefined;
        if (!granted || granted.id !== track.id || !granted.downloadAllowed) return;
        const id = granted.id;
        return { source: this.name, id, license: granted.license, url,
            open: async (abort: AbortSignal) => {
                // Check the current publisher declaration again at the moment of export.
                const fresh = await read(url, abort);
                const file = fresh && String(fresh.id) === id ? artistFile(fresh) : undefined;
                if (!file) throw new AudioUnavailableError('The artist file is no longer authorized.');
                const response = await openMedia(file.url, audioHosts, abort, 4).catch(async (error: unknown) => {
                    abort.throwIfAborted();
                    const e = error as NodeJS.ErrnoException;
                    if (!/^Media HTTP (429|502|503|504)$/.test(e?.message ?? '') &&
                        !/^(?:EAI_AGAIN|ECONNRESET|ETIMEDOUT)$/.test(e?.code ?? '')) throw error;
                    await delay(800, undefined, { signal: abort });
                    return openMedia(file.url, audioHosts, abort, 4);
                });
                const it = response[Symbol.asyncIterator]();
                const initial: Buffer[] = [];
                let checked = Buffer.alloc(0);
                try {
                    while (checked.length < 12) {
                        const next = await it.next();
                        if (next.done) break;
                        initial.push(Buffer.from(next.value));
                        checked = Buffer.concat(initial);
                    }
                    if (!hasSignature(checked,file.ext)) throw new AudioUnavailableError('The publisher link did not return the advertised audio file.');
                } catch (error) { response.destroy(); throw error; }
                return Readable.from((async function* () {
                    try {
                        yield* initial;
                        for (;;) { const next = await it.next(); if (next.done) break; yield next.value; }
                    } finally { response.destroy(); }
                })());
            }
        };
    }
}
