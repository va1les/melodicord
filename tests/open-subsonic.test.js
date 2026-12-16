const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const dns = require('node:dns');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { createHash } = require('node:crypto');
const { OpenSubsonic } = require('../dist/providers/OpenSubsonic');
const { Track } = require('../dist/Track');

const baseUrl = 'https://subsonic.example.test/library/';
const song = {
    id: 'song-1', title: 'Rings around Saturn', artist: 'Astro Band', album: 'Orbital',
    duration: 123, isrc: ['USTST2400001'], year: 2024, type: 'music', mediaType: 'song'
};

function response(status, contentType, data, extra = {}) {
    const media = Readable.from([Buffer.from(data)]);
    media.statusCode = status;
    media.headers = { 'content-type': contentType, ...extra };
    return media;
}

function json(data) {
    return response(200, 'application/json', JSON.stringify({ 'subsonic-response': { status: 'ok', ...data } }));
}

function server(t, handle) {
    const calls = [];
    t.mock.method(https, 'get', (url, opts, callback) => {
        calls.push(url);
        const emitter = new EventEmitter();
        queueMicrotask(() => {
            try {
                assert.equal(opts.agent, false);
                const reply = handle(url);
                if (reply) callback(reply);
            } catch (error) {
                emitter.emit('error', error);
            }
        });
        return emitter;
    });
    return calls;
}

test('authorized collection search and export use the permitted download endpoint only', async t => {
    const streams = [];
    const calls = server(t, url => {
        assert.equal(url.origin, 'https://subsonic.example.test');
        assert.equal(url.searchParams.get('apiKey'), 'unit-test-fake-key');
        assert.equal(url.searchParams.has('u'), false);
        assert.equal(url.searchParams.has('t'), false);
        switch (url.pathname) {
            case '/library/rest/search3.view':
                assert.equal(url.searchParams.get('query'), 'Rings & Saturn');
                assert.equal(url.searchParams.get('songCount'), '50');
                return json({ searchResult3: { song: [song, { ...song, id: 'video', isVideo: true }] } });
            case '/library/rest/getSong.view':
                assert.equal(url.searchParams.get('id'), song.id);
                return json({ song });
            case '/library/rest/download.view':
                assert.equal(url.searchParams.get('id'), song.id);
                const audio = response(200, 'audio/mpeg', 'sample-media-bytes');
                streams.push(audio);
                return audio;
            default:
                assert.fail('Unexpected endpoint');
        }
    });
    const provider = new OpenSubsonic({ baseUrl, apiKey: 'unit-test-fake-key' });
    const result = await provider.search('Rings & Saturn', { limit: 500 });
    assert.equal(result.length, 1);
    const [track] = result;
    assert.equal(track.milliseconds, 123000);
    assert.equal(track.isrc, 'USTST2400001');
    assert.equal(track.downloadAllowed, undefined);
    assert.equal(track.url, undefined);

    const audio = await provider.resolve(track, undefined, 'export');
    assert.equal(audio.source, 'subsonic');
    assert.equal(audio.id, song.id);
    assert.equal(audio.url, undefined);
    assert.equal(streams.length, 1);
    assert.equal(streams[0].destroyed, true);
    const ready = await audio.open(new AbortController().signal);
    const chunks = [];
    for await (const chunk of ready) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), 'sample-media-bytes');
    assert.equal(calls.length, 4);
});

test('export checks download permissions and sends fresh salted credentials only to the configured endpoint', async t => {
    const calls = server(t, url => {
        const salt = url.searchParams.get('s');
        assert.equal(url.searchParams.get('u'), 'test-listener');
        assert.equal(url.searchParams.get('t'), createHash('md5').update('unit-test-fake-password' + salt).digest('hex'));
        assert.equal(url.searchParams.has('p'), false);
        if (url.pathname.endsWith('/getSong.view')) return json({ song });
        return json({ status: 'failed', error: { code: 50, message: 'unit-test-fake-password' } });
    });
    const provider = new OpenSubsonic({ baseUrl, username: 'test-listener', password: 'unit-test-fake-password' });
    await assert.rejects(provider.resolve(new Track({ ...song, from: provider.name }), undefined, 'export'), {
        name: 'AudioUnavailableError',
        message: 'Subsonic did not return an audio file. Check download permissions.'
    });
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0].searchParams.get('s'), calls[1].searchParams.get('s'));
});

test('refuses redirects and does not forward credentials', async t => {
    const calls = server(t, url => {
        if (url.pathname.endsWith('/getSong.view')) return json({ song });
        return response(302, 'text/html', '', { location: 'https://example.net/download' });
    });
    const provider = new OpenSubsonic({ baseUrl, apiKey: 'unit-test-fake-key' });
    await assert.rejects(provider.resolve(new Track({ ...song, from: provider.name }), undefined, 'export'), /Media HTTP 302/);
    assert.equal(calls.length, 2);
    assert.ok(calls.every(url => url.origin === 'https://subsonic.example.test'));
});

test('rejects unapproved origins and DNS responses with non-public addresses', async t => {
    for (const bad of ['http://example.test', 'https://0x7f000001/','https://[::1]/', 'https://example.test:4040',
        'https://localhost/', 'https://name:pw@example.test/', 'https://example.test/?apiKey=x']) {
        assert.throws(() => new OpenSubsonic({ baseUrl: bad, apiKey: 'x' }), /requires a public HTTPS server URL/);
    }
    t.mock.method(dns, 'lookup', (_host, _opts, cb) => cb(null, [
        { address: '8.8.8.8', family: 4 },
        { address: '127.0.0.1', family: 4 }
    ]));
    t.mock.method(https, 'get', (_url, { lookup }) => {
        const emitter = new EventEmitter();
        queueMicrotask(() => {
            lookup('subsonic.example.test', { all: true }, error => {
                emitter.emit('error', error ?? new Error('Public guard failed'));
            });
        });
        return emitter;
    });
    const provider = new OpenSubsonic({ baseUrl, apiKey: 'unit-test-fake-key' });
    await assert.rejects(provider.search('Saturn'), /Non-public media address/);
});

test('rejects ambiguous cross-provider title matches before opening any audio', async t => {
    const calls = server(t, () => json({ searchResult3: { song: [song, { ...song, id: 'song-2' }] } }));
    const provider = new OpenSubsonic({ baseUrl, apiKey: 'unit-test-fake-key' });
    const original = new Track({
        from: 'musicbrainz', title: song.title, artists: [{ name: song.artist }], milliseconds: song.duration * 1000
    });
    await assert.rejects(provider.resolve(original, undefined, 'export'), /No unambiguous audio match/);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].pathname.endsWith('/search3.view'));
});