const mediaTest = require('./media');
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtemp, rm, readdir, readFile } = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { Melodicord, ProviderError, Playlists } = require('melodicord');

async function fixture(t) {
    const dir = await mkdtemp(join(tmpdir(), 'melodicord-sdk-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'original.mp3');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=2', path]);
    return { dir, path, output: join(dir, 'output') };
}

test('registry state, aliases, concurrency, field search, pagination, collection hooks and isolated instances', async () => {
    assert.throws(() => new Melodicord({ storage: { unknown: true } }), { code: 'UNKNOWN_OPTION' });
    const music = new Melodicord({ soundCloud: false });
    const second = new Melodicord({ soundCloud: false });
    const titles = ['B', 'A', 'A (Remix)'];
    let concurrent = 0;
    let peak = 0;
    for (const name of ['itunes', 'custom']) {
        const rows = titles.map((title, i) => ({ id: String(i), from: name, title, album: 'Sky', artists: [{ name: 'Band' }] }));
        music.providers.register({ name, capabilities: ['search', 'album'], async check() { return true; },
            async collection() { return rows; }, async similar() { return rows.slice(1); },
            async search() {
                peak = Math.max(peak, ++concurrent);
                await delay(10);
                concurrent--;
                return rows;
            } });
    }
    const selected = await music.search('all: Sky', { field: 'album', sort: 'title', original: true, limit: 2, page: 2 });
    assert.equal(peak, 2);
    assert.deepEqual(selected.map(t => t.title), ['B', 'B']);
    assert.equal((await music.details('itunes:Band', { field: 'artist' })).from, 'itunes');
    assert.equal((await music.similar(selected[0])).length, 2);
    assert.equal((await music.collection('custom', '1', 'album')).length, 3);
    music.providers.configure('custom', { priority: 2 });
    assert.equal((await music.details('id:1')).from, 'custom');
    music.providers.disable('itunes');
    await assert.rejects(music.search('itunes:Band'), { code: 'PROVIDER_UNAVAILABLE' });
    music.providers.enable('itunes');
    assert.ok(await music.providers.check('itunes'));
    music.providers.remove('itunes');
    assert.equal(second.providers.list().length, 0);
    music.providers.register({ name: 'down', async search() { throw Error('HTTP 429 token=private-value'); } });
    await assert.rejects(music.search('title', { source: 'down' }), e =>
        e instanceof ProviderError && e.code === 'RATE_LIMIT' && !e.message.includes('private-value'));
    music.providers.register({ name: 'timeout', search: () => delay(100).then(() => []) }, { timeout: 10 });
    await assert.rejects(music.search('title', { source: 'timeout' }), { code: 'TIMEOUT' });
    await music.dispose();
    await assert.rejects(music.search('x'), { code: 'DISPOSED' });
    await second.dispose();
});

mediaTest('batch downloads coalesce, cache reuse checks the target, storage stays scoped and events report progress', async t => {
    const { output, path } = await fixture(t);
    const client = new Melodicord({ soundCloud: false, storage: { directory: output } });
    let opens = 0;
    client.providers.register({ name: 'catalog', async search() {
        return [{ title: 'Star', from: 'catalog', id: 'song', milliseconds: 2000 }];
    }, async resolve() {
        return { source: 'catalog', id: 'song', async open() { opens++; return createReadStream(path); } };
    } });
    const events = [];
    for (const name of ['search:start', 'download:progress', 'download:complete', 'cache:hit', 'file:deleted']) {
        client.on(name, () => events.push(name));
    }
    const [a, b] = await client.downloadMany(['id:song', 'id:song'], { reuse: true, preview: true });
    assert.equal(a.path, b.path);
    assert.ok(a.preview);
    await client.download('id:song', { reuse: true, preview: true });
    assert.equal(opens, 1);
    await client.files.delete(a.path);
    assert.ok(events.includes('cache:hit') && events.includes('download:progress') && events.includes('file:deleted'));
    const next = await client.download('id:song', { reuse: true, preview: true });
    assert.equal(opens, 2);
    assert.notEqual(next.preview.path, a.preview.path);
    assert.ok(await client.files.exists(a.preview.path));
    await assert.rejects(client.download('id:song', { filename: '../escape' }), { code: 'INVALID_NAME' });
    await client.dispose();
    assert.ok((await readFile(next.path)).length);
});

mediaTest('external import, local metadata, playlist interchange, TTL and temporary disposal', async t => {
    const { output, path, dir } = await fixture(t);
    const client = new Melodicord({ localDir: output, storage: { directory: output, strategy: 'ttl', ttl: 150 } });
    await client.initialize();
    await client.tracks.import(path);
    await client.tracks.duplicate('original.mp3', 'original (preview).mp3');
    const matches = await client.search('local: original');
    assert.deepEqual(matches.map(track => track.id), ['original.mp3']);
    await client.tracks.delete('original (preview).mp3');
    await client.tracks.update('original.mp3', { artist: 'Band', title: 'A, "song"', isrc: 'GBABC1234567' });
    const [track] = await client.search('isrc:GBABC1234567', { source: 'local' });
    assert.equal(track.title, 'A, "song"');
    const { id } = client.playlists.create('Example', [track, track]);
    for (const format of ['json', 'csv', 'm3u8', 'm3u']) {
        const copy = new Playlists().import(client.playlists.export(id, format), format);
        assert.deepEqual(copy.tracks.map(item => item.title), [track.title, track.title]);
    }
    client.playlists.removeTrack(id, 1);
    // Keep the TTL independent of ffprobe startup time on slower machines.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const [saved] = await client.playlists.download(id, { filename: 'saved' });
    assert.equal((await client.tracks.find('Band')).length, 2);
    assert.ok(await client.files.exists(saved.path));
    const deleted = once(client, 'file:deleted', { signal: AbortSignal.timeout(5000) });
    t.mock.timers.tick(150);
    await deleted;
    t.mock.timers.reset();
    assert.equal(await client.files.exists(saved.path), false);
    await client.dispose();
    const temporary = new Melodicord({ localDir: dir, storage: { directory: output, strategy: 'temporary' } });
    await temporary.download('original.mp3', { filename: 'discard' });
    await temporary.dispose();
    assert.deepEqual(await readdir(output), ['original.mp3']);
});
