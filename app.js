import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import { getDatabase, ref, set, update, onValue, onDisconnect, runTransaction, serverTimestamp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-database.js";
import { menu } from "./menu.js";

const firebaseConfig = {
    databaseURL: "https://combetram-default-rtdb.asia-southeast1.firebasedatabase.app/"
};

const app = initializeApp(firebaseConfig);
const db = getDatabase(app);

// --- NHẬN DIỆN THIẾT BỊ & THÔNG SỐ FIREBASE INSPECTOR ---
const mySessionId = 'dev_' + Math.random().toString(36).substring(2, 9);
let isConnected = false;
let fbWasConnectedOnce = false;

const FB_ERROR_MAX = 20;
const fbMetrics = {
    startedAt: Date.now(),
    disconnectCount: 0,
    serverTimeOffsetMs: null,
    salesDownBytes: 0,
    salesDownEvents: 0,
    salesUpBytes: 0,
    salesUpOps: 0,
    rtDownBytes: 0,
    rtDownEvents: 0,
    rtUpBytes: 0,
    rtUpOps: 0,
    directWriteSamples: [],
    txWriteSamples: [],
    lastWriteErrorAt: 0,
    errors: [],
    sessionsTotalNodes: 0,
    sessionsActiveCount: 0
};
let inspectorTimer = null;

function pushFbError(context, err) {
    const rawMsg = (err && (err.message || err.code)) ? String(err.message || err.code) : String(err || 'Lỗi không xác định');
    const cleanMsg = rawMsg.replace(/^Error:\s*/i, '').slice(0, 140);
    const now = new Date();
    const pad2 = (n) => String(n).padStart(2, '0');
    const timeStr = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
    fbMetrics.lastWriteErrorAt = Date.now();
    fbMetrics.errors.unshift({ time: timeStr, context, message: cleanMsg });
    if (fbMetrics.errors.length > FB_ERROR_MAX) {
        fbMetrics.errors.length = FB_ERROR_MAX;
    }
    updateFbHealthDot();
    if (isFbInspectorOpen()) renderFbInspector();
}

function recordRttSample(arr, ms) {
    if (!Number.isFinite(ms) || ms < 0) return;
    arr.push(Math.round(ms));
    if (arr.length > 25) arr.shift();
}

function summarizeRtt(arr) {
    if (!arr.length) return '--';
    const last = arr[arr.length - 1];
    const sorted = [...arr].sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length * 0.5)];
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
    return `${last}ms (p50 ${p50} · p95 ${p95})`;
}

// --- HỆ THỐNG CẢM BIẾN RAM & CPU TRÌNH DUYỆT ---
const perfMetrics = {
    longTaskCount: 0,
    longTaskTotalMs: 0,
    lastLongTaskMs: 0,
    eventLoopLagMs: 0,
    fpsEstimate: 60
};

if (typeof PerformanceObserver !== 'undefined') {
    try {
        const ltObserver = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
                perfMetrics.longTaskCount += 1;
                perfMetrics.longTaskTotalMs += entry.duration;
                perfMetrics.lastLongTaskMs = Math.round(entry.duration);
            }
        });
        ltObserver.observe({ type: 'longtask', buffered: true });
    } catch (_) {}
}

let lastTickPerf = performance.now();
setInterval(() => {
    if (document.hidden) {
        lastTickPerf = performance.now();
        return;
    }
    const now = performance.now();
    const lag = Math.max(0, Math.round(now - lastTickPerf - 1000));
    perfMetrics.eventLoopLagMs = lag;
    lastTickPerf = now;
}, 1000);

function getRamStats() {
    const mem = performance.memory;
    const deviceMem = navigator.deviceMemory ? `${navigator.deviceMemory}GB RAM máy` : '';
    if (mem && mem.usedJSHeapSize) {
        const usedMB = (mem.usedJSHeapSize / (1024 * 1024)).toFixed(1);
        const limitMB = Math.round(mem.jsHeapSizeLimit / (1024 * 1024));
        const pct = Math.round((mem.usedJSHeapSize / mem.jsHeapSizeLimit) * 100);
        return {
            text: `${usedMB} / ${limitMB} MB (${pct}%)${deviceMem ? ' · ' + deviceMem : ''}`,
            pct,
            supported: true
        };
    }
    return {
        text: deviceMem ? `Không hỗ trợ đo Heap · ${deviceMem}` : 'Trình duyệt ẩn thông số Heap',
        pct: 0,
        supported: false
    };
}

function getCpuStats() {
    const cores = navigator.hardwareConcurrency ? `${navigator.hardwareConcurrency} nhân` : '? nhân';
    const lag = perfMetrics.eventLoopLagMs;
    const status = lag <= 30 ? 'Rảnh' : (lag <= 120 ? 'Trung bình' : 'Nghẽn');
    return {
        text: `${cores} · Trễ luồng ${lag}ms (${status})`,
        lag
    };
}

// --- HỆ THỐNG ĐO LƯU LƯỢNG MẠNG ---
let totalBytesDown = 0;
let totalBytesUp = 0;
let netRenderScheduled = false;

const $ = (id) => document.getElementById(id);
const escapeHtml = (str) => String(str).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
}[ch]));

function formatBytes(bytes) {
    if (bytes < 1024) return bytes + 'B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + 'KB';
    return (bytes / (1024 * 1024)).toFixed(2) + 'MB';
}

function estimatePayloadBytes(val) {
    if (val === null || val === undefined) return 4;
    try {
        return new TextEncoder().encode(JSON.stringify(val)).length;
    } catch (_) {
        return 0;
    }
}

function scheduleNetBadgeRender() {
    if (netRenderScheduled) return;
    netRenderScheduled = true;
    requestAnimationFrame(() => {
        netRenderScheduled = false;
        const downEl = $('net-down-val');
        const upEl = $('net-up-val');
        if (downEl) downEl.textContent = '↓' + formatBytes(totalBytesDown);
        if (upEl) upEl.textContent = '↑' + formatBytes(totalBytesUp);
    });
}

function trackDown(val, channel = 'sales') {
    const bytes = estimatePayloadBytes(val);
    totalBytesDown += bytes;
    if (channel === 'realtime') {
        fbMetrics.rtDownBytes += bytes;
        fbMetrics.rtDownEvents += 1;
    } else {
        fbMetrics.salesDownBytes += bytes;
        fbMetrics.salesDownEvents += 1;
    }
    scheduleNetBadgeRender();
}

function trackUp(val, channel = 'sales') {
    const bytes = estimatePayloadBytes(val);
    totalBytesUp += bytes;
    if (channel === 'realtime') {
        fbMetrics.rtUpBytes += bytes;
        fbMetrics.rtUpOps += 1;
    } else {
        fbMetrics.salesUpBytes += bytes;
        fbMetrics.salesUpOps += 1;
    }
    scheduleNetBadgeRender();
}

function trackedSet(pathRef, val, options = {}) {
    const { channel = 'sales', context = 'set' } = options;
    trackUp(val, channel);
    const t0 = performance.now();
    return set(pathRef, val).then((res) => {
        if (channel === 'sales') recordRttSample(fbMetrics.directWriteSamples, performance.now() - t0);
        updateFbHealthDot();
        return res;
    }).catch((err) => {
        pushFbError(context, err);
        throw err;
    });
}

function trackedUpdate(pathRef, obj, options = {}) {
    const { channel = 'sales', context = 'update' } = options;
    trackUp(obj, channel);
    const t0 = performance.now();
    return update(pathRef, obj).then((res) => {
        if (channel === 'sales') recordRttSample(fbMetrics.directWriteSamples, performance.now() - t0);
        updateFbHealthDot();
        return res;
    }).catch((err) => {
        pushFbError(context, err);
        throw err;
    });
}

function trackedTransaction(pathRef, updateFn, options = {}) {
    const { channel = 'sales', context = 'transaction' } = options;
    const t0 = performance.now();
    return runTransaction(pathRef, updateFn).then((res) => {
        if (res && res.committed && res.snapshot) {
            trackUp(res.snapshot.val(), channel);
        }
        if (channel === 'sales') recordRttSample(fbMetrics.txWriteSamples, performance.now() - t0);
        updateFbHealthDot();
        return res;
    }).catch((err) => {
        pushFbError(context, err);
        throw err;
    });
}

// --- HỆ THỐNG ĐỒNG BỘ PRESENCE & CON TRỎ TỪ XA (CURSOR SHARING) ---
const CURSOR_COLORS = ['#007bff', '#e83e8c', '#fd7e14', '#20c997', '#6f42c1', '#d63384', '#0dcaf0', '#198754'];
const DEVICE_NAMES = ['Máy 1', 'Máy 2', 'Máy 3', 'Máy 4', 'Máy 5', 'Máy 6', 'Máy 7', 'Máy 8'];

function hashSession(id) {
    let h = 0;
    for (let i = 0; i < id.length; i++) {
        h = ((h << 5) - h) + id.charCodeAt(i);
        h |= 0;
    }
    return Math.abs(h);
}

const myHash = hashSession(mySessionId);
const myCursorColor = CURSOR_COLORS[myHash % CURSOR_COLORS.length];
const myDeviceLabel = DEVICE_NAMES[myHash % DEVICE_NAMES.length];

const mySessionRef = ref(db, `sessions/${mySessionId}`);
const sessionsRef = ref(db, 'sessions');

let latestSessionsMap = {};
let lastSentCursor = { table: 0, x: 50, y: 50, at: 0 };
let cursorThrottleTimer = null;
let cursorCleanupTimer = null;
let cursorRenderRaf = null;
let cachedTableRects = null;
let tableRectsDirty = true;

function markTableRectsDirty() {
    tableRectsDirty = true;
}

function getTableRects() {
    if (!tableRectsDirty && cachedTableRects) return cachedTableRects;
    const map = {};
    for (let i = 1; i <= 9; i++) {
        const el = $(`tab-${i}`);
        if (el) map[i] = el.getBoundingClientRect();
    }
    cachedTableRects = map;
    tableRectsDirty = false;
    return map;
}

function getSessionPayload(extra = {}) {
    const activeTable = Number(extra.table !== undefined ? extra.table : (currentTab || 0));
    const normX = Number.isFinite(extra.x) ? extra.x : lastSentCursor.x;
    const normY = Number.isFinite(extra.y) ? extra.y : lastSentCursor.y;
    return {
        table: activeTable,
        x: Math.max(0, Math.min(100, Math.round(normX))),
        y: Math.max(0, Math.min(100, Math.round(normY))),
        name: myDeviceLabel,
        color: myCursorColor,
        ping: extra.ping ? Date.now() : 0,
        updatedAt: serverTimestamp()
    };
}

function sendPresenceState(extra = {}, immediate = false) {
    if (!isConnected) return;
    const now = Date.now();
    const payload = getSessionPayload(extra);

    const doSend = () => {
        cursorThrottleTimer = null;
        lastSentCursor = { table: payload.table, x: payload.x, y: payload.y, at: Date.now() };
        trackedSet(mySessionRef, payload, { channel: 'realtime', context: 'presence' }).catch(() => {});
    };

    if (immediate || (now - lastSentCursor.at >= 140)) {
        if (cursorThrottleTimer) {
            clearTimeout(cursorThrottleTimer);
            cursorThrottleTimer = null;
        }
        doSend();
    } else if (!cursorThrottleTimer) {
        cursorThrottleTimer = setTimeout(doSend, 140 - (now - lastSentCursor.at));
    }
}

function handleLocalTablePointer(tableId, clientX, clientY, isTap = false) {
    const card = $(`tab-${tableId}`);
    if (!card) return;
    const rect = card.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const relX = ((clientX - rect.left) / rect.width) * 100;
    const relY = ((clientY - rect.top) / rect.height) * 100;
    sendPresenceState({ table: tableId, x: relX, y: relY, ping: isTap }, isTap);
}

function ensureCursorLayer() {
    let layer = $('remote-cursors-layer');
    if (!layer) {
        layer = document.createElement('div');
        layer.id = 'remote-cursors-layer';
        document.body.appendChild(layer);
    }
    return layer;
}

function scheduleRenderRemoteCursors(dirtyRects = false) {
    if (dirtyRects) markTableRectsDirty();
    if (cursorRenderRaf) return;
    cursorRenderRaf = requestAnimationFrame(() => {
        cursorRenderRaf = null;
        renderRemoteCursors();
    });
}

function renderRemoteCursors() {
    const layer = ensureCursorLayer();
    if (isMenuViewOpen) {
        layer.innerHTML = '';
        return;
    }
    const now = Date.now();
    const activeIds = new Set();
    const rects = getTableRects();

    Object.entries(latestSessionsMap).forEach(([sid, info]) => {
        if (sid === mySessionId || !info || typeof info !== 'object') return;
        const tId = Number(info.table || 0);
        const updatedAt = Number(info.updatedAt || 0);
        if (tId < 1 || tId > 9) return;
        if (updatedAt > 0 && (now - updatedAt > 25000)) return;

        const rect = rects[tId];
        if (!rect || rect.width === 0 || rect.height === 0) return;

        activeIds.add(sid);
        let cursorEl = layer.querySelector(`[data-sid="${sid}"]`);
        const color = info.color || CURSOR_COLORS[hashSession(sid) % CURSOR_COLORS.length];
        const label = info.name || DEVICE_NAMES[hashSession(sid) % DEVICE_NAMES.length];

        if (!cursorEl) {
            cursorEl = document.createElement('div');
            cursorEl.className = 'remote-cursor';
            cursorEl.dataset.sid = sid;
            cursorEl.innerHTML = `
                <span class="remote-cursor-ripple"></span>
                <svg class="remote-cursor-arrow" viewBox="0 0 24 24" fill="none">
                    <path d="M4 3L20 11.5L12.2 13.8L9.2 21L4 3Z" fill="${escapeHtml(color)}" stroke="#ffffff" stroke-width="2" stroke-linejoin="round"/>
                </svg>
                <span class="remote-cursor-tag">${escapeHtml(label)}</span>
            `;
            layer.appendChild(cursorEl);
            requestAnimationFrame(() => cursorEl.classList.add('is-visible'));
        }

        cursorEl.style.setProperty('--cursor-color', color);
        const tagEl = cursorEl.querySelector('.remote-cursor-tag');
        if (tagEl && tagEl.textContent !== label) tagEl.textContent = label;

        const normX = Math.max(8, Math.min(92, Number.isFinite(Number(info.x)) ? Number(info.x) : 50));
        const normY = Math.max(12, Math.min(88, Number.isFinite(Number(info.y)) ? Number(info.y) : 50));
        const px = rect.left + (rect.width * normX / 100);
        const py = rect.top + (rect.height * normY / 100);
        cursorEl.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0)`;

        const pingTs = Number(info.ping || 0);
        if (pingTs && cursorEl.dataset.lastPing !== String(pingTs)) {
            cursorEl.dataset.lastPing = String(pingTs);
            cursorEl.classList.remove('is-clicking');
            void cursorEl.offsetWidth;
            cursorEl.classList.add('is-clicking');
        }
    });

    layer.querySelectorAll('.remote-cursor').forEach((el) => {
        if (!activeIds.has(el.dataset.sid)) {
            el.classList.remove('is-visible');
            setTimeout(() => { if (!el.classList.contains('is-visible')) el.remove(); }, 280);
        }
    });
}

window.addEventListener('resize', () => scheduleRenderRemoteCursors(true), { passive: true });
window.addEventListener('scroll', () => scheduleRenderRemoteCursors(true), { passive: true });

onValue(ref(db, '.info/connected'), (snap) => {
    isConnected = snap.val() === true;
    const badge = $('offline-badge');
    if (badge) badge.classList.toggle('hidden', isConnected);
    if (isConnected) {
        fbWasConnectedOnce = true;
        onDisconnect(mySessionRef).remove();
        sendPresenceState({ table: currentTab || 0 }, true);
    } else if (fbWasConnectedOnce) {
        fbMetrics.disconnectCount += 1;
    }
    updateFbHealthDot();
    if (isFbInspectorOpen()) renderFbInspector();
});

onValue(ref(db, '.info/serverTimeOffset'), (snap) => {
    const val = snap.val();
    if (typeof val === 'number') {
        fbMetrics.serverTimeOffsetMs = val;
        if (isFbInspectorOpen()) renderFbInspector();
    }
});

onValue(sessionsRef, (snap) => {
    const val = snap.val() || {};
    trackDown(val, 'realtime');
    latestSessionsMap = val;
    const allKeys = Object.keys(val);
    const now = Date.now();
    const activeKeys = allKeys.filter((sid) => {
        if (sid === mySessionId) return true;
        const info = val[sid];
        const ts = info && typeof info === 'object' ? Number(info.updatedAt || 0) : 0;
        return !ts || (now - ts <= 35000);
    });
    fbMetrics.sessionsTotalNodes = allKeys.length;
    fbMetrics.sessionsActiveCount = activeKeys.length;
    const count = Math.max(1, activeKeys.length);
    const el = $('online-val');
    if (el) el.innerText = count;
    scheduleRenderRemoteCursors();
    if (isFbInspectorOpen()) renderFbInspector();
});

setInterval(() => {
    if (isConnected && !document.hidden) {
        sendPresenceState({ table: currentTab || 0 }, true);
    }
}, 15000);

cursorCleanupTimer = setInterval(() => {
    if (Object.keys(latestSessionsMap).length > 1) {
        scheduleRenderRemoteCursors();
    }
}, 4000);

window.addEventListener('pagehide', () => {
    if (cursorCleanupTimer) clearInterval(cursorCleanupTimer);
    if (inspectorTimer) clearInterval(inspectorTimer);
    set(mySessionRef, null).catch(() => {});
});

// --- DỮ LIỆU & TRẠNG THÁI ---
const MENU_MAP = new Map(menu.map((item) => [item.id, item]));
const TABLE_NAMES = {
    1: 'Bàn 1',
    2: 'Bàn 2',
    3: 'Bàn 3',
    4: 'Bàn 4',
    5: 'Bàn 5',
    6: 'Bàn 6',
    7: 'BÀN TRONG HIÊN',
    8: 'NGOÀI ĐƯỜNG (TRÁI)',
    9: 'NGOÀI ĐƯỜNG (PHẢI)'
};

let currentTab = null;
let currentBillLang = 'vi';
let currentMenuViewLang = 'vi';
let isMenuViewOpen = false;
let guestMenuRendered = false;
let isQrVisible = false;
let dictData = null;

// Cấu hình VietQR tự động điền số tiền theo tổng bill (ACB - 17859661 - LE THI THU TRAM)
const VIETQR_CONFIG = {
    bankBin: '970416',
    accountNo: '17859661',
    template: 'compact2',
    accountName: 'LE THI THU TRAM',
    staticFallbackSrc: 'payment-qr.png'
};
const qrBlobCache = new Map();
let activeQrFetchController = null;
let activeQrUrl = '';
const INITIAL_PATHS = new Set(['orders', 'locked', 'times']);
let hasInitialLoaded = false;
let data = { orders: {}, locked: {}, times: {} };
const prevTableStates = {};
const localEchoTimestamps = {};
const tableWriteChains = new Map();
const pendingItemDeltas = new Map();
const pendingItemTimers = new Map();
const tableLockingSet = new Set();
const tablePayingSet = new Set();

const GUEST_MENU_CAT_META = {
    'MÓN ĐẶC BIỆT / ĐỒ TRỘN': { vi: 'MÓN ĐẶC BIỆT / ĐỒ TRỘN', en: 'Main Dishes & Noodles', pill: 'Cơm / Mỳ' },
    'MÓN ĂN KÈM / ĐỒ HẤP': { vi: 'MÓN ĂN KÈM / ĐỒ HẤP', en: 'Steamed Seafood & Congee', pill: 'Hấp / Cháo' },
    'MÓN THÊM': { vi: 'MÓN THÊM', en: 'Extra / Add-ons', pill: 'Món thêm' },
    'NƯỚC UỐNG (DRINKING WATER)': { vi: 'NƯỚC UỐNG', en: 'Soft Drinks & Juices', pill: 'Nước uống' },
    'BEER MENU': { vi: 'BIA', en: 'Beer', pill: 'Bia' }
};

function getQueueStats() {
    let pendingItemsCount = 0;
    let pendingItemsTotalQty = 0;
    const perTable = {};
    let oldestPendingAgeMs = 0;
    const now = Date.now();

    for (const [key, entry] of pendingItemDeltas.entries()) {
        if (!entry || !entry.delta) continue;
        const [tStr] = key.split(':');
        const t = Number(tStr);
        pendingItemsCount += 1;
        pendingItemsTotalQty += Math.abs(entry.delta);
        perTable[t] = (perTable[t] || 0) + 1;
        if (entry.firstQueuedAt) {
            oldestPendingAgeMs = Math.max(oldestPendingAgeMs, now - entry.firstQueuedAt);
        }
    }

    let activeChains = 0;
    for (const [t, chain] of tableWriteChains.entries()) {
        if (chain) {
            activeChains += 1;
            perTable[t] = perTable[t] || 0;
        }
    }

    const activeEchoTables = [];
    for (const [tStr, ts] of Object.entries(localEchoTimestamps)) {
        if (ts && (now - ts < 4000)) {
            activeEchoTables.push(Number(tStr));
        }
    }

    return {
        pendingItemsCount,
        pendingItemsTotalQty,
        activeChains,
        perTable,
        activeEchoTables,
        lockingTables: Array.from(tableLockingSet),
        payingTables: Array.from(tablePayingSet),
        oldestPendingAgeMs
    };
}

function getFbHealthStatus() {
    const q = getQueueStats();
    const recentErr = fbMetrics.lastWriteErrorAt && (Date.now() - fbMetrics.lastWriteErrorAt < 60000);
    if (!isConnected || recentErr) return 'error';
    if (q.pendingItemsCount > 0 || q.activeChains > 0 || q.lockingTables.length > 0 || q.payingTables.length > 0) {
        return 'syncing';
    }
    return 'ok';
}

function updateFbHealthDot() {
    const status = getFbHealthStatus();
    const cls = status === 'error' ? 'is-error' : (status === 'syncing' ? 'is-syncing' : 'is-ok');
    ['fb-health-dot', 'fbi-header-dot'].forEach((id) => {
        const el = $(id);
        if (!el) return;
        el.classList.remove('is-ok', 'is-syncing', 'is-error');
        el.classList.add(cls);
    });
}

function isFbInspectorOpen() {
    const backdrop = $('fb-inspector-backdrop');
    return Boolean(backdrop && !backdrop.classList.contains('hidden'));
}

function getNavTimingSummary() {
    const nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
    if (!nav) return '--';
    const ttfb = Math.max(0, Math.round(nav.responseStart - nav.requestStart));
    const domReady = Math.max(0, Math.round(nav.domContentLoadedEventEnd - nav.startTime));
    return `TTFB ${ttfb}ms · DOM ${domReady}ms`;
}

function getBrowserNetSummary() {
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (!conn) return navigator.onLine ? 'Online (trình duyệt ẩn chi tiết)' : 'Offline';
    const type = conn.effectiveType ? conn.effectiveType.toUpperCase() : '';
    const rtt = Number.isFinite(conn.rtt) ? `RTT ~${conn.rtt}ms` : '';
    const down = Number.isFinite(conn.downlink) ? `${conn.downlink}Mbps` : '';
    return [type, rtt, down].filter(Boolean).join(' · ') || 'Online';
}

function renderFbInspector() {
    if (!isFbInspectorOpen()) return;
    const q = getQueueStats();
    const health = getFbHealthStatus();

    const queueBadge = $('fbi-queue-badge');
    const queueTotal = $('fbi-queue-total');
    const queueDetail = $('fbi-queue-detail');
    const echoBuffer = $('fbi-echo-buffer');
    const lockGuards = $('fbi-lock-guards');
    const queueInitOldest = $('fbi-queue-init-oldest');

    const totalUnsent = q.pendingItemsCount + q.activeChains;
    if (queueBadge) {
        queueBadge.className = 'fbi-pill ' + (totalUnsent > 0 ? 'is-warn' : 'is-ok');
        queueBadge.textContent = totalUnsent > 0 ? `Đang đồng bộ (${totalUnsent})` : 'An toàn';
    }
    if (queueTotal) {
        queueTotal.className = 'fbi-val ' + (totalUnsent > 0 ? 'is-warn' : 'is-ok');
        queueTotal.textContent = totalUnsent === 0
            ? '0 tác vụ (đã lưu hết)'
            : `${q.pendingItemsCount} gom món · ${q.activeChains} luồng ghi`;
    }
    if (queueDetail) {
        const tableParts = Object.entries(q.perTable).map(([t, cnt]) => `Bàn ${t}: ${cnt}`);
        queueDetail.textContent = tableParts.length ? tableParts.join(', ') : '0 chờ · 0 đang gửi';
    }
    if (echoBuffer) {
        echoBuffer.textContent = q.activeEchoTables.length
            ? `Bàn ${q.activeEchoTables.join(', ')} (${q.activeEchoTables.length} bàn)`
            : '0 chờ xác nhận';
    }
    if (lockGuards) {
        const locks = [
            ...q.lockingTables.map((t) => `Chốt bill Bàn ${t}`),
            ...q.payingTables.map((t) => `Thu tiền Bàn ${t}`)
        ];
        lockGuards.className = 'fbi-val' + (locks.length ? ' is-warn' : '');
        lockGuards.textContent = locks.length ? locks.join(' · ') : 'Không có khóa';
    }
    if (queueInitOldest) {
        const loadedBranches = 3 - INITIAL_PATHS.size;
        const oldestSec = (q.oldestPendingAgeMs / 1000).toFixed(1);
        queueInitOldest.className = 'fbi-val' + (q.oldestPendingAgeMs > 3000 ? ' is-warn' : '');
        queueInitOldest.textContent = `Gốc: ${loadedBranches}/3 nhánh · Treo: ${oldestSec}s`;
    }

    const connPill = $('fbi-conn-pill');
    const directRtt = $('fbi-direct-rtt');
    const txRtt = $('fbi-tx-rtt');
    const linkMeta = $('fbi-link-meta');
    const navTiming = $('fbi-nav-timing');
    const netInfo = $('fbi-net-info');

    if (connPill) {
        connPill.className = 'fbi-pill ' + (!isConnected ? 'is-err' : (health === 'error' ? 'is-warn' : 'is-ok'));
        connPill.textContent = isConnected ? 'Online' : 'Mất mạng';
    }
    if (directRtt) directRtt.textContent = summarizeRtt(fbMetrics.directWriteSamples);
    if (txRtt) txRtt.textContent = summarizeRtt(fbMetrics.txWriteSamples);
    if (linkMeta) {
        const offsetStr = fbMetrics.serverTimeOffsetMs === null
            ? '--'
            : `${fbMetrics.serverTimeOffsetMs >= 0 ? '+' : ''}${fbMetrics.serverTimeOffsetMs}ms`;
        linkMeta.textContent = `${fbMetrics.disconnectCount} lần · Lệch ${offsetStr}`;
    }
    if (navTiming) navTiming.textContent = getNavTimingSummary();
    if (netInfo) netInfo.textContent = getBrowserNetSummary();

    const salesTraffic = $('fbi-sales-traffic');
    const rtTraffic = $('fbi-rt-traffic');
    const sessionHealth = $('fbi-session-health');

    if (salesTraffic) {
        salesTraffic.textContent = `↓${formatBytes(fbMetrics.salesDownBytes)} / ↑${formatBytes(fbMetrics.salesUpBytes)} · ${fbMetrics.salesDownEvents}↓ ${fbMetrics.salesUpOps}↑`;
    }
    if (rtTraffic) {
        rtTraffic.textContent = `↓${formatBytes(fbMetrics.rtDownBytes)} / ↑${formatBytes(fbMetrics.rtUpBytes)} · ${fbMetrics.rtDownEvents}↓ ${fbMetrics.rtUpOps}↑`;
    }
    if (sessionHealth) {
        const staleCount = Math.max(0, fbMetrics.sessionsTotalNodes - fbMetrics.sessionsActiveCount);
        sessionHealth.textContent = staleCount > 0
            ? `${fbMetrics.sessionsActiveCount} hoạt động / ${fbMetrics.sessionsTotalNodes} node (${staleCount} cũ)`
            : `${fbMetrics.sessionsActiveCount} hoạt động / ${fbMetrics.sessionsTotalNodes || 1} node`;
    }

    const perfBadge = $('fbi-perf-badge');
    const ramUsage = $('fbi-ram-usage');
    const cpuLoad = $('fbi-cpu-load');
    const longTasks = $('fbi-long-tasks');

    const ram = getRamStats();
    const cpu = getCpuStats();
    const isLagging = cpu.lag > 120 || (ram.supported && ram.pct >= 85);
    const isWarm = cpu.lag > 35 || (ram.supported && ram.pct >= 70) || perfMetrics.longTaskCount > 8;

    if (perfBadge) {
        perfBadge.className = 'fbi-pill ' + (isLagging ? 'is-err' : (isWarm ? 'is-warn' : 'is-ok'));
        perfBadge.textContent = isLagging ? 'Nặng máy' : (isWarm ? 'Trung bình' : 'Mượt');
    }
    if (ramUsage) {
        ramUsage.className = 'fbi-val' + (ram.supported && ram.pct >= 85 ? ' is-err' : (ram.supported && ram.pct >= 70 ? ' is-warn' : ''));
        ramUsage.textContent = ram.text;
    }
    if (cpuLoad) {
        cpuLoad.className = 'fbi-val' + (cpu.lag > 120 ? ' is-err' : (cpu.lag > 35 ? ' is-warn' : ''));
        cpuLoad.textContent = cpu.text;
    }
    if (longTasks) {
        const lastStr = perfMetrics.lastLongTaskMs ? ` (gần nhất ${perfMetrics.lastLongTaskMs}ms)` : '';
        longTasks.className = 'fbi-val' + (perfMetrics.longTaskCount > 8 ? ' is-warn' : '');
        longTasks.textContent = `${perfMetrics.longTaskCount} lần${lastStr}`;
    }

    const errCount = $('fbi-error-count');
    const errList = $('fbi-error-list');
    if (errCount) {
        errCount.textContent = `${fbMetrics.errors.length} lỗi`;
        errCount.style.color = fbMetrics.errors.length ? 'var(--red)' : '';
    }
    if (errList) {
        if (!fbMetrics.errors.length) {
            errList.innerHTML = '<div class="fbi-error-empty">Chưa ghi nhận lỗi trong phiên này</div>';
        } else {
            errList.innerHTML = fbMetrics.errors.map((e) => (
                `<div class="fbi-error-item"><span class="fbi-error-time">[${escapeHtml(e.time)}]</span><strong>${escapeHtml(e.context)}:</strong> ${escapeHtml(e.message)}</div>`
            )).join('');
        }
    }
}

function openFbInspector() {
    const backdrop = $('fb-inspector-backdrop');
    if (!backdrop) return;
    backdrop.classList.remove('hidden');
    renderFbInspector();
    if (inspectorTimer) clearInterval(inspectorTimer);
    inspectorTimer = setInterval(renderFbInspector, 1000);
}

function closeFbInspector() {
    const backdrop = $('fb-inspector-backdrop');
    if (!backdrop) return;
    backdrop.classList.add('hidden');
    if (inspectorTimer) {
        clearInterval(inspectorTimer);
        inspectorTimer = null;
    }
}

function markLocalEcho(t) {
    localEchoTimestamps[t] = Date.now();
}

function isRecentLocalEcho(t) {
    const ts = localEchoTimestamps[t];
    return Boolean(ts && (Date.now() - ts < 4000));
}

function enqueueTableWrite(t, taskFn) {
    const prev = tableWriteChains.get(t) || Promise.resolve();
    const next = prev
        .catch(() => {})
        .then(() => taskFn())
        .finally(() => {
            if (tableWriteChains.get(t) === next) {
                tableWriteChains.delete(t);
            }
            updateFbHealthDot();
        });
    tableWriteChains.set(t, next);
    updateFbHealthDot();
    return next;
}

// --- HỆ THỐNG ÂM THANH & RUNG XÚC GIÁC (WEB AUDIO API + HAPTICS) ---
let audioCtx = null;
let isMuted = localStorage.getItem('comBeTram_muted') === 'true';

function triggerHaptic(pattern = 12) {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try { navigator.vibrate(pattern); } catch (_) {}
    }
}

function initAudio() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!audioCtx && AudioContextClass) {
        audioCtx = new AudioContextClass();
    }
    if (audioCtx && audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
    }
}

function updateSoundIcon() {
    const btn = $('sound-toggle');
    if (!btn) return;
    btn.textContent = isMuted ? '🔇' : '🔊';
    btn.classList.toggle('is-muted', isMuted);
}

function toggleSound() {
    isMuted = !isMuted;
    localStorage.setItem('comBeTram_muted', isMuted);
    updateSoundIcon();
    if (!isMuted) {
        initAudio();
        playTingSound();
    }
}

function playTingSound() {
    if (isMuted) return;
    initAudio();
    if (!audioCtx) return;

    const now = audioCtx.currentTime;
    const osc1 = audioCtx.createOscillator();
    const osc2 = audioCtx.createOscillator();
    const gain = audioCtx.createGain();

    osc1.type = 'sine';
    osc2.type = 'triangle';
    osc1.frequency.setValueAtTime(1046.50, now);
    osc2.frequency.setValueAtTime(2093.00, now);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.35, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.85);

    osc1.connect(gain);
    osc2.connect(gain);
    gain.connect(audioCtx.destination);

    osc1.start(now);
    osc2.start(now);
    osc1.stop(now + 0.85);
    osc2.stop(now + 0.85);
}

function playPaySound() {
    if (isMuted) return;
    initAudio();
    if (!audioCtx) return;

    const now = audioCtx.currentTime;
    const notes = [1046.50, 1318.51, 1567.98];

    notes.forEach((freq, idx) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        const startTime = now + idx * 0.09;

        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, startTime);

        gain.gain.setValueAtTime(0.001, startTime);
        gain.gain.linearRampToValueAtTime(0.28, startTime + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.5);

        osc.connect(gain);
        gain.connect(audioCtx.destination);

        osc.start(startTime);
        osc.stop(startTime + 0.5);
    });
}

document.addEventListener('pointerdown', initAudio, { once: true });

// --- TOAST THÔNG BÁO & MODAL XÁC NHẬN ---
function showToast(message, type = 'info', duration = 2600) {
    const container = $('app-toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `app-toast${type === 'error' ? ' toast-error' : type === 'warn' ? ' toast-warn' : ''}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transition = 'opacity 0.2s';
        setTimeout(() => toast.remove(), 220);
    }, duration);
}

function showConfirmModal({ title = 'Xác nhận', message = '', confirmText = 'Xác nhận', cancelText = 'Hủy', confirmColor = 'var(--red)' }) {
    return new Promise((resolve) => {
        const backdrop = $('app-modal-backdrop');
        const titleEl = $('app-modal-title');
        const msgEl = $('app-modal-message');
        const btnConfirm = $('app-modal-confirm');
        const btnCancel = $('app-modal-cancel');

        if (!backdrop || !btnConfirm || !btnCancel) {
            resolve(window.confirm(message || title));
            return;
        }

        titleEl.textContent = title;
        msgEl.textContent = message;
        btnConfirm.textContent = confirmText;
        btnCancel.textContent = cancelText;
        btnConfirm.style.background = confirmColor;
        backdrop.classList.remove('hidden');

        const cleanup = (result) => {
            backdrop.classList.add('hidden');
            btnConfirm.removeEventListener('click', onConfirm);
            btnCancel.removeEventListener('click', onCancel);
            backdrop.removeEventListener('click', onBackdropClick);
            document.removeEventListener('keydown', onKeyDown);
            resolve(result);
        };

        const onConfirm = () => cleanup(true);
        const onCancel = () => cleanup(false);
        const onBackdropClick = (e) => { if (e.target === backdrop) cleanup(false); };
        const onKeyDown = (e) => {
            if (e.key === 'Escape') cleanup(false);
            if (e.key === 'Enter') cleanup(true);
        };

        btnConfirm.addEventListener('click', onConfirm);
        btnCancel.addEventListener('click', onCancel);
        backdrop.addEventListener('click', onBackdropClick);
        document.addEventListener('keydown', onKeyDown);
    });
}

// --- HỆ THỐNG CHẾ ĐỘ SÁNG/TỐI ---
function initTheme() {
    const savedTheme = localStorage.getItem('comBeTram_theme');
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    if (savedTheme === 'dark' || (!savedTheme && prefersDark)) {
        document.body.classList.add('dark-mode');
        $('dark-toggle').innerText = '☀️';
    }
}

function toggleDarkMode() {
    const isDark = document.body.classList.toggle('dark-mode');
    $('dark-toggle').innerText = isDark ? '☀️' : '🌙';
    localStorage.setItem('comBeTram_theme', isDark ? 'dark' : 'light');
}

// --- ĐỒNG HỒ LẬT SỐ & HIỆU ỨNG MỞ GIẤY LÚC KHỞI ĐỘNG ---
const clockPrev = { h1: '', h2: '', m1: '', m2: '', s1: '', s2: '' };

function setFlipCardInstant(cardId, val) {
    const card = $(cardId);
    if (!card) return;
    card.classList.remove('animate');
    card.querySelector('.card-top').innerText = val;
    card.querySelector('.card-bottom').innerText = val;
    card.querySelector('.card-flip-wing').innerText = val;
    card.querySelector('.card-flip-wing-back').innerText = val;
}

function updateFlipCard(cardId, newVal, key) {
    const oldVal = clockPrev[key];
    if (oldVal === newVal) return;

    const card = $(cardId);
    if (!card) return;
    const topHalf = card.querySelector('.card-top');
    const bottomHalf = card.querySelector('.card-bottom');
    const wingFront = card.querySelector('.card-flip-wing');
    const wingBack = card.querySelector('.card-flip-wing-back');

    if (oldVal === '') {
        setFlipCardInstant(cardId, newVal);
        clockPrev[key] = newVal;
        return;
    }

    wingFront.innerText = oldVal;
    wingBack.innerText = newVal;
    topHalf.innerText = newVal;
    bottomHalf.innerText = oldVal;

    card.classList.remove('animate');
    void card.offsetWidth;
    card.classList.add('animate');

    setTimeout(() => {
        bottomHalf.innerText = newVal;
        card.classList.remove('animate');
    }, 500);

    clockPrev[key] = newVal;
}

function runClock() {
    const now = new Date();
    const h = String(now.getHours()).padStart(2, '0');
    const m = String(now.getMinutes()).padStart(2, '0');
    const s = String(now.getSeconds()).padStart(2, '0');

    updateFlipCard('c-h1', h[0], 'h1');
    updateFlipCard('c-h2', h[1], 'h2');
    updateFlipCard('c-m1', m[0], 'm1');
    updateFlipCard('c-m2', m[1], 'm2');
    updateFlipCard('c-s1', s[0], 's1');
    updateFlipCard('c-s2', s[1], 's2');
}

let paperFlipStarted = false;

function finishPaperFlipIntro() {
    if (window.__paperFlipFailsafe) {
        clearTimeout(window.__paperFlipFailsafe);
        window.__paperFlipFailsafe = null;
    }
    document.documentElement.classList.remove('paper-flip-pending');

    const singleFoldTargets = [
        $('#weather-hub'),
        $('#menu-view-toggle'),
        $('#presence-count'),
        $('#sound-toggle'),
        $('#dark-toggle'),
        $('#load-speed-widget'),
        $('#crowd-status'),
        $('.header-title'),
        $('#net-speed-widget'),
        $('#btc-ticker'),
        $('#oil-ticker'),
        ...document.querySelectorAll('.flip-clock-container > .flip-colon')
    ];
    singleFoldTargets.forEach((el) => {
        if (!el) return;
        el.classList.remove('paper-sheet-animating');
        el.style.visibility = '';
        el.style.opacity = '';
        el.style.transformOrigin = '';
    });

    document.querySelectorAll('.flip-clock-container .flip-card').forEach((card) => {
        card.style.visibility = '';
    });
}

function runPaperFlipIntro() {
    if (paperFlipStarted) return;
    paperFlipStarted = true;

    const prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const now = new Date();
    const h = String(now.getHours()).padStart(2, '0');
    const m = String(now.getMinutes()).padStart(2, '0');
    const s = String(now.getSeconds()).padStart(2, '0');

    if (prefersReducedMotion) {
        finishPaperFlipIntro();
        updateFlipCard('c-h1', h[0], 'h1');
        updateFlipCard('c-h2', h[1], 'h2');
        updateFlipCard('c-m1', m[0], 'm1');
        updateFlipCard('c-m2', m[1], 'm2');
        updateFlipCard('c-s1', s[0], 's1');
        updateFlipCard('c-s2', s[1], 's2');
        return;
    }

    const activeAnimations = [];
    const animateSingleSheet = (el, delay, foldDepth = 1, isSignboard = false) => {
        if (!el) return;
        el.classList.add('paper-sheet-animating');
        el.style.visibility = 'visible';
        el.style.opacity = '0';
        el.style.transformOrigin = '50% 0%';

        if (typeof el.animate !== 'function') {
            el.style.opacity = '1';
            el.classList.remove('paper-sheet-animating');
            return;
        }

        const startRotX = foldDepth === 1 ? -92 : foldDepth === 2 ? -86 : -78;
        const midRotX = isSignboard ? 7 : 4.5;
        const startY = foldDepth === 1 ? -9 : foldDepth === 2 ? -6 : -4;
        const startScaleY = foldDepth === 1 ? 0.86 : 0.9;
        const duration = isSignboard ? 620 : 500;

        const anim = el.animate([
            {
                opacity: 0,
                transform: `perspective(760px) rotateX(${startRotX}deg) translateY(${startY}px) scaleY(${startScaleY})`
            },
            {
                opacity: 1,
                transform: 'perspective(760px) rotateX(0deg) translateY(0px) scaleY(1)',
                offset: 0.62
            },
            {
                opacity: 1,
                transform: `perspective(760px) rotateX(${midRotX}deg) translateY(1px) scaleY(1.01)`,
                offset: 0.82
            },
            {
                opacity: 1,
                transform: 'perspective(760px) rotateX(0deg) translateY(0px) scaleY(1)'
            }
        ], {
            duration,
            delay,
            easing: 'cubic-bezier(0.22, 0.88, 0.34, 1)',
            fill: 'forwards'
        });
        activeAnimations.push(anim);
    };

    const clockUnits = Array.from(document.querySelectorAll('.flip-clock-container > .flip-unit'));
    const clockColons = Array.from(document.querySelectorAll('.flip-clock-container > .flip-colon'));
    const clockCards = [
        { id: 'c-h1', val: h[0], key: 'h1' },
        { id: 'c-h2', val: h[1], key: 'h2' },
        { id: 'c-m1', val: m[0], key: 'm1' },
        { id: 'c-m2', val: m[1], key: 'm2' },
        { id: 'c-s1', val: s[0], key: 's1' },
        { id: 'c-s2', val: s[1], key: 's2' }
    ];

    clockCards.forEach(({ id, val, key }) => {
        setFlipCardInstant(id, val);
        clockPrev[key] = val;
    });

    animateSingleSheet($('#weather-hub'), 20, 1, false);
    animateSingleSheet($('#menu-view-toggle'), 42, 1, false);
    animateSingleSheet($('#presence-count'), 65, 1, false);
    animateSingleSheet($('#sound-toggle'), 95, 1, false);
    animateSingleSheet($('#dark-toggle'), 115, 1, false);

    animateSingleSheet($('#load-speed-widget'), 145, 2, false);
    animateSingleSheet($('#crowd-status'), 170, 2, false);
    animateSingleSheet($('.header-title'), 205, 2, true);
    animateSingleSheet($('#net-speed-widget'), 240, 2, false);

    animateSingleSheet($('#btc-ticker'), 295, 3, false);
    clockUnits.forEach((unit, idx) => animateSingleSheet(unit, 325 + idx * 55, 3, false));
    clockColons.forEach((colon, idx) => animateSingleSheet(colon, 365 + idx * 55, 3, false));
    animateSingleSheet($('#oil-ticker'), 470, 3, false);

    const maxTotalMs = 990;
    setTimeout(() => {
        activeAnimations.forEach((anim) => {
            try { anim.cancel(); } catch (_) {}
        });
        finishPaperFlipIntro();
    }, maxTotalMs);
}

// --- THỜI TIẾT ---
function getWeatherSvg(code) {
    if (code === 0) return `<svg class="w-svg anim-spin" viewBox="0 0 24 24"><circle cx="12" cy="12" r="5" fill="#FFB300"/><path stroke="#FFB300" stroke-width="2" stroke-linecap="round" d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32l1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>`;
    if (code >= 1 && code <= 3) return `<svg class="w-svg" viewBox="0 0 24 24"><circle cx="15" cy="9" r="4" fill="#FFB300"/><path class="anim-float" fill="#90A4AE" d="M17.5 19H9a5 5 0 1 1 4.5-7.1A3.5 3.5 0 1 1 17.5 19z"/></svg>`;
    if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return `<svg class="w-svg" viewBox="0 0 24 24"><path class="anim-float" fill="#78909C" d="M17.5 15H9a5 5 0 1 1 4.5-7.1A3.5 3.5 0 1 1 17.5 15z"/><path stroke="#007BFF" stroke-width="2" stroke-linecap="round" d="M9 18l-1 3m4-3l-1 3m4-3l-1 3"/></svg>`;
    if (code >= 95) return `<svg class="w-svg" viewBox="0 0 24 24"><path fill="#546E7A" d="M17.5 15H9a5 5 0 1 1 4.5-7.1A3.5 3.5 0 1 1 17.5 15z"/><path class="anim-flash" fill="#FFD600" d="M13 14l-3 5h3l-1 4 4-6h-3l1-3z"/></svg>`;
    return `<svg class="w-svg anim-float" viewBox="0 0 24 24"><path fill="#B0BEC5" d="M17.5 18H9a5 5 0 1 1 4.5-7.1A3.5 3.5 0 1 1 17.5 18z"/></svg>`;
}

const windSvg = `<svg class="w-svg anim-wind" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9.59 4.59A2 2 0 1 1 11 8H2m10.59 11.41A2 2 0 1 0 14 16H2m15.73-8.27A2.5 2.5 0 1 1 19.5 12H2"/></svg>`;

function getWeatherCache(key) {
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (Date.now() - parsed.ts < 10 * 60 * 1000) return parsed.data;
    } catch (_) {}
    return null;
}

function setWeatherCache(key, payload) {
    try { localStorage.setItem(key, JSON.stringify({ ts: Date.now(), data: payload })); } catch (_) {}
}

function applyWeatherUI(cw) {
    if (!cw) return;
    $('w-icon-container').innerHTML = getWeatherSvg(cw.weathercode);
    $('w-temp').innerText = `${cw.temperature.toFixed(1)}°C`;
    $('w-wind-icon-container').innerHTML = windSvg;
    $('w-wind-speed').innerText = `${cw.windspeed.toFixed(1)} km/h`;
    $('w-arrow').style.transform = `rotate(${(cw.winddirection + 180) % 360}deg)`;
}

async function fetchWeather() {
    const cacheKey = 'comBeTram_weather_v1';
    const cached = getWeatherCache(cacheKey);
    if (cached) {
        applyWeatherUI(cached);
        return;
    }
    try {
        const res = await fetch('https://api.open-meteo.com/v1/forecast?latitude=16.0544&longitude=108.2022&current_weather=true');
        const json = await res.json();
        if (json && json.current_weather) {
            setWeatherCache(cacheKey, json.current_weather);
            applyWeatherUI(json.current_weather);
        }
    } catch (_) {}
}

// --- BẢNG GIÁ BITCOIN & DẦU ---
function updateTickerUI(elId, priceText, changePercent) {
    const el = $(elId);
    if (!el) return;
    el.querySelector('.ticker-value').innerText = priceText;
    const deltaEl = el.querySelector('.ticker-delta');
    deltaEl.classList.remove('ticker-up', 'ticker-down');

    if (changePercent !== null && !isNaN(changePercent)) {
        const isUp = changePercent >= 0;
        const sign = isUp ? '+' : '';
        deltaEl.innerText = `${isUp ? '▲' : '▼'} ${sign}${changePercent.toFixed(2)}%`;
        deltaEl.classList.add(isUp ? 'ticker-up' : 'ticker-down');
    } else {
        deltaEl.innerText = `• 0.00%`;
    }
}

function getMarketCache(key) {
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (Date.now() - parsed.ts < 5 * 60 * 1000) return parsed.data;
    } catch (_) {}
    return null;
}

function setMarketCache(key, payload) {
    try { localStorage.setItem(key, JSON.stringify({ ts: Date.now(), data: payload })); } catch (_) {}
}

async function fetchMarketPrices() {
    const btcCacheKey = 'comBeTram_btc_v1';
    const oilCacheKey = 'comBeTram_oil_v1';

    const cachedBtc = getMarketCache(btcCacheKey);
    if (cachedBtc) {
        updateTickerUI('btc-ticker', cachedBtc.priceText, cachedBtc.changePercent);
    } else {
        try {
            const btcRes = await fetch('https://api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT');
            const btcData = await btcRes.json();
            if (btcData && btcData.lastPrice) {
                const price = parseFloat(btcData.lastPrice);
                const changePercent = parseFloat(btcData.priceChangePercent);
                const priceText = '$' + Math.round(price).toLocaleString('en-US');
                setMarketCache(btcCacheKey, { priceText, changePercent });
                updateTickerUI('btc-ticker', priceText, changePercent);
            }
        } catch (_) {}
    }

    const cachedOil = getMarketCache(oilCacheKey);
    if (cachedOil) {
        updateTickerUI('oil-ticker', cachedOil.priceText, cachedOil.changePercent);
    } else {
        try {
            const proxyUrl = 'https://api.allorigins.win/raw?url=' + encodeURIComponent('https://query1.finance.yahoo.com/v8/finance/chart/CL=F?interval=1d&range=2d');
            const oilRes = await fetch(proxyUrl);
            const oilData = await oilRes.json();
            const meta = oilData?.chart?.result?.[0]?.meta;
            if (meta && meta.regularMarketPrice) {
                const price = meta.regularMarketPrice;
                const prevClose = meta.chartPreviousClose || meta.previousClose || price;
                const changePercent = prevClose ? ((price - prevClose) / prevClose) * 100 : 0;
                const priceText = '$' + price.toFixed(2);
                setMarketCache(oilCacheKey, { priceText, changePercent });
                updateTickerUI('oil-ticker', priceText, changePercent);
            }
        } catch (_) {}
    }
}

// --- TÌNH TRẠNG ĐÔNG KHÁCH & THỜI GIAN NGỒI BÀN ---
function renderCrowdStatus() {
    let activeTables = 0;
    for (let i = 1; i <= 9; i++) {
        if ((data.orders && data.orders[i]) || (data.locked && data.locked[i])) {
            activeTables++;
        }
    }
    const badge = $('crowd-status');
    const icon = $('crowd-icon');
    const text = $('crowd-text');
    if (!badge || !icon || !text) return;

    badge.className = 'status-badge';
    if (activeTables === 0) {
        badge.classList.add('status-empty');
        icon.innerText = '🟢';
        text.innerText = 'Vắng khách';
    } else if (activeTables <= 3) {
        badge.classList.add('status-normal');
        icon.innerText = '🔵';
        text.innerText = `Bình thường (${activeTables}/9)`;
    } else if (activeTables <= 6) {
        badge.classList.add('status-busy');
        icon.innerText = '🟠';
        text.innerText = `Đang đông (${activeTables}/9)`;
    } else {
        badge.classList.add('status-full');
        icon.innerText = '🔴';
        text.innerText = `Quá tải (${activeTables}/9)`;
    }
}

function updateTableTimers() {
    const now = Date.now();
    for (let i = 1; i <= 9; i++) {
        const timeEl = $(`time-${i}`);
        if (!timeEl) continue;

        const startTime = data.times && data.times[i];
        const hasOrders = (data.orders && data.orders[i]) || (data.locked && data.locked[i]);

        if (startTime && hasOrders) {
            const diffMins = Math.max(0, Math.floor((now - startTime) / 60000));
            timeEl.innerText = `⏱ ${diffMins} phút`;
            timeEl.classList.add('show');

            timeEl.classList.remove('time-warn', 'time-alert');
            if (diffMins >= 60) {
                timeEl.classList.add('time-alert');
            } else if (diffMins >= 30) {
                timeEl.classList.add('time-warn');
            }
        } else {
            timeEl.classList.remove('show', 'time-warn', 'time-alert');
        }
    }
}

// --- LẮNG NGHE DỮ LIỆU FIREBASE ---
function handleSnapshot(path, val) {
    trackDown(val);
    if (path === 'orders') {
        const newOrders = val || {};
        if (hasInitialLoaded) {
            for (let i = 1; i <= 9; i++) {
                const hadItems = prevTableStates[i] && Object.keys(prevTableStates[i]).length > 0;
                const hasItemsNow = newOrders[i] && Object.keys(newOrders[i]).length > 0;
                if (!hadItems && hasItemsNow && !isRecentLocalEcho(i)) {
                    playTingSound();
                    break;
                }
            }
        }
        data.orders = newOrders;
        for (let i = 1; i <= 9; i++) {
            prevTableStates[i] = newOrders[i] ? { ...newOrders[i] } : null;
        }
    } else {
        data[path] = val || {};
    }

    if (!hasInitialLoaded) {
        INITIAL_PATHS.delete(path);
        if (INITIAL_PATHS.size === 0) {
            hasInitialLoaded = true;
            const tc = $('tables-container');
            if (tc) {
                tc.classList.remove('is-loading');
                tc.setAttribute('aria-busy', 'false');
            }
            for (let i = 1; i <= 9; i++) {
                $(`sum-${i}`)?.classList.remove('skeleton');
                $(`time-${i}`)?.classList.remove('skeleton');
            }
        }
    }

    for (let i = 1; i <= 9; i++) renderTable(i);
    renderCrowdStatus();
    updateTableTimers();
    if (currentTab) updateOrderUI();
    scheduleRenderRemoteCursors(true);
}

['orders', 'locked', 'times'].forEach(path => {
    onValue(ref(db, path), (snap) => handleSnapshot(path, snap.val()));
});

// --- HIỂN THỊ BÀN ---
function renderTable(t) {
    const card = $(`tab-${t}`);
    const orders = data.orders[t] || {};
    const locked = Boolean(data.locked[t]);
    const isCurrentActive = currentTab === t;

    let total = 0;
    let totalQty = 0;
    let itemKinds = 0;
    for (const id in orders) {
        const qty = Number(orders[id] || 0);
        const item = MENU_MAP.get(Number(id));
        if (item && qty > 0) {
            total += item.price * qty;
            totalQty += qty;
            itemKinds += 1;
        }
    }

    $(`sum-${t}`).innerText = total.toLocaleString('vi-VN') + 'đ';

    const metaEl = $(`meta-${t}`);
    if (metaEl) {
        if (totalQty > 0) {
            metaEl.innerText = locked
                ? `🔒 Chờ thu · ${totalQty} phần (${itemKinds} món)`
                : `${totalQty} phần (${itemKinds} món)`;
        } else {
            metaEl.innerText = locked ? '🔒 Đã chốt' : '';
        }
    }

    card.classList.remove('has-items', 'is-locked', 'active');
    if (locked) card.classList.add('is-locked');
    else if (total > 0) card.classList.add('has-items');
    if (isCurrentActive) card.classList.add('active');
}

function getTableName(t) {
    return TABLE_NAMES[t] || `Bàn ${t}`;
}

function scrollToOrderSection() {
    const orderSec = $('order-section');
    if (!orderSec) return;
    requestAnimationFrame(() => {
        const y = orderSec.getBoundingClientRect().top + window.scrollY - 6;
        window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
    });
}

let tableSwitchToken = 0;
let activeOrderSheetAnim = null;

function playOrderSheetFlip(direction = 'in', onDone) {
    const bodyEl = $('order-section-body');
    const prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!bodyEl || typeof bodyEl.animate !== 'function' || prefersReducedMotion) {
        if (typeof onDone === 'function') onDone();
        return;
    }

    if (activeOrderSheetAnim) {
        try { activeOrderSheetAnim.cancel(); } catch (_) {}
        activeOrderSheetAnim = null;
    }

    bodyEl.style.transformOrigin = '50% 0%';

    if (direction === 'out') {
        const anim = bodyEl.animate([
            { opacity: 1, transform: 'perspective(900px) rotateX(0deg) translateY(0px) scaleY(1)' },
            { opacity: 0, transform: 'perspective(900px) rotateX(-55deg) translateY(-10px) scaleY(0.92)' }
        ], {
            duration: 150,
            easing: 'cubic-bezier(0.4, 0, 1, 1)',
            fill: 'forwards'
        });
        activeOrderSheetAnim = anim;
        anim.onfinish = () => {
            if (activeOrderSheetAnim === anim) activeOrderSheetAnim = null;
            try { anim.cancel(); } catch (_) {}
            bodyEl.style.transformOrigin = '';
            if (typeof onDone === 'function') onDone();
        };
        return;
    }

    const anim = bodyEl.animate([
        { opacity: 0, transform: 'perspective(900px) rotateX(-78deg) translateY(-12px) scaleY(0.88)' },
        { opacity: 1, transform: 'perspective(900px) rotateX(0deg) translateY(0px) scaleY(1)', offset: 0.68 },
        { opacity: 1, transform: 'perspective(900px) rotateX(4deg) translateY(1px) scaleY(1.008)', offset: 0.85 },
        { opacity: 1, transform: 'perspective(900px) rotateX(0deg) translateY(0px) scaleY(1)' }
    ], {
        duration: 380,
        easing: 'cubic-bezier(0.22, 0.88, 0.34, 1)',
        fill: 'none'
    });
    activeOrderSheetAnim = anim;
    anim.onfinish = () => {
        if (activeOrderSheetAnim === anim) activeOrderSheetAnim = null;
        bodyEl.style.transformOrigin = '';
        if (typeof onDone === 'function') onDone();
    };
}

function selectTable(t, options = {}) {
    const { haptic = true, instantClose = false } = options;
    if (haptic) triggerHaptic(10);

    const prevTab = currentTab;
    const token = ++tableSwitchToken;

    if (prevTab && prevTab !== t) {
        flushPendingItemsForTable(prevTab);
    }

    if (prevTab === t) {
        currentTab = null;
        renderTable(prevTab);
        sendPresenceState({ table: 0 }, true);
        if (instantClose) {
            $('order-section').style.display = 'none';
            updateFloatingCheckoutBtn();
            scheduleRenderRemoteCursors(true);
        } else {
            playOrderSheetFlip('out', () => {
                if (tableSwitchToken !== token || currentTab !== null) return;
                $('order-section').style.display = 'none';
                updateFloatingCheckoutBtn();
                scheduleRenderRemoteCursors(true);
            });
        }
        return;
    }

    currentTab = t;
    currentBillLang = 'vi';
    isQrVisible = false;

    for (let i = 1; i <= 9; i++) {
        renderTable(i);
    }

    if (!currentTab) {
        $('order-section').style.display = 'none';
        updateFloatingCheckoutBtn();
        sendPresenceState({ table: 0 }, true);
        scheduleRenderRemoteCursors(true);
        return;
    }

    sendPresenceState({ table: currentTab, x: 50, y: 50, ping: true }, true);

    const applyOpenTable = () => {
        if (tableSwitchToken !== token || !currentTab) return;
        const orderSec = $('order-section');
        orderSec.style.display = 'block';
        $('table-title').innerText = getTableName(currentTab);
        updateOrderUI();
        scheduleRenderRemoteCursors(true);
        playOrderSheetFlip('in');
        scrollToOrderSection();
    };

    if (prevTab && $('order-section').style.display !== 'none') {
        playOrderSheetFlip('out', applyOpenTable);
    } else {
        applyOpenTable();
    }
}

// --- MÀN HÌNH XEM MENU ĐA NGÔN NGỮ (CHỈ ĐỌC, KHÔNG GIÁ, KHÔNG SỐ) ---
function setupGuestCategoryNavObserver() {
    const listEl = $('guest-menu-list');
    const navEl = $('guest-menu-cat-nav');
    if (!listEl || !navEl || typeof IntersectionObserver === 'undefined') return;

    const titles = listEl.querySelectorAll('.category-title');
    const pills = navEl.querySelectorAll('.cat-pill');
    if (!titles.length || !pills.length) return;

    const observer = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
            if (entry.isIntersecting) {
                const idx = entry.target.dataset.catIndex;
                pills.forEach((p) => {
                    const isMatch = p.dataset.catIndex === idx;
                    p.classList.toggle('active', isMatch);
                    if (isMatch) {
                        p.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
                    }
                });
            }
        });
    }, { rootMargin: '-60px 0px -70% 0px', threshold: 0 });

    titles.forEach((title) => observer.observe(title));
}

function renderGuestMenu() {
    const list = $('guest-menu-list');
    const nav = $('guest-menu-cat-nav');
    if (!list || !nav) return;

    let currentCat = '';
    let html = '';
    let navHtml = '';
    let catIdx = 0;

    menu.forEach((item) => {
        if (item.cat !== currentCat) {
            currentCat = item.cat;
            catIdx++;
            const meta = GUEST_MENU_CAT_META[currentCat] || { vi: currentCat, en: '', pill: currentCat };
            const subHtml = meta.en ? `<span class="category-title-en">${escapeHtml(meta.en)}</span>` : '';
            html += `<div class="category-title" id="guest-menu-cat-${catIdx}" data-cat-index="${catIdx}">${escapeHtml(meta.vi)}${subHtml}</div>`;
            navHtml += `<button type="button" class="cat-pill${catIdx === 1 ? ' active' : ''}" data-guest-cat-target="guest-menu-cat-${catIdx}" data-cat-index="${catIdx}">${escapeHtml(meta.pill)}</button>`;
        }
        html += `<div class="guest-menu-item">
            <span class="guest-item-main" data-item-id="${item.id}">${escapeHtml(item.name)}</span>
            <span class="guest-item-sub">${escapeHtml(item.name)}</span>
        </div>`;
    });

    nav.innerHTML = navHtml;
    list.innerHTML = html;
    guestMenuRendered = true;
    setupGuestCategoryNavObserver();
}

async function setGuestMenuLang(lang) {
    currentMenuViewLang = lang || 'vi';
    const section = $('guest-menu-section');
    if (section) {
        section.setAttribute('data-menu-lang', currentMenuViewLang);
    }

    document.querySelectorAll('#guest-lang-grid .lang-btn').forEach((btn) => {
        btn.classList.toggle('active-lang', btn.dataset.menuLang === currentMenuViewLang);
    });

    let langDict = null;
    if (currentMenuViewLang !== 'vi') {
        const allDict = await loadDict();
        langDict = allDict ? allDict[currentMenuViewLang] : null;
    }

    const list = $('guest-menu-list');
    if (!list) return;
    list.querySelectorAll('.guest-item-main').forEach((el) => {
        const id = Number(el.dataset.itemId);
        const origItem = MENU_MAP.get(id);
        const viName = origItem ? origItem.name : el.textContent;
        if (currentMenuViewLang !== 'vi' && langDict && langDict[id]) {
            el.textContent = langDict[id];
        } else {
            el.textContent = viName;
        }
    });
}

function toggleMenuView(forceState) {
    const nextState = typeof forceState === 'boolean' ? forceState : !isMenuViewOpen;
    if (nextState === isMenuViewOpen) return;

    triggerHaptic(10);

    const toggleBtn = $('menu-view-toggle');
    const tablesContainer = $('tables-container');
    const flipClock = $('flip-clock-container');
    const orderSection = $('order-section');
    const guestSection = $('guest-menu-section');

    if (nextState) {
        if (currentTab !== null) {
            flushAllPendingItems();
            selectTable(null, { haptic: false, instantClose: true });
        }

        isMenuViewOpen = true;
        if (toggleBtn) {
            toggleBtn.classList.add('is-active');
            toggleBtn.setAttribute('aria-pressed', 'true');
            toggleBtn.textContent = '✕ Đóng';
        }
        if (flipClock) flipClock.style.display = 'none';
        if (tablesContainer) tablesContainer.style.display = 'none';
        if (orderSection) orderSection.style.display = 'none';
        updateFloatingCheckoutBtn();
        scheduleRenderRemoteCursors();

        if (!guestMenuRendered) {
            renderGuestMenu();
        }
        if (guestSection) {
            guestSection.style.display = 'block';
        }
        window.scrollTo({ top: 0, behavior: 'smooth' });
    } else {
        isMenuViewOpen = false;
        if (toggleBtn) {
            toggleBtn.classList.remove('is-active');
            toggleBtn.setAttribute('aria-pressed', 'false');
            toggleBtn.textContent = '📖 Menu';
        }
        if (guestSection) guestSection.style.display = 'none';
        if (flipClock) flipClock.style.display = '';
        if (tablesContainer) tablesContainer.style.display = '';

        if (currentMenuViewLang !== 'vi') {
            setGuestMenuLang('vi');
        }
        scheduleRenderRemoteCursors(true);
    }
}

// --- DANH SÁCH MÓN (CHỌN MÓN CHO BÀN) ---
function setupCategoryNavObserver() {
    const listEl = $('menu-list');
    const navEl = $('menu-cat-nav');
    if (!listEl || !navEl || typeof IntersectionObserver === 'undefined') return;

    const titles = listEl.querySelectorAll('.category-title');
    const pills = navEl.querySelectorAll('.cat-pill');
    if (!titles.length || !pills.length) return;

    const observer = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
            if (entry.isIntersecting) {
                const idx = entry.target.dataset.catIndex;
                pills.forEach((p) => {
                    const isMatch = p.dataset.catIndex === idx;
                    p.classList.toggle('active', isMatch);
                    if (isMatch) {
                        p.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
                    }
                });
            }
        });
    }, { rootMargin: '-60px 0px -70% 0px', threshold: 0 });

    titles.forEach((title) => observer.observe(title));
}

function renderMenu() {
    const list = $('menu-list');
    const nav = $('menu-cat-nav');
    let currentCat = '';
    let html = '';
    let navHtml = '';
    let catIdx = 0;

    const SHORT_CAT_LABELS = {
        'MÓN ĐẶC BIỆT / ĐỒ TRỘN': 'Cơm / Mỳ',
        'MÓN ĂN KÈM / ĐỒ HẤP': 'Hấp / Cháo',
        'MÓN THÊM': 'Món thêm',
        'NƯỚC UỐNG (DRINKING WATER)': 'Nước uống',
        'BEER MENU': 'Bia'
    };

    menu.forEach(item => {
        if (item.cat !== currentCat) {
            currentCat = item.cat;
            catIdx++;
            const shortLabel = SHORT_CAT_LABELS[currentCat] || currentCat;
            html += `<div class="category-title" id="menu-cat-${catIdx}" data-cat-index="${catIdx}">${escapeHtml(currentCat)}</div>`;
            navHtml += `<button type="button" class="cat-pill${catIdx === 1 ? ' active' : ''}" data-cat-target="menu-cat-${catIdx}" data-cat-index="${catIdx}">${escapeHtml(shortLabel)}</button>`;
        }
        html += `<div class="menu-item" id="row-${item.id}">
            <div><span class="item-name">${escapeHtml(item.name)}</span><span class="item-price">${item.price.toLocaleString('vi-VN')}đ</span></div>
            <div class="controls">
                <button type="button" class="btn-qty" data-item-id="${item.id}" data-delta="-1" aria-label="Giảm ${escapeHtml(item.name)}">-</button>
                <span class="qty-val" id="qty-${item.id}">0</span>
                <button type="button" class="btn-qty btn-plus" data-item-id="${item.id}" data-delta="1" aria-label="Tăng ${escapeHtml(item.name)}">+</button>
            </div>
        </div>`;
    });
    if (nav) nav.innerHTML = navHtml;
    list.innerHTML = html;
    setupCategoryNavObserver();
}

function updateFloatingCheckoutBtn() {
    const floatBtn = $('scroll-to-checkout');
    const checkoutBtn = $('btn-checkout');
    const menuArea = $('menu-area');
    if (!floatBtn || !checkoutBtn || !menuArea) return;

    const isMenuOpen = Boolean(currentTab && !data.locked[currentTab] && menuArea.style.display !== 'none');
    if (!isMenuOpen) {
        floatBtn.classList.add('hidden');
        return;
    }

    const rect = checkoutBtn.getBoundingClientRect();
    const isCheckoutVisible = rect.top < (window.innerHeight - 24) && rect.bottom > 0;
    floatBtn.classList.toggle('hidden', isCheckoutVisible);
}

window.addEventListener('scroll', updateFloatingCheckoutBtn, { passive: true });
window.addEventListener('resize', updateFloatingCheckoutBtn, { passive: true });

function updateOrderUI() {
    if (!currentTab) return;
    const locked = Boolean(data.locked[currentTab]);
    const orders = data.orders[currentTab] || {};
    let hasAnyItem = false;

    if (locked) {
        $('menu-area').style.display = 'none';
        $('bill-area').style.display = 'block';
        renderBill();
    } else {
        $('menu-area').style.display = 'block';
        $('bill-area').style.display = 'none';
        menu.forEach(item => {
            const q = Number(orders[item.id] || 0);
            if (q > 0) hasAnyItem = true;
            $(`qty-${item.id}`).innerText = q;
            $(`row-${item.id}`).classList.toggle('has-qty', q > 0);
        });
        const checkoutBtn = $('btn-checkout');
        if (checkoutBtn) {
            checkoutBtn.disabled = !hasAnyItem;
            checkoutBtn.classList.toggle('is-disabled', !hasAnyItem);
            checkoutBtn.setAttribute('aria-disabled', String(!hasAnyItem));
        }
    }
    updateFloatingCheckoutBtn();
}

function commitItemDeltaToFirebase(t, id, totalDelta) {
    if (!t || !totalDelta) return Promise.resolve();
    const itemRef = ref(db, `orders/${t}/${id}`);

    return enqueueTableWrite(t, () => {
        markLocalEcho(t);
        return trackedTransaction(itemRef, (currentVal) => {
            const curr = Number(currentVal || 0);
            const next = Math.max(0, curr + totalDelta);
            return next > 0 ? next : null;
        }, { context: `Cập nhật món Bàn ${t}` }).then((result) => {
            if (!result || !result.committed) return;
            const committedQty = result.snapshot ? Number(result.snapshot.val() || 0) : 0;

            if (committedQty > 0 && (!data.times || !data.times[t])) {
                const timeRef = ref(db, `times/${t}`);
                return trackedTransaction(timeRef, (currTime) => {
                    return currTime ? currTime : serverTimestamp();
                }, { context: `Bắt đầu giờ Bàn ${t}` });
            }

            if (committedQty === 0) {
                const ordersNow = data.orders[t] || {};
                const stillHasOtherItems = Object.entries(ordersNow).some(([k, v]) => Number(k) !== id && Number(v) > 0);
                if (!stillHasOtherItems && !data.locked[t]) {
                    return trackedSet(ref(db, `times/${t}`), null, { context: `Xóa giờ Bàn ${t}` });
                }
            }
        }).catch(() => {
            showToast('Lỗi đồng bộ món lên máy chủ!', 'error');
        });
    });
}

function flushPendingItemKey(key) {
    const timer = pendingItemTimers.get(key);
    if (timer) {
        clearTimeout(timer);
        pendingItemTimers.delete(key);
    }
    const entry = pendingItemDeltas.get(key);
    if (!entry) return Promise.resolve();
    pendingItemDeltas.delete(key);
    return commitItemDeltaToFirebase(entry.t, entry.id, entry.delta);
}

function flushPendingItemsForTable(t) {
    const tasks = [];
    for (const key of Array.from(pendingItemDeltas.keys())) {
        if (key.startsWith(`${t}:`)) {
            tasks.push(flushPendingItemKey(key));
        }
    }
    return Promise.all(tasks);
}

function flushAllPendingItems() {
    const tasks = [];
    for (const key of Array.from(pendingItemDeltas.keys())) {
        tasks.push(flushPendingItemKey(key));
    }
    return Promise.all(tasks);
}

function changeItem(id, delta) {
    if (!currentTab || data.locked[currentTab]) return;
    if (tableLockingSet.has(currentTab) || tablePayingSet.has(currentTab)) return;
    const t = currentTab;

    if (!data.orders[t]) data.orders[t] = {};
    const prevQty = Number(data.orders[t][id] || 0);
    const nextQty = Math.max(0, prevQty + delta);
    const appliedDelta = nextQty - prevQty;
    if (appliedDelta === 0) return;

    triggerHaptic(8);
    markLocalEcho(t);

    if (nextQty > 0) {
        data.orders[t][id] = nextQty;
    } else {
        delete data.orders[t][id];
        if (Object.keys(data.orders[t]).length === 0) {
            delete data.orders[t];
        }
    }

    const hasAnyNow = Boolean(data.orders[t] && Object.keys(data.orders[t]).length > 0);
    if (hasAnyNow && !data.times[t]) {
        data.times[t] = Date.now();
    } else if (!hasAnyNow && !data.locked[t]) {
        delete data.times[t];
    }

    renderTable(t);
    renderCrowdStatus();
    updateTableTimers();
    updateOrderUI();

    const key = `${t}:${id}`;
    const existing = pendingItemDeltas.get(key);
    if (existing) {
        existing.delta += appliedDelta;
    } else {
        pendingItemDeltas.set(key, { t, id, delta: appliedDelta, firstQueuedAt: Date.now() });
    }

    const oldTimer = pendingItemTimers.get(key);
    if (oldTimer) clearTimeout(oldTimer);
    pendingItemTimers.set(key, setTimeout(() => {
        flushPendingItemKey(key);
    }, 180));
}

// --- HÓA ĐƠN & DỊCH ĐA NGÔN NGỮ (LAZY LOAD DICT.JS) ---
async function loadDict() {
    if (!dictData) {
        const mod = await import('./dict.js');
        dictData = mod.dict;
    }
    return dictData;
}

const langFlags = {
    vi: '', en: '🇺🇸', fr: '🇫🇷', kr: '🇰🇷', jp: '🇯🇵',
    th: '🇹🇭', it: '🇮🇹', pt: '🇵🇹', es: '🇪🇸', cn: '🇨🇳',
    de: '🇩🇪', ru: '🇷🇺', be: '🇧🇪', hu: '🇭🇺', at: '🇦🇹',
    tw: '🇹🇼', sg: '🇸🇬', id: '🇮🇩', my: '🇲🇾', in: '🇮🇳',
    fi: '🇫🇮', nl: '🇳🇱', se: '🇸🇪', ph: '🇵🇭'
};

function setLang(lang) {
    currentBillLang = lang;
    if (isQrVisible) {
        setQrFlipped(false);
    }
    renderBill();
}

function playBillPaperPrintAnimation() {
    const shell = $('bill-flip-shell');
    const prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!shell || prefersReducedMotion) return;
    shell.classList.remove('is-printing');
    void shell.offsetWidth;
    shell.classList.add('is-printing');
    const onEnd = () => {
        shell.classList.remove('is-printing');
        shell.removeEventListener('animationend', onEnd);
    };
    shell.addEventListener('animationend', onEnd);
}

function buildDynamicVietQrUrl(amountVnd, tableId) {
    const cleanAmount = Math.max(0, Math.round(Number(amountVnd) || 0));
    if (cleanAmount <= 0) return VIETQR_CONFIG.staticFallbackSrc;

    const addInfo = encodeURIComponent(`Com Be Tram Ban ${tableId}`);
    const accountName = encodeURIComponent(VIETQR_CONFIG.accountName);
    return `https://img.vietqr.io/image/${VIETQR_CONFIG.bankBin}-${VIETQR_CONFIG.accountNo}-${VIETQR_CONFIG.template}.png?amount=${cleanAmount}&addInfo=${addInfo}&accountName=${accountName}`;
}

function setQrLoadingState(isLoading) {
    const box = $('qr-bill-box');
    if (box) box.classList.toggle('is-loading', isLoading);
}

function setQrFallbackNoteVisible(visible) {
    const note = $('qr-fallback-note');
    if (note) note.classList.toggle('hidden', !visible);
}

function updatePaymentQrForTotal(totalAmount, tableId) {
    const imgEl = $('payment-qr');
    if (!imgEl) return;

    const targetUrl = buildDynamicVietQrUrl(totalAmount, tableId);
    if (targetUrl === activeQrUrl && imgEl.getAttribute('src')) {
        return;
    }
    activeQrUrl = targetUrl;

    if (activeQrFetchController) {
        activeQrFetchController.abort();
        activeQrFetchController = null;
    }

    if (targetUrl === VIETQR_CONFIG.staticFallbackSrc) {
        setQrLoadingState(false);
        setQrFallbackNoteVisible(true);
        imgEl.src = VIETQR_CONFIG.staticFallbackSrc;
        return;
    }

    const cachedBlobUrl = qrBlobCache.get(targetUrl);
    if (cachedBlobUrl) {
        setQrLoadingState(false);
        setQrFallbackNoteVisible(false);
        imgEl.src = cachedBlobUrl;
        return;
    }

    setQrFallbackNoteVisible(false);
    setQrLoadingState(true);

    const controller = new AbortController();
    activeQrFetchController = controller;
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    fetch(targetUrl, { signal: controller.signal })
        .then((res) => {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.blob();
        })
        .then((blob) => {
            clearTimeout(timeoutId);
            if (activeQrFetchController === controller) activeQrFetchController = null;
            const blobUrl = URL.createObjectURL(blob);
            qrBlobCache.set(targetUrl, blobUrl);
            if (activeQrUrl === targetUrl) {
                imgEl.src = blobUrl;
                setQrLoadingState(false);
                setQrFallbackNoteVisible(false);
            }
        })
        .catch(() => {
            clearTimeout(timeoutId);
            if (activeQrFetchController === controller) activeQrFetchController = null;
            if (activeQrUrl === targetUrl) {
                imgEl.src = VIETQR_CONFIG.staticFallbackSrc;
                setQrLoadingState(false);
                setQrFallbackNoteVisible(true);
            }
        });
}

function setQrFlipped(flipped) {
    isQrVisible = Boolean(flipped);
    const shell = $('bill-flip-shell');
    const frontFace = $('bill-face-front');
    const backFace = $('bill-face-qr');
    const btn = $('btn-qr-toggle');
    const labelEl = $('btn-qr-label');
    const iconEl = $('btn-qr-icon');

    if (shell) shell.classList.toggle('is-flipped', isQrVisible);
    if (frontFace) frontFace.setAttribute('aria-hidden', String(isQrVisible));
    if (backFace) backFace.setAttribute('aria-hidden', String(!isQrVisible));
    if (btn) btn.classList.toggle('is-open', isQrVisible);
    if (labelEl) labelEl.textContent = isQrVisible ? 'QUAY LẠI BILL' : 'MÃ QR';
    if (iconEl) {
        iconEl.innerHTML = isQrVisible
            ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 3h14v18l-2.3-1.5L14.4 21 12 19.5 9.6 21l-2.3-1.5L5 21V3z"/><path d="M8.5 8h7M8.5 12h7M8.5 16h4.5"/></svg>'
            : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.2"/><rect x="14" y="3" width="7" height="7" rx="1.2"/><rect x="3" y="14" width="7" height="7" rx="1.2"/><path d="M14 14h3v3h-3zM20 14v3M14 20h3M20 20h1"/></svg>';
    }
}

function toggleQrCode() {
    triggerHaptic(8);
    setQrFlipped(!isQrVisible);
}

async function renderBill() {
    if (!currentTab) return;
    const orders = data.orders[currentTab] || {};
    let total = 0;

    let langDict = null;
    if (currentBillLang !== 'vi') {
        const allDict = await loadDict();
        langDict = allDict ? allDict[currentBillLang] : null;
    }

    const billAreaEl = $('bill-area');
    if (billAreaEl) {
        billAreaEl.setAttribute('data-bill-lang', currentBillLang || 'vi');
    }

    const rowsHtml = [];
    for (const id in orders) {
        const qty = Number(orders[id] || 0);
        const origItem = MENU_MAP.get(Number(id));
        if (origItem && qty > 0) {
            const sub = origItem.price * qty;
            total += sub;
            const displayName = (currentBillLang !== 'vi' && langDict && langDict[origItem.id]) ? langDict[origItem.id] : origItem.name;
            rowsHtml.push(`<div class="bill-row"><span class="bill-row-name">${escapeHtml(displayName)} <b>x${qty}</b></span><span class="bill-row-price">${sub.toLocaleString('vi-VN')}đ</span></div>`);
        }
    }

    $('bill-list').innerHTML = rowsHtml.join('');
    $('bill-total').innerText = total.toLocaleString('vi-VN');
    updatePaymentQrForTotal(total, currentTab);

    setQrFlipped(isQrVisible);

    const totalText = (currentBillLang !== 'vi' && langDict && langDict.total) ? langDict.total : 'TỔNG';
    $('txt-total-label').innerText = totalText;

    const flagEl = $('txt-lang-flag');
    if (langFlags[currentBillLang]) {
        flagEl.innerText = langFlags[currentBillLang];
        flagEl.style.display = 'inline-block';
    } else {
        flagEl.style.display = 'none';
    }

    document.querySelectorAll('#lang-grid .lang-btn').forEach(btn => {
        btn.classList.toggle('active-lang', btn.dataset.lang === currentBillLang);
    });
}

// --- CHỐT ĐƠN / MỞ LẠI / THANH TOÁN ---
async function lockBill() {
    if (!currentTab) return;
    const t = currentTab;
    if (tableLockingSet.has(t) || tablePayingSet.has(t)) return;

    const orders = data.orders[t] || {};
    const hasItems = Object.values(orders).some((q) => Number(q) > 0);
    if (!hasItems) {
        showToast('Bàn chưa có món nào để chốt đơn!', 'warn');
        return;
    }

    tableLockingSet.add(t);
    updateFbHealthDot();
    triggerHaptic(15);
    currentBillLang = 'vi';
    isQrVisible = false;

    try {
        await flushPendingItemsForTable(t);

        markLocalEcho(t);
        data.locked[t] = true;
        renderTable(t);
        renderCrowdStatus();
        updateOrderUI();
        playBillPaperPrintAnimation();

        await enqueueTableWrite(t, () => {
            markLocalEcho(t);
            return trackedSet(ref(db, `locked/${t}`), true, { context: `Chốt đơn Bàn ${t}` });
        });
    } catch (_) {
        showToast('Lỗi kết nối khi chốt đơn!', 'error');
    } finally {
        tableLockingSet.delete(t);
        updateFbHealthDot();
    }
}

async function unlockBill() {
    if (!currentTab) return;
    const t = currentTab;
    if (tableLockingSet.has(t) || tablePayingSet.has(t)) return;

    triggerHaptic(10);
    isQrVisible = false;
    markLocalEcho(t);
    delete data.locked[t];
    renderTable(t);
    renderCrowdStatus();
    updateOrderUI();

    enqueueTableWrite(t, () => {
        markLocalEcho(t);
        return trackedSet(ref(db, `locked/${t}`), null, { context: `Gọi thêm món Bàn ${t}` }).catch(() => {
            showToast('Lỗi mở lại đơn hàng!', 'error');
        });
    });
}

async function payBill() {
    if (!currentTab) return;
    const t = currentTab;
    if (tablePayingSet.has(t)) return;

    const orders = data.orders[t] || {};
    let total = 0;
    for (const id in orders) {
        const item = MENU_MAP.get(Number(id));
        if (item) total += item.price * Number(orders[id] || 0);
    }

    const ok = await showConfirmModal({
        title: `Thanh toán ${getTableName(t)}`,
        message: `Xác nhận đã thu đủ ${total.toLocaleString('vi-VN')}đ và làm trống bàn này?`,
        confirmText: 'Đã thu tiền',
        cancelText: 'Chưa thu',
        confirmColor: 'var(--red)'
    });
    if (!ok) return;

    tablePayingSet.add(t);
    updateFbHealthDot();
    const payBtn = $('btn-pay-confirm');
    if (payBtn) payBtn.disabled = true;

    try {
        await flushPendingItemsForTable(t);

        playPaySound();
        triggerHaptic([20, 40, 20]);

        const shell = $('bill-flip-shell');
        const prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (shell && !prefersReducedMotion && $('bill-area')?.style.display !== 'none') {
            shell.classList.remove('is-printing', 'is-tearing');
            void shell.offsetWidth;
            shell.classList.add('is-tearing');
            await new Promise((resolve) => setTimeout(resolve, 360));
            shell.classList.remove('is-tearing');
        }

        isQrVisible = false;
        markLocalEcho(t);
        delete data.orders[t];
        delete data.locked[t];
        delete data.times[t];
        prevTableStates[t] = null;

        currentTab = null;
        $('order-section').style.display = 'none';
        updateFloatingCheckoutBtn();
        renderTable(t);
        renderCrowdStatus();
        updateTableTimers();
        sendPresenceState({ table: 0 }, true);
        scheduleRenderRemoteCursors(true);

        await enqueueTableWrite(t, () => {
            markLocalEcho(t);
            return trackedUpdate(ref(db), {
                [`orders/${t}`]: null,
                [`locked/${t}`]: null,
                [`times/${t}`]: null
            }, { context: `Thanh toán Bàn ${t}` });
        });
        showToast(`Đã thanh toán ${getTableName(t)}!`);
    } catch (_) {
        showToast('Lỗi xóa dữ liệu bàn trên server!', 'error');
    } finally {
        tablePayingSet.delete(t);
        updateFbHealthDot();
        if (payBtn) payBtn.disabled = false;
    }
}

// --- EVENT DELEGATION TOÀN CỤC ---
document.addEventListener('pointermove', (e) => {
    const card = e.target.closest('.table-card');
    if (card && card.dataset.table) {
        handleLocalTablePointer(Number(card.dataset.table), e.clientX, e.clientY, false);
    }
}, { passive: true });

document.addEventListener('click', (e) => {
    const tableCard = e.target.closest('.table-card');
    if (tableCard && tableCard.dataset.table) {
        const tId = Number(tableCard.dataset.table);
        handleLocalTablePointer(tId, e.clientX, e.clientY, true);
        selectTable(tId);
        return;
    }

    const qtyBtn = e.target.closest('.btn-qty');
    if (qtyBtn) {
        changeItem(Number(qtyBtn.dataset.itemId), Number(qtyBtn.dataset.delta));
        return;
    }

    const langBtn = e.target.closest('.lang-btn');
    if (langBtn) {
        if (langBtn.dataset.menuLang) {
            setGuestMenuLang(langBtn.dataset.menuLang);
        } else if (langBtn.dataset.lang) {
            setLang(langBtn.dataset.lang);
        }
        return;
    }

    const catPill = e.target.closest('.cat-pill');
    if (catPill) {
        if (catPill.dataset.guestCatTarget) {
            const targetEl = $(catPill.dataset.guestCatTarget);
            if (targetEl) {
                targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
        } else if (catPill.dataset.catTarget) {
            const targetEl = $(catPill.dataset.catTarget);
            if (targetEl) {
                targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
        }
        return;
    }

    const actionEl = e.target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    if (action === 'toggle-menu-view') toggleMenuView();
    else if (action === 'close-menu-view') toggleMenuView(false);
    else if (action === 'toggle-sound') toggleSound();
    else if (action === 'toggle-dark') toggleDarkMode();
    else if (action === 'open-fb-inspector') openFbInspector();
    else if (action === 'lock-bill') lockBill();
    else if (action === 'unlock-bill') unlockBill();
    else if (action === 'pay-bill') payBill();
    else if (action === 'toggle-qr') toggleQrCode();
    else if (action === 'scroll-checkout') {
        const btn = $('btn-checkout');
        if (btn) btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
});

// --- ĐÓNG BẢNG THÔNG SỐ FIREBASE ---
$('fb-inspector-close')?.addEventListener('click', closeFbInspector);
$('fb-inspector-backdrop')?.addEventListener('click', (e) => {
    if (e.target === $('fb-inspector-backdrop')) closeFbInspector();
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isFbInspectorOpen()) {
        closeFbInspector();
    } else if (e.key === 'Escape' && isMenuViewOpen) {
        toggleMenuView(false);
    }
});

// --- ĐO TỐC ĐỘ MỞ TRANG ---
function measureLoadSpeed() {
    setTimeout(() => {
        const nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
        let loadTime = nav ? Math.round(nav.domContentLoadedEventEnd) : 0;
        if (!loadTime || loadTime <= 0) {
            loadTime = Math.round(performance.now());
        }
        const el = $('load-speed-val');
        if (el) el.innerText = `${loadTime} ms`;
    }, 50);
}

// --- KHỞI CHẠY ỨNG DỤNG ---
initTheme();
updateSoundIcon();
renderMenu();
runPaperFlipIntro();
setInterval(runClock, 1000);
setInterval(updateTableTimers, 15000);
fetchWeather();
fetchMarketPrices();
setInterval(fetchWeather, 10 * 60 * 1000);
setInterval(fetchMarketPrices, 5 * 60 * 1000);
measureLoadSpeed();

document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        flushAllPendingItems();
    } else {
        updateTableTimers();
        fetchWeather();
        fetchMarketPrices();
    }
});

window.addEventListener('beforeunload', () => {
    flushAllPendingItems();
});
