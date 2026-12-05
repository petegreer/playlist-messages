import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { catalogShard, clean, MAX_PHRASE_WORDS, trackUri } from '../shared.js';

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
const titles = new Map();
const seen = new Set();
for (const line of raw.trimEnd().split('\n')) {
  const [id, name, artists, album, ms, explicit, popularity] = JSON.parse(line);
  const key = clean(name);
  if (!key || key.split(' ').length > MAX_PHRASE_WORDS || seen.has(id) || !trackUri('spotify:track:' + id)) continue;
  seen.add(id);
  if (!titles.has(key)) titles.set(key, []);
  titles.get(key).push({ track: [id, name, artists.split(';').join(', '), album, ms, +explicit], popularity });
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
console.log(`Indexed ${seen.size} track records for ${titles.size} exact title phrases in ${shards.size} files.`);
