package com.piremote.app;

import android.content.Context;
import android.os.Build;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.provider.Settings;
import androidx.annotation.Nullable;
import java.util.Locale;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Crisp hardware linear-motor haptics for Android 10+ (API 29+).
 *
 * Uses `VibrationEffect.createPredefined` (`EFFECT_TICK`, `EFFECT_CLICK`,
 * `EFFECT_HEAVY_CLICK`, `EFFECT_DOUBLE_CLICK`) so X-axis linear motors on modern
 * Android devices deliver sharp tactile ticks instead of long generic waveform buzzes,
 * while strictly honoring Android's system touch-feedback setting.
 */
@CapacitorPlugin(name = "PiHaptics")
public class PiHapticsPlugin extends Plugin {

    @PluginMethod
    public void selection(PluginCall call) {
        triggerSelection();
        call.resolve();
    }

    @PluginMethod
    public void impact(PluginCall call) {
        String style = call.getString("style", "LIGHT");
        triggerImpact(style);
        call.resolve();
    }

    @PluginMethod
    public void notification(PluginCall call) {
        String type = call.getString("type", "SUCCESS");
        triggerNotification(type);
        call.resolve();
    }

    private void triggerSelection() {
        Vibrator vibrator = readyVibrator();
        if (vibrator == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                vibrator.vibrate(VibrationEffect.createPredefined(VibrationEffect.EFFECT_TICK));
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vibrator.vibrate(VibrationEffect.createOneShot(8L, 90));
            } else {
                vibrateLegacy(vibrator, 8L);
            }
        } catch (Throwable ignored) {
            /* ignore restricted or unsupported haptics */
        }
    }

    private void triggerImpact(@Nullable String rawStyle) {
        Vibrator vibrator = readyVibrator();
        if (vibrator == null) return;
        String style = rawStyle == null ? "LIGHT" : rawStyle.trim().toUpperCase(Locale.ROOT);
        boolean heavy = "HEAVY".equals(style) || "MEDIUM".equals(style);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                int effect = heavy ? VibrationEffect.EFFECT_HEAVY_CLICK : VibrationEffect.EFFECT_CLICK;
                vibrator.vibrate(VibrationEffect.createPredefined(effect));
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vibrator.vibrate(VibrationEffect.createOneShot(heavy ? 18L : 12L, heavy ? 170 : 120));
            } else {
                vibrateLegacy(vibrator, heavy ? 18L : 12L);
            }
        } catch (Throwable ignored) {
            /* ignore */
        }
    }

    private void triggerNotification(@Nullable String rawType) {
        Vibrator vibrator = readyVibrator();
        if (vibrator == null) return;
        String type = rawType == null ? "SUCCESS" : rawType.trim().toUpperCase(Locale.ROOT);
        try {
            if ("SUCCESS".equals(type)) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    vibrator.vibrate(VibrationEffect.createPredefined(VibrationEffect.EFFECT_DOUBLE_CLICK));
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    vibrator.vibrate(VibrationEffect.createWaveform(
                        new long[] { 0L, 12L, 42L, 14L },
                        new int[] { 0, 140, 0, 180 },
                        -1
                    ));
                } else {
                    vibrateLegacyPattern(vibrator, new long[] { 0L, 12L, 42L, 14L });
                }
            } else if ("WARNING".equals(type)) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    vibrator.vibrate(VibrationEffect.createWaveform(
                        new long[] { 0L, 14L, 40L, 18L },
                        new int[] { 0, 145, 0, 190 },
                        -1
                    ));
                } else {
                    vibrateLegacyPattern(vibrator, new long[] { 0L, 14L, 40L, 18L });
                }
            } else {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    vibrator.vibrate(VibrationEffect.createWaveform(
                        new long[] { 0L, 18L, 36L, 18L, 36L, 24L },
                        new int[] { 0, 180, 0, 180, 0, 220 },
                        -1
                    ));
                } else {
                    vibrateLegacyPattern(vibrator, new long[] { 0L, 18L, 36L, 18L, 36L, 24L });
                }
            }
        } catch (Throwable ignored) {
            /* ignore */
        }
    }

    @Nullable
    private Vibrator readyVibrator() {
        Context ctx = getContext();
        if (ctx == null || !isSystemHapticsEnabled(ctx)) return null;
        Vibrator vibrator = resolveVibrator(ctx);
        if (vibrator == null || !vibrator.hasVibrator()) return null;
        return vibrator;
    }

    private static boolean isSystemHapticsEnabled(Context ctx) {
        try {
            return Settings.System.getInt(ctx.getContentResolver(), Settings.System.HAPTIC_FEEDBACK_ENABLED, 1) != 0;
        } catch (Throwable ignored) {
            return true;
        }
    }

    @Nullable
    private static Vibrator resolveVibrator(Context ctx) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            VibratorManager vm = (VibratorManager) ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
            return vm != null ? vm.getDefaultVibrator() : null;
        }
        return getLegacyVibrator(ctx);
    }

    @SuppressWarnings("deprecation")
    @Nullable
    private static Vibrator getLegacyVibrator(Context ctx) {
        return (Vibrator) ctx.getSystemService(Context.VIBRATOR_SERVICE);
    }

    @SuppressWarnings("deprecation")
    private static void vibrateLegacy(Vibrator vibrator, long ms) {
        vibrator.vibrate(ms);
    }

    @SuppressWarnings("deprecation")
    private static void vibrateLegacyPattern(Vibrator vibrator, long[] pattern) {
        vibrator.vibrate(pattern, -1);
    }
}
