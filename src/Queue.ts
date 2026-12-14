import {
    AudioPlayerStatus, createAudioPlayer, createAudioResource, joinVoiceChannel,
    StreamType, VoiceConnectionStatus, type AudioResource, type VoiceConnection
} from '@discordjs/voice';
import type { VoiceChannel } from './discord';
import { decode } from './audio/FFmpeg';
import type { AudioFile } from './Downloader';
import type { Player } from './Player';
import type { Readable } from 'node:stream';
import type { SearchOptions } from './providers/types';
import { Track } from './Track';

export interface QueueOptions {
    data?: unknown;
}

export interface PlayOptions {
    requestedBy?: string;
    search?: Omit<SearchOptions, 'signal'>;
    onTrackDownloadStart?: (track: Track) => void | Promise<void>;
}

export class Queue {
    readonly player = createAudioPlayer();
    readonly data: unknown;
    connection: VoiceConnection | null = null;
    voiceChannel: VoiceChannel | null = null;
    currentResource: AudioResource | null = null;
    private items: Track[] = [];
    private source?: AudioFile | Readable;
    private preparing?: AbortController;
    private callbacks = new WeakMap<Track, NonNullable<PlayOptions['onTrackDownloadStart']>>();
    private decoder?: ReturnType<typeof decode>;
    private controller = new AbortController();
    private additions = Promise.resolve();
    private pending = 0;
    private ending = false;
    private destroyed = false;
    private started = false;
    private pauseRequested = false;
    private repeat = 0;
    private gain = 1;

    constructor(readonly guildId: string, readonly playerInstance: Player, options: QueueOptions = {}) {
        this.data = options.data;
        this.player.on(AudioPlayerStatus.Playing, (_, state) => {
            if (state.resource !== this.currentResource) return;
            if (this.pauseRequested) this.player.pause();
            const track = this.current();
            if (track && !this.started) {
                this.started = true;
                this.playerInstance.emit('songStarted', this, track);
            }
        });

        this.player.on(AudioPlayerStatus.Idle, previous => {
            // Stopping a resource during skip or seek also emits Idle.
            if ('resource' in previous && previous.resource === this.currentResource) {
                this.advance('end');
            }
        });
        this.player.on('error', error => this.fail(error.resource, error));
    }

    get tracks(): readonly Track[] {
        return this.items;
    }

    get isPlaying() {
        return this.player.state.status === AudioPlayerStatus.Playing;
    }

    get paused() {
        return this.pauseRequested;
    }

    get repeatMode() {
        return this.repeat;
    }

    get volume() {
        return this.gain;
    }

    current() {
        return this.items[0];
    }

    size() {
        return this.items.length;
    }

    isEmpty() {
        return this.items.length === 0;
    }

    async join(channel: VoiceChannel) {
        if (this.destroyed || channel.guild.id !== this.guildId) throw new Error('Invalid queue or guild.');
        if (this.connection) return;

        this.connection = joinVoiceChannel({
            channelId: channel.id,
            guildId: this.guildId,
            adapterCreator: channel.guild.voiceAdapterCreator,
            daveEncryption: true
        });
        this.voiceChannel = channel;
        this.connection.on('error', this.onConnectionError);
        this.connection.once(VoiceConnectionStatus.Destroyed, this.onDisconnect);
        this.connection.subscribe(this.player);
    }

    private onConnectionError = (error: Error) => {
        this.playerInstance.emit('playbackError', this, error);
    };

    private onDisconnect = () => {
        this.stop();
        this.playerInstance.emit('clientDisconnect', this);
    };

    play(query: string | Track, options: PlayOptions = {}) {
        const { signal } = this.controller;
        this.pending++;
        const result = this.additions.then(() => this.enqueue(query, options, signal)).finally(() => {
            this.pending--;
            if (this.ending) this.finish();
        });
        this.additions = result.then(() => {}, () => {});
        return result.then(async added => {
            if (added.addedTracks[0] === this.current()) await this.playNext(added.addedTracks.length === 1);
            return added;
        });
    }

    private async enqueue(query: string | Track, options: PlayOptions, signal: AbortSignal) {
        signal.throwIfAborted();
        if (!this.connection) throw new Error('Join a voice channel before playing.');
        const results = typeof query === 'string'
            ? await this.playerInstance.search(query, { ...options.search, signal }) : [new Track(query)];
        signal.throwIfAborted();
        const first = results[0];
        if (!first) throw new Error('No tracks found.');
        const tracks = first.playlist ? results : [first];

        this.ending = false;
        for (const track of tracks) {
            track.requestedBy = options.requestedBy ?? track.requestedBy;
            if (options.onTrackDownloadStart) this.callbacks.set(track, options.onTrackDownloadStart);
            this.items.push(track);
        }

        const source = first.playlist?.name ?? first.type;
        if (tracks.length === 1) this.playerInstance.emit('songAdd', this, first);
        else this.playerInstance.emit('playlistAdd', this, { type: 'playlist', ...first.playlist, tracks });
        return { source, addedTracks: tracks, added_tracks: tracks };
    }

    private async playNext(rejectOnError = false, seek?: number) {
        if (this.destroyed || this.currentResource || this.preparing) return;
        const track = this.current();
        if (!track) return this.finish();
        const operation = new AbortController();
        this.preparing = operation;
        if (seek === undefined) this.started = false;
        try {
            if (!this.source) {
                await this.callbacks.get(track)?.(track);
                operation.signal.throwIfAborted();
                const source = await this.playerInstance.core.getPlayback(track, operation.signal);
                if (operation.signal.aborted) {
                    if ('filename' in source) await source.release();
                    else source.destroy();
                    return;
                }
                this.source = source;
                if ('filename' in source) track.filename = source.filename;
            }
            this.preparing = undefined;
            this.start(track, seek ?? 0);
        } catch (error) {
            if (operation.signal.aborted) return;
            this.preparing = undefined;
            this.playerInstance.emit('playbackError', this, error);
            if (!this.destroyed && track === this.current()) await this.advance('error');
            if (rejectOnError) throw error;
        }
    }

    private start(track: Track, seconds: number) {
        const source = this.source!;
        const decoder = decode('filename' in source ? source.filename : source, seconds);
        this.decoder = decoder;
        decoder.stream.on('error', error => {
            if (this.decoder === decoder && this.currentResource) this.fail(this.currentResource, error);
        });

        try {
            const resource = createAudioResource(decoder.stream, { inputType: StreamType.Raw, inlineVolume: true });
            resource.volume?.setVolume(this.gain);
            this.currentResource = resource;
            track.setPosition(seconds * 1000, () => resource.playbackDuration);
            this.player.play(resource);
        } catch (error) {
            this.stop();
            throw error;
        }
    }

    private fail(resource: AudioResource, error: unknown) {
        if (resource !== this.currentResource) return;
        this.advance('error');
        this.playerInstance.emit('playbackError', this, error);
    }

    private stopResource() {
        const track = this.current();
        if (track) track.setPosition(track.positionMs);
        const decoder = this.decoder;
        this.decoder = undefined;
        this.currentResource = null;
        this.player.stop(true);
        decoder?.stream.destroy();
        if (this.source && !('filename' in this.source)) {
            this.source.destroy();
            this.source = undefined;
        }
        return decoder?.closed;
    }

    private async release(closed?: Promise<void>) {
        const source = this.source;
        this.source = undefined;
        try {
            await closed;
            if (source && 'filename' in source) await source.release();
        } catch (error) {
            this.playerInstance.emit('playbackError', this, error);
        }
    }

    private advance(reason: 'end' | 'skip' | 'error') {
        const track = this.current();
        if (!track || this.destroyed) return;
        this.preparing?.abort();
        this.preparing = undefined;
        const closed = this.stopResource();
        this.pauseRequested = false;
        let cleanup: Promise<void> | undefined;
        if (reason !== 'end' || this.repeat !== 1) {
            this.items.shift();
            if (reason !== 'error' && this.repeat === 2) this.items.push(track);
            track.filename = undefined;
            cleanup = this.release(closed);
        }

        if (this.started) this.playerInstance.emit('songEnded', this, track);
        void this.playNext();
        return cleanup;
    }

    private finish() {
        if (this.destroyed || !this.isEmpty()) return;
        this.ending = this.pending > 0;
        if (this.ending) return;

        this.playerInstance.emit('queueEnd', this);
        if (this.playerInstance.leaveOnEnd && !this.pending) this.stop();
    }

    async skip() {
        await this.advance('skip');
    }

    private validateIndex(index: number) {
        if (!Number.isInteger(index) || index < 1 || index >= this.size()) {
            throw new RangeError('Invalid upcoming track index.');
        }
    }

    remove(index: number) {
        this.validateIndex(index);
        return this.items.splice(index, 1)[0]!;
    }

    async skipTo(index: number) {
        this.validateIndex(index);
        this.items.splice(1, index - 1);
        await this.skip();
    }

    shuffle() {
        for (let i = this.items.length - 1; i > 1; i--) {
            const j = 1 + Math.floor(Math.random() * i);
            [this.items[i], this.items[j]] = [this.items[j]!, this.items[i]!];
        }
    }

    setPause(pause: boolean) {
        if (!this.currentResource) return false;
        this.pauseRequested = pause;
        if (pause) this.player.pause();
        else this.player.unpause();
        return this.paused;
    }

    setPaused(pause: boolean) {
        return this.setPause(pause);
    }

    setRepeatMode(mode: number) {
        if (![0, 1, 2].includes(mode)) throw new RangeError('Invalid repeat mode.');
        this.repeat = mode;
        return mode;
    }

    setVolume(volume: number) {
        if (!Number.isFinite(volume) || volume < 0 || volume > 2) throw new RangeError('Invalid volume.');
        this.gain = volume;
        this.currentResource?.volume?.setVolume(volume);
    }

    async seek(seconds: number) {
        const track = this.current();
        if (!track || !this.currentResource) throw new Error('No track is playing.');
        if (!Number.isFinite(seconds) || seconds < 0 || track.milliseconds === undefined || seconds * 1000 >= track.milliseconds) {
            throw new RangeError('Seek requires a position within a known track duration.');
        }

        const closed = this.stopResource();
        await this.playNext(true, seconds);
        await closed;
    }

    async clear() {
        this.controller.abort();
        this.preparing?.abort();
        this.preparing = undefined;
        if (!this.destroyed) this.controller = new AbortController();
        this.ending = false;
        this.pauseRequested = false;
        const closed = this.stopResource();
        this.items.length = 0;
        await this.release(closed);
    }

    async stop() {
        if (this.destroyed) return;
        this.destroyed = true;
        const cleanup = this.clear();
        this.player.removeAllListeners();
        const connection = this.connection;
        this.voiceChannel = null;
        this.connection = null;
        if (connection) {
            connection.off('error', this.onConnectionError);
            connection.off(VoiceConnectionStatus.Destroyed, this.onDisconnect);
            if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
        }

        this.playerInstance.emit('queueDestroyed', this);
        await cleanup;
    }

    leave() {
        return this.stop();
    }
}
