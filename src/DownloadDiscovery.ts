import type { DownloadOptions } from './Downloader';
import type { Melodicord, MelodicordOptions } from './Melodicord';
import { Track } from './Track';
import { Matcher } from './Matcher';
import { AudioUnavailableError, type AudioProvider, type MetadataProvider, type SearchOptions } from './providers/types';

export interface DownloadOffer {
    readonly source: string;
    readonly id: string;
    readonly license?: string;
    readonly url?: string;
    readonly track: Track;
}

export type DownloadableResult = { track: Track; offers: DownloadOffer[]; status: 'downloadable' | 'metadata-only' | 'stream-only' };
export type DownloadableResults = DownloadableResult[] & { errors: { provider: string; error: unknown }[] };

function timed<T>(fn: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal, ms = 32_000): Promise<T> {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(ms);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    return new Promise<T>((resolve, reject) => {
        const abort = () => reject(deadline.reason);
        deadline.addEventListener('abort', abort, { once: true });
        Promise.resolve().then(() => fn(deadline)).then(resolve, reject)
            .finally(() => deadline.removeEventListener('abort', abort));
    });
}
export class DownloadDiscovery {
    readonly #bindings = new WeakMap<DownloadOffer, { provider: AudioProvider; track: Track; source: string; id: string }>();
    constructor(private readonly host: Melodicord, private readonly options: MelodicordOptions,
        private readonly makeEngine: (options: MelodicordOptions) => Melodicord) {}

    async searchDownloadable(query: string, options: SearchOptions = {}): Promise<DownloadableResults> {
        const { signal, limit = 10 } = options;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError('Invalid result limit.');
        const selectedProviders = options.providers ?? options.source;
        const wanted = typeof selectedProviders === 'string' ? [selectedProviders] : selectedProviders;
        const selected = wanted ? [...new Set(wanted)].map(name => {
            const provider = this.host.metadataProviders.find(item => item.name === name);
            if (!provider) throw new Error('Unknown metadata provider: ' + name);
            return provider;
        }) : this.host.metadataProviders;
        const errors: DownloadableResults['errors'] = [];
        const batches: (DownloadableResult[] | undefined)[] = new Array(selected.length);
        const register = (provider: MetadataProvider, error: unknown) => {
            signal?.throwIfAborted();
            const name = provider.name ?? provider.constructor.name;
            errors.push({ provider: name, error });
            this.host.emit('providerError', name, error);
        };
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(4, selected.length) }, async () => {
            while (next < selected.length) {
                const index = next++;
                const provider = selected[index]!;
                try {
                    const rows = await timed(async deadline =>
                        provider.search(query, { ...options, signal: deadline, limit: Math.min(limit, 16), mode: 'all' }), signal);
                    const batch: DownloadableResult[] = [];
                    for (const row of rows.slice(0, Math.min(limit, 16))) {
                        signal?.throwIfAborted();
                        const track = new Track(row);
                        const group: DownloadableResult = { track, offers: [],
                            status: track.playbackAvailable ? 'stream-only' : 'metadata-only' };
                        batch.push(group);
                        if (track.playlist || track.downloadAllowed === false) continue;
                        const expected = track.audio?.source ?? track.from;
                        const expectedId = track.audio?.id ?? track.ids[expected];
                        if (!expectedId) continue;
                        for (const candidate of this.host.audioProviders) {
                            if ((candidate as { name?: string }).name !== expected) continue;
                            try {
                                const source = await timed(async deadline => candidate.resolve(new Track(track), deadline, 'export'), signal, 30_000);
                                if (!source || ('open' in source && source.streamOnly) || source.source !== expected || source.id !== expectedId) continue;
                                const offer = Object.freeze({ source: source.source, id: source.id, license: source.license, url: source.url, track });
                                this.#bindings.set(offer, { provider: candidate, track: new Track(track), source: source.source, id: source.id });
                                group.status = 'downloadable';
                                group.offers.push(offer);
                            } catch (error) {
                                if (!(error instanceof AudioUnavailableError)) register(provider, error);
                            }
                        }
                    }
                    batches[index] = batch;
                } catch (error) { register(provider, error); }
            }
        }));
        signal?.throwIfAborted();
        const results: DownloadableResult[] = [];
        const length = Math.max(0, ...Array.from(batches, batch => batch?.length ?? 0));
        for (let i=0; i<length; i++) for (const batch of batches) {
            const item = batch?.[i];
            if (!item) continue;
            const group = results.find(group =>
                (item.track.from === group.track.from && item.track.id && item.track.id === group.track.id) ||
                Matcher.score(item.track, group.track) >= 90);
            if (!group) results.push(item);
            else if (item.offers.length) {
                if (!group.offers.length) group.track = item.track;
                group.status = 'downloadable';
                for (const offer of item.offers) if (!group.offers.some(old => old.source === offer.source && old.id === offer.id)) group.offers.push(offer);
            }
        }
        results.sort((a,b) => Number(b.status === 'downloadable') - Number(a.status === 'downloadable'));
        return Object.assign(results.slice(0,limit), { errors });
    }
    async downloadOffer(offer: DownloadOffer, options: DownloadOptions) {
        const binding = this.#bindings.get(offer);
        if (!binding) throw new AudioUnavailableError('Invalid download offer. Search again to select an audio file.');
        const scoped = this.makeEngine({ downloadDir: this.options.downloadDir, coverHosts: this.options.coverHosts,
            audioProviders: [{ resolve: async (track, signal) => {
                const source = await binding.provider.resolve(track,signal,'export');
                if (!source || source.source !== binding.source || source.id !== binding.id ||
                    ('open' in source && source.streamOnly)) {
                    throw new AudioUnavailableError('Selected file is no longer available.');
                }
                return source;
            } }] });
        scoped.on('audioReady', (track, path) => this.host.emit('audioReady', track, path));
        return scoped.download(new Track(binding.track), { ...options, verifyDuration: options.verifyDuration ?? true });
    }
}
