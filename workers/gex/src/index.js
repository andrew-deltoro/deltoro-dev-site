const ALLOWED_ORIGINS = new Set([
  "https://app.hyperliquid.xyz",
  "https://app.hyperliquid-testnet.xyz",
  "https://deltoro.dev",
  "https://www.deltoro.dev",
]);

const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

function corsHeaders(origin) {
  const ok = origin && ALLOWED_ORIGINS.has(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : "https://app.hyperliquid.xyz",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-OF-Key",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(body, status, origin, extra = {}) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(origin),
      ...extra,
    },
  });
}

function normalPdf(x) {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

function normalCdf(x) {
  // Abramowitz-Stegun 7.1.26
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp(-x * x / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x >= 0 ? 1 - p : p;
}

function parseDeribitInstrument(name) {
  const m = /^([A-Z]+)-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/.exec(name || "");
  if (!m) return null;
  const month = MONTHS[m[3]];
  if (month == null) return null;
  const expiry = Date.UTC(2000 + Number(m[4]), month, Number(m[2]), 8, 0, 0);
  return { expiry, strike: Number(m[5]), type: m[6] === "C" ? "call" : "put" };
}

function blackScholesGreeks(spot, strike, iv, tYears, type) {
  if (!(spot > 0 && strike > 0 && iv > 0 && tYears > 0)) return null;
  const sigma = iv / 100;
  const sqrtT = Math.sqrt(tYears);
  const d1 = (Math.log(spot / strike) + 0.5 * sigma * sigma * tYears) / (sigma * sqrtT);
  const gamma = normalPdf(d1) / (spot * sigma * sqrtT);
  const delta = type === "call" ? normalCdf(d1) : normalCdf(d1) - 1;
  return { gamma, delta };
}

// The gamma flip: the price where GEX(P) crosses zero, with each contract's gamma
// recomputed AT P. Bounded so it fits the Worker CPU budget:
//   - only the 250 contracts with the largest exposure contribute (the curve is
//     dominated by them; the tail moves the crossing by <0.1%)
//   - 41 grid points across +-6% of spot
//   - contracts whose d1 is beyond 6 sigma are skipped (their gamma is ~0)
//   - a crossing only counts if the sign persists for a second step, which kills
//     the per-strike sawtooth that plain sign-change detection produces
function trueFlipCurve(contracts, spot, now) {
  if (!(spot > 0) || !contracts.length) return { point: null, regime: null, crossings: [], method: "none" };
  const prepared = [];
  for (const c of contracts) {
    const sigma = (Number(c.iv) || 0) / 100;
    const tYears = Math.max((expiryMs(c.expiration) - now) / YEAR_MS, 1 / (365 * 24));
    if (!(c.strike > 0) || !(c.oi > 0) || !(sigma > 0) || !(tYears > 0)) continue;
    prepared.push({
      K: c.strike, sign: c.type === "call" ? 1 : -1, oi: c.oi,
      sigma, sqrtT: Math.sqrt(tYears),
      w: Math.abs((Number(c.gamma) || 0) * c.oi),
    });
  }
  if (!prepared.length) return { point: null, regime: null, crossings: [], method: "none" };
  prepared.sort((a, b) => b.w - a.w);
  const use = prepared.slice(0, 250);
  const lo = spot * 0.94, hi = spot * 1.06, steps = 41;
  const pts = [];
  for (let i = 0; i < steps; i++) {
    const P = lo + (hi - lo) * (i / (steps - 1));
    let g = 0;
    for (const c of use) {
      const sd = c.sigma * c.sqrtT;
      const lk = Math.log(P / c.K);
      if (Math.abs(lk) > 6 * sd) continue;
      const d1 = (lk + 0.5 * sd * sd) / sd;
      const gam = Math.exp(-0.5 * d1 * d1) / Math.sqrt(2 * Math.PI) / (P * sd);
      g += gam * c.oi * c.sign * P * P * 0.01;
    }
    pts.push({ P, gex: g });
  }
  const crossings = [];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1].gex, b = pts[i].gex, c2 = pts[i + 1].gex;
    if (a === 0 || b === 0) continue;
    if (Math.sign(a) === Math.sign(b)) continue;
    if (Math.sign(b) !== Math.sign(c2)) continue;
    const f = Math.abs(a) / (Math.abs(a) + Math.abs(b));
    crossings.push(pts[i - 1].P + f * (pts[i].P - pts[i - 1].P));
  }
  const point = crossings.length
    ? [...crossings].sort((x, y) => Math.abs(x - spot) - Math.abs(y - spot))[0]
    : null;
  const atSpot = pts.reduce((best, p) => (Math.abs(p.P - spot) < Math.abs(best.P - spot) ? p : best), pts[0]).gex;
  const regime = point == null ? (atSpot > 0 ? "POSITIVE" : atSpot < 0 ? "NEGATIVE" : null)
    : (spot > point ? "POSITIVE" : "NEGATIVE");
  return { point, regime, crossings, method: "gex-curve" };
}

function summarize(contracts, spot, source, asOf, underlying) {
  const byStrike = new Map();
  let netGex = 0;
  let netDex = 0;
  for (const c of contracts) {
    if (!(c.strike > 0) || !(c.oi > 0)) continue;
    const gex = c.gamma * c.oi * spot * spot * 0.01 * (c.type === "call" ? 1 : -1);
    const dex = c.delta * c.oi * spot * (c.type === "call" ? 1 : -1);
    netGex += gex;
    netDex += dex;
    const row = byStrike.get(c.strike) || { strike: c.strike, gex: 0, dex: 0, oi: 0, volGex: 0, callOi: 0, putOi: 0, callVolume: 0, putVolume: 0, callGex: 0, putGex: 0, callVolGex: 0, putVolGex: 0, contracts: 0 };
    row.gex += gex;
    row.dex += dex;
    row.oi += c.oi;
    // Volume-weighted GEX: separates today's fresh positioning from legacy OI, so
    // a wall that is actually being traded stands out from one that is just old.
    const volGex = c.gamma * (Number(c.volume) || 0) * 100 * spot * spot * 0.01 * (c.type === "call" ? 1 : -1);
    row.volGex += volGex;
    // Split each strike by dealer side instead of netting it away. A call wall
    // (+gamma, pins) and a put wall (-gamma, amplifies) at the same strike cancel
    // inside gex, which hides exactly the thing the trade depends on.
    if (c.type === "call") {
      row.callGex += gex; row.callVolGex += volGex;
      row.callOi += c.oi; row.callVolume += c.volume || 0;
    } else {
      row.putGex += gex; row.putVolGex += volGex;
      row.putOi += c.oi; row.putVolume += c.volume || 0;
    }
    row.contracts++;
    byStrike.set(c.strike, row);
  }
  const strikes = [...byStrike.values()].sort((a, b) => a.strike - b.strike);
  let cum = 0;
  let prev = null;
  const crossings = [];
  let localGamma = netGex;
  for (const row of strikes) {
    const before = cum;
    cum += row.gex;
    if (prev != null && before !== 0 && cum !== 0 && Math.sign(before) !== Math.sign(cum)) {
      const t = Math.abs(before) / (Math.abs(before) + Math.abs(cum));
      crossings.push(prev.strike + t * (row.strike - prev.strike));
    }
    if (row.strike <= spot) localGamma = cum;
    prev = row;
  }
  const zeroGamma = crossings.length
    ? [...crossings].sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot))[0]
    : null;
  const regime = localGamma > 0 ? "POSITIVE" : localGamma < 0 ? "NEGATIVE" : "NEUTRAL";
  const netRegime = netGex > 0 ? "POSITIVE" : netGex < 0 ? "NEGATIVE" : "NEUTRAL";
  const calls = strikes.filter((r) => r.gex > 0).sort((a, b) => b.gex - a.gex);
  const puts = strikes.filter((r) => r.gex < 0).sort((a, b) => a.gex - b.gex);
  const callOiWall = strikes.filter((r) => r.callOi > 0).sort((a, b) => b.callOi - a.callOi)[0] || null;
  const putOiWall = strikes.filter((r) => r.putOi > 0).sort((a, b) => b.putOi - a.putOi)[0] || null;
  const grossGex = strikes.reduce((s, r) => s + Math.abs(r.gex), 0);
  const posGex = strikes.reduce((s, r) => s + (r.callGex || 0), 0);
  const negGex = strikes.reduce((s, r) => s + (r.putGex || 0), 0);
  const posVolGex = strikes.reduce((s, r) => s + (r.callVolGex || 0), 0);
  const negVolGex = strikes.reduce((s, r) => s + (r.putVolGex || 0), 0);
  const callGexWall = strikes.filter((r) => r.callGex > 0).sort((a, b) => b.callGex - a.callGex)[0] || null;
  const putGexWall = strikes.filter((r) => r.putGex < 0).sort((a, b) => a.putGex - b.putGex)[0] || null;
  const near5Gex = strikes.filter((r) => Math.abs(r.strike - spot) / spot <= 0.05)
    .reduce((s, r) => s + Math.abs(r.gex), 0);
  const near5Share = grossGex ? near5Gex / grossGex : 0;
  const flipsNear = crossings.filter((z) => Math.abs(z - spot) / spot <= 0.10);
  // STAGED (fix 4): exposed but not switched on. `regime` above is the cumulative
  // GEX sign; `regimeFlip` is the conventional "which side of zero gamma" read.
  // They can disagree, and the UI must not present one as the other.
  const regimeFlip = zeroGamma == null ? null : (spot > zeroGamma ? "POSITIVE" : "NEGATIVE");
  // How much of gross GEX sits in the few largest strikes: 1.0 = one strike is
  // everything, and the regime is a single position away from flipping.
  const gexShares = strikes.map((r) => (grossGex ? Math.abs(r.gex) / grossGex : 0)).sort((a, b) => b - a);
  const hhi = gexShares.reduce((s, p) => s + p * p, 0);
  const concentration = {
    top1Share: gexShares[0] || 0,
    top3Share: gexShares.slice(0, 3).reduce((s, p) => s + p, 0),
    effectiveN: hhi > 0 ? 1 / hhi : 0,
  };
  return {
    ok: true,
    source,
    underlying: underlying || (source === "deribit" ? "BTC" : undefined),
    asOf,
    spot,
    netGex,
    netDex,
    regime,
    netRegime,
    regimeFlip,
    regimeFlipLabel: zeroGamma == null ? "NO FLIP" : regimeFlip,
    concentration,
    localGamma,
    zeroGamma,
    zeroCrossings: crossings,
    flipsNear,
    near5Share,
    near5Gex,
    callWall: calls.length ? calls[0].strike : null,
    putWall: puts.length ? puts[0].strike : null,
    callWallDetail: calls.length ? { ...calls[0], grossShare: grossGex ? Math.abs(calls[0].gex) / grossGex : 0 } : null,
    putWallDetail: puts.length ? { ...puts[0], grossShare: grossGex ? Math.abs(puts[0].gex) / grossGex : 0 } : null,
    callOiWall: callOiWall ? callOiWall.strike : null,
    putOiWall: putOiWall ? putOiWall.strike : null,
    callOiWallDetail: callOiWall,
    putOiWallDetail: putOiWall,
    grossGex,
    posGex, negGex, posVolGex, negVolGex,
    callGexWall: callGexWall ? callGexWall.strike : null,
    putGexWall: putGexWall ? putGexWall.strike : null,
    callGexWallDetail: callGexWall,
    putGexWallDetail: putGexWall,
    topStrikes: [...strikes].sort((a, b) => Math.abs(b.gex) - Math.abs(a.gex)).slice(0, 10),
    // Strike ladder for the profile strip: strikes within +-6% of spot, capped at
    // 41 and ordered by strike so the UI can draw it straight down the page.
    profileStrikes: (() => {
      // Strikes within +-6% of spot, but a coarse chain (5- or 10-point spacing on a
      // low-priced name) can leave only one strike inside that band, which makes the
      // ladder undrawable. Fall back to the nearest strikes by distance instead.
      const near = strikes.filter((r) => spot > 0 && Math.abs(r.strike - spot) / spot <= 0.06);
      const list = (near.length >= 5 ? near : [...strikes].sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot)).slice(0, 12)).slice();
      const picked = list.length > 41
        ? list.sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot)).slice(0, 41)
        : list;
      // Always include the dominant strikes. A wall outside the +-6% window used to be
      // omitted from the ladder, so the UI drew it clamped at the chart edge or not at
      // all (MRVL: wall at 160, ladder topped out at 157.5). The wall must be a bar.
      const have = new Set(picked.map((r) => r.strike));
      const must = [...strikes].sort((a, b) => Math.abs(b.gex) - Math.abs(a.gex)).slice(0, 4);
      for (const r of must) if (!have.has(r.strike)) { picked.push(r); have.add(r.strike); }
      return picked
        .sort((a, b) => a.strike - b.strike)
        .map((r) => ({
          strike: r.strike, gex: r.gex, volGex: r.volGex, dex: r.dex, oi: r.oi,
          callOi: r.callOi, putOi: r.putOi, callVolume: r.callVolume, putVolume: r.putVolume,
          callGex: r.callGex, putGex: r.putGex, callVolGex: r.callVolGex, putVolGex: r.putVolGex,
        }));
    })(),
    wall: (() => {
      const top = [...strikes].sort((a, b) => Math.abs(b.gex) - Math.abs(a.gex))[0];
      if (!top) return null;
      // 5c proxy: there is no options tape, so concentration of traded volume at the
      // wall strike is the closest available stand-in for "unusual activity there".
      const totalVol = strikes.reduce((s, r) => s + (r.callVolume || 0) + (r.putVolume || 0), 0);
      const wallVol = (top.callVolume || 0) + (top.putVolume || 0);
      return {
        strike: top.strike, gex: top.gex, oi: top.oi, side: top.gex >= 0 ? "CALL" : "PUT",
        grossShare: grossGex ? Math.abs(top.gex) / grossGex : 0,
        volume: wallVol,
        volShare: totalVol > 0 ? wallVol / totalVol : null,
      };
    })(),
    deltaOutlier: (() => {
      const top = [...strikes].sort((a, b) => Math.abs(b.dex) - Math.abs(a.dex))[0];
      if (!top) return null;
      const med = [...strikes].map((r) => Math.abs(r.dex)).sort((a, b) => a - b)[Math.floor(strikes.length / 2)] || 1;
      return { strike: top.strike, dex: top.dex, ratio: Math.abs(top.dex) / med };
    })(),
    strikeCount: strikes.length,
    contractCount: contracts.length,
    note: "GEX uses call-positive / put-negative dealer assumption. Not observed dealer positioning.",
  };
}

async function deribitGex(symbol, origin) {
  const currency = symbol === "ETH" ? "ETH" : "BTC";
  const url = `https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=${currency}&kind=option`;
  const res = await fetch(url, {
    headers: {
      accept: "application/json, text/plain, */*",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      referer: "https://www.deribit.com/",
      origin: "https://www.deribit.com",
    },
  });
  if (!res.ok) return json({ ok: false, error: "deribit_http_" + res.status }, 502, origin);
  const body = await res.json();
  const list = Array.isArray(body.result) ? body.result : [];
  if (!list.length) return json({ ok: false, error: "deribit_empty" }, 502, origin);
  const now = Date.now();
  const contracts = [];
  let spot = 0;
  for (const o of list) {
    const parsed = parseDeribitInstrument(o.instrument_name);
    if (!parsed) continue;
    const t = (parsed.expiry - now) / YEAR_MS;
    if (!(t > 0)) continue;
    if (!spot && o.underlying_price > 0) spot = Number(o.underlying_price);
    const oi = Number(o.open_interest) || 0;
    const iv = Number(o.mark_iv) || 0;
    const g = blackScholesGreeks(spot || Number(o.underlying_price), parsed.strike, iv, t, parsed.type);
    if (!g) continue;
    contracts.push({ strike: parsed.strike, type: parsed.type, oi, iv, gamma: g.gamma, delta: g.delta, expiry: parsed.expiry });
  }
  if (!spot) return json({ ok: false, error: "deribit_no_spot" }, 502, origin);
  const out = summarize(contracts, spot, "deribit", new Date(now).toISOString(), currency);
  out.fetchedAt = new Date(now).toISOString();
  out.dataStatus = "CRYPTO 24/7";
  out.greeksUpdate = "MARK IV";
  return json(out, 200, origin);
}

async function tradierJson(path, token) {
  const res = await fetch("https://api.tradier.com" + path, {
    headers: {
      accept: "application/json",
      authorization: "Bearer " + token,
    },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  if (!res.ok) {
    const err = new Error("tradier_http_" + res.status);
    err.status = res.status;
    err.body = body || text.slice(0, 200);
    throw err;
  }
  return body;
}

function asArray(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

function etDateKey(ts) {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ts));
  const g = (t) => (p.find((x) => x.type === t) || {}).value;
  return `${g("year")}-${g("month")}-${g("day")}`;
}

// 16:00 America/New_York on a given YYYY-MM-DD, as UTC ms: the moment an equity
// option stops trading. A fixed "T20:00:00Z" is 15:00 ET in winter (an hour
// early) and correct in summer, so 0DTE used to expire an hour before the close
// half the year and T was mis-stated by that same hour. DST is derived from the
// zone rather than assumed.
function expiryMs(dateStr) {
  const parts = String(dateStr || "").split("-").map(Number);
  if (parts.length !== 3 || !parts[0]) return NaN;
  const [y, m, d] = parts;
  const guess = Date.UTC(y, m - 1, d, 21, 0, 0);   // 21:00Z = 16:00 EST
  const etHour = Number(new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour: "2-digit", hour12: false,
  }).format(new Date(guess)));
  return guess + (16 - etHour) * 3600000;
}

function priorBusinessDate(ts) {
  const d = new Date(ts);
  do { d.setUTCDate(d.getUTCDate() - 1); } while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
}

// Index options (Cboe GTH) and equity/ETF options keep different hours. A single
// 23/5 futures-style window made the worker claim equity options were open at
// 21:20 ET, which suppressed the "options closed" marker gate overnight.
const INDEX_ROOTS = new Set(["SPX", "SPXW", "NDX", "NDXP", "RUT", "RUTW", "VIX", "XSP", "DJX", "OEX", "MID"]);

function etClock(ts) {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date(ts));
  const g = (t) => (p.find((x) => x.type === t) || {}).value;
  return { wd: g("weekday"), min: (Number(g("hour")) % 24) * 60 + Number(g("minute")) };
}

// Session facts, in ET minutes past midnight.
const M = { rthOpen: 570, rthClose: 975, gthOpen: 1215, gthClose: 565 }; // 09:30, 16:15, 20:15, 09:25

function optionSession(symbol, ts) {
  const root = String(symbol || "").toUpperCase();
  const isIndex = INDEX_ROOTS.has(root);
  const { wd, min } = etClock(ts);
  const weekend = wd === "Sat" || wd === "Sun";
  let open = false;
  if (!isIndex) {
    // Equity / ETF options: regular hours only, Mon-Fri.
    open = !weekend && min >= M.rthOpen && min < M.rthClose;
  } else if (wd === "Sat") {
    open = false;
  } else if (wd === "Sun") {
    open = min >= M.gthOpen;                       // Sunday evening GTH reopen
  } else if (wd === "Fri") {
    open = min < M.gthClose || (min >= M.rthOpen && min < M.rthClose); // closes 16:15 Fri
  } else {
    open = min < M.gthClose || (min >= M.rthOpen && min < M.rthClose) || min >= M.gthOpen;
  }
  return {
    open,
    kind: isIndex ? "index" : "equity",
    label: isIndex ? "INDEX OPTIONS" : "EQUITY OPTIONS",
  };
}

// Legacy name kept for the cron guard; callers should prefer optionSession().

async function tradierGex(inputSymbol, token, origin, scope) {
  const map = { SP500: "SPX", SPX500: "SPX", US500: "SPX", NDX100: "NDX", US100: "NDX" };
  const symbol = map[inputSymbol] || inputSymbol;
  const exp = await tradierJson(`/v1/markets/options/expirations?symbol=${encodeURIComponent(symbol)}&includeAllRoots=true`, token);
  const dates = asArray(exp && exp.expirations && exp.expirations.date).map(String).filter(Boolean).sort();
  const now = Date.now();
  const today = etDateKey(now);
  const future = dates.filter((d) => expiryMs(d) > now);
  let chosen = future;
  let scopeFallback = false;
  if (scope === "0dte") {
    // Only treat today as the 0DTE chain while its expiry is still ahead of us.
    // After the close `dates.includes(today)` stays true all evening, which used
    // to keep serving an expired chain (zero/!meaningless gamma) until midnight.
    const todaysExpiry = expiryMs(today);
    if (dates.includes(today) && todaysExpiry > now) chosen = [today];
    else { chosen = future.slice(0, 1); scopeFallback = true; }
  } else if (scope === "nearest") {
    chosen = future.slice(0, 1);
    scopeFallback = true;
  } else if (scope === "window") {
    // A Friday-only name has no same-day expiry, so a single chain describes one thin
    // slice of its positioning. Aggregate the next few expiries instead (up to 45 days),
    // and each contract keeps its own time-to-expiry in the gamma calculation, so the
    // nearest expiry still dominates the profile.
    const cutoff = now + 45 * 86400000;
    chosen = future.filter((d) => expiryMs(d) <= cutoff).slice(0, 5);
    if (!chosen.length) chosen = future.slice(0, 1);
    scopeFallback = false;
  } else {
    chosen = future.slice(0, 6);
    scopeFallback = false;
  }
  if (!chosen.length) return json({ ok: false, error: "tradier_no_expirations", symbol }, 502, origin);

  const quote = await tradierJson(`/v1/markets/quotes?symbols=${encodeURIComponent(symbol)}`, token);
  const q = asArray(quote && quote.quotes && quote.quotes.quote)[0] || {};
  const spot = Number(q.last) || (Number(q.bid) + Number(q.ask)) / 2;
  if (!(spot > 0)) return json({ ok: false, error: "tradier_no_spot", symbol }, 502, origin);

  const contracts = [];
  const byDate = new Map();
  const pairsByDate = new Map();
  let seen = 0, used = 0, missingOi = 0, missingIv = 0;
  const chainResults = await Promise.all(chosen.map(async (date) => ({
    date,
    chain: await tradierJson(`/v1/markets/options/chains?symbol=${encodeURIComponent(symbol)}&expiration=${encodeURIComponent(date)}&greeks=true`, token),
  })));
  for (const { date, chain } of chainResults) {
    const opts = asArray(chain && chain.options && chain.options.option);
    // Time to expiry, with an expiry-week floor. Raw BS gamma diverges as T -> 0,
    // so in the last minutes of a 0DTE session a single strike can report a
    // gamma that dwarfs the whole chain. Floor at one hour of trading so GEX
    // stays a level detector rather than a singularity.
    const tRaw = (expiryMs(date) - now) / YEAR_MS;
    if (!(tRaw > 0)) continue;                       // expired chain: never emit it
    const t = Math.max(tRaw, 1 / (365 * 24));        // >= 1 hour
    const dateContracts = [];
    for (const o of opts) {
      seen++;
      const type = String(o.option_type || "").toLowerCase();
      const strike = Number(o.strike);
      const oi = Number(o.open_interest) || 0;
      if (!(strike > 0)) continue;
      if (!(oi > 0)) { missingOi++; continue; }
      const iv = Number(o.implied_volatility) || Number(o.greeks && o.greeks.mid_iv) || 0;
      const greeks = blackScholesGreeks(spot, strike, iv, t, type);
      const gamma = Number(o.greeks && o.greeks.gamma);
      const delta = Number(o.greeks && o.greeks.delta);
      if (!iv) missingIv++;
      if (!greeks && !(gamma > 0 && Number.isFinite(delta))) continue;
      used++;
      const c = {
        strike, type, oi: oi * 100,
        volume: Number(o.volume) || 0,
        iv,
        gamma: gamma > 0 ? gamma : greeks.gamma,
        delta: Number.isFinite(delta) ? delta : greeks.delta,
        expiration: date,
      };
      contracts.push(c);
      dateContracts.push(c);
      const bid = Number(o.bid), ask = Number(o.ask);
      const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : 0;
      if (mid > 0) {
        if (!pairsByDate.has(date)) pairsByDate.set(date, new Map());
        const pair = pairsByDate.get(date).get(strike) || { strike };
        pair[type] = mid;
        pairsByDate.get(date).set(strike, pair);
      }
    }
    byDate.set(date, dateContracts);
  }
  if (!contracts.length) return json({ ok: false, error: "tradier_empty_chain", symbol }, 502, origin);
  let futuresBasis = null;
  if (symbol === "SPX" || symbol === "NDX") {
    const pairs = pairsByDate.get(chosen[0]);
    if (pairs) {
      const forwards = [];
      for (const p of pairs.values()) {
        if (p.call > 0 && p.put > 0) forwards.push(p.strike + p.call - p.put);
      }
      const near = forwards.sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot)).slice(0, 6);
      if (near.length >= 3) {
        near.sort((a, b) => a - b);
        const median = near[Math.floor(near.length / 2)];
        futuresBasis = median - spot;
      }
    }
  }
  // ---- freshness -----------------------------------------------------------
  // Tradier's trade_date is the real "when did this quote print" stamp; the old
  // code silently fell back to fetch time, so the panel showed a fresh-looking
  // clock over stale data. Try every candidate field and format, and record which
  // source we actually used.
  const parseStamp = (v) => {
    if (v == null) return NaN;
    if (typeof v === "number") return v > 1e11 ? v : v * 1000;
    const s = String(v).trim();
    if (!s) return NaN;
    if (/^\d+$/.test(s)) { const n = Number(s); return n > 1e11 ? n : n * 1000; }
    const direct = Date.parse(s);
    if (Number.isFinite(direct)) return direct;
    // "2026-12-07 18:45:10" (space separated, no zone) -> assume UTC
    const iso = Date.parse(s.replace(" ", "T") + (/[Zz]|[+-]\d\d:?\d\d$/.test(s) ? "" : "Z"));
    return iso;
  };
  const quoteCandidates = [q.trade_date, q.bid_date, q.ask_date, q.last_trade_date, q.ts];
  let quoteTs = NaN, quoteSrc = null;
  for (const cand of quoteCandidates) {
    const v = parseStamp(cand);
    if (Number.isFinite(v) && v > 0) { quoteTs = v; quoteSrc = "quote"; break; }
  }
  const asOfMs = Number.isFinite(quoteTs) ? quoteTs : now;
  const asOfSource = quoteSrc || "fetch";
  const dataAsOf = new Date(asOfMs).toISOString();
  const marketOpen = optionSession(symbol, now).open;   // fix 1: per asset class
  const out = summarize(contracts, spot, "tradier", dataAsOf, symbol);
  out.contractSize = 100;
  out.expirations = chosen;
  out.scope = scope || "all";
  out.scopeFallback = scopeFallback;
  out.expiryDate = chosen[0] || null;
  out.quote = {
    last: Number(q.last) || null, bid: Number(q.bid) || null, ask: Number(q.ask) || null,
    tradeTime: Number.isFinite(quoteTs) ? new Date(quoteTs).toISOString() : null,
  };
  out.fetchedAt = new Date(now).toISOString();
  const session = optionSession(symbol, now);
  out.optionsOpen = session.open;
  out.sessionKind = session.kind;
  out.sessionLabel = session.label;
  out.dataStatus = `${session.label} ${session.open ? "OPEN" : "CLOSED"}`;
  out.greeksUpdate = "HOURLY / ORATS";
  out.oiDate = priorBusinessDate(now);
  out.valuation = session.open ? "LIVE QUOTE" : "PRIOR CLOSE";
  // fix 2: expose real freshness so the UI can show an age instead of a fake clock
  out.asOfSource = asOfSource;
  out.asOfAgeSec = Math.max(0, Math.round((now - asOfMs) / 1000));
  // fix 3: say what the expiry actually is
  const dteDays = (() => {
    if (!chosen[0]) return null;
    const e = Date.parse(chosen[0] + "T05:00:00Z");       // 00:00 ET
    const t = Date.parse(etDateKey(now) + "T05:00:00Z");
    if (!Number.isFinite(e) || !Number.isFinite(t)) return null;
    return Math.round((e - t) / 86400000);
  })();
  out.dte = dteDays;
  const dteLabel = dteDays == null ? "?" : dteDays <= 0 ? "0DTE" : dteDays === 1 ? "1DTE" : `${dteDays}DTE`;
  out.scopeLabel = scope === "window"
    ? `MULTI ${chosen.length} EXPIRY (<=45d)`
    : scopeFallback && scope === "0dte" ? `NEXT EXPIRY - ${dteLabel}` : dteLabel;
  // Real gamma flip: the zero of the GEX(P) curve, replacing the legacy crossing
  // of cumulative-GEX-across-strikes (which is a different quantity and can sit on
  // the wrong side of spot). Legacy kept for comparison.
  {
    const flip = trueFlipCurve(contracts, spot, now);
    out.zeroGammaLegacy = out.zeroGamma;
    out.zeroGamma = flip.point;
    out.flipMethod = flip.method;
    out.flipCrossings = flip.crossings;
    out.regimeFlip = flip.regime;
    out.regimeFlipLabel = flip.regime || "NO FLIP";
    out.flipWithinBand = flip.point != null;
    // A single crossing is a real boundary. Several crossings inside the band mean the
    // curve is sawtoothing and the "point" is just the closest of many - reporting it as
    // one number implies a precision it does not have. Expose that so the UI can say so.
    out.zeroGammaCrossings = flip.crossings.length;
    out.zeroGammaRange = flip.crossings.length
      ? [Math.min(...flip.crossings), Math.max(...flip.crossings)]
      : null;
    out.zeroGammaStable = flip.crossings.length === 1;
  }
  out.futuresBasis = futuresBasis;
  out.futuresSymbol = symbol === "SPX" ? "/ES" : symbol === "NDX" ? "/NQ" : null;
  out.coverage = {
    seen, used, missingOi, missingIv,
    near5Share: out.near5Share,
    near5Gex: out.near5Gex,
  };
  out.term = [...byDate.entries()].map(([date, cs]) => {
    const s = summarize(cs, spot, "tradier", dataAsOf, symbol);
    return { expiry: date, netGex: s.netGex, regime: s.regime, wall: s.wall, zeroGamma: s.zeroGamma };
  });
  return json(out, 200, origin);
}

async function recordSnapshot(env, out, symbol, scope) {
  if (!env.DB || !out || !out.ok) return;
  try {
    await env.DB.prepare(
      `INSERT INTO gex_snapshots
       (ts, symbol, scope, spot, net_gex, net_dex, wall, zero_gamma, regime, expiry)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      Date.parse(out.fetchedAt || out.asOf) || Date.now(),
      symbol, scope,
      Number(out.spot) || null, Number(out.netGex) || 0, Number(out.netDex) || 0,
      out.wall && Number(out.wall.strike) || null,
      Number(out.zeroGamma) || null,
      out.regime || null,
      out.expiryDate || null
    ).run();
  } catch (e) {
    console.error("gex snapshot insert failed", e);
  }
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (url.pathname === "/health") {
      return json({
        ok: true,
        service: "deltoro-gex",
        version: 2,
        now: new Date().toISOString(),
        providers: {
          deribit: true,
          polygon: !!env.POLYGON_API_KEY,
          tradier: !!env.TRADIER_TOKEN,
          history: !!env.DB,
        },
      }, 200, origin);
    }

    if (url.pathname === "/") {
      return json({
        ok: true,
        service: "deltoro-gex",
        endpoints: ["/health", "/gex?symbol=SPX", "/gex?symbol=BTC", "/gex?symbol=ETH"],
      }, 200, origin);
    }

    if (url.pathname === "/gex/history") {
      if (!env.DB) return json({ ok: false, error: "history_db_not_configured" }, 503, origin);
      const symbol = (url.searchParams.get("symbol") || "").trim().toUpperCase();
      const scope = (url.searchParams.get("scope") || "all").toLowerCase();
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit")) || 120));
      if (!symbol) return json({ ok: false, error: "symbol_required" }, 400, origin);
      const cache = typeof caches !== "undefined" ? caches.default : null;
      const cacheUrl = new URL(request.url);
      cacheUrl.searchParams.set("_origin", origin || "none");
      const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });
      if (cache) {
        const hit = await cache.match(cacheKey);
        if (hit) return hit;
      }
      try {
        const rows = await env.DB.prepare(
          `SELECT ts, spot, net_gex AS netGex, net_dex AS netDex, wall, zero_gamma AS zeroGamma, regime, expiry
           FROM gex_snapshots WHERE symbol = ? AND scope = ? ORDER BY ts DESC LIMIT ?`
        ).bind(symbol, scope, limit).all();
        const res = json({ ok: true, symbol, scope, rows: (rows.results || []).reverse() }, 200, origin);
        if (cache) {
          const headers = new Headers(res.headers);
          headers.set("Cache-Control", "public, max-age=45");
          const cachedResponse = new Response(res.clone().body, { status: 200, headers });
          const put = cache.put(cacheKey, cachedResponse.clone());
          if (ctx) ctx.waitUntil(put); else await put;
          return cachedResponse;
        }
        return res;
      } catch (e) {
        return json({ ok: false, error: "history_error", detail: String(e && e.message || e) }, 502, origin);
      }
    }

    if (url.pathname === "/client/config") {
      return json({
        ok: true,
        enabled: true,
        minAddonVersion: "1.0.0",
        aliases: {
          SP500: "SPX", SPX500: "SPX", US500: "SPX",
          NDX100: "NDX", US100: "NDX", XYZ100: "NDX",
          SILVER: "SLV", GOLD: "GLD",
        },
        privateSymbols: ["ANT", "ANTHROPIC"],
        coverageGate: 0.6,
        markerTiers: ["strong", "local"],
        tier1ProximityBp: 50,
        updatedAt: new Date().toISOString(),
      }, 200, origin, { "Cache-Control": "public, max-age=300" });
    }

    if (url.pathname === "/vendor") {
      if (!env.DB) return json({ ok: false, error: "vendor_db_not_configured" }, 503, origin);
      if (request.method === "POST") {
        let b;
        try { b = await request.json(); } catch { b = null; }
        if (!b || !b.vendor || !b.symbol) return json({ ok: false, error: "invalid_vendor_snapshot" }, 400, origin);
        const num = (v) => Number.isFinite(Number(v)) ? Number(v) : null;
        try {
          await env.DB.prepare(
            `INSERT INTO vendor_snapshots (ts, vendor, symbol, spot, net_gex, zero_gamma, wall, call_wall, put_wall, notes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            num(b.ts) || Date.now(), String(b.vendor).slice(0, 40), String(b.symbol).slice(0, 40).toUpperCase(),
            num(b.spot), num(b.netGex), num(b.zeroGamma), num(b.wall), num(b.callWall), num(b.putWall),
            b.notes ? String(b.notes).slice(0, 500) : null
          ).run();
          return json({ ok: true }, 200, origin);
        } catch (e) {
          return json({ ok: false, error: "vendor_write_failed", detail: String(e && e.message || e) }, 502, origin);
        }
      }
      const symbol = (url.searchParams.get("symbol") || "SPX").trim().toUpperCase();
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 10));
      try {
        const rows = await env.DB.prepare(
          `SELECT ts, vendor, symbol, spot, net_gex AS netGex, zero_gamma AS zeroGamma, wall,
                  call_wall AS callWall, put_wall AS putWall, notes
           FROM vendor_snapshots WHERE symbol = ? ORDER BY ts DESC LIMIT ?`
        ).bind(symbol, limit).all();
        return json({ ok: true, symbol, rows: rows.results || [] }, 200, origin);
      } catch (e) {
        return json({ ok: false, error: "vendor_read_failed", detail: String(e && e.message || e) }, 502, origin);
      }
    }

    if (url.pathname === "/markers") {
      if (!env.DB) return json({ ok: false, error: "marker_db_not_configured" }, 503, origin);
      if (request.method === "POST") {
        let b;
        try { b = await request.json(); } catch { b = null; }
        if (!b || typeof b.id !== "string" || !b.id || typeof b.symbol !== "string" || !b.symbol) {
          return json({ ok: false, error: "invalid_marker" }, 400, origin);
        }
        const num = (v) => Number.isFinite(Number(v)) ? Number(v) : null;
        try {
          await env.DB.prepare(
            `INSERT INTO marker_ledger
             (id, network, symbol, kind, side, entry, stop, target, result, mfe, mae, regime, wall, vwap, created_at, resolved_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               result = excluded.result, mfe = excluded.mfe, mae = excluded.mae,
               resolved_at = excluded.resolved_at`
          ).bind(
            b.id.slice(0, 160), String(b.network || "").slice(0, 20), String(b.symbol).slice(0, 40),
            String(b.kind || "").slice(0, 40), String(b.side || "").slice(0, 10),
            num(b.entry), num(b.stop), num(b.target), b.result ? String(b.result).slice(0, 10) : null,
            num(b.mfe), num(b.mae), String(b.regime || "").slice(0, 20), num(b.wall), num(b.vwap),
            num(b.createdAt) || Date.now(), b.result ? (num(b.resolvedAt) || Date.now()) : null
          ).run();
          return json({ ok: true }, 200, origin);
        } catch (e) {
          return json({ ok: false, error: "marker_write_failed", detail: String(e && e.message || e) }, 502, origin);
        }
      }
      const symbol = (url.searchParams.get("symbol") || "").trim().toUpperCase();
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit")) || 100));
      if (!symbol) return json({ ok: false, error: "symbol_required" }, 400, origin);
      try {
        const rows = await env.DB.prepare(
          `SELECT id, network, symbol, kind, side, entry, stop, target, result, mfe, mae, regime, wall, vwap,
                  created_at AS createdAt, resolved_at AS resolvedAt
           FROM marker_ledger WHERE symbol = ? ORDER BY created_at DESC LIMIT ?`
        ).bind(symbol, limit).all();
        return json({ ok: true, symbol, rows: rows.results || [] }, 200, origin);
      } catch (e) {
        return json({ ok: false, error: "marker_read_failed", detail: String(e && e.message || e) }, 502, origin);
      }
    }

    // Liquidation ladder proxy. Proliquid exposes it without auth but without CORS, so a
    // browser cannot read it directly. Reshaped to the two facts that matter: the nearest
    // big cluster each side of price, and how much is stacked there.
    if (url.pathname === "/liq") {
      const coin = (url.searchParams.get("symbol") || "BTC").trim().toUpperCase();
      const supported = ["BTC", "ETH", "SOL"];
      if (!supported.includes(coin)) return json({ ok: false, error: "unsupported_coin", supported }, 400, origin);
      const cache = typeof caches !== "undefined" ? caches.default : null;
      const cacheKey = new Request("https://liq.cache/" + coin, { method: "GET" });
      if (cache) {
        const hit = await cache.match(cacheKey);
        if (hit) return hit;
      }
      try {
        const upstream = await fetch("https://app.proliquid.xyz/api/liquidations/" + coin, { headers: { accept: "application/json" } });
        if (!upstream.ok) return json({ ok: false, error: "upstream_" + upstream.status }, 502, origin);
        const j = await upstream.json();
        const px = Number(j.price) || 0;
        if (!(px > 0)) return json({ ok: false, error: "no_price" }, 502, origin);
        const near = (arr) => {
          const rows = (arr || [])
            .filter((x) => Array.isArray(x) && Number(x[0]) > 0 && Number(x[1]) > 0)
            .map((x) => ({ px: Number(x[0]), size: Number(x[1]), bp: (Number(x[0]) / px - 1) * 1e4 }))
            .filter((x) => Math.abs(x.bp) <= 300);
          if (!rows.length) return null;
          const best = rows.reduce((a, b) => (b.size > a.size ? b : a));
          const total = rows.reduce((s, x) => s + x.size, 0);
          return {
            px: best.px,
            bp: Math.round(best.bp),
            size: +best.size.toFixed(2),
            totalSize: +total.toFixed(2),
            totalNotional: Math.round(total * px),
          };
        };
        const out = json({
          ok: true, coin, price: px, bound: j.percentageBound,
          long: near(j.long), short: near(j.short), source: "proliquid",
          note: "Liquidation clusters within 3% of price. Not dealer positioning.",
        }, 200, origin);
        if (cache) {
          const headers = new Headers(out.headers);
          headers.set("Cache-Control", "public, max-age=60");
          const cached = new Response(out.clone().body, { status: 200, headers });
          const put = cache.put(cacheKey, cached.clone());
          if (ctx) ctx.waitUntil(put); else await put;
          return cached;
        }
        return out;
      } catch (e) {
        return json({ ok: false, error: "liq_fetch_failed", detail: String((e && e.message) || e) }, 502, origin);
      }
    }

    if (url.pathname === "/gex") {
      const symbol = (url.searchParams.get("symbol") || "").trim().toUpperCase();
      if (!symbol) return json({ ok: false, error: "symbol_required" }, 400, origin);
      const scope = (url.searchParams.get("scope") || "all").toLowerCase();
      const safeScope = ["0dte", "nearest", "window", "all"].includes(scope) ? scope : "all";
      const cache = typeof caches !== "undefined" ? caches.default : null;
      const cacheUrl = new URL(request.url);
      cacheUrl.searchParams.set("_origin", origin || "none");
      const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });
      if (cache) {
        const hit = await cache.match(cacheKey);
        if (hit) return hit;
      }
      try {
        let res;
        if (symbol === "BTC" || symbol === "ETH") res = await deribitGex(symbol, origin);
        else if (env.TRADIER_TOKEN) res = await tradierGex(symbol, env.TRADIER_TOKEN, origin, safeScope);
        else if (env.POLYGON_API_KEY) return json({ ok: false, error: "polygon_adapter_pending", symbol }, 501, origin);
        else return json({ ok: false, error: "provider_not_configured", symbol }, 503, origin);
        if (res && res.ok && env.DB) {
          const out = await res.clone().json();
          await recordSnapshot(env, out, symbol, safeScope);
        }
        if (res && res.ok && cache) {
          const headers = new Headers(res.headers);
          headers.set("Cache-Control", "public, max-age=20");
          const cachedResponse = new Response(res.clone().body, { status: res.status, headers });
          const put = cache.put(cacheKey, cachedResponse.clone());
          if (ctx) ctx.waitUntil(put); else await put;
          return cachedResponse;
        }
        return res;
      } catch (e) {
        return json({ ok: false, error: "provider_error", detail: String(e && e.message || e) }, 502, origin);
      }
    }

    return json({ ok: false, error: "not_found" }, 404, origin);
  },

  async scheduled(event, env, ctx) {
    // Snapshot only while at least one of the tracked names actually has an open
    // options session (index GTH or equity RTH).
    const anyOpen = ["SPX", "NDX", "SPY", "QQQ"].some((s) => optionSession(s, Date.now()).open);
    if (!env.TRADIER_TOKEN || !env.DB || !anyOpen) return;
    for (const symbol of ["SPX", "NDX", "SPY", "QQQ"]) {
      try {
        const res = await tradierGex(symbol, env.TRADIER_TOKEN, "", "0dte");
        if (res && res.ok) {
          const out = await res.json();
          await recordSnapshot(env, out, symbol, "0dte");
        }
      } catch {}
    }
  },
};
