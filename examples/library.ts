import { Melodicord, type Provider } from 'melodicord';
import { Audio } from 'melodicord/audio';

const catalog: Provider = {
    name: 'sessions',
    capabilities: ['search'],
    async search(query) {
        return [{ from: 'sessions', id: '1', title: 'First take' }]
            .filter(row => row.title.includes(query));
    }
};

async function main() {
    const client = new Melodicord({ soundCloud: false, storage: { directory: './music' } });
    client.providers.register(catalog);
    try {
        await client.initialize();
        console.log(await client.search('take', { source: 'sessions' }));
        const audio = new Audio();
        for (const file of await client.files.scan()) console.log(file, await audio.probe(file));
    } finally {
        await client.dispose();
    }
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
