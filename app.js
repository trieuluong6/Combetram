import { initializeApp } from "https://www.gstatic.com/firebasejs/12.14.0/firebase-app.js";
import {
    getDatabase,
    ref,
    child,
    set as _fbSet,
    update as _fbUpdate,
    remove as _fbRemove,
    onValue as _fbOnValue,
    onChildAdded as _fbOnChildAdded,
    onChildChanged as _fbOnChildChanged,
    onChildRemoved as _fbOnChildRemoved,
    push as _fbPush,
    onDisconnect,
    runTransaction,
    query,
    orderByChild,
    startAt,
    endAt,
    limitToFirst
} from "https://www.gstatic.com/firebasejs/12.14.0/firebase-database.js";

import { menu } from "./menu.js";

const firebaseConfig = {
    apiKey: "AIzaSyDVgtCsFzrPOqRWBqoncZrsZsRdCn7wTWo",
    authDomain: "combetram.firebaseapp.com",
    databaseURL: "https://combetram-default-rtdb.asia-southeast1.firebasedatabase.app",
    projectId: "combetram",
    storageBucket: "combetram.firebasestorage.app",
    messagingSenderId: "727819537743",
    appId: "1:727819537743:web:36078910a5b351866f893a"
};

const app = initializeApp(firebaseConfig);
const database = getDatabase(app);
const dbRef = ref(database, 'combetram_v6_data');

// ─── TRẠNG THÁI ĐỒNG BỘ & KẾT NỐI KHỞI TẠO SỚM (TRÁNH LỖI TDZ KHI BOOT) ───
let isFirebaseConnected = false;
let hasEverConnected = false;
const pendingDeltas = {};
const localEchoDeltas = {};
const initialBranchesLoaded = new Set();
const inFlightItemCommits = new Map(); // tableId -> Set<Promise>
const payingTables = new Set();
const localPaymentEchoTables = new Set();
const lockInProgressTables = new Set();

// ─── CẤU HÌNH & TẠO MÃ VIETQR ĐỘNG THEO TỔNG BILL ────────────────────
const VIETQR_CONFIG = {
    bankId: 'TCB',                          // Techcombank (BIN: 970407)
    accountNo: 'MS00P00000000449397',        // Mã QR cửa hàng Quỳnh Trâm (trích xuất từ mã QR gốc)
    fallbackAccountNo: '1828591991',        // Số tài khoản Techcombank dự phòng
    accountName: 'LUONG THI QUYNH TRAM',    // Tên chủ tài khoản không dấu
    template: 'compact2'                    // 'compact2' | 'compact' | 'qr_only' | 'print'
};

let initialStaticQrSrc = '';
let currentAppliedQrUrl = '';
let latestRequestedQrUrl = '';

(function captureInitialQrSource() {
    const qrImg = document.getElementById('payment-qr');
    if (!qrImg) return;
    initialStaticQrSrc = qrImg.getAttribute('src') || qrImg.src || '';
})();

function formatVietQrAddInfo(tab) {
    const raw = getTableDisplayName(tab)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'D')
        .replace(/[^A-Za-z0-9 ]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toUpperCase();
    return (raw || `BAN ${tab}`).slice(0, 25);
}

function buildDynamicVietQrUrl(tab, amount, overrideAccountNo = '', templateOverride = '') {
    const cleanAmount = Math.max(0, Math.round(Number(amount) || 0));
    if (cleanAmount <= 0) return '';

    const bankId = (VIETQR_CONFIG.bankId || '').trim();
    const accountNo = (overrideAccountNo || VIETQR_CONFIG.accountNo || '').trim();
    const template = (templateOverride || VIETQR_CONFIG.template || 'compact2').trim();
    const accountName = (VIETQR_CONFIG.accountName || '').trim();

    if (!bankId || !accountNo) return '';

    const params = new URLSearchParams();
    params.set('amount', String(cleanAmount));
    params.set('addInfo', formatVietQrAddInfo(tab));
    if (accountName) params.set('accountName', accountName);

    return `https://img.vietqr.io/image/${encodeURIComponent(bankId)}-${encodeURIComponent(accountNo)}-${encodeURIComponent(template)}.png?${params.toString()}`;
}

function setQrLoadingState(isLoading) {
    const box = document.getElementById('qr-bill-box');
    if (box) box.classList.toggle('is-loading', Boolean(isLoading));
}

function setQrFallbackNote(show) {
    const note = document.getElementById('qr-fallback-note');
    if (note) note.classList.toggle('hidden', !show);
}

function loadDynamicQrCandidate(qrImg, candidates, idx = 0, totalAmount = 0) {
    if (idx >= candidates.length) {
        latestRequestedQrUrl = '';
        setQrLoadingState(false);
        if (initialStaticQrSrc && currentAppliedQrUrl !== initialStaticQrSrc) {
            currentAppliedQrUrl = initialStaticQrSrc;
            qrImg.src = initialStaticQrSrc;
        }
        if (totalAmount > 0) {
            const failedKey = candidates[0] || 'vietqr';
            if (loadDynamicQrCandidate.lastErrorKey !== failedKey) {
                loadDynamicQrCandidate.lastErrorKey = failedKey;
                recordFbError('QR_FALLBACK', 'Lỗi tải VietQR động, chuyển sang QR tĩnh', Number(currentTab) || null);
            }
        }
        setQrFallbackNote(totalAmount > 0);
        if (billViewMode === 'qr') {
            requestAnimationFrame(() => syncBillFlipHeight(true));
        }
        return;
    }

    const url = candidates[idx];
    const loader = new Image();
    loader.onload = () => {
        if (latestRequestedQrUrl !== candidates[0]) return;
        currentAppliedQrUrl = url;
        setQrLoadingState(false);
        setQrFallbackNote(false);
        qrImg.src = url;
        if (billViewMode === 'qr') {
            requestAnimationFrame(() => syncBillFlipHeight(true));
        }
    };
    loader.onerror = () => {
        if (latestRequestedQrUrl !== candidates[0]) return;
        loadDynamicQrCandidate(qrImg, candidates, idx + 1, totalAmount);
    };
    loader.src = url;
}

function updateDynamicVietQr(tab, totalAmount) {
    const qrImg = document.getElementById('payment-qr');
    if (!qrImg) return;

    const cleanAmount = Math.max(0, Math.round(Number(totalAmount) || 0));
    const primaryUrl = buildDynamicVietQrUrl(tab, cleanAmount);
    if (!primaryUrl) {
        latestRequestedQrUrl = '';
        setQrLoadingState(false);
        if (initialStaticQrSrc && currentAppliedQrUrl !== initialStaticQrSrc) {
            currentAppliedQrUrl = initialStaticQrSrc;
            qrImg.src = initialStaticQrSrc;
        }
        setQrFallbackNote(cleanAmount > 0);
        return;
    }

    const candidates = [primaryUrl];
    const fallbackAcc = (VIETQR_CONFIG.fallbackAccountNo || '').trim();
    if (fallbackAcc && fallbackAcc !== (VIETQR_CONFIG.accountNo || '').trim()) {
        const fallbackUrl = buildDynamicVietQrUrl(tab, cleanAmount, fallbackAcc);
        if (fallbackUrl && fallbackUrl !== primaryUrl) candidates.push(fallbackUrl);
    }

    if (candidates.includes(currentAppliedQrUrl)) {
        setQrLoadingState(false);
        setQrFallbackNote(false);
        return;
    }
    if (primaryUrl === latestRequestedQrUrl) return;
    latestRequestedQrUrl = primaryUrl;
    setQrFallbackNote(false);
    setQrLoadingState(true);
    loadDynamicQrCandidate(qrImg, candidates, 0, cleanAmount);
}


// ─── ĐỒNG BỘ GIỜ SERVER FIREBASE ──────────────────────────────────────

let serverTimeOffset = 0;
let hasServerTimeOffset = false;
onValue(ref(database, '.info/serverTimeOffset'), (snap) => {
    const offset = Number(snap.val());
    if (Number.isFinite(offset)) {
        const prevOffset = serverTimeOffset;
        serverTimeOffset = offset;
        const firstSync = !hasServerTimeOffset;
        hasServerTimeOffset = true;
        if (firstSync || Math.abs(offset - prevOffset) >= 3000) {
            bindActiveSessionsListeners(true);
        }
    }
});
function getServerNow() {
    return Date.now() + serverTimeOffset;
}

// ─── HELPER FETCH CÓ TIMEOUT CHỐNG TREO PROXY/API ─────────────────────
async function fetchWithTimeout(url, options = {}, timeoutMs = 5500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

// ─── ĐO LƯỜNG THỤ ĐỘNG & PAYLOAD JSON FIREBASE (0 byte mạng, 0 render khi đóng) ───
let fbDownBytes = 0, fbUpBytes = 0;
const FB_RTT_WINDOW = 10;
const FB_ERROR_MAX = 8;
const fbMetrics = {
    inFlightOps: new Map(),
    nextOpId: 1,
    directRttSamples: [],
    lastDirectRtt: null,
    txRttSamples: [],
    lastTxRtt: null,
    lastTxPasses: 0,
    txRetryCount: 0,
    disconnectCount: 0,
    salesDownBytes: 0,
    salesUpBytes: 0,
    salesOps: 0,
    rtDownBytes: 0,
    rtUpBytes: 0,
    rtOps: 0,
    errors: [],
    hasUnreadError: false
};
let fbInspectorOpen = false;
let fbInspectorTimer = null;
let lastHealthDotState = 'ok';

const perfMetrics = {
    longTaskCount: 0,
    maxLongTaskMs: 0,
    longTaskSupported: false,
    fps: null,
    eventLoopLagMs: 0,
    maxEventLoopLagMs: 0
};
let perfRafId = 0;
let perfLagTimer = null;
let perfFrameCount = 0;
let perfFpsWindowStart = 0;
let perfExpectedTick = 0;

(function initPassiveLongTaskObserver() {
    if (typeof PerformanceObserver === 'undefined') return;
    try {
        const supported = PerformanceObserver.supportedEntryTypes;
        if (Array.isArray(supported) && !supported.includes('longtask')) return;
        const observer = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
                perfMetrics.longTaskCount++;
                if (entry.duration > perfMetrics.maxLongTaskMs) {
                    perfMetrics.maxLongTaskMs = entry.duration;
                }
                if (entry.duration >= 350) {
                    const tabNum = Number(currentTab);
                    let viewCtx = 'Màn hình chính';
                    if (tabNum) {
                        const modeTxt = data.locked?.[tabNum]
                            ? (billViewMode === 'qr' ? 'Mã QR' : 'Xem bill')
                            : 'Chọn món';
                        viewCtx = `Bàn ${tabNum} (${modeTxt})`;
                    }
                    recordFbError('UI_FREEZE', `Đơ giao diện ${Math.round(entry.duration)}ms tại ${viewCtx}`);
                }
            }
        });
        observer.observe({ type: 'longtask', buffered: true });
        perfMetrics.longTaskSupported = true;
    } catch (e) {}
})();

function startInspectorPerfSampler() {
    stopInspectorPerfSampler();
    perfFrameCount = 0;
    perfFpsWindowStart = performance.now();
    perfMetrics.fps = null;
    perfMetrics.eventLoopLagMs = 0;
    perfMetrics.maxEventLoopLagMs = 0;
    perfExpectedTick = performance.now() + 250;

    const tickFrame = (now) => {
        if (!fbInspectorOpen || document.hidden) {
            perfRafId = 0;
            return;
        }
        perfFrameCount++;
        const elapsed = now - perfFpsWindowStart;
        if (elapsed >= 500) {
            perfMetrics.fps = Math.min(120, Math.round((perfFrameCount * 1000) / elapsed));
            perfFrameCount = 0;
            perfFpsWindowStart = now;
        }
        perfRafId = requestAnimationFrame(tickFrame);
    };
    perfRafId = requestAnimationFrame(tickFrame);

    perfLagTimer = setInterval(() => {
        const now = performance.now();
        const drift = Math.max(0, Math.round(now - perfExpectedTick));
        perfMetrics.eventLoopLagMs = drift;
        if (drift > perfMetrics.maxEventLoopLagMs) {
            perfMetrics.maxEventLoopLagMs = drift;
        }
        perfExpectedTick = now + 250;
    }, 250);
}

function stopInspectorPerfSampler() {
    if (perfRafId) {
        cancelAnimationFrame(perfRafId);
        perfRafId = 0;
    }
    if (perfLagTimer) {
        clearInterval(perfLagTimer);
        perfLagTimer = null;
    }
}

function classifyFbRef(refOrQuery) {
    try {
        const target = refOrQuery?.ref || refOrQuery;
        const str = typeof target?.toString === 'function' ? target.toString() : '';
        if (str.includes('/combetram_v6_data')) return 'sales';
    } catch (e) {}
    return 'rt';
}

function extractTableFromRef(refArg) {
    try {
        const target = refArg?.ref || refArg;
        const str = typeof target?.toString === 'function' ? target.toString() : '';
        const m = str.match(/\/combetram_v6_data\/(?:orders|locked|times)\/([1-9])(?:\/|$)/);
        return m ? Number(m[1]) : null;
    } catch (e) {
        return null;
    }
}

function recordFbTraffic(bucket, direction, bytes) {
    if (direction === 'down') {
        fbDownBytes += bytes;
        if (bucket === 'sales') {
            fbMetrics.salesDownBytes += bytes;
            fbMetrics.salesOps++;
        } else {
            fbMetrics.rtDownBytes += bytes;
            fbMetrics.rtOps++;
        }
    } else {
        fbUpBytes += bytes;
        if (bucket === 'sales') {
            fbMetrics.salesUpBytes += bytes;
            fbMetrics.salesOps++;
        } else {
            fbMetrics.rtUpBytes += bytes;
            fbMetrics.rtOps++;
        }
    }
}

function recordDirectRtt(ms) {
    fbMetrics.lastDirectRtt = ms;
    fbMetrics.directRttSamples.push(ms);
    if (fbMetrics.directRttSamples.length > FB_RTT_WINDOW) {
        fbMetrics.directRttSamples.shift();
    }
    updateHealthDot();
}

function recordTxRtt(ms, passes) {
    fbMetrics.lastTxRtt = ms;
    fbMetrics.lastTxPasses = passes;
    if (passes > 1) fbMetrics.txRetryCount++;
    fbMetrics.txRttSamples.push(ms);
    if (fbMetrics.txRttSamples.length > FB_RTT_WINDOW) {
        fbMetrics.txRttSamples.shift();
    }
    updateHealthDot();
}

function beginInFlightOp(kind, bucket, table = null) {
    const id = fbMetrics.nextOpId++;
    fbMetrics.inFlightOps.set(id, {
        kind,
        bucket,
        table,
        startedAt: performance.now(),
        warnedHang: false
    });
    if (bucket === 'sales') updateHealthDot();
    return id;
}

function endInFlightOp(id) {
    const op = fbMetrics.inFlightOps.get(id);
    fbMetrics.inFlightOps.delete(id);
    if (op?.bucket === 'sales') updateHealthDot();
}

function checkStalledInFlightOps(nowPerf = performance.now()) {
    for (const op of fbMetrics.inFlightOps.values()) {
        if (op.bucket !== 'sales' || op.warnedHang) continue;
        if ((nowPerf - op.startedAt) >= 8000) {
            op.warnedHang = true;
            const label = op.kind === 'tx' ? 'transaction' : 'ghi dữ liệu';
            recordFbError('OP_HANG', `Lệnh ${label} treo >8s chưa phản hồi`, op.table);
        }
    }
}

function formatClockTime(d = new Date()) {
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
}

let isRecordingFbError = false;
function recordFbError(code, message, table = null) {
    if (isRecordingFbError) return;
    isRecordingFbError = true;
    try {
        const prefix = table ? `Bàn ${table}: ` : '';
        const cleanCode = String(code || 'ERR');
        const cleanMsg = `${prefix}${String(message || 'Lỗi không xác định')}`;
        const nowStr = formatClockTime();

        const existingIdx = fbMetrics.errors.findIndex(
            (e) => e.code === cleanCode && e.msg === cleanMsg
        );
        if (existingIdx !== -1) {
            const existing = fbMetrics.errors[existingIdx];
            existing.time = nowStr;
            existing.count = (existing.count || 1) + 1;
            if (existingIdx > 0) {
                fbMetrics.errors.splice(existingIdx, 1);
                fbMetrics.errors.unshift(existing);
            }
        } else {
            fbMetrics.errors.unshift({
                time: nowStr,
                code: cleanCode,
                msg: cleanMsg,
                count: 1
            });
            if (fbMetrics.errors.length > FB_ERROR_MAX) {
                fbMetrics.errors.length = FB_ERROR_MAX;
            }
        }
        if (!fbInspectorOpen) {
            fbMetrics.hasUnreadError = true;
        }
        updateHealthDot();
    } finally {
        isRecordingFbError = false;
    }
}

function extractAppSourceLocation(rawText) {
    if (!rawText) return null;
    const str = String(rawText);
    if (/^(?:chrome|moz|safari-web)-extension:\/\//i.test(str)) return null;
    const match = str.match(/((?:app|menu|dict|sound)\.js|index\.html)(?:\?[^:\s)]*)?:(\d+)(?::(\d+))?/i);
    if (match) {
        return `${match[1]}:${match[2]}`;
    }
    if (typeof window !== 'undefined' && window.location?.origin && str.includes(window.location.origin)) {
        const tail = str.split('/').pop() || '';
        return tail.replace(/\?[^:]*/, '').slice(0, 48) || 'local';
    }
    return null;
}

(function initCrashBlackboxListeners() {
    if (typeof window === 'undefined') return;

    window.addEventListener('error', (event) => {
        if (!event) return;
        const target = event.target;
        if (target && target !== window && (target.tagName === 'SCRIPT' || target.tagName === 'IMG' || target.tagName === 'LINK')) {
            const rawUrl = target.src || target.href || '';
            const assetMatch = rawUrl.match(/((?:app|menu|dict|sound)\.js|style\.css|payment-qr\.png)/i);
            if (assetMatch) {
                recordFbError('ASSET_ERR', `Không tải được tệp ${assetMatch[1]}`);
            }
            return;
        }

        const loc = extractAppSourceLocation(event.filename) || extractAppSourceLocation(event.error?.stack);
        if (!loc) return;
        const rawMsg = event.message || event.error?.message || 'Lỗi thực thi JavaScript';
        const cleanMsg = String(rawMsg).replace(/^Uncaught\s+\w*Error:\s*/i, '').slice(0, 140);
        recordFbError('RUNTIME_ERR', `${cleanMsg} (${loc})`);
    }, true);

    window.addEventListener('unhandledrejection', (event) => {
        const reason = event?.reason;
        if (!reason) return;
        if (reason.name === 'AbortError') return;

        const stack = typeof reason === 'object' ? reason.stack : '';
        if (stack && /(?:chrome|moz|safari-web)-extension:\/\//i.test(String(stack)) && !extractAppSourceLocation(stack)) {
            return;
        }
        const loc = extractAppSourceLocation(stack);
        const rawMsg = typeof reason === 'string'
            ? reason
            : (reason.message || reason.code || 'Promise bị từ chối chưa xử lý');
        const cleanMsg = String(rawMsg).slice(0, 140);
        recordFbError('PROMISE_ERR', loc ? `${cleanMsg} (${loc})` : cleanMsg);
    });
})();

function getSyncQueueSnapshot(nowPerf = performance.now(), nowServer = getServerNow()) {
    let pendingItems = 0;
    let pendingQty = 0;
    const pendingByTable = new Map();
    if (typeof pendingDeltas === 'object' && pendingDeltas !== null) {
        for (const [rawTab, items] of Object.entries(pendingDeltas)) {
            if (!items || typeof items !== 'object') continue;
            let tableItems = 0;
            for (const delta of Object.values(items)) {
                const absDelta = Math.abs(Number(delta) || 0);
                if (absDelta > 0) {
                    tableItems++;
                    pendingQty += absDelta;
                }
            }
            if (tableItems > 0) {
                const tabNum = Number(rawTab);
                pendingItems += tableItems;
                pendingByTable.set(tabNum, tableItems);
            }
        }
    }

    let inFlightSales = 0;
    let oldestMs = 0;
    const inFlightByTable = new Map();
    for (const op of fbMetrics.inFlightOps.values()) {
        if (op.bucket !== 'sales') continue;
        inFlightSales++;
        if (op.table) {
            inFlightByTable.set(op.table, (inFlightByTable.get(op.table) || 0) + 1);
        }
        const ageMs = Math.max(0, nowPerf - op.startedAt);
        if (ageMs > oldestMs) oldestMs = ageMs;
    }

    if (typeof inFlightItemCommits !== 'undefined' && inFlightItemCommits instanceof Map) {
        for (const [tabNum, commits] of inFlightItemCommits.entries()) {
            const count = commits?.size || 0;
            if (count > (inFlightByTable.get(tabNum) || 0)) {
                inFlightByTable.set(tabNum, count);
            }
        }
    }

    let echoItems = 0;
    let echoQty = 0;
    const echoByTable = new Map();
    if (typeof localEchoDeltas === 'object' && localEchoDeltas !== null) {
        for (const [rawTab, items] of Object.entries(localEchoDeltas)) {
            if (!items || typeof items !== 'object') continue;
            let tableEchoItems = 0;
            for (const delta of Object.values(items)) {
                const absDelta = Math.abs(Number(delta) || 0);
                if (absDelta > 0) {
                    tableEchoItems++;
                    echoQty += absDelta;
                }
            }
            if (tableEchoItems > 0) {
                echoItems += tableEchoItems;
                echoByTable.set(Number(rawTab), tableEchoItems);
            }
        }
    }

    const localLocks = [];
    if (typeof lockInProgressTables !== 'undefined') {
        for (const t of lockInProgressTables) localLocks.push(`Chốt B${t}`);
    }
    if (typeof payingTables !== 'undefined') {
        for (const t of payingTables) localLocks.push(`Thu B${t}`);
    }
    if (typeof localPaymentEchoTables !== 'undefined') {
        for (const t of localPaymentEchoTables) {
            if (!payingTables.has(t)) localLocks.push(`Chờ xóa B${t}`);
        }
    }

    const remotePaying = [];
    if (typeof getActiveRemotePayingByTable === 'function') {
        const remoteMap = getActiveRemotePayingByTable(nowServer);
        for (const [t, info] of remoteMap.entries()) {
            const heldSec = Math.max(0, Math.round((nowServer - Number(info.ts || nowServer)) / 1000));
            remotePaying.push(`Máy khác thu B${t} (${heldSec}s)`);
        }
    }

    const requiredBranches = ['orders', 'locked', 'times'];
    const loadedBranchCount = typeof initialBranchesLoaded !== 'undefined' ? initialBranchesLoaded.size : 3;
    const missingBranches = typeof initialBranchesLoaded !== 'undefined'
        ? requiredBranches.filter(b => !initialBranchesLoaded.has(b))
        : [];

    return {
        pendingItems,
        pendingQty,
        pendingByTable,
        inFlightSales,
        inFlightByTable,
        echoItems,
        echoQty,
        echoByTable,
        localLocks,
        remotePaying,
        loadedBranchCount,
        missingBranches,
        totalUnsynced: pendingItems + inFlightSales,
        oldestSec: oldestMs / 1000
    };
}

function updateHealthDot() {
    const dotEl = document.getElementById('fb-health-dot');
    if (!dotEl) return;

    const isOffline = (typeof navigator !== 'undefined' && navigator.onLine === false)
        || (typeof hasEverConnected !== 'undefined' && hasEverConnected && !isFirebaseConnected);

    let nextState = 'ok';
    if (isOffline || fbMetrics.hasUnreadError) {
        nextState = 'error';
    } else {
        const queue = getSyncQueueSnapshot();
        const slowDirect = fbMetrics.lastDirectRtt !== null && fbMetrics.lastDirectRtt > 800;
        const slowTx = fbMetrics.lastTxRtt !== null && fbMetrics.lastTxRtt > 1000;
        if (queue.totalUnsynced > 0 || queue.echoItems > 0 || slowDirect || slowTx) {
            nextState = 'warn';
        }
    }

    if (nextState === lastHealthDotState) return;
    lastHealthDotState = nextState;
    dotEl.className = `fb-health-dot is-${nextState}`;
}

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
function formatBytes(n) {
    if (n < 1024) return `${n}B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
    return `${(n / 1024 / 1024).toFixed(2)}MB`;
}
function byteSizeOf(data) {
    try {
        const json = JSON.stringify(data);
        if (json === undefined) return 0;
        if (textEncoder) return textEncoder.encode(json).length;
        return new Blob([json]).size;
    } catch (e) {
        return 0;
    }
}
const netFlashAnimations = new WeakMap();
function flashNetValue(el, direction) {
    if (!el?.animate) return;
    const prev = netFlashAnimations.get(el);
    if (prev) prev.cancel();
    const isDark = document.body.classList.contains('dark-mode');
    const isDown = direction === 'down';
    const color = isDown ? (isDark ? '#81c784' : '#2e7d32') : (isDark ? '#ef9a9a' : '#c62828');
    const glow = isDown ? (isDark ? 'rgba(129,199,132,0.8)' : 'rgba(76,175,80,0.7)') : (isDark ? 'rgba(239,154,154,0.8)' : 'rgba(244,67,54,0.7)');
    const anim = el.animate([
        { color, textShadow: `0 0 6px ${glow}`, transform: 'scale(1.12)' },
        { color: 'var(--text-muted)', textShadow: 'none', transform: 'scale(1)' }
    ], { duration: 700, easing: 'ease' });
    netFlashAnimations.set(el, anim);
    anim.onfinish = anim.oncancel = () => {
        if (netFlashAnimations.get(el) === anim) netFlashAnimations.delete(el);
    };
}
function updateNetWidget(direction) {
    const downEl = document.getElementById('net-down-val');
    const upEl = document.getElementById('net-up-val');
    if (downEl) downEl.textContent = `↓${formatBytes(fbDownBytes)}`;
    if (upEl) upEl.textContent = `↑${formatBytes(fbUpBytes)}`;
    if (direction === 'down' && downEl) flashNetValue(downEl, 'down');
    if (direction === 'up' && upEl) flashNetValue(upEl, 'up');
}
function trackDirectWrite(refArg, bytes, promise) {
    const bucket = classifyFbRef(refArg);
    const table = extractTableFromRef(refArg);
    recordFbTraffic(bucket, 'up', bytes);
    updateNetWidget('up');
    const opId = beginInFlightOp('write', bucket, table);
    const startedAt = performance.now();
    return promise.then((res) => {
        const rtt = Math.max(1, Math.round(performance.now() - startedAt));
        endInFlightOp(opId);
        recordDirectRtt(rtt);
        return res;
    }, (err) => {
        endInFlightOp(opId);
        if (bucket === 'sales') {
            recordFbError('WRITE_ERR', err?.message || 'Lỗi ghi dữ liệu Firebase', table);
        }
        throw err;
    });
}
function set(refArg, value) { return trackDirectWrite(refArg, byteSizeOf(value), _fbSet(refArg, value)); }
function update(refArg, value) { return trackDirectWrite(refArg, byteSizeOf(value), _fbUpdate(refArg, value)); }
function remove(refArg) { return trackDirectWrite(refArg, byteSizeOf(null), _fbRemove(refArg)); }
function push(refArg) { return _fbPush(refArg); }
function transaction(refArg, updateFn, options) {
    const bucket = classifyFbRef(refArg);
    const table = extractTableFromRef(refArg);
    const opId = beginInFlightOp('tx', bucket, table);
    const startedAt = performance.now();
    let passes = 0;
    const wrappedUpdateFn = (cur) => {
        passes++;
        return updateFn(cur);
    };
    return runTransaction(refArg, wrappedUpdateFn, options).then((res) => {
        const rtt = Math.max(1, Math.round(performance.now() - startedAt));
        endInFlightOp(opId);
        recordTxRtt(rtt, passes);
        if (res?.committed) {
            recordFbTraffic(bucket, 'up', byteSizeOf(res.snapshot?.val()));
            updateNetWidget('up');
        }
        return res;
    }, (err) => {
        endInFlightOp(opId);
        recordFbError('TX_ERR', err?.message || 'Lỗi transaction Firebase', table);
        throw err;
    });
}
function onValue(refArg, callback, ...rest) {
    const bucket = classifyFbRef(refArg);
    return _fbOnValue(refArg, (snap) => {
        recordFbTraffic(bucket, 'down', byteSizeOf(snap.val()));
        updateNetWidget('down');
        callback(snap);
    }, ...rest);
}
function onChildAdded(refArg, callback, ...rest) {
    const bucket = classifyFbRef(refArg);
    return _fbOnChildAdded(refArg, (snap, prevKey) => {
        recordFbTraffic(bucket, 'down', byteSizeOf(snap.val()));
        updateNetWidget('down');
        callback(snap, prevKey);
    }, ...rest);
}
function onChildChanged(refArg, callback, ...rest) {
    const bucket = classifyFbRef(refArg);
    return _fbOnChildChanged(refArg, (snap, prevKey) => {
        recordFbTraffic(bucket, 'down', byteSizeOf(snap.val()));
        updateNetWidget('down');
        callback(snap, prevKey);
    }, ...rest);
}
function onChildRemoved(refArg, callback, ...rest) {
    const bucket = classifyFbRef(refArg);
    return _fbOnChildRemoved(refArg, (snap) => {
        recordFbTraffic(bucket, 'down', byteSizeOf(null));
        updateNetWidget('down');
        callback(snap);
    }, ...rest);
}

// ─── NON-BLOCKING MODAL & TOAST THAY THẾ ALERT/CONFIRM ─────────────────
let activeModalResolver = null;
let toastTimer = null;

function dismissToast() {
    const container = document.getElementById('app-toast-container');
    if (!container) return;
    clearTimeout(toastTimer);
    toastTimer = null;
    const current = container.firstElementChild;
    if (!current) return;
    current.classList.add('is-leaving');
    setTimeout(() => {
        if (current.parentNode === container) current.remove();
    }, 220);
}

function showToast(message, variant = 'info', durationMs = 3200) {
    const container = document.getElementById('app-toast-container');
    if (!container) return;

    const existing = container.firstElementChild;
    if (existing && !existing.classList.contains('is-leaving') && existing.dataset.variant === variant) {
        const textEl = existing.querySelector('.app-toast-text');
        if (textEl) textEl.textContent = message;
        playWaapiAnimation(
            existing,
            [
                { transform: 'scale(1)' },
                { transform: 'scale(1.04)', offset: 0.5 },
                { transform: 'scale(1)' }
            ],
            { duration: 240, easing: 'ease' }
        );
        clearTimeout(toastTimer);
        toastTimer = setTimeout(dismissToast, durationMs);
        return;
    }

    const toast = document.createElement('div');
    toast.className = `app-toast app-toast-${variant}`;
    toast.dataset.variant = variant;

    if (variant === 'loading') {
        const spinner = document.createElement('span');
        spinner.className = 'app-toast-spinner';
        spinner.setAttribute('aria-hidden', 'true');
        toast.appendChild(spinner);
    }

    const textSpan = document.createElement('span');
    textSpan.className = 'app-toast-text';
    textSpan.textContent = message;
    toast.appendChild(textSpan);

    container.replaceChildren(toast);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(dismissToast, durationMs);
}

function closeAppModal(result) {
    const backdrop = document.getElementById('app-modal-backdrop');
    if (backdrop) backdrop.classList.add('hidden');
    const resolver = activeModalResolver;
    activeModalResolver = null;
    if (resolver) resolver(result);
}

function showAppModal({
    title = 'Thông báo',
    message = '',
    confirmText = 'Xác nhận',
    cancelText = 'Hủy'
} = {}) {
    const backdrop = document.getElementById('app-modal-backdrop');
    const titleEl = document.getElementById('app-modal-title');
    const msgEl = document.getElementById('app-modal-message');
    const cancelBtn = document.getElementById('app-modal-cancel');
    const confirmBtn = document.getElementById('app-modal-confirm');

    if (activeModalResolver) {
        closeAppModal(false);
    }

    titleEl.textContent = title;
    msgEl.textContent = message;
    confirmBtn.textContent = confirmText;
    cancelBtn.textContent = cancelText;
    backdrop.classList.remove('hidden');

    return new Promise((resolve) => {
        activeModalResolver = resolve;
        requestAnimationFrame(() => confirmBtn.focus());
    });
}

(function bindAppModalEvents() {
    const backdrop = document.getElementById('app-modal-backdrop');
    const cancelBtn = document.getElementById('app-modal-cancel');
    const confirmBtn = document.getElementById('app-modal-confirm');
    if (!backdrop || !cancelBtn || !confirmBtn) return;

    cancelBtn.addEventListener('click', () => closeAppModal(false));
    confirmBtn.addEventListener('click', () => closeAppModal(true));
    backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeAppModal(false);
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            if (printPreviewOpen) {
                e.preventDefault();
                closePrintPreview();
                return;
            }
            if (fbInspectorOpen) {
                e.preventDefault();
                closeFirebaseInspector();
                return;
            }
            if (activeModalResolver) {
                e.preventDefault();
                closeAppModal(false);
            }
        }
    });
})();

// ─── KHÓA CỨNG BILL & MÃ QR (CHẶN BÔI ĐEN, COPY, NHẤN GIỮ LƯU ẢNH) ────
(function initBillAndQrLock() {
    const shell = document.getElementById('bill-flip-shell');
    const qrImg = document.getElementById('payment-qr');
    if (qrImg) {
        qrImg.draggable = false;
        qrImg.setAttribute('draggable', 'false');
    }
    if (!shell) return;
    const blockEvent = (e) => {
        if (e.target?.closest?.('#btn-print-bill')) return;
        e.preventDefault();
        e.stopPropagation();
        return false;
    };
    ['contextmenu', 'selectstart', 'copy', 'cut', 'dragstart'].forEach((evt) => {
        shell.addEventListener(evt, blockEvent, { capture: true });
        if (qrImg) qrImg.addEventListener(evt, blockEvent, { capture: true });
    });
})();

let currentBillLang = 'vi';
let currentTab = null;
let data = { orders: {}, locked: {}, times: {} };
let billWasShown = false;

// Chặn double-click / thao tác chồng chéo theo từng bàn khi đang thanh toán hoặc chốt/mở đơn lên Firebase.
let payingModalTable = null;
let payingHeartbeatTimer = null;

function syncLockButtonsState(tab = currentTab) {
    const tableNum = Number(tab);
    const isBusy = Boolean(tableNum && lockInProgressTables.has(tableNum));
    const hasItems = Boolean(tableNum && effectiveTableHasItems(tableNum));
    const checkoutBtn = document.getElementById('btn-checkout');
    const unlockBtn = document.querySelector('#bill-area [data-action="unlock-bill"]');
    if (checkoutBtn) {
        const disabled = isBusy || !hasItems;
        checkoutBtn.disabled = disabled;
        checkoutBtn.setAttribute('aria-disabled', String(disabled));
        checkoutBtn.classList.toggle('is-busy', isBusy);
        const labelEl = checkoutBtn.querySelector('.btn-action-label');
        if (labelEl) {
            labelEl.textContent = isBusy ? 'ĐANG CHỐT ĐƠN...' : 'CHỐT ĐƠN & XEM BILL';
        }
    }
    if (unlockBtn) {
        unlockBtn.disabled = isBusy;
        unlockBtn.setAttribute('aria-disabled', String(isBusy));
    }
}

function setPayButtonBusy(isBusy) {
    const payBtn = document.getElementById('btn-pay-confirm');
    if (!payBtn) return;
    payBtn.disabled = Boolean(isBusy);
    payBtn.setAttribute('aria-disabled', String(Boolean(isBusy)));
    payBtn.classList.toggle('is-busy', Boolean(isBusy));
    const labelEl = payBtn.querySelector('.btn-action-label');
    if (labelEl) {
        labelEl.textContent = isBusy ? 'ĐANG THANH TOÁN...' : 'XÁC NHẬN THANH TOÁN';
    }
}

function clearTableLockAndTimeOnServer(tab) {
    const key = String(tab);
    return Promise.allSettled([
        remove(child(lockedRef, key)),
        remove(child(timesRef, key))
    ]);
}

function getTableDisplayName(n) {
    const num = Number(n);
    if (num === 7) return 'BÀN TRONG HIÊN';
    if (num === 8) return 'NGOÀI ĐƯỜNG (TRÁI)';
    if (num === 9) return 'NGOÀI ĐƯỜNG (PHẢI)';
    return `BÀN ${num}`;
}

// ─── BILL ↔ QR: lật card + co/giãn chiều cao + cuộn đồng bộ ───
const BILL_FLIP_MS = 560;
let billViewMode = 'bill';
let billScrollAnimation = 0;

const QR_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.2"/><rect x="14" y="3" width="7" height="7" rx="1.2"/><rect x="3" y="14" width="7" height="7" rx="1.2"/><path d="M14 14h3v3h-3zM20 14v3M14 20h3M20 20h1"/></svg>';
const BILL_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 3h14v18l-2.3-1.5L14.4 21 12 19.5 9.6 21l-2.3-1.5L5 21V3z"/><path d="M8.5 8h7M8.5 12h7M8.5 16h4.5"/></svg>';

function syncQrToggleButtonUi(isQr) {
    const button = document.getElementById('btn-qr-toggle');
    if (!button) return;
    button.classList.toggle('is-qr-active', Boolean(isQr));
    const iconEl = document.getElementById('btn-qr-icon');
    const labelEl = document.getElementById('btn-qr-label');
    if (iconEl) iconEl.innerHTML = isQr ? BILL_ICON_SVG : QR_ICON_SVG;
    if (labelEl) labelEl.textContent = isQr ? 'XEM BILL' : 'MÃ QR';
}

function getBillFlipDom() {
    return {
        shell: document.getElementById('bill-flip-shell'),
        front: document.getElementById('bill-face-front'),
        back: document.getElementById('bill-face-qr')
    };
}

function activeBillFaceHeight(mode = billViewMode) {
    const { front, back } = getBillFlipDom();
    const face = mode === 'qr' ? back : front;
    return face ? Math.ceil(face.offsetHeight) : 0;
}

function syncBillFlipHeight(animate = false) {
    const { shell } = getBillFlipDom();
    if (!shell) return;
    const targetHeight = activeBillFaceHeight();
    if (!targetHeight) return;

    if (!animate) {
        shell.style.height = `${targetHeight}px`;
        return;
    }

    const currentHeight = Math.ceil(shell.getBoundingClientRect().height) || targetHeight;
    shell.style.height = `${currentHeight}px`;
    requestAnimationFrame(() => { shell.style.height = `${targetHeight}px`; });
}

function stopBillScrollAnimation() {
    if (billScrollAnimation) {
        cancelAnimationFrame(billScrollAnimation);
        billScrollAnimation = 0;
    }
}

function animateScrollToQrCenter(targetHeight) {
    const { shell } = getBillFlipDom();
    if (!shell) return;
    stopBillScrollAnimation();

    const shellTop = shell.getBoundingClientRect().top + window.scrollY;
    const predictedDocumentHeight = document.documentElement.scrollHeight
        - shell.getBoundingClientRect().height + targetHeight;
    const maxScroll = Math.max(0, predictedDocumentHeight - window.innerHeight);
    const targetY = Math.max(0, Math.min(maxScroll, shellTop + targetHeight / 2 - window.innerHeight / 2));
    const startY = window.scrollY;
    const distance = targetY - startY;
    if (Math.abs(distance) < 1) return;

    const startedAt = performance.now();
    const ease = t => 1 - Math.pow(1 - t, 3);
    const step = now => {
        const progress = Math.min(1, (now - startedAt) / BILL_FLIP_MS);
        window.scrollTo(0, startY + distance * ease(progress));
        if (progress < 1 && billViewMode === 'qr') billScrollAnimation = requestAnimationFrame(step);
        else billScrollAnimation = 0;
    };
    billScrollAnimation = requestAnimationFrame(step);
}

let resetBillQrRafId = 0;
let resetBillQrRestoreRafId = 0;

function clearPendingBillQrReset() {
    if (resetBillQrRafId) {
        cancelAnimationFrame(resetBillQrRafId);
        resetBillQrRafId = 0;
    }
    if (resetBillQrRestoreRafId) {
        cancelAnimationFrame(resetBillQrRestoreRafId);
        resetBillQrRestoreRafId = 0;
    }
    const shell = document.getElementById('bill-flip-shell');
    if (shell) shell.style.transition = '';
    const flipper = document.getElementById('bill-flipper');
    if (flipper) flipper.style.transition = '';
}

function resetBillQrView() {
    stopBillScrollAnimation();
    clearPendingBillQrReset();
    billViewMode = 'bill';
    const { shell, back } = getBillFlipDom();
    if (!shell) return;

    shell.style.transition = 'none';
    const flipper = document.getElementById('bill-flipper');
    if (flipper) flipper.style.transition = 'none';
    shell.classList.remove('is-qr');
    if (back) back.setAttribute('aria-hidden', 'true');
    syncQrToggleButtonUi(false);
    shell.style.height = '';

    resetBillQrRafId = requestAnimationFrame(() => {
        resetBillQrRafId = 0;
        syncBillFlipHeight(false);
        resetBillQrRestoreRafId = requestAnimationFrame(() => {
            resetBillQrRestoreRafId = 0;
            shell.style.transition = '';
            if (flipper) flipper.style.transition = '';
        });
    });
}

function scrollBillIntoView() {
    if (billViewMode !== 'bill') return;
    document.querySelector('.bill-front .bill-box')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function toggleBillQr() {
    triggerHaptic('nav');
    clearPendingBillQrReset();
    const { shell, back } = getBillFlipDom();
    if (!shell) return;

    const showQr = billViewMode !== 'qr';
    stopBillScrollAnimation();

    if (showQr) {
        if (currentTab) {
            updateDynamicVietQr(currentTab, tableTotals[currentTab] || 0);
        }
        const currentHeight = Math.ceil(shell.getBoundingClientRect().height) || activeBillFaceHeight('bill');
        const targetHeight = activeBillFaceHeight('qr');
        if (!targetHeight) return;

        shell.style.height = `${currentHeight}px`;
        billViewMode = 'qr';
        if (back) back.setAttribute('aria-hidden', 'false');
        syncQrToggleButtonUi(true);

        requestAnimationFrame(() => {
            shell.classList.add('is-qr');
            shell.style.height = `${targetHeight}px`;
            animateScrollToQrCenter(targetHeight);
        });
    } else {
        billViewMode = 'bill';
        shell.classList.remove('is-qr');
        if (back) back.setAttribute('aria-hidden', 'true');
        syncQrToggleButtonUi(false);
        syncBillFlipHeight(true);
    }
}

// ─── Menu lookup Map O(1) ──────────────────────────────────────────────
const ALL_ITEMS = menu.flatMap(g => g.items);
const ITEM_MAP = new Map(ALL_ITEMS.map(i => [i.id, i]));
const DRINK_ITEM_IDS = new Set(
    menu.filter(group => /NƯỚC|BEER/i.test(group.cat)).flatMap(group => group.items.map(item => item.id))
);

const ordersRef = child(dbRef, 'orders');
const lockedRef = child(dbRef, 'locked');
const timesRef = child(dbRef, 'times');

// Cache DOM cố định cho các đường render nóng.
const TABLE_DOM = Array.from({ length: 9 }, (_, idx) => {
    const table = idx + 1;
    return {
        card: document.getElementById(`tab-${table}`),
        sum: document.getElementById(`sum-${table}`),
        meta: document.getElementById(`meta-${table}`),
        time: document.getElementById(`time-${table}`)
    };
});
const ITEM_DOM = new Map();
const tableTotals = Array(10).fill(0);
const lastTableMetaKey = Array(10).fill(null);


function shallowRecordEqual(a, b) {
    if (a === b) return true;
    const aIsObject = a !== null && typeof a === 'object';
    const bIsObject = b !== null && typeof b === 'object';
    if (!aIsObject || !bIsObject) return false;
    const aKeys = Object.keys(a), bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) if (a[key] !== b[key]) return false;
    return true;
}

function normalizeOrderMap(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [k, v] of Object.entries(raw)) {
        const qty = Math.max(0, Number(v) || 0);
        if (qty > 0) out[String(k)] = qty;
    }
    return out;
}

function areOrdersEqual(a, b) {
    return shallowRecordEqual(normalizeOrderMap(a), normalizeOrderMap(b));
}

let scheduledRefresh = false;
let scheduledFullRefresh = false;
let scheduledCurrentOrderRefresh = false;
const dirtyTables = new Set();

function scheduleRefresh(tableIds = null, updateCurrentOrder = false) {
    if (tableIds === null) {
        scheduledFullRefresh = true;
        scheduledCurrentOrderRefresh = true;
    } else {
        for (const id of tableIds) dirtyTables.add(Number(id));
    }
    if (updateCurrentOrder) scheduledCurrentOrderRefresh = true;
    if (scheduledRefresh) return;
    scheduledRefresh = true;
    requestAnimationFrame(() => {
        scheduledRefresh = false;
        const ids = scheduledFullRefresh ? null : new Set(dirtyTables);
        const shouldUpdateOrder = scheduledCurrentOrderRefresh;
        scheduledFullRefresh = false;
        scheduledCurrentOrderRefresh = false;
        dirtyTables.clear();
        refresh(ids, shouldUpdateOrder);
    });
}

// ─── Lazy-load dict theo ngôn ngữ + Preload bill assets ─────────────────
let dictCache = { vi: { flag: "🇻🇳", total: "TỔNG", items: {} } };
let dictLoadPromise = null;
let billAssetsPreloaded = false;

async function getLangData(lang) {
    if (dictCache[lang]) return dictCache[lang];
    if (!dictLoadPromise) {
        dictLoadPromise = import('./dict.js').then(m => {
            dictCache = m.dict;
        }).catch((err) => {
            console.error('[dict] Lỗi tải từ điển đa ngôn ngữ:', err);
            recordFbError('DICT_ERR', err?.message || 'Lỗi tải từ điển đa ngôn ngữ');
            dictLoadPromise = null;
        });
    }
    await dictLoadPromise;
    return dictCache[lang] || dictCache['vi'];
}

function preloadBillAssets() {
    if (billAssetsPreloaded) return;
    billAssetsPreloaded = true;
    getLangData('en').catch(() => {});
}

function syncActiveLangButton(lang) {
    document.querySelectorAll('#lang-grid .lang-btn').forEach(btn => {
        btn.classList.toggle('active-lang', btn.dataset.lang === lang);
    });
    const billArea = document.getElementById('bill-area');
    if (billArea) {
        billArea.dataset.billLang = lang || 'vi';
    }
}

function setLangButtonLoading(lang = null) {
    document.querySelectorAll('#lang-grid .lang-btn').forEach(btn => {
        btn.classList.toggle('is-loading-lang', Boolean(lang && btn.dataset.lang === lang));
    });
}

// CACHE THỜI TIẾT
let weatherCache = { status: 'cloudy', temp: 31, windSpeed: 14.0, windDir: 135 };
let lastWeatherIconStatus = null;
let lastWindIconHtml = null;

const SVG_ICONS = {
    sunny:              '<span class="w-icon"><span class="wi-spin">☀️</span></span>',
    partlyCloudy:       '<span class="w-icon"><span class="wi-sway">⛅</span></span>',
    cloudy:             '<span class="w-icon"><span class="wi-sway">☁️</span></span>',
    rainy:              '<span class="w-icon"><span class="wi-drop">🌧️</span></span>',
    storm:              '<span class="w-icon"><span class="wi-flash">⛈️</span></span>',
    night_fullmoon:     '<span class="w-icon"><span class="wi-pulse">🌕</span></span>',
    night_crescent:     '<span class="w-icon"><span class="wi-pulse">🌙</span></span>',
    night_nomoon:       '<span class="w-icon"><span class="wi-pulse">🌑</span></span>',
    night_partlyCloudy: '<span class="w-icon"><span class="wi-sway">🌤️</span></span>',
    windNone:           '<span class="w-icon">〰️</span>',
    windSlow:           '<span class="w-icon"><span class="wi-blow">💨</span></span>',
    windFast:           '<span class="w-icon"><span class="wi-blow2">💨</span></span>',
    windStorm:          '<span class="w-icon"><span class="wi-blow3">🌀</span></span>',
};

function renderWeather(status, temp, windSpeed, windDir) {
    let finalStatus = status;
    const hour = new Date().getHours();
    if (hour >= 18 || hour < 6) {
        const dayOfMonth = new Date().getDate();
        let moonType;
        if (dayOfMonth % 3 === 0) moonType = 'night_fullmoon';
        else if (dayOfMonth % 3 === 1) moonType = 'night_crescent';
        else moonType = 'night_nomoon';
        if (status === 'sunny') finalStatus = moonType;
        else if (status === 'partlyCloudy') finalStatus = 'night_partlyCloudy';
    }
    if (finalStatus !== lastWeatherIconStatus) {
        lastWeatherIconStatus = finalStatus;
        document.getElementById('w-icon-container').innerHTML = SVG_ICONS[finalStatus] || SVG_ICONS.sunny;
    }
    document.getElementById('w-temp').textContent = `${temp.toFixed(1)}°C`;
    const hub = document.getElementById('weather-hub');
    let windIcon = SVG_ICONS.windNone;
    hub.className = '';
    if (windSpeed > 5 && windSpeed <= 19) { windIcon = SVG_ICONS.windSlow; }
    else if (windSpeed >= 20 && windSpeed <= 39) { windIcon = SVG_ICONS.windFast; hub.classList.add('wind-warning'); }
    else if (windSpeed >= 40) { windIcon = SVG_ICONS.windStorm; hub.classList.add('wind-danger'); }
    if (windIcon !== lastWindIconHtml) {
        lastWindIconHtml = windIcon;
        document.getElementById('w-wind-icon-container').innerHTML = windIcon;
    }
    document.getElementById('w-wind-speed').textContent = `${windSpeed.toFixed(1)} km/h`;
    document.getElementById('w-arrow').style.transform = `rotate(${windDir}deg)`;
}

let lastWeatherFetchAt = 0;
async function fetchRealtimeWeather() {
    if (document.hidden) return;
    lastWeatherFetchAt = Date.now();
    try {
        const lat = 16.0544, lon = 108.2022;
        const response = await fetchWithTimeout(
            `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code,wind_speed_10m,wind_direction_10m`,
            {},
            6000
        );
        if (!response.ok) return;
        const resData = await response.json();
        const current = resData.current;
        let status = 'sunny';
        const code = current.weather_code;
        if (code === 0) status = 'sunny';
        else if (code === 1 || code === 2) status = 'partlyCloudy';
        else if (code === 3 || code === 45 || code === 48) status = 'cloudy';
        else if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) status = 'rainy';
        else if ((code >= 71 && code <= 77) || (code === 85 || code === 86)) status = 'cloudy';
        else if (code >= 95) status = 'storm';
        weatherCache = { status, temp: current.temperature_2m, windSpeed: current.wind_speed_10m, windDir: current.wind_direction_10m };
        renderWeather(weatherCache.status, weatherCache.temp, weatherCache.windSpeed, weatherCache.windDir);
    } catch (err) {
        console.error("Lỗi gọi API thời tiết:", err);
        renderWeather(weatherCache.status, weatherCache.temp, weatherCache.windSpeed, weatherCache.windDir);
    }
}

function simulateWeatherFluctuation() {
    if (document.hidden || !isWeatherVisible) return;
    const tempOffset = (Math.random() - 0.5) * 0.4;
    const windSpeedOffset = (Math.random() - 0.5) * 0.6;
    const windDirOffset = Math.floor((Math.random() - 0.5) * 4);
    renderWeather(weatherCache.status, Math.max(10, Math.min(45, weatherCache.temp + tempOffset)), Math.max(0, Math.min(120, weatherCache.windSpeed + windSpeedOffset)), (weatherCache.windDir + windDirOffset + 360) % 360);
}

let isWeatherVisible = true;
let weatherFluctuationIntervalId = null;
function startWeatherFluctuationInterval() {
    if (weatherFluctuationIntervalId || document.hidden || !isWeatherVisible) return;
    weatherFluctuationIntervalId = setInterval(simulateWeatherFluctuation, 5000);
}
function stopWeatherFluctuationInterval() {
    clearInterval(weatherFluctuationIntervalId);
    weatherFluctuationIntervalId = null;
}

fetchRealtimeWeather();
setInterval(fetchRealtimeWeather, 600000);
startWeatherFluctuationInterval();

// TICKER BTC & DẦU (GIÁ THỰC TẾ, KHÔNG NHẢY SỐ GIẢ)
const BTC_TICKER_ID = 'btc-ticker';
const OIL_TICKER_ID = 'oil-ticker';
let realBitcoinPrice = null, realOilPrice = null;
let realBitcoinChangePct = null, realOilChangePct = null;

function formatTickerPrice(kind, value) {
    if (!Number.isFinite(value)) return '--';
    return kind === 'btc'
        ? `$${Math.round(value).toLocaleString('en-US')}`
        : `$${value.toFixed(2)}`;
}

function renderTicker(elementId, kind, value, changePct) {
    const widget = document.getElementById(elementId);
    if (!widget || !Number.isFinite(value)) return;
    const valueSpan = widget.querySelector('.ticker-value');
    const deltaSpan = widget.querySelector('.ticker-delta');
    if (!valueSpan) return;

    valueSpan.textContent = formatTickerPrice(kind, value);
    const delta = Number.isFinite(changePct) ? changePct : 0;
    const isUp = delta > 0.0001;
    const isDown = delta < -0.0001;
    widget.classList.toggle('up', isUp);
    widget.classList.toggle('down', isDown);
    widget.classList.toggle('flat', !isUp && !isDown);
    if (deltaSpan) {
        const arrow = isUp ? '▲' : isDown ? '▼' : '•';
        deltaSpan.textContent = `${arrow} ${Math.abs(delta).toFixed(2)}%`;
    }
}

let lastTickerFetchAt = 0;
async function fetchBitcoinPrice() {
    if (document.hidden) return;
    lastTickerFetchAt = Date.now();
    const sources = [
        async () => {
            const res = await fetchWithTimeout('https://api.exchange.coinbase.com/products/BTC-USD/stats', {}, 5000);
            if (!res.ok) throw new Error(`Coinbase HTTP ${res.status}`);
            const d = await res.json();
            const price = Number(d?.last), open = Number(d?.open);
            return { price, changePct: Number.isFinite(open) && open > 0 ? ((price - open) / open) * 100 : null };
        },
        async () => {
            const res = await fetchWithTimeout('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd&include_24hr_change=true', {}, 5000);
            if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
            const d = await res.json();
            return { price: Number(d?.bitcoin?.usd), changePct: Number(d?.bitcoin?.usd_24h_change) };
        }
    ];

    for (const getPrice of sources) {
        try {
            const { price, changePct } = await getPrice();
            if (!Number.isFinite(price) || price <= 0) continue;
            realBitcoinPrice = price;
            realBitcoinChangePct = Number.isFinite(changePct) ? changePct : realBitcoinChangePct;
            renderTicker(BTC_TICKER_ID, 'btc', realBitcoinPrice, realBitcoinChangePct);
            return;
        } catch (err) { /* thử nguồn kế tiếp */ }
    }
    console.error('[ticker] Không lấy được giá BTC từ mọi nguồn dự phòng');
}

async function fetchOilPrice() {
    if (document.hidden) return;
    try {
        const res = await fetchWithTimeout('https://americasoilwatch.com/api/v1/wti', {}, 4500);
        if (!res.ok) throw new Error(`AmericasOilWatch HTTP ${res.status}`);
        const d = await res.json();
        const price = Number(d?.priceUsd);
        const changePct = Number(d?.changePct);
        if (!Number.isFinite(price) || price <= 0) return;
        realOilPrice = price;
        realOilChangePct = Number.isFinite(changePct) ? changePct : realOilChangePct;
        renderTicker(OIL_TICKER_ID, 'oil', realOilPrice, realOilChangePct);
    } catch (err) {
        console.error('[ticker] Không lấy được giá dầu:', err);
    }
}

fetchBitcoinPrice(); fetchOilPrice();
setInterval(fetchBitcoinPrice, 180000);
setInterval(fetchOilPrice, 180000);

// ─── TỰ ĐỘNG TẠM DỪNG THỜI TIẾT KHI CUỘN KHUẤT MÀN HÌNH ───────────────
(function initTopWidgetsVisibilityObserver() {
    if (!('IntersectionObserver' in window)) return;

    const weatherEl = document.getElementById('weather-hub');
    if (weatherEl) {
        const weatherObserver = new IntersectionObserver((entries) => {
            const visible = entries.some(e => e.isIntersecting);
            if (visible === isWeatherVisible) return;
            isWeatherVisible = visible;
            if (visible) {
                renderWeather(weatherCache.status, weatherCache.temp, weatherCache.windSpeed, weatherCache.windDir);
                startWeatherFluctuationInterval();
            } else {
                stopWeatherFluctuationInterval();
            }
        }, { rootMargin: '60px 0px' });
        weatherObserver.observe(weatherEl);
    }
})();

// ─── ĐỒNG HỒ LẬT (tự dừng khi ẩn tab, dùng textContent tránh reflow) ─────
const CLOCK_CARD_DOM = ['h1', 'h2', 'm1', 'm2', 's1', 's2'].reduce((acc, k) => {
    const card = document.getElementById('c-' + k);
    if (card) {
        acc[k] = {
            card,
            topHalf: card.querySelector('.card-top'),
            bottomHalf: card.querySelector('.card-bottom'),
            wing: card.querySelector('.card-flip-wing'),
            wingBack: card.querySelector('.card-flip-wing-back'),
            timers: []
        };
    }
    return acc;
}, {});

function updateCardValue(cardKey, targetVal) {
    const entry = CLOCK_CARD_DOM[cardKey];
    if (!entry) return;
    const { card, topHalf, bottomHalf, wing, wingBack, timers } = entry;
    if (topHalf.textContent === targetVal) return;

    while (timers.length) clearTimeout(timers.pop());
    wing.textContent = topHalf.textContent;
    wingBack.textContent = targetVal;
    card.classList.add('animate');
    timers.push(setTimeout(() => { topHalf.textContent = targetVal; }, 160));
    timers.push(setTimeout(() => {
        bottomHalf.textContent = targetVal;
        wing.textContent = targetVal;
        card.classList.remove('animate');
    }, 340));
}

function syncClockInstant() {
    const d = new Date();
    const h = String(d.getHours()).padStart(2, '0');
    const m = String(d.getMinutes()).padStart(2, '0');
    const s = String(d.getSeconds()).padStart(2, '0');
    const digits = [h[0], h[1], m[0], m[1], s[0], s[1]];
    ['h1', 'h2', 'm1', 'm2', 's1', 's2'].forEach((k, idx) => {
        const entry = CLOCK_CARD_DOM[k];
        if (!entry) return;
        while (entry.timers.length) clearTimeout(entry.timers.pop());
        entry.card.classList.remove('animate');
        const v = digits[idx];
        entry.topHalf.textContent = v;
        entry.bottomHalf.textContent = v;
        entry.wing.textContent = v;
        entry.wingBack.textContent = v;
    });
}

function runClock() {
    const d = new Date();
    const hStr = String(d.getHours()).padStart(2, '0');
    const mStr = String(d.getMinutes()).padStart(2, '0');
    const sStr = String(d.getSeconds()).padStart(2, '0');
    updateCardValue('h1', hStr[0]); updateCardValue('h2', hStr[1]);
    updateCardValue('m1', mStr[0]); updateCardValue('m2', mStr[1]);
    updateCardValue('s1', sStr[0]); updateCardValue('s2', sStr[1]);
}

let clockIntervalId = null;
function startClockInterval() {
    if (clockIntervalId) return;
    syncClockInstant();
    clockIntervalId = setInterval(runClock, 1000);
}
function stopClockInterval() {
    clearInterval(clockIntervalId);
    clockIntervalId = null;
}

function handleAppBackgrounded() {
    flushAllPendingItems();
    clearTimeout(pendingSessionSyncTimer);
    pendingSessionSyncTimer = null;
    pendingSessionPatch = null;
    if (isFirebaseConnected) {
        update(mySessionRef, {
            table: 0,
            itemId: null,
            paying: false,
            sfx: null,
            ts: getServerNow()
        }).catch(() => {});
    }
}

document.addEventListener('visibilitychange', () => {
    document.body.classList.toggle('tab-hidden', document.hidden);
    if (document.hidden) {
        handleAppBackgrounded();
        stopWeatherFluctuationInterval();
        stopClockInterval();
        if (fbInspectorTimer) {
            clearInterval(fbInspectorTimer);
            fbInspectorTimer = null;
        }
        stopInspectorPerfSampler();
    } else {
        startWeatherFluctuationInterval();
        startClockInterval();
        runPeriodicMaintenance();
        const resumeNow = Date.now();
        if (resumeNow - lastWeatherFetchAt > 600000) fetchRealtimeWeather();
        if (resumeNow - lastTickerFetchAt > 180000) { fetchBitcoinPrice(); fetchOilPrice(); }
        if (fbInspectorOpen && !fbInspectorTimer) {
            startInspectorPerfSampler();
            renderFirebaseInspector();
            fbInspectorTimer = setInterval(renderFirebaseInspector, 500);
        }
    }
});
window.addEventListener('pagehide', handleAppBackgrounded);
startClockInterval();

// ─── ÂM THANH THAO TÁC CÔNG SUẤT CAO + PRE-RENDERED AUDIOBUFFER CACHE ───
const SUPPORTS_AUDIO_SESSION = typeof navigator !== 'undefined' && Boolean(navigator.audioSession);
if (SUPPORTS_AUDIO_SESSION) {
    try { navigator.audioSession.type = 'playback'; } catch (e) {}
}

const IS_IOS_DEVICE = typeof navigator !== 'undefined' && (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
);
const USE_LEGACY_IOS_HTML_AUDIO = IS_IOS_DEVICE && !SUPPORTS_AUDIO_SESSION;

let isSoundMuted = false;
function applySoundMuteUi(muted) {
    isSoundMuted = muted;
    const btn = document.getElementById('sound-toggle');
    if (btn) {
        btn.textContent = muted ? '🔇' : '🔊';
        btn.classList.toggle('is-muted', muted);
    }
}
function initSoundMute() {
    try {
        applySoundMuteUi(localStorage.getItem('combetram_sound_muted') === '1');
    } catch (e) {
        applySoundMuteUi(false);
    }
}
initSoundMute();

// Tần số dải trung-cao tối ưu cho loa điện thoại + tiếng gõ nhạc cụ gỗ "leng keng" cho +- món
const SOUND_PATTERNS = {
    nav: [
        { freq: 932.33, dur: 0.155, delay: 0, instrument: 'glass', vol: 1.32 },
        { freq: 1244.51, dur: 0.22, delay: 0.066, instrument: 'glass', vol: 1.40 }
    ],
    add: [
        { freq: 1046.50, dur: 0.16, instrument: 'wood', vol: 1.0 },
        { freq: 1567.98, dur: 0.24, delay: 0.068, instrument: 'wood', vol: 1.0 }
    ],
    sub: [
        { freq: 1174.66, dur: 0.15, instrument: 'wood', vol: 0.96 },
        { freq: 880.00, dur: 0.23, delay: 0.068, instrument: 'wood', vol: 0.96 }
    ],
    lock: [
        { freq: 987.77, dur: 0.11, wave: 'sine', vol: 1.0 },
        { freq: 1318.51, dur: 0.19, delay: 0.095, wave: 'sine', vol: 1.0 }
    ],
    unlock: [
        { freq: 1174.66, dur: 0.10, wave: 'sine', vol: 0.95 },
        { freq: 880, dur: 0.15, delay: 0.09, wave: 'sine', vol: 0.95 }
    ],
    success: [
        { freq: 880, dur: 0.10, wave: 'triangle', vol: 1.0 },
        { freq: 1174.66, dur: 0.10, delay: 0.09, wave: 'triangle', vol: 1.0 },
        { freq: 1567.98, dur: 0.25, delay: 0.18, wave: 'sine', vol: 1.0 }
    ],
    ting: [
        { freq: 1318.51, dur: 0.16, wave: 'sine', vol: 1.0 },
        { freq: 1760, dur: 0.36, delay: 0.11, wave: 'sine', vol: 1.0 }
    ]
};

const SOUND_SAMPLE_RATE = 22050;
const pcmSamplesCache = {};

function synthesizeSoundSamples(type, sampleRate = SOUND_SAMPLE_RATE) {
    if (pcmSamplesCache[type]) return pcmSamplesCache[type];
    const notes = SOUND_PATTERNS[type] || SOUND_PATTERNS.ting;
    const totalDur = Math.max(...notes.map(n => (n.delay || 0) + (n.dur || 0.12))) + 0.025;
    const numSamples = Math.max(1, Math.floor(sampleRate * totalDur));
    const mix = new Float32Array(numSamples);

    for (const n of notes) {
        const delay = n.delay || 0;
        const dur = n.dur || 0.12;
        const f0 = n.freq;
        const vol = n.vol || 1.0;
        const wave = n.wave || 'sine';
        const isWood = n.instrument === 'wood';
        const isGlass = n.instrument === 'glass';
        const startIdx = Math.floor(delay * sampleRate);
        const lenIdx = Math.max(1, Math.floor(dur * sampleRate));
        const attackSamples = Math.max(1, Math.floor((isWood ? 0.0015 : (isGlass ? 0.0018 : 0.004)) * sampleRate));
        const releaseSamples = Math.max(1, Math.floor(0.015 * sampleRate));
        let phase = 0;
        let malletPhase = 0;

        for (let i = 0; i < lenIdx && (startIdx + i) < numSamples; i++) {
            const t = lenIdx > 1 ? i / (lenIdx - 1) : 0;
            const elapsedSec = i / sampleRate;
            phase += (2 * Math.PI * f0) / sampleRate;

            const attack = Math.min(1, i / attackSamples);
            const release = Math.min(1, (lenIdx - 1 - i) / releaseSamples);

            if (isGlass) {
                const f0Env = Math.exp(-elapsedSec * 14.5);
                const f2Env = Math.exp(-elapsedSec * 34.0);
                const f3Env = Math.exp(-elapsedSec * 58.0);
                const f4Env = Math.exp(-elapsedSec * 95.0);

                let clink = 0;
                if (elapsedSec < 0.0032) {
                    const clinkFreq = 2650 - (elapsedSec / 0.0032) * 650;
                    malletPhase += (2 * Math.PI * clinkFreq) / sampleRate;
                    clink = 0.30 * Math.sin(malletPhase) * Math.exp(-elapsedSec * 720);
                }

                const glassSample =
                    1.35 * Math.sin(phase) * f0Env +
                    0.40 * Math.sin(2.0 * phase) * f2Env +
                    0.22 * Math.sin(2.756 * phase) * f3Env +
                    0.06 * Math.sin(4.15 * phase) * f4Env +
                    clink;

                mix[startIdx + i] += glassSample * vol * attack * release;
            } else if (isWood) {
                const bodyEnv = Math.exp(-elapsedSec * 16.5);
                const overtone2Env = Math.exp(-elapsedSec * 34);
                const overtone3Env = Math.exp(-elapsedSec * 58);
                const overtone4Env = Math.exp(-elapsedSec * 85);

                let malletKnock = 0;
                if (elapsedSec < 0.012) {
                    const knockFreq = 2250 - (elapsedSec / 0.012) * 850;
                    malletPhase += (2 * Math.PI * knockFreq) / sampleRate;
                    malletKnock = 0.55 * Math.sin(malletPhase) * Math.exp(-elapsedSec * 340);
                }

                const woodSample =
                    Math.sin(phase) * bodyEnv +
                    0.38 * Math.sin(2 * phase) * overtone2Env +
                    0.34 * Math.sin(3 * phase) * overtone3Env +
                    0.22 * Math.sin(4 * phase) * overtone4Env +
                    malletKnock;

                mix[startIdx + i] += woodSample * vol * attack * release;
            } else {
                let sample;
                if (wave === 'triangle') {
                    const cyc = (phase / (2 * Math.PI)) % 1;
                    const tri = 2 * Math.abs(2 * cyc - 1) - 1;
                    sample = tri + 0.35 * Math.sin(2 * phase);
                } else {
                    sample = Math.sin(phase) + 0.45 * Math.sin(2 * phase) + 0.18 * Math.sin(3 * phase);
                }
                const sustainDecay = Math.pow(1 - t, 0.42);
                mix[startIdx + i] += sample * vol * attack * release * sustainDecay;
            }
        }
    }

    const drive = type === 'nav' ? 3.5 : 2.6;
    const norm = Math.tanh(drive);
    const out = new Float32Array(numSamples);
    for (let i = 0; i < numSamples; i++) {
        const boosted = Math.tanh(mix[i] * drive) / norm;
        out[i] = Math.max(-0.99, Math.min(0.99, boosted));
    }

    pcmSamplesCache[type] = out;
    return out;
}

function buildWavBlobUrl(type, sampleRate = SOUND_SAMPLE_RATE) {
    const samples = synthesizeSoundSamples(type, sampleRate);
    const numSamples = samples.length;
    const dataSize = numSamples * 2;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);
    const writeStr = (off, str) => {
        for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataSize, true);

    for (let i = 0; i < numSamples; i++) {
        view.setInt16(44 + i * 2, Math.round(samples[i] * 32767), true);
    }

    return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
}

const htmlAudioPools = {};
const htmlAudioPoolIdx = {};
let soundPoolsInitialized = false;
let htmlPoolsUnlocked = false;
let audioUnlocked = false;

function ensureSoundPools() {
    if (soundPoolsInitialized) return;
    if (typeof URL === 'undefined' || typeof Blob === 'undefined') return;
    soundPoolsInitialized = true;
    for (const type of Object.keys(SOUND_PATTERNS)) {
        try {
            const url = buildWavBlobUrl(type);
            const poolSize = (type === 'nav' || type === 'add' || type === 'sub') ? 2 : 1;
            htmlAudioPoolIdx[type] = 0;
            htmlAudioPools[type] = Array.from({ length: poolSize }, () => {
                const a = new Audio(url);
                a.preload = 'auto';
                a.setAttribute('playsinline', '');
                return a;
            });
        } catch (e) {}
    }
}

function unlockHtmlAudioPoolsAsync() {
    if (htmlPoolsUnlocked) return;
    htmlPoolsUnlocked = true;
    ensureSoundPools();
    if (!soundPoolsInitialized) return;
    const elements = Object.values(htmlAudioPools).flat();
    let idx = 0;
    const warmNext = () => {
        if (idx >= elements.length) return;
        const a = elements[idx++];
        try {
            a.muted = true;
            const p = a.play();
            if (p && p.then) {
                p.then(() => { a.pause(); a.currentTime = 0; a.muted = false; }).catch(() => { a.muted = false; });
            } else {
                a.pause(); a.currentTime = 0; a.muted = false;
            }
        } catch (e) { a.muted = false; }
        if (idx < elements.length) setTimeout(warmNext, 25);
    };
    setTimeout(warmNext, 0);
}

// Pre-warm WAV blobs during idle time on legacy iOS (< 17) so first tap never stalls
if (USE_LEGACY_IOS_HTML_AUDIO) {
    const prewarmLegacyPools = () => ensureSoundPools();
    if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(prewarmLegacyPools, { timeout: 1500 });
    } else {
        setTimeout(prewarmLegacyPools, 900);
    }
}

let sharedAudioCtx = null;
let sharedAudioMaster = null;
const webAudioBufferCache = {};

function getAudioContext() {
    if (!sharedAudioCtx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
            try {
                sharedAudioCtx = new AudioCtx();
                const compressor = sharedAudioCtx.createDynamicsCompressor();
                compressor.threshold.setValueAtTime(-18, sharedAudioCtx.currentTime);
                compressor.knee.setValueAtTime(12, sharedAudioCtx.currentTime);
                compressor.ratio.setValueAtTime(8, sharedAudioCtx.currentTime);
                compressor.attack.setValueAtTime(0.002, sharedAudioCtx.currentTime);
                compressor.release.setValueAtTime(0.08, sharedAudioCtx.currentTime);

                const boostGain = sharedAudioCtx.createGain();
                boostGain.gain.setValueAtTime(1.45, sharedAudioCtx.currentTime);

                compressor.connect(boostGain);
                boostGain.connect(sharedAudioCtx.destination);
                sharedAudioMaster = compressor;
            } catch (e) {}
        }
    }
    if (sharedAudioCtx && sharedAudioCtx.state === 'suspended') {
        sharedAudioCtx.resume().catch(() => {});
    }
    return sharedAudioCtx;
}

function getCachedWebAudioBuffer(ctx, type) {
    const key = SOUND_PATTERNS[type] ? type : 'ting';
    if (webAudioBufferCache[key]) return webAudioBufferCache[key];
    const samples = synthesizeSoundSamples(key, SOUND_SAMPLE_RATE);
    const audioBuf = ctx.createBuffer(1, samples.length, SOUND_SAMPLE_RATE);
    if (audioBuf.copyToChannel) {
        audioBuf.copyToChannel(samples, 0);
    } else {
        audioBuf.getChannelData(0).set(samples);
    }
    webAudioBufferCache[key] = audioBuf;
    return audioBuf;
}

function unlockAllAudio() {
    if (SUPPORTS_AUDIO_SESSION) {
        try { navigator.audioSession.type = 'playback'; } catch (e) {}
    }
    const ctx = getAudioContext();
    if (!audioUnlocked) {
        audioUnlocked = true;
        if (ctx) {
            try {
                const silentBuf = ctx.createBuffer(1, 1, SOUND_SAMPLE_RATE);
                const src = ctx.createBufferSource();
                src.buffer = silentBuf;
                src.connect(ctx.destination);
                src.start(0);
            } catch (e) {}
        }
        if (USE_LEGACY_IOS_HTML_AUDIO) {
            unlockHtmlAudioPoolsAsync();
        }
    }
}

function playHtmlWav(type) {
    ensureSoundPools();
    const pool = htmlAudioPools[type] || htmlAudioPools.ting || htmlAudioPools.nav;
    if (!pool || !pool.length) return false;
    const idx = (htmlAudioPoolIdx[type] || 0) % pool.length;
    htmlAudioPoolIdx[type] = idx + 1;
    const audio = pool[idx];
    try {
        audio.muted = false;
        audio.volume = 1.0;
        audio.currentTime = 0;
        const p = audio.play();
        if (p && p.catch) p.catch(() => {});
        return true;
    } catch (e) {
        return false;
    }
}

function playWebAudioCached(type) {
    const ctx = getAudioContext();
    if (!ctx) return false;
    try {
        if (ctx.state === 'suspended') {
            ctx.resume().catch(() => {});
        }
        const audioBuf = getCachedWebAudioBuffer(ctx, type);
        const src = ctx.createBufferSource();
        src.buffer = audioBuf;
        if (type === 'nav') {
            const navGain = ctx.createGain();
            navGain.gain.setValueAtTime(1.25, ctx.currentTime);
            src.connect(navGain);
            navGain.connect(sharedAudioMaster || ctx.destination);
        } else {
            src.connect(sharedAudioMaster || ctx.destination);
        }
        src.start(0);
        return true;
    } catch (e) {
        return false;
    }
}

function playUiSound(type = 'nav') {
    if (isSoundMuted) return;
    try {
        if (USE_LEGACY_IOS_HTML_AUDIO) {
            if (playHtmlWav(type)) return;
        }
        if (!playWebAudioCached(type)) {
            playHtmlWav(type);
        }
    } catch (e) {}
}

function toggleSoundMute() {
    const wasUnlocked = audioUnlocked;
    unlockAllAudio();
    if (!isSoundMuted && !wasUnlocked) {
        playUiSound('ting');
        return;
    }
    const nextMuted = !isSoundMuted;
    applySoundMuteUi(nextMuted);
    try { localStorage.setItem('combetram_sound_muted', nextMuted ? '1' : '0'); } catch (e) {}
    if (!nextMuted) {
        playUiSound('ting');
    }
}

function triggerHaptic(type = 'nav') {
    playUiSound(type);
    if (window.navigator && window.navigator.vibrate) {
        try { window.navigator.vibrate([18, 25, 18]); } catch (e) {}
    }
}

// ─── animateNumber với cancel flag + cache giá trị số (tránh regex DOM) ──
const NUMBER_FMT = new Intl.NumberFormat();
const animatingFlags = {};
const animatedValues = {};

function setAnimatedDisplayValue(key, el, value, suffix = '') {
    animatedValues[key] = value;
    el.textContent = `${NUMBER_FMT.format(value)}${suffix}`;
}

function animateNumber(target, newValue, suffix = '') {
    const el = typeof target === 'string' ? document.getElementById(target) : target;
    if (!el) return;
    const key = el.id || String(target);
    const hasKnownStart = Object.prototype.hasOwnProperty.call(animatedValues, key);

    if (!hasKnownStart && newValue === 0) {
        setAnimatedDisplayValue(key, el, 0, suffix);
        return;
    }

    const startValue = hasKnownStart ? animatedValues[key] : 0;
    const expectedText = `${NUMBER_FMT.format(newValue)}${suffix}`;
    if (startValue === newValue && el.textContent === expectedText) return;

    const diff = newValue - startValue;
    const duration = 750, startTime = performance.now();
    const token = Symbol();
    animatingFlags[key] = token;

    function easeCountMoney(t) {
        if (t < 0.7) { const p = t / 0.7; return (1 - Math.pow(1 - p, 3)) * 0.92; }
        const p = (t - 0.7) / 0.3;
        return 0.92 + (1 - Math.pow(1 - p, 2)) * 0.08;
    }
    function updateAnim(currentTime) {
        if (animatingFlags[key] !== token) return;
        const elapsed = currentTime - startTime;
        const progress = Math.min(elapsed / duration, 1);
        const eased = easeCountMoney(progress);
        let val = startValue + diff * eased;
        if (progress > 0.85) { const step = 1000; val = Math.round(val / step) * step; }
        val = Math.round(val);
        val = diff >= 0 ? Math.min(val, newValue) : Math.max(val, newValue);
        setAnimatedDisplayValue(key, el, val, suffix);
        if (progress < 1) requestAnimationFrame(updateAnim);
        else {
            setAnimatedDisplayValue(key, el, newValue, suffix);
            delete animatingFlags[key];
        }
    }
    requestAnimationFrame(updateAnim);
}

// ─── QUẢN LÝ PHIÊN REALTIME GỘP NHẤT (SESSIONS = PRESENCE + CURSORS + ACTIVITY) ──
const RT_ROOT = 'combetram_v6_rt';
const STALE_SESSION_MS = 120000; // 2 phút không heartbeat -> coi như phiên đã chết
const STALE_CURSOR_MS = 45000;   // 45 giây không tương tác -> tắt hiển thị con trỏ bàn
const FOCUS_TTL_MS = 1500;       // Hiệu ứng viền món ăn đang sửa tự tắt sau 1.5s
const PAYING_TTL_MS = 45000;     // Cảnh báo đang thu tiền tự hết hạn sau 45s nếu mất kết nối
const USER_COLORS = ['#e53935', '#1e88e5', '#43a047', '#fb8c00', '#8e24aa', '#00acc1', '#d81b60', '#6d4c41', '#3949ab', '#c0ca33'];
const myColor = USER_COLORS[Math.floor(Math.random() * USER_COLORS.length)];

const onlineRef = ref(database, '.info/connected');
const sessionsRef = ref(database, `${RT_ROOT}/sessions`);

// Tạo ID phiên duy nhất trong RAM cho mỗi tab trình duyệt (không dùng sessionStorage để tránh đè nhau khi nhân bản tab)
const mySessionRef = push(sessionsRef);
const mySessionId = mySessionRef.key;

const sessionsMap = {};
const cleanedStaleSessionKeys = new Set();
let lastServerStaleSweepAt = 0;

let localActivitySeq = 0;
let lastRemoteSfxTs = 0;
let pendingSessionSyncTimer = null;
let pendingSessionPatch = null;
let lastCursorSentAt = 0;
let lastCursorTableSent = 0;

const lastHandledActivitySeq = {};
const remoteFocusExpireTimers = {};
const remotePayingExpireTimers = {};

function getActiveSessionEntries(now = getServerNow()) {
    const active = [];
    for (const [id, s] of Object.entries(sessionsMap)) {
        if (id === mySessionId) {
            active.push([id, s]);
            continue;
        }
        if (!s || typeof s !== 'object') continue;
        const ts = Number(s.ts);
        if (!Number.isFinite(ts) || (now - ts) < STALE_SESSION_MS) {
            active.push([id, s]);
        }
    }
    return active;
}

// Leader Election: Chỉ máy có sessionId nhỏ nhất (theo thứ tự từ điển) trong các máy đang online mới đi dọn rác
function isSessionGarbageLeader(now = getServerNow()) {
    if (!isFirebaseConnected || !mySessionId) return false;
    const activeIds = getActiveSessionEntries(now).map(([id]) => id);
    if (!activeIds.includes(mySessionId)) activeIds.push(mySessionId);
    activeIds.sort();
    return activeIds[0] === mySessionId;
}

function removeStaleSessionNode(id, ts = 0) {
    if (!id || id === mySessionId) return;
    const cacheKey = `${id}:${ts || 0}`;
    if (cleanedStaleSessionKeys.has(cacheKey)) return;
    cleanedStaleSessionKeys.add(cacheKey);
    if (cleanedStaleSessionKeys.size > 200) {
        const oldest = cleanedStaleSessionKeys.values().next().value;
        cleanedStaleSessionKeys.delete(oldest);
    }
    remove(child(sessionsRef, id)).catch(() => {
        cleanedStaleSessionKeys.delete(cacheKey);
    });
}

function cleanupStaleSessions(now = getServerNow()) {
    if (!isSessionGarbageLeader(now)) return;
    for (const [id, s] of Object.entries(sessionsMap)) {
        if (id === mySessionId) continue;
        const ts = Number(s?.ts);
        if (!s || (Number.isFinite(ts) && (now - ts) >= STALE_SESSION_MS)) {
            removeStaleSessionNode(id, ts);
        }
    }

    // Quét tối đa 50 node session cũ hơn STALE_SESSION_MS còn sót trên server trước khi mở trang
    const localNow = Date.now();
    if ((localNow - lastServerStaleSweepAt) >= 60000) {
        lastServerStaleSweepAt = localNow;
        const staleQuery = query(
            sessionsRef,
            orderByChild('ts'),
            endAt(now - STALE_SESSION_MS),
            limitToFirst(50)
        );
        onValue(staleQuery, (snap) => {
            if (!snap || typeof snap.forEach !== 'function') return;
            snap.forEach((childSnap) => {
                const key = childSnap.key;
                if (key && key !== mySessionId) {
                    const val = childSnap.val();
                    removeStaleSessionNode(key, Number(val?.ts) || 0);
                }
            });
        }, { onlyOnce: true });
    }
}

function updateNetworkStatusBadge() {
    const badge = document.getElementById('offline-badge');
    if (badge) {
        const isOffline = navigator.onLine === false || (hasEverConnected && !isFirebaseConnected);
        badge.classList.toggle('hidden', !isOffline);
    }
    updateHealthDot();
}
window.addEventListener('online', updateNetworkStatusBadge);
window.addEventListener('offline', updateNetworkStatusBadge);

function renderPresenceCount(now = getServerNow()) {
    const activeCount = getActiveSessionEntries(now).length;
    const el = document.getElementById('online-val');
    if (el) el.textContent = Math.max(1, activeCount);
}

// Đồng bộ trạng thái của chính user hiện tại lên 1 node duy nhất: sessions/{mySessionId}
function syncMySession({
    table = undefined,
    itemId = undefined,
    sfx = undefined,
    paying = undefined,
    immediate = false,
    throttleCursor = false
} = {}) {
    if (!isFirebaseConnected) return;

    const nowMs = Date.now();
    if (throttleCursor && table !== undefined && table === lastCursorTableSent && (nowMs - lastCursorSentAt) < 200) {
        return;
    }

    const patch = { ...(pendingSessionPatch || {}) };
    patch.color = myColor;
    patch.ts = getServerNow();

    if (table !== undefined) {
        const cleanTable = Number(table) || 0;
        patch.table = cleanTable;
        lastCursorSentAt = nowMs;
        lastCursorTableSent = cleanTable;
        // Đóng bàn hoặc chuyển bàn thì xóa focus món cũ
        if (itemId === undefined) patch.itemId = null;
    }
    if (itemId !== undefined) {
        patch.itemId = itemId !== null ? Number(itemId) : null;
    }
    if (paying !== undefined) {
        patch.paying = Boolean(paying);
    }
    if (sfx !== undefined) {
        patch.sfx = sfx || null;
        if (sfx) patch.seq = ++localActivitySeq;
    }

    // Cập nhật ngay vào bản đồ cục bộ để Leader Election và bộ đếm luôn chính xác
    sessionsMap[mySessionId] = {
        ...(sessionsMap[mySessionId] || {}),
        ...patch
    };

    if (immediate) {
        clearTimeout(pendingSessionSyncTimer);
        pendingSessionSyncTimer = null;
        pendingSessionPatch = null;
        update(mySessionRef, patch).catch(() => {});
        return;
    }

    pendingSessionPatch = patch;
    if (!pendingSessionSyncTimer) {
        pendingSessionSyncTimer = setTimeout(() => {
            pendingSessionSyncTimer = null;
            const toSend = pendingSessionPatch;
            pendingSessionPatch = null;
            if (toSend && isFirebaseConnected) {
                update(mySessionRef, toSend).catch(() => {});
            }
        }, 80);
    }
}

function broadcastCursor(tableNum) {
    syncMySession({
        table: Number(tableNum) || 0,
        itemId: null,
        sfx: null,
        immediate: !tableNum,
        throttleCursor: Boolean(tableNum)
    });
}

function broadcastActivity({
    sfx = null,
    tableId = currentTab,
    itemId = null,
    paying = Boolean(payingModalTable),
    immediate = false
} = {}) {
    syncMySession({
        table: Number(tableId) || 0,
        itemId,
        sfx,
        paying,
        immediate
    });
}

function startLocalPayingBroadcast(tab) {
    const tableNum = Number(tab);
    if (!tableNum) return;
    payingModalTable = tableNum;
    syncMySession({ table: tableNum, itemId: null, paying: true, immediate: true });
    clearInterval(payingHeartbeatTimer);
    payingHeartbeatTimer = setInterval(() => {
        if (!payingModalTable) {
            clearInterval(payingHeartbeatTimer);
            payingHeartbeatTimer = null;
            return;
        }
        syncMySession({ table: payingModalTable, paying: true, immediate: true });
    }, 15000);
}

function stopLocalPayingBroadcast(sfx = null, tableId = currentTab || 0) {
    const hadPaying = payingModalTable !== null;
    payingModalTable = null;
    clearInterval(payingHeartbeatTimer);
    payingHeartbeatTimer = null;
    if (hadPaying || sfx) {
        syncMySession({
            table: Number(tableId) || 0,
            itemId: null,
            sfx,
            paying: false,
            immediate: true
        });
    }
}

function refreshPresenceHeartbeat() {
    if (!isFirebaseConnected || document.hidden) return;
    syncMySession({
        table: currentTab || 0,
        paying: Boolean(payingModalTable),
        immediate: true
    });
}

function runPeriodicMaintenance() {
    if (document.hidden) return;
    checkStalledInFlightOps();
    const now = getServerNow();
    for (let i = 1; i <= 9; i++) renderTableTime(i, now);
    refreshPresenceHeartbeat();
    renderPresenceCount(now);
    renderRemoteCursors(now);
    renderRemoteFocus(now);
    renderRemotePaying(now);
    cleanupStaleSessions(now);
}
setInterval(runPeriodicMaintenance, 30000);

// ─── Object pool cho cursor trail dùng Web Animations API (0 reflow) ───
const TRAIL_POOL_SIZE = 20;
const trailPool = [];
const trailAnimations = new WeakMap();
for (let i = 0; i < TRAIL_POOL_SIZE; i++) {
    const el = document.createElement('div');
    el.className = 'cursor-trail';
    el.style.display = 'none';
    document.body.appendChild(el);
    trailPool.push(el);
}
let trailPoolIdx = 0;

function spawnTrail(x, y, color) {
    const trail = trailPool[trailPoolIdx % TRAIL_POOL_SIZE];
    trailPoolIdx++;
    const prevAnim = trailAnimations.get(trail);
    if (prevAnim) prevAnim.cancel();

    trail.style.left = x + 'px';
    trail.style.top = y + 'px';
    trail.style.background = color || '#999';
    trail.style.display = 'block';

    if (trail.animate) {
        const anim = trail.animate([
            { opacity: 0.55, transform: 'translate(-50%, -50%) scale(1)' },
            { opacity: 0, transform: 'translate(-50%, -50%) scale(0.3)' }
        ], { duration: 500, easing: 'ease-out' });
        trailAnimations.set(trail, anim);
        anim.onfinish = anim.oncancel = () => {
            if (trailAnimations.get(trail) === anim) {
                trailAnimations.delete(trail);
                trail.style.display = 'none';
            }
        };
    } else {
        setTimeout(() => { trail.style.display = 'none'; }, 500);
    }
}

// ─── CURSOR ĐỒNG NGHIỆP (1 vòng rAF duy nhất cho trail, 0 setTimeout) ───
const remoteCursorEls = {};
const lastCursorPos = {};
const activeCursorTrails = {};
let cursorTrailRafId = 0;

function tickCursorTrails(now) {
    cursorTrailRafId = 0;
    let hasRemaining = false;

    for (const [id, flight] of Object.entries(activeCursorTrails)) {
        const elapsed = now - flight.startTime;
        const progress = Math.min(1, elapsed / flight.duration);
        const targetStep = Math.floor(progress * flight.steps);

        while (flight.emitted < targetStep && flight.emitted < flight.steps) {
            flight.emitted++;
            const t = flight.emitted / (flight.steps + 1);
            spawnTrail(
                flight.startX + (flight.endX - flight.startX) * t,
                flight.startY + (flight.endY - flight.startY) * t,
                flight.color
            );
        }

        if (progress >= 1) {
            delete activeCursorTrails[id];
        } else {
            hasRemaining = true;
        }
    }

    if (hasRemaining) {
        cursorTrailRafId = requestAnimationFrame(tickCursorTrails);
    }
}

function scheduleCursorTrail(id, startX, startY, endX, endY, color) {
    activeCursorTrails[id] = {
        startX,
        startY,
        endX,
        endY,
        color,
        startTime: performance.now(),
        duration: 140,
        steps: 4,
        emitted: 0
    };
    if (!cursorTrailRafId) {
        cursorTrailRafId = requestAnimationFrame(tickCursorTrails);
    }
}

function positionCursorOnTable(id, el, pos, offsetIndex, color) {
    if (!pos) { el.classList.remove('visible'); return; }
    const x = pos.left + 12 + (offsetIndex * 16);
    const y = pos.top - window.scrollY + 12;
    const prev = lastCursorPos[id];
    if (prev && (Math.abs(prev.x - x) > 6 || Math.abs(prev.y - y) > 6)) {
        scheduleCursorTrail(id, prev.x, prev.y, x, y, color);
    }
    lastCursorPos[id] = { x, y };
    el.style.left = x + 'px'; el.style.top = y + 'px';
    el.classList.add('visible');
}

// Lưu tọa độ cố định theo document (left, top) -> cuộn trang không cần gọi getBoundingClientRect()
const cachedTableDocPos = new Map();
let tableDocPosDirty = true;

function measureAllTableDocPos() {
    cachedTableDocPos.clear();
    const scrollX = window.scrollX;
    const scrollY = window.scrollY;
    for (let t = 1; t <= 9; t++) {
        const card = TABLE_DOM[t - 1]?.card;
        if (!card) {
            cachedTableDocPos.set(t, null);
            continue;
        }
        const rect = card.getBoundingClientRect();
        cachedTableDocPos.set(t, {
            left: rect.left + scrollX,
            top: rect.top + scrollY
        });
    }
    tableDocPosDirty = false;
}

function getCachedTableDocPos(tableNum) {
    if (tableDocPosDirty || !cachedTableDocPos.has(tableNum)) {
        measureAllTableDocPos();
    }
    return cachedTableDocPos.get(tableNum) || null;
}

function hasActiveRemoteCursors(now = getServerNow()) {
    for (const [id, s] of Object.entries(sessionsMap)) {
        if (id === mySessionId || !s || !Number(s.table)) continue;
        const ts = Number(s.ts);
        if (!Number.isFinite(ts) || (now - ts) < STALE_CURSOR_MS) return true;
    }
    return false;
}

function renderRemoteCursors(now = getServerNow()) {
    const entries = Object.entries(sessionsMap).filter(([id, s]) => {
        if (id === mySessionId || !s || !Number(s.table)) return false;
        const ts = Number(s.ts);
        return !Number.isFinite(ts) || (now - ts) < STALE_CURSOR_MS;
    });

    const activeIds = new Set(entries.map(([id]) => id));
    Object.keys(remoteCursorEls).forEach(id => {
        if (!activeIds.has(id)) {
            remoteCursorEls[id].remove();
            delete remoteCursorEls[id];
            delete lastCursorPos[id];
            delete activeCursorTrails[id];
        }
    });

    const countPerTable = {}, tableViewerColor = {};
    entries.forEach(([id, s]) => {
        const tableNum = Number(s.table);
        const idx = countPerTable[tableNum] || 0;
        countPerTable[tableNum] = idx + 1;
        if (!tableViewerColor[tableNum]) tableViewerColor[tableNum] = s.color || '#999';
        let el = remoteCursorEls[id];
        if (!el) {
            el = document.createElement('div');
            el.className = 'remote-cursor';
            document.body.appendChild(el);
            remoteCursorEls[id] = el;
        }
        el.style.background = s.color || '#999';
        positionCursorOnTable(id, el, getCachedTableDocPos(tableNum), idx, s.color);
    });

    for (let t = 1; t <= 9; t++) {
        const card = TABLE_DOM[t - 1]?.card;
        if (!card) continue;
        if (tableViewerColor[t]) {
            card.classList.add('has-viewer');
            card.style.setProperty('--viewer-color', tableViewerColor[t]);
        } else {
            card.classList.remove('has-viewer');
            card.style.removeProperty('--viewer-color');
        }
    }
}

let cursorRenderTicking = false;
function scheduleRenderRemoteCursors(remeasure = false) {
    if (remeasure) tableDocPosDirty = true;
    if (cursorRenderTicking) return;
    cursorRenderTicking = true;
    requestAnimationFrame(() => {
        if (tableDocPosDirty) measureAllTableDocPos();
        renderRemoteCursors();
        cursorRenderTicking = false;
    });
}
let scrollTicking = false;
window.addEventListener('resize', () => {
    scheduleRenderRemoteCursors(true);
    if (currentTab && data.locked?.[currentTab] && billViewMode === 'bill') {
        syncBillFlipHeight(false);
    }
});
window.addEventListener('scroll', () => {
    // Không cần đo lại layout khi cuộn; nếu không có con trỏ đồng nghiệp nào thì bỏ qua hoàn toàn
    if (!hasActiveRemoteCursors() && Object.keys(remoteCursorEls).length === 0) return;
    if (scrollTicking) return;
    scrollTicking = true;
    requestAnimationFrame(() => {
        scrollTicking = false;
        renderRemoteCursors();
    });
}, { passive: true });

// ─── FOCUS MÓN ĂN & TRẠNG THÁI ĐANG THU TIỀN TỪ SESSIONS ───────────────
const FOCUS_TAG_POOL_INITIAL = 6;
const focusTagPool = [];
function createPooledFocusTag() {
    const tag = document.createElement('span');
    tag.className = 'remote-focus-tag';
    tag.textContent = '✏️';
    tag.style.display = 'none';
    return tag;
}
for (let i = 0; i < FOCUS_TAG_POOL_INITIAL; i++) {
    focusTagPool.push(createPooledFocusTag());
}
function acquireFocusTag() {
    const tag = focusTagPool.pop() || createPooledFocusTag();
    tag.classList.remove('visible');
    tag.style.display = '';
    return tag;
}
function releaseFocusTag(tag) {
    if (!tag) return;
    tag.classList.remove('visible');
    tag.style.display = 'none';
    if (tag.parentNode) tag.remove();
    focusTagPool.push(tag);
}

const remoteFocusRows = {};
function clearRemoteFocusEntry(id) {
    clearTimeout(remoteFocusExpireTimers[id]);
    delete remoteFocusExpireTimers[id];
    const prev = remoteFocusRows[id];
    if (!prev) return;
    if (prev.rowEl) {
        prev.rowEl.classList.remove('remote-focus');
        prev.rowEl.style.removeProperty('--focus-color');
    }
    releaseFocusTag(prev.tagEl);
    delete remoteFocusRows[id];
}

function renderRemoteFocus(now = getServerNow()) {
    const entries = Object.entries(sessionsMap).filter(([id, s]) => {
        if (id === mySessionId || !s || !s.itemId || !Number(s.table)) return false;
        const ts = Number(s.ts);
        return Number.isFinite(ts) && (now - ts) < FOCUS_TTL_MS;
    });

    const activeIds = new Set(entries.map(([id]) => id));
    Object.keys(remoteFocusRows).forEach(id => {
        const entry = entries.find(([eid]) => eid === id)?.[1];
        if (!activeIds.has(id) || !entry || Number(entry.table) !== currentTab) {
            clearRemoteFocusEntry(id);
        }
    });

    if (!currentTab) return;
    entries.forEach(([id, s]) => {
        if (Number(s.table) !== currentTab) return;
        const row = ITEM_DOM.get(Number(s.itemId))?.row;
        if (!row) return;
        const prev = remoteFocusRows[id];
        let tag = prev?.tagEl || null;
        const movedRow = Boolean(prev && prev.rowEl && prev.rowEl !== row);
        if (movedRow) {
            prev.rowEl.classList.remove('remote-focus');
            prev.rowEl.style.removeProperty('--focus-color');
        }
        row.classList.add('remote-focus');
        row.style.setProperty('--focus-color', s.color || '#999');
        if (!tag || movedRow) {
            if (!tag) {
                tag = acquireFocusTag();
            } else {
                tag.classList.remove('visible');
                tag.style.display = '';
            }
            row.appendChild(tag);
            const attachedTag = tag;
            requestAnimationFrame(() => {
                if (attachedTag.isConnected && attachedTag.style.display !== 'none') {
                    attachedTag.classList.add('visible');
                }
            });
        }
        tag.style.background = s.color || '#999';
        remoteFocusRows[id] = { rowEl: row, tagEl: tag };

        const remainingMs = Math.max(80, FOCUS_TTL_MS - Math.max(0, now - Number(s.ts)));
        clearTimeout(remoteFocusExpireTimers[id]);
        remoteFocusExpireTimers[id] = setTimeout(() => {
            clearRemoteFocusEntry(id);
        }, remainingMs);
    });
}

function getActiveRemotePayingByTable(now = getServerNow()) {
    const byTable = new Map();
    for (const [id, s] of Object.entries(sessionsMap)) {
        if (id === mySessionId || !s || s.paying !== true || !s.table) continue;
        const ts = Number(s.ts);
        if (!Number.isFinite(ts) || (now - ts) >= PAYING_TTL_MS) continue;
        const tableNum = Number(s.table);
        if (!Number.isInteger(tableNum) || tableNum < 1 || tableNum > 9) continue;
        const prev = byTable.get(tableNum);
        if (!prev || ts > prev.ts) {
            byTable.set(tableNum, { id, table: tableNum, color: s.color || '#f59e0b', ts });
        }
    }
    return byTable;
}

function isTableRemotePaying(tableId) {
    const num = Number(tableId);
    if (!num) return null;
    return getActiveRemotePayingByTable().get(num) || null;
}

function syncCurrentTableRemotePayingUi(info) {
    const billArea = document.getElementById('bill-area');
    if (!billArea) return;
    let banner = document.getElementById('remote-paying-banner');
    if (!banner && info) {
        banner = document.createElement('div');
        banner.id = 'remote-paying-banner';
        banner.className = 'remote-paying-banner';
        banner.textContent = '💰 Thiết bị khác đang thu tiền bàn này...';
        const flipShell = document.getElementById('bill-flip-shell');
        if (flipShell && flipShell.parentNode === billArea) {
            billArea.insertBefore(banner, flipShell);
        } else {
            billArea.prepend(banner);
        }
    }
    if (banner) {
        banner.classList.toggle('hidden', !info);
    }
    const unlockBtn = billArea.querySelector('[data-action="unlock-bill"]');
    const payBtn = billArea.querySelector('[data-action="pay-bill"]');
    if (unlockBtn) unlockBtn.classList.toggle('is-remote-paying-disabled', Boolean(info));
    if (payBtn) payBtn.classList.toggle('is-remote-paying-disabled', Boolean(info));
}

function renderRemotePaying(now = getServerNow()) {
    const byTable = getActiveRemotePayingByTable(now);

    const activeIds = new Set();
    for (const [id, s] of Object.entries(sessionsMap)) {
        if (id === mySessionId || !s || s.paying !== true || !s.table) continue;
        const ts = Number(s.ts);
        if (!Number.isFinite(ts) || (now - ts) >= PAYING_TTL_MS) continue;
        activeIds.add(id);
        const remainingMs = Math.max(120, PAYING_TTL_MS - Math.max(0, now - ts));
        clearTimeout(remotePayingExpireTimers[id]);
        remotePayingExpireTimers[id] = setTimeout(() => {
            delete remotePayingExpireTimers[id];
            renderRemotePaying();
        }, remainingMs);
    }
    for (const id of Object.keys(remotePayingExpireTimers)) {
        if (!activeIds.has(id)) {
            clearTimeout(remotePayingExpireTimers[id]);
            delete remotePayingExpireTimers[id];
        }
    }

    for (let t = 1; t <= 9; t++) {
        const card = TABLE_DOM[t - 1]?.card;
        if (!card) continue;
        const info = byTable.get(t) || null;
        card.classList.toggle('is-remote-paying', Boolean(info));
        let badge = card.querySelector('.remote-paying-badge');
        if (info) {
            if (!badge) {
                badge = document.createElement('span');
                badge.className = 'remote-paying-badge';
                badge.textContent = '💰 Đang thu tiền...';
                card.appendChild(badge);
            }
        } else if (badge) {
            badge.remove();
        }
    }

    syncCurrentTableRemotePayingUi(currentTab ? (byTable.get(Number(currentTab)) || null) : null);
}

const REMOTE_SFX_THROTTLE_MS = 280;

function handleRemoteSessionChange(id, sessionData, eventType) {
    const now = getServerNow();
    const prevSession = sessionsMap[id];

    if (eventType === 'removed' || !sessionData || typeof sessionData !== 'object') {
        const hadCursorTable = Boolean(prevSession && Number(prevSession.table));
        delete sessionsMap[id];
        delete lastHandledActivitySeq[id];
        clearRemoteFocusEntry(id);
        clearTimeout(remotePayingExpireTimers[id]);
        delete remotePayingExpireTimers[id];
        renderPresenceCount(now);
        if (hadCursorTable || remoteCursorEls[id]) {
            renderRemoteCursors(now);
        }
        renderRemotePaying(now);
        return;
    }

    sessionsMap[id] = sessionData;

    if (id !== mySessionId && sessionData.sfx) {
        const seqKey = `${sessionData.seq || 0}_${sessionData.ts || 0}`;
        if (seqKey !== lastHandledActivitySeq[id]) {
            lastHandledActivitySeq[id] = seqKey;
            const ts = Number(sessionData.ts);
            if (Number.isFinite(ts) && Math.abs(now - ts) <= 10000) {
                const nowLocal = Date.now();
                if ((nowLocal - lastRemoteSfxTs) >= REMOTE_SFX_THROTTLE_MS) {
                    lastRemoteSfxTs = nowLocal;
                    playUiSound(sessionData.sfx);
                }
            }
        }
    }

    const prevTable = Number(prevSession?.table) || 0;
    const nextTable = Number(sessionData.table) || 0;
    const prevColor = prevSession?.color || '';
    const nextColor = sessionData.color || '';
    const prevTs = Number(prevSession?.ts);
    const wasCursorStale = !prevSession || !Number.isFinite(prevTs) || (now - prevTs) >= STALE_CURSOR_MS;
    const isCursorActive = nextTable > 0;
    const cursorChanged = (prevTable !== nextTable)
        || (isCursorActive && prevColor !== nextColor)
        || (isCursorActive && wasCursorStale && !remoteCursorEls[id]);

    renderPresenceCount(now);
    if (cursorChanged) {
        renderRemoteCursors(now);
    }
    renderRemoteFocus(now);
    renderRemotePaying(now);
    cleanupStaleSessions(now);
}

// Lọc phía server theo giờ đã đồng bộ với Firebase (.info/serverTimeOffset) tránh lệch đồng hồ thiết bị
let activeSessionUnsubs = [];
let sessionBindFallbackTimer = null;

function bindActiveSessionsListeners(forceRebind = false) {
    clearTimeout(sessionBindFallbackTimer);
    sessionBindFallbackTimer = null;

    if (!forceRebind && activeSessionUnsubs.length > 0) return;
    while (activeSessionUnsubs.length) {
        const unsub = activeSessionUnsubs.pop();
        try { unsub(); } catch (e) {}
    }

    const now = getServerNow();
    const cutoffTs = now - STALE_SESSION_MS - 15000;
    const activeSessionsQuery = query(
        sessionsRef,
        orderByChild('ts'),
        startAt(cutoffTs)
    );

    const onSessionStreamError = (err) => {
        recordFbError('SESSION_ERR', err?.message || 'Lỗi luồng đồng bộ phiên');
    };

    activeSessionUnsubs.push(
        onChildAdded(activeSessionsQuery, (snap) => {
            if (snap.key) handleRemoteSessionChange(snap.key, snap.val(), 'added');
        }, onSessionStreamError),
        onChildChanged(activeSessionsQuery, (snap) => {
            if (snap.key) handleRemoteSessionChange(snap.key, snap.val(), 'changed');
        }, onSessionStreamError),
        onChildRemoved(activeSessionsQuery, (snap) => {
            if (snap.key) handleRemoteSessionChange(snap.key, null, 'removed');
        }, onSessionStreamError)
    );

    renderPresenceCount(now);
    renderRemoteCursors(now);
    renderRemoteFocus(now);
    renderRemotePaying(now);
    cleanupStaleSessions(now);
}

sessionBindFallbackTimer = setTimeout(() => {
    bindActiveSessionsListeners(false);
}, 900);

onValue(onlineRef, (snap) => {
    const prevConnected = isFirebaseConnected;
    isFirebaseConnected = snap.val() === true;
    if (isFirebaseConnected) {
        hasEverConnected = true;
        updateNetworkStatusBadge();
        if (activeSessionUnsubs.length === 0) {
            bindActiveSessionsListeners(false);
        }
        // Chỉ cần 1 onDisconnect duy nhất cho toàn bộ phiên làm việc
        onDisconnect(mySessionRef).remove().catch(() => {});

        const initialSessionPayload = {
            color: myColor,
            table: document.hidden ? 0 : (Number(currentTab) || 0),
            itemId: null,
            sfx: null,
            paying: Boolean(payingModalTable),
            seq: localActivitySeq,
            ts: getServerNow()
        };
        sessionsMap[mySessionId] = initialSessionPayload;
        set(mySessionRef, initialSessionPayload)
            .catch(e => {
                console.error('[sessions] LỖI GHI SESSION:', e.message);
                recordFbError('SESSION_ERR', e?.message || 'Lỗi khởi tạo session');
            });

        renderPresenceCount();
        cleanupStaleSessions();
    } else {
        if (hasEverConnected && prevConnected) {
            fbMetrics.disconnectCount++;
            recordFbError('DISCONNECT', 'Mất kết nối tới Firebase Realtime Database');
        }
        updateNetworkStatusBadge();
    }
});

// ─── MENU + THANH NHẢY NHANH THEO NHÓM MÓN ─────────────────────────────
const SHORT_CAT_LABELS = ['Cơm / Mỳ', 'Hấp / Cháo', 'Món thêm', 'Nước uống', 'Bia'];
const CAT_PILL_ELS = [];
let activeCatIdx = 0;

function setActiveCatPill(idx) {
    if (idx === activeCatIdx && CAT_PILL_ELS[idx]?.classList.contains('active')) return;
    activeCatIdx = idx;
    for (let i = 0; i < CAT_PILL_ELS.length; i++) {
        CAT_PILL_ELS[i]?.classList.toggle('active', i === idx);
    }
}

function renderMenu() {
    const navParts = [];
    const parts = [];
    menu.forEach((g, idx) => {
        const shortLabel = SHORT_CAT_LABELS[idx] || g.cat.split('/')[0].trim();
        navParts.push(`<button type="button" class="cat-pill${idx === 0 ? ' active' : ''}" data-cat-idx="${idx}">${shortLabel}</button>`);
        parts.push(`<div class="category-title" id="cat-sec-${idx}" data-cat-idx="${idx}">${g.cat}</div>`);
        g.items.forEach(i => {
            parts.push(`<div class="menu-item" id="row-${i.id}">
                <div class="item-info"><b>${i.name}</b><small>${i.price.toLocaleString()}đ</small></div>
                <div class="controls">
                    <button class="btn-qty btn-sub is-zero" data-item-id="${i.id}">-</button>
                    <span class="qty-num" id="q-${i.id}">0</span>
                    <button class="btn-qty btn-add" data-item-id="${i.id}">+</button>
                </div>
            </div>`);
        });
    });
    const catNav = document.getElementById('menu-cat-nav');
    if (catNav) {
        catNav.innerHTML = navParts.join('');
        CAT_PILL_ELS.length = 0;
        catNav.querySelectorAll('.cat-pill').forEach((pill, idx) => {
            CAT_PILL_ELS[idx] = pill;
        });
    }
    document.getElementById('menu-list').innerHTML = parts.join('');
}
renderMenu();
ALL_ITEMS.forEach(item => {
    const row = document.getElementById(`row-${item.id}`);
    ITEM_DOM.set(item.id, {
        row,
        qty: document.getElementById(`q-${item.id}`),
        subBtn: row?.querySelector('.btn-sub') || null
    });
});

// Theo dõi tiêu đề nhóm món qua IntersectionObserver (không đọc getBoundingClientRect khi cuộn)
(function initMenuCategoryObserver() {
    if (!('IntersectionObserver' in window)) return;
    const catSections = menu.map((_, idx) => document.getElementById(`cat-sec-${idx}`)).filter(Boolean);
    if (!catSections.length) return;

    const visibleCats = new Set();
    const catObserver = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            const idx = Number(entry.target.dataset.catIdx);
            if (!Number.isInteger(idx)) continue;
            if (entry.isIntersecting) {
                visibleCats.add(idx);
            } else {
                visibleCats.delete(idx);
                // Khi tiêu đề nhóm vừa cuộn vượt qua mép trên (boundingClientRect.top < 0),
                // nội dung của chính nhóm đó đang nằm ngay phía dưới thanh nav
                if (entry.boundingClientRect.top < 80) {
                    setActiveCatPill(idx);
                } else if (entry.boundingClientRect.top >= 80 && idx > 0 && visibleCats.size === 0) {
                    setActiveCatPill(idx - 1);
                }
            }
        }
        if (visibleCats.size > 0) {
            setActiveCatPill(Math.min(...visibleCats));
        }
    }, {
        rootMargin: '-56px 0px -55% 0px',
        threshold: 0
    });

    catSections.forEach(sec => catObserver.observe(sec));
})();

document.getElementById('menu-cat-nav')?.addEventListener('click', (e) => {
    const pill = e.target.closest('.cat-pill');
    if (!pill) return;
    triggerHaptic('nav');
    const idx = Number(pill.dataset.catIdx);
    setActiveCatPill(idx);
    document.getElementById(`cat-sec-${idx}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
});

// Mở khóa toàn bộ kênh âm thanh ngay từ chạm đầu tiên
['pointerdown', 'touchstart', 'keydown'].forEach(evt => {
    document.addEventListener(evt, unlockAllAudio, { once: true, passive: true, capture: true });
});

// ─── EVENT DELEGATION TẬP TRUNG (THAY THẾ TOÀN BỘ INLINE ONCLICK) ──────
document.addEventListener('click', (e) => {
    const tableCard = e.target.closest('.table-card[data-table]');
    if (tableCard) {
        selectTable(Number(tableCard.dataset.table));
        return;
    }

    const qtyBtn = e.target.closest('#menu-list .btn-qty[data-item-id]');
    if (qtyBtn) {
        const itemId = Number(qtyBtn.dataset.itemId);
        change(itemId, qtyBtn.classList.contains('btn-add') ? 1 : -1);
        return;
    }

    const langBtn = e.target.closest('#lang-grid .lang-btn[data-lang]');
    if (langBtn) {
        changeBillLang(langBtn.dataset.lang);
        return;
    }

    const actionEl = e.target.closest('[data-action]');
    if (actionEl) {
        switch (actionEl.dataset.action) {
            case 'toggle-sound':
                toggleSoundMute();
                break;
            case 'toggle-dark':
                toggleDarkMode();
                break;
            case 'lock-bill':
                setLock(true);
                break;
            case 'unlock-bill':
                setLock(false);
                break;
            case 'toggle-qr':
                toggleBillQr();
                break;
            case 'open-print-preview':
                openPrintPreview();
                break;
            case 'pay-bill':
                doPay();
                break;
            case 'scroll-checkout':
                scrollToCheckout();
                break;
            case 'open-fb-inspector':
                openFirebaseInspector();
                break;
        }
    }

    triggerButtonRipple(e);
});

// ─── NÚT CUỘN XUỐNG CHỐT ĐƠN (TỰ ẨN KHI NÚT CHỐT ĐƠN ĐÃ HIỆN RA HOẶC BÀN 0Đ) ─────
let checkoutBtnVisible = false;
let lastMiniCartState = '';
function updateScrollCheckoutButton() {
    const scrollBtn = document.getElementById('scroll-to-checkout');
    if (!scrollBtn) return;
    const hasItems = Boolean(currentTab && effectiveTableHasItems(currentTab));
    const shouldShow = Boolean(currentTab && !data.locked?.[currentTab] && hasItems && !checkoutBtnVisible);
    scrollBtn.classList.toggle('hidden', !shouldShow);
    if (!shouldShow || !currentTab) {
        lastMiniCartState = '';
        return;
    }

    const { total, foodQty, drinkQty } = calculateTableStats(currentTab);
    const currentState = `${currentTab}:${foodQty + drinkQty}:${total}`;
    if (lastMiniCartState && lastMiniCartState !== currentState) {
        playWaapiAnimation(
            scrollBtn,
            [
                { transform: 'scale(1)' },
                { transform: 'scale(1.07)', offset: 0.45 },
                { transform: 'scale(1)' }
            ],
            { duration: 280, easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)' }
        );
    }
    lastMiniCartState = currentState;
}

const checkoutBtnEl = document.getElementById('btn-checkout');
if (checkoutBtnEl && 'IntersectionObserver' in window) {
    const checkoutObserver = new IntersectionObserver((entries) => {
        checkoutBtnVisible = entries.some(entry => entry.isIntersecting);
        updateScrollCheckoutButton();
    }, { threshold: 0.15 });
    checkoutObserver.observe(checkoutBtnEl);
}

// ─── DỮ LIỆU CHÍNH FIREBASE (SINGLE-SHOT INIT + GRANULAR CHILD LISTENERS) ──
const tableEpoch = Array(10).fill(0);
let initialDataReady = false;
const pendingRemoteOrderFlashes = [];
const loadingTapTimers = {};

function isTableSkeletonLoading(tableId = null) {
    if (!initialDataReady) return true;
    if (tableId !== null && tableId !== undefined) {
        const card = TABLE_DOM[Number(tableId) - 1]?.card;
        if (card && card.querySelector('.skeleton')) return true;
    }
    return false;
}

function notifyTableLoading(tableId) {
    const tableNum = Number(tableId);
    const card = TABLE_DOM[tableNum - 1]?.card;
    if (card) {
        card.classList.add('is-loading-tap');
        playWaapiAnimation(
            card,
            [
                { transform: 'translateX(0)' },
                { transform: 'translateX(-3px)', offset: 0.22 },
                { transform: 'translateX(3px)', offset: 0.48 },
                { transform: 'translateX(-2px)', offset: 0.74 },
                { transform: 'translateX(0)' }
            ],
            { duration: 340, easing: 'cubic-bezier(0.36, 0.07, 0.19, 0.97)' }
        );
        clearTimeout(loadingTapTimers[tableNum]);
        loadingTapTimers[tableNum] = setTimeout(() => {
            card.classList.remove('is-loading-tap');
            delete loadingTapTimers[tableNum];
        }, 360);
    }
    if (window.navigator && window.navigator.vibrate) {
        try { window.navigator.vibrate(15); } catch (e) {}
    }
    showToast('Đang tải, vui lòng chờ...', 'loading', 2200);
}

function recordLocalEchoDelta(tableId, itemId, delta) {
    if (!delta) return;
    if (!localEchoDeltas[tableId]) localEchoDeltas[tableId] = {};
    localEchoDeltas[tableId][itemId] = (localEchoDeltas[tableId][itemId] || 0) + delta;
    if (localEchoDeltas[tableId][itemId] === 0) {
        delete localEchoDeltas[tableId][itemId];
        if (Object.keys(localEchoDeltas[tableId]).length === 0) delete localEchoDeltas[tableId];
    }
}

function consumeLocalEchoDelta(tableId, itemId, observedDelta) {
    const expected = localEchoDeltas[tableId]?.[itemId] || 0;
    if (!expected) return false;
    if (expected === observedDelta) {
        delete localEchoDeltas[tableId][itemId];
        if (Object.keys(localEchoDeltas[tableId]).length === 0) delete localEchoDeltas[tableId];
        return true;
    }
    if ((expected > 0 && observedDelta > 0) || (expected < 0 && observedDelta < 0)) {
        const remaining = expected - observedDelta;
        if (remaining === 0) {
            delete localEchoDeltas[tableId][itemId];
            if (Object.keys(localEchoDeltas[tableId]).length === 0) delete localEchoDeltas[tableId];
            return true;
        }
        localEchoDeltas[tableId][itemId] = remaining;
        return Math.abs(observedDelta) <= Math.abs(expected);
    }
    return false;
}

function queueRemoteOrderFlashes(prevOrders, nextOrders, ignoredTables = null) {
    let queued = 0;
    for (let tableId = 1; tableId <= 9; tableId++) {
        if (ignoredTables?.has(tableId)) continue;
        const prevTable = prevOrders?.[tableId] || {};
        const nextTable = nextOrders?.[tableId] || {};
        const itemIds = new Set([...Object.keys(prevTable), ...Object.keys(nextTable)]);

        for (const rawId of itemIds) {
            const itemId = Number(rawId);
            const oldQty = Number(prevTable?.[rawId] || 0);
            const newQty = Number(nextTable?.[rawId] || 0);
            if (oldQty === newQty) continue;

            const observedDelta = newQty - oldQty;
            if (consumeLocalEchoDelta(tableId, itemId, observedDelta)) continue;

            pendingRemoteOrderFlashes.push({
                tableId,
                delta: observedDelta
            });
            queued++;
        }
    }
    return queued;
}

function flushRemoteOrderFlashes() {
    if (!pendingRemoteOrderFlashes.length) return;
    const flashes = pendingRemoteOrderFlashes.splice(0);

    for (const { tableId, delta } of flashes) {
        const cls = delta > 0 ? 'flash-add' : 'flash-sub';
        const tableBtn = TABLE_DOM[tableId - 1]?.card;
        if (!tableBtn) continue;

        tableBtn.classList.add(cls);
        setTimeout(() => {
            tableBtn.classList.remove(cls);
        }, 400);
    }
}

let initialLoadWatchdogTimer = setTimeout(() => {
    initialLoadWatchdogTimer = null;
    if (initialDataReady) return;
    const missing = ['orders', 'locked', 'times'].filter(b => !initialBranchesLoaded.has(b));
    recordFbError('INIT_HANG', `Nạp dữ liệu gốc quá 6s, thiếu [${missing.join(', ')}]`);
}, 6000);

function markInitialBranchLoaded(branch) {
    if (initialDataReady) return;
    initialBranchesLoaded.add(branch);
    if (initialBranchesLoaded.size === 3) {
        initialDataReady = true;
        clearTimeout(initialLoadWatchdogTimer);
        initialLoadWatchdogTimer = null;
        const tablesContainer = document.getElementById('tables-container');
        if (tablesContainer) {
            tablesContainer.classList.remove('is-loading');
            tablesContainer.removeAttribute('aria-busy');
        }
        const activeToast = document.getElementById('app-toast-container')?.firstElementChild;
        if (activeToast?.dataset.variant === 'loading') {
            dismissToast();
        }
        cleanupStaleTimes();
        scheduleOrphanedLockCheck();
        scheduleRefresh(null);
    }
}

function handleSingleTableOrderSnapshot(rawKey, tableVal) {
    const tableId = Number(rawKey);
    if (!Number.isInteger(tableId) || tableId < 1 || tableId > 9) return;

    const nextTableOrder = tableVal && typeof tableVal === 'object' ? tableVal : {};
    const prevTableOrder = data.orders?.[tableId] || {};
    if (shallowRecordEqual(prevTableOrder, nextTableOrder)) return;

    recordFbTraffic('sales', 'down', byteSizeOf(tableVal));
    updateNetWidget('down');

    const wasLocalPay = localPaymentEchoTables.has(tableId);
    const prevHadItems = Object.values(prevTableOrder).some(q => Number(q) > 0);
    const nextHasItems = Object.values(nextTableOrder).some(q => Number(q) > 0);

    if (wasLocalPay && !nextHasItems) {
        localPaymentEchoTables.delete(tableId);
    }

    const changed = new Set([tableId]);
    const ignoredTables = wasLocalPay ? new Set([tableId]) : null;
    const remoteChanges = queueRemoteOrderFlashes(
        { [tableId]: prevTableOrder },
        { [tableId]: nextTableOrder },
        ignoredTables
    );
    if (remoteChanges > 0 && (Date.now() - lastRemoteSfxTs) > 1200) {
        playUiSound('ting');
    }
    if (!wasLocalPay && prevHadItems && !nextHasItems && currentTab === tableId) {
        if (printPreviewOpen) closePrintPreview();
        currentBillLang = 'vi';
        syncActiveLangButton('vi');
        showToast(`${getTableDisplayName(tableId)} vừa được thanh toán ở thiết bị khác!`, 'info', 3500);
    }

    if (nextHasItems) {
        data.orders[tableId] = nextTableOrder;
    } else {
        delete data.orders[tableId];
    }

    if (initialDataReady) {
        cleanupStaleTimes(changed);
        scheduleOrphanedLockCheck(changed);
        scheduleRefresh(changed, true);
    }
}

function handleSingleTableLockSnapshot(rawKey, rawVal) {
    const tableId = Number(rawKey);
    if (!Number.isInteger(tableId) || tableId < 1 || tableId > 9) return;

    const nextLocked = Boolean(rawVal);
    const prevLocked = Boolean(data.locked?.[tableId]);
    if (prevLocked === nextLocked) return;

    recordFbTraffic('sales', 'down', byteSizeOf(rawVal));
    updateNetWidget('down');

    if (nextLocked) {
        data.locked[tableId] = true;
    } else {
        delete data.locked[tableId];
    }

    if (initialDataReady) {
        const changed = new Set([tableId]);
        scheduleOrphanedLockCheck(changed);
        scheduleRefresh(changed, true);
    }
}

function handleSingleTableTimeSnapshot(rawKey, rawVal) {
    const tableId = Number(rawKey);
    if (!Number.isInteger(tableId) || tableId < 1 || tableId > 9) return;

    const parsedTs = Number(rawVal);
    const nextTime = (rawVal !== null && rawVal !== undefined && Number.isFinite(parsedTs) && parsedTs > 0) ? parsedTs : null;
    const prevTime = data.times?.[tableId] !== undefined ? Number(data.times[tableId]) : null;
    if (prevTime === nextTime) return;

    recordFbTraffic('sales', 'down', byteSizeOf(rawVal));
    updateNetWidget('down');

    if (nextTime !== null) {
        data.times[tableId] = nextTime;
    } else {
        delete data.times[tableId];
    }

    if (initialDataReady) {
        scheduleRefresh(new Set([tableId]));
    }
}

function bindBranchWithInitialSync(branchRef, branchName, applyInitialVal, handleChildVal) {
    let unsubInitial = null;
    const onBranchError = (err) => {
        recordFbError('SYNC_ERR', `[${branchName}] ${err?.message || 'Mất luồng đồng bộ'}`);
    };
    unsubInitial = onValue(branchRef, (initialSnap) => {
        if (unsubInitial) {
            unsubInitial();
            unsubInitial = null;
        }
        applyInitialVal(initialSnap.val() || {});
        markInitialBranchLoaded(branchName);

        _fbOnChildAdded(branchRef, (snap) => handleChildVal(snap.key, snap.val()), onBranchError);
        _fbOnChildChanged(branchRef, (snap) => handleChildVal(snap.key, snap.val()), onBranchError);
        _fbOnChildRemoved(branchRef, (snap) => handleChildVal(snap.key, null), onBranchError);
    }, onBranchError);
}

bindBranchWithInitialSync(
    ordersRef,
    'orders',
    (serverOrders) => {
        const reconciled = {};
        for (let t = 1; t <= 9; t++) {
            const rawOrder = serverOrders[t];
            if (rawOrder && typeof rawOrder === 'object' && Object.values(rawOrder).some(q => Number(q) > 0)) {
                reconciled[t] = rawOrder;
            }
        }
        data.orders = reconciled;
    },
    handleSingleTableOrderSnapshot
);

bindBranchWithInitialSync(
    lockedRef,
    'locked',
    (serverLocked) => {
        const reconciled = {};
        for (let t = 1; t <= 9; t++) {
            if (serverLocked[t]) reconciled[t] = true;
        }
        data.locked = reconciled;
    },
    handleSingleTableLockSnapshot
);

bindBranchWithInitialSync(
    timesRef,
    'times',
    (serverTimes) => {
        const reconciled = {};
        for (let t = 1; t <= 9; t++) {
            const ts = Number(serverTimes[t]);
            if (Number.isFinite(ts) && ts > 0) reconciled[t] = ts;
        }
        data.times = reconciled;
    },
    handleSingleTableTimeSnapshot
);

function selectTable(n, options = {}) {
    if (n !== null && n !== undefined && isTableSkeletonLoading(n)) {
        notifyTableLoading(n);
        return;
    }
    if (payingTables.has(Number(n))) return;
    if (printPreviewOpen) closePrintPreview();
    resetBillQrView();
    const previousTab = currentTab;
    const wasOpenForSameTable = (currentTab === n);
    currentTab = wasOpenForSameTable ? null : n;
    currentBillLang = 'vi';
    syncActiveLangButton('vi');
    billWasShown = false;
    broadcastCursor(currentTab);
    renderRemoteFocus();
    renderRemotePaying();
    const section = document.getElementById('order-section');
    const sectionBody = document.getElementById('order-section-body');
    if (currentTab) {
        setActiveCatPill(0);
        document.getElementById('table-title').textContent = getTableDisplayName(n);
        section.style.display = 'block';
        requestAnimationFrame(() => requestAnimationFrame(() => section.classList.add('section-visible')));
        if (sectionBody) {
            cancelWaapiAnimation(sectionBody);
            if (previousTab && previousTab !== n) {
                const startX = n > previousTab ? '16px' : '-16px';
                playWaapiAnimation(
                    sectionBody,
                    [
                        { opacity: 0.42, transform: `translateX(${startX})` },
                        { opacity: 1, transform: 'translateX(0)' }
                    ],
                    { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
                );
            }
        }
        refresh(new Set([previousTab, currentTab].filter(Boolean)));
        const isLockedTable = (data.locked && data.locked[n]) || false;
        if (isLockedTable) {
            preloadBillAssets();
            setTimeout(scrollBillIntoView, 350);
        } else {
            setTimeout(() => {
                if (currentTab === n && !(data.locked && data.locked[n])) {
                    section.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }
            }, 120);
        }
    } else {
        section.classList.remove('section-visible');
        checkoutBtnVisible = false;
        updateScrollCheckoutButton();
        if (options.instantClose) {
            section.style.display = 'none';
        } else {
            setTimeout(() => { if (!currentTab) section.style.display = 'none'; }, 320);
        }
        refresh(new Set([previousTab].filter(Boolean)));
    }
    if (options.haptic !== false) triggerHaptic('nav');
}

// ─── Debounce Firebase write 250ms với Atomic Transaction chặn cận dưới 0 ───
const debounceTimers = {};
const debounceVersions = {};
const pendingStartTimes = new Set();

function trackTableCommit(tab, promise) {
    const tableNum = Number(tab);
    let setForTable = inFlightItemCommits.get(tableNum);
    if (!setForTable) {
        setForTable = new Set();
        inFlightItemCommits.set(tableNum, setForTable);
    }
    setForTable.add(promise);
    promise.finally(() => {
        setForTable.delete(promise);
        if (setForTable.size === 0) {
            inFlightItemCommits.delete(tableNum);
        }
    });
}

function getEffectiveItemQty(tab, itemId) {
    const serverQty = Number(data.orders?.[tab]?.[itemId] || 0);
    const delta = Number(pendingDeltas[tab]?.[itemId] || 0);
    return Math.max(0, serverQty + delta);
}

function clearPendingForTable(tab) {
    tableEpoch[tab] = (tableEpoch[tab] || 0) + 1;
    delete pendingDeltas[tab];
    delete localEchoDeltas[tab];
    updateHealthDot();
    pendingStartTimes.delete(tab);
    const prefix = `${tab}_`;
    for (const key of Object.keys(debounceTimers)) {
        if (key.startsWith(prefix)) {
            clearTimeout(debounceTimers[key]);
            delete debounceTimers[key];
            delete debounceVersions[key];
        }
    }
}

function commitPendingItem(tab, id, expectedVersion = null) {
    const key = `${tab}_${id}`;
    if (expectedVersion !== null && debounceVersions[key] !== expectedVersion) {
        return Promise.resolve();
    }

    const version = expectedVersion !== null ? expectedVersion : ((debounceVersions[key] || 0) + 1);
    debounceVersions[key] = version;
    clearTimeout(debounceTimers[key]);
    delete debounceTimers[key];

    const deltaToSend = Number(pendingDeltas[tab]?.[id] || 0);
    if (deltaToSend === 0) {
        if (pendingDeltas[tab]) {
            delete pendingDeltas[tab][id];
            if (Object.keys(pendingDeltas[tab]).length === 0) delete pendingDeltas[tab];
        }
        if (debounceVersions[key] === version) delete debounceVersions[key];
        return Promise.resolve();
    }

    const startEpoch = tableEpoch[tab] || 0;

    delete pendingDeltas[tab][id];
    if (Object.keys(pendingDeltas[tab]).length === 0) delete pendingDeltas[tab];

    if (deltaToSend > 0 && !data.times?.[tab] && !pendingStartTimes.has(tab)) {
        pendingStartTimes.add(tab);
        const startTs = getServerNow();
        const timePromise = set(child(timesRef, String(tab)), startTs)
            .catch(err => console.error('[times] Lỗi ghi mốc giờ Firebase:', err))
            .finally(() => pendingStartTimes.delete(tab));
        trackTableCommit(tab, timePromise);
    }

    const itemRef = child(ordersRef, `${tab}/${id}`);
    let passCount = 0;
    let initialLocalCur = 0;
    let prevOptimisticTarget = null;

    const txPromise = transaction(itemRef, (cur) => {
        passCount++;
        const current = Math.max(0, Number(cur) || 0);
        if (passCount === 1) initialLocalCur = current;

        if ((tableEpoch[tab] || 0) !== startEpoch || (current === 0 && deltaToSend < 0)) {
            if (prevOptimisticTarget !== null && prevOptimisticTarget !== current) {
                recordLocalEchoDelta(tab, id, initialLocalCur - prevOptimisticTarget);
                prevOptimisticTarget = current;
            }
            return undefined;
        }

        const next = current + deltaToSend;
        const finalVal = next > 0 ? next : null;
        const target = finalVal || 0;

        if (passCount === 1) {
            recordLocalEchoDelta(tab, id, target - current);
        } else if (prevOptimisticTarget !== null) {
            const remoteShift = current - initialLocalCur;
            recordLocalEchoDelta(tab, id, (target - prevOptimisticTarget) - remoteShift);
        }
        prevOptimisticTarget = target;
        return finalVal;
    })
        .then(({ committed }) => {
            if (!committed) {
                scheduleRefresh(new Set([tab]), currentTab === tab);
            }
            queueMicrotask(() => {
                if (!effectiveTableHasItems(tab) && (data.times?.[tab] || pendingStartTimes.has(tab))) {
                    remove(child(timesRef, String(tab))).catch(() => {});
                }
            });
        })
        .catch(err => {
            console.error('[orders] Lỗi transaction Firebase:', err);
            if (prevOptimisticTarget !== null && prevOptimisticTarget !== initialLocalCur) {
                recordLocalEchoDelta(tab, id, initialLocalCur - prevOptimisticTarget);
            }
            if ((tableEpoch[tab] || 0) === startEpoch) {
                if (!pendingDeltas[tab]) pendingDeltas[tab] = {};
                pendingDeltas[tab][id] = (pendingDeltas[tab][id] || 0) + deltaToSend;
            }
            scheduleRefresh(new Set([tab]), currentTab === tab);
        })
        .finally(() => {
            if (debounceVersions[key] === version) {
                delete debounceTimers[key];
                delete debounceVersions[key];
            }
            updateHealthDot();
        });

    return trackTableCommit(tab, txPromise);
}

async function flushPendingForTable(tab) {
    const tableNum = Number(tab);
    const pending = pendingDeltas[tableNum];
    if (pending) {
        for (const rawId of Object.keys(pending)) {
            commitPendingItem(tableNum, Number(rawId));
        }
    }
    const activeCommits = inFlightItemCommits.get(tableNum);
    if (activeCommits && activeCommits.size > 0) {
        await Promise.allSettled(Array.from(activeCommits));
    }
}

function flushAllPendingItems() {
    const tabs = new Set([
        ...Object.keys(pendingDeltas).map(Number),
        ...inFlightItemCommits.keys()
    ]);
    for (const tableNum of tabs) {
        flushPendingForTable(tableNum);
    }
}

function getMergedOrder(tab) {
    const serverOrder = data.orders?.[tab] || {};
    const pendingOrder = pendingDeltas[tab];
    if (!pendingOrder) return serverOrder;
    const merged = { ...serverOrder };
    for (const [id, delta] of Object.entries(pendingOrder)) {
        const cleanQty = Math.max(0, (Number(merged[id]) || 0) + (Number(delta) || 0));
        if (cleanQty > 0) merged[id] = cleanQty;
        else delete merged[id];
    }
    return merged;
}

const waapiAnimations = new WeakMap();
function cancelWaapiAnimation(el) {
    if (!el) return;
    const previous = waapiAnimations.get(el);
    if (previous) {
        previous.cancel();
        waapiAnimations.delete(el);
    }
}

function playWaapiAnimation(el, keyframes, options) {
    if (!el || typeof el.animate !== 'function') return null;
    cancelWaapiAnimation(el);
    const animation = el.animate(keyframes, options);
    waapiAnimations.set(el, animation);
    const cleanup = () => {
        if (waapiAnimations.get(el) === animation) waapiAnimations.delete(el);
    };
    animation.onfinish = cleanup;
    animation.oncancel = cleanup;
    return animation;
}

function playQtyBump(el) {
    playWaapiAnimation(
        el,
        [
            { transform: 'scale(1)' },
            { transform: 'scale(1.45)', offset: 0.45 },
            { transform: 'scale(1)' }
        ],
        {
            duration: 280,
            easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)'
        }
    );
}

function effectiveTableHasItems(tab) {
    const serverOrder = data.orders?.[tab];
    const pendingOrder = pendingDeltas[tab];
    if (serverOrder && typeof serverOrder === 'object') {
        for (const id of Object.keys(serverOrder)) {
            if (!ITEM_MAP.has(Number(id))) continue;
            const qty = (Number(serverOrder[id]) || 0) + (Number(pendingOrder?.[id]) || 0);
            if (qty > 0) return true;
        }
    }
    if (pendingOrder && typeof pendingOrder === 'object') {
        for (const id of Object.keys(pendingOrder)) {
            if (serverOrder && Object.prototype.hasOwnProperty.call(serverOrder, id)) continue;
            if (!ITEM_MAP.has(Number(id))) continue;
            if ((Number(pendingOrder[id]) || 0) > 0) return true;
        }
    }
    return false;
}

const STALE_TIME_GRACE_MS = 15000;
function cleanupStaleTimes(tableIds = null) {
    if (!initialDataReady) return;
    const now = getServerNow();
    const ids = tableIds ? Array.from(tableIds) : Array.from({ length: 9 }, (_, i) => i + 1);
    for (const tab of ids) {
        const startTs = Number(data.times?.[tab]);
        if (!startTs || data.locked?.[tab] || effectiveTableHasItems(tab)) continue;
        if ((now - startTs) < STALE_TIME_GRACE_MS) continue;
        remove(child(timesRef, String(tab))).catch(() => {});
    }
}

const orphanedLockTimers = {};
function scheduleOrphanedLockCheck(tableIds = null) {
    if (!initialDataReady) return;
    const ids = tableIds ? Array.from(tableIds) : Array.from({ length: 9 }, (_, i) => i + 1);
    for (const rawTab of ids) {
        const tab = Number(rawTab);
        if (!Number.isInteger(tab) || tab < 1 || tab > 9) continue;
        if (!data.locked?.[tab] || effectiveTableHasItems(tab)) {
            clearTimeout(orphanedLockTimers[tab]);
            delete orphanedLockTimers[tab];
            continue;
        }
        if (orphanedLockTimers[tab]) continue;
        orphanedLockTimers[tab] = setTimeout(() => {
            delete orphanedLockTimers[tab];
            if (!initialDataReady || payingTables.has(tab) || localPaymentEchoTables.has(tab)) return;
            if (!data.locked?.[tab] || effectiveTableHasItems(tab)) return;

            delete data.locked[tab];
            if (data.times?.[tab]) delete data.times[tab];
            scheduleRefresh(new Set([tab]), currentTab === tab);
            clearTableLockAndTimeOnServer(tab);
        }, 1200);
    }
}

function applyMenuRowQtyClasses(row, qty) {
    if (!row) return;
    const preserveRemoteFocus = row.classList.contains('remote-focus');
    row.className = 'menu-item';
    if (qty >= 5) row.classList.add('qty-5');
    else if (qty > 0) row.classList.add('qty-' + qty);
    if (preserveRemoteFocus) row.classList.add('remote-focus');
}

function syncItemSubButtonZeroState(itemDom, qty) {
    if (itemDom?.subBtn) {
        itemDom.subBtn.classList.toggle('is-zero', qty <= 0);
    }
}

function change(id, delta) {
    if (!currentTab || (data.locked && data.locked[currentTab]) || lockInProgressTables.has(Number(currentTab))) return;

    const tab = currentTab;
    const currentQty = getEffectiveItemQty(tab, id);
    const itemDom = ITEM_DOM.get(id);

    if (delta < 0 && currentQty <= 0) {
        if (itemDom?.subBtn) {
            playWaapiAnimation(
                itemDom.subBtn,
                [
                    { transform: 'translateX(0)' },
                    { transform: 'translateX(-3px)', offset: 0.25 },
                    { transform: 'translateX(3px)', offset: 0.65 },
                    { transform: 'translateX(0)' }
                ],
                { duration: 240, easing: 'ease' }
            );
        }
        return;
    }

    const sfxType = delta > 0 ? 'add' : 'sub';
    triggerHaptic(sfxType);
    broadcastActivity({ sfx: sfxType, tableId: currentTab, itemId: id, immediate: false });

    if (!pendingDeltas[tab]) pendingDeltas[tab] = {};
    const nextDelta = (pendingDeltas[tab][id] || 0) + delta;
    if (nextDelta === 0) {
        delete pendingDeltas[tab][id];
        if (Object.keys(pendingDeltas[tab]).length === 0) delete pendingDeltas[tab];
    } else {
        pendingDeltas[tab][id] = nextDelta;
    }

    const newQty = getEffectiveItemQty(tab, id);
    const qSpan = itemDom?.qty;
    const row = itemDom?.row;
    if (qSpan) {
        qSpan.textContent = newQty;
        applyMenuRowQtyClasses(row, newQty);
        playQtyBump(qSpan);
    }
    syncItemSubButtonZeroState(itemDom, newQty);
    syncLockButtonsState(tab);
    renderTable(tab, getServerNow());
    updateScrollCheckoutButton();
    renderCrowdStatus();
    flashTableCard(delta);

    updateHealthDot();
    const key = `${tab}_${id}`;
    const version = (debounceVersions[key] || 0) + 1;
    debounceVersions[key] = version;
    clearTimeout(debounceTimers[key]);
    debounceTimers[key] = setTimeout(() => commitPendingItem(tab, id, version), 250);
}

function flashTableCard(delta) {
    const tabBtn = currentTab ? TABLE_DOM[currentTab - 1]?.card : null;
    if (!tabBtn) return;
    const cls = delta > 0 ? 'flash-add' : 'flash-sub';
    tabBtn.classList.add(cls);
    setTimeout(() => tabBtn.classList.remove(cls), 320);
}

const errorFlashTimers = {};
function flashTableError(tableId) {
    const num = Number(tableId);
    const tabBtn = num ? TABLE_DOM[num - 1]?.card : null;
    if (!tabBtn) return;
    tabBtn.classList.add('flash-error');
    playWaapiAnimation(
        tabBtn,
        [
            { boxShadow: '0 0 0 3px rgba(239, 68, 68, 0.34), 0 6px 16px rgba(220, 38, 38, 0.25)' },
            { boxShadow: '0 0 0 1px rgba(249, 115, 22, 0.16), 0 2px 8px rgba(220, 38, 38, 0.12)', offset: 0.5 },
            { boxShadow: '0 0 0 3px rgba(239, 68, 68, 0.34), 0 6px 16px rgba(220, 38, 38, 0.25)' }
        ],
        { duration: 650, iterations: 3, easing: 'ease-in-out' }
    );
    clearTimeout(errorFlashTimers[num]);
    errorFlashTimers[num] = setTimeout(() => {
        tabBtn.classList.remove('flash-error');
        delete errorFlashTimers[num];
    }, 2100);
}

function changeBillLang(l) {
    triggerHaptic('nav');
    currentBillLang = l;
    syncActiveLangButton(l);
    renderCurrentOrder();
    scrollBillIntoView();
}

function calculateTableStats(tableId) {
    let total = 0, foodQty = 0, drinkQty = 0;
    const mergedOrder = getMergedOrder(tableId);
    for (const id in mergedOrder) {
        const itemId = Number(id);
        const item = ITEM_MAP.get(itemId);
        const qty = Math.max(0, Number(mergedOrder[id]) || 0);
        if (!item || qty <= 0) continue;
        total += item.price * qty;
        if (DRINK_ITEM_IDS.has(itemId)) drinkQty += qty;
        else foodQty += qty;
    }
    return { total, foodQty, drinkQty };
}

function renderCurrentOrder() {
    if (!currentTab) return;
    const billArea = document.getElementById('bill-area');

    const isLock = !!data.locked?.[currentTab];
    document.getElementById('menu-area').style.display = isLock ? 'none' : 'block';
    billArea.style.display = isLock ? 'block' : 'none';
    if (isLock && !billWasShown) {
        preloadBillAssets();
        billArea.classList.remove('printing-out');
        requestAnimationFrame(() => requestAnimationFrame(() => billArea.classList.add('printing-out')));
        billWasShown = true;
    } else if (!isLock) {
        billWasShown = false;
        billArea.classList.remove('printing-out');
        if (billViewMode !== 'bill') resetBillQrView();
    }
    updateScrollCheckoutButton();
    syncCurrentTableRemotePayingUi(isTableRemotePaying(currentTab));
    syncLockButtonsState(currentTab);

    if (!isLock) {
        ALL_ITEMS.forEach(item => {
            const q = getEffectiveItemQty(currentTab, item.id);
            const itemDom = ITEM_DOM.get(item.id);
            const row = itemDom?.row, qSpan = itemDom?.qty;
            if (row && qSpan && qSpan.textContent !== String(q)) {
                qSpan.textContent = q;
                applyMenuRowQtyClasses(row, q);
            }
            syncItemSubButtonZeroState(itemDom, q);
        });
    } else {
        renderBillAsync(currentTab);
    }
}

function renderTableTime(tableId, now = getServerNow()) {
    if (!initialDataReady) return;
    const dom = TABLE_DOM[tableId - 1];
    if (!dom?.time) return;
    dom.time.classList.remove('skeleton');
    let txt = '';
    if (tableTotals[tableId] > 0 && data.times?.[tableId]) {
        const diff = Math.max(0, Math.floor((now - data.times[tableId]) / 60000));
        txt = diff > 0 ? `⏱ ${diff} phút` : '⏱ Mới vào';
    }
    if (dom.time.textContent !== txt) dom.time.textContent = txt;
}

function renderTable(tableId, now = getServerNow()) {
    const dom = TABLE_DOM[tableId - 1];
    if (!dom) return;
    const { total, foodQty, drinkQty } = calculateTableStats(tableId);
    tableTotals[tableId] = total;
    const locked = !!data.locked?.[tableId];

    if (dom.sum) {
        dom.sum.classList.remove('skeleton');
        const sumKey = `sum-${tableId}`;
        if (animatedValues[sumKey] !== total || !dom.sum.textContent.endsWith('đ')) {
            animateNumber(dom.sum, total, 'đ');
        }
    }
    if (dom.meta) {
        dom.meta.classList.remove('skeleton');
        const metaKey = total > 0 ? `1:${foodQty}:${drinkQty}` : '0';
        if (lastTableMetaKey[tableId] !== metaKey) {
            lastTableMetaKey[tableId] = metaKey;
            dom.meta.innerHTML = total > 0 ? `🍽 <span class="table-meta-count">${foodQty}</span> món · 🥤🍺 <span class="table-meta-count">${drinkQty}</span>` : '';
            dom.meta.title = total > 0 ? `${foodQty} phần món ăn · ${drinkQty} nước/bia` : '';
        }
    }
    renderTableTime(tableId, now);

    if (dom.card) {
        const preserveViewer = dom.card.classList.contains('has-viewer');
        const preserveRemotePaying = dom.card.classList.contains('is-remote-paying');
        const preserveFlashAdd = dom.card.classList.contains('flash-add');
        const preserveFlashSub = dom.card.classList.contains('flash-sub');
        const preserveFlashError = dom.card.classList.contains('flash-error');
        let className = tableId === 7 ? 'table-card full-width' : (tableId >= 8 ? 'table-card half-width' : 'table-card');
        if (tableId === currentTab) className += ' active';
        if (locked) className += ' is-locked';
        else if (total > 0) className += ' has-guest';
        if (dom.card.className !== className) {
            dom.card.className = className;
            if (preserveViewer) dom.card.classList.add('has-viewer');
            if (preserveRemotePaying) dom.card.classList.add('is-remote-paying');
            if (preserveFlashAdd) dom.card.classList.add('flash-add');
            if (preserveFlashSub) dom.card.classList.add('flash-sub');
            if (preserveFlashError) dom.card.classList.add('flash-error');
        }
    }
}

let lastCrowdStateKey = null;
function renderCrowdStatus() {
    let activeTablesCount = 0;
    for (let i = 1; i <= 9; i++) {
        if (tableTotals[i] > 0 || data.locked?.[i]) activeTablesCount++;
    }
    const crowdEl = document.getElementById('crowd-status');
    const crowdTxt = document.getElementById('crowd-text');
    const crowdIcon = document.getElementById('crowd-icon');
    if (!crowdEl || !crowdTxt || !crowdIcon) return;

    const nextState = activeTablesCount <= 3
        ? { key: 'empty', cls: 'status-badge status-empty', text: 'Vắng khách', icon: '🟢' }
        : activeTablesCount <= 6
            ? { key: 'normal', cls: 'status-badge status-normal', text: 'Bình thường', icon: '🟡' }
            : { key: 'crowded', cls: 'status-badge status-crowded', text: 'ĐÔNG KHÁCH', icon: '🚨' };

    if (lastCrowdStateKey === nextState.key) return;
    lastCrowdStateKey = nextState.key;

    const preserveSingleFold = crowdEl.classList.contains('single-fold-active');
    crowdEl.className = preserveSingleFold ? `${nextState.cls} single-fold-active` : nextState.cls;
    crowdTxt.textContent = nextState.text;
    crowdIcon.textContent = nextState.icon;
}

function refresh(tableIds = null, updateCurrentOrder = true) {
    const ids = tableIds === null ? new Set(Array.from({ length: 9 }, (_, i) => i + 1)) : tableIds;
    const currentAffected = currentTab && (tableIds === null || ids.has(currentTab));
    const now = getServerNow();
    for (const id of ids) renderTable(Number(id), now);
    if (updateCurrentOrder && currentAffected) renderCurrentOrder();
    renderCrowdStatus();
    flushRemoteOrderFlashes();
}

async function renderBillAsync(tab) {
    const targetLang = currentBillLang;
    const needsDictFetch = targetLang !== 'vi' && !dictCache[targetLang];
    if (needsDictFetch) setLangButtonLoading(targetLang);
    const langData = await getLangData(targetLang);
    if (needsDictFetch) setLangButtonLoading(null);
    if (currentTab !== tab || currentBillLang !== targetLang || !data.locked?.[tab]) return;

    const billArea = document.getElementById('bill-area');
    if (billArea) billArea.dataset.billLang = targetLang;

    let h = "", t = 0, my = getMergedOrder(tab);
    document.getElementById('txt-total-label').textContent = langData.total;
    document.getElementById('txt-lang-flag').textContent = langData.flag;
    let idx = 0;
    for (let id in my) {
        const itm = ITEM_MAP.get(Number(id));
        if (itm && my[id] > 0) {
            let p = itm.price * my[id]; t += p;
            let nameShow = (targetLang !== 'vi' && langData.items?.[itm.id]) ? langData.items[itm.id] : itm.name;
            const delaySec = Math.min(idx * 0.05, 0.35).toFixed(2);
            h += `<div class="bill-row" style="animation-delay: ${delaySec}s">
                    <span class="item-name">${nameShow}</span>
                    <span class="item-qty">x${my[id]}</span>
                    <div class="divider"></div>
                    <span class="item-price">${p.toLocaleString()}đ</span>
                  </div>`; idx++;
        }
    }
    document.getElementById('bill-list').innerHTML = h || "Trống";
    const bTotal = document.getElementById('bill-total'), tBox = document.getElementById('total-container');
    if (animatedValues['bill-total'] !== t) {
        animateNumber(bTotal, t);
        tBox.classList.add('total-pop');
        setTimeout(() => tBox.classList.remove('total-pop'), 400);
    }
    const printBtn = document.getElementById('btn-print-bill');
    if (printBtn) {
        printBtn.disabled = t <= 0;
        printBtn.setAttribute('aria-disabled', String(t <= 0));
    }
    updateDynamicVietQr(tab, t);
    requestAnimationFrame(() => {
        if (billViewMode === 'bill') {
            syncBillFlipHeight(billWasShown);
        }
    });
}

async function setLock(v) {
    if (!currentTab) return;
    const tab = Number(currentTab);
    if (payingTables.has(tab) || lockInProgressTables.has(tab)) return;
    if (Boolean(data.locked?.[tab]) === Boolean(v)) return;

    if (isTableRemotePaying(tab)) {
        showToast('Thiết bị khác đang thu tiền bàn này, vui lòng chờ!', 'warning', 2800);
        return;
    }
    if (v && !effectiveTableHasItems(tab)) {
        showToast('Bàn chưa có món nào để chốt đơn!', 'warning', 2600);
        return;
    }

    lockInProgressTables.add(tab);
    syncLockButtonsState(tab);

    try {
        triggerHaptic(v ? 'lock' : 'unlock');
        broadcastActivity({ sfx: v ? 'lock' : 'unlock', tableId: tab, itemId: null, immediate: true });
        if (v) {
            // Chờ toàn bộ món debounced & in-flight transaction hoàn tất trên Firebase trước khi khóa bàn
            await flushPendingForTable(tab);
            if (pendingDeltas[tab] && Object.keys(pendingDeltas[tab]).length > 0) {
                showToast('Chưa đồng bộ được món lên máy chủ, vui lòng kiểm tra mạng và thử lại!', 'error', 3200);
                return;
            }
            if (!effectiveTableHasItems(tab)) {
                showToast('Bàn chưa có món nào để chốt đơn!', 'warning', 2600);
                return;
            }
            preloadBillAssets();
            resetBillQrView();
        }
        await set(child(lockedRef, String(tab)), v ? true : null);
        if (!v) {
            if (printPreviewOpen) closePrintPreview();
            currentBillLang = 'vi';
            syncActiveLangButton('vi');
            resetBillQrView();
        }
        if (v && currentTab === tab) {
            setTimeout(scrollBillIntoView, 100);
        }
    } catch (err) {
        console.error('[lock] Lỗi ghi trạng thái khóa Firebase:', err);
        recordFbError('LOCK_ERR', err?.message || (v ? 'Lỗi chốt đơn' : 'Lỗi mở khóa bàn'), tab);
        showToast('Không thể cập nhật trạng thái bàn, vui lòng thử lại!', 'error', 2800);
    } finally {
        lockInProgressTables.delete(tab);
        syncLockButtonsState(currentTab);
    }
}

async function doPay() {
    if (!currentTab || payingTables.has(currentTab)) return;

    const tab = currentTab;
    if (isTableRemotePaying(tab)) {
        showToast('Thiết bị khác đang thu tiền bàn này, vui lòng chờ!', 'warning', 2800);
        return;
    }

    await flushPendingForTable(tab);

    const lockedBeforeConfirm = !!data.locked?.[tab];
    const orderBeforeConfirm = normalizeOrderMap(getMergedOrder(tab));

    if (Object.keys(orderBeforeConfirm).length === 0) {
        if (data.locked?.[tab]) {
            delete data.locked[tab];
            clearTableLockAndTimeOnServer(tab);
            scheduleRefresh(new Set([tab]), true);
        }
        showToast('Bàn này đã trống (0đ)!', 'warning', 2600);
        return;
    }

    startLocalPayingBroadcast(tab);
    const confirmed = await showAppModal({
        title: 'Xác nhận thanh toán',
        message: `Xác nhận thanh toán và đóng bill cho ${getTableDisplayName(tab)}?`,
        confirmText: 'Thanh toán',
        cancelText: 'Quay lại'
    });
    if (!confirmed || currentTab !== tab || payingTables.has(tab)) {
        stopLocalPayingBroadcast(null, currentTab || 0);
        return;
    }

    const lockedAfterConfirm = !!data.locked?.[tab];
    const expectedOrder = normalizeOrderMap(getMergedOrder(tab));
    if ((lockedBeforeConfirm && !lockedAfterConfirm) || !areOrdersEqual(orderBeforeConfirm, expectedOrder)) {
        stopLocalPayingBroadcast(null, tab);
        showToast('Đơn bàn này vừa được cập nhật từ thiết bị khác. Vui lòng kiểm tra lại bill!', 'warning', 4000);
        scheduleRefresh(new Set([tab]), true);
        return;
    }

    const backupOrder = data.orders?.[tab] ? { ...data.orders[tab] } : { ...expectedOrder };
    const backupLocked = data.locked?.[tab] !== undefined ? data.locked[tab] : null;
    const backupTime = data.times?.[tab] !== undefined ? data.times[tab] : null;
    const backupTotal = tableTotals[tab];

    const restoreTableState = () => {
        const hasCurrentOrder = data.orders?.[tab] && Object.keys(data.orders[tab]).length > 0;
        if (backupOrder && Object.keys(backupOrder).length > 0 && !hasCurrentOrder) {
            data.orders[tab] = backupOrder;
        }
        if (backupLocked !== null && data.locked?.[tab] === undefined) {
            data.locked[tab] = backupLocked;
        }
        if (backupTime !== null && data.times?.[tab] === undefined) {
            data.times[tab] = backupTime;
        }
        if (backupTotal) tableTotals[tab] = backupTotal;
        scheduleRefresh(new Set([tab]), true);
    };

    let totalAmount = 0;
    let hasItems = false;

    for (const [rawId, rawQty] of Object.entries(expectedOrder)) {
        const itemId = Number(rawId);
        const qty = Number(rawQty) || 0;
        const item = ITEM_MAP.get(itemId);
        if (!item || qty <= 0) continue;
        totalAmount += item.price * qty;
        hasItems = true;
    }

    if (printPreviewOpen) closePrintPreview();
    payingTables.add(tab);
    localPaymentEchoTables.add(tab);
    setPayButtonBusy(true);
    clearPendingForTable(tab);
    stopBillScrollAnimation();
    triggerHaptic('success');
    broadcastActivity({ sfx: 'success', tableId: tab, itemId: null, paying: true, immediate: true });

    delete data.orders[tab];
    delete data.locked[tab];
    delete data.times[tab];
    tableTotals[tab] = 0;
    scheduleRefresh(new Set([tab]), true);

    selectTable(null, { haptic: false, instantClose: true });

    const tableOrderRef = child(ordersRef, String(tab));
    let orderDeletedOnServer = false;
    const finalizeSuccessfulPayment = async (awaitCleanup = true) => {
        const cleanupPromise = clearTableLockAndTimeOnServer(tab);
        if (awaitCleanup) await cleanupPromise;
        localPaymentEchoTables.delete(tab);
        if (hasItems) {
            showToast(`Đã thanh toán ${getTableDisplayName(tab)} • ${totalAmount.toLocaleString()}đ`, 'info', 2800);
        }
    };

    try {
        const txResult = await transaction(tableOrderRef, (serverOrder) => {
            if (!areOrdersEqual(serverOrder, expectedOrder)) {
                return undefined;
            }
            return null;
        });

        if (!txResult.committed) {
            recordFbError('PAY_CONFLICT', 'Đơn bàn thay đổi hoặc đã thanh toán ở máy khác', tab);
            localPaymentEchoTables.delete(tab);
            const serverOrderVal = normalizeOrderMap(txResult.snapshot?.val());
            if (Object.keys(serverOrderVal).length > 0) {
                data.orders[tab] = serverOrderVal;
                if (backupLocked !== null) {
                    data.locked[tab] = backupLocked;
                }
                if (backupTime !== null) {
                    data.times[tab] = backupTime;
                }
                flashTableError(tab);
            } else {
                delete data.orders[tab];
                delete data.locked[tab];
                delete data.times[tab];
            }
            scheduleRefresh(new Set([tab]), true);
            showToast('Đơn bàn này vừa có thay đổi hoặc đã được thanh toán ở máy khác!', 'warning', 4500);
            return;
        }

        orderDeletedOnServer = true;
        await finalizeSuccessfulPayment(true);
    } catch (err) {
        localPaymentEchoTables.delete(tab);
        console.error('[payment] Lỗi thanh toán Firebase:', err);
        if (orderDeletedOnServer) {
            finalizeSuccessfulPayment(false);
        } else {
            restoreTableState();
            flashTableError(tab);
            showToast('Mất kết nối! Thanh toán chưa lưu được, dữ liệu bàn đã được khôi phục.', 'error', 4500);
        }
    } finally {
        payingTables.delete(tab);
        setPayButtonBusy(false);
        stopLocalPayingBroadcast(null, currentTab || 0);
    }
}

// RIPPLE (tái sử dụng 1 node/nút + Web Animations API, không tạo/xóa DOM hay setTimeout)
const buttonRipples = new WeakMap();
function triggerButtonRipple(e) {
    const btn = e.target.closest('.btn-action');
    if (!btn || btn.disabled) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

    let state = buttonRipples.get(btn);
    if (!state) {
        const el = document.createElement('span');
        el.className = 'ripple';
        btn.appendChild(el);
        state = { el, anim: null };
        buttonRipples.set(btn, state);
    }
    if (state.anim) state.anim.cancel();

    const rect = btn.getBoundingClientRect();
    const size = Math.max(rect.width, rect.height) * 1.2;
    const { el } = state;
    el.style.width = el.style.height = size + 'px';
    el.style.left = (e.clientX - rect.left - size / 2) + 'px';
    el.style.top = (e.clientY - rect.top - size / 2) + 'px';

    if (el.animate) {
        const anim = el.animate([
            { transform: 'scale(0)', opacity: 1 },
            { transform: 'scale(2.8)', opacity: 0 }
        ], { duration: 550, easing: 'ease-out', fill: 'forwards' });
        state.anim = anim;
        anim.onfinish = () => {
            if (state.anim === anim) {
                state.anim = null;
                try { anim.cancel(); } catch (err) {}
            }
        };
    }
}

// ─── SINGLE-SHEET ORIGAMI INTRO V7 ────────────────────────────────────
const SINGLE_FOLD_DURATION = 420;
const singleFoldAnimations = [];
const singleFoldTimers = [];
const singleFoldTargets = new Set();

function paperFlipLater(fn, delay) {
    const id = setTimeout(fn, delay);
    singleFoldTimers.push(id);
}

function getSingleFoldSpec(variant = 0) {
    switch (variant % 4) {
        case 0:
            return {
                origin: 'left center',
                start: 'perspective(850px) translate3d(-16px,0,0) rotateY(84deg) scale(.96)',
                mid:   'perspective(850px) translate3d(0,0,0) rotateY(-5deg) scale(1.01)'
            };
        case 1:
            return {
                origin: 'right center',
                start: 'perspective(850px) translate3d(16px,0,0) rotateY(-84deg) scale(.96)',
                mid:   'perspective(850px) translate3d(0,0,0) rotateY(5deg) scale(1.01)'
            };
        case 2:
            return {
                origin: 'center top',
                start: 'perspective(850px) translate3d(0,-13px,0) rotateX(-80deg) scale(.97)',
                mid:   'perspective(850px) translate3d(0,0,0) rotateX(4deg) scale(1.01)'
            };
        default:
            return {
                origin: 'center bottom',
                start: 'perspective(850px) translate3d(0,13px,0) rotateX(80deg) scale(.97)',
                mid:   'perspective(850px) translate3d(0,0,0) rotateX(-4deg) scale(1.01)'
            };
    }
}

function spawnPaperWisp(target, variant = 0) {
    const overlay = document.getElementById('paper-flip-overlay');
    if (!overlay || !target?.isConnected) return;

    const rect = target.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const wisp = document.createElement('span');
    wisp.className = 'single-paper-wisp';
    const side = variant % 4;
    const x = side === 0 ? rect.left - 7 : side === 1 ? rect.right - 5 : rect.left + rect.width * .72;
    const y = side === 2 ? rect.top - 7 : side === 3 ? rect.bottom - 6 : rect.top + rect.height * .22;
    wisp.style.left = `${x}px`;
    wisp.style.top = `${y}px`;
    overlay.appendChild(wisp);

    const dx = side === 0 ? -22 : side === 1 ? 22 : (variant % 2 ? 14 : -14);
    const dy = side === 2 ? -18 : side === 3 ? 18 : -10;
    const rz = side % 2 ? 38 : -42;

    const anim = wisp.animate([
        { opacity: 0, transform: `translate3d(${-dx * .6}px,${-dy * .6}px,0) rotate(${rz * -.5}deg) scale(.65)` },
        { opacity: .9, transform: 'translate3d(0,0,0) rotate(0deg) scale(1)', offset: .45 },
        { opacity: 0, transform: `translate3d(${dx}px,${dy}px,0) rotate(${rz}deg) scale(.82)` }
    ], {
        duration: 390,
        easing: 'cubic-bezier(.2,.72,.22,1)',
        fill: 'forwards'
    });
    singleFoldAnimations.push(anim);
    anim.onfinish = () => wisp.remove();
}

function animateSingleSheet(target, delay = 0, variant = 0, withWisp = false) {
    if (!target) return;
    singleFoldTargets.add(target);

    paperFlipLater(() => {
        if (!target.isConnected) return;
        const spec = getSingleFoldSpec(variant);

        target.style.setProperty('visibility', 'visible', 'important');
        target.style.transformOrigin = spec.origin;
        target.classList.add('single-fold-active');

        if (withWisp) spawnPaperWisp(target, variant);

        const anim = target.animate([
            { opacity: 0, transform: spec.start },
            { opacity: .42, transform: spec.start, offset: .10 },
            { opacity: 1, transform: spec.mid, offset: .78 },
            { opacity: 1, transform: 'perspective(850px) translate3d(0,0,0) rotateX(0deg) rotateY(0deg) scale(1)' }
        ], {
            duration: SINGLE_FOLD_DURATION,
            easing: 'cubic-bezier(.18,.78,.18,1)',
            fill: 'forwards'
        });
        singleFoldAnimations.push(anim);

        anim.onfinish = () => {
            if (!target.isConnected) return;
            target.style.setProperty('opacity', '1', 'important');
            target.style.setProperty('visibility', 'visible', 'important');
            target.classList.remove('single-fold-active');
            target.style.removeProperty('transform-origin');
            try { anim.cancel(); } catch (e) {}
        };
    }, delay);
}

function finishPaperFlipIntro() {
    document.documentElement.classList.remove('paper-flip-pending');
    clearTimeout(window.__paperFlipFailsafe);

    for (const timer of singleFoldTimers) clearTimeout(timer);
    singleFoldTimers.length = 0;

    for (const anim of singleFoldAnimations) {
        try { anim.cancel(); } catch (e) {}
    }
    singleFoldAnimations.length = 0;

    for (const target of singleFoldTargets) {
        target.classList.remove('single-fold-active');
        target.style.removeProperty('visibility');
        target.style.removeProperty('opacity');
        target.style.removeProperty('transform-origin');
    }
    singleFoldTargets.clear();
    document.getElementById('paper-flip-overlay')?.replaceChildren();
    tableDocPosDirty = true;
}

function runPaperFlipIntro() {
    if (!document.documentElement.classList.contains('paper-flip-pending')) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        finishPaperFlipIntro();
        return;
    }

    clearTimeout(window.__paperFlipFailsafe);
    window.__paperFlipFailsafe = setTimeout(finishPaperFlipIntro, 2600);

    const $ = sel => document.querySelector(sel);

    animateSingleSheet($('.header-title'),       0,    2, true);
    animateSingleSheet($('#weather-hub'),        110,  0, true);
    animateSingleSheet($('#presence-count'),     215,  1, false);
    animateSingleSheet($('#sound-toggle'),       260,  0, false);
    animateSingleSheet($('#dark-toggle'),        310,  2, false);
    animateSingleSheet($('#crowd-status'),       400,  1, true);
    animateSingleSheet($('#load-speed-widget'),  505,  3, false);
    animateSingleSheet($('#net-speed-widget'),   605,  0, false);
    animateSingleSheet($('#btc-ticker'),         710,  1, true);

    document.querySelectorAll('.flip-clock-container > .flip-unit, .flip-clock-container > .flip-colon')
        .forEach((el, i) => animateSingleSheet(el, 820 + i * 58, 2 + i, false));

    animateSingleSheet($('#oil-ticker'),         1180, 3, true);

    paperFlipLater(finishPaperFlipIntro, 1720);
}

requestAnimationFrame(runPaperFlipIntro);

// DARK MODE
function applyDarkMode(isDark) {
    document.body.classList.toggle('dark-mode', isDark);
    const btn = document.getElementById('dark-toggle');
    if (btn) btn.textContent = isDark ? '☀️' : '🌙';
}
function toggleDarkMode() {
    triggerHaptic('nav');
    const isDark = !document.body.classList.contains('dark-mode');
    applyDarkMode(isDark);
    try { localStorage.setItem('combetram_dark_mode', isDark ? 'on' : 'off'); } catch (e) {}
}
function initDarkMode() {
    let saved = null;
    try { saved = localStorage.getItem('combetram_dark_mode'); } catch (e) {}
    applyDarkMode(saved === 'on');
}
initDarkMode();

function scrollToCheckout() {
    triggerHaptic('nav');
    document.getElementById('btn-checkout')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// THỜI GIAN MỞ TRANG
function reportLoadSpeed() {
    const el = document.getElementById('load-speed-val');
    if (!el) return;
    try {
        const nav = performance.getEntriesByType('navigation')[0];
        const ms = nav ? Math.round(nav.duration) : Math.round(performance.now());
        el.textContent = `${ms} ms`;
    } catch (e) {
        el.textContent = `${Math.round(performance.now())} ms`;
    }
}
if (document.readyState === 'complete') {
    reportLoadSpeed();
} else {
    window.addEventListener('load', () => setTimeout(reportLoadSpeed, 0));
}

updateNetWidget();



// ─── FIREBASE INSPECTOR MODAL (1-BUTTON DIAGNOSTICS) ────────────────────
let cachedNavTimingMetrics = null;
function getNavTimingMetrics() {
    if (cachedNavTimingMetrics) return cachedNavTimingMetrics;
    if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
        return { supported: false };
    }
    const nav = performance.getEntriesByType('navigation')[0];
    if (!nav) return { supported: false };

    const reqStart = Number(nav.requestStart);
    const resStart = Number(nav.responseStart);
    const fetchStart = Number(nav.fetchStart);
    const domEnd = Number(nav.domContentLoadedEventEnd);

    const hasTtfb = Number.isFinite(reqStart) && Number.isFinite(resStart) && resStart >= reqStart && resStart > 0;
    const ttfbMs = hasTtfb ? Math.max(0, Math.round(resStart - reqStart)) : null;

    const hasDomReady = Number.isFinite(fetchStart) && Number.isFinite(domEnd) && domEnd >= fetchStart && domEnd > 0;
    const domReadyMs = hasDomReady ? Math.max(0, Math.round(domEnd - fetchStart)) : null;

    const result = {
        supported: true,
        ttfbMs,
        domReadyMs
    };
    if (hasTtfb && hasDomReady) {
        cachedNavTimingMetrics = result;
    }
    return result;
}

function calcAvgRtt(samples) {
    if (!samples || samples.length === 0) return null;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i];
    return Math.round(sum / samples.length);
}

function formatTableCountMap(countMap) {
    if (!countMap || countMap.size === 0) return '';
    return Array.from(countMap.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([tab, cnt]) => `B${tab}(${cnt})`)
        .join(', ');
}

function renderFirebaseInspector() {
    if (!fbInspectorOpen) return;
    const nowPerf = performance.now();
    const nowServer = getServerNow();
    checkStalledInFlightOps(nowPerf);

    // Header dot
    const headerDot = document.getElementById('fbi-header-dot');
    if (headerDot) headerDot.className = `fb-health-dot is-${lastHealthDotState}`;

    // 1. Sync Queue (mở rộng đầy đủ hàng chờ, echo buffer, lock/pay guards & nạp gốc)
    const q = getSyncQueueSnapshot(nowPerf, nowServer);
    const qBadge = document.getElementById('fbi-queue-badge');
    const qTotal = document.getElementById('fbi-queue-total');
    const qDetail = document.getElementById('fbi-queue-detail');
    const qEcho = document.getElementById('fbi-echo-buffer');
    const qLocks = document.getElementById('fbi-lock-guards');
    const qInitOldest = document.getElementById('fbi-queue-init-oldest');

    if (qBadge) {
        if (q.oldestSec >= 3 || (!isFirebaseConnected && q.totalUnsynced > 0) || q.missingBranches.length > 0) {
            qBadge.className = 'fbi-pill is-error';
            qBadge.textContent = q.missingBranches.length > 0 ? 'Chưa nạp xong' : 'Đang nghẽn';
        } else if (q.totalUnsynced > 0 || q.echoItems > 0 || q.localLocks.length > 0 || q.remotePaying.length > 0) {
            qBadge.className = 'fbi-pill is-warn';
            qBadge.textContent = 'Đang đồng bộ';
        } else {
            qBadge.className = 'fbi-pill is-ok';
            qBadge.textContent = 'An toàn';
        }
    }
    if (qTotal) {
        qTotal.textContent = q.totalUnsynced > 0
            ? `${q.totalUnsynced} tác vụ (${q.pendingQty} phần món)`
            : '0 tác vụ';
        qTotal.className = `fbi-val${q.totalUnsynced > 0 ? ' is-warn' : ''}`;
    }
    if (qDetail) {
        const pendingStr = formatTableCountMap(q.pendingByTable);
        const sendingStr = formatTableCountMap(q.inFlightByTable);
        const parts = [`${q.pendingItems} chờ${pendingStr ? ` [${pendingStr}]` : ''}`, `${q.inFlightSales} gửi${sendingStr ? ` [${sendingStr}]` : ''}`];
        qDetail.textContent = parts.join(' · ');
    }
    if (qEcho) {
        if (q.echoItems > 0) {
            const echoStr = formatTableCountMap(q.echoByTable);
            qEcho.textContent = `${q.echoItems} món (${q.echoQty} phần)${echoStr ? ` · ${echoStr}` : ''}`;
            qEcho.className = 'fbi-val is-warn';
        } else {
            qEcho.textContent = '0 chờ xác nhận';
            qEcho.className = 'fbi-val';
        }
    }
    if (qLocks) {
        const allGuards = [...q.localLocks, ...q.remotePaying];
        if (allGuards.length > 0) {
            qLocks.textContent = allGuards.join(' · ');
            qLocks.className = 'fbi-val is-warn';
        } else {
            qLocks.textContent = 'Không có khóa';
            qLocks.className = 'fbi-val';
        }
    }
    if (qInitOldest) {
        const rootStatus = q.missingBranches.length === 0
            ? `Gốc: ${q.loadedBranchCount}/3 nhánh`
            : `Thiếu: ${q.missingBranches.join(', ')}`;
        qInitOldest.textContent = `${rootStatus} · Treo: ${q.oldestSec.toFixed(1)}s`;
        qInitOldest.className = `fbi-val${(q.oldestSec >= 3 || q.missingBranches.length > 0) ? ' is-error' : (q.oldestSec >= 1 ? ' is-warn' : '')}`;
    }

    // 2. Write RTT & Link
    const connPill = document.getElementById('fbi-conn-pill');
    const directEl = document.getElementById('fbi-direct-rtt');
    const txEl = document.getElementById('fbi-tx-rtt');
    const linkMetaEl = document.getElementById('fbi-link-meta');

    if (connPill) {
        const deviceOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        connPill.className = `fbi-pill ${isFirebaseConnected ? 'is-ok' : 'is-error'}`;
        connPill.textContent = isFirebaseConnected ? 'Online' : (deviceOffline ? 'Mất mạng' : 'Mất Firebase');
    }
    if (directEl) {
        if (fbMetrics.lastDirectRtt !== null) {
            const avgDirect = calcAvgRtt(fbMetrics.directRttSamples);
            directEl.textContent = `${fbMetrics.lastDirectRtt} ms (TB: ${avgDirect} ms)`;
            directEl.className = `fbi-val${fbMetrics.lastDirectRtt > 800 ? ' is-warn' : ''}`;
        } else {
            directEl.textContent = '--';
            directEl.className = 'fbi-val';
        }
    }
    if (txEl) {
        if (fbMetrics.lastTxRtt !== null) {
            const avgTx = calcAvgRtt(fbMetrics.txRttSamples);
            txEl.textContent = `${fbMetrics.lastTxRtt} ms · ${fbMetrics.lastTxPasses} vòng (TB: ${avgTx} ms · retry: ${fbMetrics.txRetryCount})`;
            txEl.className = `fbi-val${fbMetrics.lastTxRtt > 1000 ? ' is-warn' : ''}`;
        } else {
            txEl.textContent = '--';
            txEl.className = 'fbi-val';
        }
    }
    if (linkMetaEl) {
        const offsetTxt = hasServerTimeOffset
            ? `${serverTimeOffset >= 0 ? '+' : ''}${Math.round(serverTimeOffset)} ms`
            : 'Chưa đồng bộ';
        linkMetaEl.textContent = `${fbMetrics.disconnectCount} lần rớt · Lệch: ${offsetTxt}`;
        linkMetaEl.className = `fbi-val${fbMetrics.disconnectCount > 0 ? ' is-warn' : ''}`;
    }

    const navTimingEl = document.getElementById('fbi-nav-timing');
    if (navTimingEl) {
        const navTiming = getNavTimingMetrics();
        if (!navTiming.supported) {
            navTimingEl.textContent = 'Không hỗ trợ';
            navTimingEl.className = 'fbi-val is-muted';
        } else {
            const ttfbTxt = navTiming.ttfbMs !== null ? `${navTiming.ttfbMs} ms` : '--';
            const domTxt = navTiming.domReadyMs !== null ? `${navTiming.domReadyMs} ms` : 'đang tải...';
            navTimingEl.textContent = `${ttfbTxt} / ${domTxt}`;
            const isNavError = (navTiming.ttfbMs !== null && navTiming.ttfbMs >= 800)
                || (navTiming.domReadyMs !== null && navTiming.domReadyMs >= 2500);
            const isNavWarn = (navTiming.ttfbMs !== null && navTiming.ttfbMs >= 300)
                || (navTiming.domReadyMs !== null && navTiming.domReadyMs >= 1200);
            navTimingEl.className = `fbi-val${isNavError ? ' is-error' : (isNavWarn ? ' is-warn' : '')}`;
        }
    }

    const netInfoEl = document.getElementById('fbi-net-info');
    if (netInfoEl) {
        const navConn = typeof navigator !== 'undefined'
            ? (navigator.connection || navigator.mozConnection || navigator.webkitConnection || null)
            : null;
        if (!navConn) {
            netInfoEl.textContent = 'Không hỗ trợ (Safari/iOS)';
            netInfoEl.className = 'fbi-val is-muted';
        } else if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            netInfoEl.textContent = 'Offline · 0 ms · 0 Mbps';
            netInfoEl.className = 'fbi-val is-error';
        } else {
            const eff = typeof navConn.effectiveType === 'string' && navConn.effectiveType
                ? navConn.effectiveType.toUpperCase()
                : '?';
            const rttVal = Number(navConn.rtt);
            const dlVal = Number(navConn.downlink);
            const rttTxt = Number.isFinite(rttVal) ? `${Math.round(rttVal)} ms` : '--';
            const dlTxt = Number.isFinite(dlVal) ? `${Number(dlVal.toFixed(1))} Mbps` : '--';
            netInfoEl.textContent = `${eff} · ${rttTxt} · ${dlTxt}`;
            const isConnError = navConn.effectiveType === 'slow-2g'
                || navConn.effectiveType === '2g'
                || (Number.isFinite(rttVal) && rttVal >= 500)
                || (Number.isFinite(dlVal) && dlVal > 0 && dlVal < 1);
            const isConnWarn = navConn.effectiveType === '3g'
                || (Number.isFinite(rttVal) && rttVal >= 200)
                || (Number.isFinite(dlVal) && dlVal > 0 && dlVal < 3);
            netInfoEl.className = `fbi-val${isConnError ? ' is-error' : (isConnWarn ? ' is-warn' : '')}`;
        }
    }

    // 3. Traffic & Sessions
    const salesEl = document.getElementById('fbi-sales-traffic');
    const rtEl = document.getElementById('fbi-rt-traffic');
    const sessEl = document.getElementById('fbi-session-health');

    if (salesEl) {
        salesEl.textContent = `↓${formatBytes(fbMetrics.salesDownBytes)} / ↑${formatBytes(fbMetrics.salesUpBytes)} · ${fbMetrics.salesOps} lượt`;
    }
    if (rtEl) {
        rtEl.textContent = `↓${formatBytes(fbMetrics.rtDownBytes)} / ↑${formatBytes(fbMetrics.rtUpBytes)} · ${fbMetrics.rtOps} lượt`;
    }
    if (sessEl) {
        const activeCount = getActiveSessionEntries(nowServer).length;
        const totalNodes = Object.keys(sessionsMap).length;
        const leaderTag = isSessionGarbageLeader(nowServer) ? ' · Leader' : '';
        sessEl.textContent = `${activeCount} hoạt động / ${totalNodes} node${leaderTag}`;
    }

    // 4. Browser RAM & CPU (Main-thread load)
    const perfBadge = document.getElementById('fbi-perf-badge');
    const ramEl = document.getElementById('fbi-ram-usage');
    const cpuEl = document.getElementById('fbi-cpu-load');
    const longTaskEl = document.getElementById('fbi-long-tasks');

    const mem = typeof performance !== 'undefined' ? performance.memory : null;
    let ramPct = null;
    if (ramEl) {
        if (mem && Number.isFinite(mem.usedJSHeapSize) && Number.isFinite(mem.jsHeapSizeLimit) && mem.jsHeapSizeLimit > 0) {
            const usedMB = (mem.usedJSHeapSize / 1048576).toFixed(1);
            const totalMB = (mem.totalJSHeapSize / 1048576).toFixed(1);
            const limitMB = Math.round(mem.jsHeapSizeLimit / 1048576);
            ramPct = Math.round((mem.usedJSHeapSize / mem.jsHeapSizeLimit) * 100);
            ramEl.textContent = `${usedMB} / ${totalMB} MB (${ramPct}% của ${limitMB} MB)`;
            ramEl.className = `fbi-val${ramPct >= 90 ? ' is-error' : (ramPct >= 75 ? ' is-warn' : '')}`;
        } else {
            ramEl.textContent = 'Không hỗ trợ (Safari/iOS)';
            ramEl.className = 'fbi-val is-muted';
        }
    }

    const cores = typeof navigator !== 'undefined' && Number.isFinite(navigator.hardwareConcurrency)
        ? `${navigator.hardwareConcurrency} nhân`
        : '? nhân';
    const fpsTxt = perfMetrics.fps !== null ? `${perfMetrics.fps} fps` : 'đang đo...';
    const lagMs = perfMetrics.eventLoopLagMs;
    if (cpuEl) {
        cpuEl.textContent = `${cores} · ${fpsTxt} · trễ ${lagMs} ms`;
        const isCpuError = (perfMetrics.fps !== null && perfMetrics.fps < 25) || lagMs > 120;
        const isCpuWarn = (perfMetrics.fps !== null && perfMetrics.fps < 45) || lagMs > 40;
        cpuEl.className = `fbi-val${isCpuError ? ' is-error' : (isCpuWarn ? ' is-warn' : '')}`;
    }

    if (longTaskEl) {
        if (perfMetrics.longTaskSupported) {
            longTaskEl.textContent = perfMetrics.longTaskCount > 0
                ? `${perfMetrics.longTaskCount} lần (tối đa ${Math.round(perfMetrics.maxLongTaskMs)} ms)`
                : '0 lần (mượt)';
            longTaskEl.className = `fbi-val${perfMetrics.maxLongTaskMs >= 200 ? ' is-error' : (perfMetrics.longTaskCount > 0 ? ' is-warn' : '')}`;
        } else {
            longTaskEl.textContent = 'Không hỗ trợ trên trình duyệt này';
            longTaskEl.className = 'fbi-val is-muted';
        }
    }

    if (perfBadge) {
        const isPerfError = (ramPct !== null && ramPct >= 90)
            || (perfMetrics.fps !== null && perfMetrics.fps < 25)
            || lagMs > 120;
        const isPerfWarn = (ramPct !== null && ramPct >= 75)
            || (perfMetrics.fps !== null && perfMetrics.fps < 45)
            || lagMs > 40;
        if (isPerfError) {
            perfBadge.className = 'fbi-pill is-error';
            perfBadge.textContent = 'Quá tải';
        } else if (isPerfWarn) {
            perfBadge.className = 'fbi-pill is-warn';
            perfBadge.textContent = 'Hơi tải';
        } else {
            perfBadge.className = 'fbi-pill is-ok';
            perfBadge.textContent = 'Mượt';
        }
    }

    // 5. Error Buffer (luôn nằm ở dưới cùng)
    const errCountEl = document.getElementById('fbi-error-count');
    const errListEl = document.getElementById('fbi-error-list');
    if (errCountEl) {
        const totalRepeats = fbMetrics.errors.reduce((acc, item) => acc + (item.count || 1), 0);
        errCountEl.textContent = totalRepeats > fbMetrics.errors.length
            ? `${fbMetrics.errors.length} loại (${totalRepeats} lần)`
            : `${fbMetrics.errors.length} lỗi`;
    }
    if (errListEl) {
        if (fbMetrics.errors.length === 0) {
            errListEl.innerHTML = '<div class="fbi-error-empty">Chưa ghi nhận lỗi trong phiên này</div>';
        } else {
            const frag = document.createDocumentFragment();
            for (const item of fbMetrics.errors) {
                const row = document.createElement('div');
                row.className = 'fbi-error-item';
                const repeatSuffix = (item.count || 1) > 1 ? ` (x${item.count})` : '';
                row.textContent = `[${item.time}] ${item.code}: ${item.msg}${repeatSuffix}`;
                frag.appendChild(row);
            }
            errListEl.replaceChildren(frag);
        }
    }
}

function openFirebaseInspector() {
    const backdrop = document.getElementById('fb-inspector-backdrop');
    if (!backdrop) return;
    triggerHaptic('nav');
    fbInspectorOpen = true;
    fbMetrics.hasUnreadError = false;
    updateHealthDot();
    backdrop.classList.remove('hidden');
    startInspectorPerfSampler();
    renderFirebaseInspector();
    clearInterval(fbInspectorTimer);
    fbInspectorTimer = setInterval(renderFirebaseInspector, 500);
    requestAnimationFrame(() => document.getElementById('fb-inspector-close')?.focus());
}

function closeFirebaseInspector() {
    const backdrop = document.getElementById('fb-inspector-backdrop');
    if (backdrop) backdrop.classList.add('hidden');
    fbInspectorOpen = false;
    clearInterval(fbInspectorTimer);
    fbInspectorTimer = null;
    stopInspectorPerfSampler();
    updateHealthDot();
}

(function bindFirebaseInspectorEvents() {
    const backdrop = document.getElementById('fb-inspector-backdrop');
    const closeBtn = document.getElementById('fb-inspector-close');
    if (closeBtn) closeBtn.addEventListener('click', closeFirebaseInspector);
    if (backdrop) {
        backdrop.addEventListener('click', (e) => {
            if (e.target === backdrop) closeFirebaseInspector();
        });
    }
})();


// ─── IN BILL NHIỆT 58MM / 80MM (XEM TRƯỚC + VIETQR qr_only) ──────────────
const POS_RECEIPT_CONFIG = {
    brand: 'CƠM BÉ TRÂM',
    address: '',     // Điền địa chỉ quán nếu muốn hiển thị trên bill nhiệt
    phone: '',       // Điền số điện thoại quán nếu muốn hiển thị trên bill nhiệt
    bankLabel: 'VietQR • Techcombank (TCB)'
};

// Đồng bộ sát với ngôn ngữ thực tế của tên món trong dict.js
// (be kế thừa nlItems -> tiếng Hà Lan; at kế thừa deItems -> tiếng Đức; sg/in/ph kế thừa enItems -> tiếng Anh)
const POS_RECEIPT_I18N_BASE = {
    vi: { title: 'HÓA ĐƠN THANH TOÁN', table: 'Bàn', timeIn: 'Giờ vào', timePrint: 'Giờ in', item: 'Món', qty: 'SL', amount: 'T.tiền', total: 'TỔNG CỘNG', scanQr: 'Quét mã để chuyển khoản', loadingQr: 'Đang tải VietQR...', ref: 'Nội dung', staticNote: 'QR tĩnh - khách tự nhập số tiền', thankYou: 'Cảm ơn quý khách! Hẹn gặp lại.' },
    en: { title: 'PAYMENT RECEIPT', table: 'Table', timeIn: 'Check-in', timePrint: 'Printed', item: 'Item', qty: 'Qty', amount: 'Amount', total: 'TOTAL', scanQr: 'Scan to pay via VietQR', loadingQr: 'Loading VietQR...', ref: 'Ref', staticNote: 'Static QR - enter amount manually', thankYou: 'Thank you! See you again.' },
    fr: { title: 'TICKET DE PAIEMENT', table: 'Table', timeIn: 'Arrivée', timePrint: 'Imprimé', item: 'Article', qty: 'Qté', amount: 'Montant', total: 'TOTAL', scanQr: 'Scannez pour payer (VietQR)', loadingQr: 'Chargement VietQR...', ref: 'Réf', staticNote: 'QR statique - saisir le montant', thankYou: 'Merci ! À bientôt.' },
    kr: { title: '결제 영수증', table: '테이블', timeIn: '입장', timePrint: '출력', item: '메뉴', qty: '수량', amount: '금액', total: '합계', scanQr: 'VietQR 스캔 결제', loadingQr: 'VietQR 불러오는 중...', ref: '입금내용', staticNote: '고정 QR - 금액 직접 입력', thankYou: '감사합니다! 또 오세요.' },
    jp: { title: 'お会計伝票', table: 'テーブル', timeIn: '入店', timePrint: '印刷', item: '品名', qty: '数', amount: '金額', total: '合計', scanQr: 'VietQRをスキャンして支払う', loadingQr: 'VietQR読込中...', ref: '備考', staticNote: '静的QR・金額を手入力', thankYou: 'ありがとうございます！またお越しください。' },
    th: { title: 'ใบเสร็จรับเงิน', table: 'โต๊ะ', timeIn: 'เข้า', timePrint: 'พิมพ์', item: 'รายการ', qty: 'จำนวน', amount: 'รวมเงิน', total: 'รวมทั้งสิ้น', scanQr: 'สแกนจ่ายผ่าน VietQR', loadingQr: 'กำลังโหลด VietQR...', ref: 'บันทึก', staticNote: 'QR คงที่ - กรอกยอดเงินเอง', thankYou: 'ขอบคุณครับ/ค่ะ แล้วพบกันใหม่' },
    it: { title: 'RICEVUTA DI PAGAMENTO', table: 'Tavolo', timeIn: 'Ingresso', timePrint: 'Stampato', item: 'Piatto', qty: 'Q.tà', amount: 'Importo', total: 'TOTALE', scanQr: 'Scansiona per pagare (VietQR)', loadingQr: 'Caricamento VietQR...', ref: 'Causale', staticNote: 'QR statico - inserisci importo', thankYou: 'Grazie! A presto.' },
    pt: { title: 'RECIBO DE PAGAMENTO', table: 'Mesa', timeIn: 'Entrada', timePrint: 'Impresso', item: 'Item', qty: 'Qtd', amount: 'Valor', total: 'TOTAL', scanQr: 'Escaneie para pagar (VietQR)', loadingQr: 'Carregando VietQR...', ref: 'Ref', staticNote: 'QR estático - digite o valor', thankYou: 'Obrigado! Volte sempre.' },
    es: { title: 'RECIBO DE PAGO', table: 'Mesa', timeIn: 'Entrada', timePrint: 'Impreso', item: 'Plato', qty: 'Cant', amount: 'Importe', total: 'TOTAL', scanQr: 'Escanear para pagar (VietQR)', loadingQr: 'Cargando VietQR...', ref: 'Ref', staticNote: 'QR estático - ingrese el monto', thankYou: '¡Gracias! Vuelva pronto.' },
    cn: { title: '结账单', table: '桌号', timeIn: '开台', timePrint: '打印', item: '菜品', qty: '数量', amount: '金额', total: '总计', scanQr: '扫码支付 (VietQR)', loadingQr: '正在加载 VietQR...', ref: '附言', staticNote: '静态二维码・请手动输入金额', thankYou: '谢谢惠顾，欢迎再来！' },
    tw: { title: '結帳單', table: '桌號', timeIn: '開桌', timePrint: '列印', item: '品項', qty: '數量', amount: '金額', total: '總計', scanQr: '掃碼付款 (VietQR)', loadingQr: '正在載入 VietQR...', ref: '備註', staticNote: '靜態QR・請手動輸入金額', thankYou: '謝謝光臨，歡迎再來！' },
    de: { title: 'ZAHLUNGSBELEG', table: 'Tisch', timeIn: 'Beginn', timePrint: 'Gedruckt', item: 'Artikel', qty: 'Anz', amount: 'Betrag', total: 'GESAMT', scanQr: 'Scannen & per VietQR zahlen', loadingQr: 'VietQR wird geladen...', ref: 'Ref', staticNote: 'Statischer QR - Betrag eingeben', thankYou: 'Vielen Dank! Bis bald.' },
    ru: { title: 'СЧЁТ К ОПЛАТЕ', table: 'Стол', timeIn: 'Начало', timePrint: 'Печать', item: 'Блюдо', qty: 'Кол', amount: 'Сумма', total: 'ИТОГО', scanQr: 'Сканируйте для оплаты (VietQR)', loadingQr: 'Загрузка VietQR...', ref: 'Назн.', staticNote: 'Статический QR - введите сумму', thankYou: 'Спасибо! Ждём вас снова.' },
    hu: { title: 'FIZETÉSI BIZONYLAT', table: 'Asztal', timeIn: 'Érkezés', timePrint: 'Nyomtatva', item: 'Tétel', qty: 'Db', amount: 'Összeg', total: 'ÖSSZESEN', scanQr: 'Beolvasás fizetéshez (VietQR)', loadingQr: 'VietQR betöltése...', ref: 'Közl.', staticNote: 'Statikus QR - adja meg az összeget', thankYou: 'Köszönjük! Várjuk vissza.' },
    id: { title: 'STRUK PEMBAYARAN', table: 'Meja', timeIn: 'Masuk', timePrint: 'Cetak', item: 'Menu', qty: 'Jml', amount: 'Total', total: 'TOTAL', scanQr: 'Pindai untuk bayar (VietQR)', loadingQr: 'Memuat VietQR...', ref: 'Ket.', staticNote: 'QR statis - masukkan nominal', thankYou: 'Terima kasih! Sampai jumpa.' },
    my: { title: 'RESIT PEMBAYARAN', table: 'Meja', timeIn: 'Masuk', timePrint: 'Cetak', item: 'Menu', qty: 'Kuant.', amount: 'Amaun', total: 'JUMLAH', scanQr: 'Imbas untuk bayar (VietQR)', loadingQr: 'Memuatkan VietQR...', ref: 'Ruj.', staticNote: 'QR statik - masukkan jumlah', thankYou: 'Terima kasih! Jumpa lagi.' },
    fi: { title: 'MAKSUTOSITE', table: 'Pöytä', timeIn: 'Aloitettu', timePrint: 'Tulostettu', item: 'Tuote', qty: 'Kpl', amount: 'Summa', total: 'YHTEENSÄ', scanQr: 'Skannaa ja maksa (VietQR)', loadingQr: 'Ladataan VietQR...', ref: 'Viite', staticNote: 'Staattinen QR - syötä summa', thankYou: 'Kiitos! Tervetuloa uudelleen.' },
    nl: { title: 'BETALINGSBON', table: 'Tafel', timeIn: 'Binnen', timePrint: 'Geprint', item: 'Gerecht', qty: 'Aantal', amount: 'Bedrag', total: 'TOTAAL', scanQr: 'Scan om te betalen (VietQR)', loadingQr: 'VietQR laden...', ref: 'Ref', staticNote: 'Statische QR - voer bedrag in', thankYou: 'Bedankt! Tot ziens.' },
    se: { title: 'BETALNINGSKVITTO', table: 'Bord', timeIn: 'Start', timePrint: 'Utskrivet', item: 'Rätt', qty: 'Ant', amount: 'Belopp', total: 'TOTALT', scanQr: 'Skanna för att betala (VietQR)', loadingQr: 'Laddar VietQR...', ref: 'Ref', staticNote: 'Statisk QR - ange belopp', thankYou: 'Tack! Välkommen åter.' }
};

const POS_RECEIPT_I18N = {
    ...POS_RECEIPT_I18N_BASE,
    be: POS_RECEIPT_I18N_BASE.nl,
    at: POS_RECEIPT_I18N_BASE.de,
    sg: POS_RECEIPT_I18N_BASE.en,
    in: POS_RECEIPT_I18N_BASE.en,
    ph: POS_RECEIPT_I18N_BASE.en
};

let printPreviewOpen = false;
let printPaperWidth = '58';
let printIncludeQr = true;
let printSnapshot = null;
let printQrState = { src: '', accountNo: '', isFallback: false, ready: true, loading: false, requestId: 0 };
let activePrintQrWaiter = null;
let isPrintingNow = false;
let lastPrintTriggerEl = null;

(function loadPrintPreferences() {
    try {
        const savedW = localStorage.getItem('combetram_print_width');
        if (savedW === '58' || savedW === '80') printPaperWidth = savedW;
        const savedQr = localStorage.getItem('combetram_print_qr');
        if (savedQr === '0') printIncludeQr = false;
        else if (savedQr === '1') printIncludeQr = true;
    } catch (e) {}
})();

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatReceiptDateTime(ts) {
    const num = Number(ts);
    if (!Number.isFinite(num) || num <= 0) return '';
    const d = new Date(num);
    const pad = (v) => String(v).padStart(2, '0');
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function getReceiptTableLabel(tab, lang) {
    const num = Number(tab);
    if (lang === 'vi') return getTableDisplayName(num);
    if (num === 7) return '#7 (Porch)';
    if (num === 8) return '#8 (Outdoor L)';
    if (num === 9) return '#9 (Outdoor R)';
    return `#${num}`;
}

function getReceiptI18n(lang) {
    return POS_RECEIPT_I18N[lang] || POS_RECEIPT_I18N.vi;
}

function syncPrintPageSize(width = printPaperWidth) {
    const w = width === '80' ? '80' : '58';
    printPaperWidth = w;
    const styleEl = document.getElementById('pos-print-page-style');
    if (styleEl) {
        styleEl.textContent = `@media print { @page { size: ${w}mm auto; margin: 0mm; } }`;
    }
    const previewPaper = document.getElementById('print-preview-paper');
    const hiddenReceipt = document.getElementById('print-receipt');
    if (previewPaper) previewPaper.dataset.printWidth = w;
    if (hiddenReceipt) hiddenReceipt.dataset.printWidth = w;

    document.querySelectorAll('.pp-width-btn[data-print-width]').forEach((btn) => {
        const active = btn.dataset.printWidth === w;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
    });
}

function setPrintStatusNote(text = '', isInfo = false) {
    const note = document.getElementById('print-status-note');
    if (!note) return;
    if (!text) {
        note.textContent = '';
        note.classList.add('hidden');
        note.classList.remove('is-info');
        return;
    }
    note.textContent = text;
    note.classList.toggle('is-info', Boolean(isInfo));
    note.classList.remove('hidden');
}

function buildThermalReceiptHtml(snapshot, includeQr, qrInfo) {
    const labels = getReceiptI18n(snapshot.lang);
    const contactLines = [];
    if (POS_RECEIPT_CONFIG.address) {
        contactLines.push(`<div class="pr-contact">${escapeHtml(POS_RECEIPT_CONFIG.address)}</div>`);
    }
    if (POS_RECEIPT_CONFIG.phone) {
        contactLines.push(`<div class="pr-contact">${escapeHtml(POS_RECEIPT_CONFIG.phone)}</div>`);
    }

    const metaRows = [
        `<div class="pr-meta-row"><span class="pr-meta-label">${escapeHtml(labels.table)}:</span><span class="pr-meta-val">${escapeHtml(snapshot.tableLabel)}</span></div>`
    ];
    if (snapshot.timeInStr) {
        metaRows.push(`<div class="pr-meta-row"><span class="pr-meta-label">${escapeHtml(labels.timeIn)}:</span><span class="pr-meta-val">${escapeHtml(snapshot.timeInStr)}</span></div>`);
    }
    metaRows.push(`<div class="pr-meta-row"><span class="pr-meta-label">${escapeHtml(labels.timePrint)}:</span><span class="pr-meta-val">${escapeHtml(snapshot.timePrintStr)}</span></div>`);

    const rowsHtml = snapshot.items.map((item) => {
        const unitSub = item.qty > 1
            ? `<span class="pr-item-unit">${escapeHtml(item.unitPrice.toLocaleString('vi-VN'))}đ × ${item.qty}</span>`
            : '';
        return `<tr>
            <td class="pr-col-item"><span class="pr-item-name">${escapeHtml(item.name)}</span>${unitSub}</td>
            <td class="pr-col-qty">${item.qty}</td>
            <td class="pr-col-amt">${escapeHtml(item.lineTotal.toLocaleString('vi-VN'))}đ</td>
        </tr>`;
    }).join('');

    let qrSectionHtml = '';
    if (includeQr && (qrInfo?.loading || qrInfo?.src)) {
        const qrVisualHtml = qrInfo.loading
            ? `<div class="pr-qr-placeholder">${escapeHtml(labels.loadingQr)}</div>`
            : `<img class="pr-qr-img" src="${escapeHtml(qrInfo.src)}" alt="VietQR" decoding="sync" draggable="false">`;
        const infoLines = [];
        infoLines.push(`<div><strong>${escapeHtml(POS_RECEIPT_CONFIG.bankLabel)}</strong></div>`);
        if (VIETQR_CONFIG.accountName) {
            infoLines.push(`<div>${escapeHtml(VIETQR_CONFIG.accountName)}</div>`);
        }
        if (!qrInfo.loading && qrInfo.accountNo && !qrInfo.isFallback && qrInfo.accountNo === VIETQR_CONFIG.fallbackAccountNo) {
            infoLines.push(`<div>STK: <strong>${escapeHtml(qrInfo.accountNo)}</strong></div>`);
        }
        if (!qrInfo.loading && !qrInfo.isFallback && snapshot.addInfo) {
            infoLines.push(`<div>${escapeHtml(labels.ref)}: <strong>${escapeHtml(snapshot.addInfo)}</strong></div>`);
        }
        const fallbackBadge = (!qrInfo.loading && qrInfo.isFallback)
            ? `<div class="pr-qr-fallback">${escapeHtml(labels.staticNote)}</div>`
            : '';
        qrSectionHtml = `<hr class="pr-divider">
        <div class="pr-qr-block">
            <div class="pr-qr-title">${escapeHtml(labels.scanQr)}</div>
            <div class="pr-qr-frame">${qrVisualHtml}</div>
            <div class="pr-qr-info">${infoLines.join('')}</div>
            ${fallbackBadge}
        </div>`;
    }

    return `
        <div class="pr-header">
            <div class="pr-brand">${escapeHtml(POS_RECEIPT_CONFIG.brand)}</div>
            ${contactLines.join('')}
            <div class="pr-doc-title">${escapeHtml(labels.title)}</div>
        </div>
        <hr class="pr-divider">
        <div class="pr-meta">${metaRows.join('')}</div>
        <hr class="pr-divider">
        <table class="pr-table">
            <thead>
                <tr>
                    <th class="pr-col-item">${escapeHtml(labels.item)}</th>
                    <th class="pr-col-qty">${escapeHtml(labels.qty)}</th>
                    <th class="pr-col-amt">${escapeHtml(labels.amount)}</th>
                </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
        </table>
        <hr class="pr-divider pr-divider-solid">
        <div class="pr-total-row">
            <span>${escapeHtml(labels.total)}</span>
            <span class="pr-total-amt">${escapeHtml(snapshot.total.toLocaleString('vi-VN'))}đ</span>
        </div>
        ${qrSectionHtml}
        <hr class="pr-divider">
        <div class="pr-footer">${escapeHtml(labels.thankYou)}</div>
    `;
}

function renderReceiptTargets() {
    if (!printSnapshot) return;
    const html = buildThermalReceiptHtml(printSnapshot, printIncludeQr, printQrState);
    const previewPaper = document.getElementById('print-preview-paper');
    const hiddenReceipt = document.getElementById('print-receipt');
    if (previewPaper) {
        previewPaper.dataset.printWidth = printPaperWidth;
        previewPaper.dataset.billLang = printSnapshot.lang;
        previewPaper.innerHTML = html;
    }
    if (hiddenReceipt) {
        hiddenReceipt.dataset.printWidth = printPaperWidth;
        hiddenReceipt.dataset.billLang = printSnapshot.lang;
        hiddenReceipt.innerHTML = html;
    }
    const confirmBtn = document.getElementById('print-preview-confirm');
    const confirmLabel = document.getElementById('print-preview-confirm-label');
    if (confirmBtn && confirmLabel) {
        confirmBtn.disabled = isPrintingNow;
        confirmLabel.textContent = isPrintingNow ? 'ĐANG IN...' : 'IN NGAY';
    }
}

function loadPrintQrCandidates(requestId, candidates, idx = 0) {
    if (requestId !== printQrState.requestId) return;
    if (idx >= candidates.length) {
        printQrState = {
            ...printQrState,
            src: initialStaticQrSrc || '',
            accountNo: '',
            isFallback: Boolean(initialStaticQrSrc),
            ready: true,
            loading: false
        };
        if (initialStaticQrSrc) {
            setPrintStatusNote('Không tải được VietQR động — đang dùng QR tĩnh dự phòng (khách tự nhập số tiền).', false);
        } else {
            setPrintStatusNote('Không tải được mã VietQR. Bạn vẫn có thể in bill không kèm QR.', false);
        }
        renderReceiptTargets();
        if (activePrintQrWaiter && activePrintQrWaiter.requestId === requestId) {
            const done = activePrintQrWaiter.resolve;
            activePrintQrWaiter = null;
            done();
        }
        return;
    }

    const candidate = candidates[idx];
    const img = new Image();
    img.onload = () => {
        if (requestId !== printQrState.requestId) return;
        const finish = () => {
            if (requestId !== printQrState.requestId) return;
            printQrState = {
                ...printQrState,
                src: candidate.url,
                accountNo: candidate.accountNo,
                isFallback: false,
                ready: true,
                loading: false
            };
            setPrintStatusNote('', false);
            renderReceiptTargets();
            if (activePrintQrWaiter && activePrintQrWaiter.requestId === requestId) {
                const done = activePrintQrWaiter.resolve;
                activePrintQrWaiter = null;
                done();
            }
        };
        if (typeof img.decode === 'function') {
            img.decode().then(finish).catch(finish);
        } else {
            finish();
        }
    };
    img.onerror = () => {
        if (requestId !== printQrState.requestId) return;
        loadPrintQrCandidates(requestId, candidates, idx + 1);
    };
    img.src = candidate.url;
}

function startPrintQrPreload(tab, totalAmount) {
    const requestId = printQrState.requestId + 1;
    if (!printIncludeQr || totalAmount <= 0) {
        printQrState = { src: '', accountNo: '', isFallback: false, ready: true, loading: false, requestId };
        setPrintStatusNote('', false);
        return;
    }

    const candidates = [];
    const primaryAcc = (VIETQR_CONFIG.accountNo || '').trim();
    const fallbackAcc = (VIETQR_CONFIG.fallbackAccountNo || '').trim();
    const primaryUrl = buildDynamicVietQrUrl(tab, totalAmount, primaryAcc, 'qr_only');
    if (primaryUrl) candidates.push({ url: primaryUrl, accountNo: primaryAcc });
    if (fallbackAcc && fallbackAcc !== primaryAcc) {
        const fallbackUrl = buildDynamicVietQrUrl(tab, totalAmount, fallbackAcc, 'qr_only');
        if (fallbackUrl && fallbackUrl !== primaryUrl) {
            candidates.push({ url: fallbackUrl, accountNo: fallbackAcc });
        }
    }

    printQrState = {
        src: candidates.length > 0 ? '' : (initialStaticQrSrc || ''),
        accountNo: '',
        isFallback: candidates.length === 0 && Boolean(initialStaticQrSrc),
        ready: candidates.length === 0,
        loading: candidates.length > 0,
        requestId
    };
    if (candidates.length > 0) {
        setPrintStatusNote('Đang tải VietQR nét cao (qr_only) cho máy in nhiệt...', true);
        loadPrintQrCandidates(requestId, candidates, 0);
    } else if (initialStaticQrSrc) {
        setPrintStatusNote('Dùng QR tĩnh dự phòng — khách tự nhập số tiền.', false);
    }
}

async function openPrintPreview() {
    if (!currentTab || !data.locked?.[currentTab]) return;
    const tab = Number(currentTab);
    const mergedOrder = getMergedOrder(tab);
    const rawItems = [];
    let total = 0;

    for (const id in mergedOrder) {
        const itm = ITEM_MAP.get(Number(id));
        const qty = Math.max(0, Number(mergedOrder[id]) || 0);
        if (!itm || qty <= 0) continue;
        const lineTotal = itm.price * qty;
        total += lineTotal;
        rawItems.push({ id: itm.id, viName: itm.name, unitPrice: itm.price, qty, lineTotal });
    }

    if (rawItems.length === 0 || total <= 0) {
        showToast('Bàn chưa có món nào để in bill!', 'warning', 2500);
        return;
    }

    triggerHaptic('nav');
    lastPrintTriggerEl = document.getElementById('btn-print-bill');
    const targetLang = currentBillLang || 'vi';
    const langData = await getLangData(targetLang);
    if (currentTab !== tab || !data.locked?.[tab]) return;

    const items = rawItems.map((entry) => ({
        name: (targetLang !== 'vi' && langData.items?.[entry.id]) ? langData.items[entry.id] : entry.viName,
        unitPrice: entry.unitPrice,
        qty: entry.qty,
        lineTotal: entry.lineTotal
    }));

    printSnapshot = {
        tab,
        lang: targetLang,
        tableLabel: getReceiptTableLabel(tab, targetLang),
        addInfo: formatVietQrAddInfo(tab),
        timeInStr: formatReceiptDateTime(data.times?.[tab]),
        timePrintStr: formatReceiptDateTime(getServerNow()),
        items,
        total
    };

    const backdrop = document.getElementById('print-preview-backdrop');
    const qrCheckbox = document.getElementById('print-include-qr');
    if (qrCheckbox) qrCheckbox.checked = printIncludeQr;
    syncPrintPageSize(printPaperWidth);

    printPreviewOpen = true;
    startPrintQrPreload(tab, total);
    renderReceiptTargets();
    if (backdrop) backdrop.classList.remove('hidden');
    requestAnimationFrame(() => document.getElementById('print-preview-confirm')?.focus());
}

function closePrintPreview() {
    const backdrop = document.getElementById('print-preview-backdrop');
    if (backdrop) backdrop.classList.add('hidden');
    printPreviewOpen = false;
    isPrintingNow = false;
    printQrState.requestId += 1;
    printQrState.loading = false;
    if (activePrintQrWaiter) {
        const done = activePrintQrWaiter.resolve;
        activePrintQrWaiter = null;
        done();
    }
    setPrintStatusNote('', false);
    if (lastPrintTriggerEl && document.contains(lastPrintTriggerEl) && !lastPrintTriggerEl.disabled) {
        try { lastPrintTriggerEl.focus({ preventScroll: true }); } catch (e) {}
    }
    lastPrintTriggerEl = null;
}

function invokeWindowPrint() {
    renderReceiptTargets();
    syncPrintPageSize(printPaperWidth);
    const finishPrint = () => {
        isPrintingNow = false;
        renderReceiptTargets();
    };
    const afterPrintHandler = () => {
        window.removeEventListener('afterprint', afterPrintHandler);
        finishPrint();
    };
    window.addEventListener('afterprint', afterPrintHandler);
    setTimeout(() => {
        if (isPrintingNow) {
            window.removeEventListener('afterprint', afterPrintHandler);
            finishPrint();
        }
    }, 3000);
    try {
        window.print();
    } catch (err) {
        window.removeEventListener('afterprint', afterPrintHandler);
        recordFbError('PRINT_ERR', err?.message || 'Lỗi gọi hộp thoại in', printSnapshot?.tab || null);
        showToast('Trình duyệt không hỗ trợ lệnh in tự động.', 'error', 3000);
        finishPrint();
    }
}

function executeThermalPrint() {
    if (!printSnapshot || isPrintingNow) return;
    triggerHaptic('nav');
    isPrintingNow = true;
    renderReceiptTargets();

    // Nếu QR đã sẵn sàng (hoặc tắt QR) thì gọi window.print() đồng bộ để giữ user-gesture trên iOS Safari
    if (!printIncludeQr || printQrState.ready || !printQrState.loading) {
        invokeWindowPrint();
        return;
    }

    const reqId = printQrState.requestId;
    setPrintStatusNote('Đang chờ VietQR tải xong trước khi mở hộp thoại in...', true);
    const waitPromise = new Promise((resolve) => {
        const timer = setTimeout(() => {
            if (activePrintQrWaiter?.requestId === reqId) {
                activePrintQrWaiter = null;
                resolve();
            }
        }, 3200);
        activePrintQrWaiter = {
            requestId: reqId,
            resolve: () => {
                clearTimeout(timer);
                resolve();
            }
        };
    });

    waitPromise.then(() => {
        if (!printPreviewOpen) {
            isPrintingNow = false;
            return;
        }
        invokeWindowPrint();
    });
}

(function bindPrintPreviewEvents() {
    const backdrop = document.getElementById('print-preview-backdrop');
    const closeBtn = document.getElementById('print-preview-close');
    const cancelBtn = document.getElementById('print-preview-cancel');
    const confirmBtn = document.getElementById('print-preview-confirm');
    const qrCheckbox = document.getElementById('print-include-qr');

    if (closeBtn) closeBtn.addEventListener('click', closePrintPreview);
    if (cancelBtn) cancelBtn.addEventListener('click', closePrintPreview);
    if (confirmBtn) confirmBtn.addEventListener('click', executeThermalPrint);
    if (backdrop) {
        backdrop.addEventListener('click', (e) => {
            if (e.target === backdrop) closePrintPreview();
        });
    }
    if (qrCheckbox) {
        qrCheckbox.addEventListener('change', () => {
            printIncludeQr = Boolean(qrCheckbox.checked);
            try { localStorage.setItem('combetram_print_qr', printIncludeQr ? '1' : '0'); } catch (e) {}
            if (printSnapshot) {
                startPrintQrPreload(printSnapshot.tab, printSnapshot.total);
                renderReceiptTargets();
            }
        });
    }
    document.querySelectorAll('.pp-width-btn[data-print-width]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const nextW = btn.dataset.printWidth === '80' ? '80' : '58';
            try { localStorage.setItem('combetram_print_width', nextW); } catch (e) {}
            syncPrintPageSize(nextW);
            renderReceiptTargets();
        });
    });

    syncPrintPageSize(printPaperWidth);
})();
