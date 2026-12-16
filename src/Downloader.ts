import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { link, mkdir, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import type { AudioSource, AudioStream } from './providers/types';
import type { Track } from './Track';
import type { Metadata, MetadataOptions } from './Metadata';
import { encodeMP3, getDuration, probeAudio } from './audio/FFmpeg';

export interface DownloadOptions {
    output: string;
    format?: 'mp3';
    bitrate?: number;
    maxBytes?: number;
    timeout?: number;
    signal?: AbortSignal;
    metadata?: boolean;
    cover?: boolean | string | Buffer;
    requireCover?: boolean;
    /** Reject undecodable or truncated exports and compare with known recording duration. */
    verifyDuration?: boolean;
    /** Keep compressed MP3 audio frames when the input is already a standalone MP3. */
    preserveMP3?: boolean;
    onProgress?: (stage: 'downloaded' | 'processed' | 'saved') => void;
    onConflict?: 'error' | 'unique' | 'overwrite';
}

export function reportProgress(options: DownloadOptions, stage: 'downloaded' | 'processed' | 'saved') {
    try { options.onProgress?.(stage); } catch { /* observers must not interrupt an export */ }
}

function outputName(track: Track) {
    const name = [track.author?.name, track.title].filter(Boolean).join(' - ')
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().replace(/^\.+/, '');
    const safe = Array.from(name).slice(0, 60).join('').replace(/[. ]+$/, '') || randomUUID();
    return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(safe) ? '_' + safe : safe;
}

async function saveExport(temporary: string, original: string, base: string,
    policy: DownloadOptions['onConflict'], signal: AbortSignal) {
    const target = base + '.mp3';
    if (policy === 'overwrite') {
        const existing = await stat(target, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
        });
        if (existing) {
            const source = await stat(original, { bigint: true });
            if (existing.dev === source.dev && existing.ino === source.ino) throw new Error('Cannot overwrite the audio source.');
        }
        signal.throwIfAborted();
        await rename(temporary, target);
        return target;
    }

    for (let count = 1; ; count++) {
        signal.throwIfAborted();
        const path = count === 1 ? target : base + ' (' + count + ').mp3';
        try {
            await link(temporary, path);
            return path;
        } catch (error) {
            if (policy !== 'unique' || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
    }
}

export interface AudioFile {
    filename: string;
    release(): Promise<void>;
}

interface Download {
    controller: AbortController;
    ready: Promise<string>;
    users: number;
}

export class Downloader {
    readonly downloadDir: string;
    private downloads = new Map<string, Download>();

    constructor(directory = join(tmpdir(), 'melodicord')) {
        this.downloadDir = resolve(directory);
    }

    async exportMP3(file: AudioFile, track: Track, metadata: Metadata, options: DownloadOptions, signal: AbortSignal) {
        const { maxBytes = 100 * 1024 * 1024, bitrate = 192 } = options;
        const output = resolve(options.output);
        const temporary = join(output, '.' + randomUUID() + '.mp3');
        const base = join(output, outputName(track));
        const tags: MetadataOptions = options.metadata === false ? {} : {
            title: track.title, artist: track.artists.length ? track.artists.map(artist => artist.name) : undefined,
            album: track.album, albumArtist: track.albumArtist, releaseDate: track.releaseDate,
            trackNumber: track.trackNumber, discNumber: track.discNumber, genre: track.genres, isrc: track.isrc,
            comment: track.audio?.source === 'soundcloud' && track.audio.url && track.audio.license
                ? track.audio.license + ' | ' + track.audio.url : undefined
        };
        let coverError: string | undefined;
        await mkdir(output, { recursive: true });
        try {
            const original = options.preserveMP3 ? await probeAudio(file.filename, signal) : undefined;
            const preservedAudio = original?.codec === 'mp3' && original.format === 'mp3';
            await encodeMP3(file.filename, temporary, bitrate, maxBytes, signal, options.verifyDuration, preservedAudio);
            if (options.verifyDuration) {
                const duration = await getDuration(temporary, signal);
                const expected = track.milliseconds;
                if (!duration || (expected && Math.abs(duration - expected) > Math.max(3000, expected * 0.02))) {
                    throw new Error('Exported audio duration does not match the full recording.');
                }
            }
            reportProgress(options, 'processed');
            if (options.cover || options.requireCover) {
                if (typeof options.cover === 'string' || Buffer.isBuffer(options.cover)) tags.cover = options.cover;
                else if (track.releaseMbid && /^[a-f\d-]{36}$/i.test(track.releaseMbid)) {
                    tags.cover = 'https://coverartarchive.org/release/' + track.releaseMbid + '/front';
                } else if (track.from === 'local' && /\.mp3$/i.test(file.filename)) {
                    tags.cover = (await metadata.read(file.filename)).cover;
                } else if (track.thumbnail?.startsWith('https://') && track.from !== 'spotify') {
                    tags.cover = track.thumbnail;
                }
                if (!tags.cover) {
                    if (options.requireCover) throw new Error('No cover available for this release.');
                    coverError = 'No cover available for this release.';
                }
            }
            try {
                if (options.metadata !== false || tags.cover) await metadata.write(temporary, tags, signal);
            } catch (error) {
                signal.throwIfAborted();
                if (!tags.cover || options.requireCover) throw error;
                coverError = error instanceof Error ? error.message : 'Cover unavailable.';
                delete tags.cover;
                if (options.metadata !== false) await metadata.write(temporary, tags, signal);
            }
            const { size } = await stat(temporary);
            if (!size || size > maxBytes) throw new Error('Invalid MP3 size or size limit exceeded.');
            const path = await saveExport(temporary, file.filename, base, options.onConflict, signal);
            reportProgress(options, 'saved');
            return { path, size, bitrate: preservedAudio ? (original?.bitrate ?? bitrate) : bitrate, preservedAudio, format: 'mp3' as const, audio: track.audio, coverError };
        } finally {
            await rm(temporary, { force: true });
        }
    }

    async downloadTrack(audio: AudioSource, signal?: AbortSignal, maxBytes = 100 * 1024 * 1024, purpose = 'playback'): Promise<AudioFile> {
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('Invalid size limit.');
        signal?.throwIfAborted();
        if ('filename' in audio) {
            const filename = resolve(audio.filename);
            const info = await stat(filename);
            if (!info.isFile()) throw new Error('Expected an audio file.');
            if (purpose === 'export' && info.size > maxBytes) throw new Error('Audio exceeds size limit.');
            return { filename, async release() {} };
        }

        if (audio.streamOnly) throw new Error('Streaming-only audio cannot be saved.');
        const key = JSON.stringify([audio.source, audio.id, purpose, maxBytes]);
        let download = this.downloads.get(key);
        if (!download) {
            const controller = new AbortController();
            download = { controller, ready: this.save(audio, controller.signal, maxBytes), users: 0 };
            this.downloads.set(key, download);
        }

        const entry = download;
        entry.users++;
        let released = false;
        const release = async () => {
            if (released) return;
            released = true;
            if (--entry.users > 0) return;

            this.downloads.delete(key);
            entry.controller.abort();
            const filename = await entry.ready.catch(() => undefined);
            if (filename) await rm(filename, { force: true });
        };

        let onAbort: (() => void) | undefined;
        try {
            const filename = await new Promise<string>((resolve, reject) => {
                onAbort = () => reject(signal?.reason);
                signal?.addEventListener('abort', onAbort, { once: true });
                entry.ready.then(resolve, reject);
            });
            return { filename, release };
        } catch (error) {
            await release();
            throw error;
        } finally {
            if (onAbort) signal?.removeEventListener('abort', onAbort);
        }
    }

    private async save(audio: AudioStream, signal: AbortSignal, maxBytes: number) {
        const filename = join(this.downloadDir, randomUUID());
        const temporary = filename + '.part';
        await mkdir(this.downloadDir, { recursive: true, mode: 0o700 });

        try {
            signal.throwIfAborted();
            const stream = await audio.open(signal);
            let size = 0;
            const limit = new Transform({
                transform(chunk: Buffer, _, done) {
                    size += chunk.length;
                    done(size > maxBytes ? new Error('Audio exceeds size limit.') : null, chunk);
                }
            });
            await pipeline(stream, limit, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal });
            signal.throwIfAborted();
            if (!(await stat(temporary)).size) throw new Error('Empty audio stream.');
            await rename(temporary, filename);
            return filename;
        } catch (error) {
            await rm(temporary, { force: true });
            throw error;
        }
    }
}
