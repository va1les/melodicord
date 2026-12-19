import { Readable } from 'node:stream';
import { checkedDuration } from '../audio/FFmpeg';
import { ProviderError, type TaskQueue } from '../Runtime';
import { AudioUnavailableError, ProtectedStreamError } from './types';
import { ApiUnavailable } from './SoundCloudApi';

type Row = Record<string, unknown>;
/** The container of the source bytes, as they arrive (no remuxing). */
export type StreamContainer = 'mp3' | 'mp4' | 'ogg';
type Segment = { url: string; seconds: number };
const unavailable = () => new AudioUnavailableError('Invalid or incomplete SoundCloud stream.');

function mediaUrl(value: string, base?: string) {
    let url: URL;
    try { url = new URL(value, base); } catch { throw unavailable(); }
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !/^(?:[\w-]+\.)+(?:sndcdn\.com|media-streaming\.soundcloud\.cloud)$/.test(url.hostname)) throw unavailable();
    return url.href;
}

function duration(value: number, expected: number) {
    try { checkedDuration(value, expected); } catch { throw unavailable(); }
}

function playlist(text: string, base: string, expected: number) {
    const parts: Segment[] = [];
    let init: string | undefined, seconds = 0, total = 0, ended = false;
    if (!text.startsWith('#EXTM3U')) throw unavailable();
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        if (/^#EXT-X-(?:SESSION-)?KEY:/.test(line) && line !== '#EXT-X-KEY:METHOD=NONE') throw new ProtectedStreamError();
        if (/^#EXT-X-(?:BYTERANGE|STREAM-INF|DISCONTINUITY|GAP)/.test(line)) throw unavailable();
        if (line.startsWith('#EXT-X-MAP:')) {
            const uri = /^#EXT-X-MAP:URI="([^"]+)"$/.exec(line)?.[1];
            if (!uri || parts.length || init) throw unavailable();
            init = mediaUrl(uri, base);
        } else if (line.startsWith('#EXTINF:')) {
            if (seconds) throw unavailable();
            seconds = Number(line.slice(8).split(',')[0]);
            if (!Number.isFinite(seconds) || seconds <= 0) throw unavailable();
        } else if (line === '#EXT-X-ENDLIST') ended = true;
        else if (!line.startsWith('#')) {
            if (!seconds || ended) throw unavailable();
            parts.push({ url: mediaUrl(line, base), seconds });
            total += seconds;
            seconds = 0;
        }
    }
    if (!ended || seconds || !parts.length) throw unavailable();
    duration(total * 1000, expected);
    if (init) parts.unshift({ url: init, seconds: 0 });
    return parts;
}

function select(data: Row, expected: number) {
    const rows = (data.media as Row | undefined)?.transcodings;
    if (!Array.isArray(rows)) throw new ApiUnavailable();
    const ranked = rows.flatMap(row => {
        if (!row || row.snipped || row.is_preview || row.has_drm || row.drm || typeof row.url !== 'string') return [];
        const protocol = row.format?.protocol;
        const preset = String(row.preset);
        const mp3 = preset.startsWith('mp3_');
        const rank = protocol === 'progressive' && mp3 ? 0 : protocol !== 'hls' ? -1 :
            /^aac_(160|256)k/.test(preset) ? 1 : preset.startsWith('aac_96k') ? 2 :
                mp3 || preset.startsWith('opus_') ? 3 : -1;
        return rank < 0 ? [] : [{ rank, preset, url: String(row.url), milliseconds: Number(row.duration) }];
    });
    const best = ranked.sort((a, b) => a.rank - b.rank)[0];
    if (!best) throw unavailable();
    if (best.milliseconds) duration(best.milliseconds, expected);
    return best;
}

interface Transport {
    pool: TaskQueue;
    fetch: typeof fetch;
    timeout: number;
    concurrency: number;
    sign(url: string, signal: AbortSignal): Promise<string>;
    check(response?: Response): void;
}

function network() {
    return new ProviderError('NETWORK_ERROR', 'soundcloud.stream', 'SoundCloud media transfer failed.',
        { provider: 'soundcloud', retryable: true });
}

export async function openSoundCloud(data: Row, expected: number, signal: AbortSignal, transport: Transport, preview = false) {
    signal.throwIfAborted();
    duration(Number(data.full_duration || data.duration), expected);
    const format = select(data, expected);
    const url = mediaUrl(await transport.pool.add(abort => transport.sign(format.url, abort), { signal }).result);
    const stop = new AbortController();
    const parent = AbortSignal.any([signal, stop.signal]);

    async function request(target: string, abort: AbortSignal) {
        transport.check();
        let response;
        try {
            response = await transport.fetch(target, { signal: abort, redirect: 'error', credentials: 'omit' });
        } catch { abort.throwIfAborted(); throw network(); }
        if (response.status !== 200 || !response.body || response.redirected) {
            await response.body?.cancel().catch(() => {});
            transport.check(response);
            if (response.status >= 500) throw network();
            if (response.status === 403) throw new ApiUnavailable('SoundCloud media access expired.');
            throw unavailable();
        }
        return response;
    }

    async function get(target: string, max = 4 * 1024 * 1024) {
        for (let attempt = 0; ; attempt++) {
            try { return await load(target, max); }
            catch (error) {
                parent.throwIfAborted();
                if (attempt === 2 || !(error instanceof ProviderError && error.code === 'NETWORK_ERROR')) throw error;
            }
        }
    }

    function load(target: string, max: number) {
        return transport.pool.add(async abort => {
            const deadline = AbortSignal.any([abort, AbortSignal.timeout(transport.timeout)]);
            const response = await request(target, deadline);
            const reader = response.body!.getReader();
            const chunks: Uint8Array[] = [];
            let size = 0;
            try {
                for (;;) {
                    deadline.throwIfAborted();
                    const { done, value } = await reader.read().catch(() => { throw network(); });
                    if (done) break;
                    size += value.byteLength;
                    if (size > max) throw unavailable();
                    chunks.push(value);
                }
            } finally { await reader.cancel().catch(() => {}); }
            if (!size) throw unavailable();
            return Buffer.concat(chunks, size);
        }, { signal: parent }).result;
    }

    async function* ordered(parts: Segment[]) {
        const pending = new Map<number, Promise<Buffer | Error>>();
        let next = 0;
        try {
            for (let i = 0; i < parts.length; i++) {
                while (next < parts.length && next < i + transport.concurrency) {
                    pending.set(next, get(parts[next]!.url).catch((error: Error) => error));
                    next++;
                }
                const part = await pending.get(i)!;
                pending.delete(i);
                parent.throwIfAborted();
                if (part instanceof Error) throw part;
                yield part;
            }
        } finally { stop.abort(); }
    }

    async function* progressive(response: Response) {
        const reader = response.body!.getReader();
        const kbps = Number(/^mp3_(\d+)k/.exec(format.preset)?.[1]) || 320;
        let remaining = preview ? Math.min(kbps, 320) * 125 * 36 : Infinity;
        try {
            for (;;) {
                parent.throwIfAborted();
                const { done, value } = await reader.read().catch(() => { throw network(); });
                if (done) break;
                yield value.subarray(0, remaining);
                remaining -= value.length;
                if (remaining <= 0) break;
            }
        } finally { await reader.cancel().catch(() => {}); }
    }

    let stream: Readable;
    if (format.rank === 0) {
        const response = await new Promise<Response>((resolve, reject) => {
            transport.pool.add(async abort => {
                const response = await request(url, AbortSignal.any([abort, AbortSignal.timeout(transport.timeout)]));
                resolve(response);
                if (!abort.aborted) await new Promise<void>(done => abort.addEventListener('abort', () => done(), { once: true }));
            }, { signal: parent }).result.catch(reject);
        });
        if (!response.headers.get('content-type')?.startsWith('audio/')) {
            stop.abort();
            await response.body!.cancel().catch(() => {});
            throw unavailable();
        }
        stream = Readable.from(progressive(response), { objectMode: false, signal });
    } else {
        const parts = playlist((await get(url, 1024 * 1024)).toString(), url, expected);
        if (format.preset.startsWith('aac_') && parts[0]!.seconds) throw unavailable();
        if (preview) {
            let total = 0, count = 0;
            while (count < parts.length && total < 30) total += parts[count++]!.seconds;
            parts.length = count;
        }
        stream = Readable.from(ordered(parts), { objectMode: false, signal });
    }
    stream.once('close', () => stop.abort());
    const container: StreamContainer = format.rank === 0 || format.preset.startsWith('mp3_') ? 'mp3'
        : format.preset.startsWith('aac_') ? 'mp4' : 'ogg';
    return { stream, aac: format.preset.startsWith('aac_'), container };
}
