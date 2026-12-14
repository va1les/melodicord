import { EventEmitter } from 'node:events';
import { Downloader, type AudioFile } from './Downloader';
import { Track } from './Track';
import { Local } from './providers/Local';
import { Spotify, type SpotifyClientOptions } from './providers/Spotify';
import type { AudioProvider, MetadataProvider, SearchOptions } from './providers/types';

export interface MelodicordOptions {
    spotifyClient?: SpotifyClientOptions;
    localDir?: string;
    downloadDir?: string;
    metadataProviders?: MetadataProvider[];
    audioProviders?: AudioProvider[];
}

export class Melodicord extends EventEmitter<{
    search: [query: string, tracks: Track[]];
    audioReady: [track: Track, filename: string];
}> {
    readonly downloader: Downloader;
    readonly spotifyClient?: Spotify;
    readonly metadataProviders: MetadataProvider[];
    readonly audioProviders: AudioProvider[];

    constructor(options: MelodicordOptions = {}) {
        super();
        this.downloader = new Downloader(options.downloadDir);
        this.metadataProviders = [...options.metadataProviders ?? []];
        this.audioProviders = [...options.audioProviders ?? []];

        if (options.localDir) {
            const local = new Local(options.localDir);
            this.metadataProviders.push(local);
            this.audioProviders.push(local);
        }

        if (options.spotifyClient) {
            this.spotifyClient = new Spotify(options.spotifyClient);
            this.metadataProviders.push(this.spotifyClient);
        }
    }

    async search(query: string, options: SearchOptions = {}) {
        const tracks: Track[] = [];
        for (const provider of this.metadataProviders) {
            options.signal?.throwIfAborted();
            const results = await provider.search(query, options);
            for (const result of results) tracks.push(new Track(result));
            if (tracks.length) break;
        }
        options.signal?.throwIfAborted();
        this.emit('search', query, tracks);
        return tracks;
    }

    async getAudio(track: Track, signal?: AbortSignal): Promise<AudioFile> {
        for (const provider of this.audioProviders) {
            signal?.throwIfAborted();
            const audio = await provider.resolve(track, signal);
            if (!audio) continue;

            const file = await this.downloader.downloadTrack(audio, signal);
            try {
                signal?.throwIfAborted();
                track.audio = { source: audio.source, id: audio.id };
                this.emit('audioReady', track, file.filename);
                return file;
            } catch (error) {
                await file.release();
                throw error;
            }
        }
        throw new Error('No audio provider for "' + track.title + '". Metadata alone cannot be played.');
    }
}
