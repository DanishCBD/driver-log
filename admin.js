// ============ MANAGEMENT PAGE ============
let settings = null, locations = [], cars = [], monthLogs = [], adminProfile = null;
let carsReady = true;        // false if update-cars.sql has not been run yet
let carFilter = '';          // '' = all cars, else a car id (string)
let mapOverview = null, mapLoc = null, locLayer = null, pinMarker = null;
let currentTab = 'overview';

function showScreen(id) {
  ['screen-config', 'screen-login', 'screen-denied', 'screen-app'].forEach(s => $('#' + s).classList.add('hidden'));
  $('#' + id).classList.remove('hidden');
}

function thisMonth() { return monthKey(new Date().toISOString()); }

function monthRange(ym) {
  const [y, m] = ym.split('-').map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  return [`${ym}-01T00:00:00+08:00`, `${next}-01T00:00:00+08:00`];
}

function makeMap(el) {
  const m = L.map(el).setView([3.4, 101.6], 9);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '&copy; OpenStreetMap contributors'
  }).addTo(m);
  return m;
}

// ---------- cars ----------
async function loadCars() {
  const { data, error } = await sb.from('cars').select('*').order('id');
  if (error) {
    carsReady = false; cars = [];
    $('#cars-warn').innerHTML = `<div class="card" style="background:#fef0c7"><b>One-time update needed:</b> run <code>update-cars.sql</code> in Supabase SQL Editor to enable car management. (${esc(error.message)})</div>`;
  } else {
    carsReady = true; cars = data || [];
    $('#cars-warn').innerHTML = cars.length ? '' :
      '<div class="card" style="background:#fef0c7">No car yet — add one in <b>Cars &amp; Settings</b>.</div>';
  }
  renderCarFilter();
}

const multiCar = () => cars.length > 1;
const defaultCarId = () => cars.length ? cars[0].id : null;
const carOf = l => l.car_id ?? defaultCarId();
function carName(id) {
  const c = cars.find(x => String(x.id) === String(id));
  return c ? (c.plate_no ? `${c.name} (${c.plate_no})` : c.name) : '—';
}

function renderCarFilter() {
  const box = $('#car-filter-box');
  box.classList.toggle('hidden', !multiCar());
  if (!multiCar()) { carFilter = ''; return; }
  if (carFilter && !cars.some(c => String(c.id) === carFilter)) carFilter = '';
  $('#car-filter').innerHTML = '<option value="">All cars</option>' +
    cars.map(c => `<option value="${c.id}" ${String(c.id) === carFilter ? 'selected' : ''}>${esc(carName(c.id))}${c.active ? '' : ' (inactive)'}</option>`).join('');
}

const selectedCars = () => carFilter ? cars.filter(c => String(c.id) === carFilter) : cars;
const matchesFilter = l => !carFilter || String(carOf(l)) === carFilter;

// Mileage vs claim for each selected car (each with its own fuel use)
function carReports(allLogs) {
  if (!cars.length) {
    return monthlyReport(allLogs, settings).map(r => ({ ...r, car: '—', car_id: null }));
  }
  const out = [];
  for (const c of selectedCars()) {
    const mine = allLogs.filter(l => String(carOf(l)) === String(c.id));
    if (!mine.length) continue;
    const s = { ...settings, fuel_l_per_100km: c.fuel_l_per_100km };
    monthlyReport(mine, s).forEach(r => out.push({ ...r, car: carName(c.id), car_id: c.id }));
  }
  return out.sort((a, b) => b.month.localeCompare(a.month) || String(a.car).localeCompare(String(b.car)));
}

// ---------- startup ----------
async function init() {
  if (!configured) return showScreen('screen-config');
  const { data: { session } } = await sb.auth.getSession();
  if (session) await afterLogin(); else showScreen('screen-login');
}

async function afterLogin() {
  let profile, err;
  const { data: { user } } = await sb.auth.getUser();
  try { profile = await getProfile(); } catch (e) { err = e; toast(e.message, 'bad', 8000); }
  $('#who').textContent = profile?.full_name || user?.email || '';
  $('#btn-logout').classList.remove('hidden');
  if (!profile || profile.role !== 'admin') {
    $('#denied-detail').textContent =
      `Signed in as: ${user?.email || 'unknown'}. ` +
      (err ? `Database error: ${err.message}` :
       profile ? `Role in database: ${profile.role}.` : 'No profile row found for this account.');
    return showScreen('screen-denied');
  }
  adminProfile = profile;
  showScreen('screen-app');
  $('#logs-month').value = thisMonth();
  [settings, locations] = await Promise.all([getSettings(), getLocations()]);
  await loadCars();
  mapOverview = makeMap('map-overview');
  await loadOverview();
  subscribeLive();
}

function switchTab(name) {
  currentTab = name;
  $$('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  $$('.tab').forEach(t => t.classList.add('hidden'));
  $('#tab-' + name).classList.remove('hidden');
  refreshTab();
}

function refreshTab() {
  if (currentTab === 'overview') { loadOverview(); setTimeout(() => mapOverview.invalidateSize(), 50); }
  if (currentTab === 'logs') loadLogs();
  if (currentTab === 'report') loadReport();
  if (currentTab === 'locations') loadLocationsTab();
  if (currentTab === 'settings') loadSettingsTab();
}

function subscribeLive() {
  sb.channel('logs-live')
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'logs' }, (payload) => {
      const l = payload.new;
      toast(`New log: ${typeLabel(l.log_type)} · ${l.location_name || 'other location'}${multiCar() ? ' · ' + carName(carOf(l)) : ''}`, 'ok', 6000);
      refreshTab();
    }).subscribe();
}

// ---------- shared ----------
async function fetchLogs(from, to, type) {
  let q = sb.from('logs').select('*, profiles(full_name)').order('created_at', { ascending: false });
  if (from) q = q.gte('created_at', from);
  if (to) q = q.lt('created_at', to);
  if (type) q = q.eq('log_type', type);
  const { data, error } = await q;
  if (error) { toast(error.message, 'bad'); return []; }
  return data.filter(matchesFilter);
}

async function fetchAllForReport() {
  const cols = 'created_at, log_type, odometer_km, receipt_amount_rm, receipt_litres' + (carsReady ? ', car_id' : '');
  const { data, error } = await sb.from('logs').select(cols).order('created_at', { ascending: true });
  if (error) { toast(error.message, 'bad'); return []; }
  return data;
}

function logRowsHTML(rows, withActions) {
  if (!rows.length) return '<tr><td class="muted">No logs.</td></tr>';
  const showCar = multiCar();
  return `<thead><tr><th>Time (server)</th>${showCar ? '<th>Car</th>' : ''}<th>Type</th><th>Location</th>
    <th class="num">Odometer km</th><th class="num">RM</th><th class="num">Litres</th><th>Checks</th>${withActions ? '<th></th>' : ''}</tr></thead>
    <tbody>${rows.map(l => {
      const checks = [];
      if (l.note && l.note.includes('Corrected by')) checks.push('<span class="pill info" title="Figures corrected by management; open Photo / Edit for history">corrected</span>');
      if (l.note && l.note.includes('Sent despite warning')) checks.push('<span class="pill bad" title="The driver was warned the number looked wrong and sent it anyway; open Photo / Edit">warning</span>');
      if (l.edited_by_driver) checks.push('<span class="pill warn" title="Driver typed or changed the number the OCR read">edited</span>');
      if (l.accuracy_m > 100) checks.push(`<span class="pill warn" title="GPS accuracy">GPS ±${Math.round(l.accuracy_m)}m</span>`);
      if (l.device_time && Math.abs(new Date(l.device_time) - new Date(l.created_at)) > 10 * 60000)
        checks.push('<span class="pill bad" title="Phone clock differs from server time by >10 min">time?</span>');
      return `<tr>
        <td>${esc(fmtDT(l.created_at))}</td>
        ${showCar ? `<td>${esc(carName(carOf(l)))}</td>` : ''}
        <td>${typeLabel(l.log_type)}</td>
        <td>${l.lat != null ? `<a href="${mapsLink(l.lat, l.lng)}" target="_blank" rel="noopener">${esc(l.location_name || 'Other')}</a>` : '—'}</td>
        <td class="num">${fmtNum(l.odometer_km)}</td>
        <td class="num">${fmtNum(l.receipt_amount_rm, 2)}</td>
        <td class="num">${fmtNum(l.receipt_litres, 2)}</td>
        <td>${checks.join(' ') || '<span class="pill ok">ok</span>'}</td>
        ${withActions ? `<td><button class="btn small ghost" data-photo="${l.id}">Photo / Edit</button>
          <button class="btn small danger" data-del="${l.id}">✕</button></td>` : ''}
      </tr>`;
    }).join('')}</tbody>`;
}

// ---------- OVERVIEW ----------
async function loadOverview() {
  const [from, to] = monthRange(thisMonth());
  const [all, month, forReport] = await Promise.all([
    fetchLogs(null, null, null), fetchLogs(from, to, null), fetchAllForReport()
  ]);
  const latest = all.slice(0, 10);
  const reps = carReports(forReport).filter(r => r.month === thisMonth());
  const sum = k => reps.reduce((a, r) => a + (r[k] || 0), 0);
  const expectedKnown = reps.length && reps.every(r => r.expected_rm !== null || r.km === 0);
  const flagged = reps.some(r => r.flag);
  $('#stats').innerHTML = [
    ['Logs this month', month.length],
    ['Km this month', fmtNum(sum('km'))],
    ['Petrol claimed (RM)', fmtNum(sum('claimed_rm'), 2)],
    ['Expected (RM)', expectedKnown ? fmtNum(sum('expected_rm'), 2) : '<span class="muted" style="font-size:14px">set fuel use &amp; price</span>'],
    ['Status', reps.length ? (flagged ? '<span class="pill bad">FLAG</span>' : '<span class="pill ok">OK</span>') : '—']
  ].map(([k, v]) => `<div class="stat"><div class="v">${v}</div><div class="k">${k}${multiCar() && !carFilter && k !== 'Status' ? ' · all cars' : ''}</div></div>`).join('');

  $('#tbl-latest').innerHTML = logRowsHTML(latest, false);

  // map: last known location of each selected car
  mapOverview.eachLayer(l => { if (!(l instanceof L.TileLayer)) mapOverview.removeLayer(l); });
  locations.forEach(loc => L.circle([loc.lat, loc.lng], { radius: loc.radius_m, color: '#0b3d91', weight: 1, fillOpacity: .08 })
    .addTo(mapOverview).bindTooltip(loc.name));
  const lasts = [];
  const groups = cars.length ? selectedCars().map(c => c.id) : [null];
  for (const id of groups) {
    const l = all.find(x => x.lat != null && (id === null || String(carOf(x)) === String(id)));
    if (l) lasts.push(l);
  }
  lasts.forEach(l => {
    L.marker([l.lat, l.lng]).addTo(mapOverview)
      .bindPopup(`<b>${typeLabel(l.log_type)}</b>${multiCar() ? ' · ' + esc(carName(carOf(l))) : ''}<br>${esc(fmtDT(l.created_at))}<br>${esc(l.location_name || 'Other location')}`)
      .bindTooltip(multiCar() ? carName(carOf(l)) : '', { permanent: multiCar(), direction: 'top', offset: [-15, -12] });
  });
  if (lasts.length === 1) {
    mapOverview.setView([lasts[0].lat, lasts[0].lng], 14);
  } else if (lasts.length > 1) {
    mapOverview.fitBounds(L.latLngBounds(lasts.map(l => [l.lat, l.lng])).pad(0.3), { maxZoom: 14 });
  }
  $('#last-info').textContent = lasts.length
    ? lasts.map(l => `${multiCar() ? carName(carOf(l)) + ': ' : ''}${l.profiles?.full_name || 'Driver'} · ${fmtDT(l.created_at)} · ${l.location_name || 'Other location'}`).join('  |  ')
    : 'No location logged yet.';
}

// ---------- LOGS ----------
async function loadLogs() {
  const [from, to] = monthRange($('#logs-month').value || thisMonth());
  monthLogs = await fetchLogs(from, to, $('#logs-type').value);
  $('#tbl-logs').innerHTML = logRowsHTML(monthLogs, true);
}

async function showPhoto(id) {
  const l = monthLogs.find(x => String(x.id) === String(id));
  if (!l) return;
  let imgHTML = '<p class="muted">No photo.</p>';
  if (l.photo_path) {
    const { data, error } = await sb.storage.from('photos').createSignedUrl(l.photo_path, 600);
    imgHTML = error ? `<p class="bad">${esc(error.message)}</p>` : `<img src="${data.signedUrl}" alt="Log photo">`;
  }
  $('#modal-body').innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center">
      <h3>${typeLabel(l.log_type)} · ${esc(fmtDT(l.created_at))}</h3>
      <button class="btn small ghost" id="modal-close">Close</button></div>
    ${imgHTML}
    <p>${multiCar() ? `<b>Car:</b> ${esc(carName(carOf(l)))} · ` : ''}<b>Location:</b> ${esc(l.location_name || 'Other')}
      ${l.lat != null ? `· <a href="${mapsLink(l.lat, l.lng)}" target="_blank" rel="noopener">Open in Google Maps</a> · GPS ±${Math.round(l.accuracy_m || 0)} m` : ''}</p>
    <p><b>Driver:</b> ${esc(l.profiles?.full_name || '—')} · <b>OCR read:</b> ${l.ocr_value != null ? esc(l.ocr_value) : '—'}</p>
    <p class="muted">Phone time: ${esc(fmtDT(l.device_time))} · Server time: ${esc(fmtDT(l.created_at))}</p>
    <div class="card" style="background:#f8f9fb;margin-top:12px">
      <h3>Correct the figures</h3>
      <p class="muted">Compare with the photo above. The change and who made it are recorded on the log.</p>
      <div class="row">
        <div><label for="e-odo">Odometer (km)</label><input id="e-odo" type="number" inputmode="numeric" value="${l.odometer_km ?? ''}"></div>
        ${l.log_type === 'refuel' ? `
        <div><label for="e-amt">Amount (RM)</label><input id="e-amt" type="number" step="0.01" value="${l.receipt_amount_rm ?? ''}"></div>
        <div><label for="e-lit">Litres</label><input id="e-lit" type="number" step="0.01" value="${l.receipt_litres ?? ''}"></div>` : ''}
      </div>
      <div class="row">
        <div><label for="e-loc">Location</label>
          <select id="e-loc"><option value="">Other location</option>${locations.map(x =>
            `<option value="${x.id}" ${String(x.id) === String(l.location_id) ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></div>
        ${cars.length > 1 ? `<div><label for="e-car">Car</label>
          <select id="e-car">${cars.map(c => `<option value="${c.id}" ${String(c.id) === String(carOf(l)) ? 'selected' : ''}>${esc(carName(c.id))}</option>`).join('')}</select></div>` : ''}
      </div>
      <p></p>
      <button class="btn" id="e-save">Save correction</button>
      ${l.note ? `<p class="muted" style="white-space:pre-line;margin-top:12px"><b>History &amp; warnings:</b>\n${esc(l.note)}</p>` : ''}
    </div>`;
  $('#modal').classList.remove('hidden');
  $('#modal-close').onclick = () => $('#modal').classList.add('hidden');
  $('#e-save').onclick = () => saveCorrection(l);
}

async function saveCorrection(l) {
  const row = {}, changes = [];
  const show = v => (v === null || v === undefined || v === '') ? '—' : v;
  const odo = num($('#e-odo').value);
  if (odo !== num(l.odometer_km)) { row.odometer_km = odo; changes.push(`odometer ${show(l.odometer_km)} → ${show(odo)}`); }
  if (l.log_type === 'refuel') {
    const amt = num($('#e-amt').value), lit = num($('#e-lit').value);
    if (amt === null) return toast('A refuel needs an RM amount', 'bad');
    if (amt !== num(l.receipt_amount_rm)) { row.receipt_amount_rm = amt; changes.push(`RM ${show(l.receipt_amount_rm)} → ${amt}`); }
    if (lit !== num(l.receipt_litres)) { row.receipt_litres = lit; changes.push(`litres ${show(l.receipt_litres)} → ${show(lit)}`); }
  } else if (odo === null) return toast('An arrival needs an odometer reading', 'bad');
  const locId = $('#e-loc').value;
  const newLoc = locId ? locations.find(x => String(x.id) === locId) : null;
  if ((newLoc ? String(newLoc.id) : '') !== (l.location_id != null ? String(l.location_id) : '')) {
    row.location_id = newLoc ? newLoc.id : null;
    row.location_name = newLoc ? newLoc.name : null;
    changes.push(`location ${l.location_name || 'Other'} → ${newLoc ? newLoc.name : 'Other'}`);
  }
  if ($('#e-car')) {
    const newCar = $('#e-car').value;
    if (newCar !== String(carOf(l))) {
      row.car_id = Number(newCar);
      changes.push(`car ${carName(carOf(l))} → ${carName(newCar)}`);
    }
  }
  if (!changes.length) return toast('Nothing changed');
  const stamp = `Corrected by ${adminProfile?.full_name || 'management'} on ${fmtDT(new Date().toISOString())}: ${changes.join('; ')}`;
  row.note = l.note ? `${l.note}\n${stamp}` : stamp;
  const { error } = await sb.from('logs').update(row).eq('id', l.id);
  if (error) return toast('Could not save: ' + error.message, 'bad');
  toast('Correction saved', 'ok');
  $('#modal').classList.add('hidden');
  loadLogs();
}

async function deleteLog(id) {
  const l = monthLogs.find(x => String(x.id) === String(id));
  if (!l || !confirm(`Delete this log (${fmtDT(l.created_at)})? This cannot be undone.`)) return;
  if (l.photo_path) await sb.storage.from('photos').remove([l.photo_path]);
  const { error } = await sb.from('logs').delete().eq('id', id);
  if (error) return toast(error.message, 'bad');
  toast('Deleted', 'ok'); loadLogs();
}

async function downloadExcel() {
  const ym = $('#logs-month').value || thisMonth();
  const [from, to] = monthRange(ym);
  const rows = await fetchLogs(from, to, null);
  const sheet1 = rows.slice().reverse().map(l => ({
    'Date & time (MYT)': fmtDT(l.created_at),
    'Car': cars.length ? carName(carOf(l)) : '',
    'Driver': l.profiles?.full_name || '',
    'Type': l.log_type === 'refuel' ? 'Refuel' : 'Arrival',
    'Location': l.location_name || 'Other',
    'Latitude': l.lat, 'Longitude': l.lng,
    'GPS accuracy (m)': l.accuracy_m != null ? Math.round(l.accuracy_m) : '',
    'Google Maps': l.lat != null ? mapsLink(l.lat, l.lng) : '',
    'Odometer (km)': l.odometer_km ?? '',
    'Receipt (RM)': l.receipt_amount_rm ?? '',
    'Litres': l.receipt_litres ?? '',
    'OCR read': l.ocr_value ?? '',
    'Edited by driver': l.edited_by_driver ? 'Yes' : 'No',
    'Phone time': fmtDT(l.device_time),
    'Management corrections': l.note || ''
  }));
  const sheet2 = carReports(await fetchAllForReport()).map(r => ({
    'Month': r.month, 'Car': r.car, 'Km driven': r.km, 'Arrivals': r.arrivals, 'Refuels': r.refuels,
    'Claimed (RM)': r.claimed_rm, 'Claimed (L)': r.claimed_litres,
    'Expected (L)': r.expected_litres ?? '', 'Expected (RM)': r.expected_rm ?? '',
    'Variance %': r.variance_pct ?? '', 'Flag': r.flag ? 'FLAG' : 'OK',
    'Odometer anomalies': r.anomalies
  }));
  const s = settings || {};
  const sheet3 = (cars.length ? cars : [{}]).map(c => ({
    'Car': c.name || s.car_model || '', 'Plate': c.plate_no ?? s.plate_no ?? '',
    'L/100km': c.fuel_l_per_100km ?? s.fuel_l_per_100km ?? '', 'Active': c.active === false ? 'No' : 'Yes',
    'RM/litre': s.fuel_price_rm, 'Tolerance %': s.tolerance_pct, 'Exported': fmtDT(new Date().toISOString())
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sheet1.length ? sheet1 : [{ Note: 'No logs this month' }]), 'Logs ' + ym);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sheet2.length ? sheet2 : [{ Note: 'No data' }]), 'Mileage vs Claim');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sheet3), 'Settings');
  const suffix = carFilter ? '-' + carName(carFilter).replace(/[^A-Za-z0-9]+/g, '-') : '';
  XLSX.writeFile(wb, `Driver-Log-${ym}${suffix}.xlsx`);
}

// ---------- REPORT ----------
async function loadReport() {
  const rep = carReports(await fetchAllForReport());
  const missing = selectedCars().filter(c => !c.fuel_l_per_100km).map(c => carName(c.id));
  const warns = [];
  if (missing.length) warns.push(`Set the average fuel use for: <b>${missing.map(esc).join(', ')}</b>`);
  if (!settings?.fuel_price_rm) warns.push('Set the fuel price (RM/litre)');
  $('#report-warn').innerHTML = warns.length ? `<p class="warn">⚠️ ${warns.join(' · ')} in <b>Cars &amp; Settings</b>.</p>` : '';
  if (!rep.length) { $('#tbl-report').innerHTML = '<tr><td class="muted">No data yet.</td></tr>'; return; }
  const showCar = cars.length > 0;
  $('#tbl-report').innerHTML = `<thead><tr><th>Month</th>${showCar ? '<th>Car</th>' : ''}<th class="num">Km</th><th class="num">Arrivals</th><th class="num">Refuels</th>
    <th class="num">Claimed RM</th><th class="num">Claimed L</th><th class="num">Expected L</th><th class="num">Expected RM</th>
    <th class="num">Variance</th><th>Status</th></tr></thead><tbody>${rep.map(r => `
    <tr class="${r.flag ? 'flag' : ''}"><td>${r.month}</td>${showCar ? `<td>${esc(r.car)}</td>` : ''}<td class="num">${fmtNum(r.km)}</td>
    <td class="num">${r.arrivals}</td><td class="num">${r.refuels}</td>
    <td class="num">${fmtNum(r.claimed_rm, 2)}</td><td class="num">${fmtNum(r.claimed_litres, 2)}</td>
    <td class="num">${r.expected_litres != null ? fmtNum(r.expected_litres, 1) : '—'}</td>
    <td class="num">${r.expected_rm != null ? fmtNum(r.expected_rm, 2) : '—'}</td>
    <td class="num">${r.variance_pct != null ? (r.variance_pct > 0 ? '+' : '') + r.variance_pct + '% <span class="muted">(' + r.basis + ')</span>' : '—'}</td>
    <td>${r.flag ? '<span class="pill bad">FLAG</span>' : '<span class="pill ok">OK</span>'}
      ${r.anomalies ? `<span class="pill warn" title="Odometer went backwards or jumped >2000 km">${r.anomalies} odometer check</span>` : ''}</td>
    </tr>`).join('')}</tbody>`;
}

// ---------- LOCATIONS ----------
async function loadLocationsTab() {
  locations = await getLocations();
  if (!mapLoc) {
    mapLoc = makeMap('map-locations');
    locLayer = L.layerGroup().addTo(mapLoc);
    mapLoc.on('click', e => setPin(e.latlng.lat, e.latlng.lng));
  }
  setTimeout(() => mapLoc.invalidateSize(), 50);
  locLayer.clearLayers();
  locations.forEach(loc => {
    L.circle([loc.lat, loc.lng], { radius: loc.radius_m, color: '#0b3d91', weight: 1, fillOpacity: .12 }).addTo(locLayer);
    L.marker([loc.lat, loc.lng]).addTo(locLayer).bindTooltip(loc.name, { permanent: true, direction: 'top', offset: [-15, -12] });
  });
  if (locations.length) mapLoc.fitBounds(L.latLngBounds(locations.map(l => [l.lat, l.lng])).pad(0.3), { maxZoom: 14 });

  $('#tbl-locations').innerHTML = locations.length ? `<thead><tr><th>Name</th><th>Latitude</th><th>Longitude</th><th class="num">Radius (m)</th><th></th></tr></thead>
    <tbody>${locations.map(l => `<tr><td>${esc(l.name)}</td><td>${l.lat.toFixed(6)}</td><td>${l.lng.toFixed(6)}</td><td class="num">${l.radius_m}</td>
    <td><button class="btn small ghost" data-edit-loc="${l.id}">Edit</button> <button class="btn small danger" data-del-loc="${l.id}">✕</button></td></tr>`).join('')}</tbody>`
    : '<tr><td class="muted">No key locations yet. Add one above.</td></tr>';
}

function setPin(lat, lng) {
  $('#loc-lat').value = (+lat).toFixed(6);
  $('#loc-lng').value = (+lng).toFixed(6);
  if (pinMarker) mapLoc.removeLayer(pinMarker);
  pinMarker = L.circle([lat, lng], { radius: +$('#loc-radius').value || 300, color: '#e8790c' }).addTo(mapLoc);
}

function clearLocForm() {
  $('#loc-form').reset(); $('#loc-id').value = ''; $('#loc-radius').value = 300;
  $('#loc-form-title').textContent = 'Add key location';
  if (pinMarker) { mapLoc.removeLayer(pinMarker); pinMarker = null; }
}

async function saveLocation(e) {
  e.preventDefault();
  const row = {
    name: $('#loc-name').value.trim(),
    lat: Number($('#loc-lat').value), lng: Number($('#loc-lng').value),
    radius_m: Number($('#loc-radius').value) || 300
  };
  const id = $('#loc-id').value;
  const { error } = id ? await sb.from('locations').update(row).eq('id', id) : await sb.from('locations').insert(row);
  if (error) return toast(error.message, 'bad');
  toast('Location saved', 'ok'); clearLocForm(); loadLocationsTab();
}

// ---------- CARS & SETTINGS ----------
async function loadSettingsTab() {
  settings = await getSettings();
  await loadCars();
  const s = settings || {};
  $('#s-price').value = s.fuel_price_rm ?? '';
  $('#s-tol').value = s.tolerance_pct ?? 15;
  $('#s-email').value = s.notify_email || '';
  $('#s-every').checked = s.notify_every_log !== false;
  if (!carsReady) {
    $('#tbl-cars').innerHTML = '<tr><td class="bad">Run update-cars.sql in Supabase first (see the yellow note above).</td></tr>';
    return;
  }
  $('#tbl-cars').innerHTML = cars.length ? `<thead><tr><th>Name</th><th>Plate</th><th class="num">L/100km</th><th>Status</th><th></th></tr></thead>
    <tbody>${cars.map(c => `<tr><td>${esc(c.name)}</td><td>${esc(c.plate_no || '')}</td>
      <td class="num">${c.fuel_l_per_100km ?? '<span class="warn">not set</span>'}</td>
      <td>${c.active ? '<span class="pill ok">active</span>' : '<span class="pill warn">inactive</span>'}</td>
      <td><button class="btn small ghost" data-edit-car="${c.id}">Edit</button></td></tr>`).join('')}</tbody>`
    : '<tr><td class="muted">No cars yet. Add one below.</td></tr>';
}

function clearCarForm() {
  $('#car-form').reset(); $('#car-id').value = ''; $('#car-active').checked = true;
  $('#car-form-title').textContent = 'Add car';
}

async function saveCar(e) {
  e.preventDefault();
  if (!carsReady) return toast('Run update-cars.sql in Supabase first', 'bad');
  const row = {
    name: $('#car-name').value.trim(), plate_no: $('#car-plate').value.trim(),
    fuel_l_per_100km: num($('#car-l100').value), active: $('#car-active').checked
  };
  const id = $('#car-id').value;
  const { error } = id ? await sb.from('cars').update(row).eq('id', id) : await sb.from('cars').insert(row);
  if (error) return toast(error.message, 'bad');
  toast('Car saved', 'ok'); clearCarForm(); loadSettingsTab();
}

async function saveSettings(e) {
  e.preventDefault();
  const row = {
    fuel_price_rm: num($('#s-price').value),
    tolerance_pct: num($('#s-tol').value) ?? 15, notify_email: $('#s-email').value.trim(),
    notify_every_log: $('#s-every').checked, updated_at: new Date().toISOString()
  };
  const { data, error } = await sb.from('settings').update(row).eq('id', 1).select().single();
  if (error) return toast(error.message, 'bad');
  settings = data; toast('Settings saved', 'ok');
}

// ---------- events ----------
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const { error } = await sb.auth.signInWithPassword({ email: $('#email').value.trim(), password: $('#password').value });
  if (error) return toast('Sign-in failed: ' + error.message, 'bad');
  afterLogin();
});
$('#btn-logout').addEventListener('click', async () => { await sb.auth.signOut(); location.reload(); });
$('#btn-denied-logout').addEventListener('click', async () => { await sb.auth.signOut(); location.reload(); });
$$('.tabs button').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
$('#car-filter').addEventListener('change', (e) => { carFilter = e.target.value; refreshTab(); });
$('#logs-month').addEventListener('change', loadLogs);
$('#logs-type').addEventListener('change', loadLogs);
$('#btn-excel').addEventListener('click', downloadExcel);
$('#tbl-logs').addEventListener('click', (e) => {
  const p = e.target.closest('[data-photo]'); if (p) return showPhoto(p.dataset.photo);
  const d = e.target.closest('[data-del]'); if (d) return deleteLog(d.dataset.del);
});
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') $('#modal').classList.add('hidden'); });
$('#loc-form').addEventListener('submit', saveLocation);
$('#loc-clear').addEventListener('click', clearLocForm);
$('#loc-paste').addEventListener('input', (e) => {
  const m = e.target.value.match(/(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/);
  if (m) { setPin(m[1], m[2]); mapLoc.setView([+m[1], +m[2]], 15); }
});
$('#loc-radius').addEventListener('input', () => { if (pinMarker) pinMarker.setRadius(+$('#loc-radius').value || 300); });
$('#tbl-locations').addEventListener('click', async (e) => {
  const ed = e.target.closest('[data-edit-loc]');
  if (ed) {
    const l = locations.find(x => String(x.id) === ed.dataset.editLoc);
    $('#loc-id').value = l.id; $('#loc-name').value = l.name; $('#loc-radius').value = l.radius_m;
    $('#loc-form-title').textContent = 'Edit: ' + l.name;
    setPin(l.lat, l.lng); mapLoc.setView([l.lat, l.lng], 15);
    return;
  }
  const del = e.target.closest('[data-del-loc]');
  if (del && confirm('Delete this key location? Past logs keep their location name.')) {
    const { error } = await sb.from('locations').delete().eq('id', del.dataset.delLoc);
    if (error) return toast(error.message, 'bad');
    loadLocationsTab();
  }
});
$('#car-form').addEventListener('submit', saveCar);
$('#car-clear').addEventListener('click', clearCarForm);
$('#tbl-cars').addEventListener('click', (e) => {
  const ed = e.target.closest('[data-edit-car]');
  if (!ed) return;
  const c = cars.find(x => String(x.id) === ed.dataset.editCar);
  $('#car-id').value = c.id; $('#car-name').value = c.name; $('#car-plate').value = c.plate_no || '';
  $('#car-l100').value = c.fuel_l_per_100km ?? ''; $('#car-active').checked = !!c.active;
  $('#car-form-title').textContent = 'Edit: ' + c.name;
});
$('#settings-form').addEventListener('submit', saveSettings);

init();
