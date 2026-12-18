import { channel } from 'node:diagnostics_channel';
import childProcess from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import fs, { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Melodicord, Track } from './dist/index.js';

const queries = ['ben bohmer beyond beliefs', 'nils frahm says', 'kiasmos looped'];
const args = process.argv.slice(2);
const fixtures = args.includes('--fixtures');
const network = !fixtures && process.env.MELODICORD_NETWORK === '1';
const code = error => typeof error.code === 'string' ? error.code : error.name;
const rounds = Number(args[0]?.startsWith('--') ? 5 : args[0] ?? 5);
const builds = { current: Melodicord };
if (args[1] && !args[1].startsWith('--')) builds.baseline = (await import(args[1])).Melodicord;
const executable = process.env.MELODICORD_YTDLP || (existsSync('.cache/tools/yt-dlp.exe')
    ? resolve('.cache/tools/yt-dlp.exe') : 'yt-dlp');
const now = () => performance.now();
const round = value => Math.round(value * 10) / 10;
const root = await mkdtemp(join(tmpdir(), 'melodicord-speed-'));
const source = join(root, 'control.mp3');
const field = 'https://soundcloud.com/charlie_grant/field-recording-birds';
const original = childProcess.spawn;
let metrics, limited = false;

// Exercise the two parsers with identical synthetic records and no artificial latency.
function catalog(q) {
    const records = Array.from({ length: 8 }, (_, index) => {
        const id = 100 + 10 * queries.indexOf(q) + index;
        return { id, title: q + ' ' + id, public: true, user: { username: 'Fixture' },
            duration: 210000, permalink_url: 'https://soundcloud.com/fixture/' + id };
    });
    const links = records.map(row => '<h2><a href="/fixture/' + row.id + '"></a></h2>').join('');
    const pages = new Map(records.map(data => [data.permalink_url, Buffer.from(('<script>window.__sc_hydration=' +
        JSON.stringify([{ hydratable: 'sound', data }]) + ';</script>').padEnd(96 * 1024))]));
    return url => {
        const { hostname, pathname } = new URL(url);
        if (pathname === '/') return new Response('<script src="https://a-v2.sndcdn.com/test.js"></script>');
        if (hostname === 'a-v2.sndcdn.com') return new Response('client_id:"' + 'x'.repeat(32) + '"');
        if (pathname === '/search/tracks') return Response.json({ collection: records });
        if (pathname === '/search/sounds') return new Response(links);
        const body = pages.get(url);
        if (!body) throw new Error('Unknown fixture.');
        let offset = 0;
        return new Response(new ReadableStream({
            pull(controller) {
                controller.enqueue(body.subarray(offset, offset += 16384));
                if (offset >= body.length) controller.close();
            }
        }));
    };
}

const mediaHost = host => host?.endsWith('.media-streaming.soundcloud.cloud') ||
    (host?.endsWith('.sndcdn.com') && host !== 'a-v2.sndcdn.com');
const connections = channel('undici:client:connected');
const connected = ({ connectParams }) => {
    if (metrics && mediaHost(connectParams.hostname)) metrics.mediaConnections++;
};
connections.subscribe(connected);

function reset() {
    metrics = { mediaConnections: 0, mediaMs: [], calls: 0, api: 0, cdn: 0, failures: 0, htmlBytes: 0, trackBytes: 0, bytes: 0, ffmpeg: 0, ffprobe: 0, decodes: 0, ytDlp: 0 };
}

// Count only the SDK's HTTP transport. Child process arguments and URLs stay private.
async function request(url, init, replay) {
    if (!network && !replay) throw new Error('Network disabled.');
    const m = metrics;
    m.calls++;
    const host = new URL(url).hostname;
    const start = now();
    if (host === 'api-v2.soundcloud.com') m.api++;
    if (host.endsWith('.sndcdn.com') || host.endsWith('.media-streaming.soundcloud.cloud')) m.cdn++;
    try {
        const response = replay ? replay(url) : await fetch(url, init);
        if (!response.ok) m.failures++;
        if (response.status === 429) limited = true;
        if (response.body) {
            const reader = response.body.getReader.bind(response.body);
            response.body.getReader = () => {
                const stream = reader();
                const read = stream.read.bind(stream);
                stream.read = async () => {
                    const chunk = await read();
                    const size = chunk.value?.length ?? 0;
                    if (chunk.done && mediaHost(host)) m.mediaMs.push(round(now() - start));
                    m.bytes += size;
                    if (url.startsWith('https://soundcloud.com/')) m.htmlBytes += size;
                    if (/^https:\/\/soundcloud\.com\/(?!search\/)[\w-]+\/[\w-]+$/.test(url)) m.trackBytes += size;
                    return chunk;
                };
                return stream;
            };
        }
        return response;
    } catch (error) {
        m.failures++;
        throw error;
    }
}

childProcess.spawn = function (file, argv, ...rest) {
    const name = basename(file).replace(/\.exe$/i, '');
    if (name === 'ffmpeg') {
        metrics.ffmpeg++;
        if (argv.includes('null') && argv.includes('-progress')) metrics.decodes++;
    } else if (name === 'ffprobe') metrics.ffprobe++;
    else if (file === executable || argv.includes('yt_dlp')) metrics.ytDlp++;
    return original.call(this, file, argv, ...rest);
};

function report(row) {
    console.log(JSON.stringify({ platform: process.platform, ...row, ...metrics }));
    if (limited) throw new Error('Rate limited. Stop the benchmark.');
}

async function measure(Client, build, q, series) {
    const replay = fixtures ? catalog(q) : undefined;
    const sdk = new Client({ tools: { ytDlp: executable }, soundCloud: { timeout: 8000,
        fetch: (url, init) => request(url, init, replay),
        ...(args.includes('--html') && Client.prototype.warmup ? { api: false } : {}) } });
    try {
        if (args.includes('--warm-api') && sdk.soundCloud?.warmup) {
            reset();
            await sdk.soundCloud.warmup(AbortSignal.timeout(8000));
        }
        for (const run of [1, 2]) {
            reset();
            const start = now();
            let rows, error;
            try {
                rows = await sdk.search(q, { source: 'soundcloud', limit: 8, sort: 'relevance',
                    signal: AbortSignal.timeout(8000) });
            } catch (e) { error = code(e); }
            report({ build, q, series, run, fixtures, warmApi: args.includes('--warm-api'), html: args.includes('--html'),
                ms: round(now() - start), ids: rows?.map(t => t.id), error });
            if (error) break;
        }
    } finally { await sdk.dispose(); }
}

async function download(Client, build, series, remote) {
    const kind = remote ? 'stream' : 'fixture';
    const sdk = new Client({ downloadDir: join(root, 'staging'), storage: { directory: root },
        ...(remote ? { soundCloud: { fetch: request, executable, ...(args.includes('--native') && Client.prototype.preview ? { native: true } : {}) } } : { audioProviders: [{
            name: 'fixture', async resolve() {
                return { source: 'fixture', id: '1', async open() { return createReadStream(source); } };
            }
        }] }) });
    reset();
    const signal = AbortSignal.timeout(90000);
    const started = now();
    const format = process.env.MELODICORD_BENCH_FORMAT || 'mp3';
    const row = { build, series, kind, format };
    const times = {};
    let start;
    const mark = name => { times[name] = now(); };
    const link = fs.link;
    fs.link = (...params) => {
        if (times.verifying) mark('publish');
        return link(...params);
    };
    const transfer = sdk.downloader.downloadTrack.bind(sdk.downloader);
    sdk.downloader.downloadTrack = async (...params) => {
        mark('transfer');
        const result = await transfer(...params);
        mark('validate');
        return result;
    };
    try {
        const track = remote ? await sdk.details(field, { signal }) :
            new Track({ from: kind, id: '1', title: 'Control', milliseconds: 210000 });
        if (remote && (track.id !== '24523095' || track.license !== 'cc-by')) throw new Error('Control changed.');
        row.lookup = round(now() - started);
        row.lookupCalls = metrics.calls;
        reset();
        start = now();
        if (remote && args.includes('--preview')) {
            if (!sdk.preview) throw new Error('Standalone preview unavailable.');
            row.kind = 'preview';
            row.format = format === 'auto' ? 'auto' : 'mp3';
            const previewFormat = row.format;
            const clip = await sdk.preview(track, { signal, previewFormat });
            row.ms = round(now() - start);
            row.duration = clip.milliseconds;
            const cached = now();
            const calls = metrics.calls;
            await sdk.preview(track, { signal, previewFormat });
            row.repeat = round(now() - cached);
            row.repeatCalls = metrics.calls - calls;
        } else {
            const file = await sdk.download(track, { format, signal, fallback: false, onConflict: 'unique',
                onDebug: e => { if (e.status === 'checking') mark('resolve'); },
                onTransfer: () => { row.firstByte ??= round(now() - start); },
                onProgress: stage => { mark(stage); if (stage === 'downloaded') row.downloaded = round(now() - start); } });
            row.ms = round(now() - start);
            row.duration = file.milliseconds;
            row.copy = file.preservedAudio;
            const elapsed = (a, b) => round(times[b] - times[a]);
            row.resolve = elapsed('resolve', 'transfer');
            row.transfer = elapsed('transfer', 'validate');
            row.validate = round(elapsed('validate', 'downloaded') + elapsed('verifying', 'publish'));
            row.encode = elapsed('processing', 'processed');
            row.save = round(elapsed('processed', 'verifying') + elapsed('publish', 'saved'));
            await rm(file.path);
        }
    } catch (e) {
        row.error = code(e);
        row.ms = round(now() - (start ?? started));
    } finally {
        fs.link = link;
        await sdk.dispose();
    }
    report(row);
}

async function playback(Client, build) {
    const sdk = new Client({ soundCloud: { executable, fetch: request } });
    try {
        reset();
        const track = await sdk.details(field);
        if (track.id !== '24523095' || track.license !== 'cc-by' || track.streamStatus !== 'candidate') {
            throw new Error('Playback control unavailable.');
        }
        for (let series = 1; series <= rounds; series++) {
            reset();
            const row = { build, series, kind: 'playback', received: 0 };
            const start = now();
            try {
                const stream = await sdk.getPlayback(track, AbortSignal.timeout(30000));
                for await (const chunk of stream) {
                    row.firstByte ??= round(now() - start);
                    row.received += chunk.byteLength;
                }
            } catch (e) { row.error = code(e); }
            report({ ...row, ms: round(now() - start) });
            if (row.error) break;
            await delay(1400);
        }
    } finally { await sdk.dispose(); }
}

async function catalogSearch(Client, build, series) {
    const sdk = new Client({ soundCloud: { fetch: request } });
    try {
        reset();
        await sdk.warmup();
        for (const [flag, method] of [['--artists', 'searchArtists'], ['--albums', 'searchAlbums']]) {
            if (!args.includes(flag)) continue;
            reset();
            const start = now();
            const row = { build, series, method };
            try {
                const results = await sdk[method]('PHARAOH', { limit: 5, signal: AbortSignal.timeout(15000) });
                row.count = results.length;
            } catch (e) { row.error = code(e); }
            report({ ...row, ms: round(now() - start) });
        }
    } finally { await sdk.dispose(); }
}

try {
    const playbackOnly = args.includes('--playback');
    const catalogOnly = args.includes('--artists') || args.includes('--albums');
    const mediaOnly = args.includes('--native') || args.includes('--preview');
    if ((catalogOnly || mediaOnly || playbackOnly) && !network) throw new Error('Set MELODICORD_NETWORK=1 for live modes.');
    if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw new Error('Use 1 to 10 rounds.');
    if (playbackOnly) {
        const order = Object.entries(builds);
        if (args.includes('--baseline-first')) order.reverse();
        for (const [build, Client] of order) await playback(Client, build);
    }
    if (!playbackOnly && !catalogOnly && !mediaOnly && !args.includes('--search-only')) {
        childProcess.execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=210',
            '-c:a', 'libmp3lame', '-b:a', '128k', source], { windowsHide: true });
    }
    for (let series = 1; !playbackOnly && series <= rounds; series++) {
        const order = Object.entries(builds);
        if ((series % 2 === 0) !== args.includes('--baseline-first')) order.reverse();
        if (catalogOnly || mediaOnly) {
            for (const [build, Client] of order) {
                if (catalogOnly) await catalogSearch(Client, build, series);
                if (mediaOnly) await download(Client, build, series, true);
                await delay(1200);
            }
            continue;
        }
        if ((network || fixtures) && !args.includes('--download-only')) {
            for (const q of queries) for (const [build, Client] of order) {
                await measure(Client, build, q, series);
                if (network) await delay(1200);
            }
        }
        if (!args.includes('--search-only')) for (const [build, Client] of order) {
            await download(Client, build, series, false);
            if (network && args.includes('--download')) {
                await download(Client, build, series, true);
                await delay(1200);
            }
        }
    }
} finally {
    connections.unsubscribe(connected);
    childProcess.spawn = original;
    await rm(root, { recursive: true, force: true });
}
