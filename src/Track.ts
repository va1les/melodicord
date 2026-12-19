export interface TrackAuthor {
    name: string;
    id?: string;
    url?: string;
    avatar?: string;
    verified?: boolean;
}

export interface PlaylistInfo {
    type: 'album' | 'playlist' | 'artist';
    id?: string;
    position?: number;
    trackCount?: number;
    name?: string;
    author?: TrackAuthor;
    url?: string;
    thumbnail?: string;
}

export interface CatalogCollection {
    type: 'album' | 'playlist';
    from: string;
    id: string;
    url: string;
    title: string;
    author: TrackAuthor;
    trackCount: number;
    releaseType?: string;
    releaseDate?: string;
    thumbnail?: string;
    description?: string;
    milliseconds?: number;
    genres?: string[];
    label?: string;
    likes?: number;
}

export interface CatalogArtist extends TrackAuthor {
    type: 'artist';
    from: string;
    id: string;
    url: string;
    description?: string;
    followers?: number;
    trackCount?: number;
    playlistCount?: number;
    city?: string;
    countryCode?: string;
}

export interface TrackOptions {
    uploader?: TrackAuthor;
    description?: string;
    publishedAt?: string;
    tags?: string[];
    explicit?: boolean;
    label?: string;
    composers?: string[];
    copyright?: string;
    bpm?: number;
    trackTotal?: number;
    discTotal?: number;
    stats?: { plays?: number; likes?: number; reposts?: number; comments?: number; downloads?: number };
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
    streamStatus?: 'candidate' | 'unknown' | 'protected' | 'preview' | 'unavailable';
    /** Public loudness profile (wave.sndcdn.com JSON). Use Melodicord.waveform() to read it. */
    waveform?: string;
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
    readonly uploader?: TrackAuthor;
    readonly description?: string;
    readonly publishedAt?: string;
    readonly tags?: string[];
    readonly explicit?: boolean;
    readonly label?: string;
    readonly composers?: string[];
    readonly copyright?: string;
    readonly bpm?: number;
    readonly trackTotal?: number;
    readonly discTotal?: number;
    readonly stats?: TrackOptions['stats'];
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
    readonly streamStatus?: TrackOptions['streamStatus'];
    readonly waveform?: string;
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
        this.uploader = options.uploader;
        this.description = options.description;
        this.publishedAt = options.publishedAt;
        this.tags = options.tags;
        this.explicit = options.explicit;
        this.label = options.label;
        this.composers = options.composers;
        this.copyright = options.copyright;
        this.bpm = options.bpm;
        this.trackTotal = options.trackTotal;
        this.discTotal = options.discTotal;
        this.stats = options.stats;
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
        this.streamStatus = options.streamStatus;
        this.waveform = options.waveform;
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

    /** Public recording data without process state, local paths or audio transport URLs. */
    toJSON() {
        const { local, ...ids } = this.ids;
        return {
            type: 'track' as const, id: this.from === 'local' ? undefined : this.id, ids, from: this.from,
            title: this.title, url: this.url, artists: this.artists, uploader: this.uploader,
            album: this.album, albumArtist: this.albumArtist, playlist: this.playlist,
            trackNumber: this.trackNumber, trackTotal: this.trackTotal, discNumber: this.discNumber,
            discTotal: this.discTotal, milliseconds: this.milliseconds, duration: this.duration,
            releaseDate: this.releaseDate, publishedAt: this.publishedAt, thumbnail: this.thumbnail,
            isrc: this.isrc, mbid: this.mbid, releaseMbid: this.releaseMbid, version: this.version,
            genres: this.genres, tags: this.tags, description: this.description, explicit: this.explicit,
            label: this.label, composers: this.composers, copyright: this.copyright, bpm: this.bpm,
            license: this.license, stats: this.stats, playbackAvailable: this.playbackAvailable, streamStatus: this.streamStatus,
            waveform: this.waveform, downloadAllowed: this.downloadAllowed, downloadAccess: this.downloadAccess,
            downloadFormat: this.downloadFormat, audioSource: this.audio?.source
        };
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
