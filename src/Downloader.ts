import { artwork } from './Artwork';
import { safeName } from './Files';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { copyFile, link, mkdir, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import type { AudioSource, AudioStream } from './providers/types';
import { MelodicordError as SizeError } from './Runtime';

const tooLarge = () => new SizeError('SIZE_LIMIT', 'download', 'Audio exceeds size limit.', { retryable: false });
import type { Track } from './Track';
import { Metadata, type MetadataOptions } from './Metadata';
import { checkedDuration, inspectTransfer, encodeAudio, encodePreview, formats, originalFormat, probeAudio, validateAudio,
    type AudioFormatName, type Probe } from './audio/FFmpeg';

export interface AudioPreview {
    path: string;
    milliseconds: number;
}

export interface DownloadAttempt {
    provider: string;
    loader: string;
    status: 'checking' | 'formats' | 'failed' | 'selected';
    message: string;
}

export interface DownloadOptions {
    output: string;
    filename?: string;
    priority?: number;
    retries?: number;
    reuse?: boolean;
    format?: AudioFormatName;
    fallback?: boolean;
    onDebug?: (attempt: DownloadAttempt) => void;
    onTransfer?: (bytes: number) => void;
    preview?: boolean | 'temporary';
    onPreview?: (preview: AudioPreview) => void | Promise<void>;
    bitrate?: number;
    maxBytes?: number;
    timeout?: number;
    transferTimeout?: number;
    signal?: AbortSignal;
    metadata?: boolean;
    cover?: boolean | string | Buffer;
    requireCover?: boolean;
    /** @deprecated All exports now verify full audio. */
    verifyDuration?: boolean;
    /** Keep compressed MP3 audio frames when the input is already a standalone MP3. */
    preserveMP3?: boolean;
    /** Fully decode transcoded output. Input validation always runs. */
    verifyEncoded?: boolean;
    onProgress?: (stage: 'downloaded' | 'processing' | 'processed' | 'verifying' | 'saved') => void;
    onConflict?: 'error' | 'unique' | 'overwrite';
}

export function reportProgress(options: DownloadOptions, stage: Parameters<NonNullable<DownloadOptions['onProgress']>>[0]) {
    try { options.onProgress?.(stage); } catch { /* observers must not interrupt an export */ }
}

async function verifyCopy(path: string, original: Probe, elapsed: number, signal: AbortSignal) {
    checkedDuration(elapsed, original.milliseconds);
    const { parseFile } = await import('music-metadata');
    const { format } = await parseFile(path, { skipCovers: true });
    signal.throwIfAborted();
    const codec = format.codec ?? '';
    const match = original.codec === 'aac' ? /aac|mp4a/i : original.codec === 'opus' ? /opus/i : /layer 3|mp3/i;
    if (!format.duration || !match.test(codec)) return probeAudio(path, signal);
    return { ...original, milliseconds: Math.round(format.duration * 1000),
        bitrate: format.bitrate ? Math.round(format.bitrate / 1000) : original.bitrate };
}

function outputName(track: Track) {
    const name = [track.author?.name, track.title].filter(Boolean).join(' - ')
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().replace(/^\.+/, '');
    const safe = Array.from(name).slice(0, 60).join('').replace(/[. ]+$/, '') || randomUUID();
    return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(safe) ? '_' + safe : safe;
}

async function saveExport(temporary: string, original: string, base: string, extension: string,
    policy: DownloadOptions['onConflict'], signal: AbortSignal) {
    const target = base + extension;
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
        const path = count === 1 ? target : base + ' (' + count + ')' + extension;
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
    checked?: Probe;
    release(): Promise<void>;
}

interface Download {
    controller: AbortController;
    ready: Promise<{ filename: string; checked?: Probe }>;
    users: number;
}

export class Downloader {
    readonly downloadDir: string;
    private downloads = new Map<string, Download>();

    constructor(directory = join(tmpdir(), 'melodicord'), private warning?: (error: unknown) => void) {
        this.downloadDir = resolve(directory);
    }

    /** Publish a complete MP3 clip under a distinct name. */
    async exportPreview(clip: AudioPreview, track: Track, output: string, signal: AbortSignal): Promise<AudioPreview> {
        signal.throwIfAborted();
        const directory = resolve(output);
        const base = join(directory, outputName(track) + ' (preview)');
        const temporary = join(directory, '.' + randomUUID() + '.part');
        await mkdir(directory, { recursive: true });
        try {
            await copyFile(clip.path, temporary);
            const path = await saveExport(temporary, clip.path, base, '.mp3', 'unique', signal);
            return { ...clip, path };
        } finally {
            await rm(temporary, { force: true });
        }
    }

    /** Export verified audio as MP3. */
    exportMP3(file: AudioFile, track: Track, metadata: Metadata, options: DownloadOptions, signal: AbortSignal) {
        return this.exportAudio(file, track, metadata, { ...options, format: 'mp3' }, signal);
    }

    /** Validate and atomically publish a recording after optional encoding and tagging. */
    async exportAudio(file: AudioFile, track: Track, metadata: Metadata, options: DownloadOptions,
        signal: AbortSignal, checked?: Probe) {
        const { maxBytes = 100 * 1024 * 1024, bitrate = 192, format: requested = 'mp3' } = options;
        if (!formats.includes(requested)) throw new Error('Unsupported audio format.');
        const output = resolve(options.output);
        await mkdir(output, { recursive: true });
        const original = checked ?? await validateAudio(file.filename, track.milliseconds, signal);
        const container = originalFormat(original);
        const automatic = original.codec === 'aac' ? 'm4a' : original.codec === 'opus' ? 'opus' : 'mp3';
        const format = requested === 'auto' ? automatic : requested;
        const extension = '.' + (format === 'original' ? container : format);
        const temporary = join(output, '.' + randomUUID() + extension);
        const base = join(output, options.filename ? safeName(options.filename) : outputName(track));
        const tags: MetadataOptions = options.metadata === false ? {} : {
            ...Metadata.fromTrack(track),
            comment: track.audio?.url && track.audio.license
                ? track.audio.license + ' | ' + track.audio.url : undefined
        };
        let coverError: string | undefined;
        const sameCodec = (requested === 'auto' ? original.codec === format : format === container)
            || (original.codec === 'aac' && (format === 'aac' || format === 'm4a'));
        const preservedAudio = format === 'original' || (requested === 'auto' ? sameCodec : sameCodec &&
            (format === 'mp3' ? options.preserveMP3 ?? options.bitrate === undefined : options.bitrate === undefined));
        const writeTags = options.metadata ?? format !== 'original';
        try {
            reportProgress(options, 'processing');
            let elapsed: number | undefined;
            if (format === 'original') await copyFile(file.filename, temporary);
            else elapsed = await encodeAudio(file.filename, temporary, format, bitrate, maxBytes, signal, preservedAudio);
            reportProgress(options, 'processed');
            if (options.cover || options.requireCover) {
                if (typeof options.cover === 'string' || Buffer.isBuffer(options.cover)) tags.cover = options.cover;
                else if (track.thumbnail?.startsWith('https://')) {
                    tags.cover = artwork(track.from, track.thumbnail);
                } else if (track.from === 'local') {
                    try {
                        tags.cover = (await metadata.read(file.filename)).cover;
                    } catch (error) {
                        if (options.requireCover) throw error;
                    }
                }
                if (!tags.cover) {
                    if (options.requireCover) throw new Error('No cover available for this release.');
                    coverError = 'No cover available for this release.';
                }
            }
            try {
                if (writeTags || tags.cover) await metadata.write(temporary, writeTags ? tags : { cover: tags.cover }, signal);
            } catch (error) {
                signal.throwIfAborted();
                if (!tags.cover || options.requireCover) throw error;
                coverError = error instanceof Error ? error.message : 'Cover unavailable.';
                delete tags.cover;
                if (writeTags) await metadata.write(temporary, tags, signal);
            }
            const { size } = await stat(temporary);
            if (!size || size > maxBytes) throw new Error('Invalid audio size or size limit exceeded.');
            reportProgress(options, 'verifying');
            const result = preservedAudio && file.checked && elapsed
                ? await verifyCopy(temporary, original, elapsed, signal)
                : preservedAudio || options.verifyEncoded === false
                    ? await probeAudio(temporary, signal) : await validateAudio(temporary, original.milliseconds, signal);
            const milliseconds = checkedDuration(result.milliseconds, original.milliseconds);
            if (preservedAudio && result.codec !== original.codec) throw new Error('Copied audio codec changed.');
            signal.throwIfAborted();
            const path = await saveExport(temporary, file.filename, base, extension, options.onConflict, signal);
            reportProgress(options, 'saved');
            return { path, size, bitrate: result.bitrate, preservedAudio, format: extension.slice(1),
                codec: result.codec, milliseconds, audio: track.audio, coverError };
        } finally {
            await rm(temporary, { force: true });
        }
    }

    /** Acquire a reference-counted local resource, respecting size and cancellation limits. */
    async downloadTrack(audio: AudioSource, signal?: AbortSignal, maxBytes = 100 * 1024 * 1024, purpose = 'playback',
        onTransfer?: DownloadOptions['onTransfer'], onPreview?: DownloadOptions['onPreview']): Promise<AudioFile> {
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('Invalid size limit.');
        signal?.throwIfAborted();
        if ('filename' in audio) {
            const filename = resolve(audio.filename);
            const info = await stat(filename);
            if (!info.isFile()) throw new Error('Expected an audio file.');
            if (purpose === 'export' && info.size > maxBytes) throw tooLarge();
            return { filename, async release() {} };
        }

        if (audio.streamOnly) throw new Error('Streaming-only audio cannot be saved.');
        const key = purpose === 'export' ? randomUUID() : JSON.stringify([audio.source, audio.id, audio.sha1, purpose, maxBytes]);
        let download = this.downloads.get(key);
        let reader: Promise<void> | undefined;
        if (!download) {
            const controller = new AbortController();
            const notify = purpose === 'export' && onPreview ? (preview: AudioPreview) => {
                reader = Promise.resolve(onPreview(preview)).catch(error => this.warning?.(error)).finally(() => { reader = undefined; });
            } : undefined;
            download = { controller, ready: this.save(audio, controller.signal, maxBytes, onTransfer, notify, purpose === 'export'), users: 0 };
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
            const { filename } = await entry.ready.catch(() => ({ filename: undefined }));
            if (!filename) return;
            await rm(filename, { force: true });
            if (onPreview && purpose === 'export') {
                const clean = () => rm(filename + '.preview.mp3', { force: true });
                if (reader && !signal?.aborted) void reader.then(clean).catch(error => this.warning?.(error));
                else await clean();
            }
        };

        let onAbort: (() => void) | undefined;
        try {
            const saved = await new Promise<Awaited<Download['ready']>>((resolve, reject) => {
                onAbort = () => reject(signal?.reason);
                signal?.addEventListener('abort', onAbort, { once: true });
                entry.ready.then(resolve, reject);
            });
            return { ...saved, release };
        } catch (error) {
            await release();
            throw error;
        } finally {
            if (onAbort) signal?.removeEventListener('abort', onAbort);
        }
    }

    private async save(audio: AudioStream, signal: AbortSignal, maxBytes: number, onTransfer?: DownloadOptions['onTransfer'],
        onPreview?: DownloadOptions['onPreview'], inspect = false) {
        const filename = join(this.downloadDir, randomUUID());
        const temporary = filename + '.part';
        await mkdir(this.downloadDir, { recursive: true, mode: 0o700 });

        try {
            signal.throwIfAborted();
            const stream = await audio.open(signal);
            let size = 0;
            const hash = audio.sha1 ? createHash('sha1') : undefined;
            const limit = new Transform({
                transform(chunk: Buffer, _, done) {
                    size += chunk.length;
                    hash?.update(chunk);
                    try { onTransfer?.(size); } catch { /* observer */ }
                    done(size > maxBytes ? tooLarge() : null, chunk);
                }
            });
            const stop = new AbortController();
            const checking = inspect && inspectTransfer(limit, AbortSignal.any([signal, stop.signal])).catch(() => undefined);
            const preview = onPreview && encodePreview(limit, filename + '.preview.mp3', AbortSignal.any([signal, stop.signal]))
                .then(clip => {
                    if (!signal.aborted && !stop.signal.aborted) return onPreview(clip);
                }).catch(error => this.warning?.(error));
            try {
                await pipeline(stream, limit, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal });
            } catch (error) {
                stop.abort();
                throw error;
            } finally {
                await Promise.all([preview, checking]);
            }
            signal.throwIfAborted();
            if (hash && hash.digest('hex') !== audio.sha1?.toLowerCase()) throw new Error('Audio checksum mismatch.');
            if (!(await stat(temporary)).size) throw new Error('Empty audio stream.');
            await rename(temporary, filename);
            return { filename, checked: checking ? await checking : undefined };
        } catch (error) {
            await rm(temporary, { force: true });
            if (onPreview) await rm(filename + '.preview.mp3', { force: true });
            throw error;
        }
    }
}
