import { Melodicord } from 'melodicord';

// Call from an authenticated, rate-limited Fetch-compatible route.
export function createSearchRoute() {
    const music = new Melodicord();
    return {
        async handle(request) {
            const query = new URL(request.url).searchParams.get('q')?.trim();
            if (!query || query.length > 120 || /[:/]/.test(query)) return new Response(null, { status: 400 });
            try {
                const type = new URL(request.url).searchParams.get('type') ?? 'track';
                const options = { source: 'soundcloud', limit: 5, signal: request.signal };
                switch (type) {
                    case 'track': return Response.json(await music.search(query, options));
                    case 'album': return Response.json(await music.searchAlbums(query, options));
                    case 'playlist': return Response.json(await music.searchPlaylists(query, options));
                    case 'artist': return Response.json(await music.searchArtists(query, options));
                    default: return new Response(null, { status: 400 });
                }
            } catch {
                return Response.json({ error: 'Search unavailable' }, { status: 502 });
            }
        },
        dispose: () => music.dispose()
    };
}
