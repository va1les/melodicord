import { lookup } from 'node:dns';
import { get } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

export function retryAfter(headers: Headers) {
    const value = headers.get('retry-after');
    if (!value) return;
    const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
    if (Number.isFinite(seconds)) return Math.max(0, seconds);
}

export async function readJson<T>(response: Response): Promise<T> {
    if (!response.body) throw new Error('Empty API response.');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) throw new Error('API response too large.');
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function openMedia(url: URL, domains: string[], signal: AbortSignal, redirects = 3): Promise<IncomingMessage> {
    signal.throwIfAborted();
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hostname.startsWith('[') || isIP(url.hostname)
        || !domains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))) {
        throw new Error('Unapproved media URL.');
    }

    const response = await new Promise<IncomingMessage>((resolve, reject) => {
        get(url, {
            signal, agent: false,
            headers: { 'User-Agent': 'Melodicord/1.0.3 ( https://github.com/va1les/melodicord )' },
            // Validate the address used by the socket, including every redirect.
            lookup(host, options, callback) {
                lookup(host, { all: true }, (error, addresses) => {
                    if (error) return callback(error, []);
                    const first = addresses[0];
                    if (!first || addresses.some(item => ipaddr.parse(item.address).range() !== 'unicast')) {
                        return callback(new Error('Non-public media address.'), []);
                    }
                    if (options.all) callback(null, addresses);
                    else callback(null, first.address, first.family);
                });
            }
        }, resolve).once('error', reject);
    });

    const status = response.statusCode ?? 0;
    if (status === 200) return response;
    response.destroy();
    if (redirects && [301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        return openMedia(new URL(response.headers.location, url), domains, signal, redirects - 1);
    }
    throw new Error('Media HTTP ' + status);
}
