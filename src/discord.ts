import type { DiscordGatewayAdapterCreator } from '@discordjs/voice';

// Use the public voice API shared by the CommonJS and ESM declarations of discord.js.
export interface VoiceChannel {
    id: string;
    guild: { id: string; voiceAdapterCreator: DiscordGatewayAdapterCreator };
    members: { some(predicate: (member: { user: { bot: boolean } }) => boolean): boolean };
}

export interface VoiceState {
    id: string;
    guild: { id: string };
    channelId: string | null;
    channel: VoiceChannel | null;
}

type VoiceListener = (before: VoiceState, after: VoiceState) => void;

export interface VoiceClient {
    user: { id: string } | null;
    on(event: 'voiceStateUpdate', listener: VoiceListener): unknown;
    off(event: 'voiceStateUpdate', listener: VoiceListener): unknown;
}

export { Player, type PlayerOptions } from './Player';
export { Queue, type QueueOptions, type PlayOptions } from './Queue';
