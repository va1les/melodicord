import { rm } from 'node:fs/promises';
import { MelodicordError, redact } from './Runtime';
import type { AudioPreview, DownloadAttempt, DownloadOptions } from './Downloader';
import { checkedDuration, validateAudio } from './audio/FFmpeg';
import type { Melodicord, MelodicordOptions } from './Melodicord';
import { Track } from './Track';
import { canRetryStream } from './providers/SoundCloud';
import { Matcher } from './Matcher';
import { AudioUnavailableError, ProtectedStreamError, type AudioLoader, type AudioProvider, type MetadataProvider, type SearchOptions } from './providers/types';

export class DownloadError extends AggregateError {
    readonly code: 'DOWNLOAD_FAILED' | 'DRM_PROTECTED';
    readonly retryable?: boolean;
    readonly operation = 'download';
    constructor(errors: unknown[], readonly attempts: DownloadAttempt[]) {
        super(errors, 'No full recording available. ' + attempts.filter(a => a.status === 'failed')
            .map(a => a.provider + '/' + a.loader + ' — ' + a.message).join(' | '), { cause: errors.at(-1) });
        this.name = 'DownloadError';
        const permanent = errors.some(error => error instanceof MelodicordError && error.retryable === false) &&
            errors.every(error => error instanceof AudioUnavailableError ||
                (error instanceof MelodicordError && error.retryable === false));
        this.retryable = permanent ? false : undefined;
        this.code = permanent && errors.some(error => error instanceof ProtectedStreamError) ? 'DRM_PROTECTED' : 'DOWNLOAD_FAILED';
    }
}

function describe(error: unknown) {
    if (!(error instanceof Error)) return 'Provider failed.';
    const code = (error.cause as NodeJS.ErrnoException)?.code ?? (error as NodeJS.ErrnoException).code;
    return redact([error.message, code].filter(Boolean).join(' ')).slice(0, 250);
}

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

    private async match(track: Track, provider: MetadataProvider, signal: AbortSignal) {
        if (!track.author || !track.milliseconds) throw new AudioUnavailableError('Missing artist or duration for matching.');
        const query = track.author.name + ' - ' + track.title;
        const rows = await timed(deadline => provider.search(query, {
            providers: provider.name, limit: 10, signal: deadline
        }), signal);
        const candidates = rows.filter(row => row.from === provider.name && row.artists?.[0]?.name && row.milliseconds
            && !/\b(preview|snippet|excerpt)\b/i.test(row.title)).map(row => new Track(row));
        if (!candidates.length) throw new AudioUnavailableError('No matching full-length recordings found.');
        const match = Matcher.match(track, candidates);
        if (match.downloadAllowed === false && match.downloadAccess !== 'platform-button' && match.downloadAccess !== 'public-stream') {
            throw new AudioUnavailableError('Matching recording has no download permission.');
        }
        return match;
    }

    async obtain(track: Track, options: DownloadOptions, signal: AbortSignal, blocked: Map<string, MelodicordError>) {
        const attempts: DownloadAttempt[] = [];
        const errors: unknown[] = [];
        const providers = this.host.audioProviders;
        const primary = providers.filter(p => p.name === track.from);
        const others = providers.filter(p => p.name !== track.from && !p.linkOnly);
        const order = options.fallback === false || track.from === 'local'
            ? providers.filter(p => p.name === track.from || !p.name) : [...primary, ...others];
        for (const provider of order) {
            signal.throwIfAborted();
            const name = provider.name ?? provider.constructor.name;
            const report = (loader: string, status: DownloadAttempt['status'], message: string) => {
                const attempt = { provider: name, loader, status, message };
                attempts.push(attempt);
                try { options.onDebug?.({ ...attempt }); } catch { /* observer */ }
            };
            const failed = (loader: string, error: unknown) => {
                signal.throwIfAborted();
                errors.push(error);
                report(loader, 'failed', describe(error));
                if (!(error instanceof AudioUnavailableError)) this.host.emit('providerError', name, error);
            };
            const catalog = provider.name && this.host.metadataProviders.find(item => item.name === name);
            let candidate = new Track(track);
            if (catalog && name !== track.from) {
                report('search', 'checking', 'Matching artist, title, version and duration');
                try {
                    candidate = await this.match(track, catalog, signal);
                } catch (error) {
                    failed('search', error);
                    continue;
                }
            }
            let loaders: AudioLoader[];
            try {
                loaders = provider.loaders?.(candidate, options.bitrate ? 'original' : options.format) ?? [
                    { name: name === 'local' ? 'file' : 'provider', resolve: deadline => provider.resolve(candidate, deadline, 'export') }
                ];
                if (!loaders.length && candidate.streamStatus === 'protected') throw new ProtectedStreamError();
                if (!loaders.length) throw new AudioUnavailableError('No eligible loader.');
            } catch (error) {
                failed('provider', error);
                continue;
            }
            for (const loader of loaders) {
                const key = JSON.stringify([order.indexOf(provider), name, candidate.id, candidate.url, loader.name]);
                const prior = blocked.get(key);
                if (prior) {
                    errors.push(prior);
                    report(loader.name, 'failed', describe(prior));
                    if (name === 'soundcloud' && loader.name === 'native' && !canRetryStream(prior)) break;
                    continue;
                }
                report(loader.name, 'checking', 'Resolving audio');
                let preview: AudioPreview | undefined;
                let publication: Promise<void> | undefined;
                try {
                    const audio = await timed(deadline => loader.resolve(deadline,
                        message => report(loader.name, 'formats', message)), signal);
                    if (!audio) throw new AudioUnavailableError('No authorized file available.');
                    if ('open' in audio && audio.streamOnly) throw new AudioUnavailableError('Streaming only.');
                    if (catalog && candidate.id && (audio.id !== candidate.id || audio.source !== name)) {
                        throw new AudioUnavailableError('Resolved recording ID changed.');
                    }
                    const transfer = AbortSignal.any([signal, AbortSignal.timeout(options.transferTimeout ?? 60000)]);
                    const notify = options.preview && 'open' in audio ? async (clip: AudioPreview) => {
                        publication = (options.preview === 'temporary' ? Promise.resolve(clip)
                            : this.host.downloader.exportPreview(clip, track, options.output, transfer))
                            .then(saved => { preview = saved; })
                            .catch(error => report('preview', 'failed', describe(error)));
                        await publication;
                        if (!preview || transfer.aborted) return;
                        this.host.emit('previewReady', track, { ...preview });
                        return options.onPreview?.({ ...preview });
                    } : undefined;
                    const file = await this.host.downloader.downloadTrack(audio, transfer, options.maxBytes, 'export',
                        options.onTransfer, notify);
                    try {
                        if (publication) await publication;
                        else if (notify) report('preview', 'failed', 'Cannot decode a preview from this stream.');
                        const expected = track.milliseconds ?? candidate.milliseconds;
                        const info = file.checked && expected ? file.checked : await validateAudio(file.filename, expected, signal);
                        checkedDuration(info.milliseconds, expected);
                        const source = { source: audio.source, id: audio.id, license: audio.license, url: audio.url };
                        report(loader.name, 'selected', [info.codec, info.milliseconds + ' ms'].join(' '));
                        return { file, source, info, attempts, preview: options.preview === true ? preview : undefined };
                    } catch (error) {
                        await file.release();
                        throw error;
                    }
                } catch (error) {
                    await publication;
                    if (preview && options.preview === true) await rm(preview.path, { force: true });
                    if (error instanceof MelodicordError && error.retryable === false) blocked.set(key, error);
                    failed(loader.name, error);
                    if (name === 'soundcloud' && loader.name === 'native' && !canRetryStream(error)) break;
                }
            }
        }
        signal.throwIfAborted();
        if (errors.length === 1) throw errors[0];
        if (!errors.length) throw new AudioUnavailableError('No audio provider configured.');
        throw new DownloadError(errors, attempts);
    }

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
                        if (track.playlist || (track.downloadAllowed === false && track.downloadAccess !== 'public-stream')) continue;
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
        if (!binding || !this.host.audioProviders.includes(binding.provider)) {
            throw new AudioUnavailableError('Invalid download offer. Search again to select an audio file.');
        }
        const scoped = this.makeEngine({ downloadDir: this.options.downloadDir, coverHosts: this.options.coverHosts, tools: this.options.tools,
            audioProviders: [{ name: binding.source, resolve: async (track, signal) => {
                const source = await binding.provider.resolve(track,signal,'export');
                if (!source || source.source !== binding.source || source.id !== binding.id ||
                    ('open' in source && source.streamOnly)) {
                    throw new AudioUnavailableError('Selected file is no longer available.');
                }
                return source;
            } }] });
        scoped.on('audioReady', (track, path) => this.host.emit('audioReady', track, path));
        scoped.on('previewReady', (track, clip) => this.host.emit('previewReady', track, clip));
        try { return await scoped.download(new Track(binding.track), options); }
        finally { await scoped.dispose(); }
    }
}
