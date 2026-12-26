package com.piremote.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import java.util.Locale;

/**
 * Android 16+ Live Updates (Promoted Ongoing Notification) & OPPO/OnePlus ColorOS 16/17
 * Fluid Cloud controller.
 *
 * Top Fluid Cloud capsule:
 *   - Left: static pure-white "Pi" wordmark (`R.drawable.ic_stat_pi_word`)
 *   - Right: strictly English status word (`Working`, `Thinking`, `Running`, `Asking`, `Confirm`, `Worked`, `Failed`)
 *
 * Expanded Fluid Cloud card (4 clean semantic slots):
 *   - Row 1 (Main bold title): Active conversation title (`sessionTitle`)
 *   - Card Icon (`largeIcon`): Active AI model provider brand badge (`ProviderBrandBitmap`)
 *   - Row 2 (`content` line 1): `<modelId> · <contextRing %> · Working/Worked for <duration>`
 *   - Row 3 (`content` line 2): Current active task (`▸ ...`) if any, else live thinking / running script / tool
 *   - Row 4 (`subText`): When a task is active, displays the live thinking excerpt / running script / tool detail
 */
public class LiveUpdateService extends Service {
    private static final String TAG = "PiLiveUpdate";
    public static final String CHANNEL_ID = "pi_remote_live_activity";
    private static final String CHANNEL_NAME = "Live Activity";
    public static final int NOTIFICATION_ID = 70021;

    public static final String ACTION_UPDATE = "com.piremote.app.action.LIVE_UPDATE";
    public static final String ACTION_CLEAR = "com.piremote.app.action.LIVE_CLEAR";
    public static final String ACTION_DEMO = "com.piremote.app.action.LIVE_DEMO";

    static final String EXTRA_TICKET = "ticket";
    static final LiveUpdateOrder updates = new LiveUpdateOrder();

    public static final String EXTRA_PHASE = "phase";
    public static final String EXTRA_CHIP = "chip";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_DETAIL = "detail";
    public static final String EXTRA_SESSION_TITLE = "sessionTitle";
    public static final String EXTRA_MODEL_PROVIDER = "modelProvider";
    public static final String EXTRA_MODEL_ID = "modelId";
    public static final String EXTRA_CONTEXT_PERCENT = "contextPercent";
    public static final String EXTRA_ACTIVE_TASK = "activeTask";
    public static final String EXTRA_LIVE_ACTIVITY = "liveActivityText";
    public static final String EXTRA_TASK_LINES = "taskLines";
    public static final String EXTRA_PROGRESS = "progress";
    public static final String EXTRA_TASK_COMPLETED = "taskCompleted";
    public static final String EXTRA_TASK_TOTAL = "taskTotal";
    public static final String EXTRA_STARTED_AT = "startedAt";

    private static final long DONE_AUTO_DISMISS_MS = 8500L;
    private static final long ERROR_AUTO_DISMISS_MS = 10000L;
    private static final long ELAPSED_REFRESH_MS = 5000L;

    public static volatile String currentPhase = "idle";
    public static volatile boolean lastHasPromotable = false;
    public static volatile boolean serviceRunning = false;

    private static volatile Icon cachedTransparentTrackerIcon = null;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private String phase = "idle";
    private String chipBase = "Working";
    private String titleBase = "Working";
    private String detailText = "Generating response";
    @Nullable private String sessionTitle = null;
    @Nullable private String modelProvider = null;
    @Nullable private String modelId = null;
    private int contextPercent = -1;
    @Nullable private String activeTask = null;
    @Nullable private String liveActivityText = null;
    @Nullable private String[] taskLines = null;
    private int progress = -1;
    private int taskCompleted = 0;
    private int taskTotal = 0;
    private long startedAtMs = 0L;
    private long finishedAtMs = 0L;
    private boolean inForeground = false;

    @Nullable private String activeTicket;
    private final Runnable autoDismissRunnable = () -> updates.ifCurrent(activeTicket, this::clearAndStop);

    private final Runnable elapsedRefreshRunnable = new Runnable() {
        @Override
        public void run() {
            if (!isActiveWorkPhase(phase) || !updates.current(activeTicket)) return;
            postCurrentNotification(false);
            handler.postDelayed(this, ELAPSED_REFRESH_MS);
        }
    };

    private final Runnable demoThinkingRunnable = () -> {
        if (!updates.current(activeTicket)) return;
        phase = "thinking";
        currentPhase = phase;
        chipBase = "Thinking";
        titleBase = "Thinking";
        sessionTitle = "Say hello in one short sentence";
        modelProvider = "deepseek";
        modelId = "deepseek-v4.1-flash";
        contextPercent = 24;
        activeTask = null;
        liveActivityText = "Evaluating ColorOS 17 Fluid Cloud layout and IME resume insets";
        detailText = liveActivityText;
        taskLines = null;
        progress = -1;
        taskCompleted = 0;
        taskTotal = 0;
        postCurrentNotification(false);
    };

    private final Runnable demoRunningRunnable = () -> {
        if (!updates.current(activeTicket)) return;
        phase = "running";
        currentPhase = phase;
        chipBase = "Running";
        titleBase = "Running";
        sessionTitle = "Say hello in one short sentence";
        modelProvider = "deepseek";
        modelId = "deepseek-v4.1-flash";
        contextPercent = 26;
        activeTask = "▸ Update Fluid Cloud card";
        liveActivityText = "bash · npm run build:android";
        detailText = liveActivityText;
        taskLines = new String[] {
            "✓ Inspect relay state",
            "▸ Update Fluid Cloud card",
            "○ Verify on OPPO device"
        };
        progress = 68;
        taskCompleted = 1;
        taskTotal = 3;
        postCurrentNotification(false);
    };

    private final Runnable demoAskingRunnable = () -> {
        if (!updates.current(activeTicket)) return;
        handler.removeCallbacks(elapsedRefreshRunnable);
        phase = "asking";
        currentPhase = phase;
        chipBase = "Asking";
        titleBase = "Question for you";
        sessionTitle = "Say hello in one short sentence";
        modelProvider = "deepseek";
        modelId = "deepseek-v4.1-flash";
        contextPercent = 26;
        activeTask = null;
        liveActivityText = "Should I deploy the release build to production?";
        detailText = liveActivityText;
        taskLines = null;
        progress = -1;
        taskCompleted = 0;
        taskTotal = 0;
        postCurrentNotification(true);
    };

    private final Runnable demoCompleteRunnable = () -> {
        if (!updates.current(activeTicket)) return;
        handler.removeCallbacks(elapsedRefreshRunnable);
        phase = "done";
        currentPhase = phase;
        chipBase = "Worked";
        titleBase = "Worked · 3/3";
        sessionTitle = "Say hello in one short sentence";
        modelProvider = "deepseek";
        modelId = "deepseek-v4.1-flash";
        contextPercent = 27;
        activeTask = "✓ All 3 tasks completed";
        liveActivityText = "Response ready · Tap to view";
        detailText = liveActivityText;
        taskLines = new String[] {
            "✓ Inspect relay state",
            "✓ Update Fluid Cloud card",
            "✓ Verify on OPPO device"
        };
        progress = 100;
        taskCompleted = 3;
        taskTotal = 3;
        finishedAtMs = System.currentTimeMillis();
        postCurrentNotification(true);
        handler.removeCallbacks(autoDismissRunnable);
        handler.postDelayed(autoDismissRunnable, DONE_AUTO_DISMISS_MS);
    };

    public static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) return;
        NotificationChannel existing = nm.getNotificationChannel(CHANNEL_ID);
        if (existing != null) return;
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            CHANNEL_NAME,
            NotificationManager.IMPORTANCE_DEFAULT
        );
        channel.setDescription("Live AI status and task progress");
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.setShowBadge(false);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(channel);
    }

    public static boolean canPostPromoted(Context context) {
        if (Build.VERSION.SDK_INT < 36) return false;
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) return false;
        try {
            return nm.canPostPromotedNotifications();
        } catch (Throwable t) {
            return false;
        }
    }

    public static boolean isIgnoringBatteryOptimizations(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        PowerManager pm = context.getSystemService(PowerManager.class);
        if (pm == null) return false;
        try {
            return pm.isIgnoringBatteryOptimizations(context.getPackageName());
        } catch (Throwable t) {
            return false;
        }
    }

    /** Direct notification fallback if background FGS start is restricted by the OS. */
    static void postDirectNotification(
        Context context, String ticket,
        @Nullable String rawPhase,
        @Nullable String rawChip,
        @Nullable String rawTitle,
        @Nullable String rawDetail,
        @Nullable String rawSessionTitle,
        @Nullable String rawModelProvider,
        @Nullable String rawModelId,
        int rawContextPercent,
        @Nullable String rawActiveTask,
        @Nullable String rawLiveActivity,
        @Nullable String[] rawTaskLines,
        int rawProgress,
        int rawTaskCompleted,
        int rawTaskTotal,
        long startedAt
    ) {
        if (updates.claim(ticket) != LiveUpdateOrder.Action.SHOW) return;
        ensureChannel(context);
        String p = sanitizePhase(rawPhase);
        if ("idle".equals(p)) {
            cancelDirect(context);
            return;
        }
        String chip = cleanWord(sanitizeAscii(rawChip, defaultChipFor(p), 12), defaultChipFor(p), 10);
        String title = sanitizeCardLine(rawTitle, defaultTitleFor(p), 56);
        String convTitle = sanitizeCardLine(rawSessionTitle, "", 56);
        String provider = sanitizeAscii(rawModelProvider, "", 28);
        String mId = sanitizeCardLine(rawModelId, "", 32);
        String actTask = sanitizeCardLine(rawActiveTask, "", 56);
        String liveAct = sanitizeCardLine(rawLiveActivity, "", 96);
        String[] cleanTasks = sanitizeTaskLines(rawTaskLines);
        String body = sanitizeCardMultiline(rawDetail, defaultDetailFor(p), 180);
        long now = System.currentTimeMillis();
        long start = startedAt > 0L ? startedAt : now;
        long end = ("done".equals(p) || "error".equals(p)) ? now : 0L;

        Notification notif = buildNotificationStatic(
            context,
            p,
            chip,
            title,
            body,
            convTitle.isEmpty() ? null : convTitle,
            provider.isEmpty() ? null : provider,
            mId.isEmpty() ? null : mId,
            rawContextPercent,
            actTask.isEmpty() ? null : actTask,
            liveAct.isEmpty() ? null : liveAct,
            cleanTasks,
            rawProgress,
            rawTaskCompleted,
            rawTaskTotal,
            start,
            end,
            true,
            true
        );
        if (Build.VERSION.SDK_INT >= 36) {
            try {
                lastHasPromotable = notif.hasPromotableCharacteristics();
                Log.i(TAG, "direct phase=" + p
                    + " hasPromotable=" + lastHasPromotable
                    + " canPostPromoted=" + canPostPromoted(context));
            } catch (Throwable ignored) {
                /* ignore */
            }
        }
        updates.ifCurrent(ticket, () -> {
            currentPhase = p;
            NotificationManager nm = context.getSystemService(NotificationManager.class);
            if (nm != null) {
                try {
                    nm.notify(NOTIFICATION_ID, notif);
                } catch (Throwable t) {
                    Log.w(TAG, "direct notify failed", t);
                }
            }
        });
    }

    public static void cancelDirect(Context context) {
        currentPhase = "idle";
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm != null) {
            try {
                nm.cancel(NOTIFICATION_ID);
            } catch (Throwable ignored) {
                /* ignore */
            }
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        serviceRunning = true;
        ensureChannel(this);
    }

    private void cancelDemoCallbacks() {
        handler.removeCallbacks(demoThinkingRunnable);
        handler.removeCallbacks(demoRunningRunnable);
        handler.removeCallbacks(demoAskingRunnable);
        handler.removeCallbacks(demoCompleteRunnable);
    }

    @Override
    public int onStartCommand(@Nullable Intent intent, int flags, int startId) {
        ensureChannel(this);
        String action = intent != null ? intent.getAction() : null;
        String ticket = intent == null || ACTION_CLEAR.equals(action) ? null : intent.getStringExtra(EXTRA_TICKET);
        synchronized (updates) {
            LiveUpdateOrder.Action next = updates.claim(ticket);
            if (next == LiveUpdateOrder.Action.STOP) {
                clearAndStop();
                return START_NOT_STICKY;
            }
            if (next == LiveUpdateOrder.Action.IGNORE) {
                // A newer intent is queued or already displayed. Leave its
                // notification alone, including a direct fallback.
                if (!inForeground) stopSelfResult(startId);
                return START_NOT_STICKY;
            }
            activeTicket = ticket;
            serviceRunning = true;
        }
        if (ACTION_DEMO.equals(action)) {
            handler.removeCallbacks(autoDismissRunnable);
            handler.removeCallbacks(elapsedRefreshRunnable);
            cancelDemoCallbacks();
            String demoPhase = intent != null ? intent.getStringExtra(EXTRA_PHASE) : null;
            if ("asking".equalsIgnoreCase(demoPhase)) {
                startedAtMs = System.currentTimeMillis() - 6000L;
                finishedAtMs = 0L;
                demoAskingRunnable.run();
                handler.postDelayed(autoDismissRunnable, 15000L);
                return START_NOT_STICKY;
            }
            phase = "working";
            currentPhase = phase;
            chipBase = "Working";
            titleBase = "Working · 1/3";
            sessionTitle = "Say hello in one short sentence";
            modelProvider = "deepseek";
            modelId = "deepseek-v4.1-flash";
            contextPercent = 24;
            activeTask = "▸ Update Fluid Cloud card";
            liveActivityText = "Inspecting Android 16 ProgressStyle slots";
            detailText = liveActivityText;
            taskLines = new String[] {
                "✓ Inspect relay state",
                "▸ Update Fluid Cloud card",
                "○ Verify on OPPO device"
            };
            progress = 45;
            taskCompleted = 1;
            taskTotal = 3;
            startedAtMs = System.currentTimeMillis() - 4000L;
            finishedAtMs = 0L;
            postCurrentNotification(true);
            handler.postDelayed(demoThinkingRunnable, 2800L);
            handler.postDelayed(demoRunningRunnable, 5600L);
            handler.postDelayed(demoAskingRunnable, 8400L);
            handler.postDelayed(demoCompleteRunnable, 11400L);
            return START_NOT_STICKY;
        }

        String nextPhase = sanitizePhase(intent != null ? intent.getStringExtra(EXTRA_PHASE) : "idle");
        if ("idle".equals(nextPhase)) {
            clearAndStop();
            return START_NOT_STICKY;
        }

        cancelDemoCallbacks();
        handler.removeCallbacks(autoDismissRunnable);
        handler.removeCallbacks(elapsedRefreshRunnable);

        boolean phaseChanged = !nextPhase.equals(phase);
        phase = nextPhase;
        currentPhase = phase;
        chipBase = cleanWord(
            sanitizeAscii(intent != null ? intent.getStringExtra(EXTRA_CHIP) : null, defaultChipFor(phase), 12),
            defaultChipFor(phase),
            10
        );
        titleBase = sanitizeCardLine(
            intent != null ? intent.getStringExtra(EXTRA_TITLE) : null,
            defaultTitleFor(phase),
            56
        );
        String rawSession = sanitizeCardLine(intent != null ? intent.getStringExtra(EXTRA_SESSION_TITLE) : null, "", 56);
        sessionTitle = rawSession.isEmpty() ? null : rawSession;
        String rawProv = sanitizeAscii(intent != null ? intent.getStringExtra(EXTRA_MODEL_PROVIDER) : null, "", 28);
        modelProvider = rawProv.isEmpty() ? null : rawProv;
        String rawMod = sanitizeCardLine(intent != null ? intent.getStringExtra(EXTRA_MODEL_ID) : null, "", 32);
        modelId = rawMod.isEmpty() ? null : rawMod;
        contextPercent = intent != null ? intent.getIntExtra(EXTRA_CONTEXT_PERCENT, -1) : -1;
        String rawTask = sanitizeCardLine(intent != null ? intent.getStringExtra(EXTRA_ACTIVE_TASK) : null, "", 56);
        activeTask = rawTask.isEmpty() ? null : rawTask;
        String rawLive = sanitizeCardLine(intent != null ? intent.getStringExtra(EXTRA_LIVE_ACTIVITY) : null, "", 96);
        liveActivityText = rawLive.isEmpty() ? null : rawLive;
        taskLines = sanitizeTaskLines(intent != null ? intent.getStringArrayExtra(EXTRA_TASK_LINES) : null);
        detailText = sanitizeCardMultiline(
            intent != null ? intent.getStringExtra(EXTRA_DETAIL) : null,
            defaultDetailFor(phase),
            180
        );
        progress = intent != null ? intent.getIntExtra(EXTRA_PROGRESS, -1) : -1;
        taskCompleted = intent != null ? intent.getIntExtra(EXTRA_TASK_COMPLETED, 0) : 0;
        taskTotal = intent != null ? intent.getIntExtra(EXTRA_TASK_TOTAL, 0) : 0;

        long providedStart = intent != null ? intent.getLongExtra(EXTRA_STARTED_AT, 0L) : 0L;
        if (providedStart > 0L) {
            startedAtMs = providedStart;
        } else if (phaseChanged && isActiveWorkPhase(phase)) {
            startedAtMs = System.currentTimeMillis();
        } else if (startedAtMs <= 0L) {
            startedAtMs = System.currentTimeMillis();
        }
        finishedAtMs = ("done".equals(phase) || "error".equals(phase)) ? System.currentTimeMillis() : 0L;

        postCurrentNotification(phaseChanged);

        if (isActiveWorkPhase(phase)) {
            handler.postDelayed(elapsedRefreshRunnable, ELAPSED_REFRESH_MS);
        } else if ("done".equals(phase)) {
            handler.postDelayed(autoDismissRunnable, DONE_AUTO_DISMISS_MS);
        } else if ("error".equals(phase)) {
            handler.postDelayed(autoDismissRunnable, ERROR_AUTO_DISMISS_MS);
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onTimeout(int startId, int fgsType) {
        Log.w(TAG, "Foreground service timeout hit (type=" + fgsType + "); clearing live update");
        clearAndStop();
    }

    @Override
    public void onDestroy() {
        serviceRunning = false;
        handler.removeCallbacksAndMessages(null);
        currentPhase = "idle";
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void clearAndStop() {
        activeTicket = null;
        serviceRunning = false;
        handler.removeCallbacksAndMessages(null);
        phase = "idle";
        currentPhase = "idle";
        if (inForeground) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    stopForeground(STOP_FOREGROUND_REMOVE);
                } else {
                    stopForeground(true);
                }
            } catch (Throwable ignored) {
                /* ignore */
            }
            inForeground = false;
        }
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(NOTIFICATION_ID);
        stopSelf();
    }

    private void postCurrentNotification(boolean alertIfTerminal) {
        if (!updates.current(activeTicket)) return;
        Notification notification = buildNotification(alertIfTerminal);
        updates.ifCurrent(activeTicket, () -> postBuiltNotification(notification));
    }

    private void postBuiltNotification(Notification notification) {
        if (Build.VERSION.SDK_INT >= 36) {
            try {
                lastHasPromotable = notification.hasPromotableCharacteristics();
                Log.i(TAG, "phase=" + phase
                    + " hasPromotable=" + lastHasPromotable
                    + " canPostPromoted=" + canPostPromoted(this));
            } catch (Throwable t) {
                Log.w(TAG, "promotable check failed", t);
            }
        }
        if (!inForeground) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
                } else {
                    startForeground(NOTIFICATION_ID, notification);
                }
                inForeground = true;
                return;
            } catch (Throwable t) {
                Log.w(TAG, "startForeground fallback to notify", t);
            }
        }
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) {
            try {
                nm.notify(NOTIFICATION_ID, notification);
            } catch (Throwable t) {
                Log.w(TAG, "notify failed", t);
            }
        }
    }

    private Notification buildNotification(boolean alertIfTerminal) {
        return buildNotificationStatic(
            this,
            phase,
            currentChipText(),
            titleBase,
            detailText,
            sessionTitle,
            modelProvider,
            modelId,
            contextPercent,
            activeTask,
            liveActivityText,
            taskLines,
            progress,
            taskCompleted,
            taskTotal,
            startedAtMs,
            finishedAtMs,
            alertIfTerminal,
            false
        );
    }

    private static Notification buildNotificationStatic(
        Context context,
        String phase,
        String chip,
        String title,
        String body,
        @Nullable String sessionTitle,
        @Nullable String modelProvider,
        @Nullable String modelId,
        int contextPercent,
        @Nullable String activeTask,
        @Nullable String liveActivityText,
        @Nullable String[] taskLines,
        int progress,
        int taskCompleted,
        int taskTotal,
        long startedAtMs,
        long finishedAtMs,
        boolean alertIfTerminal,
        boolean directFallback
    ) {
        Intent launchIntent = new Intent(context, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT
            | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);
        PendingIntent contentIntent = PendingIntent.getActivity(context, 1001, launchIntent, piFlags);

        boolean active = isActiveWorkPhase(phase) || "waiting".equals(phase) || "asking".equals(phase);

        // Row 1 (Main bold title): strictly 1 single line with "..." ellipsis (never wraps)
        String rawTitle = (sessionTitle != null && !sessionTitle.isEmpty()) ? sessionTitle : title;
        String cardTitle = ellipsizeVisual(rawTitle, 21f);

        // Row 2 (Model telemetry): strictly 1 single line ("<model> · ◔24% · Working 8s")
        String modelLine = ellipsizeVisual(
            buildModelTelemetryLine(phase, modelId, contextPercent, startedAtMs, finishedAtMs),
            28f
        );

        // Row 3 (Primary work): strictly 1 single line (active task if present, else live thinking / tool)
        String primaryWork = null;
        String secondaryDetail = null;
        String liveClean = (liveActivityText != null && !liveActivityText.isEmpty())
            ? liveActivityText
            : sanitizeCardLine(body, defaultDetailFor(phase), 96);

        if (activeTask != null && !activeTask.isEmpty()) {
            primaryWork = ellipsizeVisual(activeTask, 28f);
            if (!liveClean.isEmpty() && !liveClean.equals(activeTask)) {
                secondaryDetail = ellipsizeMiddlePath(liveClean, 30f);
            }
        } else if (taskLines != null && taskLines.length > 0) {
            String picked = pickPrimaryTaskLine(taskLines);
            primaryWork = ellipsizeVisual(picked, 28f);
            if (!liveClean.isEmpty() && !liveClean.equals(picked)) {
                secondaryDetail = ellipsizeMiddlePath(liveClean, 30f);
            }
        } else {
            primaryWork = ellipsizeMiddlePath(liveClean, 28f);
        }

        // Compose ColorOS 17 card slots:
        //   setContentTitle -> Row 1 (Conversation title, large bold)
        //   setContentText  -> Row 2 (Model + Context Ring + Working time) + "\n" + Row 3 (Active task or Thinking/Tool)
        //   setSubText      -> Row 4 (When a task is active: live Thinking / Running script / Tool detail)
        String cardBody;
        if (!modelLine.isEmpty() && primaryWork != null && !primaryWork.isEmpty()) {
            cardBody = modelLine + "\n" + primaryWork;
        } else if (!modelLine.isEmpty()) {
            cardBody = modelLine;
        } else if (primaryWork != null && !primaryWork.isEmpty()) {
            cardBody = primaryWork;
        } else {
            cardBody = defaultDetailFor(phase);
        }

        String cardSubText = (secondaryDetail != null && !secondaryDetail.isEmpty()) ? secondaryDetail : null;
        Icon providerIcon = (modelProvider != null || modelId != null)
            ? ProviderBrandBitmap.iconFor(modelProvider, modelId)
            : null;

        if (Build.VERSION.SDK_INT >= 36) {
            boolean keepOngoing = !directFallback || active;
            Notification.Builder b = new Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_pi_word)
                .setContentTitle(cardTitle)
                .setContentText(cardBody)
                .setContentIntent(contentIntent)
                .setOngoing(keepOngoing)
                .setOnlyAlertOnce(!alertIfTerminal)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setCategory(Notification.CATEGORY_PROGRESS)
                .setColor(accentColorFor(phase))
                .setShortCriticalText(chip);

            if (!active && directFallback) {
                b.setAutoCancel(true);
                b.setTimeoutAfter("error".equals(phase) ? ERROR_AUTO_DISMISS_MS : DONE_AUTO_DISMISS_MS);
            }

            if (providerIcon != null) {
                b.setLargeIcon(providerIcon);
            }
            if (cardSubText != null) {
                b.setSubText(cardSubText);
            }
            if (active && startedAtMs > 0L) {
                b.setWhen(startedAtMs);
                b.setShowWhen(true);
            }

            Notification.ProgressStyle style = new Notification.ProgressStyle();
            Icon blankTracker = getTransparentTrackerIcon();
            if (blankTracker != null) {
                style.setProgressTrackerIcon(blankTracker);
            }
            if ("done".equals(phase)) {
                style.setStyledByProgress(true);
                style.addProgressSegment(new Notification.ProgressStyle.Segment(100).setColor(Color.parseColor("#22C55E")));
                addTaskPoints(style, taskCompleted, taskTotal, true);
                style.setProgress(100);
            } else if ("error".equals(phase)) {
                style.setStyledByProgress(true);
                style.addProgressSegment(new Notification.ProgressStyle.Segment(100).setColor(Color.parseColor("#EF4444")));
                style.setProgress(100);
            } else if ("asking".equals(phase)) {
                style.setStyledByProgress(true);
                style.addProgressSegment(new Notification.ProgressStyle.Segment(100).setColor(Color.parseColor("#8B5CF6")));
                style.setProgress(72);
            } else if ("waiting".equals(phase)) {
                style.setStyledByProgress(true);
                style.addProgressSegment(new Notification.ProgressStyle.Segment(100).setColor(Color.parseColor("#F59E0B")));
                style.setProgress(65);
            } else if (progress >= 0 && progress <= 100 && taskTotal > 0) {
                style.setStyledByProgress(true);
                style.addProgressSegment(new Notification.ProgressStyle.Segment(100).setColor(Color.parseColor("#5B8DEF")));
                addTaskPoints(style, taskCompleted, taskTotal, false);
                style.setProgress(progress);
            } else {
                style.setProgressIndeterminate(true);
            }
            b.setStyle(style);

            Bundle extras = new Bundle();
            extras.putBoolean("android.requestPromotedOngoing", true);
            b.addExtras(extras);
            return b.build();
        }

        // Graceful fallback for Android <= 15
        NotificationCompat.Builder compat = new NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_pi_word)
            .setContentTitle(cardTitle)
            .setContentText(cardBody)
            .setContentIntent(contentIntent)
            .setOngoing(active)
            .setOnlyAlertOnce(!alertIfTerminal)
            .setSilent(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setColor(accentColorFor(phase));
        if (cardSubText != null) {
            compat.setSubText(cardSubText);
        }
        if (!active) {
            compat.setAutoCancel(true);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                compat.setTimeoutAfter("error".equals(phase) ? ERROR_AUTO_DISMISS_MS : DONE_AUTO_DISMISS_MS);
            }
        }
        if (progress >= 0 && progress <= 100 && taskTotal > 0) {
            compat.setProgress(100, progress, false);
        } else if (isActiveWorkPhase(phase)) {
            compat.setProgress(0, 0, true);
        } else if ("asking".equals(phase)) {
            compat.setProgress(100, 72, false);
        } else if ("waiting".equals(phase)) {
            compat.setProgress(100, 65, false);
        } else if ("done".equals(phase)) {
            compat.setProgress(100, 100, false);
        }
        return compat.build();
    }

    private static String buildModelTelemetryLine(
        String phase,
        @Nullable String modelId,
        int contextPercent,
        long startedAtMs,
        long finishedAtMs
    ) {
        // ColorOS 17 Fluid Cloud card with setLargeIcon fits ~28 chars on line 1 of setContentText.
        // Keep Row 2 strictly single-line so Row 3 (after "\n": active task / live activity) never clips!
        String ring = (contextPercent >= 0 && contextPercent <= 100)
            ? contextRingGlyph(contextPercent) + contextPercent + "%"
            : "";
        String dur = formatDurationShort(phase, startedAtMs, finishedAtMs);
        String verbShort = "done".equals(phase)
            ? "Worked"
            : "error".equals(phase)
                ? "Failed"
                : "asking".equals(phase)
                    ? "Asking"
                    : "waiting".equals(phase)
                        ? "Confirm"
                        : "Working";
        boolean userPromptPhase = "asking".equals(phase) || "waiting".equals(phase);
        String elapsedFull = userPromptPhase
            ? ("asking".equals(phase) ? "Reply needed" : "Confirm needed")
            : (dur.isEmpty() ? "" : (verbShort + " for " + dur));
        String elapsedMid = userPromptPhase
            ? verbShort
            : (dur.isEmpty() ? "" : (verbShort + " " + dur));
        String elapsedCompact = userPromptPhase ? verbShort : dur;

        String rawModel = modelId == null ? "" : stripProviderPrefix(modelId);
        if (rawModel.isEmpty()) {
            StringBuilder sb = new StringBuilder();
            if (!ring.isEmpty()) sb.append(ring);
            if (!elapsedFull.isEmpty()) {
                if (sb.length() > 0) sb.append(" · ");
                sb.append(elapsedFull);
            }
            return sb.toString();
        }

        // Try richest form first if it fits within 28 chars, then smoothly compact elapsed/model
        String c1 = joinDot(rawModel, ring, elapsedFull);
        if (c1.length() <= 28) return c1;
        String c2 = joinDot(rawModel, ring, elapsedMid);
        if (c2.length() <= 28) return c2;
        String shortModel = compactModelId(rawModel, 14);
        String c3 = joinDot(shortModel, ring, elapsedMid);
        if (c3.length() <= 28) return c3;
        String c4 = joinDot(compactModelId(rawModel, 15), ring, elapsedCompact);
        if (c4.length() <= 28) return c4;
        return joinDot(compactModelId(rawModel, 12), ring, elapsedCompact);
    }

    private static String joinDot(String a, String b, String c) {
        StringBuilder sb = new StringBuilder();
        if (a != null && !a.isEmpty()) sb.append(a);
        if (b != null && !b.isEmpty()) {
            if (sb.length() > 0) sb.append(" · ");
            sb.append(b);
        }
        if (c != null && !c.isEmpty()) {
            if (sb.length() > 0) sb.append(" · ");
            sb.append(c);
        }
        return sb.toString();
    }

    private static String stripProviderPrefix(String raw) {
        String s = raw.trim();
        int slash = s.lastIndexOf('/');
        if (slash >= 0 && slash < s.length() - 1) {
            s = s.substring(slash + 1);
        }
        return s;
    }

    static String compactModelId(String s, int maxLen) {
        // Trim trailing date stamp (e.g. "-20250514" or "-1017"), then middle-truncate so
        // critical version or speed suffixes (e.g. "-4-6", "-flash", "-fast") stay visible.
        String cleaned = s.replaceFirst("-\\d{4,8}$", "");
        if (cleaned.length() <= maxLen) return cleaned;
        if (maxLen <= 5) {
            return cleaned.substring(0, Math.max(1, maxLen - 1)).trim() + "…";
        }
        int tailLen = Math.max(4, Math.min(7, (maxLen - 1) / 2));
        int headLen = Math.max(2, maxLen - 1 - tailLen);
        String head = cleaned.substring(0, headLen).replaceAll("[-_.\\s]+$", "");
        String tail = cleaned.substring(cleaned.length() - tailLen).replaceAll("^[-_.\\s]+", "");
        if (head.isEmpty() || tail.isEmpty()) {
            return cleaned.substring(0, Math.max(1, maxLen - 1)).trim() + "…";
        }
        return head + "…" + tail;
    }

    /**
     * Middle-truncate path-like activity snippets (e.g. "read · ui/src/.../PiModelMenu.tsx")
     * so filenames stay visible on narrow Fluid Cloud rows; falls back to normal visual ellipsize.
     */
    private static String ellipsizeMiddlePath(@Nullable String raw, float maxUnits) {
        if (raw == null) return "";
        String cleaned = raw.replaceAll("[\\p{Cntrl}]+", " ").replaceAll("\\s+", " ").trim();
        if (cleaned.isEmpty()) return "";
        float total = 0f;
        for (int i = 0; i < cleaned.length(); i++) {
            total += charVisualUnits(cleaned.charAt(i));
        }
        if (total <= maxUnits) return cleaned;
        int lastSlash = cleaned.lastIndexOf('/');
        if (lastSlash > 3 && lastSlash < cleaned.length() - 2) {
            String tail = cleaned.substring(lastSlash + 1);
            float tailUnits = 0f;
            for (int i = 0; i < tail.length(); i++) {
                tailUnits += charVisualUnits(tail.charAt(i));
            }
            if (tailUnits + 6f <= maxUnits) {
                float headBudget = maxUnits - tailUnits - 2.6f;
                float acc = 0f;
                int cut = 0;
                for (int i = 0; i < lastSlash; i++) {
                    float w = charVisualUnits(cleaned.charAt(i));
                    if (acc + w > headBudget) break;
                    acc += w;
                    cut = i + 1;
                }
                String head = cleaned.substring(0, Math.max(1, cut)).trim();
                while (head.endsWith("/") || head.endsWith("·") || head.endsWith("-")) {
                    head = head.substring(0, head.length() - 1).trim();
                }
                if (!head.isEmpty()) {
                    return head + "/…/" + tail;
                }
            }
        }
        return ellipsizeVisual(cleaned, maxUnits);
    }

    private static String contextRingGlyph(int pct) {
        if (pct <= 0) return "○";
        if (pct <= 35) return "◔";
        if (pct <= 65) return "◑";
        if (pct <= 89) return "◕";
        return "●";
    }

    private static String formatDurationShort(String phase, long startedAtMs, long finishedAtMs) {
        if (startedAtMs <= 0L) return "";
        long end = ("done".equals(phase) || "error".equals(phase)) && finishedAtMs > 0L
            ? finishedAtMs
            : System.currentTimeMillis();
        long secs = Math.max(1L, (end - startedAtMs) / 1000L);
        return secs < 60L
            ? secs + "s"
            : (secs / 60L) + "m" + (secs % 60L) + "s";
    }

    private static String pickPrimaryTaskLine(String[] lines) {
        for (String line : lines) {
            if (line.startsWith("▸")) return line;
        }
        for (String line : lines) {
            if (line.startsWith("○")) return line;
        }
        return lines[lines.length - 1];
    }

    private static void addTaskPoints(Notification.ProgressStyle style, int completed, int total, boolean allDone) {
        if (Build.VERSION.SDK_INT < 36 || total < 2 || total > 8) return;
        int doneColor = Color.parseColor("#22C55E");
        int pendingColor = Color.parseColor("#71717A");
        for (int i = 1; i < total; i++) {
            int pos = Math.round((i * 100f) / total);
            int pointColor = (allDone || i <= completed) ? doneColor : pendingColor;
            style.addProgressPoint(new Notification.ProgressStyle.Point(pos).setColor(pointColor));
        }
    }

    /** Subtle 2x2 transparent tracker icon to replace the default OEM navigation arrow. */
    @Nullable
    private static Icon getTransparentTrackerIcon() {
        if (cachedTransparentTrackerIcon != null) return cachedTransparentTrackerIcon;
        try {
            Bitmap b = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888);
            b.eraseColor(Color.TRANSPARENT);
            cachedTransparentTrackerIcon = Icon.createWithBitmap(b);
            return cachedTransparentTrackerIcon;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private String currentChipText() {
        return cleanWord(chipBase, defaultChipFor(phase), 10);
    }

    private static String cleanWord(@Nullable String raw, String fallback, int maxLen) {
        String s = raw == null ? "" : raw.replaceAll("\\.+$", "").trim();
        if (s.isEmpty()) s = fallback;
        return s.length() > maxLen ? s.substring(0, maxLen).trim() : s;
    }

    private static boolean isActiveWorkPhase(String p) {
        return "working".equals(p) || "thinking".equals(p) || "running".equals(p);
    }

    private static int accentColorFor(String p) {
        if ("done".equals(p)) return Color.parseColor("#22C55E");
        if ("error".equals(p)) return Color.parseColor("#EF4444");
        if ("asking".equals(p)) return Color.parseColor("#8B5CF6");
        if ("waiting".equals(p)) return Color.parseColor("#F59E0B");
        // Proven on ColorOS 17: dark obsidian accent triggers crisp pure-white rendering of
        // the left "Pi" wordmark on the black Fluid Cloud capsule without contrast-darkening.
        return Color.parseColor("#18181B");
    }

    private static String sanitizePhase(@Nullable String raw) {
        if (raw == null) return "idle";
        switch (raw.trim().toLowerCase(Locale.ROOT)) {
            case "working": return "working";
            case "thinking": return "thinking";
            case "running": return "running";
            case "asking": return "asking";
            case "waiting": return "waiting";
            case "done": return "done";
            case "error": return "error";
            default: return "idle";
        }
    }

    /** Strictly English/ASCII output for top Fluid Cloud status chip. */
    private static String sanitizeAscii(@Nullable String raw, String fallback, int maxLen) {
        if (raw == null) return fallback;
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if ((c >= 0x20 && c <= 0x7E) || c == '·') {
                sb.append(c);
            }
        }
        String cleaned = sb.toString().replaceAll("\\s+", " ").trim();
        if (cleaned.isEmpty()) return fallback;
        return cleaned.length() > maxLen ? cleaned.substring(0, maxLen).trim() : cleaned;
    }

    /**
     * Strict visual-width single-line truncation with "..." so ColorOS 17 Fluid Cloud rows
     * never wrap onto a second line (CJK / full-width chars count as 2.0 units, Latin ~1.0).
     */
    private static String ellipsizeVisual(@Nullable String raw, float maxUnits) {
        if (raw == null) return "";
        String cleaned = raw.replaceAll("[\\p{Cntrl}]+", " ").replaceAll("\\s+", " ").trim();
        if (cleaned.isEmpty()) return "";
        float total = 0f;
        for (int i = 0; i < cleaned.length(); i++) {
            total += charVisualUnits(cleaned.charAt(i));
        }
        if (total <= maxUnits) return cleaned;
        float budget = Math.max(4f, maxUnits - 2.1f);
        float acc = 0f;
        int cut = 0;
        for (int i = 0; i < cleaned.length(); i++) {
            float w = charVisualUnits(cleaned.charAt(i));
            if (acc + w > budget) break;
            acc += w;
            cut = i + 1;
        }
        String prefix = cleaned.substring(0, Math.max(1, cut)).trim();
        while (prefix.endsWith(".") || prefix.endsWith("·") || prefix.endsWith("-")) {
            prefix = prefix.substring(0, prefix.length() - 1).trim();
        }
        return prefix + "...";
    }

    private static float charVisualUnits(char c) {
        if (c >= 0x2E80 && c <= 0x9FFF) return 1.95f;
        if (c >= 0xAC00 && c <= 0xD7AF) return 1.95f;
        if (c >= 0xF900 && c <= 0xFAFF) return 1.95f;
        if (c >= 0xFF00 && c <= 0xFFEF) return 1.95f;
        if (c == 'i' || c == 'l' || c == 'I' || c == '1' || c == '.' || c == ',' || c == ':' || c == ';' || c == ' ' || c == '·' || c == '|') {
            return 0.55f;
        }
        if (c == 'W' || c == 'M' || c == 'm' || c == 'w' || c == '%' || c == '@') {
            return 1.3f;
        }
        if (c >= 'A' && c <= 'Z') return 1.15f;
        return 1.0f;
    }

    /** Clean single-line readable Unicode text for conversation titles, task names, and model IDs. */
    private static String sanitizeCardLine(@Nullable String raw, String fallback, int maxLen) {
        if (raw == null) return fallback;
        String cleaned = raw.replaceAll("[\\p{Cntrl}]+", " ").replaceAll("\\s+", " ").trim();
        if (cleaned.isEmpty()) return fallback;
        return cleaned.length() > maxLen ? cleaned.substring(0, Math.max(1, maxLen - 1)).trim() + "…" : cleaned;
    }

    /** Clean multiline readable Unicode text for expanded card body. */
    private static String sanitizeCardMultiline(@Nullable String raw, String fallback, int maxLen) {
        if (raw == null) return fallback;
        String cleaned = raw
            .replace("\r\n", "\n")
            .replace('\r', '\n')
            .replaceAll("[\\x00-\\x09\\x0B-\\x1F\\x7F]+", " ")
            .replaceAll("[ \\t]+", " ")
            .trim();
        if (cleaned.isEmpty()) return fallback;
        return cleaned.length() > maxLen ? cleaned.substring(0, Math.max(1, maxLen - 1)).trim() + "…" : cleaned;
    }

    @Nullable
    private static String[] sanitizeTaskLines(@Nullable String[] raw) {
        if (raw == null || raw.length == 0) return null;
        int count = 0;
        String[] tmp = new String[Math.min(3, raw.length)];
        for (int i = 0; i < raw.length && count < 3; i++) {
            String clean = sanitizeCardLine(raw[i], "", 52);
            if (!clean.isEmpty()) tmp[count++] = clean;
        }
        if (count == 0) return null;
        if (count == tmp.length) return tmp;
        String[] trimmed = new String[count];
        System.arraycopy(tmp, 0, trimmed, 0, count);
        return trimmed;
    }

    private static String defaultChipFor(String p) {
        switch (p) {
            case "thinking": return "Thinking";
            case "running": return "Running";
            case "asking": return "Asking";
            case "waiting": return "Confirm";
            case "done": return "Worked";
            case "error": return "Failed";
            default: return "Working";
        }
    }

    private static String defaultTitleFor(String p) {
        switch (p) {
            case "thinking": return "Thinking";
            case "running": return "Running";
            case "asking": return "Question for you";
            case "waiting": return "Action required";
            case "done": return "Worked";
            case "error": return "Failed";
            default: return "Working";
        }
    }

    private static String defaultDetailFor(String p) {
        switch (p) {
            case "thinking": return "Reasoning";
            case "running": return "Running script";
            case "asking": return "Tap to reply in Pi-Remote";
            case "waiting": return "Tap to confirm in Pi-Remote";
            case "done": return "Response ready · Tap to view";
            case "error": return "Tap to inspect error";
            default: return "Generating response";
        }
    }
}
