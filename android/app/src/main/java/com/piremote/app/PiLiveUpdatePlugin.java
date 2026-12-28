package com.piremote.app;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Capacitor bridge exposing Android 16+ Live Updates (OPPO/OnePlus ColorOS 16/17 Fluid Cloud)
 * to the Pi-Remote WebView runtime.
 */
@CapacitorPlugin(
    name = "PiLiveUpdate",
    permissions = {
        @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications")
    }
)
public class PiLiveUpdatePlugin extends Plugin {

    @PluginMethod
    public void getStatus(PluginCall call) {
        Context ctx = getContext();
        JSObject ret = new JSObject();
        ret.put("supported", Build.VERSION.SDK_INT >= 36);
        ret.put("sdkInt", Build.VERSION.SDK_INT);
        ret.put("notificationGranted", hasPostNotificationPermission(ctx));
        ret.put("canPostPromoted", LiveUpdateService.canPostPromoted(ctx));
        ret.put("hasPromotableLast", LiveUpdateService.lastHasPromotable);
        ret.put("ignoringBatteryOptimizations", LiveUpdateService.isIgnoringBatteryOptimizations(ctx));
        ret.put("phase", LiveUpdateService.currentPhase);
        call.resolve(ret);
    }

    // Some vendor images omit individual Settings activities.
    private static boolean openSettings(Context context, Intent intent) {
        try {
            context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            return true;
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    private static boolean openAppDetails(Context context, String pkg) {
        return openSettings(context, new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + pkg)));
    }

    private static boolean openBatteryList(Context ctx) {
        return openSettings(ctx, new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            || openAppDetails(ctx, ctx.getPackageName());
    }

    // Managing an existing exemption must never trigger another request,
    // even if the power policy has changed since the page was opened.
    @PluginMethod
    public void openBatterySettings(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("opened", openBatteryList(getContext()));
        call.resolve(ret);
    }

    @PluginMethod
    public void requestBatteryOptimization(PluginCall call) {
        Context ctx = getContext();
        String pkg = ctx.getPackageName();
        if (LiveUpdateService.isIgnoringBatteryOptimizations(ctx)) {
            JSObject ret = new JSObject();
            ret.put("opened", false);
            ret.put("alreadyIgnoring", true);
            call.resolve(ret);
            return;
        }
        // Only the user's explicit request opens this system dialog.
        Intent request = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
        request.setData(Uri.parse("package:" + pkg));
        boolean opened = openSettings(ctx, request) || openBatteryList(ctx);
        JSObject ret = new JSObject();
        ret.put("opened", opened);
        ret.put("alreadyIgnoring", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        if (hasRuntimePermission(getContext())) {
            onNotificationPermissionResult(call);
            return;
        }
        requestPermissionForAlias("notifications", call, "onNotificationPermissionResult");
    }

    @PermissionCallback
    private void onNotificationPermissionResult(PluginCall call) {
        boolean granted = hasPostNotificationPermission(getContext());
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        ret.put("canPostPromoted", LiveUpdateService.canPostPromoted(getContext()));
        call.resolve(ret);
    }

    @PluginMethod
    public void openPromotionSettings(PluginCall call) {
        Context ctx = getContext();
        String pkg = ctx.getPackageName();
        boolean opened = false;

        // Point a blocked user at the setting that can unblock delivery.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && channelBlocked(ctx)) {
            Intent channel = new Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, pkg)
                .putExtra(Settings.EXTRA_CHANNEL_ID, LiveUpdateService.CHANNEL_ID);
            opened = openSettings(ctx, channel);
        }
        if (!opened && Build.VERSION.SDK_INT >= 36 && hasPostNotificationPermission(ctx)) {
            Intent promoted = new Intent(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS);
            opened = openSettings(ctx, promoted.putExtra(Settings.EXTRA_APP_PACKAGE, pkg));
        }
        if (!opened && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Intent notifications = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
            opened = openSettings(ctx, notifications.putExtra(Settings.EXTRA_APP_PACKAGE, pkg));
        }
        if (!opened) opened = openAppDetails(ctx, pkg);

        JSObject ret = new JSObject();
        ret.put("opened", opened);
        call.resolve(ret);
    }

    @PluginMethod
    public void update(PluginCall call) {
        Context ctx = getContext();
        String phase = call.getString("phase", "idle");
        if ("idle".equalsIgnoreCase(phase)) {
            stopLiveService(ctx);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("phase", "idle");
            call.resolve(ret);
            return;
        }
        if (!hasPostNotificationPermission(ctx)) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("reason", "notification_permission_denied");
            call.resolve(ret);
            return;
        }

        Intent intent = new Intent(ctx, LiveUpdateService.class);
        intent.setAction(LiveUpdateService.ACTION_UPDATE);
        intent.putExtra(LiveUpdateService.EXTRA_PHASE, phase);
        if (call.hasOption("chip")) intent.putExtra(LiveUpdateService.EXTRA_CHIP, call.getString("chip"));
        if (call.hasOption("title")) intent.putExtra(LiveUpdateService.EXTRA_TITLE, call.getString("title"));
        if (call.hasOption("detail")) intent.putExtra(LiveUpdateService.EXTRA_DETAIL, call.getString("detail"));
        if (call.hasOption("sessionTitle")) intent.putExtra(LiveUpdateService.EXTRA_SESSION_TITLE, call.getString("sessionTitle"));
        if (call.hasOption("modelProvider")) intent.putExtra(LiveUpdateService.EXTRA_MODEL_PROVIDER, call.getString("modelProvider"));
        if (call.hasOption("modelId")) intent.putExtra(LiveUpdateService.EXTRA_MODEL_ID, call.getString("modelId"));
        if (call.hasOption("contextPercent")) {
            Integer ctxPct = call.getInt("contextPercent", -1);
            if (ctxPct != null && ctxPct >= 0) {
                intent.putExtra(LiveUpdateService.EXTRA_CONTEXT_PERCENT, ctxPct.intValue());
            }
        }
        if (call.hasOption("activeTask")) intent.putExtra(LiveUpdateService.EXTRA_ACTIVE_TASK, call.getString("activeTask"));
        if (call.hasOption("liveActivityText")) intent.putExtra(LiveUpdateService.EXTRA_LIVE_ACTIVITY, call.getString("liveActivityText"));
        if (call.hasOption("taskLines")) {
            JSArray arr = call.getArray("taskLines");
            if (arr != null && arr.length() > 0) {
                int len = Math.min(3, arr.length());
                String[] lines = new String[len];
                for (int i = 0; i < len; i++) {
                    lines[i] = arr.optString(i, "");
                }
                intent.putExtra(LiveUpdateService.EXTRA_TASK_LINES, lines);
            }
        }
        if (call.hasOption("progress")) {
            Integer progress = call.getInt("progress", -1);
            if (progress != null && progress >= 0) {
                intent.putExtra(LiveUpdateService.EXTRA_PROGRESS, progress.intValue());
            }
        }
        if (call.hasOption("taskCompleted")) {
            Integer completed = call.getInt("taskCompleted", 0);
            if (completed != null) intent.putExtra(LiveUpdateService.EXTRA_TASK_COMPLETED, completed.intValue());
        }
        if (call.hasOption("taskTotal")) {
            Integer total = call.getInt("taskTotal", 0);
            if (total != null) intent.putExtra(LiveUpdateService.EXTRA_TASK_TOTAL, total.intValue());
        }
        if (call.hasOption("startedAt")) {
            Long startedAt = call.getLong("startedAt", 0L);
            if (startedAt != null && startedAt > 0L) {
                intent.putExtra(LiveUpdateService.EXTRA_STARTED_AT, startedAt.longValue());
            }
        }

        boolean accepted = startLiveService(ctx, intent);
        JSObject ret = new JSObject();
        ret.put("ok", accepted);
        if (!accepted) ret.put("reason", "service_unavailable");
        ret.put("phase", phase);
        ret.put("canPostPromoted", LiveUpdateService.canPostPromoted(ctx));
        call.resolve(ret);
    }

    @PluginMethod
    public void clear(PluginCall call) {
        stopLiveService(getContext());
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void runDemo(PluginCall call) {
        Context ctx = getContext();
        if (!hasPostNotificationPermission(ctx)) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("reason", "notification_permission_denied");
            call.resolve(ret);
            return;
        }
        Intent intent = new Intent(ctx, LiveUpdateService.class);
        intent.setAction(LiveUpdateService.ACTION_DEMO);
        if (call.hasOption("phase")) {
            String phase = call.getString("phase");
            if (phase != null && !phase.isEmpty()) {
                intent.putExtra(LiveUpdateService.EXTRA_PHASE, phase);
            }
        }
        boolean accepted = startLiveService(ctx, intent);
        JSObject ret = new JSObject();
        ret.put("ok", accepted);
        if (!accepted) ret.put("reason", "service_unavailable");
        ret.put("canPostPromoted", LiveUpdateService.canPostPromoted(ctx));
        call.resolve(ret);
    }

    private static boolean hasRuntimePermission(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true;
        return ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
            == PackageManager.PERMISSION_GRANTED;
    }

    private static boolean hasPostNotificationPermission(Context ctx) {
        try {
            return hasRuntimePermission(ctx) && NotificationManagerCompat.from(ctx).areNotificationsEnabled()
                && !channelBlocked(ctx);
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    private static boolean channelBlocked(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false;
        try {
            NotificationManager manager = ctx.getSystemService(NotificationManager.class);
            if (manager == null) return true;
            NotificationChannel channel = manager.getNotificationChannel(LiveUpdateService.CHANNEL_ID);
            return channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE;
        } catch (RuntimeException unavailable) {
            return true;
        }
    }

    private static boolean startLiveService(Context ctx, Intent intent) {
        boolean queued = LiveUpdateService.updates.enqueue(Build.VERSION.SDK_INT >= Build.VERSION_CODES.O,
            (ticket, foreground) -> {
                intent.putExtra(LiveUpdateService.EXTRA_TICKET, ticket);
                try {
                    if (foreground && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        return ctx.startForegroundService(intent) != null;
                    }
                    return ctx.startService(intent) != null;
                } catch (RuntimeException unavailable) {
                    return false;
                }
            });
        if (queued) return true;
        // A multi-stage demo needs the service. Real work can still post a single card.
        if (!LiveUpdateService.ACTION_UPDATE.equals(intent.getAction())) return false;
        return LiveUpdateService.postDirectNotification(
            ctx, LiveUpdateService.updates.begin(),
            intent.getStringExtra(LiveUpdateService.EXTRA_PHASE),
            intent.getStringExtra(LiveUpdateService.EXTRA_CHIP),
            intent.getStringExtra(LiveUpdateService.EXTRA_TITLE),
            intent.getStringExtra(LiveUpdateService.EXTRA_DETAIL),
            intent.getStringExtra(LiveUpdateService.EXTRA_SESSION_TITLE),
            intent.getStringExtra(LiveUpdateService.EXTRA_MODEL_PROVIDER),
            intent.getStringExtra(LiveUpdateService.EXTRA_MODEL_ID),
            intent.getIntExtra(LiveUpdateService.EXTRA_CONTEXT_PERCENT, -1),
            intent.getStringExtra(LiveUpdateService.EXTRA_ACTIVE_TASK),
            intent.getStringExtra(LiveUpdateService.EXTRA_LIVE_ACTIVITY),
            intent.getStringArrayExtra(LiveUpdateService.EXTRA_TASK_LINES),
            intent.getIntExtra(LiveUpdateService.EXTRA_PROGRESS, -1),
            intent.getIntExtra(LiveUpdateService.EXTRA_TASK_COMPLETED, 0),
            intent.getIntExtra(LiveUpdateService.EXTRA_TASK_TOTAL, 0),
            intent.getLongExtra(LiveUpdateService.EXTRA_STARTED_AT, 0L)
        );
    }

    private static void stopLiveService(Context ctx) {
        // The first intent may still be in Android's queue. Invalidate it
        // before checking whether there is a running service to stop.
        LiveUpdateService.updates.clear();
        if (!LiveUpdateService.serviceRunning) {
            LiveUpdateService.cancelDirect(ctx);
            return;
        }
        try {
            Intent intent = new Intent(ctx, LiveUpdateService.class);
            intent.setAction(LiveUpdateService.ACTION_CLEAR);
            ctx.startService(intent);
        } catch (Throwable ignored) {
            try {
                ctx.stopService(new Intent(ctx, LiveUpdateService.class));
            } catch (Throwable ignored2) {
                /* ignore */
            }
            LiveUpdateService.cancelDirect(ctx);
        }
    }
}
