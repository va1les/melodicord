const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtemp, rm, readFile, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Audio } = require('melodicord');

test('FFmpeg editing, waveform, formats, failure isolation and preview', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'melodicord-edit-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const src = join(dir, 'input.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=3', src]);
    const original = await readFile(src);
    const audio = new Audio();
    const available = await audio.formats();
    for (const format of available) {
        const saved = await audio.convert(src, { format, onConflict: 'unique' });
        assert.ok(saved.size > 0);
        assert.ok(saved.codec);
    }
    t.diagnostic('Encoded and probed ' + available.join(', '));
    const clip = await audio.preview(src, { duration: 1, start: 1, fadeIn: 0.1, fadeOut: 0.2 });
    assert.ok(Math.abs(clip.milliseconds - 1000) < 100);
    const parts = await audio.split(src, [{ start: 0, end: 1 }, { start: 2, end: 3 }]);
    const merged = await audio.merge(parts.map(f => f.path), { format: 'wav', onConflict: 'unique' });
    assert.ok(Math.abs(merged.milliseconds - 2000) < 100);
    const quieter = await audio.changeVolume(src, 0.25, { format: 'wav', onConflict: 'unique' });
    const peaks = await audio.getWaveform(quieter.path, 10);
    assert.ok(Math.max(...peaks) > 0 && Math.max(...peaks) < 0.05);
    const options = { onConflict: 'unique', format: 'wav' };
    const cut = await audio.cut(src, { ...options, start: 1, end: 2 });
    assert.ok(Math.abs(cut.milliseconds - 2000) < 150);
    const fast = await audio.changeSpeed(src, 1.5, options);
    assert.ok(Math.abs(fast.milliseconds - 2000) < 100);
    const video = join(dir, 'input.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=64x64:d=3',
        '-i', src, '-c:v', 'mpeg4', '-c:a', 'aac', video]);
    const extracted = await audio.extract(video, { ...options, channels: 1, sampleRate: 32000 });
    assert.equal(extracted.sampleRate, 32000);
    assert.equal(extracted.channels, 1);
    const cancelled = new AbortController();
    const job = audio.convert(src, { signal: cancelled.signal, output: join(dir, 'cancelled.wav') });
    cancelled.abort();
    await assert.rejects(job, { name: 'AbortError' });
    await assert.rejects(readFile(join(dir, 'cancelled.wav')), { code: 'ENOENT' });
    await audio.process(src, { ...options, operations: [{ type: 'pitch', value: 2 }, { type: 'normalize' },
        { type: 'reverse' }, { type: 'removeSilence' }] });
    await assert.rejects(audio.trim(src, { start: 1, end: 0 }), { code: 'INVALID_AUDIO_RANGE' });
    await assert.rejects(new Audio({ ffmpeg: join(dir, 'missing-tool') }).convert(src, options), { code: 'MISSING_TOOL' });
    await writeFile(join(dir, 'bad.mp3'), 'not audio');
    await assert.rejects(audio.probe(join(dir, 'bad.mp3')), { code: 'AUDIO_FAILED' });
    assert.ok(original.equals(await readFile(src)));
});
