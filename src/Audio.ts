import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rm } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { encoders, input, probeAudio, validateAudio } from './audio/FFmpeg';
import { execute, tools, type Tools } from './audio/Tools';
import { publish, safeName, type Conflict } from './Files';
import { failure, integer, TaskQueue, ValidationError } from './Runtime';

const codecs = { ...encoders, alac: 'alac', aiff: 'pcm_s16be', wma: 'wmav2', webm: 'libopus' };
export type Format = keyof typeof codecs;
export type TimeRange = { start: number; end: number };
export type Operation = ({ type: 'trim' | 'cut' } & TimeRange)
    | { type: 'fadeIn' | 'fadeOut'; duration: number }
    | { type: 'volume' | 'speed' | 'pitch'; value: number }
    | { type: 'normalize' | 'reverse' | 'removeSilence' };
export interface ProcessOptions {
    output?: string;
    directory?: string;
    format?: Format;
    operations?: Operation[];
    sampleRate?: number;
    channels?: number;
    bitrate?: number;
    onConflict?: Conflict;
    signal?: AbortSignal;
    timeout?: number;
    maxBytes?: number;
}
export interface PreviewOptions extends ProcessOptions {
    start?: number;
    duration?: number;
    fadeIn?: number;
    fadeOut?: number;
}

function number(value: number, min: number, max: number, parameter: string) {
    if (!Number.isFinite(value) || value < min || value > max) {
        throw new ValidationError('INVALID_AUDIO_RANGE', 'audio.process', 'Invalid ' + parameter + '.', {
            parameter, expected: 'number from ' + min + ' to ' + max, received: value, hint: 'Use seconds for time values.'
        });
    }
    return value;
}

function filters(operations: Operation[], length: number, sampleRate: number) {
    const chain: string[] = [];
    let seconds = length;
    for (const op of operations) {
        switch (op.type) {
            case 'trim':
            case 'cut': {
                const start = number(op.start, 0, seconds, 'start');
                const end = number(op.end, start + 0.000001, seconds + 0.001, 'end');
                if (op.type === 'trim') {
                    chain.push('atrim=start=' + start + ':end=' + end, 'asetpts=PTS-STARTPTS');
                    seconds = end - start;
                } else {
                    chain.push("aselect='not(between(t," + start + ',' + end + "))'", 'asetpts=N/SR/TB');
                    seconds -= end - start;
                }
                break;
            }
            case 'volume': chain.push('volume=' + number(op.value, 0, 32, 'volume')); break;
            case 'speed':
                seconds /= number(op.value, 0.5, 2, 'speed');
                chain.push('atempo=' + op.value);
                break;
            case 'pitch': {
                const factor = 2 ** (number(op.value, -12, 12, 'semitones') / 12);
                chain.push('aresample=' + sampleRate, 'asetrate=' + Math.round(sampleRate * factor),
                    'aresample=' + sampleRate, 'atempo=' + 1 / factor);
                break;
            }
            case 'fadeIn':
            case 'fadeOut': {
                const duration = number(op.duration, 0.001, seconds, 'duration');
                chain.push('afade=t=' + (op.type === 'fadeIn' ? 'in:st=0' : 'out:st=' + (seconds - duration)) + ':d=' + duration);
                break;
            }
            case 'normalize': chain.push('loudnorm=I=-16:TP=-1.5:LRA=11'); break;
            case 'reverse':
                number(seconds, 0, 600, 'reverse duration');
                chain.push('areverse');
                break;
            case 'removeSilence':
                chain.push('silenceremove=start_periods=1:start_threshold=-50dB:stop_periods=-1:stop_duration=0.5:stop_threshold=-50dB');
                break;
            default: throw new ValidationError('INVALID_FILTER', 'audio.process', 'Unknown audio operation.');
        }
    }
    return chain;
}

export class Audio {
    constructor(private paths: Tools = {}, readonly queue = new TaskQueue(2),
        private report?: (source: string, percent: number, output?: string) => void) {}

    /** Discover encoders in this FFmpeg build. */
    async formats() {
        const available = await tools.run(this.paths, () => execute('ffmpeg', ['-hide_banner', '-encoders']));
        const names = new Set(available.toString().split('\n').map(line => line.trim().split(/\s+/)[1]));
        return (Object.keys(codecs) as Format[]).filter(key => names.has(codecs[key]));
    }

    /** Inspect audio stream and container information. */
    async probe(path: string, signal?: AbortSignal) {
        try { return await this.queue.add(abort => tools.run(this.paths, () => probeAudio(resolve(path), abort)), { signal }).result; }
        catch (error) { throw failure('audio.probe', error); }
    }

    /** Verify decoded audio against an optional duration in milliseconds. */
    validate(path: string, expected?: number, signal?: AbortSignal) {
        return this.queue.add(abort => tools.run(this.paths, () => validateAudio(resolve(path), expected,
            AbortSignal.any([abort, AbortSignal.timeout(120000)]))), { signal }).result;
    }

    /** Return duration in milliseconds when known. */
    async getDuration(path: string) { return (await this.probe(path)).milliseconds; }
    /** Return stream bitrate in kbps when known. */
    async getBitrate(path: string) { return (await this.probe(path)).bitrate; }

    /** Apply typed operations in order. All time arguments are in seconds. */
    process(source: string | string[], options: ProcessOptions = {}) {
        const files = (Array.isArray(source) ? source : [source]).map(name => resolve(name));
        integer(files.length, 'inputs', 1, 64);
        const first = files[0]!;
        return this.queue.add((signal, progress) => tools.run(this.paths, async () => {
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(integer(options.timeout ?? 120000, 'timeout'))]);
            const limit = integer(options.maxBytes ?? 512 * 1024 * 1024, 'maxBytes');
            const format = options.format ?? (options.output ? extname(options.output).slice(1).toLowerCase() as Format : 'mp3');
            if (!Object.hasOwn(codecs, format)) throw new ValidationError('INVALID_FORMAT', 'audio.process', 'Unsupported output format.');
            const extension = format === 'alac' ? 'm4a' : format;
            const target = resolve(options.output ?? join(options.directory ?? dirname(first),
                basename(first, extname(first)) + ' (edited).' + extension));
            safeName(basename(target));
            if (files.some(file => file.toLowerCase() === target.toLowerCase()) || extname(target).toLowerCase() !== '.' + extension) {
                throw new ValidationError('INVALID_OUTPUT', 'audio.process', 'Use a distinct output with the correct extension.');
            }
            const staged = join(dirname(target), '.' + randomUUID() + '.' + extension);
            try {
                integer(options.operations?.length ?? 0, 'operations', 0, 64);
                const args = ['-nostdin', '-n', '-xerror'];
                let length = 0;
                let rate = 44100;
                for (const file of files) {
                    const stat = await lstat(file);
                    if (!stat.isFile() || stat.size > limit) throw new ValidationError('INVALID_INPUT', 'audio.process', 'Invalid input or size limit exceeded.');
                    const probe = await probeAudio(file, deadline);
                    rate = probe.sampleRate ?? rate;
                    length += (probe.milliseconds ?? Infinity) / 1000;
                    args.push(...input(), '-i', file);
                }
                const chain = filters(options.operations ?? [], length, rate);
                if (files.length > 1) {
                    const concat = files.map((_, i) => '[' + i + ':a:0]').join('') + 'concat=n=' + files.length + ':v=0:a=1';
                    args.push('-filter_complex', [concat, ...chain].join(',') + '[out]', '-map', '[out]');
                } else {
                    args.push('-map', '0:a:0');
                    if (chain.length) args.push('-af', chain.join(','));
                }
                args.push('-map_metadata', '-1', '-c:a', codecs[format]);
                if (options.channels !== undefined) args.push('-ac', String(integer(options.channels, 'channels', 1, 8)));
                if (options.sampleRate !== undefined || chain.some(f => f.startsWith('loudnorm'))) {
                    args.push('-ar', String(integer(options.sampleRate ?? rate, 'sampleRate', 8000, 192000)));
                }
                if (options.bitrate !== undefined) args.push('-b:a', integer(options.bitrate, 'bitrate', 8, 1536) + 'k');
                args.push('-fs', String(limit + 1), '-progress', 'pipe:1', staged);
                await mkdir(dirname(target), { recursive: true });
                this.report?.(first, 0);
                await execute('ffmpeg', args, { signal: deadline, timeout: options.timeout, chunk: data => {
                    const time = /out_time_us=(\d+)/.exec(data.toString())?.[1];
                    if (time && length) {
                        const percent = Math.min(99, Math.round(Number(time) / length / 10000));
                        progress(percent);
                        this.report?.(first, percent);
                    }
                } });
                const size = (await lstat(staged)).size;
                if (!size || size > limit) throw new ValidationError('SIZE_LIMIT', 'audio.process', 'Invalid output size.');
                const info = await probeAudio(staged, deadline);
                deadline.throwIfAborted();
                const path = await publish(staged, target, options.onConflict);
                this.report?.(first, 100, path);
                return { path, size, ...info };
            } catch (error) {
                throw failure('audio.process', error);
            } finally {
                await rm(staged, { force: true });
            }
        }), { signal: options.signal }).result;
    }

    /** Convert a recording to another container and codec. */
    convert(file: string, options: ProcessOptions) { return this.process(file, options); }
    /** Keep the specified interval. */
    trim(file: string, options: TimeRange & ProcessOptions) {
        return this.process(file, { ...options, operations: [{ type: 'trim', start: options.start, end: options.end }] });
    }
    /** Remove an interval at decoded audio frame boundaries. */
    cut(file: string, options: TimeRange & ProcessOptions) {
        return this.process(file, { ...options, operations: [{ type: 'cut', start: options.start, end: options.end }] });
    }
    /** Export named segments, in order. */
    async split(file: string, parts: (TimeRange & ProcessOptions)[]) {
        const results = [];
        for (const part of parts) results.push(await this.trim(file, { onConflict: 'unique', ...part }));
        return results;
    }
    /** Join recordings end to end. */
    merge(files: string[], options: ProcessOptions = {}) { return this.process(files, options); }
    /** Concatenate recordings in the supplied order. */
    concatenate(files: string[], options?: ProcessOptions) { return this.merge(files, options); }
    /** Re-encode with a lower target bitrate. */
    compress(file: string, options: ProcessOptions = {}) { return this.process(file, { bitrate: 96, ...options }); }
    /** Extract the first audio stream of a supported media file. */
    extract(file: string, options: ProcessOptions = {}) { return this.process(file, options); }
    /** Apply EBU R128 loudness normalization. */
    normalize(file: string, options?: ProcessOptions) { return this.process(file, { ...options, operations: [{ type: 'normalize' }] }); }
    /** Scale amplitude by a linear factor. */
    changeVolume(file: string, value: number, options?: ProcessOptions) {
        return this.process(file, { ...options, operations: [{ type: 'volume', value }] });
    }
    /** Change tempo by a factor from 0.5 to 2. */
    changeSpeed(file: string, value: number, options?: ProcessOptions) {
        return this.process(file, { ...options, operations: [{ type: 'speed', value }] });
    }
    /** Shift pitch by up to one octave in semitones. */
    changePitch(file: string, value: number, options?: ProcessOptions) {
        return this.process(file, { ...options, operations: [{ type: 'pitch', value }] });
    }
    /** Add an opening fade. */
    fadeIn(file: string, duration: number, options?: ProcessOptions) {
        return this.process(file, { ...options, operations: [{ type: 'fadeIn', duration }] });
    }
    /** Fade over the last seconds. */
    fadeOut(file: string, duration: number, options?: ProcessOptions) {
        return this.process(file, { ...options, operations: [{ type: 'fadeOut', duration }] });
    }
    /** Reverse a bounded recording. */
    reverse(file: string, options?: ProcessOptions) {
        return this.process(file, { ...options, operations: [{ type: 'reverse' }] });
    }
    /** Remove quiet intervals of at least half a second. */
    removeSilence(file: string, options?: ProcessOptions) {
        return this.process(file, { ...options, operations: [{ type: 'removeSilence' }] });
    }
    /** Produce a separate local clip without playing it. */
    async preview(file: string, options: PreviewOptions = {}) {
        const start = options.start ?? 0;
        const duration = number(options.duration ?? 30, 0.001, 3600, 'duration');
        const end = Math.min(start + duration, (await this.getDuration(file) ?? Infinity) / 1000);
        const operations: Operation[] = [{ type: 'trim', start, end }];
        if (options.fadeIn !== undefined) operations.push({ type: 'fadeIn', duration: options.fadeIn });
        if (options.fadeOut !== undefined) operations.push({ type: 'fadeOut', duration: options.fadeOut });
        const ext = options.format === 'alac' ? 'm4a' : options.format ?? 'mp3';
        const output = options.output ?? join(options.directory ?? dirname(file), basename(file, extname(file)) + ' (preview).' + ext);
        return this.process(file, { bitrate: 128, ...options, operations, output });
    }
    /** Return mono peak amplitudes in [0, 1] without buffering the recording. */
    async getWaveform(file: string, points = 256, signal?: AbortSignal) {
        integer(points, 'points', 1, 65536);
        const duration = await this.getDuration(file);
        if (!duration) throw new ValidationError('NO_DURATION', 'audio.getWaveform', 'A known duration is required.');
        return this.queue.add(abort => tools.run(this.paths, async () => {
            const peaks = new Float32Array(points);
            let offset = 0;
            await execute('ffmpeg', ['-nostdin', ...input(), '-i', resolve(file), '-map', '0:a:0',
                '-ac', '1', '-ar', '8000', '-f', 'u8', 'pipe:1'], {
                signal: abort, limit: 256 * 1024 * 1024, chunk: chunk => {
                    for (const value of chunk) {
                        const index = Math.min(points - 1, Math.floor(offset++ * points / (duration * 8)));
                        peaks[index] = Math.max(peaks[index]!, Math.abs(value - 128) / 128);
                    }
                }
            });
            return [...peaks];
        }), { signal }).result;
    }
}
