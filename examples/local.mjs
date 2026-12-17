import { Melodicord } from 'melodicord';
import { basename, dirname, resolve } from 'node:path';

if (!process.argv[2]) throw new Error('Supply an audio file.');
const path = resolve(process.argv[2]);
const music = new Melodicord({ localDir: dirname(path), soundCloud: false });
const [track] = await music.search(basename(path));
if (!track) throw new Error('Unsupported file.');
console.log(track.title, track.duration);
