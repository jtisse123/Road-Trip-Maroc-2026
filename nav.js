/* =========================================================================
   ROAD TRIP MAROC — moteur d'itinéraire hors-ligne (sans dépendance)
   - lit le graphe routier data/nav-graph.bin.gz (construit par tools/build_nav_graph.py)
   - calcule un itinéraire (A* sur le temps de trajet) entre deux points quelconques, en voiture ou à pied
   - produit le tracé, les distances/temps cumulés et les instructions en français
   - suit la progression d'une position GPS le long de l'itinéraire
   Utilisable dans le navigateur (window.RTMNav) et dans Node (module.exports) pour les tests.
   ========================================================================= */
(function (root) {
"use strict";

const CLASS_NAMES = ["motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "living_street",
  "motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link", "service", "pedestrian", "path"];
const MAX_SPEED_MS = 110 / 3.6;        // pour l'heuristique A* (aucune arête plus rapide)
const WALK_MS = 1.25;                  // marche : 4,5 km/h
const WALK_SLOW_MS = 0.9;              // escaliers, sentiers
// pénalités de carrefour en voiture (dixièmes de seconde)
const PEN_LEFT = 120, PEN_RIGHT = 50, PEN_SHARP = 180, PEN_ROUND = 60, PEN_URBAN_NODE = 20;
const CELL = 0.01;                      // grille de recherche (~1 km)
const R = 6371000, RAD = Math.PI / 180;

function hav(lat1, lon1, lat2, lon2) {
  const a = Math.sin((lat2 - lat1) * RAD / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin((lon2 - lon1) * RAD / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}
function bearing(lat1, lon1, lat2, lon2) {
  const y = Math.sin((lon2 - lon1) * RAD) * Math.cos(lat2 * RAD);
  const x = Math.cos(lat1 * RAD) * Math.sin(lat2 * RAD) - Math.sin(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.cos((lon2 - lon1) * RAD);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}
// projection d'un point sur un segment, en mètres (repère local)
function projSeg(lat, lon, la1, lo1, la2, lo2) {
  const kx = 111320 * Math.cos(lat * RAD), ky = 110540;
  const ax = (lo1 - lon) * kx, ay = (la1 - lat) * ky, bx = (lo2 - lon) * kx, by = (la2 - lat) * ky;
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  let t = L2 > 0 ? -(ax * dx + ay * dy) / L2 : 0;
  t = Math.max(0, Math.min(1, t));
  const px = ax + t * dx, py = ay + t * dy;
  return { t, d: Math.hypot(px, py), lat: la1 + (la2 - la1) * t, lon: lo1 + (lo2 - lo1) * t };
}

/* ------------------------------------------------------------------ graphe */
function parseGraph(buf) {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== "RTMG") throw new Error("Fichier GPS invalide");
  const version = dv.getUint32(4, true), N = dv.getUint32(8, true), E = dv.getUint32(12, true),
    S = dv.getUint32(16, true), NB = dv.getUint32(20, true);
  if (version !== 1 && version !== 2) throw new Error("Version de données GPS non prise en charge : " + version);
  let o = 24;
  const nodes = new Int32Array(buf, o, 2 * N); o += 8 * N;
  const edges = new Uint32Array(buf, o, 5 * E); o += 20 * E;
  const soff = new Uint32Array(buf, o, E + 1); o += 4 * (E + 1);
  const shapes = new Int32Array(buf, o, 2 * S); o += 8 * S;
  const names = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, o, NB)));
  // les arêtes sont modifiables (temps voiture recalculés en ville) : on travaille sur une copie
  const g = { N, E, S, nodes, edges: new Uint32Array(edges), soff, shapes, names, version, foot: version >= 2 };
  g.nameShift = version >= 2 ? 9 : 8;
  buildGrid(g);
  urbanSpeeds(g);
  buildAdjacency(g);
  return g;
}
function eMeta(g, e) { return g.edges[5 * e + 4]; }
function eClass(g, e) { return eMeta(g, e) & 15; }
function eOneway(g, e) { return (eMeta(g, e) >> 4) & 3; }
function eRound(g, e) { return ((eMeta(g, e) >> 6) & 1) === 1; }
function eNoCar(g, e) { return g.version >= 2 && ((eMeta(g, e) >> 7) & 1) === 1; }
function eNoFoot(g, e) { return g.version >= 2 ? ((eMeta(g, e) >> 8) & 1) === 1 : (eClass(g, e) === 0 || eClass(g, e) === 8); }
function eName(g, e) { return g.names[eMeta(g, e) >>> g.nameShift] || "|"; }
function okFor(g, e, mode) { return mode === "foot" ? !eNoFoot(g, e) : !eNoCar(g, e); }
// temps de parcours d'une arête (dixièmes de seconde)
function eTime(g, e, mode) {
  if (mode !== "foot") return g.edges[5 * e + 3];
  const c = eClass(g, e);
  return g.edges[5 * e + 2] / (c === 15 ? WALK_SLOW_MS : WALK_MS) * 10;
}
// en agglomération, les grands axes ne se roulent pas à 75–85 km/h : on plafonne selon la densité de rues
function urbanSpeeds(g) {
  const dens = new Map();
  for (const [k, arr] of g.grid) {
    let n = 0; for (const e of arr) { const c = eClass(g, e); if (c === 6 || c === 7) n++; }
    dens.set(k, n);
  }
  const CAP = { 1: 55, 2: 50, 3: 45, 4: 40, 5: 30, 9: 40, 10: 35, 11: 30, 12: 30, 13: 15 };   // km/h en ville dense
  for (let e = 0; e < g.E; e++) {
    const c = eClass(g, e); if (!(c in CAP)) continue;
    const a = g.edges[5 * e], b = g.edges[5 * e + 1];
    const la = (nodeLat(g, a) + nodeLat(g, b)) / 2, lo = (nodeLon(g, a) + nodeLon(g, b)) / 2;
    const ci = Math.floor(la / CELL), cj = Math.floor(lo / CELL);
    let d = 0; for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) d += dens.get((ci + di) * 100000 + cj + dj) || 0;
    if (d < 60) continue;                      // campagne, village : vitesse inchangée
    const cap = d >= 200 ? CAP[c] : CAP[c] + 10;
    const dist = g.edges[5 * e + 2], minT = Math.round(dist / (cap / 3.6) * 10);
    if (g.edges[5 * e + 3] < minT) g.edges[5 * e + 3] = minT;
  }
  g.dens = dens;
}
function urbanAt(g, lat, lon) {
  const ci = Math.floor(lat / CELL), cj = Math.floor(lon / CELL);
  return (g.dens.get(ci * 100000 + cj) || 0) >= 8;
}
function nodeLat(g, n) { return g.nodes[2 * n] / 1e6; }
function nodeLon(g, n) { return g.nodes[2 * n + 1] / 1e6; }
// points de l'arête dans le sens a→b : [[lat, lon], …]
function edgePts(g, e) {
  const a = g.edges[5 * e], b = g.edges[5 * e + 1];
  const pts = [[nodeLat(g, a), nodeLon(g, a)]];
  for (let k = g.soff[e]; k < g.soff[e + 1]; k++) pts.push([g.shapes[2 * k] / 1e6, g.shapes[2 * k + 1] / 1e6]);
  pts.push([nodeLat(g, b), nodeLon(g, b)]);
  return pts;
}
function buildAdjacency(g, mode = "car") {
  const { N, E, edges } = g;
  const cnt = new Uint32Array(N + 1), deg = new Uint8Array(N);
  for (let e = 0; e < E; e++) {
    if (!okFor(g, e, mode)) continue;
    const a = edges[5 * e], b = edges[5 * e + 1], ow = mode === "foot" ? 0 : (edges[5 * e + 4] >> 4) & 3;
    deg[a] = Math.min(255, deg[a] + 1); deg[b] = Math.min(255, deg[b] + 1);
    if (ow !== 2) cnt[a + 1]++;
    if (ow !== 1) cnt[b + 1]++;
  }
  for (let i = 0; i < N; i++) cnt[i + 1] += cnt[i];
  const adj = new Int32Array(cnt[N]), fill = cnt.slice(0, N);
  for (let e = 0; e < E; e++) {
    if (!okFor(g, e, mode)) continue;
    const a = edges[5 * e], b = edges[5 * e + 1], ow = mode === "foot" ? 0 : (edges[5 * e + 4] >> 4) & 3;
    if (ow !== 2) adj[fill[a]++] = e + 1;        // > 0 : sens a→b
    if (ow !== 1) adj[fill[b]++] = -(e + 1);     // < 0 : sens b→a
  }
  const A = { adjStart: cnt, adj, deg };
  if (mode === "foot") g.footAdj = A; else { g.carAdj = A; Object.assign(g, A); }
  return A;
}
function adjFor(g, mode) { return mode === "foot" ? (g.footAdj || buildAdjacency(g, "foot")) : g.carAdj; }
function buildGrid(g) {
  const grid = new Map();
  for (let e = 0; e < g.E; e++) {
    const pts = edgePts(g, e);
    let last = null;
    for (const [la, lo] of pts) {
      const k = Math.floor(la / CELL) * 100000 + Math.floor(lo / CELL);
      if (k !== last) { let arr = grid.get(k); if (!arr) grid.set(k, arr = []); if (arr[arr.length - 1] !== e) arr.push(e); last = k; }
    }
    // segments longs : on marque aussi les cellules traversées
    for (let i = 1; i < pts.length; i++) {
      const [la1, lo1] = pts[i - 1], [la2, lo2] = pts[i];
      const n = Math.ceil(Math.max(Math.abs(la2 - la1), Math.abs(lo2 - lo1)) / (CELL / 2));
      for (let s = 1; s < n; s++) {
        const la = la1 + (la2 - la1) * s / n, lo = lo1 + (lo2 - lo1) * s / n;
        const k = Math.floor(la / CELL) * 100000 + Math.floor(lo / CELL);
        let arr = grid.get(k); if (!arr) grid.set(k, arr = []);
        if (arr[arr.length - 1] !== e) arr.push(e);
      }
    }
  }
  g.grid = grid;
}
// point de la route le plus proche (jusqu'à maxDist mètres)
function snap(g, lat, lon, maxDist = 3000, mode = "car") {
  let best = null;
  const ci = Math.floor(lat / CELL), cj = Math.floor(lon / CELL);
  const ringMax = Math.ceil(maxDist / 900);
  for (let ring = 0; ring <= ringMax; ring++) {
    for (let di = -ring; di <= ring; di++) for (let dj = -ring; dj <= ring; dj++) {
      if (Math.max(Math.abs(di), Math.abs(dj)) !== ring) continue;
      const arr = g.grid.get((ci + di) * 100000 + (cj + dj)); if (!arr) continue;
      for (const e of arr) {
        if (!okFor(g, e, mode)) continue;
        const pts = edgePts(g, e);
        let along = 0;
        for (let i = 1; i < pts.length; i++) {
          const seg = hav(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
          const p = projSeg(lat, lon, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
          if (!best || p.d < best.dist) best = { e, seg: i - 1, dist: p.d, lat: p.lat, lon: p.lon, fromA: along + p.t * seg };
          along += seg;
        }
      }
    }
    if (best && best.dist < (ring) * 900) break;   // les anneaux suivants sont forcément plus loin
  }
  if (!best || best.dist > maxDist) return null;
  const len = g.edges[5 * best.e + 2];
  best.len = len; best.fromA = Math.min(best.fromA, len);
  return best;
}

/* ------------------------------------------------------------------ A* */
class Heap {
  constructor() { this.k = []; this.v = []; }
  push(key, val) {
    const k = this.k, v = this.v; let i = k.length; k.push(key); v.push(val);
    while (i > 0) { const p = (i - 1) >> 1; if (k[p] <= key) break; k[i] = k[p]; v[i] = v[p]; i = p; }
    k[i] = key; v[i] = val;
  }
  pop() {
    const k = this.k, v = this.v, topV = v[0], lastK = k.pop(), lastV = v.pop();
    if (k.length) {
      let i = 0; const n = k.length;
      while (true) {
        let c = 2 * i + 1; if (c >= n) break;
        if (c + 1 < n && k[c + 1] < k[c]) c++;
        if (k[c] >= lastK) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = lastK; v[i] = lastV;
    }
    return topV;
  }
  topKey() { return this.k[0]; }
  get size() { return this.k.length; }
}

// cap de l'arête au départ (sens a→b) et à l'arrivée (sens a→b), pour les pénalités de virage
function edgeBearings(g) {
  if (g.brgA) return;
  const A = new Float32Array(g.E), B = new Float32Array(g.E);
  for (let e = 0; e < g.E; e++) {
    const pts = edgePts(g, e), n = pts.length;
    A[e] = bearing(pts[0][0], pts[0][1], pts[1][0], pts[1][1]);
    B[e] = bearing(pts[n - 2][0], pts[n - 2][1], pts[n - 1][0], pts[n - 1][1]);
  }
  g.brgA = A; g.brgB = B;
}
// coût d'un passage de carrefour en voiture : arrivée par l'arête signée sin, départ par sout
function turnCost(g, u, sin, sout) {
  if (!sin) return 0;
  const ein = Math.abs(sin) - 1, eout = Math.abs(sout) - 1;
  if (ein === eout) return 9e5;                                     // demi-tour sur la même voie : non
  const deg = g.deg[u];
  const rin = eRound(g, ein), rout = eRound(g, eout);
  if (rout && !rin) return PEN_ROUND;
  if (deg < 3 || rin) return 0;
  const bin = sin > 0 ? g.brgB[ein] : (g.brgA[ein] + 180) % 360;
  const bout = sout > 0 ? g.brgA[eout] : (g.brgB[eout] + 180) % 360;
  const d = ((bout - bin + 540) % 360) - 180, a = Math.abs(d);
  // en ville, chaque carrefour d'une petite rue coûte un peu (priorités, piétons) ; sur un grand axe, tout droit est gratuit
  const p = g.urb[u] && (a >= 35 || eClass(g, eout) >= 5) ? PEN_URBAN_NODE : 0;
  if (a < 35) return p;
  if (a > 150) return p + PEN_SHARP * 2;
  if (a > 120) return p + PEN_SHARP;
  return p + (d > 0 ? PEN_RIGHT : PEN_LEFT);
}

function route(g, from, to, opts = {}) {
  const mode = opts.mode === "foot" ? "foot" : "car";
  const foot = mode === "foot";
  const s = snap(g, from.lat, from.lon, 5000, mode), t = snap(g, to.lat, to.lon, 5000, mode);
  if (!s) throw Object.assign(new Error("Votre position est trop loin des routes enregistrées pour le GPS hors-ligne."), { code: "nosnap-start" });
  if (!t) throw Object.assign(new Error("La destination est trop loin des routes enregistrées pour le GPS hors-ligne."), { code: "nosnap-end" });
  const E = g.edges, N = g.N;
  const A = adjFor(g, mode);
  if (!foot) {
    edgeBearings(g);
    if (!g.urb) { g.urb = new Uint8Array(N); for (let n = 0; n < N; n++) g.urb[n] = urbanAt(g, nodeLat(g, n), nodeLon(g, n)) ? 1 : 0; }
  }
  const time = (e) => eTime(g, e, mode);
  const vmax = foot ? WALK_MS : MAX_SPEED_MS;
  const dist = new Float64Array(N).fill(Infinity);
  const prev = new Int32Array(N);              // arête signée utilisée pour arriver (0 = départ)
  const heap = new Heap();
  const tLat = t.lat, tLon = t.lon;
  const h = (n) => hav(nodeLat(g, n), nodeLon(g, n), tLat, tLon) / vmax * 10;
  // départ : depuis le point accroché, vers b (si a→b permis) et vers a (si b→a permis)
  const sa = E[5 * s.e], sb = E[5 * s.e + 1], sow = foot ? 0 : eOneway(g, s.e), st = time(s.e);
  const sFrac = s.len ? s.fromA / s.len : 0;
  if (sow !== 2) { dist[sb] = st * (1 - sFrac); prev[sb] = s.e + 1; heap.push(dist[sb] + h(sb), sb); }
  if (sow !== 1 && st * sFrac < dist[sa]) { dist[sa] = st * sFrac; prev[sa] = -(s.e + 1); heap.push(dist[sa] + h(sa), sa); }
  // arrivée : depuis a (si a→b permis) ou depuis b (si b→a permis)
  const ta = E[5 * t.e], tb = E[5 * t.e + 1], tow = foot ? 0 : eOneway(g, t.e), tt = time(t.e);
  const tFrac = t.len ? t.fromA / t.len : 0;
  let best = Infinity, bestVia = -1;           // -2 = même arête, sans passer par un nœud
  if (s.e === t.e) {
    if (tFrac >= sFrac && sow !== 2) { best = tt * (tFrac - sFrac); bestVia = -2; }
    if (tFrac <= sFrac && sow !== 1) { best = tt * (sFrac - tFrac); bestVia = -2; }
  }
  const visited = new Uint8Array(N);
  let settled = 0;
  while (heap.size) {
    if (heap.topKey() >= best) break;
    const u = heap.pop();
    if (visited[u]) continue;
    visited[u] = 1; settled++;
    const du = dist[u];
    if (u === ta && tow !== 2 && du + tt * tFrac < best) { best = du + tt * tFrac; bestVia = ta; }
    if (u === tb && tow !== 1 && du + tt * (1 - tFrac) < best) { best = du + tt * (1 - tFrac); bestVia = tb; }
    const pin = prev[u];
    for (let k = A.adjStart[u]; k < A.adjStart[u + 1]; k++) {
      const se = A.adj[k], e = Math.abs(se) - 1;
      const v = se > 0 ? E[5 * e + 1] : E[5 * e];
      const nd = du + time(e) + (foot ? 0 : turnCost(g, u, pin, se));
      if (nd < dist[v]) { dist[v] = nd; prev[v] = se; heap.push(nd + h(v), v); }
    }
  }
  if (bestVia === -1) throw Object.assign(new Error("Aucun itinéraire trouvé entre ces deux points avec les routes enregistrées."), { code: "noroute" });

  // reconstruction : liste d'arêtes signées + morceaux partiels au départ et à l'arrivée
  const steps = [];   // {e, fwd, f0, f1} : portion [f0, f1] (fractions dans le sens a→b) parcourue dans le sens fwd
  if (bestVia === -2) {
    steps.push({ e: s.e, fwd: tFrac >= sFrac, f0: Math.min(sFrac, tFrac), f1: Math.max(sFrac, tFrac) });
  } else {
    const chain = [];
    let n = bestVia;
    const isStart = (n) => (n === sb && prev[n] === s.e + 1) || (n === sa && prev[n] === -(s.e + 1));
    let guard = 0;
    while (!isStart(n) && guard++ < N) { const se = prev[n]; chain.push(se); const e = Math.abs(se) - 1; n = se > 0 ? E[5 * e] : E[5 * e + 1]; }
    chain.reverse();
    // premier morceau : du point accroché vers le premier nœud n
    if (n === sb) steps.push({ e: s.e, fwd: true, f0: sFrac, f1: 1 });
    else steps.push({ e: s.e, fwd: false, f0: 0, f1: sFrac });
    for (const se of chain) steps.push({ e: Math.abs(se) - 1, fwd: se > 0, f0: 0, f1: 1 });
    if (bestVia === ta) steps.push({ e: t.e, fwd: true, f0: 0, f1: tFrac });
    else steps.push({ e: t.e, fwd: false, f0: tFrac, f1: 1 });
  }
  return buildResult(g, steps, s, t, from, to, settled, mode);
}

// découpe une arête entre deux fractions de sa longueur
function edgePortion(g, e, f0, f1) {
  const pts = edgePts(g, e);
  const segs = [0]; for (let i = 1; i < pts.length; i++) segs.push(segs[i - 1] + hav(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]));
  const L = segs[segs.length - 1] || 1, d0 = f0 * L, d1 = f1 * L;
  const at = (d) => { for (let i = 1; i < pts.length; i++) if (segs[i] >= d) { const t = (d - segs[i - 1]) / ((segs[i] - segs[i - 1]) || 1); return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t]; } return pts[pts.length - 1]; };
  const out = [at(d0)];
  for (let i = 1; i < pts.length - 1; i++) if (segs[i] > d0 && segs[i] < d1) out.push(pts[i]);
  out.push(at(d1));
  return out;
}

function buildResult(g, steps, s, t, from, to, settled, mode) {
  const coords = [], cum = [], cumT = [], stepStart = [];
  let D = 0, T = 0;
  steps.forEach((st, si) => {
    let pts = edgePortion(g, st.e, st.f0, st.f1);
    if (!st.fwd) pts = pts.reverse();
    const Tt = eTime(g, st.e, mode) / 10 * (st.f1 - st.f0);
    let plen = 0; for (let i = 1; i < pts.length; i++) plen += hav(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
    stepStart.push(coords.length ? coords.length - 1 : 0);
    pts.forEach((p, i) => {
      if (i === 0 && coords.length) return;   // point commun avec le morceau précédent
      if (i > 0) { const d = hav(pts[i - 1][0], pts[i - 1][1], p[0], p[1]); D += d; T += plen ? Tt * d / plen : 0; }
      coords.push([p[1], p[0]]); cum.push(D); cumT.push(T);
    });
  });
  const maneuvers = buildManeuvers(g, steps, stepStart, coords, cum, mode);
  maneuvers.push({ idx: coords.length - 1, along: D, type: "arrive", text: "Vous êtes arrivé", gap: Math.round(hav(t.lat, t.lon, to.lat, to.lon)) });
  // en voiture, on ajoute le temps des carrefours (feux, priorités, virages) au temps affiché
  if (mode !== "foot" && steps.length > 1) {
    let extra = 0;
    for (let k = 1; k < steps.length; k++) {
      const a = steps[k - 1], b = steps[k];
      const u = a.fwd ? g.edges[5 * a.e + 1] : g.edges[5 * a.e];
      const c = turnCost(g, u, a.fwd ? a.e + 1 : -(a.e + 1), b.fwd ? b.e + 1 : -(b.e + 1));
      if (c < 9e5) extra += c / 10;
    }
    if (T > 0) for (let i = 0; i < cumT.length; i++) cumT[i] *= (T + extra) / T;
    T += extra;
  }
  return { coords, cum, cumT, distance: D, duration: T, maneuvers, source: "offline", mode, settled,
           startGap: Math.round(s.dist), endGap: Math.round(t.dist), dest: to };
}

/* ------------------------------------------------------------------ instructions */
// « RN8;RN9 » → « N8 / N9 » (numérotation des panneaux marocains)
function cleanRef(ref) {
  return (ref || "").split(/[;,]/).map(r => r.trim().replace(/^R([NRP])\s?(\d)/, "$1$2")).filter(Boolean).join(" / ");
}
const ARABIC = /[\u0600-\u06FF]/;
function roadLabel(raw) {
  if (!raw) return "";
  let [ref, name] = raw.split("|");
  ref = cleanRef(ref);
  if (name && ARABIC.test(name) && ref) name = "";       // nom en arabe seulement : on garde le numéro
  if (ref && name) return `${ref} (${name})`;
  return ref || name || "";
}
function refSet(raw) { return new Set(cleanRef((raw || "").split("|")[0]).split(" / ").filter(Boolean)); }
// même route : un numéro en commun, ou même nom sans numéro
function sameRoad(a, b) {
  const ra = refSet(a), rb = refSet(b);
  if (ra.size && rb.size) { for (const r of ra) if (rb.has(r)) return true; return false; }
  return (a || "").split("|")[1] === (b || "").split("|")[1];
}
function sideWord(mod) { return mod.includes("left") ? "à gauche" : "à droite"; }
function maneuverText(m) {
  const road = m.road ? ` sur ${m.road}` : "";
  switch (m.type) {
    case "depart": return m.road ? `Suivez ${m.road}` : (m.foot ? "Partez à pied" : "Rejoignez la route");
    case "roundabout": return `Au rond-point, prenez la ${m.exit === 1 ? "1re" : (m.exit || "?") + "e"} sortie${m.road ? " vers " + m.road : ""}`;
    case "exit": return `Prenez la sortie ${sideWord(m.modifier)}${m.road ? " vers " + m.road : ""}`;
    case "continue": return `Continuez tout droit${road}`;
    case "arrive": return "Vous êtes arrivé";
    default:
      if (m.modifier === "uturn") return "Faites demi-tour" + road;
      if (m.modifier.startsWith("slight")) return `Serrez ${sideWord(m.modifier)}${road}`;
      if (m.modifier.startsWith("sharp")) return `Tournez franchement ${sideWord(m.modifier)}${road}`;
      return `Tournez ${sideWord(m.modifier)}${road}`;
  }
}
function turnModifier(delta) {
  const a = Math.abs(delta), side = delta > 0 ? "right" : "left";
  if (a < 25) return "straight";
  if (a < 55) return "slight " + side;
  if (a < 125) return side;
  if (a < 165) return "sharp " + side;
  return "uturn";
}
function buildManeuvers(g, steps, stepStart, coords, cum, mode) {
  const foot = mode === "foot";
  const A = adjFor(g, mode);
  const out = [];
  const first = steps.find(st => g.edges[5 * st.e + 2] * (st.f1 - st.f0) > 1) || steps[0];
  out.push({ idx: 0, along: 0, type: "depart", road: roadLabel(eName(g, first.e)), foot });
  out[0].text = maneuverText(out[0]);
  // bearing d'entrée / de sortie autour d'un point de la liste coords
  const brgIn = (i) => { let j = i - 1; while (j > 0 && cum[i] - cum[j] < 15) j--; return bearing(coords[j][1], coords[j][0], coords[i][1], coords[i][0]); };
  const brgOut = (i) => { let j = i + 1; while (j < coords.length - 1 && cum[j] - cum[i] < 15) j++; return bearing(coords[i][1], coords[i][0], coords[j][1], coords[j][0]); };
  let k = 1;
  while (k < steps.length) {
    const prevSt = steps[k - 1], st = steps[k], i = stepStart[k];
    const node = st.fwd ? g.edges[5 * st.e] : g.edges[5 * st.e + 1];
    const prevRound = !foot && eRound(g, prevSt.e), round = !foot && eRound(g, st.e);
    if (round && !prevRound) {
      // entrée de rond-point : on compte les sorties jusqu'à la sortie empruntée
      let exit = 0, j = k;
      while (j < steps.length && eRound(g, steps[j].e)) {
        const endNode = steps[j].fwd ? g.edges[5 * steps[j].e + 1] : g.edges[5 * steps[j].e];
        if (hasExit(g, endNode)) exit++;
        j++;
      }
      const outRoad = j < steps.length ? roadLabel(eName(g, steps[j].e)) : "";
      const m = { idx: i, along: cum[i], type: "roundabout", exit: Math.max(1, exit), road: outRoad };
      m.text = maneuverText(m); out.push(m);
      k = j + 1; continue;
    }
    if (round) { k++; continue; }
    const delta = ((brgOut(i) - brgIn(i) + 540) % 360) - 180;
    const mod = turnModifier(delta);
    const nameA = eName(g, prevSt.e), nameB = eName(g, st.e);
    const clsA = CLASS_NAMES[eClass(g, prevSt.e)], clsB = CLASS_NAMES[eClass(g, st.e)];
    const choice = A.deg[node] >= 3, same = sameRoad(nameA, nameB);
    let m = null;
    if (!foot && choice && (clsA === "motorway" || clsA === "trunk") && clsB.endsWith("_link") && !clsA.endsWith("_link"))
      m = { type: "exit", modifier: delta >= 0 ? "right" : "left" };
    else if (choice && mod !== "straight" && !(same && mod.startsWith("slight"))) m = { type: "turn", modifier: mod };
    else if (choice && !same && roadLabel(nameB)) m = { type: "continue", modifier: "straight" };
    if (m) { m.idx = i; m.along = cum[i]; m.road = roadLabel(nameB); m.text = maneuverText(m); out.push(m); }
    k++;
  }
  return mergeClose(out, cum[cum.length - 1], foot ? 12 : 35);
}
// manœuvres trop rapprochées (carrefours doubles, terre-pleins) : on n'en garde qu'une, plus claire
function mergeClose(list, total, minGap = 35) {
  const out = [];
  for (const m of list) {
    if (m.type !== "depart" && total - m.along < 15) continue;            // juste avant l'arrivée : inutile
    const last = out[out.length - 1];
    if (last && last.type !== "depart" && m.along - last.along < minGap) {
      if (last.type === "roundabout") continue;                            // le rond-point suffit
      if (m.type === "roundabout") { out[out.length - 1] = m; continue; }
      if (m.type === "continue") continue;
      if (last.type === "turn" && m.type === "turn") {
        const sideA = last.modifier.includes("left") ? "left" : last.modifier.includes("right") ? "right" : "";
        const sideB = m.modifier.includes("left") ? "left" : m.modifier.includes("right") ? "right" : "";
        const merged = Object.assign({}, last, { road: m.road });
        merged.text = sideA && sideB && sideA !== sideB
          ? `Tournez ${sideWord(last.modifier)} puis tout de suite ${sideWord(m.modifier)}${m.road ? " sur " + m.road : ""}`
          : maneuverText(merged);
        out[out.length - 1] = merged; continue;
      }
      out[out.length - 1] = m; continue;
    }
    out.push(m);
  }
  return out;
}
function hasExit(g, n) {
  for (let k = g.carAdj.adjStart[n]; k < g.carAdj.adjStart[n + 1]; k++) { const e = Math.abs(g.carAdj.adj[k]) - 1; if (!eRound(g, e)) return true; }
  return false;
}

/* ------------------------------------------------------------------ OSRM (en ligne, repli) */
const OSRM_MOD = { "sharp right": "sharp right", "right": "right", "slight right": "slight right", "straight": "straight",
  "slight left": "slight left", "left": "left", "sharp left": "sharp left", "uturn": "uturn" };
async function osrmRoute(from, to, signal, mode) {
  const pts = `${from.lon.toFixed(6)},${from.lat.toFixed(6)};${to.lon.toFixed(6)},${to.lat.toFixed(6)}`;
  const url = mode === "foot"
    ? `https://routing.openstreetmap.de/routed-foot/route/v1/foot/${pts}?overview=full&geometries=geojson&steps=true`
    : `https://router.project-osrm.org/route/v1/driving/${pts}?overview=full&geometries=geojson&steps=true`;
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error("Service d'itinéraire en ligne indisponible");
  const j = await r.json();
  const rt = j.routes && j.routes[0];
  if (!rt) throw Object.assign(new Error("Aucun itinéraire trouvé"), { code: "noroute" });
  const coords = rt.geometry.coordinates, cum = [0], cumT = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + hav(coords[i - 1][1], coords[i - 1][0], coords[i][1], coords[i][0]));
  const D = cum[cum.length - 1] || 1;
  for (let i = 1; i < coords.length; i++) cumT.push(rt.duration * cum[i] / D);
  const near = (lon, lat, from) => { let bi = from, bd = Infinity; for (let i = from; i < coords.length; i++) { const d = Math.abs(coords[i][0] - lon) + Math.abs(coords[i][1] - lat); if (d < bd) { bd = d; bi = i; } if (bd < 1e-7) break; } return bi; };
  const maneuvers = []; let from_i = 0;
  for (const leg of rt.legs) for (const st of leg.steps) {
    const mv = st.maneuver, road = roadLabel(`${st.ref || ""}|${st.name || ""}`);
    const idx = near(mv.location[0], mv.location[1], from_i); from_i = idx;
    let m;
    if (mv.type === "depart") m = { type: "depart", road, foot: mode === "foot" };
    else if (mv.type === "arrive") m = { type: "arrive" };
    else if (mv.type === "roundabout" || mv.type === "rotary") m = { type: "roundabout", exit: mv.exit || 1, road };
    else if (mv.type === "off ramp") m = { type: "exit", modifier: mv.modifier || "right", road };
    else if (mv.type === "new name" || (mv.modifier === "straight")) m = { type: "continue", modifier: "straight", road };
    else if (mv.type === "exit roundabout" || mv.type === "exit rotary") continue;
    else m = { type: "turn", modifier: OSRM_MOD[mv.modifier] || "straight", road };
    if (m.type === "turn" && m.modifier === "straight") m.type = "continue";
    m.idx = idx; m.along = cum[idx]; m.text = maneuverText(m);
    if (m.type === "arrive") m.gap = 0;
    maneuvers.push(m);
  }
  if (!maneuvers.length || maneuvers[maneuvers.length - 1].type !== "arrive")
    maneuvers.push({ idx: coords.length - 1, along: D, type: "arrive", text: "Vous êtes arrivé", gap: 0 });
  return { coords, cum, cumT, distance: rt.distance, duration: rt.duration, maneuvers, source: "online", mode: mode === "foot" ? "foot" : "car", startGap: 0, endGap: 0, dest: to };
}

/* ------------------------------------------------------------------ suivi de progression */
// hint : index de segment de la mise à jour précédente (recherche locale pour éviter les sauts)
function progress(rt, lat, lon, hint = 0) {
  const c = rt.coords, n = c.length;
  let best = null;
  const scan = (i0, i1) => {
    for (let i = Math.max(1, i0); i <= Math.min(n - 1, i1); i++) {
      const p = projSeg(lat, lon, c[i - 1][1], c[i - 1][0], c[i][1], c[i][0]);
      if (!best || p.d < best.off) best = { i, off: p.d, along: rt.cum[i - 1] + p.t * (rt.cum[i] - rt.cum[i - 1]), lat: p.lat, lon: p.lon };
    }
  };
  scan(hint - 3, hint + 400);
  if (!best || best.off > 60) scan(1, n - 1);
  const along = best.along, remaining = Math.max(0, rt.distance - along);
  // temps restant : interpolation dans cumT
  const i = best.i, segT = rt.cumT[i] - rt.cumT[i - 1], segD = (rt.cum[i] - rt.cum[i - 1]) || 1;
  const tAt = rt.cumT[i - 1] + segT * (along - rt.cum[i - 1]) / segD;
  const remainingT = Math.max(0, rt.duration - tAt);
  let next = rt.maneuvers.findIndex(m => m.along > along + 3);
  if (next < 0) next = rt.maneuvers.length - 1;
  const m = rt.maneuvers[next];
  return { idx: i, off: best.off, along, remaining, remainingT, next, distToNext: Math.max(0, m.along - along),
           snapped: { lat: best.lat, lon: best.lon },
           heading: bearing(c[i - 1][1], c[i - 1][0], c[i][1], c[i][0]) };
}

const api = { parseGraph, route, osrmRoute, progress, snap, maneuverText, roadLabel, hav, bearing, CLASS_NAMES };
if (typeof module !== "undefined" && module.exports) module.exports = api;
else root.RTMNav = api;
})(typeof window !== "undefined" ? window : globalThis);
