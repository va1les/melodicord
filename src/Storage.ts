import { resolve } from 'node:path';
import { Files } from './Files';
import { integer } from './Runtime';

export interface StorageOptions {
    directory?: string;
    adapter?: Files;
    strategy?: 'permanent' | 'temporary' | 'ttl' | 'none';
    ttl?: number;
}

/** Track only files created by this client. Expiry is scoped to the current process. */
export class Storage {
    readonly files: Files;
    private locations = new Map<string, Files>();
    private timers = new Set<NodeJS.Timeout>();

    constructor(readonly options: StorageOptions = {}, private deleted?: (path: string) => void,
        private warning?: (error: unknown) => void) {
        this.files = options.adapter ?? new Files(options.directory ?? './music', deleted);
        this.locations.set(this.files.directory, this.files);
        integer(options.ttl ?? 3600000, 'ttl');
    }
    get directory() { return this.files.directory; }

    /** Apply retention to completed files and return an explicit release operation. */
    async manage(paths: string[], directory: string) {
        const root = resolve(directory);
        const files = this.locations.get(root) ?? new Files(root, this.deleted);
        const strategy = this.options.strategy ?? 'permanent';
        if (strategy === 'permanent') return async () => {};
        const ttl = this.options.ttl ?? 3600000;
        const expires = strategy === 'ttl' ? Date.now() + ttl : Infinity;
        this.locations.set(root, files);
        const lease = Symbol();
        for (const path of paths) await files.retain(path, expires, lease);
        let timer: NodeJS.Timeout | undefined;
        let released = false;
        const release = async () => {
            if (released) return;
            released = true;
            if (timer) { clearTimeout(timer); this.timers.delete(timer); }
            await files.cleanup(true, lease);
        };
        if (strategy === 'ttl') {
            timer = setTimeout(() => release().catch(error => this.warning?.(error)), ttl).unref();
            this.timers.add(timer);
        }
        return release;
    }

    /** Clear managed temporary exports and stop expiry timers. */
    async dispose() {
        for (const timer of this.timers) clearTimeout(timer);
        this.timers.clear();
        for (const files of this.locations.values()) await files.cleanup(true);
    }
}
