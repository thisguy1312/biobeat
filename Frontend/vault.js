function getSavedScans() {
  try { return JSON.parse(localStorage.getItem("biobeat_scans") || "[]"); }
  catch { return []; }
}

function openOverlay(scan) {
  document.getElementById("vaultTitle").textContent = scan.name;
  const d = scan.data;
  const body = `
EcoScore: ${d.ecoScore} (${d.label})
Dominance: ${d.dominance} • BioRatio: ${Math.round((d.bioRatio||0)*100)}% • Variety: ${Math.round((d.varietyScore||0)*100)}%
Bird activity: ${d.birdActivity}
Top species: ${(d.topSpecies||[]).map(s => s.name).join(", ") || "None"}
Actions: ${(d.prescription||[]).map(p => "• " + p).join("\n")}
  `;
  document.getElementById("vaultBody").textContent = body;
  document.getElementById("vaultOverlay").style.display = "block";
}

window.addEventListener("DOMContentLoaded", () => {
  const list = document.getElementById("vaultList");
  const scans = getSavedScans();

  list.innerHTML = "";
  if (!scans.length) {
    list.innerHTML = `<div class="glass-card" style="opacity:0.7;">No saved scans yet. Do a deep scan and save it.</div>`;
  } else {
    scans.forEach((s) => {
      const card = document.createElement("div");
      card.className = "card glass-card";
      card.style.cursor = "pointer";
      const date = new Date(s.savedAt).toLocaleDateString();
      card.innerHTML = `<span>📅 ${date}</span> <strong style="margin-left:10px;">${s.name}</strong>`;
      card.onclick = () => openOverlay(s);
      list.appendChild(card);
    });
  }

  document.getElementById("closeVaultOverlay").onclick = () => {
    document.getElementById("vaultOverlay").style.display = "none";
  };

  document.getElementById("reScanBtn").onclick = () => {
    window.location.href = "index.html";
  };
});
