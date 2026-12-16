import type { Readable } from 'node:stream';
import type { Track, TrackOptions } from '../Track';

export interface SearchOptions {
    limit?: number;
    market?: string;
    signal?: AbortSignal;
    providers?: string | string[];
    /** Alias for selecting one provider. providers takes precedence. */
    source?: string;
    mode?: 'first' | 'all';
    deduplicate?: boolean;
}

export interface MetadataProvider {
    readonly name?: string;
    search(query: string, options: SearchOptions): Promise<TrackOptions[]>;
}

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

export class AudioUnavailableError extends Error {
    name = 'AudioUnavailableError';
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
