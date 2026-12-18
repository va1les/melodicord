import { ProviderError, sharedRead, type PendingReads } from '../Runtime';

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
    #pending: PendingReads = new Map();
    #timer?: NodeJS.Timeout;
    #closed = false;

    constructor(private read: Transport,
        private background = (refresh: (signal: AbortSignal) => Promise<string>) => refresh(AbortSignal.timeout(3000))) {}

    dispose() {
        this.#closed = true;
        clearTimeout(this.#timer);
        for (const entry of this.#pending.values()) entry.controller.abort();
        this.#client = undefined;
    }

    private schedule() {
        clearTimeout(this.#timer);
        if (this.#closed) return;
        this.#timer = setTimeout(() => {
            if (!this.#closed) void this.background(signal => this.refresh(signal)).catch(() => {});
        }, 8 * 3600000 - 600000).unref();
    }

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
                this.schedule();
                return id;
            }
        }
        throw new ApiUnavailable();
    }

    async getClientId(signal: AbortSignal) {
        signal.throwIfAborted();
        if (this.#client && this.#client.expires > Date.now()) return this.#client.id;
        return this.refresh(signal);
    }

    private refresh(signal: AbortSignal) {
        if (this.#closed) throw new ApiUnavailable();
        return sharedRead(this.#pending, 'client', signal, abort => this.discover(abort));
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
            if (body === undefined && path === 'resolve') return;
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

    private async list(path: string, limit: number, signal: AbortSignal, q?: string, offset = 0) {
        const result = await this.request(path, { ...(q ? { q } : {}), limit: String(limit), offset: String(offset) }, signal);
        return this.rows(Array.isArray(result) ? result : (result as Row | null)?.collection).slice(0, limit);
    }

    searchTracks(query: string, limit: number, signal: AbortSignal, offset = 0) {
        return this.list('search/tracks', limit, signal, query, offset);
    }

    searchUsers(query: string, limit: number, signal: AbortSignal) {
        return this.list('search/users', limit, signal, query);
    }

    searchAlbums(query: string, limit: number, signal: AbortSignal) {
        return this.list('search/albums', limit, signal, query);
    }

    searchPlaylists(query: string, limit: number, signal: AbortSignal, mixed = false) {
        return this.list(mixed ? 'search/playlists' : 'search/playlists_without_albums', limit, signal, query);
    }

    userTracks(id: string, limit: number, signal: AbortSignal) {
        return this.list('users/' + id + '/tracks', limit, signal);
    }

    userAlbums(id: string, limit: number, signal: AbortSignal) {
        return this.list('users/' + id + '/albums', limit, signal);
    }

    userPlaylists(id: string, limit: number, signal: AbortSignal, mixed = false) {
        return this.list('users/' + id + (mixed ? '/playlists' : '/playlists_without_albums'), limit, signal);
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
