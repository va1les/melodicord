const test = require('node:test');
const assert = require('node:assert/strict');
const { InternetArchive } = require('../dist/providers/InternetArchive.js');
const { Track } = require('../dist/Track.js');

const cc0 = 'https://creativecommons.org/publicdomain/zero/1.0/';
const release = 'netlabel-fixture';
const albumURL = 'https://archive.org/details/' + release;
const tail = '\u041f\u0435\u0442\u0440 - \u0415\u0436.MP3';
const trackFile = {
    name: tail, source: 'original', format: 'VBR MP3', title: '\u0415\u0436', artist: '\u041f\u0435\u0442\u0440',
    size: '617952', length: '153.43', track: '1'
};
function releaseData(overrides = {}, files = [trackFile]) {
    return {
        metadata: { identifier: release, mediatype: 'audio', title: 'Release', licenseurl: cc0, ...overrides },
        files
    };
}

test('finds an exact track within an Archive album and preserves evidence', async t => {
    const requests = [];
    t.mock.method(globalThis, 'fetch', async arg => {
        const url = new URL(arg);
        requests.push(url);
        return Response.json(url.pathname === '/advancedsearch.php'
            ? { response: { docs: [{ identifier: release }, { identifier: release }] } }
            : releaseData({}, [trackFile, { ...trackFile, title: '\u0415\u0436 remix', name: 'remix.mp3' }]));
    });
    const archive = new InternetArchive();
    const [track, remix] = await archive.search('\u041f\u0451\u0442\u0440 - \u0401\u0436');
    assert.equal(remix, undefined);
    assert.equal(track.id, release + '/' + tail);
    assert.equal(track.milliseconds, 153430);
    assert.equal(track.trackNumber, 1);
    assert.equal(track.downloadAllowed, true);
    assert.equal(track.audio.license, cc0);
    assert.equal(track.audio.url, albumURL);
    assert.equal(requests.length, 2);
    assert.match(requests[0].searchParams.get('q'), /collection:netlabels AND \(creator:.* OR creator:/);
    assert.equal((await archive.resolve(new Track(track)))?.id, track.id);
});

test('rejects restricted, derivative, preview or unlicensed files and rechecks on resolve', async t => {
    let value = releaseData({}, [
        trackFile,
        { ...trackFile, name: 'preview.mp3' },
        { ...trackFile, name: 'derivative.mp3', source: 'derivative' },
        { ...trackFile, name: 'stream.mp3', stream_only: 'true' },
        { ...trackFile, name: 'private.mp3', private: 'true' },
        { ...trackFile, name: 'nc.mp3', licenseurl: 'https://creativecommons.org/licenses/by-nc/4.0/' }
    ]);
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(value));
    const archive = new InternetArchive();
    const rows = await archive.search(albumURL);
    assert.deepEqual(rows.map(track => track.id), [release + '/' + tail]);
    assert.deepEqual(await archive.search('https://example.com/details/' + release), []);
    assert.deepEqual(await archive.search('https://archive.org/download/' + release + '/wrong.mp3'), []);
    value = releaseData({ licenseurl: null });
    assert.equal(await archive.resolve(new Track(rows[0])), undefined);
    value = releaseData({ 'access-restricted-item': true });
    assert.deepEqual(await archive.search(albumURL), []);
    value = releaseData({ rights: 'All rights reserved' });
    assert.deepEqual(await archive.search(albumURL), []);
    assert.equal(fetch.mock.callCount(), 5);
});
