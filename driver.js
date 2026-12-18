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

// ---------- photo reading (OCR) ----------
// One reading engine is kept for the whole visit, so only the first photo is slow.
let ocrWorker = null;
function getWorker() {
  if (!window.Tesseract) return Promise.reject(new Error('OCR not loaded'));
  if (!ocrWorker) ocrWorker = Tesseract.createWorker('eng');
  return ocrWorker;
}

// Copy part of the photo onto a canvas, enlarged so small digits are readable
function drawToCanvas(bmp, sx, sy, sw, sh, minW, maxW) {
  let scale = 1;
  if (sw < minW) scale = minW / sw;
  if (sw * scale > maxW) scale = maxW / sw;
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(sw * scale)); c.height = Math.max(1, Math.round(sh * scale));
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c;
}

function otsu(hist, n) {
  let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, max = 0, t = 127;
  for (let i = 0; i < 256; i++) {
    wB += hist[i]; if (!wB) continue;
    const wF = n - wB; if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF, between = wB * wF * (mB - mF) * (mB - mF);
    if (between > max) { max = between; t = i; }
  }
  return t;
}

// Three cleaned-up versions: high-contrast grey, black-on-white, white-on-black
function cleanVariants(canvas) {
  const w = canvas.width, h = canvas.height, n = w * h;
  const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  const gray = new Uint8ClampedArray(n), hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) { const v = (d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114) | 0; gray[i] = v; hist[v]++; }
  let lo = 0, hi = 255, acc = 0; const cut = n * 0.01;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > cut) { lo = v; break; } }
  acc = 0; for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > cut) { hi = v; break; } }
  const span = Math.max(1, hi - lo); hist.fill(0);
  for (let i = 0; i < n; i++) { const v = Math.max(0, Math.min(255, ((gray[i] - lo) * 255 / span) | 0)); gray[i] = v; hist[v]++; }
  const t = otsu(hist, n);
  const make = fn => {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d'), o = g.createImageData(w, h);
    for (let i = 0; i < n; i++) { const v = fn(gray[i]); o.data[i * 4] = o.data[i * 4 + 1] = o.data[i * 4 + 2] = v; o.data[i * 4 + 3] = 255; }
    g.putImageData(o, 0, 0); return c;
  };
  return [make(v => v), make(v => (v > t ? 255 : 0)), make(v => (v > t ? 0 : 255))];
}

// Read the photo (or one region of it) several ways
async function ocrPasses(bmp, region, type) {
  const [sx, sy, sw, sh] = region || [0, 0, bmp.width, bmp.height];
  const variants = cleanVariants(drawToCanvas(bmp, sx, sy, sw, sh, region ? 1200 : 1000, 2000));
  const use = type === 'arrival' ? variants : variants.slice(0, 2);   // receipts are dark print on light paper
  const worker = await getWorker();
  await worker.setParameters({
    tessedit_char_whitelist: type === 'arrival' ? '0123456789' : '',
    tessedit_pageseg_mode: region ? '7' : (type === 'arrival' ? '11' : '4')  // 7 = one line, 11 = scattered text, 4 = column
  });
  const results = [];
  for (let i = 0; i < use.length; i++) {
    $('#ocr-text').textContent = `Membaca gambar (${i + 1}/${use.length})… / Reading photo…`;
    // receipts: two different layout modes (6 = one text block, 4 = column) catch different lines
    if (type !== 'arrival' && !region) await worker.setParameters({ tessedit_pageseg_mode: i === 0 ? '6' : '4' });
    const { data } = await worker.recognize(use[i], {}, { text: true, blocks: true });
    results.push({ text: data.text || '', conf: data.confidence || 0, words: wordsOf(data) });
  }
  return results;
}

// Words with their position and size, from the reading engine's result
function wordsOf(data) {
  let ws = data.words;
  if (!ws || !ws.length) {
    ws = [];
    (data.blocks || []).forEach(b => (b.paragraphs || []).forEach(p => (p.lines || []).forEach(l => (l.words || []).forEach(w => ws.push(w)))));
  }
  return ws.filter(w => w && w.bbox).map(w => ({
    text: w.text, x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1, conf: w.confidence || 0
  }));
}

// The car's most recent odometer reading, to sanity-check the new one
async function loadLastOdo(car) {
  let q = sb.from('logs').select('odometer_km').not('odometer_km', 'is', null)
    .order('created_at', { ascending: false }).limit(1);
  if (car) q = q.eq('car_id', car.id);
  const { data, error } = await q;
  return !error && data && data.length ? Number(data[0].odometer_km) : null;
}

function setConfirmLabel() {
  const b = $('#btn-confirm');
  if (b.querySelector('.spinner')) return;
  b.textContent = cur && cur.warnAck ? '⚠ Hantar juga / Send anyway' : '✔ Hantar / Send';
  b.classList.toggle('danger', !!(cur && cur.warnAck));
}

// Show warnings for numbers that look wrong; returns the list
function checkFields() {
  if (!cur) return [];
  const w = [];
  if (cur.type === 'arrival') {
    const m = odometerWarning(num($('#f-odo').value), cur.lastOdo); if (m) w.push(m);
  } else {
    w.push(...receiptWarnings(num($('#f-amount').value), num($('#f-litres').value), num(settings?.fuel_price_rm)));
    const m = odometerWarning(num($('#f-odo2').value), cur.lastOdo); if (m) w.push(m);
  }
  $('#warn-box').innerHTML = w.map(x => '⚠️ ' + esc(x)).join('<br>');
  const key = JSON.stringify(w);
  if (key !== cur.lastWarn) { cur.warnAck = false; cur.lastWarn = key; setConfirmLabel(); }
  return w;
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
  cur.typed = false; cur.warnAck = false; cur.lastWarn = '[]'; cur.ocrValue = null;

  // Reset review screen
  cur.car = currentCar();
  cur.lastOdoP = loadLastOdo(cur.car).catch(() => null);
  $('#warn-box').innerHTML = '';
  $('#last-odo-hint').textContent = '';
  setConfirmLabel();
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
  readPhoto(null);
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

// region = [x, y, w, h] when the driver tapped part of the photo; null = whole photo
async function readPhoto(region) {
  const me = cur;
  if (!me || me.reading) return;
  me.reading = true;
  $('#ocr-dot').innerHTML = '<span class="spinner"></span>';
  try {
    if (!me.bmp) me.bmp = await createImageBitmap(me.blob);
    me.lastOdo = await me.lastOdoP;
    if (cur !== me) return;
    $('#last-odo-hint').textContent = me.lastOdo !== null
      ? `Bacaan terakhir kereta ini / Last reading: ${fmtNum(me.lastOdo)} km` : '';
    const results = await ocrPasses(me.bmp, region, me.type);
    if (cur !== me) return;                           // driver cancelled meanwhile
    const overwrite = !!region || !me.typed;          // a tap = the driver asked for a new reading
    me.ocrText = results.map(r => r.text).join('\n---\n').slice(0, 2000);
    let found = false;
    if (me.type === 'arrival') {
      const cands = [];
      results.forEach(r => {
        if (r.words && r.words.length) cands.push(...odometerCandidatesFromWords(r.words));
        else odometerCandidates(r.text).forEach(v => cands.push({ value: v, conf: r.conf }));
      });
      const v = chooseOdometer(cands, me.lastOdo);
      if (v !== null) { me.ocrValue = v; found = true; if (overwrite) $('#f-odo').value = v; }
    } else {
      const parsed = results.map(r => parseReceipt(r.text));
      let amount = vote(parsed.map(p => p.amount)), litres = vote(parsed.map(p => p.litres));
      if (region && amount === null && litres === null) {     // a tapped line with a bare number
        const m = results.map(r => r.text.match(/(\d{1,4}[.,]\d{2,3})/)).find(Boolean);
        if (m) amount = Number(m[1].replace(',', '.'));
      }
      if (amount !== null) { me.ocrValue = amount; found = true; if (overwrite) $('#f-amount').value = amount.toFixed(2); }
      if (litres !== null) { found = true; if (overwrite || !$('#f-litres').value) $('#f-litres').value = litres; }
    }
    if (overwrite) me.typed = false;
    $('#ocr-dot').innerHTML = found ? '<span class="ok">✔</span>' : '<span class="warn">✎</span>';
    $('#ocr-text').innerHTML = found
      ? 'Dibaca — sila semak. Salah? <b>Tekan pada nombor dalam gambar</b> untuk baca semula. / Read — please check. Wrong? Tap the number in the photo.'
      : 'Tidak dapat baca. <b>Tekan pada nombor dalam gambar</b>, atau taip sendiri. / Could not read. Tap the number in the photo, or type it.';
    checkFields();
  } catch (e) {
    if (cur === me) {
      $('#ocr-dot').innerHTML = '<span class="warn">✎</span>';
      $('#ocr-text').textContent = 'Taip nombor secara manual / Please type the number';
    }
  } finally {
    me.reading = false;
  }
}

// Driver taps the number in the photo → read just that strip again, enlarged
function onPreviewTap(e) {
  if (!cur || !cur.bmp) return;
  if (cur.reading) return toast('Sedang membaca, tunggu sebentar… / Still reading, please wait…');
  const r = e.currentTarget.getBoundingClientRect();
  const iw = cur.bmp.width, ih = cur.bmp.height;
  const scale = Math.min(r.width / iw, r.height / ih);         // the preview uses object-fit: contain
  const ox = (r.width - iw * scale) / 2, oy = (r.height - ih * scale) / 2;
  const x = (e.clientX - r.left - ox) / scale, y = (e.clientY - r.top - oy) / scale;
  if (x < 0 || y < 0 || x > iw || y > ih) return;
  const w = iw * (cur.type === 'arrival' ? 0.55 : 0.95), h = ih * (cur.type === 'arrival' ? 0.2 : 0.1);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  readPhoto([clamp(x - w / 2, 0, iw - w), clamp(y - h / 2, 0, ih - h), w, h]);
}

async function confirmLog() {
  if (!cur || !cur.pos) return;
  const isArr = cur.type === 'arrival';
  const odo = num(isArr ? $('#f-odo').value : $('#f-odo2').value);
  const amount = num($('#f-amount').value);
  const litres = num($('#f-litres').value);
  if (isArr && odo === null) return toast('Sila isi bacaan odometer / Please enter the odometer reading', 'bad');
  if (!isArr && amount === null) return toast('Sila isi jumlah RM / Please enter the amount', 'bad');

  // Numbers that look wrong: first tap shows the warning, second tap sends anyway
  const warnings = checkFields();
  if (warnings.length && !cur.warnAck) {
    cur.warnAck = true; setConfirmLabel();
    $('#warn-box').scrollIntoView({ behavior: 'smooth', block: 'center' });
    return toast('Sila semak amaran. Betulkan nombor, atau tekan sekali lagi untuk hantar juga. / Check the warning; fix the number or tap again to send anyway.', 'bad', 7000);
  }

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
      photo_path: path,
      note: warnings.length ? 'Sent despite warning: ' + warnings.join(' | ') : null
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
    btn.disabled = false; btn.textContent = ''; setConfirmLabel();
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
$('#preview').addEventListener('click', onPreviewTap);
['#f-odo', '#f-amount', '#f-litres', '#f-odo2'].forEach(s => $(s).addEventListener('input', () => {
  if (cur) { cur.typed = true; checkFields(); }
}));
$('#btn-retry-gps').addEventListener('click', () => {
  $('#btn-retry-gps').classList.add('hidden');
  $('#gps-dot').innerHTML = '<span class="spinner"></span>';
  $('#gps-text').textContent = 'Mencari lokasi… / Getting location…';
  locate();
});
$('#btn-home').addEventListener('click', () => { cur = null; show('screen-home'); loadRecent(); });

init();
