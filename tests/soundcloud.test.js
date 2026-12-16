const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { Melodicord, SoundCloud, Track } = require('melodicord');
const metadata = require('../dist/providers/YtDlpSearch.js');
const http = require('../dist/audio/HTTP.js');

const url = 'https://soundcloud.com/gonegoose/obviously';
const authorURL = 'https://www.dropbox.com/s/testABC/Obviously.mp3?dl=0';
const publication = {
    id: 12345, permalink_url: url, public: true, title: 'Obviously (Original Mix) - FREE DOWNLOAD IN DESCRIPTION',
    license: 'cc-by-sa', duration: 290572, user: { username: 'Gone Goose' },
    artwork_url: 'https://i1.sndcdn.com/artworks-example.jpg', description: 'FREE DOWNLOAD: ' + authorURL
};
const html = data => new Response('<script>window.__sc_hydration = ' +
    JSON.stringify([{hydratable:'sound',data}]) + ';</script>');

test('default search uses public SoundCloud links, caches copies and rechecks access before playback', async t => {
    const music = new Melodicord();
    let policy = 'ALLOW';
    const pages = t.mock.method(globalThis, 'fetch', async key => {
        if (key === 'https://soundcloud.com/search/sounds?q=Gone%20Goose') {
            return new Response('<h2><a href="/gonegoose/obviously">Obviously</a></h2>');
        }
        assert.equal(key, url);
        return html({ ...publication, policy });
    });
    const [track] = await music.search('Gone Goose');
    policy = 'BLOCK';
    track.artists[0].name = 'changed';
    const [cached] = await music.search('sc: Gone Goose');
    assert.equal(cached.author.name, 'Gone Goose');
    assert.equal(pages.mock.callCount(), 2);
    await assert.rejects(music.resolveAudio(cached), /No audio provider/);
    assert.equal(pages.mock.callCount(), 3);
});

test('falls back to yt-dlp search and fetches the explicitly authorized author file', async t => {
    const lookup = t.mock.method(metadata, 'searchSoundCloudMetadata', async (query) => {
        assert.equal(query, 'Gone Goose Obviously (Original Mix)');
        return [{webpage_url:url},{webpage_url:'https://example.net/fake/audio'}];
    });
    const pages = t.mock.method(globalThis, 'fetch', async key => {
        if (key.startsWith('https://soundcloud.com/search/sounds?')) return new Response('<html></html>');
        assert.equal(key,url);
        return html(publication);
    });
    const mp3=Buffer.concat([Buffer.from('ID3'), Buffer.alloc(20)]);
    const binary = t.mock.method(http,'openMedia', async (link,hosts,signal) => {
        assert.equal(link.hostname,'www.dropbox.com');
        assert.equal(link.searchParams.get('raw'),'1');
        assert.ok(!hosts.includes('soundcloud.com'));
        assert.ok(signal instanceof AbortSignal);
        return Readable.from([mp3]);
    });
    const adapter=new SoundCloud();
    const [row]=await adapter.search('Gone Goose - Obviously (Original Mix)');
    assert.equal(row.title,'Obviously (Original Mix)');
    assert.equal(row.downloadAllowed,true);
    assert.equal(row.downloadFormat,'mp3');
    assert.equal(row.license,'cc-by-sa');
    assert.equal(row.milliseconds,290572);
    const plan=await adapter.resolve(new Track(row));
    assert.equal(plan.source,'soundcloud');
    assert.equal(binary.mock.callCount(),0);
    const sound=await plan.open(new AbortController().signal);
    const received=[];
    for await(const chunk of sound) received.push(chunk);
    assert.deepEqual(Buffer.concat(received),mp3);
    assert.equal(lookup.mock.callCount(),1);
    assert.equal(pages.mock.callCount(),4);
});

test('excludes private and restricted tracks, untrusted download hosts and unofficial permissions', async t => {
    let data=publication;
    const fetch=t.mock.method(globalThis,'fetch',async () => html(data));
    const cloud=new SoundCloud();
    assert.deepEqual(await cloud.search('https://soundcloud.com/gonegoose/obviously/s-secret'),[]);
    assert.equal(fetch.mock.callCount(),0);
    for(const override of [
        {license:'all-rights-reserved'},
        {description:'Listen: '+authorURL},
        {description:'FREE DOWNLOAD: https://untrusted.invalid/audio.mp3'},
        {description:'FREE DOWNLOAD: '+authorURL+'\nFREE DOWNLOAD: https://incompetech.com/different.mp3'}
    ]){
        data={...publication,...override};
        const [row]=await cloud.search(url);
        assert.equal(row.downloadAllowed,false);
        assert.equal(await cloud.resolve(new Track(row)),undefined);
    }
    for(const override of [{public:false},{policy:'BLOCK'},{has_drm:true},{policy:'SNIP'}]) {
        data={...publication,...override};
        assert.deepEqual(await cloud.search(url),[]);
    }
    data={...publication,license:'all-rights-reserved',downloadable:true,has_downloads_left:true};
    const [native]=await cloud.search(url);
    assert.equal(native.downloadAccess,'platform-button');
    assert.equal(native.downloadAllowed,false);
});

test('rechecks permission at open and rejects a link returning invalid audio', async t => {
    let data=publication;
    t.mock.method(globalThis,'fetch',async () => html(data));
    const binary=t.mock.method(http,'openMedia',async () => Readable.from([Buffer.from('<html>no audio</html>')]));
    const cloud=new SoundCloud();
    const [row]=await cloud.search(url);
    const plan=await cloud.resolve(new Track(row));
    data={...publication,description:''};
    await assert.rejects(plan.open(new AbortController().signal),/no longer authorized/);
    assert.equal(binary.mock.callCount(),0);
    data=publication;
    await assert.rejects(plan.open(new AbortController().signal),/did not return the advertised audio file/);
});
