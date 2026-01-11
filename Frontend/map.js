// BioBeat Map using Leaflet + OpenStreetMap tiles
// - shows current location (optional)
// - shows saved scans (from localStorage "biobeat_scans")
// NOTE: To attach REAL locations to scans, you must save coords when you click "SAVE TO VAULT" (optional improvement).

const LS_SCANS_KEY = "biobeat_scans";

let map;
let userMarker = null;
let scanLayer = null;

function $(id) { return document.getElementById(id); }

function getSavedScans() {
  try { return JSON.parse(localStorage.getItem(LS_SCANS_KEY) || "[]"); }
  catch { return []; }
}

// Choose color based on EcoScore
function scoreColor(score) {
  const s = Number(score ?? 0);
  if (s >= 75) return "green";
  if (s >= 40) return "orange";
  return "red";
}

// Simple colored circle marker
function makeCircleMarker(lat, lon, score, label) {
  const color = scoreColor(score);
  return L.circleMarker([lat, lon], {
    radius: 9,
    weight: 2,
    opacity: 1,
    fillOpacity: 0.85,
    color: color === "green" ? "#39FF14" : color === "orange" ? "#ff9f43" : "#ff4d4d",
    fillColor: color === "green" ? "#39FF14" : color === "orange" ? "#ff9f43" : "#ff4d4d"
  }).bindPopup(label);
}

async function getLocation() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error("Geolocation unsupported"));
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: true,
      timeout: 8000,
      maximumAge: 60000
    });
  });
}

function initMap() {
  // Default: Dubai-ish (since you're in UAE time). Change if you want.
  const defaultCenter = [25.2048, 55.2708];

  map = L.map("map", {
    zoomControl: false
  }).setView(defaultCenter, 12);

  // OSM tiles
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors'
  }).addTo(map);

  // Layer groups
  scanLayer = L.layerGroup().addTo(map);

  // Add zoom control on bottom-right (fits phone UI)
  L.control.zoom({ position: "bottomright" }).addTo(map);
}

async function locateUser() {
  const tagline = $("mapTagline");
  tagline.textContent = "Locating…";

  try {
    const pos = await getLocation();
    const lat = pos.coords.latitude;
    const lon = pos.coords.longitude;

    if (userMarker) map.removeLayer(userMarker);

    userMarker = L.marker([lat, lon]).addTo(map).bindPopup("You are here");
    map.setView([lat, lon], 15);

    tagline.textContent = "Showing your current location";
  } catch (e) {
    console.log(e);
    tagline.textContent = "Location permission denied (map still works)";
    alert("Could not access location. Allow permission or continue without it.");
  }
}

// Show scans on the map.
// IMPORTANT: your saved scans currently do NOT include coordinates.
// So we’ll:
// A) If scan has lat/lon -> plot real point
// B) Else: place them as “near you” (demo mode) so judges see markers.
// You can upgrade later by saving GPS when saving a scan.
async function showScans() {
  const scans = getSavedScans();
  const tagline = $("mapTagline");

  scanLayer.clearLayers();

  if (!scans.length) {
    tagline.textContent = "No saved scans yet — save one in Vault";
    alert("No saved scans found. Do a deep scan and press SAVE TO VAULT first.");
    return;
  }

  // Try to use user location to anchor demo pins
  let baseLat = 25.2048, baseLon = 55.2708;
  try {
    const pos = await getLocation();
    baseLat = pos.coords.latitude;
    baseLon = pos.coords.longitude;
  } catch {
    // no-op
  }

  let plotted = 0;

  scans.slice(0, 30).forEach((s, i) => {
    const data = s?.data || {};
    const score = data.ecoScore ?? 0;
    const label = data.label ?? "Scan";
    const name = s?.name ?? `Scan ${i + 1}`;
    const date = s?.savedAt ? new Date(s.savedAt).toLocaleString() : "";

    // If you later store coords, support it:
    // s.location = { lat, lon }
    const lat = s?.location?.lat;
    const lon = s?.location?.lon;

    // Demo fallback: spread around base location
    const demoLat = baseLat + (Math.random() - 0.5) * 0.01; // ~1km
    const demoLon = baseLon + (Math.random() - 0.5) * 0.01;

    const finalLat = (typeof lat === "number") ? lat : demoLat;
    const finalLon = (typeof lon === "number") ? lon : demoLon;

    const popup = `
      <div style="font-size:12px; line-height:1.4;">
        <strong>${name}</strong><br/>
        EcoScore: <strong>${score}</strong> (${label})<br/>
        <span style="opacity:0.75;">${date}</span><br/>
        <span style="opacity:0.7;">${(typeof lat === "number") ? "GPS pinned" : "Demo placement (no GPS saved)"}</span>
      </div>
    `;

    makeCircleMarker(finalLat, finalLon, score, popup).addTo(scanLayer);
    plotted++;
  });

  // Fit map view to markers
  const bounds = scanLayer.getBounds();
  if (bounds.isValid()) map.fitBounds(bounds.pad(0.25));

  const hotspots = scans.filter(s => (s?.data?.ecoScore ?? 0) < 40).length;
  tagline.textContent = `${plotted} scans plotted • ${hotspots} noise hotspots`;
}

function wireUI() {
  $("btnLocate")?.addEventListener("click", locateUser);
  $("btnShowScans")?.addEventListener("click", showScans);
}

window.addEventListener("DOMContentLoaded", () => {
  initMap();
  wireUI();

  // Auto-locate once (optional; you can remove this if you prefer manual)
  // locateUser();
});
