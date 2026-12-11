/* =========================================================================
   ROAD TRIP MAROC — application (vanilla JS + MapLibre GL)
   Aucune dépendance externe au moment de l'exécution : MapLibre est embarqué.
   ========================================================================= */
(function () {
"use strict";

/* ---------- Petits utilitaires ---------- */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = (s) => (s == null ? "" : String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])));
function toast(msg, ms = 2600) { const t = $("#toast"); t.textContent = msg; t.hidden = false; clearTimeout(t._t); t._t = setTimeout(() => t.hidden = true, ms); }

/* ---------- Stockage local ---------- */
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
};
const KEY_STATUS = "rtm_status_v1";   // { placeId: "fav"|"want"|"done"|"skip" }
const KEY_ADDED = "rtm_added_v1";      // [ place, ... ]
const KEY_PREFS = "rtm_prefs_v1";      // { basemap, day, ... }

let statuses = LS.get(KEY_STATUS, {});
let added = LS.get(KEY_ADDED, []);
let prefs = LS.get(KEY_PREFS, {});

/* ---------- État global ---------- */
let DATA = null;              // données du voyage
let PLACES = [];              // tous les lieux (data + ajoutés)
let byId = {};                // index id -> lieu
let map = null;
let currentDay = "all";       // "all" | 1..10
let filters = {
  cats: null,                 // Set des catégories actives (null = toutes)
  minInterest: 0,
  detour: "all",              // all | sur_la_route | petit_detour | detour_interessant
  status: "all",              // all | verifie | a_reconfirmer | incertain
  favOnly: false,
  selOnly: false,             // ⭐ sélection de lieux par nuit
  around: null,               // {lat,lon,km}
  maxVisitMin: null,          // "Que faire maintenant ?"
  query: "",                  // recherche par nom
};
const norm = (s) => (s || "").toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "");
let userPos = null;           // {lat,lon}
let pendingPos = null;        // callback en attente de position
let addMode = false;
let popup = null;
const KEY_ROUTES = "rtm_routes_geo_v6";  // v6 : points de passage corrigés (plus de crochets), variante J5 au tracé fixe
let routeGeoCache = LS.get(KEY_ROUTES, {});  // { dayNum: [[lon,lat],…] } vraies routes
let ROUTE_WAYPOINTS = {};                    // points d'origine (corridors) par jour

/* ---------- Chargement des données ---------- */
async function loadData() {
  // 1) tentative fetch (fonctionne via le lanceur / en ligne)
  try {
    const r = await fetch("data/roadtrip.json", { cache: "no-cache" });
    if (r.ok) return await r.json();
  } catch (e) { /* file:// -> on bascule */ }
  // 2) repli : script global (ouverture directe du fichier)
  if (window.ROADTRIP_DATA) return window.ROADTRIP_DATA;
  await new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = "data/roadtrip.js"; s.onload = res; s.onerror = rej;
    document.head.appendChild(s);
  });
  return window.ROADTRIP_DATA;
}

/* ---------- Analyse durées / détours ---------- */
function durationToMin(str) {
  if (!str) return null;
  let s = String(str).toLowerCase();
  // prend la borne haute
  const parts = s.split(/[–-]/);
  const chunk = parts[parts.length - 1];
  let h = 0, m = 0;
  let mh = chunk.match(/(\d+)\s*h(?:\s*(\d+))?/);
  if (mh) { h = parseInt(mh[1]); if (mh[2]) m = parseInt(mh[2]); return h * 60 + m; }
  let mm = chunk.match(/(\d+)\s*min/);
  if (mm) return parseInt(mm[1]);
  // "demi-journée" etc.
  if (s.includes("journée")) return 300;
  return null;
}
function detourMaxMin(place) {
  const d = (place.detour || "").toLowerCase();
  if (place.detourClass === "sur_la_route") return 5;
  const m = d.match(/(\d+)\s*[–-]\s*(\d+)\s*min/);
  if (m) return parseInt(m[2]);
  if (d.includes("sur la route") || d.includes("sur place") || d.includes("étape")) return 5;
  return null;
}

/* ---------- Icônes emoji (rendues sur canvas, robustes) ---------- */
function makeEmojiIcon(emoji, ring, thick) {
  const pr = 2, size = 48, c = document.createElement("canvas");
  c.width = c.height = size * pr; const g = c.getContext("2d"); g.scale(pr, pr);
  const cx = size / 2, cy = size / 2 - 4, r = 16;
  // ombre portée douce
  g.beginPath(); g.ellipse(cx, size - 5, 8.5, 3, 0, 0, 7); g.fillStyle = "rgba(60,40,20,.22)"; g.fill();
  // pointe
  g.beginPath();
  g.moveTo(cx, size - 3);
  g.quadraticCurveTo(cx - r * 0.62, cy + r * 0.72, cx - r * 0.42, cy + r * 0.42);
  g.lineTo(cx + r * 0.42, cy + r * 0.42);
  g.quadraticCurveTo(cx + r * 0.62, cy + r * 0.72, cx, size - 3);
  g.closePath();
  g.fillStyle = ring || "#C1440E"; g.fill();
  // disque
  g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.fillStyle = "#ffffff"; g.fill();
  g.lineWidth = thick ? 5 : 3; g.strokeStyle = ring || "#C1440E"; g.stroke();
  // emoji
  g.font = "20px 'Apple Color Emoji','Segoe UI Emoji','Noto Color Emoji','Twemoji Mozilla',sans-serif";
  g.textAlign = "center"; g.textBaseline = "middle";
  g.fillText(emoji, cx, cy + 1);
  const data = g.getImageData(0, 0, c.width, c.height);
  return { width: c.width, height: c.height, data: data.data, pixelRatio: pr };
}

const CAT_COLORS = {
  hebergement: "#8E5572", patrimoine: "#9E3608", souk: "#C99A06", restaurant: "#8B5E34",
  panorama: "#3E7CB1", nature: "#2E8B8B", activite: "#D6336C", station: "#6C6459",
  randonnee: "#4F7A28",
  // 4 familles de points : anneau épais
  autour_hebergement: "#1F8A5B", sur_trajet: "#7B3FA0", evenement: "#D62839", bord_de_route: "#E07A10",
};
const GROUP_CATS = new Set(["autour_hebergement", "sur_trajet", "evenement", "bord_de_route"]);

function makeClusterIcon() {
  const pr = 2, size = 28, c = document.createElement("canvas");
  c.width = c.height = size * pr; const g = c.getContext("2d"); g.scale(pr, pr);
  g.strokeStyle = "#fff"; g.lineWidth = 3; g.lineCap = "round";
  const cx = size / 2, a = 6;
  g.beginPath(); g.moveTo(cx - a, cx); g.lineTo(cx + a, cx); g.moveTo(cx, cx - a); g.lineTo(cx, cx + a); g.stroke();
  const d = g.getImageData(0, 0, c.width, c.height);
  return { width: c.width, height: c.height, data: d.data, pixelRatio: pr };
}

/* ---------- Styles de fond de carte ---------- */
function baseStyle() {
  return {
    version: 8,
    sources: {
      osm: {
        type: "raster",
        // CARTO exige désormais une clé d'API : fond routier Esri World Street Map
        tiles: ["https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}"],
        tileSize: 256, maxzoom: 19, attribution: "Fond © Esri, HERE, Garmin, © contributeurs OpenStreetMap",
      },
      topo: { type: "raster", tiles: ["https://a.tile.opentopomap.org/{z}/{x}/{y}.png", "https://b.tile.opentopomap.org/{z}/{x}/{y}.png", "https://c.tile.opentopomap.org/{z}/{x}/{y}.png"], tileSize: 256, maxzoom: 17, attribution: "© OpenTopoMap (CC-BY-SA)" },
      esri: { type: "raster", tiles: ["https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"], tileSize: 256, maxzoom: 19, attribution: "Imagerie © Esri" },
      esriRef: { type: "raster", tiles: ["https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}"], tileSize: 256, maxzoom: 19, attribution: "© Esri" },
      esriTrans: { type: "raster", tiles: ["https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}"], tileSize: 256, maxzoom: 19, attribution: "© Esri" },
    },
    layers: [
      { id: "bg", type: "background", paint: { "background-color": "#e9e4da" } },
      { id: "b-osm", type: "raster", source: "osm", layout: { visibility: "visible" } },
      { id: "b-topo", type: "raster", source: "topo", layout: { visibility: "none" } },
      { id: "b-esri", type: "raster", source: "esri", layout: { visibility: "none" } },
      { id: "b-esriTrans", type: "raster", source: "esriTrans", layout: { visibility: "none" } },
      { id: "b-esriRef", type: "raster", source: "esriRef", layout: { visibility: "none" } },
    ],
  };
}
function setBasemap(mode) {
  const vis = { "b-osm": "none", "b-topo": "none", "b-esri": "none", "b-esriRef": "none", "b-esriTrans": "none" };
  if (mode === "plan") vis["b-osm"] = "visible";
  else if (mode === "relief") vis["b-topo"] = "visible";
  else if (mode === "sat") vis["b-esri"] = "visible";
  else if (mode === "satinfo") { vis["b-esri"] = "visible"; vis["b-esriTrans"] = "visible"; vis["b-esriRef"] = "visible"; }
  Object.entries(vis).forEach(([id, v]) => { if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", v); });
  $$("#basemapSwitch button").forEach(b => b.classList.toggle("active", b.dataset.base === mode));
  prefs.basemap = mode; LS.set(KEY_PREFS, prefs);
}

/* ---------- Construction des features ---------- */
function placeFeature(p) {
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: [p.lon, p.lat] },
    properties: { id: p.id, emoji: p.emoji || "📍", cat: p.category, name: p.name, icon: iconIdFor(p) },
  };
}
function iconIdFor(p) {
  const st = statuses[p.id];
  if (st === "fav") return "ic_fav";
  if (st === "done") return "ic_done";
  // anneau = couleur de la catégorie, centre = emoji propre au lieu
  if (p.emoji) return "ic_" + p.category + "_" + p.emoji;
  return "ic_" + (p.category || "patrimoine");
}

/* ---------- Filtrage ---------- */
function placeMatches(p) {
  if (p.hidden) return false;
  if (p.lat == null || p.lon == null) return false;
  if (filters.query) {
    const hay = norm(p.name + " " + (p.region || "") + " " + (p.categoryLabel || ""));
    if (!hay.includes(filters.query)) return false;
  }
  if (currentDay !== "all") {
    const d = Number(currentDay);
    if (!(p.days && p.days.includes(d))) return false;
  }
  // en vue "Tous", l'Option B est aussi affichée (comme l'itinéraire d'origine)
  if (filters.cats && !filters.cats.has(p.category)) return false;
  if (filters.minInterest && !(p.interest >= filters.minInterest)) return false;
  if (filters.detour !== "all") {
    if (p.detourClass !== filters.detour) {
      // détour_interessant inclut aussi les grands ; sinon strict
      if (!(filters.detour === "detour_interessant" && p.detourClass == null && (detourMaxMin(p) || 999) > 15)) return false;
    }
  }
  if (filters.status !== "all" && p.status !== filters.status) return false;
  if (filters.favOnly) { const s = statuses[p.id]; if (s !== "fav" && s !== "want") return false; }
  if (filters.selOnly && !p.selection) return false;
  if (filters.maxVisitMin != null) {
    const v = durationToMin(p.duree); if (v != null && v > filters.maxVisitMin) return false;
    const dm = detourMaxMin(p); if (dm != null && dm > 20) return false;
  }
  if (filters.around) {
    const dist = haversine(filters.around.lat, filters.around.lon, p.lat, p.lon);
    if (dist > filters.around.km) return false;
  }
  return true;
}
function visiblePlaces() { return PLACES.filter(placeMatches); }

function haversine(la1, lo1, la2, lo2) {
  const R = 6371, toR = Math.PI / 180;
  const dLa = (la2 - la1) * toR, dLo = (lo2 - lo1) * toR;
  const a = Math.sin(dLa / 2) ** 2 + Math.cos(la1 * toR) * Math.cos(la2 * toR) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/* ---------- Rafraîchissement carte + listes ---------- */
function refresh() {
  const vis = visiblePlaces();
  const fc = { type: "FeatureCollection", features: vis.map(placeFeature) };
  const src = map.getSource("places"); if (src) src.setData(fc);
  // routes : filtre par jour
  const rf = DATA.routes.features.filter(f => currentDay === "all" ? true : f.properties.day === Number(currentDay));
  const rsrc = map.getSource("routes"); if (rsrc) rsrc.setData({ type: "FeatureCollection", features: rf });
  renderList(vis);
  renderTimeline();
  updateFilterBadge();
  $("#listCount").textContent = "(" + vis.length + ")";
}

/* ---------- En-tête d'une journée ---------- */
function renderDaySummary() {
  const box = $("#daySummary");
  if (currentDay === "all") { box.hidden = true; return; }
  const d = DATA.days.find(x => x.num === Number(currentDay));
  if (!d) { box.hidden = true; return; }
  const dayPlaces = PLACES.filter(p => p.days && p.days.includes(d.num));
  const byCat = (c) => dayPlaces.filter(p => p.category === c).length;
  const vig = dayPlaces.filter(p => p.category === "vigilance");
  box.hidden = false;
  box.style.borderLeftColor = d.color;
  box.innerHTML =
    `<h3>${d.optionB ? esc(d.label) : "Jour " + d.num + " — " + esc(d.label)}</h3>
     <div class="grid">
       <div>🗓️ ${esc(d.date)}</div><div>🌙 Nuit : ${esc(d.night)}</div>
       <div>🚗 ${esc(String(d.km))} km</div><div>⏱️ ${esc(d.drive)}</div>
       ${d.driveNote ? `<div style="grid-column:1/-1;font-size:12px">ℹ️ ${esc(d.driveNote)}</div>` : ""}
       <div>🍴 ${byCat("restaurant")} restaurants</div><div>🥾 ${byCat("randonnee")} randonnées</div>
       <div>🏛️ ${byCat("patrimoine")} monuments</div><div>🌄 ${byCat("panorama") + dayPlaces.filter(p => p.theme === "Point de vue").length} points de vue</div>
       <div>📅 ${byCat("evenement")} événement(s)</div><div>🛣️ ${byCat("bord_de_route")} arrêts bord de route</div>
     </div>
     ${DATA.routes.features.filter(f => f.properties.day === d.num && f.properties.kind === "variante").map(v => `<div class="vig variant-note">┅ Variante en pointillés : ${esc(v.properties.label)} (${esc(String(v.properties.km))} km · ${esc(v.properties.drive)})${v.properties.note ? " — " + esc(v.properties.note) : ""}</div>`).join("")}
     ${vig.length ? `<div class="vig">⚠️ Vigilance : ${vig.map(v => esc(v.name)).join(" · ")}</div>` : ""}`;
}

/* ---------- Liste des lieux ---------- */
function placeItem(p) {
  const it = el("div", "place-item");
  it.dataset.id = p.id;
  const st = statuses[p.id];
  const favIcon = st === "fav" ? "❤️" : st === "want" ? "✅" : st === "done" ? "✔️" : st === "skip" ? "❌" : "🤍";
  const stars = p.interest ? `<span class="stars">${"★".repeat(p.interest)}${"☆".repeat(5 - p.interest)}</span>` : "";
  const dayTags = (p.days && p.days.length) ? `<span class="chip">${p.days.map(x => x >= 100 ? ("J" + (x - 100) + "ᴮ") : ("J" + x)).join(" ")}</span>` : "";
  const extTag = p.exterior ? `<span class="chip warn">👁️ extérieur</span>` : "";
  const detourTag = p.detourClass === "sur_la_route" ? `<span class="chip">Sur la route</span>` :
    p.detourClass === "petit_detour" ? `<span class="chip">Petit détour</span>` :
      p.detourClass === "detour_interessant" ? `<span class="chip">Détour</span>` : "";
  const warn = p.status === "incertain" ? `<span class="chip warn">⚠️</span>` : "";
  const zone = p.coordPrecision === "zone" ? `<span class="chip">≈ secteur</span>` : (p.coordPrecision == null ? `<span class="chip warn">position à compléter</span>` : "");
  const selTag = p.selection ? `<span class="chip sel">⭐ Sélection</span>` : "";
  it.innerHTML =
    `<div class="pi-emoji">${p.emoji || "📍"}</div>
     <div class="pi-main">
       <div class="pi-name">${p.selection ? "⭐ " : ""}${esc(p.name)}</div>
       <div class="pi-meta">${stars} ${selTag} ${dayTags} ${detourTag} ${warn} ${extTag} ${zone}
         <span class="chip">${esc(p.categoryLabel || "")}</span></div>
     </div>
     <button class="pi-fav" title="Statut">${favIcon}</button>`;
  it.addEventListener("click", (e) => { if (e.target.classList.contains("pi-fav")) return; openCard(p.id, true); });
  it.querySelector(".pi-fav").addEventListener("click", (e) => { e.stopPropagation(); cycleStatus(p.id); });
  return it;
}
function renderList(vis) {
  const box = $("#placeList"); box.innerHTML = "";
  if (!vis.length) { box.appendChild(el("div", "empty", "Aucun lieu ne correspond. Ajustez les filtres ou la journée.")); return; }
  // tri : intérêt desc puis nom — tous les lieux affichés
  vis.slice().sort((a, b) => (b.interest || 0) - (a.interest || 0) || a.name.localeCompare(b.name))
    .forEach(p => box.appendChild(placeItem(p)));
  renderFav();
}
function renderFav() {
  const box = $("#favList"); box.innerHTML = "";
  const mine = PLACES.filter(p => statuses[p.id]);
  if (!mine.length) { box.appendChild(el("div", "empty", "Marquez des lieux avec ❤️ Favori, ✅ à faire, ✔️ visité. Ils apparaîtront ici, classés par journée.")); return; }
  const order = { fav: 0, want: 1, done: 2, skip: 3 };
  // regroupement par journée
  const groups = {};
  mine.forEach(p => { const d = (p.days && p.days.length) ? p.days[0] : 0; (groups[d] = groups[d] || []).push(p); });
  Object.keys(groups).map(Number).sort((a, b) => a - b).forEach(d => {
    const day = DATA.days.find(x => x.num === d);
    const h = el("div", "fav-day-head");
    h.innerHTML = d === 0 ? `📌 Sans journée précise`
      : `<span class="dot" style="background:${day ? day.color : "#C1440E"}"></span> Jour ${d}${day ? " — " + esc(day.label) : ""}`;
    box.appendChild(h);
    groups[d].sort((a, b) => (order[statuses[a.id]] - order[statuses[b.id]]) || (b.interest || 0) - (a.interest || 0))
      .forEach(p => box.appendChild(placeItem(p)));
  });
}

/* ---------- Timeline ---------- */
function renderTimeline() {
  const box = $("#timeline"); box.innerHTML = "";
  let daysToShow;
  if (currentDay === "all") {
    // ordre : J1 … J10 (une éventuelle variante « B » s’afficherait juste après sa journée)
    const base = DATA.days.filter(d => d.num < 100).map(d => d.num).sort((a, b) => a - b);
    daysToShow = [];
    base.forEach(n => { daysToShow.push(n); if (DATA.days.find(x => x.num === n + 100)) daysToShow.push(n + 100); });
  } else {
    daysToShow = [Number(currentDay)];
  }
  daysToShow.forEach(num => {
    const d = DATA.days.find(x => x.num === num); if (!d) return;
    const wrap = el("div", "tl-day");
    wrap.appendChild(el("h4", null, `<span class="dot" style="width:10px;height:10px;border-radius:50%;display:inline-block;background:${d.color}"></span> ${d.optionB ? esc(d.label) : "Jour " + d.num + " — " + esc(d.label)}`));
    // étapes = villes traversées (depuis le tracé) + lieux clés
    const stops = routeStopNames(num);
    stops.forEach(s => {
      const stop = el("div", "tl-stop tl-stop-click");
      stop.innerHTML = `<b>${esc(s.name)}</b><span class="tl-go">carte ▸</span>`;
      stop.addEventListener("click", () => goToStop(s));
      wrap.appendChild(stop);
    });
    DATA.routes.features.filter(f => f.properties.day === num && f.properties.kind === "variante").forEach(v => {
      const vp = v.properties;
      wrap.appendChild(el("div", "tl-variant", `<b>┅ Variante en pointillés</b> — ${esc(vp.label)}<br><span>🚗 ${esc(String(vp.km))} km · ⏱️ ${esc(vp.drive)}${vp.note ? "<br>⚠️ " + esc(vp.note) : ""}</span>`));
      (VARIANT_STOPS[num] || []).forEach(name => {
        const cc = CITY_COORDS[name]; if (!cc) return;
        const stop = el("div", "tl-stop tl-stop-click tl-stop-variant");
        stop.innerHTML = `<b>${esc(name)}</b><span class="tl-go">carte ▸</span>`;
        stop.addEventListener("click", () => goToStop({ name, lat: cc[0], lon: cc[1] }));
        wrap.appendChild(stop);
      });
    });
    box.appendChild(wrap);
  });
}
// noms de villes-étapes d'une journée (à partir des coordonnées du tracé, reliées aux villes connues)
/* Coordonnées fiables des villes/étapes (timeline + recherche) */
const CITY_COORDS = {
  "Rabat aéroport": [34.0515, -6.7515], "Rabat": [34.0209, -6.8416], "Salé": [34.0400, -6.8100],
  "Casablanca (contournement)": [33.5731, -7.5898], "Casablanca": [33.5731, -7.5898],
  "Settat": [33.0022, -7.6196], "Ben Guerir": [32.2359, -7.9538],
  "Marrakech": [31.6295, -7.9811], "Marrakech (journée libre)": [31.6295, -7.9811],
  "Aït Ourir": [31.5640, -7.6640], "Tahannaout": [31.3547, -7.9505], "Moulay Brahim": [31.2855, -7.9668],
  "Taddert": [31.2940, -7.4020], "Tizi n'Tichka": [31.2917, -7.3806], "Agouim": [31.1572, -7.4632],
  "Télouet": [31.2870, -7.2368], "Aït-Ben-Haddou": [31.0472, -7.1316], "Aït Ben Haddou": [31.0472, -7.1316],
  "Ouarzazate": [30.9213, -6.9137], "Skoura": [31.0610, -6.5560], "Kelaat M'Gouna": [31.2378, -6.1285],
  "Boumalne": [31.3724, -5.9864], "Boumalne Dadès": [31.3724, -5.9864], "Tamellalt": [31.4447, -5.9819],
  "Lacets du Dadès": [31.5351, -5.9227], "Dadès": [31.4447, -5.9819],
  "Tinghir": [31.5147, -5.5330], "Todra": [31.5896, -5.5964], "Todgha": [31.5896, -5.5964],
  "Tinjdad": [31.5094, -5.0322], "Tinejdad": [31.5094, -5.0322], "Jorf": [31.5305, -4.4986],
  "Rissani": [31.2810, -4.2663], "Erfoud": [31.4347, -4.2337], "Merzouga": [31.0989, -4.0129],
  "Hassilabied": [31.1402, -4.0254], "Khamlia": [31.0260, -4.0057],
  "Aoufous": [31.6891, -4.1789], "Errachidia": [31.9230, -4.4337], "Rich": [32.2611, -4.4954],
  "Tizi n'Talghamt": [32.3600, -4.6600], "Midelt": [32.6799, -4.7329], "Zaïda": [32.8176, -4.9611],
  "Timahdite": [33.2372, -5.0600], "Azrou": [33.4347, -5.2319], "Ifrane": [33.5272, -5.1172],
  "Imouzzer Kandar": [33.7312, -5.0156], "El Hajeb": [33.6857, -5.3678], "Khémisset": [33.8260, -6.0711],
  "Tiflet": [33.8955, -6.3207], "Meknès": [33.8931, -5.5545], "Volubilis": [34.0720, -5.5523],
  "Moulay Idriss": [34.0568, -5.5230], "Fès": [34.0625, -4.9836], "Fès — Bab Boujloud": [34.0625, -4.9836],
  "Bou Inania": [34.0647, -4.9797], "Nejjarine": [34.0647, -4.9770], "Al-Attarine": [34.0650, -4.9730],
  "Place Seffarine": [34.0645, -4.9737], "Tanneries Chouara": [34.0658, -4.9720],
  "Source Bleue de Meski": [31.8565, -4.2819],
  "Anemiter": [31.2860, -7.1430], "Vallée de l'Ounila": [31.1760, -7.1310], "Tamdaght": [31.0850, -7.1460],
  "Msemrir": [31.7042, -5.8117], "Tilmi": [31.8156, -5.7668], "Col de Tizi n'Ouano": [31.9123, -5.6619],
  "Agoudal": [32.0137, -5.4856], "Aït Hani": [31.7781, -5.4555], "Tamtetoucht": [31.6765, -5.5381], "Achbarou (gorges du Ziz)": [32.0783, -4.3877],
  // hébergements réservés (fiches Google Maps)
  "Hôtel Central Palace": [31.6243, -7.9889], "Maison d'hôtes Dar Charach": [30.9050, -6.8978],
  "Auberge Oued Dadès": [31.4411, -5.9900], "Riad Sephora": [31.5784, -5.5836],
  "Hotel Riad Oasis Merzouga": [31.1419, -4.0247], "Ksar Sania": [31.0848, -4.0081],
  "Dar Jamila": [32.0783, -4.3877], "Riad Marjana Suites & Spa": [34.0585, -4.9787],
};
const STOP_LABELS = {
  1: ["Rabat aéroport", "Casablanca (contournement)", "Settat", "Ben Guerir", "Marrakech"],
  2: ["Marrakech (journée libre)"],
  3: ["Marrakech", "Aït Ourir", "Taddert", "Tizi n'Tichka", "Télouet", "Anemiter", "Vallée de l'Ounila", "Tamdaght", "Aït-Ben-Haddou", "Ouarzazate"],
  4: ["Ouarzazate", "Skoura", "Kelaat M'Gouna", "Boumalne", "Tamellalt", "Lacets du Dadès"],
  5: ["Auberge Oued Dadès", "Boumalne", "Tinghir", "Todra"],
  6: ["Todra", "Tinghir", "Tinjdad", "Jorf", "Erfoud", "Rissani", "Merzouga"],
  7: ["Hassilabied", "Merzouga", "Khamlia", "Merzouga"],
  8: ["Merzouga", "Erfoud", "Aoufous", "Source Bleue de Meski", "Errachidia", "Achbarou (gorges du Ziz)", "Dar Jamila"],
  9: ["Achbarou (gorges du Ziz)", "Rich", "Tizi n'Talghamt", "Midelt", "Zaïda", "Timahdite", "Azrou", "Ifrane", "Imouzzer Kandar", "Fès", "Riad Marjana Suites & Spa"],
  10: ["Fès — Bab Boujloud", "Bou Inania", "Nejjarine", "Al-Attarine", "Place Seffarine", "Tanneries Chouara", "Meknès", "Khémisset", "Rabat aéroport"],
};
// étapes des variantes (tracés en pointillés)
const VARIANT_STOPS = { 5: ["Auberge Oued Dadès", "Msemrir", "Tilmi", "Col de Tizi n'Ouano", "Agoudal", "Aït Hani", "Tamtetoucht", "Todra", "Riad Sephora"] };
// hébergement de chaque nuit, ajouté en fin de journée dans la timeline (la fiche s'ouvre au clic)
const NIGHT_STAY = { 1: "Hôtel Central Palace", 2: "Hôtel Central Palace", 3: "Maison d'hôtes Dar Charach",
  4: "Auberge Oued Dadès", 5: "Riad Sephora", 6: "Hotel Riad Oasis Merzouga", 7: "Ksar Sania" };
Object.entries(NIGHT_STAY).forEach(([n, name]) => { if (STOP_LABELS[n]) STOP_LABELS[n].push(name); });
function goToStop(s) {
  // 1) coordonnée fiable de la ville (toujours définie via CITY_COORDS ou le tracé)
  if (s.lat != null && s.lon != null) {
    map.flyTo({ center: [s.lon, s.lat], zoom: 12, essential: true });
    afterStopNav();
    // ouvre la fiche si un lieu porte exactement ce nom
    const q = norm(String(s.name).split("(")[0].split("—")[0].trim());
    const exact = PLACES.find(x => !x.hidden && x.lat != null && norm(x.name) === q);
    if (exact) openCard(exact.id);
    else toast("Sur la carte : " + s.name);
    return;
  }
  toast("Sur la carte : " + s.name);
}
function afterStopNav() { if (window.innerWidth < 900 && typeof setSheet === "function") setSheet("half"); }
function routeStopNames(num) {
  const route = DATA.routes.features.find(f => f.properties.day === num && f.properties.kind !== "variante");
  const labels = STOP_LABELS[num] || [];
  const coords = route ? route.geometry.coordinates : [];
  return labels.map((name, i) => {
    const cc = CITY_COORDS[name];                    // priorité : coordonnée ville fiable
    if (cc) return { name, lat: cc[0], lon: cc[1] };
    const c = coords[Math.min(i, coords.length - 1)] || [null, null];
    return { name, lon: c[0], lat: c[1] };
  });
}

/* ---------- Fiche lieu ---------- */
function fact(dt, dd) { return dd ? `<dt>${dt}</dt><dd>${dd}</dd>` : ""; }
// mini-markdown sûr pour les textes des fiches : **gras** et [lien](https://…)
function md(s) {
  if (!s) return "";
  return esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, t, u) => `<a href="${u}" target="_blank" rel="noopener">${t}</a>`);
}
function openCard(id, fromList) {
  const p = byId[id]; if (!p) return;
  const st = statuses[id];
  const statusBadge = p.status ? `<span class="badge-line ${p.status === "verifie" ? "ok" : p.status === "a_reconfirmer" ? "mid" : "warn"}">${esc(p.statusLabel || "")}</span>` : "";
  const stars = p.interest ? `<span class="stars">${"★".repeat(p.interest)}${"☆".repeat(5 - p.interest)}</span> ${p.interest}/5` : "—";
  let coordNote = "";
  if (p.coordPrecision === "zone") coordNote = `<div class="coord-note">📍 Position <b>approximative</b> (secteur de la zone). Ouvrez Google Maps pour l'emplacement exact.</div>`;
  else if (p.coordPrecision == null) coordNote = `<div class="coord-note">📍 Coordonnées <b>à compléter</b> — utilisez le lien Google Maps ci-dessous.</div>`;
  let facts = "";
  if (p.eventDate) facts += fact("📅 Date", `<b>${esc(p.eventDate)}</b>`);
  if (p.horaires) facts += fact("🕒 Horaires", esc(p.horaires));
  facts += fact("📍 Région", esc(p.region));
  facts += fact("⭐ Intérêt", stars);
  if (p.rating) facts += fact("🌟 Note Google", `${p.rating}/5`);
  facts += fact("⏱️ Temps", esc(p.duree));
  facts += fact("🚗 Détour", md(p.detour));
  facts += fact("🚶 Accès", md(p.acces));
  facts += fact("ℹ️ Infos", md(p.info));
  if (p.category === "restaurant") {
    facts += fact("🍴 Type", esc(p.restoType));
    facts += fact("💰 Budget", esc(p.budget));
    facts += fact("🥘 À commander", esc(p.commander));
  }
  if (p.category === "randonnee") {
    facts += fact("🧭 Départ", esc(p.depart) + (p.lat != null ? ` <small>(${p.lat.toFixed(5)}, ${p.lon.toFixed(5)})</small>` : ""));
    facts += fact("📏 Distance", esc(p.distance));
    facts += fact("⏱️ Durée", esc(p.duree_rando));
    facts += fact("↗️ Dénivelé", esc(p.denivele));
    facts += fact("⭐ Difficulté", esc(p.difficulte));
    facts += fact("🔁 Type", esc(p.boucle));
    facts += fact("❄️ Hiver", esc(p.hiver));
    facts += fact("👤 Encadrement", esc(p.guide));
  }
  if (p.days && p.days.length) facts += fact("🗓️ Journée(s)", p.days.map(x => x >= 100 ? ("Jour " + (x - 100) + " — Option B") : ("Jour " + x)).join(", "));
  let baseq = p.mapsQuery || p.name;
  if (!/maroc|morocco/i.test(baseq)) baseq += " Maroc";
  const q = encodeURIComponent(baseq);
  let gmaps, nav;
  if (p.mapsUrl) {
    // fiche Google exacte issue du fichier (repère officiel observé)
    gmaps = p.mapsUrl;
  } else if (p.placeId) {
    gmaps = `https://www.google.com/maps/search/?api=1&query=${q}&query_place_id=${p.placeId}`;
  } else {
    gmaps = `https://www.google.com/maps/search/?api=1&query=${q}`;
  }
  // navigation : vers le point exact quand on l'a, sinon par nom
  // itinéraire Google : par le nom exact du lieu + ville (vérifié), sinon par coordonnées
  if (p.mapsName) nav = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(p.mapsName)}`;
  else if (p.lat != null) nav = `https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lon}`;
  else nav = `https://www.google.com/maps/dir/?api=1&destination=${q}`;
  // sources (liens cliquables)
  const srcHtml = (p.sources && p.sources.length)
    ? p.sources.map(s => `<a class="btn ghost small" href="${esc(s.url)}" target="_blank" rel="noopener">🔗 ${esc(s.label)}</a>`).join("")
    : (p.sourceUrl ? `<a class="btn ghost small" href="${esc(p.sourceUrl)}" target="_blank" rel="noopener">🔗 Source</a>` : "");
  const userEditable = String(id).startsWith("U");
  $("#cardBody").innerHTML =
    `<div class="card-hero">
       <div class="card-head">
         <div class="ch-emoji">${p.emoji || "📍"}</div>
         <div><h2>${esc(p.name)}</h2><div class="ch-cat">${esc(p.categoryLabel || "")}${GROUP_CATS.has(p.category) && p.theme ? " · " + esc(p.theme) : ""}${p.region ? " · " + esc(p.region) : ""}</div></div>
       </div>
       ${statusBadge ? `<div class="card-badges">${statusBadge}</div>` : ""}
     </div>
     <div class="card-content">
       ${p.coeur ? `<div class="sel-banner">❤️ <b>Coup de cœur</b> — un des lieux principaux à voir du voyage</div>` : ""}
       ${p.selection ? `<div class="sel-banner">⭐ <b>Sélection</b>${p.selEtape ? " — " + esc(p.selEtape) : ""}${p.selWhy ? `<div class="sel-why">${esc(p.selWhy)}</div>` : ""}</div>` : ""}
       ${p.desc ? `<div class="card-desc">${md(p.desc)}</div>` : ""}
       <dl class="card-facts">${facts}</dl>
       ${(p.hours && p.hours.length) ? `<div class="hours-box"><div class="hours-title">🕒 Horaires (Google — à reconfirmer sur place)</div>${p.hours.map(h => `<div class="hours-line">${esc(h)}</div>`).join("")}<div class="hours-warn">⚠️ Horaires spéciaux possibles autour du Nouvel An.</div></div>` : ""}
       ${coordNote}
       <div class="status-row">
         <button data-st="fav" class="${st === "fav" ? "on" : ""}">❤️ Favori</button>
         <button data-st="want" class="${st === "want" ? "on" : ""}">✅ À faire</button>
         <button data-st="done" class="${st === "done" ? "on" : ""}">✔️ Visité</button>
         <button data-st="skip" class="${st === "skip" ? "on" : ""}">❌ Non</button>
       </div>
       <div class="card-actions">
         ${p.trailUrl ? `<a class="btn primary" href="${esc(p.trailUrl)}" target="_blank" rel="noopener">🥾 Ouvrir la trace (${esc(p.trailSite || "carte")})</a>` : ""}
         ${p.lat != null ? `<button class="btn ${p.trailUrl ? "" : "primary"}" id="goNav">🚗 ${p.trailUrl ? "Aller au départ (GPS)" : "Y aller (GPS)"}</button>` : ""}
         <a class="btn" href="${nav}" target="_blank" rel="noopener">🧭 Ouvrir dans Google Maps</a>
         <a class="btn" href="${gmaps}" target="_blank" rel="noopener">🗺️ Voir le repère</a>
         ${userEditable ? `<button class="btn small" id="editPlace">✏️ Modifier</button><button class="btn small" id="delPlace">🗑️ Supprimer</button>` : ""}
       </div>
       ${srcHtml ? `<div class="card-sources"><span class="cs-label">Sources :</span>${srcHtml}</div>` : ""}
     </div>`;
  $$("#cardBody .status-row button").forEach(b => b.addEventListener("click", () => setStatus(id, b.dataset.st)));
  const gb = $("#goNav"); if (gb) gb.addEventListener("click", () => { closeCard(); goTo({ lat: p.lat, lon: p.lon, name: p.name }); });
  if (userEditable) {
    $("#editPlace").addEventListener("click", () => openAddForm(p));
    $("#delPlace").addEventListener("click", () => deletePlace(id));
  }
  $("#placeCard").hidden = false;
  if (fromList && p.lat != null) map.flyTo({ center: [p.lon, p.lat], zoom: Math.max(map.getZoom(), 11) });
}
function closeCard() { $("#placeCard").hidden = true; }

/* ---------- Recherche : suggestions + aller au lieu sur la carte ---------- */
function hideSuggest() { const b = $("#searchSuggest"); if (b) { b.hidden = true; b.innerHTML = ""; } }
function buildSuggest(raw) {
  const box = $("#searchSuggest"); if (!box) return;
  const q = norm((raw || "").trim());
  if (q.length < 2) { hideSuggest(); return; }
  const places = PLACES.filter(p => !p.hidden && p.lat != null);
  // villes (table fiable) — priorité en tête
  const cityHits = Object.keys(CITY_COORDS).filter(c => norm(c).includes(q) && !/aéroport|contournement|journée/i.test(c));
  const seenCity = new Set();
  const cities = cityHits.filter(c => { const k = norm(c); if (seenCity.has(k)) return false; seenCity.add(k); return true; }).slice(0, 4);
  const regions = [...new Set(places.map(p => p.region).filter(Boolean))].filter(r => norm(r).includes(q)).slice(0, 2);
  const plHits = places.filter(p => norm(p.name).includes(q)).sort((a, b) => (b.interest || 0) - (a.interest || 0)).slice(0, 7);
  let html = "";
  cities.forEach(c => { html += `<button class="sg-row sg-region" data-city="${encodeURIComponent(c)}"><span class="sg-ic">🏙️</span><span class="sg-tx"><b>${esc(c)}</b><small>Ville / étape — aller sur la carte</small></span></button>`; });
  regions.forEach(r => { html += `<button class="sg-row sg-region" data-region="${encodeURIComponent(r)}"><span class="sg-ic">📍</span><span class="sg-tx"><b>${esc(r)}</b><small>Secteur / région — voir la zone</small></span></button>`; });
  plHits.forEach(p => { html += `<button class="sg-row" data-id="${p.id}"><span class="sg-ic">${p.emoji || "📍"}</span><span class="sg-tx"><b>${esc(p.name)}</b><small>${esc(p.categoryLabel || "")}${p.region ? " · " + esc(p.region) : ""}</small></span></button>`; });
  if (!html) html = `<div class="sg-empty">Aucun lieu trouvé pour « ${esc(raw)} »</div>`;
  box.innerHTML = html; box.hidden = false;
  box.querySelectorAll(".sg-row").forEach(b => b.addEventListener("mousedown", (ev) => {
    ev.preventDefault();
    if (b.dataset.id) goToPlace(b.dataset.id);
    else if (b.dataset.city) goToCity(decodeURIComponent(b.dataset.city));
    else if (b.dataset.region) goToRegion(decodeURIComponent(b.dataset.region));
  }));
}
function goToCity(name) {
  hideSuggest();
  const c = CITY_COORDS[name]; if (!c) return;
  const sb = $("#searchBox"); if (sb) sb.value = name;
  filters.query = "";
  if (currentDay !== "all") selectDay("all");
  refresh();
  map.flyTo({ center: [c[1], c[0]], zoom: 12, essential: true });
  // ouvre la fiche si un lieu porte exactement ce nom
  const exact = PLACES.find(x => !x.hidden && x.lat != null && norm(x.name) === norm(name));
  if (exact) openCard(exact.id); else toast("Sur la carte : " + name);
}
function ensureVisibleDay(p) {
  if (currentDay !== "all") {
    const dn = Number(currentDay);
    const inDay = (p.days || []).includes(dn) || (p.days || []).includes(dn + 100);
    if (!inDay) selectDay("all");
  }
}
function goToPlace(id) {
  const p = byId[id]; if (!p || p.lat == null) return;
  hideSuggest();
  const sb = $("#searchBox"); if (sb) sb.value = p.name;
  filters.query = "";          // ne pas masquer les autres repères
  ensureVisibleDay(p);
  refresh();
  map.flyTo({ center: [p.lon, p.lat], zoom: 13, essential: true });
  openCard(id);
}
function goToRegion(region) {
  hideSuggest();
  const sb = $("#searchBox"); if (sb) sb.value = region;
  filters.query = "";
  if (currentDay !== "all") selectDay("all");
  refresh();
  const pts = PLACES.filter(p => !p.hidden && p.lat != null && p.region === region);
  if (!pts.length) return;
  let minLon = 180, maxLon = -180, minLat = 90, maxLat = -90;
  pts.forEach(p => { minLon = Math.min(minLon, p.lon); maxLon = Math.max(maxLon, p.lon); minLat = Math.min(minLat, p.lat); maxLat = Math.max(maxLat, p.lat); });
  if (minLon === maxLon && minLat === maxLat) map.flyTo({ center: [minLon, minLat], zoom: 12, essential: true });
  else map.fitBounds([[minLon, minLat], [maxLon, maxLat]], { padding: 60, maxZoom: 12, duration: 800 });
  toast(pts.length + " lieu(x) dans « " + region + " »");
}

/* ---------- Statuts personnels ---------- */
function setStatus(id, st) {
  if (statuses[id] === st) delete statuses[id]; else statuses[id] = st;
  LS.set(KEY_STATUS, statuses);
  openCard(id); refresh();
}
function cycleStatus(id) {
  const order = [undefined, "fav", "want", "done", "skip"];
  const cur = statuses[id]; const i = order.indexOf(cur);
  const next = order[(i + 1) % order.length];
  if (next === undefined) delete statuses[id]; else statuses[id] = next;
  LS.set(KEY_STATUS, statuses); refresh();
}

/* ---------- Sélecteur de journées ---------- */
function todayDayNum() {
  const now = new Date();
  const start = new Date("2026-12-26T00:00:00");
  const diff = Math.floor((now - start) / 86400000) + 1;
  return (diff >= 1 && diff <= 10) ? diff : null;
}
function buildDayNav() {
  const box = $("#dayPills"); box.innerHTML = "";
  const tnum = todayDayNum();
  const all = el("button", "day-pill" + (currentDay === "all" ? " active" : ""), `🗺️ Tous`);
  if (currentDay === "all") all.style.background = "#C1440E";
  all.addEventListener("click", () => selectDay("all"));
  box.appendChild(all);
  let dividerDone = false;
  DATA.days.forEach(d => {
    if (d.optionB && !dividerDone) { box.appendChild(el("span", "day-divider", "· Option B (Fès) ›")); dividerDone = true; }
    const lbl = d.optionB ? ("J" + (d.num - 100) + "ᴮ") : ("J" + d.num);
    const b = el("button", "day-pill" + (d.optionB ? " pill-b" : "") + (currentDay === d.num ? " active" : "") + (tnum === d.num ? " today-flag" : ""),
      `<span class="dot" style="background:${d.color}"></span> ${lbl}`);
    if (currentDay === d.num) b.style.background = d.color;
    b.title = d.label;
    b.addEventListener("click", () => selectDay(d.num));
    box.appendChild(b);
  });
}
function selectDay(day) {
  currentDay = day;
  buildDayNav();
  renderDaySummary();
  refresh();
  // zoom auto
  fitToDay(day);
  if (window.innerWidth < 900 && day !== "all") setSheet("half");
}
function fitToDay(day) {
  let coords = [];
  if (day === "all") {
    PLACES.forEach(p => { if (p.lat != null) coords.push([p.lon, p.lat]); });
  } else {
    DATA.routes.features.filter(f => f.properties.day === Number(day)).forEach(r => { coords = coords.concat(r.geometry.coordinates); });
    PLACES.filter(p => p.days && p.days.includes(Number(day)) && p.lat != null).forEach(p => coords.push([p.lon, p.lat]));
  }
  if (!coords.length) return;
  const b = coords.reduce((bb, c) => bb.extend(c), new maplibregl.LngLatBounds(coords[0], coords[0]));
  map.fitBounds(b, { padding: { top: 60, bottom: window.innerWidth < 900 ? 240 : 60, left: 40, right: 40 }, maxZoom: 12, duration: 700 });
}

/* ---------- Panneau (bottom sheet) ---------- */
function setSheet(state) { const p = $("#panel"); p.classList.remove("peek", "half", "full"); p.classList.add(state); }
(function initSheetDrag() {
  const handle = $("#sheetHandle"), panel = $("#panel");
  let startY = 0, startH = 0, dragging = false, moved = false;
  const vh = () => window.innerHeight;
  const heights = () => ({ peek: vh() * 0.28, half: vh() * 0.56, full: vh() - 106 });
  handle.addEventListener("pointerdown", (e) => {
    if (window.innerWidth >= 900) return;
    dragging = true; moved = false; startY = e.clientY; startH = panel.offsetHeight;
    panel.classList.add("dragging");
    try { handle.setPointerCapture(e.pointerId); } catch (x) {}
  });
  handle.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const dy = startY - e.clientY;
    if (Math.abs(dy) > 4) moved = true;
    let h = Math.max(vh() * 0.12, Math.min(heights().full, startH + dy));
    panel.style.height = h + "px";
  });
  function end() {
    if (!dragging) return; dragging = false; panel.classList.remove("dragging");
    if (!moved) { // simple appui -> cycle
      panel.style.height = "";
      const next = panel.classList.contains("peek") ? "half" : panel.classList.contains("half") ? "full" : "peek";
      setSheet(next); return;
    }
    const h = panel.offsetHeight, H = heights();
    const opts = [["peek", H.peek], ["half", H.half], ["full", H.full]];
    opts.sort((a, b) => Math.abs(a[1] - h) - Math.abs(b[1] - h));
    panel.style.height = ""; setSheet(opts[0][0]);
  }
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
})();
$$("#panelTabs button").forEach(b => b.addEventListener("click", () => {
  $$("#panelTabs button").forEach(x => x.classList.remove("active")); b.classList.add("active");
  $$(".tabpane").forEach(t => t.hidden = true);
  $("#tab-" + b.dataset.tab).hidden = false;
  if (window.innerWidth < 900 && $("#panel").classList.contains("peek")) setSheet("half");
}));

/* ---------- Filtres (drawer) ---------- */
function buildFilters() {
  const body = $("#filtersBody"); body.innerHTML = "";
  // catégories présentes
  const cats = {};
  PLACES.forEach(p => { cats[p.category] = (cats[p.category] || 0) + 1; });
  const g1 = el("div", "filter-group"); g1.appendChild(el("h5", null, "Catégories"));
  const grid = el("div", "cat-grid");
  Object.keys(cats).sort((a, b) => cats[b] - cats[a]).forEach(c => {
    const info = DATA.categories[c] || { emoji: "📍", label: c };
    const on = !filters.cats || filters.cats.has(c);
    const t = el("button", "cat-toggle" + (on ? "" : " off"), `<span class="c-emoji">${info.emoji}</span> ${esc(info.label)} <span class="c-n">${cats[c]}</span>`);
    t.dataset.cat = c;
    t.addEventListener("click", () => {
      if (!filters.cats) filters.cats = new Set(Object.keys(cats));
      if (filters.cats.has(c)) filters.cats.delete(c); else filters.cats.add(c);
      t.classList.toggle("off");
      liveApply();
    });
    grid.appendChild(t);
  });
  g1.appendChild(grid); body.appendChild(g1);
  // intérêt
  const g2 = el("div", "filter-group"); g2.appendChild(el("h5", null, "Intérêt minimum"));
  const seg2 = el("div", "seg");
  [[0, "Tous"], [3, "★3+"], [4, "★4+"], [5, "★5"]].forEach(([v, lbl]) => {
    const b = el("button", filters.minInterest === v ? "on" : "", lbl);
    b.addEventListener("click", () => { filters.minInterest = v; $$(".seg button", seg2).forEach(x => x.classList.remove("on")); b.classList.add("on"); liveApply(); });
    seg2.appendChild(b);
  });
  g2.appendChild(seg2); body.appendChild(g2);
  // détour
  const g3 = el("div", "filter-group"); g3.appendChild(el("h5", null, "Détour"));
  const seg3 = el("div", "seg");
  [["all", "Tous"], ["sur_la_route", "Sur la route"], ["petit_detour", "≤15 min"], ["detour_interessant", "15–30 min"]].forEach(([v, lbl]) => {
    const b = el("button", filters.detour === v ? "on" : "", lbl);
    b.addEventListener("click", () => { filters.detour = v; $$(".seg button", seg3).forEach(x => x.classList.remove("on")); b.classList.add("on"); liveApply(); });
    seg3.appendChild(b);
  });
  g3.appendChild(seg3); body.appendChild(g3);
  // fiabilité
  const g4 = el("div", "filter-group"); g4.appendChild(el("h5", null, "Fiabilité de l'information"));
  const seg4 = el("div", "seg");
  [["all", "Toutes"], ["verifie", "✅ Documenté"], ["a_reconfirmer", "🟡 À confirmer"], ["incertain", "⚠️ Incertain"]].forEach(([v, lbl]) => {
    const b = el("button", filters.status === v ? "on" : "", lbl);
    b.addEventListener("click", () => { filters.status = v; $$(".seg button", seg4).forEach(x => x.classList.remove("on")); b.classList.add("on"); liveApply(); });
    seg4.appendChild(b);
  });
  g4.appendChild(seg4); body.appendChild(g4);
  // favoris
  const g5 = el("div", "filter-group");
  const sw = el("div", "switch-row", `<span>❤️ Mes favoris / à faire seulement</span>`);
  const cb = el("input"); cb.type = "checkbox"; cb.checked = filters.favOnly;
  cb.addEventListener("change", () => { filters.favOnly = cb.checked; liveApply(); });
  sw.appendChild(cb); g5.appendChild(sw); body.appendChild(g5);
  // sélection de lieux par nuit
  const g6 = el("div", "filter-group");
  const sw2 = el("div", "switch-row", `<span>⭐ Sélection (lieux clés par nuit)</span>`);
  const cb2 = el("input"); cb2.type = "checkbox"; cb2.checked = filters.selOnly;
  cb2.addEventListener("change", () => { filters.selOnly = cb2.checked; liveApply(); });
  sw2.appendChild(cb2); g6.appendChild(sw2); body.appendChild(g6);
}
function liveApply() { refresh(); }
function updateFilterBadge() {
  let n = 0;
  if (filters.cats) { const total = new Set(PLACES.map(p => p.category)).size; if (filters.cats.size < total) n++; }
  if (filters.minInterest) n++;
  if (filters.detour !== "all") n++;
  if (filters.status !== "all") n++;
  if (filters.favOnly) n++;
  if (filters.selOnly) n++;
  if (filters.around) n++;
  if (filters.maxVisitMin != null) n++;
  const b = $("#filterCount"); b.hidden = n === 0; b.textContent = n;
}

/* ---------- Position (GPS via le contrôle MapLibre, repli centre carte) ---------- */
function resolvePosition(onDone) {
  if (userPos && Date.now() - (userPos.t || 0) < 120000) return onDone(userPos, "gps");
  if (!geoSupported()) { const c = map.getCenter(); return onDone({ lat: c.lat, lon: c.lng }, "map"); }
  toast("Recherche de votre position…");
  pendingPos = onDone;
  startTracking({ center: false });
  setTimeout(() => {
    if (pendingPos === onDone) { pendingPos = null; const c = map.getCenter(); toast("Position GPS indisponible : centre de la carte utilisé."); onDone({ lat: c.lat, lon: c.lng }, "map"); }
  }, 12000);
}

/* ---------- Autour de moi ---------- */
function aroundMe() {
  openModal("📍 Autour de moi", `
    <p class="help">Choisissez un rayon. L'application utilise votre position GPS si elle est disponible, sinon le centre de la carte actuellement affichée.</p>
    <div class="seg" id="radiusSeg">
      <button data-km="5">5 km</button><button data-km="10">10 km</button>
      <button data-km="25">25 km</button><button data-km="50">50 km</button>
      <button data-km="0">Retirer le filtre</button>
    </div>`);
  $$("#radiusSeg button").forEach(b => b.addEventListener("click", () => {
    const km = Number(b.dataset.km);
    if (!km) { filters.around = null; closeModal(); refresh(); toast("Filtre « autour de moi » retiré"); return; }
    closeModal();
    resolvePosition((pos, src) => {
      filters.around = { lat: pos.lat, lon: pos.lon, km };
      refresh();
      map.flyTo({ center: [pos.lon, pos.lat], zoom: km <= 10 ? 12 : km <= 25 ? 10.5 : 9 });
      const n = visiblePlaces().length;
      toast(n + " lieu(x) dans " + km + " km" + (src === "map" ? " (centre de la carte)" : ""));
      if (window.innerWidth < 900) setSheet("half");
    });
  }));
}

/* ---------- Que faire maintenant ? ---------- */
function whatNow() {
  openModal("🎯 Que faire maintenant ?", `
    <p class="help">Choisissez le temps dont vous disposez. L'application propose des lieux compatibles proches de la zone actuellement affichée${userPos ? " ou de votre position" : ""}.</p>
    <div class="seg" id="timeSeg">
      <button data-min="30">30 min</button><button data-min="60">1 heure</button>
      <button data-min="120">2 heures</button><button data-min="300">Demi-journée</button>
    </div>
    <p class="help" style="margin-top:10px">Basé sur les champs durée, détour, catégorie et intérêt. C'est une aide simple, pas une optimisation parfaite.</p>`);
  $$("#timeSeg button").forEach(b => b.addEventListener("click", () => {
    const mn = Number(b.dataset.min);
    filters.maxVisitMin = mn;
    closeModal();
    // centre = position GPS si dispo sinon centre carte
    const c = userPos ? [userPos.lon, userPos.lat] : [map.getCenter().lng, map.getCenter().lat];
    const cand = PLACES.filter(p => p.lat != null && p.category !== "vigilance" && p.category !== "hebergement")
      .filter(p => { const v = durationToMin(p.duree); return v == null || v <= mn; })
      .map(p => ({ p, d: haversine(c[1], c[0], p.lat, p.lon) }))
      .filter(x => x.d < 60)
      .sort((a, b) => (b.p.interest || 0) - (a.p.interest || 0) || a.d - b.d)
      .slice(0, 12);
    refresh();
    setSheet("half");
    $$("#panelTabs button").forEach(x => x.classList.remove("active")); $("#panelTabs button[data-tab=list]").classList.add("active");
    $$(".tabpane").forEach(t => t.hidden = true); $("#tab-list").hidden = false;
    if (cand.length) { toast(cand.length + " idées pour " + (mn >= 300 ? "une demi-journée" : mn >= 60 ? mn / 60 + " h" : mn + " min")); openCard(cand[0].p.id, true); }
    else toast("Aucune idée trouvée dans la zone affichée — dézoomez un peu.");
  }));
}
function clearWhatNow() { if (filters.maxVisitMin != null) { filters.maxVisitMin = null; refresh(); } }

/* ---------- Aujourd'hui ---------- */
function goToday() {
  const n = todayDayNum();
  if (n) { selectDay(n); toast("Aujourd'hui : Jour " + n); }
  else {
    openModal("📅 Aujourd'hui", `<p class="help">La date actuelle n'est pas comprise dans le voyage (26 déc. 2026 → 4 janv. 2027). Choisissez une journée :</p>
      <div class="seg" id="pickDay">${DATA.days.map(d => `<button data-d="${d.num}">J${d.num}</button>`).join("")}</div>`);
    $$("#pickDay button").forEach(b => b.addEventListener("click", () => { closeModal(); selectDay(Number(b.dataset.d)); }));
  }
}

/* ---------- Géolocalisation ---------- */
function locate() { onLocateButton(); }

/* ---------- Ma position en direct (point bleu) ----------
   - suivi continu avec watchPosition (GPS haute précision) dès le premier appui sur le bouton,
     ou automatiquement à l'ouverture si l'autorisation a déjà été donnée ;
   - la carte ne suit PAS la position : elle ne se recentre que sur demande (bouton) ;
   - cercle de précision en mètres ; point grisé si la dernière position date de plus d'une minute. */
let geoWatchId = null;
let geoState = "off";          // off | searching | ok | denied | error
let geoCenterOnNextFix = false;
let geoLastFix = null;         // {lat, lon, acc, t}
let geoStaleTimer = null;
function geoSupported() { return !!(navigator.geolocation && window.isSecureContext !== false); }
function circlePolygon(lon, lat, radiusM, n = 64) {
  const ring = [], dLat = radiusM / 110540, dLon = radiusM / (111320 * Math.cos(lat * Math.PI / 180));
  for (let i = 0; i <= n; i++) { const a = (i / n) * 2 * Math.PI; ring.push([lon + dLon * Math.cos(a), lat + dLat * Math.sin(a)]); }
  return { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [ring] } };
}
function addMyLocationLayers() {
  if (map.getSource("me")) return;
  map.addSource("me", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  map.addSource("me-acc", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  map.addLayer({ id: "me-acc-fill", type: "fill", source: "me-acc", paint: { "fill-color": "#1A73E8", "fill-opacity": 0.13 } });
  map.addLayer({ id: "me-acc-line", type: "line", source: "me-acc", paint: { "line-color": "#1A73E8", "line-opacity": 0.45, "line-width": 1.2 } });
  map.addLayer({ id: "me-halo", type: "circle", source: "me",
    paint: { "circle-radius": 13, "circle-color": ["case", ["get", "stale"], "#8A8F98", "#1A73E8"], "circle-opacity": 0.2, "circle-pitch-alignment": "map" } });
  map.addLayer({ id: "me-dot", type: "circle", source: "me",
    paint: { "circle-radius": 7.5, "circle-color": ["case", ["get", "stale"], "#8A8F98", "#1A73E8"],
             "circle-stroke-color": "#ffffff", "circle-stroke-width": 3, "circle-pitch-alignment": "map" } });
  if (geoLastFix) drawMyLocation();
}
function drawMyLocation() {
  if (!map || !map.getSource("me") || !geoLastFix) return;
  const f = geoLastFix, stale = Date.now() - f.t > 60000;
  map.getSource("me").setData({ type: "FeatureCollection", features: [
    { type: "Feature", properties: { stale }, geometry: { type: "Point", coordinates: [f.lon, f.lat] } }] });
  map.getSource("me-acc").setData({ type: "FeatureCollection",
    features: f.acc ? [circlePolygon(f.lon, f.lat, Math.min(f.acc, 20000))] : [] });
}
function setGeoState(st) {
  geoState = st;
  const b = $("#btnLocate"); if (!b) return;
  b.classList.toggle("searching", st === "searching");
  b.classList.toggle("tracking", st === "ok");
  b.classList.toggle("geo-error", st === "denied" || st === "error");
  b.title = st === "ok" ? "Recentrer la carte sur ma position" : st === "searching" ? "Recherche de la position…" : "Afficher ma position";
  b.setAttribute("aria-label", b.title);
}
function flyToMe() {
  if (!geoLastFix) return;
  map.flyTo({ center: [geoLastFix.lon, geoLastFix.lat], zoom: Math.max(map.getZoom(), 14), essential: true, duration: 900 });
  if (window.innerWidth < 900 && typeof setSheet === "function") setSheet("peek");
}
function onGeoSuccess(pos) {
  const c = pos.coords, first = !geoLastFix;
  geoLastFix = { lat: c.latitude, lon: c.longitude, acc: c.accuracy, t: Date.now() };
  userPos = { lat: c.latitude, lon: c.longitude, t: geoLastFix.t };
  drawMyLocation();
  if (geoState !== "ok") setGeoState("ok");
  if (geoCenterOnNextFix) { geoCenterOnNextFix = false; flyToMe(); }
  if (first) toast(`📍 Position trouvée (précision ± ${Math.round(c.accuracy)} m)`);
  if (pendingPos) { const cb = pendingPos; pendingPos = null; cb(userPos, "gps"); }
  geoWaiters.splice(0).forEach(w => w.resolve(geoLastFix));
  if (navState) navOnFix(pos.coords);
}
function onGeoError(err) {
  if (err.code === 1) {            // PERMISSION_DENIED : on arrête le suivi
    stopTracking(); setGeoState("denied");
    geoWaiters.splice(0).forEach(w => w.reject(Object.assign(new Error("denied"), { code: 1 })));
    showGeoHelp("denied");
  } else if (!geoLastFix) {         // POSITION_UNAVAILABLE ou TIMEOUT sans aucune position : le suivi continue
    setGeoState("error");
    toast(err.code === 3 ? "⏳ Le GPS met du temps à répondre… restez à découvert, la recherche continue."
                         : "📡 Position introuvable pour l'instant : vérifiez que la localisation du téléphone est activée.", 5000);
  }
  if (pendingPos) { const cb = pendingPos; pendingPos = null; const c = map.getCenter(); toast("Position GPS indisponible : centre de la carte utilisé."); cb({ lat: c.lat, lon: c.lng }, "map"); }
}
function startTracking({ center }) {
  if (!geoSupported()) { setGeoState("error"); showGeoHelp("unsupported"); return; }
  if (center) geoCenterOnNextFix = true;
  if (geoWatchId != null) return;
  if (!geoLastFix) setGeoState("searching");
  geoWatchId = navigator.geolocation.watchPosition(onGeoSuccess, onGeoError,
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
  if (!geoStaleTimer) geoStaleTimer = setInterval(drawMyLocation, 15000);
}
function stopTracking() {
  if (geoWatchId != null) { navigator.geolocation.clearWatch(geoWatchId); geoWatchId = null; }
}
function onLocateButton() {
  if (geoState === "ok" && geoLastFix) { flyToMe(); return; }   // déjà localisé : simple recentrage
  if (geoState === "denied") { stopTracking(); }                   // nouvel essai après un refus
  startTracking({ center: true });
}
function showGeoHelp(kind) {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const android = /Android/.test(navigator.userAgent);
  const iosSteps = `<p><b>Sur iPhone :</b></p><ol>
      <li>Réglages › Confidentialité et sécurité › Service de localisation : <b>activé</b>.</li>
      <li>Dans la même liste, <b>Safari</b> (ou « Sites web Safari ») : <b>Lorsque l'app est active</b>, et <b>Position exacte</b> activée.</li>
      <li>Dans Safari, touchez <b>aA</b> (ou l'icône à gauche de l'adresse) › Réglages du site web › Localisation : <b>Autoriser</b>.</li>
      <li>Revenez ici et touchez à nouveau le bouton 📍.</li></ol>`;
  const androidSteps = `<p><b>Sur Android (Chrome) :</b></p><ol>
      <li>Activez la <b>Localisation</b> du téléphone (volet des réglages rapides).</li>
      <li>Touchez l'icône à gauche de l'adresse › Autorisations › <b>Position</b> : <b>Autoriser</b>.</li>
      <li>Vérifiez aussi Paramètres › Applis › Chrome › Autorisations › Position : <b>Autoriser seulement si l'appli est en cours d'utilisation</b>, avec « Utiliser la position exacte ».</li>
      <li>Revenez ici et touchez à nouveau le bouton 📍.</li></ol>`;
  const steps = ios ? iosSteps : android ? androidSteps : iosSteps + androidSteps;
  if (kind === "unsupported") {
    openModal("📍 Position non disponible", `<p class="help">Ce navigateur ne permet pas la localisation sur cette page${window.isSecureContext === false ? " (la page doit être ouverte en <b>https://</b>)" : ""}. Ouvrez le site dans Safari (iPhone) ou Chrome (Android).</p>`);
    return;
  }
  openModal("📍 Localisation refusée", `
    <p class="help">Le navigateur n'a pas l'autorisation d'utiliser votre position, donc le point bleu ne peut pas s'afficher. Le reste de la carte fonctionne normalement.</p>
    ${steps}
    <p class="help">La position est utilisée seulement sur votre téléphone, pour afficher le point bleu : elle n'est envoyée nulle part.</p>`);
}
// au retour dans l'appli (iPhone : le suivi est suspendu en arrière-plan), on relance proprement le suivi
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || geoWatchId == null) return;
  stopTracking(); startTracking({ center: false });
});

/* =====================================================================
   GPS : itinéraire « Y aller » et guidage, hors-ligne (moteur nav.js)
   ===================================================================== */
const NAV_URL = "data/nav-graph.bin.gz", NAV_META_URL = "data/nav-graph.json", NAV_CACHE = "rtm-nav";
let navState = null;               // guidage en cours
let navGraphPromise = null;        // graphe chargé (une seule fois)
const geoWaiters = [];             // attentes d'une position GPS
let wakeLock = null;

function fmtDist(m) {
  if (m < 100) return `${Math.max(5, Math.round(m / 5) * 5)} m`;
  if (m < 1000) return `${Math.round(m / 10) * 10} m`;
  if (m < 10000) return `${(m / 1000).toFixed(1).replace(".", ",")} km`;
  return `${Math.round(m / 1000)} km`;
}
function fmtDur(s) {
  const mn = Math.round(s / 60);
  if (mn < 60) return `${Math.max(1, mn)} min`;
  return `${Math.floor(mn / 60)} h ${String(mn % 60).padStart(2, "0")}`;
}
function sayDur(s) {
  const mn = Math.max(1, Math.round(s / 60)), h = Math.floor(mn / 60), r = mn % 60;
  if (!h) return `${mn} minutes`;
  return `${h} heure${h > 1 ? "s" : ""}${r ? " " + r : ""}`;
}
function sayDist(m) {
  if (m >= 950) { const km = Math.round(m / 500) / 2; return `${String(km).replace(".", ",")} kilomètre${km >= 2 ? "s" : ""}`; }
  return `${Math.round(m / 50) * 50 || 50} mètres`;
}

/* ---------- données hors-ligne ---------- */
async function navCachedResponse() {
  try { const c = await caches.open(NAV_CACHE); return await c.match(NAV_URL); } catch (e) { return null; }
}
function getGraph() {
  if (!navGraphPromise) navGraphPromise = (async () => {
    const res = await navCachedResponse();
    if (!res) return null;
    let buf = await res.arrayBuffer();
    const head = new Uint8Array(buf, 0, 2);
    if (head[0] === 0x1f && head[1] === 0x8b) {
      if (typeof DecompressionStream === "undefined") throw new Error("Ce navigateur est trop ancien pour le GPS hors-ligne (iOS 16.4 ou Android récent nécessaire).");
      buf = await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    }
    return RTMNav.parseGraph(buf);
  })().catch(e => { navGraphPromise = null; throw e; });
  return navGraphPromise;
}
async function downloadNavData(statusEl) {
  const set = (h) => { if (statusEl) statusEl.innerHTML = h; };
  set("Téléchargement des données GPS…");
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) {}
  let meta = null;
  try { meta = await (await fetch(NAV_META_URL, { cache: "reload" })).json(); } catch (e) {}
  const res = await fetch(NAV_URL, { cache: "reload" });
  if (!res.ok) throw new Error("téléchargement impossible (" + res.status + ")");
  const total = +(res.headers.get("content-length") || (meta && meta.gzBytes) || 0);
  const reader = res.body.getReader(); const chunks = []; let got = 0;
  while (true) {
    const { done, value } = await reader.read(); if (done) break;
    chunks.push(value); got += value.length;
    if (total) set(`Téléchargement des données GPS… <b>${Math.round(got / total * 100)} %</b>`);
  }
  const blob = new Blob(chunks, { type: "application/octet-stream" });
  const c = await caches.open(NAV_CACHE);
  await c.put(NAV_URL, new Response(blob, { headers: { "Content-Type": "application/octet-stream" } }));
  navGraphPromise = null;
  const g = await getGraph();                         // vérifie que le fichier est lisible
  prefs.navData = { built: meta && meta.built, bytes: blob.size, at: new Date().toISOString(), nodes: g.N };
  LS.set(KEY_PREFS, prefs);
  set(`✅ <b>Données GPS prêtes</b> (${(blob.size / 1048576).toFixed(1).replace(".", ",")} Mo, routes OpenStreetMap${meta && meta.built ? " du " + new Date(meta.built).toLocaleDateString("fr-FR") : ""}).`);
}
// carte détaillée (zooms 13–14) le long des tracés et autour des lieux
function corridorTileList() {
  const lon2x = (lon, z) => Math.floor((lon + 180) / 360 * 2 ** z);
  const lat2y = (lat, z) => { const r = lat * Math.PI / 180; return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 2 ** z); };
  const set = new Set();
  const addAround = (lon, lat, z, ring) => { const x = lon2x(lon, z), y = lat2y(lat, z); for (let dx = -ring; dx <= ring; dx++) for (let dy = -ring; dy <= ring; dy++) set.add(`${z}/${y + dy}/${x + dx}`); };
  DATA.routes.features.forEach(f => {
    const c = f.geometry.coordinates;
    for (let i = 0; i < c.length; i++) {
      const [lo, la] = c[i]; addAround(lo, la, 13, 1); addAround(lo, la, 14, 1);
      if (i > 0) {   // points intermédiaires sur les longs segments
        const [lo0, la0] = c[i - 1], d = RTMNav.hav(la0, lo0, la, lo), n = Math.floor(d / 800);
        for (let k = 1; k < n; k++) { const t = k / n; addAround(lo0 + (lo - lo0) * t, la0 + (la - la0) * t, 14, 1); addAround(lo0 + (lo - lo0) * t, la0 + (la - la0) * t, 13, 1); }
      }
    }
  });
  PLACES.forEach(p => { if (p.lat != null && !p.hidden) { addAround(p.lon, p.lat, 13, 1); addAround(p.lon, p.lat, 14, 1); } });
  return [...set].map(k => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/${k}`);
}
async function downloadTileList(urls, statusEl, label) {
  const total = urls.length; let done = 0, ok = 0, idx = 0;
  const upd = () => { if (statusEl) statusEl.innerHTML = `${label}… <b>${done} / ${total}</b> tuiles`; };
  upd();
  async function worker() {
    while (idx < urls.length) {
      const u = urls[idx++];
      try { await fetch(u, { mode: "no-cors" }); ok++; } catch (e) {}
      done++; if (done % 25 === 0) upd();
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  return ok;
}

/* ---------- position de départ ---------- */
function waitForFix(timeoutMs = 20000) {
  if (geoLastFix && Date.now() - geoLastFix.t < 30000) return Promise.resolve(geoLastFix);
  return new Promise((resolve, reject) => {
    const w = { resolve, reject }; geoWaiters.push(w);
    startTracking({ center: false });
    // téléphone immobile : le suivi peut rester muet, on demande donc une position explicitement
    try { navigator.geolocation.getCurrentPosition(onGeoSuccess, () => {}, { enableHighAccuracy: true, maximumAge: 15000, timeout: timeoutMs }); } catch (e) {}
    setTimeout(() => {
      const i = geoWaiters.indexOf(w); if (i < 0) return;
      geoWaiters.splice(i, 1);
      if (geoLastFix && Date.now() - geoLastFix.t < 300000) resolve(geoLastFix);   // dernière position connue (< 5 min)
      else reject(Object.assign(new Error("timeout"), { code: 3 }));
    }, timeoutMs);
  });
}

/* ---------- calcul ---------- */
async function computeRoute(from, to) {
  let g = null, offlineErr = null;
  try { g = await getGraph(); } catch (e) { offlineErr = e; }
  if (g) {
    try { return RTMNav.route(g, from, to); } catch (e) { offlineErr = e; }
  }
  if (navigator.onLine) {
    const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 15000);
    try { return await RTMNav.osrmRoute(from, to, ctl.signal); }
    catch (e) { if (!offlineErr) offlineErr = e; }
    finally { clearTimeout(tm); }
  }
  if (!g && !offlineErr) throw new Error("Pas de réseau et les données GPS hors-ligne ne sont pas téléchargées. Avant de partir : ⚙️ › « Préparer le voyage hors-ligne ».");
  throw offlineErr || new Error("Itinéraire impossible à calculer.");
}

async function goTo(dest) {
  if (navState) stopNav(true);
  primeSpeech();
  toast("📍 Recherche de votre position…", 25000);
  let fix;
  try { fix = await waitForFix(); }
  catch (e) {
    if (e.code === 1) { toast("Localisation refusée", 1500); showGeoHelp("denied"); }
    else toast("📡 Position GPS introuvable pour l'instant. Réessayez à découvert, localisation du téléphone activée.", 5000);
    return;
  }
  toast("🧭 Calcul de l'itinéraire…", 20000);
  let rt;
  try { rt = await computeRoute({ lat: fix.lat, lon: fix.lon }, dest); }
  catch (e) {
    toast("", 1);
    openModal("🚗 Itinéraire impossible", `<p class="help">${esc(e.message)}</p>
      <p class="help">Vous pouvez aussi ouvrir la destination dans une appli GPS :</p>
      <div class="card-actions"><a class="btn" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=${dest.lat},${dest.lon}&travelmode=driving">🧭 Google Maps</a></div>`);
    return;
  }
  startNav(dest, rt);
}

/* ---------- guidage ---------- */
function addNavLayers() {
  if (map.getSource("nav-route")) return;
  map.addSource("nav-route", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  map.addSource("nav-dest", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  const before = map.getLayer("clusters-halo") ? "clusters-halo" : undefined;
  map.addLayer({ id: "nav-route-casing", type: "line", source: "nav-route", layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#0B4FA8", "line-width": ["interpolate", ["linear"], ["zoom"], 6, 6, 14, 12, 17, 18] } }, before);
  map.addLayer({ id: "nav-route-line", type: "line", source: "nav-route", layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#2F80ED", "line-width": ["interpolate", ["linear"], ["zoom"], 6, 3.5, 14, 8, 17, 13] } }, before);
  map.addLayer({ id: "nav-dest", type: "circle", source: "nav-dest",
    paint: { "circle-radius": 9, "circle-color": "#E23E57", "circle-stroke-color": "#fff", "circle-stroke-width": 3 } });
}
function drawNavRoute(rt, dest) {
  map.getSource("nav-route").setData({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: rt.coords } });
  map.getSource("nav-dest").setData({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [dest.lon, dest.lat] } });
}
function clearNavRoute() {
  const e = { type: "FeatureCollection", features: [] };
  if (map.getSource("nav-route")) { map.getSource("nav-route").setData(e); map.getSource("nav-dest").setData(e); }
}
const ARROW_ANGLE = { "straight": 0, "slight right": 45, "right": 90, "sharp right": 135, "uturn": 180, "sharp left": -135, "left": -90, "slight left": -45 };
function arrowHtml(m) {
  if (!m) return "";
  if (m.type === "arrive") return `<span class="nb-flag">🏁</span>`;
  if (m.type === "roundabout") return `<span class="nb-round">⟳<small>${m.exit || ""}</small></span>`;
  const ang = m.type === "depart" || m.type === "continue" ? 0 : (ARROW_ANGLE[m.modifier] || 0);
  return `<svg viewBox="0 0 24 24" width="44" height="44" style="transform:rotate(${ang}deg)"><path d="M12 3l7 8h-4.5v10h-5V11H5z" fill="#fff"/></svg>`;
}
function startNav(dest, rt) {
  navState = { dest, rt, hint: 0, follow: true, offCount: 0, lastReroute: Date.now(), spoken: new Set(), arrived: false, lastFix: null };
  closeCard(); closeModal(); if (popup) popup.remove();
  document.body.classList.add("nav-on");
  $("#navBanner").hidden = false; $("#navBar").hidden = false; $("#nvRecenter").hidden = true;
  setTimeout(() => map.resize(), 50);
  drawNavRoute(rt, dest);
  if (!navigator.onLine && map.getMaxZoom() > 14) { navState.prevMaxZoom = map.getMaxZoom(); map.setMaxZoom(14); }
  keepScreenOn();
  const src = rt.source === "offline" ? "hors-ligne" : "en ligne";
  toast(`🚗 ${fmtDist(rt.distance)} · ${fmtDur(rt.duration)} (calcul ${src})${rt.endGap > 60 ? ` — fin à ${fmtDist(rt.endGap)} de la destination, hors route` : ""}`, 4500);
  say(`Itinéraire calculé : ${sayDist(rt.distance)}, environ ${sayDur(rt.duration)}. ${rt.maneuvers[0] ? rt.maneuvers[0].text : ""}`);
  if (geoLastFix) navOnFix({ latitude: geoLastFix.lat, longitude: geoLastFix.lon, accuracy: geoLastFix.acc, speed: null, heading: null });
}
function stopNav(silent) {
  if (!navState) return;
  if (navState.prevMaxZoom) map.setMaxZoom(navState.prevMaxZoom);
  navState = null;
  clearNavRoute();
  document.body.classList.remove("nav-on");
  $("#navBanner").hidden = true; $("#navBar").hidden = true; $("#nvRecenter").hidden = true;
  setTimeout(() => map.resize(), 50);
  releaseScreen();
  try { speechSynthesis.cancel(); } catch (e) {}
  map.easeTo({ bearing: 0, pitch: 0, duration: 600 });
  if (!silent) toast("Guidage arrêté");
}
async function reroute(c) {
  const st = navState; if (!st) return;
  st.lastReroute = Date.now(); st.offCount = 0;
  toast("🔄 Nouveau calcul de l'itinéraire…", 3000);
  try {
    const rt = await computeRoute({ lat: c.latitude, lon: c.longitude }, st.dest);
    if (navState !== st) return;
    st.rt = rt; st.hint = 0; st.spoken = new Set();
    drawNavRoute(rt, st.dest);
    say("Nouvel itinéraire. " + (rt.maneuvers[0] ? rt.maneuvers[0].text : ""));
  } catch (e) { toast("Nouveau calcul impossible : " + e.message, 4000); }
}
function navOnFix(c) {
  const st = navState; if (!st) return;
  const rt = st.rt, lat = c.latitude, lon = c.longitude, acc = c.accuracy || 30;
  const pr = RTMNav.progress(rt, lat, lon, st.hint);
  st.hint = pr.idx;
  // sortie d'itinéraire → nouveau calcul (après 3 positions de suite hors du tracé)
  // au départ, la position peut être à l'écart de la route (cour, parking, médina) : on en tient compte
  const thr = Math.max(45, Math.min(acc, 120) * 1.3, pr.along < 200 ? (rt.startGap || 0) + 35 : 0);
  st.offCount = pr.off > thr ? st.offCount + 1 : 0;
  if (!st.arrived && st.offCount >= 3 && Date.now() - st.lastReroute > 12000) {
    document.body.dataset.reroutes = String(+(document.body.dataset.reroutes || 0) + 1);
    reroute(c);
  }
  // arrivée
  const destDist = RTMNav.hav(lat, lon, st.dest.lat, st.dest.lon);
  if (!st.arrived && (pr.remaining < 30 || destDist < 35)) {
    st.arrived = true;
    say("Vous êtes arrivé à destination.");
    toast(`🏁 Arrivé${rt.endGap > 60 ? ` — la destination est encore à ${fmtDist(rt.endGap)} hors route` : ""}`, 5000);
  }
  // affichage
  const m = st.arrived ? rt.maneuvers[rt.maneuvers.length - 1] : rt.maneuvers[pr.next];
  const after = rt.maneuvers[pr.next + 1];
  $("#nbArrow").innerHTML = arrowHtml(m);
  $("#nbDist").textContent = st.arrived ? "" : fmtDist(pr.distToNext);
  const farArrive = m && m.type === "arrive" && pr.distToNext > 300;
  $("#nbText").textContent = st.arrived ? (rt.endGap > 60 ? `Fin de la route — destination à ${fmtDist(rt.endGap)}` : "Vous êtes arrivé")
    : farArrive ? `jusqu'à ${st.dest.name || "la destination"}` : (m ? m.text : "");
  if (farArrive) $("#nbArrow").innerHTML = arrowHtml({ type: "continue" });
  $("#nbThen").textContent = st.offCount >= 2 ? "Hors itinéraire… nouveau calcul si vous continuez" : (!st.arrived && after && after.along - m.along < 400 ? "Puis : " + after.text : "");
  $("#nvRemain").textContent = `${fmtDist(pr.remaining)} · ${fmtDur(pr.remainingT)}`;
  const eta = new Date(Date.now() + pr.remainingT * 1000);
  $("#nvEta").textContent = `arrivée ${String(eta.getHours()).padStart(2, "0")}:${String(eta.getMinutes()).padStart(2, "0")}${rt.source === "online" ? " · en ligne" : ""}`;
  // voix : 1 km (routes rapides), 300 m, 60 m
  if (!st.arrived && m && m.type !== "depart") {
    const d = pr.distToNext, levels = [[1000, 1600], [300, 450], [60, 0]];
    for (const [lvl, minBefore] of levels) {
      const key = pr.next + ":" + lvl;
      if (d <= lvl && d > lvl * 0.35 && !st.spoken.has(key) && (minBefore === 0 || (m.along - (rt.maneuvers[pr.next - 1] || { along: 0 }).along) > minBefore)) {
        st.spoken.add(key);
        if (m.type === "arrive") say(lvl === 60 ? "Vous arrivez à destination." : `Dans ${sayDist(d)}, vous arrivez à destination.`);
        else say(lvl === 60 ? m.text : `Dans ${sayDist(d)}, ${m.text.charAt(0).toLowerCase() + m.text.slice(1)}`);
        break;
      }
    }
  }
  // caméra : suit la voiture (cap de la route), sauf si l'utilisateur regarde ailleurs
  if (st.follow) {
    const onRoute = pr.off < 30;
    const center = onRoute ? [pr.snapped.lon, pr.snapped.lat] : [lon, lat];
    const moving = c.speed == null || c.speed > 1.5;
    let brg = map.getBearing();
    if (moving) brg = onRoute ? pr.heading : (c.heading != null && !isNaN(c.heading) ? c.heading : brg);
    const z = navigator.onLine ? (c.speed > 20 ? 14 : 15.5) : 14;
    map.easeTo({ center, bearing: brg, zoom: z, pitch: 0, duration: 900, offset: [0, Math.round(map.getContainer().clientHeight * 0.18)] });
  }
}
function bindNavUi() {
  $("#nvStop").addEventListener("click", () => stopNav());
  $("#nvRecenter").addEventListener("click", () => {
    if (!navState) return; navState.follow = true; $("#nvRecenter").hidden = true;
    if (geoLastFix) navOnFix({ latitude: geoLastFix.lat, longitude: geoLastFix.lon, accuracy: geoLastFix.acc, speed: null, heading: null });
  });
  $("#nvOverview").addEventListener("click", () => {
    if (!navState) return; navState.follow = false; $("#nvRecenter").hidden = false;
    const c = navState.rt.coords.concat(geoLastFix ? [[geoLastFix.lon, geoLastFix.lat]] : []);
    const b = c.reduce((bb, p) => bb.extend(p), new maplibregl.LngLatBounds(c[0], c[0]));
    map.fitBounds(b, { padding: { top: 140, bottom: 110, left: 40, right: 40 }, bearing: 0, duration: 800 });
  });
  const vb = $("#nvVoice");
  const paintVoice = () => { vb.textContent = prefs.navVoice === false ? "🔇" : "🔊"; vb.title = prefs.navVoice === false ? "Voix coupée" : "Voix activée"; };
  paintVoice();
  vb.addEventListener("click", () => { prefs.navVoice = prefs.navVoice === false; LS.set(KEY_PREFS, prefs); paintVoice(); if (prefs.navVoice === false) { try { speechSynthesis.cancel(); } catch (e) {} } else say("Voix activée"); });
  // l'utilisateur déplace la carte : on arrête de suivre (bouton Recentrer)
  const userMove = (e) => { if (navState && e.originalEvent && navState.follow) { navState.follow = false; $("#nvRecenter").hidden = false; } };
  map.on("dragstart", userMove); map.on("rotatestart", userMove); map.on("pitchstart", userMove);
  map.on("wheel", userMove); map.on("touchstart", (e) => { if (e.originalEvent && e.originalEvent.touches && e.originalEvent.touches.length > 1) userMove(e); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && navState) keepScreenOn(); });
}
// appui long (ou clic droit) sur la carte : « Y aller ici »
function bindLongPress() {
  let timer = null, start = null;
  const show = (lngLat) => {
    if (addMode) return;
    if (popup) popup.remove();
    popup = new maplibregl.Popup({ closeButton: true }).setLngLat(lngLat)
      .setHTML(`<div class="mp-title">📍 Point choisi</div><div class="mp-sub">${lngLat.lat.toFixed(5)}, ${lngLat.lng.toFixed(5)}</div>
        <button class="mp-link mp-go" onclick="window.__goToPoint(${lngLat.lat}, ${lngLat.lng})">🚗 Y aller</button>`).addTo(map);
  };
  map.on("contextmenu", (e) => show(e.lngLat));
  map.on("touchstart", (e) => {
    if (!e.originalEvent || e.originalEvent.touches.length !== 1) { clearTimeout(timer); return; }
    start = e.point; const ll = e.lngLat;
    clearTimeout(timer); timer = setTimeout(() => show(ll), 650);
  });
  map.on("touchmove", (e) => { if (start && (Math.abs(e.point.x - start.x) > 10 || Math.abs(e.point.y - start.y) > 10)) clearTimeout(timer); });
  map.on("touchend", () => clearTimeout(timer));
  map.on("movestart", () => clearTimeout(timer));
}

/* ---------- voix et écran ---------- */
let speechPrimed = false;
function primeSpeech() {   // iPhone : la synthèse vocale doit être « débloquée » par un appui
  if (speechPrimed || !window.speechSynthesis) return;
  try { const u = new SpeechSynthesisUtterance(" "); u.volume = 0; speechSynthesis.speak(u); speechPrimed = true; } catch (e) {}
}
function say(text) {
  if (prefs.navVoice === false || !window.speechSynthesis || !text) return;
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "fr-FR";
    const v = speechSynthesis.getVoices().find(v => /^fr/i.test(v.lang));
    if (v) u.voice = v;
    speechSynthesis.cancel(); speechSynthesis.speak(u);
  } catch (e) {}
}
async function keepScreenOn() {
  try {
    if ("wakeLock" in navigator) { if (!wakeLock || wakeLock.released) wakeLock = await navigator.wakeLock.request("screen"); return; }
  } catch (e) {}
  if (!prefs.wakeTip) { prefs.wakeTip = true; LS.set(KEY_PREFS, prefs); toast("💡 Pensez à empêcher la mise en veille de l'écran pendant la conduite.", 5000); }
}
function releaseScreen() { try { if (wakeLock) wakeLock.release(); } catch (e) {} wakeLock = null; }

// à l'ouverture : si la position a déjà été autorisée, le point bleu s'affiche tout seul (sans recentrer la carte)
async function autoStartTrackingIfAllowed() {
  try {
    if (!geoSupported() || !navigator.permissions || !navigator.permissions.query) return;
    const st = await navigator.permissions.query({ name: "geolocation" });
    if (st.state === "granted") startTracking({ center: false });
    st.onchange = () => { if (st.state === "granted" && geoWatchId == null && geoState !== "off") startTracking({ center: false }); };
  } catch (e) { /* API non prise en charge : le suivi démarrera au premier appui sur 📍 */ }
}

/* ---------- Ajouter / modifier un lieu ---------- */
function enterAddMode() {
  addMode = true; $("#addHint").hidden = false; map.getCanvas().style.cursor = "crosshair";
  toast("Touchez la carte à l'endroit du lieu");
}
function exitAddMode() { addMode = false; $("#addHint").hidden = true; map.getCanvas().style.cursor = ""; }
function openAddForm(existing, lnglat) {
  const p = existing || {};
  const lat = lnglat ? lnglat.lat : p.lat;
  const lon = lnglat ? lnglat.lng : p.lon;
  const catOpts = Object.keys(DATA.categories).map(c => `<option value="${c}" ${p.category === c ? "selected" : ""}>${DATA.categories[c].emoji} ${DATA.categories[c].label}</option>`).join("");
  const dayOpts = `<option value="">—</option>` + DATA.days.map(d => `<option value="${d.num}" ${(p.days && p.days[0] === d.num) ? "selected" : ""}>Jour ${d.num} — ${esc(d.label)}</option>`).join("");
  openModal(existing ? "✏️ Modifier le lieu" : "➕ Ajouter un lieu", `
    <div class="form-row"><label>Nom du lieu *</label><input id="f_name" value="${esc(p.name || "")}"></div>
    <div class="form-two">
      <div class="form-row"><label>Catégorie</label><select id="f_cat">${catOpts}</select></div>
      <div class="form-row"><label>Journée</label><select id="f_day">${dayOpts}</select></div>
    </div>
    <div class="form-two">
      <div class="form-row"><label>Intérêt</label><select id="f_int"><option value="">—</option>${[1, 2, 3, 4, 5].map(n => `<option value="${n}" ${p.interest === n ? "selected" : ""}>${"★".repeat(n)}</option>`).join("")}</select></div>
      <div class="form-row"><label>Temps conseillé</label><input id="f_dur" value="${esc(p.duree || "")}" placeholder="ex. 30–45 min"></div>
    </div>
    <div class="form-row"><label>Description</label><textarea id="f_desc">${esc(p.desc || "")}</textarea></div>
    <div class="form-two">
      <div class="form-row"><label>Latitude</label><input id="f_lat" value="${lat != null ? lat : ""}" inputmode="decimal"></div>
      <div class="form-row"><label>Longitude</label><input id="f_lon" value="${lon != null ? lon : ""}" inputmode="decimal"></div>
    </div>
    <div class="form-row"><label>Lien Google Maps (facultatif)</label><input id="f_maps" value="${esc(p.mapsUrl || "")}" placeholder="https://..."></div>
    <div class="form-row"><label>Notes personnelles</label><textarea id="f_notes">${esc(p.notes || "")}</textarea></div>
    <div class="card-actions"><button class="btn primary" id="savePlace">Enregistrer</button><button class="btn" id="cancelForm">Annuler</button></div>
  `);
  $("#cancelForm").addEventListener("click", closeModal);
  $("#savePlace").addEventListener("click", () => {
    const name = $("#f_name").value.trim();
    if (!name) { toast("Le nom est obligatoire."); return; }
    const cat = $("#f_cat").value;
    const day = $("#f_day").value ? [Number($("#f_day").value)] : [];
    const latv = parseFloat($("#f_lat").value), lonv = parseFloat($("#f_lon").value);
    const rec = {
      id: existing ? existing.id : "U" + Date.now(),
      name, category: cat, categoryLabel: (DATA.categories[cat] || {}).label || "Lieu",
      emoji: (DATA.categories[cat] || {}).emoji || "📍", region: "Ajouté par moi", days: day,
      lat: isFinite(latv) ? latv : null, lon: isFinite(lonv) ? lonv : null,
      coordPrecision: (isFinite(latv) && isFinite(lonv)) ? "precise" : null,
      interest: $("#f_int").value ? Number($("#f_int").value) : null,
      duree: $("#f_dur").value.trim() || null, detour: null, detourClass: null,
      desc: $("#f_desc").value.trim() || null, notes: $("#f_notes").value.trim() || null,
      mapsUrl: $("#f_maps").value.trim() || null, status: null, statusLabel: null, userAdded: true,
    };
    saveUserPlace(rec);
    closeModal(); rebuildIndex(); refresh();
    toast(existing ? "Lieu modifié" : "Lieu ajouté ✅");
    if (rec.lat != null) { openCard(rec.id, true); }
  });
}
function saveUserPlace(rec) {
  const i = added.findIndex(x => x.id === rec.id);
  if (i >= 0) added[i] = rec; else added.push(rec);
  LS.set(KEY_ADDED, added);
}
function deletePlace(id) {
  openModal("🗑️ Supprimer", `<p>Supprimer définitivement ce lieu ajouté ?</p>
    <div class="card-actions"><button class="btn primary" id="okDel">Oui, supprimer</button><button class="btn" id="noDel">Annuler</button></div>`);
  $("#noDel").addEventListener("click", closeModal);
  $("#okDel").addEventListener("click", () => {
    added = added.filter(x => x.id !== id); LS.set(KEY_ADDED, added);
    delete statuses[id]; LS.set(KEY_STATUS, statuses);
    closeModal(); closeCard(); rebuildIndex(); refresh(); toast("Lieu supprimé");
  });
}

/* ---------- Téléchargement de la carte hors-ligne ---------- */
function tripBounds(pad) {
  let minLon = 180, maxLon = -180, minLat = 90, maxLat = -90, has = false;
  PLACES.forEach(p => { if (p.lat != null) { has = true; minLon = Math.min(minLon, p.lon); maxLon = Math.max(maxLon, p.lon); minLat = Math.min(minLat, p.lat); maxLat = Math.max(maxLat, p.lat); } });
  DATA.routes.features.forEach(f => f.geometry.coordinates.forEach(c => { has = true; minLon = Math.min(minLon, c[0]); maxLon = Math.max(maxLon, c[0]); minLat = Math.min(minLat, c[1]); maxLat = Math.max(maxLat, c[1]); }));
  if (!has) return null;
  pad = pad || 0.12;
  return { minLon: minLon - pad, maxLon: maxLon + pad, minLat: minLat - pad, maxLat: maxLat + pad };
}
function offlineTileList(zooms) {
  const b = tripBounds(); if (!b) return [];
  const lon2x = (lon, z) => Math.floor((lon + 180) / 360 * Math.pow(2, z));
  const lat2y = (lat, z) => { const r = lat * Math.PI / 180; return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * Math.pow(2, z)); };
  const urls = [];
  zooms.forEach(z => {
    const x0 = lon2x(b.minLon, z), x1 = lon2x(b.maxLon, z), y0 = lat2y(b.maxLat, z), y1 = lat2y(b.minLat, z);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
      urls.push(`https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/${z}/${y}/${x}`);
    }
  });
  return urls;
}
async function downloadOfflineMap(zooms, statusEl) {
  const urls = offlineTileList(zooms);
  const total = urls.length; let done = 0, ok = 0, idx = 0;
  const upd = () => { if (statusEl) statusEl.innerHTML = `Téléchargement… <b>${done} / ${total}</b> tuiles`; };
  upd();
  async function worker() {
    while (idx < urls.length) {
      const u = urls[idx++];
      try { await fetch(u, { mode: "no-cors", cache: "reload" }); ok++; } catch (e) {}
      done++; if (done % 20 === 0) upd();
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  if (statusEl) statusEl.innerHTML = `✅ <b>Carte hors-ligne prête</b> (${ok}/${total} tuiles). La zone du voyage s'affichera sans réseau (fond « 🗺️ Plan »).`;
}

/* ---------- Import / export (gestion du voyage) ---------- */
function openManage() {
  const nAdded = added.length, nStatus = Object.keys(statuses).length;
  openModal("⚙️ Gestion du voyage", `
    <p class="help">Vos données personnelles (favoris, statuts, lieux ajoutés) sont enregistrées sur cet appareil.
    Vous avez <b>${nAdded}</b> lieu(x) ajouté(s) et <b>${nStatus}</b> statut(s).</p>
    <div class="card-actions">
      <button class="btn primary" id="doExport">📤 Exporter mes données</button>
      <label class="btn" style="cursor:pointer">📥 Importer un fichier<input type="file" id="importFile" accept="application/json,.json" hidden></label>
    </div>
    <div class="hr"></div>
    <p class="help"><b>📶 Préparer le voyage hors-ligne</b> — à faire avant de partir, <b>en Wi-Fi</b> (environ 100 Mo). L'application, les lieux et les tracés fonctionnent déjà sans réseau ; ce bouton ajoute :</p>
    <ul class="help prep-list">
      <li>🗺️ le fond de carte de toute la zone (fond « Plan ») ;</li>
      <li>🔎 la carte détaillée le long des trajets et autour des lieux, pour le guidage ;</li>
      <li>🚗 les données GPS (${prefs.navData ? `<b>déjà téléchargées</b> le ${new Date(prefs.navData.at).toLocaleDateString("fr-FR")}` : "environ 5 Mo"}) pour calculer les itinéraires sans réseau.</li>
    </ul>
    <div class="card-actions"><button class="btn primary" id="dlOffline">⬇️ Tout télécharger</button></div>
    <div id="offlineStatus" class="help" style="margin-top:8px"></div>
    <details class="help prep-help"><summary><b>🚗 Tester le GPS en mode avion</b></summary>
      <ol>
        <li>Après « Tout télécharger », fermez complètement l'appli puis rouvrez-la (en Wi-Fi), pour qu'elle soit bien en mémoire.</li>
        <li>Activez le <b>mode avion</b>, puis réactivez seulement la <b>localisation</b> (le GPS fonctionne en mode avion ; sur iPhone, laissez « Service de localisation » activé).</li>
        <li>Rouvrez le site : la carte, les lieux et le point bleu doivent s'afficher.</li>
        <li>Touchez un lieu proche › <b>🚗 Y aller</b> : le message doit indiquer « calcul hors-ligne ». Faites quelques centaines de mètres à pied ou en voiture : la distance doit diminuer et le bandeau changer.</li>
        <li>Essayez aussi une destination lointaine (l'hôtel du lendemain) pour vérifier le calcul long.</li>
      </ol>
      <p>Si « calcul en ligne » apparaît alors que vous êtes en mode avion, ou si l'itinéraire est refusé, relancez « Tout télécharger » en Wi-Fi.</p>
    </details>
    <p class="help" style="margin-top:8px">Sur iPhone, ajoutez le site à l'écran d'accueil (Partager › « Sur l'écran d'accueil ») et ouvrez-le depuis l'icône : sinon Safari peut effacer ces données après quelques jours sans visite.</p>
    <p class="help" style="margin-top:12px">Le satellite et le relief ne sont pas prévus hors ligne. Journée du jour calculée d'après les dates du voyage. Heure locale du Maroc : GMT (à revérifier avec vos billets).</p>
  `);
  $("#doExport").addEventListener("click", exportData);
  $("#importFile").addEventListener("change", (e) => { if (e.target.files[0]) importData(e.target.files[0]); });
  const dl = $("#dlOffline");
  dl.addEventListener("click", async () => {
    const zooms = [6, 7, 8, 9, 10, 11, 12];
    const st = $("#offlineStatus");
    if (!navigator.onLine) { st.innerHTML = "⚠️ Pas de connexion : connectez-vous (de préférence en Wi-Fi) puis réessayez."; return; }
    const base = offlineTileList(zooms);
    if (dl.dataset.armed !== "1") {
      const extra = corridorTileList().length;
      dl.dataset.armed = "1"; dl.textContent = "⬇️ Lancer le téléchargement";
      st.innerHTML = `Environ <b>${base.length + extra}</b> tuiles de carte (~${Math.round((base.length + extra) * 0.015)} Mo) + les données GPS (~5 Mo). En Wi-Fi, appuyez à nouveau pour lancer. Gardez l'écran allumé pendant le téléchargement.`;
      return;
    }
    dl.disabled = true; dl.textContent = "Téléchargement en cours…";
    const lines = [];
    const show = (h) => { st.innerHTML = lines.concat(h ? [h] : []).join("<br>"); };
    try {
      const sub = { set innerHTML(h) { show(h); } };
      await downloadNavData(sub); lines.push(st.innerHTML.split("<br>").pop());
      if (typeof fetchRealRoutes === "function") { try { await fetchRealRoutes(); } catch (e) {} }
      const okBase = await downloadTileList(base, sub, "Fond de carte de la zone");
      lines.push(`✅ Fond de carte : ${okBase} / ${base.length} tuiles`);
      const corr = corridorTileList();
      const okCorr = await downloadTileList(corr, sub, "Carte détaillée le long des trajets");
      lines.push(`✅ Carte détaillée : ${okCorr} / ${corr.length} tuiles`);
      prefs.offlinePrep = new Date().toISOString(); LS.set(KEY_PREFS, prefs);
      try { const est = await navigator.storage.estimate(); lines.push(`Espace utilisé par le site : ${Math.round(est.usage / 1048576)} Mo`); } catch (e) {}
      lines.push("👉 Testez maintenant en <b>mode avion</b> (voir l'aide 🚗 ci-dessous).");
      show("");
      dl.textContent = "✅ Terminé";
    } catch (e) {
      show(`⚠️ Interrompu : ${esc(e.message)}. Appuyez à nouveau pour reprendre (ce qui est déjà téléchargé est conservé).`);
      dl.disabled = false; dl.textContent = "⬇️ Reprendre";
    }
  });
}
function exportData() {
  const payload = { app: "road-trip-maroc", version: 1, exportedAt: new Date().toISOString(), statuses, added };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
  a.download = "road-trip-maroc-mes-donnees.json"; document.body.appendChild(a); a.click(); a.remove();
  toast("Export téléchargé");
}
function importData(file) {
  const reader = new FileReader();
  reader.onload = () => {
    let data;
    try { data = JSON.parse(reader.result); } catch (e) { toast("Fichier illisible (JSON invalide)."); return; }
    if (!data || (data.app && data.app !== "road-trip-maroc") || (!data.added && !data.statuses)) { toast("Ce fichier n'est pas un export Road Trip Maroc."); return; }
    const nA = (data.added || []).length, nS = Object.keys(data.statuses || {}).length;
    openModal("📥 Importer", `<p class="help">Fichier valide : <b>${nA}</b> lieu(x) et <b>${nS}</b> statut(s). Que faire ?</p>
      <div class="card-actions">
        <button class="btn primary" id="impMerge">Fusionner</button>
        <button class="btn" id="impReplace">Remplacer</button>
        <button class="btn ghost" id="impCancel">Annuler</button>
      </div>
      <p class="help">« Fusionner » ajoute sans écraser vos données existantes. « Remplacer » efface vos données actuelles.</p>`);
    $("#impCancel").addEventListener("click", closeModal);
    $("#impMerge").addEventListener("click", () => {
      (data.added || []).forEach(r => { if (!added.find(x => x.id === r.id)) added.push(r); });
      Object.assign(statuses, data.statuses || {});
      finishImport();
    });
    $("#impReplace").addEventListener("click", () => {
      added = data.added || []; statuses = data.statuses || {};
      finishImport();
    });
    function finishImport() {
      LS.set(KEY_ADDED, added); LS.set(KEY_STATUS, statuses);
      closeModal(); rebuildIndex(); refresh(); buildFilters(); toast("Import terminé ✅");
    }
  };
  reader.readAsText(file);
}

/* ---------- Modale générique ---------- */
function openModal(title, html) { $("#modalTitle").textContent = title; $("#modalBody").innerHTML = html; $("#modal").hidden = false; }
function closeModal() { $("#modal").hidden = true; }

/* ---------- Ajustements d'itinéraire appliqués au chargement (idempotent) ----------
   (Jour 2 = Marrakech ; Jour 3 = Marrakech → Tichka → Aït-Ben-Haddou → Ouarzazate ;
    Imlil retiré). Centralisé ici pour qu'une simple mise à jour de app.js suffise. */
function applyItineraryTweaks(D) {
  return; // désormais intégré directement dans les données (roadtrip.json)
  if (!D || !D.days) return;
  const days = {}; D.days.forEach(x => days[x.num] = x);
  if (days[2]) Object.assign(days[2], { label: "Marrakech — journée libre (médina, souks, jardins)", start: "Marrakech", end: "Marrakech", night: "Marrakech", km: 0, drive: "sur place", intensity: "🟢" });
  if (days[3]) Object.assign(days[3], { label: "Marrakech → Tichka → Aït-Ben-Haddou → Ouarzazate", start: "Marrakech", end: "Ouarzazate", night: "Ouarzazate", km: 330, drive: "6–7 h", intensity: "🔴" });
  if (days[4]) Object.assign(days[4], { label: "Ouarzazate → Skoura → Dadès", start: "Ouarzazate", end: "Dadès", night: "Tamellalt / Dadès" });
  const IMLIL = new Set(["R1", "R2", "V5"]);
  for (let n = 35; n <= 54; n++) IMLIL.add("L0" + n);
  D.places.forEach(p => {
    if (p.id === "H2") { p.name = "Nuit à Marrakech (2e nuit)"; p.region = "Marrakech"; p.days = [2]; return; }
    if (p.id === "H3") { p.name = "Nuit à Ouarzazate"; p.region = "Ouarzazate"; p.days = [3]; p.lat = 30.9200; p.lon = -6.8936; p.coordPrecision = "zone"; return; }
    if (IMLIL.has(p.id) || p.region === "Imlil et Asni") { p.days = []; p.hidden = true; return; }
    if (p.region === "Marrakech") { const s = new Set(p.days || []); s.add(1); s.add(2); p.days = [...s].sort((a, b) => a - b); }
    if (p.region === "Ouarzazate") { const s = new Set(p.days || []); s.add(3); s.add(4); p.days = [...s].sort((a, b) => a - b); }
  });
  if (!D.places.some(p => p.id === "N6")) {
    const c = (D.categories && D.categories.panorama) || { label: "Panorama / belvédère", emoji: "🌄" };
    D.places.push({
      id: "N6", name: "Vallée de l'Ounila (route de Telouet)", category: "panorama",
      categoryLabel: c.label, emoji: c.emoji, region: "Aït-Ben-Haddou et Tichka", days: [3],
      lat: 31.19, lon: -7.18, coordPrecision: "zone", interest: 5, duree: "1–2 h",
      detour: "détour panoramique", detourClass: "detour_interessant",
      desc: "Vallée peinte de villages de terre entre Telouet et Aït-Ben-Haddou : route très photogénique. Portions de piste par endroits — à éviter par neige ou pluie ; sinon un des plus beaux passages du secteur.",
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=Vall%C3%A9e+de+l%27Ounila+Telouet+Maroc",
      mapsQuery: "Vallée de l'Ounila Telouet", status: "a_reconfirmer",
      statusLabel: "🟡 Route panoramique ; état de la piste à confirmer", sourceUrl: null,
    });
  }
  // Tracés J3 et J4 (on retire l'ancien J2 Marrakech→Imlil)
  const RC = {
    marrakech: [-7.9811, 31.6295], ait_ourir: [-7.6640, 31.5640], touama: [-7.5500, 31.4700],
    taddert: [-7.4020, 31.2940], tichka: [-7.3806, 31.2917], agouim: [-7.4420, 31.1550],
    tisselday: [-7.3030, 31.0790], tabourahte: [-7.1600, 31.0600], ait_ben_haddou: [-7.1316, 31.0472],
    ouarzazate: [-6.8936, 30.9200], skoura: [-6.5560, 31.0610], kelaat: [-6.1300, 31.2380],
    boumalne: [-5.9900, 31.3650], tamellalt: [-5.9000, 31.4900], timzzillite: [-5.8760, 31.5670],
  };
  const col3 = days[3] ? days[3].color : "#D4A017", col4 = days[4] ? days[4].color : "#6E8B3D";
  D.routes.features = D.routes.features.filter(f => ![2, 3, 4].includes(f.properties.day));
  D.routes.features.push({
    type: "Feature", properties: { day: 3, dayId: "day-03", label: days[3] ? days[3].label : "Jour 3", km: 330, drive: "6–7 h", color: col3, night: "Ouarzazate", kind: "principale" },
    geometry: { type: "LineString", coordinates: ["marrakech", "ait_ourir", "touama", "taddert", "tichka", "agouim", "tisselday", "tabourahte", "ait_ben_haddou", "ouarzazate"].map(k => RC[k]) },
  });
  D.routes.features.push({
    type: "Feature", properties: { day: 4, dayId: "day-04", label: days[4] ? days[4].label : "Jour 4", km: 240, drive: "4 h–5 h", color: col4, night: "Tamellalt / Dadès", kind: "principale" },
    geometry: { type: "LineString", coordinates: ["ouarzazate", "skoura", "kelaat", "boumalne", "tamellalt", "timzzillite"].map(k => RC[k]) },
  });
}

/* ---------- Reconstruction index ---------- */
function rebuildIndex() {
  PLACES = DATA.places.concat(added);
  byId = {}; PLACES.forEach(p => byId[p.id] = p);
}

/* ---------- Ajout des couches carte ---------- */
function addLayers() {
  // icônes (anneau coloré par catégorie)
  const cats = new Set(PLACES.map(p => p.category));
  cats.forEach(c => {
    const info = DATA.categories[c] || { emoji: "📍" };
    if (!map.hasImage("ic_" + c)) map.addImage("ic_" + c, makeEmojiIcon(info.emoji, CAT_COLORS[c] || "#C1440E"));
  });
  // icônes des 4 familles : couleur de la famille + emoji du type de lieu
  PLACES.forEach(p => {
    if (!p.emoji) return;
    const id = "ic_" + p.category + "_" + p.emoji;
    if (!map.hasImage(id)) map.addImage(id, makeEmojiIcon(p.emoji, CAT_COLORS[p.category] || "#C1440E", GROUP_CATS.has(p.category)));
  });
  if (!map.hasImage("ic_fav")) map.addImage("ic_fav", makeEmojiIcon("❤️", "#E23E57"));
  // icône créée à la volée (lieu ajouté ensuite, emoji nouveau…)
  map.on("styleimagemissing", (e) => {
    const id = e.id || ""; if (!id.startsWith("ic_") || map.hasImage(id)) return;
    const rest = id.slice(3), k = Object.keys(CAT_COLORS).find(c => rest.startsWith(c + "_"));
    const cat = k || rest, emo = k ? rest.slice(k.length + 1) : ((DATA.categories[cat] || {}).emoji || "📍");
    map.addImage(id, makeEmojiIcon(emo, CAT_COLORS[cat] || "#C1440E", GROUP_CATS.has(cat)));
  });
  if (!map.hasImage("ic_done")) map.addImage("ic_done", makeEmojiIcon("✔️", "#6E8B3D"));

  // routes
  map.addSource("routes", { type: "geojson", data: DATA.routes });
  map.addLayer({
    id: "routes-line", type: "line", source: "routes",
    filter: ["!=", ["get", "kind"], "variante"],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": ["get", "color"], "line-width": ["interpolate", ["linear"], ["zoom"], 6, 3, 12, 6], "line-opacity": 0.85 },
  });
  // variantes (itinéraire alternatif selon la météo) : pointillés
  map.addLayer({
    id: "routes-variant", type: "line", source: "routes",
    filter: ["==", ["get", "kind"], "variante"],
    layout: { "line-cap": "butt", "line-join": "round" },
    paint: { "line-color": ["get", "color"], "line-width": ["interpolate", ["linear"], ["zoom"], 6, 3, 12, 6],
             "line-opacity": 0.95, "line-dasharray": [1.6, 1.4] },
  });
  map.addLayer({
    id: "routes-hit", type: "line", source: "routes",
    paint: { "line-color": "#000", "line-width": 16, "line-opacity": 0 },
  });

  // places (clustered)
  map.addSource("places", {
    type: "geojson", data: { type: "FeatureCollection", features: [] },
    cluster: true, clusterRadius: 42, clusterMaxZoom: 11,
  });
  map.addLayer({
    id: "clusters-halo", type: "circle", source: "places", filter: ["has", "point_count"],
    paint: {
      "circle-color": "#C1440E",
      "circle-radius": ["step", ["get", "point_count"], 21, 10, 25, 30, 31],
      "circle-opacity": 0.14,
    },
  });
  map.addLayer({
    id: "clusters", type: "circle", source: "places", filter: ["has", "point_count"],
    paint: {
      "circle-color": ["step", ["get", "point_count"], "#D4682A", 10, "#C1440E", 30, "#9E3608"],
      "circle-radius": ["step", ["get", "point_count"], 16, 10, 20, 30, 26],
      "circle-opacity": 0.96, "circle-stroke-width": 2.5, "circle-stroke-color": "#fff",
    },
  });
  // pastille "+" au centre des clusters (image, sans dépendance aux polices/glyphs)
  if (!map.hasImage("ic_cluster")) map.addImage("ic_cluster", makeClusterIcon());
  map.addLayer({
    id: "cluster-plus", type: "symbol", source: "places", filter: ["has", "point_count"],
    layout: { "icon-image": "ic_cluster", "icon-size": 0.5, "icon-allow-overlap": true },
  });
  map.addLayer({
    id: "unclustered", type: "symbol", source: "places", filter: ["!", ["has", "point_count"]],
    layout: {
      "icon-image": ["get", "icon"], "icon-size": 0.55, "icon-allow-overlap": true, "icon-anchor": "bottom",
    },
  });

  addNavLayers();
  addMyLocationLayers();
  bindLongPress();

  // interactions
  map.on("click", "clusters", (e) => {
    const f = map.queryRenderedFeatures(e.point, { layers: ["clusters"] })[0];
    map.getSource("places").getClusterExpansionZoom(f.properties.cluster_id, (err, zoom) => {
      if (err) return; map.easeTo({ center: f.geometry.coordinates, zoom: zoom + 0.2 });
    });
  });
  map.on("click", "unclustered", (e) => {
    const f = e.features[0]; showPointPopup(f);
  });
  map.on("click", "routes-hit", (e) => {
    const f = e.features[0]; const pr = f.properties;
    const d = DATA.days.find(x => x.num === pr.day);
    if (popup) popup.remove();
    popup = new maplibregl.Popup({ closeButton: true }).setLngLat(e.lngLat)
      .setHTML(`<div class="route-pop"><div class="mp-title"><span class="dot" style="width:10px;height:10px;border-radius:50%;background:${pr.color};display:inline-block"></span> Jour ${pr.day}${pr.kind === "variante" ? " — variante (pointillés)" : ""}</div>
        <div class="mp-sub">${esc(pr.label)}</div>
        <div class="mp-sub">🚗 ${pr.km} km · ⏱️ ${esc(pr.drive)}</div>
        <div class="mp-sub">🌙 ${esc(pr.night)}</div>
        ${pr.kind === "variante" && pr.note ? `<div class="mp-sub">⚠️ ${esc(pr.note)}</div>` : ""}
        <button class="mp-link" onclick="window.__selDay(${pr.day})">Afficher cette journée</button></div>`).addTo(map);
  });
  ["clusters", "unclustered", "routes-hit"].forEach(l => {
    map.on("mouseenter", l, () => map.getCanvas().style.cursor = addMode ? "crosshair" : "pointer");
    map.on("mouseleave", l, () => map.getCanvas().style.cursor = addMode ? "crosshair" : "");
  });
  // clic carte (mode ajout)
  map.on("click", (e) => {
    if (!addMode) return;
    const hit = map.queryRenderedFeatures(e.point, { layers: ["unclustered", "clusters"] });
    if (hit.length) return;
    exitAddMode(); openAddForm(null, e.lngLat);
  });
}
window.__selDay = (d) => { if (popup) popup.remove(); selectDay(d); };

function showPointPopup(f) {
  const p = byId[f.properties.id]; if (!p) return;
  if (popup) popup.remove();
  const stars = p.interest ? " · " + "★".repeat(p.interest) : "";
  popup = new maplibregl.Popup({ closeButton: true, offset: 24 }).setLngLat(f.geometry.coordinates)
    .setHTML(`<div class="mp-title">${p.emoji || "📍"} ${esc(p.name)}</div>
      <div class="mp-sub">${esc(p.categoryLabel || "")}${stars}</div>
      <div class="mp-row"><button class="mp-link" onclick="window.__openCard('${p.id}')">Voir la fiche ▸</button>
      <button class="mp-link mp-go" onclick="window.__goTo('${p.id}')">🚗 Y aller</button></div>`).addTo(map);
}
window.__openCard = (id) => { if (popup) popup.remove(); openCard(id); };
window.__goTo = (id) => { if (popup) popup.remove(); const p = byId[id]; if (p && p.lat != null) goTo({ lat: p.lat, lon: p.lon, name: p.name }); };
window.__goToPoint = (lat, lon) => { if (popup) popup.remove(); goTo({ lat, lon, name: "Point choisi sur la carte" }); };

/* ---------- Légende ---------- */
function buildLegend() {
  const box = $("#mapLegend");
  box.innerHTML = `<b>Tracés = corridors indicatifs</b>` +
    DATA.days.slice(0, 5).map(d => `<div class="row"><span class="swatch" style="background:${d.color}"></span>J${d.num}</div>`).join("") +
    `<div class="row">…</div>`;
}

/* ---------- Vraies routes (routage à la volée + cache hors ligne) ---------- */
function updateRoutesSource() {
  const rf = DATA.routes.features.filter(f => currentDay === "all" ? true : f.properties.day === Number(currentDay));
  const rsrc = map.getSource("routes"); if (rsrc) rsrc.setData({ type: "FeatureCollection", features: rf });
}
function routeKey(f) { return f.properties.kind === "variante" ? f.properties.day + "v" : String(f.properties.day); }
function captureWaypoints() {
  DATA.routes.features.forEach(f => { ROUTE_WAYPOINTS[routeKey(f)] = f.geometry.coordinates.map(c => c.slice()); });
}
function applyCachedRoutes() {
  let n = 0;
  DATA.routes.features.forEach(f => {
    if (f.properties.fixed) return;
    const g = routeGeoCache[routeKey(f)];
    if (g && g.length > 1) { f.geometry.coordinates = g; f.properties.real = true; n++; }
  });
  if (n) updateRoutesSource();
}
async function fetchRealRoutes() {
  if (!navigator.onLine) return;
  let first = true;
  for (const f of DATA.routes.features) {
    const day = routeKey(f);
    if (f.properties.fixed || routeGeoCache[day]) continue;
    const wps = ROUTE_WAYPOINTS[day];
    if (!wps || wps.length < 2) continue;
    const coordStr = wps.map(c => c[0].toFixed(5) + "," + c[1].toFixed(5)).join(";");
    try {
      const url = "https://router.project-osrm.org/route/v1/driving/" + coordStr + "?overview=full&geometries=geojson";
      const r = await fetch(url);
      if (r.ok) {
        const j = await r.json();
        const geo = j && j.routes && j.routes[0] && j.routes[0].geometry && j.routes[0].geometry.coordinates;
        if (geo && geo.length > 1) {
          routeGeoCache[day] = geo; LS.set(KEY_ROUTES, routeGeoCache);
          f.geometry.coordinates = geo; f.properties.real = true;
          updateRoutesSource();
          if (first) { first = false; toast("Tracés routiers réels chargés ✅ (enregistrés pour le hors-ligne)"); }
        }
      }
    } catch (e) { /* hors ligne / service indisponible : on garde le corridor */ }
    await new Promise(res => setTimeout(res, 450)); // courtoisie envers le serveur public
  }
}

/* ---------- Démarrage ---------- */
async function init() {
  try { DATA = await loadData(); }
  catch (e) { document.body.innerHTML = "<p style='padding:24px'>Impossible de charger les données du voyage (data/roadtrip.json). Ouvrez l'application via le lanceur « Ouvrir Road Trip ».</p>"; return; }
  applyItineraryTweaks(DATA);
  rebuildIndex();
  // ❤️ Coups de cœur : une seule fois, on les ajoute aux favoris (sans toucher à un choix déjà fait)
  if (!LS.get("rtm_coeurs_v1", false)) {
    PLACES.forEach(p => { if (p.coeur && !statuses[p.id]) statuses[p.id] = "fav"; });
    LS.set(KEY_STATUS, statuses); LS.set("rtm_coeurs_v1", true);
  }
  $("#brandSub").textContent = DATA.meta.subtitle || "";

  map = new maplibregl.Map({
    container: "map", style: baseStyle(),
    center: [-6.6, 31.6], zoom: 5.4, attributionControl: true, hash: false,
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  map.addControl(new maplibregl.ScaleControl({ maxWidth: 90, unit: "metric" }), "bottom-left");

  let ready = false;
  function onReady() {
    if (ready) return; ready = true;
    addLayers();
    captureWaypoints();
    applyCachedRoutes();
    buildDayNav();
    buildFilters();
    setBasemap(prefs.basemap || "plan");
    refresh();
    fitToDay("all");
    fetchRealRoutes(); // arrière-plan : récupère les vraies routes et les met en cache
    autoStartTrackingIfAllowed();
    bindNavUi();
    if (!prefs.seen) { toast("Bienvenue ! Choisissez une journée en haut, ou explorez la carte.", 4200); prefs.seen = true; LS.set(KEY_PREFS, prefs); }
  }
  map.on("load", onReady);
  // Filet de sécurité : l'événement 'load' attend les premières tuiles ;
  // si le réseau est lent ou indisponible, on démarre dès que le style est prêt.
  const readyTimer = setInterval(() => { if (map.isStyleLoaded()) { clearInterval(readyTimer); onReady(); } }, 400);
  setTimeout(() => clearInterval(readyTimer), 9000);

  wireUI();
  registerSW();
}

function wireUI() {
  $("#btnToday").addEventListener("click", goToday);
  $("#btnManage").addEventListener("click", openManage);
  $("#btnFilters").addEventListener("click", () => { buildFilters(); $("#filtersDrawer").hidden = false; });
  $("#closeFilters").addEventListener("click", () => $("#filtersDrawer").hidden = true);
  $("#filtersDrawer").addEventListener("click", (e) => { if (e.target.id === "filtersDrawer") $("#filtersDrawer").hidden = true; });
  $("#filtApply").addEventListener("click", () => { $("#filtersDrawer").hidden = true; if (window.innerWidth < 900) setSheet("half"); });
  $("#filtAll").addEventListener("click", () => { filters.cats = null; buildFilters(); refresh(); });
  $("#filtNone").addEventListener("click", () => { filters.cats = new Set(); buildFilters(); refresh(); });
  $("#filtStar").addEventListener("click", () => { filters.minInterest = 4; buildFilters(); refresh(); toast("Incontournables (★4+)"); });
  $("#btnAround").addEventListener("click", aroundMe);
  $("#btnWhatNow").addEventListener("click", whatNow);
  $("#btnAddPlace").addEventListener("click", () => { if (addMode) exitAddMode(); else enterAddMode(); });
  $("#cancelAdd").addEventListener("click", exitAddMode);
  $("#btnLocate").addEventListener("click", () => locate());
  $("#btnBigMap").addEventListener("click", () => {
    const full = document.body.classList.toggle("map-full");
    $("#panel").hidden = full;
    const btn = $("#btnBigMap");
    btn.textContent = full ? "⤡" : "⤢";
    btn.title = full ? "Afficher la liste" : "Agrandir la carte";
    if (map) setTimeout(() => map.resize(), 80);
  });
  $("#closeCard").addEventListener("click", closeCard);
  $("#placeCard").addEventListener("click", (e) => { if (e.target.id === "placeCard") closeCard(); });
  $("#modalClose").addEventListener("click", closeModal);
  $("#modal").addEventListener("click", (e) => { if (e.target.id === "modal") closeModal(); });
  $$("#basemapSwitch button").forEach(b => b.addEventListener("click", () => setBasemap(b.dataset.base)));
  const searchBox = $("#searchBox");
  if (searchBox) {
    searchBox.addEventListener("input", (e) => { filters.query = norm(e.target.value.trim()); refresh(); buildSuggest(e.target.value); });
    searchBox.addEventListener("focus", (e) => { if (e.target.value.trim()) buildSuggest(e.target.value); });
    searchBox.addEventListener("blur", () => setTimeout(hideSuggest, 150));
    searchBox.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); const first = $("#searchSuggest .sg-row"); if (first) first.dispatchEvent(new MouseEvent("mousedown")); }
      else if (e.key === "Escape") { hideSuggest(); }
    });
  }
  // sélecteur de fond de carte : toujours visible, flottant sur la carte
  const bm = $("#basemapSwitch"); if (bm && $("#mapWrap")) { $("#mapWrap").appendChild(bm); bm.classList.add("floating"); }
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeCard(); closeModal(); $("#filtersDrawer").hidden = true; if (addMode) exitAddMode(); } });
}

/* ---------- Service Worker ---------- */
function registerSW() {
  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
}

init();
})();
