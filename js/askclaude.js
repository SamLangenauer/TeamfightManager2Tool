// "Ask Claude" on the Draft page. Only shows when the app runs as a Claude artifact, where the
// page can ask Claude on the viewer's own account (the `sample` capability). On GitHub Pages
// there is no window.claude, so the tab stays hidden and nothing here runs.
//
// Each question goes to Claude with the live draft: both teams, players and their champion
// pools, the app's suggestions with their score parts, the model's win chance, comps and range.
// Claude can also call a few page functions to look up more numbers from the save.
import { ROLES, pct, STAT_LABELS, HIDDEN_LABELS, fmtMoney } from './model.js';
import { esc } from './ui.js';
import { local } from './store.js';
import { results } from './learn.js';
import { compModel, teamComp, missingPieces, rangeMatchups, COMPS } from './comps.js';
import { partnersOf, comboStats, pairKey } from './combos.js';
import { kitReasons } from './compview.js';
import { champsOnPatch, statRanks, atLevel, ehp, driftText, lineText, patchedProfiles, patchedKit, noteLine } from './champdata.js';
import { fillText, actionFor, actionFacts, SLOT_LABEL } from './kits.js';
import { reasonText } from './patchmeta.js';
import { planStats, LINES, recommendTactics, TACTICS, mechOf } from './gameplan.js';
import { winFactors, impactOf, managerAdvice } from './manager.js';
import { FEATURES } from './learn.js';
import { PERMS } from './draft.js';
import { mathBuilds, proLines } from './items.js';
import { REF_LEVEL } from './profile.js';

let sample = null; // the capability, once the viewer's Claude app hands it over
let app = null;
const chat = { turns: local.get('askchat', []), busy: false, live: '', status: '', error: '', ctl: null, input: '', tier: local.get('asktier', 'default') };
const keep = () => local.set('askchat', chat.turns.slice(-30));

if (typeof window !== 'undefined' && window.claude?.use) {
  window.claude.use('sample').then((s) => { sample = s; if (s) window.tfm2?.render?.(); }).catch(() => {});
}
export const askAvailable = () => !!sample;

// ---------- context ----------
const r1 = (x) => Math.round(x * 10) / 10;

function nameToId(m, s) {
  if (!s) return null;
  const q = String(s).trim().toLowerCase();
  return m.champIds.find((c) => m.champName(c).toLowerCase() === q || c.toLowerCase() === q)
    || m.champIds.find((c) => m.champName(c).toLowerCase().startsWith(q))
    || m.champIds.find((c) => m.champName(c).toLowerCase().includes(q)) || null;
}

function playerLine(m, x, aid, role) {
  const a = m.athletes[aid];
  if (!a) return `  ${ROLES[role]}: (nobody set)`;
  const pool = m.champPool(a, 6).map((p) => `${m.champName(p.c)} prof ${p.prof}${p.g ? `, ${p.w}-${p.g - p.w} in pro games` : ''}`).join('; ');
  return `  ${ROLES[role]}: ${a.name} (overall ${a.rating}, ${ROLES[role]} rating ${a.pos?.[role] ?? '?'}, best role ${ROLES[a.mainRole]}, age ${a.age ?? '?'}, impact ${r1(impactOf(m, a))}, mechanics ${mechOf(a) == null ? '?' : r1(mechOf(a))}). Attributes: ${attrText(a)}. Best champions: ${pool}`;
}
// All twelve player attributes (0-100), and the hidden ones the save holds.
const attrText = (a) => (a.stat || []).map((v, i) => `${STAT_LABELS[i]} ${v}`).join(', ');
const hiddenText = (a) => (a.hidden || []).map((v, i) => `${HIDDEN_LABELS[i] || 'hidden ' + i} ${v}`).join(', ');
// A player by name: lineup players first, then the two teams' rosters, then anyone.
function findPlayer(m, name, prefer = []) {
  const q = String(name || '').trim().toLowerCase(); if (!q) return null;
  const all = m.athletes.filter((a) => a && !a.bad && a.name);
  const pick = (f) => prefer.map((id) => m.athletes[id]).find((a) => a && f(a)) || all.find((a) => f(a) && prefer.includes(a.id)) || all.find(f);
  return pick((a) => a.name.toLowerCase() === q) || pick((a) => a.name.toLowerCase().startsWith(q)) || pick((a) => a.name.toLowerCase().includes(q)) || null;
}
const sigmoid = (z) => 1 / (1 + Math.exp(-z));
// Every way to put our picks in roles (their side as the app has it), ranked by the model's
// win chance. The draft page's shown roles are a guess from play rates and comfort, not the
// model's best, so role questions must be judged against this list.
function roleLayouts(x, { us, them, lineupUs, lineupThem, theirRoles } = {}) {
  const { engine, st, D, L, assigned } = x;
  us = us || st.us.picks; them = them || st.them.picks;
  lineupUs = lineupUs || engine.lineup.us; lineupThem = lineupThem || engine.lineup.them;
  if (!theirRoles) { theirRoles = { ...(D.roles?.them || {}) }; st.them.picks.forEach((c, i) => { const r = assigned?.them?.roles?.[i]; if (r != null && theirRoles[c] == null) theirRoles[c] = r; }); }
  const out = [];
  for (const perm of PERMS[Math.min(5, us.length)]) {
    const ours = {}; us.forEach((c, i) => { ours[c] = perm[i]; });
    const win = L.predict({ us, them, lineupUs, lineupThem, sideA: D.side === 'A', roles: { us: ours, them: theirRoles } });
    out.push({ roles: ours, win });
  }
  return out.sort((a, b) => b.win - a.win);
}
const layoutText = (m, lineup, roles) => Object.entries(roles).sort((a, b) => a[1] - b[1]).map(([c, r]) => `${ROLES[r]} ${m.champName(c)} (${m.athletes[lineup[r]]?.name || 'nobody'})`).join(', ');
const shownRoles = (x) => { const o = {}; x.st.us.picks.forEach((c, i) => { const r = x.assigned?.us?.roles?.[i]; if (r != null) o[c] = r; }); return o; };

// The win model's inputs for a draft and how much each moves the win chance (log-odds parts).
function modelParts(L, d) {
  const x = L.features({ picks: [d.us, d.them], lineup: [d.lineupUs, d.lineupThem], sideA: d.sideA, fixed: d.roles ? [d.roles.us, d.roles.them] : null });
  const t = L.temp ?? 1;
  const parts = FEATURES.map((f, j) => ({ part: f.label, ourEdge: Math.round(x[j] * 1000) / 1000, logOdds: Math.round(L.w[j] * x[j] / L.sd[j] * t * 1000) / 1000 }));
  const total = parts.reduce((a, p) => a + p.logOdds, 0);
  return { winChance: r1(sigmoid(total) * 100), parts };
}

const patchOf = (x) => x.engine.pm?.patch || (x.D.patch && x.D.patch !== 'latest' && x.D.patch !== 'all' ? x.D.patch : x.m.patches[x.m.patches.length - 1]);

// Every champion's stats on the patch, with where it ranks, so Claude can judge squishiness,
// damage and reach from the real numbers.
function statTable(m, patch) {
  const cp = champsOnPatch(m, patch), rk = statRanks(m, patch);
  const ids = m.champIds.filter((c) => cp[c]);
  const any = rk[ids[0]];
  const out = [`CHAMPION STATS on patch ${patch} (the game files' base stats with every patch note up to this patch applied). Format: base value +growth per level. AS = attacks per second, MS = move speed, range in map units (under about 35 is melee). Lv${REF_LEVEL} = level ${REF_LEVEL}; EHP = HP x (1 + armor/100) against physical, HP x (1 + MR/100) against magic; #n = rank of ${ids.length}, 1 = highest. Medians: Lv${REF_LEVEL} HP ${any?.hp6.median}, EHP phys ${any?.ehpPhys6.median}, EHP magic ${any?.ehpMagic6.median}, range ${any?.range.median}. "Since game files" lists stats that patches changed.`];
  for (const c of ids.sort((a, b) => m.champName(a).localeCompare(m.champName(b)))) {
    const x = cp[c], n = x.now, g = x.growth, r = rk[c];
    const s = atLevel(x), e = ehp(s);
    const drift = driftText(x);
    out.push(`  ${m.champName(c)} (${m.champs[c].cat}, range ${n.range} #${r.range.rank}): HP ${n.hp} +${g.hp}, Armor ${n.defence} +${g.defence}, MR ${n.magic_resistance} +${g.magic_resistance}, AD ${n.attack} +${g.attack}, AP ${n.magic_power} +${g.magic_power}, AS ${n.attack_speed}, MS ${n.move_speed}. Lv${REF_LEVEL}: HP ${s.hp} #${r.hp6.rank}, EHP phys ${e.phys} #${r.ehpPhys6.rank}, magic ${e.magic} #${r.ehpMagic6.rank}, AD ${s.attack} #${r.ad6.rank}.${drift ? ` Since game files: ${drift}.` : ''}`);
  }
  return out;
}

// The six item lines with their full-tier stats.
function itemLines(m) {
  if (!m.items) return null;
  return 'ITEM LINES (a build is 4 slots, each one line; stats of the last tier): ' + m.items.map((l, i) => {
    const t = l.tiers[l.tiers.length - 1] || {};
    return `${LINES[i]?.name || l.cat} (${LINES[i]?.items.at(-1) || ''}): ${Object.entries(t).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`).join(', ')}`;
  }).join('; ') + '.';
}

// The live draft as plain text for Claude.
export function draftContext(x) {
  const { m, D, engine, st, steps, cur, step, ourTurn, recs, assigned, out, L, sides, partLabel, label } = x;
  const lines = [];
  const usName = m.teamName(D.us), themName = m.teamName(D.opp);
  const patch = D.patch === 'latest' ? `latest patch (${m.patches[m.patches.length - 1]})` : D.patch === 'all' ? 'all patches' : `patch ${D.patch}`;
  const pm = engine.pm;
  lines.push(pm ? `SAVE: in-game date ${m.db.date}. Draft stats use patch ${pm.patch}: ${pm.current.length} pro games on it, older patches counting half as much per patch back${pm.league != null ? `, games in ${m.league(pm.league)?.label} counted 3x` : ''}. Champion strength (adj) = this patch's record pulled toward older patches, shifted for patch-note buffs and nerfs.` : `SAVE: in-game date ${m.db.date}. Draft stats use ${patch}: ${engine.games.length} pro games.`);
  const ch = pm?.changes();
  if (ch) {
    if (ch.rules.length) lines.push(`PATCH ${ch.version} RULES: ${ch.rules.map((r) => `${r.rule} ${r.from}->${r.to}`).join(', ')}.`);
    lines.push(`PATCH ${ch.version} CHAMPION CHANGES (old -> new):`);
    for (const x of ch.champs) lines.push(`  ${m.champName(x.c)} ${x.dir > 0 ? 'buffed' : x.dir < 0 ? 'nerfed' : 'changed'}${x.reasons.length ? ` (${x.reasons.join(', ')})` : ''}: ${x.list.map((e) => lineText(noteLine(e))).join(', ') || 'no number changes listed'}.`);
  }
  lines.push('', ...statTable(m, patchOf(x)));
  const it = itemLines(m); if (it) lines.push('', it);
  lines.push(`MATCH: ${usName} (us, side ${D.side}${D.side === 'A' ? ', first pick' : ''}) vs ${themName}. ${D.bansPer} bans each, pick order ${D.order === 'snake' ? 'A B B A A B B A A B' : 'alternating'}.${D.fearless !== 'off' ? ` Fearless ${D.fearless}, game ${D.series.games.length + 1} of best of ${D.series.bestOf}; locked for us: ${[...engine.locked.us].map((c) => m.champName(c)).join(', ') || 'none'}; locked for them: ${[...engine.locked.them].map((c) => m.champName(c)).join(', ') || 'none'}.` : ''}`);
  const tl = steps.map((s, i) => {
    const who = s.side === D.side ? 'Us' : 'Them'; const c = D.entries[i];
    return `${i + 1}. ${who} ${s.kind}: ${c ? m.champName(c) : i === cur ? '<- NOW' : '-'}`;
  });
  lines.push('DRAFT ORDER: ' + tl.join(' | '));
  lines.push(`NOW: ${step ? label : 'draft complete'}.`);
  if (st.us.picks.length >= 2 && L?.w) {
    const lay = roleLayouts(x); const shown = shownRoles(x);
    const sk = JSON.stringify(Object.entries(shown).sort());
    const si = lay.findIndex((l) => JSON.stringify(Object.entries(l.roles).sort()) === sk);
    lines.push(`OUR ROLE LAYOUT (who plays which of our picks; win chance with that layout fixed, their roles as shown):`);
    lines.push(`  Model's best: ${layoutText(m, engine.lineup.us, lay[0].roles)} -> ${pct(lay[0].win, 1)}.`);
    lay.slice(1, 3).forEach((l, i) => lines.push(`  ${i + 2}. ${layoutText(m, engine.lineup.us, l.roles)} -> ${pct(l.win, 1)}.`));
    lines.push(`  Shown in the app${Object.keys(D.roles?.us || {}).length ? ' (some roles set by Sam)' : ' (guessed from play rates)'}: ${layoutText(m, engine.lineup.us, shown)} -> ${si >= 0 ? pct(lay[si].win, 1) + `, rank ${si + 1} of ${lay.length}` : '?'}.${si > 0 ? ` The model's best layout is ${((lay[0].win - lay[si].win) * 100).toFixed(1)} points better.` : si === 0 ? ' This is the best layout.' : ''}`);
  }
  lines.push(`WIN CHANCE for ${usName} (app model, logistic, trained on ${L.pro.length} pro games${L.mine.length ? ` + ${L.mine.length} of Sam's recorded games` : ''}): ${pct(out)}. This is the number the app shows: roles Sam has not set are placed by the model's fit score, so it can differ from the OUR ROLE LAYOUT numbers, which fix every role.`);

  const cm = sides ? compModel(m) : null;
  for (const who of ['us', 'them']) {
    const tname = who === 'us' ? usName : themName;
    lines.push('', `${who === 'us' ? 'OUR TEAM' : 'THEIR TEAM'}: ${tname}`);
    lines.push(`  Bans: ${st[who].bans.map((c) => m.champName(c)).join(', ') || 'none yet'}`);
    const picks = st[who].picks.map((c, i) => {
      const r = assigned[who].roles[i]; const aid = r != null ? engine.lineup[who][r] : null;
      const set = D.roles[who][c] != null;
      return `${m.champName(c)} (${r != null ? ROLES[r] : '?'}${set ? '' : ', role guessed'}${aid != null ? `, ${m.athletes[aid]?.name}` : ''})`;
    });
    lines.push(`  Picks: ${picks.join(', ') || 'none yet'}`);
    lines.push('  Lineup:');
    for (let r = 0; r < 5; r++) lines.push(playerLine(m, x, engine.lineup[who][r], r));
    if (cm) {
      const tc = teamComp(cm, st[who].picks), other = teamComp(cm, st[who === 'us' ? 'them' : 'us'].picks);
      if (tc) {
        const miss = missingPieces(tc, other).map((p) => p.text);
        lines.push(`  Comp: ${COMPS[tc.main].name}, backup ${COMPS[tc.second].name} (style scores vs an average pro draft: ${Object.entries(tc.scores).map(([k, v]) => `${COMPS[k].name} ${v > 0 ? '+' : ''}${v.toFixed(1)}`).join(', ')}).${miss.length ? ' Missing: ' + miss.join('; ') + '.' : ''}`);
      }
    }
    const t = engine.tend[who]; const tg = engine.teamGames[who] || 0;
    const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([c, n]) => `${m.champName(c)} ${n}`).join(', ');
    if (tg) lines.push(`  Habits over ${tg} games in the save: most picked ${top(t.picks)}; most banned ${top(t.bans)}; most banned against them ${top(t.bannedVs)}.`);
  }
  if (cm && sides) {
    const rm = rangeMatchups(cm, sides.us.byRole, sides.them.byRole);
    const ln = rm.lanes.filter((l) => l.penalty > 0.15 || l.edge > 0.15).map((l) => l.penalty > 0.15
      ? `${ROLES[l.role]}: their ${m.champName(l.b)} out-ranges our ${m.champName(l.a)} by ${l.gap} with little way in`
      : `${ROLES[l.role]}: our ${m.champName(l.a)} out-ranges their ${m.champName(l.b)} by ${-l.gap}`);
    if (rm.team > 0.15) ln.push('They out-reach us as a team and we have little engage');
    if (rm.team < -0.15) ln.push('We out-reach them as a team and they have little engage');
    if (ln.length) lines.push('', 'RANGE: ' + ln.join('; ') + '.');
  }

  lines.push('', ...playerSections(x));

  if (step) {
    const who = ourTurn ? 'us' : 'them';
    lines.push('', `APP SUGGESTIONS for this step (${ourTurn ? 'our' : 'their likely'} ${step.kind}; score is a sum of parts, higher is better${step.kind === 'pick' ? '; "win" is our win chance if it is picked' : ''}):`);
    recs.forEach((rc, k) => {
      const parts = Object.entries(rc.parts).filter(([, v]) => Math.abs(v) >= 0.5).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
        .map(([k2, v]) => `${partLabel[k2] || k2} ${v >= 0 ? '+' : ''}${v.toFixed(1)}`).join(', ');
      const pl = rc.player != null ? m.athletes[step.kind === 'ban' ? engine.lineup[ourTurn ? 'them' : 'us'][rc.role] : engine.lineup[who][rc.role]] : null;
      const after = step.kind === 'pick' ? x.predictFor(ourTurn ? [...st.us.picks, rc.c] : st.us.picks, ourTurn ? st.them.picks : [...st.them.picks, rc.c]) : null;
      const kr = sides ? kitReasons(m, rc.c, step.kind, ourTurn ? sides.us : sides.them, ourTurn ? sides.them : sides.us, rc.role).map((q) => q.text) : [];
      const roleTxt = rc.role == null ? '' : step.kind === 'ban' ? ` (would be ${ourTurn ? 'their' : 'our'} ${ROLES[rc.role]}${pl ? ' ' + pl.name + "'s" : ''} pick)` : ` (${ROLES[rc.role]}${pl ? ' for ' + pl.name : ''})`;
      lines.push(`  ${k + 1}. ${m.champName(rc.c)}${roleTxt}: score ${rc.total.toFixed(1)}${after != null ? `, win ${pct(after)}` : ''}. Parts: ${parts}.${kr.length ? ' Kit notes: ' + kr.join('; ') + '.' : ''}`);
    });
  }

  const s = engine.stats;
  const taken = new Set(D.entries.filter(Boolean));
  const meta = m.champIds.filter((c) => s[c] && s[c].picks + s[c].bans > 0).sort((a, b) => s[b].presence - s[a].presence).slice(0, 20)
    .map((c) => `${m.champName(c)}${taken.has(c) ? '*' : ''} ${Math.round(s[c].picks)} weighted picks (${s[c].curGames ?? "?"} games on this patch, ${s[c].curWins ?? "?"} wins), ${pct(s[c].winRate)} raw / ${pct(s[c].adjWin)} adj, presence ${pct(s[c].presence)}, ban ${pct(s[c].banRate)}, ${ROLES[s[c].mainRole]}`);
  lines.push('', `META (top 20 by pick+ban presence in those ${engine.games.length} games; adj = win rate pulled toward 50% for sample size; * = already taken this draft): ${meta.join('; ')}.`);

  const hist = results.all().filter((h) => h.us === D.us && h.opp === D.opp && h.won != null);
  if (hist.length) lines.push(`SAM'S RECORD vs ${themName} with this tool: ${hist.filter((h) => h.won).length}-${hist.filter((h) => !h.won).length}.`);
  const mine = results.all().filter((h) => h.us === D.us && h.won != null);
  if (mine.length) lines.push(`SAM'S RECORDED GAMES (${mine.filter((h) => h.won).length}-${mine.filter((h) => !h.won).length} overall), latest: ${mine.slice(-6).map((h) => `${h.won ? 'W' : 'L'} vs ${m.teamName(h.opp)} with ${(h.picks?.us || []).map((c) => m.champName(c)).join(', ')} against ${(h.picks?.them || []).map((c) => m.champName(c)).join(', ')}`).join('; ')}.`);
  return lines.join('\n');
}

// What the app knows about the players, lanes, tactics and the win model, as text.
function playerSections(x) {
  const { m, engine, st, D, L, assigned } = x;
  const out = [];
  const f = winFactors(m);
  if (f) {
    const w = f.weights.map((v, i) => [STAT_LABELS[i], v]).filter(([, v]) => v > 0.005).sort((a, b) => b[1] - a[1]);
    out.push(`WHICH PLAYER ATTRIBUTES WIN in this save (logistic fit on ${f.n} pro games, team average attribute gap vs result; share of the weight, attributes not listed showed no effect): ${w.map(([k, v]) => `${k} ${Math.round(v * 100)}%`).join(', ')}. "Impact" is a player's attributes weighted this way (0-100 scale). CHAMPION PROFICIENCY: ${f.profEffect ? `within the same player on the same patch, proficiency known before a game changed win chance by ${(f.profEffect.perDoubling * 100).toFixed(1)} points per doubling (t ${f.profEffect.t.toFixed(1)}, ${f.profEffect.n} picks; ${f.profEffect.sig ? 'a real effect' : 'no measurable effect'})` : 'not measured'}. A player's current proficiency only looks like it wins because it grows with every game played on the champion. The app's suggestions and win chance ignore proficiency. "Mechanics" = the average of the first 8 attributes (Last hit to Concentration).`);
  }
  // lanes: the players' mechanics gap, as the tactics page turns it into win chance
  const S = planStats(m);
  const lanes = ROLES.map((rn, r) => {
    const a = m.athletes[engine.lineup.us[r]], b = m.athletes[engine.lineup.them[r]];
    const ma = mechOf(a), mb = mechOf(b); if (ma == null || mb == null) return null;
    const gap = ma - mb, eff = Math.max(-0.45, Math.min(0.45, S.lanes.lane[r] * gap));
    const d = (a.stat || []).map((v, i) => [STAT_LABELS[i], v - (b.stat?.[i] ?? v)]).filter(([, v]) => Math.abs(v) >= 15).sort((p, q) => Math.abs(q[1]) - Math.abs(p[1])).slice(0, 4);
    return `${rn}: ${a.name} ${r1(ma)} vs ${b.name} ${r1(mb)} mechanics (${eff >= 0 ? '+' : ''}${Math.round(eff * 100)} points of lane win chance)${d.length ? `; biggest gaps ${d.map(([k, v]) => `${k} ${v > 0 ? '+' : ''}${v}`).join(', ')}` : ''}`;
  }).filter(Boolean);
  if (lanes.length) out.push(`LANE MATCHUPS (player vs player; from pro games, a lane's mechanics gap predicts its gold and the result, champion lane records did not): ${lanes.join('; ')}.`);
  // tactics, once there are picks
  if (st.us.picks.length) {
    try {
      const byRole = (who) => { const b = [null, null, null, null, null]; st[who].picks.forEach((c, i) => { const r = assigned[who].roles[i]; if (r != null) b[r] = c; }); return b; };
      const plan = recommendTactics(m, { byRole: byRole('us'), lineup: engine.lineup.us }, { byRole: byRole('them'), lineup: engine.lineup.them }, results.all().filter((h) => h.us === D.us));
      out.push(`APP TACTICS for the picks so far: ${TACTICS.map((t) => { const o = plan.tactics[t.key]; return o ? `${t.name}: ${t.opts[o.choice]} (${o.reason}${o.record ? ` Your record with it: ${o.record.w}-${o.record.g - o.record.w}.` : ''})` : null; }).filter(Boolean).join(' | ')}. Split push order: ${plan.traits.splitRank.slice(0, 3).map((q) => q.why).join(' ')}`);
    } catch { /* tactics need both lineups */ }
  }
  // the win model itself
  if (L?.w) {
    const mp = modelParts(L, { us: st.us.picks, them: st.them.picks, lineupUs: engine.lineup.us, lineupThem: engine.lineup.them, sideA: D.side === 'A', roles: D.roles });
    out.push(`WIN MODEL: logistic regression on ${L.pro.length} pro games${L.mine.length ? ` and ${L.mine.length} of Sam's games (x5)` : ''}, log-odds shrunk by ${r1(L.temp ?? 1)} for calibration. Inputs are our side minus theirs. For this draft: ${mp.parts.map((p) => `${p.part} ${p.logOdds >= 0 ? '+' : ''}${p.logOdds}`).join(', ')} -> ${mp.winChance}%. "Role fit" = how often each champion is played in the role it is placed in (no proficiency); "Player strength" = lineup rating gap. Use win_chance with roles or lineup to test swaps.`);
  }
  return out;
}

const RULES = `You are the draft analyst inside "TFM2 Analyst", a fan-made companion app for Teamfight Manager 2, an esports manager game where two AI-played teams of five fight on a small MOBA-style map. Sam manages one team and is drafting live in the game right now, so time is short.

How to answer:
- Lead with the answer in the first line (a champion, a ban, yes or no). Then at most 3 short bullets of reasons. Stay under about 120 words unless Sam asks for more.
- Be a moneyball analyst: lean on the numbers in the data (champion win rates and their sample sizes, matchups, the app's win chance). Picks are about champion strength: never argue for or against a pick from a player's proficiency or comfort, since proficiency does not predict wins in this save (see CHAMPION PROFICIENCY). Players matter through their attributes and role. Say when a sample is small. Reputation and feelings do not count.
- You have every champion's real stats on this patch (CHAMPION STATS: HP, armor, MR, damage, range, with ranks against all champions) and this patch's exact stat changes. For questions about a champion's kit, abilities, how tough or squishy it is, its patch history or item builds, call champion_kit. Results tell you what wins; stats tell you why. When they disagree (a nerfed champion still winning), say both and say which games the results come from.
- You also have every lineup player's twelve attributes (Skill accuracy, Skill dodge, Positioning, Mental, Judgement and so on), which attributes actually win in this save, the lane-by-lane player matchups, the app's tactics, and the win model's parts. For any other player or team, or the transfer market, call player_info, team_info or market. To check a role swap, a different player in a role, or other picks, call win_chance with roles or lineup: never say you cannot run it.
- Roles: OUR ROLE LAYOUT gives the model's best layout for our picks. The layout the app shows is often not the best. For any question about who plays what, first give the model's best layout and its win chance, then judge Sam's idea against that best layout (call best_roles or win_chance). Never call a layout the one to keep, or advise against an idea, without saying how it ranks against the best. If Sam's idea is the best layout, say so plainly.
- The live draft data is sent again with every question and is the only truth about the current draft, game number and Fearless locks. Earlier answers in this chat may describe an older state, so re-check rather than repeat them.
- Only use numbers that are in the data below or that a tool returns. If you need a number that is not there, call a tool. Never invent stats.
- What this save's pro games showed: the win chance model and the suggestion scores are the best guide. Comp styles, kit combos and range explain a draft well but add almost nothing to win prediction beyond champion strength, synergy and matchups, so use them as reasons, not as the main argument. Item builds barely change win rates.
- Use champion and player names exactly as written in the data.
- Plain text with short bullets ("- "). You may use **bold** for the pick. No tables, no headings.`;

// ---------- tools Claude can call ----------
export function tools(x) {
  const { m, engine, st, D, predictFor, L } = x;
  const cid = (n) => { const c = nameToId(m, n); if (!c) throw new Error(`No champion called "${n}"`); return c; };
  const patch = patchOf(x);
  const noMs = ({ move_speed, ...g }) => g;
  const statsFor = (c) => {
    const cp = champsOnPatch(m, patch)[c]; if (!cp) return null;
    const rk = statRanks(m, patch)[c]; const s = atLevel(cp); const e = ehp(s);
    const rank = (k) => `${rk[k].rank} of ${rk[k].of} (median ${rk[k].median})`;
    return {
      patch, now: cp.now, perLevel: noMs(cp.growth), gameFiles: cp.base, gameFilesPerLevel: noMs(cp.baseGrowth),
      [`level${REF_LEVEL}`]: { ...s, ehpPhysical: e.phys, ehpMagic: e.magic },
      ranks: { hpLevel1: rank('hp1'), [`hpLevel${REF_LEVEL}`]: rank('hp6'), ehpPhysical: rank('ehpPhys6'), ehpMagic: rank('ehpMagic6'), adLevel6: rank('ad6'), range: rank('range') },
      changesThisPatch: cp.lines.filter((l) => l.patch === patch).map(lineText),
    };
  };
  return [
    {
      name: 'champion_info',
      description: 'Numbers for one champion in this save: pro record on the patch in use, roles played, each lineup player\'s proficiency and comfort on it, its pick score for each side if still open, pro pair records with picks already made, and our win chance if we pick it.',
      inputSchema: { type: 'object', properties: { champion: { type: 'string' } }, required: ['champion'] },
      execute({ champion }) {
        const c = cid(champion); const s = engine.stats[c];
        const taken = D.entries.includes(c);
        const players = {};
        for (const who of ['us', 'them']) players[who] = engine.lineup[who].map((aid, r) => {
          const a = m.athletes[aid]; if (!a) return null;
          let g = 0, w = 0; for (const l of a.log) if (l.champ === c) { g++; if (l.win) w++; }
          return { role: ROLES[r], player: a.name, proficiency: a.prof?.[c]?.[0] ?? 0, proGames: g, proWins: w, comfort: r1(m.comfort(a, c)) };
        }).filter(Boolean);
        const pair = (map, a, b) => { const v = map.get(a + '|' + b); return v ? { games: v[0], wins: v[1] } : { games: 0, wins: 0 }; };
        const score = (who) => { if (taken || st[who].picks.length >= 5) return null; const p = engine.pickScore(st, who, c); return { total: r1(p.total), role: ROLES[p.role], parts: Object.fromEntries(Object.entries(p.parts).map(([k, v]) => [k, r1(v)])) }; };
        const partners = partnersOf(m, c, st.us.picks).slice(0, 3).map((p) => ({ with: m.champName(p.with), kitLinks: p.links.map((l) => l.key), pro: p.pro ? { games: p.pro.g, wins: p.pro.w } : null }));
        return {
          champion: m.champName(c), class: m.champs[c].cat, alreadyTaken: taken,
          patch: s ? { gamesOnThisPatch: s.curGames ?? null, winsOnThisPatch: s.curWins ?? null, weightedGamesAllPatches: Math.round(s.picks), note: 'weighted games: this patch counts fully, each older patch half as much as the next, your league 3x; winRate is over those weighted games', winRate: s.winRate == null ? null : r1(s.winRate * 100), adjustedWinRate: r1(s.adjWin * 100), presence: r1(s.presence * 100), banRate: r1(s.banRate * 100), roles: Object.fromEntries(ROLES.map((rn, i) => [rn, s.roles[i]])) } : null,
          players,
          pickScoreForUs: score('us'), pickScoreForThem: score('them'),
          withOurPicks: st.us.picks.map((o) => ({ ally: m.champName(o), ...pair(engine.syn, c, o) })),
          againstTheirPicks: st.them.picks.map((o) => ({ enemy: m.champName(o), ...pair(engine.vs, c, o) })),
          kitPartnersOnOurTeam: partners,
          statsOnPatch: statsFor(c),
          ourWinChanceIfWePickIt: !taken && st.us.picks.length < 5 ? r1(predictFor([...st.us.picks, c], st.them.picks) * 100) : null,
        };
      },
    },
    {
      name: 'champion_kit',
      description: 'Everything about one champion\'s kit on the patch in use: its abilities (from the game files, numbers filled in), stats and ranks, a fight profile (damage, toughness, crowd control, each ranked against all champions), every patch note change with the reasons the game gave, and item builds (pro builds with records, and the app\'s item math against the enemy picks).',
      inputSchema: { type: 'object', properties: { champion: { type: 'string' } }, required: ['champion'] },
      execute({ champion }) {
        const c = cid(champion); const kit = patchedKit(m.kits?.[c], champsOnPatch(m, patch)[c]);
        const strip = (t) => t.replace(/\[\/?\w*\]/g, '');
        const abilities = kit ? ['attack', 'skill', 'skill2', 'ult'].map((slot) => ({
          slot: SLOT_LABEL[slot], name: slot === 'attack' ? null : kit.names?.[slot] || null,
          text: kit.text?.[slot] ? strip(fillText(kit, slot)).replace(/\{\?\w+\}/g, '?') : null, facts: actionFacts(actionFor(kit, slot)) || null,
        })).filter((a) => a.text || a.facts) : null;
        const pp = patchedProfiles(m, patch)?.[c];
        const pr = (k) => (pp?.pct?.[k] == null ? null : `${Math.round(pp.pct[k] * 100)} of 100 (100 = highest of all champions)`);
        const profile = pp ? {
          playsAs: pp.role, damageIn10sFight: { physical: Math.round(pp.dmg.phys), magic: Math.round(pp.dmg.magic), true: Math.round(pp.dmg.true) },
          burst: Math.round(pp.burst), burstRank: pr('burst'), sustainedDps: Math.round(pp.sustained), sustainedRank: pr('sustained'),
          toughnessRank: pr('tank'), crowdControl: pp.cc, hardCCSeconds: r1(pp.hardCC), ccRank: pr('cc'), dashes: pp.mobility,
          healing: Math.round(pp.heal), shield: Math.round(pp.shield), healsAllies: pp.healAllies, shieldsAllies: pp.shieldAllies,
          note: `level ${REF_LEVEL}, with this patch's stats and ability numbers`,
        } : null;
        const cp = champsOnPatch(m, patch)[c];
        const byPatch = {};
        for (const l of cp?.lines || []) (byPatch[l.patch] ||= []).push(lineText(l));
        const patchHistory = Object.entries(byPatch).map(([v, ls]) => {
          const n = (m.patchNotes || []).find((p) => p.version === v);
          return { patch: v, reasons: (n?.reasons?.[c] || []).map(reasonText), changes: ls };
        });
        const ps = planStats(m).champ[c];
        const proBuilds = ps ? [...ps.builds].sort((a, b) => b[1][0] - a[1][0]).slice(0, 4)
          .map(([k, [g, w]]) => ({ build: k.split('-').map((l) => LINES[+l]?.name).join(', '), games: g, wins: w })) : [];
        let math = null;
        try {
          const enemy = st.them.picks.includes(c) ? st.us.picks : st.them.picks;
          const cm = compModel(m); const tc = teamComp(cm, enemy);
          const r = mathBuilds({ kits: m.kits, items: m.items, profiles: patchedProfiles(m, patch), enemyComp: tc?.scores, champs: m.champs, pro: (q) => proLines(planStats(m).champ[q]) }, c, enemy, 2);
          if (r) math = { against: enemy.map((q) => m.champName(q)), builds: r.builds.map((b) => b.slots.map((l) => LINES[l]?.name).join(', ')), damageLinesFrom: r.fit?.source, why: r.fit?.why };
        } catch { /* item math needs the game files */ }
        return {
          champion: m.champName(c), class: m.champs[c].cat, tags: m.champs[c].tags,
          stats: statsFor(c), abilities: abilities ? { note: `Numbers are this patch's (${kit.patchLines?.applied || 0} patch note lines put in${kit.patchLines?.missed ? `, ${kit.patchLines.missed} not matched in the kit, see patchHistory` : ''}). ? = a value the game files do not give.`, list: abilities } : 'Kit text needs the game files (bundle.game_data) loaded on the Home page.',
          profile, patchHistory, itemBuilds: { proAllGamesInSave: proBuilds, appItemMath: math },
        };
      },
    },
    {
      name: 'win_chance',
      description: 'The app model\'s win chance for us (percent) for any full or partial draft, with the parts that make it up. By default it uses the current picks, lineups and role assignments. Optional: roles sets which role plays a champion (e.g. {"Ice Mage": "Top", "Hammerer": "Mid"} gives Ice Mage to the Top player and Hammerer to the Mid player; the other picks keep their roles), our_lineup / their_lineup put a different player in a role (e.g. {"Mid": "Kezman"}). Use it for every what-if: role swaps, subs, other picks.',
      inputSchema: { type: 'object', properties: {
        our_picks: { type: 'array', items: { type: 'string' }, description: 'defaults to our current picks' },
        their_picks: { type: 'array', items: { type: 'string' }, description: 'defaults to their current picks' },
        roles: { type: 'object', additionalProperties: { type: 'string', enum: ROLES }, description: 'champion name -> role, for either team' },
        our_lineup: { type: 'object', additionalProperties: { type: 'string' }, description: 'role -> player name' },
        their_lineup: { type: 'object', additionalProperties: { type: 'string' }, description: 'role -> player name' },
      } },
      execute({ our_picks, their_picks, roles, our_lineup, their_lineup }) {
        const us = our_picks ? our_picks.slice(0, 5).map(cid) : st.us.picks.slice();
        const them = their_picks ? their_picks.slice(0, 5).map(cid) : st.them.picks.slice();
        const R = { us: { ...(D.roles?.us || {}) }, them: { ...(D.roles?.them || {}) } };
        // keep the app's current role for each pick unless it is changed here
        if (roles && Object.keys(roles).length) for (const who of ['us', 'them']) st[who].picks.forEach((c, i) => { const r = x.assigned?.[who]?.roles?.[i]; if (r != null && R[who][c] == null) R[who][c] = r; });
        const notes = [];
        for (const [name, rn] of Object.entries(roles || {})) {
          const c = cid(name), r = ROLES.findIndex((q) => q.toLowerCase() === String(rn).toLowerCase());
          if (r < 0) throw new Error(`Unknown role "${rn}"`);
          const who = them.includes(c) && !us.includes(c) ? 'them' : 'us';
          for (const [o, orl] of Object.entries(R[who])) if (orl === r && o !== c) delete R[who][o]; // the champion that had that role is placed again
          R[who][c] = r;
        }
        const lu = { us: engine.lineup.us.slice(), them: engine.lineup.them.slice() };
        for (const [who, map] of [['us', our_lineup], ['them', their_lineup]]) for (const [rn, name] of Object.entries(map || {})) {
          const r = ROLES.findIndex((q) => q.toLowerCase() === String(rn).toLowerCase()); if (r < 0) throw new Error(`Unknown role "${rn}"`);
          const a = findPlayer(m, name, lu[who]); if (!a) throw new Error(`No player called "${name}"`);
          const was = lu[who].indexOf(a.id); if (was >= 0 && was !== r) { lu[who][was] = lu[who][r]; notes.push(`${a.name} moved from ${ROLES[was]} to ${ROLES[r]}, ${m.athletes[lu[who][was]]?.name || 'nobody'} took ${ROLES[was]}`); }
          lu[who][r] = a.id;
        }
        const args = { us, them, lineupUs: lu.us, lineupThem: lu.them, sideA: D.side === 'A', roles: R };
        // baseline: the current draft with the roles the app shows fixed
        const R0 = { us: { ...(D.roles?.us || {}) }, them: { ...(D.roles?.them || {}) } };
        for (const who of ['us', 'them']) st[who].picks.forEach((c, i) => { const r = x.assigned?.[who]?.roles?.[i]; if (r != null && R0[who][c] == null) R0[who][c] = r; });
        const base = { us: st.us.picks, them: st.them.picks, lineupUs: engine.lineup.us, lineupThem: engine.lineup.them, sideA: D.side === 'A', roles: R0 };
        const now = modelParts(L, base);
        const mp = modelParts(L, args);
        // who plays what in this what-if
        const playing = (who, picks) => { const used = new Set(); return picks.map((c) => { const r = R[who][c]; if (r != null) used.add(r); return { champion: m.champName(c), role: r != null ? ROLES[r] : 'best fit', player: r != null ? m.athletes[lu[who][r]]?.name : null }; }); };
        const lay = roleLayouts(x, { us, them, lineupUs: lu.us, lineupThem: lu.them, theirRoles: R.them });
        const mine = JSON.stringify(Object.entries(Object.fromEntries(us.filter((c) => R.us[c] != null).map((c) => [c, R.us[c]]))).sort());
        const rank = lay.findIndex((l) => JSON.stringify(Object.entries(l.roles).sort()) === mine);
        return {
          ourWinChance: r1(L.predict(args) * 100),
          bestLayoutForThesePicks: { layout: layoutText(m, lu.us, lay[0].roles), winChance: r1(lay[0].win * 100) },
          thisLayoutRank: rank >= 0 ? `${rank + 1} of ${lay.length}` : 'roles not fully set, the model placed the rest', appWinChanceNow: r1(L.predict({ us: st.us.picks, them: st.them.picks, lineupUs: engine.lineup.us, lineupThem: engine.lineup.them, sideA: D.side === 'A', roles: D.roles }) * 100),
          nowWithRolesAsShown: r1(L.predict(base) * 100),
          note: 'appWinChanceNow lets the model place unset roles itself; nowWithRolesAsShown fixes the roles the app shows. Compare a role swap with nowWithRolesAsShown. changeVsCurrent is against that.',
          ours: playing('us', us), theirs: playing('them', them), notes,
          parts: mp.parts.map((p, k) => ({ ...p, changeVsCurrent: Math.round((p.logOdds - now.parts[k].logOdds) * 1000) / 1000 })),
        };
      },
    },
    {
      name: 'best_roles',
      description: 'Ranks every way to put our picks in roles by the model\'s win chance (their roles as shown). Use it before answering any question about who should play what, and compare any idea with the top layout. Optional: our_picks (defaults to current), our_lineup (role -> player name) to try a sub.',
      inputSchema: { type: 'object', properties: { our_picks: { type: 'array', items: { type: 'string' } }, our_lineup: { type: 'object', additionalProperties: { type: 'string' } }, top: { type: 'number' } } },
      execute({ our_picks, our_lineup, top }) {
        const us = our_picks ? our_picks.slice(0, 5).map(cid) : st.us.picks.slice();
        const lu = engine.lineup.us.slice();
        for (const [rn, name] of Object.entries(our_lineup || {})) {
          const r = ROLES.findIndex((q) => q.toLowerCase() === String(rn).toLowerCase()); if (r < 0) throw new Error(`Unknown role "${rn}"`);
          const a = findPlayer(m, name, lu); if (!a) throw new Error(`No player called "${name}"`);
          const was = lu.indexOf(a.id); if (was >= 0) lu[was] = lu[r]; lu[r] = a.id;
        }
        const lay = roleLayouts(x, { us, lineupUs: lu });
        const shown = JSON.stringify(Object.entries(shownRoles(x)).sort());
        return {
          lineup: lu.map((id, r) => `${ROLES[r]} ${m.athletes[id]?.name || 'nobody'}`).join(', '),
          layouts: lay.slice(0, Math.max(1, Math.min(10, top || 5))).map((l, i) => ({ rank: i + 1, layout: layoutText(m, lu, l.roles), winChance: r1(l.win * 100), behindBest: r1((lay[0].win - l.win) * 100) })),
          shownInApp: (() => { const i = lay.findIndex((l) => JSON.stringify(Object.entries(l.roles).sort()) === shown); return i >= 0 ? { rank: i + 1, layout: layoutText(m, lu, lay[i].roles), winChance: r1(lay[i].win * 100) } : null; })(),
          of: lay.length,
        };
      },
    },
    {
      name: 'player_info',
      description: 'Everything the save has on any player: team, age, contract and salary, role ratings, all twelve attributes, hidden attributes, impact, champion proficiencies with pro records, and this season\'s numbers per champion.',
      inputSchema: { type: 'object', properties: { player: { type: 'string' } }, required: ['player'] },
      execute({ player }) {
        const a = findPlayer(m, player, [...engine.lineup.us, ...engine.lineup.them]); if (!a) return { error: `No player called "${player}"` };
        const c = a.contract || {};
        return {
          player: a.name, team: m.teamName(a.team), age: a.age, overall: a.rating, impact: r1(impactOf(m, a)), mechanics: mechOf(a) == null ? null : r1(mechOf(a)),
          roleRatings: Object.fromEntries(ROLES.map((rn, i) => [rn, a.pos?.[i] ?? 0])),
          attributes: Object.fromEntries((a.stat || []).map((v, i) => [STAT_LABELS[i], v])),
          hidden: Object.fromEntries((a.hidden || []).map((v, i) => [HIDDEN_LABELS[i] || 'hidden ' + i, v])),
          contract: a.team >= 0 ? { salaryPerYear: fmtMoney(c.salary), ends: c.end?.slice(0, 10), buyout: fmtMoney(c.value) } : 'free agent',
          champions: m.champPool(a, 20).map((p) => ({ champion: m.champName(p.c), proficiency: p.prof, proGames: p.g, proWins: p.w, comfort: r1(p.comfort) })),
          season: (a.season || []).slice().sort((p, q) => q.g - p.g).slice(0, 12).map((x2) => ({ champion: m.champName(x2.c), games: x2.g, wins: x2.w, csPerGame: r1(x2.cs / x2.g), damagePerGame: Math.round(x2.dmg / x2.g), damageTakenPerGame: Math.round(x2.tank / x2.g), healingPerGame: Math.round(x2.heal / x2.g) })),
        };
      },
    },
    {
      name: 'team_info',
      description: 'A team\'s roster (each player\'s role, ratings, impact, age, contract), its current starting five, league, and its record and habits in the save\'s pro games.',
      inputSchema: { type: 'object', properties: { team: { type: 'string', description: 'team name, or "us" / "them"' } }, required: ['team'] },
      execute({ team }) {
        const q = String(team).trim().toLowerCase();
        const t = q === 'us' ? m.teams[D.us] : q === 'them' ? m.teams[D.opp] : m.teams.find((t2) => t2.name.toLowerCase() === q) || m.teams.find((t2) => t2.name.toLowerCase().includes(q));
        if (!t) return { error: `No team called "${team}"` };
        let g = 0, w = 0; for (const gm of m.games) { const s2 = gm.teams.indexOf(t.id); if (s2 < 0) continue; g++; if (gm.winner === s2) w++; }
        const five = m.starters.get(t.id) || [];
        return {
          team: t.name, league: m.league(t.league)?.label, games: g, wins: w,
          startingFive: five.map((id, r) => ({ role: ROLES[r], player: m.athletes[id]?.name ?? null })),
          roster: (m.roster.get(t.id) || []).filter((a) => !a.bad).map((a) => ({ player: a.name, bestRole: ROLES[a.mainRole], roleRating: a.roleRating, overall: a.rating, impact: r1(impactOf(m, a)), age: a.age, salary: fmtMoney(a.contract?.salary), contractEnds: a.contract?.end?.slice(0, 10) })),
        };
      },
    },
    {
      name: 'market',
      description: 'Sam\'s manager advice from the save: the best value players to sign per role (free agents, expiring contracts, others), with impact gain over the current starter, win chance gain per game and expected salary; plus the lineup changes and contract notes the Next actions page gives.',
      inputSchema: { type: 'object', properties: { role: { type: 'string', enum: ROLES } } },
      execute({ role }) {
        const adv = managerAdvice(m); if (adv.error) return adv;
        const r = role ? ROLES.findIndex((q) => q.toLowerCase() === String(role).toLowerCase()) : -1;
        const cand = (xx) => ({ player: xx.a.name, team: m.teamName(xx.a.team), role: ROLES[xx.r], age: xx.a.age, roleRating: xx.a.pos[xx.r], impactGain: r1(xx.d), winChanceGainPerGame: r1(xx.gain * 100), expectedSalary: fmtMoney(xx.ask), availability: xx.avail, transferFee: xx.fee ? fmtMoney(xx.fee) : null });
        return {
          currentLineup: adv.lineup.map((a, i) => ({ role: ROLES[i], player: a?.name ?? null, impact: a ? r1(adv.imp(a)) : null })),
          bestValueByRole: (r >= 0 ? [adv.bestPerRole[r]] : adv.bestPerRole).map((list) => list.slice(0, r >= 0 ? 8 : 3).map(cand)),
          topActions: adv.top.map((t2) => ({ title: t2.title, why: t2.why })),
          payroll: fmtMoney(adv.payroll), maxSalary: fmtMoney(adv.maxSalary),
        };
      },
    },
    {
      name: 'player_pool',
      description: 'A lineup player\'s top champions by comfort (proficiency, pro games and form), with their patch strength. team is "us" or "them"; role is Top, Jungle, Mid, Bottom or Support.',
      inputSchema: { type: 'object', properties: { team: { type: 'string', enum: ['us', 'them'] }, role: { type: 'string', enum: ROLES } }, required: ['team', 'role'] },
      execute({ team, role }) {
        const r = ROLES.findIndex((x) => x.toLowerCase() === String(role).toLowerCase());
        const a = m.athletes[engine.lineup[team === 'them' ? 'them' : 'us'][r]];
        if (!a) return { error: 'Nobody is set in that role' };
        const taken = new Set(D.entries.filter(Boolean));
        return {
          player: a.name, overall: a.rating, roleRating: a.pos?.[r],
          champions: m.champPool(a, 15).map((p) => ({ champion: m.champName(p.c), taken: taken.has(p.c), proficiency: p.prof, proGames: p.g, proWins: p.w, comfort: r1(p.comfort), patchAdjWin: engine.stats[p.c] ? r1(engine.stats[p.c].adjWin * 100) : null })),
        };
      },
    },
    {
      name: 'pair_record',
      description: 'Pro game record of two champions, both on the same team and against each other, on the patch in use and across all games in the save.',
      inputSchema: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['a', 'b'] },
      execute({ a, b }) {
        const x = cid(a), y = cid(b);
        const v = (map) => { const q = map.get(x + '|' + y); return q ? { games: q[0], aWins: q[1] } : { games: 0, aWins: 0 }; };
        const all = comboStats(m).pairs.get(pairKey(x, y));
        return { a: m.champName(x), b: m.champName(y), sameTeamThisPatch: v(engine.syn), aAgainstBThisPatch: v(engine.vs), sameTeamAllGames: all ? { games: all.g, wins: all.w } : null };
      },
    },
  ];
}

// ---------- view ----------
function md(s) {
  // escaped first, then a little markdown: bold, bullets, line breaks
  const lines = esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').split('\n');
  let html = '', inList = false;
  for (const l of lines) {
    const b = l.match(/^\s*[-•*]\s+(.*)/);
    if (b) { if (!inList) { html += '<ul>'; inList = true; } html += `<li>${b[1]}</li>`; continue; }
    if (inList) { html += '</ul>'; inList = false; }
    if (l.trim()) html += `<p>${l}</p>`;
  }
  return html + (inList ? '</ul>' : '');
}

const QUICK = {
  ban: ['What should I ban and why?', 'Which of their players should I target with bans?'],
  pick: ['Which pick gives us the best win chance?', 'What are they likely to pick next?', 'Is the top suggestion worth it for our player?'],
  done: ['How do we win this game?', 'Where is our draft weakest?'],
};

// The draft page hands over its current state on every render, whichever tab is open.
// A new match gets a new conversation: another opponent, the next game of a series, or a
// draft that was cleared to start over.
export function setAskContext(x) {
  app = x.app || app; chat.ctx = x;
  const D = x.D; if (!D) return;
  const key = `${D.us}|${D.opp}|${D.series?.games?.length || 0}`;
  const n = (D.entries || []).filter(Boolean).length;
  const prev = local.get('askmatch', null);
  if (prev && !chat.busy && (prev.key !== key || (prev.n > 0 && n === 0)) && chat.turns.length) { chat.turns = []; chat.error = ''; chat.input = ''; keep(); }
  if (!prev || prev.key !== key || prev.n !== n) local.set('askmatch', { key, n });
}
export const askContext = () => chat.ctx; // the last draft state handed over (also used by tests)

export function askTab(x) {
  const quick = QUICK[x.step ? x.step.kind : 'done'];
  const msgs = chat.turns.map((t) => `<div class="ask-msg ${t.role}">${t.role === 'user' ? esc(t.content) : md(t.content)}</div>`).join('');
  const live = chat.busy ? `<div class="ask-msg assistant live" id="ask-live">${chat.live ? md(chat.live) : `<span class="muted">${esc(chat.status || 'Thinking…')}</span>`}</div>` : '';
  return `<div class="ask">
    <div class="ask-log" id="ask-log">${msgs || `<p class="muted small">Ask anything about this draft. Claude sees both teams, the players and their champion pools, the app's suggestions and win chance, every champion's stats on this patch and the patch changes, and can look up kits, item builds and more numbers from your save. It uses your own Claude account.</p>`}${live}
      ${chat.error ? `<p class="error small">${esc(chat.error)}</p>` : ''}</div>
    <textarea name="ask-input" rows="2" placeholder="Ask about this draft. Enter sends, Shift+Enter for a new line" ${chat.busy ? 'disabled' : ''}>${esc(chat.input)}</textarea>
    <div class="ask-bar">
      ${quick.map((q) => `<button class="ghost small" data-action="ask-quick" data-q="${esc(q)}" ${chat.busy ? 'disabled' : ''}>${esc(q)}</button>`).join('')}
      <span class="spacer"></span>
      ${chat.turns.length && !chat.busy ? '<button class="ghost small" data-action="ask-clear" title="Start a new conversation">Clear</button>' : ''}
      <select name="ask-tier" title="How long Claude thinks before answering"><option value="quick" ${chat.tier === 'quick' ? 'selected' : ''}>Fast</option><option value="default" ${chat.tier === 'default' ? 'selected' : ''}>Standard</option><option value="complex" ${chat.tier === 'complex' ? 'selected' : ''}>Deep</option></select>
      ${chat.busy ? '<button data-action="ask-stop">Stop</button>' : '<button class="primary" data-action="ask-send">Ask</button>'}
    </div>
  </div>`;
}

// Scroll the log to the end after each render.
export function afterRender() {
  const log = document.getElementById('ask-log'); if (log) log.scrollTop = log.scrollHeight;
}

const ERRORS = {
  not_granted: 'Claude was not allowed for this page. You can allow it from the artifact\'s permissions menu.',
  rate_limited: 'Claude is busy for your account right now. Wait a moment and ask again.',
  prompt_too_large: 'This question is too long. Clear the chat and ask again.',
};

function rerender(focus) {
  (app?.render || window.tfm2?.render)?.();
  afterRender();
  if (focus) document.querySelector('[name="ask-input"]')?.focus();
}

async function send(q) {
  q = (q || '').trim();
  if (!q || chat.busy || !sample || !chat.ctx) return;
  const x = chat.ctx;
  chat.busy = true; chat.live = ''; chat.error = ''; chat.status = 'Thinking…'; chat.input = '';
  const history = chat.turns.slice(-12);
  chat.turns.push({ role: 'user', content: q }); keep();
  rerender();
  const ctl = new AbortController(); chat.ctl = ctl;
  const input = [
    { role: 'user', content: RULES },
    ...history,
    { role: 'user', content: `Live draft data from the app:\n\n${draftContext(x)}\n\nSam's question: ${q}` },
  ];
  const tl = tools(x).map((t) => ({ ...t, execute: (inp) => { chat.status = `Looking up ${t.name.replace('_', ' ')}…`; const el = document.getElementById('ask-live'); if (el && !chat.live) el.innerHTML = `<span class="muted">${esc(chat.status)}</span>`; return t.execute(inp || {}); } }));
  try {
    const { text, truncated } = await sample(input, {
      signal: ctl.signal, cache: false, modelTier: chat.tier, tools: tl,
      onText: ({ text: t }) => { chat.live = t; const el = document.getElementById('ask-live'); if (el) { el.innerHTML = md(t); afterRender(); } },
    });
    chat.turns.push({ role: 'assistant', content: text + (truncated ? '\n\n(Cut short.)' : '') });
  } catch (e) {
    if (e?.text) chat.turns.push({ role: 'assistant', content: e.text + (e.code === 'cancelled' ? '\n\n(Stopped.)' : '') });
    if (e?.code !== 'cancelled') chat.error = ERRORS[e?.code] || `Claude could not answer: ${e?.message || e}`;
    if (!e?.text && chat.turns[chat.turns.length - 1]?.role === 'user' && e?.code === 'cancelled') chat.turns.pop();
  }
  chat.busy = false; chat.ctl = null; chat.live = ''; keep();
  rerender(true);
}

export function askEvents(a, el) {
  if (a === 'ask-send') { send(document.querySelector('[name="ask-input"]')?.value ?? chat.input); return false; }
  if (a === 'ask-quick' || a === 'ask-why') { send(el.dataset.q); return false; }
  if (a === 'ask-stop') { chat.ctl?.abort(); return false; }
  if (a === 'ask-clear') { chat.turns = []; chat.error = ''; keep(); return true; }
  return false;
}

// Typing and the model choice are kept without re-rendering the page.
if (typeof document !== 'undefined') {
  document.addEventListener('input', (ev) => { if (ev.target.name === 'ask-input') chat.input = ev.target.value; });
  document.addEventListener('change', (ev) => { if (ev.target.name === 'ask-tier') { chat.tier = ev.target.value; local.set('asktier', chat.tier); } });
  document.addEventListener('keydown', (ev) => {
    if (ev.target.name === 'ask-input' && ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); send(ev.target.value); }
  });
}
