import os
import uuid
import subprocess
from datetime import datetime

from flask import Flask, jsonify, request
from flask_cors import CORS
from werkzeug.utils import secure_filename  # ✅ FIX: needed for /meter

# -----------------------
# BirdNET safe import
# -----------------------
BIRDNET_AVAILABLE = True
try:
    from birdnetlib import Recording
    from birdnetlib.analyzer import Analyzer
except Exception as e:
    BIRDNET_AVAILABLE = False
    Recording = None
    Analyzer = None
    print("BirdNET unavailable:", repr(e))

# -----------------------
# App setup
# -----------------------
app = Flask(__name__)
CORS(app)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
UPLOAD_DIR = os.path.join(BASE_DIR, "uploads")
os.makedirs(UPLOAD_DIR, exist_ok=True)

# ✅ FIX: Analyzer() can fail even if imports work, so guard it.
analyzer = None
if BIRDNET_AVAILABLE:
    try:
        analyzer = Analyzer()
    except Exception as e:
        print("BirdNET Analyzer init failed:", repr(e))
        analyzer = None
        BIRDNET_AVAILABLE = False

SCAN_HISTORY = []  # in-memory


# -----------------------
# Audio utilities
# -----------------------
def convert_to_wav(input_path: str, output_path: str) -> None:
    """
    Convert uploaded audio to mono WAV using ffmpeg.
    Uses PCM s16le and strips any video track to avoid weird webm issues.
    """
    cmd = [
        "ffmpeg", "-y",
        "-i", input_path,
        "-vn",                 # ✅ ignore any video track
        "-ac", "1",            # mono
        "-ar", "48000",        # sample rate
        "-acodec", "pcm_s16le",# ✅ standard wav codec
        output_path
    ]

    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    if proc.returncode != 0:
        raise RuntimeError("ffmpeg failed:\n" + (proc.stderr[-2000:] if proc.stderr else "No stderr"))


def save_and_prepare_audio(uploaded_file) -> tuple[str, str, str]:
    """Saves uploaded file and converts to WAV. Returns (file_id, saved_path, wav_path)."""
    file_id = str(uuid.uuid4())

    _, ext = os.path.splitext(uploaded_file.filename or "")
    if not ext:
        ext = ".webm"

    saved_path = os.path.join(UPLOAD_DIR, f"{file_id}{ext}")
    uploaded_file.save(saved_path)

    wav_path = os.path.join(UPLOAD_DIR, f"{file_id}.wav")

    # ✅ this MUST happen for librosa
    convert_to_wav(saved_path, wav_path)

    if not os.path.exists(wav_path):
        raise RuntimeError(f"WAV not created: {wav_path}")

    return file_id, saved_path, wav_path




# -----------------------
# Feature extraction
# -----------------------
def quick_sound_features(wav_path: str) -> dict:
    """Fast features for deep listen."""
    import numpy as np
    import librosa

    y, sr = librosa.load(wav_path, sr=22050, mono=True)

    rms = librosa.feature.rms(y=y)[0]
    noise_level = float(np.mean(rms))

    centroid = float(np.mean(librosa.feature.spectral_centroid(y=y, sr=sr)[0]))
    bandwidth = float(np.mean(librosa.feature.spectral_bandwidth(y=y, sr=sr)[0]))

    variety = max(0.0, min(1.0, bandwidth / 4500.0))
    bio_score = 0.6 * min(1.0, centroid / 3200.0) + 0.4 * min(1.0, bandwidth / 4500.0)
    bio_ratio = max(0.0, min(1.0, bio_score))

    # NEW: low frequency energy ratio (< 1kHz)
    S = np.abs(librosa.stft(y, n_fft=1024, hop_length=256)) ** 2
    freqs = librosa.fft_frequencies(sr=sr, n_fft=1024)

    low_band = (freqs >= 0) & (freqs < 1000)
    total_energy = float(np.sum(S) + 1e-9)
    low_energy = float(np.sum(S[low_band, :]))
    low_freq_ratio = max(0.0, min(1.0, low_energy / total_energy))

    return {
        "noiseLevel": noise_level,
        "centroid": centroid,
        "bandwidth": bandwidth,
        "varietyScore": variety,
        "bioRatio": bio_ratio,
        "lowFreqRatio": low_freq_ratio
    }



# -----------------------
# Scoring
# -----------------------

def traffic_likeness(low_freq_ratio: float, noise_level: float, centroid: float) -> float:
    """
    0..1 estimate: high if low-frequency energy dominates + loud + low centroid.
    Traffic/AC hum tends to be low-frequency heavy and lowers centroid.
    """
    lf = max(0.0, min(1.0, low_freq_ratio))
    nl = max(0.0, min(1.0, noise_level * 8.0))   # scale RMS into 0..1-ish
    c  = max(0.0, min(1.0, 1.0 - (centroid / 2500.0)))  # lower centroid => more traffic-like
    return max(0.0, min(1.0, 0.55*lf + 0.30*nl + 0.15*c))

def meter_score(noise_level: float, bio_ratio: float, variety_score: float) -> tuple[int, str, dict]:
    """Live score that flickers nicely."""
    noise_penalty = min(70.0, noise_level * 3500.0)
    nature_points = (bio_ratio * 55.0) + (variety_score * 25.0)
    base = 20.0
    eco = int(max(0, min(100, base + nature_points - noise_penalty)))

    if eco >= 70:
        label = "Healthy"
    elif eco >= 35:
        label = "Stressed"
    else:
        label = "Noise Dominant"

    dominance = "Nature" if bio_ratio >= 0.55 else "Noise"
    dominance_strength = int(max(0, min(100, abs(bio_ratio - 0.5) * 200)))

    return eco, label, {"dominance": dominance, "dominanceStrength": dominance_strength}


def listen_score(
    bird_strength: float,
    noise_level: float,
    bio_ratio: float,
    variety_score: float,
    low_freq_ratio: float,
    centroid: float
) -> tuple[int, str, str]:
    """
    Returns (eco, label, dominance)
    Designed to be 'vague-friendly' for repeated bird calls.
    """
    t_like = traffic_likeness(low_freq_ratio, noise_level, centroid)

    # Nature points from spectral features
    nature_points = (bio_ratio * 35.0) + (variety_score * 35.0)

    # Bird presence points (works even if 1 species repeats)
    bird_points = bird_strength * 40.0

    # Noise penalty: loudness matters, but less if birds are strong
    base_noise = min(55.0, noise_level * 2800.0)

    # If birds are present, don't punish loudness as strongly
    noise_penalty = base_noise * (1.0 - 0.70 * bird_strength)

    # If it's traffic-like, add extra penalty
    noise_penalty += min(25.0, t_like * 25.0)

    eco = int(max(0, min(100, 20.0 + nature_points + bird_points - noise_penalty)))

    # Dominance: more permissive
    dominance = "Nature" if (bird_strength >= 0.35 or bio_ratio >= 0.55) else "Noise"

    if eco >= 75:
        label = "Healthy"
    elif eco >= 40:
        label = "Stressed"
    else:
        label = "Noise Dominant"

    # VAGUE-FRIENDLY OVERRIDE:
    # If bird strength is clearly present, never call it Noise Dominant
    if bird_strength >= 0.45 and label == "Noise Dominant":
        label = "Stressed"

    return eco, label, dominance



def quick_noise_estimate_from_bytes(file_path: str) -> float:
    """
    Fallback noise estimator for short webm blobs.
    Does NOT use ffmpeg or librosa.
    """
    try:
        size = os.path.getsize(file_path)
        return min(1.0, size / 50000)  # simple stable proxy
    except:
        return 0.0


def prescriptions(
    label: str,
    dominance: str,
    traffic_like: float = 0.0,
    bird_strength: float = 0.0,
    low_freq_ratio: float = 0.0
) -> list[str]:
    """
    Generate nuanced, judge-friendly prescriptions.
    More variety, less repetitive 'traffic' advice.
    """

    # -----------------------
    # HEALTHY
    # -----------------------
    if label == "Healthy":
        if bird_strength >= 0.65:
            return [
                "Strong natural soundscape detected with clear biological signals.",
                "Preserve this area by minimizing sudden loud activity, especially during dawn and dusk.",
                "Re-scan at the same time on different days to track biodiversity consistency."
            ]

        return [
            "Healthy balance between natural and ambient sounds.",
            "Maintain calm conditions and avoid introducing new persistent noise sources.",
            "Long-term monitoring helps detect subtle changes before degradation occurs."
        ]

    # -----------------------
    # STRESSED — Nature dominant
    # -----------------------
    if label == "Stressed" and dominance == "Nature":
        if bird_strength >= 0.45:
            return [
                "Bird activity is present but partially masked by environmental noise or echo.",
                "Try recording slightly further from walls or hard surfaces to reduce sound reflections.",
                "Small habitat improvements (shrubs, flowering plants, water sources) can strengthen biodiversity signals."
            ]

        return [
            "Natural sounds are present but inconsistent or weak.",
            "This may indicate limited habitat quality or intermittent disturbance.",
            "Improving shelter and plant diversity can help stabilize wildlife presence."
        ]

    # -----------------------
    # STRESSED — Noise dominant but not traffic-heavy
    # -----------------------
    if label == "Stressed" and dominance == "Noise" and traffic_like < 0.45:
        return [
            "This soundscape is mixed: human-made sounds are masking natural signals.",
            "Noise may be intermittent (voices, echoes, distant activity) rather than constant traffic.",
            "Try moving a few meters to find a quieter micro-zone and re-scan.",
            "Reducing reflective surfaces or recording closer to vegetation can improve results."
        ]

    # -----------------------
    # STRESSED — Traffic-like noise
    # -----------------------
    if label == "Stressed" and traffic_like >= 0.45:
        return [
            "Low-frequency noise suggests nearby engines, traffic, or mechanical systems.",
            "Natural sounds may still be present but are being suppressed.",
            "Re-scan further from roads, generators, or air-conditioning units.",
            "Vegetation buffers and distance from noise sources can significantly improve sound quality."
        ]

    # -----------------------
    # NOISE DOMINANT — Clear traffic/engine profile
    # -----------------------
    if label == "Noise Dominant" and traffic_like >= 0.65:
        return [
            "Persistent low-frequency noise dominates this soundscape (traffic or engine-like).",
            "Such noise masks animal communication and discourages wildlife presence.",
            "Move deeper into green spaces or away from roads and vents to locate a healthier micro-zone.",
            "Community-scale solutions include traffic calming, noise barriers, and dense vegetation buffers."
        ]

    # -----------------------
    # NOISE DOMINANT — Loud but not traffic-like
    # -----------------------
    if label == "Noise Dominant" and traffic_like < 0.65 and bird_strength < 0.25:
        return [
            "Loud broadband sound dominates, but it does not resemble typical traffic noise.",
            "This may be caused by indoor echo, crowd noise, machinery, or amplified sound.",
            "Try lowering sound sources, reducing echo, or moving to an open outdoor area.",
            "Re-scan at a quieter moment to compare conditions."
        ]

    # -----------------------
    # NOISE DOMINANT — False BirdNET cases (vague-safe)
    # -----------------------
    if label == "Noise Dominant" and bird_strength >= 0.30:
        return [
            "Some bird-like acoustic patterns were detected, but strong noise is still dominant.",
            "This can occur when natural sounds are overwhelmed by louder human activity.",
            "Reducing background noise or increasing distance from sound sources may reveal clearer biodiversity signals."
        ]

    # -----------------------
    # FALLBACK (should rarely hit)
    # -----------------------
    return [
        "This soundscape is heavily influenced by non-natural noise.",
        "Try scanning in a quieter location or at a different time of day.",
        "Repeated scans can help identify patterns and better locations for biodiversity monitoring."
    ]




# -----------------------
# BirdNET
# -----------------------
def detect_species(
    wav_path: str,
    low_freq_ratio: float,
    noise_level: float,
    centroid: float,
    top_n: int = 3,
    min_conf: float = 0.35
) -> tuple[list[dict], int, float]:
    """
    Returns (top_species, unique_species_count, bird_strength 0..1)
    bird_strength is used for 'nature present' even if only 1-2 birds repeated.
    """
    if not BIRDNET_AVAILABLE or analyzer is None:
        return [], 0, 0.0

    rec = Recording(analyzer, wav_path)
    rec.analyze()
    dets = rec.detections or []

    # Filter by confidence (slightly higher to reduce traffic false positives)
    dets = [d for d in dets if float(d.get("confidence", 0.0)) >= min_conf]
    if not dets:
        return [], 0, 0.0

    dets.sort(key=lambda d: float(d.get("confidence", 0.0)), reverse=True)

    # Unique species count (still useful, but not the main signal)
    seen = set()
    unique = []
    for d in dets:
        name = d.get("common_name") or d.get("scientific_name") or "Unknown"
        if name not in seen:
            seen.add(name)
            unique.append(name)
    bird_activity = len(unique)

    # Bird strength: use detection volume + avg confidence
    confs = [float(d.get("confidence", 0.0)) for d in dets]
    avg_conf = sum(confs) / max(1, len(confs))
    det_count = len(dets)

    # Strength rises with more detections, even if same species repeats
    strength = (avg_conf * 0.8) + (min(1.0, det_count / 10.0) * 0.6)
    strength = max(0.0, min(1.0, strength))

    # NEW: reduce trust in BirdNET when the audio is very traffic-like
    t_like = traffic_likeness(low_freq_ratio, noise_level, centroid)
    # If traffic-likeness is high, cap strength unless confidence is very high
    if t_like > 0.65 and avg_conf < 0.75:
        strength *= 0.35

    # Top species list
    top_species = []
    for name in unique[:top_n]:
        best_conf = max(
            float(d.get("confidence", 0.0))
            for d in dets
            if (d.get("common_name") == name or d.get("scientific_name") == name)
        )
        top_species.append({"name": name, "confidence": round(best_conf, 3)})

    return top_species, bird_activity, strength




# -----------------------
# Improve plan engine
# -----------------------
def generate_improve_plan(scan: dict, context: dict) -> dict:
    eco = int(scan.get("ecoScore", 0))
    label = scan.get("label", "Stressed")
    dominance = scan.get("dominance", "Noise")
    noise = float(scan.get("noiseLevel", 0.0))
    var = float(scan.get("varietyScore", 0.0))
    birds = int(scan.get("birdActivity", 0))

    location_type = (context.get("locationType") or "urban").lower()
    near_road = bool(context.get("nearRoad", False))
    space_size = (context.get("spaceSize") or "medium").lower()

    pseudo_db = int(max(10, min(100, noise * 5000)))
    noise_band = "low" if pseudo_db < 40 else "mid" if pseudo_db < 70 else "high"

    if dominance == "Nature" and eco >= 75 and birds >= 2:
        headline = "Protect & Expand a Healthy Soundscape"
        summary = "This location already supports biodiversity. Preserve calm and expand habitat features nearby."
    elif dominance == "Noise" and eco < 40 and noise_band == "high":
        headline = "Reduce Noise Pressure First"
        summary = "Human-made noise is masking natural activity. Reduce noise sources and add buffers for the fastest gains."
    elif eco < 40 and birds == 0 and noise_band in ["low", "mid"]:
        headline = "Quiet but Low Biodiversity — Add Habitat"
        summary = "Not extremely loud, but low habitat signals. Add native plants, water, and shelter to attract species."
    else:
        headline = "Shift the Balance Toward Nature"
        summary = "This soundscape is mixed. Targeted steps can raise variety and reduce human-noise dominance."

    actions = []

    if near_road:
        actions += [
            "Create a vegetation buffer: dense shrubs + trees between the road and the green area.",
            "Add a 'Quiet Zone / Birds Nesting' sign to reduce honking and idling near the spot."
        ]

    if location_type in ["school", "university"]:
        actions += [
            "Set a 'quiet corridor' near gardens during breaks (move sports/music away from nesting areas).",
            "Run a student-led 'weekly scan' challenge and track improvements."
        ]

    if location_type in ["home", "garden"]:
        actions += [
            "Plant at least 2 native flowering plants + one shrub layer (adds shelter + food).",
            "Add a small water source (shallow bird bath) cleaned weekly."
        ]

    if location_type in ["urban", "street"]:
        actions += [
            "Build a micro-habitat: balcony/roof corner with native planters + a water dish.",
            "Advocate for traffic-calming near parks/schools (lower speed = lower noise)."
        ]

    if location_type in ["park", "forest"]:
        actions += [
            "Identify 'quiet core zones' deeper inside the park for a biodiversity refuge.",
            "Avoid loud maintenance during dawn hours when birds communicate most."
        ]

    if var < 0.35:
        actions += [
            "Increase habitat complexity: layered planting (ground cover + shrubs + small trees).",
            "Reduce over-mowing: leave a small wild patch to increase insect life."
        ]

    if birds == 0:
        actions += [
            "Install a birdhouse appropriate to local species (not too close to roads).",
            "Avoid constant sound playback—improve habitat so birds arrive naturally."
        ]

    if noise_band == "high":
        actions += [
            "Re-scan 30–50m away from roads/AC units to find a quieter micro-zone to protect.",
            "If near a building, reduce outdoor vent/AC noise where possible."
        ]

    if space_size == "small":
        actions.append("Focus on 1–2 high-impact upgrades: native planters + water + one shrub layer.")
    elif space_size == "large":
        actions.append("Create multiple habitat pockets: shaded shrubs, flowering edges, and one quiet core zone.")

    next_goal = 90 if eco >= 75 else 75 if eco >= 40 else 60
    badge = "Master Conservator" if next_goal == 90 else "Soundscape Builder" if next_goal == 75 else "Noise Hunter"

    seen = set()
    uniq = []
    for a in actions:
        if a not in seen:
            seen.add(a)
            uniq.append(a)
    uniq = uniq[:8]

    return {
        "headline": headline,
        "summary": summary,
        "ecoScore": eco,
        "label": label,
        "dominance": dominance,
        "noiseBand": noise_band,
        "suggestedActions": uniq,
        "nextGoal": next_goal,
        "recommendedBadge": badge
    }


# -----------------------
# Routes
# -----------------------
@app.route("/health", methods=["GET"])
def health():
    return jsonify({"status": "ok", "message": "EcoPulse backend running"})


@app.route("/meter", methods=["POST"])
def meter():
    if "audio" not in request.files:
        return jsonify({"error": "No audio file"}), 400

    audio_file = request.files["audio"]

    try:
        # Save raw audio bytes (overwrite same file to avoid filling disk)
        filename = secure_filename(audio_file.filename or "clip.webm")
        saved_path = os.path.join(UPLOAD_DIR, f"meter_{filename}")
        audio_file.save(saved_path)

        # FAST LIVE NOISE ESTIMATE (NO FFMPEG)
        noise_level = quick_noise_estimate_from_bytes(saved_path)
        eco_score = int(max(0, min(100, 100 - noise_level * 80)))

        return jsonify({
            "ecoInstant": eco_score,
            "noiseLevel": noise_level,
            "label": "Live",
            "dominance": "Noise" if noise_level > 0.4 else "Nature",
            "varietyScore": max(0, 1 - noise_level)
        })

    except Exception as e:
        print("Meter failed:", repr(e))
        return jsonify({"error": "meter failed"}), 500


@app.route("/listen", methods=["POST"])
def listen():
    if "audio" not in request.files:
        return jsonify({"error": "No file part named 'audio' in form-data"}), 400

    audio_file = request.files["audio"]
    if not audio_file.filename:
        return jsonify({"error": "Empty filename"}), 400

    try:
        # 1) Save + convert
        file_id, saved_path, wav_path = save_and_prepare_audio(audio_file)

        # 2) Features
        feats = quick_sound_features(wav_path)

        # 3) Traffic-likeness (always available)
        t_like = traffic_likeness(
            feats["lowFreqRatio"],
            feats["noiseLevel"],
            feats["centroid"]
        )

        # 4) BirdNET (optional — never crash the whole route)
        top_species, bird_activity, bird_strength = [], 0, 0.0
        if BIRDNET_AVAILABLE and analyzer is not None:
            try:
                top_species, bird_activity, bird_strength = detect_species(
                    wav_path,
                    low_freq_ratio=feats["lowFreqRatio"],
                    noise_level=feats["noiseLevel"],
                    centroid=feats["centroid"]
                )
            except Exception as e:
                print("BirdNET detect failed:", repr(e))
                top_species, bird_activity, bird_strength = [], 0, 0.0

        # 5) Score + dominance (uses bird_strength + traffic)
        eco_score, label, dominance = listen_score(
            bird_strength=bird_strength,
            noise_level=feats["noiseLevel"],
            bio_ratio=feats["bioRatio"],
            variety_score=feats["varietyScore"],
            low_freq_ratio=feats["lowFreqRatio"],
            centroid=feats["centroid"]
        )

        # 6) Prescriptions (NOW with all inputs)
        rx = prescriptions(
            label=label,
            dominance=dominance,
            traffic_like=t_like,
            bird_strength=bird_strength,
            low_freq_ratio=feats["lowFreqRatio"]
        )

        response = {
            "fileId": file_id,
            "ecoScore": eco_score,
            "label": label,
            "dominance": dominance,

            "noiseLevel": feats["noiseLevel"],
            "bioRatio": feats["bioRatio"],
            "varietyScore": feats["varietyScore"],
            "centroid": feats["centroid"],
            "bandwidth": feats["bandwidth"],
            "lowFreqRatio": feats["lowFreqRatio"],

            "trafficLike": round(t_like, 3),
            "birdActivity": bird_activity,
            "birdStrength": round(bird_strength, 3),
            "topSpecies": top_species,

            "prescription": rx
        }

        SCAN_HISTORY.insert(0, {
            "timestamp": datetime.now().isoformat(timespec="seconds"),
            "ecoScore": eco_score,
            "label": label,
            "dominance": dominance,
            "noiseLevel": feats["noiseLevel"],
            "bioRatio": feats["bioRatio"],
            "varietyScore": feats["varietyScore"],
            "lowFreqRatio": feats["lowFreqRatio"],
            "trafficLike": round(t_like, 3),
            "birdActivity": bird_activity,
            "birdStrength": round(bird_strength, 3),
            "topSpecies": top_species
        })
        SCAN_HISTORY[:] = SCAN_HISTORY[:10]

        return jsonify(response)

    except Exception as e:
        import traceback
        traceback.print_exc()
        return jsonify({"error": "Listen analysis failed", "detail": str(e)}), 500



@app.route("/history", methods=["GET"])
def history():
    return jsonify(SCAN_HISTORY)


@app.route("/improve_plan", methods=["POST"])
def improve_plan():
    try:
        payload = request.get_json(force=True)
        scan = payload.get("scan", {}) or {}
        context = payload.get("context", {}) or {}
        plan = generate_improve_plan(scan, context)
        return jsonify(plan)
    except Exception as e:
        print("Improve plan failed:", repr(e))
        return jsonify({"error": "Improve plan failed"}), 500


if __name__ == "__main__":
    # Flask on 5000
    app.run(debug=True, host="0.0.0.0", port=5000, use_reloader=False)
