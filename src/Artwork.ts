import { writeFile } from 'node:fs/promises';
import { execute, tools, type Tools } from './audio/Tools';
import { Metadata } from './Metadata';
import { integer, MetadataError, ValidationError } from './Runtime';
import type { Track } from './Track';

export type ImageSource = string | Buffer | readonly string[];
export type ImageFormat = 'jpeg' | 'png';

export function artwork(source: string, thumbnail: string) {
    if (source !== 'soundcloud') return thumbnail;
    const match = /^(https:\/\/(?:i1|a1)\.sndcdn\.com\/artworks-[\w-]+)-large\.(jpe?g|png)$/i.exec(thumbnail);
    if (!match) return thumbnail;
    const [, base, ext] = match;
    return [base + '-original.' + ext, base + '-t1080x1080.jpg', base + '-t500x500.jpg', thumbnail];
}

export class Artwork {
    constructor(private metadata = new Metadata(), private paths: Tools = {}) {}

    /** Validate and load an image, up to 5 MiB. */
    get(input: ImageSource, signal?: AbortSignal) { return this.metadata.cover(input, signal); }
    /** Retrieve the artwork associated with a recording or collection. */
    async search(track: Pick<Track, 'thumbnail' | 'from'>, signal?: AbortSignal) {
        if (!track.thumbnail?.startsWith('https://')) return;
        return this.get(artwork(track.from, track.thumbnail), signal);
    }
    /** Read the embedded front picture, if present. */
    async extract(file: string) { return (await this.metadata.read(file)).cover; }
    /** Add or replace the front artwork. */
    embed(file: string, cover: ImageSource) { return this.metadata.write(file, { cover }); }
    /** Replace the front artwork, preserving typed alternate pictures. */
    replace(file: string, cover: ImageSource) { return this.embed(file, cover); }
    /** Remove all embedded pictures. */
    remove(file: string) { return this.metadata.remove(file, ['cover']); }
    /** Export the embedded image to a new file, preserving its original format. */
    async export(file: string, output: string) {
        const image = await this.extract(file);
        if (!image) throw new MetadataError('NO_ARTWORK', 'artwork.export', 'No artwork found.');
        await this.get(image);
        await writeFile(output, image, { flag: 'wx' });
        return output;
    }
    /** Fit the image inside a bounding box and return encoded bytes. */
    async resize(input: ImageSource, width: number, height = width, format?: ImageFormat, signal?: AbortSignal) {
        integer(width, 'width', 1, 4096);
        integer(height, 'height', 1, 4096);
        return this.transform(input, format, ['-vf', 'scale=' + width + ':' + height + ':force_original_aspect_ratio=decrease'], signal);
    }
    /** Convert between JPEG and PNG in memory. */
    convert(input: ImageSource, format: ImageFormat, signal?: AbortSignal) {
        return this.transform(input, format, [], signal);
    }

    private async transform(input: ImageSource, format: ImageFormat | undefined, args: string[], signal?: AbortSignal) {
        const image = await this.get(input, signal);
        format ??= image.format === 'image/png' ? 'png' : 'jpeg';
        if (!['png', 'jpeg'].includes(format)) throw new ValidationError('INVALID_IMAGE', 'artwork.convert', 'Expected PNG or JPEG.');
        return tools.run(this.paths, () => execute('ffmpeg', ['-v', 'error', '-protocol_whitelist', 'pipe', '-max_pixels',
            '25000000', '-f', 'image2pipe', '-i', 'pipe:0', ...args, '-frames:v', '1', '-c:v', format === 'jpeg' ? 'mjpeg' : 'png',
            '-f', 'image2pipe', 'pipe:1'], { input: image.data, signal, limit: 5242880, timeout: 15000 }));
    }
}
