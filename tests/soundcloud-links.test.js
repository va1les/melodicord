const test = require('node:test');
const assert = require('node:assert/strict');
const { Melodicord, MelodicordError, Track } = require('melodicord');

const share = 'https://on.soundcloud.com/';
const profile = 'https://soundcloud.com/artist';
const artist = { id: 8, username: 'Artist', permalink_url: profile };
const track = { id: 12, title: 'Track', user: artist, public: true, permalink_url: profile + '/song' };
const album = { id: 22, title: 'Set', user: artist, public: true, permalink_url: profile + '/sets/one',
    is_album: true, tracks: [track, { id: 13, public: true }, { id: 12 }] };
const playlist = { ...album, id: 23, permalink_url: profile + '/sets/two', is_album: false };
const records = { track, artist, album, playlist };
const mobile = url => url.replace('://', '://m.') + '/?utm_source=clipboard&si=example#timestamp';
const redirect = (location, status = 302) => new Response('redirect', { status, headers: { location } });
const page = (data, hydratable = 'sound') => new Response('<script>window.__sc_hydration = ' +
    JSON.stringify([{ hydratable, data }]) + ';</script>');

function fixture(t, respond, options) {
    const calls = [];
    const client = new Melodicord({ soundCloud: { api: false, concurrency: 1, ...options, fetch: async (url, init) => {
        calls.push(url);
        assert.equal(init.redirect, url.startsWith(share) ? 'manual' : 'error');
        if (url.startsWith(share)) assert.equal(init.method, 'GET');
        if (respond) return respond(url, init);
        if (url.startsWith(share)) {
            const type = url.slice(share.length);
            return redirect(mobile(records[type].permalink_url + (type === 'artist' ? '/tracks' : '')));
        }
        if (url === profile + '/tracks') return new Response('<a itemprop="url" href="/artist/song">');
        if (url === profile) return page(artist, 'user');
        if (url === track.permalink_url) return page(track);
        if (url === album.permalink_url) return page(album, 'playlist');
        if (url === playlist.permalink_url) return page(playlist, 'playlist');
        assert.fail('Unexpected catalog request');
    } } });
    t.after(() => client.dispose());
    return { client, calls };
}

test('direct and shared resources have identical canonical cards without eager media or track lookups', async t => {
    for (const [type, data] of Object.entries(records)) {
        const { client, calls } = fixture(t);
        const url = data.permalink_url;
        const code = share + type;
        const card = await client.resolveUrl(code + '/?si=123#share');
        assert.deepEqual(calls, [code, url]);
        assert.equal(card.type, type);
        assert.equal(card.url, url);
        assert.equal((card.track ?? card.artist ?? card.collection).id, String(data.id));
        if (card.track) assert.ok(card.track instanceof Track);
        if (card.collection) assert.deepEqual(card.collection.trackIds, ['12', '13', '12']);
        const direct = fixture(t);
        assert.equal(JSON.stringify(await direct.client.resolveUrl(mobile(url))), JSON.stringify(card));
        assert.deepEqual(direct.calls, [url]);
        assert.equal(JSON.stringify(await client.resolveUrl(code)), JSON.stringify(card));
        assert.deepEqual(calls, type === 'track' ? [code, url, url] : [code, url]);
    }
});

test('catalog methods share the expansion and preserve type checks, profile scope and lazy paging', async t => {
    const { client, calls } = fixture(t);
    const cloud = client.soundCloud;
    assert.equal((await client.search('sc: ' + share + 'track'))[0].id, '12');
    assert.equal((await client.details(share + 'track')).url, track.permalink_url);
    assert.equal((await client.searchArtists(share + 'artist'))[0].id, '8');
    assert.equal((await client.resolveUrl(profile.replace('://', '://www.') + '/tracks/')).url, profile);
    assert.ok(!calls.includes(profile + '/tracks'));
    assert.equal((await client.artistTracks(share + 'artist'))[0].id, '12');
    assert.equal((await client.searchAlbums(share + 'album'))[0].id, '22');
    assert.equal((await client.searchPlaylists(share + 'playlist'))[0].id, '23');
    assert.deepEqual((await cloud.searchCollections(share + 'album'))[0].trackIds, ['12', '13', '12']);
    assert.equal((await cloud.collectionPage(share + 'album', 'album', 0, 1))[0].id, '12');
    assert.equal((await client.collection('soundcloud', share + 'playlist', 'playlist', { limit: 1 }))[0].id, '12');
    assert.deepEqual(await client.search(share + 'artist'), []);
    assert.deepEqual(await client.searchPlaylists(share + 'album'), []);
    assert.deepEqual(await client.searchAlbums(share + 'playlist'), []);
    await assert.rejects(client.details(share + 'album'), { code: 'TRACK_NOT_FOUND' });
    await assert.rejects(client.searchArtists(share + 'track'), { code: 'INVALID_QUERY' });
    await assert.rejects(client.artistTracks(share + 'playlist'), { code: 'INVALID_QUERY' });
    assert.equal(calls.filter(url => url.startsWith(share)).length, 4);
});

test('share codes are case sensitive, coalesced and expire at 120 seconds while track access stays fresh', async t => {
    let now = Date.now(), available = true;
    t.mock.method(Date, 'now', () => now);
    const { client, calls } = fixture(t, url => url.startsWith(share) ? redirect(track.permalink_url) :
        page({ ...track, public: available }));
    const code = share + 'AbC';
    await Promise.all(Array.from({ length: 10 }, (_, i) => client.resolveUrl(code + '?si=' + i)));
    assert.deepEqual(calls, [code, track.permalink_url]);
    now += 119999;
    available = false;
    await assert.rejects(client.resolveUrl(code), { code: 'NOT_FOUND' });
    assert.deepEqual(calls.splice(2), [track.permalink_url]);
    available = true;
    now++;
    await client.resolveUrl(code);
    await client.resolveUrl(share + 'abc');
    assert.deepEqual(calls.slice(2), [code, track.permalink_url, share + 'abc', track.permalink_url]);
});

test('one reader can cancel during a shared redirect', async t => {
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const { client, calls } = fixture(t, async (url, { signal }) => {
        if (url === track.permalink_url) return page(track);
        started.resolve(signal);
        await release.promise;
        return redirect(track.permalink_url);
    });
    const stop = new AbortController();
    const first = client.resolveUrl(share + 'Same', { signal: stop.signal });
    const second = client.resolveUrl(share + 'Same');
    const signal = await started.promise;
    stop.abort(new Error('user cancelled'));
    await assert.rejects(first, { code: 'CANCELLED' });
    assert.equal(signal.aborted, false);
    release.resolve();
    assert.equal((await second).track.id, '12');
    assert.deepEqual(calls, [share + 'Same', track.permalink_url]);
});

test('redirects stop at three hops, reject cycles and release successful and rejected bodies', async t => {
    const replies = [];
    const { client, calls } = fixture(t, url => {
        if (url === track.permalink_url) return page(track);
        const [target, status] = {
            A: ['/B', 301], B: [share + 'C?si=test', 303], C: [track.permalink_url, 308],
            D: [share + 'A', 307], Loop: [share + 'Loop?si=next', 302]
        }[url.slice(share.length)];
        const response = redirect(target, status);
        replies.push(response);
        return response;
    });
    const resolve = code => client.resolveUrl(share + code);
    await assert.rejects(resolve('Loop'), { code: 'INVALID_URL' });
    await assert.rejects(resolve('D'), { code: 'INVALID_URL' });
    assert.deepEqual(calls.splice(0), ['Loop', 'D', 'A', 'B'].map(code => share + code));
    assert.equal((await resolve('A')).track.id, '12');
    assert.deepEqual(calls, [share + 'A', share + 'B', share + 'C', track.permalink_url]);
    assert.ok(replies.every(response => response.bodyUsed));
});

test('invalid input and redirect targets never reach fetch, errors or search events with credentials', async t => {
    let target;
    const code = share + 'Test';
    const { client, calls } = fixture(t, () => redirect(target));
    const events = [];
    for (const event of ['search:start', 'search']) client.on(event, query => events.push(query));
    const invalid = error => error instanceof MelodicordError && error.code === 'INVALID_URL' &&
        !/s-private|hidden/.test(error.stack);
    for (target of ['https://soundcloud.com.invalid/a/b', 'https://127.0.0.1/a/b', 'http://soundcloud.com/a/b',
        'https://hidden@soundcloud.com/a/b', 'https://on.soundcloud.com:8080/a', share + 'a/b', share + 's-private',
        share + 'X?secret_token=hidden', profile + '?%73ecret_token=hidden', track.permalink_url + '/s-private',
        album.permalink_url + '/s-private', profile + '/s-private/../song', profile + '/song?SECRET_TOKEN=hidden']) {
        await assert.rejects(client.resolveUrl(target), invalid);
        await assert.rejects(client.resolveUrl(code), invalid);
        assert.deepEqual(calls.splice(0), [code]);
    }
    assert.deepEqual(await client.search(track.permalink_url + '?secret_token=hidden'), []);
    assert.doesNotMatch(JSON.stringify(events), /hidden/);
    assert.deepEqual(calls, []);
});

test('failed redirects are retryable after Retry-After or timeout and never populate the address cache', async t => {
    let now = Date.now(), step = 0;
    t.mock.method(Date, 'now', () => now);
    const { client, calls } = fixture(t, (url, { signal }) => {
        if (url === track.permalink_url) return page(track);
        switch (++step) {
            case 1: return new Response('wait', { status: 429, headers: { 'Retry-After': '3' } });
            case 2: return new Response(null, { status: 404 });
            case 3: return new Response(null, { status: 302 });
            case 4: return redirect(track.permalink_url, 200);
            case 5: return new Promise((resolve, reject) => {
                const timer = setTimeout(() => resolve(redirect(track.permalink_url)), 1000);
                signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
            });
            default: return redirect(track.permalink_url, 307);
        }
    }, { timeout: 50 });
    const run = () => client.resolveUrl(share + 'Test');
    await assert.rejects(run(), { code: 'RATE_LIMIT' });
    now += 2999;
    await assert.rejects(client.resolveUrl(profile), { code: 'RATE_LIMIT' });
    assert.equal(calls.length, 1);
    now++;
    for (const code of ['NOT_FOUND', 'INVALID_URL', 'INVALID_URL', 'TIMEOUT']) await assert.rejects(run(), { code });
    assert.equal((await run()).track.id, '12');
    assert.equal(step, 6);
});
