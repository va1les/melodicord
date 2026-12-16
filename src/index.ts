export { Melodicord, type MelodicordOptions, type SearchResults } from './Melodicord';
export type { DownloadOffer, DownloadableResult, DownloadableResults } from './DownloadDiscovery';
export { DownloadError } from './DownloadDiscovery';
export { Downloader, type AudioFile, type AudioPreview, type DownloadOptions, type DownloadAttempt } from './Downloader';
export { validateAudio, probeAudio, type AudioFormatName } from './audio/FFmpeg';
export { Metadata, type MetadataOptions } from './Metadata';
export { Matcher } from './Matcher';
export { Track, type TrackOptions, type TrackAuthor, type PlaylistInfo } from './Track';
export { Local } from './providers/Local';
export { SoundCloud, type SoundCloudOptions } from './providers/SoundCloud';
export { YtDlp, type YtDlpOptions, type YtDlpSearchOptions, type SoundCloudMetadata, type AudioFormat } from './providers/YtDlpSearch';
export { AudioUnavailableError } from './providers/types';
export type { AudioLoader, AudioProvider, AudioPurpose, AudioSource, AudioStream, MetadataProvider, SearchOptions } from './providers/types';

// Keep the original CommonJS import without pulling Discord into the core declarations.
Object.defineProperty(exports, 'Player', { get: () => require('./discord').Player });
