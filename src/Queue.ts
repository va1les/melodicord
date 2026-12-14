import {
    AudioPlayerStatus, createAudioPlayer, createAudioResource, joinVoiceChannel,
    StreamType, VoiceConnectionStatus, type AudioResource, type VoiceConnection
} from '@discordjs/voice';
import type { VoiceChannel } from './discord';
import { decode } from './audio/FFmpeg';
import type { AudioFile } from './Downloader';
import type { Player } from './Player';
import { Track } from './Track';

export interface QueueOptions {
    data?: unknown;
}

export interface PlayOptions {
    requestedBy?: string;
    onTrackDownloadStart?: (track: Track) => void | Promise<void>;
}

export class Queue {
    readonly player = createAudioPlayer();
    readonly data: unknown;
    connection: VoiceConnection | null = null;
    voiceChannel: VoiceChannel | null = null;
    currentResource: AudioResource | null = null;
    private items: Track[] = [];
    private files = new Map<Track, AudioFile>();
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
        return result;
    }

    private async enqueue(query: string | Track, options: PlayOptions, signal: AbortSignal) {
        signal.throwIfAborted();
        if (!this.connection) throw new Error('Join a voice channel before playing.');
        const tracks = typeof query === 'string'
            ? await this.playerInstance.search(query, { signal }) : [new Track(query)];
        if (!tracks.length) throw new Error('No tracks found.');

        const files = new Map<Track, AudioFile>();
        try {
            for (const track of tracks) {
                signal.throwIfAborted();
                track.requestedBy = options.requestedBy ?? track.requestedBy;
                await options.onTrackDownloadStart?.(track);
                const file = await this.playerInstance.core.getAudio(track, signal);
                files.set(track, file);
                track.filename = file.filename;
            }
            signal.throwIfAborted();
        } catch (error) {
            await Promise.all(Array.from(files.values(), file => file.release()));
            throw error;
        }

        this.ending = false;
        for (const [track, file] of files) {
            this.files.set(track, file);
            this.items.push(track);
        }

        const first = tracks[0]!;
        const source = first.playlist?.name ?? first.type;
        if (tracks.length === 1) this.playerInstance.emit('songAdd', this, first);
        else this.playerInstance.emit('playlistAdd', this, { type: 'playlist', ...first.playlist, tracks });
        this.playNext();
        return { source, addedTracks: tracks, added_tracks: tracks };
    }

    private playNext() {
        if (this.destroyed || this.currentResource) return;
        const track = this.current();
        if (!track) return this.finish();
        this.started = false;
        this.start(track, 0);
    }

    private start(track: Track, seconds: number) {
        const decoder = decode(this.files.get(track)!.filename, seconds);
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
        return decoder?.closed;
    }

    private async release(track: Track, closed?: Promise<void>) {
        const file = this.files.get(track);
        this.files.delete(track);
        try {
            await closed;
            await file?.release();
        } catch (error) {
            this.playerInstance.emit('playbackError', this, error);
        }
    }

    private advance(reason: 'end' | 'skip' | 'error') {
        const track = this.current();
        if (!track || this.destroyed) return;
        const closed = this.stopResource();
        this.pauseRequested = false;
        let cleanup: Promise<void> | undefined;
        if (reason !== 'end' || this.repeat !== 1) {
            this.items.shift();
            if (reason !== 'error' && this.repeat === 2) this.items.push(track);
            else cleanup = this.release(track, closed);
        }

        this.playerInstance.emit('songEnded', this, track);
        this.playNext();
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
        const track = this.items.splice(index, 1)[0]!;
        void this.release(track);
        return track;
    }

    async skipTo(index: number) {
        this.validateIndex(index);
        const skipped = this.items.splice(1, index - 1);
        await Promise.all([this.skip(), ...skipped.map(track => this.release(track))]);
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
        this.start(track, seconds);
        await closed;
    }

    async clear() {
        this.controller.abort();
        if (!this.destroyed) this.controller = new AbortController();
        this.ending = false;
        this.pauseRequested = false;
        const closed = this.stopResource();
        const removed = this.items.splice(0);
        await Promise.all(removed.map((track, index) => this.release(track, index === 0 ? closed : undefined)));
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
