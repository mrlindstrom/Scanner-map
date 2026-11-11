'use strict';

/**
 * Where two streets meet, from OpenStreetMap road shapes, for dispatches that give
 * an intersection ("Darrington Road and Gessner Road"). Geocoders find most
 * intersections poorly; here the named roads in the search area are downloaded
 * once a week (in tiles, from the Overpass API), kept in data/osm-roads-cache.json
 * as compact lines per street name, and intersections are worked out locally.
 */

const fs = require('fs');
const path = require('path');
const fetch = require('node-fetch');
const streets = require('./streets');

const CACHE_FILE = path.join(__dirname, '..', '..', 'data', 'osm-roads-cache.json');
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SERVERS = (process.env.OVERPASS_URL ? [process.env.OVERPASS_URL] : [])
  .concat(['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter']);
const TILES = 3; // 3 x 3 tiles: one query for the whole area is too big for the public servers

let roads = new Map(); // street name -> [[lon, lat, lon, lat, ...], ...] (flat lines)
let byKey = new Map(); // parsed "name|suffix" -> [street names]
let loading = null;

function indexNames() {
  byKey = new Map();
  for (const name of roads.keys()) {
    const p = streets.parseStreet(name);
    if (!p.name) continue;
    for (const k of [`${p.name}|${p.suffix}`, `${p.name}|`]) {
      if (!byKey.has(k)) byKey.set(k, []);
      if (!byKey.get(k).includes(name)) byKey.get(k).push(name);
    }
  }
}

function readCache(box) {
  try {
    const data = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    return data && data.box === box && data.roads ? data : null;
  } catch (_) {
    return null;
  }
}

async function fetchTile(s, w, n, e) {
  const query = `[out:json][timeout:300];way["highway"]["name"](${s},${w},${n},${e});out tags geom qt;`;
  let lastErr;
  for (const url of SERVERS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'scanner-map/2.0 (local road shapes)' },
          body: new URLSearchParams({ data: query }).toString(),
          timeout: 420000,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (data.remark && /timed out|runtime error/i.test(data.remark)) throw new Error(data.remark.slice(0, 80));
        return data.elements || [];
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 30000 * (attempt + 1))); // the servers ask for backoff when busy
      }
    }
  }
  throw lastErr || new Error('no Overpass server answered');
}

/** Download all named roads in the box ("minLon,minLat,maxLon,maxLat"), tile by tile. */
async function fetchRoads(box, logger) {
  const [W, S, E, N] = box.split(',').map(Number);
  const out = {};
  for (let i = 0; i < TILES; i++) {
    for (let j = 0; j < TILES; j++) {
      const w = W + ((E - W) * i) / TILES; const e = W + ((E - W) * (i + 1)) / TILES;
      const s = S + ((N - S) * j) / TILES; const n = S + ((N - S) * (j + 1)) / TILES;
      const ways = await fetchTile(s, w, n, e);
      for (const way of ways) {
        const name = way.tags && way.tags.name;
        if (!name || !Array.isArray(way.geometry) || way.geometry.length < 2) continue;
        const line = [];
        for (const g of way.geometry) line.push(Math.round(g.lon * 1e5) / 1e5, Math.round(g.lat * 1e5) / 1e5);
        (out[name] = out[name] || []).push(line);
      }
      logger.info(`[Geocoding] Road shapes: tile ${i * TILES + j + 1}/${TILES * TILES} (${ways.length} roads)`);
      await new Promise((r) => setTimeout(r, 5000)); // be gentle with the public servers
    }
  }
  return out;
}

/** Load the road shapes for a search box: the saved copy at once, refetched weekly. Never throws. */
function load(box, logger = console) {
  if (!box) return Promise.resolve(roads.size);
  if (loading) return loading;
  loading = (async () => {
    const cache = readCache(box);
    if (cache) { roads = new Map(Object.entries(cache.roads)); indexNames(); }
    if (cache && Date.now() - (cache.fetchedAt || 0) < MAX_AGE_MS) return roads.size;
    try {
      const fresh = await fetchRoads(box, logger);
      if (Object.keys(fresh).length) {
        fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
        fs.writeFileSync(CACHE_FILE, JSON.stringify({ box, fetchedAt: Date.now(), roads: fresh }));
        roads = new Map(Object.entries(fresh)); indexNames();
      }
      logger.info(`[Geocoding] Road shapes for intersections: ${roads.size} streets`);
    } catch (e) {
      logger.warn(`[Geocoding] Could not fetch road shapes (${e.message}); ${roads.size ? 'using the saved copy' : 'intersections use the geocoder only'}`);
    }
    return roads.size;
  })().finally(() => { loading = null; });
  return loading;
}

// "1960 Road", "Farm to Market 2920" -> "FM 1960"; the rest as spoken
const asOsmStreet = (s) => String(s || '').trim()
  .replace(/^(?:farm[- ]to[- ]market(?: road)?|f\.?m\.?)\s*(\d{3,4})\b.*$/i, 'FM $1')
  .replace(/^(\d{3,4})\s+(?:rd|road)\b.*$/i, 'FM $1');

/** OpenStreetMap names for a street as spoken: exact name and type, any direction; else the closest real name. */
function namesFor(spoken) {
  const s = streets.parseStreet(asOsmStreet(spoken));
  if (!s.name) return [];
  const exact = byKey.get(`${s.name}|${s.suffix}`) || (s.suffix ? [] : byKey.get(`${s.name}|`)) || [];
  if (exact.length) return exact;
  if (!s.suffix) return byKey.get(`${s.name}|`) || [];
  const gazetteer = [];
  for (const [k, names] of byKey) {
    const [name, suffix] = k.split('|');
    if (suffix !== s.suffix) continue;
    gazetteer.push({ road: names[0], count: 1, parsed: { dir: '', name, suffix }, key: streets.soundKey(name) });
  }
  const c = streets.correctStreet(`${s.name} ${s.suffix}`, gazetteer);
  return c ? (byKey.get(`${streets.parseStreet(c.road).name}|${s.suffix}`) || []) : [];
}

const metres = (ax, ay, bx, by) => Math.hypot((ax - bx) * 96000, (ay - by) * 111000);
function segDist(px, py, ax, ay, bx, by) {
  const x1 = (ax - px) * 96000, y1 = (ay - py) * 111000, x2 = (bx - px) * 96000, y2 = (by - py) * 111000;
  const dx = x2 - x1, dy = y2 - y1;
  const t = Math.max(0, Math.min(1, -(x1 * dx + y1 * dy) / ((dx * dx + dy * dy) || 1)));
  return Math.hypot(x1 + t * dx, y1 + t * dy);
}

/**
 * Where streets a and b (as spoken) meet: { lat, lon, names: [a, b], places } with the meeting
 * point, or null when either street is unknown, they don't meet, or they meet in places
 * more than 2 km apart (the same two names in different towns: ambiguous).
 */
function intersect(a, b, toleranceM = 30) {
  if (!roads.size) return null;
  const na = namesFor(a); const nb = namesFor(b);
  if (!na.length || !nb.length) return null;
  const A = []; const aName = []; for (const n of na) for (const l of roads.get(n)) { A.push(l); aName.push(n); }
  const B = []; const bName = []; for (const n of nb) for (const l of roads.get(n)) { B.push(l); bName.push(n); }
  // bounding boxes of B's lines, to skip far-away segments quickly
  const boxes = B.map((l) => { let x0 = 180, y0 = 90, x1 = -180, y1 = -90; for (let i = 0; i < l.length; i += 2) { x0 = Math.min(x0, l[i]); x1 = Math.max(x1, l[i]); y0 = Math.min(y0, l[i + 1]); y1 = Math.max(y1, l[i + 1]); } return [x0 - 0.0005, y0 - 0.0005, x1 + 0.0005, y1 + 0.0005]; });
  const hits = [];
  for (let ai = 0; ai < A.length; ai++) {
    const la = A[ai];
    for (let i = 0; i < la.length; i += 2) {
      const px = la[i], py = la[i + 1];
      for (let k = 0; k < B.length; k++) {
        const bb = boxes[k];
        if (px < bb[0] || px > bb[2] || py < bb[1] || py > bb[3]) continue;
        const lb = B[k];
        let near = false;
        for (let j = 2; j < lb.length && !near; j += 2) near = segDist(px, py, lb[j - 2], lb[j - 1], lb[j], lb[j + 1]) <= toleranceM;
        if (near) { hits.push([px, py, aName[ai], bName[k]]); break; }
      }
    }
  }
  if (!hits.length) return null;
  const clusters = [];
  for (const p of hits) {
    const c = clusters.find((k) => metres(k[0][0], k[0][1], p[0], p[1]) < 400);
    if (c) c.push(p); else clusters.push([p]);
  }
  const centres = clusters.map((c) => ({ lon: c.reduce((s, p) => s + p[0], 0) / c.length, lat: c.reduce((s, p) => s + p[1], 0) / c.length }));
  const far = centres.some((x) => metres(x.lon, x.lat, centres[0].lon, centres[0].lat) > 2000);
  if (far) return null;
  const first = clusters[0][0]; // the streets that actually meet there, by their real names
  return { lat: centres[0].lat, lon: centres[0].lon, names: [first[2], first[3]], places: centres.length };
}

module.exports = { load, intersect, namesFor, count: () => roads.size, CACHE_FILE };
