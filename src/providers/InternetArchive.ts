import { openMedia, readJson, retryAfter } from '../audio/HTTP';
import type { Track, TrackOptions } from '../Track';
import type { AudioLoader, AudioProvider, MetadataProvider, SearchOptions } from './types';
import type { YtDlp } from './YtDlpSearch';

const archive = 'https://archive.org';
const userAgent = 'Melodicord/1.0.3 (https://github.com/va1les/melodicord)';
const deadlineMs = 28_000;
const maxAlbums = 24;
const albumConcurrency = 3;
const rightsFlags = [
    'access-restricted-item', 'stream-only', 'stream_only', 'private',
    'no-download', 'no_download', 'nodownload', 'is_dark', 'is_lending_restricted'
];

type RecordData = Record<string, unknown>;
interface Item {
    metadata?: RecordData;
    files?: RecordData[];
}
interface SearchResult {
    response?: { docs?: RecordData[] };
}
type Candidate = { track: TrackOptions; file: string; sha1?: string };
class ArchiveHTTPError extends Error {
    constructor(readonly status: number, readonly retryAfterSeconds?: number) {
        super('Internet Archive HTTP ' + status);
    }
}

function titleKey(value: string) {
    return value.normalize('NFKC').toLowerCase().replace(/\u0451/g, '\u0435').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
}

function phrase(value: string) {
    return '"' + value.normalize('NFC').replace(/[^\p{L}\p{N}\p{M} '-]/gu, ' ').trim().slice(0, 130) + '"';
}

function firstText(value: unknown): string | undefined {
    if (typeof value === 'string') return value.trim() || undefined;
    if (Array.isArray(value)) return value.find(item => typeof item === 'string' && item.trim())?.trim();
    return undefined;
}

function safeId(id: string) {
    return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(id);
}

function safeFile(filename: string) {
    return filename.length <= 240 && /^[^/\\\x00-\x1f\x7f]+\.(?:mp3|flac|ogg|wav|m4a|aac|opus|aiff?)$/i.test(filename);
}

function restricted(data: RecordData) {
    const notice = firstText(data.rights);
    if (notice && /\b(?:all rights reserved|stream(?:ing)?[ -]only|(?:no|not (?:allowed|available) to) download)\b/i.test(notice)) return true;
    return rightsFlags.some(flag => {
        const value = data[flag];
        return value != null && ![false, 0, '', 'false', '0', 'no'].includes(
            typeof value === 'string' ? value.trim().toLowerCase() : value as boolean | number
        );
    });
}

function trackLicense(value: unknown): string | undefined {
    const values = Array.isArray(value) ? value : [value];
    if (!values.length) return undefined;
    const canonical = values.map(item => {
        const s = typeof item === 'string' ? item.trim() : '';
        const match = /^https?:\/\/creativecommons\.org\/(publicdomain\/zero\/1\.0|licenses\/by\/[1-4]\.0)\/?$/i.exec(s);
        return match?.[1] && 'https://creativecommons.org/' + match[1].toLowerCase() + '/';
    });
    // Conflicting or unrecognised licence declarations require manual review.
    return canonical[0] && canonical.every(url => url === canonical[0]) ? canonical[0] : undefined;
}

function splitId(id: string): [string, string] | undefined {
    const at = id.indexOf('/');
    if (at < 1) return;
    const item = id.slice(0, at), file = id.slice(at + 1);
    if (safeId(item) && safeFile(file)) return [item, file];
}

function archiveLink(value: string): { id: string; file?: string } | undefined {
    try {
        const u = new URL(value);
        if (u.protocol !== 'https:' || !['archive.org', 'www.archive.org'].includes(u.hostname)
            || u.port || u.username || u.password) return;
        const match = /^\/(details|download)\/([^/]+)(?:\/([^/]+))?\/?$/.exec(u.pathname);
        if (!match?.[2]) return;
        const id = decodeURIComponent(match[2]);
        const file = match[3] ? decodeURIComponent(match[3]) : undefined;
        if (safeId(id) && (!file || (match[1] === 'download' && safeFile(file)))) return { id, file };
    } catch { /* non-link or invalid percent encoding */ }
}

function wait(ms: number, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

export class InternetArchive implements MetadataProvider, AudioProvider {
    readonly name = 'internetarchive';

    constructor(private readonly ytDlp?: YtDlp) {}

    private async get<T>(url: URL, signal: AbortSignal): Promise<T> {
        for (let attempt = 0; ; attempt++) {
            signal.throwIfAborted();
            const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(11_000)]);
            try {
                const response = await fetch(url, {
                    signal: attemptSignal, redirect: 'error', headers: { 'User-Agent': userAgent }
                });
                if (!response.ok) {
                    const delay = retryAfter(response.headers);
                    await response.body?.cancel().catch(() => undefined);
                    throw new ArchiveHTTPError(response.status, delay);
                }
                return await readJson<T>(response);
            } catch (error) {
                signal.throwIfAborted();
                const retryable = error instanceof ArchiveHTTPError
                    ? [429, 502, 503, 504].includes(error.status) && (error.retryAfterSeconds ?? 0) <= 2
                    : attemptSignal.aborted || error instanceof TypeError;
                if (attempt || !retryable) throw error;
                await wait(Math.max(360, error instanceof ArchiveHTTPError ? (error.retryAfterSeconds ?? 0) * 1000 : 0), signal);
            }
        }
    }

    private async candidates(id: string, signal: AbortSignal): Promise<Candidate[]> {
        if (!safeId(id)) return [];
        const item = await this.get<Item>(new URL(archive + '/metadata/' + id), signal);
        const m = item?.metadata;
        if (!m || m.identifier !== id || !['audio', 'etree'].includes(String(m.mediatype))
            || restricted(item as RecordData) || restricted(m) || !Array.isArray(item.files)) return [];
        const itemLicense = trackLicense(m.licenseurl);
        // An explicitly restrictive item licence cannot be overridden by file tags.
        if (m.licenseurl != null && !itemLicense) return [];
        const url = archive + '/details/' + id;
        const art = item.files.slice(0, 500).find(file => file?.source === 'original' && file.name === id + '.jpg'
            && !restricted(file) && (file.licenseurl == null ? itemLicense : trackLicense(file.licenseurl)));
        const out: Candidate[] = [];
        for (const f of item.files.slice(0, 500)) {
            if (!f || typeof f !== 'object' || f.source !== 'original' || restricted(f)) continue;
            const file = firstText(f.name);
            const license = f.licenseurl != null ? trackLicense(f.licenseurl) : itemLicense;
            if (!file || !safeFile(file) || !license || !firstText(f.format)) continue;
            if (/\b(?:preview|excerpt|snippet|sample)\b/i.test([file, f.title, f.format].map(firstText).join(' ').replace(/_/g, ' '))) continue;
            const title = firstText(f.title);
            const artist = firstText(f.artist) ?? firstText(f.creator) ?? firstText(m.creator);
            const seconds = Number(f.length);
            const bytes = Number(f.size);
            if (!title || !artist || !Number.isFinite(seconds) || seconds <= 0
                || !Number.isSafeInteger(bytes) || bytes <= 0) continue;
            const trackId = id + '/' + file;
            const asNumber = Number(f.track);
            out.push({ file, sha1: firstText(f.sha1), track: {
                id: trackId, from: this.name, title, artists: [{ name: artist }],
                album: firstText(f.album) ?? firstText(m.title), milliseconds: Math.round(seconds * 1000),
                releaseDate: /^\d{4}(?:-\d\d-\d\d)?/.exec(firstText(m.date) ?? '')?.[0],
                thumbnail: art ? archive + '/download/' + id + '/' + id + '.jpg' : undefined,
                trackNumber: Number.isSafeInteger(asNumber) && asNumber > 0 ? asNumber : undefined,
                version: m.mediatype === 'etree' ? 'live' : undefined,
                license, url, downloadAllowed: true, playbackAvailable: true,
                audio: { source: this.name, id: trackId, license, url }
            } });
        }
        return out;
    }

    async search(query: string, opts: SearchOptions = {}): Promise<TrackOptions[]> {
        const signal = AbortSignal.any([...(opts.signal ? [opts.signal] : []), AbortSignal.timeout(deadlineMs)]);
        const limit = Math.max(0, Math.min(50, Math.trunc(opts.limit ?? 10)));
        const input = query.trim();
        if (!limit || !input || input.length > 512) return [];
        if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(input)) {
            const link = archiveLink(input);
            if (!link) return [];
            return (await this.candidates(link.id, signal))
                .filter(row => !link.file || row.file === link.file)
                .slice(0, limit).map(row => row.track);
        }
        const split = /^(.+?)\s+[-–—]\s+(.+)$/.exec(input);
        const artist = titleKey(split?.[1] ?? ''), needle = titleKey(split?.[2] ?? input);
        if (!needle || (split && !artist)) return [];
        const original = split?.[1] ?? input;
        const alternate = original.replace(/[\u0451\u0401]/g, c => c === '\u0401' ? '\u0415' : '\u0435');
        const field = split ? 'creator:' : '';
        const terms = field + phrase(original) + (alternate !== original ? ' OR ' + field + phrase(alternate) : '');
        const url = new URL(archive + '/advancedsearch.php');
        url.searchParams.set('q', 'mediatype:audio AND collection:netlabels AND (' + terms + ')');
        url.searchParams.append('fl[]', 'identifier');
        url.searchParams.set('rows', String(maxAlbums));
        url.searchParams.set('output', 'json');
        const result = await this.get<SearchResult>(url, signal);
        if (!Array.isArray(result?.response?.docs)) throw new Error('Invalid Internet Archive search response.');
        const ids = [...new Set(result.response.docs.slice(0, maxAlbums).flatMap(row => {
            const id = firstText(row?.identifier);
            return id && safeId(id) ? [id] : [];
        }))];
        const found: TrackOptions[] = [];
        let firstError: unknown;
        for (let i = 0; i < ids.length && found.length < limit && !signal.aborted; i += albumConcurrency) {
            const batch = await Promise.allSettled(ids.slice(i, i + albumConcurrency).map(id => this.candidates(id, signal)));
            for (const row of batch) {
                if (row.status === 'rejected') { firstError ??= row.reason; continue; }
                for (const { track } of row.value) {
                    const by = titleKey(track.artists?.[0]?.name ?? ''), title = titleKey(track.title);
                    if (split ? (by === artist && needle === title) : (title.includes(needle) || by.includes(needle))) found.push(track);
                }
            }
            if (split && found.length) break;
        }
        opts.signal?.throwIfAborted();
        if (!found.length) { signal.throwIfAborted(); if (firstError) throw firstError; }
        return found.slice(0, limit);
    }

    loaders(track: Track): AudioLoader[] {
        const direct: AudioLoader = { name: 'HTTPS', resolve: signal => this.resolve(track, signal) };
        const yt = this.ytDlp;
        if (!yt) return [direct];
        return [{ name: 'yt-dlp', resolve: async (signal, report) => {
            const source = await this.resolve(track, signal);
            if (!source?.sha1 || !/^[a-f0-9]{40}$/i.test(source.sha1)) return;
            const [item, file] = splitId(source.id)!;
            const url = archive + '/details/' + item + '/' + encodeURIComponent(file);
            return { ...source, open: (abort: AbortSignal) => yt.openDownload(url, source.id, abort, report) };
        } }, direct];
    }

    async resolve(track: Track, signal?: AbortSignal) {
        const id = track.audio?.source === this.name ? track.audio.id : track.ids[this.name];
        const parts = id && splitId(id);
        if (!parts) return;
        const deadline = AbortSignal.timeout(deadlineMs);
        const rows = await this.candidates(parts[0], signal ? AbortSignal.any([signal, deadline]) : deadline);
        const picked = rows.find(row => row.file === parts[1]);
        if (!picked?.track.audio) return;
        return { ...picked.track.audio, sha1: picked.sha1, open: (opened: AbortSignal) => openMedia(
            new URL(archive + '/download/' + parts[0] + '/' + encodeURIComponent(parts[1])),
            ['archive.org'], opened
        ) };
    }
}
