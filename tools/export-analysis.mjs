// Analysis export (read-only): decodes a save into a compact gzip JSON the app's
// analysis scripts use, plus a probe of the champion lists inside each team record.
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

// champion-id strings (u64 length + id) inside the team records, grouped into runs
const ids = new Set(Object.keys(champs));
const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
const q = (at) => dv.getUint32(at, true) + dv.getUint32(at + 4, true) * 4294967296;
const B = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
const hex = (a, n) => B.subarray(a, a + n).toString('hex');
const td = new TextDecoder();
// team record starts: slot k, version, id k, name
const starts = [];
let from = 0;
for (const t of db.teams) {
  const nm = Buffer.from(t.name);
  let i = from;
  for (;;) {
    i = B.indexOf(nm, i); if (i < 0) break;
    if (q(i - 8) === nm.length && q(i - 16) === t.id && q(i - 32) === t.id) break;
    i++;
  }
  if (i < 0) { starts.push(null); continue; }
  starts.push(i - 32); from = i;
}
const end = Math.min(body.length - 80, Math.max(...starts.filter((x) => x != null), 0) + 3e6);
const hits = [];
for (let i = starts.find((x) => x != null) ?? 0; i < end; i++) {
  const n = body[i]; if (n < 3 || n > 24 || body[i + 1] | body[i + 2] | body[i + 3] | body[i + 4] | body[i + 5] | body[i + 6] | body[i + 7]) continue;
  const s = td.decode(body.subarray(i + 8, i + 8 + n));
  if (ids.has(s)) { hits.push([i, s]); i += 8 + n - 1; }
}
const teamAt = (o) => { let k = -1; for (let j = 0; j < starts.length; j++) if (starts[j] != null && starts[j] <= o) k = j; return k; };
const runs = [];
let cur = null;
for (const [o, s] of hits) {
  if (cur && o - cur.lastEnd < 200) { cur.items.push([o, s]); cur.lastEnd = o + 8 + s.length; continue; }
  if (cur && cur.items.length >= 5) runs.push(cur);
  cur = { items: [[o, s]], lastEnd: o + 8 + s.length };
}
if (cur && cur.items.length >= 5) runs.push(cur);
const out = runs.map((r) => {
  const t = teamAt(r.items[0][0]);
  return {
    team: t, rel: t >= 0 ? r.items[0][0] - starts[t] : null, at: r.items[0][0], n: r.items.length,
    pre: hex(r.items[0][0] - 96, 96),
    items: r.items.map(([o, s], k) => [s, hex(o + 8 + s.length, Math.min(40, (r.items[k + 1]?.[0] ?? o + 8 + s.length + 40) - (o + 8 + s.length)))]),
  };
});
fs.writeFileSync(path.join(outDir, 'team-runs.json.gz'), zlib.gzipSync(JSON.stringify({ starts, runs: out })));
console.log('games', db.games.length, 'patches', db.patchNotes.map((p) => p.version).join(' '), 'runs', runs.length, 'teams found', starts.filter((x) => x != null).length);
console.log('wrote', path.join(outDir, 'db.json.gz'), fs.statSync(path.join(outDir, 'db.json.gz')).size, 'and team-runs.json.gz', fs.statSync(path.join(outDir, 'team-runs.json.gz')).size);
