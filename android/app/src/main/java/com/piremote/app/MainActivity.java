package com.piremote.app;

import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.InputMethodManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.PluginHandle;

public class MainActivity extends BridgeActivity {
    private static final int CANVAS_DARK = Color.parseColor("#111111");
    private static final int CANVAS_LIGHT = Color.parseColor("#F5F6F8");
    private Boolean overrideDarkTheme = null;

    private final Runnable resyncInsetsFastRunnable = this::syncSafeInsets;
    private final Runnable resyncInsetsSettledRunnable = this::syncSafeInsets;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(PiLiveUpdatePlugin.class);
        registerPlugin(PiFileSaverPlugin.class);
        registerPlugin(PiSpeechPlugin.class);
        registerPlugin(PiHapticsPlugin.class);
        registerPlugin(PiSystemUiPlugin.class);
        registerPlugin(PiWindowMetricsPlugin.class);
        super.onCreate(savedInstanceState);
        applyAdaptiveCanvasBackground();
        applySafeInsets();
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        applyAdaptiveCanvasBackground();
        notifyWindowMetricsChanged();
    }

    @Override
    public void onStart() {
        super.onStart();
        configureWebView();
    }

    @Override
    public void onResume() {
        super.onResume();
        scheduleInsetResync();
    }

    @Override
    public void onStop() {
        View root = findViewById(android.R.id.content);
        if (root != null) {
            InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
            if (imm != null && root.getWindowToken() != null) {
                imm.hideSoftInputFromWindow(root.getWindowToken(), 0);
            }
            WindowInsetsCompat current = ViewCompat.getRootWindowInsets(root);
            if (current != null) {
                Insets sysBars = current.getInsets(WindowInsetsCompat.Type.systemBars());
                Insets cutout = current.getInsets(WindowInsetsCompat.Type.displayCutout());
                int left = Math.max(sysBars.left, cutout.left);
                int top = Math.max(sysBars.top, cutout.top);
                int right = Math.max(sysBars.right, cutout.right);
                int bottom = Math.max(sysBars.bottom, cutout.bottom);
                if (
                    root.getPaddingLeft() != left
                        || root.getPaddingTop() != top
                        || root.getPaddingRight() != right
                        || root.getPaddingBottom() != bottom
                ) {
                    root.setPadding(left, top, right, bottom);
                    root.requestLayout();
                }
            }
            resetContentChildHeight(root);
        }
        super.onStop();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            scheduleInsetResync();
        }
    }

    @Override
    public void onDestroy() {
        View root = findViewById(android.R.id.content);
        if (root != null) {
            root.removeCallbacks(resyncInsetsFastRunnable);
            root.removeCallbacks(resyncInsetsSettledRunnable);
        }
        super.onDestroy();
    }

    /**
     * Android 15+ enforces edge-to-edge by default; apply systemBars + active IME insets
     * directly onto the root container. Explicitly gate IME bottom inset on
     * `isVisible(Type.ime())` and re-sync on resume/focus so returning from another app
     * after the OS dismissed the soft keyboard never leaves a stale black void at the bottom.
     */
    private void applySafeInsets() {
        View root = findViewById(android.R.id.content);
        if (root == null) return;
        ViewCompat.setOnApplyWindowInsetsListener(root, (view, windowInsets) -> {
            applyInsetsToView(view, windowInsets);
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(root);
    }

    private void applyInsetsToView(View view, WindowInsetsCompat windowInsets) {
        Insets sysBars = windowInsets.getInsets(WindowInsetsCompat.Type.systemBars());
        Insets cutout = windowInsets.getInsets(WindowInsetsCompat.Type.displayCutout());
        int left = Math.max(sysBars.left, cutout.left);
        int top = Math.max(sysBars.top, cutout.top);
        int right = Math.max(sysBars.right, cutout.right);
        boolean imeVisible = windowInsets.isVisible(WindowInsetsCompat.Type.ime());
        Insets ime = imeVisible ? windowInsets.getInsets(WindowInsetsCompat.Type.ime()) : Insets.NONE;
        int bottom = Math.max(sysBars.bottom, Math.max(cutout.bottom, ime.bottom));
        boolean changed = resetContentChildHeight(view);
        if (
            view.getPaddingLeft() != left
                || view.getPaddingTop() != top
                || view.getPaddingRight() != right
                || view.getPaddingBottom() != bottom
        ) {
            view.setPadding(left, top, right, bottom);
            changed = true;
        }
        if (changed) {
            view.requestLayout();
            if (getBridge() != null && getBridge().getWebView() != null) {
                getBridge().getWebView().requestLayout();
            }
        }
        notifyWindowMetricsChanged();
    }

    private void notifyWindowMetricsChanged() {
        try {
            if (getBridge() == null) return;
            PluginHandle handle = getBridge().getPlugin("PiWindowMetrics");
            if (handle != null && handle.getInstance() instanceof PiWindowMetricsPlugin) {
                ((PiWindowMetricsPlugin) handle.getInstance()).scheduleMetricsEmit();
            }
        } catch (Throwable ignored) {
            // Best-effort refresh; plugin also listens to WindowLayoutInfo directly.
        }
    }

    /**
     * Capacitor's Keyboard plugin (`resizeOnFullScreen: true`) mutates the height of
     * `android.R.id.content`'s child `CoordinatorLayout` to a hardcoded pixel value when the IME
     * animates in, and fails to reset it to `MATCH_PARENT` when the OS dismisses the IME while the
     * app is backgrounded — leaving a permanent black void at the bottom upon returning.
     * Because `MainActivity` already applies exact `systemBars` + active `ime` padding on
     * `android.R.id.content`, keeping the child `CoordinatorLayout` at `MATCH_PARENT` prevents the
     * stale pixel height leak completely.
     */
    private boolean resetContentChildHeight(View root) {
        if (!(root instanceof ViewGroup)) return false;
        ViewGroup vg = (ViewGroup) root;
        if (vg.getChildCount() == 0) return false;
        View child = vg.getChildAt(0);
        if (child == null) return false;
        ViewGroup.LayoutParams lp = child.getLayoutParams();
        if (lp != null && lp.height != ViewGroup.LayoutParams.MATCH_PARENT) {
            lp.height = ViewGroup.LayoutParams.MATCH_PARENT;
            child.setLayoutParams(lp);
            child.requestLayout();
            return true;
        }
        return false;
    }

    private void syncSafeInsets() {
        View root = findViewById(android.R.id.content);
        if (root == null) return;
        resetContentChildHeight(root);
        WindowInsetsCompat current = ViewCompat.getRootWindowInsets(root);
        if (current != null) {
            applyInsetsToView(root, current);
        }
        ViewCompat.requestApplyInsets(root);
    }

    private void scheduleInsetResync() {
        View root = findViewById(android.R.id.content);
        if (root == null) return;
        syncSafeInsets();
        root.removeCallbacks(resyncInsetsFastRunnable);
        root.removeCallbacks(resyncInsetsSettledRunnable);
        root.postDelayed(resyncInsetsFastRunnable, 140L);
        root.postDelayed(resyncInsetsSettledRunnable, 350L);
    }

    public void setCanvasTheme(final boolean dark) {
        overrideDarkTheme = dark;
        runOnUiThread(this::applyAdaptiveCanvasBackground);
    }

    private boolean isDarkThemeActive() {
        if (overrideDarkTheme != null) {
            return overrideDarkTheme;
        }
        int nightMask = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return nightMask == Configuration.UI_MODE_NIGHT_YES;
    }

    private int adaptiveCanvasColor() {
        return isDarkThemeActive() ? CANVAS_DARK : CANVAS_LIGHT;
    }

    private void applyAdaptiveCanvasBackground() {
        boolean dark = isDarkThemeActive();
        int bg = dark ? CANVAS_DARK : CANVAS_LIGHT;
        if (getWindow() != null) {
            getWindow().setBackgroundDrawable(new ColorDrawable(bg));
            View decor = getWindow().getDecorView();
            if (decor != null) {
                WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), decor);
                if (controller != null) {
                    controller.setAppearanceLightStatusBars(!dark);
                    controller.setAppearanceLightNavigationBars(!dark);
                }
            }
        }
        View root = findViewById(android.R.id.content);
        if (root != null) {
            root.setBackgroundColor(bg);
        }
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().setBackgroundColor(bg);
        }
    }

    private void configureWebView() {
        if (getBridge() == null) return;
        WebView webView = getBridge().getWebView();
        if (webView == null) return;
        WebSettings settings = webView.getSettings();
        settings.setDomStorageEnabled(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        settings.setMediaPlaybackRequiresUserGesture(false);
        webView.setBackgroundColor(adaptiveCanvasColor());
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        ViewGroup.LayoutParams lp = webView.getLayoutParams();
        if (lp != null && (lp.width != ViewGroup.LayoutParams.MATCH_PARENT || lp.height != ViewGroup.LayoutParams.MATCH_PARENT)) {
            lp.width = ViewGroup.LayoutParams.MATCH_PARENT;
            lp.height = ViewGroup.LayoutParams.MATCH_PARENT;
            webView.setLayoutParams(lp);
        }
    }
}
