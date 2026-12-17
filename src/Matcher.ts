import type { Track } from './Track';
import { AudioUnavailableError } from './providers/types';

function normalize(value = '') {
    return value.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
        .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function version(track: Track) {
    const title = normalize(track.title);
    const markers = /\b(remix|mix|live|cover|instrumental|karaoke|acoustic|sped up|speed up|slowed|remaster(?:ed)?|radio edit|extended|demo|reverb)\b|\u0440\u0435\u043c\u0438\u043a\u0441|\u043a\u0430\u0432\u0435\u0440|\u0438\u043d\u0441\u0442\u0440\u0443\u043c\u0435\u043d\u0442\u0430\u043b|\u043a\u043e\u043d\u0446\u0435\u0440\u0442\u043d\u0430\u044f|\u0443\u0441\u043a\u043e\u0440\u0435\u043d\u043d\u0430\u044f|\u0437\u0430\u043c\u0435\u0434\u043b\u0435\u043d\u043d\u0430\u044f/gu;
    const label = normalize(track.version);
    return [...new Set([...(title.match(markers) ?? []), ...(label.match(markers) ?? [])])].sort().join(' ')
        || label;
}

export class Matcher {
    /** Check whether the track lacks common alternate-version markers. */
    static original(track: Track) { return !version(track); }

    /** Score identity while excluding version conflicts. */
    static score(track: Track, candidate: Track) {
        if (version(track) !== version(candidate)) return 0;
        if (track.version && candidate.version && normalize(track.version) !== normalize(candidate.version)) return 0;
        const isrc = track.isrc && candidate.isrc && track.isrc.toUpperCase() === candidate.isrc.toUpperCase();
        if (track.isrc && candidate.isrc && !isrc) return 0;

        const title = normalize(track.title);
        const sameTitle = title && title === normalize(candidate.title);
        const primary = normalize(track.author?.name);
        const sameArtist = primary && primary === normalize(candidate.author?.name);
        const knownDuration = !!track.milliseconds && !!candidate.milliseconds;
        const difference = Math.abs((track.milliseconds ?? 0) - (candidate.milliseconds ?? 0));
        if (knownDuration && difference > 8000) return 0;
        if (isrc && sameTitle && (sameArtist || !candidate.author || !track.author)) return 100;

        let score = sameTitle ? 40 : 0;
        if (sameArtist) score += 30;
        if (knownDuration && difference <= 3000) score += 20;
        if (track.album && normalize(track.album) === normalize(candidate.album)) score += 5;
        return score;
    }

    /** Rank candidates by confidence. */
    static rank(track: Track, candidates: Track[]) {
        return candidates.map(candidate => ({ track: candidate, score: this.score(track, candidate) }))
            .sort((a, b) => b.score - a.score);
    }

    /** Require a high score and a clear margin. */
    static match(track: Track, candidates: Track[]) {
        const [first, second] = this.rank(track, candidates);
        if (!first || first.score < 90 || (second && first.score - second.score < 10)) {
            throw new AudioUnavailableError('No unambiguous audio match for "' + track.title + '".');
        }
        return first.track;
    }
}
