import { EventEmitter } from 'node:events';
import type { VoiceClient, VoiceState, VoiceChannel } from './discord';
import { Melodicord, type MelodicordOptions } from './Melodicord';
import { Queue, type QueueOptions } from './Queue';
import type { PlaylistInfo, Track } from './Track';
import type { SearchOptions } from './providers/types';

export interface PlayerOptions extends MelodicordOptions {
    leaveOnEnd?: boolean;
    leaveOnEmpty?: boolean;
    timeout?: number;
}

export class Player extends EventEmitter<{
    songStarted: [queue: Queue, track: Track];
    songEnded: [queue: Queue, track: Track];
    songAdd: [queue: Queue, track: Track];
    playlistAdd: [queue: Queue, playlist: PlaylistInfo & { tracks: Track[] }];
    channelEmpty: [queue: Queue];
    clientDisconnect: [queue: Queue];
    queueEnd: [queue: Queue];
    queueDestroyed: [queue: Queue];
    playbackError: [queue: Queue, error: unknown];
}> {
    readonly core: Melodicord;
    readonly queues = new Map<string, Queue>();
    readonly leaveOnEnd: boolean;
    readonly leaveOnEmpty: boolean;
    readonly timeout: number;
    private timers = new Map<Queue, NodeJS.Timeout>();
    private destroyed = false;

    constructor(readonly client: VoiceClient, options: PlayerOptions = {}) {
        super();
        this.core = new Melodicord(options);
        this.leaveOnEnd = options.leaveOnEnd ?? true;
        this.leaveOnEmpty = options.leaveOnEmpty ?? true;
        this.timeout = options.timeout ?? 0;
        if (!Number.isInteger(this.timeout) || this.timeout < 0 || this.timeout > 2147483647) {
            throw new RangeError('Invalid timeout.');
        }
        client.on('voiceStateUpdate', this.onVoiceStateUpdate);
        this.on('queueDestroyed', queue => {
            this.cancelTimer(queue);
            if (this.getQueue(queue.guildId) === queue) this.queues.delete(queue.guildId);
        });
    }

    get spotifyClient() {
        return this.core.spotifyClient;
    }

    search(query: string, options: SearchOptions | string[] = {}, limit?: number, market?: string) {
        return this.core.search(query, Array.isArray(options) ? { limit, market } : options);
    }

    private cancelTimer(queue: Queue) {
        clearTimeout(this.timers.get(queue));
        this.timers.delete(queue);
    }

    private onVoiceStateUpdate = (before: VoiceState, after: VoiceState) => {
        const queue = this.getQueue(after.guild.id);
        const channel = queue?.voiceChannel;
        if (!queue || !channel || (before.channelId !== channel.id && after.channelId !== channel.id)) return;

        if (after.id === this.client.user?.id && after.channelId !== channel.id) {
            this.cancelTimer(queue);
            if (!after.channel) {
                queue.stop();
                this.emit('clientDisconnect', queue);
                return;
            }
            queue.voiceChannel = after.channel;
        }

        const empty = (voice: VoiceChannel) => !voice.members.some(member => !member.user.bot);
        if (!this.leaveOnEmpty || !queue.voiceChannel || !empty(queue.voiceChannel)) {
            this.cancelTimer(queue);
        } else if (!this.timers.has(queue)) {
            const timer = setTimeout(() => {
                this.timers.delete(queue);
                if (queue.voiceChannel && empty(queue.voiceChannel)) {
                    queue.stop();
                    this.emit('channelEmpty', queue);
                }
            }, this.timeout);
            this.timers.set(queue, timer.unref());
        }
    };

    createQueue(guildId: string, options: QueueOptions = {}) {
        if (this.destroyed) throw new Error('Player destroyed.');
        const existing = this.getQueue(guildId);
        if (existing) return existing;

        const queue = new Queue(guildId, this, options);
        this.queues.set(guildId, queue);
        return queue;
    }

    getQueue(guildId: string) {
        return this.queues.get(guildId) ?? null;
    }

    deleteQueue(guildId: string) {
        return this.getQueue(guildId)?.stop();
    }

    async destroy() {
        this.destroyed = true;
        this.client.off('voiceStateUpdate', this.onVoiceStateUpdate);
        const cleanup = Array.from(this.queues.values(), queue => queue.stop());
        this.core.removeAllListeners();
        this.removeAllListeners();
        await Promise.all(cleanup);
    }
}
