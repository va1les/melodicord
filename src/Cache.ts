import { serialize } from 'node:v8';
import { integer } from './Runtime';

export type CacheKind = 'search' | 'metadata' | 'artwork' | 'audio' | 'preview';
export interface CacheEntry {
    value: unknown;
    expires: number;
    size: number;
}
export interface CacheOptions {
    enabled?: boolean;
    ttl?: number;
    maxBytes?: number;
    maxEntries?: number;
    disabled?: CacheKind[];
    adapter?: Map<string, CacheEntry>;
}

/** LRU store with namespaced entries. TTL values are milliseconds. */
export class Cache {
    private entries: Map<string, CacheEntry>;
    private timer?: NodeJS.Timeout;
    private hits = 0;
    private misses = 0;

    constructor(private options: CacheOptions = {}, private event?: (hit: boolean, kind: CacheKind) => void) {
        this.entries = options.adapter ?? new Map();
        integer(options.ttl ?? 60000, 'ttl');
        integer(options.maxBytes ?? 16777216, 'maxBytes');
        integer(options.maxEntries ?? 128, 'maxEntries');
    }

    /** Test availability without touching recency. */
    has(key: string, kind: CacheKind = 'metadata') {
        if (this.options.enabled === false || this.options.disabled?.includes(kind)) return false;
        const entry = this.entries.get(kind + ':' + key);
        if (!entry || entry.expires <= Date.now()) {
            if (entry) this.delete(key, kind);
            return false;
        }
        return true;
    }

    /** Retrieve a structured copy, refreshing LRU order. */
    get<T = unknown>(key: string, kind: CacheKind = 'metadata'): T | undefined {
        const hit = this.has(key, kind);
        if (hit) this.hits++;
        else this.misses++;
        this.event?.(hit, kind);
        if (!hit) return;
        const id = kind + ':' + key;
        const entry = this.entries.get(id)!;
        this.entries.delete(id);
        this.entries.set(id, entry);
        return structuredClone(entry.value) as T;
    }

    /** Store a serializable value within the entry and byte limits. */
    set(key: string, value: unknown, kind: CacheKind = 'metadata', ttl = this.options.ttl ?? 60000) {
        if (this.options.enabled === false || this.options.disabled?.includes(kind)) return false;
        integer(ttl, 'ttl');
        const id = kind + ':' + key;
        const size = serialize(value).length + Buffer.byteLength(id);
        const limit = this.options.maxBytes ?? 16777216;
        if (size > limit) return false;
        this.entries.delete(id);
        this.entries.set(id, { size, expires: Date.now() + ttl, value: structuredClone(value) });
        let bytes = this.stats().bytes;
        while (this.entries.size > (this.options.maxEntries ?? 128) || bytes > limit) {
            const first = this.entries.keys().next().value!;
            bytes -= this.entries.get(first)!.size;
            this.entries.delete(first);
        }
        this.schedule();
        return true;
    }

    private schedule() {
        clearTimeout(this.timer);
        if (!this.entries.size) return;
        let earliest = Infinity;
        for (const entry of this.entries.values()) earliest = Math.min(earliest, entry.expires);
        this.timer = setTimeout(() => this.prune(), Math.max(1, earliest - Date.now())).unref();
    }

    /** Invalidate an entry. */
    delete(key: string, kind: CacheKind = 'metadata') { return this.entries.delete(kind + ':' + key); }
    /** Drop all entries and stop eviction. */
    clear() { clearTimeout(this.timer); this.entries.clear(); }
    /** Evict expired entries. */
    prune() {
        for (const [id, entry] of this.entries) if (entry.expires <= Date.now()) this.entries.delete(id);
        this.schedule();
    }
    /** Report serialized byte cost and hit counts. */
    stats() {
        let bytes = 0;
        for (const entry of this.entries.values()) bytes += entry.size;
        return { entries: this.entries.size, hits: this.hits, misses: this.misses, bytes };
    }
}
