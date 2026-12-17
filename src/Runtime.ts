import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

export interface ErrorContext {
    retryable?: boolean;
    cause?: unknown;
    provider?: string;
    parameter?: string;
    expected?: string;
    received?: unknown;
    hint?: string;
}

/** Mask credentials and links in diagnostic text. */
export function redact(message: string) {
    return message.replace(/https?:\/\/\S+/gi, '[URL]')
        .replace(/(?:authorization|cookie|bearer|password|token|secret|api[_-]?key|client[_-]?id)\b[\s"'=:]+[^\n,;]+/gi, '[redacted]')
        .replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 500);
}

export class MelodicordError extends Error {
    readonly retryable?: boolean;
    readonly provider?: string;
    readonly parameter?: string;
    readonly expected?: string;
    readonly received?: unknown;
    readonly hint?: string;

    constructor(readonly code: string, readonly operation: string, message: string, context: ErrorContext = {}) {
        super(redact(message), { cause: context.cause });
        this.name = new.target.name;
        this.retryable = context.retryable;
        this.provider = context.provider;
        this.parameter = context.parameter;
        this.expected = context.expected;
        this.received = typeof context.received === 'string' ? redact(context.received) : context.received;
        this.hint = context.hint;
    }

    /** Keep raw upstream causes out of ordinary console output. */
    [inspect.custom]() { return this.stack ?? this.message; }
}

export class ValidationError extends MelodicordError {}
export class ConfigurationError extends MelodicordError {}
export class ProviderError extends MelodicordError {}
export class FileSystemError extends MelodicordError {}
export class AudioProcessingError extends MelodicordError {}
export class DependencyError extends MelodicordError {}
export class MetadataError extends MelodicordError {}

/** Map a native failure to an SDK error while preserving its private cause. */
export function failure(operation: string, cause: unknown, provider?: string) {
    if (cause instanceof MelodicordError) return cause;
    const err = cause as NodeJS.ErrnoException;
    const context = { cause, provider };
    const message = err?.message ?? 'Operation failed.';
    if (err?.name === 'AbortError') return new MelodicordError('CANCELLED', operation, 'Operation cancelled.', context);
    if (err?.name === 'TimeoutError' || /timed out/i.test(message)) {
        return new MelodicordError('TIMEOUT', operation, 'Operation timed out.', { ...context, retryable: true });
    }
    if (err?.code === 'ENOENT' && err.syscall?.startsWith('spawn')) {
        return new DependencyError('MISSING_TOOL', operation, 'Cannot start external tool.', {
            ...context, hint: 'Check the configured executable and PATH.'
        });
    }
    if (provider) {
        const code = /\b429\b/.test(message) ? 'RATE_LIMIT' : /network|fetch failed|ECONN/i.test(message)
            ? 'NETWORK_ERROR' : 'PROVIDER_ERROR';
        return new ProviderError(code, operation, message, { ...context, retryable: code === 'NETWORK_ERROR' ? true : undefined });
    }
    if (operation.startsWith('audio.')) return new AudioProcessingError('AUDIO_FAILED', operation, message, context);
    if (operation.startsWith('metadata.')) return new MetadataError('METADATA_FAILED', operation, message, context);
    if (err?.code) return new FileSystemError(err.code, operation, message, context);
    return new MelodicordError('OPERATION_FAILED', operation, message, context);
}

/** Require an integer within inclusive bounds. */
export function integer(value: number, parameter: string, min = 1, max = 2147483647) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw new ValidationError('INVALID_PARAMETER', 'validate', 'Invalid ' + parameter + '.', {
            parameter, expected: 'integer from ' + min + ' to ' + max, received: value
        });
    }
    return value;
}

const levels = ['silent', 'error', 'warn', 'info', 'debug', 'trace'] as const;
export type Level = typeof levels[number];
export interface LoggerOptions {
    level?: Level;
    json?: boolean;
    write?: (entry: { level: Level; message: string; time: string }) => void;
}

export class Logger {
    constructor(private options: LoggerOptions = {}) {
        if (!levels.includes(options.level ?? 'silent')) throw new ConfigurationError('INVALID_LEVEL', 'logger', 'Invalid log level.');
    }

    /** Send a redacted entry to the configured sink. */
    log(level: Level, message: string) {
        if (level === 'silent' || levels.indexOf(level) > levels.indexOf(this.options.level ?? 'silent')) return;
        const entry = { level, message: redact(message), time: new Date().toISOString() };
        if (this.options.write) this.options.write(entry);
        else console.error(this.options.json ? JSON.stringify(entry) : '[Melodicord] [' + level.toUpperCase() + '] ' + entry.message);
    }
}

export interface TaskOptions {
    signal?: AbortSignal;
    priority?: number;
    retries?: number;
    key?: string;
}
export interface TaskInfo {
    id: string;
    status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
    priority: number;
    progress: number;
    attempts: number;
}
interface Job {
    info: TaskInfo;
    controller: AbortController;
    run: () => Promise<void>;
    cancel: () => void;
}

/** Bounded priority queue. Cancellation is cooperative for user tasks. */
export class TaskQueue {
    private pending: Job[] = [];
    private running = new Set<Job>();
    private history = new Map<string, TaskInfo>();
    private keyed = new Map<string, { id: string; result: Promise<unknown> }>();
    private waiters = new Set<() => void>();
    private paused = false;
    private disposed = false;

    constructor(readonly concurrency = 3, readonly capacity = 1000) {
        integer(concurrency, 'concurrency', 1, 64);
        integer(capacity, 'capacity');
    }

    /** Schedule work, returning a handle immediately. Identical explicit keys share the result. */
    add<T>(work: (signal: AbortSignal, progress: (percent: number) => void) => Promise<T>,
        options: TaskOptions = {}): { id: string; result: Promise<T> } {
        if (this.disposed) throw new MelodicordError('DISPOSED', 'queue.add', 'Queue has been disposed.');
        const existing = options.key && this.keyed.get(options.key);
        if (existing) return existing as { id: string; result: Promise<T> };
        if (this.pending.length >= this.capacity) throw new MelodicordError('QUEUE_FULL', 'queue.add', 'Queue is full.');
        const retries = integer(options.retries ?? 0, 'retries', 0, 10);
        const info: TaskInfo = { id: randomUUID(), status: 'pending', priority: options.priority ?? 0, progress: 0, attempts: 0 };
        const controller = new AbortController();
        const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
        const { id } = info;
        let job: Job;
        const result = new Promise<T>((resolve, reject) => {
            const cancel = () => {
                if (info.status !== 'pending') return;
                info.status = 'cancelled';
                this.pending = this.pending.filter(item => item !== job);
                reject(signal.reason);
            };
            job = { info, controller, cancel, run: async () => {
                info.status = 'running';
                try {
                    for (;;) {
                        signal.throwIfAborted();
                        info.attempts++;
                        try {
                            const value = await work(signal, n => { info.progress = Math.max(0, Math.min(100, n)); });
                            signal.throwIfAborted();
                            info.progress = 100;
                            info.status = 'completed';
                            resolve(value);
                            return;
                        } catch (error) {
                            if (signal.aborted || info.attempts > retries || error instanceof ValidationError ||
                                (error as { retryable?: boolean } | null)?.retryable === false) throw error;
                            await delay(Math.min(5000, 100 * 2 ** info.attempts), undefined, { signal });
                        }
                    }
                } catch (error) {
                    info.status = signal.aborted ? 'cancelled' : 'failed';
                    reject(signal.aborted ? signal.reason : error);
                }
            } };
            this.history.set(id, info);
            this.pending.push(job);
            this.pending.sort((a, b) => b.info.priority - a.info.priority);
            if (signal.aborted) cancel();
            else signal.addEventListener('abort', cancel, { once: true });
        });
        const handle = { id, result };
        if (options.key) this.keyed.set(options.key, handle);
        const finish = () => {
            signal.removeEventListener('abort', job.cancel);
            if (options.key) this.keyed.delete(options.key);
            this.running.delete(job);
            if (this.history.size > 200) {
                for (const [key, task] of this.history) {
                    if (task.status !== 'pending' && task.status !== 'running') this.history.delete(key);
                    if (this.history.size <= 200) break;
                }
            }
            this.pump();
        };
        result.then(finish, finish);
        this.pump();
        return handle;
    }

    private pump() {
        while (!this.paused && this.pending.length && this.running.size < this.concurrency) {
            const job = this.pending.shift()!;
            this.running.add(job);
            void job.run();
        }
        if (!this.running.size && !this.pending.length) {
            for (const resolve of this.waiters) resolve();
            this.waiters.clear();
        }
    }

    /** Inspect recent tasks without exposing mutable state. */
    list() { return [...this.history.values()].map(item => ({ ...item })); }
    /** Look up a task by handle ID. */
    get(id: string) { return this.list().find(item => item.id === id); }
    /** Cancel a queued or running task. */
    cancel(id: string) {
        const job = [...this.pending, ...this.running].find(item => item.info.id === id);
        job?.controller.abort();
        return !!job;
    }
    /** Stop starting new tasks. */
    pause() { this.paused = true; }
    /** Restart scheduling. */
    resume() { this.paused = false; this.pump(); }
    /** Cancel pending tasks and optionally running work. */
    clear(running = false) {
        for (const job of [...this.pending, ...running ? this.running : []]) job.controller.abort();
    }
    /** Report active and pending counts. */
    stats() { return { paused: this.paused, pending: this.pending.length, running: this.running.size }; }
    /** Reject new work, cancel and drain. */
    async dispose() {
        this.disposed = true;
        this.pause();
        this.clear(true);
        if (this.running.size) await new Promise<void>(resolve => this.waiters.add(resolve));
    }
}

export type PendingReads = Map<string, { controller: AbortController; result: Promise<unknown>; readers: number }>;

/** Cancel a shared request only after its last subscriber leaves. */
export async function sharedRead<T>(pending: PendingReads, key: string, signal: AbortSignal | undefined,
    read: (abort: AbortSignal) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    let entry = pending.get(key);
    if (!entry) {
        const controller = new AbortController();
        const result = read(controller.signal);
        entry = { controller, result, readers: 0 };
        pending.set(key, entry);
    }
    entry.readers++;
    const { result } = entry;
    let cancel: (() => void) | undefined;
    try {
        if (!signal) return await result as T;
        return await new Promise<T>((resolve, reject) => {
            cancel = () => reject(signal.reason);
            signal.addEventListener('abort', cancel, { once: true });
            result.then(value => resolve(value as T), reject);
            if (signal.aborted) cancel();
        });
    } finally {
        if (cancel) signal?.removeEventListener('abort', cancel);
        if (--entry.readers === 0) {
            pending.delete(key);
            if (signal?.aborted) entry.controller.abort();
        }
    }
}
