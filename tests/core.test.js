const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { PassThrough, Readable } = require('node:stream');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { Melodicord, Spotify, Track } = require('melodicord');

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

test('expired tokens are replaced once for concurrent callers', async t => {
    let tokens = 0;
    t.mock.method(globalThis, 'fetch', async () => Response.json({
        access_token: String(++tokens), expires_in: 0.01
    }));
    const spotify = new Spotify({ clientId: 'id', clientSecret: 'secret' });
    assert.equal(await spotify.getAccessToken(), '1');
    await delay(20);
    assert.deepEqual(await Promise.all([spotify.getAccessToken(), spotify.getAccessToken()]), ['2', '2']);
});

test('Spotify shares token refresh, retries 401 and short 429, and follows playlist pages', async t => {
    const spotify = new Spotify({ clientId: 'id', clientSecret: 'secret', market: 'GB' });
    let tokens = 0;
    let attempts = 0;
    const item = { id: 'song', name: 'Track', external_ids: { isrc: 'ISRC' } };
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (url === 'https://accounts.spotify.com/api/token') {
            assert.equal(init.body, 'grant_type=client_credentials');
            assert.equal(init.headers.Authorization, 'Basic aWQ6c2VjcmV0');
            return Response.json({ access_token: 'token' + ++tokens, expires_in: 3600 });
        }
        if (init.headers.Authorization === 'Bearer token1') return new Response(null, { status: 401 });
        assert.equal(init.headers.Authorization, 'Bearer token2');
        const { pathname, searchParams } = new URL(url);
        if (pathname === '/v1/search') {
            assert.equal(searchParams.get('market'), 'GB');
            if (searchParams.get('q') === 'denied') return new Response(null, { status: 403 });
            if (searchParams.get('q') === 'quota') {
                return Response.json({ error: { reason: 'QUOTA_EXCEEDED' } }, {
                    status: 429, headers: { 'Retry-After': '120' }
                });
            }
            if (!attempts++) return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
            return Response.json({ tracks: { items: [item] } });
        }
        if (!pathname.endsWith('/items')) return Response.json({ name: 'Collection' });
        if (searchParams.has('offset')) return Response.json({ items: [{ item }] });
        return Response.json({
            items: [null, { item: null }, { item: { ...item, is_playable: false } }, { item }],
            next: url + '&offset=4'
        });
    });

    const results = await Promise.all([spotify.search('one'), spotify.search('two')]);
    assert.equal(tokens, 2);
    assert.equal(attempts, 3);
    assert.equal(results[0][0].isrc, 'ISRC');
    const tracks = await spotify.search('spotify:playlist:1234567890123456789012');
    assert.equal(tracks.length, 2);
    assert.equal(tracks[1].playlist.name, 'Collection');
    await assert.rejects(spotify.search('denied'), { status: 403 });
    await assert.rejects(spotify.search('quota'), { status: 429, retryAfter: 120 });
});
