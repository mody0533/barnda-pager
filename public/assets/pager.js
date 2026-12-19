// Barnda digital pager — shared client.
// Two modes:
//   cloud: the Netlify function at /api/* stores orders, so the staff screen and any phone stay in sync.
//   local: no API (plain static preview). Orders live in localStorage, so it works across tabs of one browser.
const BP = (() => {
  const LS_KEY = "bp_orders_v1";
  const SETTINGS_KEY = "bp_settings_v1";
  let mode = null;
  let clockOffset = 0; // server time minus this device's time (cloud mode)

  async function detectMode() {
    if (mode) return mode;
    try {
      const r = await fetch("/api/ping", { cache: "no-store" });
      const j = r.ok ? await r.json() : null;
      mode = j && j.ok ? "cloud" : "local";
    } catch {
      mode = "local";
    }
    return mode;
  }

  function newToken() {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => (b % 36).toString(36)).join("");
  }

  // ---- local store ----
  function readLocal() {
    try {
      return JSON.parse(localStorage.getItem(LS_KEY)) || { seq: 0, orders: {} };
    } catch {
      return { seq: 0, orders: {} };
    }
  }
  function writeLocal(db) {
    localStorage.setItem(LS_KEY, JSON.stringify(db));
  }

  // ---- cloud store ----
  async function api(method, path, body) {
    const r = await fetch("/api/" + path, {
      method,
      headers: { "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    const serverNow = Number(r.headers.get("x-server-now"));
    if (serverNow) clockOffset = serverNow - Date.now();
    if (r.status === 404 && path.startsWith("order?")) return null;
    if (!r.ok) throw new Error("API " + r.status);
    return r.json();
  }

  // Invoice numbers: Arabic-Indic digits to 0-9, letters/digits only (same rule as the API).
  function cleanNumber(n) {
    return String(n ?? "")
      .replace(/[\u0660-\u0669]/g, (d) => d.charCodeAt(0) - 0x0660)
      .replace(/[\u06f0-\u06f9]/g, (d) => d.charCodeAt(0) - 0x06f0)
      .replace(/[^0-9a-z]/gi, "")
      .slice(0, 12)
      .toUpperCase();
  }

  // number: the invoice number the cashier typed (optional; blank = automatic).
  async function createOrder(settings, number) {
    if ((await detectMode()) === "cloud") return api("POST", "orders", { settings, number });
    const db = readLocal();
    let n = cleanNumber(number);
    if (!n) {
      db.seq = (db.seq % 999) + 1;
      n = String(db.seq);
    }
    const order = { t: newToken(), number: n, status: "preparing", createdAt: Date.now(), settings };
    db.orders[order.t] = order;
    writeLocal(db);
    return order;
  }

  async function listOrders() {
    if ((await detectMode()) === "cloud") return (await api("GET", "orders")).orders;
    return Object.values(readLocal().orders).sort((a, b) => b.createdAt - a.createdAt);
  }

  async function getOrder(t) {
    if ((await detectMode()) === "cloud") return api("GET", "order?t=" + encodeURIComponent(t));
    return readLocal().orders[t] || null;
  }

  async function setStatus(t, status) {
    if ((await detectMode()) === "cloud") return api("POST", "order?t=" + encodeURIComponent(t), { status });
    const db = readLocal();
    const order = db.orders[t];
    if (!order) return null;
    order.status = status;
    order[status + "At"] = Date.now();
    writeLocal(db);
    return order;
  }

  // Fixed counter QR: find today's open order with this invoice number. Returns {t, number} or null.
  async function findByNumber(n) {
    n = cleanNumber(n);
    if (!n) return null;
    if ((await detectMode()) === "cloud") {
      const r = await fetch("/api/find?n=" + encodeURIComponent(n), { cache: "no-store" });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error("API " + r.status);
      return r.json();
    }
    const cutoff = Date.now() - 12 * 3600e3;
    const hit = Object.values(readLocal().orders)
      .filter((o) => String(o.number) === n && o.createdAt > cutoff && (o.status === "preparing" || o.status === "ready"))
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    return hit ? { t: hit.t, number: hit.number } : null;
  }

  // Café branding shared with the fixed-QR page.
  async function pushSettings(s) {
    if ((await detectMode()) === "cloud") return api("POST", "settings", s);
  }
  async function fetchSettings() {
    if ((await detectMode()) === "cloud") return api("GET", "settings");
    return loadSettings();
  }

  async function resetAll() {
    if ((await detectMode()) === "cloud") return api("POST", "reset");
    localStorage.removeItem(LS_KEY);
  }

  // ---- settings (staff side) ----
  // name/tone/phrase/color/logo travel with every order, so the customer page shows the client's own brand.
  const DEFAULT_SETTINGS = { name: "كافيه نخلة", tone: "chime", phrase: "طلبك جاهز، تفضّل استلمه من الكاونتر", color: "#f0c568", logo: "" };
  function loadSettings() {
    try {
      return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY)) };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }
  function saveSettings(s) {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
  }

  // ---- sound ----
  let audioCtx = null;
  function unlockAudio() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    audioCtx = audioCtx || new Ctx();
    if (audioCtx.state === "suspended") audioCtx.resume();
    // A silent blip inside the user's tap unlocks audio on iOS Safari.
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    gain.gain.value = 0.0001;
    osc.connect(gain).connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + 0.05);
  }

  // [frequency Hz, start s, duration s]
  const TONES = {
    chime: { label: "جرس هادئ", wave: "sine", vol: 0.45, notes: [[880, 0, 0.4], [1318.5, 0.2, 0.7]] },
    bell: { label: "جرس كلاسيكي", wave: "triangle", vol: 0.5, notes: [[1046.5, 0, 1], [1568, 0.02, 1], [1046.5, 0.5, 1]] },
    beep: { label: "صفارة بيجر", wave: "square", vol: 0.18, notes: [[1200, 0, 0.14], [1200, 0.22, 0.14], [1200, 0.44, 0.14], [1200, 0.66, 0.14]] },
  };

  // Tones are also rendered to WAV files and played through an <audio> element:
  // on iPhone, Web Audio is muted by the silent switch, but media playback is not.
  const wavCache = {};
  function toneWavUrl(name) {
    const key = TONES[name] ? name : "chime";
    if (wavCache[key]) return wavCache[key];
    const tone = TONES[key];
    const rate = 22050;
    const length = Math.ceil((Math.max(...tone.notes.map(([, at, dur]) => at + dur)) + 0.1) * rate);
    const samples = new Float32Array(length);
    for (const [freq, at, dur] of tone.notes) {
      const start = Math.floor(at * rate);
      const count = Math.floor(dur * rate);
      for (let i = 0; i < count && start + i < length; i++) {
        const t = i / rate;
        const env = t < 0.02 ? t / 0.02 : Math.exp((-4 * (t - 0.02)) / dur);
        const phase = (t * freq) % 1;
        const wave =
          tone.wave === "square" ? (phase < 0.5 ? 1 : -1)
          : tone.wave === "triangle" ? 1 - 4 * Math.abs(phase - 0.5)
          : Math.sin(2 * Math.PI * phase);
        samples[start + i] += tone.vol * env * wave;
      }
    }
    const buf = new ArrayBuffer(44 + length * 2);
    const v = new DataView(buf);
    const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    str(0, "RIFF"); v.setUint32(4, 36 + length * 2, true); str(8, "WAVE");
    str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, "data"); v.setUint32(40, length * 2, true);
    for (let i = 0; i < length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 32767, true);
    return (wavCache[key] = URL.createObjectURL(new Blob([buf], { type: "audio/wav" })));
  }

  let player = null;
  let playerReady = false;
  // Call inside a tap: unlocks the <audio> element so it can ring later without a tap.
  function unlockPlayer(name) {
    try {
      if (navigator.audioSession) navigator.audioSession.type = "playback";
    } catch {}
    player = player || new Audio();
    player.setAttribute("playsinline", "");
    player.src = toneWavUrl(name);
    player.muted = true;
    const p = player.play();
    const done = () => { player.pause(); player.currentTime = 0; player.muted = false; playerReady = true; };
    if (p && p.then) p.then(done).catch(() => { player.muted = false; });
    else done();
  }

  function playTone(name) {
    if (playerReady && player) {
      player.src = toneWavUrl(name);
      player.currentTime = 0;
      player.muted = false;
      player.volume = 1;
      const p = player.play();
      if (p && p.catch) p.catch(() => playToneWebAudio(name));
      return;
    }
    playToneWebAudio(name);
  }

  function playToneWebAudio(name) {
    if (!audioCtx) unlockAudio();
    if (!audioCtx) return;
    const tone = TONES[name] || TONES.chime;
    const now = audioCtx.currentTime;
    for (const [freq, at, dur] of tone.notes) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = tone.wave;
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + at);
      gain.gain.exponentialRampToValueAtTime(tone.vol, now + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + at + dur);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(now + at);
      osc.stop(now + at + dur + 0.05);
    }
  }

  function speak(text) {
    if (!text || !("speechSynthesis" in window)) return;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "ar-SA";
    const voice = speechSynthesis.getVoices().find((v) => v.lang && v.lang.toLowerCase().startsWith("ar"));
    if (voice) u.voice = voice;
    u.rate = 0.95;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  }

  // ---- branding ----
  // Shrink an uploaded logo to a small PNG data URL (max 160px) so it fits inside each order record.
  function logoFromFile(file, max = 160) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, max / Math.max(img.width, img.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(img.src);
        resolve(canvas.toDataURL("image/png"));
      };
      img.onerror = reject;
      img.src = URL.createObjectURL(file);
    });
  }

  // Dark or light text on top of the client's brand color.
  function textOn(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
    if (!m) return "#311912";
    const n = parseInt(m[1], 16);
    const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return lum > 0.4 ? "#311912" : "#fcf8f3";
  }

  // ---- helpers ----
  // m:ss for a length of time in ms.
  function duration(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }
  // m:ss since a server timestamp, corrected for this device's clock.
  function since(ms) {
    return duration(Date.now() + clockOffset - ms);
  }
  function esc(str) {
    return String(str ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  return { detectMode, cleanNumber, createOrder, findByNumber, pushSettings, fetchSettings, listOrders, getOrder, setStatus, resetAll, loadSettings, saveSettings, unlockAudio, unlockPlayer, playTone, speak, TONES, logoFromFile, textOn, since, duration, esc };
})();
