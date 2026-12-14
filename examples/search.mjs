import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { AudioUnavailableError, Melodicord, SpotifyError } from 'melodicord';

const env = process.env;
const directory = env.MUSIC_DIR || './music';
const local = await stat(directory).then(info => info.isDirectory(), () => false);
const music = new Melodicord({
    localDir: local ? directory : undefined,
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

async function ask(prompt) {
    process.stdout.write(prompt);
    const line = await lines.next();
    return line.done ? '' : line.value.trim();
}

function describe(error) {
    const code = error.cause?.code || error.code;
    if (error instanceof AudioUnavailableError) return 'Нет однозначного доступного источника аудио.';
    if (error instanceof SpotifyError) return 'Spotify HTTP ' + error.status
        + (error.retryAfter ? ', повторите через ' + error.retryAfter + ' с.' : '');
    if (error instanceof SyntaxError) return 'Сервис вернул некорректный ответ.';
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'DNS: не удалось найти сервер (' + code + ').';
    if (error.name === 'TimeoutError' || /TIMEOUT|ETIMEDOUT/.test(code)) return 'Истекло время ожидания сервера.';
    if (/CERT|TLS|SSL/.test(code)) return 'Не удалось установить защищённое соединение (' + code + ').';
    if (error.message === 'fetch failed' || /^E(?:CONN|NET|HOST)/.test(code)) {
        return 'Ошибка сети. Проверьте подключение и прокси' + (code ? ' (' + code + ')' : '') + '.';
    }
    if (code === 'ENOENT') return error.syscall?.startsWith('spawn')
        ? 'Нужны ffmpeg и ffprobe в PATH.' : 'Файл или папка не найдены.';
    if (error.message.includes('does not allow downloads')) return 'Jamendo не разрешил загрузку этой записи.';
    if (/HTTP (401|403)\b/.test(error.message)) return error.message + '. Проверьте ключи и права доступа.';
    if (/HTTP (429|503)\b/.test(error.message)) return error.message + '. Повторите запрос позже.';
    return error.message;
}

function parse(input) {
    if (/^(spotify:(track|album|playlist|artist):|https:\/\/open\.spotify\.com\/)/i.test(input)) {
        return { source: 'spotify', query: input };
    }
    if (/^(jamendo:\d+|https:\/\/(?:www\.)?jamendo\.com\/)/i.test(input)) return { source: 'jamendo', query: input };
    if (/^https:\/\/musicbrainz\.org\//i.test(input)) return { source: 'musicbrainz', query: input };
    const prefix = /^(local|musicbrainz|spotify|jamendo):\s*/i.exec(input);
    if (prefix) return { source: prefix[1].toLowerCase(), query: input.slice(prefix[0].length) };
    const file = /\.(mp3|wav|flac|ogg|m4a|aac|aiff?|opus|webm|wma)$/i.test(input);
    return { source: file ? 'local' : undefined, query: input };
}

function availability(track) {
    if (track.from === 'local') return 'локальный файл';
    if (track.from !== 'jamendo') return 'только метаданные, аудио не проверено';
    const state = flag => flag === undefined ? '?' : flag ? 'да' : 'нет';
    return 'поток: ' + state(track.playbackAvailable) + ', разрешение на загрузку: ' + state(track.downloadAllowed);
}

const status = {
    local: local ? directory : 'папка MUSIC_DIR недоступна: ' + directory,
    musicbrainz: 'настроен, ключ не требуется',
    spotify: music.spotifyClient ? 'настроен' : 'нужны SPOTIFY_CLIENT_ID и SPOTIFY_CLIENT_SECRET',
    jamendo: music.jamendo ? 'настроен' : 'нужен JAMENDO_CLIENT_ID'
};
console.log('Источники (сеть проверяется при поиске):');
for (const [name, state] of Object.entries(status)) console.log('  ' + name + ': ' + state);
console.log('Поиск по всем: Исполнитель - Название. Один источник: musicbrainz: Бах, local: Весна, spotify: Miles или jamendo: Jazz.');
console.log('Можно ввести ссылку или имя файла. Пустая строка — выход.');

let failures = 0;
music.on('providerError', (name, error) => {
    failures++;
    console.warn(name + ':', describe(error));
});

try {
    while (true) {
        const input = await ask('\nПоиск > ');
        if (!input) break;
        const { source, query } = parse(input);
        if (!query) continue;
        if (source && !music.metadataProviders.some(provider => provider.name === source)) {
            console.log(source + ':', status[source]);
            continue;
        }
        try {
            failures = 0;
            const tracks = await music.search(query, { limit: 5, mode: 'all', providers: source }).catch(error => {
                if (!failures) throw error;
                return [];
            });
            if (!tracks.length) {
                if (!failures) console.log('Записей нет. Попробуйте другой запрос.');
                continue;
            }

            tracks.forEach((track, i) => {
                const artists = track.artists.map(artist => artist.name).join(', ');
                console.log(i + 1, [track.title, artists || '—', track.album || '—', track.duration || '—',
                    'Метаданные: ' + track.from, 'Аудио: ' + availability(track)].join(' | '));
                if (track.from === 'jamendo') console.log('   Jamendo:', track.url);
            });

            const index = Number(await ask('Номер записи (0 — новый поиск) > ')) - 1;
            const track = tracks[index];
            if (!track) continue;
            if (track.url) console.log(track.url);
            if (track.from !== 'local' && !music.jamendo) {
                console.log('Найдены метаданные. Для экспорта нужен отдельный разрешённый источник аудио.');
                continue;
            }

            const audio = await music.resolveAudio(track, 'export');
            console.log('Источник аудио для экспорта:', audio.source, audio.id);
            if (audio.license) console.log('Лицензия:', audio.license);
            if (audio.url) console.log(audio.url);
            const answer = await ask('Сохранить MP3 с учётом лицензии, не заменяя существующие файлы? [y/д] > ');
            if (!/^(y|yes|д|да)$/i.test(answer)) continue;
            track.ids[audio.source] = audio.id;

            const file = await music.download(track, {
                output: env.MELODICORD_OUTPUT || './downloads', format: 'mp3', metadata: true, cover: true,
                onConflict: 'unique'
            });
            console.log('Сохранено:', file.path);
            if (file.coverError) console.log('Без обложки:', file.coverError);
            const { cover, ...tags } = await music.metadata.read(file.path);
            console.log('Теги MP3:', tags, 'Обложка в байтах:', cover?.length ?? 0);
        } catch (error) {
            console.error('Операция недоступна:', describe(error));
            console.log('Можно продолжить поиск.');
        }
    }
} finally {
    consoleInput.close();
}
