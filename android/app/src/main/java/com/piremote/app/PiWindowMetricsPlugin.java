package com.piremote.app;

import android.app.Activity;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Rect;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.DisplayMetrics;
import android.view.View;
import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.util.Consumer;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.window.java.layout.WindowInfoTrackerCallbackAdapter;
import androidx.window.layout.DisplayFeature;
import androidx.window.layout.FoldingFeature;
import androidx.window.layout.WindowInfoTracker;
import androidx.window.layout.WindowLayoutInfo;
import androidx.window.layout.WindowMetrics;
import androidx.window.layout.WindowMetricsCalculator;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.lang.reflect.Field;
import java.util.Collections;
import java.util.List;

/**
 * Pure Java Jetpack WindowManager bridge (`PiWindowMetrics`) for Android phones,
 * tablets, foldables, Surface Duo dual-screen devices, and Samsung DeX windows.
 *
 * Strictly matches `tablet/SHARED-CONTRACT.md` §3:
 *   - Plugin name: `PiWindowMetrics`
 *   - Method: `getMetrics(): Promise<WindowMetricsSnapshot>`
 *   - Event: `windowMetricsChange` (coalesced <= 60Hz, deduplicated)
 *
 * Uses `WindowInfoTrackerCallbackAdapter` to avoid any Kotlin coroutine dependency
 * inside this pure Java Capacitor 7 app.
 */
@CapacitorPlugin(name = "PiWindowMetrics")
public class PiWindowMetricsPlugin extends Plugin {
    private static final String EVENT_CHANGE = "windowMetricsChange";
    private static final String FEATURE_HINGE_ANGLE = "android.hardware.sensor.hinge_angle";
    private static final String FEATURE_PC = "android.hardware.type.pc";
    private static final long THROTTLE_MS = 16L;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Runnable emitRunnable = this::emitIfChanged;

    @Nullable
    private WindowInfoTrackerCallbackAdapter trackerAdapter;
    private boolean listenerRegistered = false;
    private List<FoldingFeature> latestFoldingFeatures = Collections.emptyList();
    private boolean everSawFoldingFeature = false;
    private boolean emitScheduled = false;
    private volatile String lastEmittedJson = "";

    private final Consumer<WindowLayoutInfo> layoutInfoConsumer = layoutInfo -> {
        if (layoutInfo == null) return;
        updateFoldingFeatures(layoutInfo.getDisplayFeatures());
        scheduleMetricsEmit();
    };

    @Override
    public void load() {
        super.load();
        registerWindowLayoutListener();
    }

    @Override
    protected void handleOnStart() {
        super.handleOnStart();
        registerWindowLayoutListener();
        scheduleMetricsEmit();
    }

    @Override
    protected void handleOnStop() {
        unregisterWindowLayoutListener();
        super.handleOnStop();
    }

    @Override
    protected void handleOnDestroy() {
        unregisterWindowLayoutListener();
        mainHandler.removeCallbacks(emitRunnable);
        emitScheduled = false;
        super.handleOnDestroy();
    }

    @PluginMethod
    public void getMetrics(PluginCall call) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            JSObject snapshot = buildSnapshot();
            lastEmittedJson = snapshot.toString();
            call.resolve(snapshot);
            return;
        }
        mainHandler.post(() -> {
            JSObject snapshot = buildSnapshot();
            lastEmittedJson = snapshot.toString();
            call.resolve(snapshot);
        });
    }

    /** Coalesce bursts (fold drag / split resize / IME animation) to <= 60Hz. */
    public void scheduleMetricsEmit() {
        if (emitScheduled) return;
        emitScheduled = true;
        mainHandler.postDelayed(emitRunnable, THROTTLE_MS);
    }

    private void emitIfChanged() {
        emitScheduled = false;
        JSObject snapshot = buildSnapshot();
        String serialized = snapshot.toString();
        if (serialized.equals(lastEmittedJson)) return;
        lastEmittedJson = serialized;
        notifyListeners(EVENT_CHANGE, snapshot);
    }

    private void registerWindowLayoutListener() {
        if (listenerRegistered) return;
        Activity activity = getActivity();
        if (activity == null) return;
        try {
            if (trackerAdapter == null) {
                trackerAdapter = new WindowInfoTrackerCallbackAdapter(WindowInfoTracker.getOrCreate(activity));
            }
            trackerAdapter.addWindowLayoutInfoListener(
                activity,
                ContextCompat.getMainExecutor(activity),
                layoutInfoConsumer
            );
            listenerRegistered = true;
        } catch (Throwable ignored) {
            // Gracefully fall back to flat metrics on older ROMs or stubbed environments.
            listenerRegistered = false;
        }
    }

    private void unregisterWindowLayoutListener() {
        if (!listenerRegistered || trackerAdapter == null) return;
        try {
            trackerAdapter.removeWindowLayoutInfoListener(layoutInfoConsumer);
        } catch (Throwable ignored) {
            // Ignore teardown errors during Activity destroy.
        } finally {
            listenerRegistered = false;
        }
    }

    private void updateFoldingFeatures(@Nullable List<DisplayFeature> features) {
        if (features == null || features.isEmpty()) {
            latestFoldingFeatures = Collections.emptyList();
            return;
        }
        java.util.ArrayList<FoldingFeature> folding = new java.util.ArrayList<>();
        for (DisplayFeature feature : features) {
            if (feature instanceof FoldingFeature) {
                folding.add((FoldingFeature) feature);
                everSawFoldingFeature = true;
            }
        }
        latestFoldingFeatures = folding;
    }

    private JSObject buildSnapshot() {
        Activity activity = getActivity();
        JSObject out = new JSObject();
        out.put("platform", "android");

        if (activity == null) {
            out.put("deviceClass", "phone");
            out.put("width", 0);
            out.put("height", 0);
            out.put("windowMode", "full");
            out.put("foldingFeatures", new JSArray());
            out.put("hardwareKeyboardConnected", false);
            out.put("keyboardInsetBottom", 0);
            return out;
        }

        Configuration config = activity.getResources().getConfiguration();
        DisplayMetrics dm = activity.getResources().getDisplayMetrics();
        float density = (dm != null && dm.density > 0f) ? dm.density : 1f;

        Rect currentBounds = safeCurrentBounds(activity, dm);
        Rect maxBounds = safeMaximumBounds(activity, currentBounds);
        int widthCss = Math.max(0, Math.round(currentBounds.width() / density));
        int heightCss = Math.max(0, Math.round(currentBounds.height() / density));

        JSArray foldingArray = new JSArray();
        List<FoldingFeature> features = latestFoldingFeatures;
        for (FoldingFeature ff : features) {
            Rect b = ff.getBounds();
            if (b == null) continue;
            JSObject bounds = new JSObject();
            bounds.put("x", Math.max(0, Math.round(b.left / density)));
            bounds.put("y", Math.max(0, Math.round(b.top / density)));
            bounds.put("width", Math.max(0, Math.round(b.width() / density)));
            bounds.put("height", Math.max(0, Math.round(b.height() / density)));

            JSObject entry = new JSObject();
            entry.put("bounds", bounds);
            entry.put("isSeparating", ff.isSeparating());
            entry.put(
                "orientation",
                ff.getOrientation() == FoldingFeature.Orientation.VERTICAL ? "vertical" : "horizontal"
            );
            entry.put(
                "state",
                ff.getState() == FoldingFeature.State.HALF_OPENED ? "half-opened" : "flat"
            );
            entry.put(
                "occlusionType",
                ff.getOcclusionType() == FoldingFeature.OcclusionType.FULL ? "full" : "none"
            );
            foldingArray.put(entry);
        }

        out.put("deviceClass", resolveDeviceClass(activity, config, !features.isEmpty()));
        out.put("width", widthCss);
        out.put("height", heightCss);
        out.put("windowMode", resolveWindowMode(activity, config, currentBounds, maxBounds));
        out.put("foldingFeatures", foldingArray);
        out.put("hardwareKeyboardConnected", isHardwareKeyboardConnected(config));
        out.put("keyboardInsetBottom", readKeyboardInsetBottomCss(activity, density));
        return out;
    }

    private Rect safeCurrentBounds(Activity activity, @Nullable DisplayMetrics dm) {
        try {
            WindowMetrics wm = WindowMetricsCalculator.getOrCreate().computeCurrentWindowMetrics(activity);
            if (wm != null && wm.getBounds() != null && !wm.getBounds().isEmpty()) {
                return wm.getBounds();
            }
        } catch (Throwable ignored) {
            // Fall through to DisplayMetrics.
        }
        int w = dm != null ? Math.max(0, dm.widthPixels) : 0;
        int h = dm != null ? Math.max(0, dm.heightPixels) : 0;
        return new Rect(0, 0, w, h);
    }

    private Rect safeMaximumBounds(Activity activity, Rect fallback) {
        try {
            WindowMetrics wm = WindowMetricsCalculator.getOrCreate().computeMaximumWindowMetrics(activity);
            if (wm != null && wm.getBounds() != null && !wm.getBounds().isEmpty()) {
                return wm.getBounds();
            }
        } catch (Throwable ignored) {
            // Fall through to current bounds.
        }
        return fallback;
    }

    private String resolveDeviceClass(Activity activity, Configuration config, boolean hasCurrentFold) {
        if (hasCurrentFold || everSawFoldingFeature || hasSystemFeatureSafe(activity, FEATURE_HINGE_ANGLE)) {
            return "foldable";
        }
        if (config != null && config.smallestScreenWidthDp >= 600) {
            return "tablet";
        }
        return "phone";
    }

    private String resolveWindowMode(Activity activity, Configuration config, Rect current, Rect max) {
        if (isSamsungDexActive(config) || hasSystemFeatureSafe(activity, FEATURE_PC)) {
            return "dex";
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && activity.isInMultiWindowMode()) {
            int maxW = max.width();
            int maxH = max.height();
            boolean significantlyNarrower = maxW > 0 && current.width() < (maxW * 0.92f);
            boolean significantlyShorter = maxH > 0 && current.height() < (maxH * 0.92f);
            if (significantlyNarrower && significantlyShorter) {
                return "freeform";
            }
            return "split";
        }
        return "full";
    }

    private boolean isSamsungDexActive(@Nullable Configuration config) {
        if (config == null) return false;
        try {
            Field enabledField = config.getClass().getField("semDesktopModeEnabled");
            int enabledVal = enabledField.getInt(config);
            int expected = 1;
            try {
                Field constField = config.getClass().getField("SEM_DESKTOP_MODE_ENABLED");
                expected = constField.getInt(null);
            } catch (Throwable ignored) {
                // Default Samsung DeX constant is 1.
            }
            return enabledVal == expected;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private boolean isHardwareKeyboardConnected(@Nullable Configuration config) {
        if (config == null) return false;
        return config.keyboard == Configuration.KEYBOARD_QWERTY
            && config.hardKeyboardHidden == Configuration.HARDKEYBOARDHIDDEN_NO;
    }

    private int readKeyboardInsetBottomCss(Activity activity, float density) {
        try {
            View root = activity.findViewById(android.R.id.content);
            if (root == null) return 0;
            WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(root);
            if (insets == null || !insets.isVisible(WindowInsetsCompat.Type.ime())) {
                return 0;
            }
            Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
            return ime.bottom > 0 ? Math.max(0, Math.round(ime.bottom / density)) : 0;
        } catch (Throwable ignored) {
            return 0;
        }
    }

    private boolean hasSystemFeatureSafe(Activity activity, String feature) {
        try {
            PackageManager pm = activity.getPackageManager();
            return pm != null && pm.hasSystemFeature(feature);
        } catch (Throwable ignored) {
            return false;
        }
    }
}
