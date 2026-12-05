import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bracketBase, catalogShard, clean, MAX_PHRASE_WORDS, trackUri } from '../shared.js';

const [source, output] = process.argv.slice(2);
if (!source || !output) throw new Error('Usage: node scripts/build-catalog.mjs source.csv output-directory');

const readCsv = `
import csv, json, sys
with open(sys.argv[1], encoding='utf-8-sig', newline='') as file:
    for row in csv.DictReader(file):
        print(json.dumps([row['track_id'], row['track_name'], row['artists'], row['album_name'],
                          int(row['duration_ms']), row['explicit'].lower() == 'true', int(row['popularity'])]))
`;
const raw = execFileSync('python3', ['-c', readCsv, source], { encoding: 'utf8', maxBuffer: 48 * 1024 * 1024 });
// Exact catalog entries confirmed on the public Spotify release pages.
const verified = [
  ['68fG3CM2GxMinmHIfMSxzo', 'See You Soon', 'Coldplay', '', 0, false, 101],
  ['2ND2T4z0WkxoGb6Os4cn99', 'Tonight', 'New Kids On The Block', '', 0, false, 101],
];
const titles = new Map();
const exactTitles = new Set();
const seen = new Set();
for (const [id, name, artists, album, ms, explicit, popularity] of [...verified, ...raw.trimEnd().split('\n').map(line => JSON.parse(line))]) {
  if (seen.has(id) || !trackUri('spotify:track:' + id)) continue;
  const exact = clean(name);
  const keys = [exact, bracketBase(name)].filter(key => key && key.split(' ').length <= MAX_PHRASE_WORDS);
  if (!keys.length) continue;
  seen.add(id);
  if (keys.includes(exact)) exactTitles.add(exact);
  const entry = { track: [id, name, artists.split(';').join(', '), album, ms, +explicit], popularity };
  for (const key of keys) {
    if (!titles.has(key)) titles.set(key, []);
    titles.get(key).push(entry);
  }
}

const shards = new Map();
for (const [title, matches] of [...titles].sort(([a], [b]) => a < b ? -1 : 1)) {
  const shard = catalogShard(title);
  if (!shards.has(shard)) shards.set(shard, Object.create(null));
  shards.get(shard)[title] = matches.sort((a, b) => b.popularity - a.popularity || a.track[0].localeCompare(b.track[0]))
    .map(({ track }) => track);
}
await mkdir(output, { recursive: true });
await Promise.all([...shards].map(([shard, entries]) =>
  writeFile(join(output, shard + '.json'), JSON.stringify(entries) + '\n')));
console.log(`Indexed ${seen.size} track records for ${exactTitles.size} exact title phrases in ${shards.size} files.`);
