const mediaTest = require('./media');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createReadStream } = require('node:fs');
const { PassThrough } = require('node:stream');
const { once } = require('node:events');
const { mkdtemp, readdir, readFile, rm } = require('node:fs/promises');
const { join, dirname } = require('node:path');
const { tmpdir } = require('node:os');
const { Track, Matcher, Melodicord, validateAudio, AudioUnavailableError } = require('melodicord');

test('search preserves fallback order, reports partial errors and keeps playlist repetitions', async () => {
    const track = { id: 'song', title: 'Title', isrc: 'GBABC1234567' };
    const music = new Melodicord({
        metadataProviders: [
            { name: 'one', async search() { return [{ ...track, from: 'one' }]; } },
            { name: 'down', async search() { throw new Error('403'); } },
            { name: 'two', async search() { return [{ ...track, from: 'two' }]; } },
            { name: 'album', async search() {
                const item = { ...track, from: 'album', playlist: { type: 'album' } };
                return [item, item];
            } }
        ]
    });
    assert.equal((await music.search('title'))[0].from, 'one');
    const results = await music.search('title', { providers: ['two', 'down', 'one'] });
    assert.equal(results.length, 1);
    assert.equal(results[0].from, 'two');
    assert.equal(results.errors[0].provider, 'down');
    await assert.rejects(music.search('title', { providers: 'down' }), /403/);
    const all = await music.search('title', { providers: ['one', 'two'], deduplicate: false });
    assert.equal(all.length, 2);
    const limited = await music.search('title', { providers: ['one', 'two'], limit: 1, deduplicate: false });
    assert.equal(limited.length, 1);
    const album = await music.search('album', { mode: 'all', limit: 1 });
    assert.deepEqual(album.map(item => item.from), ['album', 'album']);
});

test('audio providers skip only misses, including a failed open, and preserve access and network errors', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'melodicord-fallback-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const track = new Track({ from: 'test', title: 'Title' });
    let failure = new AudioUnavailableError('Missing recording');
    const music = new Melodicord({
        downloadDir: dir,
        audioProviders: [
            { async resolve() {} },
            { async resolve() { throw failure; } },
            { async resolve() {
                return { source: 'stale', id: '1', async open() { throw new AudioUnavailableError('Gone'); } };
            } },
            { async resolve() { return { source: 'library', id: '2', filename: __filename }; } }
        ]
    });
    const file = await music.getAudio(track);
    assert.equal(file.filename, __filename);
    assert.equal(track.audio.source, 'library');
    await file.release();
    assert.deepEqual(await readdir(dir), []);
    for (failure of [new Error('HTTP 401'), new Error('HTTP 403'), new Error('HTTP 429'), new TypeError('fetch failed')]) {
        await assert.rejects(music.getAudio(track), error => error === failure);
    }
});

test('matching rejects alternate versions, title-only and ambiguous results', () => {
    const original = new Track({ from: 'library', title: 'Été!', artists: [{ name: 'Пилот' }], milliseconds: 180000 });
    const good = new Track({ ...original, from: 'remote', title: 'ete', milliseconds: 181000 });
    const variants = ['remix', 'live', 'cover', 'instrumental', 'sped up', 'slowed'].map(version =>
        new Track({ ...good, version }));
    variants.push(new Track({ ...good, artists: [] }), new Track({ ...good, title: 'ete (Live)' }));
    assert.equal(Matcher.match(original, [...variants, good]), good);
    assert.throws(() => Matcher.match(original, variants), /match/);
    assert.throws(() => Matcher.match(original, [good, new Track(good)]), /match/);
    const album = new Track({ ...original, album: 'Sun' });
    const leader = new Track({ ...good, album: 'Sun' });
    assert.deepEqual(Matcher.rank(album, [good, leader]).map(item => item.score), [95, 90]);
    assert.throws(() => Matcher.match(album, [leader, good]), AudioUnavailableError);
    const sameCode = new Track({ ...good, isrc: 'GBABC1234567', milliseconds: undefined });
    assert.equal(Matcher.score(new Track({ ...original, isrc: sameCode.isrc }), sameCode), 100);
});

test('aborting export during transfer removes the partial file', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'melodicord-abort-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const stream = new PassThrough();
    const controller = new AbortController();
    const music = new Melodicord({
        downloadDir: dir,
        audioProviders: [{ async resolve() {
            return { source: 'library', id: 'song', async open() { return stream; } };
        } }]
    });
    const track = new Track({ from: 'test', title: 'Export' });
    const pending = music.download(track, { output: dir, signal: controller.signal, preview: true });
    await once(stream, 'resume');
    stream.write('incomplete');
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.ok(stream.destroyed);
    assert.deepEqual(await readdir(dir), []);
});

mediaTest('a named preview is ready before the transfer ends and survives cleanup', { timeout: 15000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'melodicord-preview-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const cache = join(dir, 'cache');
    const source = join(dir, 'source.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=40', source]);
    const bytes = await readFile(source);
    const stream = new PassThrough();
    let opens = 0;
    const music = new Melodicord({ downloadDir: cache, audioProviders: [{ async resolve() {
        return { source: 'test', id: 'song', async open() { opens++; return stream; } };
    } }] });
    const track = new Track({ from: 'test', title: 'Preview', milliseconds: 40000 });
    const signal = AbortSignal.timeout(10000);
    const ready = once(music, 'previewReady', { signal });
    let notified;
    const pending = music.download(track, { output: dir, signal, format: 'original', preview: true,
        onPreview(clip) { notified = clip.path; } });
    stream.write(bytes.subarray(0, -441000));
    const [selected, clip] = await ready;
    assert.equal(selected, track);
    assert.equal(clip.path, notified);
    assert.equal(clip.path, join(dir, 'Preview (preview).mp3'));
    assert.ok(Math.abs(clip.milliseconds - 30000) < 100);
    assert.equal((await validateAudio(clip.path, 30000, signal)).codec, 'mp3');
    stream.end(bytes.subarray(-441000));
    const saved = await pending;
    assert.deepEqual(saved.preview, clip);
    assert.equal((await validateAudio(saved.preview.path, 30000, signal)).codec, 'mp3');
    assert.equal(opens, 1);
    assert.ok(bytes.equals(await readFile(saved.path)));
    const copy = await music.downloader.exportPreview(clip, track, dir, signal);
    assert.equal(copy.path, join(dir, 'Preview (preview) (2).mp3'));
    assert.deepEqual(await readFile(copy.path), await readFile(clip.path));
    assert.deepEqual(await readdir(cache), []);
});

mediaTest('SoundCloud export falls back to the same artwork and replaces the old M4A cover', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'melodicord-cover-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const filename = join(dir, 'input.m4a');
    const image = size => execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=' + size,
        '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1']);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', filename]);
    const music = new Melodicord();
    await music.metadata.write(filename, { cover: image('32x32') });
    const larger = image('128x128');
    const paths = [];
    t.mock.method(require('../dist/audio/HTTP.js'), 'openMedia', async url => {
        paths.push(url.pathname);
        if (paths.length === 1) throw new Error('Media HTTP 404');
        return [larger];
    });
    const track = new Track({ from: 'soundcloud', title: 'Song', milliseconds: 1000,
        thumbnail: 'https://i1.sndcdn.com/artworks-abc-123-large.jpg' });
    const saved = await music.downloader.exportAudio({ filename, async release() {} }, track, music.metadata,
        { output: dir, format: 'original', requireCover: true }, new AbortController().signal);
    assert.deepEqual(paths, ['/artworks-abc-123-original.jpg', '/artworks-abc-123-t1080x1080.jpg']);
    const { common } = await (await import('music-metadata')).parseFile(saved.path);
    assert.equal(common.picture.length, 1);
    assert.ok(larger.equals(common.picture[0].data));
});

mediaTest('MP3 export preserves the original, tags, cover and permanent file, even across cleanup', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'melodicord-mp3-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const original = join(dir, 'source.wav');
    const cover = join(dir, 'cover.png');
    const cache = join(dir, 'cache');
    const output = join(dir, 'exports');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', original]);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=32x32', '-frames:v', '1', cover]);
    const input = await readFile(original);
    const image = await readFile(cover);
    const music = new Melodicord({
        downloadDir: cache,
        audioProviders: [{ async resolve() {
            return { source: 'library', id: 'stream', async open() { return createReadStream(original); } };
        } }]
    });
    const track = new Track({
        from: 'catalog', title: '../Весна', artists: [{ name: 'Свет' }, { name: 'Étoile' }],
        album: 'Небо', albumArtist: 'Луна', releaseDate: '2026-03-04', genres: ['Pop', 'Jazz'],
        trackNumber: 3, discNumber: 2, isrc: 'GBABC1234567'
    });
    const options = { output, bitrate: 320, metadata: true, cover, requireCover: true };
    const file = await music.download(track, options);
    assert.equal(dirname(file.path), output);
    assert.equal(track.audio.source, 'library');
    assert.deepEqual(await readdir(cache), []);
    const codec = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries',
        'stream=codec_name,bit_rate', '-of', 'json', file.path]);
    assert.deepEqual(JSON.parse(codec).streams[0], { codec_name: 'mp3', bit_rate: '320000' });
    await music.metadata.write(file.path, { title: 'Весна' });
    const tags = await music.metadata.read(file.path);
    assert.equal(tags.title, 'Весна');
    assert.equal(tags.album, track.album);
    assert.equal(tags.albumArtist, track.albumArtist);
    assert.deepEqual(tags.artists, ['Свет', 'Étoile']);
    assert.deepEqual(tags.genres, track.genres);
    assert.equal(tags.trackNumber, 3);
    assert.equal(tags.discNumber, 2);
    assert.equal(tags.isrc, track.isrc);
    assert.equal(tags.releaseDate, track.releaseDate);
    assert.deepEqual(tags.cover, image);
    const saved = await readFile(file.path);
    await assert.rejects(music.download(track, options), { code: 'EEXIST' });
    await assert.rejects(music.download(track, { ...options, maxBytes: 512 }), /size limit/);
    await assert.rejects(music.download(track, { ...options, cover: Buffer.from('not an image') }), /JPEG/);
    assert.deepEqual(await readdir(cache), []);
    assert.equal((await readdir(output)).length, 1);
    assert.deepEqual(await readFile(file.path), saved);
    assert.deepEqual(await readFile(original), input);
    const combined = new Melodicord({
        localDir: output,
        metadataProviders: [{ name: 'catalog', async search() { return [{ from: 'catalog', title: 'Весна' }]; } }]
    });
    const found = await combined.search('Свет - Весна', { mode: 'all' });
    assert.deepEqual(found.map(item => item.from), ['catalog', 'local']);

    const copies = await Promise.all([1, 2].map(() => music.download(track, { ...options, onConflict: 'unique' })));
    assert.deepEqual(new Set(copies.map(item => item.path)), new Set([' (2).mp3', ' (3).mp3']
        .map(suffix => file.path.slice(0, -4) + suffix)));
    assert.deepEqual(await readFile(file.path), saved);
    await assert.rejects(music.download(track, { ...options, onConflict: 'overwrite', cover: Buffer.alloc(1) }), /JPEG/);
    assert.deepEqual(await readFile(file.path), saved);
    const replaced = await music.download(track, { ...options, onConflict: 'overwrite' });
    assert.equal(replaced.path, file.path);
    assert.equal((await music.metadata.read(file.path)).title, track.title);
    await music.metadata.write(file.path, { artist: 'Луна' });
    assert.deepEqual((await music.metadata.read(file.path)).artists, ['Луна']);
    await music.metadata.remove(file.path);
    assert.equal((await music.metadata.read(file.path)).cover, undefined);
    assert.equal((await music.metadata.read(file.path)).title, undefined);
    const local = new Melodicord({ localDir: dir });
    const [wav] = await local.search('source.wav');
    const without = await local.download(wav, { output, cover: join(dir, 'missing.png') });
    assert.ok(without.coverError);
    assert.equal((await local.metadata.read(without.path)).title, 'source');
    const [same] = await combined.search('source.mp3', { providers: 'local' });
    await assert.rejects(combined.download(same, { output, onConflict: 'overwrite' }), /audio source/);
    assert.deepEqual(await readFile(original), input);
});
