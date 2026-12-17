import { stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { AudioUnavailableError, Melodicord } from 'melodicord';

const env = process.env;
const preview = process.argv.includes('--preview');
const debug = process.argv.includes('--debug');
const format = process.argv.find(arg => arg.startsWith('--format='))?.slice(9) || 'mp3';
const portableYtDlp = new URL(process.platform === 'win32' ? '../.cache/tools/yt-dlp.exe' : '../.cache/tools/yt-dlp', import.meta.url);
const portableInstalled = await stat(portableYtDlp).then(info => info.isFile(), () => false);
const executable = env.MELODICORD_YTDLP || (portableInstalled ? fileURLToPath(portableYtDlp) : 'yt-dlp');
const music = new Melodicord({ soundCloud: { executable, soundCloudCookies: env.MELODICORD_SOUNDCLOUD_COOKIES } });
const yt = music.soundCloud.ytDlp;

if (process.argv.includes('--update-yt-dlp')) {
    try { console.log('yt-dlp', (await yt.update()).version); }
    catch (error) { console.error(describe(error)); process.exitCode = 1; }
    process.exit(process.exitCode ?? 0);
}
const diagnose = process.argv.includes('--diagnose');
if (diagnose || process.argv.includes('--check-tools')) {
    for (const [name, bin, arg] of [
        ['yt-dlp', executable, '--version'],
        ['ffmpeg', env.MELODICORD_FFMPEG || 'ffmpeg', '-version'],
        ['ffprobe', env.MELODICORD_FFPROBE || 'ffprobe', '-version']
    ]) {
        const version = spawnSync(bin, [arg], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
        console.log(name + ': ' + (version.status === 0 ? version.stdout.trim().split(/\r?\n/,1)[0] : 'Check tool installation'));
        if (version.status !== 0) process.exitCode = 1;
    }
    if (!diagnose) process.exit(process.exitCode ?? 0);
}
if (diagnose) {
    try {
        const info = await yt.diagnose();
        console.log('yt-dlp extractors', info.extractors.join(', '));
        if (!['soundcloud', 'soundcloud:search'].every(name => info.extractors.includes(name))) {
            process.exitCode = 1;
        }
    } catch (error) {
        console.error(describe(error));
        process.exitCode = 1;
    }
    try {
        const tracks = await music.search('Gone Goose', { limit: 1, signal: AbortSignal.timeout(30000) });
        console.log('SoundCloud —', tracks.length ? 'Search succeeded' : 'No matches');
    } catch (error) {
        console.error(describe(error));
        process.exitCode = 1;
    }
    process.exit(process.exitCode ?? 0);
}

const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
// Windows consoles can inherit TERM=dumb, which disables readline editing.
if (terminal && process.platform === 'win32' && env.TERM === 'dumb') delete env.TERM;
const consoleInput = createInterface({ input: process.stdin, output: process.stdout, terminal });
const lines = consoleInput[Symbol.asyncIterator]();

function safe(value) {
    return String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 360);
}

async function ask(prompt) {
    if (terminal) {
        consoleInput.setPrompt(prompt);
        consoleInput.prompt(true);
    } else process.stdout.write(prompt);
    const line = await lines.next();
    return line.done ? '' : line.value.trim();
}

function describe(error) {
    const code = error?.cause?.code || error?.code;
    if (error instanceof AudioUnavailableError) return 'No suitable audio. ' + safe(error.message);
    if (error instanceof SyntaxError) return 'Invalid response.';
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'DNS lookup failed.';
    if (error?.name === 'TimeoutError' || /TIMEOUT|ETIMEDOUT/.test(code) || error?.code === 'TIMEOUT') {
        return 'SoundCloud request timed out. Check network connectivity and proxy settings.';
    }
    if (/CERT|TLS|SSL/.test(code)) return 'TLS verification failed.';
    if (error?.message === 'fetch failed' || /^E(?:CONN|NET|HOST)/.test(code)) return 'Network error. Check connectivity.';
    if (code === 'ENOENT') return error.syscall?.startsWith('spawn')
        ? 'Install ffmpeg and ffprobe.' : 'File or directory not found.';
    const message = safe(error?.message ?? error);
    return message.replace(/https?:\/\/\S+/gi, '[redacted]');
}

function trackLabel(track) {
    return [track.title, track.artists.map(artist => artist.name).join(', ') || '—',
        track.album || '—', track.duration || '—'].map(safe).join(' | ');
}

async function findTracks(input, signal) {
    const prefix = /^(album|playlist|artist):\s*/i.exec(input);
    const type = prefix?.[1].toLowerCase();
    const query = input.slice(prefix?.[0].length ?? 0);
    const options = { signal, limit: 8 };
    if (!type) return music.search(query, options);
    if (type === 'artist') {
        const artists = await music.searchArtists(query, options);
        artists.forEach((artist, i) => console.log(i + 1, safe(artist.name), '|', artist.trackCount ?? '—', 'tracks |', safe(artist.url)));
        if (!artists.length) return [];
        const artist = artists[Number(await ask('Artist number (0 for new search) > ')) - 1];
        if (!artist) return [];
        return music.artistTracks(artist.url, options);
    }
    const sets = type === 'album' ? await music.searchAlbums(query, options) : await music.searchPlaylists(query, options);
    sets.forEach((set, i) => console.log(i + 1, safe(set.title), '|', safe(set.author.name),
        '|', safe(set.releaseType || set.type), '|', set.releaseDate ?? '—', '|', set.trackCount, 'tracks |', safe(set.url)));
    if (!sets.length) return [];
    const set = sets[Number(await ask('Collection number (0 for new search) > ')) - 1];
    if (!set) return [];
    const page = set.trackCount > 20 ? Number(await ask('Page (1–' + Math.ceil(set.trackCount / 20) + ') > ')) : 1;
    if (!Number.isInteger(page) || page < 1 || page > Math.ceil(set.trackCount / 20)) return [];
    console.log('Loading', safe(set.title), '…');
    return music.collection(set.from, set.url, set.type, { signal, offset: (page - 1) * 20, limit: 20 });
}

console.log('SoundCloud • format', safe(format), '• preview', preview ? 'enabled' : 'disabled');
console.log('Enter a title, artist or SoundCloud track URL. Leave empty to exit.');
console.log('Try newlightchild - roman. Add --preview to save a separate clip.');
console.log('Browse with album: NEWLIGHTCHILD, playlist: NEWLIGHTCHILD or artist: smazzi.');

const startup = new AbortController();
if (terminal && music.soundCloud.warmup) {
    const signal = AbortSignal.any([startup.signal, AbortSignal.timeout(10000)]);
    void music.soundCloud.warmup(signal).catch(() => {});
}

let active;
consoleInput.on('SIGINT', () => {
    if (active) active.abort(new Error('Operation cancelled.'));
    else consoleInput.close();
});
try {
    for (;;) {
        console.log();
        const input = await ask('Search > ');
        if (!input) break;
        try {
            active = new AbortController();
            const start = performance.now();
            const tracks = await findTracks(input, active.signal);
            if (/^(album|playlist|artist):/i.test(input)) console.log('Tracks', tracks.length);
            else console.log('Found', tracks.length, 'in', Math.round(performance.now() - start), 'ms');
            if (!tracks.length) continue;
            tracks.forEach((track, i) => {
                const state = track.downloadAllowed ? 'publisher file' : track.downloadAccess === 'platform-button'
                    ? 'original' : track.streamStatus === 'protected' ? 'DRM protected'
                    : track.streamStatus === 'preview' ? 'preview only' : track.streamStatus === 'unknown'
                    ? 'unverified' : track.playbackAvailable ? 'stream' : 'audio unavailable';
                console.log(i + 1, trackLabel(track), '|', state);
                console.log('   ' + safe(track.url));
            });
            const index = Number(await ask('Track number (0 for new search) > ')) - 1;
            const track = tracks[index];
            if (!track) continue;
            if (track.license) console.log('License —', safe(track.license));
            console.log('Downloading…');
            let received = 0;
            const { signal } = active;
            const started = performance.now();
            const settings = {
                output: env.MELODICORD_OUTPUT || './downloads', format, metadata: format !== 'original', cover: format !== 'original',
                signal, onConflict: 'unique', preview,
                onPreview({ path, milliseconds }) {
                    console.log('Preview', Math.round(milliseconds / 1000), 's saved in',
                        ((performance.now() - started) / 1000).toFixed(2), 's —', safe(path));
                },
                onDebug({ provider, loader, status, message }) {
                    if (status === 'checking') received = 0;
                    const prefix = '[' + safe(provider) + '/' + safe(loader) + '] ';
                    if (loader === 'yt-dlp/stream' && status === 'formats') console.log(prefix + 'Stream ' + safe(message));
                    else if (status === 'failed' || debug) console.log(prefix + safe(message));
                },
                onTransfer(bytes) {
                    if (debug && bytes >= received + 1048576) {
                        received = bytes;
                        console.log('Received', Math.floor(bytes / 1048576), 'MiB');
                    }
                },
                onProgress(stage) {
                    if (stage === 'processing') console.log('Preparing', safe(format));
                    if (stage === 'processed' && format !== 'original') console.log('Writing tags and artwork…');
                    if (stage === 'verifying') console.log('Verifying output…');
                }
            };
            const file = await music.download(track, settings);
            if (file.preservedAudio) console.log('Audio preserved without re-encoding.');
            console.log('Saved', safe(file.path), safe(file.codec), file.milliseconds, 'ms');
            if (file.coverError) console.log('Artwork unavailable', safe(file.coverError));
            const tags = await music.metadata.read(file.path);
            console.log('Tags —', safe(tags.artist), safe(tags.title), safe(tags.album), safe(tags.releaseDate),
                'Artwork bytes —', tags.cover?.length ?? 0);

        } catch (error) {
            console.error('Operation failed', describe(error));
            console.log('Try another search.');
        } finally {
            active = undefined;
        }
    }
} finally {
    startup.abort();
    consoleInput.close();
    await music.dispose();
}
