import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import {
    getDatabase,
    ref,
    set,
    onValue,
    onDisconnect,
    serverTimestamp,
    get,
    runTransaction
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-database.js";
import { menuItems, DRINK_ITEM_IDS } from "./menu.js?v=fb-inspector-v6";
import { dict } from "./dict.js?v=fb-inspector-v6";

/* ================= 1. FIREBASE & CẤU HÌNH ================= */
const firebaseConfig = {
    databaseURL: "https://quan-com-be-tram-default-rtdb.asia-southeast1.firebasedatabase.app/"
};
const app = initializeApp(firebaseConfig);
const db = getDatabase(app);
const sessionRef = ref(db, "quan_com_session");

/* ================= 2. QUẢN LÝ TRẠNG THÁI (STATE) ================= */
let data = { orders: {}, locked: {}, timestamps: {}, activePayments: {} };
let currentTable = 1;
let currentLang = localStorage.getItem("pos_lang") || "vi";
let searchQuery = "";
let activeCategory = "ALL";
let currentMoveSource = null;
let cashGiven = 0;

let isOnline = navigator.onLine;
let fbConnected = false;
let hasInitialSync = false;
let lastServerError = "";
let pendingMutations = 0;
let lastSyncAt = 0;
let isInspectorOpen = false;
let cachedPingMs = null;
let cachedSpeedText = "--";
let cachedSpeedTone = "muted";
let lastInspectorSnapshot = "";

let tableTotals = new Array(10).fill(0);
let tableItemCounts = new Array(10).fill(0);
let activeTimers = {};
const LOCAL_DEVICE_ID = (() => {
    try {
        let id = sessionStorage.getItem("pos_device_id");
        if (!id) {
            id = "dev_" + Math.random().toString(36).slice(2, 10);
            sessionStorage.setItem("pos_device_id", id);
        }
        return id;
    } catch (e) {
        return "dev_" + Math.random().toString(36).slice(2, 10);
    }
})();
const ACTIVE_PAYMENT_TTL_MS = 10 * 60 * 1000;
let currentPayingTable = null;
let pendingFxPayTable = null;
let fxConfirmTimer = null;

/* ================= 3. ÂM THANH (WEB AUDIO API) ================= */
let soundEnabled = localStorage.getItem("pos_sound") !== "off";
let audioCtx = null;

function getAudioContext() {
    if (!audioCtx && (window.AudioContext || window.webkitAudioContext)) {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (audioCtx && audioCtx.state === "suspended") {
        audioCtx.resume().catch(() => {});
    }
    return audioCtx;
}

function playBeep(type = "tap") {
    if (!soundEnabled) return;
    try {
        const ctx = getAudioContext();
        if (!ctx) return;
        const now = ctx.currentTime;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);

        if (type === "tap") {
            osc.type = "sine";
            osc.frequency.setValueAtTime(760, now);
            osc.frequency.exponentialRampToValueAtTime(980, now + 0.045);
            gain.gain.setValueAtTime(0.08, now);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.05);
            osc.start(now);
            osc.stop(now + 0.055);
        } else if (type === "minus") {
            osc.type = "sine";
            osc.frequency.setValueAtTime(520, now);
            osc.frequency.exponentialRampToValueAtTime(360, now + 0.05);
            gain.gain.setValueAtTime(0.07, now);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.055);
            osc.start(now);
            osc.stop(now + 0.06);
        } else if (type === "pay") {
            osc.type = "triangle";
            osc.frequency.setValueAtTime(587.33, now);
            osc.frequency.setValueAtTime(880, now + 0.09);
            osc.frequency.setValueAtTime(1174.66, now + 0.18);
            gain.gain.setValueAtTime(0.14, now);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.36);
            osc.start(now);
            osc.stop(now + 0.38);
        } else if (type === "lock") {
            osc.type = "sine";
            osc.frequency.setValueAtTime(660, now);
            osc.frequency.setValueAtTime(520, now + 0.08);
            gain.gain.setValueAtTime(0.09, now);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
            osc.start(now);
            osc.stop(now + 0.2);
        } else if (type === "warn") {
            osc.type = "sawtooth";
            osc.frequency.setValueAtTime(300, now);
            gain.gain.setValueAtTime(0.07, now);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
            osc.start(now);
            osc.stop(now + 0.15);
        }
    } catch (e) {}
}

function haptic(ms = 12) {
    if (navigator.vibrate) {
        try { navigator.vibrate(ms); } catch (e) {}
    }
}

/* ================= 4. TIỆN ÍCH DOM & CACHE ================= */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

const MENU_MAP = new Map();
const ITEM_CAT_KEY_MAP = new Map();
const ITEM_SEARCH_INDEX = new Map();
menuItems.forEach((item) => {
    MENU_MAP.set(item.id, item);
    const catKey = item.cat.vi;
    ITEM_CAT_KEY_MAP.set(item.id, catKey);
    const allNames = Object.values(item.name).join(" ").toLowerCase();
    ITEM_SEARCH_INDEX.set(item.id, removeAccents(allNames) + " " + allNames);
});

const CATEGORY_LIST = [];
const seenCats = new Set();
menuItems.forEach((item) => {
    const key = item.cat.vi;
    if (!seenCats.has(key)) {
        seenCats.add(key);
        CATEGORY_LIST.push({ key, labels: item.cat });
    }
});

function removeAccents(str) {
    return str.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D");
}

function t(key, vars = {}) {
    let str = (dict[currentLang] && dict[currentLang][key]) || dict.vi[key] || key;
    for (const k in vars) {
        str = str.replace(new RegExp(`\\{${k}\\}`, "g"), vars[k]);
    }
    return str;
}

let toastTimer = null;
function showToast(msg, duration = 2200) {
    const el = $("#toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), duration);
}

/* ================= 5. CHUYỂN ĐỔI TIỀN TỆ & TỶ GIÁ ================= */
let exchangeRates = {
    vi: { rate: 1, symbol: "đ", code: "VND", position: "after" },
    en: { rate: 25400, symbol: "$", code: "USD", position: "before" },
    ko: { rate: 18.5, symbol: "₩", code: "KRW", position: "before" },
    zh: { rate: 3500, symbol: "¥", code: "CNY", position: "before" },
    ja: { rate: 165, symbol: "¥", code: "JPY", position: "before" },
    ru: { rate: 280, symbol: "₽", code: "RUB", position: "after" },
    de: { rate: 27500, symbol: "€", code: "EUR", position: "before" },
    es: { rate: 27500, symbol: "€", code: "EUR", position: "before" }
};

try {
    const savedFx = localStorage.getItem("pos_fx_rates");
    if (savedFx) {
        const parsed = JSON.parse(savedFx);
        for (const k in parsed) {
            if (exchangeRates[k] && parsed[k] > 0) exchangeRates[k].rate = parsed[k];
        }
    }
} catch (e) {}

async function fetchLiveExchangeRates() {
    try {
        const res = await fetch("https://open.er-api.com/v6/latest/VND");
        const json = await res.json();
        if (json && json.result === "success" && json.rates) {
            const r = json.rates;
            if (r.USD) exchangeRates.en.rate = 1 / r.USD;
            if (r.KRW) exchangeRates.ko.rate = 1 / r.KRW;
            if (r.CNY) exchangeRates.zh.rate = 1 / r.CNY;
            if (r.JPY) exchangeRates.ja.rate = 1 / r.JPY;
            if (r.RUB) exchangeRates.ru.rate = 1 / r.RUB;
            if (r.EUR) {
                exchangeRates.de.rate = 1 / r.EUR;
                exchangeRates.es.rate = 1 / r.EUR;
            }
            const toSave = {};
            for (const k in exchangeRates) toSave[k] = exchangeRates[k].rate;
            localStorage.setItem("pos_fx_rates", JSON.stringify(toSave));
            renderAll();
        }
    } catch (e) {}
}

function formatMoney(vndAmount) {
    if (currentLang === "vi") {
        return vndAmount.toLocaleString("vi-VN") + "đ";
    }
    const cfg = exchangeRates[currentLang] || exchangeRates.vi;
    const raw = vndAmount / cfg.rate;
    let formatted;
    if (cfg.code === "KRW" || cfg.code === "JPY") {
        formatted = Math.round(raw).toLocaleString("en-US");
    } else if (cfg.code === "RUB") {
        formatted = Math.round(raw).toLocaleString("ru-RU");
    } else {
        formatted = raw.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    const localStr = cfg.position === "before" ? `${cfg.symbol}${formatted}` : `${formatted}${cfg.symbol}`;
    return `${localStr} (${vndAmount.toLocaleString("vi-VN")}đ)`;
}

function formatShortVND(vndAmount) {
    if (vndAmount === 0) return "0đ";
    if (currentLang === "vi") return vndAmount.toLocaleString("vi-VN") + "đ";
    const cfg = exchangeRates[currentLang] || exchangeRates.vi;
    const raw = vndAmount / cfg.rate;
    let formatted;
    if (cfg.code === "KRW" || cfg.code === "JPY" || cfg.code === "RUB") {
        formatted = Math.round(raw).toLocaleString("en-US");
    } else {
        formatted = raw.toFixed(2);
    }
    return cfg.position === "before" ? `${cfg.symbol}${formatted}` : `${formatted}${cfg.symbol}`;
}

/* ================= 6. TÍNH TOÁN & ĐỒNG BỘ DỮ LIỆU FIREBASE ================= */
function recalcAllTableStats() {
    for (let i = 1; i <= 9; i++) {
        let total = 0;
        let count = 0;
        const orders = data.orders?.[i] || {};
        for (const id in orders) {
            const qty = orders[id] || 0;
            if (qty > 0) {
                const item = MENU_MAP.get(id);
                if (item) {
                    total += item.price * qty;
                    count += qty;
                }
            }
        }
        tableTotals[i] = total;
        tableItemCounts[i] = count;
    }
}

function sanitizeDataShape(raw) {
    const clean = { orders: {}, locked: {}, timestamps: {}, activePayments: {} };
    if (!raw || typeof raw !== "object") return clean;
    for (let i = 1; i <= 9; i++) {
        if (raw.orders && raw.orders[i] && typeof raw.orders[i] === "object") {
            clean.orders[i] = { ...raw.orders[i] };
        }
        if (raw.locked && raw.locked[i]) {
            clean.locked[i] = true;
        }
        if (raw.timestamps && raw.timestamps[i]) {
            clean.timestamps[i] = raw.timestamps[i];
        }
        if (raw.activePayments && raw.activePayments[i] && typeof raw.activePayments[i] === "object") {
            const ap = raw.activePayments[i];
            if (!ap.startedAt || (Date.now() - ap.startedAt) < ACTIVE_PAYMENT_TTL_MS) {
                clean.activePayments[i] = { ...ap };
            }
        }
    }
    return clean;
}

function isTableRemotePaying(tNum) {
    const ap = data.activePayments?.[tNum];
    if (!ap || !ap.deviceId) return false;
    if (ap.startedAt && (Date.now() - ap.startedAt) >= ACTIVE_PAYMENT_TTL_MS) return false;
    return ap.deviceId !== LOCAL_DEVICE_ID;
}

function setActivePaymentFlag(tNum, isPaying) {
    if (!tNum) return;
    if (!data.activePayments) data.activePayments = {};
    if (isPaying) {
        data.activePayments[tNum] = {
            deviceId: LOCAL_DEVICE_ID,
            startedAt: Date.now()
        };
    } else {
        delete data.activePayments[tNum];
    }
    try { localStorage.setItem("pos_backup_data", JSON.stringify(data)); } catch (e) {}
    if (!fbConnected) return;
    const payFlagRef = ref(db, `quan_com_session/activePayments/${tNum}`);
    set(payFlagRef, isPaying ? { deviceId: LOCAL_DEVICE_ID, startedAt: Date.now() } : null).catch(() => {});
}

// Lưu cache offline để không mất dữ liệu khi rớt mạng
try {
    const cached = localStorage.getItem("pos_backup_data");
    if (cached) {
        data = sanitizeDataShape(JSON.parse(cached));
        recalcAllTableStats();
    }
} catch (e) {}

function updateSyncStatusUI() {
    const badge = $("#offline-badge");
    if (badge) {
        const shouldShowOffline = !isOnline || (hasInitialSync && !fbConnected);
        badge.classList.toggle("hidden", !shouldShowOffline);
        badge.textContent = !isOnline ? t("offline_badge") : t("server_disconnected");
    }
    updateNetworkHealthDot();
    if (isInspectorOpen) renderNetworkInspector();
}

function getFirebaseHealthState() {
    if (!isOnline) {
        return {
            level: "error",
            title: t("insp_status_offline"),
            desc: t("insp_desc_offline"),
            fbLabel: t("insp_fb_offline")
        };
    }
    if (!hasInitialSync && !fbConnected) {
        return {
            level: "warn",
            title: t("insp_status_connecting"),
            desc: t("insp_desc_connecting"),
            fbLabel: t("insp_fb_connecting")
        };
    }
    if (!fbConnected) {
        return {
            level: "error",
            title: t("insp_status_disconnected"),
            desc: t("insp_desc_disconnected"),
            fbLabel: t("insp_fb_disconnected")
        };
    }
    if (lastServerError) {
        return {
            level: "error",
            title: t("insp_status_error"),
            desc: lastServerError,
            fbLabel: t("insp_fb_error")
        };
    }
    if (pendingMutations > 0) {
        return {
            level: "warn",
            title: t("insp_status_syncing"),
            desc: t("insp_desc_syncing", { count: pendingMutations }),
            fbLabel: t("insp_fb_syncing")
        };
    }
    if (cachedPingMs !== null && cachedPingMs >= 260) {
        return {
            level: "warn",
            title: t("insp_status_slow"),
            desc: t("insp_desc_slow", { ms: cachedPingMs }),
            fbLabel: t("insp_fb_connected")
        };
    }
    return {
        level: "ok",
        title: t("insp_status_ok"),
        desc: t("insp_desc_ok"),
        fbLabel: t("insp_fb_connected")
    };
}

function updateNetworkHealthDot() {
    const dot = $("#fb-health-dot");
    if (!dot) return;
    const state = getFirebaseHealthState();
    dot.classList.remove("is-ok", "is-warn", "is-error");
    dot.classList.add(`is-${state.level}`);
}

function formatLastSyncLabel() {
    if (!lastSyncAt) return t("insp_sync_never");
    const diffSec = Math.max(0, Math.floor((Date.now() - lastSyncAt) / 1000));
    if (diffSec < 3) return t("insp_sync_just_now");
    if (diffSec < 60) return t("insp_sync_sec_ago", { sec: diffSec });
    const mins = Math.floor(diffSec / 60);
    return t("insp_sync_min_ago", { min: mins });
}

function renderNetworkInspector() {
    const modal = $("#netInspectorModal");
    if (!modal || modal.style.display !== "flex") return;

    const state = getFirebaseHealthState();
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    const netType = conn && conn.effectiveType ? conn.effectiveType.toUpperCase() : (isOnline ? "ONLINE" : "OFFLINE");
    const downlinkStr = conn && typeof conn.downlink === "number" && conn.downlink > 0 ? `${conn.downlink} Mbps` : cachedSpeedText;
    const pingStr = cachedPingMs !== null ? `${cachedPingMs}ms` : "--ms";
    const syncStr = pendingMutations > 0 ? t("insp_pending_count", { count: pendingMutations }) : formatLastSyncLabel();
    const onlineMachines = $("#p-text") ? $("#p-text").textContent : "1";

    const snapshot = JSON.stringify([
        state.level, state.title, state.desc, state.fbLabel,
        cachedSpeedText, pingStr, syncStr, netType, downlinkStr, onlineMachines, lastServerError
    ]);
    if (snapshot === lastInspectorSnapshot) return;
    lastInspectorSnapshot = snapshot;

    $("#net-insp-title").textContent = t("insp_title");
    $("#net-insp-lbl-speed").textContent = t("insp_lbl_speed");
    $("#net-insp-lbl-ping").textContent = t("insp_lbl_ping");
    $("#net-insp-lbl-fb").textContent = t("insp_lbl_fb");
    $("#net-insp-lbl-sync").textContent = t("insp_lbl_sync");
    $("#lbl-net-retest").textContent = t("insp_btn_retest");

    const hero = $("#net-insp-hero");
    hero.classList.remove("is-ok", "is-warn", "is-error");
    hero.classList.add(`is-${state.level}`);
    $("#net-insp-status-title").textContent = state.title;
    $("#net-insp-status-desc").textContent = state.desc;

    $("#net-insp-val-speed").textContent = cachedSpeedText;
    $("#net-insp-val-ping").textContent = pingStr;
    $("#net-insp-val-fb").textContent = state.fbLabel;
    $("#net-insp-val-sync").textContent = syncStr;

    const detailEl = $("#net-insp-detail");
    detailEl.innerHTML = `
        <div class="net-insp-detail-row"><span>${t("insp_row_browser")}</span><span>${isOnline ? "Online" : "Offline"} (${netType})</span></div>
        <div class="net-insp-detail-row"><span>${t("insp_row_downlink")}</span><span>${downlinkStr}</span></div>
        <div class="net-insp-detail-row"><span>${t("insp_row_machines")}</span><span>${onlineMachines}</span></div>
        <div class="net-insp-detail-row"><span>${t("insp_row_server")}</span><span>asia-southeast1 (RTDB)</span></div>
    `;

    const errBox = $("#net-insp-error-box");
    if (lastServerError) {
        errBox.textContent = `${t("insp_err_prefix")}: ${lastServerError}`;
        errBox.classList.remove("hidden");
    } else {
        errBox.textContent = "";
        errBox.classList.add("hidden");
    }
}

function openNetworkInspector() {
    playBeep("tap");
    lastInspectorSnapshot = "";
    isInspectorOpen = true;
    openModalAnimated("#netInspectorModal");
    renderNetworkInspector();
    measureNetwork(true);
}

function formatSyncError(err) {
    if (!err) return "Lỗi đồng bộ máy chủ";
    const code = err.code ? String(err.code) : "";
    const msg = err.message ? String(err.message) : String(err);
    if (code.includes("PERMISSION_DENIED") || msg.toLowerCase().includes("permission_denied")) {
        return "Firebase từ chối quyền ghi (PERMISSION_DENIED)";
    }
    if (code.includes("NETWORK") || msg.toLowerCase().includes("network")) {
        return "Lỗi mạng khi gửi dữ liệu lên Firebase";
    }
    return code ? `${code}: ${msg}` : msg;
}

function syncToFirebase(mutatorFn) {
    if (typeof mutatorFn === "function") {
        mutatorFn(data);
    }
    data = sanitizeDataShape(data);
    recalcAllTableStats();
    try { localStorage.setItem("pos_backup_data", JSON.stringify(data)); } catch (e) {}

    if (!fbConnected) {
        lastServerError = !isOnline
            ? t("insp_err_offline_queued")
            : t("insp_err_disconnected_queued");
        updateSyncStatusUI();
        return;
    }

    pendingMutations++;
    updateSyncStatusUI();
    runTransaction(sessionRef, (currentRemote) => {
        const base = sanitizeDataShape(currentRemote);
        if (typeof mutatorFn === "function") {
            mutatorFn(base);
        } else {
            return sanitizeDataShape(data);
        }
        return sanitizeDataShape(base);
    }).then((result) => {
        pendingMutations = Math.max(0, pendingMutations - 1);
        if (result && result.committed && result.snapshot) {
            data = sanitizeDataShape(result.snapshot.val());
            recalcAllTableStats();
            try { localStorage.setItem("pos_backup_data", JSON.stringify(data)); } catch (e) {}
            renderAll();
        }
        lastServerError = "";
        lastSyncAt = Date.now();
        updateSyncStatusUI();
    }).catch((err) => {
        pendingMutations = Math.max(0, pendingMutations - 1);
        const errMsg = formatSyncError(err);
        lastServerError = errMsg;
        updateSyncStatusUI();
        showToast(`⚠️ ${errMsg}`, 3200);
        // Fallback đồng bộ lại nếu transaction xung đột mạng
        get(sessionRef).then((snap) => {
            if (snap.exists()) {
                data = sanitizeDataShape(snap.val());
                recalcAllTableStats();
                renderAll();
            }
        }).catch(() => {});
    });
}

// Theo dõi trạng thái kết nối thực tế tới Firebase Realtime Database
const connectedRef = ref(db, ".info/connected");
onValue(connectedRef, (snap) => {
    fbConnected = snap.val() === true;
    if (fbConnected) {
        lastServerError = "";
        lastSyncAt = Date.now();
        if (currentPayingTable && $("#billModal")?.style.display === "flex") {
            setActivePaymentFlag(currentPayingTable, true);
        }
    }
    updateSyncStatusUI();
});

// Lắng nghe dữ liệu quán realtime
onValue(sessionRef, (snapshot) => {
    hasInitialSync = true;
    lastServerError = "";
    lastSyncAt = Date.now();
    if (pendingMutations === 0) {
        data = sanitizeDataShape(snapshot.val());
        recalcAllTableStats();
        try { localStorage.setItem("pos_backup_data", JSON.stringify(data)); } catch (e) {}
        renderAll();
    }
    updateSyncStatusUI();
}, (err) => {
    hasInitialSync = true;
    lastServerError = formatSyncError(err);
    updateSyncStatusUI();
});

// Đếm số máy đang mở ứng dụng
const presenceRef = ref(db, "quan_com_presence");
const myPresenceRef = ref(db, `quan_com_presence/${LOCAL_DEVICE_ID}`);
onValue(connectedRef, (snap) => {
    if (snap.val() === true) {
        onDisconnect(myPresenceRef).remove();
        set(myPresenceRef, serverTimestamp());
    }
});
onValue(presenceRef, (snapshot) => {
    const val = snapshot.val();
    const count = val ? Object.keys(val).length : 1;
    const pText = $("#p-text");
    if (pText) pText.textContent = t("online_machines", { count: Math.max(1, count) });
});

window.addEventListener("online", () => { isOnline = true; updateSyncStatusUI(); showToast(t("toast_online")); });
window.addEventListener("offline", () => { isOnline = false; updateSyncStatusUI(); showToast(t("toast_offline")); });
window.addEventListener("beforeunload", () => {
    if (currentPayingTable) {
        setActivePaymentFlag(currentPayingTable, false);
    }
});

/* ================= 7. THAO TÁC BÀN & MÓN ================= */
function selectTable(tNum) {
    if (currentTable === tNum) return;
    playBeep("tap");
    haptic(10);
    currentTable = tNum;
    renderAll();
}

function updateQty(itemId, delta) {
    if (data.locked?.[currentTable]) {
        playBeep("warn");
        showToast(t("toast_locked_warn", { t: currentTable }));
        return;
    }
    const cur = data.orders?.[currentTable]?.[itemId] || 0;
    const next = Math.max(0, cur + delta);
    if (cur === next) return;

    playBeep(delta > 0 ? "tap" : "minus");
    haptic(delta > 0 ? 12 : 8);

    const targetTable = currentTable;
    syncToFirebase((draft) => {
        if (draft.locked?.[targetTable]) return;
        if (!draft.orders) draft.orders = {};
        if (!draft.orders[targetTable]) draft.orders[targetTable] = {};
        if (!draft.timestamps) draft.timestamps = {};

        const remoteCur = draft.orders[targetTable][itemId] || 0;
        const remoteNext = Math.max(0, remoteCur + delta);

        let hadItemsBefore = false;
        for (const k in draft.orders[targetTable]) {
            if ((draft.orders[targetTable][k] || 0) > 0) { hadItemsBefore = true; break; }
        }

        if (remoteNext === 0) {
            delete draft.orders[targetTable][itemId];
        } else {
            draft.orders[targetTable][itemId] = remoteNext;
        }

        let hasItemsAfter = false;
        for (const k in draft.orders[targetTable]) {
            if ((draft.orders[targetTable][k] || 0) > 0) { hasItemsAfter = true; break; }
        }

        if (!hadItemsBefore && hasItemsAfter) {
            draft.timestamps[targetTable] = Date.now();
        } else if (!hasItemsAfter) {
            delete draft.orders[targetTable];
            delete draft.timestamps[targetTable];
        }
    });

    renderAll();
    // Nếu đang mở modal hóa đơn thì cập nhật luôn hóa đơn
    if ($("#billModal").style.display === "flex") {
        renderBillModalContent();
    }
}

function toggleLock(lockState) {
    if (tableTotals[currentTable] === 0 && lockState) {
        playBeep("warn");
        showToast(t("toast_empty_table", { t: currentTable }));
        return;
    }
    playBeep("lock");
    haptic(18);
    const targetTable = currentTable;
    syncToFirebase((draft) => {
        if (!draft.locked) draft.locked = {};
        if (lockState) draft.locked[targetTable] = true;
        else delete draft.locked[targetTable];
    });
    renderAll();
    showToast(lockState ? t("toast_locked_ok", { t: currentTable }) : t("toast_unlocked_ok", { t: currentTable }));
}

function clearTable(skipConfirm = false) {
    if (tableTotals[currentTable] === 0 && !data.locked?.[currentTable]) return;
    if (!skipConfirm) {
        if (!confirm(t("confirm_clear", { t: currentTable }))) return;
    }
    playBeep("minus");
    haptic(15);
    const targetTable = currentTable;
    syncToFirebase((draft) => {
        if (draft.orders) delete draft.orders[targetTable];
        if (draft.locked) delete draft.locked[targetTable];
        if (draft.timestamps) delete draft.timestamps[targetTable];
        if (draft.activePayments) delete draft.activePayments[targetTable];
    });
    renderAll();
    if (!skipConfirm) showToast(t("toast_cleared", { t: currentTable }));
}

/* ================= 8. CHUYỂN / GỘP BÀN ================= */
function openMoveModal() {
    if (tableTotals[currentTable] === 0) {
        showToast(t("toast_empty_table", { t: currentTable }));
        return;
    }
    currentMoveSource = currentTable;
    $("#move-modal-title").textContent = t("move_title", { t: currentMoveSource });
    $("#move-modal-desc").textContent = t("move_desc");

    const grid = $("#move-table-grid");
    grid.innerHTML = "";
    for (let i = 1; i <= 9; i++) {
        const btn = document.createElement("button");
        btn.className = "move-table-btn" + (tableTotals[i] > 0 ? " has-guest" : "");
        btn.disabled = (i === currentMoveSource || data.locked?.[i]);
        const statusLabel = i === currentMoveSource
            ? t("move_current")
            : (data.locked?.[i] ? "🔒" : (tableTotals[i] > 0 ? `${t("move_merge")} (${formatShortVND(tableTotals[i])})` : t("move_empty")));
        btn.innerHTML = `<div>${t("table_name", { t: i })}</div><div style="font-size:0.75em;color:var(--text-muted);margin-top:3px;">${statusLabel}</div>`;
        btn.onclick = () => executeMoveOrMerge(i);
        grid.appendChild(btn);
    }
    openModalAnimated("#moveModal");
}

function executeMoveOrMerge(targetTable) {
    if (!currentMoveSource || currentMoveSource === targetTable) return;
    const srcOrders = data.orders?.[currentMoveSource] || {};
    if (Object.keys(srcOrders).length === 0) return;

    const isMerge = tableTotals[targetTable] > 0;
    const srcTable = currentMoveSource;

    syncToFirebase((draft) => {
        if (!draft.orders) draft.orders = {};
        if (!draft.orders[targetTable]) draft.orders[targetTable] = {};
        if (!draft.timestamps) draft.timestamps = {};

        const remoteSrcOrders = draft.orders[srcTable] || {};
        for (const itemId in remoteSrcOrders) {
            const addQty = remoteSrcOrders[itemId] || 0;
            if (addQty > 0) {
                draft.orders[targetTable][itemId] = (draft.orders[targetTable][itemId] || 0) + addQty;
            }
        }

        if (!draft.timestamps[targetTable]) {
            draft.timestamps[targetTable] = draft.timestamps[srcTable] || Date.now();
        } else if (draft.timestamps[srcTable]) {
            draft.timestamps[targetTable] = Math.min(draft.timestamps[targetTable], draft.timestamps[srcTable]);
        }

        delete draft.orders[srcTable];
        if (draft.locked) delete draft.locked[srcTable];
        if (draft.timestamps) delete draft.timestamps[srcTable];
        if (draft.activePayments) delete draft.activePayments[srcTable];
    });

    currentTable = targetTable;
    closeModalAnimated("#moveModal");
    closeModalAnimated("#billModal");
    playBeep("pay");
    haptic(20);
    renderAll();
    showToast(isMerge
        ? t("toast_merged", { src: srcTable, dst: targetTable })
        : t("toast_moved", { src: srcTable, dst: targetTable }));
}

/* ================= 9. HÓA ĐƠN & THANH TOÁN & KÉT CA ================= */
function clearPendingFxConfirm() {
    pendingFxPayTable = null;
    if (fxConfirmTimer) {
        clearTimeout(fxConfirmTimer);
        fxConfirmTimer = null;
    }
    const banner = $("#fx-confirm-banner");
    if (banner) banner.classList.add("hidden");
}

function showPendingFxConfirm(tNum) {
    pendingFxPayTable = tNum;
    if (fxConfirmTimer) clearTimeout(fxConfirmTimer);
    const banner = $("#fx-confirm-banner");
    const textEl = $("#fx-confirm-text");
    const btnEl = $("#btn-fx-confirm");
    if (banner && textEl && btnEl) {
        textEl.textContent = t("fx_confirm_prompt", { t: tNum });
        btnEl.textContent = t("fx_confirm_btn");
        banner.classList.remove("hidden");
    }
    fxConfirmTimer = setTimeout(() => {
        clearPendingFxConfirm();
    }, 15000);
}

function openBillModal(autoFocusQR = false) {
    if (tableTotals[currentTable] === 0) {
        playBeep("warn");
        showToast(t("toast_empty_table", { t: currentTable }));
        return;
    }
    playBeep("tap");
    currentPayingTable = currentTable;
    setActivePaymentFlag(currentTable, true);
    renderBillModalContent();
    openModalAnimated("#billModal");
    if (autoFocusQR) {
        setTimeout(() => {
            const qr = $("#qr-container");
            if (qr) qr.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }, 120);
    }
}

function renderBillModalContent() {
    const total = tableTotals[currentTable];
    if (total === 0) {
        closeModalAnimated("#billModal");
        return;
    }
    $("#modal-title").textContent = t("bill_title", { t: currentTable });
    $("#bill-total-label").textContent = t("bill_total");
    $("#qr-guide-text").textContent = t("qr_guide");
    $("#lbl-bill-move").textContent = t("btn_move");
    $("#lbl-bill-cash").textContent = t("btn_cash");
    $("#btn-confirm-pay").textContent = t("btn_confirm_pay");

    const remoteBanner = $("#remote-paying-banner");
    if (remoteBanner) {
        if (isTableRemotePaying(currentTable)) {
            remoteBanner.textContent = t("remote_paying_banner", { t: currentTable });
            remoteBanner.classList.remove("hidden");
        } else {
            remoteBanner.classList.add("hidden");
        }
    }

    const fxBanner = $("#fx-confirm-banner");
    if (fxBanner) {
        if (pendingFxPayTable === currentTable) {
            $("#fx-confirm-text").textContent = t("fx_confirm_prompt", { t: currentTable });
            $("#btn-fx-confirm").textContent = t("fx_confirm_btn");
            fxBanner.classList.remove("hidden");
        } else {
            fxBanner.classList.add("hidden");
        }
    }

    const listEl = $("#bill-items");
    listEl.innerHTML = "";
    const orders = data.orders?.[currentTable] || {};
    const isLocked = !!data.locked?.[currentTable];

    for (const id in orders) {
        const qty = orders[id];
        if (!qty || qty <= 0) continue;
        const item = MENU_MAP.get(id);
        if (!item) continue;

        const row = document.createElement("div");
        row.className = "bill-row";
        const itemName = item.name[currentLang] || item.name.vi;
        const subTotal = item.price * qty;

        row.innerHTML = `
            <span class="bill-item-name">${itemName}</span>
            <div class="bill-item-qty-group">
                ${isLocked ? "" : `<button class="btn-bill-qty" data-id="${id}" data-delta="-1">−</button>`}
                <span style="font-weight:800;min-width:18px;text-align:center;">${qty}</span>
                ${isLocked ? "" : `<button class="btn-bill-qty" data-id="${id}" data-delta="1">+</button>`}
            </div>
            <span class="bill-item-price">${formatShortVND(subTotal)}</span>
        `;
        listEl.appendChild(row);
    }

    listEl.querySelectorAll(".btn-bill-qty").forEach((btn) => {
        btn.onclick = () => updateQty(btn.dataset.id, parseInt(btn.dataset.delta, 10));
    });

    const formattedTotal = formatMoney(total);
    $("#bill-total").textContent = formattedTotal;
    $("#qr-amount-text").textContent = formattedTotal;
}

function confirmPaymentDone() {
    const total = tableTotals[currentTable];
    if (total === 0) return;

    const paidTable = currentTable;
    clearPendingFxConfirm();
    currentPayingTable = null;
    recordShiftSale(paidTable, total, data.orders?.[paidTable] || {});
    playBeep("pay");
    haptic([25, 40, 25]);
    clearTable(true);
    closeModalAnimated("#billModal");
    showToast(t("toast_paid", { t: paidTable, amount: formatShortVND(total) }), 2800);
}

/* ================= 10. LỊCH SỬ DOANH THU TRONG CA (LOCALSTORAGE) ================= */
function getShiftHistory() {
    try {
        return JSON.parse(localStorage.getItem("pos_shift_history") || "[]");
    } catch (e) {
        return [];
    }
}

function recordShiftSale(tableNum, amount, ordersObj) {
    const history = getShiftHistory();
    const now = new Date();
    const timeStr = now.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
    let itemCount = 0;
    for (const k in ordersObj) itemCount += (ordersObj[k] || 0);
    history.unshift({
        id: Date.now(),
        table: tableNum,
        amount,
        itemCount,
        time: timeStr
    });
    if (history.length > 200) history.length = 200;
    try { localStorage.setItem("pos_shift_history", JSON.stringify(history)); } catch (e) {}
}

function openShiftModal() {
    playBeep("tap");
    const history = getShiftHistory();
    $("#shift-modal-title").textContent = t("shift_title");
    $("#shift-lbl-orders").textContent = t("shift_orders");
    $("#shift-lbl-rev").textContent = t("shift_rev");
    $("#lbl-reset-shift").textContent = t("shift_reset");

    const totalRev = history.reduce((sum, x) => sum + (x.amount || 0), 0);
    $("#shift-total-orders").textContent = history.length;
    $("#shift-total-rev").textContent = formatShortVND(totalRev);

    const listEl = $("#shift-list");
    if (history.length === 0) {
        listEl.innerHTML = `<div style="text-align:center;padding:24px 10px;color:var(--text-muted);font-size:0.85em;">${t("shift_empty")}</div>`;
    } else {
        listEl.innerHTML = history.map((h) => `
            <div class="shift-item">
                <div>
                    <strong>${t("table_name", { t: h.table })}</strong>
                    <div class="shift-item-meta">${h.time} • ${h.itemCount} ${t("items_unit")}</div>
                </div>
                <div class="shift-item-amt">+${formatShortVND(h.amount)}</div>
            </div>
        `).join("");
    }
    openModalAnimated("#shiftModal");
}

function resetShiftHistory() {
    if (!confirm(t("confirm_reset_shift"))) return;
    localStorage.removeItem("pos_shift_history");
    playBeep("minus");
    openShiftModal();
    showToast(t("toast_shift_reset"));
}

/* ================= 11. TÍNH TIỀN THỪA NHANH ================= */
function openCashModal() {
    playBeep("tap");
    cashGiven = 0;
    updateCashModalUI();
    openModalAnimated("#cashModal");
}

function updateCashModalUI() {
    const bill = tableTotals[currentTable];
    const change = cashGiven - bill;
    $("#cash-modal-title").textContent = t("cash_title");
    $("#cash-lbl-bill").textContent = t("cash_bill");
    $("#cash-lbl-given").textContent = t("cash_given");
    $("#cash-lbl-change").textContent = t("cash_change");
    $("#lbl-cash-exact").textContent = t("cash_exact");
    $("#lbl-cash-reset").textContent = t("cash_reset");

    $("#cash-bill-val").textContent = bill.toLocaleString("vi-VN") + "đ";
    $("#cash-given-val").textContent = cashGiven.toLocaleString("vi-VN") + "đ";
    const changeEl = $("#cash-change-val");
    if (cashGiven === 0) {
        changeEl.textContent = "0đ";
        changeEl.className = "cash-change-ok";
    } else if (change >= 0) {
        changeEl.textContent = "+" + change.toLocaleString("vi-VN") + "đ";
        changeEl.className = "cash-change-ok";
    } else {
        changeEl.textContent = t("cash_short", { amount: Math.abs(change).toLocaleString("vi-VN") + "đ" });
        changeEl.className = "cash-change-short";
    }
}

/* ================= 12. ĐIỀU KHIỂN MODAL MƯỢT ================= */
function openModalAnimated(selector) {
    const modal = $(selector);
    if (!modal) return;
    modal.style.display = "flex";
    requestAnimationFrame(() => modal.classList.add("open"));
}

function closeModalAnimated(selector) {
    const modal = $(selector);
    if (!modal) return;
    if (selector === "#billModal") {
        if (currentPayingTable) {
            setActivePaymentFlag(currentPayingTable, false);
            currentPayingTable = null;
        }
        clearPendingFxConfirm();
    }
    if (selector === "#netInspectorModal") {
        isInspectorOpen = false;
    }
    modal.classList.remove("open");
    setTimeout(() => {
        if (!modal.classList.contains("open")) modal.style.display = "none";
    }, 240);
}

/* ================= 13. RENDER GIAO DIỆN CHÍNH ================= */
function renderAll() {
    renderCrowdStatus();
    renderTables();
    renderMenuHeaderAndPills();
    renderMenuItems();
    renderBottomBar();
    updateTableTimers();
}

let lastCrowdState = "";
function renderCrowdStatus() {
    let activeTablesCount = 0;
    for (let i = 1; i <= 9; i++) {
        if (tableTotals[i] > 0 || data.locked?.[i]) activeTablesCount++;
    }
    const nextTier = activeTablesCount <= 3 ? "empty" : (activeTablesCount <= 6 ? "normal" : "crowded");
    const stateKey = `${nextTier}:${currentLang}`;
    if (stateKey === lastCrowdState) return;
    lastCrowdState = stateKey;

    const crowdEl = $("#crowd-status");
    const iconEl = $("#crowd-icon");
    const textEl = $("#crowd-text");
    if (!crowdEl) return;

    if (nextTier === "empty") {
        crowdEl.className = "status-badge status-empty";
        iconEl.textContent = "🟢";
        textEl.textContent = t("crowd_empty");
    } else if (nextTier === "normal") {
        crowdEl.className = "status-badge status-normal";
        iconEl.textContent = "🟡";
        textEl.textContent = t("crowd_normal");
    } else {
        crowdEl.className = "status-badge status-crowded";
        iconEl.textContent = "🚨";
        textEl.textContent = t("crowd_crowded");
    }
}

function renderTables() {
    const grid = $("#table-grid");
    if (!grid) return;

    if (grid.children.length !== 9) {
        grid.innerHTML = "";
        for (let i = 1; i <= 9; i++) {
            const card = document.createElement("div");
            card.className = "table-card";
            card.dataset.table = i;
            card.onclick = () => selectTable(i);
            card.innerHTML = `
                <span class="table-name"></span>
                <span class="table-price"></span>
                <span class="table-badge" style="display:none;"></span>
                <span class="remote-paying-badge" style="display:none;"></span>
                <span class="table-timer" id="timer-${i}" style="display:none;"></span>
            `;
            grid.appendChild(card);
        }
    }

    for (let i = 1; i <= 9; i++) {
        const card = grid.children[i - 1];
        const total = tableTotals[i];
        const count = tableItemCounts[i];
        const isLocked = !!data.locked?.[i];
        const isActive = (i === currentTable);
        const isRemotePaying = isTableRemotePaying(i);

        let cls = "table-card";
        if (isActive) cls += " active";
        if (total > 0) cls += " has-items";
        if (isLocked) cls += " is-locked";
        if (isRemotePaying) cls += " is-remote-paying";
        if (card.className !== cls) card.className = cls;

        card.children[0].textContent = t("table_name", { t: i });
        card.children[1].textContent = formatShortVND(total);

        const badge = card.children[2];
        if (isLocked) {
            badge.style.display = "inline-block";
            badge.className = "table-badge badge-locked";
            badge.textContent = t("badge_locked");
        } else if (count > 0) {
            badge.style.display = "inline-block";
            badge.className = "table-badge";
            badge.textContent = t("badge_items", { count });
        } else {
            badge.style.display = "none";
        }

        const remoteBadge = card.children[3];
        if (isRemotePaying && !isLocked) {
            remoteBadge.style.display = "inline-block";
            remoteBadge.textContent = t("badge_remote_paying");
        } else {
            remoteBadge.style.display = "none";
        }
    }
}

function updateTableTimers() {
    const now = Date.now();
    for (let i = 1; i <= 9; i++) {
        const el = $(`#timer-${i}`);
        if (!el) continue;
        const ts = data.timestamps?.[i];
        if (ts && tableTotals[i] > 0) {
            const mins = Math.max(1, Math.floor((now - ts) / 60000));
            el.textContent = mins >= 60 ? `${Math.floor(mins / 60)}h${mins % 60}p` : `${mins}p`;
            el.style.display = "block";
        } else {
            el.style.display = "none";
        }
    }
}

function renderMenuHeaderAndPills() {
    $("#menu-title").textContent = t("select_menu", { t: currentTable });
    const searchInput = $("#menu-search");
    if (searchInput && searchInput.placeholder !== t("search_placeholder")) {
        searchInput.placeholder = t("search_placeholder");
    }

    const pillsWrap = $("#cat-pills");
    if (!pillsWrap) return;

    const allCats = [{ key: "ALL", label: t("cat_all") }, ...CATEGORY_LIST.map((c) => ({
        key: c.key,
        label: c.labels[currentLang] || c.labels.vi
    }))];

    pillsWrap.innerHTML = allCats.map((c) => `
        <button type="button" class="cat-pill ${activeCategory === c.key ? "active" : ""}" data-cat="${c.key}">${c.label}</button>
    `).join("");

    pillsWrap.querySelectorAll(".cat-pill").forEach((btn) => {
        btn.onclick = () => {
            playBeep("tap");
            activeCategory = btn.dataset.cat;
            renderMenuHeaderAndPills();
            renderMenuItems();
        };
    });
}

function renderMenuItems() {
    const list = $("#menu-list");
    if (!list) return;

    const isLocked = !!data.locked?.[currentTable];
    const orders = data.orders?.[currentTable] || {};
    const qNorm = removeAccents(searchQuery.trim().toLowerCase());

    let lastCat = "";
    const htmlParts = [];

    for (let idx = 0; idx < menuItems.length; idx++) {
        const item = menuItems[idx];
        const catKey = ITEM_CAT_KEY_MAP.get(item.id);

        if (activeCategory !== "ALL" && catKey !== activeCategory) continue;
        if (qNorm && !ITEM_SEARCH_INDEX.get(item.id).includes(qNorm)) continue;

        const catTitle = item.cat[currentLang] || item.cat.vi;
        if (catTitle !== lastCat) {
            htmlParts.push(`<div class="menu-category-title">${catTitle}</div>`);
            lastCat = catTitle;
        }

        const qty = orders[item.id] || 0;
        const itemName = item.name[currentLang] || item.name.vi;
        const priceStr = formatMoney(item.price);

        htmlParts.push(`
            <div class="menu-item ${isLocked ? "locked-view" : ""} ${qty > 0 ? "has-qty" : ""}">
                <div class="item-info">
                    <strong>${itemName}</strong>
                    <small>${priceStr}</small>
                </div>
                <div class="qty-control">
                    <button type="button" class="btn-qty btn-minus ${qty > 0 ? "active-minus" : ""}" data-id="${item.id}" data-delta="-1">−</button>
                    <span class="qty-num ${qty > 0 ? "has-val" : ""}">${qty}</span>
                    <button type="button" class="btn-qty btn-plus" data-id="${item.id}" data-delta="1">+</button>
                </div>
            </div>
        `);
    }

    if (htmlParts.length === 0) {
        list.innerHTML = `<div style="text-align:center;padding:24px 10px;color:var(--text-muted);font-size:0.86em;">${t("search_empty")}</div>`;
    } else {
        list.innerHTML = htmlParts.join("");
    }
}

function renderBottomBar() {
    const total = tableTotals[currentTable];
    const isLocked = !!data.locked?.[currentTable];

    $("#total-label").textContent = t("total_table", { t: currentTable });
    $("#current-total").textContent = formatMoney(total);
    $("#lbl-cash-btn").textContent = t("btn_cash_short");
    $("#lbl-shift-btn").textContent = t("btn_shift_short");

    const btnBox = $("#action-buttons");
    if (!btnBox) return;

    if (isLocked) {
        btnBox.innerHTML = `
            <button type="button" class="btn-action btn-unlock" id="act-unlock">${t("btn_unlock")}</button>
            <button type="button" class="btn-action btn-pay-now" id="act-bill">${t("btn_pay_qr")}</button>
        `;
        $("#act-unlock").onclick = () => toggleLock(false);
        $("#act-bill").onclick = () => openBillModal(true);
    } else {
        btnBox.innerHTML = `
            <button type="button" class="btn-action btn-view" id="act-view">${t("btn_bill")}</button>
            <button type="button" class="btn-action btn-lock" id="act-lock">${t("btn_lock")}</button>
            <button type="button" class="btn-action btn-clear" id="act-clear">${t("btn_clear")}</button>
        `;
        $("#act-view").onclick = () => openBillModal(false);
        $("#act-lock").onclick = () => toggleLock(true);
        $("#act-clear").onclick = () => clearTable(false);
    }
}

/* ================= 14. ĐỒNG HỒ LẬT & THỜI TIẾT & MẠNG ================= */
const prevDigits = { h1: "", h2: "", m1: "", m2: "", s1: "", s2: "" };

function updateFlipCard(id, newVal) {
    if (prevDigits[id] === newVal) return;
    const card = document.getElementById(id);
    if (!card) return;
    const oldVal = prevDigits[id] || newVal;
    prevDigits[id] = newVal;

    const topEl = card.querySelector(".flip-top");
    const bottomEl = card.querySelector(".flip-bottom");

    const oldLeaf = card.querySelector(".flip-leaf");
    if (oldLeaf) oldLeaf.remove();

    const leaf = document.createElement("div");
    leaf.className = "flip-leaf";
    leaf.innerHTML = `<div class="flip-leaf-front">${oldVal}</div><div class="flip-leaf-back">${newVal}</div>`;

    topEl.textContent = newVal;
    bottomEl.textContent = oldVal;
    card.appendChild(leaf);

    card.classList.remove("flipping");
    void card.offsetWidth;
    card.classList.add("flipping");

    setTimeout(() => {
        bottomEl.textContent = newVal;
        leaf.remove();
        card.classList.remove("flipping");
    }, 450);
}

function tickClock() {
    if (document.hidden) return;
    const now = new Date();
    let hrs = now.getHours();
    const ampm = hrs >= 12 ? "PM" : "AM";
    hrs = hrs % 12 || 12;
    const hStr = String(hrs).padStart(2, "0");
    const mStr = String(now.getMinutes()).padStart(2, "0");
    const sStr = String(now.getSeconds()).padStart(2, "0");

    updateFlipCard("h1", hStr[0]);
    updateFlipCard("h2", hStr[1]);
    updateFlipCard("m1", mStr[0]);
    updateFlipCard("m2", mStr[1]);
    updateFlipCard("s1", sStr[0]);
    updateFlipCard("s2", sStr[1]);

    const ampmEl = $("#ampm");
    if (ampmEl && ampmEl.textContent !== ampm) ampmEl.textContent = ampm;
}

async function fetchWeather() {
    try {
        // Mặc định khu vực TP.HCM (10.78, 106.70), tự động lấy GPS nếu có
        let lat = 10.78, lon = 106.70;
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code,wind_speed_10m`;
        const res = await fetch(url);
        const json = await res.json();
        if (json && json.current) {
            const temp = Math.round(json.current.temperature_2m);
            const wind = Math.round(json.current.wind_speed_10m);
            const code = json.current.weather_code;

            $("#w-temp").textContent = `${temp}°C`;
            $("#w-wind-speed").textContent = `${wind} km/h`;

            let icon = "⛅";
            if (code === 0) icon = "☀️";
            else if (code <= 3) icon = "⛅";
            else if (code >= 51 && code <= 67) icon = "🌧️";
            else if (code >= 80) icon = "⛈️";
            $("#w-icon").textContent = icon;

            const hub = $("#weather-hub");
            hub.classList.remove("wind-warning", "wind-danger");
            if (wind >= 35) {
                hub.classList.add("wind-danger");
                $("#w-wind-icon").textContent = "🌪️";
            } else if (wind >= 20) {
                hub.classList.add("wind-warning");
                $("#w-wind-icon").textContent = "💨";
            } else {
                $("#w-wind-icon").textContent = "🍃";
            }
        }
    } catch (e) {}
}

let isMeasuringNet = false;
async function measureNetwork(force = false) {
    if (document.hidden && !force) return;
    if (isMeasuringNet) return;
    const pingEl = $("#net-ping");
    const speedEl = $("#net-speed");
    if (!pingEl || !speedEl) return;

    if (!navigator.onLine) {
        cachedPingMs = null;
        cachedSpeedText = "0 Mbps";
        cachedSpeedTone = "danger";
        pingEl.textContent = "OFF";
        pingEl.style.color = "#d32f2f";
        speedEl.textContent = "0 Mbps";
        speedEl.style.color = "#d32f2f";
        updateSyncStatusUI();
        return;
    }

    isMeasuringNet = true;
    try {
        // 1. Đo độ trễ (Ping) trực tiếp tới Firebase RTDB
        const t0 = performance.now();
        await fetch(`https://quan-com-be-tram-default-rtdb.asia-southeast1.firebasedatabase.app/.json?shallow=true&_t=${Date.now()}`, {
            cache: "no-store"
        });
        const ms = Math.max(1, Math.round(performance.now() - t0));
        cachedPingMs = ms;
        pingEl.textContent = `${ms}ms`;
        pingEl.style.color = ms < 140 ? "#2e7d32" : (ms < 320 ? "#ef6c00" : "#d32f2f");

        // 2. Tính tốc độ tải thực tế (Mbps) qua gói dữ liệu nhỏ hoặc Network Information API
        const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
        if (conn && typeof conn.downlink === "number" && conn.downlink > 0) {
            const mbps = conn.downlink >= 10 ? Math.round(conn.downlink) : conn.downlink.toFixed(1);
            cachedSpeedText = `${mbps} Mbps`;
            cachedSpeedTone = conn.downlink >= 5 ? "good" : (conn.downlink >= 1.5 ? "warn" : "danger");
            speedEl.textContent = cachedSpeedText;
            speedEl.style.color = cachedSpeedTone === "good" ? "#2e7d32" : (cachedSpeedTone === "warn" ? "#ef6c00" : "#d32f2f");
        } else {
            const t1 = performance.now();
            const probeRes = await fetch(`menu.js?v=fb-inspector-v6&_p=${Date.now()}`, { cache: "no-store" });
            const blob = await probeRes.blob();
            const dtSec = Math.max(0.004, (performance.now() - t1) / 1000);
            const mbpsVal = (blob.size * 8) / (dtSec * 1_000_000);
            const mbpsStr = mbpsVal >= 10 ? Math.round(mbpsVal) : mbpsVal.toFixed(1);
            cachedSpeedText = `${mbpsStr} Mbps`;
            cachedSpeedTone = mbpsVal >= 5 ? "good" : (mbpsVal >= 1.5 ? "warn" : "danger");
            speedEl.textContent = cachedSpeedText;
            speedEl.style.color = cachedSpeedTone === "good" ? "#2e7d32" : (cachedSpeedTone === "warn" ? "#ef6c00" : "#d32f2f");
        }
    } catch (e) {
        cachedPingMs = null;
        cachedSpeedText = "--";
        pingEl.textContent = "ERR";
        pingEl.style.color = "#d32f2f";
        speedEl.textContent = "--";
        speedEl.style.color = "#d32f2f";
    } finally {
        isMeasuringNet = false;
        updateSyncStatusUI();
    }
}

/* ================= 15. HIỆU ỨNG MỞ TỜ GIẤY LÚC KHỞI ĐỘNG (SINGLE-SHEET ORIGAMI V7) ================= */
function runPaperFlipIntro() {
    const root = document.documentElement;
    const overlay = $("#paper-flip-overlay");
    if (!overlay || (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)) {
        root.classList.remove("paper-flip-pending");
        return;
    }

    const targets = [
        $("#crowd-status"),
        $(".header-title"),
        $(".clock-wrapper"),
        $("#table-grid"),
        $(".menu-container"),
        $(".bottom-bar")
    ].filter(Boolean);

    targets.forEach((el) => el.classList.add("single-fold-active"));
    root.classList.remove("paper-flip-pending");

    function animateSingleSheet(el, durationMs, directionSign, isPopOnly = false) {
        if (!el || typeof el.animate !== "function") return;
        if (isPopOnly) {
            const anim = el.animate([
                { opacity: 0, transform: "translate3d(0, -10px, 0) scale(0.92)" },
                { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" }
            ], {
                duration: durationMs,
                easing: "cubic-bezier(0.22, 1, 0.36, 1)",
                fill: "both"
            });
            anim.onfinish = () => {
                anim.cancel();
                el.classList.remove("single-fold-active");
            };
            return;
        }
        const angle = directionSign * 52;
        const anim = el.animate([
            {
                opacity: 0,
                transformOrigin: "50% 0%",
                transform: `perspective(1100px) rotateX(${angle}deg) translate3d(0, 14px, 0) scale(0.96)`
            },
            {
                opacity: 1,
                transformOrigin: "50% 0%",
                transform: "perspective(1100px) rotateX(0deg) translate3d(0, 0, 0) scale(1)"
            }
        ], {
            duration: durationMs,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            fill: "both"
        });
        anim.onfinish = () => {
            anim.cancel();
            el.classList.remove("single-fold-active");
        };
    }

    requestAnimationFrame(() => {
        animateSingleSheet($("#crowd-status"), 400, 1, true);
        animateSingleSheet($(".header-title"), 480, -1, false);
        animateSingleSheet($(".clock-wrapper"), 540, 1, false);
        animateSingleSheet($("#table-grid"), 620, -1, false);
        animateSingleSheet($(".menu-container"), 700, -1, false);
        animateSingleSheet($(".bottom-bar"), 520, 1, false);
    });
}

/* ================= 16. GẮN SỰ KIỆN & KHỞI TẠO ================= */
function setLanguage(lang) {
    if (!dict[lang]) return;
    const prevLang = currentLang;
    currentLang = lang;
    localStorage.setItem("pos_lang", lang);

    $$(".lang-btn").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.lang === lang);
    });
    playBeep("tap");
    renderAll();

    const isBillOpen = $("#billModal").style.display === "flex";
    if (isBillOpen) {
        renderBillModalContent();
        if (prevLang !== lang && tableTotals[currentTable] > 0) {
            showPendingFxConfirm(currentTable);
        }
    }
    if ($("#shiftModal").style.display === "flex") openShiftModal();
}

function initEvents() {
    // Dark Mode
    const darkBtn = $("#dark-toggle");
    if (localStorage.getItem("pos_dark") === "on") {
        document.body.classList.add("dark-mode");
        darkBtn.textContent = "☀️";
    }
    darkBtn.onclick = () => {
        const isDark = document.body.classList.toggle("dark-mode");
        darkBtn.textContent = isDark ? "☀️" : "🌙";
        localStorage.setItem("pos_dark", isDark ? "on" : "off");
        playBeep("tap");
    };

    // Sound Toggle
    const soundBtn = $("#sound-toggle");
    const syncSoundIcon = () => {
        soundBtn.textContent = soundEnabled ? "🔊" : "🔇";
        soundBtn.classList.toggle("is-muted", !soundEnabled);
    };
    syncSoundIcon();
    soundBtn.onclick = () => {
        soundEnabled = !soundEnabled;
        localStorage.setItem("pos_sound", soundEnabled ? "on" : "off");
        syncSoundIcon();
        if (soundEnabled) playBeep("tap");
        showToast(soundEnabled ? t("toast_sound_on") : t("toast_sound_off"));
    };

    // Ngôn ngữ
    $$(".lang-btn").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.lang === currentLang);
        btn.onclick = () => setLanguage(btn.dataset.lang);
    });

    // Tìm kiếm món
    const searchInput = $("#menu-search");
    const clearBtn = $("#search-clear");
    searchInput.addEventListener("input", () => {
        searchQuery = searchInput.value;
        clearBtn.classList.toggle("visible", searchQuery.length > 0);
        renderMenuItems();
    });
    clearBtn.onclick = () => {
        searchQuery = "";
        searchInput.value = "";
        clearBtn.classList.remove("visible");
        renderMenuItems();
        searchInput.focus();
    };

    // Event delegation cho nút +/- trong danh sách món
    $("#menu-list").addEventListener("click", (e) => {
        const btn = e.target.closest(".btn-qty");
        if (!btn) return;
        updateQty(btn.dataset.id, parseInt(btn.dataset.delta, 10));
    });

    // Thanh công cụ dưới cùng & Modals
    $("#btn-open-cash").onclick = openCashModal;
    $("#btn-open-shift").onclick = openShiftModal;
    $("#btn-close-bill").onclick = () => closeModalAnimated("#billModal");
    $("#btn-bill-move").onclick = openMoveModal;
    $("#btn-bill-cash").onclick = openCashModal;
    $("#btn-confirm-pay").onclick = confirmPaymentDone;
    $("#btn-fx-confirm").onclick = () => {
        if (pendingFxPayTable && pendingFxPayTable === currentTable) {
            confirmPaymentDone();
        } else {
            clearPendingFxConfirm();
        }
    };
    $("#btn-fx-dismiss").onclick = clearPendingFxConfirm;

    $("#btn-close-move").onclick = () => closeModalAnimated("#moveModal");
    $("#btn-close-cash").onclick = () => closeModalAnimated("#cashModal");
    $("#btn-close-shift").onclick = () => closeModalAnimated("#shiftModal");
    $("#btn-reset-shift").onclick = resetShiftHistory;

    $("#btn-net-inspector").onclick = openNetworkInspector;
    $("#btn-close-net-insp").onclick = () => closeModalAnimated("#netInspectorModal");
    $("#btn-net-retest").onclick = () => {
        playBeep("tap");
        lastInspectorSnapshot = "";
        measureNetwork(true);
    };

    // Nút mệnh giá tiền thừa
    $$(".denom-btn").forEach((btn) => {
        btn.onclick = () => {
            playBeep("tap");
            cashGiven += parseInt(btn.dataset.add, 10);
            updateCashModalUI();
        };
    });
    $("#btn-cash-exact").onclick = () => {
        playBeep("tap");
        cashGiven = tableTotals[currentTable];
        updateCashModalUI();
    };
    $("#btn-cash-reset").onclick = () => {
        playBeep("minus");
        cashGiven = 0;
        updateCashModalUI();
    };

    // Đóng modal khi bấm ra vùng tối bên ngoài
    ["#billModal", "#moveModal", "#cashModal", "#shiftModal", "#netInspectorModal"].forEach((sel) => {
        const m = $(sel);
        if (m) {
            m.addEventListener("click", (e) => {
                if (e.target === m) closeModalAnimated(sel);
            });
        }
    });

    // Tạm dừng animation khi tab ẩn để tiết kiệm pin
    document.addEventListener("visibilitychange", () => {
        document.body.classList.toggle("tab-hidden", document.hidden);
        if (!document.hidden) {
            tickClock();
            updateTableTimers();
            measureNetwork();
        }
    });
}

/* ================= KHỞI CHẠY ================= */
initEvents();
renderAll();
tickClock();
setInterval(tickClock, 1000);
setInterval(updateTableTimers, 30000);
fetchWeather();
setInterval(fetchWeather, 10 * 60 * 1000);
measureNetwork();
setInterval(measureNetwork, 15000);
setInterval(() => {
    if (isInspectorOpen) renderNetworkInspector();
}, 2000);
fetchLiveExchangeRates();
runPaperFlipIntro();
