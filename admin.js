// ============ MANAGEMENT PAGE ============
let settings = null, locations = [], monthLogs = [];
let mapOverview = null, mapLoc = null, locLayer = null, pinMarker = null;
let currentTab = 'overview';

function showScreen(id) {
  ['screen-config', 'screen-login', 'screen-denied', 'screen-app'].forEach(s => $('#' + s).classList.add('hidden'));
  $('#' + id).classList.remove('hidden');
}

function thisMonth() {
  return monthKey(new Date().toISOString());
}

function monthRange(ym) {
  const [y, m] = ym.split('-').map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  return [`${ym}-01T00:00:00+08:00`, `${next}-01T00:00:00+08:00`];
}

function makeMap(el) {
  const m = L.map(el).setView([3.4, 101.6], 9); // Klang Valley / Tg Malim area
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '&copy; OpenStreetMap contributors'
  }).addTo(m);
  return m;
}

// ---------- startup ----------
async function init() {
  if (!configured) return showScreen('screen-config');
  const { data: { session } } = await sb.auth.getSession();
  if (session) await afterLogin(); else showScreen('screen-login');
}

async function afterLogin() {
  let profile;
  try { profile = await getProfile(); } catch (e) { toast(e.message, 'bad'); }
  $('#who').textContent = profile?.full_name || '';
  $('#btn-logout').classList.remove('hidden');
  if (!profile || profile.role !== 'admin') return showScreen('screen-denied');
  showScreen('screen-app');
  $('#logs-month').value = thisMonth();
  [settings, locations] = await Promise.all([getSettings(), getLocations()]);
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
  if (currentTab === 'settings') fillSettings();
}

function subscribeLive() {
  sb.channel('logs-live')
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'logs' }, (payload) => {
      const l = payload.new;
      toast(`New log: ${typeLabel(l.log_type)} · ${l.location_name || 'other location'}`, 'ok', 6000);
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
  return data;
}

function logRowsHTML(rows, withActions) {
  if (!rows.length) return '<tr><td class="muted">No logs.</td></tr>';
  return `<thead><tr><th>Time (server)</th><th>Type</th><th>Location</th>
    <th class="num">Odometer km</th><th class="num">RM</th><th class="num">Litres</th><th>Checks</th>${withActions ? '<th></th>' : ''}</tr></thead>
    <tbody>${rows.map(l => {
      const checks = [];
      if (l.edited_by_driver) checks.push('<span class="pill warn" title="Driver typed or changed the number the OCR read">edited</span>');
      if (l.accuracy_m > 100) checks.push(`<span class="pill warn" title="GPS accuracy">GPS ±${Math.round(l.accuracy_m)}m</span>`);
      if (l.device_time && Math.abs(new Date(l.device_time) - new Date(l.created_at)) > 10 * 60000)
        checks.push('<span class="pill bad" title="Phone clock differs from server time by >10 min">time?</span>');
      return `<tr>
        <td>${esc(fmtDT(l.created_at))}</td>
        <td>${typeLabel(l.log_type)}</td>
        <td>${l.lat != null ? `<a href="${mapsLink(l.lat, l.lng)}" target="_blank" rel="noopener">${esc(l.location_name || 'Other')}</a>` : '—'}</td>
        <td class="num">${fmtNum(l.odometer_km)}</td>
        <td class="num">${fmtNum(l.receipt_amount_rm, 2)}</td>
        <td class="num">${fmtNum(l.receipt_litres, 2)}</td>
        <td>${checks.join(' ') || '<span class="pill ok">ok</span>'}</td>
        ${withActions ? `<td><button class="btn small ghost" data-photo="${l.id}">Photo</button>
          <button class="btn small danger" data-del="${l.id}">✕</button></td>` : ''}
      </tr>`;
    }).join('')}</tbody>`;
}

// ---------- OVERVIEW ----------
async function loadOverview() {
  const [from, to] = monthRange(thisMonth());
  const [latest, month, all] = await Promise.all([
    fetchLogs(null, null, null).then(r => r.slice(0, 10)),
    fetchLogs(from, to, null),
    fetchAllForReport()
  ]);
  const rep = monthlyReport(all, settings).find(r => r.month === thisMonth());
  $('#stats').innerHTML = [
    ['Logs this month', month.length],
    ['Km this month', rep ? fmtNum(rep.km) : '0'],
    ['Petrol claimed (RM)', rep ? fmtNum(rep.claimed_rm, 2) : '0.00'],
    ['Expected (RM)', rep && rep.expected_rm != null ? fmtNum(rep.expected_rm, 2) : '<span class="muted" style="font-size:14px">set fuel use</span>'],
    ['Status', rep ? (rep.flag ? '<span class="pill bad">FLAG</span>' : '<span class="pill ok">OK</span>') : '—']
  ].map(([k, v]) => `<div class="stat"><div class="v">${v}</div><div class="k">${k}</div></div>`).join('');

  $('#tbl-latest').innerHTML = logRowsHTML(latest, false);

  // map
  mapOverview.eachLayer(l => { if (!(l instanceof L.TileLayer)) mapOverview.removeLayer(l); });
  locations.forEach(loc => L.circle([loc.lat, loc.lng], { radius: loc.radius_m, color: '#0b3d91', weight: 1, fillOpacity: .08 })
    .addTo(mapOverview).bindTooltip(loc.name));
  const last = latest.find(l => l.lat != null);
  if (last) {
    L.marker([last.lat, last.lng]).addTo(mapOverview)
      .bindPopup(`<b>${typeLabel(last.log_type)}</b><br>${esc(fmtDT(last.created_at))}<br>${esc(last.location_name || 'Other location')}`).openPopup();
    mapOverview.setView([last.lat, last.lng], 14);
    $('#last-info').textContent = `${last.profiles?.full_name || 'Driver'} · ${fmtDT(last.created_at)} · ${last.location_name || 'Other location'}`;
  } else {
    $('#last-info').textContent = 'No location logged yet.';
  }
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
  const { data, error } = await sb.storage.from('photos').createSignedUrl(l.photo_path, 600);
  if (error) return toast(error.message, 'bad');
  $('#modal-body').innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center">
      <h3>${typeLabel(l.log_type)} · ${esc(fmtDT(l.created_at))}</h3>
      <button class="btn small ghost" id="modal-close">Close</button></div>
    <img src="${data.signedUrl}" alt="Log photo">
    <p><b>Location:</b> ${esc(l.location_name || 'Other')} · <a href="${mapsLink(l.lat, l.lng)}" target="_blank" rel="noopener">Open in Google Maps</a>
      · GPS ±${Math.round(l.accuracy_m || 0)} m</p>
    <p><b>Entered:</b> ${l.odometer_km != null ? fmtNum(l.odometer_km) + ' km ' : ''}${l.receipt_amount_rm != null ? '· RM ' + fmtNum(l.receipt_amount_rm, 2) : ''}
      ${l.receipt_litres != null ? '· ' + fmtNum(l.receipt_litres, 2) + ' L' : ''}
      · <b>OCR read:</b> ${l.ocr_value != null ? esc(l.ocr_value) : '—'}</p>
    <p class="muted">Phone time: ${esc(fmtDT(l.device_time))} · Server time: ${esc(fmtDT(l.created_at))}</p>`;
  $('#modal').classList.remove('hidden');
  $('#modal-close').onclick = () => $('#modal').classList.add('hidden');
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
    'Phone time': fmtDT(l.device_time)
  }));
  const all = await fetchAllForReport();
  const sheet2 = monthlyReport(all, settings).map(r => ({
    'Month': r.month, 'Km driven': r.km, 'Arrivals': r.arrivals, 'Refuels': r.refuels,
    'Claimed (RM)': r.claimed_rm, 'Claimed (L)': r.claimed_litres,
    'Expected (L)': r.expected_litres ?? '', 'Expected (RM)': r.expected_rm ?? '',
    'Variance %': r.variance_pct ?? '', 'Flag': r.flag ? 'FLAG' : 'OK',
    'Odometer anomalies': r.anomalies
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sheet1.length ? sheet1 : [{ Note: 'No logs this month' }]), 'Logs ' + ym);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sheet2.length ? sheet2 : [{ Note: 'No data' }]), 'Mileage vs Claim');
  const s = settings || {};
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([{
    'Car model': s.car_model, 'Plate': s.plate_no, 'L/100km': s.fuel_l_per_100km,
    'RM/litre': s.fuel_price_rm, 'Tolerance %': s.tolerance_pct, 'Exported': fmtDT(new Date().toISOString())
  }]), 'Settings');
  XLSX.writeFile(wb, `Driver-Log-${ym}.xlsx`);
}

// ---------- REPORT ----------
async function fetchAllForReport() {
  const { data, error } = await sb.from('logs')
    .select('created_at, log_type, odometer_km, receipt_amount_rm, receipt_litres')
    .order('created_at', { ascending: true });
  if (error) { toast(error.message, 'bad'); return []; }
  return data;
}

async function loadReport() {
  const rep = monthlyReport(await fetchAllForReport(), settings);
  $('#report-warn').innerHTML = (!settings?.fuel_l_per_100km)
    ? '<p class="warn">⚠️ Set the car\'s average fuel use in <b>Car &amp; Settings</b> to calculate expected fuel.</p>' : '';
  if (!rep.length) { $('#tbl-report').innerHTML = '<tr><td class="muted">No data yet.</td></tr>'; return; }
  $('#tbl-report').innerHTML = `<thead><tr><th>Month</th><th class="num">Km</th><th class="num">Arrivals</th><th class="num">Refuels</th>
    <th class="num">Claimed RM</th><th class="num">Claimed L</th><th class="num">Expected L</th><th class="num">Expected RM</th>
    <th class="num">Variance</th><th>Status</th></tr></thead><tbody>${rep.map(r => `
    <tr class="${r.flag ? 'flag' : ''}"><td>${r.month}</td><td class="num">${fmtNum(r.km)}</td>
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

// ---------- SETTINGS ----------
function fillSettings() {
  const s = settings || {};
  $('#s-car').value = s.car_model || ''; $('#s-plate').value = s.plate_no || '';
  $('#s-l100').value = s.fuel_l_per_100km ?? ''; $('#s-price').value = s.fuel_price_rm ?? '';
  $('#s-tol').value = s.tolerance_pct ?? 15; $('#s-email').value = s.notify_email || '';
  $('#s-every').checked = s.notify_every_log !== false;
}

async function saveSettings(e) {
  e.preventDefault();
  const row = {
    car_model: $('#s-car').value.trim(), plate_no: $('#s-plate').value.trim(),
    fuel_l_per_100km: num($('#s-l100').value), fuel_price_rm: num($('#s-price').value),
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
$$('.tabs button').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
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
$('#settings-form').addEventListener('submit', saveSettings);

init();
