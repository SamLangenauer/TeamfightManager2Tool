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
  const tanky = (c) => !!c && kit ? pr(c).role[0] === 'frontline' || pr(c).pct.tank > 0.75 : isTank(ch(c));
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
  const canSplit = (r) => { const c = us.byRole[r]; return !!c && [0, 2, 3].includes(r) && duel(c) && tough(c) && lane(r) > -0.02; };
  const duelists = squishy ? [] : [0, 2, 3].filter(canSplit).map((r) => us.byRole[r]);
  const junglerCh = ch(us.byRole[1]);
  const topCh = ch(us.byRole[0]);
  const jgK = pr(us.byRole[1]);
  const ganker = kit && jgK ? jgK.mobility > 0 && (jgK.pct.burst > 0.6 || jgK.hardCC >= 2)
    : junglerCh && (junglerCh.cat === 'Assassin' || (junglerCh.cat === 'Melee' && hasCC(junglerCh)));
  const fightWhat = kit ? 'crowd control, toughness and area damage in the kits' : 'crowd control and frontline';
  const f = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(0)}`;
  const out = {};
  const pick = (key, choice, reason) => { out[key] = { choice, reason }; };

  if (top + mid > bot + mid + 0.04 && top > 0) pick('focused', 'top', `Your top laner out-plays theirs by more (${f(top)} win chance vs ${f(bot)} for bottom).`);
  else if (bot > top + 0.04 && bot > 0) pick('focused', 'bottom', `Your bottom lane out-plays theirs by more (${f(bot)} win chance vs ${f(top)} for top).`);
  else pick('focused', 'all', !known.length ? 'Set both lineups to compare the players lane by lane.' : Math.max(top, bot) > 0 ? 'No lane has a clearly better player, so press everywhere.' : 'None of your lanes has the better player, so do not pour resources into one.');

  if (ganker && Math.max(top, mid, bot) > 0) pick('early_jungle', 'ganking', `${junglerCh.name} has the ${kit ? (jgK.pct.burst > 0.6 ? 'gap closer and burst' : 'gap closer and crowd control') : 'damage or crowd control'} to gank, and you have a lane worth helping.`);
  else if (jg > 0.04 && scale <= 0) pick('early_jungle', 'counter_jungle', `Your jungler is the better player (${f(jg)} win chance), so take their camps.`);
  else pick('early_jungle', 'growth_and_cover', scale > 0 ? 'Your players are stronger, so farm and keep lanes safe: the gap shows on its own.' : 'No clear early edge in the jungle, so farm and cover lanes.');

  if (bot > 0.03 && scale <= 0.01) pick('early_serpen', 'must', `Your bottom side has the better players (${f(bot)}), so take the first Serpen.`);
  else if (bot < -0.03 && scale > 0) pick('early_serpen', 'giveup', 'Their bottom side has the better players but yours are stronger overall, so do not fight for it early.');
  else pick('early_serpen', 'flexible', 'Neither side has a clear edge near Serpen.');

  if (out.early_serpen.choice === 'must' && (tanky(us.byRole[0]) || top < 0)) pick('early_serpen_top', 'must', `${topCh?.name || 'Your top laner'} gives up little by leaving lane.`);
  else if (top > 0.03 && topCh && duel(us.byRole[0])) pick('early_serpen_top', 'giveup', `${topCh.name} should keep winning top lane instead.`);
  else pick('early_serpen_top', 'flexible', 'Let the top laner judge it.');

  if (duelists.length && fightUs <= fightThem) pick('object_buildup', 'split', `${duelists.map(name).join(' and ')} can pressure a side lane, and their teamfight is as strong as yours.`);
  else if (fightUs > fightThem + 1) pick('object_buildup', 'gather', `Your teamfight is stronger (${fightUs.toFixed(1)} vs ${fightThem.toFixed(1)} on ${fightWhat}).`);
  else pick('object_buildup', 'flexible', 'Teamfights look even.');

  if (fightThem >= fightUs + 1) pick('object_finish', 'battle_priority', `They have more engage (${fightThem.toFixed(1)} vs ${fightUs.toFixed(1)} on ${fightWhat}), so be ready to fight when they contest.`);
  else pick('object_finish', 'kill_priority', 'Your fight is at least even, so finish the objective and pick off whoever contests.');

  if (scale > 0.01) pick('minion_wave', 'wave_priority', `Your players are stronger (${f(scale)}), so they can farm waves alone without being punished.`);
  else if (scale < -0.01) pick('minion_wave', 'join_priority', `Their players are stronger (${f(-scale)}), so stay with the team instead of farming side waves alone.`);
  else pick('minion_wave', 'join_priority', 'Neither side has clearly better players, so group up and play for fights.');

  if (scale < -0.01) pick('game_finish', 'flexible', `Their players are stronger (${f(-scale)}), so forcing fights to end it plays into their hands. Take the ends they give you.`);
  else if (scale > 0.01) pick('game_finish', 'stable', `Your players are stronger (${f(scale)}), so there is no need to force it: the gap keeps showing in every fight.`);
  else pick('game_finish', 'flexible', 'Neither side has clearly better players.');

  if (duelists.length >= 2) pick('morgard_use', 'split131', `${duelists.slice(0, 2).map(name).join(' and ')} can hold side lanes alone.`);
  else if (duelists.length === 1) pick('morgard_use', 'split14', `${name(duelists[0])} can hold a side lane alone.`);
  else pick('morgard_use', 'gather', 'Nobody on your team is built to hold a side lane alone.');

  if (dive >= 3 && dive > poke) pick('tower_press', 'dive', `You have ${dive} ${kit ? 'divers and mobile frontliners' : 'tanks and assassins'} to dive with.`);
  else pick('tower_press', 'poking', poke >= 2 ? `You have ${poke} long-range damage dealers.` : 'Without enough divers, siege safely.');

  if (theirDivers >= 2 && ourCarries >= 2) pick('defense', 'gather', `They have ${theirDivers} divers and you have ${ourCarries} backline carries, so defend together and keep the carries covered.`);
  else if (fightUs >= fightThem && scale <= 0.01) pick('defense', 'battle', 'Your teamfight is at least as strong, so force fights when they split up.');
  else pick('defense', 'gather', scale > 0.01 ? 'Your players are stronger, so defend safely and let the game go long.' : 'Their teamfight is stronger, so defend together.');

  // composition: what the draft is built to do sets the big plays
  const cm = kit ? compModel(m) : null;
  const tu = cm ? teamComp(cm, list(us)) : null, tt = cm ? teamComp(cm, list(them)) : null;
  if (tu && tu.scores[tu.main] > 0.3) {
    const comp = COMPS[tu.main].name.toLowerCase(); const why = (t) => `Your draft is built for ${comp}: ${t}`;
    if (tu.main === 'dive') { pick('tower_press', 'dive', why('dive towers when your engage is up.')); pick('object_buildup', 'gather', why('group so the dive has follow-up.')); }
    if (tu.main === 'poke') { pick('tower_press', 'poking', why('chip towers from range and do not walk into them.')); pick('defense', 'gather', why('defend together and poke them off.')); pick('object_finish', 'kill_priority', why('take the objective while they are worn down.')); }
    if (tu.main === 'pick') { pick('object_buildup', 'flexible', why('look for a catch before each objective.')); pick('defense', 'battle', why('punish anyone who walks in alone.')); }
    if (tu.main === 'protect') { pick('object_buildup', 'gather', why('stay grouped around your carry.')); pick('morgard_use', 'gather', why('keep all five together so the carry stays protected.')); pick('tower_press', 'poking', why('let the carry hit towers from safety instead of diving.')); }
    if (tu.main === 'teamfight') { pick('object_buildup', 'gather', why('force five-on-five fights around objectives.')); pick('object_finish', 'battle_priority', why('fight first, then take the objective.')); pick('defense', 'battle', why('take the fight when they come.')); }
    if (tu.main === 'split' && duelists.length) { pick('object_buildup', 'split', why(`${name(duelists[0])} pulls them to a side lane.`)); pick('morgard_use', 'split14', why(`${name(duelists[0])} holds a side lane while four group.`)); }
  }
  const rm = cm ? rangeMatchups(cm, us.byRole, them.byRole) : null;
  // With weaker players, splitting up hands them the 1v1s and pick-offs where the skill gap shows most,
  // so stay together whatever the draft is built for.
  if (scale < -0.05) {
    const why = `Their players are stronger (${f(-scale)}), and alone each of yours is easy to catch, so stay together.`;
    if (out.object_buildup.choice === 'split') pick('object_buildup', 'gather', why);
    if (out.morgard_use.choice !== 'gather') pick('morgard_use', 'gather', why);
    if (out.defense.choice === 'battle') pick('defense', 'gather', why);
    if (out.early_jungle.choice === 'counter_jungle' && (jg < 0.1 || scale < -0.15)) pick('early_jungle', 'growth_and_cover', why);
    if (out.early_serpen.choice !== 'giveup' && bot < 0) pick('early_serpen', 'giveup', `Their players are stronger (${f(-scale)}) and your bottom side is not ahead, so do not walk into an early fight at Serpen.`);
    if (out.early_serpen.choice === 'giveup') pick('early_serpen_top', 'giveup', 'With Serpen conceded, keep the top laner farming.');
  }
  if (rm && rm.team > 0.2) { pick('tower_press', 'dive', 'They out-reach you and you would lose a long siege, so commit when you go in.'); }
  if (rm && rm.team < -0.2 && out.tower_press.choice !== 'poking') pick('tower_press', 'poking', 'You out-reach them and they have little engage, so siege from range.');

  // Who should split push when a split option is set (the game then asks for one or two split pushers):
  // side-lane duelling from the kit, the lane matchup in that role, a little escape, and the role's gold.
  const ROLE_ADJ = [0.15, -0.1, 0.05, 0.05, -0.35];
  const LANE = ['top', 'jungle', 'mid', 'bottom', 'support'];
  const splitRank = us.byRole.map((c, r) => {
    if (!c) return null;
    const t = cm?.T[c];
    const d = t ? t.duel : (duel(c) ? 0.8 : 0.3);
    const ln = lane(r);
    const score = d + ln * 1.5 + ROLE_ADJ[r] + (t ? t.evasive * 0.1 + (t.dive > 0.5 ? 0.05 : 0) : 0);
    const ok = !squishy && canSplit(r);
    const bits = [];
    if (t ? t.duel >= 0.6 : duel(c)) bits.push('can win fights alone'); else if (t && t.duel < 0.35) bits.push('weak alone');
    if (ln > 0.03) bits.push(`the better ${LANE[r]} player (${f(ln)})`); else if (ln < -0.03) bits.push(`the weaker ${LANE[r]} player (${f(ln)})`);
    if (t?.evasive) bits.push('can escape');
    if (r === 4) bits.push('support gets the least gold');
    if (!tough(c)) bits.push('too fragile to be left alone');
    return { r, c, ok, score: score + (ok ? 10 : 0), why: `${name(c)}: ${bits.join(', ') || 'nothing stands out alone'}.` };
  }).filter(Boolean).sort((a, b) => b.score - a.score);

  // What each setting was based on, shown under it on the Draft page. Inputs marked "tested" were
  // checked against pro results; the step from inputs to a setting is a rule, because the save does
  // not record which tactics anyone used, so no setting has been tested on results.
  const pts = (x) => (x == null ? '?' : `${x >= 0 ? '+' : ''}${x.toFixed(0)}`);
  const laneTxt = known.length ? `player gaps top ${pts(gaps[0])}, jungle ${pts(gaps[1])}, mid ${pts(gaps[2])}, bot ${pts(gaps[3])}, support ${pts(gaps[4])} (tested)` : 'no lineups set, so no player gaps';
  const teamTxt = teamGap == null ? 'no lineups set, so no team gap' : `team gap ${pts(teamGap)} points = ${f(scale)} win chance (tested)`;
  const fightTxt = `teamfight ${fightUs.toFixed(1)} vs ${fightThem.toFixed(1)} from ${fightWhat} (untested)`;
  const sideTxt = squishy ? 'team too squishy to split' : duelists.length ? `can hold a side lane: ${duelists.map(name).join(', ')}` : 'nobody who can hold a side lane alone';
  const compTxt = tu ? `draft style ${COMPS[tu.main].name.toLowerCase()} (untested)` : null;
  const BASIS = {
    focused: [laneTxt], early_jungle: [laneTxt, ganker ? 'jungler can gank' : 'jungler is not a ganker'],
    early_serpen: [laneTxt, teamTxt], early_serpen_top: [laneTxt],
    object_buildup: [sideTxt, fightTxt, teamTxt, compTxt], object_finish: [fightTxt, compTxt],
    minion_wave: [teamTxt], game_finish: [teamTxt], morgard_use: [sideTxt, teamTxt, compTxt],
    tower_press: [`${dive} divers, ${poke} long-range damage dealers`, rm ? `range edge ${rm.team.toFixed(2)}` : null, compTxt],
    defense: [teamTxt, fightTxt, kit ? `${theirDivers} enemy divers vs ${ourCarries} of your carries` : null],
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
  return { tactics: out, traits: { splitRank, top, jg, mid, bot, gaps, teamGap, scale, fightUs, fightThem, poke, dive, theirDivers, ourCarries, kit, compUs: tu, compThem: tt, range: rm } };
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
