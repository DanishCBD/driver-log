// Pure helper logic shared by the driver and management pages.
// (No browser APIs here, so it can be unit-tested.)

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Distance in metres between two GPS points
function haversineM(lat1, lng1, lat2, lng2) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Closest key location within its radius, or null
function nearestLocation(lat, lng, locations) {
  let best = null;
  for (const loc of locations || []) {
    const d = haversineM(lat, lng, loc.lat, loc.lng);
    if (d <= (loc.radius_m || 300) && (!best || d < best.distance)) best = { loc, distance: d };
  }
  return best;
}

// Read the odometer value out of OCR text
function parseOdometer(text) {
  if (!text) return null;
  const t = text.replace(/[oO]/g, '0').replace(/[lI|]/g, '1');
  const groups = t.match(/\d{3,7}/g);
  if (!groups) return null;
  groups.sort((a, b) => b.length - a.length || Number(b) - Number(a));
  return Number(groups[0]);
}

// All plausible odometer numbers (3–7 digits) in OCR text
function odometerCandidates(text) {
  if (!text) return [];
  const t = text.replace(/[oO]/g, '0').replace(/[lI|]/g, '1');
  const out = [];
  for (const line of t.split(/\r?\n/)) {
    const groups = line.match(/\d+/g) || [];
    for (let i = 0; i < groups.length; i++) {
      let joined = '';
      for (let j = i; j < groups.length; j++) {          // "198 138" is often one number split by a gap
        joined += groups[j];
        if (joined.length > 7) break;
        if (joined.length >= 3) out.push(Number(joined));
      }
    }
  }
  return out;
}

// Odometer candidates from OCR words with positions: words = [{text, x0, y0, x1, y1, conf}].
// Neighbouring words of the same height on the same line are joined ("198 138" → 198138).
// Each candidate carries its character height h: the odometer is usually the biggest text.
function odometerCandidatesFromWords(words) {
  const ws = (words || []).map(w => ({
    t: String(w.text || '').replace(/[oO]/g, '0').replace(/[lI|]/g, '1').replace(/\D/g, ''),
    x0: w.x0, x1: w.x1, y0: w.y0, y1: w.y1, h: w.y1 - w.y0, conf: w.conf || 0
  })).filter(w => w.t && w.h > 0);
  // the next word to the right on the same line, of similar size and close enough
  const nextRight = prev => {
    let best = null;
    for (const w of ws) {
      if (w === prev) continue;
      const sameLine = Math.min(prev.y1, w.y1) - Math.max(prev.y0, w.y0) > 0.6 * Math.min(prev.h, w.h);
      const sameSize = Math.max(prev.h, w.h) / Math.min(prev.h, w.h) < 1.8;
      const gap = w.x0 - prev.x1, hh = Math.min(prev.h, w.h);
      if (sameLine && sameSize && gap >= -0.2 * hh && gap <= 1.6 * hh && (!best || w.x0 < best.x0)) best = w;
    }
    return best;
  };
  const out = [];
  for (const start of ws) {
    let joined = '', h = start.h, conf = 0, k = 0, w = start;
    const seen = new Set();
    while (w && !seen.has(w)) {
      seen.add(w);
      joined += w.t; h = Math.min(h, w.h); conf += w.conf; k++;
      if (joined.length > 7) break;
      if (joined.length >= 3) out.push({ value: Number(joined), conf: conf / k, h });
      if (joined.length === 7) {        // a stray mark read as an extra digit at either end
        out.push({ value: Number(joined.slice(1)), conf: 0.9 * conf / k, h });
        out.push({ value: Number(joined.slice(0, 6)), conf: 0.8 * conf / k, h });
      }
      w = nextRight(w);
    }
  }
  return out;
}

// Pick the best odometer reading from several OCR passes.
// cands: [{value, conf (0-100), h?}]; last: car's previous reading or null
function chooseOdometer(cands, last) {
  const score = new Map();
  const maxH = Math.max(0, ...(cands || []).map(c => c.h || 0));
  for (const c of cands || []) {
    if (!Number.isFinite(c.value)) continue;
    const len = String(Math.round(c.value)).length;
    let s = 1 + (c.conf || 0) / 100;                       // seen once, weighted by OCR confidence
    if (maxH && c.h) s += 3 * (c.h / maxH) ** 2;           // bigger characters = more likely the odometer
    if (len >= 5 && len <= 6) s += 0.5;                    // typical odometer length
    else if (len === 7) s -= 0.5;
    if (last !== null && last !== undefined) {
      const d = c.value - last;
      if (d >= 0 && d <= 2000) s += 4 - Math.min(d, 2000) / 1000;  // close above the last reading
      else s -= 3;
    }
    score.set(c.value, (score.get(c.value) || 0) + s);
  }
  let best = null, bestS = -Infinity;
  for (const [v, s] of score) if (s > bestS || (s === bestS && v > best)) { best = v; bestS = s; }
  return best;
}

// Warning (BM / English) when an odometer reading looks wrong, else null
function odometerWarning(value, last) {
  if (value === null || value === undefined || last === null || last === undefined) return null;
  const d = value - last;
  if (d < 0) return `Lebih rendah daripada bacaan terakhir (${last.toLocaleString('en-MY')} km). / Lower than the last reading.`;
  if (d > 2000) return `${d.toLocaleString('en-MY')} km lebih tinggi daripada bacaan terakhir (${last.toLocaleString('en-MY')} km). / Much higher than the last reading.`;
  return null;
}

// Most common non-null value (ties: the earliest seen)
function vote(values) {
  const n = new Map(); let best = null, bestN = 0;
  for (const v of values) if (v !== null && v !== undefined) n.set(v, (n.get(v) || 0) + 1);
  for (const v of values) if (v !== null && v !== undefined && n.get(v) > bestN) { best = v; bestN = n.get(v); }
  return best;
}

// Warnings for a petrol receipt entry (BM / English)
function receiptWarnings(amount, litres, price) {
  const w = [];
  if (amount !== null && amount !== undefined) {
    if (amount <= 0) w.push('Jumlah RM mesti lebih daripada 0. / Amount must be more than 0.');
    else if (amount > 400) w.push(`RM ${amount.toFixed(2)} sangat tinggi untuk satu isian. / Very high for one fill-up.`);
  }
  if (amount && litres && price) {
    const perL = amount / litres;
    if (perL < price * 0.8 || perL > price * 1.25)
      w.push(`RM ${amount.toFixed(2)} ÷ ${litres} L = RM ${perL.toFixed(2)}/L, tidak sepadan dengan harga RM ${Number(price).toFixed(2)}/L. / Amount and litres do not match the fuel price.`);
  }
  if (litres !== null && litres !== undefined && (litres <= 0 || litres > 100))
    w.push(`${litres} L tidak munasabah. / Litres look wrong.`);
  return w;
}

function toNum(s) { return Number(String(s).replace(',', '.')); }

// Read amount (RM) and litres out of a petrol receipt
function parseReceipt(text) {
  const out = { amount: null, litres: null };
  if (!text) return out;
  const lines = text.split(/\r?\n/);
  const money = /(\d{1,4}[.,]\d{2})(?!\d)/g;

  // Litres: "25.43 L", "25.430 LTR", or a line saying litre/volume
  const lm = text.match(/(\d{1,3}[.,]\d{2,3})\s*(l|ltr|ltrs|litre|liter|litres|liters)\b/i);
  if (lm) out.litres = toNum(lm[1]);
  else {
    for (const ln of lines) {
      if (/(litre|liter|ltr|volume|isipadu)/i.test(ln)) {
        const m = ln.match(/(\d{1,3}[.,]\d{2,3})/);
        if (m) { out.litres = toNum(m[1]); break; }
      }
    }
  }

  // Amount: prefer the TOTAL / JUMLAH line
  for (const ln of lines) {
    if (/(total|jumlah|amount|amaun|grand)/i.test(ln) && !/sub\s*total/i.test(ln)) {
      const all = ln.match(money);
      if (all) { out.amount = toNum(all[all.length - 1]); break; }
    }
  }
  if (out.amount === null) {
    // otherwise the largest RM figure, skipping price-per-litre, cash paid and change lines
    let max = null, m;
    for (const ln of lines) {
      if (/(price|harga|\/\s*l\b|per\s*lit|cash|tunai|change|baki|rounding)/i.test(ln)) continue;
      const rx = /RM\s*(\d{1,4}[.,]\d{2})/gi;
      while ((m = rx.exec(ln))) { const v = toNum(m[1]); if (max === null || v > max) max = v; }
    }
    out.amount = max;
  }
  return out;
}

// "2026-12" in Malaysia time
function monthKey(iso) {
  const d = new Date(new Date(iso).getTime() + 8 * 3600e3);
  return d.toISOString().slice(0, 7);
}

// Mileage vs petrol claim, per month
function monthlyReport(logs, s) {
  s = s || {};
  const sorted = (logs || []).filter(l => l.created_at)
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  const months = {};
  const get = k => months[k] || (months[k] = {
    month: k, km: 0, readings: 0, anomalies: 0, arrivals: 0, refuels: 0,
    claimed_rm: 0, claimed_litres: 0
  });
  const MAXJ = 2000; // largest believable distance between two logs (km)
  const ok = (a, b) => a !== null && b !== null && b - a >= 0 && b - a <= MAXJ;
  const odoAt = sorted.map(l => num(l.odometer_km));
  const nextOdo = i => { for (let j = i + 1; j < odoAt.length; j++) if (odoAt[j] !== null) return odoAt[j]; return null; };
  let prev = null;
  for (let i = 0; i < sorted.length; i++) {
    const l = sorted[i];
    const r = get(monthKey(l.created_at));
    if (l.log_type === 'arrival') r.arrivals++;
    if (l.log_type === 'refuel') {
      r.refuels++;
      r.claimed_rm += num(l.receipt_amount_rm) || 0;
      r.claimed_litres += num(l.receipt_litres) || 0;
    }
    const odo = num(l.odometer_km);
    if (odo !== null) {
      r.readings++;
      if (prev === null) prev = odo;
      else {
        const d = odo - prev;
        if (d >= 0 && d <= MAXJ) { r.km += d; prev = odo; }
        else {
          // Reading went backwards or jumped: one of the two readings is wrong.
          r.anomalies++;
          const nx = nextOdo(i);
          // If the next reading agrees with THIS one and not with the old one,
          // the OLD reading was the wrong one: restart counting from here.
          if (ok(odo, nx) && !ok(prev, nx)) prev = odo;
        }
      }
    }
  }
  const L = num(s.fuel_l_per_100km), price = num(s.fuel_price_rm), tol = num(s.tolerance_pct) ?? 15;
  return Object.values(months).sort((a, b) => b.month.localeCompare(a.month)).map(r => {
    r.claimed_rm = Math.round(r.claimed_rm * 100) / 100;
    r.claimed_litres = Math.round(r.claimed_litres * 100) / 100;
    r.expected_litres = L ? Math.round(r.km * L) / 100 : null;
    r.expected_rm = (r.expected_litres !== null && price) ? Math.round(r.expected_litres * price * 100) / 100 : null;
    r.variance_pct = null; r.basis = null;
    if (r.expected_rm !== null && r.claimed_rm > 0) {
      r.basis = 'RM';
      r.variance_pct = r.expected_rm > 0 ? Math.round((r.claimed_rm - r.expected_rm) / r.expected_rm * 1000) / 10 : null;
    } else if (r.expected_litres !== null && r.claimed_litres > 0) {
      r.basis = 'litres';
      r.variance_pct = r.expected_litres > 0 ? Math.round((r.claimed_litres - r.expected_litres) / r.expected_litres * 1000) / 10 : null;
    }
    r.flag = (r.variance_pct !== null && r.variance_pct > tol) ||
             (r.km === 0 && (r.claimed_rm > 0 || r.claimed_litres > 0));
    return r;
  });
}

if (typeof module !== 'undefined') {
  module.exports = { num, haversineM, nearestLocation, parseOdometer, parseReceipt, monthKey, monthlyReport,
    odometerCandidates, odometerCandidatesFromWords, chooseOdometer, odometerWarning, vote, receiptWarnings };
}
