const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtemp, readdir, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { Downloader, Metadata, Track } = require('melodicord');

test('strict export rejects a preview advertised as the full recording and leaves no output', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'melodicord-export-length-'));
    try {
        const input = join(dir, 'preview.mp3');
        const output = join(dir, 'output');
        execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
            '-c:a', 'libmp3lame', input], { windowsHide: true });
        const downloader = new Downloader();
        const file = { filename: input, async release() {} };
        const target = new Track({ from: 'test', title: 'Full Track', milliseconds: 220_000 });
        const options = { output, verifyDuration: true };
        await assert.rejects(downloader.exportMP3(file, target, new Metadata(), options, new AbortController().signal),
            /does not match the full recording/);
        assert.deepEqual(await readdir(output), []);
        const valid = new Track({ from: 'test', title: 'Short Track', milliseconds: 1000 });
        const result = await downloader.exportMP3(file, valid, new Metadata(), options, new AbortController().signal);
        assert.ok(result.size > 0);
        assert.deepEqual(await readdir(output), ['Short Track.mp3']);
        const metadata = new Metadata();
        for (const format of ['wav', 'flac', 'm4a', 'aac', 'ogg', 'opus']) {
            const saved = await downloader.exportAudio(file, valid, metadata, { output, format }, new AbortController().signal);
            assert.equal(saved.format, format);
            assert.ok(Math.abs(saved.milliseconds - 1000) < 100);
            assert.equal((await metadata.read(saved.path)).title, valid.title);
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('auto preserves supported codecs and copied outputs use one full decode with a duration check', async t => {
    const { Melodicord } = require('melodicord');
    const ff = require('../dist/audio/FFmpeg.js');
    const dir = await mkdtemp(join(tmpdir(), 'melodicord-auto-'));
    const sdk = new Melodicord({ localDir: dir, soundCloud: false, storage: { directory: join(dir, 'out') } });
    t.after(async () => { await sdk.dispose(); await rm(dir, { recursive: true, force: true }); });
    const decode = t.mock.method(ff, 'validateAudio');
    const probe = t.mock.method(ff, 'probeAudio');
    for (const [ext, format, copy] of [['aac', 'm4a', true], ['mp3', 'mp3', true], ['opus', 'opus', true], ['wav', 'mp3', false]]) {
        const name = 'source.' + ext;
        execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=2', join(dir, name)]);
        const track = await sdk.details('local:' + name);
        const before = decode.mock.callCount();
        const probes = probe.mock.callCount();
        const saved = await sdk.download(track, { format: 'auto', filename: ext });
        assert.equal(saved.format, format);
        assert.equal(saved.preservedAudio, copy);
        assert.equal(decode.mock.callCount() - before, copy ? 1 : 2);
        assert.equal(probe.mock.callCount() - probes, copy ? 1 : 0);
        const initial = decode.mock.callCount();
        await sdk.download(track, { format: 'original', filename: ext + '-original' });
        assert.equal(decode.mock.callCount() - initial, 1);
    }
    const source = await sdk.details('local:source.wav');
    const before = decode.mock.callCount();
    await sdk.download(source, { format: 'mp3', filename: 'fast', verifyEncoded: false });
    assert.equal(decode.mock.callCount() - before, 1);
    probe.mock.mockImplementation(async () => ({ codec: 'pcm_s16le', milliseconds: 300 }));
    await assert.rejects(sdk.download(source, { format: 'original', filename: 'short' }), /duration/);
    assert.equal(await sdk.files.exists('short.wav'), false);
});
