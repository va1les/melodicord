import type { Readable } from 'node:stream';
import type { Track, TrackOptions } from '../Track';

export interface SearchOptions {
    limit?: number;
    market?: string;
    signal?: AbortSignal;
}

export interface MetadataProvider {
    search(query: string, options: SearchOptions): Promise<TrackOptions[]>;
}

export interface AudioStream {
    source: string;
    id: string;
    open(signal: AbortSignal): Promise<Readable>;
}

export type AudioSource = AudioStream | { source: string; id: string; filename: string };

export interface AudioProvider {
    resolve(track: Track, signal?: AbortSignal): Promise<AudioSource | undefined>;
}
