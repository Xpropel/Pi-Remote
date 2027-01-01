package com.piremote.app;

import java.util.UUID;

/**
 * Orders requests from the Capacitor thread and delayed Android service
 * intents in the same process. Contains no notification or session data.
 */
final class LiveUpdateOrder {
    enum Action { SHOW, IGNORE, STOP }

    interface ServiceStart {
        boolean start(String ticket, boolean foreground);
    }

    private String latest;
    private boolean claimed;

    /** A rejected preview must not retire a running task or its expiry.
     * The asynchronous service can claim the intent after the enqueue returns. */
    synchronized boolean enqueue(boolean tryForeground, ServiceStart starter) {
        String ticket = UUID.randomUUID().toString();
        boolean queued = tryForeground && starter.start(ticket, true);
        if (!queued && !starter.start(ticket, false)) return false;
        latest = ticket;
        claimed = false;
        return true;
    }

    synchronized String begin() {
        // An intent surviving a process restart cannot match a fresh request.
        latest = UUID.randomUUID().toString();
        claimed = false;
        return latest;
    }

    synchronized void clear() {
        latest = null;
        claimed = false;
    }

    /** A delayed clear must not cancel a newer update. A delayed update
     * after a clear must stop even if the service did not yet exist. */
    synchronized Action claim(String ticket) {
        if (latest == null) return Action.STOP;
        if (claimed || !latest.equals(ticket)) return Action.IGNORE;
        claimed = true;
        return Action.SHOW;
    }

    synchronized boolean current(String ticket) {
        return claimed && latest.equals(ticket);
    }

    /** Recheck after building a card. Serialize only the final handoff
     * to Android against a concurrent permission change or sign-out. */
    synchronized void ifCurrent(String ticket, Runnable send) {
        if (current(ticket)) send.run();
    }
}
