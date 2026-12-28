package com.piremote.app;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.database.Cursor;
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
import java.io.IOException;
import java.io.OutputStream;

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
        String safeMime = (mimeType == null || mimeType.trim().isEmpty())
            ? "application/octet-stream"
            : mimeType.trim();

        DownloadFile download;
        if ("base64".equalsIgnoreCase(encoding)) {
            download = DownloadFile.base64(data, (block, length) -> Base64.decode(block, 0, length, Base64.DEFAULT));
        } else if ("utf8".equalsIgnoreCase(encoding)) {
            download = DownloadFile.utf8(data);
        } else {
            call.reject("Invalid file payload encoding");
            return;
        }

        try {
            JSObject res = new JSObject();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                String safeName = DownloadFile.sanitizeFilename(rawName);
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
                download.savePending(new DownloadFile.Pending() {
                    @Override public OutputStream open() throws IOException {
                        return resolver.openOutputStream(uri);
                    }
                    @Override public boolean publish() {
                        ContentValues done = new ContentValues();
                        done.put(MediaStore.Downloads.IS_PENDING, 0);
                        return resolver.update(uri, done, null, null) == 1;
                    }
                    @Override public void discard() {
                        resolver.delete(uri, null, null);
                    }
                });
                // MediaStore can assign a different name if this file exists.
                String savedName = displayName(resolver, uri, safeName);
                res.put("saved", true);
                res.put("displayName", savedName);
                res.put("relativePath", Environment.DIRECTORY_DOWNLOADS + "/" + SUBDIR + "/" + savedName);
                res.put("uri", uri.toString());
                call.resolve(res);
                return;
            }

            File root = getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
            if (root == null) throw new IOException("Download directory unavailable");
            File target = download.saveIn(new File(root, SUBDIR), rawName);
            res.put("saved", true);
            res.put("displayName", target.getName());
            res.put("relativePath", target.getAbsolutePath());
            call.resolve(res);
        } catch (Exception err) {
            call.reject("Failed to save file: " + err.getMessage());
        }
    }

    private static String displayName(ContentResolver resolver, Uri uri, String fallback) {
        try (Cursor cursor = resolver.query(uri, new String[]{MediaStore.MediaColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String name = cursor.getString(0);
                if (name != null && !name.isEmpty()) return name;
            }
        } catch (RuntimeException ignored) {
            // The item is already published. A metadata failure must not trigger a second download.
        }
        return fallback;
    }
}
