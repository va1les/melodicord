import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { lstatSync, mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { AudioUnavailableError, ProtectedStreamError } from './types';
import { ProviderError } from '../Runtime';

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
    python?: string;
    ytDlpCacheDir?: string | false;
    limit?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
}

const maxStdout = 1024 * 1024;
const isolated = ['--ignore-config', '--no-plugin-dirs', '--no-remote-components', '--no-js-runtimes',
    '--no-cookies-from-browser', '--no-progress', '--encoding', 'utf-8', '--quiet', '--no-warnings'];

function isolation(directory?: string | false) {
    if (directory === false) return [...isolated, '--no-cache-dir'];
    if (directory !== undefined && (typeof directory !== 'string' || !directory.trim())) throw new RangeError('Invalid yt-dlp cache path.');
    const path = resolve(directory ?? join(homedir(), '.cache', 'melodicord-yt-dlp-cache'));
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const stat = lstatSync(path);
    if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
        throw new Error('Expected a private yt-dlp cache directory.');
    }
    return [...isolated, '--cache-dir', path];
}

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
        const onAbort = () => stop(signal?.reason ?? new Error('yt-dlp cancelled.'));
        const timer = setTimeout(() => stop(failure('timed out')), timeoutMs);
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
                : 'Unable to start yt-dlp.'));
        });
        child.once('close', (code) => {
            if (finished) return;
            if (code !== 0) {
                const stderr = Buffer.concat(diagnostics).toString('utf8');
                done(failure(stderr, args.includes('--flat-playlist')));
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
    const output = await run(options.python ?? executable, [
        ...options.python ? ['-I', '-m', 'yt_dlp'] : [],
        ...isolation(options.ytDlpCacheDir), '--no-cookies', '--socket-timeout', '8', '--retries', '1', '--extractor-retries', '1',
        '--use-extractors', '^soundcloud:search$',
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

export interface YtDlpOptions {
    executable?: string;
    python?: string;
    ytDlpCacheDir?: string | false;
    concurrentFragments?: number;
    preferProgressive?: boolean;
    /** Dedicated, application-provided SoundCloud cookie file for permitted original downloads. */
    soundCloudCookies?: string;
}

export interface AudioFormat {
    id: string;
    ext: string;
    bitrate?: number;
    kind: 'original' | 'stream' | 'preview' | 'protected';
}

function target(input: string) {
    const url = URL.parse(input);
    if (!url || url.href !== input || url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) {
        throw new Error('Expected a public track URL.');
    }
    if (url.hostname !== 'soundcloud.com' || !/^\/[\w-]+\/[\w-]+$/.test(url.pathname)) {
        throw new Error('Unsupported yt-dlp track URL.');
    }
}

function failure(stderr: string, search = false) {
    const lines = stderr.split(/[\r\n]+/).filter(line => !/^\s*(WARNING:|melodicord:)/i.test(line));
    const final = lines.findLast(line => /^\s*ERROR:/i.test(line)) ?? lines.join(' ');
    const status = /HTTP (?:Error )?(\d{3})\b/i.exec(final)?.[1];
    const error = (code: string, message: string, retryable?: boolean) =>
        new ProviderError(code, 'yt-dlp', (search ? 'SoundCloud metadata ' : 'yt-dlp ') + message,
            { provider: 'soundcloud', retryable });
    if (status) {
        const message = 'HTTP ' + status;
        if (status === '429') return error('RATE_LIMIT', message, true);
        if (status === '401' || status === '403') return error('ACCESS_DENIED', message, false);
        if (status === '404' || status === '410') return error('TRACK_NOT_FOUND', message, false);
        if (status === '408' || status === '504') return error('TIMEOUT', message, true);
        return error('NETWORK_ERROR', message, status.startsWith('5'));
    }
    if (/timed out|timeout/i.test(final)) return error('TIMEOUT', 'network timed out', true);
    if (/certificate|SSL/i.test(final)) return error('TLS_ERROR', 'TLS verification failed', false);
    if (/login|sign in|registered users|authentication required/i.test(final)) return error('ACCESS_DENIED', 'authorization required', false);
    if (/requested format|no (?:video|audio) formats/i.test(final)) return error('FORMAT_UNAVAILABLE', 'requested format unavailable', false);
    if (/resolve|network|connection|name resolution/i.test(final)) return error('NETWORK_ERROR', 'network error', true);
    if (/\bDRM[- ]protected\b|protected (?:by|with) DRM/i.test(final)) return new ProtectedStreamError();
    return error('EXTRACTION_FAILED', 'extraction failed');
}

export class YtDlp {
    private readonly executable: string;
    private readonly prefix: string[];
    private isolated?: string[];
    private get flags() {
        return this.isolated ??= isolation(this.options.ytDlpCacheDir);
    }

    constructor(private readonly options: YtDlpOptions = {}) {
        this.executable = options.python || options.executable || 'yt-dlp';
        this.prefix = options.python ? ['-I', '-m', 'yt_dlp'] : [];
        const fragments = options.concurrentFragments ?? 8;
        if (!Number.isInteger(fragments) || fragments < 1 || fragments > 8) throw new RangeError('Expected 1 to 8 concurrent fragments.');
    }

    /** Search public metadata with the configured executable. */
    search(query: string, options: Omit<YtDlpSearchOptions, 'executable'> = {}) {
        return searchSoundCloudMetadata(query, { ...options, executable: this.executable, python: this.options.python,
            ytDlpCacheDir: this.options.ytDlpCacheDir });
    }

    /** Resolve public numeric track references without downloading media or returning signed URLs. */
    async trackLinks(ids: string[], signal: AbortSignal) {
        if (!ids.length || ids.length > 25 || ids.some(id => !/^[1-9]\d{0,14}$/.test(id))) {
            throw new RangeError('Expected up to 25 SoundCloud track IDs.');
        }
        const output = await run(this.executable, [...this.prefix, ...this.flags, '--no-cookies', '--socket-timeout', '8',
            '--retries', '0', '--extractor-retries', '0', '--use-extractors', '^soundcloud$',
            '--simulate', '--skip-download', '--print', '%(id)s %(webpage_url)s', '--',
            ...ids.map(id => 'https://api-v2.soundcloud.com/tracks/' + id)], 30000, signal);
        const links = new Map<string, string>();
        for (const line of output.split(/\r?\n/)) {
            const [id, value] = line.split(' ');
            const url = publicPage(value);
            if (id && ids.includes(id) && url) links.set(id, url);
        }
        return links;
    }

    async version(signal?: AbortSignal) {
        return (await run(this.executable, [...this.prefix, ...this.flags, '--version'], 10000, signal)).trim();
    }

    /** Report installed version and supported SoundCloud extractors. */
    async diagnose(signal?: AbortSignal) {
        const version = await this.version(signal);
        const names = await run(this.executable, [...this.prefix, ...this.flags, '--list-extractors'], 15000, signal);
        const available = new Set(names.toLowerCase().split(/\r?\n/));
        return { version: version.trim(), extractors: ['soundcloud:search', 'soundcloud']
            .filter(name => available.has(name)) };
    }

    /** Explicitly invoke the executable's built-in updater. */
    async update(signal?: AbortSignal) {
        await run(this.executable, [...this.prefix, '--ignore-config', '--no-plugin-dirs', '--update'], 120000, signal);
        return this.diagnose(signal);
    }

    private args(url: string, publicOnly = false) {
        target(url);
        const auth = !publicOnly && this.options.soundCloudCookies
            ? ['--cookies', this.options.soundCloudCookies] : ['--no-cookies'];
        return [...this.prefix, ...this.flags, ...auth, '--socket-timeout', '10', '--retries', '2', '--extractor-retries', '1',
            '--no-playlist', '--use-extractors', '^soundcloud$'];
    }

    /** Classify formats for a public permalink without returning media URLs. */
    async inspect(url: string, signal?: AbortSignal, publicOnly = false) {
        const output = await run(this.executable, [...this.args(url, publicOnly), '--simulate', '--dump-single-json', '--', url], 30000, signal);
        let data: Record<string, unknown>;
        try { data = JSON.parse(output); }
        catch { throw new Error('Invalid yt-dlp recording response.'); }
        if (!data.id || !Array.isArray(data.formats) || data.entries) throw new Error('Expected one yt-dlp recording.');
        const formats: AudioFormat[] = [];
        for (const row of data.formats) {
            const id = text(row?.format_id, 80);
            if (!id || !/^[\w.-]+$/.test(id)) continue;
            const label = id + ' ' + (text(row.format_note, 100) ?? '');
            const kind = row.has_drm || data.has_drm ? 'protected'
                : row.is_preview || data.is_preview || /preview|snipp|sample|excerpt/i.test(label) ? 'preview'
                : id === 'download' ? 'original' : 'stream';
            formats.push({ id, kind, ext: text(row.ext, 12) ?? '?', bitrate: Number(row.abr || row.tbr) || undefined });
        }
        return { id: String(data.id), title: text(data.track ?? data.title, 500), artist: text(data.artist ?? data.uploader, 200),
            album: text(data.album, 240), releaseDate: text(data.release_date, 8)?.replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3'),
            duration: Number(data.duration) || undefined, formats };
    }

    /** Select and verify a full public stream in a single process. */
    async openSoundCloudStream(url: string, id: string, milliseconds: number, signal: AbortSignal,
        report: (message: string) => void = () => {}) {
        if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0) throw new RangeError('Invalid track duration.');
        const excluded = '(?i)preview|snipp|sample|excerpt';
        const format = `ba[format_id~='(?i)^(hls|http|progressive)_'][ext~='^(m4a|aac|mp3|opus|ogg)$']`
            + `[format_id!~='${excluded}'][format_note!~=?'${excluded}']`;
        return this.transfer(url, id, format, signal, report, milliseconds);
    }

    /** Open an enabled native download after verifying the recording ID. */
    async openDownload(url: string, id: string, signal: AbortSignal,
        report: (message: string) => void = () => {}, milliseconds?: number) {
        return this.transfer(url, id, 'download', signal, report, milliseconds);
    }

    private async transfer(url: string, id: string, format: string, signal: AbortSignal,
        report: (message: string) => void, expected?: number) {
        const native = format === 'download';
        const unavailable = () => new AudioUnavailableError(native ? 'No authorized download exposed by yt-dlp.'
            : 'No full public SoundCloud stream.');
        const args = [...this.args(url, !native), '-f', format, '--no-part', '--no-continue', '--no-simulate',
            '--abort-on-unavailable-fragments', '--fragment-retries', '2',
            '--fixup', 'never', '--downloader', 'native', '-o', '-'];
        if (!/^\d+$/.test(id)) throw new Error('Invalid track ID.');
        args.push('--match-filters', 'id=' + id);
        if (!native) args.push('-S', this.options.preferProgressive ? 'proto,abr,tbr' : 'abr,tbr',
            '--concurrent-fragments', String(this.options.concurrentFragments ?? 8));
        args.push('--print', 'before_dl:melodicord:%(.{id,format_id,ext,duration,has_drm,is_preview,format_note})j');
        signal.throwIfAborted();
        // Native HLS writes fragment files in cwd even with stdout as the destination.
        const cwd = native ? undefined : await mkdtemp(join(tmpdir(), 'melodicord-hls-'));
        const cleanup = async () => {
            if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
        };
        const executable = cwd && /[\\/]/.test(this.executable) ? resolve(this.executable) : this.executable;
        let child;
        try {
            signal.throwIfAborted();
            child = spawn(executable, [...args, '--', url], {
                cwd, shell: false, windowsHide: true, env: childEnvironment(), stdio: ['ignore', 'pipe', 'pipe']
            });
        } catch (error) {
            await cleanup();
            throw error;
        }
        let diagnostic = '';
        let spawnError: Error | undefined;
        child.stderr.setEncoding('utf8').on('data', chunk => diagnostic = (diagnostic + chunk).slice(-4096));
        child.on('error', () => spawnError = new Error('Cannot start yt-dlp.'));
        const closed = new Promise<number | null>(resolve => child.once('close', resolve))
            .then(async code => {
                try { await cleanup(); }
                catch { spawnError ??= new Error('Cannot remove temporary fragment directory.'); }
                return code;
            });
        const stop = () => {
            signal.removeEventListener('abort', stop);
            if (child.exitCode === null && !child.killed) child.kill();
        };
        signal.addEventListener('abort', stop, { once: true });
        // With -o -, yt-dlp prints the selected format to stderr before writing audio to stdout.
        try {
            const header = await new Promise<string>((resolve, reject) => {
                const timer = setTimeout(() => reject(failure('timed out')), 30000);
                const check = () => {
                    const row = /^melodicord:(.+)\r?\n/m.exec(diagnostic);
                    if (!row) return;
                    clearTimeout(timer);
                    child.stderr.off('data', check);
                    resolve(row[1]!);
                };
                child.stderr.on('data', check);
                closed.then(code => {
                    clearTimeout(timer);
                    const error = failure(diagnostic);
                    reject(signal.reason ?? spawnError ?? (code === 0 || (native && error.code === 'FORMAT_UNAVAILABLE')
                        ? unavailable() : error));
                });
            });
            signal.throwIfAborted();
            let data;
            try { data = JSON.parse(header); }
            catch { throw unavailable(); }
            if (!data || typeof data !== 'object') throw unavailable();
            if (String(data.id) !== id) throw new Error('SoundCloud recording ID changed.');
            if (data.has_drm === true) throw new ProtectedStreamError();
            if (!Number.isFinite(data.duration) || data.duration <= 0 ||
                (expected !== undefined && Math.abs(data.duration * 1000 - expected) > Math.min(3000, Math.max(150, expected * 0.02)))) {
                throw new AudioUnavailableError('SoundCloud stream duration does not match the recording.');
            }
            const selected = text(data.format_id, 80);
            const eligible = native ? selected === 'download' : selected && /^(hls|http|progressive)_[\w.-]+$/i.test(selected)
                && ['m4a', 'aac', 'mp3', 'opus', 'ogg'].includes(data.ext);
            if (!selected || !eligible || data.has_drm || data.is_preview ||
                /preview|snipp|sample|excerpt/i.test(selected + ' ' + (data.format_note ?? ''))) {
                throw unavailable();
            }
            report(selected);
        } catch (error) {
            child.stdout.destroy();
            stop();
            throw error;
        }
        const stream = Readable.from((async function* () {
            try {
                for await (const chunk of child.stdout) yield chunk;
                const code = await closed;
                signal.throwIfAborted();
                if (spawnError) throw spawnError;
                if (code !== 0) throw failure(diagnostic);
            } finally {
                stop();
            }
        })(), { objectMode: false });
        stream.once('close', stop);
        return stream;
    }
}
