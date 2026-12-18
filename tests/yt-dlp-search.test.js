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

test('parallel public transfers isolate and clean native HLS fragments', async t => {
    const { existsSync, writeFileSync } = require('node:fs');
    const { join, resolve } = require('node:path');
    const yt = new YtDlp({ executable: './bin/yt-dlp' });
    const dirs = [];
    t.mock.method(processModule, 'spawn', (file, args, options) => {
        assert.equal(file, resolve('./bin/yt-dlp'));
        const child = fakeProcess();
        assert.ok(args.includes('--cache-dir') && !args.includes('--no-cache-dir'));
        dirs.push(options.cwd);
        writeFileSync(join(options.cwd, '--Frag1'), 'fragment', { flag: 'wx' });
        queueMicrotask(() => {
            child.stderr.write('melodicord:{"id":"123","duration":60,"format_id":"hls_aac_160k","ext":"m4a"}\n');
            child.stdout.end('bytes');
            child.emit('close', 0);
        });
        return child;
    });
    const transfer = async () => {
        const stream = await yt.openSoundCloudStream('https://soundcloud.com/artist/song', '123', 60000, AbortSignal.timeout(5000));
        await stream.toArray();
    };
    await Promise.all([transfer(), transfer()]);
    assert.equal(new Set(dirs).size, 2);
    for (const dir of dirs) assert.equal(existsSync(dir), false);
});

test('yt-dlp file mode selects only official downloads, enforces identity and rejects partial process output', async t => {
    const yt = new YtDlp();
    const url = 'https://soundcloud.com/artist/song';
    const signal = new AbortController().signal;
    const selected = { id: '123', duration: 123, format_id: 'download', ext: 'flac' };
    let available = false;
    const spawn = t.mock.method(processModule, 'spawn', (_, args, options) => {
        const child = fakeProcess();
        assert.equal(options.shell, false);
        assert.deepEqual(args.slice(-2), ['--', url]);
        queueMicrotask(() => {
            assert.ok(!args.includes('--simulate'));
            assert.ok(args.some(arg => arg.startsWith('before_dl:melodicord:')));
            assert.equal(args[args.indexOf('-f') + 1], 'download');
            assert.equal(args[args.indexOf('-o') + 1], '-');
            if (available) child.stderr.write('melodicord:' + JSON.stringify(selected) + '\n');
            child.stdout.end('partial');
            child.stderr.write(available ? 'HTTP Error 403: secret' : 'ERROR: Requested format is not available');
            child.emit('close', 1);
        });
        return child;
    });
    await assert.rejects(yt.inspect('https://localhost/a/b'), /Unsupported/);
    await assert.rejects(yt.openDownload(url, '123', signal), /No authorized/);
    available = true;
    await assert.rejects(yt.openDownload(url, '234', signal), /ID changed/);
    selected.has_drm = true;
    await assert.rejects(yt.openDownload(url, '123', signal), { code: 'DRM_PROTECTED' });
    delete selected.has_drm;
    selected.is_preview = true;
    await assert.rejects(yt.openDownload(url, '123', signal), /No authorized/);
    delete selected.is_preview;
    await assert.rejects(yt.openDownload(url, '123', signal, undefined, 456000), /duration/);
    const before = spawn.mock.callCount();
    const stream = await yt.openDownload(url, '123', signal);
    await assert.rejects(stream.toArray(), { code: 'ACCESS_DENIED', retryable: false, message: 'yt-dlp HTTP 403' });
    assert.equal(spawn.mock.callCount(), before + 1);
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
            '--cache-dir', '--no-js-runtimes', '--simulate', '--skip-download', '--flat-playlist', '--dump-single-json']) {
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
    await assert.rejects(searchSoundCloudMetadata('text'), { code: 'RATE_LIMIT', message: 'SoundCloud metadata HTTP 429' });
});

test('SoundCloud errors use the final diagnostic and preserve retry policy through download and events', async t => {
    const { Melodicord, Track } = require('melodicord');
    const { mkdtemp, readdir, rm } = require('node:fs/promises');
    const { join } = require('node:path');
    const dir = await mkdtemp(join(require('node:os').tmpdir(), 'melodicord-errors-'));
    const url = 'https://soundcloud.com/gazan76446/67-six-seven';
    const track = new Track({ from: 'soundcloud', id: '2263594325', title: '67', url,
        playbackAvailable: true, downloadAccess: 'public-stream', milliseconds: 83296 });
    const data = { id: 2263594325, public: true, streamable: true, permalink_url: url };
    const music = new Melodicord({ downloadDir: dir, soundCloud: { api: false, fetch: async () =>
        new Response('<script>window.__sc_hydration=' + JSON.stringify([{ hydratable: 'sound', data }]) + ';</script>') } });
    t.after(async () => { await music.dispose(); await rm(dir, { recursive: true, force: true }); });
    const fatal = 'ERROR: [soundcloud] 2263594325: This video is DRM protected';
    let diagnostic = fatal;
    let selected = false;
    const spawn = t.mock.method(processModule, 'spawn', () => {
        const child = fakeProcess();
        queueMicrotask(() => {
            child.stderr.write('WARNING: skipping a DRM protected format https://private.example/\n');
            if (selected) child.stderr.write('melodicord:{"id":"2263594325","duration":83.296,"format_id":"hls_aac_160k","ext":"m4a"}\n');
            child.stderr.write(diagnostic);
            child.stdout.end('bytes');
            child.emit('close', diagnostic ? 1 : 0);
        });
        return child;
    });
    let event;
    music.on('download:error', error => { event = error; });
    const options = { output: dir, format: 'mp3', fallback: false, cover: true, preview: 'temporary',
        signal: AbortSignal.timeout(8000), retries: 2, onPreview: t.mock.fn() };
    await assert.rejects(music.download(track, options), error => {
        assert.equal(error, event);
        assert.equal(error.code, 'DRM_PROTECTED');
        assert.equal(error.retryable, false);
        assert.doesNotMatch(error.message, /private\.example/);
        return true;
    });
    assert.equal(spawn.mock.callCount(), 1);
    assert.equal(options.onPreview.mock.callCount(), 0);
    assert.deepEqual(await readdir(dir), []);
    diagnostic = 'ERROR: connection timed out';
    await assert.rejects(music.download(track, { ...options, retries: 1 }), { code: 'TIMEOUT', retryable: true });
    assert.equal(spawn.mock.callCount(), 3);
    const yt = music.soundCloud.ytDlp;
    for (const [line, code] of [
        ['Requested format is not available', 'FORMAT_UNAVAILABLE'], ['HTTP Error 401', 'ACCESS_DENIED'],
        ['HTTP Error 429', 'RATE_LIMIT'], ['Connection reset', 'NETWORK_ERROR']
    ]) {
        diagnostic = 'ERROR: ' + line;
        await assert.rejects(yt.inspect(url), { code });
    }
    selected = true;
    diagnostic = '';
    const stream = await yt.openSoundCloudStream(url, track.id, track.milliseconds, options.signal);
    assert.equal(Buffer.concat(await stream.toArray()).toString(), 'bytes');
    diagnostic = fatal;
    const partial = await yt.openSoundCloudStream(url, track.id, track.milliseconds, options.signal);
    await assert.rejects(partial.toArray(), { code: 'DRM_PROTECTED', retryable: false });
});

test('Python mode keeps isolation, applies HLS preferences and cleans the directory on abort', async t => {
    const { existsSync } = require('node:fs');
    const controller = new AbortController();
    const started = Promise.withResolvers();
    const yt = new YtDlp({ python: 'python3', ytDlpCacheDir: false, concurrentFragments: 4, preferProgressive: true });
    assert.throws(() => new YtDlp({ concurrentFragments: 9 }), RangeError);
    t.mock.method(processModule, 'spawn', (file, args, settings) => {
        assert.equal(file, 'python3');
        assert.ok(args.includes('--no-cache-dir') && !args.includes('--cache-dir'));
        assert.equal(settings.shell, false);
        assert.deepEqual(args.slice(0, 4), ['-I', '-m', 'yt_dlp', '--ignore-config']);
        assert.equal(args[args.indexOf('--concurrent-fragments') + 1], '4');
        assert.equal(args[args.indexOf('-S') + 1], 'proto,abr,tbr');
        const child = fakeProcess();
        child.exitCode = null;
        child.kill = () => child.emit('close', null);
        started.resolve(settings.cwd);
        return child;
    });
    const transfer = yt.openSoundCloudStream('https://soundcloud.com/group/song', '23', 40000, controller.signal);
    const dir = await started.promise;
    assert.ok(existsSync(dir));
    controller.abort();
    await assert.rejects(transfer, { name: 'AbortError' });
    assert.ok(!existsSync(dir));
});
