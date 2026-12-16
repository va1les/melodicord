const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ITunes } = require('../dist/providers/ITunes');

const album = 'https://music.apple.com/de/album/night-for-ever/1720690552';
const url = album + '?i=1720690569';
const rider = {
    wrapperType: 'track', kind: 'song', trackId: 1720690569,
    trackName: 'RIDER', artistName: 'NEWLIGHTCHILD',
    collectionId: 1720690552, collectionName: 'NIGHT FOR EVER',
    trackViewUrl: url + '&uo=4#ignored',
    trackTimeMillis: 91828, trackNumber: 10, discNumber: 1,
    releaseDate: '2023-12-15T12:00:00Z', primaryGenreName: 'Hip-Hop/Rap',
    trackPrice: 1.29, currency: 'EUR',
    previewUrl: 'https://audio-ssl.itunes.apple.com/preview.m4a',
    artworkUrl100: 'https://is1-ssl.mzstatic.com/example.jpg'
};

test('iTunes searches song metadata in the chosen storefront, not audio', async t => {
    t.mock.method(globalThis, 'fetch', async (input, init) => {
        const request = new URL(input);
        assert.equal(request.origin + request.pathname, 'https://itunes.apple.com/search');
        assert.equal(request.searchParams.get('term'), 'NEWLIGHTCHILD & RIDER');
        assert.equal(request.searchParams.get('country'), 'DE');
        assert.equal(request.searchParams.get('media'), 'music');
        assert.equal(request.searchParams.get('entity'), 'song');
        assert.equal(request.searchParams.get('limit'), '200');
        assert.equal(init.redirect, 'error');
        assert.ok(init.signal instanceof AbortSignal);
        return Response.json({ results: [
            null,
            { ...rider, kind: 'music-video' },
            { ...rider, trackName: null },
            rider,
            rider,
            { ...rider, trackId: 23, trackViewUrl: 'https://music.apple.com.attacker.invalid/de/song/23' }
        ] });
    });
    const [track, unlinked] = await new ITunes().search(' NEWLIGHTCHILD & RIDER ', { market: 'de', limit: 250 });
    assert.equal(track.title, 'RIDER');
    assert.equal(track.from, 'itunes');
    assert.equal(track.ids.itunes, '1720690569');
    assert.equal(track.author.name, 'NEWLIGHTCHILD');
    assert.equal(track.duration, '01:31');
    assert.equal(track.releaseDate, '2023-12-15');
    assert.equal(track.album, 'NIGHT FOR EVER');
    assert.equal(track.trackNumber, 10);
    assert.equal(track.url, url);
    assert.equal(track.audio, undefined);
    assert.equal(track.thumbnail, undefined);
    assert.equal(track.downloadAllowed, false);
    assert.equal(JSON.stringify(track).includes('preview'), false);
    assert.equal(unlinked.url, undefined);
});

test('iTunes track links and identifiers look up only the exact song', async t => {
    t.mock.method(globalThis, 'fetch', async input => {
        const request = new URL(input);
        assert.equal(request.origin + request.pathname, 'https://itunes.apple.com/lookup');
        assert.deepEqual(Object.fromEntries(request.searchParams), { id: '1720690569', country: 'DE', entity: 'song' });
        return Response.json({ results: [{ ...rider, trackId: 7 }, rider] });
    });
    for (const input of [url, 'https://music.apple.com/de/song/rider/1720690569', 'itunes:1720690569']) {
        const [track] = await new ITunes({ country: 'DE' }).search(input);
        assert.equal(track?.id, '1720690569');
    }
});

test('iTunes album links return only tracks for the exact album up to the requested count', async t => {
    t.mock.method(globalThis, 'fetch', async input => {
        const request = new URL(input);
        assert.equal(request.pathname, '/lookup');
        assert.equal(request.searchParams.get('id'), '1720690552');
        assert.equal(request.searchParams.get('limit'), '1');
        return Response.json({ results: [
            { ...rider, wrapperType: 'collection' },
            { ...rider, collectionId: 23 },
            rider,
            { ...rider, trackId: 24 }
        ] });
    });
    const tracks = await new ITunes({ country: 'de' }).search(album, { limit: 1 });
    assert.deepEqual(tracks.map(track => track.id), ['1720690569']);
});

test('iTunes exposes a priced Apple listing only for the exact track and storefront', async t => {
    let reply = rider;
    t.mock.method(globalThis, 'fetch', async () => Response.json({ results: [reply] }));
    const probe = () => new ITunes({ country: 'de' }).findPurchase('1720690569');
    assert.deepEqual(await probe(), {
        source: 'itunes', trackId: '1720690569', url, country: 'DE', price: 1.29, currency: 'EUR'
    });
    for (reply of [
        { ...rider, trackPrice: -1 },
        { ...rider, currency: '' },
        { ...rider, trackViewUrl: url.replace('/de/', '/us/') },
        { ...rider, trackViewUrl: album },
        { ...rider, trackViewUrl: url.replace('music.apple.com', 'user:secret@music.apple.com') },
        { ...rider, trackViewUrl: url + '&i=999' }
    ]) assert.equal(await probe(), undefined);
});

test('iTunes skips foreign/malformed URLs and rejects malformed IDs, markets and limits', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected fetch'); });
    const provider = new ITunes();
    for (const query of [
        'https://example.com/song/1720690569', 'itunes:abc', 'isrc:ABCD1234567',
        'https://music.apple.com.example.com/de/song/1720690569',
        'https://music.apple.com:123/de/song/1720690569',
        'https://music.apple.com/de/playlist/playlist/1720690569',
        album + '?i=1720690569&i=7'
    ]) assert.deepEqual(await provider.search(query), []);
    await assert.rejects(provider.lookup('0'), RangeError);
    await assert.rejects(provider.search('RIDER', { market: 'US&more=yes' }), RangeError);
    await assert.rejects(provider.search('RIDER', { limit: 0 }), RangeError);
    assert.equal(fetch.mock.callCount(), 0);
});

test('iTunes observes cancellation and cuts off long Retry-After backoffs', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, {
        status: 429, headers: { 'Retry-After': '60' }
    }));
    const provider = new ITunes();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(provider.search('RIDER', { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(fetch.mock.callCount(), 0);
    await assert.rejects(provider.search('RIDER'), /iTunes HTTP 429/);
    await assert.rejects(provider.search('RIDER'), /iTunes rate limited/);
    assert.equal(fetch.mock.callCount(), 1);
});
