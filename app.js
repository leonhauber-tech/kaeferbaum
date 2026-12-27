/* Baum-Melder Gut Haushof – App (PWA), Version 4.2: Kompass-Führung zum Baum
   Version 4: allgemeiner Melder (Einzelbaum/Gruppe, Art, Hand/Harvester, Zuweisung beim Melden)
   Version 3: Fotos aus Galerie/Kamera, Bäume auf der Karte setzen
   Basis: Version 2
   Rollen: admin (Besitzer) sieht alles und weist zu; arbeiter sieht seine zugewiesenen Bäume und hakt sie ab. */
'use strict';

/* ================= Einstellungen ================= */
const CONFIG = {
  // URL der Apps-Script-Web-App (endet auf /exec) – nach der Bereitstellung hier eintragen:
  API_URL: 'https://script.google.com/macros/s/AKfycbzMrzMEuTMDjE5W_DO64ZGtJTKRkOeEOPu9V98FgveULOTvDwNJwwZB6zbppaxidy_hyw/exec',
  // Startansicht der Karte (Raum Bogen) – nach dem ersten Öffnen merkt sich die App die letzte Ansicht.
  START: [48.91, 12.69],
  START_ZOOM: 14,
  SYNC_INTERVALL_MS: 60000,
};

const BASEMAP_URL = 'https://sgx.geodatenzentrum.de/wmts_basemapde/tile/1.0.0/de_basemapde_web_raster_farbe/default/GLOBAL_WEBMERCATOR/{z}/{y}/{x}.png';
const DOP_WMS = 'https://geoservices.bayern.de/od/wms/dop/v1/dop40';

const STATUS = {
  zu_pruefen: { label: 'Zu prüfen (Drohne)', farbe: '#8e44ad', aufgabe: 'Prüfen' },
  gemeldet:   { label: 'Gemeldet',           farbe: '#c0392b', aufgabe: 'Markieren' },
  markiert:   { label: 'Markiert',           farbe: '#e67e22', aufgabe: 'Fällen' },
  gefaellt:   { label: 'Gefällt',            farbe: '#c9a400', aufgabe: 'Abfahren/entrinden' },
  abgefahren: { label: 'Aufgearbeitet/abgefahren', farbe: '#2e8b3e', aufgabe: 'Erledigt' },
  verworfen:  { label: 'Kein Befall',        farbe: '#7f8c8d', aufgabe: 'Erledigt' },
};
const ARTEN = ['Standard-Fällung', 'Wipfelabriss', 'Hänger', 'Zwiesel', 'Käferbaum'];
const FAELLUNG = { offen: 'Fällung offen', Hand: '✋ Per Hand', Harvester: '🚜 Harvester' };
const artText = m => (m.umfang === 'Gruppe' || m.anzahl > 1 ? 'Gruppe ' + (m.anzahl || '') + ' × ' : '') + (m.art || 'Käferbaum');
const WORKFLOW = ['zu_pruefen', 'gemeldet', 'markiert', 'gefaellt', 'abgefahren'];
const ERLEDIGT = ['abgefahren', 'verworfen'];

/* ================= Kleine Helfer ================= */
const $ = id => document.getElementById(id);
const ls = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { } },
};
const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2));
const fmtDatum = iso => iso ? new Date(iso).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const meinName = () => ls.get('name') || 'ich';
const istAdmin = () => ls.get('rolle') === 'admin';
const tageSeit = iso => iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 864e5) : 0;
const thumb = id => `https://drive.google.com/thumbnail?id=${encodeURIComponent(id)}&sz=w1000`;

function toast(text, ms = 2600) {
  const t = $('toast'); t.textContent = text; t.style.display = 'block';
  clearTimeout(toast._t); toast._t = setTimeout(() => t.style.display = 'none', ms);
}

function rolleAnwenden() {
  document.body.classList.toggle('arbeiter', !istAdmin());
  $('legende').hidden = !istAdmin();
}

/* ================= Token ================= */
(function initToken() {
  const p = new URLSearchParams(location.search).get('t');
  if (p && p !== ls.get('token')) { ls.set('token', p); ls.set('name', ''); ls.set('rolle', ''); }
})();
function token() {
  let t = ls.get('token');
  if (!t) {
    t = (prompt('Bitte deinen persönlichen Token eingeben (steht im Link nach ?t=):') || '').trim();
    if (t) ls.set('token', t);
  }
  return t;
}

/* ================= Lokaler Speicher (IndexedDB) ================= */
const idb = (() => {
  let dbp;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('kaeferbaum', 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('meldungen', { keyPath: 'id' });
        r.result.createObjectStore('outbox', { keyPath: 'opKey' }); // opKey sortiert chronologisch
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function tx(store, mode, fn) {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction(store, mode);
      const s = t.objectStore(store);
      const out = fn(s);
      t.oncomplete = () => res(out && out.result !== undefined ? out.result : out);
      t.onerror = () => rej(t.error);
    });
  }
  return {
    all: s => tx(s, 'readonly', st => st.getAll()),
    get: (s, k) => tx(s, 'readonly', st => st.get(k)),
    put: (s, v) => tx(s, 'readwrite', st => st.put(v)),
    del: (s, k) => tx(s, 'readwrite', st => st.delete(k)),
    replaceAll: (s, arr) => tx(s, 'readwrite', st => { st.clear(); arr.forEach(v => st.put(v)); }),
  };
})();
const opKey = () => Date.now().toString().padStart(15, '0') + '-' + Math.random().toString(36).slice(2, 7);

/* ================= Server ================= */
class NetzFehler extends Error { }

async function api(action, data) {
  if (!CONFIG.API_URL.startsWith('https://')) throw new Error('API_URL in app.js nicht eingetragen');
  let res, text;
  // Zeitlimit: ohne Limit bleibt eine Anfrage, die iOS beim Pausieren der App abwürgt, für immer hängen
  // und blockiert jeden weiteren Sync. 40 s plus 25 s pro Foto, höchstens 4 Minuten.
  const fotos = (data && data.fotos && data.fotos.length) || 0;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.min(240000, 40000 + fotos * 25000));
  try {
    // text/plain = "einfache" Anfrage, damit Apps Script ohne CORS-Preflight antwortet.
    res = await fetch(CONFIG.API_URL, {
      method: 'POST', redirect: 'follow', signal: ctrl.signal,
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, t: token(), data }),
    });
    text = await res.text();
  } catch (e) {
    throw new NetzFehler(e.name === 'AbortError' ? 'Zeitüberschreitung' : 'offline');
  } finally { clearTimeout(timer); }
  let j;
  try { j = JSON.parse(text); } catch (e) {
    // Antwort ist keine JSON (z. B. Google-Anmeldeseite): fast immer ein Problem mit der Bereitstellung
    ls.set('letzterFehler', 'Backend antwortet nicht mit Daten (HTTP ' + res.status + '). Bereitstellung prüfen: Zugriff „Jeder“, neue Version ausgerollt?');
    throw new NetzFehler('Antwort unlesbar');
  }
  if (!j.ok) throw new Error(j.error || 'Serverfehler');
  return j;
}

/* ================= Synchronisation ================= */
let syncLaeuft = false;

let syncStart = 0;
async function sync(manuell) {
  // Sicherheitsnetz: ein Sync, der länger als 10 Minuten "läuft", gilt als hängengeblieben
  if (syncLaeuft && Date.now() - syncStart < 600000) return;
  syncLaeuft = true; syncStart = Date.now();
  setNetz('sync');
  let fehler = 0;
  try {
    const ops = await idb.all('outbox');
    let nr = 0;
    for (const op of ops) {
      // Auch früher abgelehnte Einträge erneut versuchen – z. B. klappt es nach einem Backend-Update
      $('netz').textContent = 'sync ' + (++nr) + '/' + ops.length;
      try {
        await api(op.action, op.data);
        await idb.del('outbox', op.opKey);
      } catch (e) {
        if (e instanceof NetzFehler) throw e;
        op.fehler = e.message; fehler++;
        await idb.put('outbox', op); // bleibt liegen, blockiert aber nicht die anderen
      }
    }
    const j = await api('list');
    if (j.rolle) { ls.set('rolle', j.rolle); ls.set('name', j.name); rolleAnwenden(); }
    ls.set('arbeiter', JSON.stringify(j.arbeiter || []));
    await mergeServer(j.items);
    setNetz(true);
    ls.set('letzterSync', new Date().toISOString());
    ls.set('letzterFehler', '');
    if (fehler) toast(fehler + ' Eintrag/Einträge vom Server abgelehnt – siehe Menü', 4000);
    else if (manuell) toast('Synchronisiert');
  } catch (e) {
    setNetz(false);
    if (e instanceof NetzFehler && e.message !== 'Antwort unlesbar') ls.set('letzterFehler', 'Letzter Versuch: ' + e.message + ' (' + fmtDatum(new Date().toISOString()) + ')');
    if (!(e instanceof NetzFehler)) toast('Sync: ' + e.message, 4000);
    else if (e.message === 'Antwort unlesbar') toast(ls.get('letzterFehler'), 6000);
    else if (manuell) toast('Kein Netz – Daten bleiben sicher am Handy');
  } finally {
    syncLaeuft = false;
    await zeichnen();
    if ($('seiteAufgaben').classList.contains('offen')) aufgabenListe();
  }
}

// Serverstand übernehmen und noch nicht gesendete eigene Änderungen wieder darüberlegen.
async function mergeServer(items) {
  const map = {};
  items.forEach(m => map[m.id] = m);
  const ops = (await idb.all('outbox')).filter(o => !o.fehler);
  const lokal = await idb.all('meldungen');
  const lokalMap = {}; lokal.forEach(m => lokalMap[m.id] = m);
  for (const op of ops) {
    const id = op.data.id;
    if (op.action === 'create' && lokalMap[id]) map[id] = lokalMap[id];
    if (op.action === 'status' && map[id]) applyStatus(map[id], op.data);
    if (op.action === 'assign' && map[id]) applyAssign(map[id], op.data);
    if (op.action === 'fotos' && map[id]) applyFotos(map[id], op.data);
    if (op.action === 'update' && map[id]) applyUpdate(map[id], op.data);
  }
  await idb.replaceAll('meldungen', Object.values(map));
}

function applyStatus(m, d) {
  m.verlauf = m.verlauf || [];
  if (!m.verlauf.some(v => v.opId === d.opId))
    m.verlauf.push({ opId: d.opId, status: d.status, datum: d.datum, von: meinName(), notiz: d.notiz, fotoLokal: d.fotos });
  if (!m.statusDatum || d.datum >= m.statusDatum) { m.status = d.status; m.statusDatum = d.datum; m.statusVon = meinName(); }
  m.pending = true;
}

function applyFotos(m, d) {
  m.verlauf = m.verlauf || [];
  if (!m.verlauf.some(v => v.opId === d.opId))
    m.verlauf.push({ opId: d.opId, status: 'foto', datum: d.datum, von: meinName(), notiz: d.notiz, fotoLokal: d.fotos });
  m.pending = true;
}

function applyUpdate(m, d) {
  const txt = [];
  if (d.art !== undefined) { m.art = d.art; txt.push('Art: ' + d.art); if (d.art !== 'Käferbaum') m.merkmale = []; }
  if (d.faellung !== undefined) { m.faellung = d.faellung; txt.push('Fällung: ' + d.faellung); }
  m.verlauf = m.verlauf || [];
  if (!m.verlauf.some(v => v.opId === d.opId))
    m.verlauf.push({ opId: d.opId, status: 'geaendert', datum: d.datum, von: meinName(), notiz: txt.join(' · ') });
  m.pending = true;
}

function applyAssign(m, d) {
  m.verlauf = m.verlauf || [];
  if (!m.verlauf.some(v => v.opId === d.opId))
    m.verlauf.push({ opId: d.opId, status: 'zugewiesen', datum: d.datum, von: meinName(), notiz: d.an || '(keiner)' });
  m.zugewiesen = d.an; m.zugewiesenAm = d.an ? d.datum : '';
  m.pending = true;
}

/* ================= Rechte (spiegelt die Prüfung im Backend) ================= */
function erlaubteStatus(m) {
  if (istAdmin()) return Object.keys(STATUS).filter(k => k !== m.status);
  if (m.zugewiesen !== meinName()) return [];
  const i = WORKFLOW.indexOf(m.status);
  const out = [];
  if (i >= 0 && i < WORKFLOW.length - 1) out.push(WORKFLOW[i + 1]);
  if (m.status === 'zu_pruefen' || m.status === 'gemeldet') out.push('verworfen');
  return out;
}
const darfFotos = m => istAdmin() || m.zugewiesen === meinName() || m.von === meinName();
const istMeineAufgabe = m => m.zugewiesen === meinName() && !ERLEDIGT.includes(m.status);

/* ================= Karte ================= */
const map = L.map('map', { zoomControl: false, attributionControl: false });
const gespeicherteAnsicht = JSON.parse(ls.get('ansicht') || 'null');
map.setView(gespeicherteAnsicht ? gespeicherteAnsicht.c : CONFIG.START, gespeicherteAnsicht ? gespeicherteAnsicht.z : CONFIG.START_ZOOM);
map.on('moveend', () => ls.set('ansicht', JSON.stringify({ c: [map.getCenter().lat, map.getCenter().lng], z: map.getZoom() })));

function dopUrl(x, y, z) {
  const R = 20037508.342789244, size = 2 * R / Math.pow(2, z);
  const minx = -R + x * size, maxy = R - y * size;
  return DOP_WMS + '?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=by_dop40c&STYLES=&SRS=EPSG:3857'
    + '&BBOX=' + [minx, maxy - size, minx + size, maxy].map(v => v.toFixed(2)).join(',')
    + '&WIDTH=256&HEIGHT=256&FORMAT=image/jpeg';
}
function basemapUrl(x, y, z) { return L.Util.template(BASEMAP_URL, { x, y, z }); }

// Eigene Layerklasse: dieselbe URL-Funktion für Anzeige und Offline-Vorabladen → Cache-Treffer garantiert.
const UrlLayer = L.TileLayer.extend({ getTileUrl(c) { return this.options.urlFn(c.x, c.y, c.z); } });
const layerKarte = new UrlLayer('', { urlFn: basemapUrl, maxNativeZoom: 18, maxZoom: 20 });
const layerLuftbild = new UrlLayer('', { urlFn: dopUrl, maxNativeZoom: 19, maxZoom: 20 });
(ls.get('layer') === 'karte' ? layerKarte : layerLuftbild).addTo(map);
L.control.layers({ 'Luftbild': layerLuftbild, 'Karte': layerKarte }, null, { position: 'topright' }).addTo(map);
map.on('baselayerchange', e => ls.set('layer', e.layer === layerKarte ? 'karte' : 'luftbild'));
L.control.zoom({ position: 'bottomleft' }).addTo(map);
L.control.attribution({ prefix: false }).addAttribution('© BKG / BVV, CC BY 4.0').addTo(map);
document.querySelector('.leaflet-top.leaflet-right').style.marginTop = 'calc(env(safe-area-inset-top) + 52px)';

$('legende').innerHTML = Object.entries(STATUS).map(([k, s]) => `<div><span style="background:${s.farbe}"></span>${s.label}</div>`).join('')
  + '<div><span style="background:#fff;border:2px solid #1d1d1b;box-sizing:border-box"></span>zugewiesen</div>';

const punktLayer = L.layerGroup().addTo(map);
let erledigteZeigen = ls.get('erledigte') !== 'nein';

async function zeichnen() {
  const alle = await idb.all('meldungen');
  punktLayer.clearLayers();
  alle.forEach(m => {
    if (!erledigteZeigen && ERLEDIGT.includes(m.status)) return;
    const s = STATUS[m.status] || STATUS.gemeldet;
    // Admin: dunkler Rand = zugewiesen. Arbeiter: eigene Aufgaben kräftig, Rest (eigene Meldungen) blass.
    const randDunkel = istAdmin() ? !!m.zugewiesen : istMeineAufgabe(m);
    L.circleMarker([m.lat, m.lon], {
      radius: 8 + Math.min((m.anzahl || 1) - 1, 6), color: randDunkel ? '#1d1d1b' : '#fff', weight: randDunkel ? 3 : 2,
      dashArray: m.pending ? '3 3' : null, fillColor: s.farbe,
      fillOpacity: istAdmin() || istMeineAufgabe(m) ? .95 : .45,
    }).on('click', () => detail(m.id)).addTo(punktLayer);
  });
  const offen = (await idb.all('outbox')).length;
  $('warte').hidden = !offen;
  $('warte').textContent = offen + ' ausstehend';
  const n = alle.filter(m => istAdmin() ? !ERLEDIGT.includes(m.status) : istMeineAufgabe(m)).length;
  $('aufgabenZahl').textContent = n;
}

/* ================= Eigene Position ================= */
let letztePos = null;
const posMarker = L.circleMarker([0, 0], { radius: 7, color: '#fff', weight: 3, fillColor: '#1a73e8', fillOpacity: 1 });
const posKreis = L.circle([0, 0], { radius: 1, color: '#1a73e8', weight: 1, fillOpacity: .12 });
let ersteZentrierung = !gespeicherteAnsicht;

if ('geolocation' in navigator) {
  navigator.geolocation.watchPosition(p => {
    letztePos = p;
    const ll = [p.coords.latitude, p.coords.longitude];
    posMarker.setLatLng(ll).addTo(map);
    posKreis.setLatLng(ll).setRadius(p.coords.accuracy).addTo(map);
    if (ersteZentrierung) { map.setView(ll, 17); ersteZentrierung = false; }
    if (erfassung) erfassung.neuePos(p);
    if (fuehrung) fuehrungZeichnen();
  }, err => { if (erfassung) $('gpsInfo').textContent = 'GPS-Fehler: ' + err.message; },
  { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
}

/* ================= Seiten ================= */
function oeffneSeite(id) { if (id !== 'seiteFuehren' && typeof fuehrung !== 'undefined' && fuehrung) fuehrungEnde(); document.querySelectorAll('.seite').forEach(s => s.classList.toggle('offen', s.id === id)); }
function schliesseSeiten() { if (typeof fuehrung !== 'undefined' && fuehrung) fuehrungEnde(); document.querySelectorAll('.seite').forEach(s => s.classList.remove('offen')); }

/* ================= Fotos ================= */
function verkleinern(file, max, q) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => {
      const s = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      res(c.toDataURL('image/jpeg', q));
    };
    img.onerror = rej;
    img.src = URL.createObjectURL(file);
  });
}

const MAX_FOTOS = 5;

// Foto-Feld wie bei der To-do-Liste: Knöpfe "Kamera" und "Galerie" (mehrere auf einmal), Vorschau mit ✕ zum Entfernen.
// Gibt ein Array zurück, das sich beim Hinzufügen/Entfernen mitändert.
function fotoSammler(container) {
  const fotos = [];
  container.innerHTML = `
    <div class="fotoknoepfe">
      <label class="knopf sekundaer klein">📷 Kamera<input type="file" accept="image/*" capture="environment" hidden></label>
      <label class="knopf sekundaer klein">🖼 Galerie<input type="file" accept="image/*" multiple hidden></label>
    </div>
    <div class="fotos"></div>`;
  const vorschau = container.querySelector('.fotos');
  const neuZeichnen = () => {
    vorschau.innerHTML = fotos.map((u, i) => `<span class="fotobox"><img src="${u}"><button type="button" data-i="${i}" aria-label="Foto entfernen">✕</button></span>`).join('');
    vorschau.querySelectorAll('button').forEach(b => b.onclick = () => { fotos.splice(+b.dataset.i, 1); neuZeichnen(); });
  };
  container.querySelectorAll('input').forEach(input => input.onchange = async e => {
    const dateien = [...e.target.files];
    e.target.value = '';
    for (const f of dateien) {
      if (fotos.length >= MAX_FOTOS) { toast('Maximal ' + MAX_FOTOS + ' Fotos'); break; }
      try { fotos.push(await verkleinern(f, 1600, 0.72)); }
      catch (err) { toast('Ein Foto konnte nicht gelesen werden'); }
    }
    neuZeichnen();
  });
  return fotos;
}

/* ================= Erfassung ================= */
let erfassung = null;

function erfassungStarten(kartenPos) {
  erfassung = {
    beste: null, manuell: null, fotos: fotoSammler($('fotoFeld')),
    neuePos(p) {
      if (this.manuell) return; // auf der Karte gesetzt → GPS ignorieren
      if (!this.beste || p.coords.accuracy < this.beste.coords.accuracy) this.beste = p;
      const a = Math.round(this.beste.coords.accuracy);
      const kl = a <= 10 ? 'gut' : a <= 25 ? 'mittel' : 'schlecht';
      $('gpsInfo').innerHTML = `📍 Mein Standort · Genauigkeit <b class="${kl}">± ${a} m</b><br><span class="meta">${this.beste.coords.latitude.toFixed(6)}, ${this.beste.coords.longitude.toFixed(6)}</span>`;
      pruefeSpeicherbar();
    },
    setzeManuell(ll) {
      this.manuell = ll;
      $('gpsInfo').innerHTML = `🗺 Auf der Karte gesetzt<br><span class="meta">${ll.lat.toFixed(6)}, ${ll.lng.toFixed(6)}</span>`;
      pruefeSpeicherbar();
      $('btnGps').hidden = false;
    },
  };
  document.querySelectorAll('#merkmale input, #umfang input, #art input').forEach(i => i.checked = false);
  document.querySelector('#faellung input[value=offen]').checked = true;
  $('anzahl').value = 2; $('notiz').value = '';
  // Zuweisung beim Melden nur für Besitzer
  const arbeiter = JSON.parse(ls.get('arbeiter') || '[]');
  $('neuZuweisenBox').hidden = !istAdmin() || !arbeiter.length;
  $('neuZuweisen').innerHTML = '<option value="">– niemand –</option>' + arbeiter.map(n => `<option>${esc(n)}</option>`).join('');
  schritteAnzeigen();
  $('btnGps').hidden = true;
  $('gpsInfo').textContent = 'Suche GPS … (oder Position auf der Karte wählen)';
  if (kartenPos) erfassung.setzeManuell(kartenPos);
  else if (letztePos && Date.now() - letztePos.timestamp < 15000) erfassung.neuePos(letztePos);
  oeffneSeite('seiteMelden');
}

const gewaehlt = name => (document.querySelector(`input[name=${name}]:checked`) || {}).value || '';

// Schritte nacheinander freischalten: erst Einzelbaum/Gruppe, dann Art, bei Käferbaum die Merkmale, dann Fällung & Rest
function schritteAnzeigen() {
  const umfang = gewaehlt('umfang'), art = gewaehlt('art');
  $('schritt2').hidden = !umfang;
  $('anzahlBox').hidden = umfang !== 'Gruppe';
  $('kaeferBox').hidden = art !== 'Käferbaum';
  $('schritt3').hidden = !(umfang && art);
  pruefeSpeicherbar();
}
function pruefeSpeicherbar() {
  const e = erfassung;
  const fehlt = [];
  if (!e || (!e.beste && !e.manuell)) fehlt.push('Position');
  if (!gewaehlt('umfang')) fehlt.push('Einzelbaum/Gruppe');
  else if (!gewaehlt('art')) fehlt.push('Art');
  $('btnSpeichern').disabled = fehlt.length > 0;
  $('speichernHinweis').textContent = fehlt.length ? 'Noch auswählen: ' + fehlt.join(', ') : '';
}
document.querySelectorAll('#umfang input, #art input').forEach(i => i.addEventListener('change', schritteAnzeigen));

$('btnMelden').onclick = () => erfassungStarten(null);
$('btnAbbrechen').onclick = () => { erfassung = null; schliesseSeiten(); };

// Zurück auf GPS, falls man es sich anders überlegt
$('btnGps').onclick = () => {
  if (!erfassung) return;
  erfassung.manuell = null; erfassung.beste = null; $('btnGps').hidden = true;
  $('gpsInfo').textContent = 'Suche GPS …'; pruefeSpeicherbar();
  if (letztePos) erfassung.neuePos(letztePos);
};

/* ---- Position auf der Karte wählen (Fadenkreuz) ---- */
$('btnKarteWaehlen').onclick = () => {
  if (!erfassung) return;
  if (erfassung.manuell) map.setView(erfassung.manuell, Math.max(map.getZoom(), 17));
  else if (erfassung.beste) map.setView([erfassung.beste.coords.latitude, erfassung.beste.coords.longitude], Math.max(map.getZoom(), 17));
  schliesseSeiten();
  document.body.classList.add('waehlen');
};
function waehlenEnde(uebernehmen) {
  document.body.classList.remove('waehlen');
  if (uebernehmen && erfassung) erfassung.setzeManuell(map.getCenter());
  oeffneSeite('seiteMelden');
}
$('btnHierSetzen').onclick = () => waehlenEnde(true);
$('btnWaehlenAbbrechen').onclick = () => waehlenEnde(false);
// Im Wählmodus: Tippen auf die Karte schiebt das Fadenkreuz dorthin
map.on('click', e => { if (document.body.classList.contains('waehlen')) map.panTo(e.latlng); });

// Langes Drücken (Handy) bzw. Rechtsklick (PC) auf die Karte → direkt an dieser Stelle melden
map.on('contextmenu', e => {
  if (document.body.classList.contains('waehlen') || document.querySelector('.seite.offen')) return;
  if (navigator.vibrate) navigator.vibrate(30);
  erfassungStarten(e.latlng);
});

$('btnSpeichern').onclick = async () => {
  const e = erfassung;
  if (!e || (!e.beste && !e.manuell)) return;
  const umfang = gewaehlt('umfang'), art = gewaehlt('art'), faellung = gewaehlt('faellung') || 'offen';
  if (!umfang || !art) return;
  const merkmale = art === 'Käferbaum' ? [...document.querySelectorAll('#merkmale input:checked')].map(i => i.value) : [];
  if (art === 'Käferbaum' && !merkmale.length && !confirm('Kein Befallsmerkmal gewählt – trotzdem speichern?')) return;
  const anzahl = umfang === 'Gruppe' ? Math.max(2, parseInt($('anzahl').value, 10) || 2) : 1;
  const zugewiesen = istAdmin() ? $('neuZuweisen').value : '';
  const jetzt = new Date().toISOString();
  const lat = e.manuell ? e.manuell.lat : e.beste.coords.latitude;
  const lon = e.manuell ? e.manuell.lng : e.beste.coords.longitude;
  const genauigkeit = e.manuell ? null : e.beste.coords.accuracy;
  const quelle = e.manuell ? 'Karte' : 'Handy';
  const data = {
    id: uuid(), erstellt: jetzt, lat, lon, genauigkeit, quelle,
    umfang, art, faellung, zugewiesen,
    merkmale, anzahl, notiz: $('notiz').value.trim(),
    fotos: e.fotos.slice(),
  };
  await idb.put('outbox', { opKey: opKey(), action: 'create', data });
  await idb.put('meldungen', {
    id: data.id, erstellt: jetzt, von: meinName(), lat, lon,
    genauigkeit: genauigkeit == null ? '' : Math.round(genauigkeit), merkmale, anzahl: data.anzahl, notiz: data.notiz,
    fotoIds: [], fotoLokal: data.fotos, quelle, status: 'gemeldet', statusDatum: jetzt,
    umfang, art, faellung, zugewiesen, zugewiesenAm: zugewiesen ? jetzt : '',
    verlauf: [{ status: 'gemeldet', datum: jetzt, von: meinName() }]
      .concat(zugewiesen ? [{ status: 'zugewiesen', datum: jetzt, von: meinName(), notiz: zugewiesen }] : []),
    pending: true,
  });
  erfassung = null;
  schliesseSeiten();
  toast('Gespeichert ✔');
  await zeichnen();
  sync();
};

/* ================= Detail, Status, Zuweisung ================= */
function entfernungM(m) {
  if (!letztePos) return null;
  const R = 6371000, r = Math.PI / 180;
  const la1 = letztePos.coords.latitude * r, la2 = m.lat * r, dla = la2 - la1, dlo = (m.lon - letztePos.coords.longitude) * r;
  const d = 2 * R * Math.asin(Math.sqrt(Math.sin(dla / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dlo / 2) ** 2));
  const b = (Math.atan2(Math.sin(dlo) * Math.cos(la2), Math.cos(la1) * Math.sin(la2) - Math.sin(la1) * Math.cos(la2) * Math.cos(dlo)) / r + 360) % 360;
  return { d, b, richt: ['N', 'NO', 'O', 'SO', 'S', 'SW', 'W', 'NW'][Math.round(b / 45) % 8] };
}
function entfernungText(m, kurz) {
  const e = entfernungM(m);
  if (!e) return '';
  const w = e.d < 1000 ? `${Math.round(e.d)} m` : `${(e.d / 1000).toFixed(1)} km`;
  return kurz ? `${w} ${e.richt}` : `ca. ${w} Richtung ${e.richt}`;
}

function verlaufZeile(v) {
  const was = v.status === 'zugewiesen' ? `Zugewiesen an ${esc(v.notiz)}`
    : v.status === 'foto' ? 'Fotos hinzugefügt'
    : v.status === 'geaendert' ? `Geändert: ${esc(v.notiz)}` : esc((STATUS[v.status] || {}).label || v.status);
  const notiz = v.status !== 'zugewiesen' && v.status !== 'geaendert' && v.notiz ? ` – „${esc(v.notiz)}“` : '';
  const fotos = (v.fotoLokal && v.fotoLokal.length ? v.fotoLokal : (v.fotoIds || []).map(thumb));
  return `<li>${fmtDatum(v.datum)} · ${was} · ${esc(v.von)}${notiz}`
    + (fotos.length ? `<div class="fotos">${fotos.map(u => `<a href="${esc(u)}" target="_blank"><img src="${esc(u)}" loading="lazy"></a>`).join('')}</div>` : '')
    + '</li>';
}

async function detail(id) {
  const m = await idb.get('meldungen', id);
  if (!m) return;
  const s = STATUS[m.status] || STATUS.gemeldet;
  const fotos = (m.fotoLokal && m.fotoLokal.length ? m.fotoLokal : (m.fotoIds || []).map(thumb));
  const erlaubt = erlaubteStatus(m);
  const idx = WORKFLOW.indexOf(m.status);
  const naechster = idx >= 0 && idx < WORKFLOW.length - 1 && erlaubt.includes(WORKFLOW[idx + 1]) ? WORKFLOW[idx + 1] : null;
  const andere = erlaubt.filter(k => k !== naechster);
  const arbeiter = JSON.parse(ls.get('arbeiter') || '[]');
  if (m.zugewiesen && !arbeiter.includes(m.zugewiesen)) arbeiter.push(m.zugewiesen);

  let hinweis = '';
  if (!istAdmin() && !erlaubt.length) {
    hinweis = m.zugewiesen === meinName() ? '' : '<div class="hinweis">Deine Meldung – noch nicht als Aufgabe zugewiesen.</div>';
  }

  $('detailInhalt').innerHTML = `
    <h2>${esc(artText(m))}</h2>
    <span class="badge" style="background:${s.farbe}">${s.label}</span>
    ${m.pending ? '<span class="meta"> · noch nicht synchronisiert</span>' : ''}
    <p class="meta">${esc(entfernungText(m))}</p>
    ${m.zugewiesen ? `<p><b>Zugewiesen an:</b> ${esc(m.zugewiesen)}${m.zugewiesenAm ? ' <span class="meta">seit ' + fmtDatum(m.zugewiesenAm) + '</span>' : ''}</p>` : ''}
    <p><b>Fällung:</b> ${esc(FAELLUNG[m.faellung] || FAELLUNG.offen)}</p>
    ${m.art === 'Käferbaum' || !m.art ? `<p><b>Befallsmerkmale:</b> ${esc((m.merkmale || []).join(', ') || '–')}</p>` : ''}
    ${m.notiz ? `<p><b>Notiz:</b> ${esc(m.notiz)}</p>` : ''}
    <p class="meta">Gemeldet ${fmtDatum(m.erstellt)} von ${esc(m.von)} · ${m.quelle === 'Karte' ? 'auf der Karte gesetzt' : 'Quelle ' + esc(m.quelle || 'Handy')}${m.genauigkeit ? ' · GPS ± ' + esc(m.genauigkeit) + ' m' : ''}</p>
    <div class="fotos">${fotos.map(u => `<a href="${esc(u)}" target="_blank"><img src="${esc(u)}" loading="lazy"></a>`).join('')}</div>
    ${hinweis}

    ${istAdmin() ? `
      <label class="feld">Zuweisen an</label>
      <select id="zuweisen">
        <option value="">– niemand –</option>
        ${arbeiter.map(n => `<option ${n === m.zugewiesen ? 'selected' : ''}>${esc(n)}</option>`).join('')}
      </select>
      ${arbeiter.length ? '' : '<div class="meta" style="margin-top:6px">Noch keine Arbeiter angelegt (im Sheet: Menü Baum-Melder → Neuer Arbeiter-Link).</div>'}
      <label class="feld">Fällung</label>
      <select id="aendFaellung">${Object.entries(FAELLUNG).map(([k, l]) => `<option value="${k}" ${k === (m.faellung || 'offen') ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <label class="feld">Art</label>
      <select id="aendArt">${ARTEN.map(a => `<option ${a === (m.art || 'Käferbaum') ? 'selected' : ''}>${a}</option>`).join('')}</select>` : ''}

    ${erlaubt.length ? `
      <label class="feld">${istAdmin() ? 'Status ändern' : 'Erledigt melden'}</label>
      <textarea id="rueckNotiz" placeholder="Notiz (optional), z. B. 2,5 fm, Polter am Weg"></textarea>
      <div id="rueckFotoFeld" style="margin-top:8px"></div>
      <div class="statusknoepfe">
        ${naechster ? `<button class="knopf primaer" data-status="${naechster}">→ ${STATUS[naechster].label}</button>` : ''}
        ${andere.map(k => `<button class="knopf sekundaer klein" data-status="${k}">${STATUS[k].label}</button>`).join('')}
      </div>` : ''}

    ${darfFotos(m) ? `
      <label class="feld">Fotos hinzufügen</label>
      <div class="meta" style="margin-bottom:6px">Ohne den Status zu ändern, z. B. weitere Ansicht oder Nachkontrolle.</div>
      <div id="zusatzFotoFeld"></div>
      <textarea id="zusatzNotiz" placeholder="Bemerkung zu den Fotos (optional)" style="margin-top:8px"></textarea>
      <button class="knopf primaer" id="btnFotosSpeichern" style="width:100%;margin-top:8px" disabled>Fotos speichern</button>` : ''}

    <label class="feld">Verlauf</label>
    <ul class="verlauf">${(m.verlauf || []).map(verlaufZeile).join('')}</ul>
    <button class="knopf primaer" id="btnFuehren" style="width:100%;margin-top:14px">🧭 Zum Baum führen</button>
    <p><a href="https://www.google.com/maps/search/?api=1&query=${m.lat},${m.lon}" target="_blank">In Google Maps öffnen</a>
    · <span class="meta">${m.lat.toFixed(6)}, ${m.lon.toFixed(6)}</span></p>`;

  $('btnFuehren').onclick = () => fuehrungStarten(m);
  if (erlaubt.length) {
    const rueckFotos = fotoSammler($('rueckFotoFeld'));
    $('detailInhalt').querySelectorAll('[data-status]').forEach(b => b.onclick = () =>
      statusSetzen(m.id, b.dataset.status, $('rueckNotiz').value.trim(), rueckFotos));
  }
  if (istAdmin()) {
    $('zuweisen').onchange = e => zuweisen(m.id, e.target.value);
    $('aendFaellung').onchange = e => aendern(m.id, { faellung: e.target.value });
    $('aendArt').onchange = e => aendern(m.id, { art: e.target.value });
  }
  if (darfFotos(m)) {
    const zusatz = fotoSammler($('zusatzFotoFeld'));
    // Speichern-Knopf erst aktiv, wenn Fotos gewählt sind
    new MutationObserver(() => $('btnFotosSpeichern').disabled = !zusatz.length)
      .observe($('zusatzFotoFeld'), { childList: true, subtree: true });
    $('btnFotosSpeichern').onclick = () => fotosHinzufuegen(m.id, zusatz.slice(), $('zusatzNotiz').value.trim());
  }
  oeffneSeite('seiteDetail');
}

async function statusSetzen(id, status, notiz, fotos) {
  const m = await idb.get('meldungen', id);
  if (!m) return;
  const data = { opId: uuid(), id, status, datum: new Date().toISOString(), notiz: notiz || '', fotos: fotos || [] };
  await idb.put('outbox', { opKey: opKey(), action: 'status', data });
  applyStatus(m, data);
  await idb.put('meldungen', m);
  toast('Status: ' + STATUS[status].label);
  await zeichnen();
  if (!istAdmin() && ERLEDIGT.includes(status)) { schliesseSeiten(); oeffneAufgaben(); }
  else detail(id);
  sync();
}

async function fotosHinzufuegen(id, fotos, notiz) {
  if (!fotos.length) return;
  const m = await idb.get('meldungen', id);
  if (!m) return;
  const data = { opId: uuid(), id, fotos, notiz, datum: new Date().toISOString() };
  await idb.put('outbox', { opKey: opKey(), action: 'fotos', data });
  applyFotos(m, data);
  await idb.put('meldungen', m);
  toast(fotos.length + ' Foto(s) gespeichert ✔');
  await zeichnen();
  detail(id);
  sync();
}

async function aendern(id, felder) {
  const m = await idb.get('meldungen', id);
  if (!m) return;
  const data = Object.assign({ opId: uuid(), id, datum: new Date().toISOString() }, felder);
  await idb.put('outbox', { opKey: opKey(), action: 'update', data });
  applyUpdate(m, data);
  await idb.put('meldungen', m);
  toast('Geändert ✔');
  await zeichnen();
  detail(id);
  sync();
}

async function zuweisen(id, an) {
  const m = await idb.get('meldungen', id);
  if (!m) return;
  const data = { opId: uuid(), id, an, datum: new Date().toISOString() };
  await idb.put('outbox', { opKey: opKey(), action: 'assign', data });
  applyAssign(m, data);
  await idb.put('meldungen', m);
  toast(an ? 'Zugewiesen an ' + an : 'Zuweisung entfernt');
  await zeichnen();
  detail(id);
  sync();
}

$('btnDetailZu').onclick = schliesseSeiten;

/* ================= Kompass-Führung zum Baum ================= */
let fuehrung = null;          // { m } – der Baum, zu dem geführt wird
let kompass = null;           // aktuelle Blickrichtung des Handys in Grad (0 = Nord), geglättet
let kompassQuelle = '';       // 'ios' | 'absolut' | ''
const RICHT = ['N', 'NO', 'O', 'SO', 'S', 'SW', 'W', 'NW'];
const richtung = g => RICHT[Math.round(((g % 360) + 360) % 360 / 45) % 8];
const winkelText = g => `${richtung(g)} ${Math.round(((g % 360) + 360) % 360) % 360}°`;

function kompassWert(roh) {
  // Bildschirmdrehung berücksichtigen (Querformat)
  const dreh = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
  const h = ((roh + dreh) % 360 + 360) % 360;
  if (kompass == null) { kompass = h; return; }
  // Glätten über den kürzesten Winkel (sonst springt es bei 359° → 0°)
  const diff = ((h - kompass + 540) % 360) - 180;
  kompass = (kompass + diff * 0.25 + 360) % 360;
}
function onOrientIOS(e) {
  if (e.webkitCompassHeading == null) return;
  kompassQuelle = 'ios'; kompassWert(e.webkitCompassHeading);
  if (fuehrung) fuehrungZeichnen();
}
function onOrientAbs(e) {
  if (kompassQuelle === 'ios' || e.alpha == null) return;
  if (e.type === 'deviceorientation' && !e.absolute) return; // relativ = kein echter Kompass
  kompassQuelle = 'absolut'; kompassWert(360 - e.alpha);
  if (fuehrung) fuehrungZeichnen();
}
let kompassAn = false;
function kompassEinschalten() {
  if (kompassAn) return;
  kompassAn = true;
  window.addEventListener('deviceorientation', onOrientIOS, true);
  if ('ondeviceorientationabsolute' in window) window.addEventListener('deviceorientationabsolute', onOrientAbs, true);
  else window.addEventListener('deviceorientation', onOrientAbs, true);
}
async function kompassFreigeben() {
  // iPhone (und manche Browser) verlangen eine Erlaubnis, die nur nach einem Antippen abgefragt werden darf.
  // Wir hören in jedem Fall auf den Kompass – kommen keine Werte, bleibt der Knopf zum erneuten Freigeben sichtbar.
  kompassEinschalten();
  if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
    try {
      const r = await DeviceOrientationEvent.requestPermission();
      // Hinweis nur, wenn danach wirklich keine Kompasswerte kommen
      if (r !== 'granted') setTimeout(() => { if (fuehrung && kompass == null) toast('Kompass nicht freigegeben – Pfeil zeigt „oben = Norden“', 4500); }, 2000);
    } catch (e) { }
  }
}

function fuehrungStarten(m) {
  fuehrung = { m };
  $('fzTitel').textContent = 'Zum ' + artText(m);
  const iosFrage = typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function';
  if (!iosFrage) kompassEinschalten();
  else kompassFreigeben(); // klappt direkt, da durch Antippen ausgelöst
  // Bildschirm anlassen, solange geführt wird
  try { if (navigator.wakeLock) navigator.wakeLock.request('screen').then(l => fuehrung && (fuehrung.lock = l)).catch(() => {}); } catch (e) { }
  oeffneSeite('seiteFuehren');
  fuehrungZeichnen();
}
function fuehrungEnde() {
  if (fuehrung && fuehrung.lock) try { fuehrung.lock.release(); } catch (e) { }
  fuehrung = null;
}
$('btnKompassStart').onclick = kompassFreigeben;
$('btnFuehrenZu').onclick = () => { const id = fuehrung && fuehrung.m.id; fuehrungEnde(); id ? detail(id) : schliesseSeiten(); };
$('btnFuehrenDetail').onclick = () => { const id = fuehrung && fuehrung.m.id; fuehrungEnde(); if (id) detail(id); };

function fuehrungZeichnen() {
  if (!fuehrung) return;
  const m = fuehrung.m;
  const e = entfernungM(m);
  if (!e) {
    $('fzDist').textContent = '–'; $('fzGenau').textContent = 'GPS wird gesucht …';
    return;
  }
  const genau = Math.round(letztePos.coords.accuracy);
  $('fzDist').textContent = e.d < 1000 ? Math.round(e.d) + ' m' : (e.d / 1000).toFixed(2).replace('.', ',') + ' km';
  $('fzGenau').textContent = `GPS ± ${genau} m` + (m.genauigkeit ? ` · Baum ± ${m.genauigkeit} m` : m.quelle === 'Karte' ? ' · Baum auf Karte gesetzt' : '');
  $('fzZiel').textContent = winkelText(e.b);
  const da = e.d <= Math.max(8, Math.min(genau, 25));
  $('fzPfeil').classList.toggle('da', da);

  // Knopf "Kompass freigeben" nur zeigen, solange keine Kompasswerte ankommen
  $('btnKompassStart').hidden = kompass != null;
  if (kompass != null) {
    $('fzHandy').textContent = winkelText(kompass);
    // Ring dreht so, dass N wirklich nach Norden zeigt; Pfeil zeigt zum Baum relativ zur Blickrichtung
    $('fzRing').style.transform = `rotate(${-kompass}deg)`;
    const rel = ((e.b - kompass + 540) % 360) - 180;
    $('fzPfeil').style.transform = `rotate(${rel}deg)`;
    $('fzHinweis').textContent = da ? '✔ Du bist am Baum (im GPS-Umkreis)'
      : Math.abs(rel) <= 20 ? '⬆ Geradeaus'
      : Math.abs(rel) >= 160 ? '↩ Umdrehen'
      : rel > 0 ? `↻ Nach rechts drehen (${Math.round(rel)}°)` : `↺ Nach links drehen (${Math.round(-rel)}°)`;
  } else {
    // Ohne Kompass: Ring nach Norden oben, Pfeil zeigt absolute Richtung
    $('fzHandy').textContent = 'kein Kompass';
    $('fzRing').style.transform = 'rotate(0deg)';
    $('fzPfeil').style.transform = `rotate(${e.b}deg)`;
    $('fzHinweis').textContent = da ? '✔ Du bist am Baum (im GPS-Umkreis)' : 'Oben = Norden';
  }
}
// Kompass-Werte kommen sehr oft – Anzeige ruhig halten
setInterval(() => { if (fuehrung) fuehrungZeichnen(); }, 250);

/* ================= Aufgabenliste ================= */
let aufgabenFilter = ls.get('aufgabenFilter') || 'offen';

function oeffneAufgaben() { aufgabenListe(); oeffneSeite('seiteAufgaben'); }
$('btnAufgaben').onclick = oeffneAufgaben;
$('btnAufgabenZu').onclick = schliesseSeiten;

async function aufgabenListe() {
  const alle = await idb.all('meldungen');
  let liste;
  if (istAdmin()) {
    const arbeiter = JSON.parse(ls.get('arbeiter') || '[]');
    const filter = [['offen', 'Alle offenen'], ['ohne', 'Ohne Zuweisung'], ['f:Harvester', '🚜 Harvester'], ['f:Hand', '✋ Hand'],
      ['k:Käferbaum', '🪲 Käfer'], ...arbeiter.map(n => ['a:' + n, n])];
    if (!filter.some(f => f[0] === aufgabenFilter)) aufgabenFilter = 'offen';
    $('aufgabenFilter').innerHTML = filter.map(([k, l]) => `<button data-f="${esc(k)}" class="${k === aufgabenFilter ? 'an' : ''}">${esc(l)}</button>`).join('');
    $('aufgabenFilter').querySelectorAll('button').forEach(b => b.onclick = () => { aufgabenFilter = b.dataset.f; ls.set('aufgabenFilter', aufgabenFilter); aufgabenListe(); });
    const offen = alle.filter(m => !ERLEDIGT.includes(m.status));
    liste = aufgabenFilter === 'ohne' ? offen.filter(m => !m.zugewiesen)
      : aufgabenFilter.startsWith('a:') ? offen.filter(m => m.zugewiesen === aufgabenFilter.slice(2))
      : aufgabenFilter.startsWith('f:') ? offen.filter(m => (m.faellung || 'offen') === aufgabenFilter.slice(2))
      : aufgabenFilter.startsWith('k:') ? offen.filter(m => (m.art || 'Käferbaum') === aufgabenFilter.slice(2))
      : offen;
    $('aufgabenTitel').textContent = 'Offene Bäume';
  } else {
    $('aufgabenFilter').innerHTML = '';
    liste = alle.filter(istMeineAufgabe);
    $('aufgabenTitel').textContent = 'Meine Aufgaben';
  }

  liste.sort((a, b) => {
    const da = entfernungM(a), db = entfernungM(b);
    if (da && db) return da.d - db.d;
    return (a.statusDatum || '') < (b.statusDatum || '') ? -1 : 1; // ohne GPS: älteste zuerst
  });
  const baeume = liste.reduce((s, m) => s + (Number(m.anzahl) || 1), 0);

  $('aufgabenListe').innerHTML = !liste.length
    ? `<p class="meta">${istAdmin() ? 'Nichts offen in dieser Auswahl.' : 'Keine offenen Aufgaben. 👍'}</p>`
    : `<p class="meta">${liste.length} Punkt(e), ${baeume} Bäume${letztePos ? ' · nach Entfernung sortiert' : ''}</p>`
      + liste.map(m => {
        const s = STATUS[m.status] || STATUS.gemeldet;
        const t = tageSeit(m.statusDatum);
        const unter = [esc(artText(m)), m.faellung && m.faellung !== 'offen' ? esc(FAELLUNG[m.faellung]) : null,
          m.notiz ? esc(m.notiz) : null,
          istAdmin() ? (m.zugewiesen ? '→ ' + esc(m.zugewiesen) : 'nicht zugewiesen') : null,
          t ? `seit ${t} Tag${t === 1 ? '' : 'en'}` : 'heute'].filter(Boolean).join(' · ');
        return `<div class="aufgabe" data-id="${esc(m.id)}">
          <span class="punkt" style="background:${s.farbe}"></span>
          <div class="txt"><b>${istAdmin() ? s.label : s.aufgabe}</b><span class="meta">${unter}</span></div>
          <span class="dist">${esc(entfernungText(m, true))}</span></div>`;
      }).join('');
  $('aufgabenListe').querySelectorAll('.aufgabe').forEach(el => el.onclick = async () => {
    const m = await idb.get('meldungen', el.dataset.id);
    if (m) map.setView([m.lat, m.lon], Math.max(map.getZoom(), 17));
    detail(el.dataset.id);
  });
}

/* ================= Offline-Karte ================= */
function kacheln(bounds, z) {
  const n = 2 ** z, r = Math.PI / 180;
  const x = lon => Math.floor((lon + 180) / 360 * n);
  const y = lat => Math.floor((1 - Math.log(Math.tan(lat * r) + 1 / Math.cos(lat * r)) / Math.PI) / 2 * n);
  const out = [];
  for (let xi = x(bounds.getWest()); xi <= x(bounds.getEast()); xi++)
    for (let yi = y(bounds.getNorth()); yi <= y(bounds.getSouth()); yi++) out.push([xi, yi, z]);
  return out;
}

$('btnOffline').onclick = async () => {
  schliesseSeiten();
  if (!navigator.serviceWorker || !navigator.serviceWorker.controller) {
    toast('Offline-Speicher noch nicht bereit – App einmal neu laden', 4000); return;
  }
  const b = map.getBounds();
  let liste = [];
  for (let z = Math.max(12, map.getZoom() - 2); z <= 18; z++) liste = liste.concat(kacheln(b, z));
  const urls = liste.flatMap(([x, y, z]) => [basemapUrl(x, y, z), dopUrl(x, y, z)]);
  if (urls.length > 6000) { alert(`Ausschnitt zu groß (${urls.length} Kacheln). Bitte weiter hineinzoomen und abschnittsweise speichern.`); return; }
  if (!confirm(`${urls.length} Kacheln (Karte + Luftbild, bis Zoom 18) für diesen Ausschnitt herunterladen? Am besten im WLAN.`)) return;
  let fertig = 0, fehler = 0;
  const arbeiter = async () => {
    while (urls.length) {
      const u = urls.shift();
      try { await fetch(u, { mode: 'no-cors' }); } catch (e) { fehler++; }
      if (++fertig % 25 === 0) toast(`Lade Kacheln … ${fertig}`, 1500);
    }
  };
  await Promise.all(Array.from({ length: 6 }, arbeiter));
  toast(`Fertig: ${fertig - fehler} Kacheln offline gespeichert${fehler ? ', ' + fehler + ' Fehler' : ''}`, 4000);
};

/* ================= Menü & Status-Leiste ================= */
function setNetz(z) {
  const el = $('netz');
  el.classList.toggle('off', z === false);
  el.textContent = z === 'sync' ? 'sync …' : z ? 'online' : 'offline';
}

$('btnSync').onclick = () => sync(true);
$('btnMenu').onclick = async () => {
  const ops = await idb.all('outbox');
  const fehl = ops.filter(o => o.fehler);
  $('btnVerwerfen').hidden = !fehl.length;
  $('menuInfo').innerHTML = `Angemeldet als <b>${esc(ls.get('name') || '?')}</b> (${istAdmin() ? 'Besitzer' : 'Arbeiter'})<br>`
    + `Letzter Sync: ${fmtDatum(ls.get('letzterSync')) || 'noch nie'}<br>`
    + `Ausstehend: ${ops.length}`
    + (ls.get('letzterFehler') ? `<br><span style="color:#a35a00">${esc(ls.get('letzterFehler'))}</span>` : '')
    + (fehl.length ? `<br><span style="color:#c0392b">Abgelehnt: ${fehl.map(o => esc(o.fehler)).join('; ')}</span>` : '');
  oeffneSeite('seiteMenu');
};
$('btnMenuZu').onclick = schliesseSeiten;
$('btnErledigt').onclick = () => {
  erledigteZeigen = !erledigteZeigen; ls.set('erledigte', erledigteZeigen ? 'ja' : 'nein');
  schliesseSeiten(); zeichnen(); toast(erledigteZeigen ? 'Erledigte werden angezeigt' : 'Erledigte ausgeblendet');
};
$('btnVerwerfen').onclick = async () => {
  const fehl = (await idb.all('outbox')).filter(o => o.fehler);
  if (!confirm(fehl.length + ' abgelehnte Einträge endgültig verwerfen? Der Serverstand wird dann übernommen.')) return;
  for (const o of fehl) await idb.del('outbox', o.opKey);
  schliesseSeiten();
  sync(true);
};
$('btnToken').onclick = async () => {
  const t = (prompt('Neuer Token:', ls.get('token') || '') || '').trim();
  if (t && t !== ls.get('token')) {
    const offen = (await idb.all('outbox')).length;
    if (offen && !confirm(offen + ' Einträge sind noch nicht gesendet und gehen beim Wechsel verloren. Trotzdem wechseln?')) return;
    ls.set('token', t); ls.set('name', ''); ls.set('rolle', '');
    await idb.replaceAll('outbox', []); await idb.replaceAll('meldungen', []);
    start();
  }
};

/* ================= Start ================= */
async function start() {
  rolleAnwenden();
  await zeichnen();
  if (!token()) { toast('Ohne Token kein Sync möglich', 4000); return; }
  try {
    const j = await api('ping');
    ls.set('name', j.name); ls.set('rolle', j.rolle);
    rolleAnwenden();
  } catch (e) {
    if (!(e instanceof NetzFehler)) toast(e.message, 4000);
  }
  sync();
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(e => console.warn(e));
if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
window.addEventListener('online', () => sync());
document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
setInterval(() => { if (!document.hidden) sync(); }, CONFIG.SYNC_INTERVALL_MS);
start();
