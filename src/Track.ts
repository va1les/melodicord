export interface TrackAuthor {
    name: string;
    url?: string;
}

export interface PlaylistInfo {
    type: 'album' | 'playlist' | 'artist';
    name?: string;
    author?: TrackAuthor;
    url?: string;
    thumbnail?: string;
}

export interface TrackOptions {
    id?: string;
    ids?: Record<string, string>;
    mbid?: string;
    releaseMbid?: string;
    trackNumber?: number;
    discNumber?: number;
    albumArtist?: string;
    genres?: string[];
    version?: string;
    license?: string;
    playbackAvailable?: boolean;
    downloadAllowed?: boolean;
    downloadFormat?: string;
    downloadAccess?: 'publisher-file' | 'platform-button' | 'public-stream' | 'unavailable';
    title: string;
    artists?: TrackAuthor[];
    album?: string;
    milliseconds?: number;
    releaseDate?: string;
    thumbnail?: string;
    isrc?: string;
    from: string;
    url?: string;
    playlist?: PlaylistInfo;
    audio?: { source: string; id: string; license?: string; url?: string };
    requestedBy?: string;
}

function formatTime(milliseconds: number) {
    const seconds = Math.floor(milliseconds / 1000);
    const hours = Math.floor(seconds / 3600);
    const pad = (value: number) => String(value).padStart(2, '0');

    return (hours ? hours + ':' : '') + pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60);
}

export class Track implements TrackOptions {
    readonly id?: string;
    readonly ids: Record<string, string>;
    readonly mbid?: string;
    readonly releaseMbid?: string;
    readonly trackNumber?: number;
    readonly discNumber?: number;
    readonly albumArtist?: string;
    readonly genres?: string[];
    readonly version?: string;
    readonly license?: string;
    readonly playbackAvailable?: boolean;
    readonly downloadAllowed?: boolean;
    readonly downloadFormat?: string;
    readonly downloadAccess?: TrackOptions['downloadAccess'];
    readonly title: string;
    readonly artists: TrackAuthor[];
    readonly album?: string;
    readonly milliseconds?: number;
    readonly releaseDate?: string;
    readonly thumbnail?: string;
    readonly isrc?: string;
    readonly from: string;
    readonly url?: string;
    readonly playlist?: PlaylistInfo;
    audio?: TrackOptions['audio'];
    requestedBy?: string;
    filename?: string;
    private position = () => 0;

    constructor(options: TrackOptions) {
        this.id = options.id;
        this.ids = { ...options.ids };
        if (options.id) this.ids[options.from] = options.id;
        this.mbid = options.mbid;
        this.releaseMbid = options.releaseMbid;
        this.trackNumber = options.trackNumber;
        this.discNumber = options.discNumber;
        this.albumArtist = options.albumArtist;
        this.genres = options.genres;
        this.version = options.version;
        this.license = options.license;
        this.playbackAvailable = options.playbackAvailable;
        this.downloadAllowed = options.downloadAllowed;
        this.downloadFormat = options.downloadFormat;
        this.downloadAccess = options.downloadAccess;
        this.title = options.title;
        this.artists = options.artists ?? [];
        this.album = options.album;
        this.milliseconds = options.milliseconds;
        this.releaseDate = options.releaseDate;
        this.thumbnail = options.thumbnail;
        this.isrc = options.isrc;
        this.from = options.from;
        this.url = options.url;
        this.playlist = options.playlist;
        this.audio = options.audio;
        this.requestedBy = options.requestedBy;
    }

    get name() {
        return this.title;
    }

    get author() {
        return this.artists[0];
    }

    get type() {
        return this.playlist?.type ?? 'track';
    }

    get duration() {
        return this.milliseconds === undefined ? undefined : formatTime(this.milliseconds);
    }

    get positionMs() {
        return Math.min(this.milliseconds ?? Infinity, this.position());
    }

    /** Bind playback progress to a caller-supplied clock in milliseconds. */
    setPosition(offset: number, elapsed = () => 0) {
        this.position = () => offset + elapsed();
    }

    /** Format the current playback position. */
    getCurrentDuration() {
        return formatTime(this.positionMs);
    }
}
