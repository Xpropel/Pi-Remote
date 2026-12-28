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

    // Multiples of four keep complete base64 groups in each decoder call.
    private static final int ENCODED_BLOCK = 32 * 1024;
    private static final boolean[] ALPHABET = new boolean[128];
    static {
        String chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        for (int i = 0; i < chars.length(); i++) ALPHABET[chars.charAt(i)] = true;
    }

    interface Decoder {
        byte[] decode(byte[] source, int length);
    }

    private final String data;
    private final Decoder decoder;

    private DownloadFile(String data, Decoder decoder) {
        this.data = data;
        this.decoder = decoder;
    }

    static DownloadFile utf8(String text) {
        return new DownloadFile(text, null);
    }

    static DownloadFile base64(String data, Decoder decoder) {
        return new DownloadFile(data, java.util.Objects.requireNonNull(decoder));
    }

    private void writeAndClose(OutputStream stream) throws IOException {
        if (stream == null) throw new IOException("Failed to open output stream");
        if (decoder != null) {
            try (OutputStream out = stream) {
                writeBinary(out);
            }
        } else {
            try (Writer out = new OutputStreamWriter(stream, StandardCharsets.UTF_8)) {
                // The writer carries a split surrogate pair into the next block.
                for (int start = 0; start < data.length(); start += 8192) {
                    out.write(data, start, Math.min(8192, data.length() - start));
                }
            }
        }
    }

    // Android's DEFAULT decoder silently skips non-alphabet bytes. Accept
    // wrapped lines, but do not publish a shorter or partially decoded file.
    private void writeBinary(OutputStream out) throws IOException {
        byte[] block = new byte[Math.min(ENCODED_BLOCK, data.length())];
        int padding = 0;
        int index = 0;
        while (index < data.length()) {
            int used = 0;
            while (used < block.length && index < data.length()) {
                char c = data.charAt(index++);
                if (c >= ALPHABET.length || !ALPHABET[c]) {
                    if (c == ' ' || c == '\n' || c == '\t' || c == '\r' || c == '\f') continue;
                    if (c != '=' || used == 0 || padding == 2) throw invalidPayload();
                    padding++;
                } else if (padding != 0) {
                    throw invalidPayload();
                }
                block[used++] = (byte) c;
            }
            if (used != 0) writeBlock(out, block, used, padding);
        }
    }

    private void writeBlock(OutputStream out, byte[] block, int used, int padding) throws IOException {
        if (used % 4 == 1 || (padding > 0 && used % 4 != 0)) throw invalidPayload();
        byte[] decoded;
        try {
            decoded = decoder.decode(block, used);
        } catch (IllegalArgumentException error) {
            throw invalidPayload();
        }
        if (decoded.length != used * 3 / 4 - padding) throw invalidPayload();
        out.write(decoded);
    }

    private static IOException invalidPayload() {
        return new IOException("Invalid file payload encoding");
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
