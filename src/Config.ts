import { formats } from './audio/FFmpeg';
import type { Tools } from './audio/Tools';
import type { AudioProvider, MetadataProvider } from './providers/types';
import type { SoundCloudOptions } from './providers/SoundCloud';
import type { ProviderOptions } from './providers/Registry';
import type { CacheOptions } from './Cache';
import type { DownloadOptions } from './Downloader';
import type { StorageOptions } from './Storage';
import { ConfigurationError, integer, type LoggerOptions } from './Runtime';

export interface MelodicordOptions {
    soundCloud?: SoundCloudOptions | false;
    coverHosts?: string[];
    localDir?: string;
    downloadDir?: string;
    metadataProviders?: MetadataProvider[];
    audioProviders?: AudioProvider[];
    providers?: Record<string, ProviderOptions>;
    storage?: StorageOptions;
    downloads?: Pick<DownloadOptions, 'format' | 'bitrate' | 'timeout' | 'retries' | 'maxBytes' | 'onConflict' | 'verifyEncoded'> &
        { directory?: string; concurrency?: number };
    audio?: { concurrency?: number };
    tools?: Tools;
    cache?: CacheOptions;
    logger?: LoggerOptions;
    signal?: AbortSignal;
}

function check(object: unknown, keys: string, scope: string) {
    if (object === undefined) return;
    if (!object || typeof object !== 'object' || Array.isArray(object)) {
        throw new ConfigurationError('INVALID_CONFIG', 'configure', 'Expected configuration object for ' + scope);
    }
    const invalid = Object.keys(object).find(key => !keys.split(' ').includes(key));
    if (invalid) throw new ConfigurationError('UNKNOWN_OPTION', 'configure', 'Unknown option in ' + scope, {
        parameter: invalid, expected: keys, hint: 'Use a documented option.'
    });
}

/** Validate configuration without installing tools or writing files. */
export function configure(options: MelodicordOptions) {
    check(options, 'soundCloud coverHosts localDir downloadDir metadataProviders audioProviders providers storage downloads audio tools cache logger signal', 'client');
    check(options.downloads, 'directory concurrency timeout retries maxBytes format bitrate onConflict verifyEncoded', 'downloads');
    check(options.storage, 'directory strategy ttl adapter', 'storage');
    check(options.logger, 'level json write', 'logger');
    check(options.tools, 'ffmpeg ffprobe ytDlp', 'tools');
    check(options.cache, 'enabled ttl maxEntries maxBytes disabled adapter', 'cache');
    check(options.audio, 'concurrency', 'audio');
    if (options.soundCloud !== false) check(options.soundCloud,
        'executable python soundCloudCookies fetch timeout apiTimeout concurrency api native hlsConcurrency ytDlpCacheDir concurrentFragments preferProgressive userAgent', 'soundCloud');
    if (options.soundCloud) {
        const { python, userAgent, preferProgressive } = options.soundCloud;
        if ((options.soundCloud.native !== undefined && typeof options.soundCloud.native !== 'boolean') ||
            (python !== undefined && (typeof python !== 'string' || !python.trim() || python.includes('\0'))) ||
            (userAgent !== undefined && (typeof userAgent !== 'string' || !/^[\x20-\x7e]{1,512}$/.test(userAgent))) ||
            (preferProgressive !== undefined && typeof preferProgressive !== 'boolean')) {
            throw new ConfigurationError('INVALID_CONFIG', 'configure', 'Invalid SoundCloud tool, user agent or protocol preference.');
        }
    }
    if (options.soundCloud && options.soundCloud.api !== undefined && typeof options.soundCloud.api !== 'boolean') {
        throw new ConfigurationError('INVALID_CONFIG', 'configure', 'Expected a boolean for soundCloud.api.');
    }
    for (const [name, settings] of Object.entries(options.providers ?? {})) {
        check(settings, 'enabled priority retries interval timeout', name);
    }
    const downloads = { concurrency: 3, format: 'mp3' as const, timeout: 120000, retries: 0, ...options.downloads };
    if (downloads.verifyEncoded !== undefined && typeof downloads.verifyEncoded !== 'boolean') {
        throw new ConfigurationError('INVALID_CONFIG', 'configure', 'Expected a boolean for downloads.verifyEncoded.');
    }
    const storage = { directory: downloads.directory ?? './music', strategy: 'permanent' as const, ...options.storage };
    for (const value of [storage.directory, downloads.directory, options.localDir, options.downloadDir, ...Object.values(options.tools ?? {})]) {
        if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.includes('\0'))) {
            throw new ConfigurationError('INVALID_PATH', 'configure', 'Paths must be non-empty strings.');
        }
    }
    integer(downloads.timeout, 'timeout');
    integer(downloads.retries, 'retries', 0, 10);
    if (downloads.maxBytes !== undefined) integer(downloads.maxBytes, 'maxBytes');
    if (downloads.bitrate !== undefined) integer(downloads.bitrate, 'bitrate', 8, 512);
    if (options.soundCloud && options.soundCloud.timeout !== undefined) integer(options.soundCloud.timeout, 'timeout');
    if (downloads.onConflict && !['overwrite', 'unique', 'error'].includes(downloads.onConflict)) {
        throw new ConfigurationError('INVALID_CONFIG', 'configure', 'Invalid conflict policy.');
    }
    if (!formats.includes(downloads.format) || !['temporary', 'permanent', 'none', 'ttl'].includes(storage.strategy)) {
        throw new ConfigurationError('INVALID_CONFIG', 'configure', 'Unsupported download format or storage strategy.');
    }
    return Object.freeze({ downloads: Object.freeze(downloads), storage: Object.freeze(storage),
        audio: Object.freeze({ concurrency: options.audio?.concurrency ?? 2 }), tools: Object.freeze({ ...options.tools }) });
}
