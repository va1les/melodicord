import { readFile, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
    Audius, AudioUnavailableError, Bandcamp, DirectAudio, DownloadError, Incompetech, InternetArchive, ITunes,
    Melodicord, OpenSubsonic, SoundCloud, SpotifyError
} from 'melodicord';

const env = process.env;
const directory = env.MUSIC_DIR || './music';
const hasLocal = await stat(directory).then(info => info.isDirectory(), () => false);
const debug = process.argv.includes('--debug');
const format = process.argv.find(arg => arg.startsWith('--format='))?.slice(9) || 'mp3';
const portableYtDlp = new URL(process.platform === 'win32' ? '../.cache/tools/yt-dlp.exe' : '../.cache/tools/yt-dlp', import.meta.url);
const portableInstalled = await stat(portableYtDlp).then(info => info.isFile(), () => false);
const executable = env.MELODICORD_YTDLP || (portableInstalled ? fileURLToPath(portableYtDlp) : 'yt-dlp');
const soundcloud = new SoundCloud({ executable, soundCloudCookies: env.MELODICORD_SOUNDCLOUD_COOKIES });
const yt = soundcloud.ytDlp;
const fileProviders = [new Incompetech(), new InternetArchive(yt), new Audius()];
const bandcamp = new Bandcamp(yt);
if (env.MELODICORD_DIRECT_CATALOG) {
    try {
        const recordings = JSON.parse(await readFile(env.MELODICORD_DIRECT_CATALOG, 'utf8'));
        fileProviders.unshift(new DirectAudio(recordings));
    } catch {
        console.warn('Не удалось открыть список разрешённых файлов. Проверьте MELODICORD_DIRECT_CATALOG.');
        if (process.argv.includes('--diagnose')) process.exitCode = 1;
    }
}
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
try {
    if (env.OPEN_SUBSONIC_URL && env.OPEN_SUBSONIC_API_KEY) {
        fileProviders.push(new OpenSubsonic({ baseUrl: env.OPEN_SUBSONIC_URL, apiKey: env.OPEN_SUBSONIC_API_KEY }));
    } else if (env.OPEN_SUBSONIC_URL && env.OPEN_SUBSONIC_USERNAME && env.OPEN_SUBSONIC_PASSWORD) {
        fileProviders.push(new OpenSubsonic({ baseUrl: env.OPEN_SUBSONIC_URL,
            username: env.OPEN_SUBSONIC_USERNAME, password: env.OPEN_SUBSONIC_PASSWORD }));
    } else if (env.OPEN_SUBSONIC_URL) {
        console.warn('subsonic: не хватает настроек доступа. См. .env.example.');
    }
} catch {
    console.warn('subsonic: проверь настройки адреса и доступа. См. .env.example.');
}
const country = env.ITUNES_COUNTRY?.trim() || 'RU';
const itunes = /^[a-z]{2}$/i.test(country) ? [new ITunes({ country: country.toUpperCase() })] : [];
if (!itunes.length && country.toLowerCase() !== 'off') console.warn('itunes: нужен двухбуквенный код страны или off.');
const music = new Melodicord({
    localDir: hasLocal ? directory : undefined,
    metadataProviders: [...itunes, ...fileProviders, soundcloud, bandcamp],
    audioProviders: [...fileProviders, soundcloud, bandcamp],
    coverHosts: ['i1.sndcdn.com', 'a1.sndcdn.com'],
    musicBrainz: {
        appName: 'Melodicord', version: '1.0.3',
        contact: env.MUSICBRAINZ_CONTACT || 'https://github.com/va1les/melodicord'
    },
    jamendo: env.JAMENDO_CLIENT_ID ? { clientId: env.JAMENDO_CLIENT_ID } : undefined,
    spotifyClient: env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET ? {
        clientId: env.SPOTIFY_CLIENT_ID, clientSecret: env.SPOTIFY_CLIENT_SECRET, market: env.SPOTIFY_MARKET
    } : undefined
});

if (diagnose) {
    try {
        const info = await yt.diagnose();
        console.log('Экстракторы yt-dlp —', info.extractors.join(', '));
        if (!['soundcloud', 'soundcloud:search', 'archive.org', 'bandcamp'].every(name => info.extractors.includes(name))) {
            process.exitCode = 1;
        }
    } catch (error) {
        console.error(describe(error));
        process.exitCode = 1;
    }
    const checks = {
        soundcloud: 'Gone Goose', internetarchive: 'https://archive.org/details/The_Open_Goldberg_Variations-11823',
        bandcamp: 'https://benprunty.bandcamp.com/track/lanius-battle', audius: 'LukHash', jamendo: 'LukHash'
    };
    await Promise.all(music.metadataProviders.map(async provider => {
        try {
            const tracks = await provider.search(checks[provider.name] || 'Sneaky Snitch',
                { limit: 1, signal: AbortSignal.timeout(35000), mode: 'all' });
            console.log(provider.name, tracks.length ? '— поиск работает' : '— ответ получен, записей нет');
        } catch (error) {
            console.error(provider.name, describe(error));
            process.exitCode = 1;
        }
    }));
    for (const source of ['local', 'spotify', 'jamendo', 'subsonic', 'itunes']) {
        if (!music.metadataProviders.some(p => p.name === source)) console.log(source, '— не настроен');
    }
    process.exit(process.exitCode ?? 0);
}

const consoleInput = createInterface({ input: process.stdin, output: process.stdout });
const lines = consoleInput[Symbol.asyncIterator]();
const names = new Set(music.metadataProviders.map(provider => provider.name));
const audioNames = new Set([...fileProviders.map(provider => provider.name),
    ...(hasLocal ? ['local'] : []), ...(music.jamendo ? ['jamendo'] : [])]);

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
    if (error instanceof SpotifyError) return 'Spotify HTTP ' + error.status
        + (error.retryAfter ? ', повторите через ' + error.retryAfter + ' с.' : '');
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

function parse(input) {
    if (/^all:\s*/i.test(input)) return { ...parse(input.replace(/^all:\s*/i, '')), metadata: true };
    const knownLinks = [
        ['spotify', /^(spotify:(track|album|playlist|artist):|https:\/\/open\.spotify\.com\/)/i],
        ['jamendo', /^(jamendo:\d+$|https:\/\/(?:www\.)?jamendo\.com\/)/i],
        ['musicbrainz', /^https:\/\/musicbrainz\.org\//i],
        ['internetarchive', /^https:\/\/archive\.org\/(?:details|download)\//i],
        ['incompetech', /^https:\/\/incompetech\.com\//i],
        ['itunes', /^(?:https:\/\/(?:music|itunes)\.apple\.com\/|itunes:\d+$)/i],
        ['subsonic', /^subsonic:[^\s:]+$/i],
        ['audius', /^audius:[a-z0-9]+$/i],
        ['bandcamp', /^https:\/\/[\w-]+\.bandcamp\.com\/track\//i],
        ['soundcloud', /^https:\/\/(?:www\.|m\.)?soundcloud\.com\//i],
        ['direct', /^https:\/\//i]
    ];
    for (const [source, pattern] of knownLinks) {
        if (pattern.test(input)) return { source, query: input };
    }
    const prefix = /^(local|musicbrainz|spotify|jamendo|internetarchive|archive|ia|incompetech|subsonic|itunes|sc|soundcloud|audius|bandcamp|direct):\s*/i.exec(input);
    if (prefix) {
        const name = prefix[1].toLowerCase();
        return { source: name === 'archive' || name === 'ia' ? 'internetarchive' : name === 'sc' ? 'soundcloud' : name, query: input.slice(prefix[0].length) };
    }
    const localFile = !/^https?:/i.test(input) && /\.(mp3|wav|flac|ogg|m4a|aac|aiff?|opus|webm|wma)$/i.test(input);
    return { source: localFile ? 'local' : undefined, query: input };
}

function trackLabel(track) {
    return [track.title, track.artists.map(artist => artist.name).join(', ') || '—',
        track.album || '—', track.duration || '—'].map(safe).join(' | ');
}

function printLink(value) {
    // Print only public HTTPS links, never a provider's authenticated media URL.
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.username || url.password) return;
        const appleTrack = ['music.apple.com', 'itunes.apple.com'].includes(url.hostname) ? url.searchParams.get('i') : null;
        const isrc = url.hostname === 'incompetech.com' ? url.searchParams.get('isrc') : null;
        url.search = appleTrack && /^\d+$/.test(appleTrack) ? '?i=' + appleTrack
            : isrc && /^[a-z0-9]{12}$/i.test(isrc) ? '?Search=Search&isrc=' + isrc : '';
        url.hash = '';
        console.log('   ' + safe(url.href));
    } catch { /* no verified link */ }
}

console.log('Настроены источники — ' + [...names].join(', ') + '. Экспорт — ' + safe(format) + '.');
const disabled = ['local', 'spotify', 'jamendo', 'subsonic', 'itunes', 'direct'].filter(name => !names.has(name));
if (disabled.length) console.log('Без настройки — ' + disabled.join(', ') + '. См. .env.example.');
console.log('Поиск по всем каталогам через all: или по одному через sc:, jamendo:, audius:, local: и другие префиксы.');
console.log('Примеры — sc: newlightchild - roman | incompetech: Sneaky Snitch | ссылка на трек Bandcamp.');
console.log('Без префикса ищу файлы. Пустая строка завершает работу. Для диагностики запустите npm run diagnose.');

let failures = 0;
let active;
consoleInput.on('SIGINT', () => {
    if (active) active.abort(new Error('Операция отменена.'));
    else consoleInput.close();
});
music.on('providerError', (name, error) => {
    failures++;
    console.warn(safe(name) + ':', describe(error));
});

try {
    for (;;) {
        const input = await ask('\nПоиск > ');
        if (!input) break;
        const { source, query, metadata } = parse(input);
        if (!query) continue;
        if (source && !names.has(source)) {
            console.log('Источник не настроен: ' + source + '. См. .env.example.');
            continue;
        }
        try {
            failures = 0;
            const filesOnly = !metadata && !source;
            active = new AbortController();
            const options = { limit: 8, signal: active.signal, providers: source || (filesOnly ? [...audioNames] : [...names]) };
            const groups = filesOnly
                ? (await music.searchDownloadable(query, options)).filter(group => group.offers.length)
                : (await music.search(query, { ...options, mode: 'all' })).map(track => ({ track, offers: [] }));
            if (!groups.length) {
                if (failures) console.log('Часть источников недоступна. Остальные не нашли подходящей записи.');
                else console.log(filesOnly ? 'Полного файла не найдено. Для поиска по каталогам введи all: ' + safe(query) : 'Записей нет.');
                continue;
            }

            groups.forEach(({ track, offers }, i) => {
                let state = 'только метаданные';
                if (offers.length) state = 'можно скачать: ' + [...new Set(offers.map(offer => safe(offer.source)))].join(', ');
                else if (track.from === 'itunes') state = 'карточка магазина, не скачивание';
                else if (track.downloadAccess === 'platform-button') state = 'оригинал требует проверки доступа';
                else if (track.downloadAccess === 'public-stream') state = 'публичный поток, проверю при сохранении';
                else if (track.downloadAllowed === true) state = 'источник предлагает файл';
                else if (track.from === 'local') state = 'локальный файл';
                else if (track.playbackAvailable) state = 'воспроизведение отдельно от экспорта';
                else if (track.downloadAllowed === false) state = 'нужен альтернативный источник';
                if (offers.length && track.downloadFormat) state += ' (' + safe(track.downloadFormat.toUpperCase()) + ')';
                console.log(i + 1, trackLabel(track) + ' | метаданные — ' + safe(track.from) + ' | аудио — ' + state);
                if (track.from === 'jamendo' || track.from === 'soundcloud') printLink(track.url);
            });
            const index = Number(await ask('Номер записи (0 — новый поиск) > ')) - 1;
            const result = groups[index];
            if (!result) continue;
            printLink(result.track.url);
            let offer;
            if (result.offers.length > 1) {
                result.offers.forEach((offer, i) => console.log(i + 1, safe(offer.source),
                    safe(offer.track?.album || offer.track?.title || offer.id), safe(offer.track?.duration), safe(offer.license)));
                const choice = Number(await ask('Номер источника (0 — автоматически) > '));
                if (choice && !(offer = result.offers[choice - 1])) continue;
            }
            const license = offer?.license || result.track.license;
            if (license) console.log('Лицензия —', safe(license));
            console.log('Проверяю источники и ищу полную запись…');
            let received = 0;
            const settings = {
                output: env.MELODICORD_OUTPUT || './downloads', format, metadata: format !== 'original', cover: format !== 'original',
                signal: active.signal, onConflict: 'unique',
                onDebug({ provider, loader, status, message }) {
                    if (status === 'checking') received = 0;
                    const prefix = '[' + safe(provider) + '/' + safe(loader) + '] ';
                    if (loader === 'yt-dlp/stream' && status === 'formats') console.log(prefix + 'Загрузка потока ' + safe(message));
                    else if (status === 'checking') console.log(prefix + (loader === 'search'
                        ? 'Сверяю исполнителя, название, версию и длительность…' : 'Проверяю доступ к записи…'));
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
            const file = offer ? await music.downloadOffer(offer, settings) : await music.download(result.track, settings);
            console.log('Источник аудио —', safe(file.audio?.source), safe(file.audio?.license));
            printLink(file.audio?.url);
            if (file.preservedAudio) console.log('Аудио сохранено без повторного кодирования.');
            console.log('Сохранено', safe(file.path), safe(file.codec), file.milliseconds, 'мс');
            if (file.coverError) console.log('Без обложки:', safe(file.coverError));
            const tags = await music.metadata.read(file.path);
            console.log('Теги —', safe(tags.artist), safe(tags.title), safe(tags.album), safe(tags.releaseDate),
                'Обложка в байтах —', tags.cover?.length ?? 0);

        } catch (error) {
            if (error instanceof DownloadError) console.error('Все доступные способы проверены. Полной записи нет.');
            else if (!failures || !(error instanceof AggregateError)) console.error('Операция недоступна:', describe(error));
            console.log('Можно продолжить поиск.');
        } finally {
            active = undefined;
        }
    }
} finally {
    consoleInput.close();
}
