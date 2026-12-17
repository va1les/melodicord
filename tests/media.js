const test = require('node:test');
const { spawnSync } = require('node:child_process');

const missing = ['ffmpeg', 'ffprobe'].find(file =>
    spawnSync(file, ['-version'], { windowsHide: true, timeout: 5000 }).status !== 0);

module.exports = (name, options, run) => {
    if (!missing) return test(name, options, run);
    return test(name, { skip: missing + ' not installed' }, run ?? options);
};
