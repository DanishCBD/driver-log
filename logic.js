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
    let max = null, m;
    const rx = /RM\s*(\d{1,4}[.,]\d{2})/gi;
    while ((m = rx.exec(text))) { const v = toNum(m[1]); if (max === null || v > max) max = v; }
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
  module.exports = { num, haversineM, nearestLocation, parseOdometer, parseReceipt, monthKey, monthlyReport };
}
