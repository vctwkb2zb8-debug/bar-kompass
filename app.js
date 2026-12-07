'use strict';

(() => {
  // ---------- Einstellungen ----------
  // overpass-api.de bittet ausdrücklich, keine Apps darauf aufzubauen, daher diese beiden Server:
  const ENDPOINTS = [
    'https://ovp.dresel.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
  ];
  const RADII = [1500, 4000];          // Suchradius in Metern, zweiter Versuch bei zu wenigen Treffern
  const REFETCH_DIST = 600;            // neu laden, wenn man sich so weit bewegt hat
  const REFETCH_AGE = 20 * 60 * 1000;  // oder die Daten so alt sind
  const MIN_FETCH_GAP = 60 * 1000;     // nie öfter als einmal pro Minute abfragen
  const ARRIVED = 25;                  // "Du bist da" unter dieser Distanz (m)
  const ROULETTE_RADIUS = 1500;
  const TYPES = { bar: 'Bar', pub: 'Kneipe', biergarten: 'Biergarten', nightclub: 'Club' };

  // ---------- Zustand ----------
  const st = {
    pos: null, heading: null, target: null, hasCompass: false,
    bars: [], lastFetch: null, fetching: false,
    targetId: null, mode: 'nearest',
    onlyConfirmed: false, spinning: false,
    arrowRot: 0, dialRot: 0,
  };

  const $ = (id) => document.getElementById(id);
  const el = {
    start: $('start'), main: $('main'), startBtn: $('startBtn'),
    arrow: $('arrow'), dial: $('dial'), distance: $('distance'),
    name: $('targetName'), status: $('targetStatus'), route: $('routeBtn'),
    hint: $('hint'), list: $('list'), gps: $('gpsInfo'), badge: $('modeBadge'),
    roulette: $('rouletteBtn'), nearest: $('nearestBtn'), only: $('onlyConfirmed'),
    target: document.querySelector('.target'),
  };

  // ---------- Geometrie ----------
  const rad = (d) => d * Math.PI / 180;
  const deg = (r) => r * 180 / Math.PI;

  function distance(a, b) {
    const R = 6371000;
    const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  function bearing(a, b) {
    const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
    const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) -
              Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
    return (deg(Math.atan2(y, x)) + 360) % 360;
  }

  const fmtDist = (m) => m < 1000 ? Math.round(m / 10) * 10 + ' m' : (m / 1000).toFixed(1).replace('.', ',') + ' km';

  // Kürzeste Drehung, damit der Pfeil bei 359° -> 1° nicht einmal herumwirbelt
  function unwrap(prev, next) {
    let d = ((next - prev) % 360 + 540) % 360 - 180;
    return prev + d;
  }

  // Nur Zahlen in die URL, keine Fremddaten
  function mapsUrl(b) {
    const q = b.lat.toFixed(6) + ',' + b.lon.toFixed(6);
    return 'https://www.google.com/maps/dir/?api=1&travelmode=walking&destination=' + encodeURIComponent(q);
  }

  // ---------- Daten von OpenStreetMap ----------
  async function fetchBars(center, radius) {
    // Abfragepunkt auf ca. 100 m gerundet: genauer muss der Server deinen Standort nicht kennen
    const lat = Math.round(center.lat * 1000) / 1000;
    const lon = Math.round(center.lon * 1000) / 1000;
    const r = radius + 150;
    const q = '[out:json][timeout:20];' +
      `nwr(around:${r},${lat},${lon})["amenity"~"^(bar|pub|biergarten|nightclub)$"];` +
      'out center tags qt 200;';
    let lastErr;
    for (const url of ENDPOINTS) {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 25000);
        const res = await fetch(url, {
          method: 'POST',
          body: new URLSearchParams({ data: q }),
          signal: ctrl.signal,
          credentials: 'omit',
          referrerPolicy: 'strict-origin', // nur die Adresse der App, keine Unterseiten
        });
        clearTimeout(t);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const json = await res.json(); // Fehlerseiten kommen als HTML und landen im catch
        if (!json || !Array.isArray(json.elements)) throw new Error('Ungültige Antwort');
        return normalize(json);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  }

  function normalize(json) {
    const out = [];
    const els = Array.isArray(json && json.elements) ? json.elements : [];
    for (const e of els) {
      const lat = Number(e.lat ?? (e.center && e.center.lat));
      const lon = Number(e.lon ?? (e.center && e.center.lon));
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const tags = e.tags || {};
      const type = TYPES[tags.amenity] || 'Lokal';
      const name = typeof tags.name === 'string' && tags.name.trim() ? tags.name.trim().slice(0, 80) : type + ' ohne Namen';
      out.push({
        id: String(e.type) + String(e.id),
        lat, lon, name, type,
        oh: typeof tags.opening_hours === 'string' ? tags.opening_hours : null,
      });
    }
    return out;
  }

  async function maybeFetch(force = false) {
    if (!st.pos || st.fetching) return;
    const now = Date.now();
    const lf = st.lastFetch;
    if (lf && now - lf.time < MIN_FETCH_GAP) return;
    if (!force && lf && distance(lf.center, st.pos) < REFETCH_DIST && now - lf.time < REFETCH_AGE) return;

    st.fetching = true;
    if (!st.bars.length) setHint('Suche Lokale in deiner Nähe …');
    try {
      let bars = [];
      for (const r of RADII) {
        bars = await fetchBars(st.pos, r);
        const usable = withStatus(bars).filter(visible);
        if (usable.length >= 3) break;
      }
      st.bars = bars;
      st.lastFetch = { time: Date.now(), center: { ...st.pos } };
      setHint('');
    } catch (e) {
      st.lastFetch = { time: Date.now(), center: { ...st.pos } };
      setHint('Lokale konnten gerade nicht geladen werden. Neuer Versuch in einer Minute.');
    } finally {
      st.fetching = false;
      render();
    }
  }

  // ---------- Auswahl ----------
  function withStatus(bars) {
    const now = new Date();
    return bars.map((b) => {
      const s = OH.status(b.oh, now);
      return { ...b, state: s.state, statusText: s.text, dist: st.pos ? distance(st.pos, b) : Infinity };
    });
  }

  const visible = (b) => b.state === 'open' || (!st.onlyConfirmed && b.state === 'unknown');

  function candidates() {
    return withStatus(st.bars).filter(visible).sort((a, b) => a.dist - b.dist);
  }

  function currentTarget(list) {
    if (st.mode !== 'nearest') {
      const t = list.find((b) => b.id === st.targetId);
      if (t) return t;
      st.mode = 'nearest';
    }
    return list[0] || null;
  }

  // ---------- Darstellung ----------
  function setHint(text) {
    el.hint.textContent = text;
    el.hint.classList.toggle('hidden', !text);
  }

  function render() {
    if (st.spinning) return;
    const list = candidates();
    const t = currentTarget(list);
    st.targetId = t ? t.id : null;
    st.target = t;

    el.badge.classList.toggle('hidden', st.mode === 'nearest');
    el.badge.textContent = st.mode === 'roulette' ? '🎲 Roulette-Ziel' : 'Ausgewählt';
    el.nearest.classList.toggle('hidden', st.mode === 'nearest');

    if (!t) {
      el.distance.textContent = '–';
      el.name.textContent = st.lastFetch ? 'Gerade nichts Geöffnetes in der Nähe' : 'Suche Lokale in deiner Nähe';
      el.status.textContent = '';
      el.route.classList.add('hidden');
    } else {
      const arrived = t.dist < ARRIVED;
      el.distance.textContent = arrived ? 'Da! 🍻' : fmtDist(t.dist);
      el.name.textContent = t.name;
      el.status.textContent = t.type + ' · ' + t.statusText;
      el.status.className = 'status ' + t.state;
      el.route.href = mapsUrl(t);
      el.route.classList.remove('hidden');
      el.arrow.classList.toggle('arrived', arrived);
    }
    renderList(list.slice(0, 3));
    updateArrow();
  }

  function renderList(items) {
    el.list.replaceChildren();
    if (!items.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = st.lastFetch ? 'Keine passenden Lokale gefunden.' : 'Lädt …';
      el.list.append(li);
      return;
    }
    for (const b of items) {
      const li = document.createElement('li');
      li.className = 'item' + (b.id === st.targetId ? ' active' : '');
      const n = document.createElement('span'); n.className = 'iname'; n.textContent = b.name;
      const d = document.createElement('span'); d.className = 'idist'; d.textContent = fmtDist(b.dist);
      const m = document.createElement('span'); m.className = 'imeta ' + b.state; m.textContent = b.type + ' · ' + b.statusText;
      const a = document.createElement('a');
      a.href = mapsUrl(b); a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = 'Route';
      a.addEventListener('click', (ev) => ev.stopPropagation());
      li.append(n, d, m, a);
      li.addEventListener('click', () => {
        st.targetId = b.id;
        st.mode = 'manual';
        render();
      });
      el.list.append(li);
    }
  }

  function updateArrow() {
    const t = st.target;
    if (!t || !st.pos) return;
    const brg = bearing(st.pos, t);
    const head = st.hasCompass && st.heading !== null ? st.heading : 0;
    st.arrowRot = unwrap(st.arrowRot, brg - head);
    st.dialRot = unwrap(st.dialRot, -head);
    el.arrow.style.transform = `rotate(${st.arrowRot}deg)`;
    el.dial.style.transform = `rotate(${st.dialRot}deg)`;
  }

  // ---------- Sensoren ----------
  function screenAngle() {
    if (screen.orientation && typeof screen.orientation.angle === 'number') return screen.orientation.angle;
    return typeof window.orientation === 'number' ? window.orientation : 0;
  }

  let smoothX = null, smoothY = null;
  function setHeading(h) {
    if (!Number.isFinite(h)) return;
    h = (h + screenAngle() + 360) % 360;
    // Glätten über Einheitsvektoren, damit der Pfeil nicht zittert
    const x = Math.cos(rad(h)), y = Math.sin(rad(h));
    smoothX = smoothX === null ? x : smoothX * 0.8 + x * 0.2;
    smoothY = smoothY === null ? y : smoothY * 0.8 + y * 0.2;
    st.heading = (deg(Math.atan2(smoothY, smoothX)) + 360) % 360;
    if (!st.hasCompass) { st.hasCompass = true; setHint(''); }
    updateArrow();
  }

  function onOrientation(e) {
    if (typeof e.webkitCompassHeading === 'number') return setHeading(e.webkitCompassHeading); // iOS
    if (e.absolute && typeof e.alpha === 'number') setHeading(360 - e.alpha);                 // Android
  }

  async function startCompass() {
    try {
      if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
        const r = await DeviceOrientationEvent.requestPermission();
        if (r !== 'granted') throw new Error('denied');
      }
      if ('ondeviceorientationabsolute' in window) window.addEventListener('deviceorientationabsolute', onOrientation);
      else window.addEventListener('deviceorientation', onOrientation);
      setTimeout(() => {
        if (!st.hasCompass) setHint('Kein Kompass erkannt. Der Pfeil zeigt relativ zu Norden (oben = Norden).');
      }, 3000);
    } catch {
      setHint('Kompass nicht freigegeben. Der Pfeil zeigt relativ zu Norden (oben = Norden).');
    }
  }

  function startGps() {
    if (!('geolocation' in navigator)) {
      setHint('Dein Browser kann keinen Standort bestimmen.');
      return;
    }
    navigator.geolocation.watchPosition((p) => {
      st.pos = { lat: p.coords.latitude, lon: p.coords.longitude };
      el.gps.textContent = 'GPS ±' + Math.round(p.coords.accuracy) + ' m';
      maybeFetch();
      render();
    }, (err) => {
      const msg = err.code === 1
        ? 'Standort nicht freigegeben. Auf dem iPhone: Einstellungen › Datenschutz › Ortungsdienste › Safari-Websites.'
        : 'Standort gerade nicht verfügbar. Geh am besten ein Stück ins Freie.';
      setHint(msg);
    }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
  }

  // ---------- Roulette ----------
  function roulette() {
    const pool = candidates().filter((b) => b.dist <= ROULETTE_RADIUS);
    const list = pool.length ? pool : candidates().slice(0, 10);
    if (list.length < 2) { setHint('Für Roulette braucht es mindestens zwei geöffnete Lokale in der Nähe.'); return; }
    const pick = list[crypto.getRandomValues(new Uint32Array(1))[0] % list.length];
    st.spinning = true;
    el.target.classList.add('spinning');
    el.roulette.disabled = true;
    let i = 0, delay = 60;
    const step = () => {
      const b = list[i++ % list.length];
      el.name.textContent = b.name;
      el.distance.textContent = fmtDist(b.dist);
      delay *= 1.12;
      if (delay < 380) return setTimeout(step, delay);
      st.spinning = false;
      el.target.classList.remove('spinning');
      el.roulette.disabled = false;
      st.targetId = pick.id;
      st.mode = 'roulette';
      if (navigator.vibrate) navigator.vibrate(60);
      render();
    };
    step();
  }

  // ---------- Start ----------
  el.startBtn.addEventListener('click', async () => {
    el.start.classList.add('hidden');
    el.main.classList.remove('hidden');
    render();
    await startCompass();   // muss direkt im Tipp passieren (iOS)
    startGps();
  });
  el.roulette.addEventListener('click', roulette);
  el.nearest.addEventListener('click', () => { st.mode = 'nearest'; render(); });
  el.only.addEventListener('change', () => { st.onlyConfirmed = el.only.checked; render(); });

  // Öffnungsstatus jede Minute neu bewerten, bei Bedarf neu laden
  setInterval(() => { render(); maybeFetch(); }, 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { maybeFetch(); render(); } });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
