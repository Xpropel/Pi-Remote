package com.piremote.app;

import static com.piremote.app.LiveUpdateText.*;
import static org.junit.Assert.*;

import java.nio.charset.StandardCharsets;
import org.junit.Test;

public final class LiveUpdateTextTest {
    private static void intact(String text) {
        assertEquals(text, new String(text.getBytes(StandardCharsets.UTF_8), StandardCharsets.UTF_8));
    }

    @Test public void visualCutsKeepSupplementaryCharactersTogether() {
        assertEquals("abc...", ellipsizeVisual("abc🧭defgh", 6.2f));
        assertEquals("abc🧭...", ellipsizeVisual("abc🧭defgh", 7.2f));
        assertEquals("🧭", ellipsizeVisual("🧭", 2f));
        assertEquals("abc/…/xyz.txt", ellipsizeMiddlePath("abc🧭xyz/deep/xyz.txt", 13.8f));
        assertEquals("short/path", ellipsizeMiddlePath("short/path", 21f));
    }

    @Test public void singleAndMultiLineLimitsCountUtf16WithoutBreakingPairs() {
        assertEquals("OK…", sanitizeCardLine("OK🧭ABC", "fallback", 4));
        assertEquals("🧭…", sanitizeCardLine("🧭ABC", "", 3));
        assertEquals("…", sanitizeCardMultiline("🧭ABC", "", 1));
        assertEquals("OK…", sanitizeCardMultiline("OK\r\n🧭ABC", "", 5));
        assertEquals("OK\nA…", sanitizeCardMultiline("OK\r\nA🧭BC", "", 6));
        assertEquals("abc def", sanitizeCardLine("  abc\t  \n def ", "", 16));
        assertEquals("abc\ndef", sanitizeCardMultiline("\tabc\r\ndef\u0001", "", 16));
        assertEquals("fallback", sanitizeCardLine("\r\n", "fallback", 20));
        assertEquals("fallback", sanitizeCardMultiline(null, "fallback", 20));
    }

    @Test public void modelBudgetsProtectBothSidesOfAnEllipsis() {
        assertEquals("abcde…flash", compactModelId("abcde🧭-middle-flash", 12));
        assertEquals("abcde…abcd", compactModelId("abcde-middle🧭abcd", 12));
        assertEquals("model", compactModelId("model-20260122", 12));
        assertEquals("deepse…flash", compactModelId("deepseek-v4.1-flash-1214", 12));
        assertEquals("…", compactModelId("🧭model", 1));
        assertEquals("", compactModelId("🧭model", 0));
    }

    @Test public void repeatedCutsStayWellFormedAndBounded() {
        String name = "abc🧭/一二/✅-🧭-📦-fast-🦊/🔜.txt";
        for (int max = 1; max <= name.length(); max++) {
            for (String value : new String[] {
                    sanitizeCardLine(name, "", max), sanitizeCardMultiline(name, "", max),
                    compactModelId(name, max) }) {
                intact(value);
                assertTrue(value.length() <= max);
            }
            intact(ellipsizeMiddlePath(name, max));
            intact(ellipsizeVisual(name, max));
        }
    }
}
