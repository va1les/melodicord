export { Melodicord, type MelodicordOptions } from './Melodicord';
export { Downloader, type AudioFile } from './Downloader';
export { Track, type TrackOptions, type TrackAuthor, type PlaylistInfo } from './Track';
export { Spotify, Spotify as MelodicordSpotifyClient, SpotifyError, type SpotifyClientOptions } from './providers/Spotify';
export { Local } from './providers/Local';
export type { AudioProvider, AudioSource, AudioStream, MetadataProvider, SearchOptions } from './providers/types';

// Keep the original CommonJS import without pulling Discord into the core declarations.
Object.defineProperty(exports, 'Player', { get: () => require('./discord').Player });
Object.defineProperty(exports, 'Queue', { get: () => require('./discord').Queue });
