/* TSG Pick'em — page behaviour. Loads the week's picks + results, overlays
 * live ESPN scores when the browser can reach them, and renders the three
 * views: The Crew, the game strip, and the full standings. The Season tab
 * loads every ingested week and folds them with Pool.buildSeason. */
(function () {
  "use strict";

  var SIX = ["Peter Lundquist", "Christian Massett", "Mitch Max", "Noah Thesing", "Logan Rezac", "Sam DuBois", "CJ Woda", "Logan Gacke"];
  var ME = "Peter Lundquist";
  var SIMS = 5000;
  var SEASON_SIMS = 3000;              // race-to-last Monte Carlo
  var VIEWS = ["week", "season", "stats"];
  var VIEW_KEY = "tsg.view";           // localStorage: last tab
  var WHO_KEY = "tsg.statsWho";        // localStorage: last Crew member on the Stats tab
  var SEASON_TTL = 60e3;               // re-read the committed season files at most this often
  var UPSET_MAX_PCT = Pool.UPSET_MAX_PCT;  // 40% of the pool or less; shared with the stats maths

  var $ = function (id) { return document.getElementById(id); };
  var state = {
    index: null, season: null, week: null,
    weekDoc: null, resultsDoc: null, liveDoc: null, liveError: null,
    model: null, sim: null,
    sort: { key: "rank", dir: 1 }, filter: "",
    timer: null, loading: false,
    view: "week",
    seasonDocs: null, seasonModel: null, seasonSim: null, seasonLoading: false,
    seasonSort: { key: "rank", dir: 1 },
    crewStats: null, statsWho: ME, boardSort: { key: "hit_rate", dir: -1 }
  };

  // ---------- utils ----------
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function pct(x, d) { return x == null ? "–" : (x * 100).toFixed(d == null ? 0 : d) + "%"; }
  function ordinal(n) { var v = n % 100, t = ["th", "st", "nd", "rd"]; return n + (t[(v - 20) % 10] || t[v] || t[0]); }
  function money(x) { return "$" + (x % 1 ? x.toFixed(2) : x); }
  // whole percents; a nonzero chance never rounds to "0%"
  function pctWhole(p) { return p == null ? "–" : p > 0 && p < 0.005 ? "<1%" : Math.round(p * 100) + "%"; }
  function joinNames(list) {
    return list.length <= 1 ? list.join("") : list.slice(0, -1).join(", ") + " and " + list[list.length - 1];
  }
  // Short label for a Crew member: first name, plus last initial when two share a first name (the Logans).
  function firstName(n) {
    var parts = String(n).trim().split(/\s+/), first = parts[0];
    var dup = SIX.filter(function (s) { return s.split(/\s+/)[0].toLowerCase() === first.toLowerCase(); }).length > 1;
    return dup && parts.length > 1 ? first + " " + parts[parts.length - 1][0] + "." : first;
  }
  function norm(n) { return String(n || "").toLowerCase().replace(/\s+/g, " ").trim(); }
  function isSix(name) { var k = norm(name); return SIX.some(function (s) { return norm(s) === k; }); }
  function isMe(name) { return norm(name) === norm(ME); }
  function fmtKick(iso) {
    if (!iso) return "TBD";
    var d = new Date(iso);
    if (isNaN(d)) return "TBD";
    return d.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
  }
  function fmtTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d)) return "";
    var today = new Date();
    var sameDay = d.toDateString() === today.toDateString();
    return d.toLocaleString([], sameDay ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" });
  }
  function gameLabel(g) {
    if (g.completed) return g.detail && /OT/i.test(g.detail) ? "Final/OT" : "Final";
    if (g.status === "in") return g.detail || "Live";
    if (g.status === "pre") return fmtKick(g.kickoff);
    return "No result yet";
  }
  function fetchJSON(url, opts) {
    return fetch(url + (url.indexOf("?") < 0 ? "?" : "&") + "t=" + Date.now(), opts || { cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error(url + " " + r.status); return r.json(); });
  }
  function weekFile(season, week) { return "data/" + season + "/week-" + String(week).padStart(2, "0") + ".json"; }
  function resultsFile(season, week) { return "data/" + season + "/results/week-" + String(week).padStart(2, "0") + ".json"; }

  // ---------- data ----------
  function pickResults() {
    // prefer live ESPN when it is newer / available; committed JSON otherwise
    if (state.liveDoc && state.liveDoc.games && state.liveDoc.games.length) return state.liveDoc;
    return state.resultsDoc;
  }

  function compute() {
    if (!state.weekDoc) return;
    var model = Pool.buildWeek(state.weekDoc, pickResults());
    state.model = model;
    state.sim = model.all_final ? Pool.settle(model)
      : Pool.simulate(model, { sims: SIMS, seed: 20260918 + model.week, leverage: true });
    renderAll();
    if (state.seasonDocs) computeSeason(); // the open week feeds the season view with its live points
  }

  // ---------- season ----------
  function seasonIndexFile(season) { return "data/" + season + "/index.json"; }

  // Every ingested week's picks + committed results. Cached briefly so tab
  // flips are instant; Actions pushes new results at most every 10 minutes.
  function loadSeason(season, force) {
    var docs = state.seasonDocs;
    if (docs && docs.season === season && !force && Date.now() - docs.at < SEASON_TTL) return Promise.resolve(docs);
    if (state.seasonLoading) return state.seasonLoading;
    setSpin(true);
    state.seasonLoading = fetchJSON(seasonIndexFile(season)).then(function (idx) {
      var weeks = (idx.weeks || []).slice().sort(function (a, b) { return a - b; });
      return Promise.all(weeks.map(function (w) {
        return Promise.all([fetchJSON(weekFile(season, w)), fetchJSON(resultsFile(season, w)).catch(function () { return null; })])
          .then(function (r) { return { week: w, weekDoc: r[0], resultsDoc: r[1] }; });
      }));
    }).then(function (weeks) {
      state.seasonDocs = { season: season, weeks: weeks, at: Date.now() };
      return state.seasonDocs;
    }).finally(function () { state.seasonLoading = false; setSpin(false); });
    return state.seasonLoading;
  }

  // One weekly model per ingested week, freshest results first.
  function seasonModels() {
    var docs = state.seasonDocs; if (!docs) return null;
    return docs.weeks.map(function (d) {
      // the week open in the Week tab already has the freshest (live ESPN) results
      if (state.model && docs.season === state.season && d.week === state.week) return state.model;
      return Pool.buildWeek(d.weekDoc, d.resultsDoc);
    });
  }

  function computeSeason() {
    var models = seasonModels(); if (!models) return;
    state.seasonModel = Pool.buildSeason(models);
    state.seasonSim = Pool.simulateSeason(state.seasonModel, models, { sims: SEASON_SIMS, seed: 20260919, group: SIX });
    computeCrewStats(models);
    if (state.view === "season") renderSeason();
  }

  // Same weekly models, folded per person instead of per week. Recomputed on
  // every pass, so the Stats tab moves with the live week and with each ingest.
  function computeCrewStats(models) {
    if (!models) return;
    state.crewStats = Pool.buildCrewStats(models, SIX);
    Pool.assignArchetypes(state.crewStats);
    if (state.view === "stats") renderStats();
  }

  function seasonSimFor(name) {
    var s = state.seasonSim && state.seasonSim.by_name[name];
    return s || { last: null, last_group: null, exp_total: null };
  }

  // Three panels, one visible. Season and Stats both run off the whole season's
  // files, so they share the load; only the Week tab needs the week dropdown.
  function setView(view) {
    state.view = VIEWS.indexOf(view) >= 0 ? view : "week";
    try { localStorage.setItem(VIEW_KEY, state.view); } catch (e) { /* private mode */ }
    VIEWS.forEach(function (v) {
      document.body.classList.toggle("view-" + v, state.view === v);
      $("view-" + v).hidden = state.view !== v;
      $("tab-" + v).setAttribute("aria-selected", state.view === v ? "true" : "false");
    });
    renderHeader();

    if (state.view === "week") {
      $("find").value = state.filter;
      if (state.model) renderAll();
      return;
    }
    if (state.view === "season") $("find-season").value = state.filter;
    var yr = state.season || (state.index && state.index.latest && state.index.latest.season);
    if (!yr) return;
    var have = state.view === "season" ? state.seasonModel && state.seasonModel.season === yr
      : state.crewStats && state.crewStats.season === yr;
    if (have) { if (state.view === "season") renderSeason(); else renderStats(); }
    else setStatus("Loading season " + yr + "…", null);
    loadSeason(yr).then(computeSeason).catch(function (e) { setStatus("Could not load season " + yr + ": " + e.message, "error"); });
  }

  function loadWeek(season, week) {
    state.season = season; state.week = week;
    state.loading = true; setSpin(true);
    state.weekDoc = state.resultsDoc = state.liveDoc = state.model = null;
    setStatus("Loading week " + week + "…", null);
    try { history.replaceState(null, "", "?season=" + season + "&week=" + week); } catch (e) { /* file:// */ }

    return Promise.all([
      fetchJSON(weekFile(season, week)),
      fetchJSON(resultsFile(season, week)).catch(function () { return null; })
    ]).then(function (r) {
      state.weekDoc = r[0]; state.resultsDoc = r[1];
      compute();
      return refreshLive();
    }).catch(function (e) {
      setStatus("Could not load week " + week + ": " + e.message, "error");
      $("six-grid").innerHTML = ""; $("six-tiles").innerHTML = ""; $("games").innerHTML = ""; $("standings").innerHTML = "";
    }).finally(function () { state.loading = false; setSpin(false); scheduleRefresh(); });
  }

  function refreshLive() {
    if (!state.weekDoc) return Promise.resolve();
    setSpin(true);
    var season = state.season, week = state.week;
    return ESPN.fetchLive(season, week).then(function (doc) {
      if (season !== state.season || week !== state.week) return;
      state.liveDoc = doc; state.liveError = null;
      compute();
    }).catch(function (e) {
      state.liveError = e && e.message ? e.message : String(e);
      // fall back: re-read the committed results in case Actions pushed
      return fetchJSON(resultsFile(season, week)).then(function (doc) {
        if (season !== state.season || week !== state.week) return;
        state.resultsDoc = doc; state.liveDoc = null;
        compute();
      }).catch(function () { renderStatus(); });
    }).finally(function () { setSpin(false); });
  }

  function scheduleRefresh() {
    clearTimeout(state.timer);
    var m = state.model;
    if (!m || m.all_final) return;
    var soon = m.games.some(function (g) {
      if (g.status !== "pre" || !g.kickoff) return false;
      var dt = new Date(g.kickoff) - Date.now();
      return dt > -3600e3 && dt < 20 * 60e3;
    });
    var ms = (m.n_live > 0 || soon) ? 45e3 : 5 * 60e3;
    state.timer = setTimeout(function () {
      if (document.visibilityState === "visible") refreshLive().then(scheduleRefresh);
      else scheduleRefresh();
    }, ms);
  }

  // ---------- render ----------
  function setSpin(on) { $("refresh").classList.toggle("spin", !!on); }
  function setStatus(text, cls) {
    $("status").innerHTML = '<span class="dot"></span> <span class="' + (cls || "") + '">' + esc(text) + "</span>";
  }

  function renderHeader() {
    if (state.view === "season") {
      var yr = (state.seasonModel && state.seasonModel.season) || state.season || "";
      $("title").textContent = "Season " + yr;
      document.title = "TSG Pool — Season " + yr;
    } else if (state.view === "stats") {
      $("title").textContent = "The Crew — Stats";
      document.title = "TSG Pool — Crew Stats";
    } else if (state.model) {
      $("title").textContent = "Week " + state.model.week + " · " + state.model.season;
      document.title = "TSG Pool — Week " + state.model.week;
    }
  }

  function renderStatus() {
    if (state.view === "season" || state.view === "stats") { renderSeasonStatus(); return; }
    var m = state.model; if (!m) return;
    var parts = [];
    var live = m.n_live > 0;
    parts.push('<span class="dot' + (live ? " live" : "") + '"></span>');
    if (m.all_final) parts.push("<b>Final</b> · all " + m.n_games + " games done");
    else parts.push("<b>" + m.n_final + "</b> of " + m.n_games + " final" + (live ? " · <b class='pos'>" + m.n_live + " live</b>" : ""));
    var src = pickResults();
    if (src) {
      var isLive = src === state.liveDoc;
      parts.push('<span class="dim">·</span> ' + (isLive ? '<span class="pill live">ESPN live</span>' : '<span class="pill">scores as of ' + esc(fmtTime(src.fetched_at)) + "</span>"));
      if (!isLive && state.liveError) parts.push('<span class="dim" title="' + esc(state.liveError) + '">(live feed unavailable)</span>');
    } else {
      parts.push('<span class="pill warn">no scores yet</span>');
    }
    if (m.tiebreaker && m.tiebreaker.total != null) {
      parts.push('<span class="dim">·</span> MNF total <b>' + m.tiebreaker.total + "</b>" + (m.tiebreaker.final ? "" : " (live)"));
    }
    $("status").innerHTML = parts.join(" ");
  }

  function renderAll() {
    renderHeader();
    if (state.view === "week") renderStatus();
    renderSix();
    renderRooting();
    renderGames();
    renderStandings();
  }

  // Which way should each Crew member want each open game to go, and how much
  // is it worth? Swing is the change in top-8 chance between the two outcomes,
  // in percentage points.
  // A hidden section is an undiscoverable one: outside of game day every week
  // on the site is final, so vanishing entirely means nobody ever learns this
  // exists. It rests with an explanation instead.
  function rootingRest(msg) {
    $("root-section").hidden = false;
    $("root-sub").textContent = "";
    $("root-grid").innerHTML = '<tbody><tr><td class="root-rest">' + esc(msg) + "</td></tr></tbody>";
  }

  function renderRooting() {
    var sec = $("root-section");
    var m = state.model, lev = state.sim && state.sim.leverage;
    if (!m) { sec.hidden = true; return; }
    if (m.all_final) {
      rootingRest("Every Week " + m.week + " game is final — nothing left to root for. "
        + "This fills in once a week's picks are in and games are still open, and "
        + "ranks each one by how much it swings the Crew's top-8 odds.");
      return;
    }
    if (!lev) { sec.hidden = true; return; }

    var byName = {};
    m.standings.forEach(function (e) { byName[norm(e.name)] = e; });
    var six = SIX.map(function (n) { return byName[norm(n)] || null; });
    if (!six.some(Boolean)) {
      rootingRest("Nobody from the Crew is in this week's sheet yet.");
      return;
    }

    // One row per open game, biggest Crew-wide swing first.
    var rows = {};
    six.forEach(function (e) {
      if (!e) return;
      (lev[e.name] || []).forEach(function (L) {
        if (L.swing == null) return;
        (rows[L.idx] = rows[L.idx] || { idx: L.idx, away: L.away, home: L.home, by: {} });
        rows[L.idx].by[e.name] = L;
      });
    });
    var list = Object.keys(rows).map(function (k) { return rows[k]; });
    if (!list.length) {
      rootingRest("No open game moves the Crew's odds enough to measure yet.");
      return;
    }
    list.forEach(function (r) {
      r.peak = Math.max.apply(null, Object.keys(r.by).map(function (k) { return Math.abs(r.by[k].swing); }));
      var teams = Object.keys(r.by).map(function (k) { return r.by[k].root_for; });
      r.split = teams.some(function (t) { return t !== teams[0]; });
    });
    list.sort(function (a, b) { return b.peak - a.peak; });

    sec.hidden = false;
    $("root-sub").textContent = list.length + " game" + (list.length === 1 ? "" : "s") +
      " still open · swing = points of top-8 chance between the two outcomes";

    var head = "<thead><tr><th>Game</th>" + SIX.map(function (n, i) {
      return "<th" + (six[i] && isMe(six[i].name) ? ' class="me"' : "") + ">" + esc(firstName(n)) + "</th>";
    }).join("") + "</tr></thead>";

    var body = "<tbody>" + list.map(function (r) {
      var cells = six.map(function (e) {
        if (!e) return "<td></td>";
        var L = r.by[e.name];
        if (!L) return '<td><span class="root none">–</span></td>';
        var mag = Math.abs(L.swing) * 100;
        // Under a point either way it is noise, not a rooting interest.
        if (mag < 1) return '<td><span class="root none" title="no real stake">–</span></td>';
        var tier = mag >= 15 ? " t3" : mag >= 6 ? " t2" : " t1";
        return '<td><span class="root' + tier + '" title="' + esc(L.root_for) + " is worth " +
          mag.toFixed(1) + ' points of top-8 chance">' + esc(L.root_for) +
          '<span class="sw">+' + mag.toFixed(mag < 10 ? 1 : 0) + "</span></span></td>";
      }).join("");
      return "<tr><td><span class='g-line'>" + esc(r.away) + " @ " + esc(r.home) + "</span>" +
        "<span class='g-sub'>" + (r.split ? "Crew is split" : "Crew agrees") + "</span></td>" + cells + "</tr>";
    }).join("") + "</tbody>";

    $("root-grid").innerHTML = head + body;
  }

  function simFor(name) {
    var s = state.sim && state.sim.by_name[name];
    return s || { top: null, win: null, exp_rank: null };
  }

  function renderSix() {
    var m = state.model;
    var byName = {};
    m.standings.forEach(function (e) { byName[norm(e.name)] = e; });
    var six = SIX.map(function (n) { return byName[norm(n)] || null; });
    var present = six.filter(Boolean);
    $("six-sub").textContent = present.length < SIX.length
      ? "Missing from this week's sheet: " + SIX.filter(function (n, i) { return !six[i]; }).join(", ")
      : (m.all_final ? "Final" : "Top-8 chance from " + SIMS.toLocaleString() + " sims");

    // tiles
    $("six-tiles").innerHTML = SIX.map(function (n, i) {
      var e = six[i];
      if (!e) return '<div class="tile"><div class="name">' + esc(n) + '</div><div class="dim">not in sheet</div></div>';
      var s = simFor(e.name);
      var inMoney = e.rank <= Pool.TOP_N;
      return '<div class="tile' + (isMe(e.name) ? " me" : "") + '">' +
        '<div class="name">' + esc(firstName(e.name)) + '</div>' +
        '<div class="big">' + e.live + '<small>/ ' + e.max + '</small></div>' +
        '<div class="row"><span>Rank</span><b' + (inMoney ? ' class="pos"' : "") + ">" + (e.tied ? "T" : "") + e.rank + "</b></div>" +
        '<div class="row"><span>Left</span><b>' + e.remaining + "</b></div>" +
        (s.exp_rank != null && !m.all_final ? '<div class="row"><span>Proj.</span><b>' + Math.round(s.exp_rank) + "</b></div>" : "") +
        '<div class="prob' + (s.top != null && s.top >= 0.25 ? " hot" : "") + '">Top 8 <b>' + pct(s.top, s.top != null && s.top < 0.1 && s.top > 0 ? 1 : 0) + "</b>" +
        '<div class="bar"><i style="width:' + Math.round((s.top || 0) * 100) + '%"></i></div></div>' +
        "</div>";
    }).join("");

    // picks grid
    var games = m.games.slice().sort(function (a, b) {
      return (a.kickoff || "") < (b.kickoff || "") ? -1 : (a.kickoff || "") > (b.kickoff || "") ? 1 : a.idx - b.idx;
    });
    // Confidence runs 1..n_games, so the top number scales with the slate.
    var nGames = m.n_games || games.length;
    var head = "<thead><tr><th>Game</th>" + SIX.map(function (n, i) {
      return "<th" + (six[i] && isMe(six[i].name) ? ' class="me"' : "") + ">" + esc(firstName(n)) + "</th>";
    }).join("") + "</tr></thead>";
    var body = "<tbody>" + games.map(function (g) {
      var sub;
      if (g.completed || g.status === "in") {
        sub = g.away + " " + (g.away_score == null ? "" : g.away_score) + " · " + g.home + " " + (g.home_score == null ? "" : g.home_score) + " · " + gameLabel(g);
      } else sub = gameLabel(g);
      var cells = six.map(function (e) {
        if (!e) return "<td></td>";
        var c = e.cells[g.idx];
        if (!c || !c.pick) return '<td><span class="cell pending">–</span></td>';
        // --c drives the heat shading: 0 at the throwaway pick, 1 at the lock.
        var heat = nGames > 1 ? Math.max(0, (c.pts - 1) / (nGames - 1)) : 1;
        // Upset flag: the side they picked drew 40% or less of the pool.
        var side = c.pick === g.away ? g.pool.away : c.pick === g.home ? g.pool.home : null;
        var sidePct = side ? side.pct : null;
        var isUpset = sidePct != null && sidePct <= UPSET_MAX_PCT;
        return '<td><span class="cell ' + c.state + (isUpset ? " upset" : "") + '" style="--c:' + heat.toFixed(3) +
          '" title="' + esc(c.pick) + " · " + c.pts + " points · " + esc(c.state) +
          (isUpset ? " · upset pick (" + Math.round(sidePct * 100) + "% of pool)" : "") + '">' +
          esc(c.pick) + ' <span class="p">' + c.pts + "</span></span></td>";
      }).join("");
      return "<tr><td><span class='g-line'>" + esc(g.away) + " @ " + esc(g.home) + "</span><span class='g-sub" + (g.status === "in" ? " live" : "") + "'>" + esc(sub) + "</span></td>" + cells + "</tr>";
    }).join("") + "</tbody>";
    var foot = "<tfoot>" +
      "<tr><td>Points</td>" + six.map(function (e) { return "<td>" + (e ? e.live : "") + "</td>"; }).join("") + "</tr>" +
      "<tr><td>Max</td>" + six.map(function (e) { return "<td>" + (e ? e.max : "") + "</td>"; }).join("") + "</tr>" +
      "<tr><td>Rank</td>" + six.map(function (e) { return "<td" + (e && e.rank <= Pool.TOP_N ? ' class="hot"' : "") + ">" + (e ? (e.tied ? "T" : "") + e.rank : "") + "</td>"; }).join("") + "</tr>" +
      "<tr><td>MNF</td>" + six.map(function (e) { return "<td>" + (e ? (e.mnf_total == null ? "–" : e.mnf_total) + (e.mnf_diff != null ? ' <span class="dim">±' + e.mnf_diff + "</span>" : "") : "") + "</td>"; }).join("") + "</tr>" +
      "<tr><td>Top 8</td>" + six.map(function (e) { var s = e ? simFor(e.name) : null; return "<td" + (s && s.top >= 0.25 ? ' class="hot"' : "") + ">" + (s ? pct(s.top, s.top < 0.1 && s.top > 0 ? 1 : 0) : "") + "</td>"; }).join("") + "</tr>" +
      "</tfoot>";
    $("six-grid").innerHTML = head + body + foot;
  }

  function renderGames() {
    var m = state.model;
    var games = m.games.slice().sort(function (a, b) {
      return (a.kickoff || "") < (b.kickoff || "") ? -1 : (a.kickoff || "") > (b.kickoff || "") ? 1 : a.idx - b.idx;
    });
    $("games").innerHTML = games.map(function (g) {
      var live = g.status === "in";
      var aw = g.pool.away || { count: 0, pct: 0, avg: 0 }, hm = g.pool.home || { count: 0, pct: 0, avg: 0 };
      var awayCls = g.completed ? (g.winner === g.away ? "winner" : "loser") : "";
      var homeCls = g.completed ? (g.winner === g.home ? "winner" : "loser") : "";
      var wp = "";
      if (!g.completed && g.home_win_prob != null) {
        var fav = g.home_win_prob >= 0.5 ? g.home : g.away, p = g.home_win_prob >= 0.5 ? g.home_win_prob : 1 - g.home_win_prob;
        wp = '<div class="wp">' + (live ? "Win prob" : "Line") + ": <b>" + esc(fav) + " " + pct(p) + "</b>" +
          (!live && g.odds && g.odds.details ? ' <span class="dim">(' + esc(g.odds.details) + (g.odds.over_under ? ", o/u " + g.odds.over_under : "") + ")</span>" : "") + "</div>";
      }
      var showScore = g.completed || live;
      return '<div class="card game' + (live ? " live" : "") + '">' +
        '<div class="hdr"><span class="st ' + (live ? "live" : g.completed ? "final" : "") + '">' + esc(gameLabel(g)) + "</span>" +
        (g.espn_id ? '<a href="https://www.espn.com/nfl/game/_/gameId/' + esc(g.espn_id) + '" target="_blank" rel="noopener" class="dim">ESPN ↗</a>' : "") + "</div>" +
        '<div class="teams">' +
        '<div class="tm ' + awayCls + '"><span class="ab">' + esc(g.away) + '</span><span class="nm">' + esc(g.away_name) + "</span></div>" +
        '<div class="sc">' + (showScore && g.away_score != null ? g.away_score : "") + "</div>" +
        '<div class="tm ' + homeCls + '"><span class="ab">' + esc(g.home) + '</span><span class="nm">' + esc(g.home_name) + "</span></div>" +
        '<div class="sc">' + (showScore && g.home_score != null ? g.home_score : "") + "</div>" +
        "</div>" +
        '<div class="split"><i class="a" style="width:' + Math.round(aw.pct * 100) + '%"></i><i class="h" style="width:' + Math.round(hm.pct * 100) + '%"></i></div>' +
        '<div class="split-lbl"><span><b>' + esc(g.away) + " " + pct(aw.pct) + "</b> · avg " + aw.avg.toFixed(1) + "</span><span>avg " + hm.avg.toFixed(1) + " · <b>" + esc(g.home) + " " + pct(hm.pct) + "</b></span></div>" +
        wp +
        (g.warning ? '<div class="wp neg">' + esc(g.warning) + "</div>" : "") +
        "</div>";
    }).join("");
  }

  var COLS = [
    { key: "rank", label: "#", num: false },
    { key: "name", label: "Name", num: false },
    { key: "live", label: "Pts", num: true, title: "Finished games + games your pick currently leads" },
    { key: "max", label: "Max", num: true, title: "If every remaining pick hits" },
    { key: "remaining", label: "Left", num: true },
    { key: "mnf_total", label: "MNF", num: true, title: "Tiebreaker: predicted Monday night total" },
    { key: "top", label: "Top 8", num: true, title: "Chance of finishing in the money" }
  ];

  function renderStandings() {
    var m = state.model, sim = state.sim;
    var rows = m.standings.map(function (e) {
      var s = simFor(e.name);
      return { e: e, top: s.top, win: s.win };
    });
    var sk = state.sort.key, dir = state.sort.dir;
    rows.sort(function (a, b) {
      var av = sk === "top" ? a.top : sk === "name" ? a.e.name : a.e[sk];
      var bv = sk === "top" ? b.top : sk === "name" ? b.e.name : b.e[sk];
      if (av == null && bv == null) return a.e.rank - b.e.rank;
      if (av == null) return 1; if (bv == null) return -1;
      if (typeof av === "string") return dir * av.localeCompare(bv);
      if (av !== bv) return dir * (av - bv);
      return a.e.rank - b.e.rank;
    });

    var cut = state.sort.key === "rank" && state.sort.dir === 1;
    var lastMoney = -1;
    if (cut) rows.forEach(function (r, i) { if (r.e.rank <= Pool.TOP_N) lastMoney = i; });

    var head = "<thead><tr>" + COLS.map(function (c) {
      var sort = c.key === sk ? (dir === 1 ? "ascending" : "descending") : "none";
      return '<th data-key="' + c.key + '"' + (c.num ? ' class="num"' : "") + ' aria-sort="' + sort + '"' + (c.title ? ' title="' + esc(c.title) + '"' : "") + ">" + esc(c.label) + "</th>";
    }).join("") + "</tr></thead>";

    var f = norm(state.filter);
    var body = "<tbody>" + rows.map(function (r, i) {
      var e = r.e;
      var cls = [];
      if (isSix(e.name)) cls.push("six");
      if (isMe(e.name)) cls.push("me");
      if (e.rank <= Pool.TOP_N) cls.push("money");
      if (cut && i === lastMoney) cls.push("cut");
      if (f && norm(e.name).indexOf(f) < 0) cls.push("hidden");
      var warn = e.warnings.length ? '<span class="warn-ic" title="' + esc(e.warnings.join("\n")) + '">⚠</span>' : "";
      var liveDot = e.live !== e.banked ? '<span class="live-dot" title="includes ' + (e.live - e.banked) + ' pts from games in progress"></span>' : "";
      var mnf = (e.mnf_total == null ? "–" : e.mnf_total) + (e.mnf_diff != null ? ' <span class="dim">±' + e.mnf_diff + "</span>" : "");
      var top = r.top == null ? "–" : pct(r.top, r.top < 0.1 && r.top > 0 ? 1 : 0) + '<span class="mini-bar"><i style="width:' + Math.round(r.top * 100) + '%"></i></span>';
      return '<tr class="' + cls.join(" ") + '">' +
        '<td class="rank' + (e.tied ? " tie" : "") + '">' + e.rank + "</td>" +
        '<td class="name">' + esc(e.name) + warn + "</td>" +
        '<td class="num">' + e.live + liveDot + "</td>" +
        '<td class="num">' + e.max + "</td>" +
        '<td class="num">' + e.remaining + "</td>" +
        '<td class="num">' + mnf + "</td>" +
        '<td class="num">' + top + "</td>" +
        "</tr>";
    }).join("") + "</tbody>";
    $("standings").innerHTML = head + body;
    $("standings-sub").textContent = m.entries.length + " entries" + (sim && sim.open ? " · " + sim.open + " games open" : "");

    Array.prototype.forEach.call($("standings").querySelectorAll("th"), function (th) {
      th.addEventListener("click", function () {
        var key = th.getAttribute("data-key");
        var def = (key === "rank" || key === "name" || key === "remaining") ? 1 : -1;
        if (state.sort.key === key) state.sort.dir = -state.sort.dir;
        else state.sort = { key: key, dir: def };
        renderStandings();
      });
    });
  }

  // ---------- render: season ----------
  function renderSeason() {
    renderHeader();
    renderSeasonStatus();
    renderSeasonSix();
    renderRace();
    renderSeasonTable();
  }

  // Crew, bottom up: who's in the lead for last and everyone's chance of ending there.
  function renderRace() {
    var s = state.seasonModel, sim = state.seasonSim;
    var byName = {};
    s.standings.forEach(function (e) { byName[norm(e.name)] = e; });
    var crew = SIX.map(function (n) { return byName[norm(n)]; }).filter(Boolean)
      .sort(function (a, b) { return a.total - b.total || a.name.localeCompare(b.name); });
    if (!crew.length) { $("race-lead").textContent = ""; $("race-table").innerHTML = ""; $("race-sub").textContent = ""; return; }

    var low = crew[0].total;
    var bottom = crew.filter(function (e) { return e.total === low; });
    var next = crew.filter(function (e) { return e.total > low; })[0];
    var lead;
    if (bottom.length === 1) lead = "<b>" + esc(firstName(bottom[0].name)) + "</b> is in the lead for last";
    else lead = "<b>" + esc(joinNames(bottom.map(function (e) { return firstName(e.name); }))) + "</b> are tied in the lead for last";
    if (next) lead += ", " + (next.total - low) + " back of " + esc(firstName(next.name));
    lead += ".";
    var fav = crew.slice().sort(function (a, b) { return (seasonSimFor(b.name).last_group || 0) - (seasonSimFor(a.name).last_group || 0); })[0];
    var favP = seasonSimFor(fav.name).last_group;
    if (favP != null && bottom.indexOf(fav) < 0) lead += " The sim actually likes <b>" + esc(firstName(fav.name)) + "</b> for it (" + pctWhole(favP) + ").";
    $("race-lead").innerHTML = lead;
    $("race-sub").textContent = sim ? sim.sims.toLocaleString() + " sims · " + sim.future_weeks + " week" + (sim.future_weeks === 1 ? "" : "s") + " to play" : "";

    var head = "<thead><tr><th>Name</th><th class=\"num\" title=\"Season points so far\">Pts</th><th class=\"num\" title=\"Points behind the next person up\">Gap</th><th class=\"num\" title=\"Chance of finishing last among the Crew\">Last %</th></tr></thead>";
    var body = "<tbody>" + crew.map(function (e, i) {
      var above = crew[i + 1];
      var p = seasonSimFor(e.name).last_group;
      var cls = ["six"];
      if (e.total === low) cls.push("last");
      if (isMe(e.name)) cls.push("me");
      return '<tr class="' + cls.join(" ") + '">' +
        '<td class="name">' + esc(firstName(e.name)) + "</td>" +
        '<td class="num">' + e.total + (e.live_pts ? '<span class="live-dot" title="includes ' + e.live_pts + ' live pts"></span>' : "") + "</td>" +
        '<td class="num">' + (above ? (above.total - e.total || '<span class="dim">tied</span>') : '<span class="dim">–</span>') + "</td>" +
        '<td class="num">' + pctWhole(p) + (p != null ? '<span class="mini-bar neg"><i style="width:' + Math.round(p * 100) + '%"></i></span>' : "") + "</td>" +
        "</tr>";
    }).join("") + "</tbody>";
    $("race-table").innerHTML = head + body;
  }

  function renderSeasonStatus() {
    var s = state.seasonModel; if (!s) return;
    var parts = [];
    var liveWeek = s.in_progress.length && state.model && s.in_progress.indexOf(state.model.week) >= 0 && state.model.n_live > 0;
    parts.push('<span class="dot' + (liveWeek ? " live" : "") + '"></span>');
    parts.push("<b>" + s.weeks.length + "</b> week" + (s.weeks.length === 1 ? "" : "s") + " loaded · <b>" + s.n_final_weeks + "</b> final");
    if (s.in_progress.length) {
      var w = s.weeks.filter(function (x) { return !x.final; }).map(function (x) {
        return "week " + x.week + " " + x.n_final + "/" + x.n_games + " final" + (x.n_live ? " · <b class='pos'>" + x.n_live + " live</b>" : "");
      }).join(", ");
      parts.push('<span class="dim">·</span> <span class="pill' + (liveWeek ? " live" : "") + '">in progress</span> ' + w);
    }
    $("status").innerHTML = parts.join(" ");
  }

  function weekChip(w) {
    if (!w) return '<span class="cell wk miss" title="not in that week\'s sheet">–</span>';
    var cls = "cell wk" + (w.top8 ? " top8" : "") + (w.final ? "" : " live");
    var title = w.pts + " pts, " + (w.tied ? "tied " : "") + ordinal(w.rank) + (w.final ? (w.money ? ", won " + money(w.money) : "") : " (in progress)");
    return '<span class="' + cls + '" title="' + esc(title) + '">' + w.pts + ' <span class="p">· ' + (w.tied ? "T" : "") + ordinal(w.rank) + "</span></span>";
  }

  function renderSeasonSix() {
    var s = state.seasonModel;
    var byName = {};
    s.standings.forEach(function (e) { byName[norm(e.name)] = e; });
    var six = SIX.map(function (n) { return byName[norm(n)] || null; });
    var missing = SIX.filter(function (n, i) { return !six[i]; });
    $("season-six-sub").textContent = missing.length ? "Not in any sheet yet: " + missing.join(", ")
      : (s.in_progress.length ? "Week " + s.in_progress.join(", ") + " in progress · live points" : "All weeks final");

    $("season-tiles").innerHTML = SIX.map(function (n, i) {
      var e = six[i];
      if (!e) return '<div class="tile"><div class="name">' + esc(n) + '</div><div class="dim">not in sheet</div></div>';
      return '<div class="tile' + (isMe(e.name) ? " me" : "") + '">' +
        '<div class="name">' + esc(firstName(e.name)) + '</div>' +
        '<div class="big">' + e.total + "<small>pts" + (e.live_pts ? ' <span class="live-dot" title="includes ' + e.live_pts + ' live pts"></span>' : "") + "</small></div>" +
        '<div class="row"><span>Season rank</span><b>' + (e.tied ? "T" : "") + e.rank + "</b></div>" +
        '<div class="row"><span>Top 8 weeks</span><b' + (e.top8 ? ' class="gold"' : "") + ">" + e.top8 + "</b></div>" +
        '<div class="row"><span>Best week</span><b>' + (e.best == null ? "–" : e.best + ' <span class="dim">W' + e.best_week + "</span>") + "</b></div>" +
        '<div class="row"><span>Avg finish</span><b>' + (e.avg_finish == null ? "–" : e.avg_finish.toFixed(1)) + "</b></div>" +
        '<div class="row"><span>Money</span><b' + (e.money ? ' class="gold"' : "") + ">" + money(e.money) + "</b></div>" +
        "</div>";
    }).join("");

    // week-by-week strip: one row per week, one column per Crew member
    var head = "<thead><tr><th>Week</th>" + SIX.map(function (n, i) {
      return "<th" + (six[i] && isMe(six[i].name) ? ' class="me"' : "") + ">" + esc(firstName(n)) + "</th>";
    }).join("") + "</tr></thead>";
    var body = "<tbody>" + s.weeks.map(function (w, wi) {
      var sub = w.final ? "Final" : w.n_final + " of " + w.n_games + " final" + (w.n_live ? " · " + w.n_live + " live" : "");
      var cells = six.map(function (e) { return "<td>" + (e ? weekChip(e.per_week[wi]) : "") + "</td>"; }).join("");
      return "<tr><td><span class='g-line'>W" + w.week + "</span><span class='g-sub" + (w.final ? "" : " live") + "'>" + esc(sub) + "</span></td>" + cells + "</tr>";
    }).join("") + "</tbody>";
    var foot = "<tfoot>" +
      "<tr><td>Total</td>" + six.map(function (e) { return "<td>" + (e ? e.total : "") + "</td>"; }).join("") + "</tr>" +
      "<tr><td>Top 8</td>" + six.map(function (e) { return "<td" + (e && e.top8 ? ' class="gold"' : "") + ">" + (e ? e.top8 : "") + "</td>"; }).join("") + "</tr>" +
      "<tr><td>Money</td>" + six.map(function (e) { return "<td" + (e && e.money ? ' class="gold"' : "") + ">" + (e ? money(e.money) : "") + "</td>"; }).join("") + "</tr>" +
      "<tr><td>Rank</td>" + six.map(function (e) { return "<td>" + (e ? (e.tied ? "T" : "") + e.rank : "") + "</td>"; }).join("") + "</tr>" +
      "</tfoot>";
    $("season-grid").innerHTML = head + body + foot;
  }

  var SEASON_COLS = [
    { key: "rank", label: "#", num: false },
    { key: "name", label: "Name", num: false },
    { key: "total", label: "Pts", num: true, title: "Season total; the current week counts its live points" },
    { key: "played", label: "Wks", num: true, title: "Weeks with a sheet submitted" },
    { key: "top8", label: "Top 8", num: true, title: "Top-8 finishes (finished weeks only)" },
    { key: "wins", label: "Wins", num: true, title: "Weekly wins (finished weeks only)" },
    { key: "best", label: "Best", num: true, title: "Best single week" },
    { key: "avg_finish", label: "Avg fin", num: true, title: "Average weekly finish" },
    { key: "money", label: "Money", num: true, title: "Cumulative payouts, finished weeks only; ties split the pooled money" },
    { key: "last", label: "Last %", num: true, title: "Chance of finishing the season last in the whole pool" }
  ];

  function renderSeasonTable() {
    var s = state.seasonModel;
    var sk = state.seasonSort.key, dir = state.seasonSort.dir;
    var lastP = {};
    s.standings.forEach(function (e) { lastP[e.name] = seasonSimFor(e.name).last; });
    var rows = s.standings.slice().sort(function (a, b) {
      var av = sk === "last" ? lastP[a.name] : a[sk], bv = sk === "last" ? lastP[b.name] : b[sk];
      if (av == null && bv == null) return a.rank - b.rank;
      if (av == null) return 1; if (bv == null) return -1;
      if (typeof av === "string") return dir * av.localeCompare(bv);
      if (av !== bv) return dir * (av - bv);
      return a.rank - b.rank;
    });

    var head = "<thead><tr>" + SEASON_COLS.map(function (c) {
      var sort = c.key === sk ? (dir === 1 ? "ascending" : "descending") : "none";
      return '<th data-key="' + c.key + '"' + (c.num ? ' class="num"' : "") + ' aria-sort="' + sort + '"' + (c.title ? ' title="' + esc(c.title) + '"' : "") + ">" + esc(c.label) + "</th>";
    }).join("") + "</tr></thead>";

    // who holds last overall right now (lowest total; skipped weeks just mean fewer points)
    var low = Infinity;
    s.standings.forEach(function (e) { if (e.total < low) low = e.total; });
    var bottom = s.standings.filter(function (e) { return e.total === low; });
    var next = s.standings.filter(function (e) { return e.total > low; }).sort(function (a, b) { return a.total - b.total; })[0];
    if (bottom.length) {
      var names = joinNames(bottom.map(function (e) { return e.name; }));
      var fav = s.standings.slice().sort(function (a, b) { return (lastP[b.name] || 0) - (lastP[a.name] || 0); })[0];
      var favNote = fav && lastP[fav.name] != null && bottom.indexOf(fav) < 0
        ? " The sim's favourite is <b class=\"neg\">" + esc(fav.name) + "</b> at " + pctWhole(lastP[fav.name]) +
          (fav.played < fav.per_week.length ? " (missed a week)" : "") + "."
        : "";
      $("season-last").innerHTML = "Last overall right now: <b class=\"neg\">" + esc(names) + "</b> (" + low + " pts" +
        (next ? ", " + (next.total - low) + " back of " + esc(next.name) : "") + ")" +
        (bottom.length === 1 && lastP[bottom[0].name] != null ? " · " + pctWhole(lastP[bottom[0].name]) + " to finish last" : "") +
        "." + favNote + " Last % assumes everyone's equally likely to score any past weekly score.";
    } else $("season-last").textContent = "";

    var f = norm(state.filter);
    var body = "<tbody>" + rows.map(function (e) {
      var cls = [];
      if (isSix(e.name)) cls.push("six");
      if (isMe(e.name)) cls.push("me");
      if (e.total === low) cls.push("pool-last");
      if (f && norm(e.name).indexOf(f) < 0) cls.push("hidden");
      var liveDot = e.live_pts ? '<span class="live-dot" title="includes ' + e.live_pts + ' pts from the week in progress"></span>' : "";
      var p = lastP[e.name];
      var lastCell = pctWhole(p) + (p != null ? '<span class="mini-bar neg"><i style="width:' + Math.round(p * 100) + '%"></i></span>' : "");
      var missed = e.per_week.some(function (w) { return !w; });
      return '<tr class="' + cls.join(" ") + '">' +
        '<td class="rank' + (e.tied ? " tie" : "") + '">' + e.rank + "</td>" +
        '<td class="name">' + esc(e.name) + "</td>" +
        '<td class="num">' + e.total + liveDot + "</td>" +
        '<td class="num"' + (missed ? ' title="missed ' + e.per_week.filter(function (w) { return !w; }).length + ' week(s)"' : "") + ">" + e.played + (missed ? '<span class="dim">/' + e.per_week.length + "</span>" : "") + "</td>" +
        '<td class="num">' + (e.top8 || '<span class="dim">–</span>') + "</td>" +
        '<td class="num">' + (e.wins || '<span class="dim">–</span>') + "</td>" +
        '<td class="num">' + (e.best == null ? "–" : e.best + ' <span class="dim">W' + e.best_week + "</span>") + "</td>" +
        '<td class="num">' + (e.avg_finish == null ? "–" : e.avg_finish.toFixed(1)) + "</td>" +
        '<td class="num">' + (e.money ? money(e.money) : '<span class="dim">$0</span>') + "</td>" +
        '<td class="num">' + lastCell + "</td>" +
        "</tr>";
    }).join("") + "</tbody>";
    $("season-standings").innerHTML = head + body;
    $("season-sub").textContent = s.standings.length + " entries · " + s.n_final_weeks + " week" + (s.n_final_weeks === 1 ? "" : "s") + " final" +
      (s.in_progress.length ? " · week " + s.in_progress.join(", ") + " in progress" : "");

    Array.prototype.forEach.call($("season-standings").querySelectorAll("th"), function (th) {
      th.addEventListener("click", function () {
        var key = th.getAttribute("data-key");
        var def = (key === "rank" || key === "name" || key === "avg_finish") ? 1 : -1;
        if (state.seasonSort.key === key) state.seasonSort.dir = -state.seasonSort.dir;
        else state.seasonSort = { key: key, dir: def };
        renderSeasonTable();
      });
    });
  }

  // ---------- render: the Crew's stats ----------
  // One Crew member at a time: their archetype (earned from whichever measure
  // puts them furthest outside the rest of the Crew) and then the numbers it
  // came from, with the whole pool alongside wherever a rate needs context.

  function statsFor(name) {
    var s = state.crewStats; if (!s) return null;
    var k = norm(name);
    for (var i = 0; i < s.list.length; i++) if (norm(s.list[i].name) === k) return s.list[i];
    return null;
  }
  // "3rd of 8", or a dash when there is nothing to rank
  function rankNote(r, n, what) {
    return r == null ? '<span class="dim">–</span>' : '<span class="rk" title="' + esc(what || "") + '">' + ordinal(r) + " of " + n + "</span>";
  }
  function srow(label, value, note, title) {
    return '<div class="srow"' + (title ? ' title="' + esc(title) + '"' : "") + ">" +
      "<span>" + esc(label) + "</span><b>" + value + "</b>" + (note ? '<em class="note-cell">' + note + "</em>" : "") + "</div>";
  }
  function scard(title, rows, foot) {
    return '<div class="card scard"><h4>' + esc(title) + "</h4>" + rows.join("") +
      (foot ? '<p class="scard-foot">' + foot + "</p>" : "") + "</div>";
  }
  function teamRows(list) {
    if (!list.length) return '<tr><td colspan="3" class="dim">none yet</td></tr>';
    return list.map(function (t) {
      return "<tr><td>" + esc(t.team) + '</td><td class="num">' + t.picks + '</td><td class="num">' + esc(t.record) +
        (t.picks > t.decided ? ' <span class="dim" title="' + (t.picks - t.decided) + ' pick(s) not finished">·</span>' : "") + "</td></tr>";
    }).join("");
  }
  function miniTable(head, rows) {
    return '<table class="mini"><thead><tr>' + head + "</tr></thead><tbody>" + rows + "</tbody></table>";
  }

  function renderStats() {
    var cs = state.crewStats;
    if (!cs) { $("stats-sub").textContent = "Loading…"; return; }
    renderSeasonStatus();

    var open = cs.in_progress.length;
    $("stats-sub").textContent = cs.weeks.length + " week" + (cs.weeks.length === 1 ? "" : "s") + " ingested · " +
      cs.final_weeks.length + " final" + (open ? " · week " + cs.in_progress.join(", ") + " in progress" : "") +
      (cs.missing.length ? " · not in any sheet: " + cs.missing.join(", ") : "");

    // person selector
    if (!statsFor(state.statsWho)) state.statsWho = SIX[0];
    $("stats-who").innerHTML = SIX.map(function (n) {
      var s = statsFor(n), on = norm(n) === norm(state.statsWho);
      return '<button role="tab" data-who="' + esc(n) + '" aria-selected="' + (on ? "true" : "false") + '"' +
        (isMe(n) ? ' class="me"' : "") + (s ? "" : " disabled") + ' title="' + esc(n) + '">' +
        esc(firstName(n)) + "</button>";
    }).join("");
    Array.prototype.forEach.call($("stats-who").querySelectorAll("[data-who]"), function (b) {
      b.addEventListener("click", function () {
        state.statsWho = b.getAttribute("data-who");
        try { localStorage.setItem(WHO_KEY, state.statsWho); } catch (e) { /* private mode */ }
        renderStats();
      });
    });

    var s = statsFor(state.statsWho);
    if (!s || !s.weeks_played) {
      $("stats-arch").innerHTML = '<div class="arch-body"><h3>' + esc(state.statsWho) + "</h3>" +
        '<p class="dim">No picks ingested for this season yet.</p></div>';
      $("stats-body").innerHTML = "";
      renderBoard();
      return;
    }

    var a = s.archetype || { title: "–", blurb: "", detail: "" };
    $("stats-arch").innerHTML =
      '<div class="arch-body">' +
      '<span class="eyebrow">' + esc(s.name) + " · archetype</span>" +
      "<h3>" + esc(a.title) + "</h3>" +
      '<p class="arch-blurb">' + esc(a.blurb) + "</p>" +
      (a.detail ? '<p class="arch-why"><span class="arch-why-lbl">Why</span> ' + esc(a.detail) + "</p>" : "") +
      "</div>";

    var pool = cs.pool || {};
    var n = cs.n;
    var vs = function (mine, theirs) {
      if (mine == null || theirs == null) return "";
      var d = (mine - theirs) * 100;
      return '<span class="' + (d >= 0 ? "pos" : "neg") + '">' + (d >= 0 ? "+" : "") + d.toFixed(1) + "</span>";
    };

    var cards = [];

    cards.push(scard("Picking", [
      srow("Record", s.correct + "–" + (s.wrong - s.ties) + (s.ties ? "–" + s.ties : ""),
        rankNote(s.hit_rank, n, "pick accuracy, best first"), "Settled picks only. A tie counts as a miss."),
      srow("Hit rate", pct(s.hit_rate, 1), vs(s.hit_rate, pool.hit_rate) + ' <span class="dim">vs pool</span>',
        "The whole pool hits " + pct(pool.hit_rate, 1)),
      srow("Picks made", s.picks + '<small>/' + s.decided + " settled</small>", "", "Every pick on every sheet, finished or not"),
      srow("Current streak", s.streak
        ? '<span class="' + (s.streak.kind === "W" ? "pos" : "neg") + '">' + s.streak.label + "</span>"
        : '<span class="dim">–</span>', "", "Consecutive hits or misses in kickoff order, across weeks"),
      srow("Weeks", s.weeks_played + " of " + cs.weeks.length +
        (s.weeks_final < s.weeks_played ? '<small>· ' + s.weeks_final + " final</small>" : ""), "",
        "Weeks with a sheet submitted, out of the weeks ingested")
    ], "Pool-wide hit rate: <b>" + pct(pool.hit_rate, 1) + "</b> over " + pool.decided.toLocaleString() + " settled picks."));

    cards.push(scard("Confidence", [
      srow("Locks", s.locks.hit + "/" + s.locks.n + '<small>' + pct(s.locks.rate, 0) + "</small>",
        rankNote(s.lock_rank, n, "lock accuracy, best first"), "Their top-confidence pick each week (the full slate's point value)"),
      srow("Throwaways", s.dogs.hit + "/" + s.dogs.n + '<small>' + pct(s.dogs.rate, 0) + "</small>",
        rankNote(s.dog_rank, n, "1-point accuracy, best first"), "Their 1-point pick each week"),
      srow("Lock − throwaway", s.lock_dog_gap == null ? '<span class="dim">–</span>'
        : (s.lock_dog_gap * 100).toFixed(1) + '<small>pts</small>',
        rankNote(s.lock_dog_rank, n, "widest gap first"),
        "How much the confidence ranking is actually telling you. A big gap means the big numbers are on the right games."),
      srow("MNF tiebreaker", s.mnf.avg_diff == null ? '<span class="dim">–</span>'
        : "±" + s.mnf.avg_diff.toFixed(1) + '<small>avg over ' + s.mnf.n + "</small>",
        rankNote(s.mnf_rank, n, "closest first"), "Average miss on the Monday-night total"),
      srow("Closest MNF", s.mnf.best == null ? '<span class="dim">–</span>' : "±" + s.mnf.best, "")
    ]));

    cards.push(scard("Against the pool", [
      srow("Pool share", pct(s.consensus, 1), rankNote(s.contrarian_rank, n, "lowest share first — most contrarian"),
        "Average share of the pool that was on the same side. Lower = goes their own way."),
      srow("Upsets taken", s.upset.taken + '<small>' + pct(s.upset.share, 1) + " of picks</small>",
        rankNote(s.upset_share_rank, n, "most upset picks first"),
        "Picks where " + pct(cs.upset_max_pct, 0) + " or less of the pool was on their side"),
      srow("Upsets won", s.upset.n ? s.upset.hit + "/" + s.upset.n + '<small>' + pct(s.upset.rate, 0) + "</small>" : '<span class="dim">–</span>',
        vs(s.upset.rate, pool.upset.rate) + ' <span class="dim">vs pool</span>',
        "The pool converts upset picks at " + pct(pool.upset.rate, 1)),
      srow("Home team", s.home.n + '<small>' + pct(s.home.pct, 1) + "</small>",
        rankNote(s.home_rank, n, "most home picks first"), ""),
      srow("Road team", s.away.n + '<small>' + pct(s.away.pct, 1) + "</small>", "")
    ], "The pool as a whole sits on <b>" + pct(pool.consensus, 1) + "</b> average share and cashes upsets at <b>" +
      pct(pool.upset.rate, 1) + "</b>."));

    cards.push(scard("Week to week", [
      srow("Best week", s.best_final == null ? '<span class="dim">–</span>'
        : s.best_final + '<small>W' + s.best_final_week + "</small>", rankNote(s.best_rank, n, "highest first")),
      srow("Worst week", s.worst_final == null ? '<span class="dim">–</span>'
        : s.worst_final + '<small>W' + s.worst_final_week + "</small>", rankNote(s.worst_rank, n, "highest first")),
      srow("Spread", s.spread_final == null ? '<span class="dim">–</span>' : s.spread_final + '<small>pts</small>',
        rankNote(s.spread_rank, n, "widest first"), "Best minus worst, finished weeks only"),
      srow("Points", s.total + '<small>· ' + s.weeks_final + " final weeks</small>", rankNote(s.points_rank, n, "most first"),
        "Finished weeks only, so this sits below the Season tab's total while a week is in progress"),
      srow("Per week", s.weeks_final ? (s.total / s.weeks_final).toFixed(1) : '<span class="dim">–</span>', "")
    ], open ? "Week " + cs.in_progress.join(", ") + " is still being played, so it is left out of best, worst and spread." : ""));

    var mostPicked = s.most_picked.slice(0, 6);
    cards.push('<div class="card scard wide"><h4>Teams</h4>' +
      '<div class="team-cols">' +
      "<div><h5>Leans on</h5>" + miniTable('<th>Team</th><th class="num">Picks</th><th class="num">W-L</th>', teamRows(mostPicked)) + "</div>" +
      "<div><h5>Barely touches</h5>" + miniTable('<th>Team</th><th class="num">Picks</th><th class="num">W-L</th>', teamRows(s.least_picked.slice(0, 5))) + "</div>" +
      "</div>" +
      '<div class="srow"><span>Best with</span><b>' + (s.best_team ? esc(s.best_team.team) + '<small>' + esc(s.best_team.record) + " in " + s.best_team.picks + "</small>" : '<span class="dim">–</span>') + "</b></div>" +
      '<div class="srow"><span>Worst with</span><b>' + (s.worst_team ? esc(s.worst_team.team) + '<small>' + esc(s.worst_team.record) + " in " + s.worst_team.picks + "</small>" : '<span class="dim">–</span>') + "</b></div>" +
      '<div class="srow"><span>Never lost with</span><b>' + (s.loss_free.length
        ? s.loss_free.map(function (t) { return esc(t.team) + ' <small>' + esc(t.record) + "</small>"; }).join(", ")
        : '<span class="dim">–</span>') + "</b></div>" +
      '<div class="srow"><span>Teams picked</span><b>' + s.n_teams + "</b></div>" +
      '<p class="scard-foot">Records count finished games only; a <span class="dim">·</span> means a pick on that team is still open.</p>' +
      "</div>");

    $("stats-body").innerHTML = cards.join("");
    renderBoard();
  }

  // Every measure an archetype can be awarded from, for all eight at once.
  var BOARD_COLS = [
    { key: "name", label: "Name", num: false },
    { key: "arch", label: "Archetype", num: false },
    { key: "hit_rate", label: "Hit", num: true, title: "Share of settled picks that won", fmt: function (s) { return pct(s.hit_rate, 1); } },
    { key: "consensus", label: "Pool share", num: true, title: "Average share of the pool on their side — low is contrarian", fmt: function (s) { return pct(s.consensus, 1); } },
    { key: "lock", label: "Locks", num: true, title: "Top-confidence pick accuracy", fmt: function (s) { return s.locks.n ? s.locks.hit + "/" + s.locks.n : "–"; }, get: function (s) { return s.locks.rate; } },
    { key: "dog", label: "Dogs", num: true, title: "1-point throwaway accuracy", fmt: function (s) { return s.dogs.n ? s.dogs.hit + "/" + s.dogs.n : "–"; }, get: function (s) { return s.dogs.rate; } },
    { key: "upvol", label: "Upsets", num: true, title: "Upset picks taken, and share of all their picks", fmt: function (s) { return s.upset.taken + " (" + pct(s.upset.share, 0) + ")"; }, get: function (s) { return s.upset.share; } },
    { key: "uphit", label: "Upset %", num: true, title: "Share of finished upset picks that won", fmt: function (s) { return pct(s.upset.rate, 0); }, get: function (s) { return s.upset.rate; } },
    { key: "home", label: "Home", num: true, title: "Share of picks on the home team", fmt: function (s) { return pct(s.home.pct, 1); }, get: function (s) { return s.home.pct; } },
    { key: "mnf", label: "MNF ±", num: true, title: "Average miss on the Monday-night total — low is good", fmt: function (s) { return s.mnf.avg_diff == null ? "–" : s.mnf.avg_diff.toFixed(1); }, get: function (s) { return s.mnf.avg_diff; } },
    { key: "best_final", label: "Best", num: true, title: "Best finished week", fmt: function (s) { return s.best_final == null ? "–" : s.best_final; } },
    { key: "worst_final", label: "Worst", num: true, title: "Worst finished week", fmt: function (s) { return s.worst_final == null ? "–" : s.worst_final; } },
    { key: "spread_final", label: "Spread", num: true, title: "Best minus worst, finished weeks", fmt: function (s) { return s.spread_final == null ? "–" : s.spread_final; } },
    { key: "total", label: "Pts", num: true, title: "Points over finished weeks", fmt: function (s) { return s.total; } },
    { key: "streak", label: "Streak", num: true, title: "Live run of hits or misses", fmt: function (s) { return s.streak ? '<span class="' + (s.streak.kind === "W" ? "pos" : "neg") + '">' + s.streak.label + "</span>" : "–"; }, get: function (s) { return s.streak ? (s.streak.kind === "W" ? s.streak.len : -s.streak.len) : null; } }
  ];

  function renderBoard() {
    var cs = state.crewStats; if (!cs) return;
    var rows = cs.list.filter(function (s) { return s.weeks_played > 0; });
    var sk = state.boardSort.key, dir = state.boardSort.dir;
    var col = BOARD_COLS.filter(function (c) { return c.key === sk; })[0] || BOARD_COLS[2];
    var val = function (s) {
      if (col.key === "name") return s.name;
      if (col.key === "arch") return s.archetype ? s.archetype.title : "";
      return col.get ? col.get(s) : s[col.key];
    };
    rows = rows.slice().sort(function (a, b) {
      var av = val(a), bv = val(b);
      if (av == null && bv == null) return a.name.localeCompare(b.name);
      if (av == null) return 1; if (bv == null) return -1;
      if (typeof av === "string") return dir * av.localeCompare(bv);
      if (av !== bv) return dir * (av - bv);
      return a.name.localeCompare(b.name);
    });

    var head = "<thead><tr>" + BOARD_COLS.map(function (c) {
      var sort = c.key === sk ? (dir === 1 ? "ascending" : "descending") : "none";
      return '<th data-key="' + c.key + '"' + (c.num ? ' class="num"' : "") + ' aria-sort="' + sort + '"' +
        (c.title ? ' title="' + esc(c.title) + '"' : "") + ">" + esc(c.label) + "</th>";
    }).join("") + "</tr></thead>";

    var body = "<tbody>" + rows.map(function (s) {
      var cls = ["six"];
      if (isMe(s.name)) cls.push("me");
      if (norm(s.name) === norm(state.statsWho)) cls.push("sel");
      return '<tr class="' + cls.join(" ") + '" data-who="' + esc(s.name) + '">' + BOARD_COLS.map(function (c) {
        if (c.key === "name") return '<td class="name">' + esc(firstName(s.name)) + "</td>";
        if (c.key === "arch") return '<td class="arch-cell">' + esc(s.archetype ? s.archetype.title : "–") + "</td>";
        return '<td class="num">' + c.fmt(s) + "</td>";
      }).join("") + "</tr>";
    }).join("") + "</tbody>";

    $("stats-board").innerHTML = head + body;
    $("stats-board-sub").textContent = rows.length + " of " + SIX.length + " in the sheets · " +
      cs.final_weeks.length + " finished week" + (cs.final_weeks.length === 1 ? "" : "s");

    Array.prototype.forEach.call($("stats-board").querySelectorAll("th"), function (th) {
      th.addEventListener("click", function () {
        var key = th.getAttribute("data-key");
        var def = (key === "name" || key === "arch" || key === "consensus" || key === "mnf" || key === "worst_final") ? 1 : -1;
        if (state.boardSort.key === key) state.boardSort.dir = -state.boardSort.dir;
        else state.boardSort = { key: key, dir: def };
        renderBoard();
      });
    });
    // tapping a row is the same as tapping that person's chip
    Array.prototype.forEach.call($("stats-board").querySelectorAll("tr[data-who]"), function (tr) {
      tr.addEventListener("click", function () {
        state.statsWho = tr.getAttribute("data-who");
        try { localStorage.setItem(WHO_KEY, state.statsWho); } catch (e) { /* private mode */ }
        renderStats();
      });
    });
  }

  // ---------- boot ----------
  function populateWeeks() {
    var idx = state.index, sel = $("week");
    var opts = [];
    Object.keys(idx.seasons).sort().forEach(function (season) {
      idx.seasons[season].forEach(function (w) {
        opts.push({ season: parseInt(season, 10), week: w });
      });
    });
    sel.innerHTML = opts.map(function (o) {
      return '<option value="' + o.season + ":" + o.week + '">' + (Object.keys(idx.seasons).length > 1 ? o.season + " · " : "") + "Week " + o.week + "</option>";
    }).join("");
    return opts;
  }

  function init() {
    var q = new URLSearchParams(location.search);
    fetchJSON("data/index.json").then(function (idx) {
      state.index = idx;
      var opts = populateWeeks();
      if (!opts.length) { setStatus("No weeks ingested yet.", "error"); return; }
      var season = parseInt(q.get("season"), 10) || idx.latest.season;
      var week = parseInt(q.get("week"), 10) || idx.latest.week;
      var ok = opts.some(function (o) { return o.season === season && o.week === week; });
      if (!ok) { season = idx.latest.season; week = idx.latest.week; }
      $("week").value = season + ":" + week;
      var p = loadWeek(season, week);
      if (state.view !== "week") p.then(function () { setView(state.view); });
    }).catch(function (e) { setStatus("Could not load data/index.json: " + e.message, "error"); });

    // last tab and last Crew member win; the Week view is the default
    var saved = null, savedWho = null;
    try { saved = localStorage.getItem(VIEW_KEY); savedWho = localStorage.getItem(WHO_KEY); } catch (e) { /* private mode */ }
    if (savedWho && isSix(savedWho)) state.statsWho = savedWho;
    if (saved === "season" || saved === "stats") setView(saved);
    Array.prototype.forEach.call(document.querySelectorAll(".tabs [data-view]"), function (b) {
      b.addEventListener("click", function () { setView(b.getAttribute("data-view")); });
    });

    $("week").addEventListener("change", function () {
      var p = this.value.split(":");
      loadWeek(parseInt(p[0], 10), parseInt(p[1], 10));
    });
    $("refresh").addEventListener("click", function () {
      if (state.loading) return;
      refreshLive().then(function () {
        if (state.view !== "week" && state.season) return loadSeason(state.season, true).then(computeSeason);
      }).then(scheduleRefresh);
    });
    $("find").addEventListener("input", function () { state.filter = this.value; renderStandings(); });
    $("find-season").addEventListener("input", function () { state.filter = this.value; if (state.seasonModel) renderSeasonTable(); });

    // "How does this work" dialog. Native <dialog>; falls back to the open attribute where showModal is missing.
    var help = $("help");
    function openHelp(ev) {
      if (ev) ev.preventDefault();
      if (help.showModal) help.showModal(); else help.setAttribute("open", "");
      help.querySelector(".help-body").scrollTop = 0;
    }
    function closeHelp() { if (help.close) help.close(); else help.removeAttribute("open"); }
    $("help-btn").addEventListener("click", openHelp);
    $("help-link").addEventListener("click", openHelp);
    $("help-close").addEventListener("click", closeHelp);
    help.addEventListener("click", function (ev) { if (ev.target === help) closeHelp(); }); // tap the backdrop to close
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible" && state.model && !state.model.all_final) refreshLive().then(scheduleRefresh);
    });
  }

  init();
})();
