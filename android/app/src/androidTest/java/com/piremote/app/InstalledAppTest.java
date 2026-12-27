package com.piremote.app;

import static org.junit.Assert.*;

import android.content.Context;
import android.content.Intent;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.InputStream;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public final class InstalledAppTest {
    @Test public void installedVariantHasLauncherAndWebEntry() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String id = app.getPackageName();
        assertTrue(id.equals("com.piremote.app") || id.equals("com.piremote.app.parallel"));
        String label = id.endsWith(".parallel") ? "Pi-Remote Parallel" : "Pi-Remote";
        assertEquals(label, app.getApplicationInfo().loadLabel(app.getPackageManager()).toString());
        Intent launcher = app.getPackageManager().getLaunchIntentForPackage(id);
        assertNotNull(launcher);
        assertNotNull(launcher.getComponent());
        assertEquals(MainActivity.class.getName(), launcher.getComponent().getClassName());
        try (InputStream page = app.getAssets().open("public/index.html")) {
            assertTrue(page.read() >= 0);
        }
    }
}
