import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, copyFile, link, lstat, mkdir, readdir, readFile, rename, unlink } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, parse, relative, resolve, sep } from 'node:path';
import { validateAudio } from './audio/FFmpeg';
import { failure, FileSystemError, integer, ValidationError } from './Runtime';

export type Conflict = 'error' | 'unique' | 'overwrite';

export function safeName(name: string) {
    if (!name || name.length > 200 || /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name)
        || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) {
        throw new ValidationError('INVALID_NAME', 'files', 'Use a safe file name.');
    }
    return name;
}

/** Publish a staged file on the same filesystem without replacing a concurrent writer. */
export async function publish(staged: string, path: string, policy: Conflict = 'error') {
    if (policy === 'overwrite') {
        await rename(staged, path);
        return path;
    }
    const { dir, name, ext } = parse(path);
    for (let i = 1; ; i++) {
        const target = i === 1 ? path : resolve(dir, name + ' (' + i + ')' + ext);
        try {
            await link(staged, target);
            return target;
        } catch (error) {
            if (policy !== 'unique' || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw failure('files.publish', error);
        }
    }
}

export const audioPattern = /\.(aac|aiff?|flac|m4a|mp3|ogg|opus|wav|webm|wma|alac)$/i;

/** File operations scoped to a trusted directory. No recursive deletion. */
export class Files {
    readonly directory: string;
    private owned = new Map<string, { ino: bigint; dev: bigint; birth: bigint; expires: number; lease: symbol }>();

    constructor(directory = './music', private deleted?: (path: string) => void) {
        this.directory = resolve(directory);
        if (!directory || this.directory === parse(this.directory).root) throw new ValidationError('INVALID_ROOT', 'files', 'Choose a subdirectory.');
    }

    /** Accept relative names or absolute paths inside the root. Reject symlinks and traversal. */
    async path(input: string, allowRoot = false) {
        const path = resolve(this.directory, input);
        const local = relative(this.directory, path);
        if ((!allowRoot && !local) || isAbsolute(local) || local.split(sep).includes('..') ||
            input.split(/[\\/]/).includes('..') || /^[\\/]{2}/.test(input) || input.includes('\0')) {
            throw new FileSystemError('OUTSIDE_STORAGE', 'files.path', 'Path outside managed storage.');
        }
        let current = this.directory;
        for (const part of ['', ...local.split(sep).filter(Boolean)]) {
            if (part) current = resolve(current, safeName(part));
            const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== 'ENOENT') throw failure('files.path', error);
            });
            if (stat?.isSymbolicLink()) throw new FileSystemError('UNSAFE_LINK', 'files.path', 'Symbolic links are not allowed.');
        }
        return path;
    }

    /** Check file existence. */
    async exists(input: string) {
        const path = await this.path(input);
        try { return (await lstat(path)).isFile(); }
        catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw failure('files.exists', e); }
    }
    /** Test permissions for the running process. */
    async access(input: string, write = false) {
        await access(await this.path(input), write ? constants.W_OK : constants.R_OK);
    }
    /** Read file attributes. */
    async stat(input: string) { return lstat(await this.path(input)); }
    /** Return byte length. */
    async getSize(input: string) { return (await this.stat(input)).size; }
    /** Open a checked file as a cancellable stream. */
    async createReadStream(input: string, signal?: AbortSignal) { return createReadStream(await this.path(input), { signal }); }
    /** Read small files into memory, up to 16 MiB by default. */
    async read(input: string, maxBytes = 16777216) {
        const path = await this.path(input);
        if ((await lstat(path)).size > integer(maxBytes, 'maxBytes')) throw new FileSystemError('SIZE_LIMIT', 'files.read', 'File too large.');
        return readFile(path);
    }
    /** Stream the SHA-256 digest. */
    async hash(input: string) {
        const hash = createHash('sha256');
        for await (const chunk of await this.createReadStream(input)) hash.update(chunk);
        return hash.digest('hex');
    }
    /** Decode and verify the timeline. */
    async validate(input: string, expected?: number, signal = AbortSignal.timeout(120000)) {
        return validateAudio(await this.path(input), expected, signal);
    }
    /** List regular files, excluding symlinks. */
    async list(folder = '.', recursive = false): Promise<string[]> {
        const path = await this.path(folder, true);
        const results: string[] = [];
        for (const entry of await readdir(path, { withFileTypes: true })) {
            const child = resolve(path, entry.name);
            if (entry.isFile()) results.push(child);
            else if (recursive && entry.isDirectory()) results.push(...await this.list(child, true));
        }
        return results.sort();
    }
    /** Scan nested folders for recognized extensions. */
    async scan(folder = '.') { return (await this.list(folder, true)).filter(file => audioPattern.test(file)); }
    /** Group byte-identical recordings. */
    async findDuplicates(folder = '.') {
        const groups = new Map<string, string[]>();
        for (const path of await this.scan(folder)) {
            const hash = await this.hash(path);
            groups.set(hash, [...groups.get(hash) ?? [], path]);
        }
        return [...groups.values()].filter(group => group.length > 1);
    }
    /** Unlink one regular file. */
    async delete(input: string) {
        const path = await this.path(input);
        if (!(await lstat(path)).isFile()) throw new FileSystemError('NOT_FILE', 'files.delete', 'Expected a regular file.');
        await unlink(path);
        this.owned.delete(path);
        this.deleted?.(path);
    }
    /** Preflight containment for every input before deleting files. */
    async deleteMany(inputs: string[]) {
        for (const input of inputs) await this.path(input);
        for (const input of new Set(inputs)) await this.delete(input);
    }
    /** Import an explicitly selected external audio file. */
    async import(source: string, target = basename(source), conflict: Conflict = 'error') {
        const path = await this.path(target);
        if (!audioPattern.test(source) || !(await lstat(source)).isFile() || resolve(source) === path) {
            throw new FileSystemError('INVALID_INPUT', 'files.import', 'Expected a distinct local audio file.');
        }
        return this.copyTo(source, path, conflict);
    }

    private async copyTo(source: string, path: string, conflict: Conflict) {
        if (source === path) throw new FileSystemError('SAME_FILE', 'files.copy', 'Choose a different destination.');
        await mkdir(dirname(path), { recursive: true });
        const stage = resolve(dirname(path), '.' + randomUUID() + extname(path));
        await copyFile(source, stage, constants.COPYFILE_EXCL);
        try { return await publish(stage, path, conflict); }
        finally { await unlink(stage).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; }); }
    }
    /** Copy within storage. */
    async copy(input: string, target: string, conflict: Conflict = 'error') {
        return this.copyTo(await this.path(input), await this.path(target), conflict);
    }
    /** Move between managed folders, even across filesystems. */
    async move(input: string, target: string, conflict: Conflict = 'error') {
        const source = await this.path(input);
        const path = await this.path(target);
        if (source === path || (process.platform === 'win32' && source.toLowerCase() === path.toLowerCase())) {
            throw new FileSystemError('SAME_FILE', 'files.move', 'Choose a distinct destination.');
        }
        const result = await this.copyTo(source, path, conflict);
        await this.delete(source);
        return result;
    }
    /** Rename within the same folder. */
    async rename(input: string, name: string, conflict?: Conflict) {
        return this.move(input, resolve(dirname(await this.path(input)), safeName(name)), conflict);
    }
    /** Mark a newly created file for cleanup. Never register untrusted paths. */
    async retain(input: string, expires = Infinity, lease = Symbol()) {
        const path = await this.path(input);
        const { ino, dev, birthtimeNs } = await lstat(path, { bigint: true });
        this.owned.set(path, { ino, dev, birth: birthtimeNs, expires, lease });
    }
    /** Remove expired owned files, optionally including all temporary files. */
    async cleanup(all = false, lease?: symbol) {
        let count = 0;
        for (const [path, record] of this.owned) {
            if (lease && record.lease !== lease) continue;
            if (!all && record.expires > Date.now()) continue;
            if (await this.exists(path)) {
                const stat = await lstat(path, { bigint: true });
                if (stat.ino === record.ino && stat.dev === record.dev && stat.birthtimeNs === record.birth) {
                    await this.delete(path);
                    count++;
                }
            }
            this.owned.delete(path);
        }
        return count;
    }
}
