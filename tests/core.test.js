const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { PassThrough, Readable } = require('node:stream');
const { once } = require('node:events');
const { Melodicord, Track } = require('melodicord');

test('core import and metadata do not load Discord or invent missing artists', async () => {
    const core = new Melodicord({
        metadataProviders: [{ async search(title) {
            return [{ title, from: 'test', milliseconds: 3661000 }];
        } }]
    });
    const [track] = await core.search('Example');
    assert.equal(track.duration, '1:01:01');
    assert.equal(track.author, undefined);
    await assert.rejects(core.getAudio(track), /No audio provider/);
    assert.ok(!Object.keys(require.cache).some(path => /discord\.js|@discordjs/.test(path)));
});

test('stream cache shares work, releases once per user and removes partial files', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'melodicord-cache-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const track = new Track({ title: '../track', from: 'test' });
    let calls = 0;
    const source = {
        source: 'test', id: '../../file', async open() {
            calls++;
            return Readable.from(['audio']);
        }
    };
    const core = new Melodicord({ downloadDir: dir, audioProviders: [{ async resolve() { return source; } }] });
    const [a, b] = await Promise.all([core.getAudio(track), core.getAudio(track)]);
    assert.equal(calls, 1);
    assert.equal(a.filename, b.filename);
    await a.release();
    await a.release();
    assert.equal((await readdir(dir)).length, 1);
    await b.release();
    assert.deepEqual(await readdir(dir), []);

    const stream = new PassThrough();
    source.open = async () => stream;
    const controller = new AbortController();
    const pending = core.getAudio(track, controller.signal);
    await once(stream, 'resume');
    stream.write('incomplete');
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.ok(stream.destroyed);
    assert.deepEqual(await readdir(dir), []);
});
