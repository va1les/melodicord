import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { Melodicord } from './dist/index.js';

const queries = ['ben bohmer beyond beliefs', 'nils frahm says', 'kiasmos looped'];
const rounds = Number(process.argv[2] ?? 1);
const builds = { current: Melodicord };
if (process.argv[3]) builds.baseline = (await import(process.argv[3])).Melodicord;
const now = () => performance.now();
const round = value => Math.round(value * 10) / 10;

async function measure(Client, build, q, series) {
    let calls = 0, active = 0, peak = 0, failures = 0, linksEnd, parsing = 0;
    const starts = [];
    const received = new Map();
    const sdk = new Client({ soundCloud: { timeout: 8000, async fetch(url, init) {
        calls++;
        if (!url.includes('/search/')) starts.push(now());
        try {
            const response = await fetch(url, init);
            if (!response.ok) failures++;
            if (response.status === 429) rateLimited = true;
            return response;
        } catch (error) {
            failures++;
            throw error;
        }
    } } });
    // Instrument only this benchmark instance. Parse time starts after the HTML body is read.
    const sc = sdk.soundCloud;
    const { page, links, info } = sc;
    sc.page = async (...args) => {
        active++;
        peak = Math.max(peak, active);
        try {
            const html = await page.apply(sc, args);
            received.set(args[0], now());
            return html;
        } finally { active--; }
    };
    sc.links = async (...args) => {
        const items = await links.apply(sc, args);
        linksEnd = now();
        return items;
    };
    sc.info = async (...args) => {
        const item = await info.apply(sc, args);
        const end = received.get(args[0]);
        if (end) parsing += now() - end;
        return item;
    };
    try {
        await sdk.initialize();
        for (const run of [1, 2]) {
            calls = peak = failures = parsing = starts.length = 0;
            received.clear();
            linksEnd = undefined;
            const start = now();
            let rows, error;
            try {
                rows = await sdk.search(q, { source: 'soundcloud', limit: 8, sort: 'relevance',
                    signal: AbortSignal.timeout(8000) });
            } catch (e) { error = e.code ?? e.name; }
            const end = now();
            const wait = starts.map(time => Math.max(0, time - (linksEnd ?? time)));
            console.log(JSON.stringify({ series, build, q, run, ms: round(end - start), calls, failures, peak,
                links: linksEnd && round(linksEnd - start), metadata: linksEnd && round(end - linksEnd),
                queue: round(Math.max(0, ...wait)), parse: round(parsing), error,
                ids: rows?.map(track => track.id), count: rows?.length }));
            if (rateLimited) throw new Error('Rate limited. Stop the benchmark.');
        }
    } finally { await sdk.dispose(); }
}

let rateLimited = false;
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw new Error('Use 1 to 10 rounds.');
for (let series = 1; series <= rounds; series++) {
    for (const q of queries) {
        const order = Object.entries(builds);
        if ((series % 2 === 0) !== process.argv.includes('--baseline-first')) order.reverse();
        for (const [build, Client] of order) {
            await measure(Client, build, q, series);
            await delay(1200);
        }
    }
}
