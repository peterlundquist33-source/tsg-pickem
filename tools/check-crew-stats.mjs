// Node sanity check for the Stats tab: per-person season stats + archetypes,
// computed with the site's own code against the committed data files.
//   node tools/check-crew-stats.mjs            # season 2026, all ingested weeks
//   node tools/check-crew-stats.mjs 2026
//   node tools/check-crew-stats.mjs 2026 --raw "Mitch Max"   # every settled pick, for hand-checking
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const Pool = require("../js/pool.js");

const SIX = ["Peter Lundquist", "Christian Massett", "Mitch Max", "Noah Thesing", "Logan Rezac", "Sam DuBois", "CJ Woda", "Logan Gacke"];

function readWeek(season, week) {
  const nn = String(week).padStart(2, "0");
  const weekDoc = JSON.parse(readFileSync(new URL(`../data/${season}/week-${nn}.json`, import.meta.url)));
  let resultsDoc = null;
  try { resultsDoc = JSON.parse(readFileSync(new URL(`../data/${season}/results/week-${nn}.json`, import.meta.url))); } catch {}
  return { weekDoc, resultsDoc };
}

function loadModels(season) {
  const idx = JSON.parse(readFileSync(new URL(`../data/${season}/index.json`, import.meta.url)));
  const weeks = (idx.weeks || []).slice().sort((a, b) => a - b);
  return weeks.map((w) => { const d = readWeek(season, w); return Pool.buildWeek(d.weekDoc, d.resultsDoc); });
}

const pc = (x, d = 1) => (x == null ? "–" : (x * 100).toFixed(d) + "%");
const pad = (s, n) => String(s).padEnd(n);
const rpad = (s, n) => String(s).padStart(n);

function main(season) {
  const models = loadModels(season);
  const stats = Pool.buildCrewStats(models, SIX);
  Pool.assignArchetypes(stats);

  console.log(`${season}: ${models.length} weeks ingested (${stats.weeks.join(", ")}), upset threshold ${pc(stats.upset_max_pct, 0)} of the pool`);
  models.forEach((m) => console.log(`  W${String(m.week).padStart(2, "0")}  ${m.n_games} games, ${m.n_final} final, ${m.n_live} live, ${m.entries.length} entries${m.all_final ? "  [final]" : "  [in progress]"}`));
  if (stats.missing.length) console.log(`!! not in any sheet: ${stats.missing.join(", ")}`);

  // Cross-check: pick tallies and decided counts must reconcile with buildSeason.
  const season_ = Pool.buildSeason(models);
  console.log("\n=== reconciliation vs buildSeason ===");
  console.log(`  ${pad("name", 20)} ${rpad("wks", 4)} ${rpad("picks", 6)} ${rpad("settled", 8)}  ${rpad("best", 10)} ${rpad("bs.best", 10)}  ok`);
  let allOk = true;
  for (const s of stats.list) {
    const b = season_.standings.find((e) => e.name === s.name);
    const ok = b && b.played === s.weeks_played && b.best === s.best && b.best_week === s.best_week;
    if (!ok) allOk = false;
    console.log(`  ${pad(s.name, 20)} ${rpad(s.weeks_played, 4)} ${rpad(s.picks, 6)} ${rpad(s.decided, 8)}  ${rpad(`${s.best} (W${s.best_week})`, 10)} ${rpad(b ? `${b.best} (W${b.best_week})` : "–", 10)}  ${ok ? "yes" : "NO"}`);
  }
  console.log(`  best-week agreement with buildSeason: ${allOk ? "all 8 match" : "MISMATCH"}`);

  // Pool-wide upset baseline, so an upset hit rate has something to be judged against.
  let upTaken = 0, upDecided = 0, upHit = 0, allDecided = 0, allHit = 0;
  for (const m of models) {
    for (const e of m.entries) {
      for (const g of m.games) {
        const c = e.cells[g.idx];
        if (!c || !c.pick) continue;
        const side = c.pick === g.away ? g.pool.away : c.pick === g.home ? g.pool.home : null;
        const settled = c.state === "win" || c.state === "loss" || c.state === "tie";
        if (settled) { allDecided++; if (c.state === "win") allHit++; }
        if (side && side.pct <= Pool.UPSET_MAX_PCT) {
          upTaken++;
          if (settled) { upDecided++; if (c.state === "win") upHit++; }
        }
      }
    }
  }
  console.log(`\nwhole-pool baseline: ${allHit}/${allDecided} picks correct (${pc(allHit / allDecided)}); upset picks ${upHit}/${upDecided} (${pc(upHit / upDecided)}) out of ${upTaken} taken`);

  console.log("\n=== the Crew, stat lines ===");
  for (const s of stats.list) {
    const top3 = s.most_picked.slice(0, 3).map((t) => `${t.team} ${t.picks}× (${t.record})`).join(", ");
    const bot3 = s.teams.slice(-3).reverse().map((t) => `${t.team} ${t.picks}× (${t.record})`).join(", ");
    const bestTeam = s.best_team, worstTeam = s.worst_team;
    console.log(`\n${s.name}`);
    console.log(`  weeks played      ${s.weeks_played} of ${stats.weeks.length}  (weeks ${s.weeks.join(",")})`);
    console.log(`  picks             ${s.picks} made, ${s.decided} settled · ${s.correct}-${s.wrong}${s.ties ? ` (${s.ties} tie)` : ""} = ${pc(s.hit_rate)}  [Crew rank ${s.hit_rank}/${stats.n}]`);
    console.log(`  teams picked      ${s.n_teams} different teams`);
    console.log(`  most picked       ${top3}`);
    console.log(`  least picked      ${bot3}`);
    if (bestTeam) console.log(`  best team (4+)    ${bestTeam.team} ${bestTeam.record} in ${bestTeam.picks} picks`);
    if (worstTeam) console.log(`  worst team (4+)   ${worstTeam.team} ${worstTeam.record} in ${worstTeam.picks} picks`);
    console.log(`  contrarian score  ${pc(s.consensus, 2)} avg pool share behind their picks over ${s.consensus_n} picks  [most contrarian #${s.contrarian_rank}, most chalk #${s.chalk_rank} of ${stats.n}]`);
    console.log(`  locks (max pts)   ${s.locks.hit}/${s.locks.n} = ${pc(s.locks.rate)}  [Crew rank ${s.lock_rank}/${stats.n}]`);
    console.log(`  dogs (1 pt)       ${s.dogs.hit}/${s.dogs.n} = ${pc(s.dogs.rate)}  [Crew rank ${s.dog_rank}/${stats.n}]`);
    console.log(`  lock − dog gap    ${s.lock_dog_gap == null ? "–" : (s.lock_dog_gap * 100).toFixed(1) + " pts"}`);
    console.log(`  best week         ${s.best_final} (W${s.best_final_week})     worst week  ${s.worst_final} (W${s.worst_final_week})     spread ${s.spread_final}   (finished weeks only; ${s.weeks_final} of ${s.weeks_played})  [spread rank ${s.spread_rank}/${stats.n}]`);
    console.log(`  incl. live week   best ${s.best} (W${s.best_week}), worst ${s.worst} (W${s.worst_week})${stats.in_progress.length ? `  <- W${stats.in_progress.join(",")} still in progress` : ""}`);
    console.log(`  season points     ${s.total} over ${s.weeks_final} finished weeks  [Crew rank ${s.points_rank}/${stats.n}]`);
    console.log(`  loyalty lean      ${s.loyalty ? `${s.loyalty.team} ${s.loyalty.picks}x (${s.loyalty.record}) vs Crew average ${s.loyalty.crew_mean.toFixed(1)}, edge +${s.loyalty.edge.toFixed(1)}  [rank ${s.loyalty_rank}/${stats.n}]` : "–"}`);
    console.log(`  unbeaten with     ${s.loss_free.length ? s.loss_free.map((t) => `${t.team} ${t.record}`).join(", ") : "–"}`);
    console.log(`  current streak    ${s.streak ? s.streak.label : "–"}`);
    console.log(`  MNF tiebreaker    off by ${s.mnf.avg_diff == null ? "–" : s.mnf.avg_diff.toFixed(2)} pts avg over ${s.mnf.n} weeks (best ${s.mnf.best})  [Crew rank ${s.mnf_rank}/${stats.n}]`);
    console.log(`  upset picks       ${s.upset.taken} taken (${pc(s.upset.share)} of picks), ${s.upset.hit}/${s.upset.n} won = ${pc(s.upset.rate)}  [hit rank ${s.upset_rank}/${stats.n}, volume rank ${s.upset_share_rank}/${stats.n}]`);
    console.log(`  home / road       home ${s.home.n} (${pc(s.home.pct)}), road ${s.away.n} (${pc(s.away.pct)})  [home rank ${s.home_rank}/${stats.n}]`);
    console.log(`  ARCHETYPE         ${s.archetype.title} — ${s.archetype.detail}`);
  }

  console.log("\n=== archetype assignment (greedy, strongest claim first) ===");
    for (const s of stats.list) {
    const a = s.archetype;
    console.log(`  ${pad(s.name, 20)} ${pad(a.title, 24)} strength ${a.strength.toFixed(2)}${a.evidence && a.evidence.margin != null ? `  (margin ${a.evidence.margin.toFixed(2)}sd, extremity ${a.evidence.extremity.toFixed(2)}sd)` : ""}`);
    console.log(`  ${pad("", 20)} ${a.detail}`);
  }
  console.log("\n--- every claim the numbers supported, strongest first (awarded ones marked *)");
  const won = new Set(stats.list.map((s) => s.name + "|" + s.archetype.id));
  stats.candidates.forEach((c) => console.log(`  ${won.has(c.name + "|" + c.id) ? "*" : " "} ${c.strength.toFixed(2)}  ${pad(c.name, 20)} ${pad(Pool.ARCHETYPES[c.id].title, 24)} ${c.detail}`));
  const titles = stats.list.map((s) => s.archetype.title);
  const dupes = titles.filter((t, i) => titles.indexOf(t) !== i);
  console.log(`  unique archetypes: ${dupes.length ? "NO — duplicated " + [...new Set(dupes)].join(", ") : "yes, all 8 distinct"}`);

  // --- invariants
  console.log("\n=== invariants ===");
  const chk = (label, ok, extra = "") => { console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${extra ? "  " + extra : ""}`); if (!ok) process.exitCode = 1; };
  for (const s of stats.list) {
    chk(`${s.name}: correct+wrong = settled`, s.correct + s.wrong === s.decided, `${s.correct}+${s.wrong} vs ${s.decided}`);
    chk(`${s.name}: team pick tallies sum to picks`, s.teams.reduce((a, t) => a + t.picks, 0) === s.picks);
    chk(`${s.name}: team records sum to settled`, s.teams.reduce((a, t) => a + t.decided, 0) === s.decided);
    chk(`${s.name}: home + road = sided picks`, s.home.n + s.away.n === s.picks);
    chk(`${s.name}: best >= worst`, s.best >= s.worst, `${s.best} / ${s.worst}`);
    chk(`${s.name}: best_final >= worst_final`, s.best_final >= s.worst_final, `${s.best_final} / ${s.worst_final}`);
    chk(`${s.name}: worst_final ignores the open week`, !stats.in_progress.includes(s.worst_final_week));
    chk(`${s.name}: locks <= weeks played`, s.locks.n <= s.weeks_played, `${s.locks.n} / ${s.weeks_played}`);
    chk(`${s.name}: dogs <= weeks played`, s.dogs.n <= s.weeks_played, `${s.dogs.n} / ${s.weeks_played}`);
    chk(`${s.name}: upset settled <= taken`, s.upset.n <= s.upset.taken);
    chk(`${s.name}: streak <= settled picks`, !s.streak || s.streak.len <= s.decided);
  }
}

// Every settled pick for one person, in the order the streak walks them.
function raw(season, who) {
  const models = loadModels(season);
  const key = who.toLowerCase();
  const rows = [];
  for (const m of models) {
    const e = m.entries.find((x) => x.name.toLowerCase() === key);
    if (!e) { console.log(`W${m.week}: not in sheet`); continue; }
    const top = m.n_games;
    for (const g of m.games) {
      const c = e.cells[g.idx];
      if (!c || !c.pick) continue;
      const side = c.pick === g.away ? g.pool.away : c.pick === g.home ? g.pool.home : null;
      rows.push({
        wk: m.week, kick: g.kickoff, game: `${g.away}@${g.home}`, pick: c.pick, pts: c.pts, top,
        side: c.pick === g.home ? "H" : "A", pool: side ? side.pct : null,
        winner: g.winner, state: c.state
      });
    }
  }
  rows.sort((a, b) => a.wk - b.wk || (a.kick < b.kick ? -1 : a.kick > b.kick ? 1 : 0));
  console.log(`${who} — every pick, kickoff order (${rows.length} picks)`);
  console.log(`  wk  kickoff           game      pick  pts  lock dog  side pool%  winner  state`);
  for (const r of rows) {
    console.log(`  ${rpad(r.wk, 2)}  ${pad(r.kick, 17)} ${pad(r.game, 9)} ${pad(r.pick, 5)} ${rpad(r.pts, 3)}  ${r.pts === r.top ? "LOCK" : "    "} ${r.pts === 1 ? "DOG" : "   "}  ${r.side}   ${rpad(r.pool == null ? "–" : (r.pool * 100).toFixed(0), 4)}  ${pad(r.winner || "–", 7)} ${r.state}${r.pool != null && r.pool <= Pool.UPSET_MAX_PCT ? "  <upset>" : ""}`);
  }
  const settled = rows.filter((r) => ["win", "loss", "tie"].includes(r.state));
  const locks = settled.filter((r) => r.pts === r.top), dogs = settled.filter((r) => r.pts === 1);
  const ups = settled.filter((r) => r.pool != null && r.pool <= Pool.UPSET_MAX_PCT);
  console.log(`  totals: ${settled.filter((r) => r.state === "win").length}/${settled.length} correct` +
    ` · locks ${locks.filter((r) => r.state === "win").length}/${locks.length}` +
    ` · dogs ${dogs.filter((r) => r.state === "win").length}/${dogs.length}` +
    ` · upsets ${ups.filter((r) => r.state === "win").length}/${ups.length}` +
    ` · home ${rows.filter((r) => r.side === "H").length}/${rows.length}` +
    ` · avg pool ${(rows.filter((r) => r.pool != null).reduce((a, r) => a + r.pool, 0) / rows.filter((r) => r.pool != null).length * 100).toFixed(2)}%`);
}

const args = process.argv.slice(2);
const season = args.find((a) => /^\d{4}$/.test(a)) || "2026";
const ri = args.indexOf("--raw");
if (ri >= 0) raw(season, args[ri + 1]);
else main(season);
