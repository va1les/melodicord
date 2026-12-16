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
