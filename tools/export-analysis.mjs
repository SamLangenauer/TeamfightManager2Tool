// Analysis export (read-only): decodes a save into a compact gzip JSON (a few MB instead of
// ~55 MB) for offline analysis of the decoded data.
// usage: node tools/export-analysis.mjs <save.data> <out dir>
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { readContainer, inflate, decodeBody } from '../js/decoder.js';
import { parseChampions } from '../js/champions.js';

const [, , file, outDir = '.'] = process.argv;
const buf = fs.readFileSync(file);
const champs = parseChampions(fs.readFileSync(new URL('../data/champions.tsv', import.meta.url), 'utf8'));
const c = readContainer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
const body = await inflate(buf, c.gzipOffset);
const db = decodeBody(body, Object.keys(champs), () => {});
db.meta = { teamName: c.strings[0] || null, bodySize: body.length };
for (const g of db.games) for (const side of g.players) for (const p of side) if (p) delete p.stat;
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'db.json.gz'), zlib.gzipSync(JSON.stringify(db)));

console.log('games', db.games.length, 'patches', db.patchNotes.map((p) => p.version).join(' '));
console.log('wrote', path.join(outDir, 'db.json.gz'), fs.statSync(path.join(outDir, 'db.json.gz')).size);
