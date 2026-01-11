// Settings page logic:
// - theme toggle (persisted)
// - stats from localStorage biobeat_scans
// - location save (optional)
// - clear/export utilities

const LS_THEME_KEY = "biobeat_theme";
const LS_SCANS_KEY = "biobeat_scans";
const LS_LOC_KEY = "biobeat_location";

function $(id) { return document.getElementById(id); }

function getSavedScans() {
  try { return JSON.parse(localStorage.getItem(LS_SCANS_KEY) || "[]"); }
  catch { return []; }
}

function setTheme(theme) {
  // theme: "dark" | "light"
  if (theme === "light") {
    document.body.setAttribute("data-theme", "light");
    $("themeLight")?.classList.add("active");
    $("themeDark")?.classList.remove("active");
  } else {
    document.body.removeAttribute("data-theme");
    $("themeDark")?.classList.add("active");
    $("themeLight")?.classList.remove("active");
  }
  localStorage.setItem(LS_THEME_KEY, theme);
}

function loadTheme() {
  const t = localStorage.getItem(LS_THEME_KEY) || "dark";
  setTheme(t);
}

function withinLastDays(iso, days) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return false;
  const now = new Date();
  const ms = days * 24 * 60 * 60 * 1000;
  return (now - d) <= ms;
}

function computeStats(scans) {
  const total = scans.length;

  let best = null;
  let latest = null;

  if (scans.length > 0) {
    // Your vault saves newest first; still handle just in case:
    const byTime = scans.slice().sort((a, b) => new Date(b.savedAt) - new Date(a.savedAt));
    latest = byTime[0];

    best = scans.reduce((acc, s) => {
      const eco = s?.data?.ecoScore ?? null;
      if (eco === null || eco === undefined) return acc;
      if (!acc) return s;
      const accEco = acc?.data?.ecoScore ?? -1;
      return eco > accEco ? s : acc;
    }, null);
  }

  const last7 = scans.filter(s => withinLastDays(s.savedAt, 7)).length;

  return {
    total,
    last7,
    bestEco: best?.data?.ecoScore ?? "--",
    latestEco: latest?.data?.ecoScore ?? "--"
  };
}

function renderStats() {
  const scans = getSavedScans();
  const stats = computeStats(scans);

  $("statTotal").textContent = String(stats.total);
  $("stat7d").textContent = String(stats.last7);
  $("statBest").textContent = String(stats.bestEco);
  $("statLatest").textContent = String(stats.latestEco);
}

function saveLocation(loc) {
  localStorage.setItem(LS_LOC_KEY, JSON.stringify(loc));
}

function loadLocation() {
  try {
    const raw = localStorage.getItem(LS_LOC_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function renderLocation() {
  const loc = loadLocation();
  if (!loc) {
    $("locAddress").textContent = "Not set";
    $("locCoords").textContent = "--";
    $("locUpdated").textContent = "--";
    return;
  }
  $("locAddress").textContent = loc.address || "Saved location";
  $("locCoords").textContent = loc.coords || "--";
  $("locUpdated").textContent = loc.updatedAt || "--";
}

// Lightweight “address” fallback without reverse geocoding (no external API):
// We label as "Lat, Lon" and allow user to rename later if you want.
async function getLocation() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error("Geolocation not supported"));
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: true,
      timeout: 8000,
      maximumAge: 60000
    });
  });
}

function wireButtons() {
  $("manageAccountBtn")?.addEventListener("click", () => {
    alert("Manage Account (demo)\nThis button is a placeholder for login/profile.");
  });

  $("themeDark")?.addEventListener("click", () => setTheme("dark"));
  $("themeLight")?.addEventListener("click", () => setTheme("light"));

  $("getLocationBtn")?.addEventListener("click", async () => {
    const btn = $("getLocationBtn");
    btn.disabled = true;
    btn.textContent = "Getting…";
    try {
      const pos = await getLocation();
      const lat = pos.coords.latitude.toFixed(5);
      const lon = pos.coords.longitude.toFixed(5);
      const now = new Date().toLocaleString();

      // No reverse geocoding here to keep it offline + simple
      const loc = {
        address: "Current location (approx.)",
        coords: `${lat}, ${lon}`,
        updatedAt: now
      };
      saveLocation(loc);
      renderLocation();
      alert("Location saved ✅");
    } catch (e) {
      alert("Location failed. You can continue without it.");
      console.log(e);
    } finally {
      btn.disabled = false;
      btn.textContent = "Use current";
    }
  });

  $("clearVaultBtn")?.addEventListener("click", () => {
    const ok = confirm("Clear all saved scans from this device?");
    if (!ok) return;
    localStorage.setItem(LS_SCANS_KEY, "[]");
    renderStats();
    alert("Vault cleared ✅");
  });

  $("exportBtn")?.addEventListener("click", () => {
    const scans = getSavedScans();
    const loc = loadLocation();
    const payload = {
      exportedAt: new Date().toISOString(),
      scansCount: scans.length,
      bestEcoScore: scans.reduce((m, s) => Math.max(m, (s?.data?.ecoScore ?? 0)), 0),
      location: loc || null,
      scans: scans
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "biobeat_export.json";
    a.click();
    URL.revokeObjectURL(url);
  });
}

window.addEventListener("DOMContentLoaded", () => {
  loadTheme();
  renderStats();
  renderLocation();
  wireButtons();
});
