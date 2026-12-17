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
    private bytes = 0;
    private hits = 0;
    private misses = 0;

    constructor(private options: CacheOptions = {}, private event?: (hit: boolean, kind: CacheKind) => void) {
        this.entries = options.adapter ?? new Map();
        integer(options.ttl ?? 60000, 'ttl');
        integer(options.maxBytes ?? 16777216, 'maxBytes');
        integer(options.maxEntries ?? 2000, 'maxEntries');
        for (const entry of this.entries.values()) this.bytes += entry.size;
        if (this.entries.size) this.schedule();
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

    private lifetime(key: string, kind: CacheKind) {
        if (this.options.ttl !== undefined) return this.options.ttl;
        if (kind === 'search') return 600000;
        if (kind === 'metadata') return /^(?:soundcloud:)?(?:id|isrc|set):/.test(key) ? 86400000 : 1800000;
        return 60000;
    }

    private discard(id: string) {
        const entry = this.entries.get(id);
        if (!entry || !this.entries.delete(id)) return false;
        this.bytes -= entry.size;
        return true;
    }

    /** Store a serializable value within the entry and byte limits. */
    set(key: string, value: unknown, kind: CacheKind = 'metadata', ttl = this.lifetime(key, kind)) {
        if (this.options.enabled === false || this.options.disabled?.includes(kind)) return false;
        integer(ttl, 'ttl');
        const id = kind + ':' + key;
        const size = serialize(value).length + Buffer.byteLength(id);
        const limit = this.options.maxBytes ?? 16777216;
        if (size > limit) return false;
        const copy = structuredClone(value);
        this.discard(id);
        this.entries.set(id, { size, expires: Date.now() + ttl, value: copy });
        this.bytes += size;
        while (this.entries.size > (this.options.maxEntries ?? 2000) || this.bytes > limit) {
            this.discard(this.entries.keys().next().value!);
        }
        this.schedule();
        return true;
    }

    private schedule() {
        if (this.timer) return;
        this.timer = setInterval(() => this.prune(), 30000).unref();
    }

    /** Invalidate an entry. */
    delete(key: string, kind: CacheKind = 'metadata') { return this.discard(kind + ':' + key); }
    /** Drop all entries and stop eviction. */
    clear() {
        clearInterval(this.timer);
        this.timer = undefined;
        this.entries.clear();
        this.bytes = 0;
    }
    /** Evict expired entries. */
    prune() {
        const now = Date.now();
        for (const [id, entry] of this.entries) if (entry.expires <= now) this.discard(id);
        if (!this.entries.size) this.clear();
    }
    /** Report serialized byte cost and hit counts. */
    stats() {
        return { entries: this.entries.size, hits: this.hits, misses: this.misses, bytes: this.bytes };
    }
}
