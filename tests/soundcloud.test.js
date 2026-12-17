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

test('catalog separates releases and playlists, resolves missing IDs in order and preserves album context', async t => {
    const profile = 'https://soundcloud.com/gonegoose';
    const owner = { id: 8, username: 'Gone Goose', permalink_url: profile, verified: true };
    const album = profile + '/sets/album';
    const list = profile + '/sets/favorites';
    const song = { ...publication, user: owner, publisher_metadata: { explicit: false }, playback_count: 0 };
    const next = { ...song, title: 'Again', id: 67890, permalink_url: profile + '/again' };
    const page = (hydratable, data) => new Response('<script>window.__sc_hydration = ' +
        JSON.stringify([{ hydratable, data }]) + ';</script>');
    const client = new Melodicord({ soundCloud: { fetch: async path => {
        if (path.endsWith('/search/sets?q=Goose')) {
            return new Response('<h2><a href="/gonegoose/sets/favorites"></a></h2><h2><a href="/gonegoose/sets/album"></a></h2>');
        }
        if (path === profile) return page('user', owner);
        if (path === profile + '/albums') return new Response('<a itemprop="url" href="/gonegoose/sets/album">');
        if (path === next.permalink_url) return html(next);
        if (path === album || path === list) return page('playlist', {
            user: owner, id: path === album ? 11 : 22, title: 'Set', permalink_url: path, public: true,
            is_album: path === album, release_date: '2025-01-03T00:00:00Z', track_count: 3,
            tracks: [song, { kind: 'track', id: next.id, policy: 'MONETIZE' }, song]
        });
        assert.fail('Unexpected catalog request');
    } } });
    t.after(() => client.dispose());
    const resolve = t.mock.method(client.soundCloud.ytDlp, 'trackLinks', async ids => {
        assert.deepEqual(ids, ['67890']);
        return new Map([['67890', next.permalink_url]]);
    });
    const [artist] = await client.searchArtists(profile);
    assert.equal(artist.verified, true);
    const albums = await client.searchAlbums('sc: Goose');
    assert.deepEqual(albums.map(row => row.url), [album]);
    const [playlist] = await client.searchPlaylists('Goose');
    const [first] = await client.collection(playlist.from, list, 'playlist', { limit: 1 });
    assert.equal(first.album, undefined);
    assert.equal(first.trackNumber, undefined);
    assert.equal(resolve.mock.callCount(), 0);
    const tracks = await client.collection('soundcloud', albums[0].id, 'album');
    assert.deepEqual(tracks.map(track => track.id), ['12345', '67890', '12345']);
    const [second] = await client.collection('soundcloud', album, 'album', { offset: 1, limit: 1 });
    assert.equal(resolve.mock.callCount(), 1);
    assert.equal(second.trackNumber, 2);
    assert.equal(second.trackTotal, 3);
    assert.equal(second.releaseDate, '2025-01-03');
    assert.equal(second.albumArtist, artist.name);
    assert.equal((await client.details(next.permalink_url, { includeAlbum: true })).trackNumber, 2);
    second.requestedBy = 'private';
    second.filename = 'private.mp3';
    second.audio = { source: 'example', id: 'private', url: 'https://private.example' };
    const data = JSON.parse(JSON.stringify(second));
    assert.equal(data.duration, '04:50');
    assert.equal(data.stats.plays, 0);
    assert.equal(data.explicit, false);
    assert.equal(data.playlist.id, '11');
    assert.ok(!JSON.stringify(data).includes('private'));
    await assert.rejects(client.collection('soundcloud', album, 'playlist'), { code: 'COLLECTION_NOT_FOUND' });
    await assert.rejects(client.searchAlbums(album + '?secret_token=x'), { code: 'INVALID_QUERY' });
});

test('a set never substitutes a private track or a different recording for a missing ID', async t => {
    const album = 'https://soundcloud.com/gonegoose/sets/test';
    const music = new Melodicord({ soundCloud: { fetch: async path => path === url ? html(publication) :
        new Response('<script>window.__sc_hydration = ' + JSON.stringify([{ hydratable: 'playlist', data: {
            user: publication.user, public: true, is_album: true, title: 'Test', id: 10, permalink_url: album,
            tracks: [{ id: 42, kind: 'track' }, { ...publication, public: false }]
        } }]) + ';</script>') } });
    t.after(() => music.dispose());
    const resolve = t.mock.method(music.soundCloud.ytDlp, 'trackLinks', async () => new Map([['42', url]]));
    await assert.rejects(music.collection('soundcloud', album, 'album'), { code: 'INCOMPLETE_COLLECTION' });
    assert.equal(resolve.mock.callCount(), 0);
    await assert.rejects(music.collection('soundcloud', album, 'album', { limit: 1 }), { code: 'INCOMPLETE_COLLECTION' });
    assert.equal(resolve.mock.callCount(), 1);
});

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
