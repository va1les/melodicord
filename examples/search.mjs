import { stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
    AudioUnavailableError, Incompetech, InternetArchive, ITunes, Melodicord, OpenSubsonic, SoundCloud, SpotifyError
} from 'melodicord';

const env = process.env;
const directory = env.MUSIC_DIR || './music';
const hasLocal = await stat(directory).then(info => info.isDirectory(), () => false);
const fileProviders = [new InternetArchive(), new Incompetech()];
const portableYtDlp = new URL(process.platform === 'win32' ? '../.cache/tools/yt-dlp.exe' : '../.cache/tools/yt-dlp', import.meta.url);
const portableInstalled = await stat(portableYtDlp).then(info => info.isFile(), () => false);
const executable = env.MELODICORD_YTDLP || (portableInstalled ? fileURLToPath(portableYtDlp) : 'yt-dlp');
if (process.argv.includes('--check-tools')) {
    for (const [name, bin, arg] of [
        ['yt-dlp', executable, '--version'],
        ['ffmpeg', env.MELODICORD_FFMPEG || 'ffmpeg', '-version'],
        ['ffprobe', env.MELODICORD_FFPROBE || 'ffprobe', '-version']
    ]) {
        const version = spawnSync(bin, [arg], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
        console.log(name + ': ' + (version.status === 0 ? version.stdout.trim().split(/\r?\n/,1)[0] : 'недоступен'));
        if (version.status !== 0) process.exitCode = 1;
    }
    process.exit(process.exitCode ?? 0);
}
const soundcloud = new SoundCloud({ executable });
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
    metadataProviders: [...itunes, ...fileProviders, soundcloud],
    audioProviders: [...fileProviders, soundcloud],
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
    if (error instanceof AudioUnavailableError) return 'Нет однозначного доступного источника аудио.';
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
        ['soundcloud', /^https:\/\/(?:www\.|m\.)?soundcloud\.com\//i]
    ];
    for (const [source, pattern] of knownLinks) {
        if (pattern.test(input)) return { source, query: input };
    }
    const prefix = /^(local|musicbrainz|spotify|jamendo|internetarchive|archive|ia|incompetech|subsonic|itunes|sc|soundcloud):\s*/i.exec(input);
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

console.log('Поиск файлов: ' + [...audioNames].join(', ') + '. SoundCloud: отдельный запрос sc: или ссылка.');
console.log('Каталоги: ' + [...names].filter(name => !audioNames.has(name)).join(', ') + '.');
console.log('Примеры: Спутник - волк | incompetech: Sneaky Snitch | all: NEWLIGHTCHILD - Rider');
console.log('По умолчанию показываю скачиваемые записи. Префикс all: включает карточки. Пустая строка — выход.');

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
            const filesOnly = !metadata && (!source || audioNames.has(source) || source === 'soundcloud');
            active = new AbortController();
            const options = { limit: 8, signal: active.signal, providers: source || (filesOnly ? [...audioNames] : [...names].filter(name => name !== 'soundcloud')) };
            const groups = filesOnly
                ? (await music.searchDownloadable(query, options)).filter(group => group.offers.length || source === 'soundcloud')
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
                else if (track.from === 'soundcloud') state = track.downloadAccess === 'platform-button'
                    ? 'официальная кнопка только на SoundCloud' : 'нет разрешённого автором файла для экспорта';
                else if (track.downloadAllowed === true) state = 'источник заявляет загрузку; ищи без all: для проверки';
                else if (track.playbackAvailable) state = 'воспроизведение отдельно от экспорта';
                if (offers.length && track.downloadFormat) state += ' (' + safe(track.downloadFormat.toUpperCase()) + ')';
                console.log(i + 1, trackLabel(track) + ' | ' + state);
            });
            const index = Number(await ask('Номер записи (0 — новый поиск) > ')) - 1;
            const result = groups[index];
            if (!result) continue;
            printLink(result.track.url);
            if (!result.offers.length) {
                if (result.track.downloadAccess === 'platform-button') console.log('Войди на SoundCloud и выбери Download file на странице трека.');
                else if (result.track.from === 'soundcloud') console.log('У записи нет проверенной авторской ссылки на аудиофайл. Стрим не используется вместо загрузки.');
                else console.log('Это результат каталога. Для поиска файла введи название без all: или выбери источник файла.');
                continue;
            }

            if (result.offers.length > 1) {
                result.offers.forEach((offer, i) => console.log(i + 1, safe(offer.source),
                    safe(offer.track?.album || offer.track?.title || offer.id), safe(offer.track?.duration), safe(offer.license)));
            }
            const offer = result.offers[result.offers.length === 1 ? 0
                : Number(await ask('Номер источника (0 — новый поиск) > ')) - 1];
            if (!offer) continue;
            console.log('Источник аудио для экспорта:', safe(offer.source));
            if (offer.license) console.log('Лицензия:', safe(offer.license));
            printLink(offer.url);
            if (!/^(y|yes|д|да)$/i.test(await ask('Сохранить полный MP3? [y/д] > '))) continue;

            console.log('Получение файла и обработка аудио…');
            const file = await music.downloadOffer(offer, {
                output: env.MELODICORD_OUTPUT || './downloads', format: 'mp3', metadata: true, cover: true,
                signal: active.signal, onConflict: 'unique', verifyDuration: true, preserveMP3: offer.source === 'soundcloud',
                onProgress(stage) {
                    if (stage === 'downloaded') console.log('Файл получен. Проверяю звук.');
                    if (stage === 'processed') console.log('Аудио обработано. Записываю теги и обложку.');
                }
            });
            if (file.preservedAudio) console.log('Кодек MP3 сохранён без повторного перекодирования.');
            console.log('Сохранено:', safe(file.path));
            if (file.coverError) console.log('Без обложки:', safe(file.coverError));

        } catch (error) {
            if (!failures || !(error instanceof AggregateError)) console.error('Операция недоступна:', describe(error));
            console.log('Можно продолжить поиск.');
        } finally {
            active = undefined;
        }
    }
} finally {
    consoleInput.close();
}
