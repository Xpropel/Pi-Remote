package com.piremote.app;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.nio.charset.StandardCharsets;

/** Write a download exactly once, then make it visible to the caller. */
final class DownloadFile {
    private static final int MAX_NAME_BYTES = 255;
    private static final int MAX_NAME_CHARS = 160;

    interface Pending {
        OutputStream open() throws IOException;
        boolean publish() throws IOException;
        void discard() throws IOException;
    }

    private final String text;
    private final byte[] bytes;

    private DownloadFile(String text, byte[] bytes) {
        this.text = text;
        this.bytes = bytes;
    }

    static DownloadFile utf8(String text) {
        return new DownloadFile(text, null);
    }

    static DownloadFile binary(byte[] bytes) {
        return new DownloadFile(null, bytes);
    }

    /** Stream text through the encoder without retaining a second full copy. */
    private void writeAndClose(OutputStream stream) throws IOException {
        if (stream == null) throw new IOException("Failed to open output stream");
        if (bytes != null) {
            try (OutputStream out = stream) {
                out.write(bytes);
            }
        } else {
            try (Writer out = new OutputStreamWriter(stream, StandardCharsets.UTF_8)) {
                // Bound temporary character buffers on large exports. The
                // writer carries a split surrogate pair into the next block.
                for (int start = 0; start < text.length(); start += 8192) {
                    out.write(text, start, Math.min(8192, text.length() - start));
                }
            }
        }
    }

    void savePending(Pending entry) throws IOException {
        try {
            writeAndClose(entry.open());
            if (!entry.publish()) throw new IOException("Failed to publish download");
        } catch (IOException | RuntimeException failure) {
            try {
                entry.discard();
            } catch (IOException | RuntimeException cleanup) {
                failure.addSuppressed(cleanup);
            }
            throw failure;
        }
    }

    /** Android 9 and earlier use the app's external downloads directory. */
    File saveIn(File dir, String rawName) throws IOException {
        if (dir == null || (!dir.isDirectory() && !dir.mkdirs() && !dir.isDirectory())) {
            throw new IOException("Download directory unavailable");
        }
        String name = sanitizeFilename(rawName);
        for (int number = 0; ; number++) {
            String next = number == 0 ? name : fit(name, " (" + number + ")");
            File file = new File(dir, next);
            if (!file.createNewFile()) continue;
            try {
                writeAndClose(new FileOutputStream(file));
                return file;
            } catch (IOException | RuntimeException failure) {
                if (!file.delete()) failure.addSuppressed(new IOException("Could not discard partial download"));
                throw failure;
            }
        }
    }

    static String sanitizeFilename(String raw) {
        String base = raw == null ? "" : raw.trim();
        int start = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\')) + 1;
        StringBuilder name = new StringBuilder();
        for (int i = start; i < base.length();) {
            int cp = base.codePointAt(i);
            i += Character.charCount(cp);
            if (name.length() == 0 && (cp == '.' || Character.isWhitespace(cp))) continue;
            if (Character.isISOControl(cp) || Character.getType(cp) == Character.SURROGATE ||
                    "<>:\"/\\|?*".indexOf(cp) >= 0) name.append('_');
            else name.appendCodePoint(cp);
        }
        String cleaned = name.toString().trim();
        return cleaned.isEmpty() ? "download" : fit(cleaned, "");
    }

    // Reserve space for the extension and any collision suffix. A UTF-16
    // substring can split a surrogate pair or exceed the filesystem byte limit.
    private static String fit(String name, String suffix) {
        int dot = name.lastIndexOf('.');
        String extension = dot > 0 && name.length() - dot <= 32 ? name.substring(dot) : "";
        String tail = suffix + extension;
        int available = MAX_NAME_BYTES - tail.getBytes(StandardCharsets.UTF_8).length;
        int remaining = MAX_NAME_CHARS - tail.codePointCount(0, tail.length());
        int end = 0;
        while (end < name.length() - extension.length() && remaining-- > 0) {
            int cp = name.codePointAt(end);
            int bytes = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
            if (bytes > available) break;
            available -= bytes;
            end += Character.charCount(cp);
        }
        return name.substring(0, end).trim() + tail;
    }
}
