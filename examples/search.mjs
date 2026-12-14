import { createInterface } from 'node:readline';
import { Melodicord } from 'melodicord';

const env = process.env;
const music = new Melodicord({
    localDir: env.MUSIC_DIR || './music',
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
    return [error.message, error.cause?.code].filter(Boolean).join(' ');
}

console.log('Поиск музыки. Введите «Исполнитель - Название», имя файла или «local: исполнитель» для поиска по MP3 из MUSIC_DIR.');
console.log('Пустой запрос завершает работу. Для экспорта из Jamendo нужен JAMENDO_CLIENT_ID.');

try {
    while (true) {
        const query = await ask('\nПоиск > ');
        if (!query) break;
        try {
            const local = /^local:|\.(mp3|wav|flac|ogg|m4a|aac|aiff?|opus|webm|wma)$/i.test(query);
            const tracks = await music.search(query.replace(/^local:\s*/i, ''), {
                limit: 5, mode: 'all', providers: local ? 'local' : undefined
            });
            for (const { provider, error } of tracks.errors) console.warn(provider, describe(error));
            if (!tracks.length) {
                console.log('Записей нет. Попробуйте другой запрос.');
                continue;
            }

            tracks.forEach((track, i) => {
                const artists = track.artists.map(artist => artist.name).join(', ');
                console.log(i + 1, [track.title, artists || '—', track.album || '—', track.duration || '—', track.from].join(' | '));
            });

            const index = Number(await ask('Номер записи (0 — новый поиск) > ')) - 1;
            const track = tracks[index];
            if (!track) continue;
            if (track.url) console.log(track.url);

            const audio = await music.resolveAudio(track, 'export');
            console.log('Аудио:', audio.source, audio.id);
            if (audio.license) console.log('Лицензия:', audio.license);
            if (audio.url) console.log(audio.url);
            const answer = await ask('Сохранить MP3 с учётом условий лицензии? [y/д] > ');
            if (!/^(y|yes|д|да)$/i.test(answer)) continue;
            track.ids[audio.source] = audio.id;

            const file = await music.download(track, {
                output: env.MELODICORD_OUTPUT || './downloads', format: 'mp3', metadata: true, cover: true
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
