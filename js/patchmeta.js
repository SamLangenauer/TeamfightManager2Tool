// Patch and league aware champion strength.
//
// The game runs its own balance patches. Right after a patch there are only a few pro
// games on it, so treating every game in the save the same mostly shows the old meta.
// Instead each champion's strength on a patch is its record on that patch, pulled toward
// what older patches said (fading by half for each patch back). Champions changed in the
// patch notes start from a prior moved by the size of the buff or nerf, and the prior is
// trusted half as much. Games from your own league, and then your region, count extra.
//
// The numbers were fitted on the pro games in a save with 7 patches, predicting each game
// from games played before it (2,000 games from 2026.2.1 on): accuracy 59% with every
// patch pooled, 62% with this; on the first 103 games of 2027.0.0, 57% against 68%.
// Same-league x3 and same-region x1.5 lowered log loss again (0.6534 to 0.6484).
//
// Two signals make a new patch count right away (fitted 2026-11-28 on a save with 8 patches):
// - The numbers in the patch notes. A champion's prior moves by how much its damage,
//   toughness and utility changed (log of new/old value): in the save's past patches this
//   matched the win rate change better than the game's buff/nerf tags (correlation 0.82
//   against 0.67, and the tags add nothing on top). Inquisitor's 120 -> 168 attack is +6 points.
// - What teams do on the patch. The game's teams re-rate champions when a patch lands, so
//   a champion they suddenly pick or ban more than on the last patch is stronger than its
//   few results show. Presence is counted over the latest games of the patch, newest first.
// Predicting each of the first 100 games of a patch from the games before it: log loss
// 0.6697 with tags only, 0.6653 with the patch numbers, 0.6616 with both signals.

export const PATCH_DECAY = 0.5;   // an older patch counts half as much as the one after it
export const PRIOR_K = 250;       // how many current-patch picks it takes to outweigh older patches
export const TAG_SHIFT = 0.04;    // win rate change per level of a patch note buff or nerf
export const LEAGUE_W = 3;        // a game in the league in focus counts this many times
export const REGION_W = 1.5;      // a game in the same region (other division) counts this much
export const STAT_W = { off: 0.13, def: 0.11, util: 0.1 }; // win rate change per log unit of change
export const PRES_W = 0.1;         // win rate change per point of presence gained since the last patch
export const PRES_HALF = 40;       // presence half-life, in games on the current patch
export const RATE_K = 20;          // current-patch games it takes for patch rates to count half
const OLD_GAMES = 400;            // older patches together count as this many games for presence, bans and pairs

// A champion's patch note reasons as a direction: + buff, - nerf. "nerf_meta_2" is -2.
export function noteDirection(reasons) {
  if (!reasons) return null;
  let d = 0;
  for (const r of reasons) {
    const m = r.match(/^(nerf|buff)_meta_(\d)/);
    if (m) d += (m[1] === 'buff' ? 1 : -1) * +m[2];
    else if (/^unpicked/.test(r)) d += 1; // buffed because nobody picked it
  }
  return d;
}

// What kind of change a patch note line is: damage, toughness, cooldown or utility.
// Cooldowns and tick timings are left out: their effect on strength did not show in the data.
export function changeKind(e) {
  const f = e.field || '', k = e.key || '';
  if (k === 'stat.attack_speed' || /attack_ratio|ap_ratio|magic_ratio|stat:attack|stat:magic_power|growth:attack|growth:magic_power|damage/.test(f)) return 'off';
  if (/stat:hp|growth:hp|defence|magic_resistance|shield|^heal$/.test(f)) return 'def';
  if (f === 'cooltime' || /tick$|^tick/.test(f)) return null;
  return 'util';
}
const num = (v) => parseFloat(String(v).replace('%', ''));
// Sum of log(new/old) per kind for a champion's patch note lines.
export function patchPower(list) {
  const o = { off: 0, def: 0, util: 0, n: 0 };
  for (const e of list || []) {
    const a = num(e.from), b = num(e.to), kd = changeKind(e);
    if (!(a > 0 && b > 0) || !kd) continue;
    o[kd] += Math.log(b / a); o.n++;
  }
  return o;
}
// Expected win rate change from the patch numbers, or null when there are none.
export function statShift(list) {
  const p = patchPower(list); if (!p.n) return null;
  return STAT_W.off * p.off + STAT_W.def * p.def + STAT_W.util * p.util;
}

// Short words for the reasons the game gives in patch notes.
const REASON = {
  nerf_meta: 'nerfed for the meta', buff_meta: 'buffed for the meta', too_much_damage: 'too much damage', too_tanky: 'too tanky',
  too_much_healing: 'too much healing', too_fragile: 'too fragile', late_game_scaling: 'late game scaling', early_game_dominant: 'early game too strong',
  weak_early_game: 'weak early game', low_damage: 'low damage', unpicked: 'rarely picked', unpicked_long: 'not picked for a long time',
};
export function reasonText(r) {
  const m = r.match(/^(.*?)(?:_(\d))?$/);
  const base = REASON[m[1]] || m[1].replace(/_/g, ' ');
  return m[2] ? `${base} (${m[2]})` : base;
}
const RULE = {
  kill_gold: 'Gold per kill', assist_gold: 'Gold per assist', gold_per_second: 'Passive gold per second', kill_exp: 'Experience per kill',
  tower_hp: 'Tower HP', tower_defence: 'Tower defence',
};
export const ruleName = (k) => RULE[k] || k.replace(/_/g, ' ');

// What the game rules are on each patch (the rule changes carried forward).
export function rulesByPatch(m) {
  const out = {}, cur = {};
  const notes = Object.fromEntries((m.patchNotes || []).map((p) => [p.version, p]));
  for (const p of m.patches) {
    const changes = notes[p]?.rules || [];
    for (const r of changes) { if (!(r.rule in cur)) cur[r.rule] = { base: +r.from }; cur[r.rule].now = +r.to; }
    out[p] = { changes, rules: JSON.parse(JSON.stringify(cur)) };
  }
  return out;
}

export class PatchMeta {
  // patch: the patch to rate champions for (default the latest). league: league id in focus, or null.
  constructor(m, { patch = null, league = null } = {}) {
    this.m = m;
    this.patch = patch || m.patches[m.patches.length - 1];
    this.pi = m.patches.indexOf(this.patch);
    this.league = league;
    this.region = league != null ? m.league(league)?.region ?? null : null;
    this.note = (m.patchNotes || []).find((p) => p.version === this.patch) || null;
    // games on this patch and the ones before it
    const age = new Map(m.patches.map((p, i) => [p, this.pi - i]));
    this.age = (g) => age.get(g.patch);
    this.games = m.games.filter((g) => this.age(g) >= 0);
    this.current = this.games.filter((g) => this.age(g) === 0);
    // older patches as one block worth OLD_GAMES games, recent ones counting most
    let old = 0; for (const g of this.games) { const a = this.age(g); if (a > 0) old += PATCH_DECAY ** (a - 1) * this.lw(g); }
    this.oldScale = old > 0 ? Math.min(1, OLD_GAMES / old) : 0;
    this.weight = (g) => { const a = this.age(g); if (a == null || a < 0) return 0; return (a === 0 ? 1 : PATCH_DECAY ** (a - 1) * this.oldScale) * this.lw(g); };
    this.#strength();
  }

  // league weight of a game
  lw(g) {
    if (this.league == null) return 1;
    if (g.league === this.league) return LEAGUE_W;
    if (this.region != null && g.league != null && this.m.league(g.league)?.region === this.region) return REGION_W;
    return 1;
  }

  #strength() {
    const cur = {}, old = {}, raw = {};
    for (const g of this.current) for (const side of [0, 1]) for (const c of g.picks[side]) { const v = (raw[c] ||= [0, 0]); v[1]++; if (g.winner === side) v[0]++; }
    this.raw = raw;
    for (const g of this.games) {
      const a = this.age(g), w = this.lw(g) * (a === 0 ? 1 : PATCH_DECAY ** (a - 1));
      const t = a === 0 ? cur : old;
      for (const side of [0, 1]) for (const c of g.picks[side]) { const v = (t[c] ||= [0, 0]); v[1] += w; if (g.winner === side) v[0] += w; }
    }
    this.cur = cur; this.old = old;
    // presence on this patch, newest games counting most, and on the patch before
    const f = 0.5 ** (1 / PRES_HALF);
    const rp = {}, rb = {}; let rn = 0;
    for (const g of this.current) {
      rn = rn * f + 1; for (const c in rp) rp[c] *= f;
      for (const c of new Set([...g.picks[0], ...g.picks[1], ...g.bans[0], ...g.bans[1]])) rp[c] = (rp[c] || 0) + 1;
      for (const c in rb) rb[c] *= f;
      for (const c of [...g.bans[0], ...g.bans[1]]) rb[c] = (rb[c] || 0) + 1;
    }
    this.recentPres = {}; this.recentBan = {};
    for (const c of this.m.champIds) { this.recentPres[c] = rn ? Math.min(1, (rp[c] || 0) / rn) : null; this.recentBan[c] = rn ? (rb[c] || 0) / rn : null; }
    this.curN = this.current.length;
    const prev = this.m.games.filter((g) => this.age(g) === 1);
    this.prevPres = {};
    for (const g of prev) for (const c of new Set([...g.picks[0], ...g.picks[1], ...g.bans[0], ...g.bans[1]])) this.prevPres[c] = (this.prevPres[c] || 0) + 1;
    for (const c of this.m.champIds) this.prevPres[c] = prev.length ? (this.prevPres[c] || 0) / prev.length : null;
    this.str = {};
    for (const c of this.m.champIds) this.str[c] = this.rate(c);
  }

  // Strength of champion c: { win, prior, w, g, dir }. ex = { win: 1/0 } removes one current-patch pick (for training).
  rate(c, exW = 0, exG = 0) {
    const o = this.old[c] || [0, 0], t = this.cur[c] || [0, 0];
    const base = (o[0] + 40) / (o[1] + 80);
    let prior = base, k = PRIOR_K;
    const dir = noteDirection(this.note?.reasons?.[c]);
    // the patch numbers when there are any, else the buff/nerf tag
    const stat = statShift(this.note?.champions?.[c]);
    if (stat != null) { prior += stat; k *= 0.5; } else if (dir != null) { prior += TAG_SHIFT * dir; k *= 0.5; }
    // what teams are doing with it on this patch, against the patch before
    let pres = 0;
    if (this.curN >= 10 && this.recentPres[c] != null && this.prevPres[c] != null) pres = PRES_W * (this.recentPres[c] - this.prevPres[c]);
    prior = Math.min(0.75, Math.max(0.25, prior + pres));
    const w = t[0] - exW, g = t[1] - exG;
    return { win: (w + k * prior) / (g + k), prior, base, stat, pres, w, g, dir };
  }
  win(c) { return this.str[c]?.win ?? 0.5; }

  // Champion table for the draft: weighted counts (recent patches and your league first),
  // with the win rate replaced by the patch-aware strength.
  champStats() {
    const s = this.m.champStats(this.games, this.weight);
    for (const c of this.m.champIds) {
      const x = s[c], r = this.str[c]; if (!x || !r) continue;
      x.adjWin = r.win; x.prior = r.prior; x.patchDir = r.dir; x.curGames = this.raw[c]?.[1] || 0; x.curWins = this.raw[c]?.[0] || 0;
      x.statShift = r.stat; x.presShift = r.pres; x.basePrior = r.base;
      // pick, ban and presence rates: the latest games of this patch, filled in by older patches while it is new
      if (this.recentPres[c] != null) {
        const a = this.curN / (this.curN + RATE_K);
        x.recentPresence = this.recentPres[c]; x.prevPresence = this.prevPres[c];
        x.presence = a * this.recentPres[c] + (1 - a) * x.presence;
        x.banRate = a * this.recentBan[c] + (1 - a) * x.banRate;
        x.pickRate = Math.max(0, x.presence - x.banRate);
      }
    }
    return s;
  }
  pairStats() { return this.m.pairStats(this.games, this.weight); }

  // What changed on this patch, for display.
  changes() {
    const n = this.note; if (!n) return null;
    const champs = Object.keys({ ...n.champions, ...n.reasons }).map((c) => ({
      c, dir: noteDirection(n.reasons[c]), reasons: (n.reasons[c] || []).map(reasonText), list: n.champions[c] || [],
    })).sort((a, b) => (a.dir ?? 0) - (b.dir ?? 0));
    return { version: n.version, added: n.added, champs, rules: n.rules };
  }
}
