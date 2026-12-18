// ============ DRIVER PAGE ============
let profile = null, settings = null, locations = [], cars = [];

// ---------- car choice (only shown when there is more than one active car) ----------
function savedCarId() { try { return localStorage.getItem('driverlog-car'); } catch { return null; } }
function rememberCar(id) { try { localStorage.setItem('driverlog-car', String(id)); } catch {} }
function currentCar() {
  if (!cars.length) return null;
  const sel = $('#car-select').value || savedCarId();
  return cars.find(c => String(c.id) === String(sel)) || cars[0];
}
function carLabel(c) { return c ? (c.plate_no ? `${c.name} (${c.plate_no})` : c.name) : ''; }
async function loadCars() {
  const { data, error } = await sb.from('cars').select('*').eq('active', true).order('id');
  cars = error ? [] : (data || []);   // no cars table yet = single-car mode
  const box = $('#car-box');
  if (cars.length > 1) {
    const saved = savedCarId();
    $('#car-select').innerHTML = cars.map(c =>
      `<option value="${c.id}" ${String(c.id) === saved ? 'selected' : ''}>${esc(carLabel(c))}</option>`).join('');
    box.classList.remove('hidden');
  } else {
    box.classList.add('hidden');
  }
}
let cur = null; // the log being captured

function show(id) {
  $$('.screen').forEach(s => s.classList.add('hidden'));
  $('#' + id).classList.remove('hidden');
  window.scrollTo(0, 0);
}

function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('This phone has no GPS support in the browser.'));
    navigator.geolocation.getCurrentPosition(resolve, reject,
      { enableHighAccuracy: true, timeout: 25000, maximumAge: 0 });
  });
}

// Shrink photo to max 1600px so upload is fast and storage stays free
async function compress(file, max = 1600, quality = 0.8) {
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch { bmp = await createImageBitmap(file); }
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise(res => c.toBlob(res, 'image/jpeg', quality));
}

async function runOCR(blob, type) {
  if (!window.Tesseract) throw new Error('OCR not loaded');
  const worker = await Tesseract.createWorker('eng');
  try {
    if (type === 'arrival') await worker.setParameters({ tessedit_char_whitelist: '0123456789 ' });
    const { data } = await worker.recognize(blob);
    return data.text || '';
  } finally { await worker.terminate(); }
}

// ---------- startup ----------
async function init() {
  if (!configured) return show('screen-config');
  const { data: { session } } = await sb.auth.getSession();
  if (session) await afterLogin(); else show('screen-login');
}

async function afterLogin() {
  try {
    profile = await getProfile();
    [settings, locations] = await Promise.all([getSettings(), getLocations()]);
    await loadCars();
  } catch (e) {
    toast('Cannot load data: ' + e.message, 'bad', 6000);
  }
  $('#who').textContent = profile?.full_name || '';
  $('#btn-logout').classList.remove('hidden');
  show('screen-home');
  loadRecent();
  // Ask for GPS permission early and warm up the GPS
  getPosition().then(
    () => { $('#gps-hint').textContent = '🛰️ GPS sedia / GPS ready'; },
    () => { $('#gps-hint').innerHTML = '<span class="bad">⚠️ Sila benarkan lokasi (Location) untuk laman ini. / Please allow Location for this site.</span>'; }
  );
}

async function loadRecent() {
  const { data, error } = await sb.from('logs')
    .select('created_at, log_type, location_name, odometer_km, receipt_amount_rm')
    .order('created_at', { ascending: false }).limit(5);
  const ul = $('#recent');
  if (error) { ul.innerHTML = `<li class="bad">${esc(error.message)}</li>`; return; }
  if (!data.length) { ul.innerHTML = '<li class="muted">Tiada log lagi / No logs yet</li>'; return; }
  ul.innerHTML = data.map(l => `<li><b>${typeLabel(l.log_type)}</b> · ${esc(fmtDT(l.created_at))}<br>
    <span class="muted">${esc(l.location_name || 'Lokasi lain / Other location')}
    ${l.odometer_km != null ? ' · ' + fmtNum(l.odometer_km) + ' km' : ''}
    ${l.receipt_amount_rm != null ? ' · RM ' + fmtNum(l.receipt_amount_rm, 2) : ''}</span></li>`).join('');
}

// ---------- capture flow ----------
function startCapture(type) {
  cur = { type };
  const cam = $('#cam');
  cam.value = '';
  cam.click();
}

$('#cam').addEventListener('change', async (ev) => {
  const file = ev.target.files && ev.target.files[0];
  if (!file || !cur) return;

  // Must be a photo taken just now, not an old picture
  const ageMin = (Date.now() - file.lastModified) / 60000;
  if (file.lastModified && ageMin > 5) {
    toast('Sila ambil gambar BARU dengan kamera. / Please take a NEW photo with the camera.', 'bad', 6000);
    cur = null; return;
  }

  cur.deviceTime = new Date().toISOString();
  cur.blob = await compress(file);
  cur.pos = null;

  // Reset review screen
  cur.car = currentCar();
  $('#review-title').textContent = (cur.type === 'refuel' ? '⛽ Isi minyak / Refuel' : '📍 Sampai / Arrived') +
    (cars.length > 1 && cur.car ? ' · ' + carLabel(cur.car) : '');
  $('#preview').src = URL.createObjectURL(cur.blob);
  $('#fields-arrival').classList.toggle('hidden', cur.type !== 'arrival');
  $('#fields-refuel').classList.toggle('hidden', cur.type !== 'refuel');
  ['#f-odo', '#f-amount', '#f-litres', '#f-odo2'].forEach(s => $(s).value = '');
  $('#btn-confirm').disabled = true;
  $('#btn-retry-gps').classList.add('hidden');
  $('#gps-dot').innerHTML = '<span class="spinner"></span>';
  $('#gps-text').textContent = 'Mencari lokasi… / Getting location…';
  $('#ocr-dot').innerHTML = '<span class="spinner"></span>';
  $('#ocr-text').textContent = 'Membaca gambar… / Reading photo… (first time may take ~30s)';
  show('screen-review');

  locate();
  readPhoto();
});

async function locate() {
  try {
    const p = await getPosition();
    cur.pos = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy };
    const near = nearestLocation(cur.pos.lat, cur.pos.lng, locations);
    cur.near = near;
    $('#gps-dot').innerHTML = '<span class="ok">✔</span>';
    $('#gps-text').innerHTML = near
      ? `Di / At <b>${esc(near.loc.name)}</b> <span class="muted">(±${Math.round(cur.pos.acc)} m)</span>`
      : `Lokasi dirakam / Location recorded <span class="muted">(±${Math.round(cur.pos.acc)} m)</span>`;
    $('#btn-confirm').disabled = false;
  } catch (e) {
    $('#gps-dot').innerHTML = '<span class="bad">✖</span>';
    $('#gps-text').innerHTML = '<span class="bad">Lokasi gagal. Hidupkan GPS & benarkan Location. / Location failed. Turn on GPS and allow Location.</span>';
    $('#btn-retry-gps').classList.remove('hidden');
  }
}

async function readPhoto() {
  try {
    const text = await runOCR(cur.blob, cur.type);
    cur.ocrText = text;
    if (cur.type === 'arrival') {
      const v = parseOdometer(text);
      cur.ocrValue = v;
      if (v !== null && !$('#f-odo').value) $('#f-odo').value = v;
      $('#ocr-text').textContent = v !== null ? 'Nombor dibaca — sila semak / Number read — please check' : 'Tidak dapat baca — taip nombor / Could not read — type the number';
    } else {
      const r = parseReceipt(text);
      cur.ocrValue = r.amount;
      if (r.amount !== null && !$('#f-amount').value) $('#f-amount').value = r.amount.toFixed(2);
      if (r.litres !== null && !$('#f-litres').value) $('#f-litres').value = r.litres;
      $('#ocr-text').textContent = r.amount !== null ? 'Resit dibaca — sila semak / Receipt read — please check' : 'Tidak dapat baca — taip jumlah / Could not read — type the amount';
    }
    $('#ocr-dot').innerHTML = cur.ocrValue !== null ? '<span class="ok">✔</span>' : '<span class="warn">✎</span>';
  } catch (e) {
    $('#ocr-dot').innerHTML = '<span class="warn">✎</span>';
    $('#ocr-text').textContent = 'Taip nombor secara manual / Please type the number';
  }
}

async function confirmLog() {
  if (!cur || !cur.pos) return;
  const isArr = cur.type === 'arrival';
  const odo = num(isArr ? $('#f-odo').value : $('#f-odo2').value);
  const amount = num($('#f-amount').value);
  const litres = num($('#f-litres').value);
  if (isArr && odo === null) return toast('Sila isi bacaan odometer / Please enter the odometer reading', 'bad');
  if (!isArr && amount === null) return toast('Sila isi jumlah RM / Please enter the amount', 'bad');

  const btn = $('#btn-confirm');
  btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Menghantar…';
  try {
    const { data: { user } } = await sb.auth.getUser();
    const path = `${user.id}/${Date.now()}-${cur.type}.jpg`;
    const up = await sb.storage.from('photos').upload(path, cur.blob, { contentType: 'image/jpeg' });
    if (up.error) throw up.error;

    const entered = isArr ? odo : amount;
    const row = {
      log_type: cur.type,
      device_time: cur.deviceTime,
      lat: cur.pos.lat, lng: cur.pos.lng, accuracy_m: cur.pos.acc,
      location_id: cur.near ? cur.near.loc.id : null,
      location_name: cur.near ? cur.near.loc.name : null,
      odometer_km: odo,
      receipt_amount_rm: isArr ? null : amount,
      receipt_litres: isArr ? null : litres,
      ocr_text: (cur.ocrText || '').slice(0, 2000),
      ocr_value: cur.ocrValue ?? null,
      edited_by_driver: cur.ocrValue == null || Number(cur.ocrValue) !== Number(entered),
      photo_path: path
    };
    if (cur.car) row.car_id = cur.car.id;   // only when the cars table exists
    const { data: saved, error } = await sb.from('logs').insert(row).select().single();
    if (error) throw error;

    notifyEmail(saved);
    $('#done-summary').textContent =
      `${typeLabel(saved.log_type)} · ${fmtDT(saved.created_at)} · ${saved.location_name || 'Other location'}` +
      (cars.length > 1 && cur.car ? ` · ${carLabel(cur.car)}` : '');
    show('screen-done');
  } catch (e) {
    toast('Gagal hantar / Failed to send: ' + e.message, 'bad', 7000);
  } finally {
    btn.disabled = false; btn.textContent = '✔ Hantar / Send';
  }
}

function notifyEmail(log) {
  if (!window.emailjs || !CFG.EMAILJS_PUBLIC_KEY || !CFG.EMAILJS_SERVICE_ID || !CFG.EMAILJS_TEMPLATE_ID) return;
  if (!settings || !settings.notify_email || settings.notify_every_log === false) return;
  const details = log.log_type === 'refuel'
    ? `Amount: RM ${fmtNum(log.receipt_amount_rm, 2)}${log.receipt_litres != null ? ' · ' + log.receipt_litres + ' L' : ''}${log.odometer_km != null ? ' · Odometer ' + fmtNum(log.odometer_km) + ' km' : ''}`
    : `Odometer: ${fmtNum(log.odometer_km)} km`;
  const carLine = cur && cur.car ? ` · Car: ${carLabel(cur.car)}` : '';
  emailjs.send(CFG.EMAILJS_SERVICE_ID, CFG.EMAILJS_TEMPLATE_ID, {
    to_email: settings.notify_email,
    driver_name: profile?.full_name || 'Driver',
    log_type: log.log_type === 'refuel' ? 'Refuel' : 'Arrival',
    log_time: fmtDT(log.created_at),
    location: log.location_name || 'Other location',
    details: details + carLine,
    map_link: mapsLink(log.lat, log.lng)
  }, { publicKey: CFG.EMAILJS_PUBLIC_KEY }).catch(err => console.warn('Email failed', err));
}

// ---------- events ----------
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const { error } = await sb.auth.signInWithPassword({
    email: $('#email').value.trim(), password: $('#password').value
  });
  if (error) return toast('Log masuk gagal / Sign-in failed: ' + error.message, 'bad');
  afterLogin();
});
$('#btn-logout').addEventListener('click', async () => { await sb.auth.signOut(); location.reload(); });
$$('.big-btn').forEach(b => b.addEventListener('click', () => startCapture(b.dataset.type)));
$('#car-select').addEventListener('change', (e) => { rememberCar(e.target.value); toast('Kereta ditukar / Car changed: ' + carLabel(currentCar()), 'ok'); });
$('#btn-cancel').addEventListener('click', () => { cur = null; show('screen-home'); });
$('#btn-confirm').addEventListener('click', confirmLog);
$('#btn-retry-gps').addEventListener('click', () => {
  $('#btn-retry-gps').classList.add('hidden');
  $('#gps-dot').innerHTML = '<span class="spinner"></span>';
  $('#gps-text').textContent = 'Mencari lokasi… / Getting location…';
  locate();
});
$('#btn-home').addEventListener('click', () => { cur = null; show('screen-home'); loadRecent(); });

init();
