const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { Incompetech } = require('../dist/providers/Incompetech');
const { Track } = require('../dist/Track');
const http = require('../dist/audio/HTTP');

const sneaky = { title: 'Sneaky Snitch', isrc: 'USUAN1100772', filename: 'Sneaky Snitch.mp3', length: '00:02:17' };
const other = { title: 'Café Floor', isrc: 'USUAN2300011', filename: 'Café Floor.mp3', length: '00:01:25' };
const source = 'https://incompetech.com/music/royalty-free/';
const license = 'https://creativecommons.org/licenses/by/4.0/';

test('Incompetech indexes authorized full tracks with official attribution and stable ISRCs', async t => {
    const provider = new Incompetech();
    const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
        assert.equal(url, source + 'pieces.json');
        assert.equal(init.redirect, 'error');
        assert.ok(init.signal instanceof AbortSignal);
        return Response.json([sneaky, other]);
    });
    const [a, b, c] = await Promise.all([
        provider.search('kevin macleod - sneaky snitch'),
        provider.search('isrc:US-UAN-11-00772'),
        provider.search(source + 'index.html?Search=Search&isrc=USUAN1100772')
    ]);
    assert.deepEqual(a, b);
    assert.deepEqual(a, c);
    assert.deepEqual(a, [{
        from: 'incompetech', id: sneaky.isrc, title: sneaky.title,
        artists: [{ name: 'Kevin MacLeod', url: 'https://incompetech.com/' }],
        isrc: sneaky.isrc, milliseconds: 137000, url: source + 'index.html?Search=Search&isrc=' + sneaky.isrc,
        license, playbackAvailable: true, downloadAllowed: true
    }]);
    assert.equal((await provider.search('cafe floor'))[0].id, other.isrc);
    assert.equal(fetch.mock.callCount(), 1);
});

test('Incompetech resolves only an ID bound by its catalog, using the guarded media transport', async t => {
    t.mock.method(globalThis, 'fetch', async () => Response.json([sneaky, other]));
    const provider = new Incompetech();
    const track = new Track({ from: 'musicbrainz', title: sneaky.title, isrc: sneaky.isrc, url: 'https://not-allowed.test/' });
    assert.equal(await provider.resolve(track), undefined);
    const signal = new AbortController().signal;
    const mockResponse = Readable.from([Buffer.from('test')]);
    mockResponse.headers = { 'content-type': 'application/octet-stream' };
    const open = t.mock.method(http, 'openMedia', async (url, allowed, providedSignal) => {
        assert.equal(String(url), source + 'mp3-royaltyfree/Caf%C3%A9%20Floor.mp3');
        assert.deepEqual(allowed, ['incompetech.com']);
        assert.equal(providedSignal, signal);
        return mockResponse;
    });
    const exact = new Track({ ...track, ids: { incompetech: other.isrc } });
    const offer = await provider.resolve(exact);
    assert.equal(offer.id, other.isrc);
    assert.equal(offer.license, license);
    assert.equal(await offer.open(signal), mockResponse);
    assert.equal(open.mock.callCount(), 1);
    mockResponse.headers = { 'content-type': 'text/html' };
    await assert.rejects(offer.open(signal), /Invalid Incompetech audio response/);
    assert.equal(mockResponse.destroyed, true);
});

test('Incompetech rejects unsafe rows and conflicting ISRCs, and does not treat the web as catalog URLs', async t => {
    const unsafe = { ...sneaky, title: 'Unexpected file', filename: '../child.mp3' };
    const unsafeEncoded = { ...sneaky, title: 'Encoded file', filename: '..%2Fchild.mp3' };
    const duplicate = { ...other, title: 'Another café', filename: 'Another Cafe.mp3' };
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json([sneaky, unsafe, unsafeEncoded, other, duplicate]));
    const provider = new Incompetech();
    assert.deepEqual(await provider.search('https://incompetech.com.evil.test/music/royalty-free/index.html?isrc=' + sneaky.isrc), []);
    assert.deepEqual(await provider.search('https://'), []);
    assert.deepEqual(await provider.search('https://incompetech.com/music/royalty-free/mp3-royaltyfree/other.mp3'), []);
    assert.deepEqual(await provider.search('spotify:abc'), []);
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(await provider.search('unexpected file'), []);
    assert.deepEqual(await provider.search(other.isrc), []);
    assert.equal((await provider.search(sneaky.isrc)).length, 1);
});

test('Incompetech preserves caller cancellation independently from another waiter and retries failed refreshes', async t => {
    let calls = 0;
    let complete;
    t.mock.method(globalThis, 'fetch', async () => {
        if (++calls === 1) return new Response('busy', { status: 503 });
        return await new Promise(resolve => { complete = resolve; });
    });
    const provider = new Incompetech();
    await assert.rejects(provider.search('sneaky'), /HTTP 503/);
    const controller = new AbortController();
    const aborted = provider.search('sneaky', { signal: controller.signal });
    const live = provider.search('sneaky');
    const expected = assert.rejects(aborted, { name: 'AbortError' });
    controller.abort();
    await expected;
    complete(Response.json([sneaky]));
    assert.equal((await live)[0].id, sneaky.isrc);
    assert.equal(calls, 2);
});
