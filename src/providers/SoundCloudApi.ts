import { ProviderError } from '../Runtime';

type Row = Record<string, unknown>;
type Transport = (url: string, signal: AbortSignal) => Promise<string | undefined>;

export class ApiUnavailable extends Error {}

function bundle(html: string) {
    const scripts = [...html.matchAll(/<script\b[^>]*\bsrc=["'](https:\/\/a-v2\.sndcdn\.com\/[\w./-]+\.js)["']/gi)];
    return scripts.map(match => match[1]!).reverse().slice(0, 3);
}

/** Access public catalog metadata only. Never persist the anonymous web client ID. */
export class SoundCloudApi {
    #client?: { id: string; expires: number };
    #pending?: { controller: AbortController; result: Promise<string>; readers: number };

    constructor(private read: Transport) {}

    private async discover(signal: AbortSignal) {
        const html = await this.read('https://soundcloud.com/', signal);
        if (!html) throw new ApiUnavailable();
        for (const url of bundle(html)) {
            signal.throwIfAborted();
            const script = await this.read(url, signal);
            const id = /["']?\bclient_id["']?\s*:\s*["']([a-z0-9]{32})["']/i.exec(script ?? '')?.[1];
            if (id) {
                signal.throwIfAborted();
                this.#client = { id, expires: Date.now() + 8 * 3600000 };
                return id;
            }
        }
        throw new ApiUnavailable();
    }

    async getClientId(signal: AbortSignal) {
        signal.throwIfAborted();
        if (this.#client && this.#client.expires > Date.now()) return this.#client.id;
        if (!this.#pending) {
            const controller = new AbortController();
            this.#pending = { controller, result: this.discover(controller.signal), readers: 0 };
        }
        const entry = this.#pending;
        entry.readers++;
        let cancel: () => void;
        try {
            return await new Promise<string>((resolve, reject) => {
                cancel = () => reject(signal.reason);
                signal.addEventListener('abort', cancel, { once: true });
                entry.result.then(resolve, reject);
                if (signal.aborted) cancel();
            });
        } finally {
            signal.removeEventListener('abort', cancel!);
            if (--entry.readers === 0) {
                if (this.#pending === entry) this.#pending = undefined;
                if (signal.aborted) entry.controller.abort();
            }
        }
    }

    private async request(path: string, params: Record<string, string>, signal: AbortSignal): Promise<unknown> {
        for (let attempt = 0; ; attempt++) {
            const id = await this.getClientId(signal);
            const query = new URLSearchParams({ ...params, client_id: id });
            let body;
            try {
                body = await this.read('https://api-v2.soundcloud.com/' + path + '?' + query, signal);
            } catch (error) {
                signal.throwIfAborted();
                if (error instanceof ProviderError && error.code === 'ACCESS_DENIED' && !attempt) {
                    if (this.#client?.id === id) this.#client = undefined;
                    continue;
                }
                throw error;
            }
            if (!body) throw new ApiUnavailable();
            signal.throwIfAborted();
            try { return JSON.parse(body.replaceAll(id, '[redacted]')); }
            catch { throw new ProviderError('INVALID_RESPONSE', 'soundcloud.api', 'Invalid catalog JSON.'); }
        }
    }

    private rows(value: unknown): Row[] {
        if (!Array.isArray(value)) throw new ProviderError('INVALID_RESPONSE', 'soundcloud.api', 'Expected a track list.');
        return value.filter(row => row && typeof row === 'object' && !Array.isArray(row));
    }

    async streamUrl(target: string, trackId: string, auth: unknown, signal: AbortSignal) {
        const match = /^https:\/\/api-v2\.soundcloud\.com\/(media\/(?:soundcloud:tracks:)?(\d+)\/[\w-]+\/stream\/(?:hls|progressive))$/.exec(target);
        if (!match || match[2] !== trackId) throw new ProviderError('INVALID_RESPONSE', 'soundcloud.stream',
            'Invalid SoundCloud media reference.', { retryable: false });
        const params: Record<string, string> = {};
        if (typeof auth === 'string') params.track_authorization = auth;
        const result = await this.request(match[1]!, params, signal) as Row | null;
        if (typeof result?.url !== 'string') throw new ApiUnavailable();
        return result.url;
    }

    async searchTracks(query: string, limit: number, signal: AbortSignal) {
        const result = await this.request('search/tracks', { q: query, limit: String(limit) }, signal);
        return this.rows((result as Row | null)?.collection).slice(0, limit);
    }

    async resolve(url: string, signal: AbortSignal) {
        const item = await this.request('resolve', { url }, signal);
        return item && typeof item === 'object' && !Array.isArray(item) ? item as Row : undefined;
    }

    async tracks(ids: string[], signal: AbortSignal) {
        if (!ids.length || ids.length > 50 || ids.some(id => !/^[1-9]\d{0,14}$/.test(id))) {
            throw new RangeError('Expected up to 50 public recording IDs.');
        }
        return this.rows(await this.request('tracks', { ids: ids.join(',') }, signal));
    }
}
