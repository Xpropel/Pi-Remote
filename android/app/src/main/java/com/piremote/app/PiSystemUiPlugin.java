package com.piremote.app;

import android.app.Activity;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Synchronizes Android 15/16 edge-to-edge root canvas background and system bar
 * icon appearance (status bar clock/icons + gesture nav bar) with the active
 * in-app light/dark theme, even when it differs from the OS dark-mode setting.
 */
@CapacitorPlugin(name = "PiSystemUi")
public class PiSystemUiPlugin extends Plugin {

    @PluginMethod
    public void setTheme(PluginCall call) {
        String theme = call.getString("theme", "dark");
        boolean dark = !"light".equalsIgnoreCase(theme);
        Activity activity = getActivity();
        if (activity instanceof MainActivity) {
            ((MainActivity) activity).setCanvasTheme(dark);
        }
        call.resolve();
    }
}
