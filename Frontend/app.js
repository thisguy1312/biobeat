console.log("✅ app.js loaded v2");
const HOST = window.location.hostname || "127.0.0.1";
const API_BASE = `http://${HOST}:5000`;
console.log("API_BASE =", API_BASE);




let liveStream = null;
let meterRecorder = null;
let isListening = false;
let lastDeepResult = null;
let audioCtx = null;
let analyser = null;
let meterRAF = null;


// --- DOM helpers ---
const $ = (id) => document.getElementById(id);

function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }

// Gauge math: circle r=70 => circumference ~ 2πr = 439.8 ~ 440
const CIRC = 440;
function setGaugeByScore(score0to100) {
  const progress = $("gaugeProgress");
  const value = $("gaugeValue");
  if (!progress || !value) return;

  // score 100 => dashoffset 0 ; score 0 => dashoffset 440
  const offset = CIRC - (clamp(score0to100, 0, 100) / 100) * CIRC;
  progress.style.strokeDasharray = String(CIRC);
  progress.style.strokeDashoffset = String(offset);
}

function noiseToUI(rms) {
  // rms ~ 0..1 (very small when quiet)
  const safe = Math.max(rms || 0, 1e-8);
  const dbfs = 20 * Math.log10(safe); // -160..0

  // Map -80dBFS..0dBFS -> 0..100 for UI
  const pseudoDb = Math.round(clamp(((dbfs + 80) / 80) * 100, 0, 100));

  let bucket = "Low";
  if (pseudoDb >= 70) bucket = "High";
  else if (pseudoDb >= 40) bucket = "Medium";

  return { pseudoDb, bucket };
}


// --- Descriptions: small differences produce different text ---
function buildDeepSummary(data) {
  // Use multiple factors so AAAAAA vs AAAAAB changes output
  const score = data.ecoScore ?? 0;
  const dominance = data.dominance ?? "Noise";
  const bio = data.bioRatio ?? 0;
  const variety = data.varietyScore ?? 0;
  const birds = data.birdActivity ?? 0;
  const noise = data.noiseLevel ?? 0;

  const { pseudoDb } = noiseToUI(noise);

  const bands = [];
  if (score >= 80) bands.push("high-eco");
  else if (score >= 50) bands.push("mid-eco");
  else bands.push("low-eco");

  if (dominance === "Nature") bands.push("nature-dom");
  else bands.push("noise-dom");

  if (variety >= 0.65) bands.push("rich-variety");
  else if (variety >= 0.35) bands.push("some-variety");
  else bands.push("flat-spectrum");

  if (birds >= 3) bands.push("multi-species");
  else if (birds >= 1) bands.push("some-birds");
  else bands.push("no-birds");

  if (pseudoDb >= 70) bands.push("loud");
  else if (pseudoDb >= 40) bands.push("moderate");
  else bands.push("quiet");

  // Pick a paragraph based on combination (many unique outputs)
  const key = bands.join("|");

  // A small template bank (hackathon-ready). Enough to feel “smart”.
  const templates = [
    {
      match: (k) => k.includes("high-eco") && k.includes("nature-dom") && k.includes("multi-species"),
      text: `This soundscape is thriving. Multiple species signals strong biodiversity and a stable habitat. Noise pressure is low enough for birds to communicate clearly—this is the kind of acoustic environment communities should protect and replicate.`
    },
    {
      match: (k) => k.includes("mid-eco") && k.includes("nature-dom") && k.includes("loud"),
      text: `Nature is present, but it’s competing with loud human noise. Birds can still be detected, however the environment is under acoustic stress. Small community actions (buffer planting + quiet zones) can raise this location into a “Healthy” range.`
    },
    {
      match: (k) => k.includes("mid-eco") && k.includes("noise-dom") && k.includes("some-birds"),
      text: `This area shows signs of life, but noise dominates the soundscape. It may be close to traffic, machinery, or echoing hard surfaces. Improving micro-habitats (shrubs, shaded corners, reduced idling) can help wildlife return.`
    },
    {
      match: (k) => k.includes("low-eco") && k.includes("noise-dom") && k.includes("flat-spectrum"),
      text: `Human-made noise overwhelms the environment, and the spectrum is relatively flat—typical of engines, AC systems, and road hum. This reduces biodiversity by masking communication and discouraging nesting. Focus on noise reduction + green buffers.`
    },
    {
      match: (k) => k.includes("low-eco") && k.includes("noise-dom") && k.includes("quiet"),
      text: `This area is quiet, but biodiversity signals are still low. That can happen in empty urban corridors or heavily maintained lawns with little habitat. Adding native plants, water sources, and shelter can increase variety and attract species over time.`
    }
  ];

  const found = templates.find(t => t.match(key));
  if (found) return found.text;

  // fallback: still varies
  return `EcoScore ${score} with ${dominance.toLowerCase()} dominance. Variety is ${Math.round(variety*100)}% and bird activity is ${birds}. Noise proxy is ${pseudoDb}. Small changes in noise + habitat features can noticeably improve future scans.`;
}

function buildArticleSuggestions(data) {
  const dominance = data.dominance ?? "Noise";
  const variety = data.varietyScore ?? 0;
  const birds = data.birdActivity ?? 0;

  const articles = [];

  if (dominance === "Noise") {
    articles.push({ title: "How noise pollution affects biodiversity", desc: "Why traffic/AC noise reduces bird communication and habitat quality." });
    articles.push({ title: "Creating quiet zones in parks & schools", desc: "Simple signage + layout changes that reduce noise impact." });
  } else {
    articles.push({ title: "Why nature soundscapes matter for community health", desc: "How biophony supports well-being and ecosystem stability." });
  }

  if (birds === 0) {
    articles.push({ title: "Attracting birds ethically: native plants & water", desc: "Practical steps that increase habitat quality over time." });
  } else if (birds >= 3) {
    articles.push({ title: "Indicator species and what they reveal", desc: "What certain birds can imply about local ecology." });
  }

  if (variety < 0.35) {
    articles.push({ title: "Boosting habitat complexity in small spaces", desc: "Shrubs, ground cover, and layered planting for more life." });
  }

  return articles.slice(0, 4);
}

function renderArticles(articles) {
  const container = $("articleList");
  if (!container) return;
  container.innerHTML = "";
  articles.forEach((a) => {
    const card = document.createElement("div");
    card.className = "glass-card";
    card.style.padding = "12px";
    card.innerHTML = `<strong style="display:block; margin-bottom:6px;">${a.title}</strong>
                      <span style="font-size:12px; opacity:0.75; line-height:1.4;">${a.desc}</span>`;
    container.appendChild(card);
  });
}

// --- Save to Vault (localStorage) ---
function getSavedScans() {
  try { return JSON.parse(localStorage.getItem("biobeat_scans") || "[]"); }
  catch { return []; }
}
function saveScan(scanObj) {
  const scans = getSavedScans();
  scans.unshift(scanObj);
  localStorage.setItem("biobeat_scans", JSON.stringify(scans.slice(0, 50)));
}

// --- API calls ---
async function postAudio(endpoint, blob) {
  const form = new FormData();
  form.append("audio", blob, "clip.webm");

  const res = await fetch(`${API_BASE}${endpoint}`, { method: "POST", body: form });

  const text = await res.text(); // read body even on error

  if (!res.ok) {
    // try to parse JSON error
    try {
      const j = JSON.parse(text);
      const detail = j.detail ? `\n${j.detail}` : "";
      throw new Error(`${endpoint} failed (HTTP ${res.status}): ${j.error || text}${detail}`);
    } catch {
      throw new Error(`${endpoint} failed (HTTP ${res.status}): ${text}`);
    }
  }

  // success
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Non-JSON response from ${endpoint}: ${text}`);
  }
}


// --- Live meter recording loop ---
async function startLiveMeter() {
  if (isListening) return;

  // get mic stream once
  if (!liveStream) {
    liveStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  }

  // create audio context + analyser
  if (!audioCtx) {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  }
  if (audioCtx.state === "suspended") {
    try { await audioCtx.resume(); } catch {}
  }

  const source = audioCtx.createMediaStreamSource(liveStream);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 2048;
  source.connect(analyser);

  const timeData = new Float32Array(analyser.fftSize);

  function tick() {
    // pause UI updates during deep listen recording
    if (!analyser) return;
    if (!isListening) {
      analyser.getFloatTimeDomainData(timeData);

      // compute RMS
      let sum = 0;
      for (let i = 0; i < timeData.length; i++) {
        const v = timeData[i];
        sum += v * v;
      }
      const rms = Math.sqrt(sum / timeData.length);

      // convert RMS -> UI
      const noiseInfo = noiseToUI(rms);

      // Update volume UI
      $("volumeFill").style.width = `${noiseInfo.pseudoDb}%`;
      $("volumeDb").textContent = `${noiseInfo.pseudoDb} dB`;

      // Eco score: quieter => higher eco
      const ecoInstant = Math.round(100 - noiseInfo.pseudoDb);

      setGaugeByScore(ecoInstant);
      $("gaugeValue").textContent = "Live";

      // simple live labels (you can get fancier later)
      $("noiseMetric").textContent = `🔊 ${noiseInfo.pseudoDb >= 55 ? "Noise" : "Nature"} Dominant`;
      $("speciesMetric").textContent = `🐦 Variety: --%`;
      $("habitatStatus").textContent = `Live • Live Eco ${ecoInstant}`;
    }

    meterRAF = requestAnimationFrame(tick);
  }

  if (meterRAF) cancelAnimationFrame(meterRAF);
  tick();
}


// --- Deep listen (5 seconds) ---
async function deepListen5s() {
  if (!liveStream) {
    liveStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  }

  isListening = true;

  const btn = $("listenBtn");
  btn.disabled = true;
  btn.style.background = "#ffffff";
  btn.textContent = "LISTENING...";

  const deepRecorder = new MediaRecorder(liveStream, { mimeType: "audio/webm" });
  const chunks = [];

  deepRecorder.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };

  const finished = new Promise((resolve) => {
    deepRecorder.onstop = async () => {
      try {
        const blob = new Blob(chunks, { type: "audio/webm" });
        const data = await postAudio("/listen", blob);
        lastDeepResult = data;

        // Fill overlay UI
        $("deepScore").textContent = `${data.ecoScore}`;
        $("deepDominance").textContent = `${data.dominance} (${Math.round((data.bioRatio ?? 0) * 100)}%)`;
        $("deepVariety").textContent = `${Math.round((data.varietyScore ?? 0) * 100)}%`;

        $("deepSummary").textContent = buildDeepSummary(data);

        // Species list
        const list = $("speciesList");
        list.innerHTML = "";
        const species = data.topSpecies ?? [];
        if (!species.length) {
          list.innerHTML = `<span style="opacity:0.75;">No species confidently detected (or BirdNET unavailable). Try a quieter spot.</span>`;
        } else {
          species.forEach(s => {
            const row = document.createElement("div");
            row.style.display = "flex";
            row.style.justifyContent = "space-between";
            row.style.marginBottom = "8px";
            row.innerHTML = `<span>${s.name}</span><span style="opacity:0.7;">${Math.round((s.confidence ?? 0) * 100)}%</span>`;
            list.appendChild(row);
          });
        }

        // Actions
        const actionList = $("actionList");
        actionList.innerHTML = "";
        (data.prescription ?? []).forEach(p => {
          const li = document.createElement("li");
          li.textContent = p;
          actionList.appendChild(li);
        });

        // Improve link with scan context
        $("improveLink").href =
          `improve.html?eco=${encodeURIComponent(data.ecoScore)}&dom=${encodeURIComponent(data.dominance)}&var=${encodeURIComponent(Math.round((data.varietyScore ?? 0) * 100))}`;

        // Articles
        renderArticles(buildArticleSuggestions(data));

        // Open overlay
        $("resultOverlay").style.display = "block";

      } catch (err) {
        alert("Deep listen failed. Is backend running on :5000?");
        console.log(err);
      } finally {
        btn.disabled = false;
        btn.style.background = "#39FF14";
        btn.textContent = "LISTEN (5s)";
        isListening = false;
        resolve();
      }
    };
  });

  deepRecorder.start();
  setTimeout(() => deepRecorder.stop(), 5000);

  return finished;
}

// --- Overlay actions ---
function wireOverlayButtons() {
  $("closeOverlay")?.addEventListener("click", () => {
    $("resultOverlay").style.display = "none";
  });

  $("saveScanBtn")?.addEventListener("click", () => {
    if (!lastDeepResult) return;

    // Save a friendly name (simple hackathon approach)
    const name = prompt("Name this scan (e.g., 'School Garden', 'Park Gate')", "New Scan");
    const saved = {
      id: lastDeepResult.fileId ?? crypto.randomUUID(),
      name: name || "Saved Scan",
      savedAt: new Date().toISOString(),
      data: lastDeepResult
    };
    saveScan(saved);
    alert("Saved to Vault ✅");
  });
}

// --- Visualizer animation (keep yours) ---
function animateBars() {
  const bars = document.querySelectorAll('.bar');
  if (bars.length === 0) return;
  bars.forEach(bar => {
    const height = Math.random() * 40 + 5;
    bar.style.height = `${height}px`;
  });
}

// --- Boot ---
window.addEventListener("DOMContentLoaded", async () => {
  wireOverlayButtons();

  if ($("bars")) setInterval(animateBars, 150);

  // Start live meter automatically
  try {
    await startLiveMeter();
  } catch (err) {
    alert("Deep listen failed:\n" + (err?.message || err));
    console.log("Deep listen error:", err);
  }


  // Listen button
  $("listenBtn")?.addEventListener("click", deepListen5s);
});
