import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { AudioProcessingError, failure, integer } from '../Runtime';

export interface Tools {
    ffmpeg?: string;
    ffprobe?: string;
    ytDlp?: string;
}

export const tools = new AsyncLocalStorage<Tools>();

export function binary(tool: keyof Tools) {
    const env = tool === 'ytDlp' ? 'MELODICORD_YTDLP' : 'MELODICORD_' + tool.toUpperCase();
    return tools.getStore()?.[tool] || process.env[env] || (tool === 'ytDlp' ? 'yt-dlp' : tool);
}

export async function execute(tool: keyof Tools, args: string[], options: {
    signal?: AbortSignal; input?: Buffer; limit?: number; timeout?: number; chunk?: (data: Buffer) => void;
} = {}) {
    const timeout = AbortSignal.timeout(integer(options.timeout ?? 120000, 'timeout'));
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const child = spawn(binary(tool), args, { stdio: 'pipe', windowsHide: true, signal, shell: false });
    const chunks: Buffer[] = [];
    let size = 0;
    let message = '';
    let problem: unknown;
    child.on('error', error => problem = error);
    child.stdin.on('error', error => problem = error);
    child.stderr.setEncoding('utf8').on('data', chunk => message = (message + chunk).slice(-600));
    child.stdout.on('data', (data: Buffer) => {
        if (problem) return;
        size += data.length;
        if (size > (options.limit ?? 1048576)) {
            problem = new AudioProcessingError('SIZE_LIMIT', 'audio.run', 'Tool output too large.');
            child.kill();
        } else if (options.chunk) options.chunk(data);
        else chunks.push(data);
    });
    const closed = new Promise<number | null>(resolve => child.once('close', resolve));
    child.stdin.end(options.input);
    const code = await closed;
    signal.throwIfAborted();
    if (problem || code !== 0) throw failure('audio.run', problem ?? new Error(message || 'Tool failed.'));
    return Buffer.concat(chunks);
}

export class Diagnostics {
    constructor(private paths: Tools = {}, private version?: (signal?: AbortSignal) => Promise<string>) {}

    /** Discover installed binaries without installing or updating them. */
    async check(signal?: AbortSignal) {
        return tools.run(this.paths, async () => {
            const result: Record<keyof Tools, string | undefined> = { ffmpeg: undefined, ffprobe: undefined, ytDlp: undefined };
            await Promise.all((Object.keys(result) as (keyof Tools)[]).map(async name => {
                const args = name === 'ytDlp' ? ['--ignore-config', '--no-plugin-dirs', '--version'] : ['-version'];
                try {
                    if (name === 'ytDlp' && this.version) {
                        result[name] = await this.version(signal);
                        return;
                    }
                    const version = await execute(name, args, { signal, timeout: 10000 });
                    result[name] = version.toString().split(/\r?\n/)[0];
                } catch (error) {
                    signal?.throwIfAborted();
                    if (!(error instanceof Error)) throw error;
                    result[name] = undefined;
                }
            }));
            return result;
        });
    }
}
