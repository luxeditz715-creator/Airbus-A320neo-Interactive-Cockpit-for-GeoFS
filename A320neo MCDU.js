// ==UserScript==
// @name         GeoFS A320neo Cockpit MCDU
// @namespace    geofs-a320neo-mcdu
// @version      1.3.0
// @description  Two interactive 3D MCDUs on the A320neo centre pedestal. Flight simulation only.
// @match        https://www.geo-fs.com/geofs.php*
// @match        https://*.geo-fs.com/geofs.php*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

/*
 * Independent implementation. The idea of drawing a canvas onto a Cesium primitive that rides
 * the cockpit matrix, with ray picking, follows the technique shown by the GeoFS A350 add-on by
 * Isroil Ismailov (PolyForm Noncommercial); none of its code or coordinates are copied here.
 * Airport / runway / navaid data: OurAirports (public domain). Not for real-world navigation.
 */
(function () {
  'use strict';
  if (window.GeoFSMCDU) return; // never run twice

  const TAG = '[A320 MCDU]';
  const log = (...a) => console.log(TAG, ...a);
  const warn = (...a) => console.warn(TAG, ...a);
  const store = {
    get(k, d) { try { const v = localStorage.getItem('a320mcdu.' + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('a320mcdu.' + k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
    del(k) { try { localStorage.removeItem('a320mcdu.' + k); } catch (e) { /* ignore */ } }
  };
  const PAGES = {}; // page name -> function (mcdu) => screen
  let dirtyAll = true;
  const changed = () => { dirtyAll = true; };

  /* ===== Navigation maths (great circle, nautical miles, degrees true) ===== */
  const RAD = Math.PI / 180;
  function distNm(a, b) {
    const dLat = (b.lat - a.lat) * RAD, dLon = (b.lon - a.lon) * RAD;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLon / 2) ** 2;
    return 2 * 3440.065 * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function bearing(a, b) {
    const dLon = (b.lon - a.lon) * RAD, la = a.lat * RAD, lb = b.lat * RAD;
    return (Math.atan2(Math.sin(dLon) * Math.cos(lb), Math.cos(la) * Math.sin(lb) - Math.sin(la) * Math.cos(lb) * Math.cos(dLon)) / RAD + 360) % 360;
  }
  function project(from, brg, nm) {
    const d = nm / 3440.065, t = brg * RAD, la = from.lat * RAD, lo = from.lon * RAD;
    const lat = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(t));
    const lon = lo + Math.atan2(Math.sin(t) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(lat));
    return { lat: lat / RAD, lon: ((lon / RAD + 540) % 360) - 180 };
  }
  const validPos = (p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lon) && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180;

  /* ===== Navigation data adapter =====
   * Airports, runways, navaids: OurAirports CSV (public domain), downloaded at run time.
   * Enroute fixes: whatever GeoFS itself has loaded (geofs.nav.fixes), plus an optional imported file:
   *   { "waypoints": [{ "ident": "ABCDE", "lat": 0, "lon": 0 }],
   *     "procedures": { "ICAO": { "sids":  [{ "name": "X1A", "runway": "30R", "legs": [{ "ident", "lat", "lon" }] }],
   *                               "stars": [ ... ], "approaches": [ ... ] } } }
   */
  const DATA_URLS = (file) => [
    `https://davidmegginson.github.io/ourairports-data/${file}`,
    `https://cdn.jsdelivr.net/gh/davidmegginson/ourairports-data@main/${file}`
  ];

  function csvLine(line) {
    const out = [];
    let cur = '', quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quoted) {
        if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else quoted = false; }
        else cur += c;
      } else if (c === '"') quoted = true;
      else if (c === ',') { out.push(cur); cur = ''; }
      else cur += c;
    }
    out.push(cur);
    return out;
  }

  // Parsed in slices so a 12 MB file does not freeze the simulator.
  async function eachRow(text, fn) {
    const lines = text.split('\n');
    const head = csvLine(lines[0].trim());
    const col = Object.fromEntries(head.map((h, i) => [h, i]));
    for (let i = 1; i < lines.length; i++) {
      if (lines[i]) fn(csvLine(lines[i].replace(/\r$/, '')), col);
      if (i % 2500 === 0) await new Promise((r) => setTimeout(r, 0));
    }
  }

  async function fetchText(file) {
    let last;
    for (const url of DATA_URLS(file)) {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return await res.text();
      } catch (e) { last = e; }
    }
    throw last;
  }

  const nav = {
    state: 'idle', error: '', airports: new Map(), navaids: new Map(), user: store.get('userNav', null), geofsIndex: null,

    async load() {
      if (this.state === 'loading' || this.state === 'ready') return;
      this.state = 'loading'; changed();
      try {
        const [ap, rw, nv] = await Promise.all([fetchText('airports.csv'), fetchText('runways.csv'), fetchText('navaids.csv')]);
        await eachRow(ap, (f, c) => {
          if (f[c.type] === 'closed') return;
          const ident = /^[A-Z0-9]{4}$/.test(f[c.icao_code] || '') ? f[c.icao_code] : f[c.ident];
          if (!/^[A-Z0-9]{4}$/.test(ident)) return;
          const a = { kind: 'APT', ident, lat: +f[c.latitude_deg], lon: +f[c.longitude_deg], elev: +f[c.elevation_ft] || 0, name: f[c.name], runways: [] };
          if (validPos(a)) { this.airports.set(ident, a); if (f[c.ident] !== ident) a.alias = f[c.ident]; }
        });
        const byAlias = new Map([...this.airports.values()].filter((a) => a.alias).map((a) => [a.alias, a]));
        await eachRow(rw, (f, c) => {
          const a = this.airports.get(f[c.airport_ident]) || byAlias.get(f[c.airport_ident]);
          if (!a || f[c.closed] === '1') return;
          const end = (p, other) => {
            const ident = f[c[p + '_ident']];
            const lat = parseFloat(f[c[p + '_latitude_deg']]), lon = parseFloat(f[c[p + '_longitude_deg']]);
            if (!ident || !validPos({ lat, lon })) return;
            let hdg = parseFloat(f[c[p + '_heading_degT']]);
            if (!Number.isFinite(hdg)) {
              const o = { lat: parseFloat(f[c[other + '_latitude_deg']]), lon: parseFloat(f[c[other + '_longitude_deg']]) };
              if (!validPos(o)) return;
              hdg = bearing({ lat, lon }, o);
            }
            a.runways.push({ ident, lat, lon, hdg, lengthFt: +f[c.length_ft] || 0, elev: parseFloat(f[c[p + '_elevation_ft']]) || a.elev });
          };
          end('le', 'he'); end('he', 'le');
        });
        await eachRow(nv, (f, c) => {
          const n = { kind: 'NAVAID', ident: f[c.ident], name: f[c.name], type: f[c.type], khz: +f[c.frequency_khz] || null, lat: +f[c.latitude_deg], lon: +f[c.longitude_deg], elev: parseFloat(f[c.elevation_ft]) };
          if (!n.ident || !validPos(n)) return;
          (this.navaids.get(n.ident) || this.navaids.set(n.ident, []).get(n.ident)).push(n);
        });
        this.state = 'ready';
        log('nav data ready', this.airports.size, 'airports');
        fmgs.revalidate();
      } catch (e) {
        this.state = 'failed'; this.error = String(e.message || e);
        warn('nav data download failed', e);
      }
      changed();
    },

    // GeoFS keeps its own fix table; accept the usual shapes and skip anything else.
    geofsFixes() {
      const n = G()?.nav;
      if (!n) return null;
      const raw = n.fixes;
      if (!raw || !Object.keys(raw).length) {
        if (!this.askedFixes && typeof n.loadFixes === 'function') { this.askedFixes = true; try { n.loadFixes(); } catch (e) { warn('loadFixes failed', e); } }
        return null;
      }
      if (this.geofsIndex?.raw === raw) return this.geofsIndex.map;
      const map = new Map();
      for (const [k, v] of Object.entries(raw)) {
        for (const item of Array.isArray(v) && typeof v[0] === 'object' ? v : [v]) {
          const lat = parseFloat(Array.isArray(item) ? item[0] : item?.lat ?? item?.latitude);
          const lon = parseFloat(Array.isArray(item) ? item[1] : item?.lon ?? item?.longitude);
          if (!validPos({ lat, lon })) continue;
          const ident = String(item?.ident || item?.name || k).toUpperCase();
          (map.get(ident) || map.set(ident, []).get(ident)).push({ kind: 'WPT', ident, lat, lon, source: 'GEOFS' });
        }
      }
      this.geofsIndex = { raw, map };
      return map;
    },

    importUser(json) {
      const waypoints = (json.waypoints || []).filter((w) => w.ident && validPos(w));
      const procedures = json.procedures || {};
      if (!waypoints.length && !Object.keys(procedures).length) throw new Error('no waypoints or procedures in file');
      this.user = { waypoints, procedures };
      store.set('userNav', this.user);
      changed();
    },

    airport(ident) { return this.airports.get(ident) || null; },
    procedures(icao, type) { return this.user?.procedures?.[icao]?.[type] || []; },

    // All places carrying this identifier, nearest to "near" first.
    find(ident, near) {
      const out = [];
      const a = this.airports.get(ident);
      if (a) out.push(a);
      out.push(...(this.navaids.get(ident) || []));
      (this.user?.waypoints || []).forEach((w) => { if (w.ident === ident) out.push({ kind: 'WPT', ident, lat: +w.lat, lon: +w.lon, source: 'USER' }); });
      for (const f of this.geofsFixes()?.get(ident) || []) if (!out.some((o) => distNm(o, f) < 0.5)) out.push(f);
      if (near && validPos(near)) out.sort((x, y) => distNm(near, x) - distNm(near, y));
      return out;
    },

    closestAirports(pos, count) {
      const out = [];
      for (const a of this.airports.values()) {
        if (!a.runways.length || Math.abs(a.lat - pos.lat) > 4) continue;
        out.push([distNm(pos, a), a]);
      }
      return out.sort((x, y) => x[0] - y[0]).slice(0, count);
    }
  };

  // Manual waypoint formats the real unit accepts: lat/lon, and place/bearing/distance.
  function parseLatLon(s) {
    const m = s.match(/^([NS])?(\d{2})(\d{2}(?:\.\d)?)([NS])?\/([EW])?(\d{3})(\d{2}(?:\.\d)?)([EW])?$/);
    if (!m) return null;
    const ns = m[1] || m[4], ew = m[5] || m[8];
    if (!ns || !ew || +m[3] >= 60 || +m[7] >= 60) return null;
    const p = { lat: (+m[2] + +m[3] / 60) * (ns === 'S' ? -1 : 1), lon: (+m[6] + +m[7] / 60) * (ew === 'W' ? -1 : 1) };
    return validPos(p) ? p : null;
  }
  const fmtLat = (v) => { const a = Math.abs(v), d = Math.floor(a); return `${String(d).padStart(2, '0')}${((a - d) * 60).toFixed(1).padStart(4, '0')}${v < 0 ? 'S' : 'N'}`; };
  const fmtLon = (v) => { const a = Math.abs(v), d = Math.floor(a); return `${String(d).padStart(3, '0')}${((a - d) * 60).toFixed(1).padStart(4, '0')}${v < 0 ? 'W' : 'E'}`; };

  /* ===== Telemetry adapter: position from the aircraft, rates derived from successive fixes ===== */
  const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(+v) ? null : +v);
  const telemetry = {
    last: null, data: { valid: false },
    read() {
      const ac = aircraft(), lla = ac?.llaLocation;
      if (!Array.isArray(lla) || !Number.isFinite(lla[0]) || !Number.isFinite(lla[1])) return (this.data = { valid: false });
      const av = G()?.animation?.values || {};
      const now = performance.now();
      const d = {
        valid: true, lat: lla[0], lon: lla[1], altFt: (lla[2] || 0) * 3.28084,
        hdg: num(av.heading360) ?? (num(ac.htr?.[0]) === null ? null : (ac.htr[0] + 360) % 360),
        ias: num(av.kias), tas: num(av.ktas), ground: ac.groundContact === true,
        gs: this.data.gs ?? null, trk: this.data.trk ?? null, vs: this.data.vs ?? null
      };
      const p = this.last;
      if (p && now - p.t >= 900) {
        const dt = (now - p.t) / 1000, nm = distNm(p, d);
        // Ignore teleports (respawn, map jump) rather than report absurd speeds.
        if (nm / dt * 3600 < 1500) {
          d.gs = nm / dt * 3600;
          d.trk = d.gs > 3 ? bearing(p, d) : d.hdg;
          d.vs = (d.altFt - p.altFt) / dt * 60;
        } else d.gs = d.trk = d.vs = null;
        this.last = { t: now, lat: d.lat, lon: d.lon, altFt: d.altFt };
      } else if (!p) this.last = { t: now, lat: d.lat, lon: d.lon, altFt: d.altFt };
      return (this.data = d);
    },
    // Other addons may provide fuel: window.GeoFSMCDU.setFuelProvider(() => ({ fobKg, flowKgH }))
    fuelProvider: null,
    fuel() {
      try { const f = this.fuelProvider?.(); return f && num(f.fobKg) !== null ? { fobKg: +f.fobKg, flowKgH: num(f.flowKgH) } : null; }
      catch (e) { return null; }
    }
  };

  /* ===== Flight management state, shared by both MCDUs ===== */
  const emptyPlan = () => ({ from: null, to: null, altn: null, depRwy: null, arrRwy: null, sid: null, star: null, appr: null, legs: [], active: 1 });
  const emptyInit = () => ({ coRte: '', fltNbr: '', costIndex: null, crz: null, crzTemp: null, tropo: 36090, wind: null, zfw: null, zfwcg: null, block: null, taxi: 0.2 });
  const emptyPerf = () => ({ v1: null, vr: null, v2: null, flaps: null, ths: '', flex: null, thrRed: null, acc: null, eoAcc: null, transAlt: null, transLvl: null, qnh: null, temp: null, magWind: null, vapp: null, mda: null, dh: null, conf: 'FULL', gaThrRed: null, gaAcc: null, gaEoAcc: null });
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const mkLeg = (p, extra) => Object.assign({ kind: p.kind || 'WPT', ident: p.ident, lat: +p.lat, lon: +p.lon, altCstr: +p.altCstr || null, spdCstr: +p.spdCstr || null, ovfy: false }, p.elev !== undefined && p.kind !== 'WPT' ? { elev: p.elev } : {}, extra);
  const DISC = () => ({ kind: 'DISC' });
  const isPoint = (l) => !!l && l.kind !== 'DISC';

  // Keep a plan tidy: no doubled or trailing discontinuities, active index on a real point.
  function tidy(plan) {
    plan.legs = plan.legs.filter((l, i, a) => !(l.kind === 'DISC' && (i === 0 || i === a.length - 1 || a[i - 1].kind === 'DISC')));
    plan.active = Math.min(Math.max(plan.active, 0), Math.max(0, plan.legs.length - 1));
    while (plan.legs[plan.active] && !isPoint(plan.legs[plan.active])) plan.active++;
    return plan;
  }

  const fmgs = {
    plan: emptyPlan(), tmpy: null, sec: null, init: emptyInit(), perf: emptyPerf(), phase: 'PREFLIGHT', fromRecord: null, geofsStatus: 'NOT SENT',

    restore() {
      this.geofsSeen = store.get('geofsSeen', '');
      const s = store.get('fmgs', null);
      if (!s) return;
      Object.assign(this, { plan: Object.assign(emptyPlan(), s.plan), sec: s.sec || null, init: Object.assign(emptyInit(), s.init), perf: Object.assign(emptyPerf(), s.perf) });
    },
    save() { store.set('fmgs', { plan: this.plan, sec: this.sec, init: this.init, perf: this.perf }); changed(); },
    revalidate() { changed(); },

    newCityPair(from, to, which) {
      const plan = emptyPlan();
      plan.from = from.ident; plan.to = to.ident;
      plan.legs = [mkLeg(from), DISC(), mkLeg(to)];
      plan.active = 2;
      if (which === 'sec') this.sec = plan;
      else { this.plan = plan; this.tmpy = null; this.fromRecord = null; this.phase = 'PREFLIGHT'; }
      this.save();
    },

    reference() { const t = telemetry.data; return t.valid ? t : null; },

    // Resolve a scratchpad waypoint entry to candidate points.
    resolve(text, near) {
      const ll = parseLatLon(text);
      if (ll) return [{ kind: 'LL', ident: 'LL' + String(Math.abs(Math.round(ll.lat))).padStart(2, '0') + String(Math.abs(Math.round(ll.lon))).padStart(3, '0'), lat: ll.lat, lon: ll.lon }];
      const pbd = text.match(/^([A-Z0-9]{2,5})\/(\d{1,3})\/(\d{1,3}(?:\.\d)?)$/);
      if (pbd) {
        return nav.find(pbd[1], near).filter(() => +pbd[2] <= 360).map((place) => ({ kind: 'PBD', ident: 'PBD' + pbd[1].slice(0, 4), ...project(place, +pbd[2], +pbd[3]) }));
      }
      if (!/^[A-Z0-9]{2,7}$/.test(text)) return null; // format error
      return nav.find(text, near);
    },

    // Insert before leg index i. A point already further down the plan becomes a direct link to it.
    insertAt(plan, i, point) {
      const later = plan.legs.findIndex((l, k) => k >= i && isPoint(l) && l.ident === point.ident && distNm(l, point) < 0.5);
      if (later >= 0) plan.legs.splice(i, later - i);
      else plan.legs.splice(i, 0, mkLeg(point), DISC());
      if (i < plan.active) plan.active = i;
      return tidy(plan);
    },
    // NEXT WPT revision: the new point goes after leg i.
    nextWpt(plan, i, point) {
      const later = plan.legs.findIndex((l, k) => k > i && isPoint(l) && l.ident === point.ident && distNm(l, point) < 0.5);
      if (later >= 0) plan.legs.splice(i + 1, later - i - 1);
      else plan.legs.splice(i + 1, 0, mkLeg(point), DISC());
      return tidy(plan);
    },
    deleteAt(plan, i) {
      const l = plan.legs[i];
      if (!l) return false;
      if (l.kind !== 'DISC' && (i === 0 && l.ident === plan.from || i === plan.legs.length - 1 && l.ident === plan.to)) return false;
      if (l.kind === 'RWY') { if (i < 2) plan.depRwy = null; else plan.arrRwy = null; }
      plan.legs.splice(i, 1);
      if (i < plan.active) plan.active--;
      tidy(plan);
      return true;
    },
    replaceAt(plan, i, point) {
      if (!isPoint(plan.legs[i])) return false;
      plan.legs[i] = mkLeg(point, { altCstr: plan.legs[i].altCstr, spdCstr: plan.legs[i].spdCstr });
      return true;
    },

    // The plan being edited by a revision page.
    edit() { return this.tmpy || (this.tmpy = clone(this.plan)); },
    insertTmpy() { if (!this.tmpy) return; this.plan = tidy(this.tmpy); this.tmpy = null; this.save(); },
    eraseTmpy() { this.tmpy = null; changed(); },

    // DIR TO: present position becomes a turn point, then the chosen waypoint.
    directTo(point) {
      const t = this.reference();
      if (!t) return 'NO PRESENT POSITION';
      const plan = clone(this.plan);
      const act = plan.active;
      const idx = plan.legs.findIndex((l, k) => k >= act && isPoint(l) && l.ident === point.ident && distNm(l, point) < 0.5);
      const rest = idx >= 0 ? plan.legs.slice(idx) : [mkLeg(point), DISC(), ...plan.legs.slice(act)];
      const origin = plan.legs.slice(0, act).filter((l, k) => k === 0); // keep the departure for reference
      plan.legs = [...origin, { kind: 'TP', ident: 'T-P', lat: t.lat, lon: t.lon, altCstr: null, spdCstr: null, ovfy: false }, ...rest];
      plan.active = origin.length + 1;
      this.tmpy = tidy(plan);
      this.dirTarget = { ident: point.ident, brg: bearing(t, point), dist: distNm(t, point) };
      changed();
      return null;
    },

    setDepartureRunway(plan, rwy, sid) {
      const apt = nav.airport(plan.from);
      const old = plan.legs.filter((l) => l.proc !== 'dep');
      const legs = [{ kind: 'RWY', ident: plan.from + rwy.ident, lat: rwy.lat, lon: rwy.lon, elev: rwy.elev, altCstr: null, spdCstr: null, ovfy: false, proc: 'dep' }];
      (sid?.legs || []).forEach((p) => legs.push(mkLeg(p, { proc: 'dep' })));
      let tail = old.slice(1);
      if (!sid && tail[0]?.kind !== 'DISC') tail = [DISC(), ...tail];
      plan.legs = [...(apt ? [mkLeg(apt)] : old.slice(0, 1)), ...legs, ...tail];
      plan.depRwy = rwy.ident; plan.sid = sid?.name || null;
      plan.active = 1;
      return tidy(plan);
    },
    setArrival(plan, rwy, star, appr) {
      const apt = nav.airport(plan.to);
      const head = plan.legs.filter((l) => l.proc !== 'arr');
      const destAt = head.map((l) => l.ident).lastIndexOf(plan.to);
      const before = destAt >= 0 ? head.slice(0, destAt) : head;
      const legs = [];
      (star?.legs || []).forEach((p) => legs.push(mkLeg(p, { proc: 'arr' })));
      if (appr?.legs) appr.legs.forEach((p) => legs.push(mkLeg(p, { proc: 'arr' })));
      else {
        // No published approach data: a 10 NM extended-centreline point, clearly named as computed.
        const cf = project(rwy, (rwy.hdg + 180) % 360, 10);
        legs.push({ kind: 'CF', ident: 'CF' + rwy.ident, lat: cf.lat, lon: cf.lon, altCstr: Math.round((rwy.elev + 3000) / 100) * 100, spdCstr: null, ovfy: false, proc: 'arr' });
      }
      legs.push({ kind: 'RWY', ident: plan.to + rwy.ident, lat: rwy.lat, lon: rwy.lon, elev: rwy.elev, altCstr: null, spdCstr: null, ovfy: false, proc: 'arr' });
      const last = before[before.length - 1];
      if (last && last.kind !== 'DISC' && !star) before.push(DISC());
      plan.legs = [...before, ...legs, ...(apt ? [mkLeg(apt)] : [])];
      plan.arrRwy = rwy.ident; plan.star = star?.name || null; plan.appr = appr?.name || null;
      return tidy(plan);
    },

    /* ---- Progress and predictions ---- */
    // Along-track figures for each leg from the present position. A discontinuity has no distance,
    // so the straight line across it is used for totals and flagged.
    predict(plan) {
      const t = this.reference();
      const rows = [];
      let prev = null, cum = 0, gap = false;
      plan.legs.forEach((l, i) => {
        if (!isPoint(l)) { rows.push({ leg: l, i }); gap = true; return; }
        const row = { leg: l, i, brg: null, dist: null, cum: null, eta: null };
        const isFlown = plan === this.plan && i < plan.active;
        if (!isFlown) {
          const from = i === plan.active && t && (plan.legs.length > 1) && this.phase !== 'PREFLIGHT' ? t : prev;
          if (from) { row.brg = bearing(from, l); row.dist = distNm(from, l); cum += row.dist; }
          row.cum = cum;
          row.disc = gap;
          const gs = t?.gs > 60 ? t.gs : null;
          if (gs) row.eta = new Date(Date.now() + cum / gs * 3600000);
        }
        rows.push(row);
        prev = l; gap = false;
      });
      return rows;
    },
    toDestination() {
      const rows = this.predict(this.plan).filter((r) => r.cum !== undefined && r.cum !== null);
      const last = rows[rows.length - 1];
      return last && this.plan.to ? last : null;
    },

    activeLeg() { return this.plan.legs[this.plan.active]; },

    // Called once a second: flight phase and waypoint sequencing.
    update() {
      const t = telemetry.read();
      if (!t.valid) return;
      const plan = this.plan;
      const crzFt = this.init.crz ? this.init.crz * 100 : null;
      const dest = nav.airport(plan.to);
      if (t.ground) { if (this.phase !== 'PREFLIGHT' && (t.gs ?? 0) < 30) this.phase = 'DONE'; else if ((t.gs ?? 0) > 40 && this.phase === 'PREFLIGHT') this.phase = 'TAKEOFF'; }
      else if (dest && distNm(t, dest) < 25 && (this.phase === 'DESCENT' || this.phase === 'CRUISE' || this.phase === 'APPR') && t.altFt - dest.elev < 8000) this.phase = 'APPR';
      else if (crzFt && t.altFt > crzFt - 250) this.phase = 'CRUISE';
      else if ((t.vs ?? 0) < -500 && (this.phase === 'CRUISE' || this.phase === 'DESCENT')) this.phase = 'DESCENT';
      else if (this.phase !== 'DESCENT' && this.phase !== 'APPR' && t.altFt > (this.fieldElev() + (this.perf.acc ? this.perf.acc - this.fieldElev() : 1500))) this.phase = 'CLIMB';
      else if (this.phase === 'PREFLIGHT' || this.phase === 'DONE') this.phase = 'TAKEOFF';

      // Sequencing: close to the TO waypoint, or just gone past it.
      if (t.ground || !isPoint(plan.legs[plan.active])) return;
      const leg = plan.legs[plan.active];
      const d = distNm(t, leg);
      const capture = leg.ovfy ? 0.3 : Math.min(2.5, Math.max(0.5, (t.gs || 0) / 200));
      const passed = t.trk !== null && d < 5 && Math.abs(((bearing(t, leg) - t.trk + 540) % 360) - 180) > 100;
      const next = plan.legs[plan.active + 1];
      if ((d < capture || passed) && next && isPoint(next)) {
        this.fromRecord = { ident: leg.ident, time: new Date(), altFt: t.altFt };
        plan.active++;
        this.save();
      }
    },
    fieldElev() { return nav.airport(this.plan.from)?.elev || 0; },

    /* ---- The GeoFS NAV panel's flight plan: read into the MCDU whenever it changes ---- */
    geofsSeen: '', geofsPending: null,
    // null: GeoFS exposes no plan. Otherwise the waypoints that have a usable position.
    readGeofsPlan() {
      const arr = G()?.flightPlan?.waypointArray;
      if (!Array.isArray(arr)) return null;
      const num = (...v) => { for (const x of v) { if (x !== null && x !== undefined && x !== '' && Number.isFinite(+x)) return +x; } return null; };
      const out = [];
      for (const w of arr) {
        if (!w) continue;
        const ident = String(w.ident || w.name || w.icao || w.navaid?.ident || '').trim().toUpperCase().slice(0, 9);
        let lat = num(w.lat, w.latitude, w.navaid?.lat), lon = num(w.lon, w.lng, w.longitude, w.navaid?.lon);
        if ((lat === null || lon === null || (!lat && !lon)) && ident) {
          const known = nav.airport(ident) || nav.find(ident, telemetry.read())?.[0]; // position by name
          if (known) { lat = known.lat; lon = known.lon; }
        }
        if (lat === null || lon === null || (!lat && !lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
        out.push({ ident: ident || 'WPT' + (out.length + 1), lat, lon, type: String(w.type || '').toUpperCase(), alt: num(w.alt), spd: num(w.spd) });
      }
      return out;
    },
    sameAsActive(pts) {
      const mine = this.geofsJson();
      return mine.length === pts.length && mine.every((p, i) => {
        const q = pts[i], enroute = p.type !== 'DPT' && p.type !== 'DST';
        return Math.abs(p.lat - q.lat) < 0.001 && Math.abs(p.lon - q.lon) < 0.001 && !(enroute && q.alt > 0 && q.alt !== p.alt) && !(q.spd > 0 && q.spd !== p.spd);
      });
    },
    geofsSignature: (pts) => pts.map((p) => `${p.ident},${p.lat.toFixed(4)},${p.lon.toFixed(4)},${p.alt || 0},${p.spd || 0}`).join(';'),
    rememberGeofs(sig) { if (sig !== this.geofsSeen) { this.geofsSeen = sig; store.set('geofsSeen', sig); } },
    loadGeofsPlan(pts) {
      const plan = emptyPlan(), last = pts.length - 1;
      const isAirport = (p, type) => p.type === type || !!nav.airport(p.ident) || (nav.state !== 'ready' && /^[A-Z]{4}$/.test(p.ident));
      plan.legs = pts.map((p, i) => {
        const apt = (i === 0 && isAirport(p, 'DPT')) || (i === last && isAirport(p, 'DST'));
        if (apt) plan[i === 0 ? 'from' : 'to'] = p.ident;
        return mkLeg({ kind: apt ? 'APT' : p.type === 'RNW' ? 'RWY' : 'WPT', ident: p.ident, lat: p.lat, lon: p.lon, elev: apt ? nav.airport(p.ident)?.elev : undefined,
          altCstr: !apt && p.alt > 0 ? p.alt : null, spdCstr: p.spd > 0 ? p.spd : null });
      });
      const runway = (leg, icao) => {
        if (leg?.kind !== 'RWY' || !icao) return null;
        return nav.airport(icao)?.runways.find((r) => leg.ident.endsWith(r.ident))?.ident || null;
      };
      plan.depRwy = runway(plan.legs[1], plan.from);
      plan.arrRwy = runway(plan.legs[last - 1], plan.to);
      // In the air, the TO waypoint is the end of the leg the aircraft is nearest to.
      const t = telemetry.read();
      if (t.valid && !t.ground) {
        let best = Infinity;
        for (let i = 1; i <= last; i++) {
          const a = plan.legs[i - 1], b = plan.legs[i], excess = distNm(t, a) + distNm(t, b) - distNm(a, b);
          if (excess < best) { best = excess; plan.active = i; }
        }
      } else this.phase = 'PREFLIGHT';
      this.plan = tidy(plan); this.tmpy = null; this.fromRecord = null;
      this.save();
    },
    // Returns true when a new plan was loaded. A change must hold for one second, so a half-built import is not taken.
    watchGeofs() {
      const pts = this.readGeofsPlan();
      if (!pts) return false;
      if (pts.length < 2) { this.geofsPending = null; if (!pts.length) this.rememberGeofs(''); return false; }
      const sig = this.geofsSignature(pts);
      if (sig === this.geofsSeen) return false;
      if (sig !== this.geofsPending) { this.geofsPending = sig; return false; }
      this.rememberGeofs(sig);
      if (this.sameAsActive(pts)) return false; // for example the plan this MCDU just sent
      this.loadGeofsPlan(pts);
      return true;
    },

    /* ---- Sending the MCDU plan to GeoFS, verified by reading it back ---- */
    geofsJson() {
      const pts = this.plan.legs.filter(isPoint).filter((l) => l.kind !== 'TP');
      return pts.map((l, i) => {
        const o = { ident: l.ident, type: l.kind === 'APT' ? (i === 0 ? 'DPT' : i === pts.length - 1 ? 'DST' : 'WPT') : l.kind === 'RWY' ? 'RNW' : 'FIX', lat: +l.lat.toFixed(5), lon: +l.lon.toFixed(5) };
        if (o.type === 'DPT' || o.type === 'DST') {
          const rwy = nav.airport(l.ident)?.runways.find((r) => r.ident === (o.type === 'DPT' ? this.plan.depRwy : this.plan.arrRwy)) || nav.airport(l.ident)?.runways[0];
          o.alt = 0; o.heading = rwy ? +rwy.hdg.toFixed(2) : 0;
        } else if (l.altCstr) o.alt = l.altCstr;
        if (l.spdCstr) o.spd = l.spdCstr;
        return o;
      });
    },
    sendToGeofs() {
      const fp = G()?.flightPlan;
      const want = this.geofsJson();
      if (want.length < 2) { this.geofsStatus = 'NO F-PLN'; return; }
      if (!fp || typeof fp.import !== 'function') { this.geofsStatus = 'NOT AVAILABLE'; return; }
      const matches = () => {
        const got = fp.waypointArray;
        return Array.isArray(got) && got.length === want.length && want.every((w, i) => Math.abs(+got[i].lat - w.lat) < 0.001 && Math.abs(+got[i].lon - w.lon) < 0.001);
      };
      this.geofsStatus = 'SEND FAILED';
      for (const payload of [want, JSON.stringify(want)]) {
        try { fp.import(clone(payload)); } catch (e) { warn('flightPlan.import failed', e); }
        if (matches()) { this.geofsStatus = 'SENT AND VERIFIED'; this.rememberGeofs(this.geofsSignature(this.readGeofsPlan())); break; }
      }
      // import() may finish later; look once more before giving up.
      if (this.geofsStatus === 'SEND FAILED') setTimeout(() => { if (matches()) { this.geofsStatus = 'SENT AND VERIFIED'; this.rememberGeofs(this.geofsSignature(this.readGeofsPlan())); changed(); } }, 2500);
      changed();
    }
  };

  /* ===== MCDU unit: scratchpad, keys, line selects (one instance per side) ===== */
  const LSK_IDS = ['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'R1', 'R2', 'R3', 'R4', 'R5', 'R6'];
  const SCRATCH_MAX = 22;
  const FUNCTION_PAGES = {
    DIR: 'dir', PROG: 'prog', PERF: 'perf', INIT: 'initA', DATA: 'data', FPLN: 'fpln', RADNAV: 'radnav',
    FUEL: 'fuel', SEC: 'sec', ATC: 'atc', MENU: 'menu', AIRPORT: 'airport'
  };

  class Mcdu {
    constructor(side) {
      this.side = side;
      this.page = 'menu';
      this.args = {};
      this.scratch = '';
      this.msg = null;
      this.scroll = 0;
      this.sub = 0;
      this.brightness = store.get('brt' + side, 1);
      this.screen = null;
    }

    go(page, args) {
      this.page = page; this.args = args || {}; this.scroll = 0; this.sub = 0;
      changed();
    }

    message(text, amber) { this.msg = { text, amber: !!amber }; changed(); }

    type(ch) {
      this.msg = null;
      if (this.scratch === 'CLR' || this.scratch === 'Δ') this.scratch = '';
      if (this.scratch.length < SCRATCH_MAX) this.scratch += ch;
    }

    clear(longPress) {
      if (this.msg) { this.msg = null; if (longPress) this.scratch = ''; return; }
      if (this.scratch === 'CLR') this.scratch = '';
      else if (!this.scratch) this.scratch = 'CLR';
      else this.scratch = longPress ? '' : this.scratch.slice(0, -1);
    }

    plusMinus() {
      this.msg = null;
      if (this.scratch === 'CLR') this.scratch = '';
      const last = this.scratch.slice(-1);
      if (last === '-') this.scratch = this.scratch.slice(0, -1) + '+';
      else if (last === '+') this.scratch = this.scratch.slice(0, -1) + '-';
      else this.type('-');
    }

    lineSelect(id) {
      const scr = this.build();
      const handler = scr.lsk && scr.lsk[id];
      if (this.msg) this.msg = null;
      const value = this.scratch;
      if (!handler) { if (value) this.message('NOT ALLOWED'); return; }
      // A handler returns undefined (accepted), or a message string (entry kept in the scratchpad).
      let result;
      try { result = handler(value); } catch (e) { warn('line select failed', e); result = 'NOT ALLOWED'; }
      if (typeof result === 'string') this.message(result);
      else if (result && result.copy !== undefined) this.scratch = String(result.copy).slice(0, SCRATCH_MAX);
      else if (this.scratch === value) this.scratch = '';
    }

    press(key, longPress) {
      if (/^[A-Z0-9]$/.test(key) || key === '.' || key === '/') this.type(key);
      else if (key === 'SP') this.type(' ');
      else if (key === '+/-') this.plusMinus();
      else if (key === 'CLR') this.clear(longPress);
      else if (key === 'OVFY') { this.msg = null; if (this.scratch === 'Δ') this.scratch = ''; else if (!this.scratch) this.scratch = 'Δ'; else this.message('NOT ALLOWED'); }
      else if (LSK_IDS.includes(key)) this.lineSelect(key);
      else if (key === 'BRT' || key === 'DIM') {
        this.brightness = Math.min(1, Math.max(0.25, this.brightness + (key === 'BRT' ? 0.15 : -0.15)));
        store.set('brt' + this.side, this.brightness);
      } else if (key === 'UP' || key === 'DOWN') {
        const scr = this.build();
        if (scr.scrollable) this.scroll += key === 'UP' ? 1 : -1;
      } else if (key === 'NEXT' || key === 'PREV') {
        const scr = this.build();
        if (scr.pages > 1) this.sub = (this.sub + (key === 'NEXT' ? 1 : -1) + scr.pages) % scr.pages;
      } else if (FUNCTION_PAGES[key]) this.go(FUNCTION_PAGES[key]);
      changed();
    }

    build() {
      const fn = PAGES[this.page] || PAGES.menu;
      try { return fn(this); }
      catch (e) { warn('page ' + this.page + ' failed', e); return { title: 'PAGE ERROR', rows: [], lsk: {} }; }
    }
  }

  /* ===== Page helpers ===== */
  const BLANK = () => Array.from({ length: 12 }, () => ({}));
  function screen(title, extra) {
    const s = Object.assign({ title, rows: BLANK(), lsk: {}, pages: 1 }, extra);
    s.label = (n, side, segs) => { s.rows[(n - 1) * 2][side] = [].concat(segs); };
    s.data = (n, side, segs) => { s.rows[(n - 1) * 2 + 1][side] = [].concat(segs); };
    // one line-select field: label above, value below, optional handler
    s.field = (side, n, label, value, handler) => {
      if (label !== null) s.label(n, side, T(label, 'w', true));
      if (value !== null) s.data(n, side, value);
      if (handler) s.lsk[side.toUpperCase() + n] = handler;
    };
    return s;
  }
  const pad = (v, n) => String(v).padStart(n, ' ');
  const hhmm = (d) => (d ? `${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}` : '----');
  const deg = (v) => (v === null || v === undefined ? '---' : String(Math.round(v) % 360).padStart(3, '0'));
  const nm = (v) => (v === null || v === undefined ? '----' : String(Math.round(v)));
  const boxes = (p) => T(p, 'a');
  const val = (v, empty, colour) => (v === null || v === undefined || v === '' ? empty : T(v, colour || 'c'));

  // Common entry rules. "set" receives the raw text and returns an error string or nothing.
  function entry(current, set, clear) {
    return (sp) => {
      if (sp === 'CLR') { if (!clear) return 'NOT ALLOWED'; clear(); fmgs.save(); return undefined; }
      if (!sp) return current === null || current === undefined || current === '' ? undefined : { copy: current };
      const err = set(sp);
      if (err) return err;
      fmgs.save();
      return undefined;
    };
  }
  const numberIn = (s, lo, hi, re) => {
    if (!(re || /^\d+(\.\d+)?$/).test(s)) return { err: 'FORMAT ERROR' };
    const v = parseFloat(s);
    return v < lo || v > hi ? { err: 'ENTRY OUT OF RANGE' } : { v };
  };
  const numberField = (obj, key, lo, hi, re) => entry(obj[key], (s) => { const r = numberIn(s, lo, hi, re); if (r.err) return r.err; obj[key] = r.v; }, () => { obj[key] = null; });
  const link = (m, page, args) => (sp) => { if (sp) return 'NOT ALLOWED'; m.go(page, args); };
  const needData = () => (nav.state === 'ready' ? null : nav.state === 'failed' ? 'NAV DATA UNAVAILABLE' : 'NAV DATA LOADING');
  const unavailable = (title, why) => { const s = screen(title); s.data(3, 'c', T('NOT SIMULATED', 'a')); s.data(4, 'c', T(why, 'w', true)); return s; };

  // Look up a waypoint entry; if several share the name, show the DUPLICATE NAMES page.
  function withWaypoint(m, text, near, use) {
    const found = fmgs.resolve(text, near);
    if (found === null) return 'FORMAT ERROR';
    if (!found.length) return needData() || 'NOT IN DATABASE';
    if (found.length === 1) return use(found[0]) || undefined;
    m.scratch = '';
    m.go('duplicate', { list: found.slice(0, 5), use, back: { page: m.page, args: m.args }, near });
  }

  PAGES.duplicate = (m) => {
    const s = screen('DUPLICATE NAMES');
    s.label(1, 'l', T('LAT/LONG', 'w', true)); s.label(1, 'r', T('DIST', 'w', true));
    m.args.list.forEach((p, i) => {
      s.data(i + 1, 'l', T(`<${fmtLat(p.lat)}/${fmtLon(p.lon)}`, 'g'));
      s.data(i + 1, 'r', T(m.args.near ? nm(distNm(m.args.near, p)) : '----', 'g'));
      if (i + 1 < 5) s.label(i + 2, 'l', T(p.kind === 'NAVAID' ? p.type : p.kind, 'w', true));
      s.lsk['L' + (i + 1)] = () => { const { use, back } = m.args; m.go(back.page, back.args); return use(p) || undefined; };
    });
    s.field('l', 6, null, T('<RETURN'), () => m.go(m.args.back.page, m.args.back.args));
    return s;
  };

  /* ===== MCDU MENU and GeoFS link ===== */
  PAGES.menu = (m) => {
    const s = screen('MCDU MENU');
    s.field('l', 1, null, T('<FMGC', 'g'), link(m, 'initA'));
    s.field('l', 2, null, T('<ATSU'), link(m, 'atc'));
    s.field('l', 3, null, T('<AIDS'), () => 'NOT ALLOWED');
    s.field('r', 1, null, T('GEOFS LINK>'), link(m, 'geofs'));
    s.data(6, 'c', T('SELECT DESIRED SYSTEM', 'w', true));
    return s;
  };
  PAGES.geofs = (m) => {
    const s = screen('GEOFS LINK');
    s.field('l', 1, 'ACT F-PLN', T('*SEND TO GEOFS', 'c'), () => { fmgs.sendToGeofs(); });
    s.label(2, 'l', T('STATUS', 'w', true));
    s.data(2, 'l', T(fmgs.geofsStatus, fmgs.geofsStatus === 'SENT AND VERIFIED' ? 'g' : 'a'));
    s.field('l', 3, 'GEOFS JSON', T('<SAVE FILE'), () => { download(`${fmgs.plan.from || 'fpln'}-${fmgs.plan.to || ''}.json`, JSON.stringify(fmgs.geofsJson(), null, 1)); });
    s.field('l', 4, 'NAV PANEL PLAN', T('<LOAD INTO MCDU', 'c'), () => {
      const pts = fmgs.readGeofsPlan();
      if (!pts || pts.length < 2) {
        const raw = G()?.flightPlan?.waypointArray;
        if (raw?.length) log('unreadable GeoFS flight plan', raw);
        return raw?.length > 1 ? 'GEOFS F-PLN UNREADABLE' : 'NO GEOFS F-PLN';
      }
      fmgs.loadGeofsPlan(pts); m.go('fpln');
    });
    s.data(5, 'c', T('AP NAV MODE IS SET BY YOU', 'w', true));
    s.field('l', 6, null, T('<RETURN'), link(m, 'menu'));
    return s;
  };

  /* ===== INIT ===== */
  PAGES.initA = (m) => {
    if (m.sub === 1) return PAGES.initB(m);
    const i = fmgs.init, p = fmgs.plan, s = screen('INIT', { pages: 2 });
    s.field('l', 1, 'CO RTE', i.coRte ? T(i.coRte, 'c') : boxes('□□□□□□□□□□'), entry(i.coRte, (t) => {
      const r = store.get('routes', {})[t];
      if (!r) return 'NOT IN DATABASE';
      fmgs.plan = tidy(clone(r)); fmgs.tmpy = null; fmgs.phase = 'PREFLIGHT'; i.coRte = t;
    }, () => { i.coRte = ''; }));
    s.field('r', 1, 'FROM/TO   ', p.from || p.to ? T(`${p.from || '----'}/${p.to || '----'}`, 'c') : boxes('□□□□/□□□□'), (sp) => {
      if (!sp) return p.from ? { copy: `${p.from}/${p.to}` } : undefined;
      if (sp === 'CLR') return 'NOT ALLOWED';
      const x = sp.match(/^([A-Z0-9]{4})\/([A-Z0-9]{4})$/);
      if (!x) return 'FORMAT ERROR';
      if (needData()) return needData();
      const a = nav.airport(x[1]), b = nav.airport(x[2]);
      if (!a || !b) return 'NOT IN DATABASE';
      i.coRte = '';
      fmgs.newCityPair(a, b);
    });
    s.field('l', 2, 'ALTN/CO RTE', p.altn ? T(p.altn, 'c') : T('----/----------'), entry(p.altn, (t) => {
      const x = t.match(/^([A-Z0-9]{4})(\/.*)?$/);
      if (!x) return 'FORMAT ERROR';
      if (!p.from) return 'NOT ALLOWED';
      if (needData()) return needData();
      if (!nav.airport(x[1])) return 'NOT IN DATABASE';
      p.altn = x[1];
    }, () => { p.altn = null; }));
    s.field('l', 3, 'FLT NBR', i.fltNbr ? T(i.fltNbr, 'c') : boxes('□□□□□□□□'), entry(i.fltNbr, (t) => { if (t.length > 8 || !/^[A-Z0-9]+$/.test(t)) return 'FORMAT ERROR'; i.fltNbr = t; }, () => { i.fltNbr = ''; }));
    s.field('r', 3, null, T('IRS INIT>'), link(m, 'irs'));
    s.field('l', 5, 'COST INDEX', i.costIndex === null ? boxes('□□□') : T(i.costIndex, 'c'), numberField(i, 'costIndex', 0, 999, /^\d{1,3}$/));
    s.field('r', 5, null, T('WIND>'), link(m, 'wind'));
    s.field('l', 6, 'CRZ FL/TEMP', i.crz === null ? boxes('□□□□□/□□□°') : T(`FL${String(i.crz).padStart(3, '0')}/${i.crzTemp ?? isaTemp(i.crz)}°`, 'c'), entry(i.crz === null ? null : 'FL' + i.crz, (t) => {
      const x = t.match(/^(FL)?(\d{2,3})?(\/[-+]?\d{1,2})?$/);
      if (!x || (!x[2] && !x[3])) return 'FORMAT ERROR';
      if (x[2]) { if (+x[2] < 10 || +x[2] > 398) return 'ENTRY OUT OF RANGE'; i.crz = +x[2]; i.crzTemp = null; }
      if (x[3]) { if (i.crz === null) return 'NOT ALLOWED'; i.crzTemp = parseInt(x[3].slice(1), 10); }
    }, () => { i.crz = null; i.crzTemp = null; }));
    s.field('r', 6, 'TROPO', T(i.tropo, 'c'), numberField(i, 'tropo', 1000, 60000, /^\d{4,5}$/));
    return s;
  };
  const isaTemp = (fl) => Math.round(Math.max(-56.5, 15 - fl * 100 * 0.0019812));

  PAGES.initB = () => {
    const i = fmgs.init, s = screen('INIT FUEL PRED', { pages: 2 });
    s.field('r', 1, 'ZFWCG/ ZFW', i.zfw === null ? boxes('□□.□/□□□.□') : T(`${i.zfwcg?.toFixed(1) ?? '--.-'}/${i.zfw.toFixed(1)}`, 'c'), entry(i.zfw === null ? null : `${i.zfwcg ?? ''}/${i.zfw}`, (t) => {
      const x = t.match(/^(\d{2}(\.\d)?)?\/?(\d{2,3}(\.\d)?)?$/);
      if (!x || (!x[1] && !x[3]) || (!t.includes('/'))) return 'FORMAT ERROR';
      if (x[1] && (+x[1] < 8 || +x[1] > 45)) return 'ENTRY OUT OF RANGE';
      if (x[3] && (+x[3] < 35 || +x[3] > 80)) return 'ENTRY OUT OF RANGE';
      if (x[3]) i.zfw = +x[3];
      if (x[1]) i.zfwcg = +x[1];
    }, () => { i.zfw = null; i.zfwcg = null; }));
    s.field('r', 2, 'BLOCK', i.block === null ? boxes('□□.□') : T(i.block.toFixed(1), 'c'), numberField(i, 'block', 0, 30, /^\d{1,2}(\.\d)?$/));
    s.field('l', 1, 'TAXI', T(i.taxi.toFixed(1), 'c'), numberField(i, 'taxi', 0, 2, /^\d(\.\d)?$/));
    const tow = i.zfw !== null && i.block !== null ? i.zfw + i.block - i.taxi : null;
    s.field('r', 3, 'TOW', T(tow === null ? '---.-' : tow.toFixed(1), tow === null ? 'w' : tow > 79 ? 'a' : 'g'));
    s.field('l', 2, 'TRIP /TIME', T('---.-/----'));
    s.field('l', 3, 'RTE RSV/%', T('--.-/--.-'));
    s.field('l', 4, 'ALTN /TIME', T('--.-/----'));
    s.data(6, 'c', T('NO FUEL BURN MODEL', 'a', true));
    return s;
  };

  PAGES.irs = (m) => {
    const t = fmgs.reference(), o = nav.airport(fmgs.plan.from), s = screen('IRS INIT');
    s.label(1, 'l', T('LAT', 'w', true)); s.label(1, 'r', T('LONG', 'w', true));
    const ref = o || t;
    s.data(1, 'l', T(ref ? fmtLat(ref.lat) : '----.-', 'c')); s.data(1, 'r', T(ref ? fmtLon(ref.lon) : '-----.-', 'c'));
    s.data(2, 'c', T(o ? `REFERENCE ${o.ident}` : 'PRESENT POSITION', 'w', true));
    s.data(3, 'c', T('GEOFS POSITION IS', 'w', true)); s.data(4, 'c', T(t ? `${fmtLat(t.lat)}/${fmtLon(t.lon)}` : 'UNAVAILABLE', 'g'));
    s.data(5, 'c', T('NO ALIGNMENT SIMULATED', 'a', true));
    s.field('l', 6, null, T('<RETURN'), link(m, 'initA'));
    return s;
  };
  PAGES.wind = (m) => {
    const i = fmgs.init, s = screen('CRZ WIND');
    s.field('l', 1, 'TRU WIND/ALT', i.wind ? T(`${deg(i.wind.dir)}°/${pad(i.wind.spd, 3)}/CRZ`, 'c') : T('[   ]°/[   ]', 'c'), entry(i.wind ? `${i.wind.dir}/${i.wind.spd}` : null, (t) => {
      const x = t.match(/^(\d{1,3})\/(\d{1,3})$/);
      if (!x) return 'FORMAT ERROR';
      if (+x[1] > 360 || +x[2] > 250) return 'ENTRY OUT OF RANGE';
      i.wind = { dir: +x[1], spd: +x[2] };
    }, () => { i.wind = null; }));
    s.data(4, 'c', T('NOT USED IN PREDICTIONS', 'a', true));
    s.field('l', 6, null, T('<RETURN'), link(m, 'initA'));
    return s;
  };

  /* ===== F-PLN (active, temporary or secondary) ===== */
  function cstrText(l) {
    const a = l.altCstr ? (l.altCstr >= 10000 ? 'FL' + String(Math.round(l.altCstr / 100)).padStart(3, '0') : String(l.altCstr)) : '-----';
    return `${l.spdCstr ? pad(l.spdCstr, 3) : '---'}/${pad(a, 5)}`;
  }
  function parseCstr(t) {
    // "250/FL100", "250/", "/FL100" or "FL100"
    const x = t.match(/^(\d{3})?(\/)?(FL\d{2,3}|\d{3,5})?$/);
    if (!x || (!x[1] && !x[3]) || (x[1] && !x[2] && !x[3])) return null;
    const out = {};
    if (x[1]) { if (+x[1] < 100 || +x[1] > 350) return 'range'; out.spdCstr = +x[1]; }
    if (x[3]) {
      const ft = x[3].startsWith('FL') ? +x[3].slice(2) * 100 : +x[3];
      if (ft < 100 || ft > 39800) return 'range';
      out.altCstr = ft;
    }
    return out;
  }

  PAGES.fpln = (m) => {
    const isSec = !!m.args.sec;
    const plan = isSec ? fmgs.sec : fmgs.tmpy || fmgs.plan;
    const tmpy = !isSec && !!fmgs.tmpy;
    if (!plan) return PAGES.sec(m);
    const colour = isSec ? 'w' : tmpy ? 'y' : 'g';
    const rows = fmgs.predict(plan);
    const items = [...rows, { end: 'END OF F-PLN' }, { end: 'NO ALTN F-PLN' }];
    // Line 1 is the FROM waypoint: the last real waypoint before the active one.
    let first = isSec ? 0 : Math.max(0, plan.active - 1);
    while (first > 0 && !isPoint(plan.legs[first])) first--;
    const base = Math.min(first, Math.max(0, items.length - 1));
    const start = (((base + m.scroll) % items.length) + items.length) % items.length;
    const title = tmpy ? [T('TMPY', 'y'), T('     ' + (fmgs.init.fltNbr || ''))] : [T(isSec ? 'SEC F-PLN' : ''), T('     ' + (fmgs.init.fltNbr || ''))];
    const s = screen(title, { scrollable: true });
    const visible = 5;
    for (let n = 1; n <= visible; n++) {
      if (n > items.length) break;
      const item = items[(start + n - 1) % items.length];
      const side = 'L' + n, rside = 'R' + n;
      if (item.end) { s.data(n, 'l', T(`------${item.end}------`)); }
      else if (item.leg.kind === 'DISC') {
        s.data(n, 'l', T('---F-PLN DISCONTINUITY--'));
      } else {
        const l = item.leg;
        const isTo = !isSec && item.i === plan.active;
        const c = isTo && !tmpy ? 'w' : colour;
        const head = l.ovfy ? 'Δ' : '';
        const dist = item.dist === null || item.dist === undefined ? '' : `${nm(item.dist)}NM`;
        const from = !isSec && n === 1 && item.i < plan.active; // already behind the aircraft
        s.label(n, 'l', T(from ? ' FROM' : isTo ? ` BRG${deg(item.brg)}°` : item.brg === null || item.brg === undefined ? '' : ` TRK${deg(item.brg)}°`, 'w', true));
        s.label(n, 'r', T(dist, c, true));
        s.data(n, 'l', [T(l.ident + head, c), T(' '.repeat(Math.max(1, 9 - (l.ident + head).length)) + (item.i === 0 ? '----' : hhmm(item.eta)), c, false)]);
        s.data(n, 'r', T(cstrText(l), l.altCstr || l.spdCstr ? 'm' : c));
      }
      // Left key: CLR deletes, an entry inserts before, empty scratchpad opens the lateral revision.
      s.lsk[side] = (sp) => {
        const target = () => (isSec ? fmgs.sec : fmgs.tmpy || fmgs.plan);
        const i = item.end ? target().legs.length : item.i;
        if (!sp) { if (item.end || item.leg.kind === 'DISC') return undefined; m.go('latrev', { i, sec: isSec }); return undefined; }
        if (sp === 'CLR') { if (item.end || !fmgs.deleteAt(target(), i)) return 'NOT ALLOWED'; fmgs.save(); return undefined; }
        if (sp === 'Δ') { if (item.end || !isPoint(item.leg)) return 'NOT ALLOWED'; item.leg.ovfy = !item.leg.ovfy; fmgs.save(); return undefined; }
        const prev = target().legs.slice(0, i).filter(isPoint).pop();
        return withWaypoint(m, sp, prev || fmgs.reference(), (point) => {
          const t = target();
          // Never ahead of the departure airport.
          fmgs.insertAt(t, Math.max(1, item.end && t.to ? t.legs.length - 1 : i), point);
          fmgs.save();
        });
      };
      // Right key: speed / altitude constraint (vertical revision).
      s.lsk[rside] = (sp) => {
        if (item.end || !isPoint(item.leg)) return sp ? 'NOT ALLOWED' : undefined;
        if (!sp) { m.go('vertrev', { i: item.i, sec: isSec }); return undefined; }
        if (sp === 'CLR') { item.leg.altCstr = item.leg.spdCstr = null; fmgs.save(); return undefined; }
        const c = parseCstr(sp);
        if (c === null) return 'FORMAT ERROR';
        if (c === 'range') return 'ENTRY OUT OF RANGE';
        Object.assign(item.leg, c); fmgs.save();
      };
    }
    if (tmpy) {
      s.data(6, 'l', T('←ERASE', 'a')); s.data(6, 'r', T('INSERT*', 'a'));
      s.lsk.L6 = () => fmgs.eraseTmpy(); s.lsk.R6 = () => fmgs.insertTmpy();
    } else {
      const d = rows.filter((r) => r.cum !== null && r.cum !== undefined).pop();
      s.label(6, 'l', T(' DEST   TIME', 'w', true)); s.label(6, 'r', T('DIST  EFOB', 'w', true));
      s.data(6, 'l', T(`${(plan.to ? plan.to + (plan.arrRwy || '') : '------').padEnd(8)}${d ? hhmm(d.eta) : '----'}`));
      s.data(6, 'r', T(`${d ? nm(d.cum) : '----'}  --.-`));
      s.lsk.L6 = () => { if (plan.to) m.go('latrev', { i: plan.legs.length - 1, sec: isSec }); };
    }
    return s;
  };

  /* ===== Lateral and vertical revisions, departure and arrival ===== */
  PAGES.latrev = (m) => {
    const isSec = !!m.args.sec;
    const plan = isSec ? fmgs.sec : fmgs.tmpy || fmgs.plan;
    const l = plan?.legs[m.args.i];
    if (!l || !isPoint(l)) return PAGES.fpln(m);
    const isOrigin = m.args.i === 0 && l.ident === plan.from, isDest = l.ident === plan.to && m.args.i === plan.legs.length - 1;
    const s = screen([T('LAT REV'), T(' FROM ', 'w', true), T(l.ident, 'g')]);
    s.data(1, 'c', T(`${fmtLat(l.lat)}/${fmtLon(l.lon)}`, 'g', true));
    if (isOrigin) s.field('l', 1, null, T('<DEPARTURE'), link(m, 'departure', { sec: isSec }));
    if (isDest) s.field('r', 1, null, T('ARRIVAL>'), link(m, 'arrival', { sec: isSec }));
    const edit = () => (isSec ? fmgs.sec : fmgs.edit());
    const done = () => { if (isSec) fmgs.save(); m.go('fpln', { sec: isSec }); };
    if (!isDest) s.field('r', 3, 'NEXT WPT  ', T('[     ]', 'c'), (sp) => {
      if (!sp || sp === 'CLR') return 'NOT ALLOWED';
      return withWaypoint(m, sp, l, (point) => { fmgs.nextWpt(edit(), m.args.i, point); done(); });
    });
    s.field('r', 4, 'NEW DEST', T('[    ]', 'c'), (sp) => {
      if (!sp || sp === 'CLR') return 'NOT ALLOWED';
      if (!/^[A-Z0-9]{4}$/.test(sp)) return 'FORMAT ERROR';
      const a = nav.airport(sp);
      if (!a) return needData() || 'NOT IN DATABASE';
      const p = edit();
      p.legs = [...p.legs.slice(0, m.args.i + 1), DISC(), mkLeg(a)];
      p.to = a.ident; p.arrRwy = p.star = p.appr = null;
      tidy(p); done();
    });
    if (!isOrigin && !isDest) {
      s.field('l', 3, 'WPT', T('<DELETE', 'c'), () => { if (!fmgs.deleteAt(edit(), m.args.i)) return 'NOT ALLOWED'; done(); });
      s.field('l', 4, 'REPLACE WITH', T('[     ]', 'c'), (sp) => {
        if (!sp || sp === 'CLR') return 'NOT ALLOWED';
        return withWaypoint(m, sp, l, (point) => { fmgs.replaceAt(edit(), m.args.i, point); done(); });
      });
      s.field('l', 5, 'OVERFLY', T(l.ovfy ? '*REMOVE Δ' : '*SET Δ', 'c'), () => { edit().legs[m.args.i].ovfy = !l.ovfy; done(); });
    }
    s.field('l', 6, null, T('<RETURN'), link(m, 'fpln', { sec: isSec }));
    return s;
  };

  PAGES.vertrev = (m) => {
    const isSec = !!m.args.sec;
    const plan = isSec ? fmgs.sec : fmgs.tmpy || fmgs.plan;
    const l = plan?.legs[m.args.i];
    if (!l || !isPoint(l)) return PAGES.fpln(m);
    const s = screen([T('VERT REV'), T(' AT ', 'w', true), T(l.ident, 'g')]);
    const set = (key, lo, hi, isAlt) => entry(l[key], (t) => {
      const x = t.match(isAlt ? /^(FL)?(\d{2,5})$/ : /^(\d{3})$/);
      if (!x) return 'FORMAT ERROR';
      const v = isAlt ? (x[1] ? +x[2] * 100 : +x[2]) : +x[1];
      if (v < lo || v > hi) return 'ENTRY OUT OF RANGE';
      l[key] = v;
    }, () => { l[key] = null; });
    s.field('l', 2, 'SPD CSTR', T(l.spdCstr ?? '[ ]', 'm'), set('spdCstr', 100, 350, false));
    s.field('r', 2, 'ALT CSTR', T(l.altCstr ?? '[   ]', 'm'), set('altCstr', 100, 39800, true));
    s.field('l', 6, null, T('<RETURN'), link(m, 'fpln', { sec: isSec }));
    return s;
  };

  // Five list entries per page, chosen with the left keys.
  function chooser(s, m, list, text, detail, pick) {
    const per = 4, pages = Math.max(1, Math.ceil(list.length / per));
    const start = ((m.scroll % pages) + pages) % pages * per;
    s.scrollable = pages > 1;
    list.slice(start, start + per).forEach((item, k) => {
      s.data(k + 2, 'l', T('←' + text(item), 'c'));
      s.data(k + 2, 'r', T(detail(item), 'c'));
      s.lsk['L' + (k + 2)] = (sp) => { if (sp) return 'NOT ALLOWED'; pick(item); };
    });
  }

  PAGES.departure = (m) => {
    const isSec = !!m.args.sec, plan = isSec ? fmgs.sec : fmgs.tmpy || fmgs.plan;
    const apt = nav.airport(plan?.from);
    const rwy = m.args.rwy;
    const s = screen([T(rwy ? 'SIDS ' : 'DEPARTURES ', 'w'), T(' FROM ', 'w', true), T(plan?.from || '----', 'g')]);
    const apply = (r, sid) => { fmgs.setDepartureRunway(isSec ? fmgs.sec : fmgs.edit(), r, sid); if (isSec) fmgs.save(); m.go('fpln', { sec: isSec }); };
    if (!apt) s.data(3, 'c', T(needData() || 'NO ORIGIN AIRPORT', 'a'));
    else if (!rwy) {
      s.label(1, 'l', T('AVAILABLE RUNWAYS', 'w', true));
      chooser(s, m, apt.runways, (r) => r.ident, (r) => `${Math.round(r.lengthFt * 0.3048)}M ${deg(r.hdg)}°`, (r) => {
        const sids = nav.procedures(apt.ident, 'sids').filter((x) => !x.runway || x.runway === r.ident);
        if (sids.length) m.go('departure', { sec: isSec, rwy: r }); else apply(r, null);
      });
    } else {
      s.label(1, 'l', T('RWY ' + rwy.ident, 'w', true));
      const sids = [{ name: 'NO SID', legs: null }, ...nav.procedures(apt.ident, 'sids').filter((x) => !x.runway || x.runway === rwy.ident)];
      chooser(s, m, sids, (x) => x.name, () => '', (x) => apply(rwy, x.legs ? x : null));
    }
    s.field('l', 6, null, T('<RETURN'), link(m, 'fpln', { sec: isSec }));
    return s;
  };

  PAGES.arrival = (m) => {
    const isSec = !!m.args.sec, plan = isSec ? fmgs.sec : fmgs.tmpy || fmgs.plan;
    const apt = nav.airport(plan?.to);
    const { rwy, appr } = m.args;
    const s = screen([T(appr ? 'STARS ' : 'ARRIVAL ', 'w'), T(' TO ', 'w', true), T(plan?.to || '----', 'g')]);
    const apply = (r, star, a) => { fmgs.setArrival(isSec ? fmgs.sec : fmgs.edit(), r, star, a); if (isSec) fmgs.save(); m.go('fpln', { sec: isSec }); };
    const next = (r, a) => {
      if (nav.procedures(apt.ident, 'stars').length) m.go('arrival', { sec: isSec, rwy: r, appr: a }); else apply(r, null, a.legs ? a : null);
    };
    if (!apt) s.data(3, 'c', T(needData() || 'NO DEST AIRPORT', 'a'));
    else if (!appr) {
      s.label(1, 'l', T('APPR AVAILABLE', 'w', true));
      const list = [];
      for (const r of apt.runways) {
        for (const a of nav.procedures(apt.ident, 'approaches').filter((x) => x.runway === r.ident)) list.push({ r, a });
        list.push({ r, a: { name: 'VIS' + r.ident } });
      }
      chooser(s, m, list, (x) => x.a.name, (x) => `${x.r.ident} ${Math.round(x.r.lengthFt * 0.3048)}M`, (x) => next(x.r, x.a));
    } else {
      s.label(1, 'l', T('APPR ' + appr.name, 'w', true));
      const stars = [{ name: 'NO STAR', legs: null }, ...nav.procedures(apt.ident, 'stars').filter((x) => !x.runway || x.runway === rwy.ident)];
      chooser(s, m, stars, (x) => x.name, () => '', (x) => apply(rwy, x.legs ? x : null, appr.legs ? appr : null));
    }
    s.field('l', 6, null, T('<RETURN'), link(m, 'fpln', { sec: isSec }));
    return s;
  };

  PAGES.airport = (m) => {
    // AIRPORT key: jump the flight plan to the destination.
    const plan = fmgs.tmpy || fmgs.plan;
    m.page = 'fpln'; m.args = {};
    const idx = plan.legs.length - 1;
    m.scroll = idx >= 0 ? idx - Math.max(0, plan.active - 1) : 0;
    return PAGES.fpln(m);
  };

  /* ===== DIR TO ===== */
  PAGES.dir = (m) => {
    const tmpy = fmgs.tmpy && fmgs.tmpy.legs.some((l) => l.kind === 'TP');
    const s = screen(tmpy ? [T('TMPY DIR TO', 'y')] : 'DIR TO', { scrollable: true });
    const t = fmgs.reference();
    const choose = (point) => fmgs.directTo(point) || undefined;
    s.field('l', 1, 'WAYPOINT', tmpy ? T(fmgs.dirTarget.ident, 'y') : T('[     ]', 'c'), (sp) => {
      if (!sp || sp === 'CLR') return 'NOT ALLOWED';
      return withWaypoint(m, sp, t, choose);
    });
    if (tmpy) {
      s.label(1, 'r', T('BRG /DIST', 'w', true));
      s.data(1, 'r', T(`${deg(fmgs.dirTarget.brg)}°/${nm(fmgs.dirTarget.dist)}`, 'y'));
    }
    const ahead = fmgs.plan.legs.slice(fmgs.plan.active).filter((l) => isPoint(l) && l.kind !== 'TP' && l.kind !== 'APT');
    const list = ahead.length ? ahead : fmgs.plan.legs.slice(fmgs.plan.active).filter((l) => isPoint(l) && l.kind !== 'TP');
    s.label(2, 'l', T('F-PLN WPTS', 'w', true));
    const start = list.length ? ((m.scroll % list.length) + list.length) % list.length : 0;
    list.slice(start, start + 4).forEach((l, k) => {
      s.data(k + 2, 'l', T('←' + l.ident, 'c'));
      s.data(k + 2, 'r', T(t ? `${deg(bearing(t, l))}°/${nm(distNm(t, l))}NM` : '---°/----', 'g'));
      s.lsk['L' + (k + 2)] = (sp) => { if (sp) return 'NOT ALLOWED'; return choose(l); };
    });
    if (tmpy) {
      s.data(6, 'l', T('←ERASE', 'a')); s.data(6, 'r', T('DIR TO INSERT*', 'a'));
      s.lsk.L6 = () => fmgs.eraseTmpy();
      s.lsk.R6 = () => { fmgs.insertTmpy(); m.go('fpln'); };
    }
    return s;
  };

  /* ===== PROG ===== */
  PAGES.prog = (m) => {
    const t = fmgs.reference(), i = fmgs.init, plan = fmgs.plan;
    const s = screen([T(fmgs.phase + ' ', 'g'), T(i.fltNbr || '', 'w')]);
    s.label(1, 'l', T('CRZ', 'w', true)); s.label(1, 'c', T('OPT', 'w', true)); s.label(1, 'r', T('REC MAX', 'w', true));
    s.data(1, 'l', T(i.crz === null ? '-----' : 'FL' + String(i.crz).padStart(3, '0'), 'c')); s.data(1, 'c', T('-----')); s.data(1, 'r', T('-----'));
    s.lsk.L1 = numberField(i, 'crz', 10, 398, /^\d{2,3}$/);
    const to = fmgs.activeLeg(), ref = isPoint(to) && plan.from ? to : null;
    const nextLeg = plan.legs.slice(plan.active + 1).find(isPoint);
    s.label(2, 'l', T('TO', 'w', true)); s.label(2, 'c', T('BRG /DIST', 'w', true)); s.label(2, 'r', T('UTC', 'w', true));
    s.data(2, 'l', T(ref ? ref.ident : '-------', 'g'));
    s.data(2, 'c', T(ref && t ? `${deg(bearing(t, ref))}°/${distNm(t, ref).toFixed(1)}` : '---°/----', 'g'));
    s.data(2, 'r', T(ref && t?.gs > 60 ? hhmm(new Date(Date.now() + distNm(t, ref) / t.gs * 3600000)) : '----', 'g'));
    s.label(3, 'l', T('NEXT', 'w', true)); s.label(3, 'c', T('LEG DIST', 'w', true)); s.label(3, 'r', T('FROM', 'w', true));
    s.data(3, 'l', T(nextLeg ? nextLeg.ident : '-------', 'g'));
    s.data(3, 'c', T(nextLeg && ref ? nm(distNm(ref, nextLeg)) : '----', 'g'));
    s.data(3, 'r', T(fmgs.fromRecord?.ident || '-------', 'g'));
    const d = fmgs.toDestination();
    s.label(4, 'l', T('DEST', 'w', true)); s.label(4, 'c', T('DIST', 'w', true)); s.label(4, 'r', T('ETA', 'w', true));
    s.data(4, 'l', T(plan.to || '----', 'g')); s.data(4, 'c', T(d ? nm(d.cum) : '----', 'g')); s.data(4, 'r', T(d ? hhmm(d.eta) : '----', 'g'));
    s.label(5, 'l', T('GS', 'w', true)); s.label(5, 'c', T('TRK/HDG', 'w', true)); s.label(5, 'r', T('ALT/VS', 'w', true));
    s.data(5, 'l', T(t?.gs === null || !t ? '---' : Math.round(t.gs) + 'KT', 'g'));
    s.data(5, 'c', T(t ? `${deg(t.trk)}°/${deg(t.hdg)}°` : '---°/---°', 'g'));
    s.data(5, 'r', T(t ? `${Math.round(t.altFt / 10) * 10}/${t.vs === null ? '----' : (t.vs >= 0 ? '+' : '') + Math.round(t.vs / 100) * 100}` : '-----', 'g'));
    s.label(6, 'l', T('PRESENT POSITION', 'w', true));
    s.data(6, 'l', T(t ? `${fmtLat(t.lat)}/${fmtLon(t.lon)}` : 'NOT AVAILABLE', t ? 'g' : 'a'));
    return s;
  };

  /* ===== PERF ===== */
  const PERF_PAGES = ['TAKE OFF', 'CLB', 'CRZ', 'DES', 'APPR', 'GO AROUND'];
  PAGES.perf = (m) => {
    let idx = m.args.phase;
    if (idx === undefined) idx = { CLIMB: 1, CRUISE: 2, DESCENT: 3, APPR: 4 }[fmgs.phase] || 0;
    const p = fmgs.perf, i = fmgs.init, t = fmgs.reference();
    const s = screen([T(PERF_PAGES[idx], 'g')]);
    const go = (n) => (sp) => { if (sp) return 'NOT ALLOWED'; m.go('perf', { phase: n }); };
    if (idx > 0) s.field('l', 6, 'PREV', T('<PHASE'), go(idx - 1));
    if (idx < 5) s.field('r', 6, 'NEXT', T('PHASE>'), go(idx + 1));
    const alt = (side, n, label, key, dflt) => s.field(side, n, label, p[key] !== null ? T(p[key], 'c') : dflt ? T(dflt, 'c', true) : T('[    ]', 'c'), numberField(p, key, 0, 39000, /^\d{3,5}$/));
    const elev = fmgs.fieldElev();
    const pair = (a, b) => `${p[a] ?? elev + 1500}/${p[b] ?? elev + 1500}`;
    const thrAcc = (side, n, a, b) => s.field(side, n, 'THR RED/ACC', T(pair(a, b), 'c', p[a] === null), entry(p[a] === null ? null : `${p[a]}/${p[b]}`, (x) => {
      const k = x.match(/^(\d{3,5})?(\/(\d{3,5}))?$/);
      if (!k || (!k[1] && !k[3])) return 'FORMAT ERROR';
      if ([k[1], k[3]].some((v) => v && +v > 39000)) return 'ENTRY OUT OF RANGE';
      if (k[1]) p[a] = +k[1];
      if (k[3]) p[b] = +k[3];
    }, () => { p[a] = p[b] = null; }));
    const speeds = (rows) => rows.forEach(([n, label, value]) => s.field('l', n, label, T(value, 'g')));
    if (idx === 0) {
      const v = (n, label, key) => s.field('l', n, label, p[key] === null ? boxes('□□□') : T(p[key], 'c'), entry(p[key], (x) => {
        const r = numberIn(x, 90, 200, /^\d{3}$/);
        if (r.err) return r.err;
        const next = { ...p, [key]: r.v };
        if (next.v1 && next.vr && next.v1 > next.vr) return 'V1/VR/V2 DISAGREE';
        if (next.vr && next.v2 && next.vr > next.v2) return 'V1/VR/V2 DISAGREE';
        p[key] = r.v;
      }, () => { p[key] = null; }));
      v(1, ' V1', 'v1'); v(2, ' VR', 'vr'); v(3, ' V2', 'v2');
      s.field('r', 1, 'RWY', T(fmgs.plan.depRwy || '---', 'g'));
      s.field('r', 3, 'FLAPS/THS', T(`${p.flaps ?? '[]'}/${p.ths || '[   ]'}`, 'c'), entry(p.flaps === null ? null : `${p.flaps}/${p.ths}`, (x) => {
        const k = x.match(/^([0-3])?(\/(UP|DN)(\d(\.\d)?))?$/) || x.match(/^([0-3])?(\/(\d(\.\d)?)(UP|DN))?$/);
        if (!k || (!k[1] && !k[2])) return 'FORMAT ERROR';
        if (k[1]) p.flaps = +k[1];
        if (k[2]) p.ths = k[2].slice(1);
      }, () => { p.flaps = null; p.ths = ''; }));
      s.field('r', 4, 'FLEX TO TEMP', T(p.flex === null ? '[  ]°' : p.flex + '°', 'c'), numberField(p, 'flex', 20, 80, /^\d{2}$/));
      thrAcc('l', 5, 'thrRed', 'acc');
      alt('r', 5, 'ENG OUT ACC', 'eoAcc', elev + 1500);
      alt('l', 4, 'TRANS ALT', 'transAlt');
    } else if (idx >= 1 && idx <= 3) {
      s.field('l', 1, 'ACT MODE', T('MANAGED', 'g'));
      s.field('l', 2, 'CI', T(i.costIndex ?? '---', 'c'), numberField(i, 'costIndex', 0, 999, /^\d{1,3}$/));
      speeds(idx === 1 ? [[3, 'MANAGED (DEFAULT)', '250/FL100'], [4, 'ABOVE FL100', '300/.78']]
        : idx === 2 ? [[3, 'MANAGED (DEFAULT)', '.78']]
          : [[3, 'MANAGED (DEFAULT)', '.78/300'], [4, 'BELOW FL100', '250']]);
      if (idx === 1) { alt('r', 4, 'TRANS ALT', 'transAlt'); }
      if (idx === 3) {
        // Geometric rule of thumb: 3 NM per 1000 ft above the destination. Not a performance prediction.
        const dest = nav.airport(fmgs.plan.to), d = fmgs.toDestination();
        const top = t && fmgs.phase !== 'PREFLIGHT' ? Math.max(t.altFt, (i.crz || 0) * 100) : (i.crz || 0) * 100;
        const need = dest && top ? (top - dest.elev) / 1000 * 3 : null;
        s.field('r', 2, 'EST 3° T/D', T(need === null ? '----' : nm(need) + 'NM', 'g'));
        s.field('r', 3, 'DIST TO T/D', T(need === null || !d ? '----' : d.cum > need ? nm(d.cum - need) + 'NM' : 'PASSED', 'g'));
        s.field('r', 4, 'REQ V/S', T(t && dest && d && d.cum > 1 && t.gs > 60 ? String(-Math.round((t.altFt - dest.elev - 50) / (d.cum / t.gs * 60) / 100) * 100) : '----', 'g'));
        alt('r', 5, 'TRANS LVL', 'transLvl');
      }
    } else if (idx === 4) {
      const dest = nav.airport(fmgs.plan.to);
      s.field('l', 1, 'QNH', p.qnh === null ? boxes('□□□□') : T(p.qnh, 'c'), numberField(p, 'qnh', 22, 1100, /^\d{2,4}(\.\d{1,2})?$/));
      s.field('l', 2, 'TEMP', p.temp === null ? boxes('□□□°') : T(p.temp + '°', 'c'), numberField(p, 'temp', -70, 60, /^-?\d{1,2}$/));
      s.field('l', 3, 'MAG WIND', T(p.magWind || '---°/---', 'c'), entry(p.magWind, (x) => { if (!/^\d{1,3}\/\d{1,3}$/.test(x)) return 'FORMAT ERROR'; p.magWind = x; }, () => { p.magWind = null; }));
      alt('l', 4, 'TRANS FL', 'transLvl');
      s.field('l', 5, 'VAPP', T(p.vapp ?? '[  ]', 'c'), numberField(p, 'vapp', 100, 200, /^\d{3}$/));
      s.field('r', 1, 'FINAL', T(fmgs.plan.appr || (fmgs.plan.arrRwy ? 'VIS' + fmgs.plan.arrRwy : '---'), 'g'));
      alt('r', 2, 'BARO', 'mda'); alt('r', 3, 'RADIO', 'dh');
      s.field('r', 4, 'LDG CONF', T(p.conf === '3' ? 'CONF3*' : 'FULL*', 'c'), () => { p.conf = p.conf === '3' ? 'FULL' : '3'; fmgs.save(); });
      s.field('r', 5, 'ELEV', T(dest ? Math.round(dest.elev) + 'FT' : '----', 'g'));
    } else {
      thrAcc('l', 1, 'gaThrRed', 'gaAcc');
      alt('r', 1, 'ENG OUT ACC', 'gaEoAcc', (nav.airport(fmgs.plan.to)?.elev || 0) + 1500);
    }
    return s;
  };

  /* ===== DATA ===== */
  PAGES.data = (m) => {
    const s = screen('DATA INDEX', { pages: 2 });
    const items = m.sub === 0
      ? [['<POSITION MONITOR', 'posmon'], ['<IRS MONITOR', 'irs'], ['<GPS MONITOR', 'gpsmon'], ['<A/C STATUS', 'acstatus'], ['<CLOSEST AIRPORTS', 'closest']]
      : [['<WAYPOINTS', 'wptdata'], ['<NAVAIDS', 'navdata'], ['<AIRPORTS', 'aptdata'], ['<PILOTS ROUTES', 'routes'], ['<NAVDATA FILE', 'navfile']];
    items.forEach(([text, page], k) => s.field('l', k + 1, null, T(text), link(m, page)));
    return s;
  };
  const back = (s, m) => s.field('l', 6, null, T('<RETURN'), link(m, 'data'));

  PAGES.posmon = (m) => {
    const t = fmgs.reference(), s = screen('POSITION MONITOR');
    s.label(1, 'l', T('GEOFS POSITION', 'w', true));
    s.data(1, 'l', T(t ? `${fmtLat(t.lat)}/${fmtLon(t.lon)}` : 'NOT AVAILABLE', 'g'));
    s.field('l', 2, 'ALTITUDE', T(t ? Math.round(t.altFt) + 'FT' : '-----', 'g'));
    s.field('l', 3, 'IAS/TAS', T(`${t?.ias === null || !t ? '---' : Math.round(t.ias)}/${t?.tas === null || !t ? '---' : Math.round(t.tas)}KT`, 'g'));
    s.field('l', 4, 'GS/TRK', T(t && t.gs !== null ? `${Math.round(t.gs)}KT/${deg(t.trk)}°` : '---/---', 'g'));
    back(s, m); return s;
  };
  PAGES.gpsmon = (m) => {
    const s = PAGES.posmon(m);
    s.title = 'GPS MONITOR';
    s.data(5, 'l', T('SIM DATA, NO GPS MODEL', 'a', true));
    return s;
  };
  PAGES.acstatus = (m) => {
    const s = screen('A/C STATUS');
    s.data(1, 'l', T(aircraftName(aircraft()).toUpperCase().slice(0, 24) || 'UNKNOWN', 'g'));
    s.label(2, 'l', T('OURAIRPORTS DATABASE', 'w', true));
    s.data(2, 'l', T(nav.state === 'ready' ? `${nav.airports.size} APTS` : nav.state === 'failed' ? 'DOWNLOAD FAILED' : 'LOADING', nav.state === 'ready' ? 'g' : 'a'));
    const fixes = nav.geofsFixes();
    s.field('l', 3, 'GEOFS FIXES', T(fixes ? String(fixes.size) : 'NOT LOADED', fixes ? 'g' : 'a'));
    s.field('l', 4, 'IMPORTED WPTS', T(String(nav.user?.waypoints?.length || 0), 'g'));
    if (nav.state === 'failed') s.field('r', 5, null, T('RETRY>', 'a'), () => { nav.load(); });
    back(s, m); return s;
  };
  PAGES.closest = (m) => {
    const t = fmgs.reference(), s = screen('CLOSEST AIRPORTS');
    s.label(1, 'l', T('IDENT', 'w', true)); s.label(1, 'r', T('BRG   DIST', 'w', true));
    const list = t && nav.state === 'ready' ? nav.closestAirports(t, 4) : [];
    if (!list.length) s.data(3, 'c', T(needData() || (t ? 'NONE FOUND' : 'NO POSITION'), 'a'));
    list.forEach(([d, a], k) => { s.data(k + 1, 'l', T(a.ident, 'g')); s.data(k + 1, 'r', T(`${deg(bearing(t, a))}°  ${pad(nm(d), 4)}`, 'g')); });
    back(s, m); return s;
  };
  function lookupPage(title, label, list, show) {
    return (m) => {
      const s = screen(title), ident = m.args.ident;
      s.field('l', 1, label, T(ident || '[    ]', 'c'), (sp) => {
        if (!sp || sp === 'CLR') return 'NOT ALLOWED';
        if (!/^[A-Z0-9]{1,7}$/.test(sp)) return 'FORMAT ERROR';
        if (!list(sp).length) return needData() || 'NOT IN DATABASE';
        m.args = { ident: sp }; m.scroll = 0;
      });
      const found = ident ? list(ident) : [];
      if (found.length) {
        const k = ((m.scroll % found.length) + found.length) % found.length;
        s.scrollable = found.length > 1;
        if (s.scrollable) s.data(1, 'r', T(`${k + 1} OF ${found.length}`, 'w', true));
        show(s, found[k], m);
      }
      back(s, m); return s;
    };
  }
  PAGES.wptdata = lookupPage('WAYPOINT', 'IDENT', (id) => nav.find(id, fmgs.reference()), (s, p) => {
    s.field('l', 2, 'LAT/LONG', T(`${fmtLat(p.lat)}/${fmtLon(p.lon)}`, 'g'));
    s.field('l', 3, 'TYPE', T(p.kind === 'NAVAID' ? p.type : p.kind === 'APT' ? 'AIRPORT' : (p.source || '') + ' FIX', 'g'));
  });
  PAGES.navdata = lookupPage('NAVAID', 'IDENT', (id) => (nav.navaids.get(id) || []), (s, p) => {
    s.field('l', 2, 'LAT/LONG', T(`${fmtLat(p.lat)}/${fmtLon(p.lon)}`, 'g'));
    s.field('l', 3, 'CLASS', T(p.type, 'g'));
    s.field('r', 3, 'FREQ', T(freqText(p), 'g'));
    s.field('l', 4, 'ELV', T(Number.isFinite(p.elev) ? p.elev + 'FT' : '----', 'g'));
    s.data(5, 'l', T(String(p.name).toUpperCase().slice(0, 24), 'w', true));
  });
  PAGES.aptdata = lookupPage('AIRPORT', 'ICAO', (id) => (nav.airport(id) ? [nav.airport(id)] : []), (s, a) => {
    s.data(2, 'l', T(String(a.name).toUpperCase().slice(0, 24), 'w', true));
    s.field('l', 3, 'LAT/LONG', T(`${fmtLat(a.lat)}/${fmtLon(a.lon)}`, 'g'));
    s.field('l', 4, 'ELV', T(Math.round(a.elev) + 'FT', 'g'));
    s.field('l', 5, 'RUNWAYS', T(a.runways.map((r) => r.ident).join(' ').slice(0, 24) || 'NONE', 'g'));
  });
  PAGES.routes = (m) => {
    const all = store.get('routes', {}), names = Object.keys(all), s = screen('PILOTS ROUTES', { scrollable: names.length > 3 });
    s.field('l', 1, 'STORE ACT F-PLN AS', T('[        ]', 'c'), (sp) => {
      if (!sp || sp === 'CLR') return 'NOT ALLOWED';
      if (!/^[A-Z0-9]{1,10}$/.test(sp)) return 'FORMAT ERROR';
      if (!fmgs.plan.from) return 'NOT ALLOWED';
      all[sp] = fmgs.plan; store.set('routes', all);
    });
    const start = names.length ? ((m.scroll % names.length) + names.length) % names.length : 0;
    names.slice(start, start + 3).forEach((n, k) => {
      s.field('l', k + 2, `${all[n].from}/${all[n].to}`, T(n, 'g'), (sp) => { if (sp !== 'CLR') return 'NOT ALLOWED'; delete all[n]; store.set('routes', all); });
    });
    back(s, m); return s;
  };
  PAGES.navfile = (m) => {
    const s = screen('NAVDATA FILE');
    s.field('l', 1, 'WAYPOINTS/PROCEDURES', T('<LOAD JSON', 'c'), () => {
      const input = document.createElement('input');
      input.type = 'file'; input.accept = '.json';
      input.onchange = () => input.files[0]?.text().then((txt) => { nav.importUser(JSON.parse(txt)); m.message('NAVDATA LOADED'); }).catch((e) => { warn(e); m.message('FORMAT ERROR', true); });
      input.click();
    });
    s.field('l', 2, 'LOADED WPTS', T(String(nav.user?.waypoints?.length || 0), 'g'));
    s.field('l', 3, 'AIRPORTS WITH PROC', T(String(Object.keys(nav.user?.procedures || {}).length), 'g'));
    s.field('l', 4, null, T('*ERASE IMPORTED', 'a'), () => { nav.user = null; store.del('userNav'); changed(); });
    back(s, m); return s;
  };

  /* ===== RAD NAV ===== */
  const freqText = (n) => (!n || !n.khz ? '---.--' : n.khz >= 100000 ? (n.khz / 1000).toFixed(2) : String(n.khz));
  const radios = store.get('radios', {});
  PAGES.radnav = () => {
    const s = screen('RADIO NAV');
    const t = fmgs.reference();
    const set = (slot, label, side, n, filter) => {
      const cur = radios[slot];
      s.field(side, n, label, cur ? T(`${cur.ident}/${freqText(cur)}`, 'c') : T('[  ]/[   ]', 'c'), (sp) => {
        if (sp === 'CLR') { delete radios[slot]; store.set('radios', radios); return undefined; }
        if (!sp) return cur ? { copy: cur.ident } : undefined;
        if (needData()) return needData();
        const isFreq = /^\d{3}(\.\d{1,2})?$/.test(sp);
        if (!isFreq && !/^[A-Z0-9]{1,4}$/.test(sp)) return 'FORMAT ERROR';
        let list;
        if (isFreq) {
          const khz = slot === 'adf' ? Math.round(+sp) : Math.round(+sp * 1000);
          list = [...nav.navaids.values()].flat().filter((x) => x.khz === khz && filter(x) && (!t || distNm(t, x) < 250));
          if (t) list.sort((a, b) => distNm(t, a) - distNm(t, b));
        } else list = (nav.navaids.get(sp) || []).filter(filter).sort((a, b) => (t ? distNm(t, a) - distNm(t, b) : 0));
        if (!list.length) return 'NOT IN DATABASE';
        radios[slot] = list[0]; store.set('radios', radios);
      });
    };
    set('vor1', 'VOR1/FREQ', 'l', 1, (x) => /VOR|DME|TACAN|VORTAC/.test(x.type));
    set('vor2', 'FREQ/VOR2', 'r', 1, (x) => /VOR|DME|TACAN|VORTAC/.test(x.type));
    set('adf', 'ADF1/BFO', 'l', 5, (x) => /NDB/.test(x.type));
    [['vor1', 'l'], ['vor2', 'r']].forEach(([slot, side]) => {
      const x = radios[slot];
      s.label(2, side, T('BRG/DIST', 'w', true));
      s.data(2, side, T(x && t ? `${deg(bearing(t, x))}°/${nm(distNm(t, x))}` : '---°/---', 'g'));
    });
    s.data(3, 'c', T('ILS: NO OPEN DATA', 'a', true));
    s.data(4, 'c', T('GEOFS RADIOS UNCHANGED', 'a', true));
    return s;
  };

  /* ===== FUEL PRED ===== */
  PAGES.fuel = () => {
    const s = screen('FUEL PRED'), f = telemetry.fuel(), i = fmgs.init, d = fmgs.toDestination(), t = fmgs.reference();
    s.label(1, 'l', T('AT', 'w', true)); s.label(1, 'r', T('UTC  EFOB', 'w', true));
    let efob = '--.-';
    if (f && f.flowKgH && d && t?.gs > 60) efob = ((f.fobKg - f.flowKgH * d.cum / t.gs) / 1000).toFixed(1);
    s.data(1, 'l', T(fmgs.plan.to || '----', 'g')); s.data(1, 'r', T(`${d ? hhmm(d.eta) : '----'}  ${efob}`, 'g'));
    s.field('l', 3, 'ZFW (ENTERED)', T(i.zfw === null ? '---.-' : i.zfw.toFixed(1), 'c'));
    s.field('r', 3, 'BLOCK (ENTERED)', T(i.block === null ? '--.-' : i.block.toFixed(1), 'c'));
    s.field('l', 4, 'FOB (SENSOR)', T(f ? (f.fobKg / 1000).toFixed(1) : '--.-', f ? 'g' : 'w'));
    s.field('r', 4, 'FUEL FLOW', T(f?.flowKgH ? Math.round(f.flowKgH) + 'KG/H' : '----', f?.flowKgH ? 'g' : 'w'));
    if (!f) s.data(6, 'c', T('GEOFS FUEL NOT AVAILABLE', 'a', true));
    return s;
  };

  /* ===== SEC F-PLN ===== */
  PAGES.sec = (m) => {
    const s = screen('SEC INDEX');
    s.field('l', 1, null, T('<COPY ACTIVE', 'c'), () => { fmgs.sec = clone(fmgs.plan); fmgs.save(); });
    s.field('r', 1, 'SEC FROM/TO', fmgs.sec?.from ? T(`${fmgs.sec.from}/${fmgs.sec.to}`, 'c') : T('[    /    ]', 'c'), (sp) => {
      const x = sp.match(/^([A-Z0-9]{4})\/([A-Z0-9]{4})$/);
      if (!x) return 'FORMAT ERROR';
      const a = nav.airport(x[1]), b = nav.airport(x[2]);
      if (!a || !b) return needData() || 'NOT IN DATABASE';
      fmgs.newCityPair(a, b, 'sec');
    });
    if (fmgs.sec) {
      s.field('l', 2, null, T('<SEC F-PLN'), link(m, 'fpln', { sec: true }));
      s.field('l', 3, null, T('<DELETE SEC', 'c'), () => { fmgs.sec = null; fmgs.save(); });
      s.field('r', 3, null, T('ACTIVATE SEC*', 'a'), () => {
        fmgs.plan = tidy(clone(fmgs.sec)); fmgs.tmpy = null; fmgs.save();
        m.go('fpln');
      });
    }
    return s;
  };

  PAGES.atc = () => unavailable('ATC COMM', 'NO DATALINK IN GEOFS');

  /* ===== Screen rendering: 24 columns x 14 lines, like the real unit ===== */
  const COLORS = { w: '#f2f2f2', g: '#21ff4a', c: '#22e0ff', a: '#ffa41c', y: '#ffee22', m: '#ff66ff' };
  // Text segment helper. Colour letter from COLORS; small = label-size font.
  const T = (text, color, small) => ({ t: String(text), c: color || 'w', s: !!small });
  const FONT = '"B612 Mono","DejaVu Sans Mono",Consolas,Menlo,monospace';

  function drawScreen(canvas, scr, unit) {
    const g = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height;
    const mx = W * 0.02, cw = (W - 2 * mx) / 24, lh = H / 14.5;
    g.fillStyle = '#03060a';
    g.fillRect(0, 0, W, H);
    g.textBaseline = 'middle';
    g.textAlign = 'center';
    const big = Math.floor(Math.min(lh * 0.94, cw * 1.68)), small = Math.floor(big * 0.78);
    const len = (segs) => (segs || []).reduce((n, s) => n + [...s.t].length, 0);
    const put = (segs, col, line) => {
      const y = (line + 0.8) * lh; // keeps the title clear of the top bezel
      for (const s of segs || []) {
        g.fillStyle = COLORS[s.c] || s.c;
        g.font = `bold ${s.s ? small : big}px ${FONT}`;
        for (const ch of s.t) {
          const x = mx + (col + 0.5) * cw;
          if (ch === '□') { // entry box, drawn so it never depends on the font
            g.strokeStyle = g.fillStyle; g.lineWidth = Math.max(2, big * 0.07);
            g.strokeRect(x - cw * 0.3, y - big * 0.34, cw * 0.6, big * 0.68);
          } else if (ch !== ' ') g.fillText(ch, x, y, cw * 1.04);
          col++;
        }
      }
    };
    const title = Array.isArray(scr.title) ? scr.title : [T(scr.title || '')];
    const page = scr.pages > 1 ? `${unit.sub + 1}/${scr.pages} ←→` : '';
    let at = Math.floor((24 - len(title)) / 2);
    if (page) { at = Math.min(at, 23 - page.length - len(title)); put([T(page, 'w', true)], 24 - page.length, 0); }
    put(title, Math.max(0, at), 0);
    for (let i = 0; i < 12; i++) {
      const row = scr.rows && scr.rows[i];
      if (!row) continue;
      if (row.l) put(row.l, 0, i + 1);
      if (row.c) put(row.c, Math.floor((24 - len(row.c)) / 2), i + 1);
      if (row.r) put(row.r, 24 - len(row.r), i + 1);
    }
    if (unit.msg) put([T(unit.msg.text, unit.msg.amber ? 'a' : 'w')], 0, 13);
    else put([T(unit.scratch, 'w')], 0, 13);
    if (scr.scrollable) put([T('↑↓')], 22, 13);
  }

  /* ===== Aircraft detection and the cockpit anchor frame ===== */
  const G = () => window.geofs;
  const aircraft = () => G()?.aircraft?.instance;
  const viewer = () => G()?.api?.viewer;
  const aircraftName = (ac) => String(ac?.aircraftRecord?.name || ac?.definition?.name || ac?.name || '');

  function isTargetAircraft(ac) {
    if (!ac) return false;
    if (/a[\s\-_]?320[\s\-_]?neo/i.test(aircraftName(ac))) return true;
    return false;
  }

  function cockpitCamera() {
    const cam = G()?.camera;
    if (!cam) return false;
    const name = String(cam.currentModeName || cam.modes?.[cam.currentMode]?.name || '').toLowerCase();
    return name.includes('cockpit');
  }

  // Every Cesium model of this aircraft that can carry our displays, best first.
  function anchorCandidates(ac) {
    const out = [];
    const add = (key, m) => {
      const mm = m?.modelMatrix;
      // Must be a real world placement (about one earth radius from the centre), not identity.
      if (mm && Math.hypot(mm[12], mm[13], mm[14]) > 6e6 && !out.some((c) => c.model === m)) out.push({ key, model: m });
    };
    const fromPart = (name) => {
      const p = ac?.parts?.[name];
      add('part:' + name, p?.object3d?.model?._model);
      add('part:' + name, p?.['3dmodel']?._model);
    };
    fromPart('cockpit');
    Object.keys(ac?.parts || {}).filter((n) => /cockpit/i.test(n)).forEach(fromPart);
    fromPart('root');
    add('aircraft:object3d', ac?.object3d?.model?._model);
    add('aircraft:models0', ac?.models?.[0]?._model || ac?.models?.[0]);
    return out;
  }

  // Frame the cockpit positions are stored in: the model matrix including the model's own scale.
  function anchorFrame(model, result) {
    const C = window.Cesium;
    result = C.Matrix4.clone(model.modelMatrix, result);
    if (model.scale && model.scale !== 1) C.Matrix4.multiplyByUniformScale(result, model.scale, result);
    return result;
  }

  /* ===== Vector helpers in anchor coordinates (plain arrays) ===== */
  const V = {
    add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
    sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
    mul: (a, k) => [a[0] * k, a[1] * k, a[2] * k],
    dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
    cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
    len: (a) => Math.hypot(a[0], a[1], a[2]),
    norm: (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }
  };

  // Möller–Trumbore, parallelogram form: corner p, edges e1 and e2. Returns ray distance or null.
  function rayQuad(orig, dir, p, e1, e2) {
    const h = V.cross(dir, e2), a = V.dot(e1, h);
    if (Math.abs(a) < 1e-12) return null;
    const f = 1 / a, s = V.sub(orig, p), u = f * V.dot(s, h);
    if (u < 0 || u > 1) return null;
    const q = V.cross(s, e1), v = f * V.dot(dir, q);
    if (v < 0 || v > 1) return null;
    const t = f * V.dot(e2, q);
    return t > 0 ? t : null;
  }

  /* ===== Cesium quads that ride the anchor model ===== */
  function quadPrimitive(corners, material, id) {
    const C = window.Cesium;
    const [tl, tr, br, bl] = corners;
    const positions = new Float64Array([...tl, ...tr, ...br, ...bl]);
    return new C.Primitive({
      geometryInstances: new C.GeometryInstance({
        id,
        geometry: new C.Geometry({
          attributes: {
            position: new C.GeometryAttribute({ componentDatatype: C.ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: positions }),
            st: new C.GeometryAttribute({ componentDatatype: C.ComponentDatatype.FLOAT, componentsPerAttribute: 2, values: new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]) })
          },
          indices: new Uint16Array([0, 3, 2, 0, 2, 1]),
          primitiveType: C.PrimitiveType.TRIANGLES,
          boundingSphere: C.BoundingSphere.fromVertices(positions)
        })
      }),
      appearance: new C.MaterialAppearance({
        material, flat: true, faceForward: true, materialSupport: C.MaterialAppearance.MaterialSupport.TEXTURED,
        translucent: material.translucent === true,
        renderState: { depthTest: { enabled: true }, depthMask: material.translucent !== true, cull: { enabled: false }, blending: C.BlendingState.ALPHA_BLEND }
      }),
      asynchronous: false,
      allowPicking: false
    });
  }

  // A scene "primitive" of our own: it copies the cockpit matrix at draw time, so there is no
  // frame of lag and nothing in GeoFS has to be patched.
  class AnchoredGroup {
    constructor(model) {
      this.model = model;
      this.items = [];
      this.show = true;
      this.matrix = new window.Cesium.Matrix4();
      this._dead = false;
    }
    update(frameState) {
      if (!this.show || this._dead) return;
      anchorFrame(this.model, this.matrix);
      for (const p of this.items) {
        window.Cesium.Matrix4.clone(this.matrix, p.modelMatrix);
        p.update(frameState);
      }
    }
    add(p) { this.items.push(p); return p; }
    remove(p) { const i = this.items.indexOf(p); if (i >= 0) { this.items.splice(i, 1); p.destroy(); } }
    isDestroyed() { return this._dead; }
    destroy() { if (this._dead) return; this.items.forEach((p) => p.destroy()); this.items = []; this._dead = true; }
  }

  /* ===== One cockpit display (double-buffered canvas so Cesium re-uploads on change) ===== */
  const DISPLAY_W = 800;
  class Display {
    constructor(group, unit, geom) {
      const C = window.Cesium;
      this.unit = unit;
      const [tl, tr, bl] = geom.screen;
      const aspect = V.len(V.sub(tr, tl)) / (V.len(V.sub(bl, tl)) || 1);
      this.buffers = [document.createElement('canvas'), document.createElement('canvas')];
      for (const c of this.buffers) { c.width = DISPLAY_W; c.height = Math.round(DISPLAY_W / Math.min(2, Math.max(0.6, aspect))); }
      this.front = 0;
      this.sig = '';
      this.material = C.Material.fromType('Image', { image: this.buffers[0] });
      const lift = V.mul(geom.normal, 0.0012 / geom.scale); // 1.2 mm above the glass: no z-fighting
      const q = [tl, tr, V.add(tr, V.sub(bl, tl)), bl].map((p) => V.add(p, lift));
      this.primitive = group.add(quadPrimitive(q, this.material, 'a320mcdu-screen-' + unit.side));
    }
    render() {
      const scr = this.unit.build();
      const sig = JSON.stringify([scr.title, scr.rows, scr.pages, scr.scrollable, this.unit.sub, this.unit.scratch, this.unit.msg]);
      const b = this.unit.brightness;
      this.material.uniforms.color = new window.Cesium.Color(b, b, b, 1);
      if (sig === this.sig) return;
      this.sig = sig;
      this.front ^= 1;
      drawScreen(this.buffers[this.front], scr, this.unit);
      this.material.uniforms.image = this.buffers[this.front];
    }
  }

  /* ===== Click sound ===== */
  let audioCtx = null;
  function clickSound() {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const n = Math.floor(audioCtx.sampleRate * 0.018);
      const buf = audioCtx.createBuffer(1, n, audioCtx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 4);
      const src = audioCtx.createBufferSource(), filter = audioCtx.createBiquadFilter(), gain = audioCtx.createGain();
      filter.type = 'bandpass'; filter.frequency.value = 2400; gain.gain.value = 0.35;
      src.buffer = buf; src.connect(filter); filter.connect(gain); gain.connect(audioCtx.destination); src.start();
    } catch (e) { /* audio is optional */ }
  }

  /* ===== Mouse ray and key hit test ===== */
  function canvasPos(e) {
    const r = viewer().canvas.getBoundingClientRect();
    return new window.Cesium.Cartesian2(e.clientX - r.left, e.clientY - r.top);
  }

  function localRay(e, model) {
    const C = window.Cesium;
    const ray = viewer().camera.getPickRay(canvasPos(e));
    if (!ray) return null;
    const inv = C.Matrix4.inverse(anchorFrame(model), new C.Matrix4());
    const o = C.Matrix4.multiplyByPoint(inv, ray.origin, new C.Cartesian3());
    const d = C.Matrix4.multiplyByPointAsVector(inv, ray.direction, new C.Cartesian3());
    return { o: [o.x, o.y, o.z], d: V.norm([d.x, d.y, d.z]) };
  }

  function hitKey(e, session) {
    const ray = localRay(e, session.anchor.model);
    if (!ray) return null;
    let best = null;
    for (const side of session.sides) {
      for (const [id, k] of Object.entries(side.geom.keys)) {
        const corner = V.sub(V.sub(k.c, k.hu), k.hv);
        const t = rayQuad(ray.o, ray.d, corner, V.mul(k.hu, 2), V.mul(k.hv, 2));
        if (t !== null && (!best || t < best.t)) best = { t, side, id, key: k };
      }
    }
    return best;
  }

  function keyCorners(k, geom, liftMm) {
    const lift = V.mul(geom.normal, (liftMm / 1000) / geom.scale);
    const at = (a, b) => V.add(V.add(k.c, lift), V.add(V.mul(k.hu, a), V.mul(k.hv, b)));
    return [at(-1, -1), at(1, -1), at(1, 1), at(-1, 1)];
  }

  function flashKey(session, side, key, ms) {
    const C = window.Cesium;
    const material = C.Material.fromType('Color', { color: new C.Color(1, 1, 1, 0.28) });
    material.translucent = true;
    const p = session.group.add(quadPrimitive(keyCorners(key, side.geom, 2), material, 'a320mcdu-press'));
    setTimeout(() => { if (!session.group.isDestroyed()) session.group.remove(p); }, ms || 130);
  }

  /* ===== Pointer interception: only presses that land on a key are taken from GeoFS ===== */
  const UI_SELECTOR = 'button,a,input,select,textarea,label,.a320mcdu-ui,.geofs-ui-left,.geofs-ui-right,.geofs-ui-bottom,.geofs-ui-top,.leaflet-container,.mdl-dialog,.geofs-preferences-panel,.geofs-list';
  const overUi = (e) => !!e.target?.closest?.(UI_SELECTOR);

  function installInput(getSession, signal) {
    let press = null, swallowClickUntil = 0, cursorSet = false, hoverQueued = null;
    const swallow = (e) => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };
    const opts = { capture: true, signal };

    window.addEventListener('pointerdown', (e) => {
      const s = getSession();
      if (!s || e.button !== 0 || !cockpitCamera() || overUi(e)) return;
      const hit = hitKey(e, s);
      if (!hit) return;
      swallow(e);
      press = { id: e.pointerId, s, hit, long: false, timer: 0 };
      clickSound();
      flashKey(s, hit.side, hit.key);
      const unit = hit.side.unit;
      if (hit.id === 'CLR') {
        // Short press deletes one character (on release); holding clears the whole scratchpad.
        const p = press;
        p.timer = setTimeout(() => { p.long = true; unit.press('CLR', true); s.refresh(); }, 650);
      } else { unit.press(hit.id); s.refresh(); }
    }, opts);

    const release = (e, cancelled) => {
      if (!press || e.pointerId !== press.id) return;
      swallow(e);
      clearTimeout(press.timer);
      if (press.hit.id === 'CLR' && !press.long && !cancelled) { press.hit.side.unit.press('CLR', false); press.s.refresh(); }
      press = null;
      swallowClickUntil = performance.now() + 300;
    };
    window.addEventListener('pointerup', (e) => {
      release(e, false);
    }, opts);
    window.addEventListener('pointercancel', (e) => release(e, true), opts);
    for (const type of ['mousedown', 'mouseup', 'click', 'dblclick']) {
      window.addEventListener(type, (e) => {
        if (press || (performance.now() < swallowClickUntil && !overUi(e))) swallow(e);
      }, opts);
    }
    window.addEventListener('pointermove', (e) => {
      if (press) { swallow(e); return; }
      const first = !hoverQueued;
      hoverQueued = e;
      if (!first) return;
      requestAnimationFrame(() => {
        const ev = hoverQueued; hoverQueued = null;
        const s = getSession(), canvas = viewer()?.canvas;
        if (!canvas || signal.aborted) return;
        const over = !!(s && ev && cockpitCamera() && !overUi(ev) && hitKey(ev, s));
        if (over) { canvas.style.cursor = 'pointer'; cursorSet = true; }
        else if (cursorSet) { canvas.style.cursor = ''; cursorSet = false; }
      });
    }, opts);
  }
  /* ===== Cockpit positions ===== */
  // Measured from GeoFS's own A320neo cockpit model (cockpit.glb): both screen corners and all 72 keys
  // per unit, in the model's frame (x right, y forward, z up, metres).
  const LAYOUT = {"version":1,"anchor":"part:cockpit","sides":[{"screen":[[-0.23233,15.00718,1.18161],[-0.13352,15.00718,1.18161],[-0.23233,14.91544,1.16645]],"normal":[-1e-05,-0.16302,0.98662],"scale":1,"keys":{"L1":{"c":[-0.24691,14.98908,1.18345],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"R1":{"c":[-0.1179,14.98904,1.18344],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"L2":{"c":[-0.24691,14.97642,1.18132],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"R2":{"c":[-0.11791,14.97638,1.18131],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"L3":{"c":[-0.24692,14.96376,1.17924],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"R3":{"c":[-0.11791,14.96372,1.17923],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"L4":{"c":[-0.24693,14.95111,1.17708],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"R4":{"c":[-0.11792,14.95107,1.17708],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"L5":{"c":[-0.24693,14.93841,1.17521],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"R5":{"c":[-0.11793,14.93837,1.1752],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"L6":{"c":[-0.24694,14.92575,1.17309],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"R6":{"c":[-0.11793,14.92571,1.17308],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"DIR":{"c":[-0.23172,14.90278,1.1697],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"PROG":{"c":[-0.2139,14.90277,1.1697],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"PERF":{"c":[-0.19608,14.90277,1.1697],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"INIT":{"c":[-0.17826,14.90276,1.1697],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"DATA":{"c":[-0.16044,14.90276,1.1697],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"FPLN":{"c":[-0.23172,14.8909,1.16773],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"RADNAV":{"c":[-0.2139,14.8909,1.16773],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"FUEL":{"c":[-0.19608,14.89089,1.16773],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"SEC":{"c":[-0.17826,14.89088,1.16773],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"ATC":{"c":[-0.16044,14.89088,1.16772],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"MENU":{"c":[-0.14262,14.89087,1.16773],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"AIRPORT":{"c":[-0.23173,14.87903,1.1657],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.005,-0.00085]},"PREV":{"c":[-0.23173,14.86723,1.16374],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.005,-0.00085]},"UP":{"c":[-0.2137,14.86723,1.16374],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.005,-0.00085]},"NEXT":{"c":[-0.23174,14.85542,1.16187],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.005,-0.00085]},"DOWN":{"c":[-0.2137,14.85541,1.16187],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.005,-0.00085]},"1":{"c":[-0.23448,14.84363,1.15892],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"2":{"c":[-0.22024,14.84362,1.15892],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"3":{"c":[-0.20599,14.84362,1.15892],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"4":{"c":[-0.23449,14.83187,1.15699],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"5":{"c":[-0.22024,14.83186,1.15699],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"6":{"c":[-0.206,14.83186,1.15699],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"7":{"c":[-0.23449,14.82013,1.15498],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"8":{"c":[-0.22025,14.82012,1.15498],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"9":{"c":[-0.206,14.82012,1.15497],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},".":{"c":[-0.2345,14.80837,1.15305],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"0":{"c":[-0.22025,14.80836,1.15305],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"+/-":{"c":[-0.20601,14.80836,1.15305],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"A":{"c":[-0.19113,14.87652,1.16434],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"B":{"c":[-0.17627,14.87651,1.16434],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"C":{"c":[-0.16142,14.87651,1.16433],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"D":{"c":[-0.14657,14.8765,1.16433],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"E":{"c":[-0.13172,14.8765,1.16433],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"F":{"c":[-0.19113,14.86299,1.16221],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"G":{"c":[-0.17628,14.86299,1.16221],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"H":{"c":[-0.16143,14.86299,1.16221],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"I":{"c":[-0.14657,14.86298,1.16221],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"J":{"c":[-0.13172,14.86298,1.16221],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"K":{"c":[-0.19114,14.84951,1.15984],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"L":{"c":[-0.17629,14.84951,1.15983],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"M":{"c":[-0.16143,14.84951,1.15983],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"N":{"c":[-0.14658,14.8495,1.15983],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"O":{"c":[-0.13173,14.8495,1.15983],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"P":{"c":[-0.19114,14.83599,1.15771],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"Q":{"c":[-0.17629,14.83599,1.15771],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"R":{"c":[-0.16144,14.83598,1.15771],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"S":{"c":[-0.14659,14.83598,1.15771],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"T":{"c":[-0.13173,14.83597,1.15771],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"U":{"c":[-0.19115,14.82251,1.15533],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"V":{"c":[-0.1763,14.82251,1.15533],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"W":{"c":[-0.16145,14.8225,1.15533],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"X":{"c":[-0.14659,14.8225,1.15533],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"Y":{"c":[-0.13174,14.82249,1.15533],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"Z":{"c":[-0.19116,14.80899,1.15321],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"/":{"c":[-0.1763,14.80898,1.1532],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"SP":{"c":[-0.16145,14.80898,1.15321],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"OVFY":{"c":[-0.1466,14.80897,1.1532],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"CLR":{"c":[-0.13175,14.80897,1.1532],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"BRT":{"c":[-0.12747,14.90176,1.16843],"hu":[0.00531,0.0,-1e-05],"hv":[-0.0,-0.00406,-0.00069]},"DIM":{"c":[-0.12748,14.89253,1.16693],"hu":[0.00531,0.0,-1e-05],"hv":[-0.0,-0.00406,-0.00069]}}},{"screen":[[0.13567,15.00718,1.18161],[0.23448,15.00718,1.18161],[0.13567,14.91544,1.16645]],"normal":[-2e-05,-0.16302,0.98662],"scale":1,"keys":{"L1":{"c":[0.12109,14.98908,1.18344],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"R1":{"c":[0.2501,14.98904,1.18344],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"L2":{"c":[0.12109,14.97642,1.18132],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"R2":{"c":[0.25009,14.97638,1.18131],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"L3":{"c":[0.12108,14.96376,1.17924],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"R3":{"c":[0.25009,14.96372,1.17924],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"L4":{"c":[0.12107,14.95111,1.17709],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"R4":{"c":[0.25008,14.95107,1.17708],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"L5":{"c":[0.12107,14.93841,1.1752],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"R5":{"c":[0.25007,14.93837,1.1752],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"L6":{"c":[0.12106,14.92575,1.17309],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"R6":{"c":[0.25007,14.92571,1.17308],"hu":[0.00656,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"DIR":{"c":[0.13628,14.90278,1.1697],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"PROG":{"c":[0.1541,14.90277,1.1697],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"PERF":{"c":[0.17192,14.90277,1.1697],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"INIT":{"c":[0.18974,14.90276,1.1697],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"DATA":{"c":[0.20756,14.90276,1.1697],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"FPLN":{"c":[0.13628,14.8909,1.16773],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"RADNAV":{"c":[0.1541,14.8909,1.16773],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"FUEL":{"c":[0.17192,14.89089,1.16773],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"SEC":{"c":[0.18974,14.89088,1.16773],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"ATC":{"c":[0.20756,14.89088,1.16773],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"MENU":{"c":[0.22538,14.89087,1.16773],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"AIRPORT":{"c":[0.13627,14.87903,1.1657],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.005,-0.00085]},"PREV":{"c":[0.13627,14.86723,1.16374],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.005,-0.00085]},"UP":{"c":[0.1543,14.86723,1.16374],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.005,-0.00085]},"NEXT":{"c":[0.13626,14.85542,1.16187],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.005,-0.00085]},"DOWN":{"c":[0.1543,14.85541,1.16186],"hu":[0.00765,0.0,-2e-05],"hv":[-0.0,-0.005,-0.00085]},"1":{"c":[0.13352,14.84363,1.15891],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"2":{"c":[0.14776,14.84362,1.15891],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"3":{"c":[0.16201,14.84362,1.15891],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"4":{"c":[0.13351,14.83187,1.157],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"5":{"c":[0.14776,14.83186,1.15699],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"6":{"c":[0.162,14.83186,1.15699],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"7":{"c":[0.13351,14.82012,1.15501],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"8":{"c":[0.14775,14.82012,1.15497],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"9":{"c":[0.162,14.82012,1.15497],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},".":{"c":[0.1335,14.80837,1.15305],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"0":{"c":[0.14775,14.80836,1.15305],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"+/-":{"c":[0.16199,14.80836,1.15305],"hu":[0.00625,0.0,-2e-05],"hv":[-0.0,-0.00515,-0.00088]},"A":{"c":[0.17687,14.87652,1.16434],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"B":{"c":[0.19173,14.87652,1.16434],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"C":{"c":[0.20658,14.87651,1.16433],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"D":{"c":[0.22143,14.87651,1.16433],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"E":{"c":[0.23628,14.8765,1.16433],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"F":{"c":[0.17687,14.863,1.16221],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"G":{"c":[0.19172,14.86299,1.16221],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"H":{"c":[0.20657,14.86299,1.16221],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"I":{"c":[0.22143,14.86298,1.16221],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"J":{"c":[0.23628,14.86298,1.16221],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"K":{"c":[0.17686,14.84951,1.15984],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"L":{"c":[0.19171,14.84951,1.15983],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"M":{"c":[0.20657,14.84951,1.15983],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"N":{"c":[0.22142,14.8495,1.15983],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"O":{"c":[0.23627,14.8495,1.15983],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"P":{"c":[0.17686,14.83599,1.15771],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"Q":{"c":[0.19171,14.83599,1.15771],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"R":{"c":[0.20656,14.83598,1.15771],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"S":{"c":[0.22141,14.83598,1.15771],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"T":{"c":[0.23627,14.83597,1.15771],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"U":{"c":[0.17685,14.82251,1.15533],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"V":{"c":[0.1917,14.82251,1.15533],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"W":{"c":[0.20655,14.8225,1.15533],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"X":{"c":[0.22141,14.8225,1.15533],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"Y":{"c":[0.23626,14.82249,1.15533],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"Z":{"c":[0.17684,14.80899,1.1532],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"/":{"c":[0.1917,14.80898,1.1532],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"SP":{"c":[0.20655,14.80898,1.1532],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"OVFY":{"c":[0.2214,14.80897,1.1532],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"CLR":{"c":[0.23625,14.80897,1.1532],"hu":[0.0064,0.0,-2e-05],"hv":[-0.0,-0.00578,-0.00098]},"BRT":{"c":[0.24053,14.90174,1.16853],"hu":[0.00531,0.0,-1e-05],"hv":[-0.0,-0.00406,-0.00069]},"DIM":{"c":[0.24052,14.89252,1.167],"hu":[0.00531,0.0,-1e-05],"hv":[-0.0,-0.00406,-0.00069]}}}]};

  function download(name, text) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }

  /* ===== Lifecycle ===== */
  const units = [new Mcdu(1), new Mcdu(2)];
  const app = {
    session: null, outlines: false,

    teardown() {
      const s = this.session;
      if (!s) return;
      this.session = null;
      try { viewer()?.scene.primitives.remove(s.group); } catch (e) { /* scene gone */ }
      if (!s.group.isDestroyed()) s.group.destroy();
    },
    rebuild() { this.teardown(); this.tick(); },

    tick() {
      const ac = aircraft(), v = viewer();
      if (!ac || !v || !window.Cesium) return;
      if (!isTargetAircraft(ac)) { this.teardown(); return; }
      if (nav.state === 'idle') nav.load(); // downloaded only once an A320neo is flown
      if (fmgs.watchGeofs()) units.forEach((u) => { u.scroll = 0; u.message('GEOFS F-PLN LOADED'); });
      fmgs.update();
      const anchor = anchorCandidates(ac).find((c) => c.key === LAYOUT.anchor);
      const s = this.session;
      if (s && (!anchor || s.ac !== ac || s.anchor.model !== anchor.model)) this.teardown();
      if (!anchor) return;
      if (!this.session) this.build(ac, anchor);
      const cur = this.session;
      if (!cur) return;
      cur.group.show = cockpitCamera();
      if (cur.group.show) cur.refresh();
    },

    build(ac, anchor) {
      const group = new AnchoredGroup(anchor.model);
      try {
        const sides = [];
        LAYOUT.sides.forEach((geom, i) => {
          if (!geom) return;
          sides.push({ geom, unit: units[i], display: new Display(group, units[i], geom) });
        });
        if (this.outlines) {
          const C = window.Cesium;
          for (const side of sides) {
            for (const key of Object.values(side.geom.keys)) {
              const m = C.Material.fromType('Color', { color: new C.Color(0.1, 1, 0.9, 0.35) });
              m.translucent = true;
              group.add(quadPrimitive(keyCorners(key, side.geom, 1.5), m, 'a320mcdu-outline'));
            }
          }
        }
        viewer().scene.primitives.add(group);
        this.session = { ac, anchor, group, sides, refresh() { this.sides.forEach((x) => x.display.render()); viewer()?.scene.requestRender?.(); } };
        log('displays installed on', anchor.key, 'for', aircraftName(ac));
      } catch (e) {
        warn('could not build displays', e);
        group.destroy();
      }
    }
  };

  fmgs.restore();
  const abort = new AbortController();
  installInput(() => app.session, abort.signal);

  let lastCockpit = null;
  const slow = setInterval(() => { try { app.tick(); } catch (e) { warn(e); } }, 1000);
  // Camera changes should show or hide the screens promptly, without a full telemetry tick.
  const fast = setInterval(() => {
    const now = cockpitCamera();
    if (now !== lastCockpit) { lastCockpit = now; try { app.tick(); } catch (e) { warn(e); } }
  }, 200);

  window.GeoFSMCDU = {
    version: '1.3.0', units, app, fmgs, nav,
    setFuelProvider(fn) { telemetry.fuelProvider = fn; },
    destroy() { clearInterval(slow); clearInterval(fast); abort.abort(); app.teardown(); delete window.GeoFSMCDU; }
  };
  log('loaded');
})();
