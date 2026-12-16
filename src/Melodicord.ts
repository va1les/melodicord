import { EventEmitter } from 'node:events';
import type { Readable } from 'node:stream';
import { Downloader, reportProgress, type AudioFile, type DownloadOptions } from './Downloader';
import { DownloadDiscovery, type DownloadOffer } from './DownloadDiscovery';
import { Metadata } from './Metadata';
import { Matcher } from './Matcher';
import { formats } from './audio/FFmpeg';
import { MusicBrainz, type MusicBrainzOptions } from './providers/MusicBrainz';
import { Jamendo } from './providers/Jamendo';
import { Track } from './Track';
import { Local } from './providers/Local';
import { Spotify, type SpotifyClientOptions } from './providers/Spotify';
import { AudioUnavailableError, type AudioProvider, type AudioPurpose, type AudioSource,
    type MetadataProvider, type SearchOptions } from './providers/types';

export type SearchResults = Track[] & { readonly errors: { provider: string; error: unknown }[] };

export interface MelodicordOptions {
    spotifyClient?: SpotifyClientOptions;
    musicBrainz?: MusicBrainzOptions;
    jamendo?: { clientId: string };
    coverHosts?: string[];
    localDir?: string;
    downloadDir?: string;
    metadataProviders?: MetadataProvider[];
    audioProviders?: AudioProvider[];
}

export class Melodicord extends EventEmitter<{
    search: [query: string, tracks: Track[]];
    audioReady: [track: Track, filename: string];
    providerError: [provider: string, error: unknown];
}> {
    readonly downloader: Downloader;
    readonly metadata: Metadata;
    readonly musicBrainz?: MusicBrainz;
    readonly jamendo?: Jamendo;
    readonly spotifyClient?: Spotify;
    readonly metadataProviders: MetadataProvider[];
    readonly audioProviders: AudioProvider[];
    private readonly discovery: DownloadDiscovery;

    constructor(options: MelodicordOptions = {}) {
        super();
        this.downloader = new Downloader(options.downloadDir);
        this.metadata = new Metadata(options.coverHosts);
        this.metadataProviders = [...options.metadataProviders ?? []];
        this.audioProviders = [...options.audioProviders ?? []];
        this.discovery = new DownloadDiscovery(this, options, opts => new Melodicord(opts));

        if (options.localDir) {
            const local = new Local(options.localDir, this.metadata);
            this.metadataProviders.push(local);
            this.audioProviders.push(local);
        }

        if (options.spotifyClient) {
            this.spotifyClient = new Spotify(options.spotifyClient);
            this.metadataProviders.push(this.spotifyClient);
        }
        if (options.musicBrainz) {
            this.musicBrainz = new MusicBrainz(options.musicBrainz);
            this.metadataProviders.push(this.musicBrainz);
        }
        if (options.jamendo) {
            this.jamendo = new Jamendo(options.jamendo);
            this.metadataProviders.push(this.jamendo);
            this.audioProviders.push(this.jamendo);
        }
    }

    async search(query: string, options: SearchOptions = {}): Promise<SearchResults> {
        if (!options.providers && !options.source && /^(?:(?:sc|soundcloud):|https:\/\/(?:www\.|m\.)?soundcloud\.com\/)/i.test(query)) {
            options = { ...options, providers: 'soundcloud' };
        }
        const { providers = options.source, mode, limit, signal, deduplicate = true } = options;
        if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new RangeError('Invalid limit.');
        const all = mode ? mode === 'all' : Array.isArray(providers);
        const names = typeof providers === 'string' ? [providers] : providers;
        const selected = names ? [...new Set(names)].map(name => {
            const provider = this.metadataProviders.find(item => item.name === name);
            if (!provider) throw new Error('Unknown metadata provider: ' + name);
            return provider;
        }) : this.metadataProviders;

        const batches: Track[][] = [];
        let tracks: Track[] = [];
        const errors: SearchResults['errors'] = [];
        for (const provider of selected) {
            signal?.throwIfAborted();
            try {
                const results = await provider.search(query, options);
                const first = results[0];
                if (!first) continue;
                if (first.playlist) {
                    tracks = results.filter(item => item.playlist).map(item => new Track(item));
                    break;
                }
                batches.push(results.slice(0, limit).filter(item => !item.playlist).map(item => new Track(item)));
                if (!all) break;
            } catch (error) {
                signal?.throwIfAborted();
                if (!all) throw error;
                const name = provider.name ?? provider.constructor.name;
                errors.push({ provider: name, error });
                this.emit('providerError', name, error);
            }
        }
        signal?.throwIfAborted();
        if (!tracks.length) {
            const seen = new Set<string>();
            const longest = Math.max(0, ...batches.map(batch => batch.length));
            for (let index = 0; index < longest && tracks.length < (limit ?? Infinity); index++) {
                for (const batch of batches) {
                    const item = batch[index];
                    if (!item) continue;
                    const key = item.isrc?.toUpperCase() || (item.id && item.from + ':' + item.id);
                    if (deduplicate && key && seen.has(key)) continue;
                    if (key) seen.add(key);
                    tracks.push(item);
                    if (tracks.length === limit) break;
                }
            }
        }
        if (!tracks.length && errors.length) {
            if (errors.length === 1) throw errors[0]!.error;
            throw new AggregateError(errors.map(item => item.error), 'Search failed: ' + errors.map(item => item.provider).join(', '));
        }
        const results = Object.defineProperty(tracks, 'errors', { value: errors }) as SearchResults;
        this.emit('search', query, results);
        return results;
    }

    searchDownloadable(query: string, options?: SearchOptions) {
        return this.discovery.searchDownloadable(query, options);
    }

    downloadOffer(offer: DownloadOffer, options: DownloadOptions) {
        return this.discovery.downloadOffer(offer, options);
    }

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

    resolveAudio(track: Track, purpose: AudioPurpose = 'playback', signal?: AbortSignal) {
        return this.withAudio(track, purpose, signal, async audio => audio);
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
                return stream;
            }
            const file = await this.downloader.downloadTrack(audio, signal, undefined, purpose);
            try {
                signal.throwIfAborted();
                track.audio = info;
                this.emit('audioReady', track, file.filename);
                return file;
            } catch (error) {
                await file.release();
                throw error;
            }
        });
    }

    async getPlayback(track: Track, signal: AbortSignal) {
        // Bound startup, not the duration of a live response.
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(new Error('Audio startup timed out.')), 120000);
        try {
            return await this.acquire(track, 'playback', AbortSignal.any([signal, timeout.signal]));
        } finally {
            clearTimeout(timer);
        }
    }

    getAudio(track: Track, signal?: AbortSignal): Promise<AudioFile> {
        const timeout = AbortSignal.timeout(120000);
        return this.acquire(track, 'cache', signal ? AbortSignal.any([signal, timeout]) : timeout);
    }

    async download(track: Track, options: DownloadOptions) {
        const { timeout = 120000, bitrate = 192, format = 'mp3' } = options;
        if (!formats.includes(format)) throw new Error('Unsupported audio format.');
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
        const deadline = AbortSignal.timeout(timeout);
        const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
        const { file, source, info, attempts } = await this.discovery.obtain(track, options, signal);
        try {
            track.audio = source;
            const selected = new Track(track);
            this.emit('audioReady', track, file.filename);
            reportProgress(options, 'downloaded');
            const result = await this.downloader.exportAudio(file, selected, this.metadata, options, signal, info);
            return { ...result, attempts };
        } finally {
            await file.release();
        }
    }
}
