import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { basename, dirname, resolve } from 'node:path';
import { Melodicord } from 'melodicord';

if (!process.argv[2]) throw new Error('Usage: node examples/local.mjs <audio file>');

const filename = resolve(process.argv[2]);
const music = new Melodicord({ localDir: dirname(filename), soundCloud: false });
const [track] = await music.search(basename(filename));
if (!track) throw new Error('Unsupported file extension.');

const file = await music.getAudio(track);
try {
    console.log(track.title, track.duration ?? '');
    const player = spawn('ffplay', ['-nodisp', '-autoexit', '-loglevel', 'error', '-i', file.filename], {
        stdio: 'inherit', windowsHide: true
    });
    const [code] = await once(player, 'close');
    if (code !== 0) throw new Error('ffplay failed.');
} finally {
    await file.release();
}
