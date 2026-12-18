import { SoundCloud } from './providers/SoundCloud';
import { soundCloudAddress } from './providers/SoundCloudUrl';
import { Track } from './Track';
import { Matcher } from './Matcher';
import { integer, ValidationError } from './Runtime';
import type { ProviderRegistry } from './providers/Registry';
import type { MetadataProvider, SearchOptions } from './providers/types';

export type SearchResults = Track[] & { readonly errors: { provider: string; error: unknown }[] };

const normalize = (value = '') => value.normalize('NFKC').trim().toLowerCase();

export async function searchCatalogs(registry: ProviderRegistry, query: string, options: SearchOptions,
    report: (name: string, error: unknown) => void): Promise<SearchResults> {
    let { providers = options.source, mode, field, signal } = options;
    let input = query.trim();
    const prefix = /^(sc|soundcloud|spotify|musicbrainz|itunes|jamendo|local|all|isrc|id):\s*/i.exec(input);
    if (prefix) {
        const name = prefix[1]!.toLowerCase();
        if (name === 'all') mode = 'all';
        else if (name === 'id' || name === 'isrc') field = name;
        else providers ??= name === 'sc' ? 'soundcloud' : name;
        input = input.slice(prefix[0].length);
    }
    if (!input || input.length > 2048) throw new ValidationError('INVALID_QUERY', 'search', 'Expected a non-empty query up to 2048 characters.');
    if (!providers && soundCloudAddress.test(input)) providers = 'soundcloud';
    const all = mode ? mode === 'all' : Array.isArray(providers);
    const selected = providers ? [...new Set([providers].flat())].map(name => registry.get(name)) : registry.catalogs;
    const paged = selected.length === 1 && selected[0] instanceof SoundCloud;
    const limit = integer(options.limit ?? (paged ? 8 : 100), 'limit', 1, 1000);
    const offset = integer(options.offset ?? (integer(options.page ?? 1, 'page') - 1) * limit, 'offset', 0, 10000);
    const errors: SearchResults['errors'] = [];
    const key = normalize(input);
    const matches = (track: Track) => {
        if (options.original && !Matcher.original(track)) return false;
        if (field === 'id' || field === 'isrc') return normalize(track[field]) === key;
        if (field === 'artist') return track.artists.some(a => normalize(a.name).includes(key));
        if (field) return normalize(track[field]).includes(key);
        return true;
    };
    const read = async (provider: MetadataProvider) => {
        try {
            const rows = await registry.request(provider, abort => provider.search(input, {
                field, providers: provider.name, mode, limit: paged ? limit : provider instanceof SoundCloud && !options.limit ? 8 : limit + offset,
                offset: paged ? offset : undefined, signal: abort
            }), signal);
            const list = rows.map(row => new Track(row));
            if (list[0]?.playlist) return list.filter(track => track.playlist);
            return list.filter(track => !track.playlist && matches(track) && (!options.filter || options.filter(track)));
        } catch (error) {
            signal?.throwIfAborted();
            if (!all) throw error;
            const name = provider.name ?? provider.constructor.name;
            errors.push({ provider: name, error });
            report(name, error);
            return [];
        }
    };
    const batches: Track[][] = [];
    if (all) batches.push(...await Promise.all(selected.map(read)));
    else for (const provider of selected) {
        const rows = await read(provider);
        if (rows.length) { batches.push(rows); break; }
    }
    signal?.throwIfAborted();
    const collection = batches.find(rows => rows[0]?.playlist);
    const results: Track[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < Math.max(0, ...batches.map(batch => batch.length)); i++) {
        for (const batch of batches) {
            const track = batch[i];
            if (!track) continue;
            const id = track.isrc?.toUpperCase() || (track.id && track.from + ':' + track.id);
            if (id && options.deduplicate !== false && seen.has(id)) continue;
            if (id) seen.add(id);
            results.push(track);
        }
    }
    if (!results.length && errors.length) {
        if (errors.length === 1) throw errors[0]!.error;
        throw new AggregateError(errors.map(item => item.error), 'Search failed: ' + errors.map(item => item.provider).join(', '));
    }
    const relevance = (track: Track) => {
        const text = normalize([track.author?.name, track.title].join(' - '));
        return text === key || normalize(track.title) === key ? 3 : text.includes(key) ? 2 : 1;
    };
    if (options.sort) results.sort((a, b) => {
        switch (options.sort) {
            case 'title': return a.title.localeCompare(b.title);
            case 'artist': return (a.author?.name ?? '').localeCompare(b.author?.name ?? '');
            case 'duration': return (a.milliseconds ?? Infinity) - (b.milliseconds ?? Infinity);
            default: return relevance(b) - relevance(a);
        }
    });
    return Object.defineProperty(collection ?? results.slice(paged ? 0 : offset, paged ? limit : offset + limit), 'errors', { value: errors }) as SearchResults;
}
