const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, rm, symlink, rename } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { TaskQueue, Cache, Files, Logger } = require('melodicord');

test('priority, pending cancellation, retry and shared task key', async () => {
    const queue = new TaskQueue(1);
    queue.pause();
    const order = [];
    const a = queue.add(async () => order.push(1), { key: 'first' });
    assert.equal(queue.add(async () => order.push(4), { key: 'first' }).result, a.result);
    const b = queue.add(async () => {
        if (!order.length) { order.push(0); throw Error('retry'); }
        order.push(2);
    }, { priority: 2, retries: 1 });
    const c = queue.add(async () => order.push(3));
    queue.cancel(c.id);
    await assert.rejects(c.result, { name: 'AbortError' });
    queue.resume();
    await Promise.all([a.result, b.result]);
    assert.deepEqual(order, [0, 2, 1]);
    assert.equal(queue.get(b.id).attempts, 2);
    await queue.dispose();
});

test('LRU boundaries, isolation, expiry and log redaction', async () => {
    const cache = new Cache({ maxEntries: 2, disabled: ['audio'] });
    cache.set('a', { title: 'original' });
    cache.set('b', 2);
    cache.get('a').title = 'mutated';
    cache.set('c', 3, 'search', 10);
    assert.equal(cache.get('a').title, 'original');
    assert.equal(cache.has('b'), false);
    assert.equal(cache.set('audio', 1, 'audio'), false);
    await delay(25);
    assert.equal(cache.has('c', 'search'), false);
    const entries = [];
    new Logger({ level: 'info', write: e => entries.push(e) }).log('info', 'token=fixture https://example.test/fixture');
    assert.ok(!JSON.stringify(entries).includes('fixture'));
});

test('managed files reject traversal and links, protect unrelated data and detect copies', async t => {
    const root = await mkdtemp(join(tmpdir(), 'melodicord-files-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const directory = join(root, 'music');
    await mkdir(directory);
    const files = new Files(directory);
    await writeFile(join(directory, 'song.mp3'), 'data');
    await symlink(root, join(directory, 'outside'), 'junction');
    await assert.rejects(files.delete('outside/file'), { code: 'UNSAFE_LINK' });
    await assert.rejects(files.delete('../song.mp3'), { code: 'OUTSIDE_STORAGE' });
    await files.copy('song.mp3', 'dir/copy.mp3');
    await assert.rejects(files.copy('song.mp3', 'dir/copy.mp3'), { code: 'EEXIST' });
    assert.equal((await files.findDuplicates())[0].length, 2);
    await files.retain('song.mp3', 1);
    await rename(join(directory, 'song.mp3'), join(directory, 'old.mp3'));
    await writeFile(join(directory, 'song.mp3'), 'other');
    assert.equal(await files.cleanup(), 0);
    assert.equal(await files.getSize('song.mp3'), 5);
    await files.move('old.mp3', 'nested/moved.mp3');
    await files.deleteMany(['dir/copy.mp3', 'nested/moved.mp3']);
    assert.equal((await files.scan()).length, 1);
});
