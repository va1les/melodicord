import { stat } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { AudioUnavailableError, Melodicord } from 'melodicord';

const env = process.env;
const preview = process.argv.includes('--preview');
const debug = process.argv.includes('--debug');
const format = process.argv.find(arg => arg.startsWith('--format='))?.slice(9) || 'mp3';
const portableYtDlp = new URL(process.platform === 'win32' ? '../.cache/tools/yt-dlp.exe' : '../.cache/tools/yt-dlp', import.meta.url);
const portableInstalled = await stat(portableYtDlp).then(info => info.isFile(), () => false);
const executable = env.MELODICORD_YTDLP || (portableInstalled ? fileURLToPath(portableYtDlp) : 'yt-dlp');
const music = new Melodicord({ soundCloud: { executable, soundCloudCookies: env.MELODICORD_SOUNDCLOUD_COOKIES } });
const yt = music.soundCloud.ytDlp;

if (process.argv.includes('--update-yt-dlp')) {
    try { console.log('yt-dlp', (await yt.update()).version); }
    catch (error) { console.error(describe(error)); process.exitCode = 1; }
    process.exit(process.exitCode ?? 0);
}
const diagnose = process.argv.includes('--diagnose');
if (diagnose || process.argv.includes('--check-tools')) {
    for (const [name, bin, arg] of [
        ['yt-dlp', executable, '--version'],
        ['ffmpeg', env.MELODICORD_FFMPEG || 'ffmpeg', '-version'],
        ['ffprobe', env.MELODICORD_FFPROBE || 'ffprobe', '-version']
    ]) {
        const version = spawnSync(bin, [arg], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
        console.log(name + ': ' + (version.status === 0 ? version.stdout.trim().split(/\r?\n/,1)[0] : 'недоступен'));
        if (version.status !== 0) process.exitCode = 1;
    }
    if (!diagnose) process.exit(process.exitCode ?? 0);
}
if (diagnose) {
    try {
        const info = await yt.diagnose();
        console.log('Экстракторы yt-dlp —', info.extractors.join(', '));
        if (!['soundcloud', 'soundcloud:search'].every(name => info.extractors.includes(name))) {
            process.exitCode = 1;
        }
    } catch (error) {
        console.error(describe(error));
        process.exitCode = 1;
    }
    try {
        const tracks = await music.search('Gone Goose', { limit: 1, signal: AbortSignal.timeout(30000) });
        console.log('SoundCloud —', tracks.length ? 'поиск работает' : 'ответ получен, записей нет');
    } catch (error) {
        console.error(describe(error));
        process.exitCode = 1;
    }
    process.exit(process.exitCode ?? 0);
}

const consoleInput = createInterface({ input: process.stdin, output: process.stdout });
const lines = consoleInput[Symbol.asyncIterator]();

function safe(value) {
    return String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 360);
}

async function ask(prompt) {
    process.stdout.write(prompt);
    const line = await lines.next();
    return line.done ? '' : line.value.trim();
}

function describe(error) {
    const code = error?.cause?.code || error?.code;
    if (error instanceof AudioUnavailableError) return 'Нет подходящего файла. ' + safe(error.message);
    if (error instanceof SyntaxError) return 'Сервис вернул некорректный ответ.';
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'Не удалось найти сервер (DNS).';
    if (error?.name === 'TimeoutError' || /TIMEOUT|ETIMEDOUT/.test(code)) return 'Истекло время ожидания.';
    if (/CERT|TLS|SSL/.test(code)) return 'Не удалось установить защищённое соединение.';
    if (error?.message === 'fetch failed' || /^E(?:CONN|NET|HOST)/.test(code)) return 'Ошибка сети. Проверьте подключение и прокси.';
    if (code === 'ENOENT') return error.syscall?.startsWith('spawn')
        ? 'Нужны ffmpeg и ffprobe в PATH.' : 'Файл или папка не найдены.';
    const message = safe(error?.message ?? error);
    return message.replace(/https?:\/\/\S+/gi, '[адрес скрыт]');
}

function trackLabel(track) {
    return [track.title, track.artists.map(artist => artist.name).join(', ') || '—',
        track.album || '—', track.duration || '—'].map(safe).join(' | ');
}

let playback;
function playPreview({ path, milliseconds }, signal) {
    playback?.abort();
    playback = new AbortController();
    const stop = AbortSignal.any([signal, playback.signal]);
    console.log('Превью —', Math.round(milliseconds / 1000), 'с.', path);
    return new Promise(done => {
        const player = spawn(env.MELODICORD_FFPLAY || 'ffplay',
            ['-nodisp', '-autoexit', '-loglevel', 'error', '-i', path], { windowsHide: true, stdio: 'ignore', signal: stop });
        player.once('error', () => {});
        player.once('close', code => {
            if (code !== 0 && !stop.aborted) console.warn('Не удалось воспроизвести превью. Проверьте ffplay.');
            done();
        });
    });
}

console.log('SoundCloud • формат', safe(format), '• превью', preview ? 'включено' : 'выключено');
console.log('Введите исполнителя, название или ссылку на трек. Пустая строка завершает работу.');
console.log('Пример — newlightchild - roman. Для прослушивания начала запустите npm run demo -- --preview.');

let active;
consoleInput.on('SIGINT', () => {
    if (active) active.abort(new Error('Операция отменена.'));
    else consoleInput.close();
});
try {
    for (;;) {
        const input = await ask('\nПоиск > ');
        if (!input) break;
        try {
            active = new AbortController();
            const start = performance.now();
            const tracks = await music.search(input, { limit: 8, signal: active.signal });
            console.log('Найдено', tracks.length, 'за', Math.round(performance.now() - start), 'мс');
            if (!tracks.length) continue;
            tracks.forEach((track, i) => {
                const state = track.downloadAllowed ? 'файл автора' : track.downloadAccess === 'platform-button'
                    ? 'оригинал' : track.playbackAvailable ? 'поток' : 'аудио недоступно';
                console.log(i + 1, trackLabel(track), '|', state);
                console.log('   ' + safe(track.url));
            });
            const index = Number(await ask('Номер записи (0 — новый поиск) > ')) - 1;
            const track = tracks[index];
            if (!track) continue;
            playback?.abort();
            if (track.license) console.log('Лицензия —', safe(track.license));
            console.log('Загружаю запись…');
            let received = 0;
            const { signal } = active;
            const settings = {
                output: env.MELODICORD_OUTPUT || './downloads', format, metadata: format !== 'original', cover: format !== 'original',
                signal, onConflict: 'unique', preview,
                onPreview: clip => playPreview(clip, signal),
                onDebug({ provider, loader, status, message }) {
                    if (status === 'checking') received = 0;
                    const prefix = '[' + safe(provider) + '/' + safe(loader) + '] ';
                    if (loader === 'yt-dlp/stream' && status === 'formats') console.log(prefix + 'Загрузка потока ' + safe(message));
                    else if (status === 'failed' || debug) console.log(prefix + safe(message));
                },
                onTransfer(bytes) {
                    if (debug && bytes >= received + 1048576) {
                        received = bytes;
                        console.log('Получено', Math.floor(bytes / 1048576), 'МиБ');
                    }
                },
                onProgress(stage) {
                    if (stage === 'processing') console.log('Аудио получено. Подготовка файла', safe(format));
                    if (stage === 'processed' && format !== 'original') console.log('Запись тегов и обложки…');
                    if (stage === 'verifying') console.log('Проверка итогового файла…');
                }
            };
            const file = await music.download(track, settings);
            if (file.preservedAudio) console.log('Аудио сохранено без повторного кодирования.');
            console.log('Сохранено', safe(file.path), safe(file.codec), file.milliseconds, 'мс');
            if (file.coverError) console.log('Без обложки:', safe(file.coverError));
            const tags = await music.metadata.read(file.path);
            console.log('Теги —', safe(tags.artist), safe(tags.title), safe(tags.album), safe(tags.releaseDate),
                'Обложка в байтах —', tags.cover?.length ?? 0);

        } catch (error) {
            console.error('Операция недоступна:', describe(error));
            console.log('Можно продолжить поиск.');
        } finally {
            active = undefined;
        }
    }
} finally {
    playback?.abort();
    consoleInput.close();
}
