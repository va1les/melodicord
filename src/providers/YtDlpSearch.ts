import { spawn } from 'node:child_process';

export interface SoundCloudMetadata {
    id: string;
    title: string;
    track?: string;
    uploader?: string;
    uploader_id?: string;
    uploader_url?: string;
    webpage_url?: string;
    description?: string;
    license?: string;
    duration?: number;
    artists?: string[];
    genres?: string[];
    timestamp?: number;
}

export interface YtDlpSearchOptions {
    /** A trusted installed executable, not a command line or untrusted request parameter. */
    executable?: string;
    limit?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
}

const maxStdout = 1024 * 1024;
const maxStderr = 32 * 1024;
const allowedEnv = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'TEMP', 'TMP',
    'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE']);

function childEnvironment(): NodeJS.ProcessEnv {
    return Object.fromEntries(Object.entries(process.env)
        .filter(([name]) => allowedEnv.has(name.toUpperCase())));
}

function text(value: unknown, length: number) {
    if (typeof value !== 'string' || value.length > length) return;
    return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim() || undefined;
}

function publicPage(value: unknown) {
    if (typeof value !== 'string' || value.length > 512) return;
    const url = URL.parse(value);
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.port
        || !['soundcloud.com', 'www.soundcloud.com'].includes(url.hostname)
        || url.searchParams.has('secret_token') || /\/s-[a-zA-Z0-9]+(?:\/|$)/.test(url.pathname)) return;
    return 'https://soundcloud.com' + url.pathname;
}

function textList(value: unknown) {
    if (!Array.isArray(value)) return;
    const result = value.slice(0, 20).map(item => text(item, 180)).filter((item): item is string => !!item);
    return result.length ? result : undefined;
}

function metadata(value: unknown): SoundCloudMetadata | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const row = value as Record<string, unknown>;
    const id = typeof row.id === 'number' && Number.isSafeInteger(row.id) ? String(row.id) : row.id;
    const title = text(row.title, 500);
    if (typeof id !== 'string' || !/^[1-9]\d{0,19}$/.test(id) || !title) return;
    return {
        id, title, track: text(row.track, 500), uploader: text(row.uploader, 200),
        uploader_id: text(row.uploader_id, 200), uploader_url: publicPage(row.uploader_url),
        webpage_url: publicPage(row.webpage_url), description: text(row.description, 12000),
        license: text(row.license, 120), artists: textList(row.artists), genres: textList(row.genres),
        duration: typeof row.duration === 'number' && Number.isFinite(row.duration) && row.duration > 0
            && row.duration <= 86400 ? row.duration : undefined,
        timestamp: typeof row.timestamp === 'number' && Number.isSafeInteger(row.timestamp) && row.timestamp > 0
            ? row.timestamp : undefined
    };
}

function run(executable: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
        const child = spawn(executable, args, {
            shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: childEnvironment()
        });
        let finished = false;
        let size = 0;
        let stderrSize = 0;
        const chunks: Buffer[] = [];
        const diagnostics: Buffer[] = [];
        const done = (error?: unknown, output?: string) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            if (error !== undefined) reject(error);
            else resolve(output ?? '');
        };
        const stop = (error: unknown) => {
            done(error);
            child.kill();
        };
        const onAbort = () => stop(signal?.reason ?? new Error('SoundCloud search cancelled.'));
        const timer = setTimeout(() => stop(new Error('SoundCloud metadata lookup timed out.')), timeoutMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        child.stdout.on('data', (chunk: Buffer) => {
            if (finished) return;
            size += chunk.length;
            if (size > maxStdout) stop(new Error('SoundCloud metadata response too large.'));
            else chunks.push(chunk);
        });
        child.stderr.on('data', (chunk: Buffer) => {
            if (finished) return;
            stderrSize += chunk.length;
            if (stderrSize > maxStderr) stop(new Error('SoundCloud metadata diagnostics too large.'));
            else diagnostics.push(chunk);
        });
        child.on('error', (error: NodeJS.ErrnoException) => {
            done(new Error(error.code === 'ENOENT'
                ? 'yt-dlp executable not found. Configure the path to an installed executable.'
                : 'Unable to start yt-dlp for SoundCloud metadata.'));
        });
        child.once('close', (code) => {
            if (finished) return;
            if (code !== 0) {
                const stderr = Buffer.concat(diagnostics).toString('utf8');
                const status = /\bHTTP Error (401|403|404|429|5\d\d)\b/i.exec(stderr)?.[1];
                done(new Error(status ? 'SoundCloud metadata HTTP ' + status : 'yt-dlp SoundCloud metadata lookup failed.'));
                return;
            }
            done(undefined, Buffer.concat(chunks).toString('utf8'));
        });
        if (signal?.aborted) onAbort();
    });
}

/** Searches public text metadata only. Direct URLs and media retrieval belong to separate providers. */
export async function searchSoundCloudMetadata(input: string, options: YtDlpSearchOptions = {}): Promise<SoundCloudMetadata[]> {
    const { executable = 'yt-dlp', limit = 10, timeoutMs = 18000, signal } = options;
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid SoundCloud search limit.');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) {
        throw new RangeError('Invalid SoundCloud search timeout.');
    }
    const query = input.trim();
    if (!query || query.length > 300 || /[\u0000-\u001f\u007f]/.test(query)
        || /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:[\w.-]+\.)?soundcloud\.com\/|scsearch\d*:)/i.test(query)) return [];
    const count = Math.min(20, limit);
    const output = await run(executable, [
        '--ignore-config', '--no-plugin-dirs', '--no-remote-components', '--no-js-runtimes',
        '--no-cache-dir', '--no-cookies', '--no-cookies-from-browser', '--no-progress',
        '--socket-timeout', '8', '--retries', '0', '--extractor-retries', '0',
        '--encoding', 'utf-8', '--quiet', '--no-warnings', '--use-extractors', '^soundcloud:search$',
        '--flat-playlist', '--simulate', '--skip-download', '--dump-single-json', '--',
        'scsearch' + count + ':' + query
    ], timeoutMs, signal);
    signal?.throwIfAborted();
    let result: unknown;
    try { result = JSON.parse(output); }
    catch { throw new Error('Invalid yt-dlp SoundCloud metadata response.'); }
    const entries = result && typeof result === 'object' && 'entries' in result ? result.entries : undefined;
    if (!Array.isArray(entries)) throw new Error('Invalid yt-dlp SoundCloud metadata result.');
    const seen = new Set<string>();
    const matches: SoundCloudMetadata[] = [];
    for (const entry of entries) {
        const row = metadata(entry);
        if (!row || seen.has(row.id)) continue;
        seen.add(row.id);
        matches.push(row);
        if (matches.length === count) break;
    }
    return matches;
}
