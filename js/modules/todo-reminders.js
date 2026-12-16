import { Store } from '../store.js';
import { escapeHtml, showToast, dayKeyStr } from '../utils.js';

const LOG_KEY = 'flowdesk_todo_reminder_log';
const PREFS_KEY = 'flowdesk_todo_reminder_prefs';
const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const THREE_DAYS_MS = 72 * HOUR_MS;

let prefs = (() => {
    const saved = Store.get(PREFS_KEY, null);
    if (saved && typeof saved === 'object') {
        return {
            enabled: saved.enabled !== false,
            sound: saved.sound !== false
        };
    }
    return { enabled: true, sound: true };
})();

let reminderLog = (() => {
    const saved = Store.get(LOG_KEY, {});
    return (saved && typeof saved === 'object' && !Array.isArray(saved)) ? saved : {};
})();

let activeAlerts = new Map(); // key -> { taskId, taskText, segment, priority, tier, diffMs, bucket, isTest }
let initialized = false;
let checkTimer = null;
let getTodosFn = () => [];
let onCompleteFn = null;
let onViewFn = null;
let audioCtx = null;

function savePrefs() {
    Store.save(PREFS_KEY, prefs);
}

function saveLog() {
    Store.save(LOG_KEY, reminderLog);
}

/** Format remaining milliseconds into a concise human string. */
export function formatRemainingTime(diffMs) {
    if (diffMs <= 0) return 'Due now';
    const totalMins = Math.floor(diffMs / 60000);
    if (totalMins < 60) return `${Math.max(1, totalMins)}m left`;
    const totalHours = Math.floor(diffMs / HOUR_MS);
    const remMins = Math.floor((diffMs % HOUR_MS) / 60000);
    if (totalHours < 24) {
        return remMins > 0 ? `${totalHours}h ${remMins}m left` : `${totalHours}h left`;
    }
    const days = Math.floor(diffMs / DAY_MS);
    const remHours = Math.floor((diffMs % DAY_MS) / HOUR_MS);
    return remHours > 0 ? `${days}d ${remHours}h left` : `${days}d left`;
}

/** Return the reminder tier metadata for a task's due date, or null if outside 3 days / completed / overdue. */
export function getTodoTierInfo(todo, now = new Date()) {
    if (!todo || todo.completed || !todo.date) return null;
    const due = new Date(todo.date);
    if (isNaN(due.getTime())) return null;
    const diffMs = due - now;
    if (diffMs <= 0 || diffMs > THREE_DAYS_MS) return null;

    if (diffMs <= DAY_MS) {
        const ceilHours = Math.max(1, Math.min(24, Math.ceil(diffMs / HOUR_MS)));
        const minsToNextHour = Math.max(1, Math.ceil((diffMs % HOUR_MS || HOUR_MS) / 60000));
        return {
            tier: '1d',
            label: 'Hourly Alert',
            shortLabel: '24h · Hourly',
            diffMs,
            ceilHours,
            minsToNextHour,
            bucket: `1d:${ceilHours}`
        };
    }

    return {
        tier: '3d',
        label: '3-Day Alert',
        shortLabel: '≤3d',
        diffMs,
        bucket: `3d:${dayKeyStr(now)}`
    };
}

function playSynthChime(tier) {
    if (!prefs.sound) return;
    try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        if (!audioCtx) audioCtx = new Ctx();
        if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});

        const notes = tier === '1d'
            ? [
                { freq: 987.77, delay: 0, dur: 0.14 },
                { freq: 1318.51, delay: 0.16, dur: 0.14 },
                { freq: 1567.98, delay: 0.32, dur: 0.28 }
            ]
            : [
                { freq: 783.99, delay: 0, dur: 0.18 },
                { freq: 1046.5, delay: 0.2, dur: 0.26 }
            ];

        const base = audioCtx.currentTime;
        notes.forEach(({ freq, delay, dur }) => {
            const osc = audioCtx.createOscillator();
            const gain = audioCtx.createGain();
            osc.type = tier === '1d' ? 'triangle' : 'sine';
            osc.frequency.setValueAtTime(freq, base + delay);
            gain.gain.setValueAtTime(0.001, base + delay);
            gain.gain.exponentialRampToValueAtTime(0.18, base + delay + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.001, base + delay + dur);
            osc.connect(gain);
            gain.connect(audioCtx.destination);
            osc.start(base + delay);
            osc.stop(base + delay + dur + 0.02);
        });
    } catch (_) {
        // Ignore audio blocks before user gesture
    }
}

function sendDesktopNotification(alertObj) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try {
        const title = alertObj.tier === '1d'
            ? `⚡ Final 24h Hourly Alert — ${alertObj.taskText}`
            : `⏳ 3-Day Deadline Alert — ${alertObj.taskText}`;
        const body = `${formatRemainingTime(alertObj.diffMs)}${alertObj.segment && alertObj.segment !== 'Other' ? ` · ${alertObj.segment}` : ''}`;
        const n = new Notification(title, {
            body,
            icon: 'favicon.svg',
            tag: `flowdesk-todo-${alertObj.taskId}-${alertObj.bucket}`,
            requireInteraction: false
        });
        n.onclick = () => {
            window.focus();
            window.switchTool?.('todo', document.getElementById('nav-todo'));
            n.close();
        };
    } catch (_) {
        // Ignore notification errors in restricted environments
    }
}

function pruneLog(todos) {
    const activeIds = new Set(todos.filter(t => !t.completed && t.id).map(t => t.id));
    let changed = false;
    Object.keys(reminderLog).forEach(id => {
        if (!activeIds.has(id)) {
            delete reminderLog[id];
            changed = true;
        }
    });
    if (changed) saveLog();
}

function updateRadarAndBadge(todos) {
    const now = new Date();
    let count1d = 0;
    let count3d = 0;

    todos.forEach(t => {
        const info = getTodoTierInfo(t, now);
        if (!info) return;
        if (info.tier === '1d') count1d++;
        else count3d++;
    });

    const totalUrgent = count1d + count3d;

    // Sidebar urgency badge
    const navTodo = document.getElementById('nav-todo');
    if (navTodo) {
        let badge = document.getElementById('navTodoUrgencyBadge');
        if (!badge) {
            badge = document.createElement('span');
            badge.id = 'navTodoUrgencyBadge';
            badge.className = 'sidebar-urgency-badge';
            navTodo.appendChild(badge);
        }
        if (totalUrgent > 0) {
            badge.textContent = String(totalUrgent);
            badge.className = 'sidebar-urgency-badge show ' + (count1d > 0 ? 'tier-1d' : 'tier-3d');
            badge.title = `${count1d} in final 24h · ${count3d} in final 3 days`;
        } else {
            badge.className = 'sidebar-urgency-badge';
            badge.textContent = '';
        }
    }

    // Radar bar counts & toggles
    const c1El = document.getElementById('radarCount1d');
    const c3El = document.getElementById('radarCount3d');
    const enabledToggle = document.getElementById('todoReminderToggle');
    const soundToggle = document.getElementById('todoReminderSoundToggle');
    const permBtn = document.getElementById('todoNotifPermBtn');
    const bar = document.getElementById('todoReminderBar');

    if (c1El) c1El.textContent = String(count1d);
    if (c3El) c3El.textContent = String(count3d);
    if (enabledToggle) enabledToggle.checked = prefs.enabled;
    if (soundToggle) soundToggle.checked = prefs.sound;
    if (bar) bar.classList.toggle('has-urgent', totalUrgent > 0);
    if (permBtn) {
        const showPerm = ('Notification' in window) && Notification.permission === 'default';
        permBtn.style.display = showPerm ? 'inline-flex' : 'none';
    }
}

function renderDock() {
    const dock = document.getElementById('todoReminderDock');
    if (!dock) return;

    const now = new Date();
    const todos = getTodosFn();
    const byId = new Map(todos.map(t => [t.id, t]));

    // Refresh live countdowns & prune completed non-test alerts
    for (const [key, alertObj] of activeAlerts.entries()) {
        if (!alertObj.isTest) {
            const task = byId.get(alertObj.taskId);
            if (!task || task.completed || !task.date) {
                activeAlerts.delete(key);
                continue;
            }
            const diffMs = new Date(task.date) - now;
            if (diffMs <= 0) {
                activeAlerts.delete(key);
                continue;
            }
            alertObj.diffMs = diffMs;
            alertObj.taskText = task.text;
            alertObj.segment = task.segment || 'Other';
        }
    }

    if (activeAlerts.size === 0) {
        dock.innerHTML = '';
        dock.classList.remove('active');
        return;
    }

    dock.classList.add('active');
    const cards = Array.from(activeAlerts.entries()).map(([key, a]) => {
        const isHourly = a.tier === '1d';
        const tierChip = isHourly ? '⚡ FINAL 24H · HOURLY' : '⏳ FINAL 3 DAYS';
        const subline = isHourly
            ? `${formatRemainingTime(a.diffMs)} · Hourly escalation active`
            : `${formatRemainingTime(a.diffMs)} · Daily 3-day reminder`;

        const actionBtns = a.isTest
            ? `<button type="button" class="tr-btn tr-btn-ghost" onclick="dismissTodoAlert('${escapeHtml(key)}')">Dismiss</button>`
            : `<button type="button" class="tr-btn tr-btn-done" onclick="completeTodoFromAlert('${escapeHtml(key)}', '${escapeHtml(a.taskId)}')">✓ Mark Done</button>
               <button type="button" class="tr-btn tr-btn-view" onclick="viewTodoFromAlert('${escapeHtml(a.taskId)}')">View Task</button>
               <button type="button" class="tr-btn tr-btn-ghost" onclick="dismissTodoAlert('${escapeHtml(key)}')" aria-label="Dismiss alert">✕</button>`;

        return `
            <div class="todo-reminder-card ${isHourly ? 'tier-1d' : 'tier-3d'}" role="alert">
                <div class="tr-card-top">
                    <span class="tr-tier-chip">${tierChip}</span>
                    ${a.segment && a.segment !== 'Other' ? `<span class="tr-seg-chip">${escapeHtml(a.segment)}</span>` : ''}
                </div>
                <div class="tr-title">${escapeHtml(a.taskText)}</div>
                <div class="tr-meta">${escapeHtml(subline)}</div>
                <div class="tr-actions">${actionBtns}</div>
            </div>
        `;
    }).join('');

    dock.innerHTML = cards;
}

export const TodoReminderEngine = {
    init({ getTodos, onComplete, onView }) {
        initialized = true;
        getTodosFn = getTodos;
        onCompleteFn = onComplete;
        onViewFn = onView;

        this.check();
        if (!checkTimer) {
            checkTimer = setInterval(() => this.check(), 15000);
        }
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) this.check();
        });
    },

    check() {
        if (!initialized) return;
        const todos = getTodosFn();
        pruneLog(todos);
        updateRadarAndBadge(todos);

        if (!prefs.enabled) {
            renderDock();
            return;
        }

        const now = new Date();
        let logChanged = false;
        let highestNewTier = null;

        todos.forEach(todo => {
            if (!todo.id) return;
            const info = getTodoTierInfo(todo, now);
            if (!info) return;

            const lastBucket = reminderLog[todo.id];
            if (lastBucket === info.bucket) return;

            reminderLog[todo.id] = info.bucket;
            logChanged = true;

            const alertKey = todo.id;
            const alertObj = {
                taskId: todo.id,
                taskText: todo.text || '(Untitled task)',
                segment: todo.segment || 'Other',
                priority: todo.priority || 'low',
                tier: info.tier,
                diffMs: info.diffMs,
                bucket: info.bucket,
                isTest: false
            };
            activeAlerts.set(alertKey, alertObj);
            sendDesktopNotification(alertObj);
            if (info.tier === '1d') highestNewTier = '1d';
            else if (!highestNewTier) highestNewTier = '3d';
        });

        if (logChanged) saveLog();
        if (highestNewTier) playSynthChime(highestNewTier);
        renderDock();
    },

    refreshUI() {
        const todos = getTodosFn();
        updateRadarAndBadge(todos);
        renderDock();
    },

    toggleEnabled(enabled) {
        prefs.enabled = !!enabled;
        savePrefs();
        updateRadarAndBadge(getTodosFn());
        showToast(prefs.enabled ? 'Deadline radar alerts enabled' : 'Deadline radar alerts paused', prefs.enabled ? 'success' : 'info');
        if (prefs.enabled) this.check();
    },

    toggleSound(enabled) {
        prefs.sound = !!enabled;
        savePrefs();
        updateRadarAndBadge(getTodosFn());
        showToast(prefs.sound ? 'Reminder sound ON' : 'Reminder sound muted', 'info');
    },

    requestNotifPermission() {
        if (!('Notification' in window)) {
            showToast('Desktop notifications are not supported in this browser', 'warn');
            return;
        }
        Notification.requestPermission().then(res => {
            updateRadarAndBadge(getTodosFn());
            if (res === 'granted') showToast('Desktop deadline alerts enabled ✓', 'success');
            else showToast('Notifications blocked in browser settings', 'warn');
        });
    },

    testAlert() {
        const todos = getTodosFn();
        const now = new Date();
        const urgentTask = todos.find(t => getTodoTierInfo(t, now));
        const info = urgentTask ? getTodoTierInfo(urgentTask, now) : null;

        const key = 'preview_' + Date.now();
        const sample = {
            taskId: urgentTask ? urgentTask.id : key,
            taskText: urgentTask ? urgentTask.text : 'Sample Exam Submission (Preview)',
            segment: urgentTask ? (urgentTask.segment || 'Final') : 'Final',
            tier: info ? info.tier : '1d',
            diffMs: info ? info.diffMs : 5 * HOUR_MS + 18 * 60000,
            bucket: info ? info.bucket : '1d:6',
            isTest: !urgentTask
        };
        activeAlerts.set(urgentTask ? urgentTask.id : key, sample);
        playSynthChime(sample.tier);
        sendDesktopNotification(sample);
        renderDock();
    },

    dismissAlert(key) {
        activeAlerts.delete(key);
        renderDock();
    },

    completeFromAlert(key, taskId) {
        activeAlerts.delete(key);
        if (onCompleteFn) onCompleteFn(taskId);
        this.refreshUI();
    },

    viewFromAlert(taskId) {
        if (onViewFn) onViewFn(taskId);
    }
};
