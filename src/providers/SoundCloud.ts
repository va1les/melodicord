import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { openMedia } from '../audio/HTTP';
import { Track, type TrackOptions } from '../Track';
import { AudioUnavailableError, type AudioLoader, type AudioProvider, type AudioPurpose, type MetadataProvider, type SearchOptions } from './types';
import { searchSoundCloudMetadata, YtDlp, type YtDlpOptions } from './YtDlpSearch';

export type SoundCloudOptions = YtDlpOptions;

type Row = Record<string, unknown>;
const audioHosts = ['www.dropbox.com', 'dropbox.com', 'dl.dropboxusercontent.com', 'incompetech.com'];
const types = new Set(['mp3', 'wav', 'flac', 'ogg', 'opus', 'm4a', 'aac']);
const openLicenses = new Set(['cc0', 'cc-by', 'cc-by-sa', 'cc-by-nc', 'cc-by-nc-sa']);
const tidy = (x: unknown, max = 240) => typeof x === 'string'
    ? x.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, max) : '';
const obj = (x: unknown): Row => x && typeof x === 'object' && !Array.isArray(x) ? x as Row : {};

function permalink(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length > 500) return;
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' || !['soundcloud.com','www.soundcloud.com','m.soundcloud.com'].includes(url.hostname)
            || url.username || url.password || url.port || url.searchParams.has('secret_token')
            || !/^\/[\w-]+\/[\w-]+\/?$/i.test(url.pathname) ||
            /^\/(?:discover|search|you|pages|stream|stations)\//i.test(url.pathname)) return;
        return 'https://soundcloud.com' + url.pathname.replace(/\/$/, '');
    } catch { return; }
}

function artistFile(data: Row) {
    if (!openLicenses.has(tidy(data.license, 50).toLowerCase()) || typeof data.description !== 'string') return;
    const desc = data.description.slice(0, 8000);
    const matches = [...desc.matchAll(/(?:^|\n)[ \t]*(?:free download|download for free|бесплатно скачать)[ \t]*[:–—-][ \t]*(https:\/\/[^\s<>"]+)/gi)];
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

function cover(value: unknown) {
    if (typeof value !== 'string') return;
    try {
        const url = new URL(value);
        if (url.protocol === 'https:' && url.hostname.endsWith('.sndcdn.com') && !url.port &&
            !url.username && !url.password && !url.search && /\.(?:jpe?g|png)$/i.test(url.pathname)) return url.href;
    } catch { /* invalid address */ }
}

function parsePage(html: string): Row | undefined {
    const raw = /window\.__sc_hydration\s*=\s*(\[[\s\S]*?\])\s*;?\s*<\/script>/i.exec(html)?.[1];
    if (!raw) return;
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows)) return;
    return rows.find(x => obj(x).hydratable === 'sound')?.data as Row | undefined;
}

const key = (s: string) => s.normalize('NFKC').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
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

    constructor(private readonly options: SoundCloudOptions = {}) {
        this.ytDlp = new YtDlp(options);
    }

    private async info(url: string, parent?: AbortSignal) {
        const deadline = AbortSignal.timeout(10_000);
        const signal = parent ? AbortSignal.any([parent,deadline]) : deadline;
        const response = await fetch(url,{ signal, redirect: 'error', headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'text/html' } });
        if (response.status === 404 || response.status === 410) {
            await response.body?.cancel();
            return undefined;
        }
        if (!response.ok || !response.body) {
            await response.body?.cancel();
            throw new Error('Public SoundCloud page HTTP ' + response.status + '.');
        }
        const reader = response.body.getReader();
        const chunks: Buffer[] = [];
        let size = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                size += value.byteLength;
                if (size > 4 * 1024 * 1024) throw new Error('SoundCloud metadata response too large.');
                chunks.push(Buffer.from(value));
            }
        } finally { await reader.cancel().catch(() => undefined); }
        const data = parsePage(Buffer.concat(chunks).toString('utf8'));
        if (!data || permalink(data.permalink_url) !== url || data.public !== true || data.sharing === 'private'
            || data.policy === 'BLOCK' || data.policy === 'SNIP' || data.has_drm === true || data.drm === true) return;
        if ((typeof data.id !== 'number' && typeof data.id !== 'string') || !/^[1-9]\d{0,14}$/.test(String(data.id))) return;
        return data;
    }

    private toTrack(url: string, data: Row): TrackOptions | undefined {
        const id = String(data.id);
        const title = removeDownload(tidy(data.title)).normalize('NFC');
        const artist = tidy(obj(data.publisher_metadata).artist) || tidy(obj(data.user).username);
        if (!title || !artist) return;
        const duration = Number(data.full_duration || data.duration);
        const milliseconds = Number.isSafeInteger(duration) && duration > 0 ? duration : undefined;
        const file = milliseconds ? artistFile(data) : undefined;
        const license = tidy(data.license, 50) || undefined;
        const genre = tidy(data.genre);
        const isrc = tidy(obj(data.publisher_metadata).isrc, 16);
        const date = tidy(data.release_date, 40);
        return { from: this.name, id, url, title, artists: [{ name: artist }], milliseconds, license,
            thumbnail: cover(data.artwork_url), genres: genre ? [genre] : undefined,
            isrc: /^[A-Z0-9]{12}$/i.test(isrc) ? isrc : undefined,
            releaseDate: /^\d{4}-\d{2}-\d{2}/.exec(date)?.[0],
            downloadAllowed: Boolean(file), downloadFormat: file?.ext, playbackAvailable: data.streamable === true,
            downloadAccess: file ? 'publisher-file' : data.downloadable === true && data.has_downloads_left === true
                ? 'platform-button' : data.streamable === true && milliseconds ? 'public-stream' : 'unavailable',
            audio: file ? { source: this.name, id, license, url } : undefined };
    }

    async search(query: string, { limit = 8, signal }: SearchOptions = {}): Promise<TrackOptions[]> {
        const input = query.trim().replace(/^(?:soundcloud|sc):\s*/i, '');
        if (!input || input.length > 240) return [];
        const direct = permalink(input);
        if (/^[a-z][\w+.-]*:\/\//i.test(input) && !direct) return [];
        const split = /^(.+?)\s+[-–—]\s+(.+)$/.exec(input);
        const lookup = split ? (split[1] + ' ' + split[2]) : input;
        const maximum = Math.max(1, Math.min(8, limit));
        const result = direct ? [] : await searchSoundCloudMetadata(lookup, {
            executable: this.options.executable, signal, limit: maximum
        });
        const urls = direct ? [direct] : [...new Set(result.flatMap(row => {
            const r = obj(row);
            const url = permalink(r.webpage_url ?? r.url ?? r.original_url);
            return url ? [url] : [];
        }))].slice(0, maximum);
        const tracks: TrackOptions[] = [];
        let failure: unknown;
        for (let i=0; i<urls.length; i+=3) {
            const page = await Promise.allSettled(urls.slice(i,i+3).map(async url => {
                const data = await this.info(url,signal);
                return data ? this.toTrack(url,data) : undefined;
            }));
            signal?.throwIfAborted();
            for (const result of page) {
                if (result.status === 'rejected') { failure ??= result.reason; continue; }
                const row = result.value;
                if (!row) continue;
                const author = row.artists?.[0]?.name;
                if (split && !direct && (!author || key(author) !== key(split[1]!) || key(row.title) !== key(split[2]!))) continue;
                tracks.push(row);
            }
        }
        if (!tracks.length && failure) throw failure;
        return tracks;
    }

    loaders(track: Track): AudioLoader[] {
        const loaders: AudioLoader[] = [];
        if (track.downloadAccess === 'platform-button' || track.downloadAllowed) {
            loaders.push({ name: 'yt-dlp', resolve: async (signal, report) => {
                const url = permalink(track.url);
                if (!url || !track.id || track.from !== this.name) return;
                const data = await this.info(url, signal);
                if (!data || String(data.id) !== track.id || !track.milliseconds) {
                    throw new AudioUnavailableError('Missing, restricted or changed SoundCloud recording.');
                }
                if (data.downloadable !== true || data.has_downloads_left !== true) return;
                const id = track.id;
                return { source: this.name, id, url, license: tidy(data.license, 50),
                    open: (abort: AbortSignal) => this.ytDlp.openDownload(url, id, abort, report) };
            } });
        }
        if (track.downloadAllowed) loaders.push({ name: 'publisher', resolve: signal => this.publisher(track, signal) });
        if (track.playbackAvailable) loaders.push({
            name: 'yt-dlp/stream', resolve: (signal, report) => this.stream(track, signal, 'export', report)
        });
        return loaders;
    }

    private async stream(track: Track, signal?: AbortSignal, purpose?: AudioPurpose, report?: (message: string) => void) {
        const url = permalink(track.url);
        const { id, milliseconds } = track;
        if (!url || !id || !milliseconds || track.from !== this.name || !track.playbackAvailable) return;
        const data = await this.info(url, signal);
        if (!data || String(data.id) !== id || data.streamable !== true) return;
        return { source: this.name, id, url, license: tidy(data.license, 50), streamOnly: purpose === 'playback',
            open: (abort: AbortSignal) => this.ytDlp.openSoundCloudStream(url, id, milliseconds, abort, report) };
    }

    async resolve(track: Track, signal?: AbortSignal, purpose: AudioPurpose = 'playback') {
        return await this.publisher(track, signal) ?? this.stream(track, signal, purpose);
    }

    private async publisher(track: Track, signal?: AbortSignal) {
        if (track.from !== this.name || !track.id || !track.downloadAllowed) return;
        const url = permalink(track.url);
        if (!url) return;
        const data = await this.info(url,signal);
        const granted = data ? this.toTrack(url,data) : undefined;
        if (!granted || granted.id !== track.id || !granted.downloadAllowed) return;
        const id = granted.id;
        return { source: this.name, id, license: granted.license, url,
            open: async (abort: AbortSignal) => {
                // Check the current publisher declaration again at the moment of export.
                const fresh = await this.info(url,abort);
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
