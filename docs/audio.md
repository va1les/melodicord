# Audio processing

Use `new Audio({ ffmpeg, ffprobe })` from `melodicord/audio` or `client.audio`. The module runs installed binaries with argument arrays. Supply trusted local paths. It never uses a shell. The default queue runs two processing jobs at a time.

```js
const clip = await client.audio.preview('input.wav', {
    start: 10, duration: 20, fadeIn: 0.3, fadeOut: 1,
    directory: './clips', format: 'mp3', bitrate: 128
});
const edited = await client.audio.process(clip.path, {
    operations: [{ type: 'trim', start: 1, end: 15 },
        { type: 'volume', value: 0.8 }, { type: 'fadeOut', duration: 2 }],
    output: './edited.flac', channels: 2, sampleRate: 44100
});
const peaks = await client.audio.getWaveform(edited.path, 256);
```

Time parameters use seconds. Measured duration is in milliseconds. Use `probe`, `validate`, `getDuration` and `getBitrate` for inspection. Waveforms contain mono peaks in [0, 1] sampled at 8 kHz.

- `convert`, `compress` and `extract` accept ProcessOptions. Extraction takes the first audio stream from an allowed container such as MP4 or WebM. These operations produce new audio without copying tags. Copy tags separately if needed.
- `trim(file, { start, end })` keeps an interval. `cut` removes it at frame boundaries. `split(file, ranges)` exports a list of intervals. `merge(files, options)` and `concatenate` join end to end.
- `changeVolume` takes a linear multiplier, `changeSpeed` a factor from 0.5 to 2, `changePitch` a shift of up to 12 semitones. `fadeIn` and `fadeOut` take a duration. `normalize` targets -16 LUFS. `reverse` buffers audio and limits the interval to ten minutes. `removeSilence` detects quiet intervals at -50 dB.
- Chain operations using the discriminated Operation type. For accurate fades after silence removal, write the intermediate result and probe its new duration first.
- `formats()` lists candidate encoders installed locally. Actual support also depends on muxer and sample settings. The test matrix exercises MP3, WAV, FLAC, M4A, AAC, OGG, Opus, ALAC (M4A container), AIFF, WMA and WebM when available.
- Use `output` for a complete path or `directory` and `format` for a generated name. The extension must match the format. The default is MP3. The processor rejects the original as target. Defaults are 512 MiB per file, 120 seconds and conflict policy `error`. Use `signal` to cancel.
