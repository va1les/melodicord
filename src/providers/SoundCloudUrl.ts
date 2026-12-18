import { ProviderError, ValidationError } from '../Runtime';

export const soundCloudAddress = /^https:\/\/(?:(?:www|m|on)\.)?soundcloud\.com(?::443)?\//i;

/** Match the raw path before URL normalization can hide credentials or private segments. */
export function soundCloudLink(value: unknown) {
    if (typeof value !== 'string' || value.length > 2048 || /\p{Cc}/u.test(value)) return;
    const match = soundCloudAddress.exec(value);
    if (!match) return;
    const path = value.slice(match[0].length - 1).split(/[?#]/, 1)[0]!.replace(/\/$/, '');
    if (/\/s-[a-z0-9]+(?:\/|$)/i.test(path)) return;
    if (value.includes('?')) {
        for (const key of new URL(value).searchParams.keys()) if (key.toLowerCase() === 'secret_token') return;
    }
    if (/^https:\/\/on\./i.test(value)) {
        if (/^\/[\w-]+$/.test(path)) return { type: 'short' as const, url: 'https://on.soundcloud.com' + path };
        return;
    }
    if (/^\/(?:discover|search|you|pages|stream|stations|charts|popular|tracks|sets)(?:\/|$)/i.test(path)) return;
    const url = 'https://soundcloud.com' + path;
    if (/^\/[\w-]+(?:\/tracks)?$/.test(path)) return { type: 'profile' as const, url: url.replace(/\/tracks$/, '') };
    if (/^\/[\w-]+\/sets\/[\w-]+$/.test(path)) return { type: 'set' as const, url };
    if (/^\/[\w-]+\/[\w-]+$/.test(path) && !/\/(?:sets|albums|likes|reposts|followers|following)$/.test(path)) {
        return { type: 'track' as const, url };
    }
}

export function permalink(value: unknown, type: 'profile' | 'set' | 'track' = 'track') {
    const link = soundCloudLink(value);
    if (link?.type === type) return link.url;
}

export function invalidLink() {
    return new ValidationError('INVALID_URL', 'resolveUrl', 'Expected a public SoundCloud URL.', { retryable: false });
}

export function missingResource() {
    return new ProviderError('NOT_FOUND', 'resolveUrl', 'Public SoundCloud resource unavailable.',
        { provider: 'soundcloud', retryable: false });
}

/** Stop at the public permalink. Only share codes can trigger another redirect request. */
export async function expandShare(url: string, request: (target: string) => Promise<Response | undefined>) {
    const seen = new Set<string>();
    while (seen.size < 3 && !seen.has(url)) {
        seen.add(url);
        const response = await request(url);
        if (!response) throw missingResource();
        const location = response.headers.get('location');
        if (!location || ![301, 302, 303, 307, 308].includes(response.status)) throw invalidLink();
        const target = location.startsWith('//') ? 'https:' + location :
            /^\/?[\w-]+\/?(?:[?#].*)?$/.test(location) ? new URL(location, url).href : location;
        const link = soundCloudLink(target);
        if (!link) throw invalidLink();
        if (link.type !== 'short') return link.url;
        url = link.url;
    }
    throw invalidLink();
}
