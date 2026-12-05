export const DAY = 86_400_000;
export const MAX_PHRASE_WORDS = 6;
export const MAX_SAVED_SEARCH_KEYS = 256;
export const hasQuestionMark = title => /[?？]/u.test(title);
export const DROPPABLE = new Set(['a', 'an', 'the', 'is', 'am', 'are', 'was', 'so', 'just', 'very', 'really', 'that', 'of']);
export const CHECK_INTERVALS = [1, 2, 3, 5, 10, 15, 30, 60];
export const DEFAULT_CHECKS = { primaryCheckMin: 1, watchCheckMin: 2 };
export const READ_SCOPES = 'playlist-read-private playlist-read-collaborative user-read-private';
export const WRITE_SCOPES = READ_SCOPES + ' playlist-modify-private playlist-modify-public';
export const canModify = scope => ['playlist-modify-private', 'playlist-modify-public'].every(s => (scope || '').split(' ').includes(s));

export const norm = s => String(s || '').toLowerCase()
  .replace(/[’‘`´]/g, "'").replace(/&/g, ' and ').replace(/'/g, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');

const editionLabel = /^(?:(?:\d{4} )?remaster(?:ed)?(?: \d{4})?(?: (?:single|radio) edit)?|(?:album|single|acoustic|demo|stereo|mono|karaoke)(?: version| mix)?|radio edit|radio version|instrumental|live(?: (?:at|from|in|on) .+)?|(?:feat|ft|featuring) .+)$/;

export function clean(name) {
  const title = String(name || '').replace(/\(([^()]*)\)|\[([^\[\]]*)\]/g,
    (part, round, square) => editionLabel.test(norm(round ?? square)) ? '' : part);
  const parts = title.split(/\s+-\s+/);
  while (parts.length > 1 && editionLabel.test(norm(parts.at(-1)))) parts.pop();
  return norm(parts.join(' - '));
}

export function bracketBase(name) {
  const match = String(name || '').trim().match(/^(.+?)\s*(?:\(([^()]*)\)|\[([^\[\]]*)\])$/);
  if (!match) return '';
  const base = clean(match[1]);
  return base !== clean(name) ? base : '';
}

export function catalogShard(phrase) {
  let hash = 0;
  for (const char of phrase) hash = Math.imul(hash, 31) + char.codePointAt(0);
  return (hash & 63).toString(16).padStart(2, '0');
}

export const keyOf = t => t.key || t.uri + '|' + t.at;
export const trackUri = uri => /^spotify:track:[A-Za-z0-9]{22}$/.test(uri || '');

export function group(items) {
  const out = [];
  for (const t of items) {
    const last = out.at(-1);
    if (last && last.by === t.by && Math.abs(t.ts - last.last) < 15 * 60_000) {
      last.tracks.push(t);
      last.last = t.ts;
    } else {
      out.push({ key: keyOf(t), by: t.by, first: t.ts, last: t.ts, tracks: [t] });
    }
  }
  return out;
}
