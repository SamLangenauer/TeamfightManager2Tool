// Champion numbers on a patch: the game files' base stats with every patch note up to
// that patch applied, in the units the game's patch notes use (move speed about 60,
// attack speed in attacks per second, range in map units). Used by Ask Claude, so it can
// answer "is X too squishy this patch" from the real numbers.
//
// Patch notes list each change as old -> new value, and the old value of a champion's
// first change is its game-file value, so applying them in order gives the current stat.
// Ability numbers (ratios, cooldowns, durations) are listed as change lines; only the base
// stats, growth, attack speed and attack range are folded into the stat block.
import { cmpVersion } from './decoder.js';
import { profileOf, buildProfiles, REF_LEVEL } from './profile.js';

export const STAT_KEYS = ['hp', 'defence', 'magic_resistance', 'attack', 'magic_power', 'move_speed'];
const MS_UNIT = 0.06; // game-file move speed 1000 is 60 in patch notes
export const STAT_LABEL = { hp: 'HP', defence: 'Armor', magic_resistance: 'MR', attack: 'AD', magic_power: 'AP', move_speed: 'Move speed', attack_speed: 'Attack speed', range: 'Attack range' };
const r1 = (x) => Math.round(x * 10) / 10;

// The patch notes up to and including `patch`, oldest first.
export function notesUpTo(m, patch) {
  return (m.patchNotes || []).filter((n) => cmpVersion(n.version, patch) <= 0);
}

function baseOf(m, c) {
  const t = m.champs[c]; const k = m.kits?.[c];
  const stat = {}, growth = {};
  for (const s of STAT_KEYS) {
    const v = k?.stat?.[s] ?? t?.stat?.[s] ?? 0; stat[s] = s === 'move_speed' ? r1(v * MS_UNIT) : v;
    growth[s] = k?.growth?.[s] ?? t?.growth?.[s] ?? 0;
  }
  const cd = k?.attack?.cooltime || t?.attackCd || 60;
  stat.attack_speed = Math.round(60 / cd * 100) / 100;
  stat.range = r1((k?.attack?.range || t?.range || 0) / 1000);
  return { stat, growth };
}

const num = (v) => parseFloat(String(v).replace('%', ''));

// A patch note entry with the stat it changes: 'hp', 'growth:attack', 'attack_speed', 'range',
// or null for an ability number.
export function noteLine(e) {
  const f = e.field || ''; let stat = null;
  if (!e.action && f.startsWith('stat:')) stat = f.slice(5);
  else if (!e.action && f.startsWith('growth:')) stat = 'growth:' + f.slice(7);
  else if (e.action === 'base_attack' && f === 'cooltime') stat = 'attack_speed';
  else if (e.action === 'base_attack' && f === 'range') stat = 'range';
  return { action: e.action, key: e.key, field: f, from: e.from, to: e.to, stat };
}

// { [champion]: { base, now, growth, baseGrowth, lines } } for the given patch (default latest).
// lines: every patch note line up to the patch, { patch, action, key, field, from, to, stat }.
export function champsOnPatch(m, patch = m.patches[m.patches.length - 1]) {
  const key = `${patch}|${!!m.kits}`;
  if (m._cop?.key === key) return m._cop.out;
  const out = {};
  for (const c of m.champIds) {
    const b = baseOf(m, c);
    out[c] = { base: { ...b.stat }, now: { ...b.stat }, baseGrowth: { ...b.growth }, growth: { ...b.growth }, lines: [] };
  }
  for (const n of notesUpTo(m, patch)) {
    for (const [c, list] of Object.entries(n.champions || {})) {
      const x = out[c]; if (!x) continue;
      for (const e of list) {
        const l = { patch: n.version, ...noteLine(e) };
        if (l.stat?.startsWith('growth:')) x.growth[l.stat.slice(7)] = num(e.to);
        else if (l.stat && l.stat in x.now) x.now[l.stat] = num(e.to);
        else l.stat = null;
        x.lines.push(l);
      }
    }
  }
  m._cop = { key, out };
  return out;
}

// Stats at a level: base plus growth per level after the first.
export function atLevel(x, level = REF_LEVEL) {
  const s = {};
  for (const k of STAT_KEYS) s[k] = (x.now[k] || 0) + (k === 'move_speed' ? 0 : (x.growth[k] || 0) * (level - 1));
  return s;
}
// Effective HP against physical and magic damage, the way the item math counts it.
export const ehp = (s) => ({ phys: Math.round(s.hp * (1 + s.defence / 100)), magic: Math.round(s.hp * (1 + s.magic_resistance / 100)) });

// Patch notes give times in seconds and ranges in map units; the kit stores ticks and 1/1000 units.
const TIME_FIELD = /(tick|duration|time|delay|period|interval|cooltime|^stun$|^airborne$)/;
const toKit = (field, v) => (/range|radius/.test(field) ? v * 1000 : TIME_FIELD.test(field) ? v * 60 : v);
const SLOT_OF = { skill1: 'skill', skill: 'skill', skill2: 'skill2', ult: 'ult', base_attack: 'attack' };
// Set the first `field` in the action whose value is the line's old value (so a line that
// does not match the kit, or a field the kit spells differently, is left alone).
function setField(obj, field, from, to) {
  if (Array.isArray(obj)) { for (const y of obj) if (setField(y, field, from, to)) return true; return false; }
  if (!obj || typeof obj !== 'object') return false;
  if (typeof obj[field] === 'number' && Math.abs(obj[field] - from) <= Math.max(1e-6, Math.abs(from) * 0.02)) { obj[field] = to; return true; }
  for (const v of Object.values(obj)) if (v && typeof v === 'object' && setField(v, field, from, to)) return true;
  return false;
}

// A champion's kit with the patch put in: base stats, growth, attack speed and range, and
// every ability number whose old value matches the kit. Descriptions filled from it show
// this patch's numbers, and the fight profile uses them. x.applied counts the lines used.
export function patchedKit(kit, x) {
  if (!kit || !x) return kit;
  const k2 = JSON.parse(JSON.stringify(kit));
  for (const k of STAT_KEYS) { k2.stat[k] = k === 'move_speed' ? x.now[k] / MS_UNIT : x.now[k]; k2.growth[k] = x.growth[k]; }
  k2.attack = { ...k2.attack, cooltime: 60 / (x.now.attack_speed || 1), range: (x.now.range || 0) * 1000 };
  let applied = 0, missed = 0;
  for (const l of x.lines) {
    if (l.stat || !l.action) continue;
    const slot = SLOT_OF[l.action]; const a = num(l.from), b = num(l.to);
    if (!slot || !(a === a) || !(b === b)) { missed++; continue; }
    const targets = slot === 'skill' ? [k2.skill, k2.passive] : [k2[slot]];
    if (targets.some((t) => setField(t, l.field, toKit(l.field, a), toKit(l.field, b)))) applied++; else missed++;
  }
  k2.patchLines = { applied, missed };
  return k2;
}
export function patchedProfile(m, c, patch) {
  const kit = m.kits?.[c]; if (!kit) return null;
  return profileOf(patchedKit(kit, champsOnPatch(m, patch)[c]));
}

// Rank of every champion on a few numbers (1 = highest) on the patch, level REF_LEVEL.
export function statRanks(m, patch) {
  const cp = champsOnPatch(m, patch);
  const ids = m.champIds.filter((c) => cp[c]);
  const vals = {};
  for (const c of ids) {
    const s = atLevel(cp[c]); const e = ehp(s);
    vals[c] = { hp1: cp[c].now.hp, hp6: s.hp, ehpPhys6: e.phys, ehpMagic6: e.magic, ad6: s.attack, ap6: s.magic_power, range: cp[c].now.range, moveSpeed: cp[c].now.move_speed };
  }
  const rank = {};
  for (const k of Object.keys(vals[ids[0]] || {})) {
    const sorted = ids.slice().sort((a, b) => vals[b][k] - vals[a][k]);
    const med = vals[sorted[sorted.length >> 1]][k];
    sorted.forEach((c, i) => { (rank[c] ||= {})[k] = { value: vals[c][k], rank: i + 1, of: ids.length, median: med }; });
  }
  return rank;
}

// One patch note line as text: "Ability 1 attack_ratio 72% -> 66%".
const ACTION = { skill1: 'Ability 1', skill: 'Ability 1', skill2: 'Ability 2', ult: 'Ultimate', base_attack: 'Basic attack' };
export function lineText(l) {
  const what = l.stat && !l.stat.startsWith('growth:') ? STAT_LABEL[l.stat] || l.stat
    : l.stat ? `${STAT_LABEL[l.stat.slice(7)] || l.stat.slice(7)} per level`
      : `${ACTION[l.action] || l.action || ''} ${l.field === 'speed' ? (/projectile/.test(l.key) ? 'projectile speed' : 'dash speed') : l.field.replace(/_/g, ' ')}`.trim();
  return `${what} ${l.from} -> ${l.to}`;
}

// Fight profiles (damage, toughness, crowd control and their ranks) with the patch's stats.
export function patchedProfiles(m, patch = m.patches[m.patches.length - 1]) {
  if (!m.kits) return null;
  const key = `${patch}`;
  if (m._ppKits === m.kits && m._pp?.key === key) return m._pp.out;
  const cp = champsOnPatch(m, patch);
  const kits = {};
  for (const [c, k] of Object.entries(m.kits)) kits[c] = cp[c] ? patchedKit(k, cp[c]) : k;
  const out = buildProfiles(kits);
  m._pp = { key, out }; m._ppKits = m.kits;
  return out;
}

// What changed between the game files and the patch, per stat: "AD 120>84".
export function driftText(x) {
  const bits = [];
  for (const k of [...STAT_KEYS, 'attack_speed', 'range']) if (x.base[k] !== x.now[k]) bits.push(`${STAT_LABEL[k]} ${x.base[k]}>${x.now[k]}`);
  for (const k of STAT_KEYS) if (k !== 'move_speed' && x.baseGrowth[k] !== x.growth[k]) bits.push(`${STAT_LABEL[k]}/lvl ${x.baseGrowth[k]}>${x.growth[k]}`);
  return bits.join(', ');
}
