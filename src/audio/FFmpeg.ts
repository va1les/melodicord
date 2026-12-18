import { binary } from './Tools';
import { spawn } from 'node:child_process';
import { PassThrough, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const input = (protocol = 'file') => ['-v', 'error', '-protocol_whitelist', protocol, '-format_whitelist',
    'aac,aiff,asf,flac,matroska,webm,mov,mp3,ogg,wav'];

export const encoders = {
    mp3: 'libmp3lame', wav: 'pcm_s24le', flac: 'flac', m4a: 'aac', aac: 'aac', ogg: 'libvorbis', opus: 'libopus'
};
export type AudioFormatName = keyof typeof encoders | 'original' | 'auto';
export const formats = [...Object.keys(encoders), 'original', 'auto'];
export type Probe = Awaited<ReturnType<typeof probeAudio>>;

export function originalFormat(info: Probe) {
    const format = info.format?.split(',')[0];
    if (format === 'mov') return 'm4a';
    if (format === 'ogg' && info.codec === 'opus') return 'opus';
    if (format === 'asf') return 'wma';
    if (format === 'matroska') return 'mka';
    if (format && ['mp3', 'ogg', 'aac', 'flac', 'wav', 'aiff'].includes(format)) return format;
    throw new Error('Unsupported original audio format.');
}

export async function encodeAudio(filename: string, output: string, format: keyof typeof encoders,
    bitrate: number, maxBytes: number, signal: AbortSignal, copy: boolean) {
    signal.throwIfAborted();
    const codec = copy ? ['copy'] : [encoders[format]];
    if (!copy && format !== 'wav' && format !== 'flac') codec.push('-b:a', bitrate + 'k');
    const child = spawn(binary('ffmpeg'), [
        '-nostdin', '-n', ...input(), '-xerror', '-i', filename, '-map', '0:a:0', '-map_metadata', '-1',
        '-c:a', ...codec, '-progress', 'pipe:1', '-fs', String(maxBytes + 1), output
    ], { windowsHide: true, signal, stdio: ['ignore', 'pipe', 'pipe'] });
    const elapsed = progress(child.stdout);
    let message = '';
    let failure: Error | undefined;
    child.stderr.setEncoding('utf8').on('data', chunk => message = (message + chunk).slice(-1024));
    await new Promise<void>((resolve, reject) => {
        child.on('error', error => failure = error);
        child.once('close', code => {
            if (signal.aborted) reject(signal.reason);
            else if (failure || code !== 0) reject(failure ?? new Error(message.trim() || 'Audio conversion failed.'));
            else resolve();
        });
    });
    return elapsed();
}

function progress(output: Readable) {
    let tail = '';
    output.setEncoding('utf8').on('data', chunk => tail = (tail + chunk).slice(-4096));
    return () => Math.round(Number([...tail.matchAll(/out_time_us=(\d+)/g)].at(-1)?.[1]) / 1000);
}

/** Decode the first audio stream while bytes are saved. Seek-dependent containers use file validation. */
export async function inspectTransfer(source: Readable, signal: AbortSignal): Promise<Probe | undefined> {
    const child = spawn(binary('ffmpeg'), [
        '-nostdin', '-hide_banner', '-nostats', ...input('pipe'), '-v', 'info', '-xerror', '-i', 'pipe:0',
        '-map', '0:a:0', '-progress', 'pipe:1', '-f', 'null', '-'
    ], { windowsHide: true, signal, stdio: 'pipe' });
    const elapsed = progress(child.stdout);
    let header = '';
    child.stderr.setEncoding('utf8').on('data', chunk => {
        if (header.length < 65536) header += chunk;
    });
    let incomplete = false;
    child.stdin.on('error', () => { incomplete = true; });
    const done = new Promise<number | null>(resolve => {
        child.on('error', () => { incomplete = true; });
        child.once('close', resolve);
    });
    source.pipe(child.stdin);
    const code = await done;
    source.unpipe(child.stdin);
    if (incomplete || code !== 0 || !source.readableEnded || !elapsed()) return;
    const format = /^Input #0, ([\w,]+), from 'pipe:0':/m.exec(header)?.[1];
    const audio = /^\s*Stream #0:\d+[^:\r\n]*: Audio: (\w+)(.*)$/m.exec(header.split('Stream mapping:')[0]!);
    const codec = audio?.[1];
    if (!format || !audio || !codec || !['aac', 'mp3', 'opus'].includes(codec)) return;
    const description = audio[2]!;
    return { format, codec, milliseconds: elapsed(), sampleRate: Number(/(\d+) Hz/.exec(description)?.[1]) || undefined,
        channels: description.includes('stereo') ? 2 : description.includes('mono') ? 1 : undefined,
        bitrate: Number(/(\d+) kb\/s/.exec(description)?.[1]) || undefined };
}

/** Probe and decode the entire stream, checking the expected duration in milliseconds. */
export async function validateAudio(filename: string, expected: number | undefined, signal: AbortSignal) {
    const [info, milliseconds] = await Promise.allSettled([probeAudio(filename, signal), decodeDuration(filename, signal)]);
    signal.throwIfAborted();
    if (info.status === 'rejected') throw info.reason;
    if (milliseconds.status === 'rejected') throw milliseconds.reason;
    const reference = expected || (info.value.format !== 'aac' ? info.value.milliseconds : undefined);
    return { ...info.value, milliseconds: checkedDuration(milliseconds.value, reference) };
}

async function decodeDuration(filename: string, signal: AbortSignal) {
    // Container duration can survive a truncated download. Count the decoded timeline as well.
    const child = spawn(binary('ffmpeg'), [
        '-nostdin', ...input(), '-xerror', '-i', filename, '-map', '0:a:0', '-progress', 'pipe:1', '-f', 'null', '-'
    ], { windowsHide: true, signal, stdio: ['ignore', 'pipe', 'ignore'] });
    const elapsed = progress(child.stdout);
    await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', code => code === 0 ? resolve() : reject(new Error('Audio decoding failed.')));
    });
    signal.throwIfAborted();
    return elapsed();
}

export function checkedDuration(milliseconds: number | undefined, reference?: number) {
    if (!milliseconds || milliseconds < 0 || !Number.isFinite(milliseconds) ||
        (reference && Math.abs(milliseconds - reference) > Math.min(3000, Math.max(150, reference * 0.02)))) {
        throw new Error('Audio duration does not match the full recording.');
    }
    return milliseconds;
}

/** Inspect the first audio stream without decoding the entire file. */
export async function probeAudio(filename: string, signal?: AbortSignal) {
    const probe = spawn(binary('ffprobe'), [
        ...input(), '-select_streams', 'a:0', '-show_entries', 'stream=index,codec_name,bit_rate,sample_rate,channels:format=duration,format_name',
        '-of', 'json', '-i', filename
    ], { windowsHide: true, signal, timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] });

    let output = '';
    probe.stdout.setEncoding('utf8').on('data', chunk => output += chunk);
    await new Promise<void>((resolve, reject) => {
        probe.once('error', reject);
        probe.once('close', code => code === 0 ? resolve() : reject(new Error('Cannot probe audio file.')));
    });

    const info: { streams?: { codec_name?: string; bit_rate?: string; sample_rate?: string; channels?: number }[]; format?: { duration?: string; format_name?: string } } = JSON.parse(output);
    const audio = info.streams?.[0];
    if (!audio) throw new Error('No audio stream found.');
    const seconds = Number(info.format?.duration);
    const bits = Number(audio.bit_rate);
    return { milliseconds: Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined,
        codec: audio.codec_name, sampleRate: Number(audio.sample_rate) || undefined, channels: audio.channels, format: info.format?.format_name,
        bitrate: Number.isFinite(bits) && bits > 0 ? Math.round(bits / 1000) : undefined };
}

export async function getDuration(filename: string, signal?: AbortSignal) {
    return (await probeAudio(filename, signal)).milliseconds;
}

export async function encodePreview(source: Readable, path: string, signal: AbortSignal, copy = false) {
    signal.throwIfAborted();
    const child = spawn(binary('ffmpeg'), [
        '-nostdin', '-n', ...input('pipe'), '-probesize', '65536', '-analyzeduration', '500000',
        '-i', 'pipe:0', '-map', '0:a:0', '-map_metadata', '-1', '-t', '30',
        ...(copy ? ['-c:a', 'copy'] : ['-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '128k']), path
    ], { windowsHide: true, signal, stdio: ['pipe', 'ignore', 'ignore'] });
    // FFmpeg closes stdin at 30 seconds. Only detach this branch of the transfer.
    const branch = new PassThrough();
    // Drain the branch even when stdin closes while the source waits for drain.
    const detach = () => {
        branch.unpipe(child.stdin);
        branch.resume();
    };
    child.stdin.on('error', detach);
    child.stdin.once('close', detach);
    child.on('error', detach);
    const closed = new Promise<number | null>(resolve => child.once('close', resolve));
    let failure: Error | undefined;
    const stop = (error: Error) => { failure = error; child.kill(); };
    source.once('error', stop);
    source.pipe(branch).pipe(child.stdin);
    const code = await closed;
    source.off('error', stop);
    source.unpipe(branch);
    signal.throwIfAborted();
    if (failure) throw failure;
    if (code !== 0) throw new Error('Cannot create a preview from this stream.');
    const milliseconds = await getDuration(path, signal);
    if (!milliseconds || milliseconds > 30100) throw new Error('Invalid preview duration.');
    return { path, milliseconds };
}

export function decode(source: string | Readable, seconds = 0) {
    const seek = ['-ss', String(seconds)];
    const args = typeof source === 'string'
        ? [...input(), ...seek, '-i', source]
        : [...input('pipe'), '-i', 'pipe:0', ...seek];
    const child = spawn(binary('ffmpeg'), [
        '-nostdin', ...args, '-map', '0:a:0', '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1'
    ], { windowsHide: true, stdio: 'pipe' });

    const stream = new PassThrough();
    if (typeof source === 'string') child.stdin.end();
    else pipeline(source, child.stdin).catch(error => stream.destroy(error));
    let message = '';
    child.stderr.setEncoding('utf8').on('data', chunk => message = (message + chunk).slice(-1024));
    child.stdout.pipe(stream, { end: false });
    child.stdout.on('error', error => stream.destroy(error));
    child.once('error', error => stream.destroy(error));
    stream.once('close', () => {
        if (typeof source !== 'string') source.destroy();
        if (child.exitCode === null && !child.killed) child.kill();
    });

    const closed = new Promise<void>(resolve => {
        child.once('close', code => {
            if (code === 0) stream.end();
            else stream.destroy(new Error(message.trim() || 'FFmpeg exited with code ' + code));
            resolve();
        });
    });

    return { stream, closed };
}
