/**
 * Hermes — Comet Developer Portal
 * Zero-build static SPA powered by Firebase Modular JS SDK v11.10.0.
 * Strictly aligned with ../firestore.rules and ../firebase-blueprint.json.
 */

import { initializeApp, deleteApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  signOut,
  onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  orderBy,
  serverTimestamp,
  deleteField,
  Timestamp,
  writeBatch,
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";

// ============================================================
// Constants & Presets (matching AccessModels.kt)
// ============================================================
const STORAGE_CONFIG_KEY = "hermes_firebase_config_v1";
const COL_USER_ACCESS = "user_access";
const COL_INVITES = "preapproved_invites";
const COL_APP_CONFIG = "app_config";
const DOC_PAYWALL = "paywall";
const COL_ADMINS = "admins";

const MIN_DURATION_SECS = 60;
const MAX_DURATION_SECS = 315_360_000; // 10 years (firestore.rules max)
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const DURATION_PRESETS = [
  { id: "1d", label: "1 Day", seconds: 86_400 },
  { id: "7d", label: "7 Days", seconds: 604_800 },
  { id: "30d", label: "30 Days", seconds: 2_592_000 },
  { id: "90d", label: "90 Days", seconds: 7_776_000 },
  { id: "1y", label: "1 Year", seconds: 31_536_000 },
  { id: "life", label: "Lifetime", seconds: null },
];

const DEFAULT_PAYWALL = {
  paywallEnabled: true,
  priceLabel: "Developer Access",
  headline: "Comet Developer Access",
  instructions: "Your account needs developer approval to unlock full music playback on Comet.",
  contactInfo: "https://sshcomet.github.io",
  updatedBy: "",
  updatedAt: null,
};

const TAB_META = {
  overview: { title: "Overview", subtitle: "Real-time subscription & access status" },
  users: { title: "Users", subtitle: "Approve, extend, revoke, and inspect device sessions" },
  invites: { title: "Pre-Approved Invites", subtitle: "Email-keyed passes auto-redeemed on first sign-in" },
  team: { title: "Team", subtitle: "Manage developer admin permissions" },
  settings: { title: "Paywall Settings", subtitle: "Global gate toggle & message shown to unpaid users" },
};

// ============================================================
// Application State
// ============================================================
const state = {
  config: null,
  configSource: "config.js",
  app: null,
  auth: null,
  db: null,
  user: null,
  isAdmin: false,
  unsubs: [],
  tickTimer: null,
  nowMs: Date.now(),

  users: [],
  invites: [],
  admins: [],
  paywall: { ...DEFAULT_PAYWALL },
  paywallLoaded: false,

  activeTab: "overview",
  userFilter: "all",
  userSearch: "",
  userSort: "updated_desc",
  selectedUids: new Set(),
  drawerUid: null,

  inviteFilter: "all",
  inviteSearch: "",

  settingsDirty: false,
};

// ============================================================
// Safe DOM Helper (no raw HTML injection for user data)
// ============================================================
function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === null || val === undefined || val === false) continue;
      if (key === "class") {
        node.className = val;
      } else if (key === "dataset") {
        Object.assign(node.dataset, val);
      } else if (key === "style" && typeof val === "object") {
        Object.assign(node.style, val);
      } else if (key.startsWith("on") && typeof val === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (val === true) {
        node.setAttribute(key, "");
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

const $ = (id) => document.getElementById(id);

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

// ============================================================
// View Switching & Notifications
// ============================================================
function showView(viewId) {
  for (const id of ["view-loading", "view-setup", "view-auth", "view-denied", "view-dashboard"]) {
    $(id).classList.toggle("hidden", id !== viewId);
  }
}

function toast(message, kind = "info") {
  const root = $("toast-root");
  const node = el("div", { class: `toast ${kind}` }, message);
  root.appendChild(node);
  setTimeout(() => {
    node.style.opacity = "0";
    node.style.transition = "opacity 0.2s ease";
    setTimeout(() => node.remove(), 220);
  }, 3600);
}

async function copyText(text, label = "Copied") {
  try {
    await navigator.clipboard.writeText(String(text));
    toast(`${label}: ${String(text).slice(0, 40)}`, "success");
  } catch {
    toast("Could not copy to clipboard.", "error");
  }
}

function friendlyError(err) {
  const code = err?.code || "";
  const map = {
    "auth/popup-closed-by-user": "Sign-in popup was closed.",
    "auth/popup-blocked": "Popup blocked by browser. Allow popups for this site.",
    "auth/unauthorized-domain":
      "This domain isn't authorized in Firebase Auth. Add it under Authentication → Settings → Authorized domains.",
    "auth/invalid-credential": "Incorrect email or password.",
    "auth/wrong-password": "Incorrect password.",
    "auth/user-not-found": "No account found with that email.",
    "auth/too-many-requests": "Too many attempts. Wait a minute and try again.",
    "auth/network-request-failed": "Network error. Check your connection.",
    "auth/operation-not-allowed": "This sign-in provider isn't enabled in Firebase Auth.",
    "permission-denied": "Permission denied by Firestore rules. Verify your admin status.",
  };
  return map[code] || err?.message || "Something went wrong.";
}

// ============================================================
// Config Loading & Parsing
// ============================================================
function hasValidFirebaseConfig(cfg) {
  const fb = cfg?.firebase;
  return Boolean(
    fb &&
      typeof fb.apiKey === "string" &&
      fb.apiKey.trim().length > 5 &&
      typeof fb.projectId === "string" &&
      fb.projectId.trim().length > 1 &&
      typeof fb.authDomain === "string" &&
      fb.authDomain.trim().length > 3,
  );
}

function loadConfig() {
  const fileCfg = window.HERMES_CONFIG;
  if (hasValidFirebaseConfig(fileCfg)) {
    return {
      source: "config.js",
      config: {
        firebase: { ...fileCfg.firebase },
        databaseId: (fileCfg.databaseId || "(default)").trim() || "(default)",
        primaryDeveloperEmail: (fileCfg.primaryDeveloperEmail || "teamkelp@proton.me").trim().toLowerCase(),
        appName: (fileCfg.appName || "Comet").trim() || "Comet",
      },
    };
  }
  try {
    const raw = localStorage.getItem(STORAGE_CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (hasValidFirebaseConfig(parsed)) {
        return {
          source: "browser localStorage",
          config: {
            firebase: { ...parsed.firebase },
            databaseId: (parsed.databaseId || "(default)").trim() || "(default)",
            primaryDeveloperEmail: (parsed.primaryDeveloperEmail || "teamkelp@proton.me").trim().toLowerCase(),
            appName: (parsed.appName || "Comet").trim() || "Comet",
          },
        };
      }
    }
  } catch {
    // Ignore malformed saved config
  }
  return { source: "none", config: null };
}

/**
 * Parses either strict JSON or a pasted JS `const firebaseConfig = { ... };` snippet.
 */
function parseFirebaseSnippet(rawText) {
  const text = rawText.trim();
  if (!text) throw new Error("Paste your Firebase Web App config first.");

  // Try strict JSON first
  try {
    const obj = JSON.parse(text);
    return obj.firebase ? obj.firebase : obj;
  } catch {
    // Fall through to key: value extraction (no eval!)
  }

  const keys = [
    "apiKey",
    "authDomain",
    "projectId",
    "storageBucket",
    "messagingSenderId",
    "appId",
    "measurementId",
  ];
  const result = {};
  for (const k of keys) {
    const re = new RegExp(`["']?${k}["']?\\s*:\\s*["']([^"']+)["']`);
    const match = text.match(re);
    if (match) result[k] = match[1].trim();
  }
  if (!result.apiKey || !result.projectId || !result.authDomain) {
    throw new Error("Could not find apiKey, authDomain, and projectId in the pasted config.");
  }
  return result;
}

// ============================================================
// Date & Status Helpers
// ============================================================
function tsToMs(ts) {
  if (!ts) return null;
  if (typeof ts.toMillis === "function") return ts.toMillis();
  if (typeof ts.toDate === "function") return ts.toDate().getTime();
  if (typeof ts.seconds === "number") return ts.seconds * 1000;
  return null;
}

function formatDateTime(ms) {
  if (!ms) return "—";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ms));
}

function formatRelative(ms, nowMs = state.nowMs) {
  if (!ms) return "—";
  const diff = nowMs - ms;
  const abs = Math.abs(diff);
  const mins = Math.floor(abs / 60_000);
  const hrs = Math.floor(abs / 3_600_000);
  const days = Math.floor(abs / 86_400_000);
  const label = days >= 1 ? `${days}d` : hrs >= 1 ? `${hrs}h` : `${Math.max(1, mins)}m`;
  return diff >= 0 ? `${label} ago` : `in ${label}`;
}

function formatRemaining(expMs, nowMs = state.nowMs) {
  if (!expMs) return null;
  const diff = expMs - nowMs;
  if (diff <= 0) return "Expired";
  const days = Math.floor(diff / 86_400_000);
  const hrs = Math.floor((diff % 86_400_000) / 3_600_000);
  const mins = Math.floor((diff % 3_600_000) / 60_000);
  if (days >= 1) return `${days}d ${hrs}h`;
  if (hrs >= 1) return `${hrs}h ${mins}m`;
  return `${Math.max(1, mins)}m`;
}

function getUserState(u, nowMs = state.nowMs) {
  const status = (u.accessStatus || "pending").toLowerCase();
  const expMs = tsToMs(u.accessExpiresAt);
  if (status === "revoked") return "revoked";
  if (status === "pending") return "pending";
  if (expMs !== null && expMs <= nowMs) return "expired";
  if (expMs === null) return "lifetime";
  if (expMs - nowMs <= THREE_DAYS_MS) return "expiring";
  return "active";
}

function userMatchesFilter(u, filter, nowMs = state.nowMs) {
  const st = getUserState(u, nowMs);
  switch (filter) {
    case "all":
      return true;
    case "pending":
      return st === "pending";
    case "active":
      return st === "active" || st === "expiring" || st === "lifetime";
    case "expiring":
      return st === "expiring";
    case "lifetime":
      return st === "lifetime";
    case "expired":
      return st === "expired";
    case "revoked":
      return st === "revoked";
    default:
      return true;
  }
}

function statusBadge(u) {
  const st = getUserState(u);
  const map = {
    pending: { text: "Pending", cls: "badge-pending" },
    active: { text: "Active", cls: "badge-active" },
    expiring: { text: "Expiring soon", cls: "badge-expiring" },
    lifetime: { text: "Lifetime", cls: "badge-lifetime" },
    expired: { text: "Expired", cls: "badge-expired" },
    revoked: { text: "Revoked", cls: "badge-revoked" },
  };
  const info = map[st] || map.pending;
  return el("span", { class: `badge ${info.cls}` }, info.text);
}

function safeAvatar(name, photoUrl, sizeClass = "") {
  const fallback = (name || "?").trim().charAt(0).toUpperCase() || "?";
  const box = el("div", { class: `avatar ${sizeClass}`.trim() });
  if (typeof photoUrl === "string" && /^https?:\/\//i.test(photoUrl)) {
    const img = el("img", { src: photoUrl, alt: "", referrerpolicy: "no-referrer" });
    img.addEventListener("error", () => {
      clear(box);
      box.textContent = fallback;
    });
    box.appendChild(img);
  } else {
    box.textContent = fallback;
  }
  return box;
}

function toDatetimeLocalValue(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function csvCell(val) {
  let s = val === null || val === undefined ? "" : String(val);
  // Neutralize spreadsheet formula injection
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replaceAll('"', '""')}"`;
}

// ============================================================
// Firebase Lifecycle & Admin Gate
// ============================================================
function cleanupListeners() {
  for (const unsub of state.unsubs) {
    try {
      unsub();
    } catch {
      // ignore
    }
  }
  state.unsubs = [];
  if (state.tickTimer) {
    clearInterval(state.tickTimer);
    state.tickTimer = null;
  }
}

async function initFirebase(config, source) {
  cleanupListeners();
  if (state.app) {
    try {
      await deleteApp(state.app);
    } catch {
      // ignore
    }
    state.app = null;
  }

  state.config = config;
  state.configSource = source;
  state.app = initializeApp(config.firebase, "hermes-portal");
  state.auth = getAuth(state.app);
  state.db =
    config.databaseId && config.databaseId !== "(default)"
      ? getFirestore(state.app, config.databaseId)
      : getFirestore(state.app);

  $("auth-project-badge").textContent = config.firebase.projectId;
  $("conn-project-id").textContent = config.firebase.projectId;
  $("conn-db-id").textContent = config.databaseId;
  $("conn-source").textContent = source;
  $("sidebar-app-name").textContent = `${config.appName} Admin`;
  $("team-primary-email").textContent = config.primaryDeveloperEmail;

  onAuthStateChanged(state.auth, async (user) => {
    state.user = user;
    cleanupListeners();
    if (!user) {
      state.isAdmin = false;
      state.users = [];
      state.invites = [];
      state.admins = [];
      closeDrawer();
      closeModal();
      showView("view-auth");
      return;
    }
    await checkAdminAndBoot(user);
  });
}

async function checkAdminAndBoot(user) {
  showView("view-loading");
  $("loading-message").textContent = "Verifying admin permissions…";

  const email = (user.email || "").toLowerCase();
  const isPrimary = email === state.config.primaryDeveloperEmail && Boolean(user.emailVerified);
  let hasAdminDoc = false;

  if (!isPrimary) {
    try {
      const snap = await getDoc(doc(state.db, COL_ADMINS, user.uid));
      hasAdminDoc = snap.exists();
    } catch {
      hasAdminDoc = false;
    }
  }

  if (!isPrimary && !hasAdminDoc) {
    state.isAdmin = false;
    $("denied-email").textContent = user.email || "(none)";
    $("denied-verified").textContent = user.emailVerified ? "true" : "false";
    $("denied-uid").textContent = user.uid;
    $("denied-reason").textContent =
      email === state.config.primaryDeveloperEmail && !user.emailVerified
        ? "Your primary developer email is not verified yet in Firebase Auth."
        : "This account does not have developer admin permissions in Firestore.";
    showView("view-denied");
    return;
  }

  state.isAdmin = true;
  $("admin-name").textContent = user.displayName || email.split("@")[0] || "Developer";
  $("admin-email").textContent = user.email || "";
  const av = $("admin-avatar");
  av.replaceWith(safeAvatar(user.displayName || user.email, user.photoURL, "sm"));
  document.querySelector(".admin-chip .avatar").id = "admin-avatar";

  showView("view-dashboard");
  switchTab(state.activeTab);
  subscribeAll();
}

function setLiveStatus(online, text = "Live") {
  const pill = $("live-status");
  pill.classList.toggle("offline", !online);
  pill.lastElementChild.textContent = text;
}

function subscribeAll() {
  cleanupListeners();
  setLiveStatus(true, "Live");

  const onErr = (label) => (err) => {
    console.error(`[Hermes] ${label} listener error:`, err);
    setLiveStatus(false, "Error");
    toast(`${label}: ${friendlyError(err)}`, "error");
  };

  state.unsubs.push(
    onSnapshot(
      query(collection(state.db, COL_USER_ACCESS), orderBy("updatedAt", "desc")),
      (qs) => {
        state.users = qs.docs.map((d) => ({ id: d.id, ...d.data() }));
        setLiveStatus(true, "Live");
        renderAll();
      },
      onErr("Users"),
    ),
  );

  state.unsubs.push(
    onSnapshot(
      query(collection(state.db, COL_INVITES), orderBy("createdAt", "desc")),
      (qs) => {
        state.invites = qs.docs.map((d) => ({ id: d.id, ...d.data() }));
        renderAll();
      },
      onErr("Invites"),
    ),
  );

  state.unsubs.push(
    onSnapshot(
      query(collection(state.db, COL_ADMINS), orderBy("createdAt", "desc")),
      (qs) => {
        state.admins = qs.docs.map((d) => ({ id: d.id, ...d.data() }));
        renderAll();
      },
      onErr("Team"),
    ),
  );

  state.unsubs.push(
    onSnapshot(
      doc(state.db, COL_APP_CONFIG, DOC_PAYWALL),
      (snap) => {
        state.paywall = snap.exists() ? { ...DEFAULT_PAYWALL, ...snap.data() } : { ...DEFAULT_PAYWALL };
        state.paywallLoaded = true;
        renderPaywallBadge();
        if (!state.settingsDirty) populateSettingsForm();
        renderOverview();
      },
      onErr("Paywall config"),
    ),
  );

  state.tickTimer = setInterval(() => {
    state.nowMs = Date.now();
    renderOverview();
    renderUsers();
    if (state.drawerUid) renderDrawer();
  }, 30_000);
}

// ============================================================
// Firestore Write Actions (strictly matching firestore.rules)
// ============================================================
async function grantAccessForUser(user, opts) {
  // opts: { isLifetime, durationSeconds, fixedExpiresMs, stackFromCurrent, label, developerNote }
  const ref = doc(state.db, COL_USER_ACCESS, user.id);
  const nowMs = Date.now();
  const payload = {
    accessStatus: "approved",
    accessGrantedAt: serverTimestamp(),
    durationLabel: (opts.label || (opts.isLifetime ? "Lifetime" : "Access Pass")).trim().slice(0, 60),
    updatedAt: serverTimestamp(),
  };

  if (opts.isLifetime) {
    payload.accessExpiresAt = deleteField();
  } else if (opts.fixedExpiresMs) {
    if (opts.fixedExpiresMs <= nowMs) {
      throw new Error("Expiry date must be in the future.");
    }
    payload.accessExpiresAt = Timestamp.fromMillis(opts.fixedExpiresMs);
  } else {
    const safeSecs = Math.min(MAX_DURATION_SECS, Math.max(MIN_DURATION_SECS, Math.round(opts.durationSeconds)));
    const curExpMs = tsToMs(user.accessExpiresAt);
    const baseMs =
      opts.stackFromCurrent && user.accessStatus === "approved" && curExpMs && curExpMs > nowMs
        ? curExpMs
        : nowMs;
    payload.accessExpiresAt = Timestamp.fromMillis(baseMs + safeSecs * 1000);
  }

  if (opts.developerNote !== undefined) {
    const clean = opts.developerNote.trim().slice(0, 300);
    payload.developerNote = clean ? clean : deleteField();
  }

  await updateDoc(ref, payload);
}

async function revokeAccessForUser(uid) {
  await updateDoc(doc(state.db, COL_USER_ACCESS, uid), {
    accessStatus: "revoked",
    updatedAt: serverTimestamp(),
  });
}

async function saveDeveloperNote(uid, note) {
  const clean = note.trim().slice(0, 300);
  await updateDoc(doc(state.db, COL_USER_ACCESS, uid), {
    developerNote: clean ? clean : deleteField(),
    updatedAt: serverTimestamp(),
  });
}

async function resetDeviceSession(uid) {
  await updateDoc(doc(state.db, COL_USER_ACCESS, uid), {
    activeSessionId: deleteField(),
    boundDeviceId: deleteField(),
    boundDeviceName: deleteField(),
    deviceBoundAt: deleteField(),
    updatedAt: serverTimestamp(),
  });
}

async function deleteUserRecord(uid) {
  await deleteDoc(doc(state.db, COL_USER_ACCESS, uid));
  state.selectedUids.delete(uid);
  if (state.drawerUid === uid) closeDrawer();
}

async function createPreApprovedInvite({ email, isLifetime, durationSeconds, fixedExpiresMs, label, note }) {
  const cleanEmail = email.trim().toLowerCase();
  if (!EMAIL_RE.test(cleanEmail) || cleanEmail.length > 320) {
    throw new Error("Enter a valid email address.");
  }
  const cleanLabel = (label || (isLifetime ? "Lifetime" : "30 Days")).trim().slice(0, 60);
  const payload = {
    email: cleanEmail,
    isLifetime: Boolean(isLifetime),
    durationLabel: cleanLabel,
    createdBy: state.user.uid,
    createdAt: serverTimestamp(),
  };

  if (!isLifetime) {
    if (fixedExpiresMs) {
      if (fixedExpiresMs <= Date.now()) throw new Error("Fixed expiry must be in the future.");
      payload.fixedExpiresAt = Timestamp.fromMillis(fixedExpiresMs);
    } else {
      const safeSecs = Math.min(MAX_DURATION_SECS, Math.max(MIN_DURATION_SECS, Math.round(durationSeconds)));
      payload.durationSeconds = safeSecs;
    }
  }

  const cleanNote = (note || "").trim().slice(0, 300);
  if (cleanNote) payload.developerNote = cleanNote;

  await setDoc(doc(state.db, COL_INVITES, cleanEmail), payload);
}

async function removeInvite(email) {
  await deleteDoc(doc(state.db, COL_INVITES, email.trim().toLowerCase()));
}

async function addAdminRole({ uid, email, displayName }) {
  const cleanUid = uid.trim();
  const cleanEmail = email.trim().toLowerCase();
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(cleanUid)) {
    throw new Error("Invalid Firebase UID format.");
  }
  if (!EMAIL_RE.test(cleanEmail) || cleanEmail.length > 320) {
    throw new Error("Enter a valid email address.");
  }
  const payload = {
    email: cleanEmail,
    grantedBy: state.user.uid,
    createdAt: serverTimestamp(),
  };
  const cleanName = (displayName || "").trim().slice(0, 120);
  if (cleanName) payload.displayName = cleanName;
  await setDoc(doc(state.db, COL_ADMINS, cleanUid), payload);
}

async function removeAdminRole(uid) {
  if (uid === state.user.uid) {
    throw new Error("You cannot remove your own admin role.");
  }
  await deleteDoc(doc(state.db, COL_ADMINS, uid));
}

async function savePaywallSettings(values) {
  const payload = {
    paywallEnabled: Boolean(values.paywallEnabled),
    priceLabel: (values.priceLabel.trim() || "Developer Access").slice(0, 60),
    headline: (values.headline.trim() || "Comet Developer Access").slice(0, 120),
    instructions: (values.instructions.trim() || "Contact the developer to unlock Comet.").slice(0, 600),
    contactInfo: (values.contactInfo.trim() || "https://sshcomet.github.io").slice(0, 200),
    updatedBy: state.user.uid,
    updatedAt: serverTimestamp(),
  };
  await setDoc(doc(state.db, COL_APP_CONFIG, DOC_PAYWALL), payload);
  state.settingsDirty = false;
}

// ============================================================
// Navigation
// ============================================================
function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("hidden", panel.id !== `tab-${tab}`);
  });
  const meta = TAB_META[tab] || TAB_META.overview;
  $("page-title").textContent = meta.title;
  $("page-subtitle").textContent = meta.subtitle;
  closeSidebarMobile();
}

function openSidebarMobile() {
  $("sidebar").classList.add("open");
  $("sidebar-backdrop").classList.remove("hidden");
}

function closeSidebarMobile() {
  $("sidebar").classList.remove("open");
  $("sidebar-backdrop").classList.add("hidden");
}

// ============================================================
// Renderers
// ============================================================
function renderAll() {
  renderNavBadges();
  renderPaywallBadge();
  renderOverview();
  renderUsers();
  renderInvites();
  renderTeam();
  if (state.drawerUid) renderDrawer();
}

function renderNavBadges() {
  const pendingCount = state.users.filter((u) => getUserState(u) === "pending").length;
  const openInvites = state.invites.filter((i) => !i.consumedBy).length;

  const pBadge = $("nav-badge-pending");
  pBadge.textContent = String(pendingCount);
  pBadge.classList.toggle("hidden", pendingCount === 0);

  const iBadge = $("nav-badge-invites");
  iBadge.textContent = String(openInvites);
  iBadge.classList.toggle("hidden", openInvites === 0);
}

function renderPaywallBadge() {
  const pill = $("paywall-state-pill");
  const enabled = Boolean(state.paywall.paywallEnabled);
  pill.textContent = enabled ? "Paywall: ON" : "Paywall: OFF";
  pill.className = `badge ${enabled ? "badge-active" : "badge-pending"}`;
  $("paywall-disabled-banner").classList.toggle("hidden", !state.paywallLoaded || enabled);
}

function renderOverview() {
  const now = state.nowMs;
  const counts = {
    total: state.users.length,
    active: 0,
    pending: 0,
    expiring: 0,
    lifetime: 0,
    expired: 0,
    revoked: 0,
  };
  for (const u of state.users) {
    const st = getUserState(u, now);
    if (st === "pending") counts.pending++;
    else if (st === "active") counts.active++;
    else if (st === "expiring") {
      counts.active++;
      counts.expiring++;
    } else if (st === "lifetime") {
      counts.active++;
      counts.lifetime++;
    } else if (st === "expired") counts.expired++;
    else if (st === "revoked") counts.revoked++;
  }
  const openInvites = state.invites.filter((i) => !i.consumedBy).length;

  const kpis = [
    { label: "Total Users", value: counts.total, hint: `${counts.lifetime} lifetime`, cls: "", tab: "users", filter: "all" },
    { label: "Active Passes", value: counts.active, hint: "Approved & unexpired", cls: "emerald", tab: "users", filter: "active" },
    { label: "Pending Approval", value: counts.pending, hint: "Waiting for review", cls: counts.pending ? "accent" : "", tab: "users", filter: "pending" },
    { label: "Expiring ≤ 3 Days", value: counts.expiring, hint: "Consider reaching out", cls: counts.expiring ? "orange" : "", tab: "users", filter: "expiring" },
    { label: "Expired Passes", value: counts.expired, hint: "Eligible for renewal", cls: "", tab: "users", filter: "expired" },
    { label: "Revoked", value: counts.revoked, hint: "Access blocked", cls: counts.revoked ? "danger" : "", tab: "users", filter: "revoked" },
    { label: "Open Invites", value: openInvites, hint: `${state.invites.length} total created`, cls: "violet", tab: "invites", filter: null },
    { label: "Admin Team", value: state.admins.length + 1, hint: "Primary + co-developers", cls: "", tab: "team", filter: null },
  ];

  const kpiGrid = $("kpi-grid");
  clear(kpiGrid);
  for (const k of kpis) {
    kpiGrid.appendChild(
      el(
        "div",
        {
          class: `kpi-card ${k.cls}`.trim(),
          onclick: () => {
            if (k.filter) state.userFilter = k.filter;
            switchTab(k.tab);
            renderUsers();
          },
        },
        el("div", { class: "kpi-label" }, k.label),
        el("div", { class: "kpi-value" }, String(k.value)),
        el("div", { class: "kpi-hint" }, k.hint),
      ),
    );
  }

  // Distribution bars
  $("distribution-total").textContent = `${counts.total} user${counts.total === 1 ? "" : "s"}`;
  const denom = Math.max(1, counts.total);
  const bars = [
    { label: "Active (Timed)", count: counts.active - counts.lifetime, color: "#22c55e" },
    { label: "Lifetime", count: counts.lifetime, color: "#a78bfa" },
    { label: "Pending", count: counts.pending, color: "#f59e0b" },
    { label: "Expired", count: counts.expired, color: "#71717a" },
    { label: "Revoked", count: counts.revoked, color: "#ef4444" },
  ];
  const distEl = $("distribution-bars");
  clear(distEl);
  for (const b of bars) {
    const pct = counts.total ? Math.round((b.count / denom) * 100) : 0;
    distEl.appendChild(
      el(
        "div",
        { class: "dist-row" },
        el(
          "div",
          { class: "dist-meta" },
          el("span", null, b.label),
          el("span", { class: "mono muted" }, `${b.count} (${pct}%)`),
        ),
        el(
          "div",
          { class: "dist-track" },
          el("div", { class: "dist-fill", style: { width: `${pct}%`, background: b.color } }),
        ),
      ),
    );
  }

  // Pending queue
  const pendingUsers = state.users.filter((u) => getUserState(u, now) === "pending").slice(0, 5);
  const pendingList = $("overview-pending-list");
  clear(pendingList);
  if (!pendingUsers.length) {
    pendingList.appendChild(el("div", { class: "empty-state" }, "All caught up — no pending requests."));
  } else {
    for (const u of pendingUsers) {
      pendingList.appendChild(
        el(
          "div",
          { class: "compact-item" },
          el(
            "div",
            { class: "user-cell" },
            safeAvatar(u.displayName || u.email, u.photoUrl, "sm"),
            el(
              "div",
              { class: "user-cell-meta" },
              el("div", { class: "strong truncate" }, u.displayName || u.email),
              el("div", { class: "tiny muted truncate" }, u.paymentNote ? `Note: ${u.paymentNote}` : u.email),
            ),
          ),
          el(
            "div",
            { class: "row-actions" },
            el(
              "button",
              { type: "button", class: "btn btn-primary btn-xs", onclick: () => openGrantModal([u]) },
              "Approve",
            ),
            el(
              "button",
              { type: "button", class: "btn btn-ghost btn-xs", onclick: () => openDrawer(u.id) },
              "View",
            ),
          ),
        ),
      );
    }
  }

  // Expiring soon
  const expiring = state.users
    .filter((u) => getUserState(u, now) === "expiring")
    .sort((a, b) => (tsToMs(a.accessExpiresAt) || Infinity) - (tsToMs(b.accessExpiresAt) || Infinity))
    .slice(0, 5);
  const expList = $("overview-expiring-list");
  clear(expList);
  if (!expiring.length) {
    expList.appendChild(el("div", { class: "empty-state" }, "No active passes expiring in the next 3 days."));
  } else {
    for (const u of expiring) {
      expList.appendChild(
        el(
          "div",
          { class: "compact-item" },
          el(
            "div",
            { class: "user-cell" },
            safeAvatar(u.displayName || u.email, u.photoUrl, "sm"),
            el(
              "div",
              { class: "user-cell-meta" },
              el("div", { class: "strong truncate" }, u.displayName || u.email),
              el("div", { class: "tiny muted truncate" }, u.email),
            ),
          ),
          el(
            "div",
            { class: "row-actions" },
            el("span", { class: "badge badge-expiring mono" }, `${formatRemaining(tsToMs(u.accessExpiresAt), now)} left`),
            el(
              "button",
              { type: "button", class: "btn btn-secondary btn-xs", onclick: () => openGrantModal([u]) },
              "Extend",
            ),
          ),
        ),
      );
    }
  }

  // Recent updates
  const recent = state.users.slice(0, 5);
  const recentList = $("overview-recent-list");
  clear(recentList);
  if (!recent.length) {
    recentList.appendChild(el("div", { class: "empty-state" }, "No user records yet."));
  } else {
    for (const u of recent) {
      recentList.appendChild(
        el(
          "div",
          { class: "compact-item", style: { cursor: "pointer" }, onclick: () => openDrawer(u.id) },
          el(
            "div",
            { class: "user-cell" },
            safeAvatar(u.displayName || u.email, u.photoUrl, "sm"),
            el(
              "div",
              { class: "user-cell-meta" },
              el("div", { class: "strong truncate" }, u.displayName || u.email),
              el("div", { class: "tiny muted truncate" }, `Updated ${formatRelative(tsToMs(u.updatedAt), now)}`),
            ),
          ),
          statusBadge(u),
        ),
      );
    }
  }
}

function getFilteredUsers() {
  const q = state.userSearch.trim().toLowerCase();
  const list = state.users.filter((u) => {
    if (!userMatchesFilter(u, state.userFilter)) return false;
    if (!q) return true;
    return [u.displayName, u.email, u.userId, u.id, u.boundDeviceName, u.paymentNote, u.developerNote]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(q));
  });

  switch (state.userSort) {
    case "created_desc":
      list.sort((a, b) => (tsToMs(b.createdAt) || 0) - (tsToMs(a.createdAt) || 0));
      break;
    case "expiry_asc":
      list.sort((a, b) => (tsToMs(a.accessExpiresAt) || Infinity) - (tsToMs(b.accessExpiresAt) || Infinity));
      break;
    case "name_asc":
      list.sort((a, b) =>
        (a.displayName || a.email || "").localeCompare(b.displayName || b.email || "", undefined, {
          sensitivity: "base",
        }),
      );
      break;
    default:
      list.sort((a, b) => (tsToMs(b.updatedAt) || 0) - (tsToMs(a.updatedAt) || 0));
  }
  return list;
}

function renderUsers() {
  const filterDefs = [
    ["all", "All"],
    ["pending", "Pending"],
    ["active", "Active"],
    ["expiring", "Expiring ≤ 3d"],
    ["lifetime", "Lifetime"],
    ["expired", "Expired"],
    ["revoked", "Revoked"],
  ];
  const chipRow = $("users-filters");
  clear(chipRow);
  for (const [id, label] of filterDefs) {
    const count = state.users.filter((u) => userMatchesFilter(u, id)).length;
    chipRow.appendChild(
      el(
        "button",
        {
          type: "button",
          class: `chip ${state.userFilter === id ? "active" : ""}`.trim(),
          onclick: () => {
            state.userFilter = id;
            renderUsers();
          },
        },
        label,
        el("span", { class: "chip-count" }, String(count)),
      ),
    );
  }

  const filtered = getFilteredUsers();
  const tbody = $("users-tbody");
  clear(tbody);
  $("users-empty").classList.toggle("hidden", filtered.length > 0);

  // Sync select-all & bulk bar
  const visibleIds = filtered.map((u) => u.id);
  const allChecked = visibleIds.length > 0 && visibleIds.every((id) => state.selectedUids.has(id));
  $("users-select-all").checked = allChecked;

  const bulkCount = state.selectedUids.size;
  $("bulk-bar").classList.toggle("hidden", bulkCount === 0);
  $("bulk-count").textContent = `${bulkCount} user${bulkCount === 1 ? "" : "s"} selected`;

  for (const u of filtered) {
    const expMs = tsToMs(u.accessExpiresAt);
    const st = getUserState(u);
    let expiryPrimary = "—";
    let expirySub = "";
    if (st === "lifetime") {
      expiryPrimary = "Lifetime";
      expirySub = "No expiration";
    } else if (expMs) {
      expiryPrimary = st === "expired" ? "Expired" : `${formatRemaining(expMs)} left`;
      expirySub = formatDateTime(expMs);
    } else if (u.durationLabel) {
      expiryPrimary = u.durationLabel;
    }

    const chk = el("input", {
      type: "checkbox",
      checked: state.selectedUids.has(u.id),
      "aria-label": `Select ${u.email || u.id}`,
      onclick: (e) => {
        e.stopPropagation();
        if (chk.checked) state.selectedUids.add(u.id);
        else state.selectedUids.delete(u.id);
        renderUsers();
      },
    });

    const noteNodes = [];
    if (u.paymentNote) noteNodes.push(el("div", { class: "truncate", title: u.paymentNote }, `Req: ${u.paymentNote}`));
    if (u.developerNote)
      noteNodes.push(el("div", { class: "truncate muted", title: u.developerNote }, `Dev: ${u.developerNote}`));
    if (!noteNodes.length) noteNodes.push(el("span", { class: "muted" }, "—"));

    tbody.appendChild(
      el(
        "tr",
        { class: "clickable", onclick: () => openDrawer(u.id) },
        el("td", { class: "col-check" }, chk),
        el(
          "td",
          null,
          el(
            "div",
            { class: "user-cell" },
            safeAvatar(u.displayName || u.email, u.photoUrl),
            el(
              "div",
              { class: "user-cell-meta" },
              el("div", { class: "strong truncate" }, u.displayName || "(No name)"),
              el("div", { class: "tiny muted truncate" }, u.email || u.id),
            ),
          ),
        ),
        el("td", null, statusBadge(u)),
        el(
          "td",
          null,
          el("div", { class: "strong mono small" }, expiryPrimary),
          expirySub ? el("div", { class: "tiny muted" }, expirySub) : null,
        ),
        el(
          "td",
          null,
          u.boundDeviceName
            ? el("div", { class: "small truncate", style: { maxWidth: "150px" }, title: u.boundDeviceName }, u.boundDeviceName)
            : el("span", { class: "muted" }, "—"),
        ),
        el("td", null, el("div", { class: "note-preview" }, ...noteNodes)),
        el(
          "td",
          { class: "col-right", onclick: (e) => e.stopPropagation() },
          el(
            "div",
            { class: "row-actions", style: { justifyContent: "flex-end" } },
            el(
              "button",
              {
                type: "button",
                class: "btn btn-primary btn-xs",
                onclick: () => openGrantModal([u]),
              },
              st === "active" || st === "expiring" ? "Extend" : "Approve",
            ),
            st !== "revoked"
              ? el(
                  "button",
                  {
                    type: "button",
                    class: "btn btn-danger btn-xs",
                    onclick: () => confirmRevoke(u),
                  },
                  "Revoke",
                )
              : null,
            el(
              "button",
              { type: "button", class: "btn btn-ghost btn-xs", onclick: () => openDrawer(u.id) },
              "Details",
            ),
          ),
        ),
      ),
    );
  }
}

function renderInvites() {
  const filterDefs = [
    ["all", "All"],
    ["pending", "Open / Pending"],
    ["redeemed", "Redeemed"],
  ];
  const chipRow = $("invites-filters");
  clear(chipRow);
  for (const [id, label] of filterDefs) {
    const count = state.invites.filter((i) => {
      if (id === "pending") return !i.consumedBy;
      if (id === "redeemed") return Boolean(i.consumedBy);
      return true;
    }).length;
    chipRow.appendChild(
      el(
        "button",
        {
          type: "button",
          class: `chip ${state.inviteFilter === id ? "active" : ""}`.trim(),
          onclick: () => {
            state.inviteFilter = id;
            renderInvites();
          },
        },
        label,
        el("span", { class: "chip-count" }, String(count)),
      ),
    );
  }

  const q = state.inviteSearch.trim().toLowerCase();
  const filtered = state.invites.filter((inv) => {
    if (state.inviteFilter === "pending" && inv.consumedBy) return false;
    if (state.inviteFilter === "redeemed" && !inv.consumedBy) return false;
    if (!q) return true;
    return [inv.email, inv.durationLabel, inv.developerNote].filter(Boolean).some((v) => String(v).toLowerCase().includes(q));
  });

  const tbody = $("invites-tbody");
  clear(tbody);
  $("invites-empty").classList.toggle("hidden", filtered.length > 0);

  for (const inv of filtered) {
    const redeemed = Boolean(inv.consumedBy);
    const fixedExpMs = tsToMs(inv.fixedExpiresAt);
    tbody.appendChild(
      el(
        "tr",
        null,
        el(
          "td",
          null,
          el("div", { class: "strong mono small" }, inv.email || inv.id),
          el("button", { type: "button", class: "link-btn tiny", onclick: () => copyText(inv.email || inv.id, "Email") }, "Copy"),
        ),
        el(
          "td",
          null,
          el("span", { class: inv.isLifetime ? "badge badge-lifetime" : "badge badge-neutral" }, inv.durationLabel || "—"),
          fixedExpMs ? el("div", { class: "tiny muted" }, `Until ${formatDateTime(fixedExpMs)}`) : null,
        ),
        el(
          "td",
          null,
          el("span", { class: `badge ${redeemed ? "badge-active" : "badge-pending"}` }, redeemed ? "Redeemed" : "Pending"),
        ),
        el("td", null, el("div", { class: "note-preview truncate", title: inv.developerNote || "" }, inv.developerNote || "—")),
        el(
          "td",
          null,
          el("div", { class: "tiny" }, `Created ${formatRelative(tsToMs(inv.createdAt))}`),
          redeemed ? el("div", { class: "tiny muted" }, `Redeemed ${formatRelative(tsToMs(inv.consumedAt))}`) : null,
        ),
        el(
          "td",
          { class: "col-right" },
          el(
            "button",
            {
              type: "button",
              class: "btn btn-danger btn-xs",
              onclick: () =>
                openConfirmModal({
                  title: "Delete Invite",
                  message: `Remove the pre-approved invite for ${inv.email || inv.id}?`,
                  confirmLabel: "Delete",
                  danger: true,
                  onConfirm: async () => {
                    await removeInvite(inv.email || inv.id);
                    toast("Invite deleted.", "success");
                  },
                }),
            },
            "Delete",
          ),
        ),
      ),
    );
  }
}

function renderTeam() {
  $("team-count").textContent = `${state.admins.length} co-developer${state.admins.length === 1 ? "" : "s"}`;
  const tbody = $("team-tbody");
  clear(tbody);
  $("team-empty").classList.toggle("hidden", state.admins.length > 0);

  for (const a of state.admins) {
    const isSelf = a.id === state.user?.uid;
    tbody.appendChild(
      el(
        "tr",
        null,
        el(
          "td",
          null,
          el(
            "div",
            { class: "user-cell" },
            safeAvatar(a.displayName || a.email, null, "sm"),
            el(
              "div",
              { class: "user-cell-meta" },
              el("div", { class: "strong truncate" }, a.displayName || a.email, isSelf ? " (you)" : ""),
              el("div", { class: "tiny muted truncate" }, a.email),
            ),
          ),
        ),
        el(
          "td",
          null,
          el(
            "div",
            { class: "copy-inline" },
            el("span", { class: "mono tiny truncate" }, a.id),
            el("button", { type: "button", class: "icon-btn", onclick: () => copyText(a.id, "UID") }, "Copy"),
          ),
        ),
        el("td", { class: "mono tiny muted" }, a.grantedBy ? a.grantedBy.slice(0, 10) + "…" : "—"),
        el("td", { class: "tiny muted" }, formatDateTime(tsToMs(a.createdAt))),
        el(
          "td",
          { class: "col-right" },
          isSelf
            ? el("span", { class: "tiny muted" }, "Current session")
            : el(
                "button",
                {
                  type: "button",
                  class: "btn btn-danger btn-xs",
                  onclick: () =>
                    openConfirmModal({
                      title: "Remove Admin",
                      message: `Revoke developer admin privileges from ${a.email}?`,
                      confirmLabel: "Remove Admin",
                      danger: true,
                      onConfirm: async () => {
                        await removeAdminRole(a.id);
                        toast("Admin removed.", "success");
                      },
                    }),
                },
                "Remove",
              ),
        ),
      ),
    );
  }
}

function populateSettingsForm() {
  const c = state.paywall;
  $("setting-enabled").checked = Boolean(c.paywallEnabled);
  $("setting-price-label").value = c.priceLabel || "";
  $("setting-headline").value = c.headline || "";
  $("setting-instructions").value = c.instructions || "";
  $("setting-contact").value = c.contactInfo || "";
  const updatedMs = tsToMs(c.updatedAt);
  $("settings-meta").textContent = updatedMs ? `Updated ${formatRelative(updatedMs)}` : "Defaults";
  updateSettingsPreview();
}

function updateSettingsPreview() {
  const enabled = $("setting-enabled").checked;
  const priceLabel = $("setting-price-label").value;
  const headline = $("setting-headline").value;
  const instructions = $("setting-instructions").value;
  const contact = $("setting-contact").value;

  const setCounter = (id, val, max) => {
    const node = $(id);
    node.textContent = `${val.length} / ${max}`;
    node.classList.toggle("near", val.length >= max * 0.85);
  };
  setCounter("count-price-label", priceLabel, 60);
  setCounter("count-headline", headline, 120);
  setCounter("count-instructions", instructions, 600);
  setCounter("count-contact", contact, 200);

  $("preview-badge").textContent = enabled ? "Enabled" : "Disabled";
  $("preview-badge").className = `badge ${enabled ? "badge-active" : "badge-pending"}`;
  $("preview-price-label").textContent = priceLabel || "Developer Access";
  $("preview-headline").textContent = headline || "Comet Developer Access";
  $("preview-instructions").textContent = instructions || "Instructions appear here.";
  $("preview-contact").textContent = contact || "—";
}

// ============================================================
// User Detail Drawer
// ============================================================
function openDrawer(uid) {
  state.drawerUid = uid;
  $("drawer-backdrop").classList.remove("hidden");
  $("user-drawer").classList.remove("hidden");
  renderDrawer();
}

function closeDrawer() {
  state.drawerUid = null;
  $("drawer-backdrop").classList.add("hidden");
  $("user-drawer").classList.add("hidden");
}

function renderDrawer() {
  const u = state.users.find((x) => x.id === state.drawerUid);
  if (!u) {
    closeDrawer();
    return;
  }

  $("drawer-name").textContent = u.displayName || "(No name)";
  $("drawer-email").textContent = u.email || "";
  const oldAv = $("drawer-avatar");
  const newAv = safeAvatar(u.displayName || u.email, u.photoUrl, "lg");
  newAv.id = "drawer-avatar";
  oldAv.replaceWith(newAv);

  const isCoAdmin = state.admins.some((a) => a.id === u.id);
  const expMs = tsToMs(u.accessExpiresAt);
  const st = getUserState(u);
  const noteInput = el("textarea", {
    rows: "3",
    maxlength: "300",
    placeholder: "Visible to the user on their access screen…",
  });
  noteInput.value = u.developerNote || "";

  const body = $("drawer-body");
  clear(body);

  // Entitlement Summary
  body.appendChild(
    el(
      "div",
      { class: "drawer-section" },
      el("h3", null, "Subscription Status"),
      el(
        "div",
        { class: "info-box stack-xs" },
        el("div", { class: "info-kv" }, el("span", { class: "muted" }, "Status"), statusBadge(u)),
        el(
          "div",
          { class: "info-kv" },
          el("span", { class: "muted" }, "Plan Label"),
          el("span", { class: "strong" }, u.durationLabel || "—"),
        ),
        el(
          "div",
          { class: "info-kv" },
          el("span", { class: "muted" }, "Remaining"),
          el(
            "span",
            { class: "mono strong" },
            st === "lifetime" ? "Lifetime" : expMs ? formatRemaining(expMs) : "—",
          ),
        ),
        el("div", { class: "info-kv" }, el("span", { class: "muted" }, "Expires"), el("span", null, expMs ? formatDateTime(expMs) : st === "lifetime" ? "Never" : "—")),
        el("div", { class: "info-kv" }, el("span", { class: "muted" }, "Last Granted"), el("span", null, formatDateTime(tsToMs(u.accessGrantedAt)))),
        el("div", { class: "info-kv" }, el("span", { class: "muted" }, "Joined"), el("span", null, formatDateTime(tsToMs(u.createdAt)))),
        el(
          "div",
          { class: "info-kv" },
          el("span", { class: "muted" }, "UID"),
          el(
            "div",
            { class: "copy-inline" },
            el("span", { class: "mono tiny truncate" }, u.id),
            el("button", { type: "button", class: "icon-btn", onclick: () => copyText(u.id, "UID") }, "Copy"),
          ),
        ),
      ),
      el(
        "div",
        { class: "row-actions" },
        el(
          "button",
          { type: "button", class: "btn btn-primary btn-sm", onclick: () => openGrantModal([u]) },
          st === "active" || st === "expiring" ? "Grant / Extend…" : "Approve Access…",
        ),
        st !== "revoked"
          ? el("button", { type: "button", class: "btn btn-danger btn-sm", onclick: () => confirmRevoke(u) }, "Revoke")
          : null,
      ),
    ),
  );

  // Payment Request Note
  body.appendChild(
    el(
      "div",
      { class: "drawer-section" },
      el("h3", null, "User Request / Payment Note"),
      u.paymentNote
        ? el(
            "div",
            { class: "info-box stack-xs" },
            el("p", { class: "small" }, u.paymentNote),
            el("div", { class: "tiny muted" }, `Requested ${formatRelative(tsToMs(u.accessRequestedAt))}`),
          )
        : el("p", { class: "tiny muted" }, "No payment reference submitted."),
    ),
  );

  // Developer Note
  body.appendChild(
    el(
      "div",
      { class: "drawer-section" },
      el("h3", null, "Developer Note"),
      noteInput,
      el(
        "div",
        { class: "row-actions end" },
        el(
          "button",
          {
            type: "button",
            class: "btn btn-secondary btn-sm",
            onclick: async () => {
              try {
                await saveDeveloperNote(u.id, noteInput.value);
                toast("Developer note saved.", "success");
              } catch (err) {
                toast(friendlyError(err), "error");
              }
            },
          },
          "Save Note",
        ),
      ),
    ),
  );

  // Active Device Session
  const hasSession = Boolean(u.activeSessionId || u.boundDeviceId || u.boundDeviceName);
  body.appendChild(
    el(
      "div",
      { class: "drawer-section" },
      el("h3", null, "Bound Device Session"),
      hasSession
        ? el(
            "div",
            { class: "info-box stack-xs" },
            el("div", { class: "info-kv" }, el("span", { class: "muted" }, "Device"), el("span", { class: "strong" }, u.boundDeviceName || "Unknown")),
            el("div", { class: "info-kv" }, el("span", { class: "muted" }, "Bound At"), el("span", null, formatDateTime(tsToMs(u.deviceBoundAt)))),
            u.boundDeviceId
              ? el(
                  "div",
                  { class: "info-kv" },
                  el("span", { class: "muted" }, "Device ID"),
                  el("span", { class: "mono tiny truncate", style: { maxWidth: "200px" } }, u.boundDeviceId),
                )
              : null,
          )
        : el("p", { class: "tiny muted" }, "No active device session bound."),
      hasSession
        ? el(
            "button",
            {
              type: "button",
              class: "btn btn-secondary btn-sm",
              onclick: () =>
                openConfirmModal({
                  title: "Reset Device Session",
                  message: `Force logout ${u.email} from ${u.boundDeviceName || "their active device"}?`,
                  confirmLabel: "Reset Session",
                  danger: false,
                  onConfirm: async () => {
                    await resetDeviceSession(u.id);
                    toast("Device session cleared.", "success");
                  },
                }),
            },
            "Kick / Reset Device Session",
          )
        : null,
    ),
  );

  // Admin & Danger Zone
  body.appendChild(
    el(
      "div",
      { class: "drawer-section" },
      el("h3", null, "Role & Danger Zone"),
      el(
        "div",
        { class: "row-actions" },
        isCoAdmin
          ? el("span", { class: "badge badge-lifetime" }, "Co-Developer Admin")
          : el(
              "button",
              {
                type: "button",
                class: "btn btn-secondary btn-sm",
                onclick: () =>
                  openConfirmModal({
                    title: "Grant Admin Role",
                    message: `Promote ${u.email} to Co-Developer? They will be able to manage all users and settings.`,
                    confirmLabel: "Make Admin",
                    onConfirm: async () => {
                      await addAdminRole({ uid: u.id, email: u.email, displayName: u.displayName });
                      toast(`${u.email} promoted to admin.`, "success");
                    },
                  }),
              },
              "Make Co-Developer",
            ),
        el(
          "button",
          {
            type: "button",
            class: "btn btn-danger btn-sm",
            onclick: () =>
              openConfirmModal({
                title: "Delete User Record",
                message: `Permanently delete /user_access/${u.id} (${u.email})? They will be recreated as pending if they sign in again.`,
                confirmLabel: "Delete Record",
                danger: true,
                onConfirm: async () => {
                  await deleteUserRecord(u.id);
                  toast("User record deleted.", "success");
                },
              }),
          },
          "Delete Record",
        ),
      ),
    ),
  );
}

// ============================================================
// Modals
// ============================================================
function openModal(title, bodyContent) {
  $("modal-title").textContent = title;
  const body = $("modal-body");
  clear(body);
  body.appendChild(bodyContent);
  $("modal-backdrop").classList.remove("hidden");
}

function closeModal() {
  $("modal-backdrop").classList.add("hidden");
}

function openConfirmModal({ title, message, confirmLabel = "Confirm", danger = false, onConfirm }) {
  const errEl = el("p", { class: "form-error hidden", role: "alert" });
  const confirmBtn = el(
    "button",
    {
      type: "button",
      class: `btn ${danger ? "btn-danger" : "btn-primary"}`,
      onclick: async () => {
        confirmBtn.disabled = true;
        errEl.classList.add("hidden");
        try {
          await onConfirm();
          closeModal();
        } catch (err) {
          errEl.textContent = friendlyError(err);
          errEl.classList.remove("hidden");
          confirmBtn.disabled = false;
        }
      },
    },
    confirmLabel,
  );
  openModal(
    title,
    el(
      "div",
      { class: "stack-md" },
      el("p", { class: "muted" }, message),
      errEl,
      el(
        "div",
        { class: "row-actions end" },
        el("button", { type: "button", class: "btn btn-ghost", onclick: closeModal }, "Cancel"),
        confirmBtn,
      ),
    ),
  );
}

function confirmRevoke(user) {
  openConfirmModal({
    title: "Revoke Access",
    message: `Immediately revoke Comet access for ${user.displayName || user.email}? Their app will lock in real time.`,
    confirmLabel: "Revoke Access",
    danger: true,
    onConfirm: async () => {
      await revokeAccessForUser(user.id);
      toast(`Revoked access for ${user.email}.`, "success");
    },
  });
}

function buildDurationPicker(initialPresetId = "30d") {
  let mode = "preset"; // preset | custom | date
  let selectedPreset = DURATION_PRESETS.find((p) => p.id === initialPresetId) || DURATION_PRESETS[2];

  const customVal = el("input", { type: "number", min: "1", value: "14" });
  const customUnit = el(
    "select",
    null,
    el("option", { value: "60" }, "Minutes"),
    el("option", { value: "3600" }, "Hours"),
    el("option", { value: "86400", selected: true }, "Days"),
    el("option", { value: "2592000" }, "Months (30d)"),
  );
  const dateInput = el("input", {
    type: "datetime-local",
    value: toDatetimeLocalValue(Date.now() + 30 * 86_400_000),
  });

  const presetBtns = DURATION_PRESETS.map((p) =>
    el(
      "button",
      {
        type: "button",
        class: `preset-btn ${p.id === selectedPreset.id ? "selected" : ""}`.trim(),
        onclick: () => {
          selectedPreset = p;
          presetBtns.forEach((b, i) => b.classList.toggle("selected", DURATION_PRESETS[i].id === p.id));
        },
      },
      p.label,
    ),
  );

  const panePreset = el("div", { class: "preset-grid" }, ...presetBtns);
  const paneCustom = el(
    "div",
    { class: "grid-2 hidden" },
    el("div", { class: "field" }, el("label", null, "Amount"), customVal),
    el("div", { class: "field" }, el("label", null, "Unit"), customUnit),
  );
  const paneDate = el(
    "div",
    { class: "field hidden" },
    el("label", null, "Exact expiration date & time (local)"),
    dateInput,
  );

  const tabBtns = [
    ["preset", "Preset"],
    ["custom", "Custom"],
    ["date", "Exact Date"],
  ].map(([m, lbl]) =>
    el(
      "button",
      {
        type: "button",
        class: `seg-tab ${m === mode ? "active" : ""}`.trim(),
        onclick: () => {
          mode = m;
          tabBtns.forEach((b, idx) => b.classList.toggle("active", ["preset", "custom", "date"][idx] === mode));
          panePreset.classList.toggle("hidden", mode !== "preset");
          paneCustom.classList.toggle("hidden", mode !== "custom");
          paneDate.classList.toggle("hidden", mode !== "date");
        },
      },
      lbl,
    ),
  );

  const node = el("div", { class: "stack-sm" }, el("div", { class: "seg-tabs" }, ...tabBtns), panePreset, paneCustom, paneDate);

  function getValue() {
    if (mode === "preset") {
      return {
        isLifetime: selectedPreset.seconds === null,
        durationSeconds: selectedPreset.seconds,
        fixedExpiresMs: null,
        label: selectedPreset.label,
      };
    }
    if (mode === "custom") {
      const amount = Number(customVal.value);
      const unitSecs = Number(customUnit.value);
      if (!Number.isFinite(amount) || amount <= 0) throw new Error("Enter a positive duration.");
      const totalSecs = Math.round(amount * unitSecs);
      if (totalSecs < MIN_DURATION_SECS || totalSecs > MAX_DURATION_SECS) {
        throw new Error("Duration must be between 1 minute and 10 years.");
      }
      const unitWord = customUnit.options[customUnit.selectedIndex].text.split(" ")[0];
      return {
        isLifetime: false,
        durationSeconds: totalSecs,
        fixedExpiresMs: null,
        label: `${amount} ${amount === 1 ? unitWord.replace(/s$/, "") : unitWord}`,
      };
    }
    const ms = new Date(dateInput.value).getTime();
    if (!Number.isFinite(ms) || ms <= Date.now()) {
      throw new Error("Choose a valid expiration date in the future.");
    }
    return {
      isLifetime: false,
      durationSeconds: null,
      fixedExpiresMs: ms,
      label: "Custom Pass",
    };
  }

  return { node, getValue };
}

function openGrantModal(targetUsers) {
  if (!targetUsers.length) return;
  const isSingle = targetUsers.length === 1;
  const picker = buildDurationPicker("30d");
  const stackToggle = el("input", { type: "checkbox", class: "switch", checked: true });
  const noteInput = el("input", {
    type: "text",
    maxlength: "300",
    placeholder: "Optional note shown to user",
    value: isSingle ? targetUsers[0].developerNote || "" : "",
  });
  const errEl = el("p", { class: "form-error hidden", role: "alert" });
  const submitBtn = el("button", { type: "submit", class: "btn btn-primary" }, isSingle ? "Grant Access" : `Grant to ${targetUsers.length} Users`);

  const form = el(
    "form",
    {
      class: "stack-md",
      onsubmit: async (e) => {
        e.preventDefault();
        errEl.classList.add("hidden");
        submitBtn.disabled = true;
        try {
          const duration = picker.getValue();
          for (const u of targetUsers) {
            await grantAccessForUser(u, {
              ...duration,
              stackFromCurrent: stackToggle.checked,
              developerNote: isSingle ? noteInput.value : undefined,
            });
          }
          state.selectedUids.clear();
          closeModal();
          toast(
            isSingle
              ? `Granted ${duration.label} to ${targetUsers[0].email}.`
              : `Granted ${duration.label} to ${targetUsers.length} users.`,
            "success",
          );
        } catch (err) {
          errEl.textContent = friendlyError(err);
          errEl.classList.remove("hidden");
          submitBtn.disabled = false;
        }
      },
    },
    el(
      "p",
      { class: "muted small" },
      isSingle ? `Configure access pass for ${targetUsers[0].email}` : `Applying the same pass duration to ${targetUsers.length} selected users.`,
    ),
    picker.node,
    el(
      "label",
      { class: "toggle-row" },
      el(
        "div",
        null,
        el("div", { class: "strong small" }, "Extend from remaining time"),
        el("div", { class: "tiny muted" }, "If currently active, add time onto their existing expiry instead of resetting from now."),
      ),
      stackToggle,
    ),
    isSingle ? el("div", { class: "field" }, el("label", null, "Developer Note (optional)"), noteInput) : null,
    errEl,
    el(
      "div",
      { class: "row-actions end" },
      el("button", { type: "button", class: "btn btn-ghost", onclick: closeModal }, "Cancel"),
      submitBtn,
    ),
  );

  openModal(isSingle ? "Grant / Extend Access" : "Bulk Grant Access", form);
}

function openCreateInviteModal() {
  const emailInput = el("input", { type: "email", required: true, placeholder: "friend@example.com" });
  const existingHint = el("p", { class: "tiny hidden", style: { color: "#fbbf24" } });
  emailInput.addEventListener("input", () => {
    const clean = emailInput.value.trim().toLowerCase();
    const match = state.users.find((u) => (u.email || "").toLowerCase() === clean);
    if (match) {
      existingHint.textContent = `Heads up: ${clean} already has a user record (${match.accessStatus}). Consider approving them directly in Users.`;
      existingHint.classList.remove("hidden");
    } else {
      existingHint.classList.add("hidden");
    }
  });

  const picker = buildDurationPicker("30d");
  const noteInput = el("input", { type: "text", maxlength: "300", placeholder: "Welcome note copied to their profile" });
  const errEl = el("p", { class: "form-error hidden", role: "alert" });
  const submitBtn = el("button", { type: "submit", class: "btn btn-primary" }, "Create Invite");

  const form = el(
    "form",
    {
      class: "stack-md",
      onsubmit: async (e) => {
        e.preventDefault();
        errEl.classList.add("hidden");
        submitBtn.disabled = true;
        try {
          const duration = picker.getValue();
          await createPreApprovedInvite({
            email: emailInput.value,
            ...duration,
            note: noteInput.value,
          });
          closeModal();
          toast(`Invite created for ${emailInput.value.trim().toLowerCase()}.`, "success");
        } catch (err) {
          errEl.textContent = friendlyError(err);
          errEl.classList.remove("hidden");
          submitBtn.disabled = false;
        }
      },
    },
    el("div", { class: "field" }, el("label", null, "User Email"), emailInput, existingHint),
    picker.node,
    el("div", { class: "field" }, el("label", null, "Developer / Welcome Note (optional)"), noteInput),
    errEl,
    el(
      "div",
      { class: "row-actions end" },
      el("button", { type: "button", class: "btn btn-ghost", onclick: closeModal }, "Cancel"),
      submitBtn,
    ),
  );

  openModal("Create Pre-Approved Invite", form);
}

function openAddAdminModal() {
  const nonAdminUsers = state.users.filter((u) => !state.admins.some((a) => a.id === u.id));
  const select = el(
    "select",
    null,
    el("option", { value: "" }, "— Pick an existing user (optional) —"),
    ...nonAdminUsers.map((u) => el("option", { value: u.id }, `${u.displayName || u.email} (${u.email})`)),
  );
  const uidInput = el("input", { type: "text", required: true, placeholder: "Firebase Auth UID" });
  const emailInput = el("input", { type: "email", required: true, placeholder: "co-dev@example.com" });
  const nameInput = el("input", { type: "text", maxlength: "120", placeholder: "Optional display name" });
  const errEl = el("p", { class: "form-error hidden", role: "alert" });
  const submitBtn = el("button", { type: "submit", class: "btn btn-primary" }, "Add Admin");

  select.addEventListener("change", () => {
    const u = state.users.find((x) => x.id === select.value);
    if (!u) return;
    uidInput.value = u.id;
    emailInput.value = u.email || "";
    nameInput.value = u.displayName || "";
  });

  const form = el(
    "form",
    {
      class: "stack-md",
      onsubmit: async (e) => {
        e.preventDefault();
        errEl.classList.add("hidden");
        submitBtn.disabled = true;
        try {
          await addAdminRole({
            uid: uidInput.value,
            email: emailInput.value,
            displayName: nameInput.value,
          });
          closeModal();
          toast("Admin role granted.", "success");
        } catch (err) {
          errEl.textContent = friendlyError(err);
          errEl.classList.remove("hidden");
          submitBtn.disabled = false;
        }
      },
    },
    el("div", { class: "field" }, el("label", null, "Quick select from signed-up users"), select),
    el("div", { class: "field" }, el("label", null, "Firebase UID"), uidInput),
    el("div", { class: "field" }, el("label", null, "Email"), emailInput),
    el("div", { class: "field" }, el("label", null, "Display Name (optional)"), nameInput),
    errEl,
    el(
      "div",
      { class: "row-actions end" },
      el("button", { type: "button", class: "btn btn-ghost", onclick: closeModal }, "Cancel"),
      submitBtn,
    ),
  );

  openModal("Add Co-Developer Admin", form);
}

// ============================================================
// CSV Export
// ============================================================
function exportUsersCsv() {
  const rows = getFilteredUsers();
  if (!rows.length) {
    toast("No users to export in current filter.", "error");
    return;
  }
  const headers = [
    "userId",
    "displayName",
    "email",
    "computedState",
    "accessStatus",
    "durationLabel",
    "expiresAtISO",
    "boundDeviceName",
    "paymentNote",
    "developerNote",
    "createdAtISO",
    "updatedAtISO",
  ];
  const lines = [headers.join(",")];
  for (const u of rows) {
    const iso = (ts) => {
      const ms = tsToMs(ts);
      return ms ? new Date(ms).toISOString() : "";
    };
    lines.push(
      [
        u.id,
        u.displayName || "",
        u.email || "",
        getUserState(u),
        u.accessStatus || "",
        u.durationLabel || "",
        iso(u.accessExpiresAt),
        u.boundDeviceName || "",
        u.paymentNote || "",
        u.developerNote || "",
        iso(u.createdAt),
        iso(u.updatedAt),
      ]
        .map(csvCell)
        .join(","),
    );
  }
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = el("a", { href: url, download: `comet-users-${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  toast(`Exported ${rows.length} users to CSV.`, "success");
}

// ============================================================
// Event Wiring
// ============================================================
function wireEvents() {
  // Setup form
  $("setup-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("setup-error");
    errEl.classList.add("hidden");
    try {
      const firebase = parseFirebaseSnippet($("setup-json").value);
      const cfg = {
        firebase,
        databaseId: $("setup-db-id").value.trim() || "(default)",
        primaryDeveloperEmail: $("setup-admin-email").value.trim().toLowerCase() || "teamkelp@proton.me",
        appName: "Comet",
      };
      localStorage.setItem(STORAGE_CONFIG_KEY, JSON.stringify(cfg));
      showView("view-loading");
      $("loading-message").textContent = "Connecting to Firebase…";
      await initFirebase(cfg, "browser localStorage");
    } catch (err) {
      errEl.textContent = friendlyError(err);
      errEl.classList.remove("hidden");
    }
  });

  const openConfigEditor = () => {
    const saved = state.config;
    if (saved) {
      $("setup-json").value = JSON.stringify(saved.firebase, null, 2);
      $("setup-db-id").value = saved.databaseId;
      $("setup-admin-email").value = saved.primaryDeveloperEmail;
    }
    showView("view-setup");
  };
  $("btn-edit-config").addEventListener("click", openConfigEditor);
  $("btn-settings-change-config").addEventListener("click", openConfigEditor);

  // Auth
  $("btn-google-signin").addEventListener("click", async () => {
    $("auth-error").classList.add("hidden");
    $("auth-info").classList.add("hidden");
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      await signInWithPopup(state.auth, provider);
    } catch (err) {
      $("auth-error").textContent = friendlyError(err);
      $("auth-error").classList.remove("hidden");
    }
  });

  $("auth-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("auth-error");
    const infoEl = $("auth-info");
    errEl.classList.add("hidden");
    infoEl.classList.add("hidden");
    const btn = $("btn-email-signin");
    btn.disabled = true;
    try {
      await signInWithEmailAndPassword(state.auth, $("auth-email").value.trim(), $("auth-password").value);
    } catch (err) {
      errEl.textContent = friendlyError(err);
      errEl.classList.remove("hidden");
    } finally {
      btn.disabled = false;
    }
  });

  $("btn-forgot-password").addEventListener("click", async () => {
    const errEl = $("auth-error");
    const infoEl = $("auth-info");
    errEl.classList.add("hidden");
    infoEl.classList.add("hidden");
    const email = $("auth-email").value.trim();
    if (!EMAIL_RE.test(email)) {
      errEl.textContent = "Enter your email address above first.";
      errEl.classList.remove("hidden");
      return;
    }
    try {
      await sendPasswordResetEmail(state.auth, email);
      infoEl.textContent = "Password reset link sent if an account exists for that email.";
      infoEl.classList.remove("hidden");
    } catch (err) {
      errEl.textContent = friendlyError(err);
      errEl.classList.remove("hidden");
    }
  });

  const doSignOut = () => signOut(state.auth).catch((err) => toast(friendlyError(err), "error"));
  $("btn-signout").addEventListener("click", doSignOut);
  $("btn-denied-signout").addEventListener("click", doSignOut);
  $("btn-denied-retry").addEventListener("click", () => {
    if (state.user) checkAdminAndBoot(state.user);
  });
  $("btn-copy-denied-uid").addEventListener("click", () => copyText($("denied-uid").textContent, "UID"));

  // Sidebar & nav
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });
  document.querySelectorAll("[data-goto-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.gotoFilter) state.userFilter = btn.dataset.gotoFilter;
      switchTab(btn.dataset.gotoTab);
      renderUsers();
    });
  });
  $("btn-open-sidebar").addEventListener("click", openSidebarMobile);
  $("btn-close-sidebar").addEventListener("click", closeSidebarMobile);
  $("sidebar-backdrop").addEventListener("click", closeSidebarMobile);

  // Topbar / action buttons
  $("btn-topbar-invite").addEventListener("click", openCreateInviteModal);
  $("btn-new-invite").addEventListener("click", openCreateInviteModal);
  $("btn-add-admin").addEventListener("click", openAddAdminModal);
  $("btn-export-csv").addEventListener("click", exportUsersCsv);

  // Users search/sort/bulk
  $("users-search").addEventListener("input", (e) => {
    state.userSearch = e.target.value;
    renderUsers();
  });
  $("users-sort").addEventListener("change", (e) => {
    state.userSort = e.target.value;
    renderUsers();
  });
  $("users-select-all").addEventListener("change", (e) => {
    const visible = getFilteredUsers();
    if (e.target.checked) visible.forEach((u) => state.selectedUids.add(u.id));
    else visible.forEach((u) => state.selectedUids.delete(u.id));
    renderUsers();
  });
  $("btn-bulk-clear").addEventListener("click", () => {
    state.selectedUids.clear();
    renderUsers();
  });
  $("btn-bulk-approve").addEventListener("click", () => {
    const targets = state.users.filter((u) => state.selectedUids.has(u.id));
    openGrantModal(targets);
  });
  $("btn-bulk-revoke").addEventListener("click", () => {
    const targets = state.users.filter((u) => state.selectedUids.has(u.id));
    if (!targets.length) return;
    openConfirmModal({
      title: `Revoke ${targets.length} Users`,
      message: `Immediately revoke Comet access for ${targets.length} selected users?`,
      confirmLabel: "Revoke Selected",
      danger: true,
      onConfirm: async () => {
        const batch = writeBatch(state.db);
        for (const u of targets) {
          batch.update(doc(state.db, COL_USER_ACCESS, u.id), {
            accessStatus: "revoked",
            updatedAt: serverTimestamp(),
          });
        }
        await batch.commit();
        state.selectedUids.clear();
        toast(`Revoked ${targets.length} users.`, "success");
      },
    });
  });

  // Invites search
  $("invites-search").addEventListener("input", (e) => {
    state.inviteSearch = e.target.value;
    renderInvites();
  });

  // Settings form
  for (const id of ["setting-enabled", "setting-price-label", "setting-headline", "setting-instructions", "setting-contact"]) {
    $(id).addEventListener("input", () => {
      state.settingsDirty = true;
      updateSettingsPreview();
    });
  }
  $("btn-reset-settings").addEventListener("click", () => {
    state.settingsDirty = false;
    populateSettingsForm();
  });
  $("settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("btn-save-settings");
    btn.disabled = true;
    try {
      await savePaywallSettings({
        paywallEnabled: $("setting-enabled").checked,
        priceLabel: $("setting-price-label").value,
        headline: $("setting-headline").value,
        instructions: $("setting-instructions").value,
        contactInfo: $("setting-contact").value,
      });
      toast("Paywall settings saved.", "success");
    } catch (err) {
      toast(friendlyError(err), "error");
    } finally {
      btn.disabled = false;
    }
  });

  // Drawer & modal close
  $("btn-close-drawer").addEventListener("click", closeDrawer);
  $("drawer-backdrop").addEventListener("click", closeDrawer);
  $("btn-close-modal").addEventListener("click", closeModal);
  $("modal-backdrop").addEventListener("click", (e) => {
    if (e.target === $("modal-backdrop")) closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!$("modal-backdrop").classList.contains("hidden")) closeModal();
      else if (!$("user-drawer").classList.contains("hidden")) closeDrawer();
    }
  });
}

// ============================================================
// Boot
// ============================================================
function boot() {
  wireEvents();
  const { config, source } = loadConfig();
  if (!config) {
    showView("view-setup");
    return;
  }
  initFirebase(config, source).catch((err) => {
    console.error("[Hermes] Init error:", err);
    $("setup-error").textContent = friendlyError(err);
    $("setup-error").classList.remove("hidden");
    showView("view-setup");
  });
}

boot();
