const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { execFileSync } = require('node:child_process');
const { createReadStream } = require('node:fs');
const { mkdtemp, readdir, rm, stat } = require('node:fs/promises');
const { Readable } = require('node:stream');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Player } = require('melodicord/discord');
const { Track, AudioUnavailableError } = require('melodicord');
const { AudioPlayerStatus, entersState } = require('@discordjs/voice');

function connect(player, id = 'guild') {
    const queue = player.createQueue(id);
    queue.connection = Object.assign(new EventEmitter(), {
        state: { status: 'ready' },
        prepareAudioPacket() {},
        dispatchAudio() {},
        setSpeaking() {},
        destroy() { this.state.status = 'destroyed'; }
    });
    queue.player.subscribe(queue.connection);
    return queue;
}

test('voice events ignore other channels, cancel empty timers and detach on destroy', async () => {
    const client = new EventEmitter();
    const player = new Player(client);
    const queue = player.createQueue('guild');
    const channel = {
        id: 'music', members: [],
        guild: {
            id: 'guild',
            voiceAdapterCreator: () => ({ sendPayload: () => true, destroy() {} })
        }
    };
    await queue.join(channel);
    assert.equal(queue.connection.joinConfig.daveEncryption, true);
    const update = (from, to) => client.emit('voiceStateUpdate', { channelId: from },
        { id: 'user', guild: { id: 'guild' }, channelId: to });

    update('other', null);
    await delay(10);
    assert.equal(player.getQueue('guild'), queue);
    update('music', null);
    channel.members.push({ user: { bot: false } });
    update(null, 'music');
    await delay(10);
    assert.equal(player.getQueue('guild'), queue);
    channel.members.pop();
    update('music', null);
    update('music', null);
    await delay(10);
    assert.equal(player.getQueue('guild'), null);
    player.destroy();
    assert.equal(client.listenerCount('voiceStateUpdate'), 0);
});

test('stop cancels in-flight and queued searches without starting playback', async () => {
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const player = new Player(new EventEmitter(), {
        metadataProviders: [{ search() {
            started.resolve();
            return pending.promise;
        } }]
    });
    const queue = connect(player);
    const first = queue.play('first');
    const second = queue.play('second');
    await started.promise;
    queue.stop();
    pending.resolve([{ title: 'first', from: 'test' }]);
    await Promise.all([first, second].map(result => assert.rejects(result, { name: 'AbortError' })));
    assert.ok(queue.isEmpty());
    assert.equal(queue.connection, null);
    player.destroy();
});

test('playlists prepare one track, shuffle only upcoming entries and cancel stale work', async t => {
    const playlist = { type: 'playlist', name: 'Set' };
    const attempts = [];
    const player = new Player(new EventEmitter(), {
        leaveOnEnd: false,
        metadataProviders: [{ async search(query) {
            return ['a', 'b', 'c', 'd'].map(title => ({
                title, from: 'test', playlist: query === 'set' ? playlist : undefined
            }));
        } }],
        audioProviders: [{ async resolve(track, signal) {
            const pending = Promise.withResolvers();
            attempts.push({ title: track.title, signal, pending });
            return pending.promise;
        } }]
    });
    t.after(() => player.destroy());
    const queue = connect(player);
    const errors = [];
    player.on('playbackError', (_, error) => errors.push(error));
    const playing = queue.play('set');
    await delay(0);
    assert.deepEqual(attempts.map(item => item.title), ['a']);
    const initial = [...queue.tracks];
    const random = t.mock.method(Math, 'random', () => 1 - Number.EPSILON);
    queue.shuffle();
    assert.deepEqual(queue.tracks, initial);
    random.mock.mockImplementation(() => 0);
    queue.shuffle();
    random.mock.restore();
    assert.equal(queue.current(), initial[0]);
    assert.deepEqual(queue.tracks.map(item => item.title), ['a', 'c', 'd', 'b']);
    assert.deepEqual(new Set(queue.tracks), new Set(initial));

    await queue.skip();
    assert.ok(attempts[0].signal.aborted);
    attempts[0].pending.resolve({ source: 'test', id: 'old', filename: __filename });
    await playing;
    assert.equal(attempts[1].title, 'c');
    attempts[1].pending.resolve(undefined);
    await delay(0);
    assert.equal(errors.length, 1);
    assert.equal(attempts[2].title, 'd');
    await queue.clear();
    assert.ok(attempts[2].signal.aborted);
    attempts[2].pending.resolve(undefined);
    const single = queue.play('song');
    await delay(0);
    assert.equal(queue.size(), 1);
    await queue.stop();
    assert.ok(attempts[3].signal.aborted);
    attempts[3].pending.resolve(undefined);
    await single;
    assert.equal(queue.currentResource, null);
    assert.equal(errors.length, 1);
});

test('stream-only playback falls back on a miss, reopens on seek and never creates a cache file', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'melodicord-pipe-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const input = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=4', '-f', 'wav', 'pipe:1']);
    let opens = 0;
    const player = new Player(new EventEmitter(), {
        downloadDir: dir,
        audioProviders: [
            { async resolve() {
                return { source: 'old', id: '1', streamOnly: true, async open() { throw new AudioUnavailableError(); } };
            } },
            { async resolve() {
                return { source: 'radio', id: '2', streamOnly: true, async open() {
                    opens++;
                    return Readable.from([input]);
                } };
            } }
        ]
    });
    t.after(() => player.destroy());
    const queue = connect(player);
    const errors = [];
    player.on('playbackError', (_, error) => errors.push(error));
    await queue.play(new Track({ title: 'Test', from: 'test', milliseconds: 4000 }));
    await entersState(queue.player, AudioPlayerStatus.Playing, 3000);
    assert.equal(queue.current().audio.source, 'radio');
    assert.equal(queue.current().filename, undefined);
    assert.deepEqual(await readdir(dir), []);
    await queue.seek(1);
    await entersState(queue.player, AudioPlayerStatus.Playing, 3000);
    assert.equal(opens, 2);
    await queue.stop();
    assert.deepEqual(errors, []);
});

test('a stream stays cached until the last queue releases it', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'melodicord-stream-'));
    const filename = join(dir, 'original.wav');
    t.after(() => rm(dir, { recursive: true, force: true }));
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=4', filename]);
    const player = new Player(new EventEmitter(), {
        downloadDir: dir,
        audioProviders: [{ async resolve() {
            return { source: 'library', id: 'song', async open() { return createReadStream(filename); } };
        } }]
    });
    t.after(() => player.destroy());
    const a = connect(player, 'a');
    const b = connect(player, 'b');
    const song = new Track({ title: 'Title', from: 'catalog' });
    await Promise.all([a.play(song), b.play(song)]);
    const cached = a.current().filename;
    assert.equal(cached, b.current().filename);
    assert.notEqual(cached, filename);
    await a.skip();
    assert.ok((await stat(cached)).isFile());
    await b.stop();
    await assert.rejects(stat(cached), { code: 'ENOENT' });
    assert.ok((await stat(filename)).isFile());
});

test('local audio, pause, seek, repeat, stale Idle, skip and queue reuse', { timeout: 15000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'melodicord-voice-'));
    const filename = join(dir, 'song & test.wav');
    t.after(() => rm(dir, { recursive: true, force: true }));
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=3', filename]);

    const player = new Player(new EventEmitter(), { localDir: dir, leaveOnEnd: false });
    t.after(() => player.destroy());
    const queue = connect(player);
    const errors = [];
    let starts = 0;
    player.on('songStarted', () => starts++);
    player.on('playbackError', (_, error) => errors.push(error));

    await assert.rejects(queue.play('../song.wav'), /relative/);
    const [one, two, three] = await Promise.all(Array.from({ length: 3 }, () => queue.play('song & test.wav')));
    const track = one.addedTracks[0];
    assert.deepEqual(queue.tracks, [track, two.addedTracks[0], three.addedTracks[0]]);
    assert.throws(() => queue.remove(0), RangeError);
    assert.throws(() => queue.setVolume(NaN), RangeError);
    await assert.rejects(queue.seek(3), RangeError);
    await entersState(queue.player, AudioPlayerStatus.Playing, 3000);
    await delay(100);
    queue.setPaused(true);
    const position = track.positionMs;
    assert.ok(position > 0);
    await delay(100);
    assert.equal(track.positionMs, position);
    await queue.seek(1);
    await entersState(queue.player, AudioPlayerStatus.Paused, 3000);
    assert.equal(track.positionMs, 1000);
    queue.setPaused(false);
    await delay(80);
    assert.ok(track.positionMs > 1000);
    assert.equal(starts, 1);

    queue.setRepeatMode(1);
    const repeated = once(player, 'songStarted');
    await queue.seek(2.8);
    await repeated;
    assert.equal(queue.current(), track);
    assert.ok(track.positionMs < 1000);

    const previous = queue.player.state;
    queue.setRepeatMode(2);
    await queue.skip();
    queue.player.emit('idle', previous);
    assert.equal(queue.current(), two.addedTracks[0]);
    assert.equal(queue.size(), 3);
    queue.setRepeatMode(0);
    await queue.skipTo(2);
    assert.equal(queue.current(), track);
    await queue.skip();
    assert.ok(queue.isEmpty());
    assert.equal(player.getQueue('guild'), queue);
    await queue.play('song & test.wav');
    await queue.stop();
    assert.equal(player.getQueue('guild'), null);
    assert.ok((await stat(filename)).isFile());
    assert.deepEqual(errors, []);
});
