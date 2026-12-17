const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const processModule = require('node:child_process');
const { searchSoundCloudMetadata } = require('../dist/providers/YtDlpSearch');
const { YtDlp } = require('melodicord');

function fakeProcess() {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => { child.killed = true; return true; };
    return child;
}

test('yt-dlp file mode selects only official downloads, enforces identity and rejects partial process output', async t => {
    const yt = new YtDlp();
    const url = 'https://soundcloud.com/artist/song';
    const signal = new AbortController().signal;
    const formats = [{ format_id: 'preview' }, { format_id: 'hls_aac_160k' }, { format_id: 'restricted', has_drm: true }];
    const spawn = t.mock.method(processModule, 'spawn', (_, args, options) => {
        const child = fakeProcess();
        assert.equal(options.shell, false);
        assert.deepEqual(args.slice(-2), ['--', url]);
        queueMicrotask(() => {
            if (args.includes('--simulate')) {
                child.stdout.end(JSON.stringify({ id: '123', formats }));
                child.emit('close', 0);
            } else {
                assert.equal(args[args.indexOf('-f') + 1], 'download');
                assert.equal(args[args.indexOf('-o') + 1], '-');
                child.stdout.end('partial');
                child.stderr.write('HTTP Error 403: secret');
                child.emit('close', 1);
            }
        });
        return child;
    });
    await assert.rejects(yt.inspect('https://localhost/a/b'), /Unsupported/);
    await assert.rejects(yt.openDownload(url, '123', signal), /No authorized/);
    formats.push({ format_id: 'download', ext: 'flac' });
    await assert.rejects(yt.openDownload(url, '234', signal), /ID changed/);
    const stream = await yt.openDownload(url, '123', signal);
    await assert.rejects(stream.toArray(), /^Error: yt-dlp HTTP 403$/);
    assert.equal(spawn.mock.callCount(), 4);
});

test('one SoundCloud process verifies the selected stream before returning any audio', async t => {
    const yt = new YtDlp({ soundCloudCookies: 'unused.txt' });
    const url = 'https://soundcloud.com/artist/song';
    const signal = new AbortController().signal;
    const selected = { id: '123', duration: 97.36, format_id: 'hls_aac_160k', ext: 'm4a' };
    const spawn = t.mock.method(processModule, 'spawn', (_, args) => {
        const child = fakeProcess();
        assert.ok(args.includes('--no-cookies'));
        assert.ok(!args.includes('unused.txt'));
        assert.ok(!args.includes('--simulate'));
        assert.ok(args.includes('--abort-on-unavailable-fragments'));
        assert.ok(args.includes('id=123'));
        assert.ok(args.includes('abr,tbr'));
        assert.match(args[args.indexOf('-f') + 1], /preview/);
        queueMicrotask(() => {
            child.stderr.write('melodicord:');
            child.stderr.write(JSON.stringify(selected) + '\n');
            child.stdout.end('bytes');
            child.emit('close', 0);
        });
        return child;
    });
    selected.format_note = 'Preview';
    await assert.rejects(yt.openSoundCloudStream(url, '123', 97358, signal), /No full public/);
    delete selected.format_note;
    selected.has_drm = true;
    await assert.rejects(yt.openSoundCloudStream(url, '123', 97358, signal), /No full public/);
    delete selected.has_drm;
    await assert.rejects(yt.openSoundCloudStream(url, '123', 180000, signal), /duration/);
    const calls = spawn.mock.callCount();
    const stream = await yt.openSoundCloudStream(url, '123', 97358, signal);
    assert.equal(Buffer.concat(await stream.toArray()).toString(), 'bytes');
    assert.equal(spawn.mock.callCount(), calls + 1);
});

test('yt-dlp SoundCloud runner passes one fixed, bounded search without shell, auth or downloads', async t => {
    const child = fakeProcess();
    const spawn = t.mock.method(processModule, 'spawn', (executable, args, settings) => {
        assert.equal(executable, 'custom-yt-dlp.exe');
        assert.equal(settings.shell, false);
        assert.equal(settings.windowsHide, true);
        assert.deepEqual(settings.stdio, ['ignore', 'pipe', 'pipe']);
        assert.deepEqual(args.slice(-2), ['--', 'scsearch20:--config-location "other" & echo nope']);
        for (const flag of ['--ignore-config', '--no-plugin-dirs', '--no-cookies', '--no-cookies-from-browser',
            '--no-cache-dir', '--no-js-runtimes', '--simulate', '--skip-download', '--flat-playlist', '--dump-single-json']) {
            assert.ok(args.includes(flag), flag);
        }
        queueMicrotask(() => {
            child.stdout.write(JSON.stringify({ entries: [{
                id: '934', title: 'Rare Song', uploader: 'Café', artists: ['Artist'],
                license: 'cc-by', description: 'Artist authorized download.', duration: 183,
                webpage_url: 'https://soundcloud.com/artist/rare-song?ref=discard',
                url: 'https://secret.example/private', formats: [{ url: 'https://secret.example/media' }]
            }, {
                id: '934', title: 'Duplicate'
            }, {
                id: 'bad', title: 'Bad'
            }] }));
            child.emit('close', 0);
        });
        return child;
    });
    const output = await searchSoundCloudMetadata('--config-location "other" & echo nope', {
        executable: 'custom-yt-dlp.exe', limit: 500
    });
    assert.equal(spawn.mock.callCount(), 1);
    assert.deepEqual(output.map(({ id, title, uploader, duration, license, description, webpage_url }) =>
        [id, title, uploader, duration, license, description, webpage_url]), [
        ['934', 'Rare Song', 'Café', 183, 'cc-by', 'Artist authorized download.', 'https://soundcloud.com/artist/rare-song']
    ]);
    assert.ok(!JSON.stringify(output).includes('secret.example'));
});

test('yt-dlp SoundCloud runner cannot accept direct, secret, or arbitrary URLs', async t => {
    const spy = t.mock.method(processModule, 'spawn', () => { throw new Error('must not spawn'); });
    for (const query of ['https://soundcloud.com/a/b', 'https://on.soundcloud.com/abc',
        'https://soundcloud.com/a/b/s-test', 'https://different.example/a/b', 'soundcloud.com/a/b', 'scsearch1:abc',
        'a\0b', '  ']) {
        assert.deepEqual(await searchSoundCloudMetadata(query), []);
    }
    const before = AbortSignal.abort(new Error('already cancelled'));
    await assert.rejects(searchSoundCloudMetadata('query', { signal: before }), /already cancelled/);
    assert.equal(spy.mock.callCount(), 0);
});

test('yt-dlp SoundCloud runner stops on cancel, timeout, or excess output', async t => {
    const aborted = fakeProcess();
    const timed = fakeProcess();
    const big = fakeProcess();
    const children = [aborted, timed, big];
    t.mock.method(processModule, 'spawn', () => children.shift());

    const controller = new AbortController();
    const promise = searchSoundCloudMetadata('test', { signal: controller.signal });
    controller.abort(new Error('cancel test'));
    await assert.rejects(promise, /cancel test/);
    assert.equal(aborted.killed, true);

    await assert.rejects(searchSoundCloudMetadata('test', { timeoutMs: 8 }), /timed out/);
    assert.equal(timed.killed, true);

    const excessive = searchSoundCloudMetadata('test');
    big.stdout.write(Buffer.alloc(1024 * 1024 + 1));
    await assert.rejects(excessive, /response too large/);
    assert.equal(big.killed, true);
});

test('yt-dlp SoundCloud runner surfaces HTTP status without echoing private command output', async t => {
    t.mock.method(processModule, 'spawn', () => {
        const child = fakeProcess();
        queueMicrotask(() => {
            child.stderr.write('HTTP Error 429: private-text');
            child.emit('close', 1);
        });
        return child;
    });
    await assert.rejects(searchSoundCloudMetadata('text'), /^Error: SoundCloud metadata HTTP 429$/);
});
