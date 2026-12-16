export { Melodicord, type MelodicordOptions, type SearchResults } from './Melodicord';
export type { DownloadOffer, DownloadableResult, DownloadableResults } from './DownloadDiscovery';
export { DownloadError } from './DownloadDiscovery';
export { Downloader, type AudioFile, type DownloadOptions, type DownloadAttempt } from './Downloader';
export { validateAudio, probeAudio, type AudioFormatName } from './audio/FFmpeg';
export { Metadata, type MetadataOptions } from './Metadata';
export { Matcher } from './Matcher';
export { MusicBrainz, type MusicBrainzOptions } from './providers/MusicBrainz';
export { Jamendo } from './providers/Jamendo';
export { Track, type TrackOptions, type TrackAuthor, type PlaylistInfo } from './Track';
export { Spotify, Spotify as MelodicordSpotifyClient, SpotifyError, type SpotifyClientOptions } from './providers/Spotify';
export { Local } from './providers/Local';
export { SoundCloud, type SoundCloudOptions } from './providers/SoundCloud';
export { YtDlp, type YtDlpOptions, type YtDlpSearchOptions, type SoundCloudMetadata, type AudioFormat } from './providers/YtDlpSearch';
export { InternetArchive } from './providers/InternetArchive';
export { Bandcamp } from './providers/Bandcamp';
export { Audius } from './providers/Audius';
export { DirectAudio, type DirectRecording } from './providers/DirectAudio';
export { Incompetech } from './providers/Incompetech';
export { ITunes, type ITunesOptions, type ITunesPurchaseOffer } from './providers/ITunes';
export { OpenSubsonic, type OpenSubsonicOptions } from './providers/OpenSubsonic';
export { AudioUnavailableError } from './providers/types';
export type { AudioLoader, AudioProvider, AudioPurpose, AudioSource, AudioStream, MetadataProvider, SearchOptions } from './providers/types';

// Keep the original CommonJS import without pulling Discord into the core declarations.
Object.defineProperty(exports, 'Player', { get: () => require('./discord').Player });
