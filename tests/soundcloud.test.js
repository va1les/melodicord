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
    const client = new Melodicord({ soundCloud: { api: false, fetch: async path => {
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
    const music = new Melodicord({ soundCloud: { api: false, fetch: async path => path === url ? html(publication) :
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
    const music = new Melodicord({ soundCloud: { api: false } });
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
    const adapter=new SoundCloud({ api: false });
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
    const cloud=new SoundCloud({ api: false });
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
        data={...publication,description:'',...override};
        assert.deepEqual(await cloud.search(url),[]);
    }
    data={...publication,has_drm:true,streamable:true};
    const [independent]=await cloud.search(url);
    assert.equal(independent.downloadAccess,'publisher-file');
    assert.equal(cloud.loaders(new Track(independent)).some(loader=>loader.name==='yt-dlp/stream'),false);
    assert.ok(await cloud.resolve(new Track(independent)));
    data={...publication,license:'all-rights-reserved',downloadable:true,has_downloads_left:true};
    const [native]=await cloud.search(url);
    assert.equal(native.downloadAccess,'platform-button');
    assert.equal(native.downloadAllowed,false);
});

test('rechecks permission at open and rejects a link returning invalid audio', async t => {
    let data=publication;
    t.mock.method(globalThis,'fetch',async () => html(data));
    const binary=t.mock.method(http,'openMedia',async () => Readable.from([Buffer.from('<html>no audio</html>')]));
    const cloud=new SoundCloud({ api: false });
    const [row]=await cloud.search(url);
    const plan=await cloud.resolve(new Track(row));
    data={...publication,description:''};
    await assert.rejects(plan.open(new AbortController().signal),/no longer authorized/);
    assert.equal(binary.mock.callCount(),0);
    data=publication;
    await assert.rejects(plan.open(new AbortController().signal),/did not return the advertised audio file/);
});

test('stream hints distinguish encrypted, mixed, partial and unknown formats without probing during search', async t => {
    const row = { ...publication, description: '', streamable: true, license: 'all-rights-reserved' };
    const locked = { format: { protocol: 'cbc-encrypted-hls' } };
    const clear = { format: { protocol: 'hls' } };
    let formats;
    const music = new Melodicord({ soundCloud: { api: false, fetch: async () => html({ ...row, media: { transcodings: formats } }) } });
    t.after(() => music.dispose());
    const cloud = music.soundCloud;
    const inspect = t.mock.method(cloud.ytDlp, 'inspect', assert.fail);
    const open = t.mock.method(cloud.ytDlp, 'openSoundCloudStream', assert.fail);
    for (const [items, status, access] of [
        [undefined, 'unknown', undefined], [[], 'unknown', undefined], [[locked, {}], 'unknown', undefined],
        [[clear], 'candidate', 'public-stream'], [[locked, clear], 'candidate', 'public-stream'],
        [[{ ...clear, snipped: true }], 'preview', 'unavailable'],
        [[locked, { ...clear, snipped: true }], 'protected', 'unavailable']
    ]) {
        formats = items;
        const track = await music.details(url);
        assert.equal(track.streamStatus, status);
        assert.equal(track.downloadAccess, access);
        assert.equal(track.playbackAvailable, true);
        if (status === 'protected') {
            assert.deepEqual(cloud.loaders(track), []);
            await assert.rejects(music.download(track, { retries: 2, fallback: false }), { code: 'DRM_PROTECTED', retryable: false });
            await assert.rejects(music.resolveAudio(track), { code: 'DRM_PROTECTED' });
        }
    }
    const stale = new Track({ id: String(row.id), from: 'soundcloud', title: 'Old', url,
        downloadAccess: 'public-stream', playbackAvailable: true, milliseconds: row.duration });
    await assert.rejects(music.download(stale, { fallback: false }), { code: 'DRM_PROTECTED' });
    assert.equal(inspect.mock.callCount() + open.mock.callCount(), 0);
});

test('ordered pool reuses canonical metadata, refills slots and retries only missing pages after partial failure', async t => {
    const pages = [1, 2, 2, 3, 4].map(id => '<h2><a href="/group/song' + id + '"></a></h2>').join('');
    const calls = [];
    let release, active = 0, peak = 0, fail = true;
    const first = new Promise(resolve => { release = resolve; });
    const music = new Melodicord({ soundCloud: { api: false, concurrency: 2, fetch: async path => {
        if (path.includes('/search/')) return new Response(pages);
        const id = Number(path.at(-1));
        calls.push(id);
        peak = Math.max(peak, ++active);
        if (id === 1) await first;
        if (id === 3) release();
        active--;
        if (id === 2 && fail) return new Response('', { status: 503 });
        return html({ ...publication, id, title: 'Song ' + id, permalink_url: path });
    } } });
    t.after(() => music.dispose());
    const rows = await music.search('group', { signal: AbortSignal.timeout(2000) });
    assert.deepEqual(rows.map(t => t.id), ['1', '3', '4']);
    assert.equal(peak, 2);
    assert.deepEqual(calls, [1, 2, 3, 4]);
    fail = false;
    assert.deepEqual((await music.search('group')).map(t => t.id), ['1', '3', '4']);
    const time = Date.now();
    t.mock.method(Date, 'now', () => time + 61000);
    assert.deepEqual((await music.search('group')).map(t => t.id), ['1', '2', '3', '4']);
    assert.equal((await music.search('Gone Goose - Song 1', { limit: 1 }))[0].id, '1');
    assert.deepEqual(calls, [1, 2, 3, 4, 2]);
});

test('identical search subscribers cancel independently and rate limits stop queued requests', async t => {
    const controller = new AbortController();
    const gate = Promise.withResolvers();
    const called = Promise.withResolvers();
    let calls = 0;
    const music = new Melodicord({ soundCloud: { api: false, concurrency: 1, fetch: async (path, { signal }) => {
        calls++;
        if (path.includes('/search/')) {
            called.resolve();
            await gate.promise;
            signal.throwIfAborted();
            return new Response('<h2><a href="/gonegoose/obviously"></a></h2><h2><a href="/group/two"></a></h2>');
        }
        if (path === url) return html(publication);
        return new Response('', { status: 429, headers: { 'Retry-After': '10' } });
    } } });
    t.after(() => music.dispose());
    const one = music.search('song', { signal: controller.signal });
    const two = music.search('song');
    await called.promise;
    controller.abort();
    await assert.rejects(one, { name: 'AbortError' });
    gate.resolve();
    assert.equal((await two)[0].id, '12345');
    await assert.rejects(music.search('song'), { code: 'RATE_LIMIT' });
    assert.equal(calls, 3);
});

test('cancelling the last reader releases the pool and a new caller can retry the same page', async t => {
    const started = Promise.withResolvers();
    const stopped = Promise.withResolvers();
    let startedOnce = false;
    const music = new Melodicord({ soundCloud: { api: false, concurrency: 1, fetch: async (path, { signal }) => {
        if (path.includes('/search/')) return new Response('<h2><a href="/gonegoose/obviously"></a></h2>');
        if (startedOnce) return html(publication);
        startedOnce = true;
        started.resolve();
        return new Promise((_, reject) => signal.addEventListener('abort', () => {
            stopped.resolve();
            reject(signal.reason);
        }, { once: true }));
    } } });
    t.after(() => music.dispose());
    const controller = new AbortController();
    const pending = music.search('song', { signal: controller.signal });
    await started.promise;
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await stopped.promise;
    assert.equal((await music.search('song'))[0].id, '12345');
});

test('retrying a transient alternative does not reopen a protected route', async t => {
    const { ProtectedStreamError, ProviderError } = require('melodicord');
    const protectedRoute = t.mock.fn(async () => { throw new ProtectedStreamError(); });
    const retry = t.mock.fn(async () => { throw new ProviderError('TIMEOUT', 'test', 'Timed out.', { retryable: true }); });
    const music = new Melodicord({ audioProviders: [{ name: 'soundcloud', loaders: () => [
        { name: 'stream', resolve: protectedRoute }, { name: 'other', resolve: retry }
    ] }] });
    t.after(() => music.dispose());
    const track = new Track({ id: '1', from: 'soundcloud', title: 'Example' });
    await assert.rejects(music.download(track, { retries: 1 }), error =>
        error.code === 'DOWNLOAD_FAILED' && error.errors[0].code === 'DRM_PROTECTED' && error.errors[1].code === 'TIMEOUT');
    assert.equal(protectedRoute.mock.callCount(), 1);
    assert.equal(retry.mock.callCount(), 2);
});

test('public collections keep exact IDs, page lazily and skip changed or private recordings', async () => {
    const calls = [];
    const provider = new SoundCloud({api: false, fetch: async link => {
        calls.push(link);
        if (link.includes('/search/sets?')) return new Response(['a','b','c'].map(key =>
            '<h2><a href="/artist/sets/' + key + '">Test</a></h2>').join(''));
        if (link.includes('/sets/')) return new Response('<script>window.__sc_hydration = ' +
            JSON.stringify([{hydratable:'playlist', data:{
                id: link.endsWith('a') ? 1 : 2, permalink_url: link, sharing:'public', public: !link.endsWith('c'),
                title:'Example', is_album:link.endsWith('a'), user:{username:'Artist'},
                tracks:[{id:12, public:false},{id:13,policy:'SNIP'},{id:12345},{id:99999}]
            }}]) + ';</script>');
        if (link.startsWith('https://w.soundcloud.com/')) return new Response('<link rel="canonical" href="'+url+'">');
        assert.equal(link,url);
        return html(publication);
    }});
    const sets = await provider.searchCollections('Artist');
    assert.deepEqual(sets.map(s=>s.type), ['album','playlist']);
    assert.equal(calls.length,4);
    assert.deepEqual(sets[0].trackIds,['12345','99999']);
    const page = await provider.collectionPage(sets[0].url,'album',0,1);
    assert.equal(page[0].album, 'Example');
    assert.equal(page[0].id,'12345');
    assert.deepEqual(await provider.collectionPage(sets[0].url,'album',1,1),[]);
    await assert.rejects(provider.collectionPage('https://localhost/a/sets/b','album',0,1), /Invalid/);
});

function apiFixture(respond, options = {}) {
    const calls = [];
    let generation = 0;
    const fetch = async (target, init) => {
        const { hostname, pathname, searchParams } = new URL(target);
        calls.push(pathname);
        assert.equal(init.redirect, 'error');
        if (target === 'https://soundcloud.com/') {
            generation++;
            return new Response('<script src="https://a-v2.sndcdn.com/app.js"></script><script src="https://other.invalid/app.js"></script>');
        }
        if (hostname === 'a-v2.sndcdn.com') return new Response('client_id:"' + String(generation).repeat(32) + '"');
        if (hostname === 'api-v2.soundcloud.com') assert.equal(searchParams.get('client_id'), String(generation).repeat(32));
        return respond(pathname, searchParams, init, generation);
    };
    return { cloud: new SoundCloud({ ...options, fetch }), calls, fetch };
}

test('URL resolution checks exact API resources and defers artist uploads and set pages', async t => {
    const profile = 'https://soundcloud.com/gonegoose';
    const user = { kind: 'user', id: 8, username: 'Gone Goose', permalink_url: profile };
    const other = { ...user, id: 9, permalink_url: profile + '-other' };
    const set = profile + '/sets/long';
    const { fetch, calls } = apiFixture((path, params) => {
        if (path === '/users/8/tracks') return Response.json({ collection: [
            { ...publication, user: other, id: 54321 }, { ...publication, user }
        ] });
        assert.equal(path, '/resolve');
        switch (params.get('url')) {
            case profile: return Response.json(user);
            case profile + '-unavailable': return Response.json(other);
            case set: return Response.json({ id: 99, kind: 'playlist', user, title: 'Long', permalink_url: set,
                public: true, tracks: Array.from({ length: 501 }, (_, i) => ({ id: i + 1 })) });
            case url: return Response.json(publication);
            default: return new Response(null, { status: 404 });
        }
    });
    const client = new Melodicord({ soundCloud: { fetch } });
    t.after(() => client.dispose());
    assert.equal((await client.resolveUrl(profile + '/tracks')).artist.id, '8');
    assert.deepEqual(calls.splice(0), ['/', '/app.js', '/resolve']);
    assert.equal((await client.resolveUrl(url)).track.id, '12345');
    const { collection } = await client.resolveUrl(set);
    assert.equal(collection.trackIds.length, 500);
    assert.equal(collection.trackIds.at(-1), '500');
    await assert.rejects(client.resolveUrl(profile + '-unavailable'), { code: 'NOT_FOUND' });
    await assert.rejects(client.resolveUrl(profile + '/missing'), { code: 'NOT_FOUND' });
    assert.deepEqual(calls.splice(0), ['/resolve', '/resolve', '/resolve', '/resolve']);
    assert.deepEqual((await client.artistTracks(profile)).map(track => track.id), ['12345']);
    assert.deepEqual(calls, ['/users/8/tracks']);
});

test('JSON catalog shares public client discovery, refreshes once and filters restricted or malformed rows', async () => {
    const { cloud, calls } = apiFixture((path, params, init, generation) => {
        assert.equal(path, '/search/tracks');
        assert.equal(params.get('limit'), '8');
        if (generation === 1) return new Response(null, { status: 401 });
        return Response.json({ collection: [
            { ...publication, media: { transcodings: [{ url: 'https://private.invalid/audio', format: { protocol: 'hls' } }] } },
            ...[{ sharing: 'private' }, { secret_token: 'hidden' }, { policy: 'BLOCK' }, { policy: 'SNIP' },
                { permalink_url: url + '?secret_token=x' }, { id: 0 }, { permalink_url: 'https://localhost/a/b' }]
                .map(params => ({ ...publication, ...params }))
        ] });
    });
    const [a, b] = await Promise.all([cloud.search('Gone Goose - Obviously (Original Mix)'), cloud.search('Goose')]);
    assert.deepEqual(a.map(row => row.id), ['12345']);
    assert.deepEqual(a, b);
    assert.equal(calls.filter(path => path === '/').length, 2);
    assert.equal(calls.filter(path => path === '/app.js').length, 2);
    assert.doesNotMatch(JSON.stringify(a), /client_id|private\.invalid|secret_token/);
    await cloud.search('another');
    assert.equal(calls.at(-1), '/search/tracks');
});

test('empty JSON stays empty, malformed schemas and transient server errors use HTML', async () => {
    const { cloud, calls } = apiFixture((path, params) => {
        if (path === '/search/tracks') {
            if (params.get('q') === 'empty') return Response.json({ collection: [] });
            if (params.get('q') === 'invalid') return Response.json({ data: [] });
            return new Response(null, { status: 503 });
        }
        if (path === '/search/sounds') return new Response('<h2><a href="/gonegoose/obviously">Song</a></h2>');
        assert.equal(path, '/gonegoose/obviously');
        return html(publication);
    });
    assert.deepEqual(await cloud.search('empty'), []);
    assert.equal(calls.length, 3);
    assert.equal((await cloud.search('invalid'))[0].id, '12345');
    assert.deepEqual(calls.slice(-3), ['/search/tracks', '/search/sounds', '/gonegoose/obviously']);
    assert.equal((await cloud.search('fallback'))[0].id, '12345');
    assert.deepEqual(calls.slice(-2), ['/search/tracks', '/search/sounds']);
});

test('one download shares a resolve snapshot across routes but rechecks expired publisher grants', async t => {
    let now = 1000;
    t.mock.method(Date, 'now', () => now);
    const { cloud, calls } = apiFixture((path, params) => {
        assert.equal(path, '/resolve');
        assert.equal(params.get('url'), url);
        return Response.json({ ...publication, streamable: true, description: now < 61000 ? publication.description : '' });
    });
    const signal = new AbortController().signal;
    const track = new Track({ id: '12345', from: 'soundcloud', title: 'Song', url,
        downloadAllowed: true, playbackAvailable: true, milliseconds: 290572 });
    const [native, publisher, stream] = cloud.loaders(track);
    assert.equal(await native.resolve(signal), undefined);
    const file = await publisher.resolve(signal);
    assert.equal((await stream.resolve(signal)).id, track.id);
    assert.equal(calls.filter(path => path === '/resolve').length, 1);
    now += 60001;
    await assert.rejects(file.open(signal), /no longer authorized/);
    assert.equal(calls.filter(path => path === '/resolve').length, 2);
});

test('warmup prepares batch lookup, ordered repeats and pages without per-track network requests', async t => {
    const link = 'https://soundcloud.com/group/sets/album';
    const ids = Array.from({ length: 50 }, (_, i) => String(i + 1));
    const { cloud, calls } = apiFixture((path, params) => {
        if (path === '/resolve') return Response.json({
            id: 101, kind: 'playlist', public: true, is_album: true, title: 'Release', user: publication.user,
            permalink_url: link, tracks: [...ids, ids[0]].map(id => ({ id, kind: 'track' }))
        });
        assert.equal(path, '/tracks');
        const requested = params.get('ids').split(',');
        assert.ok(requested.length <= 50);
        return Response.json(requested.reverse().map(id => ({
            ...publication, id, permalink_url: 'https://soundcloud.com/group/song-' + id
        })));
    });
    t.mock.method(cloud.ytDlp, 'trackLinks', assert.fail);
    const signal = AbortSignal.timeout(2000);
    assert.equal(await cloud.warmup(signal), true);
    assert.deepEqual((await cloud.collection(link, 'album', signal)).map(row => row.id), [...ids, ids[0]]);
    assert.deepEqual(calls.slice(2), ['/resolve', '/tracks']);
    assert.deepEqual((await cloud.collectionPage(link, 'album', 48, 3)).map(row => row.id), ['49', '50', '1']);
    assert.equal(calls.length, 4);
    await assert.rejects(cloud.warmup(AbortSignal.abort()), { name: 'AbortError' });
});

test('hydration reader cancels at the closing script across UTF-8 and marker boundaries', async () => {
    const body = Buffer.from('<script>window.__sc_hydration=' +
        JSON.stringify([{ hydratable: 'sound', data: { ...publication, title: 'Café' } }]) + ';</script>');
    let reads = 0, cancelled = false;
    const cloud = new SoundCloud({ api: false, userAgent: 'Catalog test', fetch: async (_, init) => {
        assert.equal(init.headers['User-Agent'], 'Catalog test');
        return new Response(new ReadableStream({
            pull(controller) {
                controller.enqueue(reads < body.length ? body.subarray(reads, reads + 1) : Buffer.alloc(65536));
                reads++;
            },
            cancel() { cancelled = true; }
        }, { highWaterMark: 0 }));
    } });
    assert.equal((await cloud.search(url))[0].title, 'Café');
    assert.ok(cancelled);
    assert.equal(reads, body.length);
});

test('one page of a collection excludes API substitutions without resolving the rest', async () => {
    const link = 'https://soundcloud.com/group/sets/page';
    const { cloud, calls } = apiFixture((path, params) => {
        if (path === '/resolve') return Response.json({
            id: 102, public: true, title: 'List', user: publication.user, permalink_url: link,
            tracks: [1, 2, 3, 4].map(id => ({ id }))
        });
        assert.ok(['2,3', '3'].includes(params.get('ids')));
        return Response.json([{ ...publication, id: 2 }, { ...publication, id: 3, public: false }, { ...publication, id: 4 }]);
    });
    const page = await cloud.collectionPage(link, 'playlist', 1, 2);
    assert.deepEqual(page.map(row => row.id), ['2']);
    assert.equal(calls.filter(path => path === '/tracks').length, 1);
    await assert.rejects(cloud.collection(link, 'playlist', AbortSignal.timeout(1000), 2, 1), { code: 'INCOMPLETE_COLLECTION' });
});

test('API deadlines fall back to HTML, three failures suspend the API and a probe every 30 s restores it', async t => {
    let now = Date.now(), attempts = 0;
    t.mock.method(Date, 'now', () => now);
    const keepAlive = setTimeout(() => {}, 5000);
    t.after(() => clearTimeout(keepAlive));
    const { cloud } = apiFixture((path, params, { signal }) => {
        if (path === '/search/tracks') {
            if (++attempts > 3) return Response.json({ collection: [] });
            return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
        }
        if (path === '/search/sounds') return new Response('<h2><a href="/gonegoose/obviously">Song</a></h2>');
        return html(publication);
    }, { apiTimeout: 20 });
    for (let n = 0; n < 4; n++) assert.equal((await cloud.search('timeout ' + n))[0].id, '12345');
    assert.equal(attempts, 3);
    now += 29000;
    assert.equal((await cloud.search('still suspended'))[0].id, '12345');
    assert.equal(attempts, 3);
    now += 1001;
    assert.deepEqual(await cloud.search('probe'), []);
    assert.equal(attempts, 4);
    assert.deepEqual(await cloud.search('recovered'), []);
    assert.equal(attempts, 5);
});

const manifest = '#EXTM3U\n#EXT-X-MAP:URI="init"\n' +
    [1, 2, 3, 4].map(i => '#EXTINF:10,\n' + i + '\n').join('') + '#EXT-X-ENDLIST';

function mediaFixture(respond, text = manifest, change = {}) {
    const track = new Track({ id: '12345', from: 'soundcloud', title: 'Song', url,
        playbackAvailable: true, milliseconds: 40000 });
    const data = { ...publication, description: '', streamable: true, duration: 40000, track_authorization: 'fixture',
        media: { transcodings: [{ preset: 'aac_160k', format: { protocol: 'hls' },
            url: 'https://api-v2.soundcloud.com/media/soundcloud:tracks:12345/file/stream/hls' }] }, ...change };
    const handler = (path, params, init, generation) => {
        if (path === '/resolve') return Response.json(data);
        if (path.startsWith('/media/')) {
            assert.equal(params.get('track_authorization'), 'fixture');
            if (generation === 1) return new Response(null, { status: 403 });
            return Response.json({ url: 'https://test.media-streaming.soundcloud.cloud/list?signature=hidden' });
        }
        if (path === '/list') return new Response(text);
        return respond(path, init.signal);
    };
    return { ...apiFixture(handler), track };
}

test('native HLS refreshes an expired client, orders fragments and rejects unsafe or partial playlists', async () => {
    const { cloud, calls, track } = mediaFixture(async path => {
        if (path === '/1') await new Promise(resolve => setTimeout(resolve, 25));
        return new Response(path);
    });
    const signal = AbortSignal.timeout(3000);
    const audio = await cloud.loaders(track)[0].resolve(signal);
    assert.doesNotMatch(JSON.stringify(audio), /signature|fixture|client_id/);
    const stream = await audio.open(signal);
    assert.equal(Buffer.concat(await stream.toArray()).toString(), '/init/1/2/3/4');
    assert.equal(calls.filter(path => path === '/app.js').length, 2);
    for (const [invalid, code] of [
        [manifest.replace('#EXTINF', '#EXT-X-KEY:METHOD=AES-128\n#EXTINF'), 'DRM_PROTECTED'],
        [manifest.replace(':10,', ':1,'), 'AUDIO_UNAVAILABLE'],
        [manifest.replace('init', 'https://a.sndcdn.com.evil.test/private'), 'AUDIO_UNAVAILABLE']
    ]) {
        const fixture = mediaFixture(assert.fail, invalid);
        const source = await fixture.cloud.resolve(track, signal);
        await assert.rejects(source.open(signal), { code });
        assert.equal(fixture.calls.at(-1), '/list');
    }
});

test('native cancellation stops outstanding requests and CDN 403 permits the fallback loader', async t => {
    const controller = new AbortController();
    const started = Promise.withResolvers();
    let pending = 0;
    const { cloud, track } = mediaFixture((_, signal) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => { pending--; reject(signal.reason); });
        if (++pending === 5) started.resolve();
    }));
    const stream = await (await cloud.resolve(track)).open(controller.signal);
    const done = assert.rejects(stream.toArray(), { name: 'AbortError' });
    await started.promise;
    controller.abort();
    await done;
    assert.equal(pending, 0);

    const denied = mediaFixture(() => new Response(null, { status: 403 }));
    const music = new Melodicord({ audioProviders: [denied.cloud] });
    t.after(() => music.dispose());
    const fallback = t.mock.method(denied.cloud.ytDlp, 'openSoundCloudStream', async () => { throw new Error('test fallback'); });
    await assert.rejects(music.download(track, { output: require('node:os').tmpdir(), fallback: false }));
    assert.equal(fallback.mock.callCount(), 1);
});

require('./media')('preview shares three fragments, survives subscriber cancellation and expires on disposal', async t => {
    const fs = require('node:fs/promises');
    const directory = await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'sc-preview-'));
    t.after(() => fs.rm(directory, { force: true, recursive: true }));
    const bytes = require('node:child_process').execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
        'sine=duration=40', '-c:a', 'aac', '-movflags', 'empty_moov', '-frag_duration', '10000000', '-f', 'mp4', 'pipe:1']);
    const offsets = [0];
    for (let i = 0; i >= 0; ) {
        i = bytes.indexOf('moof', i + 4);
        if (i > 0) offsets.push(i - 4);
    }
    const { track, fetch, calls } = mediaFixture(path => {
        const i = path === '/init' ? 0 : Number(path.slice(1));
        return new Response(bytes.subarray(offsets[i], offsets[i + 1]));
    });
    const music = new Melodicord({ soundCloud: { fetch }, storage: { directory } });
    t.after(() => music.dispose());
    const controller = new AbortController();
    const cancelled = music.preview(track, { signal: controller.signal });
    const ready = Promise.all([music.preview(track), music.preview(track)]);
    controller.abort();
    await assert.rejects(cancelled, { name: 'AbortError' });
    const [a, b] = await ready;
    assert.deepEqual(a, b);
    assert.ok(a.milliseconds >= 29000 && a.milliseconds <= 30100);
    assert.equal(calls.filter(path => path === '/init').length, 1);
    assert.ok(!calls.includes('/4'));
    const count = calls.length;
    assert.deepEqual(await music.preview(track), a);
    assert.equal(calls.length, count);
    assert.match((await music.preview(track, { previewFormat: 'auto' })).path, /\.m4a$/);
    await music.dispose();
    assert.deepEqual(await fs.readdir(directory), []);
});

test('catalog API keeps profile IDs, pages tracks, filters sets and falls back on 503', async t => {
    const profile = 'https://soundcloud.com/gonegoose';
    const user = { kind: 'user', id: 8, username: 'Gone Goose', permalink_url: profile };
    const song = { ...publication, user };
    const album = { user, id: 10, title: 'Release', tracks: [song], public: true, is_album: true,
        permalink_url: profile + '/sets/album' };
    const { fetch, calls } = apiFixture((path, params) => {
        if (path === '/search/users') return Response.json({ collection: [user, { ...user, sharing: 'private' }] });
        if (path === '/users/8/tracks') return Response.json({ collection: [song, { ...song, policy: 'SNIP' }] });
        if (path === '/users/8/albums') return Response.json({ collection: [album, { ...album, public: false }] });
        if (path === '/search/tracks') {
            assert.equal(params.get('limit'), '50');
            assert.equal(params.get('offset'), '50');
            return Response.json({ collection: [song] });
        }
        if (path === '/search/playlists_without_albums') return new Response(null, { status: 503 });
        assert.equal(path, '/search/sets');
        return new Response('<html></html>');
    });
    const music = new Melodicord({ soundCloud: { fetch } });
    t.after(() => music.dispose());
    assert.deepEqual((await music.searchArtists('goose')).map(row => row.url), [profile]);
    assert.equal((await music.artistTracks(profile)).length, 1);
    assert.deepEqual((await music.searchAlbums(profile)).map(row => row.title), ['Release']);
    assert.ok(!calls.includes('/resolve'));
    assert.equal((await music.search('goose', { page: 2, limit: 50 }))[0].id, '12345');
    assert.deepEqual(await music.searchPlaylists('goose'), []);
    assert.equal(calls.at(-1), '/search/sets');
});

test('SQLite restores public search results after restart and never stores stream credentials', async t => {
    if (!process.getBuiltinModule('node:sqlite')) return t.skip('node:sqlite unavailable');
    const { SqliteCacheAdapter } = require('melodicord');
    const fs = require('node:fs/promises');
    const directory = await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'sc-cache-'));
    t.after(() => fs.rm(directory, { force: true, recursive: true }));
    const db = require('node:path').join(directory, 'catalog.sqlite');
    const { fetch, calls } = apiFixture(() => Response.json({ collection: [{ ...publication,
        track_authorization: 'test-grant', media: { transcodings: [{ url: 'https://test.sndcdn.com/signed' }] } }] }));
    for (let run = 0; run < 2; run++) {
        const adapter = new SqliteCacheAdapter(db);
        const sdk = new Melodicord({ cache: { adapter }, soundCloud: { fetch } });
        try {
            assert.equal((await sdk.search('goose'))[0].id, '12345');
            assert.equal(calls.length, 3);
            sdk.cache.set('soundcloud:ignored', { track_authorization: 'test-grant' });
        } finally {
            await sdk.dispose();
            adapter.close();
        }
    }
    const bytes = await fs.readFile(db);
    for (const marker of ['test-grant', '/signed', '1'.repeat(32)]) assert.ok(!bytes.includes(marker));
});

test('public client refresh keeps serving the current ID until discovery finishes', async t => {
    const { SoundCloudApi } = require('../dist/providers/SoundCloudApi');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
    const resume = Promise.withResolvers();
    let count = 0, pending;
    const api = new SoundCloudApi(async url => {
        if (url === 'https://soundcloud.com/') return '<script src="https://a-v2.sndcdn.com/test.js"></script>';
        if (++count === 2) await resume.promise;
        return 'client_id:"' + String(count).repeat(32) + '"';
    }, run => pending = run(new AbortController().signal));
    const signal = new AbortController().signal;
    await api.getClientId(signal);
    t.mock.timers.tick(8 * 3600000 - 600000);
    assert.ok(pending);
    assert.equal(await api.getClientId(signal), '1'.repeat(32));
    resume.resolve();
    await pending;
    t.mock.timers.tick(600001);
    assert.equal(await api.getClientId(signal), '2'.repeat(32));
    api.dispose();
    t.mock.timers.tick(8 * 3600000);
    assert.equal(count, 2);
});

test('waveform reads the public loudness profile once, pools it and resolves older tracks by URL', async () => {
    const wave = 'https://wave.sndcdn.com/abcd1234_m.json';
    let waves = 0;
    const { cloud } = apiFixture(path => {
        if (path === '/resolve') return Response.json({ ...publication, streamable: true, waveform_url: wave });
        if (path === '/abcd1234_m.json') {
            waves++;
            return Response.json({ width: 8, height: 100, samples: [10, 50, 20, 100, 0, 30, 60, 40] });
        }
        return new Response(null, { status: 404 });
    });
    const signal = AbortSignal.timeout(5000);
    assert.deepEqual(await cloud.waveform({ waveform: wave }, 4, signal), [0.5, 1, 0.3, 0.6]);
    assert.deepEqual(await cloud.waveform({ url }, 2, signal), [1, 0.6]);
    assert.equal(waves, 1);
    assert.equal(await cloud.waveform({ waveform: 'https://wave.sndcdn.com.evil.test/abcd_m.json' }, 4, signal), undefined);
    const sdk = new Melodicord({ soundCloud: { fetch: async () => new Response('nope', { status: 500 }) } });
    try {
        assert.deepEqual(await sdk.waveform(new Track({ from: 'soundcloud', id: '1', title: 'Song', waveform: wave })), []);
        assert.equal(new Track({ from: 'soundcloud', title: 'Song', waveform: wave }).toJSON().waveform, wave);
    } finally {
        await sdk.dispose();
    }
});

test('downloads too long for the size limit fail at once with SIZE_LIMIT', async t => {
    const fs = require('node:fs/promises');
    const directory = await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'sc-size-'));
    t.after(() => fs.rm(directory, { force: true, recursive: true }));
    let requests = 0;
    const sdk = new Melodicord({ soundCloud: { fetch: async () => { requests++; return new Response(null, { status: 500 }); } } });
    try {
        const mix = new Track({ from: 'soundcloud', id: '7', title: 'Mix', url, milliseconds: 3 * 3600000,
            playbackAvailable: true, streamStatus: 'candidate', downloadAccess: 'public-stream' });
        await assert.rejects(sdk.download(mix, { output: directory, format: 'auto', maxBytes: 49000000, retries: 0 }),
            { code: 'SIZE_LIMIT' });
        assert.equal(requests, 0);
    } finally {
        await sdk.dispose();
    }
});

test('SQLite writes are batched into one transaction per turn and flushed on close', async t => {
    if (!process.getBuiltinModule('node:sqlite')) return t.skip('node:sqlite unavailable');
    const { SqliteCacheAdapter } = require('melodicord');
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const directory = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'sc-batch-'));
    t.after(() => fs.rm(directory, { force: true, recursive: true }));
    const file = path.join(directory, 'catalog.sqlite');
    const adapter = new SqliteCacheAdapter(file);
    const entry = { value: { title: 'x' }, expires: Date.now() + 60000, size: 10 };
    for (let i = 0; i < 300; i++) adapter.set('metadata:soundcloud:track:' + i, entry);
    adapter.delete('metadata:soundcloud:track:0');
    adapter.close();
    const reopened = new SqliteCacheAdapter(file);
    try {
        assert.equal(reopened.size, 299);
        assert.ok(!reopened.has('metadata:soundcloud:track:0'));
    } finally {
        reopened.close();
    }
});

test('stream() passes fragments on as they arrive, names the container and cancels with the caller', async t => {
    const gate = Promise.withResolvers();
    const { fetch, track } = mediaFixture(async path => {
        if (path === '/4') await gate.promise;
        return new Response(path);
    });
    const music = new Melodicord({ soundCloud: { fetch } });
    t.after(() => music.dispose());
    const opened = await music.stream(track);
    assert.deepEqual({ container: opened.container, mime: opened.mime, milliseconds: opened.milliseconds,
        seekable: opened.seekable }, { container: 'mp4', mime: 'audio/mp4', milliseconds: 40000, seekable: false });
    assert.doesNotMatch(JSON.stringify(Object.keys(opened)), /url|signature/);
    const reader = opened.stream[Symbol.asyncIterator]();
    // The first fragments are readable while the last one is still on its way.
    assert.equal(String((await reader.next()).value), '/init');
    assert.equal(String((await reader.next()).value), '/1');
    gate.resolve();
    let rest = '';
    for (let r = await reader.next(); !r.done; r = await reader.next()) rest += r.value;
    assert.equal(rest, '/2/3/4');

    const stalled = mediaFixture((_, signal) => new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
    const second = new Melodicord({ soundCloud: { fetch: stalled.fetch } });
    t.after(() => second.dispose());
    const controller = new AbortController();
    const live = await second.stream(stalled.track, { signal: controller.signal });
    const read = live.stream.toArray();
    controller.abort();
    await assert.rejects(read);
    assert.ok(live.stream.destroyed);
});
