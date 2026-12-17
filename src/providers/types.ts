import type { Readable } from 'node:stream';
import { MelodicordError } from '../Runtime';
import type { Track, TrackOptions } from '../Track';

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
    collection?(id: string, type: 'playlist' | 'album', signal: AbortSignal): Promise<TrackOptions[]>;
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
