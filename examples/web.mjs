import { Melodicord } from 'melodicord';

// Call from an authenticated, rate-limited Fetch-compatible route.
export function createSearchRoute() {
    const music = new Melodicord();
    return {
        async handle(request) {
            const query = new URL(request.url).searchParams.get('q')?.trim();
            if (!query || query.length > 120 || /[:/]/.test(query)) return new Response(null, { status: 400 });
            try {
                const results = await music.search(query, { source: 'soundcloud', limit: 5, signal: request.signal });
                return Response.json(results.map(t => ({ title: t.title, artist: t.author?.name, duration: t.duration })));
            } catch {
                return Response.json({ error: 'Search unavailable' }, { status: 502 });
            }
        },
        dispose: () => music.dispose()
    };
}
