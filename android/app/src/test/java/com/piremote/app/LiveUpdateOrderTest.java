package com.piremote.app;

import static com.piremote.app.LiveUpdateOrder.Action.IGNORE;
import static com.piremote.app.LiveUpdateOrder.Action.SHOW;
import static com.piremote.app.LiveUpdateOrder.Action.STOP;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.junit.Test;

/** Pure JVM tests. No Android runtime, permissions or lock screen needed. */
public final class LiveUpdateOrderTest {
    @Test public void deniedPreviewPreservesTheExistingCardAndExpiry() {
        LiveUpdateOrder order = new LiveUpdateOrder();
        String task = order.begin();
        assertEquals(SHOW, order.claim(task));
        List<String> attempts = new ArrayList<>();
        assertFalse(order.enqueue(true, (ticket, foreground) -> {
            attempts.add(ticket);
            return false;
        }));
        assertEquals(2, attempts.size());
        assertEquals(attempts.get(0), attempts.get(1));
        assertEquals(IGNORE, order.claim(attempts.get(0)));
        assertTrue(order.current(task));
        order.ifCurrent(task, order::clear);
        assertEquals(STOP, order.claim(task));
    }

    @Test public void serviceFallbackClaimsExactlyOnce() {
        LiveUpdateOrder order = new LiveUpdateOrder();
        List<String> accepted = new ArrayList<>();
        assertTrue(order.enqueue(true, (ticket, foreground) -> {
            if (foreground) return false;
            accepted.add(ticket);
            return true;
        }));
        assertEquals(1, accepted.size());
        assertEquals(SHOW, order.claim(accepted.get(0)));
        assertEquals(IGNORE, order.claim(accepted.get(0)));
        order.clear();
        assertEquals(STOP, order.claim(accepted.get(0)));
    }

    @Test public void ordinaryServiceOnOldAndroidIsAttemptedOnlyOnce() {
        LiveUpdateOrder order = new LiveUpdateOrder();
        List<Boolean> calls = new ArrayList<>();
        assertFalse(order.enqueue(false, (ticket, foreground) -> {
            calls.add(foreground);
            return false;
        }));
        assertEquals(1, calls.size());
        assertFalse(calls.get(0));
        assertTrue(order.enqueue(true, (ticket, foreground) -> {
            calls.add(foreground);
            return true;
        }));
        assertEquals(2, calls.size());
        assertTrue(calls.get(1));
    }

    @Test public void signOutBeforeServiceCreationInvalidatesPendingIntent() {
        LiveUpdateOrder order = new LiveUpdateOrder();
        String delayed = order.begin();
        order.clear();
        assertEquals(STOP, order.claim(delayed));
        assertFalse(order.current(delayed));
        assertEquals(STOP, order.claim(null));
    }

    @Test public void replacementWinsOverOldDetailsAndDelayedClear() {
        LiveUpdateOrder order = new LiveUpdateOrder();
        String details = order.begin();
        order.clear();
        String progress = order.begin();
        assertEquals(IGNORE, order.claim(null));
        assertEquals(IGNORE, order.claim(details));
        assertEquals(SHOW, order.claim(progress));
        // The direct fallback and service must not post the same update twice.
        assertEquals(IGNORE, order.claim(progress));
        assertEquals(IGNORE, order.claim(null));
        assertTrue(order.current(progress));
        assertFalse(order.current(details));
    }

    @Test public void blockedRefreshCannotRestoreClearedOrReplacedText() throws Exception {
        LiveUpdateOrder order = new LiveUpdateOrder();
        List<String> sent = new ArrayList<>();
        String old = order.begin();
        assertEquals(SHOW, order.claim(old));
        CountDownLatch release = new CountDownLatch(1);
        FutureTask<Void> refresh = new FutureTask<>(() -> {
            assertTrue(release.await(5, TimeUnit.SECONDS));
            order.ifCurrent(old, () -> sent.add("stale"));
            return null;
        });
        new Thread(refresh, "delayed-refresh").start();
        order.clear();
        String fresh = order.begin();
        assertEquals(SHOW, order.claim(fresh));
        order.ifCurrent(fresh, () -> sent.add("status"));
        release.countDown();
        refresh.get(5, TimeUnit.SECONDS);
        assertEquals(1, sent.size());
        assertEquals("status", sent.get(0));
    }

    @Test public void restartedProcessRejectsOldIntentEvenAfterAnotherStart() {
        String old = new LiveUpdateOrder().begin();
        LiveUpdateOrder next = new LiveUpdateOrder();
        assertEquals(STOP, next.claim(old));
        String current = next.begin();
        assertEquals(IGNORE, next.claim(old));
        assertEquals(SHOW, next.claim(current));
    }
}
