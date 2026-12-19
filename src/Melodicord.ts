import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { Downloader, reportProgress, type AudioFile, type AudioPreview, type DownloadOptions } from './Downloader';
import type { StreamContainer } from './providers/SoundCloudStream';

/** A progressive playback stream; `seekable` is false because the length is not known yet. */
export type PlaybackStream = {
    stream: Readable;
    container: StreamContainer;
    mime: string;
    milliseconds: number;
    seekable: false;
};
const STREAM_MIME: Record<StreamContainer, string> = { mp3: 'audio/mpeg', mp4: 'audio/mp4', ogg: 'audio/ogg' };
import { DownloadDiscovery, type DownloadOffer, DownloadError } from './DownloadDiscovery';
import { Metadata } from './Metadata';
import { Matcher } from './Matcher';
import { formats, encodePreview } from './audio/FFmpeg';
import { SoundCloud, type ResolvedSoundCloudUrl } from './providers/SoundCloud';
import { soundCloudAddress, soundCloudLink } from './providers/SoundCloudUrl';
import { Track } from './Track';
import { Local } from './providers/Local';
import { AudioUnavailableError, type AudioPurpose, type AudioSource, type CatalogOptions, type SearchOptions } from './providers/types';
import { ProviderRegistry } from './providers/Registry';
import { Audio } from './Audio';
import { Artwork } from './Artwork';
import { Cache, type CacheKind } from './Cache';
import { Storage } from './Storage';
import { Files, safeName } from './Files';
import { Tracks } from './Tracks';
import { Playlists } from './Playlists';
import { configure, type MelodicordOptions } from './Config';
import { searchCatalogs, type SearchResults } from './Search';
import { Diagnostics, tools } from './audio/Tools';
import { failure, integer, sharedRead, type PendingReads, Logger, MelodicordError, ProviderError, TaskQueue, ValidationError } from './Runtime';

export type { MelodicordOptions, SearchResults };
export type SavedFile = Awaited<ReturnType<Downloader['exportAudio']>> & {
    preview?: AudioPreview;
    attempts: DownloadError['attempts'];
    release(): Promise<void>;
};

export interface MusicEvents {
    search: [query: string, tracks: Track[]];
    audioReady: [track: Track, filename: string];
    previewReady: [track: Track, preview: AudioPreview];
    providerError: [provider: string, error: unknown];
    'search:start': [query: string];
    'search:complete': [results: SearchResults];
    'search:error': [error: unknown];
    'download:start': [track: Track];
    'download:progress': [track: Track, bytes: number];
    'download:complete': [track: Track, file: SavedFile];
    'download:error': [error: unknown];
    'audio:progress': [input: string, percent: number];
    'audio:complete': [path: string];
    'cache:hit': [kind: CacheKind];
    'cache:miss': [kind: CacheKind];
    'file:deleted': [path: string];
}

export class Melodicord extends EventEmitter<MusicEvents> {
    readonly downloader: Downloader;
    readonly metadata: Metadata;
    readonly soundCloud?: SoundCloud;
    readonly providers: ProviderRegistry;
    readonly config: ReturnType<typeof configure>;
    readonly logger: Logger;
    readonly audio: Audio;
    readonly artwork: Artwork;
    readonly files: Files;
    readonly tracks: Tracks;
    readonly playlists: Playlists;
    readonly storage: Storage;
    readonly queue: TaskQueue;
    readonly diagnostics: Diagnostics;
    readonly cache: Cache;
    private readonly historyEntries: { path: string; source?: string; timestamp: number }[] = [];
    private readonly discovery: DownloadDiscovery;
    private readonly controller = new AbortController();
    private readonly lifetime: AbortSignal;
    private readonly resources = new Set<AudioFile | Readable>();
    private readonly previewStorage: Storage;
    private readonly previews: PendingReads = new Map();
    private closing?: Promise<void>;

    constructor(options: MelodicordOptions = {}) {
        super();
        this.config = configure(options);
        this.lifetime = this.signal(options.signal);
        this.logger = new Logger(options.logger);
        this.queue = new TaskQueue(this.config.downloads.concurrency);
        this.cache = new Cache(options.cache, (hit, kind) => this.emit(hit ? 'cache:hit' : 'cache:miss', kind));
        this.storage = new Storage(this.config.storage, path => this.emit('file:deleted', path),
            error => this.logger.log('warn', failure('storage.cleanup', error).message));
        this.previewStorage = new Storage({ directory: this.storage.directory, strategy: 'ttl', ttl: options.storage?.ttl },
            path => this.emit('file:deleted', path), error => this.logger.log('warn', failure('preview.cleanup', error).message));
        this.files = this.storage.files;
        this.downloader = new Downloader(options.downloadDir, error => this.logger.log('warn', failure('download', error).message));
        this.metadata = new Metadata(options.coverHosts, this.config.tools, this.cache);
        this.audio = new Audio(this.config.tools, new TaskQueue(this.config.audio.concurrency), (source, percent, path) => {
            this.emit('audio:progress', source, percent);
            if (path) this.emit('audio:complete', path);
        });
        this.artwork = new Artwork(this.metadata, this.config.tools);
        this.tracks = new Tracks(this.files, this.metadata, this.audio);
        this.playlists = new Playlists(this);
        this.providers = new ProviderRegistry([...options.metadataProviders ?? []], [...options.audioProviders ?? []]);
        this.discovery = new DownloadDiscovery(this, options, opts => new Melodicord(opts));
        if (options.localDir) this.providers.register(new Local(options.localDir, this.metadata));
        const soundCloud = options.soundCloud ?? (options.metadataProviders || options.audioProviders ? false : {});
        if (soundCloud) {
            this.soundCloud = new SoundCloud({ executable: this.config.tools.ytDlp, ...soundCloud }, this.cache);
            this.providers.register(this.soundCloud);
        }
        const yt = this.soundCloud?.ytDlp;
        this.diagnostics = new Diagnostics(this.config.tools, yt && (signal => yt.version(signal)));
        for (const [name, settings] of Object.entries(options.providers ?? {})) this.providers.configure(name, settings);
    }

    private signal(signal?: AbortSignal) {
        const base = this.lifetime ?? this.controller.signal;
        return signal ? AbortSignal.any([base, signal]) : base;
    }

    get metadataProviders() { return this.providers.catalogs; }
    get audioProviders() { return this.providers.sources; }
    get events() { return this; }
    get history() { return this.historyEntries.map(item => ({ ...item })); }

    /** Create the storage directory. Optional for search-only applications. */
    async initialize() {
        this.lifetime.throwIfAborted();
        await mkdir(this.storage.directory, { recursive: true });
        return this;
    }

    /** Prepare public catalog access and inspect local tools on demand. */
    async warmup(signal?: AbortSignal) {
        const abort = this.signal(signal);
        abort.throwIfAborted();
        const [tools, api] = await Promise.all([this.diagnostics.check(abort),
            this.soundCloud && this.providers.catalogs.includes(this.soundCloud) ? this.soundCloud.warmup(abort) : false]);
        abort.throwIfAborted();
        return { tools, api };
    }

    /** Prepare public catalog access only: no tool processes, so it is ready in well under a second. */
    async warmupCatalog(signal?: AbortSignal) {
        const abort = this.signal(signal);
        abort.throwIfAborted();
        const api = this.soundCloud && this.providers.catalogs.includes(this.soundCloud) ? await this.soundCloud.warmup(abort) : false;
        abort.throwIfAborted();
        return api;
    }

    /**
     * Loudness peaks (0–1, loudest = 1) from SoundCloud's public waveform: `points` buckets across the
     * whole track, for progress bars or visualisers. Returns an empty list when no waveform exists.
     */
    async waveform(input: Track | string, options: { points?: number; signal?: AbortSignal } = {}): Promise<number[]> {
        const points = integer(options.points ?? 200, 'points', 8, 1000);
        const signal = this.signal(options.signal);
        if (!this.soundCloud) return [];
        const track = typeof input === 'string' ? { url: input } : input;
        try {
            return await this.soundCloud.waveform(track, points, signal) ?? [];
        } catch (error) {
            signal.throwIfAborted();
            this.logger.log('warn', error instanceof MelodicordError ? error.code : 'WAVEFORM_FAILED');
            return [];
        }
    }

    /** Inspect this instance without modifying the environment. */
    async health() {
        return { tools: await this.diagnostics.check(this.lifetime), providers: this.providers.list(),
            queue: this.queue.stats(), cache: this.cache.stats() };
    }

    /** Cancel work, release acquired resources and clean up temporary storage. */
    dispose() {
        return this.closing ??= this.close();
    }

    private async close() {
        this.controller.abort(new MelodicordError('DISPOSED', 'client', 'Client has been disposed.'));
        await Promise.all([this.queue.dispose(), this.audio.queue.dispose()]);
        for (const item of this.resources) {
            if ('release' in item) await item.release();
            else item.destroy();
        }
        this.resources.clear();
        this.cache.dispose();
        await this.soundCloud?.dispose();
        await Promise.all([this.previewStorage.dispose(), this.storage.dispose()]);
        this.removeAllListeners();
    }

    /** Query enabled catalogs. A provider array or all: prefix uses concurrent searches. */
    async search(query: string, options: SearchOptions = {}): Promise<SearchResults> {
        const signal = this.signal(options.signal);
        signal.throwIfAborted();
        const eventQuery = /soundcloud\.com/i.test(query)
            ? query.replace(/(?:(?:https?:)?\/\/|(?:[\w.-]+\.)?soundcloud\.com\/)\S+/gi, value => soundCloudLink(value)?.url ?? '[URL]')
            : query;
        this.emit('search:start', eventQuery);
        try {
            const results = await tools.run(this.config.tools, () => searchCatalogs(this.providers, query, { ...options, signal },
                (provider, error) => this.emit('providerError', provider, error)));
            this.emit('search', eventQuery, results);
            this.emit('search:complete', results);
            return results;
        } catch (error) {
            this.emit('search:error', error);
            throw error;
        }
    }

    /** Resolve a public SoundCloud permalink or mobile share link to its exact catalog entry. */
    async resolveUrl(url: string, options: { signal?: AbortSignal } = {}): Promise<ResolvedSoundCloudUrl> {
        const signal = this.signal(options.signal);
        const source = this.providers.get('soundcloud');
        if (!(source instanceof SoundCloud)) throw new ProviderError('UNSUPPORTED', 'resolveUrl', 'SoundCloud URL resolution unavailable.');
        try {
            return await this.providers.request(source, abort => source.resolveUrl(url, abort), signal);
        } catch (error) {
            if (signal.aborted && !(signal.reason instanceof MelodicordError) && signal.reason?.name !== 'TimeoutError') {
                throw new MelodicordError('CANCELLED', 'resolveUrl', 'Operation cancelled.', { provider: source.name });
            }
            throw failure('resolveUrl', error, source.name);
        }
    }

    /** Resolve a permalink, identifier or search to one record. */
    async details(query: string, options: SearchOptions & { includeAlbum?: boolean } = {}) {
        const { includeAlbum, ...search } = options;
        const [track] = await this.search(query, { limit: 1, ...search });
        if (!track) throw new ProviderError('TRACK_NOT_FOUND', 'details', 'No matching recording.');
        if (includeAlbum && !track.playlist) {
            const source = this.providers.get(track.from);
            if (source.albumFor) {
                const row = await this.providers.request(source, signal => source.albumFor!(track, signal), this.signal(options.signal));
                if (row && row.from === track.from && row.id === track.id) return new Track(row);
            }
        }
        return track;
    }

    private catalog(query: string, options: CatalogOptions, type: 'album' | 'playlist' | 'artist') {
        const text = query.trim().replace(/^(?:soundcloud|sc):\s*/i, '');
        if (!text || (text.length > 500 && !soundCloudLink(text)) || /\p{Cc}/u.test(text)) {
            throw new ValidationError('INVALID_QUERY', 'catalog', 'Expected a title, artist or public URL.');
        }
        const name = options.source ?? (/^(?:soundcloud|sc):/i.test(query.trim()) || soundCloudAddress.test(text) ? 'soundcloud' :
            this.providers.catalogs.find(p => p.capabilities?.includes(type))?.name);
        if (!name) throw new ProviderError('UNSUPPORTED', 'catalog', 'No provider for ' + type + ' search.');
        return { source: this.providers.get(name), text, limit: integer(options.limit ?? 8, 'limit', 1, 1000) };
    }

    private async searchCollections(query: string, type: 'album' | 'playlist', options: CatalogOptions) {
        const { source, text, limit } = this.catalog(query, options, type);
        if (!source.searchCollections) throw new ProviderError('UNSUPPORTED', 'catalog', 'Collection search unavailable.');
        return this.providers.request(source, signal => source.searchCollections!(text, type, limit, signal), this.signal(options.signal));
    }

    /** Find releases by text, artist profile or collection URL. */
    searchAlbums(query: string, options: CatalogOptions = {}) {
        return this.searchCollections(query, 'album', options);
    }

    /** Find playlists without mixing their tracks into search results. */
    searchPlaylists(query: string, options: CatalogOptions = {}) {
        return this.searchCollections(query, 'playlist', options);
    }

    /** Find public artist profiles. */
    async searchArtists(query: string, options: CatalogOptions = {}) {
        const { source, text, limit } = this.catalog(query, options, 'artist');
        if (!source.searchArtists) throw new ProviderError('UNSUPPORTED', 'catalog', 'Artist search unavailable.');
        return this.providers.request(source, signal => source.searchArtists!(text, limit, signal), this.signal(options.signal));
    }

    /** List public tracks from one artist profile. */
    async artistTracks(profile: string, options: CatalogOptions = {}) {
        const { source, text, limit } = this.catalog(profile, options, 'artist');
        if (!source.artistTracks) throw new ProviderError('UNSUPPORTED', 'catalog', 'Artist tracks unavailable.');
        const rows = await this.providers.request(source, signal => source.artistTracks!(text, limit, signal), this.signal(options.signal));
        return rows.map(row => new Track(row));
    }

    /** Fetch recommendations from a capable provider. */
    async similar(track: Track, signal?: AbortSignal) {
        const source = this.providers.get(track.from);
        if (!source.similar) throw new ProviderError('UNSUPPORTED', 'similar', 'Provider does not support similar tracks.');
        const rows = await this.providers.request(source, abort => source.similar!(track, abort), this.signal(signal));
        return rows.map(row => new Track(row));
    }

    /** Resolve a remote playlist or album if the provider implements collections. */
    async collection(provider: string, id: string, type: 'playlist' | 'album',
        options: AbortSignal | Pick<SearchOptions, 'offset' | 'limit' | 'signal'> = {}) {
        const source = this.providers.get(provider);
        if (!source.collection || !source.capabilities?.includes(type)) {
            throw new ProviderError('UNSUPPORTED', 'collection', 'Provider does not support this collection type.');
        }
        const { signal, offset = 0, limit } = options instanceof AbortSignal ? { signal: options } : options;
        integer(offset, 'offset', 0, 10000);
        if (limit !== undefined) integer(limit, 'limit', 1, 1000);
        const rows = await this.providers.request(source, abort => source.collection!(id, type, abort, offset, limit), this.signal(signal));
        return rows.map(row => new Track(row));
    }

    /** Look for full recordings with bound offers. */
    searchDownloadable(query: string, options?: SearchOptions) {
        return this.discovery.searchDownloadable(query, { ...options, signal: this.signal(options?.signal) });
    }

    /** Resolve only the chosen offer. */
    downloadOffer(offer: DownloadOffer, options: DownloadOptions) {
        return this.queue.add(signal => this.discovery.downloadOffer(offer, { ...options, signal }),
            { signal: this.signal(options.signal) }).result;
    }

    /** Rank alternative sources by recording identity. */
    async candidates(track: Track, provider: string, signal?: AbortSignal) {
        const query = [track.author?.name, track.title].filter(Boolean).join(' - ');
        return Matcher.rank(track, await this.search(query, { providers: provider, limit: 10, signal }));
    }

    private async withAudio<T>(track: Track, purpose: AudioPurpose, signal: AbortSignal | undefined,
        use: (audio: AudioSource) => Promise<T>) {
        let unavailable: AudioUnavailableError | undefined;
        signal?.throwIfAborted();
        for (const provider of this.audioProviders) {
            try {
                const audio = await provider.resolve(track, signal, purpose);
                signal?.throwIfAborted();
                if (!audio) continue;
                if ('open' in audio && audio.streamOnly && purpose !== 'playback') {
                    throw new Error('Streaming-only audio cannot be saved.');
                }
                return await use(audio);
            } catch (error) {
                signal?.throwIfAborted();
                if (!(error instanceof AudioUnavailableError)) throw error;
                unavailable = error;
            }
        }
        throw unavailable ?? new AudioUnavailableError('No audio provider for "' + track.title + '". Metadata alone cannot be played.');
    }

    /** Resolve an audio route for an explicit purpose. */
    resolveAudio(track: Track, purpose: AudioPurpose = 'playback', signal?: AbortSignal) {
        return this.withAudio(track, purpose, this.signal(signal), async audio => audio);
    }

    private acquire(track: Track, purpose: 'playback', signal: AbortSignal): Promise<AudioFile | Readable>;
    private acquire(track: Track, purpose: 'cache', signal: AbortSignal): Promise<AudioFile>;
    private acquire(track: Track, purpose: 'playback' | 'cache', signal: AbortSignal) {
        return this.withAudio(track, purpose, signal, async audio => {
            const info = { source: audio.source, id: audio.id, license: audio.license, url: audio.url };
            if (purpose === 'playback' && 'open' in audio && audio.streamOnly) {
                const stream = await audio.open(signal);
                if (signal.aborted) {
                    stream.destroy();
                    signal.throwIfAborted();
                }
                track.audio = info;
                this.resources.add(stream);
                stream.once('close', () => this.resources.delete(stream));
                return stream;
            }
            const file = await this.downloader.downloadTrack(audio, signal, undefined, purpose);
            try {
                signal.throwIfAborted();
                track.audio = info;
                this.emit('audioReady', track, file.filename);
                const handle = { filename: file.filename, release: async () => {
                    this.resources.delete(handle);
                    await file.release();
                } };
                this.resources.add(handle);
                return handle;
            } catch (error) {
                await file.release();
                throw error;
            }
        });
    }

    /** Acquire playback without starting a local player. */
    async getPlayback(track: Track, signal: AbortSignal) {
        // Bound startup, not the duration of a live response.
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(new Error('Audio startup timed out.')), 120000);
        try {
            return await this.acquire(track, 'playback', AbortSignal.any([this.signal(signal), timeout.signal]));
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Open a track for progressive playback. Audio bytes arrive while the transfer continues, in
     * the source's own container (no conversion), so a player can start on the first fragment.
     * Only startup is bounded; destroy the stream to cancel. Downloads are unaffected.
     */
    async stream(track: Track, options: { signal?: AbortSignal } = {}): Promise<PlaybackStream> {
        const signal = this.signal(options.signal);
        signal.throwIfAborted();
        const source = this.soundCloud;
        if (!source || !this.audioProviders.includes(source) || track.from !== source.name || !track.id || !track.milliseconds) {
            throw new AudioUnavailableError('Expected an available SoundCloud track.');
        }
        const startup = new AbortController();
        const timer = setTimeout(() => startup.abort(new Error('Audio startup timed out.')), 30000);
        try {
            await this.initialize();
            const opened = await tools.run(this.config.tools, () =>
                source.playbackStream(track, AbortSignal.any([signal, startup.signal])));
            const { stream, container } = opened;
            // Cancel with the caller, not with the startup deadline.
            const stop = () => stream.destroy(signal.reason instanceof Error ? signal.reason : undefined);
            signal.addEventListener('abort', stop, { once: true });
            this.resources.add(stream);
            stream.once('close', () => {
                signal.removeEventListener('abort', stop);
                this.resources.delete(stream);
            });
            return { stream, container, mime: STREAM_MIME[container], milliseconds: track.milliseconds, seekable: false };
        } finally {
            clearTimeout(timer);
        }
    }

    /** Create a temporary 30-second clip without exporting the full track. */
    async preview(track: Track, options: { signal?: AbortSignal; previewFormat?: 'mp3' | 'auto' } = {}): Promise<AudioPreview> {
        const signal = this.signal(options.signal);
        signal.throwIfAborted();
        const source = this.soundCloud;
        if (!source || !this.audioProviders.includes(source) || track.from !== source.name || !track.id || !track.milliseconds) {
            throw new AudioUnavailableError('Expected an available SoundCloud track.');
        }
        const format = options.previewFormat ?? 'mp3';
        if (format !== 'auto' && format !== 'mp3') throw new RangeError('Invalid preview format.');
        const key = JSON.stringify([track.from, track.id, track.url, track.milliseconds, format]);
        const clip = await sharedRead(this.previews, key, signal, async abort => {
            const cached = this.cache.get<AudioPreview>(key, 'preview');
            if (cached && (await stat(cached.path).catch(() => undefined))?.size) return cached;
            return this.queue.add(job => tools.run(this.config.tools, async () => {
                const deadline = AbortSignal.any([job, AbortSignal.timeout(this.config.downloads.timeout)]);
                await this.initialize();
                const { stream, aac } = await source.previewStream(track, deadline);
                const copy = aac && format === 'auto';
                const path = resolve(this.storage.directory, randomUUID() + ' (preview).' + (copy ? 'm4a' : 'mp3'));
                try {
                    const result = await encodePreview(stream, path, deadline, copy);
                    if (result.milliseconds < Math.min(track.milliseconds!, 30000) - 1000) throw new Error('Incomplete preview.');
                    deadline.throwIfAborted();
                    await this.previewStorage.manage([path], this.storage.directory);
                    deadline.throwIfAborted();
                    this.cache.set(key, result, 'preview', this.previewStorage.options.ttl ?? 3600000);
                    this.emit('previewReady', track, { ...result });
                    return result;
                } catch (error) {
                    await rm(path, { force: true });
                    throw error;
                } finally { stream.destroy(); }
            }), { signal: abort }).result;
        });
        signal.throwIfAborted();
        return { ...clip };
    }

    /** Acquire a temporary resource. Release it after use. */
    getAudio(track: Track, signal?: AbortSignal): Promise<AudioFile> {
        const timeout = AbortSignal.timeout(120000);
        return this.acquire(track, 'cache', AbortSignal.any([this.signal(signal), timeout]));
    }

    /** Download a batch with the client's concurrency limit. */
    downloadMany(tracks: (Track | string)[], options: Partial<DownloadOptions> = {}) {
        return Promise.all(tracks.map(track => this.download(track, options)));
    }

    /** Download a recording, URL or provider ID. Progress uses cumulative bytes. */
    async download(input: Track | string, options: Partial<DownloadOptions> = {}): Promise<SavedFile> {
        const { directory, concurrency, ...defaults } = this.config.downloads;
        const settings: DownloadOptions = { ...defaults, output: directory ?? this.storage.directory, ...options };
        if (settings.filename !== undefined) safeName(settings.filename);
        if (settings.preview !== undefined && typeof settings.preview !== 'boolean' && settings.preview !== 'temporary') {
            throw new ValidationError('INVALID_PREVIEW', 'download', 'Expected true, false or temporary.');
        }
        const signal = this.signal(settings.signal);
        signal.throwIfAborted();
        const key = createHash('sha256').update(JSON.stringify([
            typeof input === 'string' ? input : [input.from, input.id, input.url, input.title, input.artists,
                input.album, input.albumArtist, input.trackNumber, input.trackTotal, input.releaseDate, input.thumbnail],
            resolve(settings.output), settings.filename, settings.format, settings.bitrate, settings.metadata,
            settings.preview, settings.requireCover, settings.fallback, settings.onConflict, settings.maxBytes,
            settings.verifyEncoded, settings.preserveMP3,
            Buffer.isBuffer(settings.cover) ? createHash('sha256').update(settings.cover).digest('hex') : settings.cover
        ])).digest('hex');
        const shared = !options.signal && !settings.onTransfer && !settings.onPreview && !settings.onProgress &&
            settings.onConflict !== 'unique' && this.config.storage.strategy === 'permanent';
        const blocked = new Map<string, MelodicordError>();
        try {
            return await this.queue.add(abort => tools.run(this.config.tools, async () => {
                const track = typeof input === 'string' ? await this.details(input, { signal: abort }) : input;
                this.logger.log('info', 'Download started');
                this.emit('download:start', track);
                const reuse = settings.reuse && this.config.storage.strategy === 'permanent' && settings.preview !== 'temporary';
                if (reuse) {
                    const cached = this.cache.get<Omit<SavedFile, 'release'> & { mtime: number }>(key, 'audio');
                    if (cached) {
                        const info = await stat(cached.path).catch(() => undefined);
                        const clip = settings.preview ? this.cache.get<AudioPreview>(key, 'preview') : undefined;
                        if (info?.size === cached.size && info.mtimeMs === cached.mtime &&
                            (!settings.preview || (clip && (await stat(clip.path).catch(() => undefined))?.isFile()))) {
                            const result = { ...cached, release: async () => {} };
                            if (clip) {
                                this.emit('previewReady', track, clip);
                                await settings.onPreview?.(clip);
                            }
                            this.emit('download:complete', track, result);
                            return result;
                        }
                    }
                }
                const saved = await this.save(track, { ...settings, signal: abort, onTransfer: bytes => {
                    this.emit('download:progress', track, bytes);
                    settings.onTransfer?.(bytes);
                } }, blocked);
                const paths = saved.preview ? [saved.preview.path, saved.path] : [saved.path];
                const release = await this.storage.manage(paths, settings.output);
                if (reuse) {
                    this.cache.set(key, { ...saved, mtime: (await stat(saved.path)).mtimeMs }, 'audio');
                    if (saved.preview) this.cache.set(key, saved.preview, 'preview');
                }
                const result = { ...saved, release };
                this.historyEntries.push({ path: result.path, source: result.audio?.source, timestamp: Date.now() });
                if (this.historyEntries.length > 100) this.historyEntries.shift();
                this.emit('download:complete', track, result);
                this.logger.log('info', 'Download completed');
                return result;
            }), { signal, retries: settings.retries, priority: settings.priority, key: shared ? key : undefined }).result;
        } catch (error) {
            const reason = error instanceof AudioUnavailableError || error instanceof DownloadError || signal.aborted
                ? error : failure('download', error);
            this.emit('download:error', reason);
            this.logger.log('error', reason instanceof MelodicordError ? reason.code : 'DOWNLOAD_FAILED');
            throw reason;
        }
    }

    private async save(track: Track, options: DownloadOptions, blocked: Map<string, MelodicordError>) {
        const { timeout = 120000, bitrate = 192, format = 'mp3' } = options;
        if (!formats.includes(format)) throw new ValidationError('INVALID_FORMAT', 'download', 'Unsupported audio format.');
        if (!options.output) throw new Error('An output directory is required.');
        if (options.onConflict !== undefined && !['error', 'unique', 'overwrite'].includes(options.onConflict)) {
            throw new RangeError('Invalid file conflict policy.');
        }
        if (options.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1)) {
            throw new RangeError('Invalid size limit.');
        }
        if (!Number.isSafeInteger(bitrate) || bitrate < 8 || bitrate > 512 || (format === 'mp3'
            && ![32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320].includes(bitrate))) {
            throw new RangeError('Unsupported audio bitrate.');
        }
        for (const ms of [timeout, options.transferTimeout ?? 60000]) {
            if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2147483647) throw new RangeError('Invalid timeout.');
        }
        // Refuse at once when even the leanest stream (64 kbit/s) or the requested MP3 cannot fit.
        const seconds = (track.milliseconds ?? 0) / 1000, limit = options.maxBytes ?? 100 * 1024 * 1024;
        if (seconds * (format === 'mp3' ? bitrate * 125 * 0.95 : 8000) > limit) {
            throw new MelodicordError('SIZE_LIMIT', 'download', 'The recording is too long for the size limit.',
                { retryable: false, hint: 'Raise maxBytes for long mixes.' });
        }
        const deadline = AbortSignal.timeout(timeout);
        const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
        const { file, source, info, attempts, preview } = await this.discovery.obtain(track, options, signal, blocked);
        try {
            track.audio = source;
            const selected = new Track(track);
            this.emit('audioReady', track, file.filename);
            reportProgress(options, 'downloaded');
            const result = await this.downloader.exportAudio(file, selected, this.metadata, options, signal, info);
            return { ...result, attempts, preview };
        } catch (error) {
            // A failed or cancelled export must not leave the published preview behind.
            if (preview && options.preview === true) await rm(preview.path, { force: true }).catch(() => {});
            throw error;
        } finally {
            await file.release();
        }
    }
}
