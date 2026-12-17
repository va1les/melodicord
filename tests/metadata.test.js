const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtemp, rm, readFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Metadata, Artwork } = require('melodicord');

test('partial fields, JSON transfer and artwork conversion preserve audio metadata', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'melodicord-tags-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const tags = new Metadata();
    const art = new Artwork(tags);
    const files = ['a.mp3', 'b.mp3'].map(name => join(dir, name));
    for (const file of files) execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', file]);
    const [a, b] = files;
    const image = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=64x64',
        '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1']);
    await tags.update(a, { title: 'Волна', artist: ['A', 'B'], composer: 'Author', lyrics: 'Line',
        trackNumber: 1, trackTotal: 7, discNumber: 2, discTotal: 3, bpm: 112, publisher: 'Label',
        copyright: 'Owner', customTags: [{ name: 'MOOD_TEST', value: 'blue' }] });
    const resized = await art.resize(image, 32, 32, 'jpeg');
    await art.embed(a, resized);
    const output = await art.export(a, join(dir, 'front.jpg'));
    assert.ok(resized.equals(await readFile(output)));
    await tags.copy(a, b);
    const data = await tags.read(b);
    assert.deepEqual(data.artists, ['A', 'B']);
    assert.deepEqual([data.title, data.lyrics, data.trackTotal, data.discTotal, data.bpm, data.publisher, data.copyright],
        ['Волна', 'Line', 7, 3, 112, 'Label', 'Owner']);
    assert.ok(data.customTags.some(t => t.name === 'MOOD_TEST' && t.value === 'blue'));
    await art.remove(b);
    assert.equal(await art.extract(b), undefined);
    await tags.remove(b, ['title']);
    assert.equal((await tags.read(b)).title, undefined);
    assert.equal((await tags.read(b)).bpm, 112);
    await tags.update(b, { title: 'Only' }, true);
    assert.equal((await tags.read(b)).bpm, undefined);
    await assert.rejects(art.get('https://127.0.0.1/picture.jpg'), /Unapproved/);
    await assert.rejects(art.get('http://i1.sndcdn.com/image.jpg'), /Unapproved/);
    await assert.rejects(art.get(Buffer.alloc(5242881)), /5 MiB/);
    for (const ext of ['flac', 'm4a', 'ogg']) {
        const path = join(dir, 'roundtrip.' + ext);
        execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', path]);
        await tags.write(path, { title: 'Свет', artist: 'New', album: 'Sky', cover: image });
        await tags.write(path, { title: 'Été' });
        const actual = await tags.read(path);
        assert.deepEqual([actual.title, actual.artist, actual.album], ['Été', 'New', 'Sky']);
        assert.ok(image.equals(actual.cover));
    }
});
