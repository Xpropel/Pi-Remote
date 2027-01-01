package com.piremote.app;

import java.util.regex.Pattern;

/** Formatting shared by Android foreground cards and their direct fallback. */
final class LiveUpdateText {
    private static final Pattern LINE_SPACE = Pattern.compile("[\\p{Cntrl}\\s]+");
    private static final Pattern BODY_SPACE = Pattern.compile("[\\x00-\\x09\\x0B-\\x20\\x7F]+");
    private static final Pattern MODEL_DATE = Pattern.compile("-\\d{4,8}$");
    private static final Pattern HEAD_DIVIDER = Pattern.compile("[-_.\\s]+$");
    private static final Pattern TAIL_DIVIDER = Pattern.compile("^[-_.\\s]+");

    private LiveUpdateText() {}

    // The bridge counts UTF-16 units. When a cut falls between surrogate
    // halves, keep the budget by dropping the entire code point.
    private static String prefix(String text, int end) {
        if (end > 0 && Character.isHighSurrogate(text.charAt(end - 1))) end--;
        return text.substring(0, end);
    }

    private static String fit(String text, int maxLen) {
        if (maxLen <= 0) return "";
        if (text.length() <= maxLen) return text;
        return prefix(text, maxLen - 1).trim() + "…";
    }

    private static String singleLine(String raw) {
        return raw == null ? "" : LINE_SPACE.matcher(raw).replaceAll(" ").trim();
    }

    static String sanitizeCardLine(String raw, String fallback, int maxLen) {
        String text = singleLine(raw);
        return text.isEmpty() ? fallback : fit(text, maxLen);
    }

    static String sanitizeCardMultiline(String raw, String fallback, int maxLen) {
        if (raw == null) return fallback;
        String normalized = raw.replace("\r\n", "\n").replace('\r', '\n');
        String text = BODY_SPACE.matcher(normalized).replaceAll(" ").trim();
        return text.isEmpty() ? fallback : fit(text, maxLen);
    }

    // Retain model speed/version suffixes after removing a trailing date.
    static String compactModelId(String raw, int maxLen) {
        String text = MODEL_DATE.matcher(raw).replaceFirst("");
        if (text.length() <= maxLen || maxLen < 7) return fit(text, maxLen);
        int tailLen = Math.max(4, Math.min(7, (maxLen - 1) / 2));
        int start = text.length() - tailLen;
        if (Character.isLowSurrogate(text.charAt(start))) start++;
        String head = HEAD_DIVIDER.matcher(prefix(text, maxLen - 1 - tailLen)).replaceAll("");
        String tail = TAIL_DIVIDER.matcher(text.substring(start)).replaceAll("");
        if (head.isEmpty() || tail.isEmpty()) return fit(text, maxLen);
        return head + "…" + tail;
    }

    /** Prefer the final filename when a tool's path exceeds the available width. */
    static String ellipsizeMiddlePath(String raw, float maxUnits) {
        String text = singleLine(raw);
        if (visualUnits(text) <= maxUnits) return text;
        int slash = text.lastIndexOf('/');
        if (slash > 3 && slash < text.length() - 2) {
            String tail = text.substring(slash + 1);
            float headBudget = maxUnits - visualUnits(tail) - 3f; // /…/
            if (headBudget >= 3f) {
                String head = visualPrefix(text, headBudget, slash);
                while (head.endsWith("/") || head.endsWith("·") || head.endsWith("-")) {
                    head = head.substring(0, head.length() - 1).trim();
                }
                if (!head.isEmpty()) return head + "/…/" + tail;
            }
        }
        return shortenedLine(text, maxUnits);
    }

    static String ellipsizeVisual(String raw, float maxUnits) {
        String text = singleLine(raw);
        return visualUnits(text) <= maxUnits ? text : shortenedLine(text, maxUnits);
    }

    private static String shortenedLine(String text, float maxUnits) {
        if (maxUnits < 1f) return "";
        if (maxUnits < 2.1f) return "…";
        String head = visualPrefix(text, maxUnits - 2.1f, text.length());
        while (head.endsWith(".") || head.endsWith("·") || head.endsWith("-")) {
            head = head.substring(0, head.length() - 1).trim();
        }
        return head + "...";
    }

    private static String visualPrefix(String text, float budget, int limit) {
        int end = 0;
        float used = 0f;
        while (end < limit) {
            int point = text.codePointAt(end);
            used += charVisualUnits(point);
            if (used > budget) break;
            end += Character.charCount(point);
        }
        return text.substring(0, end).trim();
    }

    private static float visualUnits(String text) {
        float width = 0f;
        for (int i = 0; i < text.length();) {
            int point = text.codePointAt(i);
            width += charVisualUnits(point);
            i += Character.charCount(point);
        }
        return width;
    }

    // Approximate ColorOS card widths in Latin character units.
    private static float charVisualUnits(int c) {
        if (Character.isSupplementaryCodePoint(c)) return 2f;
        if ((c >= 0x2E80 && c <= 0x9FFF) || (c >= 0xAC00 && c <= 0xD7AF)
                || (c >= 0xF900 && c <= 0xFAFF) || (c >= 0xFF00 && c <= 0xFFEF)) return 1.95f;
        if ("ilI1.,:; ·|".indexOf(c) >= 0) return 0.55f;
        if ("WMmw%@".indexOf(c) >= 0) return 1.3f;
        if (c >= 'A' && c <= 'Z') return 1.15f;
        return 1.0f;
    }
}
