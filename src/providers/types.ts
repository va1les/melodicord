import type { Readable } from 'node:stream';
import { MelodicordError } from '../Runtime';
import type { CatalogArtist, CatalogCollection, Track, TrackOptions } from '../Track';

export type CatalogOptions = Pick<SearchOptions, 'source' | 'limit' | 'signal'>;

export interface SearchOptions {
    limit?: number;
    page?: number;
    offset?: number;
    field?: 'artist' | 'title' | 'album' | 'id' | 'isrc';
    sort?: 'title' | 'artist' | 'duration' | 'relevance';
    original?: boolean;
    filter?: (track: Track) => boolean;
    signal?: AbortSignal;
    providers?: string | string[];
    /** Alias for selecting one provider. providers takes precedence. */
    source?: string;
    mode?: 'first' | 'all';
    deduplicate?: boolean;
}

export interface MetadataProvider {
    readonly name?: string;
    readonly capabilities?: readonly Capability[];
    check?(signal: AbortSignal): Promise<boolean>;
    similar?(track: Track, signal: AbortSignal): Promise<TrackOptions[]>;
    searchCollections?(query: string, type: 'album' | 'playlist', limit: number, signal: AbortSignal): Promise<CatalogCollection[]>;
    searchArtists?(query: string, limit: number, signal: AbortSignal): Promise<CatalogArtist[]>;
    artistTracks?(url: string, limit: number, signal: AbortSignal): Promise<TrackOptions[]>;
    albumFor?(track: Track, signal: AbortSignal): Promise<TrackOptions | undefined>;
    collection?(id: string, type: 'playlist' | 'album', signal: AbortSignal, offset?: number, limit?: number): Promise<TrackOptions[]>;
    search(query: string, options: SearchOptions): Promise<TrackOptions[]>;
}

export type Capability = 'search' | 'metadata' | 'download' | 'preview' | 'playlist' | 'album' | 'artist' | 'lyrics' | 'artwork' | 'similar';
export type Provider = MetadataProvider & Partial<AudioProvider> & { readonly name: string };

interface AudioInfo {
    sha1?: string;
    source: string;
    id: string;
    license?: string;
    url?: string;
}

export interface AudioStream extends AudioInfo {
    streamOnly?: boolean;
    open(signal: AbortSignal): Promise<Readable>;
}

export type AudioSource = AudioStream | (AudioInfo & { filename: string });
export type AudioPurpose = 'playback' | 'cache' | 'export';

export class AudioUnavailableError extends MelodicordError {
    constructor(message: string) { super('AUDIO_UNAVAILABLE', 'resolveAudio', message); }
}

export class ProtectedStreamError extends MelodicordError {
    constructor() {
        super('DRM_PROTECTED', 'resolveAudio', 'No full public SoundCloud stream. The recording is DRM protected.',
            { provider: 'soundcloud', retryable: false });
    }
}

export interface AudioLoader {
    name: string;
    resolve(signal: AbortSignal, report: (message: string) => void): Promise<AudioSource | undefined>;
}

export interface AudioProvider {
    readonly name?: string;
    readonly linkOnly?: boolean;
    loaders?(track: Track, format?: string): AudioLoader[];
    resolve(track: Track, signal?: AbortSignal, purpose?: AudioPurpose): Promise<AudioSource | undefined>;
}
