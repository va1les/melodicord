import { EventEmitter } from 'node:events';
import { Downloader, type AudioFile, type DownloadOptions } from './Downloader';
import { Metadata } from './Metadata';
import { Matcher } from './Matcher';
import { MusicBrainz, type MusicBrainzOptions } from './providers/MusicBrainz';
import { Jamendo } from './providers/Jamendo';
import { Track } from './Track';
import { Local } from './providers/Local';
import { Spotify, type SpotifyClientOptions } from './providers/Spotify';
import type { AudioProvider, MetadataProvider, SearchOptions } from './providers/types';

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

    constructor(options: MelodicordOptions = {}) {
        super();
        this.downloader = new Downloader(options.downloadDir);
        this.metadata = new Metadata(options.coverHosts);
        this.metadataProviders = [...options.metadataProviders ?? []];
        this.audioProviders = [...options.audioProviders ?? []];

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
        const { providers, mode, limit, signal, deduplicate = true } = options;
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

    async candidates(track: Track, provider: string, signal?: AbortSignal) {
        const query = [track.author?.name, track.title].filter(Boolean).join(' - ');
        return Matcher.rank(track, await this.search(query, { providers: provider, limit: 10, signal }));
    }

    async resolveAudio(track: Track, purpose: 'playback' | 'export' = 'playback', signal?: AbortSignal) {
        for (const provider of this.audioProviders) {
            signal?.throwIfAborted();
            const audio = await provider.resolve(track, signal, purpose);
            signal?.throwIfAborted();
            if (audio) return audio;
        }
        throw new Error('No audio provider for "' + track.title + '". Metadata alone cannot be played.');
    }

    private async acquire(track: Track, purpose: 'playback' | 'export', signal: AbortSignal, maxBytes?: number) {
        const audio = await this.resolveAudio(track, purpose, signal);
        const file = await this.downloader.downloadTrack(audio, signal, maxBytes, purpose);
        try {
            signal.throwIfAborted();
            track.audio = { source: audio.source, id: audio.id, license: audio.license, url: audio.url };
            this.emit('audioReady', track, file.filename);
            return file;
        } catch (error) {
            await file.release();
            throw error;
        }
    }

    getAudio(track: Track, signal?: AbortSignal): Promise<AudioFile> {
        const timeout = AbortSignal.timeout(120000);
        return this.acquire(track, 'playback', signal ? AbortSignal.any([signal, timeout]) : timeout);
    }

    async download(track: Track, options: DownloadOptions) {
        const { timeout = 120000, bitrate = 192, format = 'mp3' } = options;
        if (format !== 'mp3') throw new Error('Only MP3 export is supported.');
        if (!options.output) throw new Error('An output directory is required.');
        if (options.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1)) {
            throw new RangeError('Invalid size limit.');
        }
        if (![32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320].includes(bitrate)) {
            throw new RangeError('Unsupported MP3 bitrate.');
        }
        if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647) throw new RangeError('Invalid timeout.');
        const deadline = AbortSignal.timeout(timeout);
        const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
        const file = await this.acquire(track, 'export', signal, options.maxBytes);
        try {
            return await this.downloader.exportMP3(file, track, this.metadata, options, signal);
        } finally {
            await file.release();
        }
    }
}
