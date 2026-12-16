import { spawn } from 'node:child_process';
import { PassThrough, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const input = (protocol = 'file') => ['-v', 'error', '-protocol_whitelist', protocol, '-format_whitelist',
    'aac,aiff,asf,flac,matroska,webm,mov,mp3,ogg,wav'];

export async function encodeMP3(filename: string, output: string, bitrate: number, maxBytes: number, signal: AbortSignal, strict = false, copy = false) {
    signal.throwIfAborted();
    const child = spawn(process.env.MELODICORD_FFMPEG || 'ffmpeg', [
        '-nostdin', '-n', ...input(), ...(strict ? ['-xerror'] : []), '-i', filename, '-map', '0:a:0', '-map_metadata', '-1',
        '-c:a', ...(copy ? ['copy'] : ['libmp3lame', '-b:a', bitrate + 'k']), '-id3v2_version', '4',
        '-fs', String(maxBytes + 1), '-f', 'mp3', output
    ], { windowsHide: true, signal, stdio: ['ignore', 'ignore', 'pipe'] });

    let message = '';
    let failure: Error | undefined;
    child.stderr.setEncoding('utf8').on('data', chunk => message = (message + chunk).slice(-1024));
    await new Promise<void>((resolve, reject) => {
        child.on('error', error => failure = error);
        child.once('close', code => {
            if (signal.aborted) reject(signal.reason);
            else if (failure || code !== 0) reject(failure ?? new Error(message.trim() || 'MP3 conversion failed.'));
            else resolve();
        });
    });
}

export async function probeAudio(filename: string, signal?: AbortSignal) {
    const probe = spawn(process.env.MELODICORD_FFPROBE || 'ffprobe', [
        ...input(), '-select_streams', 'a:0', '-show_entries', 'stream=index,codec_name,bit_rate:format=duration,format_name',
        '-of', 'json', '-i', filename
    ], { windowsHide: true, signal, timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] });

    let output = '';
    probe.stdout.setEncoding('utf8').on('data', chunk => output += chunk);
    await new Promise<void>((resolve, reject) => {
        probe.once('error', reject);
        probe.once('close', code => code === 0 ? resolve() : reject(new Error('Cannot probe audio file.')));
    });

    const info: { streams?: { codec_name?: string; bit_rate?: string }[]; format?: { duration?: string; format_name?: string } } = JSON.parse(output);
    const audio = info.streams?.[0];
    if (!audio) throw new Error('No audio stream found.');
    const seconds = Number(info.format?.duration);
    const bits = Number(audio.bit_rate);
    return { milliseconds: Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined,
        codec: audio.codec_name, format: info.format?.format_name,
        bitrate: Number.isFinite(bits) && bits > 0 ? Math.round(bits / 1000) : undefined };
}

export async function getDuration(filename: string, signal?: AbortSignal) {
    return (await probeAudio(filename, signal)).milliseconds;
}

export function decode(source: string | Readable, seconds = 0) {
    const seek = ['-ss', String(seconds)];
    const args = typeof source === 'string'
        ? [...input(), ...seek, '-i', source]
        : [...input('pipe'), '-i', 'pipe:0', ...seek];
    const child = spawn(process.env.MELODICORD_FFMPEG || 'ffmpeg', [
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
