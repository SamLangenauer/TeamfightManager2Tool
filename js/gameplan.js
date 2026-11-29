// After the draft: item builds per player and team tactics.
// Builds come from what pro players set for each champion in this save and how
// those games went. The save does not record which tactics teams used in each
// game, so tactics are rules applied to the draft. The rules' inputs are checked
// against pro results: lane edges and the overall edge come from the
// players' mechanics, which predict lane gold and wins in pro games, and not from
// champion matchup records or champions' long-game records, which did not predict
// either on newer games. Your own recorded games then adjust each choice: an option
// that keeps doing worse than the win chance at draft time loses its suggestion.
// When the game files are loaded, the rules read each champion's kit profile
// (crowd control, toughness, area damage, range, dive and side-lane strength).
import { wr, ROLES } from './model.js';
import { profilesFor } from './profile.js';
import { compModel, teamComp, rangeMatchups, COMPS } from './comps.js';
import { champsOnPatch, atLevel } from './champdata.js';

// Item lines in the game's order. A build slot is stored as line * 5 + tier.
export const LINES = [
  { key: 'ad', name: 'AD', items: ['Iron Sword', "Soldier's Longsword", 'Ruinous Blade', "Conqueror's Greatsword", "Warlord's Final Judgment"] },
  { key: 'as', name: 'Attack Speed', items: ['Dagger', 'Wind Dagger', 'Twin Stormblade', 'Thunderclaw', 'Storm Sovereign'] },
  { key: 'def', name: 'Defense', items: ['Steel Armor', "Gatekeeper's Armor", "Black Knight's Heavy Plate", 'Eternal Iron Plate', 'Impregnable Fortress'] },
  { key: 'mr', name: 'Magic Resist', items: ['Mystic Cloak', 'Night Hood', 'Dusk Raven', "Soul's Edge", 'Veil of Annihilation'] },
  { key: 'ap', name: 'Magic', items: ['Arcane Crystal', 'Spirit Crystal', 'Staff of Rapture', "Angel's Fang", 'Prophet of the Abyss'] },
  { key: 'hp', name: 'HP', items: ['Vital Orb', 'Hardened Heart', 'Ring of Reincarnation', 'Hourglass of Eternity', "Giant's Horn Shard"] },
];
export const lineOf = (v) => Math.floor(v / 5);
export const BUCKETS = ['mostly physical', 'mixed', 'mostly magic'];

export const TACTICS = [
  { key: 'focused', name: 'Core Lane Focus', opts: { top: 'Focus on Top/Mid', bottom: 'Focus on Mid/Bottom', all: 'All Lanes' } },
  { key: 'early_jungle', name: 'Early Jungle Style', opts: { growth_and_cover: 'Farming/Cover', counter_jungle: 'Counter-Jungling', ganking: 'Ganking' } },
  { key: 'early_serpen', name: 'Early Serpen Attempt', opts: { must: 'Always Attempt', flexible: 'Flexible', giveup: 'Concede' } },
  { key: 'early_serpen_top', name: 'Top Laner Join for Early Serpen', opts: { must: 'Always Join', flexible: 'Flexible', giveup: 'Do Not Join' } },
  { key: 'object_buildup', name: 'Objective Setup', opts: { split: 'Split Push', flexible: 'Flexible', gather: 'Group Up' } },
  { key: 'object_finish', name: 'Objective Finish', opts: { kill_priority: 'Kill Priority', battle_priority: 'Fight Priority' } },
  { key: 'minion_wave', name: 'Minion Wave Management', opts: { wave_priority: 'Wave Priority', join_priority: 'Join Priority' } },
  { key: 'game_finish', name: 'Closing Out', opts: { stable: 'Stable', flexible: 'Flexible', aggressive: 'Aggressive' } },
  { key: 'morgard_use', name: 'Morgard Buff Usage', opts: { gather: 'Group as 5', split14: '1-4 Split', split131: '1-3-1 Split' } },
  { key: 'tower_press', name: 'Tower Siege', opts: { poking: 'Poke / Maintain Distance', dive: 'Dive' } },
  { key: 'defense', name: 'Defensive Tactics', opts: { gather: 'Defend Pressured Lane', battle: 'Force Fight' } },
];

const magicWeight = (ch) => (!ch ? 0 : ch.tags.includes('AP') && !ch.tags.includes('AD') ? 1 : ch.tags.includes('AP') ? 0.5 : 0);
export function damageBucket(champs, picks) {
  const m = picks.reduce((a, c) => a + magicWeight(champs[c]), 0);
  return m < 1.5 ? 0 : m < 2.5 ? 1 : 2;
}

// Player mechanics: the average of the stats that predict pro results (the six
// mechanics, Mental and Judgement). Teamwork, Roaming, Aggression and Ego do not.
export const mechOf = (a) => (a?.stat?.length >= 8 ? a.stat.slice(0, 8).reduce((x, y) => x + y, 0) / 8 : null);

// Win chance per point of mechanics gap, for each lane and for the team, fitted on
// pro games (a straight line through 50%). Also fitted separately on long and short
// games: the slope is about the same in both, so the edge is not about game length.
function laneModel(m, golds, meds) {
  const xs = [[], [], [], [], []], ys = [], team = [], long = [];
  m.games.forEach((g, gi) => {
    const l = g.players.map((side) => { const r = [null, null, null, null, null]; side.forEach((p) => { if (p && p.slot < 5) r[p.slot] = mechOf(m.athletes[p.aid]); }); return r; });
    if (l.some((side) => side.some((v) => v == null))) return;
    const d = l[0].map((v, r) => v - l[1][r]);
    d.forEach((v, r) => xs[r].push(v)); team.push(d.reduce((a, b) => a + b, 0) / 5);
    ys.push(g.winner === 0 ? 0.5 : -0.5); long.push(golds[gi] > meds.get(g.patch));
  });
  const slope = (x, y) => { let sxy = 0, sxx = 0; x.forEach((v, i) => { sxy += v * y[i]; sxx += v * v; }); return sxx ? sxy / sxx : 0; };
  const pick = (f) => { const i = ys.map((_, k) => k).filter(f); return slope(i.map((k) => team[k]), i.map((k) => ys[k])); };
  return { n: ys.length, lane: xs.map((x) => slope(x, ys)), team: slope(team, ys), teamLong: pick((k) => long[k]), teamShort: pick((k) => !long[k]) };
}

let cache = null;
export function planStats(m) {
  if (cache && cache.m === m) return cache;
  const champ = {};
  const laneVs = new Map();
  const golds = m.games.map((g) => [...g.sum[0].gold, ...g.sum[1].gold].reduce((a, b) => a + b, 0));
  // "long" is more gold than the median game on the same patch: patches change gold rules
  // (2027.0.0 raised kill and passive gold), so one median for every patch would call
  // nearly every game on a high-gold patch long.
  const byPatch = new Map();
  m.games.forEach((g, i) => { if (!byPatch.has(g.patch)) byPatch.set(g.patch, []); byPatch.get(g.patch).push(golds[i]); });
  const meds = new Map([...byPatch].map(([p, v]) => [p, v.sort((a, b) => a - b)[v.length >> 1] || 0]));

  const add = (map, k, win) => { const v = map.get(k) || [0, 0]; v[0]++; if (win) v[1]++; map.set(k, v); };
  m.games.forEach((g, gi) => {
    const long = golds[gi] > meds.get(g.patch);
    for (const side of [0, 1]) {
      const win = g.winner === side;
      const bucket = damageBucket(m.champs, g.picks[1 - side]);
      const roleOf = {}; g.players[1 - side].forEach((p, i) => { if (p) roleOf[p.slot] = g.picks[1 - side][i]; });
      g.picks[side].forEach((c, i) => {
        const x = champ[c] = champ[c] || { g: 0, w: 0, short: [0, 0], long: [0, 0], builds: new Map(), byRole: [0, 1, 2, 3, 4].map(() => new Map()), roleN: [0, 0, 0, 0, 0], byBucket: [new Map(), new Map(), new Map()] };
        x.g++; if (win) x.w++;
        const t = long ? x.long : x.short; t[0]++; if (win) t[1]++;
        const p = g.players[side][i];
        if (p && roleOf[p.slot]) add(laneVs, `${c}|${roleOf[p.slot]}`, win);
        if (!p?.items?.length) return;
        const key = p.items.map(lineOf).join('-');
        add(x.builds, key, win); add(x.byBucket[bucket], key, win);
        if (p.slot < 5) { add(x.byRole[p.slot], key, win); x.roleN[p.slot]++; }
      });
    }
  });
  for (const x of Object.values(champ)) x.late = wr(x.long[1], x.long[0], 20) - wr(x.short[1], x.short[0], 20);
  const lanes = laneModel(m, golds, meds);
  const hasItems = m.games.some((g) => g.players.some((side) => side.some((p) => p?.items?.length)));
  cache = { m, champ, laneVs, lanes, hasItems };
  return cache;
}

// Best builds for champion c in role r against these enemy picks.
export function recommendBuilds(m, c, role, enemy, n = 3) {
  const S = planStats(m), x = S.champ[c];
  if (!x || !x.builds.size) return { builds: [], bucket: damageBucket(m.champs, enemy), sample: 0 };
  const base = wr(x.w, x.g);
  const byRole = role != null && x.roleN[role] >= 40;
  const pool = byRole ? x.byRole[role] : x.builds;
  const bucket = damageBucket(m.champs, enemy);
  const rows = [];
  for (const [key, [g, w]] of pool) {
    if (g < 5) continue;
    // shrink hard toward the champion's overall record: most builds have few games
    const s1 = (w + 30 * base) / (g + 30);
    const [ge, we] = x.byBucket[bucket].get(key) || [0, 0];
    const s2 = (we + 20 * s1) / (ge + 20);
    rows.push({ key, slots: key.split('-').map(Number), g, w, ge, we, score: s2 });
  }
  rows.sort((a, b) => b.score - a.score);
  let common = null; for (const [key, [g, w]] of pool) if (!common || g > common.g) common = { key, g, w };
  return { builds: rows.slice(0, n), common, byRole, bucket, bucketName: BUCKETS[bucket], sample: [...pool.values()].reduce((a, v) => a + v[0], 0) };
}

const isTank = (ch) => ch && (ch.cat === 'Tank' || ch.tags.includes('Tank'));
const isDuelist = (ch) => ch && (ch.cat === 'Melee' || ch.cat === 'Assassin') && !(ch.cat === 'Tank');
const hasCC = (ch) => ch && ch.tags.includes('CC');
const isPoke = (ch) => ch && ch.range >= 50000 && (ch.cat === 'Range' || ch.cat === 'Magician');

// What each champion brings to tactics, on the latest patch:
// - early: power at level 3 (damage per second x effective HP, log), as a z-score over all champions.
//   In pro games it goes with winning (corr 0.08-0.13 by lane) but not with lane gold.
// - scaling: how much of its level-11 HP and main damage stat comes from growth, as a z-score.
//   In pro games it did not predict who wins long games, so timing calls built on it are untested.
// - mobility, gank tools, crowd control, engage, catch, duel and range from the kit (game file).
let ctCache = null;
export function champTraits(m) {
  const P = profilesFor(m), cm = P ? compModel(m) : null;
  if (ctCache && ctCache.m === m && ctCache.P === P && ctCache.n === m.patches.length) return ctCache.out;
  const X = champsOnPatch(m);
  const raw = {};
  for (const [c, x] of Object.entries(X)) {
    const p = P?.[c];
    const magic = p ? p.magicShare > 0.5 : (m.champs[c]?.tags || []).includes('AP') && !(m.champs[c]?.tags || []).includes('AD');
    const a = atLevel(x, 3), z = atLevel(x, 11), a1 = atLevel(x, 1);
    const dmg = (s) => Math.max(1, magic ? s.magic_power + 0.3 * s.attack : s.attack);
    const early = Math.log(dmg(a) * Math.max(0.3, x.now.attack_speed || 1) * a.hp * (1 + a.defence / 100));
    const grow = (k) => (z[k] - a1[k]) / Math.max(1, z[k]);
    raw[c] = { early, scaling: (grow('hp') + grow(magic ? 'magic_power' : 'attack')) / 2 };
  }
  const zs = (k) => { const v = Object.values(raw).map((r) => r[k]); const mu = v.reduce((a, b) => a + b, 0) / v.length; const sd = Math.sqrt(v.reduce((a, b) => a + (b - mu) ** 2, 0) / v.length) || 1; for (const r of Object.values(raw)) r[k] = (r[k] - mu) / sd; };
  zs('early'); zs('scaling');
  const out = {};
  for (const [c, r] of Object.entries(raw)) {
    const p = P?.[c], t = cm?.T[c];
    const ch = m.champs[c];
    const mobility = p ? p.mobility + (p.untargetable || p.stealth ? 1 : 0) : ch?.cat === 'Assassin' ? 1 : 0;
    const gankCC = p ? p.hardCC >= 1 : (ch?.tags || []).includes('CC');
    const gankBurst = p ? p.pct.burst > 0.6 : ch?.cat === 'Assassin';
    const ganker = mobility > 0 && (gankCC || gankBurst) && r.early > -0.5;
    out[c] = {
      ...r, mobility, ganker,
      gankWhy: ganker ? `a gap closer and ${gankCC ? 'crowd control' : 'burst'}` : '',
      ccPct: p?.pct.cc ?? (gankCC ? 0.6 : 0.3), aoePct: p?.pct.aoe ?? 0.4, toughPct: p?.pct.tank ?? (ch?.cat === 'Tank' ? 0.8 : 0.4), rangePct: p?.pct.range ?? 0.5,
      engage: t?.engage ?? 0, catch: t?.catch ?? 0, duel: t?.duel ?? 0,
    };
  }
  ctCache = { m, P, n: m.patches.length, out };
  return out;
}

// side = { byRole: [champ id or null x5], lineup: [athlete id or null x5] }
// history: your recorded games ({ tactics, predicted, won }), used to adjust the suggestions.
export function recommendTactics(m, us, them, history = []) {
  const S = planStats(m), C = m.champs;
  const ch = (c) => C[c];
  const list = (s) => s.byRole.filter(Boolean);
  // Lane edges: the players' mechanics gap in each role, as win chance (pro games: a lane's gap
  // predicts its gold over the champion's usual and the result; champion matchup records did not).
  const gapAt = (r) => { const a = mechOf(m.athletes[us.lineup?.[r]]), b = mechOf(m.athletes[them.lineup?.[r]]); return a != null && b != null ? a - b : null; };
  const gaps = [0, 1, 2, 3, 4].map(gapAt);
  const clamp = (x) => Math.max(-0.45, Math.min(0.45, x));
  const lane = (r) => (gaps[r] == null ? 0 : clamp(S.lanes.lane[r] * gaps[r]));
  const top = lane(0), jg = lane(1), mid = lane(2), bot = (lane(3) + lane(4)) / 2;
  // Overall edge: the average mechanics gap as win chance. Weaker players get split up and picked
  // off, so the rules keep a weaker team together. (Champions' long-game records did not predict
  // long-game wins, so they are not used.)
  const known = gaps.filter((v) => v != null);
  const teamGap = known.length === 5 ? known.reduce((a, b) => a + b, 0) / 5 : null;
  const scale = teamGap == null ? 0 : clamp(S.lanes.team * teamGap);
  const P = profilesFor(m);
  const pr = (c) => P?.[c];
  const has = (c, r) => !!pr(c)?.role.includes(r);
  const kit = !!P && list(us).every((c) => pr(c)) && list(them).every((c) => pr(c));
  const name = (c) => m.champName ? m.champName(c) : ch(c)?.name;
  // kit-based versions of the tag rules
  const duel = (c) => !!c && kit ? !!pr(c) && (has(c, 'bruiser') || has(c, 'diver')) && !has(c, 'enchanter') && pr(c).pct.sustained + pr(c).pct.tank > 1 : isDuelist(ch(c));
  const fight = (s) => kit
    ? list(s).reduce((a, c) => a + pr(c).pct.cc + 0.5 * pr(c).pct.tank + 0.5 * pr(c).pct.aoe, 0)
    : list(s).filter((c) => hasCC(ch(c))).length + list(s).filter((c) => isTank(ch(c))).length * 0.5;
  const fightUs = fight(us), fightThem = fight(them);
  const isPokeK = (c) => kit ? (pr(c).role[0] === 'poke' || pr(c).role[0] === 'backline') && pr(c).pct.range > 0.6 : isPoke(ch(c));
  const poke = list(us).filter(isPokeK).length;
  const diveK = (c) => kit ? has(c, 'diver') || (pr(c).role[0] === 'frontline' && pr(c).mobility > 0) : isTank(ch(c)) || ch(c)?.cat === 'Assassin';
  const dive = list(us).filter(diveK).length;
  const theirDivers = kit ? list(them).filter((c) => has(c, 'diver')).length : 0;
  const ourCarries = kit ? list(us).filter((c) => pr(c).role[0] === 'backline' || pr(c).role[0] === 'poke').length : 0;
  // Side-laners: a champion built to duel that is also hard to kill (kit toughness in the top half,
  // or a tank without the game file), played by someone who is not the weaker player in that lane.
  // Alone in a side lane, a fragile champion or a weaker player is the one who gets caught.
  // A squishy team does not split at all: the four left grouping cannot hold off five.
  const tough = (c) => (kit ? pr(c).pct.tank >= SPLIT_TOUGH : isTank(ch(c)) || ch(c)?.cat === 'Melee');
  const squishy = kit && list(us).length === 5 && list(us).reduce((a, c) => a + pr(c).pct.tank, 0) / 5 < SQUISHY_TEAM;
  const CT = champTraits(m);
  const T = (c) => CT[c] || {};
  const nm = (c) => name(c) || '?';
  // ...and whose lane opponent cannot out-duel it
  const canSplit = (r) => { const c = us.byRole[r], o = them.byRole[r]; return !!c && [0, 2, 3].includes(r) && duel(c) && tough(c) && lane(r) > -0.02 && (!o || (T(o).duel ?? 0) <= (T(c).duel ?? 0) + 0.1); };
  const duelists = squishy ? [] : [0, 2, 3].filter(canSplit).map((r) => us.byRole[r]);
  const f = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(0)}`;
  const out = {};
  const pick = (key, choice, reason) => { out[key] = { choice, reason }; };
  const cm = kit ? compModel(m) : null;
  const tu = cm ? teamComp(cm, list(us)) : null, tt = cm ? teamComp(cm, list(them)) : null;
  const rm = cm ? rangeMatchups(cm, us.byRole, them.byRole) : null;
  const fightWhat = kit ? 'crowd control, toughness and area damage in the kits' : 'crowd control and frontline';

  // ---- The champions first. CT: each champion's early power and scaling from its patched stats,
  // mobility and gank tools from its kit (see champTraits). Players adjust the lane edges.
  const POS = ['top laner', 'jungler', 'mid laner', 'bot laner', 'support'];
  const LANES = [0, 2, 3]; // jungle is not a lane
  // Lane edge: champion early power (z units, +0.04 win chance each), top-lane range (it moves top
  // lane gold in pro games), then the players (tested).
  const champLane = (r) => {
    const a = us.byRole[r], b = them.byRole[r]; if (!a || !b) return 0;
    let e = 0.04 * ((T(a).early ?? 0) - (T(b).early ?? 0));
    if (r === 0) e += 0.06 * ((T(a).rangePct ?? 0.5) - (T(b).rangePct ?? 0.5));
    return e;
  };
  const edge = (r) => champLane(r) + lane(r);
  const botEdge = (edge(3) + edge(4)) / 2;
  const jgA = us.byRole[1], jgB = them.byRole[1];
  // gank targets: an enemy laner on an immobile champion that is weaker early than ours
  const canGank = !!jgA && !!T(jgA).ganker;
  const targets = LANES.map((r) => {
    const c = them.byRole[r], o = us.byRole[r]; if (!c || !o) return null;
    const x = T(c), y = T(o);
    if (x.mobility > 0 || (x.toughPct ?? 0) > 0.7) return null;
    const weak = (y.early ?? 0) - (x.early ?? 0);
    return weak > 0.2 || (x.early ?? 0) < -0.3 ? { r, c, weak } : null;
  }).filter(Boolean).sort((a, b) => b.weak - a.weak);
  const sideOf = (r) => (r === 0 ? 'top' : r === 3 ? 'bottom' : 'mid');

  // Core lane focus: the side whose lanes your champions (then players) win early, plus a gank target
  const gankBonus = (side) => (canGank ? targets.filter((t) => sideOf(t.r) === side).length * 0.03 : 0);
  const topSide = edge(0) + gankBonus('top'), botSide = botEdge + gankBonus('bottom');
  const laneWhy = (r) => `${nm(us.byRole[r])} vs ${nm(them.byRole[r])} ${f(edge(r))}`;
  if (topSide > 0.02 && topSide > botSide + 0.02) pick('focused', 'top', `Top is your best lane early (${laneWhy(0)})${gankBonus('top') ? `, and ${nm(them.byRole[0])} has no dash to escape a gank` : ''}.`);
  else if (botSide > 0.02 && botSide > topSide + 0.02) pick('focused', 'bottom', `Bottom is your best lane early (${laneWhy(3)}, support ${nm(us.byRole[4])} vs ${nm(them.byRole[4])})${gankBonus('bottom') ? `, and ${nm(them.byRole[3])} has no dash to escape a gank` : ''}.`);
  else pick('focused', 'all', topSide <= 0 && botSide <= 0 ? `No side lane is ahead early (top ${f(topSide)}, bottom ${f(botSide)}), so do not pour resources into one.` : `Top and bottom are about even (${f(topSide)} vs ${f(botSide)}), so press everywhere.`);

  // Early jungle: gank an immobile laner who is weak early if your jungler has the tools; invade a
  // jungler you out-power early (when your lanes can follow); otherwise farm and cover.
  const jgEarly = (T(jgA).early ?? 0) - (T(jgB).early ?? 0);
  const lanesOk = (edge(0) + edge(2) + botEdge) / 3 > -0.05;
  if (canGank && targets.length) pick('early_jungle', 'ganking', `${nm(jgA)} has ${T(jgA).gankWhy}, and ${targets.map((t) => `${nm(t.c)} (${POS[t.r]})`).join(' and ')} ${targets.length > 1 ? 'have' : 'has'} no dash and ${targets.length > 1 ? 'are' : 'is'} weaker early than your laner.`);
  else if (jgA && jgB && jgEarly > 0.5 + (jg < 0 ? 0.5 : 0) && lanesOk && !T(jgB).ganker) pick('early_jungle', 'counter_jungle', `${nm(jgA)} out-powers ${nm(jgB)} early (stats at level 3)${jg > 0.03 ? ' and your jungler is the better player' : ''}, and your lanes can follow an invade.`);
  else pick('early_jungle', 'growth_and_cover', jgB && T(jgB).ganker ? `${nm(jgB)} can gank (${T(jgB).gankWhy}), so stay near your lanes and cover them.` : canGank ? `${nm(jgA)} can gank, but none of their laners is both immobile and weaker early, so farm and wait.` : jgA ? `${nm(jgA)} has no gap closer plus crowd control or burst to gank with, and does not out-power ${nm(jgB)} early, so farm.` : 'Farm and cover lanes.');

  // Early Serpen: early teamfight power of the five (stats at level 3, crowd control, area damage),
  // and whether your bottom side and jungler can get there first.
  const earlyFight = (s) => list(s).reduce((a, c) => a + (T(c).early ?? 0) + 1.5 * ((T(c).ccPct ?? 0) + (T(c).aoePct ?? 0)), 0);
  const efUs = earlyFight(us), efThem = earlyFight(them), efDiff = efUs - efThem;
  const nearSerpen = botEdge + 0.5 * (champLane(1) || 0.04 * jgEarly) + 0.5 * jg;
  if (efDiff > 1 && nearSerpen > -0.03) pick('early_serpen', 'must', `Your five fight better early (${efUs.toFixed(1)} vs ${efThem.toFixed(1)}) and your bottom side and jungler are not behind, so take it.`);
  else if (efDiff < -1 || nearSerpen < -0.08) pick('early_serpen', 'giveup', efDiff < -1 ? `Their five fight better early (${efThem.toFixed(1)} vs ${efUs.toFixed(1)}), so do not walk into that fight.` : `Your bottom side and jungler are behind near Serpen (${f(nearSerpen)}), so concede it.`);
  else pick('early_serpen', 'flexible', `Early fights look close (${efUs.toFixed(1)} vs ${efThem.toFixed(1)}), so take it when it is open.`);

  const topC = us.byRole[0];
  if (out.early_serpen.choice === 'giveup') pick('early_serpen_top', 'giveup', 'Serpen is conceded, so the top laner keeps farming.');
  else if (topC && edge(0) > 0.04) pick('early_serpen_top', 'giveup', `${nm(topC)} is winning top (${laneWhy(0)}), so it keeps that lead instead.`);
  else if (topC && out.early_serpen.choice === 'must' && ((T(topC).engage ?? 0) > 0.5 || (T(topC).ccPct ?? 0) > 0.6 || edge(0) < -0.02)) pick('early_serpen_top', 'must', `${nm(topC)} ${edge(0) < -0.02 ? 'is not winning top, so it loses little by leaving' : 'brings engage or crowd control to the fight'}.`);
  else pick('early_serpen_top', 'flexible', 'Let the top laner judge it.');

  // Splitting: a tough duelist whose lane opponent cannot catch or out-duel it
  const sideCatch = (r) => { const c = them.byRole[r]; return c ? Math.max(T(c).engage ?? 0, T(c).catch ?? 0, T(c).duel ?? 0) : 0; };
  if (duelists.length && fightUs <= fightThem + 0.5) pick('object_buildup', 'split', `${duelists.map(nm).join(' and ')} can hold a side lane alone, and your five do not out-fight theirs (${fightUs.toFixed(1)} vs ${fightThem.toFixed(1)}).`);
  else if (fightUs > fightThem + 1) pick('object_buildup', 'gather', `Your five out-fight theirs (${fightUs.toFixed(1)} vs ${fightThem.toFixed(1)} on ${fightWhat}), so group and force it.`);
  else pick('object_buildup', 'flexible', duelists.length ? 'Teamfights look even, so keep the option open.' : `Nobody can hold a side lane alone and fights look even (${fightUs.toFixed(1)} vs ${fightThem.toFixed(1)}).`);

  if (fightUs >= fightThem + 1) pick('object_finish', 'battle_priority', `Your five out-fight theirs (${fightUs.toFixed(1)} vs ${fightThem.toFixed(1)}), so win the fight first.`);
  else pick('object_finish', 'kill_priority', fightThem >= fightUs + 1 ? `Their five out-fight yours (${fightThem.toFixed(1)} vs ${fightUs.toFixed(1)}), so take the objective and leave.` : 'Fights look even, so secure the objective first.');

  // Timing from the champions: early power vs scaling (stat growth, untested)
  const avg = (s, k) => { const v = list(s).map((c) => T(c)[k] ?? 0); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; };
  const earlyD = avg(us, 'early') - avg(them, 'early'), scaleD = avg(us, 'scaling') - avg(them, 'scaling');
  const topBy = (s, k, dir) => list(s).slice().sort((a, b) => dir * ((T(b)[k] ?? 0) - (T(a)[k] ?? 0))).slice(0, 2).map(nm).join(' and ');
  if (scaleD > 0.3) pick('minion_wave', 'wave_priority', `Your champions grow more per level (${topBy(us, 'scaling', 1)}), so farm waves and reach your power.`);
  else if (earlyD > 0.3) pick('minion_wave', 'join_priority', `Your champions are stronger early (${topBy(us, 'early', 1)}), so group and use it before they catch up.`);
  else pick('minion_wave', 'join_priority', scale < -0.03 ? 'Their players are stronger, so stay with the team instead of farming side waves alone.' : 'Neither draft has a clear timing edge, so group and play for fights.');

  if (earlyD > 0.3 && scaleD < 0) pick('game_finish', 'aggressive', `Your champions are stronger early and theirs grow more (${topBy(them, 'scaling', 1)}), so end it fast.`);
  else if (scaleD > 0.3) pick('game_finish', 'stable', `Your champions grow more per level (${topBy(us, 'scaling', 1)}), so there is no rush.`);
  else pick('game_finish', 'flexible', 'Neither draft clearly wins early or late.');

  if (duelists.length >= 2) pick('morgard_use', 'split131', `${duelists.slice(0, 2).map(nm).join(' and ')} can hold side lanes alone.`);
  else if (duelists.length === 1) pick('morgard_use', 'split14', `${nm(duelists[0])} can hold a side lane alone.`);
  else pick('morgard_use', 'gather', squishy ? 'Your team is too squishy to split.' : 'Nobody on your team can hold a side lane alone.');

  const theirPeel = tt ? tt.engage + (tt.peel ?? 0) : 0;
  if (dive >= 3 && dive > poke) pick('tower_press', 'dive', `You have ${dive} ${kit ? 'divers and mobile frontliners' : 'tanks and assassins'} to dive with.`);
  else pick('tower_press', 'poking', poke >= 2 ? `You have ${poke} long-range damage dealers.` : 'Without enough divers, siege safely.');

  if (theirDivers >= 2 && ourCarries >= 2) pick('defense', 'gather', `They have ${theirDivers} divers (${list(them).filter((c) => has(c, 'diver')).map(nm).join(', ')}) and you have ${ourCarries} backline carries, so defend together.`);
  else if (fightUs >= fightThem + 0.5) pick('defense', 'battle', `Your five out-fight theirs (${fightUs.toFixed(1)} vs ${fightThem.toFixed(1)}), so force the fight when they come.`);
  else pick('defense', 'gather', `Their five fight at least as well (${fightThem.toFixed(1)} vs ${fightUs.toFixed(1)}), so defend the lane under pressure.`);

  // composition: what the draft is built to do sets the big plays
  if (tu && tu.scores[tu.main] > 0.3) {
    const comp = COMPS[tu.main].name.toLowerCase(); const why = (t) => `Your draft is built for ${comp}: ${t}`;
    if (tu.main === 'dive') { pick('tower_press', 'dive', why('dive towers when your engage is up.')); pick('object_buildup', 'gather', why('group so the dive has follow-up.')); }
    if (tu.main === 'poke') { pick('tower_press', 'poking', why('chip towers from range and do not walk into them.')); pick('defense', 'gather', why('defend together and poke them off.')); pick('object_finish', 'kill_priority', why('take the objective while they are worn down.')); }
    if (tu.main === 'pick') { pick('object_buildup', 'flexible', why('look for a catch before each objective.')); pick('defense', 'battle', why('punish anyone who walks in alone.')); }
    if (tu.main === 'protect') { pick('object_buildup', 'gather', why('stay grouped around your carry.')); pick('morgard_use', 'gather', why('keep all five together so the carry stays protected.')); pick('tower_press', 'poking', why('let the carry hit towers from safety instead of diving.')); }
    if (tu.main === 'teamfight') { pick('object_buildup', 'gather', why('force five-on-five fights around objectives.')); pick('object_finish', 'battle_priority', why('fight first, then take the objective.')); pick('defense', 'battle', why('take the fight when they come.')); }
    if (tu.main === 'split' && duelists.length) { pick('object_buildup', 'split', why(`${nm(duelists[0])} pulls them to a side lane.`)); pick('morgard_use', 'split14', why(`${nm(duelists[0])} holds a side lane while four group.`)); }
  }
  if (rm && rm.team > 0.2 && theirPeel < 1.5) { pick('tower_press', 'dive', 'They out-range you and you would lose a long siege, so commit when you go in.'); }
  if (rm && rm.team < -0.2 && out.tower_press.choice !== 'poking') pick('tower_press', 'poking', 'You out-range them, so siege from range.');
  // Players as a modifier: with much weaker players, splitting up hands them 1v1s and pick-offs,
  // and an invade without lane priority gets caught.
  if (scale < -0.05) {
    const why = `Their players are stronger (${f(-scale)}), and alone each of yours is easy to catch, so stay together.`;
    if (out.object_buildup.choice === 'split') pick('object_buildup', 'gather', why);
    if (out.morgard_use.choice !== 'gather') pick('morgard_use', 'gather', why);
    if (out.early_jungle.choice === 'counter_jungle' && (jg < 0.1 || scale < -0.15)) pick('early_jungle', 'growth_and_cover', `${why} An invade without lane priority gets caught.`);
  }

  // Who should split push when a split option is set (the game then asks for one or two split pushers):
  // side-lane duelling from the kit, the lane matchup in that role, a little escape, and the role's gold.
  const ROLE_ADJ = [0.15, -0.1, 0.05, 0.05, -0.35];
  const splitRank = us.byRole.map((c, r) => {
    if (!c) return null;
    const t = cm?.T[c];
    const d = t ? t.duel : (duel(c) ? 0.8 : 0.3);
    const ln = lane(r);
    const score = d + ln * 1.5 + ROLE_ADJ[r] + (t ? t.evasive * 0.1 + (t.dive > 0.5 ? 0.05 : 0) : 0);
    const ok = !squishy && canSplit(r);
    const bits = [];
    if (t ? t.duel >= 0.6 : duel(c)) bits.push('can win fights alone'); else if (t && t.duel < 0.35) bits.push('weak alone');
    if (ln > 0.03) bits.push(`the better ${POS[r]} (${f(ln)})`); else if (ln < -0.03) bits.push(`the weaker ${POS[r]} (${f(ln)})`);
    if (r === 1) bits.push('junglers do not split push');
    if (t?.evasive) bits.push('can escape');
    if (r === 4) bits.push('support gets the least gold');
    if (!tough(c)) bits.push('too fragile to be left alone');
    return { r, c, ok, score: score + (ok ? 10 : 0), why: `${name(c)}: ${bits.join(', ') || 'nothing stands out alone'}.` };
  }).filter(Boolean).sort((a, b) => b.score - a.score);

  // What each setting was based on, shown under it on the Draft page. Inputs marked "tested" were
  // checked against pro results; the step from inputs to a setting is a rule, because the save does
  // not record which tactics anyone used, so no setting has been tested on results.
  const pts = (x) => (x == null ? '?' : `${x >= 0 ? '+' : ''}${x.toFixed(0)}`);
  const vs = (r) => `${nm(us.byRole[r])} vs ${nm(them.byRole[r])}`;
  const earlyTxt = (r) => { const a = us.byRole[r], b = them.byRole[r]; return a && b ? `${vs(r)}: early power ${((T(a).early ?? 0) - (T(b).early ?? 0)).toFixed(1)}${gaps[r] != null ? `, players ${pts(gaps[r])}` : ''}` : null; };
  const lanesTxt = `lanes ${[0, 2, 3].map(earlyTxt).filter(Boolean).join('; ')} (early power goes with winning in pro games; player gaps tested)`;
  const jgTxt = jgA && jgB ? `junglers ${nm(jgA)} vs ${nm(jgB)}: early power ${jgEarly.toFixed(1)}, ${canGank ? `${nm(jgA)} can gank` : `${nm(jgA)} cannot gank`}${gaps[1] != null ? `, players ${pts(gaps[1])}` : ''}` : null;
  const targetTxt = targets.length ? `${canGank ? 'gank targets' : 'gankable, but your jungler cannot gank'}: ${targets.map((t) => nm(t.c)).join(', ')} (no dash, weaker early)` : 'no immobile enemy laner who is weaker early';
  const teamTxt = teamGap == null ? null : `players overall ${pts(teamGap)} points = ${f(scale)} win chance (tested)`;
  const fightTxt = `teamfight ${fightUs.toFixed(1)} vs ${fightThem.toFixed(1)} from ${fightWhat}`;
  const timeTxt = `early power ${earlyD >= 0 ? '+' : ''}${earlyD.toFixed(1)}, growth ${scaleD >= 0 ? '+' : ''}${scaleD.toFixed(1)} (growth did not predict long-game wins in pro games)`;
  const sideTxt = squishy ? 'team too squishy to split' : duelists.length ? `can hold a side lane: ${duelists.map(nm).join(', ')}` : 'nobody who can hold a side lane alone (needs a tough duelist not losing the lane)';
  const compTxt = tu ? `draft style ${COMPS[tu.main].name.toLowerCase()}` : null;
  const BASIS = {
    focused: [lanesTxt, canGank ? targetTxt : null],
    early_jungle: [jgTxt, targetTxt, scale < -0.05 ? teamTxt : null],
    early_serpen: [`early teamfight ${efUs.toFixed(1)} vs ${efThem.toFixed(1)}`, `bottom side and jungler ${f(nearSerpen)}`],
    early_serpen_top: [earlyTxt(0)],
    object_buildup: [sideTxt, fightTxt, compTxt, scale < -0.05 ? teamTxt : null], object_finish: [fightTxt, compTxt],
    minion_wave: [timeTxt], game_finish: [timeTxt], morgard_use: [sideTxt, compTxt, scale < -0.05 ? teamTxt : null],
    tower_press: [`${dive} divers, ${poke} long-range damage dealers`, rm ? `range edge ${(-rm.team).toFixed(2)}` : null, compTxt],
    defense: [fightTxt, kit ? `${theirDivers} enemy divers vs ${ourCarries} of your carries` : null, compTxt],
  };
  for (const t of TACTICS) out[t.key].basis = BASIS[t.key].filter(Boolean);

  // Your results: each option's record against the win chance you had at draft time.
  const learned = tacticRecord(history);
  for (const t of TACTICS) {
    const o = out[t.key], L = learned[t.key] || {};
    o.rule = o.choice;
    const mine = L[o.choice];
    // switch only when the suggestion has clearly done worse than expected and another option clearly better
    // Never switch to splitting when nobody in this draft can hold a side lane: your record with an
    // option comes from other drafts, and splitting with fragile champions is how players get caught.
    const allowed = (k) => !(SPLIT_OPTS[t.key]?.[k] > duelists.length);
    let best = null;
    for (const [k, v] of Object.entries(L)) if (k !== o.choice && allowed(k) && v.g >= LEARN_MIN && (!best || v.adj > best.v.adj)) best = { k, v };
    if (mine && mine.g >= LEARN_MIN && best && mine.adj < 0 && clearlyBetter(best.v, mine)) {
      o.choice = best.k;
      o.reason = `Your results: ${t.opts[o.rule]} went ${recTxt(mine)}, ${t.opts[best.k]} went ${recTxt(best.v)}, so it is switched. The rule said: ${o.reason}`;
    }
    const r = L[o.choice];
    o.record = r ? { g: r.g, w: r.w, exp: r.exp, adj: r.adj } : null;
    o.learned = L;
  }
  return { tactics: out, traits: { splitRank, top, jg, mid, bot, edges: [0, 1, 2, 3, 4].map(edge), targets, gaps, teamGap, scale, fightUs, fightThem, poke, dive, theirDivers, ourCarries, kit, compUs: tu, compThem: tt, range: rm } };
}

// How many of your games an option needs, and how far apart (wins per game above or below the
// draft-time win chance, after shrinking) two options must be, before your results change a suggestion.
export const LEARN_MIN = 5;
export const LEARN_GAP = 0.15;
const LEARN_Z = 1.65; // and the gap must be this many standard errors (one-sided 95%), so a few games cannot flip it
// How many side-laners each split option needs.
const SPLIT_OPTS = { object_buildup: { split: 1 }, morgard_use: { split14: 1, split131: 2 } };
const SPLIT_TOUGH = 0.45; // kit toughness percentile a side-laner needs
const SQUISHY_TEAM = 0.4; // average toughness percentile below which the team does not split
// Is option a's record clearly better than b's? Wins minus expected, per game, with a standard error of
// about 0.5 per game on each side.
function clearlyBetter(a, b) {
  const d = (a.w - a.exp) / a.g - (b.w - b.exp) / b.g;
  return a.adj - b.adj > LEARN_GAP && d / Math.sqrt(0.25 / a.g + 0.25 / b.g) > LEARN_Z;
}
const LEARN_K = 6; // shrinks a record toward "as expected" by this many games
const recTxt = (v) => `${v.w}–${v.g - v.w} (expected ${v.exp.toFixed(1)} wins)`;

// Per tactic and option: games, wins, expected wins (sum of draft-time win chances) and the shrunk
// difference per game. Games recorded before the model existed count as 50%.
export function tacticRecord(history) {
  const out = {};
  for (const h of history) {
    if (!h.tactics || h.won == null) continue;
    const p = typeof h.predicted === 'number' ? h.predicted : 0.5;
    for (const t of TACTICS) {
      const k = h.tactics[t.key]; if (!k || !(k in t.opts)) continue;
      const v = ((out[t.key] = out[t.key] || {})[k] = out[t.key]?.[k] || { g: 0, w: 0, exp: 0 });
      v.g++; if (h.won) v.w++; v.exp += p;
    }
  }
  for (const opts of Object.values(out)) for (const v of Object.values(opts)) v.adj = (v.w - v.exp) / (v.g + LEARN_K);
  return out;
}

// slots here are item lines (0..5), as returned by recommendBuilds
export function buildLabel(slots) { return slots.map((v) => LINES[v]?.name || '?').join(' → '); }
export { ROLES };
