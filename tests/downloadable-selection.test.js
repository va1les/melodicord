const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtemp, readdir, readFile, rm } = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { Melodicord, Track, DownloadError } = require('melodicord');

test('automatic export reports failures, rejects short audio and ambiguous alternatives, then verifies the original', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'melodicord-fallback-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const cache = join(dir, 'cache');
    const output = join(dir, 'out');
    const track = new Track({ from: 'main', id: 'song', title: 'Star', artists: [{ name: 'Group' }], milliseconds: 2000 });
    for (const seconds of [1, 2]) {
        execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=' + seconds, join(dir, seconds + '.flac')]);
    }
    const main = {
        name: 'main', loaders: () => [
            { name: 'first', async resolve() { throw new Error('HTTP 403'); } },
            { name: 'second', async resolve() {
                return { source: 'main', id: 'song', async open() { return createReadStream(join(dir, '1.flac')); } };
            } }
        ]
    };
    const fallback = {
        name: 'other', async search() {
            const song = { ...track, id: 'full', from: 'other' };
            return [{ ...song, id: 'mix', version: 'slowed' }, song];
        },
        async resolve(item) {
            assert.equal(item.id, 'full');
            return { source: 'other', id: item.id, filename: join(dir, '2.flac') };
        }
    };
    const ambiguous = { ...fallback, name: 'uncertain', async search() {
        return ['one', 'two'].map(id => ({ ...track, from: this.name, id }));
    } };
    const m = new Melodicord({ downloadDir: cache, metadataProviders: [ambiguous, fallback],
        audioProviders: [main, ambiguous, fallback] });
    const settings = { output, format: 'original' };
    await assert.rejects(m.download(track, { ...settings, fallback: false }), error =>
        error instanceof DownloadError && error.errors.length === 2 && /403/.test(error.message));
    const file = await m.download(track, settings);
    assert.deepEqual(file.attempts.filter(a => a.status === 'failed').map(a => a.loader), ['first', 'second', 'search']);
    assert.equal(file.audio.source, 'other');
    assert.equal(file.format, 'flac');
    assert.deepEqual(await readFile(file.path), await readFile(join(dir, '2.flac')));
    assert.deepEqual(await readdir(cache), []);
});

test('discovery keeps exact offers, excludes a remix, rejects forged offers and never falls back on a selected download', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'melodicord-bound-export-'));
    try {
        const input = join(dir, 'song.mp3');
        const output = join(dir, 'saved');
        execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
            '-c:a', 'libmp3lame', input], { windowsHide: true });
        const recording = { title: 'Rider', artists: [{ name: 'Example Artist' }], isrc: 'GBABC1234567', milliseconds: 1000 };
        const providers = [];
        const metadata = { name: 'catalog', async search() { return [{ ...recording, from: this.name, id: 'm', downloadAllowed: false }]; } };
        const failing = { name: 'offline', async search() { throw new Error('test outage'); } };
        let allowSecond = true;
        let firstResolves = 0;
        for (const [name, title, version] of [['first', 'Rider'], ['second', 'Rider'], ['remixer', 'Rider (Remix)', 'remix']]) {
            providers.push({
                name,
                async search() { return [{ ...recording, title, version, id: name, from: name, downloadAllowed: true,
                    audio: { source: name, id: name } }]; },
                async resolve(track) {
                    if (track.ids[name] !== name || (name === 'second' && !allowSecond)) return;
                    if (name === 'first') firstResolves++;
                    return { source: name, id: name, filename: input };
                }
            });
        }
        const engine = new Melodicord({ metadataProviders: [metadata, failing, ...providers], audioProviders: providers });
        const results = await engine.searchDownloadable('Example Artist - Rider', { limit: 5 });
        const original = results.find(item => item.track.title === 'Rider' && item.offers.length);
        const remix = results.find(item => item.track.title === 'Rider (Remix)');
        assert.deepEqual(original.offers.map(offer => offer.source).sort(), ['first', 'second']);
        assert.deepEqual(remix.offers.map(offer => offer.source), ['remixer']);
        assert.ok(results.errors.some(error => error.provider === 'offline'));

        const second = original.offers.find(offer => offer.source === 'second');
        const calls = firstResolves;
        await assert.rejects(engine.downloadOffer({ ...second }, { output }), /offer|select|unavailable/i);
        allowSecond = false;
        await assert.rejects(engine.downloadOffer(second, { output }), /offer|select|unavailable/i);
        assert.equal(firstResolves, calls);
        allowSecond = true;
        const result = await engine.downloadOffer(second, { output, verifyDuration: true });
        assert.equal(result.audio.source, 'second');
        assert.equal((await readdir(output)).length, 1);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
