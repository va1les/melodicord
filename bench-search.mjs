import childProcess from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Melodicord, Track } from './dist/index.js';

const network = process.env.MELODICORD_NETWORK === '1';
const queries = ['ben bohmer beyond beliefs', 'nils frahm says', 'kiasmos looped'];
const args = process.argv.slice(2);
const rounds = Number(args[0] ?? 5);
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

function reset() {
    metrics = { calls: 0, failures: 0, htmlBytes: 0, bytes: 0, ffmpeg: 0, ffprobe: 0, decodes: 0, ytDlp: 0 };
}

// Count only the SDK's HTTP transport. Child process arguments and URLs stay private.
async function request(url, init) {
    if (!network) throw new Error('Network disabled.');
    const m = metrics;
    m.calls++;
    try {
        const response = await fetch(url, init);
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
                    m.bytes += size;
                    if (url.startsWith('https://soundcloud.com/')) m.htmlBytes += size;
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
    const sdk = new Client({ tools: { ytDlp: executable }, soundCloud: { timeout: 8000, fetch: request,
        ...(args.includes('--html') ? { api: false } : {}) } });
    try {
        for (const run of [1, 2]) {
            reset();
            const start = now();
            let rows, error;
            try {
                rows = await sdk.search(q, { source: 'soundcloud', limit: 8, sort: 'relevance',
                    signal: AbortSignal.timeout(8000) });
            } catch (e) { error = e.code ?? e.name; }
            report({ build, q, series, run, ms: round(now() - start), ids: rows?.map(t => t.id), error });
            if (error) break;
        }
    } finally { await sdk.dispose(); }
}

async function download(Client, build, series, remote) {
    const kind = remote ? 'stream' : 'fixture';
    const sdk = new Client({ downloadDir: join(root, 'staging'), storage: { directory: root },
        ...(remote ? { soundCloud: { fetch: request, executable } } : { audioProviders: [{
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
        const file = await sdk.download(track, { format, signal, fallback: false, onConflict: 'unique',
            onDebug: e => { if (e.status === 'checking') mark('resolve'); },
            onProgress: stage => mark(stage) });
        row.ms = round(now() - start);
        row.duration = file.milliseconds;
        row.copy = file.preservedAudio;
        const elapsed = (a, b) => round(times[b] - times[a]);
        row.resolve = elapsed('resolve', 'transfer');
        row.transfer = elapsed('transfer', 'validate');
        row.validate = elapsed('validate', 'downloaded') + elapsed('verifying', 'saved');
        row.encode = elapsed('processing', 'processed');
        row.save = elapsed('processed', 'verifying');
        await rm(file.path);
    } catch (e) {
        row.error = e.code ?? e.name;
        row.ms = round(now() - (start ?? started));
    } finally { await sdk.dispose(); }
    report(row);
}

try {
    if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw new Error('Use 1 to 10 rounds.');
    if (!args.includes('--search-only')) {
        childProcess.execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=210',
            '-c:a', 'libmp3lame', '-b:a', '128k', source], { windowsHide: true });
    }
    for (let series = 1; series <= rounds; series++) {
        const order = Object.entries(builds);
        if ((series % 2 === 0) !== args.includes('--baseline-first')) order.reverse();
        if (network && !args.includes('--download-only')) {
            for (const q of queries) for (const [build, Client] of order) {
                await measure(Client, build, q, series);
                await delay(1200);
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
    childProcess.spawn = original;
    await rm(root, { recursive: true, force: true });
}
