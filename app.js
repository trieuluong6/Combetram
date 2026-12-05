import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-app.js";
import { getDatabase, ref, set, update, onValue, remove, onDisconnect, runTransaction, serverTimestamp } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-database.js";
import { menuData } from "./menu.js";

const firebaseConfig = {
    databaseURL: "https://combetram-default-rtdb.asia-southeast1.firebasedatabase.app"
};
const app = initializeApp(firebaseConfig);
const db = getDatabase(app);

let serverTimeOffset = 0;
function getServerNow() {
    return Date.now() + serverTimeOffset;
}

const fbPerfStats = {
    downBytes: 0,
    upBytes: 0,
    salesDownBytes: 0,
    salesUpBytes: 0,
    salesReads: 0,
    salesWrites: 0,
    rtDownBytes: 0,
    rtUpBytes: 0,
    rtReads: 0,
    rtWrites: 0,
    lastDirectRttMs: null,
    avgDirectRttMs: null,
    lastTxRttMs: null,
    avgTxRttMs: null,
    disconnectCount: 0,
    hasConnectedOnce: false,
    errors: [],
    longTaskCount: 0,
    maxLongTaskMs: 0,
    cpuLagMs: 0
};
let fbInspectorOpen = false;
let fbInspectorTimer = null;

function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0B';
    if (bytes < 1024) return `${Math.round(bytes)}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}

function estimatePayloadBytes(val) {
    if (val === null || val === undefined) return 4;
    try {
        const str = JSON.stringify(val);
        return str ? new TextEncoder().encode(str).length : 4;
    } catch (_) {
        return 64;
    }
}

let netRenderScheduled = false;
function scheduleNetStatsRender() {
    if (netRenderScheduled) return;
    netRenderScheduled = true;
    requestAnimationFrame(() => {
        netRenderScheduled = false;
        const downEl = document.getElementById('net-down-val');
        const upEl = document.getElementById('net-up-val');
        if (downEl) downEl.textContent = `↓${formatBytes(fbPerfStats.downBytes)}`;
        if (upEl) upEl.textContent = `↑${formatBytes(fbPerfStats.upBytes)}`;
        updateFbHealthDot();
    });
}

function recordFirebaseRead(channel, val) {
    const bytes = estimatePayloadBytes(val);
    fbPerfStats.downBytes += bytes;
    if (channel === 'rt') {
        fbPerfStats.rtDownBytes += bytes;
        fbPerfStats.rtReads++;
    } else {
        fbPerfStats.salesDownBytes += bytes;
        fbPerfStats.salesReads++;
    }
    scheduleNetStatsRender();
}

function recordFirebaseWrite(channel, val, rttMs = null) {
    const bytes = estimatePayloadBytes(val);
    fbPerfStats.upBytes += bytes;
    if (channel === 'rt') {
        fbPerfStats.rtUpBytes += bytes;
        fbPerfStats.rtWrites++;
    } else {
        fbPerfStats.salesUpBytes += bytes;
        fbPerfStats.salesWrites++;
    }
    if (typeof rttMs === 'number' && Number.isFinite(rttMs) && rttMs >= 0) {
        if (channel === 'tx') {
            fbPerfStats.lastTxRttMs = Math.round(rttMs);
            fbPerfStats.avgTxRttMs = fbPerfStats.avgTxRttMs === null
                ? Math.round(rttMs)
                : Math.round(fbPerfStats.avgTxRttMs * 0.7 + rttMs * 0.3);
        } else {
            fbPerfStats.lastDirectRttMs = Math.round(rttMs);
            fbPerfStats.avgDirectRttMs = fbPerfStats.avgDirectRttMs === null
                ? Math.round(rttMs)
                : Math.round(fbPerfStats.avgDirectRttMs * 0.7 + rttMs * 0.3);
        }
    }
    scheduleNetStatsRender();
}

function recordFirebaseError(context, err) {
    const d = new Date();
    const timeStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
    const rawMsg = (err && (err.code || err.message)) ? `${err.code ? `[${err.code}] ` : ''}${err.message || ''}` : String(err || 'Lỗi không xác định');
    fbPerfStats.errors.unshift({
        time: timeStr,
        context,
        message: rawMsg.slice(0, 140)
    });
    if (fbPerfStats.errors.length > 6) fbPerfStats.errors.length = 6;
    updateFbHealthDot();
    if (fbInspectorOpen) renderFirebaseInspector();
}

let trackedOpsCount = 0;
let earliestOpStartedAt = 0;

function beginTrackedOp() {
    trackedOpsCount++;
    if (earliestOpStartedAt === 0) earliestOpStartedAt = Date.now();
    updateFbHealthDot();
}

function endTrackedOp() {
    trackedOpsCount = Math.max(0, trackedOpsCount - 1);
    if (trackedOpsCount === 0) earliestOpStartedAt = 0;
    updateFbHealthDot();
}

function trackedSet(dbRef, val, channel = 'sales') {
    const t0 = performance.now();
    beginTrackedOp();
    return set(dbRef, val).then((res) => {
        endTrackedOp();
        recordFirebaseWrite(channel, val, performance.now() - t0);
        return res;
    }).catch((err) => {
        endTrackedOp();
        recordFirebaseError(`set(${dbRef.key || 'node'})`, err);
        throw err;
    });
}

function trackedUpdate(dbRef, val, channel = 'sales') {
    const t0 = performance.now();
    beginTrackedOp();
    return update(dbRef, val).then((res) => {
        endTrackedOp();
        recordFirebaseWrite(channel, val, performance.now() - t0);
        return res;
    }).catch((err) => {
        endTrackedOp();
        recordFirebaseError(`update(${dbRef.key || 'node'})`, err);
        throw err;
    });
}

function trackedRemove(dbRef, channel = 'sales') {
    const t0 = performance.now();
    beginTrackedOp();
    return remove(dbRef).then((res) => {
        endTrackedOp();
        recordFirebaseWrite(channel, null, performance.now() - t0);
        return res;
    }).catch((err) => {
        endTrackedOp();
        recordFirebaseError(`remove(${dbRef.key || 'node'})`, err);
        throw err;
    });
}

function trackedTransaction(dbRef, updateFn) {
    const t0 = performance.now();
    let finalVal = null;
    beginTrackedOp();
    return runTransaction(dbRef, (current) => {
        finalVal = updateFn(current);
        return finalVal;
    }).then((res) => {
        endTrackedOp();
        recordFirebaseWrite('tx', finalVal, performance.now() - t0);
        return res;
    }).catch((err) => {
        endTrackedOp();
        recordFirebaseError(`tx(${dbRef.key || 'node'})`, err);
        throw err;
    });
}

function measurePageLoadSpeed() {
    const el = document.getElementById('load-speed-val');
    if (!el) return;
    const renderSpeed = () => {
        let ms = 0;
        const navEntries = performance.getEntriesByType && performance.getEntriesByType('navigation');
        if (navEntries && navEntries.length > 0) {
            const nav = navEntries[0];
            ms = nav.domContentLoadedEventEnd > 0
                ? nav.domContentLoadedEventEnd
                : (nav.responseEnd > 0 ? nav.responseEnd : performance.now());
        } else {
            ms = performance.now();
        }
        ms = Math.max(1, Math.round(ms));
        el.textContent = ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms} ms`;
    };
    if (document.readyState === 'complete') {
        renderSpeed();
    } else {
        window.addEventListener('load', () => setTimeout(renderSpeed, 0), { once: true });
    }
}
measurePageLoadSpeed();

if (typeof PerformanceObserver !== 'undefined') {
    try {
        const longTaskObserver = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
                fbPerfStats.longTaskCount++;
                if (entry.duration > fbPerfStats.maxLongTaskMs) {
                    fbPerfStats.maxLongTaskMs = Math.round(entry.duration);
                }
            }
        });
        longTaskObserver.observe({ entryTypes: ['longtask'] });
    } catch (_) {}
}

let lastHeartbeatTick = performance.now();
setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, Math.round(now - lastHeartbeatTick - 1000));
    fbPerfStats.cpuLagMs = lag;
    lastHeartbeatTick = now;
}, 1000);

function getQueueHealthSummary() {
    let pendingItems = 0;
    let inFlightItems = 0;
    let oldestWaitMs = 0;
    const now = Date.now();
    const perTable = [];

    for (let t = 1; t <= 9; t++) {
        const pMap = pendingDeltas[t] || {};
        const fMap = inFlightDeltas[t] || {};
        let tPending = 0;
        let tFlight = 0;
        for (const k in pMap) { if (pMap[k] !== 0) tPending++; }
        for (const k in fMap) { if (fMap[k] !== 0) tFlight++; }
        if (tPending > 0 || tFlight > 0) {
            pendingItems += tPending;
            inFlightItems += tFlight;
            const waitStart = tableSyncSince[t] || now;
            oldestWaitMs = Math.max(oldestWaitMs, now - waitStart);
            perTable.push(`B${t}(${tPending + tFlight})`);
        }
    }

    if (trackedOpsCount > 0 && earliestOpStartedAt > 0) {
        oldestWaitMs = Math.max(oldestWaitMs, now - earliestOpStartedAt);
    }

    let echoCount = 0;
    for (let t = 1; t <= 9; t++) {
        const gMap = localWriteGuards[t] || {};
        for (const k in gMap) {
            if (gMap[k] && gMap[k].expiresAt > now) echoCount++;
        }
    }

    let lockGuardCount = 0;
    for (let t = 1; t <= 9; t++) {
        if (localLockGuards[t] && localLockGuards[t].expiresAt > now) lockGuardCount++;
    }

    const totalQueued = pendingItems + inFlightItems + trackedOpsCount;
    let severity = 'ok';
    if (!isFirebaseConnected && (totalQueued > 0 || fbPerfStats.hasConnectedOnce)) {
        severity = 'bad';
    } else if (oldestWaitMs > 5000 || totalQueued >= 8 || fbPerfStats.errors.length > 0) {
        severity = 'bad';
    } else if (totalQueued > 0 || (fbPerfStats.lastTxRttMs !== null && fbPerfStats.lastTxRttMs > 900)) {
        severity = 'warn';
    }

    return {
        pendingItems,
        inFlightItems,
        trackedOpsCount,
        totalQueued,
        oldestWaitSec: (oldestWaitMs / 1000).toFixed(1),
        perTableText: perTable.length > 0 ? perTable.join(', ') : 'Trống',
        echoCount,
        lockGuardCount,
        payingCount: payingTables.size,
        initDoneCount: Object.values(initialSyncDone).filter(Boolean).length,
        severity
    };
}

function updateFbHealthDot() {
    const q = getQueueHealthSummary();
    const dot = document.getElementById('fb-health-dot');
    const headerDot = document.getElementById('fbi-header-dot');
    [dot, headerDot].forEach((el) => {
        if (!el) return;
        el.classList.remove('is-ok', 'is-warn', 'is-bad');
        el.classList.add(`is-${q.severity}`);
    });
}

function setFbiValue(id, text, state = '') {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    el.classList.remove('is-warn', 'is-bad');
    if (state === 'warn' || state === 'bad') el.classList.add(`is-${state}`);
}

function setFbiPill(id, text, state = 'ok') {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    el.classList.remove('is-ok', 'is-warn', 'is-bad');
    el.classList.add(`is-${state}`);
}

function renderFirebaseInspector() {
    if (!fbInspectorOpen) return;
    const q = getQueueHealthSummary();

    if (q.severity === 'bad') {
        setFbiPill('fbi-queue-badge', !isFirebaseConnected ? 'Mất mạng' : 'Cảnh báo', 'bad');
    } else if (q.severity === 'warn') {
        setFbiPill('fbi-queue-badge', 'Đang đồng bộ', 'warn');
    } else {
        setFbiPill('fbi-queue-badge', 'An toàn', 'ok');
    }

    setFbiValue(
        'fbi-queue-total',
        q.totalQueued === 0 ? '0 tác vụ (Đã lên hết)' : `${q.totalQueued} tác vụ (${q.perTableText})`,
        q.totalQueued >= 8 ? 'bad' : (q.totalQueued > 0 ? 'warn' : '')
    );
    setFbiValue(
        'fbi-queue-detail',
        `${q.pendingItems} chờ gửi · ${q.inFlightItems} tx · ${q.trackedOpsCount} lệnh`
    );
    setFbiValue(
        'fbi-echo-buffer',
        `${q.echoCount} món đang khóa dội ngược`
    );
    setFbiValue(
        'fbi-lock-guards',
        (q.lockGuardCount === 0 && q.payingCount === 0)
            ? 'Không có khóa'
            : `${q.lockGuardCount} khóa bill · ${q.payingCount} đang thu tiền`,
        q.payingCount > 0 ? 'warn' : ''
    );
    setFbiValue(
        'fbi-queue-init-oldest',
        `Gốc: ${q.initDoneCount}/3 nhánh · Treo: ${q.oldestWaitSec}s`,
        Number(q.oldestWaitSec) > 5 ? 'bad' : (Number(q.oldestWaitSec) > 1.5 ? 'warn' : '')
    );

    setFbiPill('fbi-conn-pill', isFirebaseConnected ? 'Online' : 'Offline', isFirebaseConnected ? 'ok' : 'bad');
    const directText = fbPerfStats.lastDirectRttMs === null
        ? 'Chưa đo (chờ ghi)'
        : `${fbPerfStats.lastDirectRttMs} ms (TB: ${fbPerfStats.avgDirectRttMs} ms)`;
    setFbiValue(
        'fbi-direct-rtt',
        directText,
        fbPerfStats.lastDirectRttMs > 1200 ? 'bad' : (fbPerfStats.lastDirectRttMs > 500 ? 'warn' : '')
    );

    const txText = fbPerfStats.lastTxRttMs === null
        ? 'Chưa đo (chờ bấm món)'
        : `${fbPerfStats.lastTxRttMs} ms (TB: ${fbPerfStats.avgTxRttMs} ms)`;
    setFbiValue(
        'fbi-tx-rtt',
        txText,
        fbPerfStats.lastTxRttMs > 1500 ? 'bad' : (fbPerfStats.lastTxRttMs > 700 ? 'warn' : '')
    );

    const offsetSign = serverTimeOffset >= 0 ? '+' : '';
    setFbiValue(
        'fbi-link-meta',
        `Rớt: ${fbPerfStats.disconnectCount} lần · Lệch: ${offsetSign}${Math.round(serverTimeOffset)} ms`,
        fbPerfStats.disconnectCount > 0 ? 'warn' : ''
    );

    const navEntries = performance.getEntriesByType && performance.getEntriesByType('navigation');
    if (navEntries && navEntries.length > 0) {
        const nav = navEntries[0];
        const ttfb = Math.max(0, Math.round(nav.responseStart - nav.requestStart));
        const domReady = Math.max(0, Math.round(nav.domContentLoadedEventEnd));
        setFbiValue('fbi-nav-timing', `TTFB ${ttfb} ms · DOM ${domReady} ms`);
    } else {
        setFbiValue('fbi-nav-timing', 'Không hỗ trợ');
    }

    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (conn) {
        const netType = (conn.effectiveType || 'unknown').toUpperCase();
        const rtt = typeof conn.rtt === 'number' ? `${conn.rtt}ms` : '--';
        const dl = typeof conn.downlink === 'number' ? `${conn.downlink}Mbps` : '--';
        setFbiValue('fbi-net-info', `${netType} · RTT ${rtt} · ${dl}`);
    } else {
        setFbiValue('fbi-net-info', navigator.onLine ? 'Trực tuyến (Browser API ẩn)' : 'Ngoại tuyến');
    }

    setFbiValue(
        'fbi-sales-traffic',
        `↓${formatBytes(fbPerfStats.salesDownBytes)} / ↑${formatBytes(fbPerfStats.salesUpBytes)} · ${fbPerfStats.salesReads}R/${fbPerfStats.salesWrites}W`
    );
    setFbiValue(
        'fbi-rt-traffic',
        `↓${formatBytes(fbPerfStats.rtDownBytes)} / ↑${formatBytes(fbPerfStats.rtUpBytes)} · ${fbPerfStats.rtReads}R/${fbPerfStats.rtWrites}W`
    );
    const totalSessionNodes = Object.keys(latestSessionsMap).length;
    const activeOnline = Number(document.getElementById('online-val')?.textContent || '1');
    setFbiValue(
        'fbi-session-health',
        `${activeOnline} đang mở / ${totalSessionNodes} node trên DB`,
        totalSessionNodes > activeOnline + 3 ? 'warn' : ''
    );

    const mem = performance.memory;
    let ramText = 'Safari/Mobile ẩn API RAM';
    let ramState = '';
    if (mem && mem.usedJSHeapSize) {
        const usedMb = (mem.usedJSHeapSize / (1024 * 1024)).toFixed(1);
        const limitMb = Math.round(mem.jsHeapSizeLimit / (1024 * 1024));
        const pct = Math.round((mem.usedJSHeapSize / mem.jsHeapSizeLimit) * 100);
        ramText = `${usedMb} MB / ${limitMb} MB (${pct}%)`;
        if (pct > 80) ramState = 'bad';
        else if (pct > 60) ramState = 'warn';
    }
    setFbiValue('fbi-ram-usage', ramText, ramState);

    const cores = navigator.hardwareConcurrency ? `${navigator.hardwareConcurrency} nhân` : 'CPU';
    const lagState = fbPerfStats.cpuLagMs > 250 ? 'bad' : (fbPerfStats.cpuLagMs > 80 ? 'warn' : '');
    setFbiValue('fbi-cpu-load', `${cores} · Trễ luồng: ${fbPerfStats.cpuLagMs} ms`, lagState);

    const ltState = fbPerfStats.longTaskCount > 15 ? 'warn' : '';
    setFbiValue(
        'fbi-long-tasks',
        fbPerfStats.longTaskCount === 0
            ? '0 lần (Không giật khung)'
            : `${fbPerfStats.longTaskCount} lần (Đỉnh: ${fbPerfStats.maxLongTaskMs} ms)`,
        ltState
    );

    const overallPerfBad = ramState === 'bad' || lagState === 'bad';
    const overallPerfWarn = ramState === 'warn' || lagState === 'warn' || ltState === 'warn';
    setFbiPill(
        'fbi-perf-badge',
        overallPerfBad ? 'Quá tải' : (overallPerfWarn ? 'Hơi nặng' : 'Mượt'),
        overallPerfBad ? 'bad' : (overallPerfWarn ? 'warn' : 'ok')
    );

    setFbiValue('fbi-error-count', `${fbPerfStats.errors.length} lỗi`, fbPerfStats.errors.length > 0 ? 'bad' : '');
    const errListEl = document.getElementById('fbi-error-list');
    if (errListEl) {
        if (fbPerfStats.errors.length === 0) {
            errListEl.innerHTML = '<div class="fbi-error-empty">Chưa ghi nhận lỗi trong phiên này</div>';
        } else {
            errListEl.innerHTML = fbPerfStats.errors.map((e) => (
                `<div class="fbi-error-item"><span class="fbi-error-time">[${escapeHtml(e.time)}]</span><strong>${escapeHtml(e.context)}:</strong> ${escapeHtml(e.message)}</div>`
            )).join('');
        }
    }
}

function openFirebaseInspector() {
    const backdrop = document.getElementById('fb-inspector-backdrop');
    if (!backdrop) return;
    triggerHaptic('nav');
    fbInspectorOpen = true;
    backdrop.classList.remove('hidden');
    renderFirebaseInspector();
    if (fbInspectorTimer) clearInterval(fbInspectorTimer);
    fbInspectorTimer = setInterval(renderFirebaseInspector, 1000);
}

function closeFirebaseInspector() {
    const backdrop = document.getElementById('fb-inspector-backdrop');
    fbInspectorOpen = false;
    if (fbInspectorTimer) {
        clearInterval(fbInspectorTimer);
        fbInspectorTimer = null;
    }
    if (backdrop) backdrop.classList.add('hidden');
}

function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function showToast(message, type = 'info', duration = 3000) {
    const container = document.getElementById('app-toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `app-toast toast-${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('show'));
    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 220);
    }, duration);
}

let activeModalResolver = null;
function showConfirmModal(title, message, confirmText = 'Xác nhận', isDanger = true) {
    const backdrop = document.getElementById('app-modal-backdrop');
    const titleEl = document.getElementById('app-modal-title');
    const msgEl = document.getElementById('app-modal-message');
    const confirmBtn = document.getElementById('app-modal-confirm');
    const cancelBtn = document.getElementById('app-modal-cancel');

    if (!backdrop || !titleEl || !msgEl || !confirmBtn || !cancelBtn) {
        return Promise.resolve(false);
    }

    if (activeModalResolver) {
        activeModalResolver(false);
        activeModalResolver = null;
    }

    titleEl.textContent = title;
    msgEl.textContent = message;
    confirmBtn.textContent = confirmText;
    confirmBtn.style.background = isDanger ? 'var(--primary-red)' : 'var(--success-green)';
    backdrop.classList.remove('hidden');
    confirmBtn.focus();

    return new Promise((resolve) => {
        activeModalResolver = resolve;
    });
}

function closeAppModal(result) {
    const backdrop = document.getElementById('app-modal-backdrop');
    if (backdrop) backdrop.classList.add('hidden');
    if (activeModalResolver) {
        const resolve = activeModalResolver;
        activeModalResolver = null;
        resolve(result);
    }
}

document.addEventListener('DOMContentLoaded', () => {
    const confirmBtn = document.getElementById('app-modal-confirm');
    const cancelBtn = document.getElementById('app-modal-cancel');
    const backdrop = document.getElementById('app-modal-backdrop');
    const fbiCloseBtn = document.getElementById('fb-inspector-close');
    const fbiBackdrop = document.getElementById('fb-inspector-backdrop');

    if (confirmBtn) confirmBtn.addEventListener('click', () => closeAppModal(true));
    if (cancelBtn) cancelBtn.addEventListener('click', () => closeAppModal(false));
    if (backdrop) {
        backdrop.addEventListener('click', (e) => {
            if (e.target === backdrop) closeAppModal(false);
        });
    }
    if (fbiCloseBtn) fbiCloseBtn.addEventListener('click', closeFirebaseInspector);
    if (fbiBackdrop) {
        fbiBackdrop.addEventListener('click', (e) => {
            if (e.target === fbiBackdrop) closeFirebaseInspector();
        });
    }

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            if (fbInspectorOpen) {
                e.preventDefault();
                closeFirebaseInspector();
                return;
            }
            if (activeModalResolver) {
                e.preventDefault();
                closeAppModal(false);
                return;
            }
            if (isCatalogOpen) {
                e.preventDefault();
                closeCatalog();
            }
        }
    });
});

let soundEnabled = true;
try {
    soundEnabled = localStorage.getItem('soundEnabled') !== 'false';
} catch (_) {}

let sharedAudioCtx = null;

function getAudioContext() {
    if (!soundEnabled) return null;
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        if (!sharedAudioCtx) {
            sharedAudioCtx = new AudioCtx();
        }
        if (sharedAudioCtx.state === 'suspended') {
            sharedAudioCtx.resume().catch(() => {});
        }
        return sharedAudioCtx;
    } catch (_) {
        return null;
    }
}

function updateSoundToggleUI() {
    const btn = document.getElementById('sound-toggle');
    if (!btn) return;
    btn.textContent = soundEnabled ? '🔊' : '🔇';
    btn.classList.toggle('sound-muted', !soundEnabled);
    btn.setAttribute('aria-pressed', String(soundEnabled));
}

function toggleSound() {
    soundEnabled = !soundEnabled;
    try {
        localStorage.setItem('soundEnabled', String(soundEnabled));
    } catch (_) {}
    updateSoundToggleUI();
    if (soundEnabled) {
        playUiSound('nav');
        showToast('Đã bật âm thanh thao tác', 'info', 1800);
    } else {
        showToast('Đã tắt âm thanh', 'info', 1800);
    }
}

function playUiSound(type = 'tap') {
    const ctx = getAudioContext();
    if (!ctx) return;
    try {
        const now = ctx.currentTime;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);

        if (type === 'plus') {
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(560, now);
            osc.frequency.exponentialRampToValueAtTime(840, now + 0.055);
            gain.gain.setValueAtTime(0.001, now);
            gain.gain.linearRampToValueAtTime(0.09, now + 0.01);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.07);
            osc.start(now);
            osc.stop(now + 0.075);
        } else if (type === 'minus') {
            osc.type = 'sine';
            osc.frequency.setValueAtTime(480, now);
            osc.frequency.exponentialRampToValueAtTime(300, now + 0.06);
            gain.gain.setValueAtTime(0.001, now);
            gain.gain.linearRampToValueAtTime(0.08, now + 0.01);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.07);
            osc.start(now);
            osc.stop(now + 0.075);
        } else if (type === 'lock') {
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(523.25, now);
            osc.frequency.setValueAtTime(659.25, now + 0.055);
            gain.gain.setValueAtTime(0.001, now);
            gain.gain.linearRampToValueAtTime(0.11, now + 0.012);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
            osc.start(now);
            osc.stop(now + 0.15);
        } else if (type === 'pay') {
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(523.25, now);
            osc.frequency.setValueAtTime(659.25, now + 0.07);
            osc.frequency.setValueAtTime(783.99, now + 0.14);
            gain.gain.setValueAtTime(0.001, now);
            gain.gain.linearRampToValueAtTime(0.12, now + 0.015);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.26);
            osc.start(now);
            osc.stop(now + 0.27);
        } else if (type === 'flip') {
            osc.type = 'sine';
            osc.frequency.setValueAtTime(360, now);
            osc.frequency.exponentialRampToValueAtTime(620, now + 0.085);
            gain.gain.setValueAtTime(0.001, now);
            gain.gain.linearRampToValueAtTime(0.075, now + 0.015);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.095);
            osc.start(now);
            osc.stop(now + 0.1);
        } else {
            osc.type = 'sine';
            osc.frequency.setValueAtTime(420, now);
            osc.frequency.exponentialRampToValueAtTime(500, now + 0.04);
            gain.gain.setValueAtTime(0.001, now);
            gain.gain.linearRampToValueAtTime(0.06, now + 0.008);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.05);
            osc.start(now);
            osc.stop(now + 0.055);
        }
    } catch (_) {}
}

function triggerHaptic(type = 'tap') {
    playUiSound(type);
    if (!navigator.vibrate) return;
    try {
        if (type === 'plus' || type === 'minus') navigator.vibrate(10);
        else if (type === 'lock') navigator.vibrate([15, 25, 15]);
        else if (type === 'pay') navigator.vibrate([25, 35, 35]);
        else navigator.vibrate(8);
    } catch (_) {}
}

function runPaperFlipEntrance() {
    const root = document.documentElement;
    const overlay = document.getElementById('paper-flip-overlay');
    const clearPending = () => {
        root.classList.remove('paper-flip-pending');
        if (window.__paperFlipFailsafe) {
            clearTimeout(window.__paperFlipFailsafe);
            window.__paperFlipFailsafe = null;
        }
    };

    if (!overlay || (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)) {
        clearPending();
        return;
    }

    const headerUnits = [
        document.getElementById('weather-hub'),
        document.getElementById('presence-count'),
        document.getElementById('sound-toggle'),
        document.getElementById('dark-toggle'),
        document.getElementById('load-speed-widget'),
        document.getElementById('crowd-status'),
        document.querySelector('.header-title'),
        document.getElementById('net-speed-widget'),
        document.getElementById('btc-ticker'),
        document.getElementById('oil-ticker'),
        ...document.querySelectorAll('.flip-clock-container > .flip-unit, .flip-clock-container > .flip-colon')
    ].filter(Boolean);

    const tableCards = Array.from(document.querySelectorAll('#tables-container .table-card'));

    const animateSingleSheet = (el, delayMs, hideClass = null) => {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        const clone = el.cloneNode(true);
        clone.removeAttribute('id');
        clone.querySelectorAll('[id]').forEach(n => n.removeAttribute('id'));
        clone.classList.add('paper-sheet-clone');
        clone.style.left = `${rect.left}px`;
        clone.style.top = `${rect.top}px`;
        clone.style.width = `${rect.width}px`;
        clone.style.height = `${rect.height}px`;
        clone.style.opacity = '0';
        clone.style.animationDelay = `${delayMs}ms`;
        overlay.appendChild(clone);

        requestAnimationFrame(() => clone.classList.add('paper-sheet-drop'));

        setTimeout(() => {
            if (hideClass) {
                el.style.visibility = '';
            }
            clone.remove();
        }, delayMs + 580);
    };

    headerUnits.forEach((el, idx) => {
        animateSingleSheet(el, idx * 24, 'paper-flip-pending');
    });

    tableCards.forEach(card => {
        card.style.visibility = 'hidden';
    });

    setTimeout(() => {
        clearPending();
    }, (headerUnits.length * 24) + 580);

    const baseTableDelay = 120;
    tableCards.forEach((card, idx) => {
        const col = idx % 3;
        const row = Math.floor(idx / 3);
        const delayMs = baseTableDelay + (row * 65) + (col * 38);
        animateSingleSheet(card, delayMs, 'card-hidden');
    });
}

const LANG_FLAGS = {
    vi: '🇻🇳', en: '🇺🇸', fr: '🇫🇷', kr: '🇰🇷', jp: '🇯🇵', th: '🇹🇭',
    it: '🇮🇹', pt: '🇵🇹', es: '🇪🇸', cn: '🇨🇳', de: '🇩🇪', ru: '🇷🇺',
    be: '🇧🇪', hu: '🇭🇺', at: '🇦🇹', tw: '🇹🇼', sg: '🇸🇬', id: '🇮🇩',
    my: '🇲🇾', in: '🇮🇳', fi: '🇫🇮', nl: '🇳🇱', se: '🇸🇪', ph: '🇵🇭'
};

const dictCache = {
    vi: { items: {}, total: 'TỔNG' }
};
let dictLoadPromise = null;

function getLangData(lang) {
    if (!lang || lang === 'vi') return Promise.resolve(dictCache.vi);
    if (dictCache[lang]) return Promise.resolve(dictCache[lang]);
    if (!dictLoadPromise) {
        dictLoadPromise = import('./dict.js')
            .then((mod) => {
                Object.assign(dictCache, mod.dict || {});
                return dictCache;
            })
            .catch((err) => {
                dictLoadPromise = null;
                throw err;
            });
    }
    return dictLoadPromise.then((all) => all[lang] || dictCache.vi);
}

const ITEM_MAP = {};
menuData.forEach(g => g.items.forEach(i => { ITEM_MAP[i.id] = i; }));

let currentTab = 0;
let currentBillLang = 'vi';
let orders = { 1:{}, 2:{}, 3:{}, 4:{}, 5:{}, 6:{}, 7:{}, 8:{}, 9:{} };
let locked = { 1:false, 2:false, 3:false, 4:false, 5:false, 6:false, 7:false, 8:false, 9:false };
let startTimes = { 1:0, 2:0, 3:0, 4:0, 5:0, 6:0, 7:0, 8:0, 9:0 };
let isQrView = false;

// Read-only Multi-language Menu Catalog State (isolated from table orders & Firebase)
let isCatalogOpen = false;
let catalogLang = 'vi';
const highlightedCatalogItemIds = new Set();
let catalogCatObserver = null;

const pendingDeltas = { 1:{}, 2:{}, 3:{}, 4:{}, 5:{}, 6:{}, 7:{}, 8:{}, 9:{} };
const inFlightDeltas = { 1:{}, 2:{}, 3:{}, 4:{}, 5:{}, 6:{}, 7:{}, 8:{}, 9:{} };
const syncTimers = {};
const tableSyncSince = {};
const localWriteGuards = { 1:{}, 2:{}, 3:{}, 4:{}, 5:{}, 6:{}, 7:{}, 8:{}, 9:{} };
const localLockGuards = {};
const payingTables = new Set();
const initialSyncDone = { orders: false, locked: false, startTimes: false };
let isFirebaseConnected = false;

function getEffectiveQty(tableId, itemId) {
    const serverQty = (orders[tableId] && orders[tableId][itemId]) ? orders[tableId][itemId] : 0;
    const pending = (pendingDeltas[tableId] && pendingDeltas[tableId][itemId]) ? pendingDeltas[tableId][itemId] : 0;
    const inFlight = (inFlightDeltas[tableId] && inFlightDeltas[tableId][itemId]) ? inFlightDeltas[tableId][itemId] : 0;
    return Math.max(0, serverQty + pending + inFlight);
}

function getEffectiveTableOrder(tableId) {
    const base = Object.assign({}, orders[tableId] || {});
    const pMap = pendingDeltas[tableId] || {};
    const fMap = inFlightDeltas[tableId] || {};
    const allIds = new Set([...Object.keys(base), ...Object.keys(pMap), ...Object.keys(fMap)]);
    const merged = {};
    allIds.forEach(id => {
        const qty = Math.max(0, (base[id] || 0) + (pMap[id] || 0) + (fMap[id] || 0));
        if (qty > 0) merged[id] = qty;
    });
    return merged;
}

function getEffectiveStartTime(tableId) {
    if (startTimes[tableId]) return startTimes[tableId];
    return Object.keys(getEffectiveTableOrder(tableId)).length > 0 ? getServerNow() : 0;
}

const SESSION_ID = 's_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now().toString(36);
const CURSOR_PALETTE = ['#ff595e', '#1982c4', '#6a4c93', '#ff924c', '#00a896', '#e056fd', '#f39c12'];
let hashNum = 0;
for (let i = 0; i < SESSION_ID.length; i++) hashNum = ((hashNum << 5) - hashNum) + SESSION_ID.charCodeAt(i);
const MY_COLOR = CURSOR_PALETTE[Math.abs(hashNum) % CURSOR_PALETTE.length];
const MY_LABEL = 'Máy ' + SESSION_ID.slice(2, 5).toUpperCase();

const sessionRef = ref(db, `sessions/${SESSION_ID}`);
const allSessionsRef = ref(db, 'sessions');
const connectedRef = ref(db, '.info/connected');

let lastCursorSentAt = 0;
let pendingCursorPayload = null;
let cursorThrottleTimer = null;
let latestSessionsMap = {};

function writePresence(extra = {}) {
    if (!isFirebaseConnected) return;
    const payload = {
        active: true,
        color: MY_COLOR,
        label: MY_LABEL,
        tab: currentTab,
        updatedAt: serverTimestamp(),
        ...extra
    };
    trackedUpdate(sessionRef, payload, 'rt').catch(() => {});
}

onValue(connectedRef, (snap) => {
    const connected = snap.val() === true;
    isFirebaseConnected = connected;
    const offlineBadge = document.getElementById('offline-badge');

    if (connected) {
        fbPerfStats.hasConnectedOnce = true;
        if (offlineBadge) offlineBadge.classList.add('hidden');
        onDisconnect(sessionRef).remove().catch(() => {});
        writePresence();
    } else {
        if (fbPerfStats.hasConnectedOnce) fbPerfStats.disconnectCount++;
        if (offlineBadge) offlineBadge.classList.remove('hidden');
    }
    updateFbHealthDot();
    if (fbInspectorOpen) renderFirebaseInspector();
});

setInterval(() => {
    if (isFirebaseConnected && document.visibilityState === 'visible') {
        writePresence();
    }
}, 25000);

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
        writePresence();
    } else if (isFirebaseConnected) {
        trackedUpdate(sessionRef, { active: false, updatedAt: serverTimestamp() }, 'rt').catch(() => {});
    }
});

function broadcastCursor(normX, normY, focusKey = '') {
    if (!isFirebaseConnected || document.visibilityState !== 'visible') return;
    pendingCursorPayload = {
        x: Math.round(normX * 1000) / 1000,
        y: Math.round(normY * 1000) / 1000,
        focus: focusKey,
        tab: currentTab,
        color: MY_COLOR,
        label: MY_LABEL,
        active: true,
        updatedAt: serverTimestamp()
    };

    const now = Date.now();
    const wait = 90 - (now - lastCursorSentAt);
    if (wait <= 0) {
        flushCursor();
    } else if (!cursorThrottleTimer) {
        cursorThrottleTimer = setTimeout(flushCursor, wait);
    }
}

function flushCursor() {
    cursorThrottleTimer = null;
    if (!pendingCursorPayload || !isFirebaseConnected) return;
    lastCursorSentAt = Date.now();
    const payload = pendingCursorPayload;
    pendingCursorPayload = null;
    trackedUpdate(sessionRef, payload, 'rt').catch(() => {});
}

function getFocusKeyFromTarget(target) {
    if (!target || !(target instanceof Element)) return '';
    const itemRow = target.closest('.menu-item[data-item-id]');
    if (itemRow) return `item-${itemRow.dataset.itemId}`;
    const tableCard = target.closest('.table-card[data-table]');
    if (tableCard) return `table-${tableCard.dataset.table}`;
    return '';
}

document.addEventListener('pointermove', (e) => {
    if (e.pointerType && e.pointerType !== 'mouse') return;
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    broadcastCursor(e.clientX / vw, e.clientY / vh, getFocusKeyFromTarget(e.target));
}, { passive: true });

document.addEventListener('pointerdown', (e) => {
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    broadcastCursor(e.clientX / vw, e.clientY / vh, getFocusKeyFromTarget(e.target));
}, { passive: true });

const remoteCursorEls = {};

function renderRemotePresence(sessionsMap) {
    latestSessionsMap = sessionsMap || {};
    const now = getServerNow();
    const activeIds = new Set();
    let onlineCount = 0;

    document.querySelectorAll('.remote-focus').forEach(el => {
        el.classList.remove('remote-focus');
        el.style.removeProperty('--remote-color');
    });

    Object.entries(latestSessionsMap).forEach(([sid, data]) => {
        if (!data || typeof data !== 'object') return;
        const isFresh = data.active !== false && (!data.updatedAt || (now - data.updatedAt) < 65000);
        if (!isFresh) return;

        onlineCount++;
        if (sid === SESSION_ID) return;

        activeIds.add(sid);
        const color = data.color || '#ff6b6b';
        const label = data.label || 'Nhân viên';

        if (data.focus && typeof data.focus === 'string') {
            if (data.focus.startsWith('item-') && Number(data.tab) === currentTab) {
                const itemId = data.focus.slice(5);
                const row = document.getElementById(`row-${itemId}`);
                if (row) {
                    row.classList.add('remote-focus');
                    row.style.setProperty('--remote-color', color);
                }
            } else if (data.focus.startsWith('table-')) {
                const tId = data.focus.slice(6);
                const card = document.getElementById(`tab-${tId}`);
                if (card) {
                    card.classList.add('remote-focus');
                    card.style.setProperty('--remote-color', color);
                }
            }
        }

        const cursorFresh = typeof data.x === 'number' && typeof data.y === 'number' &&
            (!data.updatedAt || (now - data.updatedAt) < 10000);
        if (!cursorFresh) {
            if (remoteCursorEls[sid]) remoteCursorEls[sid].classList.remove('visible');
            return;
        }

        let el = remoteCursorEls[sid];
        if (!el) {
            el = document.createElement('div');
            el.className = 'remote-cursor';
            el.innerHTML = `<span class="remote-cursor-dot"></span><span class="remote-cursor-tag"></span>`;
            document.body.appendChild(el);
            remoteCursorEls[sid] = el;
        }

        el.querySelector('.remote-cursor-dot').style.background = color;
        const tagEl = el.querySelector('.remote-cursor-tag');
        tagEl.style.background = color;
        tagEl.textContent = data.tab ? `${label} · B${data.tab}` : label;

        const px = Math.max(4, Math.min((window.innerWidth - 60), data.x * window.innerWidth));
        const py = Math.max(4, Math.min((window.innerHeight - 28), data.y * window.innerHeight));
        el.style.transform = `translate3d(${px}px, ${py}px, 0)`;
        el.classList.add('visible');
    });

    Object.keys(remoteCursorEls).forEach(sid => {
        if (!activeIds.has(sid)) {
            remoteCursorEls[sid].remove();
            delete remoteCursorEls[sid];
        }
    });

    const onlineValEl = document.getElementById('online-val');
    if (onlineValEl) onlineValEl.textContent = Math.max(1, onlineCount);
    if (fbInspectorOpen) renderFirebaseInspector();
}

onValue(allSessionsRef, (snap) => {
    const val = snap.val() || {};
    recordFirebaseRead('rt', val);
    renderRemotePresence(val);
});

setInterval(() => {
    renderRemotePresence(latestSessionsMap);
}, 5000);

function updateDigit(id, newVal) {
    const card = document.getElementById(id);
    if (!card) return;
    const topHalf = card.querySelector('.card-top');
    const bottomHalf = card.querySelector('.card-bottom');
    const wing = card.querySelector('.card-flip-wing');
    const wingBack = card.querySelector('.card-flip-wing-back');
    const currentVal = topHalf.textContent;
    if (currentVal === newVal) return;

    wing.textContent = currentVal;
    wingBack.textContent = newVal;
    topHalf.textContent = newVal;

    card.classList.remove('flipping');
    void card.offsetWidth;
    card.classList.add('flipping');

    setTimeout(() => {
        bottomHalf.textContent = newVal;
        card.classList.remove('flipping');
    }, 500);
}

function updateFlipClock() {
    const now = new Date();
    const h = String(now.getHours()).padStart(2, '0');
    const m = String(now.getMinutes()).padStart(2, '0');
    const s = String(now.getSeconds()).padStart(2, '0');
    updateDigit('c-h1', h[0]); updateDigit('c-h2', h[1]);
    updateDigit('c-m1', m[0]); updateDigit('c-m2', m[1]);
    updateDigit('c-s1', s[0]); updateDigit('c-s2', s[1]);
}
setInterval(updateFlipClock, 1000);
updateFlipClock();

const WEATHER_SVG = {
    sun: `<svg class="w-svg" viewBox="0 0 24 24"><g class="w-sun-spin" stroke="#f59e0b" stroke-width="2" stroke-linecap="round"><line x1="12" y1="1.5" x2="12" y2="4"/><line x1="12" y1="20" x2="12" y2="22.5"/><line x1="4.5" y1="4.5" x2="6.3" y2="6.3"/><line x1="17.7" y1="17.7" x2="19.5" y2="19.5"/><line x1="1.5" y1="12" x2="4" y2="12"/><line x1="20" y1="12" x2="22.5" y2="12"/><line x1="4.5" y1="19.5" x2="6.3" y2="17.7"/><line x1="17.7" y1="6.3" x2="19.5" y2="4.5"/></g><circle cx="12" cy="12" r="5" fill="#fbbf24"/></svg>`,
    partlyCloudy: `<svg class="w-svg" viewBox="0 0 24 24"><circle cx="15" cy="9" r="4" fill="#fbbf24"/><path class="w-cloud-float" d="M7 18h9a4 4 0 0 0 .5-7.97A5.5 5.5 0 0 0 6 11.5 3.5 3.5 0 0 0 7 18z" fill="#e2e8f0" stroke="#94a3b8" stroke-width="1.2"/></svg>`,
    cloud: `<svg class="w-svg" viewBox="0 0 24 24"><path class="w-cloud-float" d="M6.5 18h11a4.5 4.5 0 0 0 .5-8.97A6 6 0 0 0 6.2 10.5 4 4 0 0 0 6.5 18z" fill="#cbd5e1" stroke="#64748b" stroke-width="1.2"/></svg>`,
    rain: `<svg class="w-svg" viewBox="0 0 24 24"><path d="M6.5 15h11a4 4 0 0 0 .4-7.98A5.5 5.5 0 0 0 6.3 8.5 3.5 3.5 0 0 0 6.5 15z" fill="#94a3b8"/><line class="w-rain-1" x1="9" y1="17" x2="8" y2="21" stroke="#3b82f6" stroke-width="2" stroke-linecap="round"/><line class="w-rain-2" x1="14" y1="17" x2="13" y2="21" stroke="#3b82f6" stroke-width="2" stroke-linecap="round"/></svg>`,
    wind: `<svg class="w-svg" viewBox="0 0 24 24" fill="none" stroke="#0ea5e9" stroke-width="2" stroke-linecap="round"><path class="w-wind-line" d="M3 8h11a2.5 2.5 0 1 0-2.5-2.5"/><path class="w-wind-line" d="M2 12h15a2.5 2.5 0 1 1-2.5 2.5"/><path class="w-wind-line" d="M5 16h7a2 2 0 1 1-2 2"/></svg>`
};

document.getElementById('w-icon-container').innerHTML = WEATHER_SVG.sun;
document.getElementById('w-wind-icon-container').innerHTML = WEATHER_SVG.wind;

function getWeatherSvgByCode(code) {
    if (code === 0 || code === 1) return WEATHER_SVG.sun;
    if (code === 2) return WEATHER_SVG.partlyCloudy;
    if (code === 3 || code === 45 || code === 48) return WEATHER_SVG.cloud;
    return WEATHER_SVG.rain;
}

async function fetchWeather() {
    try {
        const res = await fetch('https://api.open-meteo.com/v1/forecast?latitude=16.0544&longitude=108.2022&current=temperature_2m,weather_code,wind_speed_10m,wind_direction_10m&timezone=Asia%2FHo_Chi_Minh');
        const data = await res.json();
        if (data && data.current) {
            document.getElementById('w-temp').textContent = `${Math.round(data.current.temperature_2m)}°C`;
            document.getElementById('w-icon-container').innerHTML = getWeatherSvgByCode(data.current.weather_code);
            document.getElementById('w-wind-speed').textContent = `${Math.round(data.current.wind_speed_10m)} km/h`;
            document.getElementById('w-arrow').style.transform = `rotate(${data.current.wind_direction_10m + 180}deg)`;
        }
    } catch (e) {}
}
fetchWeather();
setInterval(fetchWeather, 300000);

const lastMarketPrices = { btc: null, oil: null };

function updateTickerUI(prefix, price, changePct, decimals = 0) {
    const container = document.getElementById(`${prefix}-ticker`);
    if (!container || !Number.isFinite(price)) return;

    const valEl = container.querySelector('.ticker-value');
    const deltaEl = container.querySelector('.ticker-delta');

    const formatted = '$' + price.toLocaleString('en-US', {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals
    });

    if (valEl.textContent !== formatted) {
        valEl.textContent = formatted;
        const prev = lastMarketPrices[prefix];
        if (prev !== null && prev !== price) {
            valEl.classList.remove('flash-up', 'flash-down');
            void valEl.offsetWidth;
            valEl.classList.add(price > prev ? 'flash-up' : 'flash-down');
        }
        lastMarketPrices[prefix] = price;
    }

    if (Number.isFinite(changePct)) {
        const isUp = changePct >= 0;
        deltaEl.textContent = `${isUp ? '▲' : '▼'} ${Math.abs(changePct).toFixed(2)}%`;
        deltaEl.className = `ticker-delta ${isUp ? 'up' : 'down'}`;
    } else {
        deltaEl.textContent = '• LIVE';
        deltaEl.className = 'ticker-delta';
    }
}

async function fetchBtcPrice() {
    try {
        const res = await fetch('https://api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT');
        const data = await res.json();
        const price = parseFloat(data.lastPrice);
        const pct = parseFloat(data.priceChangePercent);
        if (Number.isFinite(price)) {
            updateTickerUI('btc', price, pct, 0);
            return;
        }
    } catch (_) {}

    try {
        const res = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd&include_24hr_change=true');
        const data = await res.json();
        if (data && data.bitcoin) {
            updateTickerUI('btc', data.bitcoin.usd, data.bitcoin.usd_24h_change, 0);
        }
    } catch (_) {}
}

async function fetchOilPrice() {
    const yahooUrl = 'https://query1.finance.yahoo.com/v8/finance/chart/CL=F?interval=1d&range=2d';
    const proxyUrls = [
        `https://api.allorigins.win/raw?url=${encodeURIComponent(yahooUrl)}`,
        `https://corsproxy.io/?${encodeURIComponent(yahooUrl)}`
    ];

    for (const url of proxyUrls) {
        try {
            const res = await fetch(url);
            if (!res.ok) continue;
            const data = await res.json();
            const meta = data?.chart?.result?.[0]?.meta;
            const price = meta?.regularMarketPrice;
            const prevClose = meta?.chartPreviousClose || meta?.previousClose;
            if (Number.isFinite(price)) {
                const pct = Number.isFinite(prevClose) && prevClose > 0
                    ? ((price - prevClose) / prevClose) * 100
                    : NaN;
                updateTickerUI('oil', price, pct, 2);
                return;
            }
        } catch (_) {}
    }

    try {
        const res = await fetch('https://api.oilpriceapi.com/v1/demo/prices');
        const data = await res.json();
        const prices = data?.data?.prices || [];
        const wti = prices.find(p => String(p.code).includes('WTI')) || prices[0];
        if (wti && Number.isFinite(wti.price)) {
            updateTickerUI('oil', wti.price, wti.change_24h ?? NaN, 2);
        }
    } catch (_) {}
}

fetchBtcPrice();
fetchOilPrice();
setInterval(fetchBtcPrice, 15000);
setInterval(fetchOilPrice, 60000);

function toggleDarkMode() {
    document.body.classList.toggle('dark-mode');
    const isDark = document.body.classList.contains('dark-mode');
    try { localStorage.setItem('darkMode', isDark); } catch (_) {}
    document.getElementById('dark-toggle').textContent = isDark ? '☀️' : '🌙';
}
try {
    if (localStorage.getItem('darkMode') === 'true') {
        document.body.classList.add('dark-mode');
        document.getElementById('dark-toggle').textContent = '☀️';
    }
} catch (_) {}
updateSoundToggleUI();

function updateCrowdStatus() {
    let activeTables = 0;
    for (let i = 1; i <= 9; i++) {
        if (Object.keys(getEffectiveTableOrder(i)).length > 0) activeTables++;
    }
    const badge = document.getElementById('crowd-status');
    const icon = document.getElementById('crowd-icon');
    const text = document.getElementById('crowd-text');
    badge.className = 'status-badge';
    if (activeTables <= 2) {
        badge.classList.add('status-empty'); icon.textContent = '🟢'; text.textContent = 'Vắng khách';
    } else if (activeTables <= 5) {
        badge.classList.add('status-moderate'); icon.textContent = '🟡'; text.textContent = 'Khách vừa';
    } else {
        badge.classList.add('status-crowded'); icon.textContent = '🔴'; text.textContent = 'Đông khách';
    }
}

setInterval(() => {
    const now = getServerNow();
    for (let i = 1; i <= 9; i++) {
        const effectiveOrder = getEffectiveTableOrder(i);
        const effectiveStart = getEffectiveStartTime(i);
        if (effectiveStart && Object.keys(effectiveOrder).length > 0) {
            const mins = Math.floor((now - effectiveStart) / 60000);
            const timeEl = document.getElementById(`time-${i}`);
            if (timeEl) timeEl.textContent = `⏱ ${mins} phút`;
        }
    }
}, 10000);

function checkAllSynced() {
    if (initialSyncDone.orders && initialSyncDone.locked && initialSyncDone.startTimes) {
        const container = document.getElementById('tables-container');
        if (container && container.classList.contains('is-loading')) {
            container.classList.remove('is-loading');
            container.removeAttribute('aria-busy');
            container.querySelectorAll('.skeleton').forEach(el => el.classList.remove('skeleton'));
        }
        updateTablesUI();
    }
}

onValue(ref(db, '.info/serverTimeOffset'), (snap) => {
    const val = snap.val();
    if (typeof val === 'number') serverTimeOffset = val;
});

onValue(ref(db, 'orders'), (snapshot) => {
    const serverOrders = snapshot.val() || {};
    recordFirebaseRead('sales', serverOrders);
    const now = Date.now();
    const nextOrders = {};
    for (let i = 1; i <= 9; i++) {
        const srvTable = Object.assign({}, serverOrders[i] || {});
        const guards = localWriteGuards[i] || {};
        for (const [itemId, guard] of Object.entries(guards)) {
            if (guard.expiresAt > now) {
                if (guard.qty > 0) srvTable[itemId] = guard.qty;
                else delete srvTable[itemId];
            } else {
                delete guards[itemId];
            }
        }
        nextOrders[i] = srvTable;
    }
    orders = nextOrders;
    initialSyncDone.orders = true;
    checkAllSynced();
}, (err) => recordFirebaseError('listen(orders)', err));

onValue(ref(db, 'locked'), (snapshot) => {
    const val = snapshot.val() || {};
    recordFirebaseRead('sales', val);
    const now = Date.now();
    for (let i = 1; i <= 9; i++) {
        const guard = localLockGuards[i];
        if (guard && guard.expiresAt > now) {
            locked[i] = guard.val;
        } else {
            if (guard) delete localLockGuards[i];
            locked[i] = !!val[i];
        }
    }
    initialSyncDone.locked = true;
    checkAllSynced();
}, (err) => recordFirebaseError('listen(locked)', err));

onValue(ref(db, 'startTimes'), (snapshot) => {
    const val = snapshot.val() || {};
    recordFirebaseRead('sales', val);
    for (let i = 1; i <= 9; i++) startTimes[i] = val[i] || 0;
    initialSyncDone.startTimes = true;
    checkAllSynced();
}, (err) => recordFirebaseError('listen(startTimes)', err));

let lastRenderedTableSummary = {};

function formatTableMetaSummary(effectiveOrder) {
    let totalDishes = 0;
    let mainDishes = 0;
    let drinks = 0;

    for (const [idStr, rawQty] of Object.entries(effectiveOrder)) {
        const qty = Number(rawQty) || 0;
        if (qty <= 0) continue;
        totalDishes += qty;
        const id = Number(idStr);
        if (id >= 30 && id <= 43) {
            drinks += qty;
        } else {
            mainDishes += qty;
        }
    }

    if (totalDishes === 0) return '';
    if (mainDishes > 0 && drinks > 0) return `${mainDishes} món · ${drinks} nước`;
    if (mainDishes > 0) return `${mainDishes} món`;
    return `${drinks} nước`;
}

function updateTablesUI() {
    const now = getServerNow();
    for (let i = 1; i <= 9; i++) {
        const effectiveOrder = getEffectiveTableOrder(i);
        let total = 0;
        for (let id in effectiveOrder) {
            if (ITEM_MAP[id]) total += ITEM_MAP[id].price * effectiveOrder[id];
        }
        const isLocked = !!locked[i];
        const hasItems = total > 0;
        const effectiveStart = getEffectiveStartTime(i);
        const mins = (hasItems && effectiveStart) ? Math.floor((now - effectiveStart) / 60000) : 0;
        const metaText = hasItems ? formatTableMetaSummary(effectiveOrder) : '';
        const stateKey = `${total}|${isLocked ? 1 : 0}|${currentTab === i ? 1 : 0}|${mins}|${metaText}`;

        if (lastRenderedTableSummary[i] !== stateKey) {
            lastRenderedTableSummary[i] = stateKey;
            const sumEl = document.getElementById(`sum-${i}`);
            const metaEl = document.getElementById(`meta-${i}`);
            const card = document.getElementById(`tab-${i}`);
            const timeEl = document.getElementById(`time-${i}`);

            if (sumEl) sumEl.textContent = total.toLocaleString() + 'đ';
            if (metaEl) metaEl.textContent = metaText;
            if (card) {
                card.classList.toggle('has-items', hasItems && !isLocked);
                card.classList.toggle('locked', hasItems && isLocked);
                card.classList.toggle('active', currentTab === i);
            }
            if (timeEl) {
                timeEl.textContent = hasItems ? `⏱ ${mins} phút` : '⏱ 0 phút';
            }
        }
    }
    updateCrowdStatus();

    if (currentTab > 0) {
        const curEffectiveOrder = getEffectiveTableOrder(currentTab);
        const curTotal = Object.entries(curEffectiveOrder).reduce((acc, [id, qty]) => {
            return acc + (ITEM_MAP[id] ? ITEM_MAP[id].price * qty : 0);
        }, 0);

        if (locked[currentTab] && curTotal > 0) {
            document.getElementById('menu-area').style.display = 'none';
            document.getElementById('bill-area').style.display = 'block';
            renderBill(currentBillLang);
        } else {
            if (locked[currentTab] && curTotal === 0) {
                locked[currentTab] = false;
                localLockGuards[currentTab] = { val: false, expiresAt: Date.now() + 2500 };
                trackedRemove(ref(db, `locked/${currentTab}`)).catch(() => {});
            }
            if (isQrView) resetQrView(false);
            document.getElementById('menu-area').style.display = 'block';
            document.getElementById('bill-area').style.display = 'none';
            updateMenuQuantities();
        }
    }
    updateScrollCheckoutButton();
}

const ITEM_DOM = {};
const SHORT_CAT_LABELS = ['Cơm / Mỳ', 'Hấp / Cháo', 'Món thêm', 'Nước uống', 'Bia'];
let categoryObserver = null;

function setActiveCategoryPill(idx) {
    const nav = document.getElementById('menu-cat-nav');
    if (!nav) return;
    nav.querySelectorAll('.cat-pill').forEach((btn, i) => {
        btn.classList.toggle('active', i === idx);
    });
}

function scrollToMenuCategory(idx) {
    const target = document.getElementById(`menu-cat-sec-${idx}`);
    if (!target) return;
    triggerHaptic('nav');
    setActiveCategoryPill(idx);
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function initMenuDOM() {
    const list = document.getElementById('menu-list');
    const nav = document.getElementById('menu-cat-nav');
    let html = '';
    let navHtml = '';

    menuData.forEach((g, idx) => {
        const shortLabel = SHORT_CAT_LABELS[idx] || g.cat;
        navHtml += `<button type="button" class="cat-pill${idx === 0 ? ' active' : ''}" data-cat-idx="${idx}">${shortLabel}</button>`;
        html += `<div class="category-title" id="menu-cat-sec-${idx}" data-cat-idx="${idx}">${g.cat}</div>`;
        g.items.forEach(i => {
            html += `<div class="menu-item" id="row-${i.id}" data-item-id="${i.id}">
                <div class="item-info"><span class="item-name">${i.name}</span><span class="item-price">${i.price.toLocaleString()}đ</span></div>
                <div class="qty-control">
                    <button type="button" class="btn-qty" data-item-id="${i.id}" data-delta="-1" aria-label="Giảm ${i.name}">-</button>
                    <span class="qty-num" id="qty-${i.id}">0</span>
                    <button type="button" class="btn-qty btn-plus" data-item-id="${i.id}" data-delta="1" aria-label="Thêm ${i.name}">+</button>
                </div>
            </div>`;
        });
    });

    if (nav) nav.innerHTML = navHtml;
    list.innerHTML = html;

    menuData.forEach(g => g.items.forEach(i => {
        ITEM_DOM[i.id] = {
            row: document.getElementById(`row-${i.id}`),
            qty: document.getElementById(`qty-${i.id}`),
            lastQty: -1
        };
    }));

    if (typeof IntersectionObserver !== 'undefined') {
        if (categoryObserver) categoryObserver.disconnect();
        categoryObserver = new IntersectionObserver((entries) => {
            entries.forEach(entry => {
                if (entry.isIntersecting) {
                    const idx = Number(entry.target.dataset.catIdx);
                    if (!Number.isNaN(idx)) setActiveCategoryPill(idx);
                }
            });
        }, { rootMargin: '-15% 0px -70% 0px', threshold: 0 });
        document.querySelectorAll('.category-title[data-cat-idx]').forEach(el => categoryObserver.observe(el));
    }
}

function updateMenuQuantities(bumpingItemId = 0) {
    if (!currentTab) return;
    let totalItems = 0;

    for (let id in ITEM_DOM) {
        const dom = ITEM_DOM[id];
        const q = getEffectiveQty(currentTab, id);
        totalItems += q;

        if (dom.lastQty !== q || Number(id) === bumpingItemId) {
            dom.lastQty = q;
            dom.qty.textContent = q;
            dom.row.className = 'menu-item';
            if (q > 0) dom.row.classList.add(`qty-${Math.min(q, 5)}`);

            if (Number(id) === bumpingItemId) {
                dom.qty.classList.remove('qty-bump');
                void dom.qty.offsetWidth;
                dom.qty.classList.add('qty-bump');
            }
        }
    }

    const checkoutBtn = document.getElementById('btn-checkout');
    if (checkoutBtn) {
        const hasAny = totalItems > 0;
        checkoutBtn.disabled = !hasAny;
        checkoutBtn.setAttribute('aria-disabled', String(!hasAny));
    }
    updateScrollCheckoutButton();
}

let scrollBtnTicking = false;
function updateScrollCheckoutButton() {
    if (scrollBtnTicking) return;
    scrollBtnTicking = true;
    requestAnimationFrame(() => {
        scrollBtnTicking = false;
        const btn = document.getElementById('scroll-to-checkout');
        const orderSection = document.getElementById('order-section');
        const menuArea = document.getElementById('menu-area');
        const checkoutBtn = document.getElementById('btn-checkout');

        if (!btn || !orderSection || !menuArea || !checkoutBtn) return;

        const isMenuVisible = currentTab > 0
            && !isCatalogOpen
            && orderSection.style.display !== 'none'
            && menuArea.style.display !== 'none'
            && !checkoutBtn.disabled;

        if (!isMenuVisible) {
            btn.classList.add('hidden');
            return;
        }

        const rect = checkoutBtn.getBoundingClientRect();
        const isCheckoutInView = rect.top < (window.innerHeight - 24) && rect.bottom > 0;
        btn.classList.toggle('hidden', isCheckoutInView);
    });
}

function scrollToCheckoutButton() {
    const checkoutBtn = document.getElementById('btn-checkout');
    if (!checkoutBtn) return;
    triggerHaptic('nav');
    checkoutBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

window.addEventListener('scroll', updateScrollCheckoutButton, { passive: true });
window.addEventListener('resize', updateScrollCheckoutButton, { passive: true });

function selectTable(t) {
    if (payingTables.has(t)) {
        showToast('Bàn này đang được thanh toán, vui lòng chờ...', 'warning', 2000);
        return;
    }

    triggerHaptic('nav');
    const isSameTable = currentTab === t;
    currentTab = t;
    currentBillLang = 'vi';
    resetQrView(false);
    document.getElementById('order-section').style.display = 'block';
    document.getElementById('table-title').textContent = 'ĐANG CHỌN: ' + document.getElementById(`tab-${t}`).querySelector('strong').textContent;

    const sectionBody = document.getElementById('order-section-body');
    if (sectionBody && !isSameTable) {
        sectionBody.classList.remove('is-switching');
        void sectionBody.offsetWidth;
        sectionBody.classList.add('is-switching');
    }

    writePresence({ tab: t, focus: `table-${t}` });
    updateTablesUI();
    updateMenuQuantities();
    updateScrollCheckoutButton();
}

function updateQty(id, delta) {
    if (!currentTab) return;
    if (payingTables.has(currentTab)) return;
    if (locked[currentTab]) {
        showToast('Bàn đang chốt bill, bấm "GỌI THÊM MÓN" để chỉnh sửa!', 'warning');
        return;
    }

    const currentEffective = getEffectiveQty(currentTab, id);
    if (delta < 0 && currentEffective <= 0) return;

    triggerHaptic(delta > 0 ? 'plus' : 'minus');

    const tableId = currentTab;
    const itemKey = String(id);
    if (!pendingDeltas[tableId]) pendingDeltas[tableId] = {};
    pendingDeltas[tableId][itemKey] = (pendingDeltas[tableId][itemKey] || 0) + delta;

    updateMenuQuantities(Number(id));
    updateTablesUI();
    scheduleOrderFlush(tableId);
}

function scheduleOrderFlush(tableId) {
    if (!tableSyncSince[tableId]) tableSyncSince[tableId] = Date.now();
    if (syncTimers[tableId]) clearTimeout(syncTimers[tableId]);
    syncTimers[tableId] = setTimeout(() => flushOrderDeltas(tableId), 140);
}

function flushOrderDeltas(tableId) {
    delete syncTimers[tableId];
    const batch = Object.assign({}, pendingDeltas[tableId] || {});
    pendingDeltas[tableId] = {};

    const keys = Object.keys(batch).filter(k => batch[k] !== 0);
    if (keys.length === 0) {
        delete tableSyncSince[tableId];
        return;
    }

    if (!inFlightDeltas[tableId]) inFlightDeltas[tableId] = {};
    keys.forEach(k => {
        inFlightDeltas[tableId][k] = (inFlightDeltas[tableId][k] || 0) + batch[k];
    });

    let hadExistingItems = false;
    const baseSrv = orders[tableId] || {};
    for (const k in baseSrv) {
        if (baseSrv[k] > 0) { hadExistingItems = true; break; }
    }

    let abortedForLocked = false;
    const txPromise = trackedTransaction(ref(db, `orders/${tableId}`), (current) => {
        if (locked[tableId] || payingTables.has(tableId)) {
            abortedForLocked = true;
            return;
        }
        const next = Object.assign({}, current || {});
        for (const k of keys) {
            const curVal = Number(next[k]) || 0;
            const updated = Math.max(0, curVal + batch[k]);
            if (updated > 0) next[k] = updated;
            else delete next[k];
        }
        return Object.keys(next).length > 0 ? next : null;
    });

    txPromise.then((res) => {
        for (const k of keys) {
            inFlightDeltas[tableId][k] = (inFlightDeltas[tableId][k] || 0) - batch[k];
            if (inFlightDeltas[tableId][k] === 0) delete inFlightDeltas[tableId][k];
        }

        if (abortedForLocked || !res.committed) {
            delete tableSyncSince[tableId];
            updateTablesUI();
            if (currentTab === tableId) updateMenuQuantities();
            return;
        }

        const committedOrders = res.snapshot.val() || {};
        orders[tableId] = committedOrders;

        const now = Date.now();
        if (!localWriteGuards[tableId]) localWriteGuards[tableId] = {};
        for (const k of keys) {
            const finalQty = Math.max(0, (Number(committedOrders[k]) || 0) + (pendingDeltas[tableId][k] || 0));
            localWriteGuards[tableId][k] = {
                qty: finalQty,
                expiresAt: now + 2200
            };
        }

        const hasItemsNow = Object.keys(getEffectiveTableOrder(tableId)).length > 0;
        if (hasItemsNow && !hadExistingItems && !startTimes[tableId]) {
            const st = getServerNow();
            startTimes[tableId] = st;
            trackedSet(ref(db, `startTimes/${tableId}`), st).catch(() => {});
        } else if (!hasItemsNow && startTimes[tableId]) {
            startTimes[tableId] = 0;
            trackedRemove(ref(db, `startTimes/${tableId}`)).catch(() => {});
        }

        const hasMorePending = Object.values(pendingDeltas[tableId] || {}).some(v => v !== 0);
        const hasMoreFlight = Object.values(inFlightDeltas[tableId] || {}).some(v => v !== 0);
        if (!hasMorePending && !hasMoreFlight) {
            delete tableSyncSince[tableId];
        }

        updateTablesUI();
        if (currentTab === tableId) updateMenuQuantities();
    }).catch(() => {
        for (const k of keys) {
            inFlightDeltas[tableId][k] = (inFlightDeltas[tableId][k] || 0) - batch[k];
            if (inFlightDeltas[tableId][k] === 0) delete inFlightDeltas[tableId][k];
            pendingDeltas[tableId][k] = (pendingDeltas[tableId][k] || 0) + batch[k];
        }
        showToast('Mạng chập chờn, đang tự động thử gửi lại món...', 'warning', 2500);
        setTimeout(() => scheduleOrderFlush(tableId), 1200);
    });
}

function lockBill() {
    if (!currentTab) return;
    const effectiveOrder = getEffectiveTableOrder(currentTab);
    if (Object.keys(effectiveOrder).length === 0) {
        showToast('Bàn chưa có món nào để chốt đơn!', 'warning');
        return;
    }

    if (syncTimers[currentTab]) {
        clearTimeout(syncTimers[currentTab]);
        flushOrderDeltas(currentTab);
    }

    triggerHaptic('lock');
    const tableId = currentTab;
    locked[tableId] = true;
    localLockGuards[tableId] = { val: true, expiresAt: Date.now() + 3000 };
    updateTablesUI();

    trackedSet(ref(db, `locked/${tableId}`), true).catch(() => {
        delete localLockGuards[tableId];
        locked[tableId] = false;
        updateTablesUI();
        showToast('Không thể chốt đơn do lỗi mạng, vui lòng thử lại!', 'error');
    });
}

function unlockBill() {
    if (!currentTab) return;
    triggerHaptic('nav');
    resetQrView(false);
    const tableId = currentTab;
    locked[tableId] = false;
    localLockGuards[tableId] = { val: false, expiresAt: Date.now() + 3000 };
    updateTablesUI();

    trackedRemove(ref(db, `locked/${tableId}`)).catch(() => {
        delete localLockGuards[tableId];
        locked[tableId] = true;
        updateTablesUI();
        showToast('Không thể mở lại thực đơn do lỗi mạng!', 'error');
    });
}

const STATIC_QR_SRC = 'payment-qr.png';
const VIETQR_CONFIG = {
    bankBin: '970436',
    accountNo: '1014328492',
    template: 'qr_only',
    accountName: 'COM BE TRAM'
};
const qrBlobCache = new Map();
let activeQrAbortCtrl = null;
let qrRequestSeq = 0;

function getCurrentTableTotal() {
    if (!currentTab) return 0;
    const effectiveOrder = getEffectiveTableOrder(currentTab);
    let total = 0;
    for (const id in effectiveOrder) {
        if (ITEM_MAP[id]) total += ITEM_MAP[id].price * effectiveOrder[id];
    }
    return total;
}

function buildVietQrUrl(amount, tableId) {
    const cleanAmount = Math.max(0, Math.round(Number(amount) || 0));
    const addInfo = encodeURIComponent(`Ban ${tableId} Com Be Tram`);
    const accName = encodeURIComponent(VIETQR_CONFIG.accountName);
    return `https://img.vietqr.io/image/${VIETQR_CONFIG.bankBin}-${VIETQR_CONFIG.accountNo}-${VIETQR_CONFIG.template}.png?amount=${cleanAmount}&addInfo=${addInfo}&accountName=${accName}`;
}

function setQrLoadingState(isLoading) {
    const box = document.getElementById('qr-bill-box');
    const overlay = document.getElementById('qr-loading-overlay');
    if (box) box.classList.toggle('is-loading', isLoading);
    if (overlay) overlay.setAttribute('aria-hidden', String(!isLoading));
}

function setQrFallbackNotice(isFallback) {
    const note = document.getElementById('qr-fallback-note');
    if (note) note.classList.toggle('hidden', !isFallback);
}

async function loadDynamicVietQr(tableId, amount) {
    const qrImg = document.getElementById('payment-qr');
    if (!qrImg) return;

    if (activeQrAbortCtrl) {
        activeQrAbortCtrl.abort();
        activeQrAbortCtrl = null;
    }

    if (!amount || amount <= 0) {
        setQrLoadingState(false);
        setQrFallbackNotice(true);
        qrImg.src = STATIC_QR_SRC;
        return;
    }

    const cacheKey = `${tableId}:${amount}`;
    if (qrBlobCache.has(cacheKey)) {
        setQrLoadingState(false);
        setQrFallbackNotice(false);
        qrImg.src = qrBlobCache.get(cacheKey);
        return;
    }

    const reqId = ++qrRequestSeq;
    const controller = new AbortController();
    activeQrAbortCtrl = controller;
    const timeoutId = setTimeout(() => controller.abort(), 3500);

    setQrLoadingState(true);
    setQrFallbackNotice(false);

    try {
        const res = await fetch(buildVietQrUrl(amount, tableId), {
            signal: controller.signal,
            mode: 'cors',
            cache: 'force-cache'
        });
        clearTimeout(timeoutId);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const blob = await res.blob();
        if (!blob || !blob.type.startsWith('image/')) {
            throw new Error('Invalid QR image payload');
        }

        const objectUrl = URL.createObjectURL(blob);
        qrBlobCache.set(cacheKey, objectUrl);

        if (reqId !== qrRequestSeq || !isQrView || currentTab !== tableId) return;
        qrImg.src = objectUrl;
        setQrFallbackNotice(false);
    } catch (_) {
        clearTimeout(timeoutId);
        if (reqId !== qrRequestSeq) return;
        qrImg.src = STATIC_QR_SRC;
        setQrFallbackNotice(true);
    } finally {
        if (reqId === qrRequestSeq) {
            setQrLoadingState(false);
            activeQrAbortCtrl = null;
        }
    }
}

const QR_BUTTON_ICONS = {
    qr: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.2"/><rect x="14" y="3" width="7" height="7" rx="1.2"/><rect x="3" y="14" width="7" height="7" rx="1.2"/><path d="M14 14h3v3h-3zM20 14v3M14 20h3M20 20h1"/></svg>`,
    bill: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 3h14v18l-2.3-1.5L14.4 21 12 19.5 9.6 21l-2.3-1.5L5 21V3z"/><path d="M8.5 8h7M8.5 12h7M8.5 16h4.5"/></svg>`
};

function syncBillFlipDOM() {
    const shell = document.getElementById('bill-flip-shell');
    const frontFace = document.getElementById('bill-face-front');
    const backFace = document.getElementById('bill-face-qr');
    const btn = document.getElementById('btn-qr-toggle');
    const label = document.getElementById('btn-qr-label');
    const icon = document.getElementById('btn-qr-icon');

    if (shell) shell.classList.toggle('is-flipped', isQrView);
    if (frontFace) frontFace.setAttribute('aria-hidden', String(isQrView));
    if (backFace) backFace.setAttribute('aria-hidden', String(!isQrView));
    if (btn) btn.classList.toggle('is-showing-bill', isQrView);
    if (label) label.textContent = isQrView ? 'XEM LẠI BILL' : 'MÃ QR';
    if (icon) icon.innerHTML = isQrView ? QR_BUTTON_ICONS.bill : QR_BUTTON_ICONS.qr;
}

function resetQrView(withSound = false) {
    if (activeQrAbortCtrl) {
        activeQrAbortCtrl.abort();
        activeQrAbortCtrl = null;
    }
    setQrLoadingState(false);
    setQrFallbackNotice(false);
    isQrView = false;
    syncBillFlipDOM();
    if (withSound) triggerHaptic('flip');
}

function toggleQrView() {
    isQrView = !isQrView;
    syncBillFlipDOM();
    triggerHaptic('flip');
    if (isQrView) {
        loadDynamicVietQr(currentTab, getCurrentTableTotal());
    } else if (activeQrAbortCtrl) {
        activeQrAbortCtrl.abort();
        activeQrAbortCtrl = null;
        setQrLoadingState(false);
    }
}

async function payBill() {
    if (!currentTab) return;
    const tableId = currentTab;
    if (payingTables.has(tableId)) return;

    const tableName = document.getElementById(`tab-${tableId}`).querySelector('strong').textContent;
    const confirmed = await showConfirmModal(
        'Xác nhận thanh toán',
        `Hoàn tất thu tiền và làm trống ${tableName}?`,
        'Đã thu tiền',
        true
    );
    if (!confirmed) return;

    triggerHaptic('pay');
    payingTables.add(tableId);

    if (syncTimers[tableId]) {
        clearTimeout(syncTimers[tableId]);
        delete syncTimers[tableId];
    }
    pendingDeltas[tableId] = {};
    inFlightDeltas[tableId] = {};
    delete tableSyncSince[tableId];

    const now = Date.now();
    localLockGuards[tableId] = { val: false, expiresAt: now + 3500 };
    if (!localWriteGuards[tableId]) localWriteGuards[tableId] = {};
    for (const itemId of Object.keys(orders[tableId] || {})) {
        localWriteGuards[tableId][itemId] = { qty: 0, expiresAt: now + 3500 };
    }

    orders[tableId] = {};
    locked[tableId] = false;
    startTimes[tableId] = 0;
    currentTab = 0;
    resetQrView(false);
    document.getElementById('order-section').style.display = 'none';
    writePresence({ tab: 0, focus: '' });
    updateTablesUI();

    try {
        await trackedUpdate(ref(db), {
            [`orders/${tableId}`]: null,
            [`locked/${tableId}`]: null,
            [`startTimes/${tableId}`]: null
        });
        showToast(`Đã thanh toán xong ${tableName}`, 'success');
    } catch (err) {
        showToast(`Lỗi đồng bộ thanh toán ${tableName}, vui lòng kiểm tra mạng!`, 'error', 4000);
    } finally {
        payingTables.delete(tableId);
    }
}

function changeLang(lang) {
    triggerHaptic('nav');
    renderBill(lang);
}

async function renderBill(lang = 'vi') {
    if (!currentTab) return;
    currentBillLang = lang;
    const targetTab = currentTab;

    document.querySelectorAll('#lang-grid .lang-btn').forEach(btn => {
        btn.classList.toggle('active-lang', btn.dataset.lang === lang);
    });

    const billArea = document.getElementById('bill-area');
    if (billArea) billArea.dataset.billLang = lang;

    const flagEl = document.getElementById('txt-lang-flag');
    if (lang !== 'vi' && LANG_FLAGS[lang]) {
        flagEl.textContent = LANG_FLAGS[lang];
        flagEl.style.display = 'inline-block';
    } else {
        flagEl.style.display = 'none';
    }

    const billBox = document.querySelector('#bill-face-front .bill-box');
    const isColdLoad = lang !== 'vi' && !dictCache[lang];
    if (isColdLoad && billBox) billBox.classList.add('is-loading-lang');

    let langData = dictCache.vi;
    try {
        langData = await getLangData(lang);
    } catch (_) {
        showToast('Không tải được từ điển ngôn ngữ, hiển thị tiếng Việt', 'warning', 2200);
    } finally {
        if (billBox) billBox.classList.remove('is-loading-lang');
    }

    if (currentTab !== targetTab || currentBillLang !== lang) return;

    document.getElementById('txt-total-label').textContent = langData.total || 'TỔNG';

    const list = document.getElementById('bill-list');
    let html = '', total = 0;
    const tableOrder = getEffectiveTableOrder(targetTab);

    for (let id in tableOrder) {
        const qty = tableOrder[id];
        if (qty > 0 && ITEM_MAP[id]) {
            const sub = ITEM_MAP[id].price * qty;
            total += sub;
            const itemName = (lang !== 'vi' && langData.items && langData.items[id]) ? langData.items[id] : ITEM_MAP[id].name;
            html += `<div class="bill-row">
                <span class="bill-name">${escapeHtml(itemName)} <b>x${qty}</b></span>
                <span class="bill-price">${sub.toLocaleString()}đ</span>
            </div>`;
        }
    }
    list.innerHTML = html;
    document.getElementById('bill-total').textContent = total.toLocaleString();
    if (isQrView) {
        loadDynamicVietQr(targetTab, total);
    }
}

// =========================================================================
// READ-ONLY MULTI-LANGUAGE MENU CATALOG (STAFF POINT-AND-SHOW VIEW)
// =========================================================================
function setActiveCatalogPill(idx) {
    const nav = document.getElementById('catalog-cat-nav');
    if (!nav) return;
    nav.querySelectorAll('.cat-pill').forEach((btn, i) => {
        btn.classList.toggle('active', i === idx);
    });
}

function initCatalogCatNav() {
    const nav = document.getElementById('catalog-cat-nav');
    if (!nav || nav.dataset.initialized === 'true') return;
    nav.innerHTML = menuData.map((g, idx) => {
        const shortLabel = SHORT_CAT_LABELS[idx] || g.cat;
        return `<button type="button" class="cat-pill${idx === 0 ? ' active' : ''}" data-catalog-cat-idx="${idx}">${escapeHtml(shortLabel)}</button>`;
    }).join('');
    nav.dataset.initialized = 'true';
}

function openCatalog() {
    const overlay = document.getElementById('catalog-overlay');
    if (!overlay) return;
    triggerHaptic('nav');
    initCatalogCatNav();
    isCatalogOpen = true;
    catalogLang = 'vi';
    highlightedCatalogItemIds.clear();

    document.body.classList.add('catalog-open');
    overlay.classList.remove('hidden');
    overlay.dataset.catalogLang = 'vi';

    const flagEl = document.getElementById('catalog-flag');
    if (flagEl) flagEl.textContent = LANG_FLAGS.vi;

    document.querySelectorAll('#catalog-lang-bar .catalog-lang-btn').forEach(btn => {
        btn.classList.toggle('active-lang', btn.dataset.catalogLang === 'vi');
    });

    const scrollBody = document.getElementById('catalog-scroll-body');
    if (scrollBody) scrollBody.scrollTop = 0;
    setActiveCatalogPill(0);

    renderCatalogMenu('vi');
}

function closeCatalog() {
    const overlay = document.getElementById('catalog-overlay');
    if (!isCatalogOpen && (!overlay || overlay.classList.contains('hidden'))) return;
    triggerHaptic('nav');
    isCatalogOpen = false;
    if (catalogCatObserver) {
        catalogCatObserver.disconnect();
        catalogCatObserver = null;
    }
    if (overlay) overlay.classList.add('hidden');
    document.body.classList.remove('catalog-open');
    updateScrollCheckoutButton();
}

function changeCatalogLang(lang) {
    if (!lang || !isCatalogOpen) return;
    triggerHaptic('nav');
    catalogLang = lang;

    const overlay = document.getElementById('catalog-overlay');
    if (overlay) overlay.dataset.catalogLang = lang;

    const flagEl = document.getElementById('catalog-flag');
    if (flagEl && LANG_FLAGS[lang]) flagEl.textContent = LANG_FLAGS[lang];

    document.querySelectorAll('#catalog-lang-bar .catalog-lang-btn').forEach(btn => {
        btn.classList.toggle('active-lang', btn.dataset.catalogLang === lang);
    });

    renderCatalogMenu(lang);
}

function scrollToCatalogCat(idx) {
    const target = document.getElementById(`catalog-cat-sec-${idx}`);
    if (!target) return;
    triggerHaptic('nav');
    setActiveCatalogPill(idx);
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function toggleCatalogItemHighlight(rowEl) {
    if (!rowEl) return;
    const itemId = Number(rowEl.dataset.catalogItemId);
    if (Number.isNaN(itemId)) return;
    triggerHaptic('nav');
    if (highlightedCatalogItemIds.has(itemId)) {
        highlightedCatalogItemIds.delete(itemId);
        rowEl.classList.remove('is-highlighted');
    } else {
        highlightedCatalogItemIds.add(itemId);
        rowEl.classList.add('is-highlighted');
    }
}

async function renderCatalogMenu(lang = 'vi') {
    const listEl = document.getElementById('catalog-list');
    const scrollBody = document.getElementById('catalog-scroll-body');
    if (!listEl) return;

    const targetLang = lang;
    const isColdLoad = targetLang !== 'vi' && !dictCache[targetLang];
    if (isColdLoad) listEl.classList.add('is-loading-lang');

    let langData = dictCache.vi;
    try {
        langData = await getLangData(targetLang);
    } catch (_) {
        showToast('Không tải được từ điển ngôn ngữ, hiển thị tiếng Việt', 'warning', 2200);
    } finally {
        listEl.classList.remove('is-loading-lang');
    }

    if (!isCatalogOpen || catalogLang !== targetLang) return;

    let html = '';
    menuData.forEach((g, idx) => {
        html += `<div class="category-title catalog-cat-title" id="catalog-cat-sec-${idx}" data-catalog-cat-idx="${idx}">${escapeHtml(g.cat)}</div>`;
        g.items.forEach(i => {
            const translatedName = (targetLang !== 'vi' && langData.items && langData.items[i.id])
                ? langData.items[i.id]
                : i.name;
            const showViSub = targetLang !== 'vi';
            const isHighlighted = highlightedCatalogItemIds.has(i.id);

            html += `<div class="catalog-item${isHighlighted ? ' is-highlighted' : ''}" data-catalog-item-id="${i.id}">
                <div class="catalog-item-main">
                    <div class="catalog-item-name">${escapeHtml(translatedName)}</div>
                    ${showViSub ? `<div class="catalog-item-vi">(${escapeHtml(i.name)})</div>` : ''}
                </div>
                <div class="catalog-item-price">${i.price.toLocaleString()}đ</div>
            </div>`;
        });
    });

    listEl.innerHTML = html;

    if (typeof IntersectionObserver !== 'undefined' && scrollBody) {
        if (catalogCatObserver) catalogCatObserver.disconnect();
        catalogCatObserver = new IntersectionObserver((entries) => {
            entries.forEach(entry => {
                if (entry.isIntersecting) {
                    const idx = Number(entry.target.dataset.catalogCatIdx);
                    if (!Number.isNaN(idx)) setActiveCatalogPill(idx);
                }
            });
        }, { root: scrollBody, rootMargin: '-5% 0px -78% 0px', threshold: 0 });
        listEl.querySelectorAll('.catalog-cat-title[data-catalog-cat-idx]').forEach(el => {
            catalogCatObserver.observe(el);
        });
    }
}

document.addEventListener('click', (e) => {
    const tableCard = e.target.closest('.table-card[data-table]');
    if (tableCard) {
        selectTable(Number(tableCard.dataset.table));
        return;
    }

    const qtyBtn = e.target.closest('#menu-list .btn-qty[data-item-id]');
    if (qtyBtn) {
        updateQty(Number(qtyBtn.dataset.itemId), Number(qtyBtn.dataset.delta));
        return;
    }

    const catPill = e.target.closest('#menu-cat-nav .cat-pill[data-cat-idx]');
    if (catPill) {
        scrollToMenuCategory(Number(catPill.dataset.catIdx));
        return;
    }

    const langBtn = e.target.closest('#lang-grid .lang-btn[data-lang]');
    if (langBtn) {
        changeLang(langBtn.dataset.lang);
        return;
    }

    const catalogLangBtn = e.target.closest('#catalog-lang-bar .catalog-lang-btn[data-catalog-lang]');
    if (catalogLangBtn) {
        changeCatalogLang(catalogLangBtn.dataset.catalogLang);
        return;
    }

    const catalogCatPill = e.target.closest('#catalog-cat-nav .cat-pill[data-catalog-cat-idx]');
    if (catalogCatPill) {
        scrollToCatalogCat(Number(catalogCatPill.dataset.catalogCatIdx));
        return;
    }

    const catalogItemRow = e.target.closest('#catalog-list .catalog-item[data-catalog-item-id]');
    if (catalogItemRow) {
        toggleCatalogItemHighlight(catalogItemRow);
        return;
    }

    const actionEl = e.target.closest('[data-action]');
    if (actionEl) {
        switch (actionEl.dataset.action) {
            case 'toggle-sound': toggleSound(); break;
            case 'toggle-dark': toggleDarkMode(); break;
            case 'open-fb-inspector': openFirebaseInspector(); break;
            case 'lock-bill': lockBill(); break;
            case 'toggle-qr': toggleQrView(); break;
            case 'unlock-bill': unlockBill(); break;
            case 'pay-bill': payBill(); break;
            case 'scroll-checkout': scrollToCheckoutButton(); break;
            case 'open-catalog': openCatalog(); break;
            case 'close-catalog': closeCatalog(); break;
        }
    }
});

initMenuDOM();
runPaperFlipEntrance();
