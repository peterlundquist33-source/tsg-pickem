/* TSG Football Pool — scoring, standings and the top-8 simulation.
 *
 * Pure functions, no DOM: app.js renders what these return, and
 * tools/check.mjs runs the same code under node against the data files.
 *
 * Rules (confirmed against Mike's week 1 results email):
 *   - correct pick earns its confidence points, wrong pick earns 0
 *   - weekly rank by total points; ties broken by closeness to the actual
 *     total points of the tiebreaker game (Monday night; latest kickoff)
 *   - top 8 get paid
 * Assumed: a tied NFL game pays nobody.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Pool = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var TOP_N = 8;

  // A pick is an "upset" when the side taken drew this share of the pool or less.
  // Lives here so the grid marker (app.js) and the upset hit rate below can
  // never drift apart.
  var UPSET_MAX_PCT = 0.40;

  // ---------- small helpers ----------
  function gameKey(g) {
    // results and picks are matched by ESPN id, falling back to the team pair
    if (g.espn_id) return "id:" + g.espn_id;
    return "t:" + [g.away, g.home].filter(Boolean).sort().join("-");
  }

  function mulberry32(seed) {
    return function () {
      seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
      var t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ---------- build the week model ----------
  function buildWeek(weekDoc, resultsDoc) {
    var results = {};
    var byTeam = {};
    ((resultsDoc && resultsDoc.games) || []).forEach(function (r) {
      results[gameKey(r)] = r;
      if (r.away) byTeam[r.away] = r;
      if (r.home) byTeam[r.home] = r;
    });

    var entries = weekDoc.entries || [];
    var n = entries.length;

    var games = (weekDoc.games || []).map(function (g, idx) {
      var r = results[gameKey(g)] || byTeam[g.away] || byTeam[g.home] || null;
      var away = (r && r.away) || g.away, home = (r && r.home) || g.home;
      var status = r ? (r.status || "pre") : "unknown";
      var completed = !!(r && r.completed);
      var as = r ? r.away_score : null, hs = r ? r.home_score : null;
      var leader = null;
      if (as != null && hs != null && (status === "in" || completed)) {
        leader = hs > as ? home : as > hs ? away : null;
      }
      var winner = completed ? (r.winner || null) : null;
      var pHome = r && r.home_win_prob != null ? r.home_win_prob : null;

      // pool consensus for this game
      var side = {};
      side[away] = { team: away, count: 0, pts: 0 };
      side[home] = { team: home, count: 0, pts: 0 };
      entries.forEach(function (e) {
        var pick = e.picks[idx], pts = e.points[idx];
        if (!pick) return;
        if (!side[pick]) side[pick] = { team: pick, count: 0, pts: 0 };
        side[pick].count += 1;
        side[pick].pts += pts || 0;
      });
      Object.keys(side).forEach(function (k) {
        var s = side[k];
        s.pct = n ? s.count / n : 0;
        s.avg = s.count ? s.pts / s.count : 0;
      });

      return {
        idx: idx,
        key: gameKey(g),
        espn_id: (r && r.espn_id) || g.espn_id || null,
        away: away, home: home,
        away_name: (r && r.away_name) || g.away_name || away,
        home_name: (r && r.home_name) || g.home_name || home,
        kickoff: (r && r.kickoff) || g.kickoff || null,
        status: status,                    // pre | in | post | unknown
        completed: completed,
        detail: r ? (r.short_detail || r.detail || "") : "",
        away_score: as, home_score: hs,
        leader: leader,
        winner: winner,                    // abbr | "TIE" | null
        home_win_prob: pHome,
        prob_source: r ? r.prob_source : null,
        odds: r ? r.odds : null,
        pool: { away: side[away], home: side[home], other: Object.keys(side).filter(function (k) { return k !== away && k !== home; }).map(function (k) { return side[k]; }) },
        warning: g.warning || null
      };
    });

    // tiebreaker game = latest kickoff (Monday night; later one if two)
    var tbId = resultsDoc && resultsDoc.tiebreaker_espn_id;
    var tb = null;
    games.forEach(function (g) {
      if (tbId && g.espn_id === tbId) tb = g;
    });
    if (!tb) {
      games.forEach(function (g) {
        if (!tb || (g.kickoff || "") > (tb.kickoff || "")) tb = g;
      });
    }
    var tbTotal = tb && tb.away_score != null && tb.home_score != null && (tb.status === "in" || tb.completed)
      ? tb.away_score + tb.home_score : null;

    var scored = entries.map(function (e) {
      var banked = 0, live = 0, max = 0, remaining = 0, correct = 0, wrong = 0;
      var cells = e.picks.map(function (pick, i) {
        var g = games[i], pts = e.points[i] || 0, state;
        if (!g) return { pick: pick, pts: pts, state: "pending" };
        if (g.completed) {
          if (g.winner === "TIE") { state = "tie"; wrong += 1; }
          else if (g.winner && g.winner === pick) { state = "win"; banked += pts; live += pts; correct += 1; }
          else { state = "loss"; wrong += 1; }
        } else {
          max += pts; remaining += 1;
          if (g.status === "in") {
            if (g.leader === pick) { state = "leading"; live += pts; }
            else if (g.leader) state = "trailing";
            else state = "even";
          } else state = "pending";
        }
        return { pick: pick, pts: pts, state: state };
      });
      var diff = e.mnf_total != null && tbTotal != null ? Math.abs(e.mnf_total - tbTotal) : null;
      return {
        name: e.name,
        picks: e.picks, points: e.points, mnf_total: e.mnf_total,
        warnings: e.warnings || [],
        cells: cells,
        banked: banked, live: live, max: banked + max,
        remaining: remaining, correct: correct, wrong: wrong,
        mnf_diff: diff
      };
    });

    var standings = rankEntries(scored, tbTotal != null);

    return {
      season: weekDoc.season, week: weekDoc.week,
      games: games,
      entries: scored,
      standings: standings,
      tiebreaker: tb ? { game: tb, total: tbTotal, final: tb.completed } : null,
      n_final: games.filter(function (g) { return g.completed; }).length,
      n_live: games.filter(function (g) { return g.status === "in"; }).length,
      n_games: games.length,
      all_final: games.length > 0 && games.every(function (g) { return g.completed; }),
      fetched_at: resultsDoc ? resultsDoc.fetched_at : null
    };
  }

  // Sort by live points, then the tiebreaker once it is meaningful, then name.
  // Rank is "competition" style: tied entries share a rank and the next rank skips.
  function rankEntries(entries, useTiebreak) {
    var sorted = entries.slice().sort(function (a, b) {
      if (b.live !== a.live) return b.live - a.live;
      if (useTiebreak && a.mnf_diff != null && b.mnf_diff != null && a.mnf_diff !== b.mnf_diff) return a.mnf_diff - b.mnf_diff;
      return a.name.localeCompare(b.name);
    });
    var rank = 0;
    sorted.forEach(function (e, i) {
      var prev = sorted[i - 1];
      var tied = prev && prev.live === e.live && !(useTiebreak && prev.mnf_diff != null && e.mnf_diff != null && prev.mnf_diff !== e.mnf_diff);
      if (!tied) rank = i + 1;
      e.rank = rank;
      e.tied = false;
    });
    sorted.forEach(function (e, i) {
      var nb = sorted[i - 1], nx = sorted[i + 1];
      e.tied = (nb && nb.rank === e.rank) || (nx && nx.rank === e.rank) || false;
    });
    return sorted;
  }

  // ---------- Monte Carlo: chance of finishing in the money ----------
  // Unfinished games are drawn from ESPN's win probability (live model during
  // the game, de-vigged moneyline before it) or 50/50 when there is none.
  // Ties for a paid spot share it: (spots left) / (entries tied).
  function simulate(model, opts) {
    opts = opts || {};
    var sims = opts.sims || 5000, topN = opts.topN || TOP_N;
    var rand = mulberry32(opts.seed || 20260918);
    var entries = model.entries, n = entries.length;
    var open = model.games.filter(function (g) { return !g.completed; });
    var m = open.length;

    var pHome = new Float64Array(m);
    open.forEach(function (g, j) { pHome[j] = g.home_win_prob == null ? 0.5 : g.home_win_prob; });

    // per entry: list of (open-game index, points, picked home?) — skip unknown picks
    var stake = entries.map(function (e) {
      var s = [];
      open.forEach(function (g, j) {
        var pick = e.picks[g.idx], pts = e.points[g.idx] || 0;
        if (pick === g.home) s.push([j, pts, 1]);
        else if (pick === g.away) s.push([j, pts, 0]);
      });
      return s;
    });

    var maxTotal = 0;
    entries.forEach(function (e) { if (e.max > maxTotal) maxTotal = e.max; });
    var counts = new Int32Array(maxTotal + 2), aboveAt = new Int32Array(maxTotal + 2);
    var totals = new Int32Array(n);
    var outcome = new Uint8Array(m);
    var top = new Float64Array(n), rankSum = new Float64Array(n), win = new Float64Array(n);

    // Leverage: how much each open game swings each entry's top-N chance.
    // Outcomes are drawn independently, so bucketing the same run by which way
    // a game landed gives the conditional directly — no second simulation, and
    // no bias from re-running with a game pinned.
    var lev = !!opts.leverage;
    var levH = lev ? new Float64Array(m * n) : null;
    var levA = lev ? new Float64Array(m * n) : null;
    var cntH = lev ? new Int32Array(m) : null;
    var cntA = lev ? new Int32Array(m) : null;
    var cred = lev ? new Float64Array(n) : null;

    for (var s = 0; s < sims; s++) {
      for (var j = 0; j < m; j++) outcome[j] = rand() < pHome[j] ? 1 : 0;
      counts.fill(0);
      for (var i = 0; i < n; i++) {
        var t = entries[i].banked, st = stake[i];
        for (var k = 0; k < st.length; k++) if (outcome[st[k][0]] === st[k][2]) t += st[k][1];
        totals[i] = t; counts[t] += 1;
      }
      // above[t] = number of entries strictly above total t
      var above = 0;
      for (var v = maxTotal; v >= 0; v--) { aboveAt[v] = above; above += counts[v]; }
      for (i = 0; i < n; i++) {
        var a = aboveAt[totals[i]], tied = counts[totals[i]];
        var c = a < topN ? Math.min(1, (topN - a) / tied) : 0;
        top[i] += c;
        if (lev) cred[i] = c;
        if (a === 0) win[i] += 1 / tied;
        rankSum[i] += a + 1 + (tied - 1) / 2;
      }
      if (lev) {
        for (j = 0; j < m; j++) {
          var base = j * n;
          if (outcome[j] === 1) { cntH[j] += 1; for (i = 0; i < n; i++) levH[base + i] += cred[i]; }
          else { cntA[j] += 1; for (i = 0; i < n; i++) levA[base + i] += cred[i]; }
        }
      }
    }

    var out = {};
    entries.forEach(function (e, i) {
      out[e.name] = { top: top[i] / sims, win: win[i] / sims, exp_rank: rankSum[i] / sims };
    });

    var leverage = null;
    if (lev) {
      leverage = {};
      entries.forEach(function (e, i) {
        leverage[e.name] = open.map(function (g, j) {
          // Both buckets need samples before a difference means anything; a
          // near-certain game can land one-sided across every run.
          var ok = cntH[j] > 0 && cntA[j] > 0;
          var ph = ok ? levH[j * n + i] / cntH[j] : null;
          var pa = ok ? levA[j * n + i] / cntA[j] : null;
          return {
            idx: g.idx, away: g.away, home: g.home,
            home_top: ph, away_top: pa,
            swing: ok ? ph - pa : null,          // + means a home win helps
            root_for: ok ? (ph >= pa ? g.home : g.away) : null,
            n_home: cntH[j], n_away: cntA[j]
          };
        });
      });
    }
    return { sims: sims, topN: topN, open: m, by_name: out, leverage: leverage };
  }

  // Everyone is settled once nothing is open: top-8 is 1 or 0 (ties share).
  function settle(model, topN) {
    topN = topN || TOP_N;
    var out = {};
    var st = model.standings;
    st.forEach(function (e) {
      var above = st.filter(function (o) { return o.rank < e.rank; }).length;
      var tied = st.filter(function (o) { return o.rank === e.rank; }).length;
      out[e.name] = { top: above < topN ? Math.min(1, (topN - above) / tied) : 0, win: e.rank === 1 ? 1 / tied : 0, exp_rank: e.rank + (tied - 1) / 2 };
    });
    return { sims: 0, topN: topN, open: 0, by_name: out };
  }

  // ---------- season to date ----------
  // Pay line confirmed by Mike's week 1 results email: places 1..8.
  var PAYOUTS = [130, 110, 90, 65, 40, 30, 25, 20];

  // Money for one finished week, by name. Entries that share a rank split the
  // pooled money for the places they cover: two tied for 7th get (25 + 20) / 2.
  function payouts(standings, payline) {
    payline = payline || PAYOUTS;
    var groups = {};
    standings.forEach(function (e) { (groups[e.rank] = groups[e.rank] || []).push(e); });
    var out = {};
    Object.keys(groups).forEach(function (r) {
      var g = groups[r], first = parseInt(r, 10) - 1, pool = 0;
      for (var i = 0; i < g.length; i++) pool += payline[first + i] || 0;
      g.forEach(function (e) { out[e.name] = pool / g.length; });
    });
    return out;
  }

  // Fold weekly models (from buildWeek) into season standings. A finished week
  // is final and pays; an unfinished week counts its live points, but top-8
  // finishes, wins and money only accrue once the week is final. Entries
  // missing from a week's sheet simply don't accrue that week.
  // Season rank = total points, then top-8 finishes, then best week (assumed:
  // the pool's official prize is weekly).
  function buildSeason(models, opts) {
    opts = opts || {};
    var topN = opts.topN || TOP_N;
    var weeks = models.slice().sort(function (a, b) { return a.week - b.week; });
    var by = {};
    weeks.forEach(function (m) {
      var money = m.all_final ? payouts(m.standings, opts.payline) : {};
      m.standings.forEach(function (e) {
        var s = by[e.name];
        if (!s) s = by[e.name] = { name: e.name, weeks: {}, total: 0, live_pts: 0, played: 0, top8: 0, wins: 0, best: null, best_week: null, rank_sum: 0, money: 0 };
        var top = e.rank <= topN;
        var w = { week: m.week, pts: e.live, rank: e.rank, tied: e.tied, top8: top, final: m.all_final, money: money[e.name] || 0 };
        s.weeks[m.week] = w;
        s.total += e.live; s.played += 1; s.rank_sum += e.rank;
        if (m.all_final) {
          if (top) s.top8 += 1;
          if (e.rank === 1) s.wins += 1;
          s.money += w.money;
        } else s.live_pts += e.live;
        if (s.best == null || e.live > s.best) { s.best = e.live; s.best_week = m.week; }
      });
    });
    var entries = Object.keys(by).map(function (k) {
      var s = by[k];
      s.avg_finish = s.played ? s.rank_sum / s.played : null;
      s.per_week = weeks.map(function (m) { return s.weeks[m.week] || null; });
      return s;
    });
    var standings = entries.sort(function (a, b) {
      if (b.total !== a.total) return b.total - a.total;
      if (b.top8 !== a.top8) return b.top8 - a.top8;
      if ((b.best || 0) !== (a.best || 0)) return (b.best || 0) - (a.best || 0);
      return a.name.localeCompare(b.name);
    });
    var same = function (a, b) { return a.total === b.total && a.top8 === b.top8 && (a.best || 0) === (b.best || 0); };
    var rank = 0;
    standings.forEach(function (s, i) {
      if (!(i > 0 && same(standings[i - 1], s))) rank = i + 1;
      s.rank = rank;
    });
    standings.forEach(function (s, i) {
      var nb = standings[i - 1], nx = standings[i + 1];
      s.tied = (nb && nb.rank === s.rank) || (nx && nx.rank === s.rank) || false;
    });
    return {
      season: weeks.length ? weeks[0].season : null,
      weeks: weeks.map(function (m) {
        return { week: m.week, final: m.all_final, n_final: m.n_final, n_live: m.n_live, n_games: m.n_games, entries: m.entries.length, fetched_at: m.fetched_at };
      }),
      standings: standings,
      n_final_weeks: weeks.filter(function (m) { return m.all_final; }).length,
      in_progress: weeks.filter(function (m) { return !m.all_final; }).map(function (m) { return m.week; })
    };
  }

  // ---------- per-person season stats (the Crew) ----------
  // Everything here is derived from the same weekly models buildSeason eats, so
  // the Stats tab sharpens on its own as weeks get ingested. Only the fields a
  // finished game can settle look at results: a pending pick counts toward the
  // pick tallies (what they *did*) but never toward a record or a hit rate.
  //
  // A tie counts as a miss throughout, matching the scoring rule (a tied NFL
  // game pays nobody), but is tracked separately so a T shows up in a record.

  function rate(hit, n) { return n ? hit / n : null; }

  // One person's season, folded out of the weekly models.
  function crewStatsFor(name, weeks) {
    var key = String(name || "").toLowerCase().replace(/\s+/g, " ").trim();
    var teams = {};                 // abbr -> { team, picks, w, l, t }
    var timeline = [];              // every pick, chronological, for the streak
    var weeksPlayed = [], nPicks = 0, correct = 0, wrong = 0, ties = 0, decided = 0;
    var consSum = 0, consN = 0;
    var lockN = 0, lockHit = 0, dogN = 0, dogHit = 0;
    var upsetN = 0, upsetHit = 0, upsetTaken = 0;
    var homeN = 0, awayN = 0, sidedN = 0;
    var mnfSum = 0, mnfN = 0, mnfBest = null;
    var best = null, bestWeek = null, worst = null, worstWeek = null;
    var bestF = null, bestFWeek = null, worstF = null, worstFWeek = null, weeksFinal = 0, total = 0;

    weeks.forEach(function (m) {
      var entry = null;
      m.entries.forEach(function (e) {
        if (String(e.name || "").toLowerCase().replace(/\s+/g, " ").trim() === key) entry = e;
      });
      if (!entry) return;           // not in that week's sheet — the week simply doesn't accrue
      weeksPlayed.push(m.week);

      // Confidence runs 1..n_games, so the lock is the top number on this slate.
      var top = m.n_games || m.games.length;

      if (best == null || entry.live > best) { best = entry.live; bestWeek = m.week; }
      if (worst == null || entry.live < worst) { worst = entry.live; worstWeek = m.week; }
      // Best/worst *of finished weeks*. A week in progress is a handful of
      // points by definition, so it would own "worst week" every Thursday and
      // make the best-to-worst spread meaningless.
      if (m.all_final) {
        weeksFinal += 1;
        total += entry.live;
        if (bestF == null || entry.live > bestF) { bestF = entry.live; bestFWeek = m.week; }
        if (worstF == null || entry.live < worstF) { worstF = entry.live; worstFWeek = m.week; }
      }
      if (entry.mnf_diff != null) {
        mnfSum += entry.mnf_diff; mnfN += 1;
        if (mnfBest == null || entry.mnf_diff < mnfBest) mnfBest = entry.mnf_diff;
      }

      m.games.forEach(function (g) {
        var c = entry.cells[g.idx];
        if (!c || !c.pick) return;
        nPicks += 1;

        var t = teams[c.pick] || (teams[c.pick] = { team: c.pick, picks: 0, w: 0, l: 0, t: 0 });
        t.picks += 1;

        // which side of this game they took, and what share of the pool was there
        var side = c.pick === g.away ? g.pool.away : c.pick === g.home ? g.pool.home : null;
        var sidePct = side ? side.pct : null;
        if (side) {
          sidedN += 1;
          if (c.pick === g.home) homeN += 1; else awayN += 1;
        }
        if (sidePct != null) { consSum += sidePct; consN += 1; }

        var isUpset = sidePct != null && sidePct <= UPSET_MAX_PCT;
        if (isUpset) upsetTaken += 1;

        var hit = c.state === "win";
        var settled = c.state === "win" || c.state === "loss" || c.state === "tie";
        if (settled) {
          decided += 1;
          if (c.state === "win") { correct += 1; t.w += 1; }
          else if (c.state === "tie") { ties += 1; wrong += 1; t.t += 1; }
          else { wrong += 1; t.l += 1; }
          if (c.pts === top) { lockN += 1; if (hit) lockHit += 1; }
          if (c.pts === 1) { dogN += 1; if (hit) dogHit += 1; }
          if (isUpset) { upsetN += 1; if (hit) upsetHit += 1; }
          timeline.push({ week: m.week, kickoff: g.kickoff || "", idx: g.idx, hit: hit, pick: c.pick, pts: c.pts });
        }
      });
    });

    // Streak: consecutive hits (or misses) in kickoff order, ending at the most
    // recent settled game. Chronological across weeks, not by sheet order.
    timeline.sort(function (a, b) {
      if (a.week !== b.week) return a.week - b.week;
      if (a.kickoff !== b.kickoff) return a.kickoff < b.kickoff ? -1 : 1;
      return a.idx - b.idx;
    });
    var streak = null;
    if (timeline.length) {
      var lastHit = timeline[timeline.length - 1].hit, len = 0;
      for (var i = timeline.length - 1; i >= 0; i--) {
        if (timeline[i].hit !== lastHit) break;
        len += 1;
      }
      streak = { kind: lastHit ? "W" : "L", len: len, label: (lastHit ? "W" : "L") + len };
    }

    var teamList = Object.keys(teams).map(function (k) {
      var t = teams[k];
      t.decided = t.w + t.l + t.t;
      t.win_pct = t.decided ? t.w / t.decided : null;
      t.record = t.w + "-" + t.l + (t.t ? "-" + t.t : "");
      return t;
    });
    var byPicks = teamList.slice().sort(function (a, b) { return b.picks - a.picks || a.team.localeCompare(b.team); });
    // A team they have picked repeatedly and never lost with. "Never lost"
    // needs volume to mean anything, so one pick doesn't qualify.
    var lossFree = teamList.filter(function (t) { return t.decided >= 3 && t.l === 0 && t.t === 0; })
      .sort(function (a, b) { return b.w - a.w || a.team.localeCompare(b.team); });

    return {
      name: name,
      weeks_played: weeksPlayed.length,
      weeks_final: weeksFinal,
      weeks: weeksPlayed,
      total: total,                   // points from finished weeks only
      picks: nPicks,
      decided: decided,
      correct: correct, wrong: wrong, ties: ties,
      hit_rate: rate(correct, decided),

      teams: byPicks,
      most_picked: byPicks.slice(0, 5),
      least_picked: byPicks.slice().reverse().slice(0, 5),
      n_teams: teamList.length,
      loss_free: lossFree,
      best_team: teamList.slice().sort(function (a, b) {
        return (b.w - b.l) - (a.w - a.l) || b.decided - a.decided || a.team.localeCompare(b.team);
      })[0] || null,
      worst_team: teamList.slice().sort(function (a, b) {
        return (a.w - a.l) - (b.w - b.l) || b.decided - a.decided || a.team.localeCompare(b.team);
      })[0] || null,

      // lower = more willing to buck the pool; higher = rides the chalk
      consensus: consN ? consSum / consN : null,
      consensus_n: consN,

      locks: { n: lockN, hit: lockHit, rate: rate(lockHit, lockN) },
      dogs: { n: dogN, hit: dogHit, rate: rate(dogHit, dogN) },
      lock_dog_gap: lockN && dogN ? (lockHit / lockN) - (dogHit / dogN) : null,

      best: best, best_week: bestWeek,
      worst: worst, worst_week: worstWeek,
      spread: best != null && worst != null ? best - worst : null,
      // finished weeks only — these are the ones worth comparing
      best_final: bestF, best_final_week: bestFWeek,
      worst_final: worstF, worst_final_week: worstFWeek,
      spread_final: bestF != null && worstF != null ? bestF - worstF : null,

      streak: streak,

      mnf: { n: mnfN, avg_diff: mnfN ? mnfSum / mnfN : null, best: mnfBest },

      upset: { taken: upsetTaken, n: upsetN, hit: upsetHit, rate: rate(upsetHit, upsetN), share: rate(upsetTaken, nPicks) },

      home: { n: homeN, pct: rate(homeN, sidedN) },
      away: { n: awayN, pct: rate(awayN, sidedN) }
    };
  }

  // The whole pool's hit rates, so a Crew number has something real to be
  // judged against rather than only the other seven.
  function poolBaseline(weeks) {
    var decided = 0, hit = 0, upTaken = 0, upDecided = 0, upHit = 0, consSum = 0, consN = 0;
    weeks.forEach(function (m) {
      m.entries.forEach(function (e) {
        m.games.forEach(function (g) {
          var c = e.cells[g.idx];
          if (!c || !c.pick) return;
          var side = c.pick === g.away ? g.pool.away : c.pick === g.home ? g.pool.home : null;
          var settled = c.state === "win" || c.state === "loss" || c.state === "tie";
          if (side) { consSum += side.pct; consN += 1; }
          if (settled) { decided += 1; if (c.state === "win") hit += 1; }
          if (side && side.pct <= UPSET_MAX_PCT) {
            upTaken += 1;
            if (settled) { upDecided += 1; if (c.state === "win") upHit += 1; }
          }
        });
      });
    });
    return {
      decided: decided, hit: hit, hit_rate: rate(hit, decided),
      consensus: consN ? consSum / consN : null,
      upset: { taken: upTaken, n: upDecided, hit: upHit, rate: rate(upHit, upDecided) }
    };
  }

  // Season stats for a named group (the Crew), plus their rankings against each
  // other on the comparative measures an archetype can lean on.
  function buildCrewStats(models, names) {
    var weeks = models.slice().sort(function (a, b) { return a.week - b.week; });
    var roster = (names || []).slice();
    var list = roster.map(function (n) { return crewStatsFor(n, weeks); });
    var present = list.filter(function (s) { return s.weeks_played > 0; });

    // Team loyalty: picking a team 13 times only stands out if the rest of the
    // Crew didn't. Measured against the Crew's average count for that same team.
    var teamPicks = {};
    present.forEach(function (s) {
      s.teams.forEach(function (t) { (teamPicks[t.team] = teamPicks[t.team] || {})[s.name] = t.picks; });
    });
    present.forEach(function (s) {
      var best = null;
      s.teams.forEach(function (t) {
        if (t.picks < 4) return;
        var others = present.filter(function (o) { return o.name !== s.name; });
        if (!others.length) return;
        var mean = others.reduce(function (a, o) { return a + ((teamPicks[t.team] || {})[o.name] || 0); }, 0) / others.length;
        var top = Math.max.apply(null, others.map(function (o) { return (teamPicks[t.team] || {})[o.name] || 0; }));
        var edge = t.picks - mean;
        if (!best || edge > best.edge) best = { team: t.team, picks: t.picks, record: t.record, crew_mean: mean, crew_max: top, edge: edge };
      });
      s.loyalty = best;
    });

    // rank 1 = most contrarian (lowest average pool share behind their picks)
    rankBy(present, "consensus", 1, "contrarian_rank");
    rankBy(present, "consensus", -1, "chalk_rank");
    rankBy(present, function (s) { return s.locks.rate; }, -1, "lock_rank");
    rankBy(present, function (s) { return s.dogs.rate; }, -1, "dog_rank");
    rankBy(present, function (s) { return s.upset.rate; }, -1, "upset_rank");
    rankBy(present, function (s) { return s.upset.share; }, -1, "upset_share_rank");
    rankBy(present, function (s) { return s.mnf.avg_diff; }, 1, "mnf_rank");
    rankBy(present, "hit_rate", -1, "hit_rank");
    rankBy(present, "spread_final", -1, "spread_rank");
    rankBy(present, function (s) { return s.home.pct; }, -1, "home_rank");
    rankBy(present, "best_final", -1, "best_rank");
    rankBy(present, "worst_final", -1, "worst_rank");
    rankBy(present, "total", -1, "points_rank");
    rankBy(present, "lock_dog_gap", -1, "lock_dog_rank");
    rankBy(present, function (s) { return s.loyalty ? s.loyalty.edge : null; }, -1, "loyalty_rank");

    var by = {};
    list.forEach(function (s) { by[s.name] = s; });
    return {
      season: weeks.length ? weeks[0].season : null,
      weeks: weeks.map(function (m) { return m.week; }),
      final_weeks: weeks.filter(function (m) { return m.all_final; }).map(function (m) { return m.week; }),
      in_progress: weeks.filter(function (m) { return !m.all_final; }).map(function (m) { return m.week; }),
      names: roster,
      list: list,
      by_name: by,
      n: present.length,
      pool: poolBaseline(weeks),
      missing: list.filter(function (s) { return !s.weeks_played; }).map(function (s) { return s.name; }),
      upset_max_pct: UPSET_MAX_PCT
    };
  }

  // Competition ranking on one measure; nulls rank last and get no rank.
  function rankBy(list, get, dir, field) {
    var f = typeof get === "function" ? get : function (s) { return s[get]; };
    var vals = list.filter(function (s) { return f(s) != null; })
      .sort(function (a, b) { return dir * (f(a) - f(b)) || a.name.localeCompare(b.name); });
    var rank = 0;
    vals.forEach(function (s, i) {
      if (!(i > 0 && f(vals[i - 1]) === f(s))) rank = i + 1;
      s[field] = rank;
    });
    list.forEach(function (s) { if (f(s) == null) s[field] = null; });
  }

  // ---------- archetypes ----------
  // One label per Crew member, each grounded in a number the stats above
  // actually computed. Three rules keep it honest:
  //
  //   1. A claim is only offered when the person genuinely leads (or trails)
  //      the Crew on that measure, and only when the gates for that archetype
  //      hold — "The Riverboat Gambler" has to actually gamble, not just miss
  //      locks, or the chalkiest player in the Crew ends up wearing it.
  //   2. Claims are scored in standard deviations of the Crew's own spread on
  //      that measure, so a 3.8-point lead in home-team share and a 1.3-point
  //      lead in pool share compete on equal terms. Leading by a rounding error
  //      scores near zero and loses to a real outlier elsewhere.
  //   3. The strongest surviving claim in the whole Crew is awarded first, and
  //      both the label and the person leave the board. Nobody gets a nickname
  //      somebody else owns more.
  //
  // Everything is recomputed from the ingested weeks, so labels move as the
  // season goes.

  var ARCHETYPES = {
    homer:      { title: "The Homer",             blurb: "Rides one team far harder than the rest of the Crew." },
    chalk:      { title: "Mr. Chalk",             blurb: "Where the pool goes, they go — and they almost never take the unloved side." },
    upset:      { title: "The Upset Artist",      blurb: "Takes the side nobody wants more than anyone, and makes it pay." },
    contrarian: { title: "The Contrarian",        blurb: "Picks the least popular sides in the Crew." },
    sharpshoot: { title: "The Sharpshooter",      blurb: "Best strike rate in the Crew on the picks nobody else believed in." },
    ice:        { title: "Ice in the Veins",      blurb: "Best max-confidence accuracy in the Crew — the big number never shakes." },
    riverboat:  { title: "The Riverboat Gambler", blurb: "Gambles plenty and keeps dropping the stack on the big one." },
    closer:     { title: "The Closer",            blurb: "Sharpest Monday-night tiebreaker in the Crew." },
    wildguess:  { title: "The Wild Guess",        blurb: "Furthest from the Monday-night total in the Crew, week after week." },
    feast:      { title: "Feast or Famine",       blurb: "Widest gap in the Crew between a big week and a bad one." },
    rock:       { title: "The Rock",              blurb: "Narrowest best-to-worst range in the Crew — the same score shows up every week." },
    homefield:  { title: "Home Field Advantage",  blurb: "Takes the home team more often than anyone in the Crew." },
    roadie:     { title: "The Road Warrior",      blurb: "Takes the road team more often than anyone in the Crew." },
    sniper:     { title: "The Sniper",            blurb: "Best overall pick accuracy in the Crew." },
    dogwhisper: { title: "The Dog Whisperer",     blurb: "Best in the Crew on the one-point throwaway pick." },
    flatline:   { title: "The Flat Liner",        blurb: "Confidence ranking carries almost no information — the throwaway hits about as often as the lock." },
    inverted:   { title: "Backwards Confidence",  blurb: "The one-point throwaway lands more often than the max-confidence lock." },
    ceiling:    { title: "The Ceiling Raiser",    blurb: "Owns the Crew's single biggest week." },
    allergic:   { title: "Allergic to One Team",  blurb: "Keeps going back to a team that keeps costing them points." },
    lottery:    { title: "The Lottery Ticket",    blurb: "Buys upsets by the handful and cashes fewer of them than the pool does." },
    locksmith:  { title: "The Locksmith",         blurb: "Never loses with a particular team — and keeps going back to the well." },
    grinder:    { title: "The Grinder",           blurb: "No single extreme in the Crew — just shows up and scores." },
    absent:     { title: "Not in a Sheet Yet",    blurb: "No picks ingested for this season." }
  };

  // How far outside the ordinary is one person's value on one measure?
  // Returns null unless they actually hold the end of the Crew asked for.
  //   margin    = gap to the first person with a different value, in sd
  //   extremity = distance from the Crew mean, in sd
  // strength takes the larger of margin and a discounted extremity: owning a
  // measure outright is the strongest kind of claim, but being a long way from
  // the pack still counts when two people tie for the end of it.
  function crewMeasure(list, get) {
    var vals = list.filter(function (s) { return get(s) != null; });
    if (vals.length < 2) return null;
    var xs = vals.map(get);
    var mean = xs.reduce(function (a, b) { return a + b; }, 0) / xs.length;
    var sd = Math.sqrt(xs.reduce(function (a, x) { return a + Math.pow(x - mean, 2); }, 0) / xs.length);
    if (!(sd > 0)) return null;
    var asc = vals.slice().sort(function (a, b) { return get(a) - get(b); });
    return {
      mean: mean, sd: sd,
      lo: get(asc[0]), hi: get(asc[asc.length - 1]),
      // dir +1: the claim is "highest in the Crew"; dir -1: "lowest"
      claim: function (s, dir) {
        var v = get(s);
        if (v == null) return null;
        var end = dir > 0 ? get(asc[asc.length - 1]) : get(asc[0]);
        if (v !== end) return null;
        var runner = null;
        for (var i = 0; i < asc.length; i++) {
          var o = get(dir > 0 ? asc[asc.length - 1 - i] : asc[i]);
          if (o !== end) { runner = o; break; }
        }
        var margin = runner == null ? 0 : Math.abs(v - runner) / sd;
        var extremity = Math.abs(v - mean) / sd;
        return {
          value: v, runner: runner, mean: mean, sd: sd,
          margin: margin, extremity: extremity,
          strength: Math.max(margin, 0.6 * extremity)
        };
      }
    };
  }

  // Every label the Crew's numbers can actually support, with the evidence.
  function archetypeCandidates(stats) {
    var out = [];
    var list = stats.list.filter(function (s) { return s.weeks_played > 0; });
    if (list.length < 2) return out;
    var pool = stats.pool || {};
    var upBase = pool.upset ? pool.upset.rate : null;

    // bonus is corroboration: a second, independent number pointing the same way.
    function add(s, id, c, bonus, detail) {
      if (!c || !(c.strength > 0)) return;
      out.push({ name: s.name, id: id, strength: c.strength + (bonus || 0), evidence: c, detail: detail });
    }
    var pcs = function (x, d) { return (x * 100).toFixed(d == null ? 1 : d) + "%"; };

    var mCons  = crewMeasure(list, function (s) { return s.consensus; });
    var mHome  = crewMeasure(list, function (s) { return s.home.pct; });
    var mHit   = crewMeasure(list, function (s) { return s.decided >= 20 ? s.hit_rate : null; });
    var mLock  = crewMeasure(list, function (s) { return s.locks.n >= 5 ? s.locks.rate : null; });
    var mDog   = crewMeasure(list, function (s) { return s.dogs.n >= 5 ? s.dogs.rate : null; });
    var mGap   = crewMeasure(list, function (s) { return s.locks.n >= 5 && s.dogs.n >= 5 ? s.lock_dog_gap : null; });
    var mMnf   = crewMeasure(list, function (s) { return s.mnf.n >= 3 ? s.mnf.avg_diff : null; });
    var mUpVol = crewMeasure(list, function (s) { return s.picks >= 20 ? s.upset.share : null; });
    var mUpHit = crewMeasure(list, function (s) { return s.upset.n >= 8 ? s.upset.rate : null; });
    var mSpread= crewMeasure(list, function (s) { return s.weeks_final >= 3 ? s.spread_final : null; });
    var mBest  = crewMeasure(list, function (s) { return s.best_final; });
    var mLoyal = crewMeasure(list, function (s) { return s.loyalty ? s.loyalty.edge : null; });
    var mFree  = crewMeasure(list, function (s) { return s.loss_free.length ? s.loss_free[0].w : null; });

    list.forEach(function (s) {
      var c;

      // --- Mr. Chalk: highest average pool share behind their picks. Corroborated
      // when they also take the fewest upset picks in the Crew.
      if (mCons) {
        c = mCons.claim(s, 1);
        if (c) add(s, "chalk", c, s.upset_share_rank === list.length ? 0.3 : 0,
          "average pool share behind their picks is " + pcs(s.consensus) + ", the highest in the Crew (Crew range " +
          pcs(mCons.lo) + "–" + pcs(mCons.hi) + ")" +
          (s.upset_share_rank === list.length
            ? "; " + (s.upset.taken ? "only " + s.upset.taken + " upset pick" + (s.upset.taken === 1 ? "" : "s") : "not one upset pick") +
              " all season, fewest in the Crew"
            : ""));
        c = mCons.claim(s, -1);
        if (c) add(s, "contrarian", c, 0,
          "average pool share behind their picks is " + pcs(s.consensus) + ", the lowest in the Crew (Crew range " +
          pcs(mCons.lo) + "–" + pcs(mCons.hi) + ")");
      }

      // --- Home / road lean
      if (mHome) {
        c = mHome.claim(s, 1);
        if (c) add(s, "homefield", c, 0,
          "took the home team on " + pcs(s.home.pct) + " of their picks (" + s.home.n + " of " + (s.home.n + s.away.n) +
          ") — highest in the Crew, against a Crew average of " + pcs(mHome.mean));
        c = mHome.claim(s, -1);
        if (c) add(s, "roadie", c, 0,
          "took the road team on " + pcs(s.away.pct) + " of their picks (" + s.away.n + " of " + (s.home.n + s.away.n) +
          ") — highest in the Crew, against a Crew average of " + pcs(1 - mHome.mean));
      }

      // --- Overall accuracy. Corroborated when they also lead the Crew in points.
      if (mHit) {
        c = mHit.claim(s, 1);
        if (c) add(s, "sniper", c, s.points_rank === 1 ? 0.25 : 0,
          "correct on " + s.correct + " of " + s.decided + " settled picks (" + pcs(s.hit_rate) +
          "), best in the Crew and " + ((s.hit_rate - pool.hit_rate) * 100).toFixed(1) + " points better than the pool at large" +
          (s.points_rank === 1 ? "; also leads the Crew with " + s.total + " points" : ""));
      }

      // --- Locks (max confidence points that week)
      if (mLock) {
        c = mLock.claim(s, 1);
        if (c) add(s, "ice", c, s.hit_rank <= 2 ? 0.2 : 0,
          "hit " + s.locks.hit + " of " + s.locks.n + " max-confidence locks (" + pcs(s.locks.rate, 0) +
          "), best in the Crew" + (c.runner != null ? " (next best " + pcs(c.runner, 0) + ")" : ""));
        // The gambler label needs actual gambling behind it: worst lock accuracy
        // while still taking upset picks at an above-median rate.
        c = mLock.claim(s, -1);
        if (c && s.upset_share_rank != null && s.upset_share_rank <= Math.ceil(list.length / 2))
          add(s, "riverboat", c, 0,
            "hit only " + s.locks.hit + " of " + s.locks.n + " max-confidence locks (" + pcs(s.locks.rate, 0) +
            "), worst in the Crew, and still took " + s.upset.taken + " upset picks (" + pcs(s.upset.share) + " of their picks)");
      }

      // --- The one-point throwaway
      if (mDog) {
        c = mDog.claim(s, 1);
        if (c) add(s, "dogwhisper", c, 0,
          "hit " + s.dogs.hit + " of " + s.dogs.n + " one-point throwaway picks (" + pcs(s.dogs.rate, 0) + "), best in the Crew");
      }

      // --- Confidence ranking that carries no information. "Flat" means the gap
      // is actually near zero, not merely the Crew's lowest: a gap of -20 is a
      // different (and better) story, so it gets its own label.
      if (mGap) {
        c = mGap.claim(s, -1);
        if (c && Math.abs(s.lock_dog_gap) <= 0.15) add(s, "flatline", c, 0,
          "locks hit " + pcs(s.locks.rate, 0) + " and one-point throwaways hit " + pcs(s.dogs.rate, 0) +
          " — a gap of just " + (s.lock_dog_gap * 100).toFixed(1) + " points, against a Crew average of " + (mGap.mean * 100).toFixed(1));
        if (c && s.lock_dog_gap < -0.1) add(s, "inverted", c, 0,
          "one-point throwaways hit " + pcs(s.dogs.rate, 0) + " while max-confidence locks hit only " + pcs(s.locks.rate, 0) +
          " — the confidence ranking is upside down, by " + Math.abs(s.lock_dog_gap * 100).toFixed(1) + " points");
      }

      // --- Monday-night tiebreaker, both ends
      if (mMnf) {
        c = mMnf.claim(s, -1);
        if (c) add(s, "closer", c, 0,
          "Monday-night total off by " + s.mnf.avg_diff.toFixed(1) + " points a week over " + s.mnf.n +
          " weeks — closest in the Crew, against a Crew average of " + mMnf.mean.toFixed(1));
        c = mMnf.claim(s, 1);
        if (c) add(s, "wildguess", c, 0,
          "Monday-night total off by " + s.mnf.avg_diff.toFixed(1) + " points a week over " + s.mnf.n +
          " weeks — furthest off in the Crew, against a Crew average of " + mMnf.mean.toFixed(1) +
          (c.runner != null ? " and " + c.runner.toFixed(1) + " for the next-worst" : ""));
      }

      // --- Upsets: volume, conversion, and volume without conversion
      if (mUpVol) {
        c = mUpVol.claim(s, 1);
        if (c && upBase != null && s.upset.rate != null && s.upset.rate >= upBase)
          add(s, "upset", c, s.upset_rank <= 3 ? 0.2 : 0,
            "took " + s.upset.taken + " upset picks (" + pcs(s.upset.share) + " of their picks, most in the Crew) and still won " +
            s.upset.hit + " of the " + s.upset.n + " that finished (" + pcs(s.upset.rate, 0) + "), against " + pcs(upBase, 0) + " for the pool");
        if (c && upBase != null && s.upset.rate != null && s.upset.rate < upBase)
          add(s, "lottery", c, 0,
            "took " + s.upset.taken + " upset picks (" + pcs(s.upset.share) + " of their picks, most in the Crew) but cashed only " +
            s.upset.hit + " of " + s.upset.n + " (" + pcs(s.upset.rate, 0) + "), below the pool's " + pcs(upBase, 0));
      }
      if (mUpHit) {
        c = mUpHit.claim(s, 1);
        if (c) add(s, "sharpshoot", c, 0,
          "won " + s.upset.hit + " of " + s.upset.n + " upset picks (" + pcs(s.upset.rate, 0) +
          ") — best in the Crew, where the pool as a whole hits " + pcs(upBase, 0));
      }

      // --- Week-to-week shape (finished weeks only)
      if (mSpread) {
        c = mSpread.claim(s, 1);
        if (c) add(s, "feast", c, 0,
          "best week " + s.best_final + " (W" + s.best_final_week + "), worst " + s.worst_final + " (W" + s.worst_final_week +
          ") — a " + s.spread_final + "-point range across " + s.weeks_final + " finished weeks, widest in the Crew");
        c = mSpread.claim(s, -1);
        if (c) add(s, "rock", c, 0,
          "every finished week between " + s.worst_final + " (W" + s.worst_final_week + ") and " + s.best_final +
          " (W" + s.best_final_week + ") — a " + s.spread_final + "-point range, narrowest in the Crew (widest is " + mSpread.hi + ")");
      }

      // --- The Crew's single biggest week
      if (mBest) {
        c = mBest.claim(s, 1);
        if (c) add(s, "ceiling", c, 0,
          "the Crew's single biggest week: " + s.best_final + " points in Week " + s.best_final_week +
          (c.runner != null ? ", clear of the next-best " + c.runner : ""));
      }

      // --- Team loyalty, for and against
      if (mLoyal && s.loyalty) {
        c = mLoyal.claim(s, 1);
        if (c) add(s, "homer", c, 0,
          "picked " + s.loyalty.team + " " + s.loyalty.picks + "× (" + s.loyalty.record + ") — the Crew averages " +
          s.loyalty.crew_mean.toFixed(1) + " picks on " + s.loyalty.team + ", the biggest one-team lean in the Crew");
      }
      if (mFree && s.loss_free.length) {
        c = mFree.claim(s, 1);
        var lf = s.loss_free[0];
        if (c) add(s, "locksmith", c, s.loss_free.length > 1 ? 0.2 : 0,
          "has never lost a settled pick on " + lf.team + ": " + lf.record + " in " + lf.decided +
          (lf.picks > lf.decided ? " that have finished (" + lf.picks + " taken)" : " tries") +
          (s.loss_free.length > 1 ? ", one of " + s.loss_free.length + " teams they are unbeaten with (" +
            s.loss_free.map(function (t) { return t.team + " " + t.record; }).join(", ") + ")" : ""));
      }

      // --- A team they keep picking that keeps losing
      var sore = null;
      s.teams.forEach(function (t) {
        if (t.decided < 4 || t.w >= t.l) return;
        if (!sore || (t.l - t.w) > (sore.l - sore.w)) sore = t;
      });
      if (sore) out.push({
        name: s.name, id: "allergic",
        strength: 0.4 + (sore.l - sore.w) / 10,
        evidence: { value: sore.l - sore.w, margin: null, extremity: null, strength: 0.4 + (sore.l - sore.w) / 10 },
        detail: "went " + sore.record + " picking " + sore.team + " and kept going back to it"
      });
    });

    return out;
  }

  // Greedy by strength: the single most extreme true claim in the Crew is
  // assigned first, then the next, each label and person used once.
  function assignArchetypes(stats) {
    var cands = archetypeCandidates(stats)
      .sort(function (a, b) { return b.strength - a.strength || a.name.localeCompare(b.name) || a.id.localeCompare(b.id); });
    stats.candidates = cands;

    var out = {}, usedId = {};
    cands.forEach(function (c) {
      if (out[c.name] || usedId[c.id]) return;
      var meta = ARCHETYPES[c.id];
      out[c.name] = {
        id: c.id, title: meta.title, blurb: meta.blurb,
        detail: c.detail, strength: c.strength, evidence: c.evidence
      };
      usedId[c.id] = true;
    });

    // Nothing left unclaimed: describe them with their own honest headline.
    stats.list.forEach(function (s) {
      if (out[s.name]) return;
      var id = s.weeks_played ? "grinder" : "absent";
      var meta = ARCHETYPES[id];
      var detail = "";
      if (s.weeks_played && s.hit_rate != null) {
        detail = "correct on " + s.correct + " of " + s.decided + " settled picks (" + (s.hit_rate * 100).toFixed(1) + "%)" +
          (s.weeks_final
            ? ", best week " + s.best_final + " (W" + s.best_final_week + "), " + s.total + " points over " +
              s.weeks_final + " finished week" + (s.weeks_final === 1 ? "" : "s")
            : ", no week finished yet");
      } else if (s.weeks_played) {
        detail = s.weeks_played + " week(s) in the sheet, nothing settled yet";
      }
      out[s.name] = { id: id, title: meta.title, blurb: meta.blurb, detail: detail, strength: 0, evidence: null };
    });

    stats.list.forEach(function (s) { s.archetype = out[s.name]; });
    stats.archetypes = out;
    return out;
  }

  // ---------- season Monte Carlo: who finishes last ----------
  // Regular season length; future weeks are (REG_SEASON_WEEKS - latest loaded week).
  var REG_SEASON_WEEKS = 18;

  // Each run: season total = finished-week points
  //   + the in-progress week(s) played out game by game from ESPN win probability
  //     (same draw as simulate(): live model in-game, moneyline before, 50/50 if none)
  //   + one bootstrapped score per future week, drawn from every entry's score in
  //     every finished week (everyone pooled, i.e. equal skill assumed).
  // Last place = lowest total; ties split. opts.group names get a second number:
  // chance of finishing last within that group.
  function simulateSeason(season, models, opts) {
    opts = opts || {};
    var sims = opts.sims || 3000;
    var rand = mulberry32(opts.seed || 20260919);
    var totalWeeks = opts.totalWeeks || REG_SEASON_WEEKS;
    var names = season.standings.map(function (e) { return e.name; }), n = names.length;
    var idx = {};
    names.forEach(function (nm, i) { idx[nm] = i; });

    var banked = new Float64Array(n);
    season.standings.forEach(function (e, i) {
      e.per_week.forEach(function (w) { if (w && w.final) banked[i] += w.pts; });
    });

    var pool = [];
    models.forEach(function (m) { if (m.all_final) m.entries.forEach(function (e) { pool.push(e.live); }); });

    var lastWeek = 0;
    models.forEach(function (m) { if (m.week > lastWeek) lastWeek = m.week; });
    var future = Math.max(0, totalWeeks - lastWeek);

    var openWeeks = models.filter(function (m) { return !m.all_final; }).map(function (m) {
      var open = m.games.filter(function (g) { return !g.completed; });
      var pHome = new Float64Array(open.length);
      open.forEach(function (g, j) { pHome[j] = g.home_win_prob == null ? 0.5 : g.home_win_prob; });
      var rows = m.entries.filter(function (e) { return idx[e.name] != null; }).map(function (e) {
        var s = [];
        open.forEach(function (g, j) {
          var pick = e.picks[g.idx], pts = e.points[g.idx] || 0;
          if (pick === g.home) s.push([j, pts, 1]);
          else if (pick === g.away) s.push([j, pts, 0]);
        });
        return { i: idx[e.name], banked: e.banked, stake: s };
      });
      return { pHome: pHome, rows: rows, outcome: new Uint8Array(open.length) };
    });

    var group = (opts.group || []).map(function (nm) { return idx[nm]; }).filter(function (i) { return i != null; });
    var totals = new Float64Array(n);
    var last = new Float64Array(n), lastGroup = new Float64Array(n), sumTotal = new Float64Array(n);
    var i, k, w, r, s;

    for (s = 0; s < sims; s++) {
      totals.set(banked);
      for (w = 0; w < openWeeks.length; w++) {
        var ow = openWeeks[w];
        for (k = 0; k < ow.pHome.length; k++) ow.outcome[k] = rand() < ow.pHome[k] ? 1 : 0;
        for (r = 0; r < ow.rows.length; r++) {
          var row = ow.rows[r], t = row.banked, st = row.stake;
          for (k = 0; k < st.length; k++) if (ow.outcome[st[k][0]] === st[k][2]) t += st[k][1];
          totals[row.i] += t;
        }
      }
      if (future && pool.length) {
        for (i = 0; i < n; i++) for (k = 0; k < future; k++) totals[i] += pool[(rand() * pool.length) | 0];
      }
      var min = Infinity, cnt = 0;
      for (i = 0; i < n; i++) { sumTotal[i] += totals[i]; if (totals[i] < min) { min = totals[i]; cnt = 1; } else if (totals[i] === min) cnt++; }
      for (i = 0; i < n; i++) if (totals[i] === min) last[i] += 1 / cnt;
      if (group.length) {
        var gmin = Infinity, gcnt = 0;
        for (k = 0; k < group.length; k++) { var v = totals[group[k]]; if (v < gmin) { gmin = v; gcnt = 1; } else if (v === gmin) gcnt++; }
        for (k = 0; k < group.length; k++) if (totals[group[k]] === gmin) lastGroup[group[k]] += 1 / gcnt;
      }
    }

    var out = {};
    names.forEach(function (nm, j) {
      out[nm] = { last: last[j] / sims, last_group: group.indexOf(j) >= 0 ? lastGroup[j] / sims : null, exp_total: sumTotal[j] / sims };
    });
    return { sims: sims, future_weeks: future, open_weeks: openWeeks.length, sample: pool.length, total_weeks: totalWeeks, by_name: out };
  }

  return {
    TOP_N: TOP_N, PAYOUTS: PAYOUTS, REG_SEASON_WEEKS: REG_SEASON_WEEKS,
    UPSET_MAX_PCT: UPSET_MAX_PCT,
    buildWeek: buildWeek, simulate: simulate, settle: settle, gameKey: gameKey,
    payouts: payouts, buildSeason: buildSeason, simulateSeason: simulateSeason,
    buildCrewStats: buildCrewStats, assignArchetypes: assignArchetypes,
    ARCHETYPES: ARCHETYPES
  };
});
