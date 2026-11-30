package com.piremote.app;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * Native Android file-download bridge for Capacitor WebView.
 *
 * Android WebView cannot hand off renderer-scoped `blob:` `<a download>` URLs to the system
 * DownloadManager. This plugin writes UTF-8 or base64 file payloads directly into the user's
 * public `Download/Pi-Remote/` folder via MediaStore on Android 10+ (API 29+, zero runtime
 * storage permissions required), with an app-scoped fallback on older Android versions.
 */
@CapacitorPlugin(name = "PiFileSaver")
public class PiFileSaverPlugin extends Plugin {
    private static final String SUBDIR = "Pi-Remote";

    @PluginMethod
    public void saveFile(PluginCall call) {
        String rawName = call.getString("name", "download");
        String mimeType = call.getString("mimeType", "application/octet-stream");
        String encoding = call.getString("encoding", "utf8");
        String data = call.getString("data");

        if (data == null) {
            call.reject("Missing file data");
            return;
        }
        String safeName = sanitizeFilename(rawName);
        String safeMime = (mimeType == null || mimeType.trim().isEmpty())
            ? "application/octet-stream"
            : mimeType.trim();

        byte[] bytes;
        try {
            if ("base64".equalsIgnoreCase(encoding)) {
                String compact = data.replaceAll("\\s+", "");
                bytes = Base64.decode(compact, Base64.DEFAULT);
            } else {
                bytes = data.getBytes(StandardCharsets.UTF_8);
            }
        } catch (IllegalArgumentException err) {
            call.reject("Invalid file payload encoding: " + err.getMessage());
            return;
        }

        try {
            JSObject res = new JSObject();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentResolver resolver = getContext().getContentResolver();
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                values.put(MediaStore.Downloads.MIME_TYPE, safeMime);
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/" + SUBDIR);
                values.put(MediaStore.Downloads.IS_PENDING, 1);

                Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) {
                    call.reject("Failed to create MediaStore download entry");
                    return;
                }
                try (OutputStream out = resolver.openOutputStream(uri)) {
                    if (out == null) {
                        resolver.delete(uri, null, null);
                        call.reject("Failed to open output stream");
                        return;
                    }
                    out.write(bytes);
                    out.flush();
                } catch (Exception writeErr) {
                    resolver.delete(uri, null, null);
                    throw writeErr;
                }
                ContentValues done = new ContentValues();
                done.put(MediaStore.Downloads.IS_PENDING, 0);
                resolver.update(uri, done, null, null);

                res.put("saved", true);
                res.put("displayName", safeName);
                res.put("relativePath", "Download/" + SUBDIR + "/" + safeName);
                res.put("uri", uri.toString());
                call.resolve(res);
                return;
            }

            File dir = new File(getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), SUBDIR);
            if (!dir.exists() && !dir.mkdirs()) {
                call.reject("Failed to create download directory");
                return;
            }
            File target = new File(dir, safeName);
            try (FileOutputStream fos = new FileOutputStream(target)) {
                fos.write(bytes);
                fos.flush();
            }
            res.put("saved", true);
            res.put("displayName", safeName);
            res.put("relativePath", target.getAbsolutePath());
            call.resolve(res);
        } catch (Exception err) {
            call.reject("Failed to save file: " + err.getMessage());
        }
    }

    static String sanitizeFilename(String raw) {
        String base = raw == null ? "" : raw.trim();
        int slash = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'));
        if (slash >= 0) base = base.substring(slash + 1);
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < base.length(); i++) {
            char ch = base.charAt(i);
            if (ch < 32 || "<>:\"/\\|?*".indexOf(ch) >= 0) {
                sb.append('_');
            } else {
                sb.append(ch);
            }
        }
        String cleaned = sb.toString().replaceAll("^\\.+", "").trim();
        if (cleaned.isEmpty()) cleaned = "download";
        if (cleaned.length() > 160) cleaned = cleaned.substring(0, 160);
        return cleaned;
    }
}
