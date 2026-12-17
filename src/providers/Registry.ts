import { setTimeout as delay } from 'node:timers/promises';
import { failure, integer, ProviderError, ValidationError } from '../Runtime';
import type { AudioProvider, Capability, MetadataProvider, Provider } from './types';

export interface ProviderOptions {
    enabled?: boolean;
    priority?: number;
    timeout?: number;
    retries?: number;
    interval?: number;
}

export class ProviderRegistry {
    private settings = new Map<string, ProviderOptions>();
    private next = new Map<string, number>();
    constructor(private metadata: MetadataProvider[] = [], private audio: AudioProvider[] = []) {}

    /** Add a named metadata provider with optional audio resolution. */
    register(provider: Provider, options: ProviderOptions = {}) {
        if (!/^[a-z][a-z0-9_-]{0,40}$/i.test(provider.name) || typeof provider.search !== 'function' ||
            this.metadata.some(p => p.name === provider.name) || this.audio.some(p => p.name === provider.name)) {
            throw new ValidationError('INVALID_PROVIDER', 'providers.register', 'Expected a unique named provider with search().');
        }
        this.configure(provider.name, options);
        this.metadata.push(provider);
        if (provider.resolve) this.audio.push(provider as AudioProvider);
        return this;
    }
    /** Remove both search and audio handlers. */
    remove(name: string) {
        this.metadata = this.metadata.filter(p => p.name !== name);
        this.audio = this.audio.filter(p => p.name !== name);
        this.settings.delete(name);
        this.next.delete(name);
    }
    /** Configure request spacing, timeout and search priority. */
    configure(name: string, options: ProviderOptions) {
        integer(options.timeout ?? 30000, 'timeout');
        integer(options.retries ?? 0, 'retries', 0, 5);
        integer(options.interval ?? 0, 'interval', 0, 60000);
        this.settings.set(name, { ...this.settings.get(name), ...options });
    }
    /** Enable or disable a provider for new requests. */
    enable(name: string, enabled = true) { this.configure(name, { enabled }); }
    /** Exclude a provider from resolution. */
    disable(name: string) { this.enable(name, false); }

    private active<T extends { name?: string }>(items: T[]) {
        const get = (p: T) => this.settings.get(p.name ?? '');
        return items.filter(p => get(p)?.enabled !== false).sort((a, b) => (get(b)?.priority ?? 0) - (get(a)?.priority ?? 0));
    }
    get catalogs() { return this.active(this.metadata); }
    get sources() { return this.active(this.audio); }

    /** Inspect supported features, including disabled providers. */
    list() {
        return this.metadata.map(provider => {
            const name = provider.name ?? provider.constructor.name;
            const options = this.settings.get(name);
            const capabilities = new Set<Capability>(provider.capabilities ?? ['search']);
            if (provider.similar) capabilities.add('similar');
            return { name, enabled: options?.enabled !== false, priority: options?.priority ?? 0, capabilities: [...capabilities] };
        });
    }
    /** Get an enabled catalog or fail explicitly. */
    get(name: string) {
        const provider = this.catalogs.find(p => p.name === name);
        if (!provider) throw new ProviderError('PROVIDER_UNAVAILABLE', 'providers.get', 'Unknown metadata provider: ' + name, { provider: name });
        return provider;
    }
    /** Probe availability when the provider supplies a health check. */
    async check(name: string, signal?: AbortSignal) {
        const provider = this.get(name);
        if (!provider.check) return undefined;
        return this.request(provider, abort => provider.check!(abort), signal);
    }
    /** Execute a read with per-provider spacing and transient retries. */
    async request<T>(provider: MetadataProvider, work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
        const name = provider.name ?? provider.constructor.name;
        const options = this.settings.get(name);
        for (let attempt = 0; ; attempt++) {
            signal?.throwIfAborted();
            const now = Date.now();
            const start = Math.max(now, this.next.get(name) ?? 0);
            this.next.set(name, start + (options?.interval ?? 0));
            if (start > now) await delay(start - now, undefined, { signal });
            const timeout = AbortSignal.timeout(options?.timeout ?? 32000);
            const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
            try {
                return await new Promise<T>((resolve, reject) => {
                    const cancel = () => reject(abort.reason);
                    abort.addEventListener('abort', cancel, { once: true });
                    Promise.resolve().then(() => work(abort)).then(resolve, reject)
                        .finally(() => abort.removeEventListener('abort', cancel));
                });
            } catch (error) {
                signal?.throwIfAborted();
                const reason = failure('providers.request', error, name);
                const transient = reason.code === 'TIMEOUT' || reason.code === 'NETWORK_ERROR' ||
                    /timeout|network|fetch failed|5\d\d/i.test(reason.message);
                if (attempt >= (options?.retries ?? 0) || reason.retryable === false || !transient) throw reason;
                await delay(250 * 2 ** attempt, undefined, { signal });
            }
        }
    }
}
