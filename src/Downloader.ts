import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { AudioSource, AudioStream } from './providers/types';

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

    async downloadTrack(audio: AudioSource, signal?: AbortSignal): Promise<AudioFile> {
        signal?.throwIfAborted();
        if ('filename' in audio) {
            const filename = resolve(audio.filename);
            if (!(await stat(filename)).isFile()) throw new Error('Expected an audio file.');
            return { filename, async release() {} };
        }

        const key = JSON.stringify([audio.source, audio.id]);
        let download = this.downloads.get(key);
        if (!download) {
            const controller = new AbortController();
            download = { controller, ready: this.save(audio, controller.signal), users: 0 };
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

    private async save(audio: AudioStream, signal: AbortSignal) {
        const filename = join(this.downloadDir, randomUUID());
        const temporary = filename + '.part';
        await mkdir(this.downloadDir, { recursive: true, mode: 0o700 });

        try {
            signal.throwIfAborted();
            const stream = await audio.open(signal);
            await pipeline(stream, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal });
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
