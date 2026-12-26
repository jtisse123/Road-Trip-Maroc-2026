#!/usr/bin/env python3
"""Construit le graphe routier hors-ligne du road trip (data/nav-graph.bin.gz).

Entrées :
  roads.osm.pbf      extrait OpenStreetMap déjà filtré sur les routes (osmium tags-filter)
  roadtrip.json      données du voyage (tracés des journées + lieux) pour délimiter le corridor
Sorties :
  nav-graph.bin.gz   graphe binaire compressé, lu par app.js (format décrit plus bas)
  nav-graph.json     résumé (date, taille, nombre de nœuds…)

Le corridor garde :
  - toutes les routes principales (autoroute → unclassified) à moins de R_MAIN km des trajets,
  - les rues (residential, living_street) à moins de R_RES km des trajets,
  - autour de chaque lieu du voyage : routes principales à R_PLACE_MAIN km, rues à R_PLACE_RES km,
  - autour des lieux et des étapes (R_FOOT km) : voies de service, rues piétonnes, derbs, escaliers et sentiers
    (pour le guidage à pied dans les médinas et l'accès aux hôtels, aéroport…).

Format binaire (petit-boutiste), version 1 :
  en-tête  : "RTMG" | u32 version | u32 N (nœuds) | u32 E (arêtes) | u32 S (points de forme) | u32 octets des noms
  nœuds    : i32[2N]   lat, lon × 1e6
  arêtes   : u32[5E]   a, b, distance (m), temps voiture (dixièmes de s), meta
             meta = classe (4 bits) | sens (2 bits, 0 = deux sens, 1 = a→b seulement, 2 = b→a seulement) << 4
                    | rond-point (1 bit) << 6 | interdit aux voitures (1 bit) << 7 | interdit à pied (1 bit) << 8
                    | indice du nom << 9          (version 1 : pas de bits 7-8, nom << 8)
  formes   : u32[E+1]  début des points de forme intermédiaires de chaque arête, puis i32[2S] lat, lon × 1e6
  noms     : JSON UTF-8 (liste de chaînes « réf|nom »)
"""
import gzip
import json
import math
import struct
import sys
import time
import urllib.request
from collections import defaultdict, deque

import osmium

CLASSES = ["motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "living_street",
           "motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link",
           "service", "pedestrian", "path"]
CLS_ID = {c: i for i, c in enumerate(CLASSES)}
# voies OSM ramenées à une classe du graphe
HW_CLASS = dict({c: c for c in CLASSES}, footway="pedestrian", steps="pedestrian", corridor="pedestrian",
                track="path", bridleway="path", cycleway="path")
FOOT_ONLY = {"pedestrian", "path"}             # jamais en voiture
NO_FOOT = {"motorway", "motorway_link"}         # jamais à pied
SMALL = {"service", "pedestrian", "path"}       # gardées seulement près des lieux et des étapes
BAD_SERVICE = {"parking_aisle", "drive-through", "emergency_access"}
NO = ("no", "private")
SPEED = {  # km/h, vitesses de croisière réalistes au Maroc
    "motorway": 110, "trunk": 85, "primary": 75, "secondary": 60, "tertiary": 50, "unclassified": 40,
    "residential": 25, "living_street": 12,
    "motorway_link": 50, "trunk_link": 45, "primary_link": 40, "secondary_link": 35, "tertiary_link": 30,
    "service": 15, "pedestrian": 5, "path": 5,
}
MINOR = {"residential", "living_street"}
UNPAVED = {"unpaved", "gravel", "dirt", "ground", "compacted", "fine_gravel", "sand", "earth", "mud", "pebblestone", "rock"}
R_MAIN, R_RES, R_PLACE_MAIN, R_PLACE_RES, R_FOOT = 15.0, 6.0, 6.0, 3.0, 2.5   # km
CELL = 0.02   # degrés (~2 km)


def hav(lat1, lon1, lat2, lon2):
    r = math.radians
    a = math.sin(r(lat2 - lat1) / 2) ** 2 + math.cos(r(lat1)) * math.cos(r(lat2)) * math.sin(r(lon2 - lon1) / 2) ** 2
    return 2 * 6371000 * math.asin(min(1, math.sqrt(a)))


# ---------------------------------------------------------------- corridor
def osrm_geometry(wps):
    url = ("https://router.project-osrm.org/route/v1/driving/"
           + ";".join(f"{lon:.5f},{lat:.5f}" for lon, lat in wps) + "?overview=full&geometries=geojson")
    req = urllib.request.Request(url, headers={"User-Agent": "road-trip-maroc-nav-graph/1.0"})
    with urllib.request.urlopen(req, timeout=60) as r:
        j = json.load(r)
    return j["routes"][0]["geometry"]["coordinates"]


def densify(coords, step_m=400):
    out = []
    for (lo1, la1), (lo2, la2) in zip(coords, coords[1:]):
        d = hav(la1, lo1, la2, lo2)
        n = max(1, int(d / step_m))
        for i in range(n):
            t = i / n
            out.append((la1 + (la2 - la1) * t, lo1 + (lo2 - lo1) * t))
    if coords:
        out.append((coords[-1][1], coords[-1][0]))
    return out


def mark(cells, pts, radius_km):
    for lat, lon in pts:
        dlat = radius_km / 110.5
        dlon = radius_km / (111.32 * math.cos(math.radians(lat)))
        i0, i1 = int(math.floor((lat - dlat) / CELL)), int(math.floor((lat + dlat) / CELL))
        j0, j1 = int(math.floor((lon - dlon) / CELL)), int(math.floor((lon + dlon) / CELL))
        for i in range(i0, i1 + 1):
            for j in range(j0, j1 + 1):
                clat, clon = (i + 0.5) * CELL, (j + 0.5) * CELL
                if hav(lat, lon, clat, clon) <= radius_km * 1000 + 1600:   # + demi-diagonale de cellule
                    cells.add((i, j))


def build_corridor(trip, use_osrm=True):
    main_cells, res_cells, foot_cells = set(), set(), set()
    log = []
    for f in trip["routes"]["features"]:
        coords = f["geometry"]["coordinates"]
        pr = f["properties"]
        geom, radius_boost = coords, 1.0
        if use_osrm and not pr.get("fixed") and len(coords) >= 2:
            try:
                geom = osrm_geometry(coords)
                log.append(f"J{pr['day']}{'v' if pr.get('kind') == 'variante' else ''}: OSRM {len(geom)} pts")
                time.sleep(1)
            except Exception as e:  # repli : segments droits avec une bande plus large
                geom, radius_boost = coords, 1.8
                log.append(f"J{pr['day']}: OSRM indisponible ({e}), segments droits")
        pts = densify(geom)
        mark(main_cells, pts, R_MAIN * radius_boost)
        mark(res_cells, pts, R_RES * radius_boost)
        # départ, arrivée et étapes du jour (aéroport, hôtels…)
        mark(foot_cells, [(c[1], c[0]) for c in (pr.get("waypoints") or [coords[0], coords[-1]])], R_FOOT)
    place_pts = [(p["lat"], p["lon"]) for p in trip["places"] if p.get("lat") is not None]
    mark(main_cells, place_pts, R_PLACE_MAIN)
    mark(res_cells, place_pts, R_PLACE_RES)
    mark(foot_cells, place_pts, R_FOOT)
    return main_cells, res_cells, foot_cells, log


# ---------------------------------------------------------------- lecture OSM
class Roads(osmium.SimpleHandler):
    def __init__(self, main_cells, res_cells, foot_cells):
        super().__init__()
        self.main_cells, self.res_cells, self.foot_cells = main_cells, res_cells, foot_cells
        self.ways = []   # (cls, oneway, roundabout, name, speed, [(nid, lat, lon)])
        self.seen = 0

    def way(self, w):
        t = w.tags
        hw = HW_CLASS.get(t.get("highway"))
        if hw is None:
            return
        if t.get("area") == "yes":
            return
        if t.get("highway") == "service" and t.get("service") in BAD_SERVICE:
            return
        if t.get("footway") in ("sidewalk", "crossing"):   # trottoirs : la rue elle-même suffit
            return
        foot_ok = hw not in NO_FOOT and t.get("foot") not in NO and \
            (t.get("access") not in NO or t.get("foot") in ("yes", "designated", "permissive"))
        car_ok = hw not in FOOT_ONLY and t.get("access") not in NO and t.get("motor_vehicle") not in NO \
            and t.get("motorcar") not in NO and t.get("vehicle") not in NO
        if not car_ok and not foot_ok:
            return
        self.seen += 1
        try:
            nodes = [(n.ref, n.location.lat, n.location.lon) for n in w.nodes if n.location.valid()]
        except osmium.InvalidLocationError:
            return
        if len(nodes) < 2:
            return
        cells = self.foot_cells if (hw in SMALL or not car_ok) else self.res_cells if hw in MINOR else self.main_cells
        if not any((int(math.floor(la / CELL)), int(math.floor(lo / CELL))) in cells for _, la, lo in nodes):
            return
        ow = w.tags.get("oneway", "")
        rb = w.tags.get("junction") in ("roundabout", "circular")
        oneway = 1 if (ow in ("yes", "1", "true") or (rb and ow != "no") or (hw.startswith("motorway") and ow != "no")) else 2 if ow == "-1" else 0
        speed = SPEED[hw]
        ms = w.tags.get("maxspeed", "")
        if ms.isdigit():
            speed = min(speed, max(10, int(ms)))
        if w.tags.get("surface") in UNPAVED:
            speed = min(speed, 30)
        ref, name = w.tags.get("ref", ""), w.tags.get("name:fr") or w.tags.get("name", "")
        flags = (0 if car_ok else 1) | (0 if foot_ok else 2)
        self.ways.append((CLS_ID[hw], oneway, rb, f"{ref}|{name}", speed, nodes, flags))


# ---------------------------------------------------------------- simplification
def simplify(pts, tol_m=4.0):
    if len(pts) <= 2:
        return pts
    lat0 = math.radians(pts[0][0])
    xy = [(lo * 111320 * math.cos(lat0), la * 110540) for la, lo in pts]
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        (x1, y1), (x2, y2) = xy[a], xy[b]
        L = math.hypot(x2 - x1, y2 - y1) or 1.0
        md, mi = 0.0, -1
        for i in range(a + 1, b):
            x, y = xy[i]
            d = abs((y2 - y1) * x - (x2 - x1) * y + x2 * y1 - y2 * x1) / L
            if d > md:
                md, mi = d, i
        if md > tol_m:
            keep[mi] = True
            stack += [(a, mi), (mi, b)]
    return [p for p, k in zip(pts, keep) if k]


# ---------------------------------------------------------------- graphe
def build_graph(ways):
    usage = defaultdict(int)
    for *_, nodes, _f in ways:
        for k, (nid, _, _) in enumerate(nodes):
            usage[nid] += 2 if k in (0, len(nodes) - 1) else 1
    jid, jpos = {}, []
    names, name_idx = [], {}
    edges, shapes = [], []
    for cls, oneway, rb, name, speed, nodes, flags in ways:
        if name not in name_idx:
            name_idx[name] = len(names)
            names.append(name)
        start = 0
        for k in range(1, len(nodes)):
            if usage[nodes[k][0]] >= 2 or k == len(nodes) - 1:
                seg = nodes[start:k + 1]
                a, b = seg[0], seg[-1]
                if a[0] != b[0]:
                    for n in (a, b):
                        if n[0] not in jid:
                            jid[n[0]] = len(jpos)
                            jpos.append((n[1], n[2]))
                    dist = sum(hav(p[1], p[2], q[1], q[2]) for p, q in zip(seg, seg[1:]))
                    inner = simplify([(p[1], p[2]) for p in seg])[1:-1]
                    edges.append([jid[a[0]], jid[b[0]], max(1, round(dist)), max(1, round(dist / (speed / 3.6) * 10)),
                                  cls | (oneway << 4) | (int(rb) << 6) | (flags << 7) | (name_idx[name] << 9)])
                    shapes.append(inner)
                start = k
    return jpos, edges, shapes, names


def largest_component(n, edges):
    adj = [[] for _ in range(n)]
    for i, e in enumerate(edges):
        adj[e[0]].append(e[1])
        adj[e[1]].append(e[0])
    comp = [-1] * n
    sizes = []
    for s in range(n):
        if comp[s] != -1:
            continue
        c = len(sizes)
        comp[s] = c
        q = deque([s])
        size = 0
        while q:
            u = q.popleft()
            size += 1
            for v in adj[u]:
                if comp[v] == -1:
                    comp[v] = c
                    q.append(v)
        sizes.append(size)
    best = max(range(len(sizes)), key=lambda c: sizes[c]) if sizes else 0
    return [comp[i] == best for i in range(n)], sorted(sizes, reverse=True)[:5]


def write_graph(path_bin, jpos, edges, shapes, names):
    names_b = json.dumps(names, ensure_ascii=False).encode("utf-8")
    S = sum(len(s) for s in shapes)
    out = bytearray()
    out += b"RTMG" + struct.pack("<5I", 2, len(jpos), len(edges), S, len(names_b))
    out += struct.pack(f"<{2 * len(jpos)}i", *[v for la, lo in jpos for v in (round(la * 1e6), round(lo * 1e6))])
    out += struct.pack(f"<{5 * len(edges)}I", *[v for e in edges for v in e])
    offs, o = [], 0
    for s in shapes:
        offs.append(o)
        o += len(s)
    offs.append(o)
    out += struct.pack(f"<{len(offs)}I", *offs)
    out += struct.pack(f"<{2 * S}i", *[v for s in shapes for la, lo in s for v in (round(la * 1e6), round(lo * 1e6))])
    out += names_b
    raw = bytes(out)
    with gzip.open(path_bin, "wb", compresslevel=9) as f:
        f.write(raw)
    return len(raw)


def main(pbf, trip_json, out_bin, out_json, use_osrm=True):
    t0 = time.time()
    trip = json.load(open(trip_json, encoding="utf-8"))
    main_cells, res_cells, foot_cells, log = build_corridor(trip, use_osrm)
    print(f"corridor : {len(main_cells)} cellules (routes), {len(res_cells)} (rues), {len(foot_cells)} (à pied)", *log, sep="\n  ")
    h = Roads(main_cells, res_cells, foot_cells)
    h.apply_file(pbf, locations=True, idx="flex_mem")
    print(f"voies routières lues : {h.seen}, gardées dans le corridor : {len(h.ways)}")
    jpos, edges, shapes, names = build_graph(h.ways)
    keep, sizes = largest_component(len(jpos), edges)
    print(f"composantes (5 plus grandes) : {sizes}")
    remap, new_pos = {}, []
    for i, k in enumerate(keep):
        if k:
            remap[i] = len(new_pos)
            new_pos.append(jpos[i])
    e2, s2 = [], []
    for e, s in zip(edges, shapes):
        if keep[e[0]] and keep[e[1]]:
            e2.append([remap[e[0]], remap[e[1]], e[2], e[3], e[4]])
            s2.append(s)
    raw = write_graph(out_bin, new_pos, e2, s2, names)
    import os
    gz = os.path.getsize(out_bin)
    lats = [p[0] for p in new_pos]
    lons = [p[1] for p in new_pos]
    summary = {
        "version": 2, "foot": True, "built": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "source": "© contributeurs OpenStreetMap (ODbL), extrait Geofabrik Maroc",
        "nodes": len(new_pos), "edges": len(e2), "shapePoints": sum(len(s) for s in s2),
        "rawBytes": raw, "gzBytes": gz,
        "bbox": [min(lons), min(lats), max(lons), max(lats)] if new_pos else None,
        "radiusKm": {"routes": R_MAIN, "rues": R_RES, "lieuxRoutes": R_PLACE_MAIN, "lieuxRues": R_PLACE_RES, "aPied": R_FOOT},
        "corridorLog": log,
    }
    json.dump(summary, open(out_json, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(json.dumps(summary, ensure_ascii=False, indent=1))
    print(f"terminé en {time.time() - t0:.0f} s")


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    main(*args, use_osrm="--no-osrm" not in sys.argv)
