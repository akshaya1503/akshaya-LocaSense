// --- State & Globals ---
let map = null;
let myMarker = null;
let myAccuracyCircle = null;
let myCoords = null;
let isSharing = false;
let watchId = null;
let ws = null;
let simulationInterval = null;
let lastLocationSend = 0;

const API_ORIGIN = window.LOCASENSE_BACKEND_URL
  || (window.location.hostname !== "" && window.location.port === "4173"
    ? `${window.location.protocol}//${window.location.hostname}:8000`
    : window.location.origin);

let myId = "user_" + Math.random().toString(36).substring(2, 9);
let currentUser = null;
const peers = {}; // userId -> { marker, circle, data }

// --- DOM Elements ---
const userNameInput = document.getElementById("userName");
const sessionIdInput = document.getElementById("sessionId");
const btnRandomSession = document.getElementById("btnRandomSession");
const btnConnect = document.getElementById("btnConnect");
const btnDisconnect = document.getElementById("btnDisconnect");
const btnToggleShare = document.getElementById("btnToggleShare");
const btnSOS = document.getElementById("btnSOS");
const statusIndicator = document.getElementById("statusIndicator");
const statusText = document.getElementById("statusText");
const peerList = document.getElementById("peerList");
const peerCount = document.getElementById("peerCount");
const telemetryLat = document.getElementById("telemetryLat");
const telemetryLng = document.getElementById("telemetryLng");
const telemetryAcc = document.getElementById("telemetryAcc");
const telemetrySpeed = document.getElementById("telemetrySpeed");
const chkSimulate = document.getElementById("chkSimulate");
const sosBanner = document.getElementById("sosBanner");
const sosSender = document.getElementById("sosSender");
const sosMessage = document.getElementById("sosMessage");
const btnDismissSOS = document.getElementById("btnDismissSOS");
const sharingStatus = document.getElementById("sharingStatus");
const locationStatus = document.getElementById("locationStatus");
const emergencyStatus = document.getElementById("emergencyStatus");
const sessionChip = document.getElementById("sessionChip");
const activityList = document.getElementById("activityList");
const toastRegion = document.getElementById("toastRegion");
const sidebar = document.getElementById("sidebar");
const mobileMenu = document.getElementById("mobileMenu");

// --- Map Initialization ---
function initMap() {
  // Default to a world view or standard coordinates
  map = L.map("map").setView([20.0, 0.0], 2);

  // Add OpenStreetMap tile layer
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "© OpenStreetMap contributors",
  }).addTo(map);

  // Initialize self marker with a custom blue dot icon
  const selfIcon = L.divIcon({
    className: "custom-self-marker",
    html: `<div style="background-color: #2563eb; width: 16px; height: 16px; border: 3px solid white; border-radius: 50%; box-shadow: 0 0 10px rgba(37,99,235,0.8);"></div>`,
    iconSize: [20, 20],
    iconAnchor: [10, 10],
  });

  myMarker = L.marker([0, 0], { icon: selfIcon });
  myAccuracyCircle = L.circle([0, 0], {
    radius: 0,
    color: "#3b82f6",
    fillColor: "#93c5fd",
    fillOpacity: 0.2,
  });
}

// --- Browser Geolocation API ---
function startTrackingLocation() {
  if (!navigator.geolocation) {
    alert("Geolocation is not supported by your browser.");
    return;
  }

  const options = {
    enableHighAccuracy: true,
    timeout: 10000,
    maximumAge: 0,
  };

  watchId = navigator.geolocation.watchPosition(
    onLocationSuccess,
    onLocationError,
    options
  );
}

function onLocationSuccess(position) {
  if (chkSimulate.checked) return; // Ignore real GPS if simulation active

  const lat = position.coords.latitude;
  const lng = position.coords.longitude;
  const acc = position.coords.accuracy;
  const spd = position.coords.speed || 0;

  updateMyLocation(lat, lng, acc, spd);
}

function onLocationError(err) {
  console.warn(`Geolocation Error (${err.code}): ${err.message}`);
  if (locationStatus) locationStatus.textContent = "Unavailable";
  showToast("Location unavailable. Enable browser location or use simulation.", "error");
  // If GPS is denied or fails, suggest simulation mode
  if (!myCoords) {
    console.log("Tip: Check 'Simulate Movement' to test with simulated coordinates.");
  }
}

function updateMyLocation(lat, lng, accuracy, speed) {
  const isFirstFix = !myCoords;
  myCoords = { lat, lng, accuracy, speed };
  if (locationStatus) locationStatus.textContent = "Acquired";
  if (document.getElementById("locationPulse")) document.getElementById("locationPulse").textContent = "Live";

  // Update Telemetry display
  telemetryLat.textContent = lat.toFixed(5);
  telemetryLng.textContent = lng.toFixed(5);
  telemetryAcc.textContent = `${Math.round(accuracy)} m`;
  telemetrySpeed.textContent = `${speed.toFixed(1)} m/s`;

  // Update Leaflet marker and accuracy circle
  const latLng = [lat, lng];
  myMarker.setLatLng(latLng);
  myAccuracyCircle.setLatLng(latLng);
  myAccuracyCircle.setRadius(accuracy || 20);

  if (!map.hasLayer(myMarker)) {
    myMarker.addTo(map).bindPopup("<b>You</b> (Your current location)").openPopup();
    myAccuracyCircle.addTo(map);
  }

  if (isFirstFix) {
    map.setView(latLng, 15);
  }

  // If sharing active and WS open, broadcast update
  if (isSharing && ws && ws.readyState === WebSocket.OPEN && Date.now() - lastLocationSend >= 2500) {
    lastLocationSend = Date.now();
    sendLocationUpdate();
  }

  // Recalculate peer distances
  updatePeerListUI();
}

// --- Simulated Movement (for testing on desktop) ---
chkSimulate.addEventListener("change", (e) => {
  if (e.target.checked) {
    let lat = myCoords ? myCoords.lat : 37.7749;
    let lng = myCoords ? myCoords.lng : -122.4194;
    updateMyLocation(lat, lng, 15, 2.5);

    simulationInterval = setInterval(() => {
      lat += (Math.random() - 0.5) * 0.0005;
      lng += (Math.random() - 0.5) * 0.0005;
      updateMyLocation(lat, lng, 15, 2.5);
    }, 2500);
  } else {
    if (simulationInterval) clearInterval(simulationInterval);
    if (watchId) startTrackingLocation();
  }
});

// --- Haversine Distance (in meters / km) ---
function calculateDistance(lat1, lon1, lat2, lon2) {
  const R = 6371e3; // Earth radius in meters
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const distanceMeters = R * c;

  if (distanceMeters < 1000) {
    return `${Math.round(distanceMeters)} m away`;
  } else {
    return `${(distanceMeters / 1000).toFixed(2)} km away`;
  }
}

// --- WebSocket Connection ---
function connectWebSocket() {
  const session = sessionIdInput.value.trim().replace(/\s+/g, "-").slice(0, 64);
  const name = (currentUser?.name || userNameInput.value.trim()).slice(0, 40) || "User";

  if (!session) {
    showToast("Please enter a session code.", "error");
    return;
  }
  sessionIdInput.value = session;
  userNameInput.value = name;

  // Dynamic host determination (works when loaded from backend server or localhost)
  const backendUrl = new URL(API_ORIGIN);
  const protocol = backendUrl.protocol === "https:" ? "wss:" : "ws:";
  const host = backendUrl.host || "localhost:8000";
  const wsUrl = `${protocol}//${host}/ws/${encodeURIComponent(session)}/${encodeURIComponent(myId)}?name=${encodeURIComponent(name)}`;

  ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    statusIndicator.className = "status-dot connected";
    statusText.textContent = `Connected (${session})`;

    btnConnect.classList.add("hidden");
    btnDisconnect.classList.remove("hidden");
    btnToggleShare.disabled = false;
    btnSOS.disabled = false;
    sessionIdInput.disabled = true;
    userNameInput.disabled = true;
    if (sessionChip) sessionChip.textContent = session;
    if (sharingStatus) sharingStatus.textContent = "Connected";
    enableChat(true);
    loadChatHistory(session);
    addActivity("Session connected", `Joined ${session}`);
    showToast(`Connected to ${session}.`);
  };

  ws.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      handleIncomingMessage(data);
    } catch (err) {
      console.error("Failed to parse WebSocket message:", err);
    }
  };

  ws.onclose = () => {
    statusIndicator.className = "status-dot disconnected";
    statusText.textContent = "Disconnected";

    btnConnect.classList.remove("hidden");
    btnDisconnect.classList.add("hidden");
    btnToggleShare.disabled = true;
    btnSOS.disabled = true;
    sessionIdInput.disabled = false;
    userNameInput.disabled = false;

    // Reset sharing state
    isSharing = false;
    btnToggleShare.textContent = "📍 Start Sharing";
    btnToggleShare.className = "btn btn-success";
    if (sessionChip) sessionChip.textContent = "No active session";
    if (sharingStatus) sharingStatus.textContent = "Offline";
    enableChat(false);
    addActivity("Session disconnected", "Location sharing stopped");

    // Clean up peer markers
    clearPeers();
  };

  ws.onerror = (err) => {
    console.error("WebSocket error:", err);
    showToast("The connection encountered an error.", "error");
  };
}

function disconnectWebSocket() {
  if (ws) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "STOP_SHARING", payload: { user_name: userNameInput.value.trim() || "User" } }));
    }
    ws.close();
  }
}

function sendLocationUpdate() {
  if (!myCoords || !ws || ws.readyState !== WebSocket.OPEN) return;

  const payload = {
    type: "LOCATION_UPDATE",
    payload: {
      user_name: userNameInput.value.trim() || "User",
      latitude: myCoords.lat,
      longitude: myCoords.lng,
      accuracy: myCoords.accuracy,
      speed: myCoords.speed,
      timestamp: new Date().toISOString(),
    },
  };
  ws.send(JSON.stringify(payload));
}

// --- Handle Received Messages ---
function handleIncomingMessage(msg) {
  if (msg.type === "INITIAL_STATE") {
    if (Array.isArray(msg.peers)) {
      msg.peers.forEach((peer) => {
        if (peer.user_id !== myId) {
          updatePeerLocation(peer.user_id, peer.user_name, peer.latitude, peer.longitude, peer.accuracy, peer.speed);
        }
      });
    }
  } else if (msg.type === "PEER_LOCATION") {
    updatePeerLocation(msg.user_id, msg.user_name, msg.latitude, msg.longitude, msg.accuracy, msg.speed);
  } else if (msg.type === "USER_LEFT") {
    removePeer(msg.user_id);
  } else if (msg.type === "SOS_ALERT") {
    triggerSOSAlert(msg);
  } else if (msg.type === "CHAT_MESSAGE") {
    appendChatMessage(msg.payload);
  }
}

function updatePeerLocation(userId, userName, lat, lng, accuracy, speed) {
  const latLng = [lat, lng];

  if (!peers[userId]) {
    // Create new peer marker (Green marker for mutual partner)
    const peerIcon = L.divIcon({
      className: "custom-peer-marker",
      html: `<div style="background-color: #10b981; width: 16px; height: 16px; border: 3px solid white; border-radius: 50%; box-shadow: 0 0 10px rgba(16,185,129,0.8);"></div>`,
      iconSize: [20, 20],
      iconAnchor: [10, 10],
    });

    const marker = L.marker(latLng, { icon: peerIcon }).addTo(map);
    const circle = L.circle(latLng, {
      radius: accuracy || 30,
      color: "#10b981",
      fillColor: "#6ee7b7",
      fillOpacity: 0.15,
    }).addTo(map);

    peers[userId] = {
      name: userName,
      lat,
      lng,
      accuracy,
      speed,
      marker,
      circle,
      lastUpdated: new Date(),
    };
  } else {
    // Update existing peer position
    const p = peers[userId];
    p.lat = lat;
    p.lng = lng;
    p.accuracy = accuracy;
    p.speed = speed;
    p.name = userName;
    p.lastUpdated = new Date();

    p.marker.setLatLng(latLng);
    p.circle.setLatLng(latLng);
    p.circle.setRadius(accuracy || 30);
  }

  // Update Popup
  const distText = myCoords ? calculateDistance(myCoords.lat, myCoords.lng, lat, lng) : "";
  peers[userId].marker.bindPopup(`
    <b>${escapeHtml(userName)} (Partner)</b><br/>
    ${distText ? `Distance: <b>${distText}</b><br/>` : ""}
    Accuracy: ±${Math.round(accuracy || 0)}m
  `);

  updatePeerListUI();
}

function removePeer(userId) {
  if (peers[userId]) {
    map.removeLayer(peers[userId].marker);
    map.removeLayer(peers[userId].circle);
    delete peers[userId];
    updatePeerListUI();
  }
}

function clearPeers() {
  Object.keys(peers).forEach((uid) => removePeer(uid));
}

function updatePeerListUI() {
  const uids = Object.keys(peers);
  peerCount.textContent = uids.length;

  if (uids.length === 0) {
    peerList.innerHTML = `<div class="empty-state">No active partners in this session yet.</div>`;
    return;
  }

  peerList.innerHTML = uids
    .map((uid) => {
      const p = peers[uid];
      const dist = myCoords ? calculateDistance(myCoords.lat, myCoords.lng, p.lat, p.lng) : "Locating...";
      const safeName = escapeHtml(p.name);
      return `
      <div class="peer-item" onclick="focusPeer('${escapeHtml(uid)}')" style="cursor:pointer;" title="Click to view on map">
        <div class="peer-name">
          <span>🟢 ${safeName}</span>
          <span class="peer-distance">${dist}</span>
        </div>
        <div class="peer-meta">
          Speed: ${(p.speed || 0).toFixed(1)} m/s | Acc: ±${Math.round(p.accuracy || 0)}m
        </div>
      </div>
    `;
    })
    .join("");
}

window.focusPeer = function (uid) {
  if (peers[uid]) {
    map.setView([peers[uid].lat, peers[uid].lng], 16);
    peers[uid].marker.openPopup();
  }
};

// --- SOS Emergency Alert ---
function triggerSOSAlert(msg) {
  sosSender.textContent = `🚨 SOS: ${msg.user_name}`;
  sosMessage.textContent = msg.message || "Assistance needed urgently!";
  sosBanner.classList.remove("hidden");
  if (emergencyStatus) emergencyStatus.textContent = "Alert active";
  addActivity("Emergency SOS received", `${msg.user_name} requested assistance`);

  // Highlight partner on map
  if (msg.latitude && msg.longitude) {
    map.setView([msg.latitude, msg.longitude], 17);
  }

  // Audio notification beep using Web Audio API
  try {
    const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(880, audioCtx.currentTime); // A5 note
    gain.gain.setValueAtTime(0.3, audioCtx.currentTime);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + 0.8);
  } catch (e) {
    console.log("Audio not supported or permitted without interaction.");
  }
}

btnDismissSOS.addEventListener("click", () => {
  sosBanner.classList.add("hidden");
  if (emergencyStatus) emergencyStatus.textContent = "Clear";
});

// --- Button Event Handlers ---
btnRandomSession.addEventListener("click", () => {
  const randomCode = "safe-" + Math.floor(1000 + Math.random() * 9000);
  sessionIdInput.value = randomCode;
});

btnConnect.addEventListener("click", connectWebSocket);
btnDisconnect.addEventListener("click", disconnectWebSocket);

btnToggleShare.addEventListener("click", () => {
  isSharing = !isSharing;
  if (isSharing) {
    btnToggleShare.textContent = "⏹ Stop Sharing";
    btnToggleShare.className = "btn btn-secondary";
    if (sharingStatus) sharingStatus.textContent = "Sharing live";
    addActivity("Location sharing started", "Your position is visible to this session");
    sendLocationUpdate();
  } else {
    btnToggleShare.textContent = "📍 Start Sharing";
    btnToggleShare.className = "btn btn-success";
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "STOP_SHARING", payload: { user_name: userNameInput.value.trim() || "User" } }));
    }
    if (sharingStatus) sharingStatus.textContent = "Connected";
    addActivity("Location sharing stopped", "Your position is no longer shared");
  }
});

btnSOS.addEventListener("click", () => {
  if (!confirm("Are you sure you want to broadcast an EMERGENCY SOS to your assistance partners?")) return;

  if (ws && ws.readyState === WebSocket.OPEN && myCoords) {
    const payload = {
      type: "SOS_ALERT",
      payload: {
        user_name: userNameInput.value.trim() || "User",
        latitude: myCoords.lat,
        longitude: myCoords.lng,
        message: "URGENT: I need mutual location assistance immediately!",
      },
    };
    ws.send(JSON.stringify(payload));
    if (emergencyStatus) emergencyStatus.textContent = "SOS sent";
    addActivity("Emergency SOS sent", "Alert broadcast to connected partners");
    showToast("Emergency SOS broadcast.");
  } else {
    showToast("Connect to a session and acquire your location before sending SOS.", "error");
  }
});

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function showToast(message, type = "success") {
  if (!toastRegion) return;
  const toast = document.createElement("div");
  toast.className = `toast ${type === "error" ? "error" : ""}`;
  toast.textContent = message;
  toastRegion.appendChild(toast);
  window.setTimeout(() => toast.remove(), 3200);
}

function addActivity(title, detail) {
  if (!activityList) return;
  const item = document.createElement("div");
  item.className = "activity-item";

  const icon = document.createElement("span");
  icon.className = "activity-icon violet";
  icon.textContent = "•";

  const content = document.createElement("div");
  const strong = document.createElement("strong");
  const small = document.createElement("small");
  strong.textContent = title;
  small.textContent = detail;
  content.append(strong, small);

  const time = document.createElement("time");
  time.textContent = "Now";
  item.append(icon, content, time);
  activityList.prepend(item);
  while (activityList.children.length > 6) activityList.lastElementChild.remove();
}

const btnTogglePeers = document.getElementById("btnTogglePeers");
if (btnTogglePeers) {
  btnTogglePeers.addEventListener("click", () => {
    const list = document.getElementById("peerList");
    if (!list) return;
    list.classList.toggle("hidden");
    btnTogglePeers.textContent = list.classList.contains("hidden") ? "⌄" : "⌃";
  });
}

if (mobileMenu) {
  mobileMenu.addEventListener("click", () => sidebar.classList.toggle("open"));
  document.querySelectorAll(".nav-item").forEach((item) => {
    item.addEventListener("click", () => {
      document.querySelectorAll(".nav-item").forEach((nav) => nav.classList.remove("active"));
      item.classList.add("active");
      sidebar.classList.remove("open");
      const target = document.getElementById(item.dataset.target);
      if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });
}

window.addEventListener("resize", () => {
  if (map) window.requestAnimationFrame(() => map.invalidateSize());
});

let authMode = window.location.pathname === "/register" ? "register" : "login";

const authScreen = document.getElementById("authScreen");
const authForm = document.getElementById("authForm");
const authTitle = document.getElementById("authTitle");
const authSubtitle = document.getElementById("authSubtitle");
const authNameField = document.getElementById("authNameField");
const authName = document.getElementById("authName");
const authUsername = document.getElementById("authUsername");
const authPassword = document.getElementById("authPassword");
const authSubmit = document.getElementById("authSubmit");
const authModeToggle = document.getElementById("authModeToggle");
const authFeedback = document.getElementById("authFeedback");
const profileName = document.getElementById("profileName");
const profileUsername = document.getElementById("profileUsername");
const profileAvatar = document.getElementById("profileAvatar");
const logoutButton = document.getElementById("logoutButton");

function applyAuthenticatedUser(user) {
  currentUser = user;
  myId = user.id;
  userNameInput.value = user.name;
  profileName.textContent = user.name;
  profileUsername.textContent = `@${user.username}`;
  profileAvatar.textContent = user.name.charAt(0).toUpperCase();
  localStorage.setItem("locasense_user", JSON.stringify(user));
  authScreen.classList.add("hidden");
  window.requestAnimationFrame(() => {
    if (map) map.invalidateSize();
  });
}

function configureAuthMode(mode) {
  authMode = mode;
  authFeedback.classList.add("hidden");
  authFeedback.textContent = "";
  authNameField.classList.toggle("hidden", authMode !== "register");
  authTitle.textContent = authMode === "login" ? "Welcome back" : "Create your account";
  authSubtitle.textContent = authMode === "login"
    ? "Sign in to join live assistance sessions."
    : "Set up your profile for sessions and chat.";
  authSubmit.textContent = authMode === "login" ? "Sign in" : "Create account";
  authModeToggle.textContent = authMode === "login"
    ? "New to LocaSense? Create an account"
    : "Already have an account? Sign in";
  authModeToggle.href = authMode === "login" ? "/register" : "/login";
  authPassword.autocomplete = authMode === "login" ? "current-password" : "new-password";
}

configureAuthMode(authMode);

authModeToggle.addEventListener("click", (event) => {
  event.preventDefault();
  const nextMode = authMode === "login" ? "register" : "login";
  configureAuthMode(nextMode);
  if (window.history && window.history.replaceState) {
    const nextPath = nextMode === "register" ? "/register" : "/login";
    window.history.replaceState({}, "", nextPath);
  }
});

authForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  authFeedback.classList.add("hidden");
  authFeedback.textContent = "";
  const username = authUsername.value.trim();
  const password = authPassword.value;
  const name = authName.value.trim();
  if (authMode === "register" && !name) {
    showToast("Please enter a display name.", "error");
    return;
  }
  authSubmit.disabled = true;
  authSubmit.textContent = authMode === "login" ? "Signing in..." : "Creating account...";
  try {
    const response = await fetch(`${API_ORIGIN}/api/auth/${authMode === "login" ? "login" : "register"}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name || "User", username, password }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || "Authentication failed.");
    applyAuthenticatedUser(data.user);
    showToast(authMode === "login" ? "Signed in successfully." : "Account created successfully.");
  } catch (error) {
    authFeedback.textContent = error.message || "Unable to sign in. Please try again.";
    authFeedback.classList.remove("hidden");
    showToast(error.message || "Unable to sign in. Please try again.", "error");
  } finally {
    authSubmit.disabled = false;
    authSubmit.textContent = authMode === "login" ? "Sign in" : "Create account";
  }
});

logoutButton.addEventListener("click", () => {
  if (ws) disconnectWebSocket();
  localStorage.removeItem("locasense_user");
  currentUser = null;
  authPassword.value = "";
  authScreen.classList.remove("hidden");
});

const savedUser = localStorage.getItem("locasense_user");
if (savedUser && window.location.pathname !== "/register") {
  try {
    applyAuthenticatedUser(JSON.parse(savedUser));
  } catch (_) {
    localStorage.removeItem("locasense_user");
  }
}

const chatMessages = document.getElementById("chatMessages");
const chatForm = document.getElementById("chatForm");
const chatInput = document.getElementById("chatInput");
const chatSend = document.getElementById("chatSend");
const chatStatus = document.getElementById("chatStatus");

function enableChat(enabled) {
  chatInput.disabled = !enabled;
  chatSend.disabled = !enabled;
  chatStatus.textContent = enabled ? "Connected" : "Join a session to chat";
}

function appendChatMessage(message) {
  if (!message) return;
  if (chatMessages.querySelector(".empty-state")) chatMessages.innerHTML = "";
  const item = document.createElement("div");
  item.className = `chat-message ${message.user_id === myId ? "mine" : ""}`;

  const author = document.createElement("strong");
  author.textContent = message.user_name;
  const text = document.createElement("p");
  text.textContent = message.message;
  const time = document.createElement("time");
  time.textContent = new Date(message.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  item.append(author, text, time);
  chatMessages.appendChild(item);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

async function loadChatHistory(session) {
  try {
    const response = await fetch(`${API_ORIGIN}/api/session/${encodeURIComponent(session)}/chat`);
    if (!response.ok) return;
    const data = await response.json();
    chatMessages.innerHTML = "";
    data.messages.forEach(appendChatMessage);
  } catch (error) {
    console.warn("Unable to load chat history:", error);
  }
}

chatForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const message = chatInput.value.trim();
  if (!message || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({
    type: "CHAT_MESSAGE",
    payload: {
      message,
      user_name: currentUser?.name || userNameInput.value.trim() || "User",
    },
  }));
  chatInput.value = "";
});

// --- Boot Application ---
initMap();
startTrackingLocation();
