import { createReadStream } from 'node:fs';
import { Melodicord } from 'melodicord';

// Supply an authenticated bot and an approved recording from your application.
export async function sendTrack(bot, chatId, track, signal) {
    const music = new Melodicord({ storage: { directory: './outgoing', strategy: 'temporary' } });
    try {
        const file = await music.download(track, { format: 'auto', onConflict: 'unique', signal });
        try {
            const message = await bot.sendAudio(chatId, createReadStream(file.path));
            return message.audio?.file_id;
        } finally {
            await file.release();
        }
    } finally {
        await music.dispose();
    }
}
