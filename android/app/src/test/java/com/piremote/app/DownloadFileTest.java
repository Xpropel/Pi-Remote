package com.piremote.app;

import static org.junit.Assert.*;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Base64;
import java.util.Random;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public final class DownloadFileTest {
    @Rule public final TemporaryFolder folder = new TemporaryFolder();

    private static DownloadFile encoded(String text) {
        // The JDK decoder stands in for android.util.Base64 in the JVM suite.
        return DownloadFile.base64(text, (block, length) ->
            Base64.getDecoder().decode(ByteBuffer.wrap(block, 0, length)).array());
    }

    @Test public void unicodeNamesFitWithoutLosingTheExtension() {
        for (String stem : new String[]{"报".repeat(130), "a".repeat(159) + "📄", "📄".repeat(100), "a".repeat(300)}) {
            String name = DownloadFile.sanitizeFilename(stem + ".jsonl");
            assertTrue(name.endsWith(".jsonl"));
            assertTrue(StandardCharsets.UTF_8.newEncoder().canEncode(name));
            assertTrue(name.getBytes(StandardCharsets.UTF_8).length <= 255);
            assertTrue(name.codePointCount(0, name.length()) <= 160);
        }
        assertEquals("项目📄.csv", DownloadFile.sanitizeFilename("   工作区/项目📄.csv  "));
    }

    @Test public void namesHaveOneVisibleFileComponent() {
        assertEquals("report_.csv", DownloadFile.sanitizeFilename("D:\\notes\\report?.csv"));
        assertEquals("report.txt", DownloadFile.sanitizeFilename("../. .report.txt"));
        assertEquals("download", DownloadFile.sanitizeFilename(".."));
        assertEquals("download", DownloadFile.sanitizeFilename(null));
        assertEquals("a_b.txt", DownloadFile.sanitizeFilename("a\ud83db.txt"));
    }

    @Test public void repeatedLongNamesKeepEveryCopyAndRespectByteLimits() throws Exception {
        String name = "复核".repeat(90) + ".md";
        String body = "文件详情 📄\n".repeat(3000);
        File first = DownloadFile.utf8(body).saveIn(folder.getRoot(), name);
        File second = encoded("AAH/").saveIn(folder.getRoot(), name);
        assertNotEquals(first, second);
        assertTrue(second.getName().endsWith(" (1).md"));
        assertTrue(second.getName().getBytes(StandardCharsets.UTF_8).length <= 255);
        assertEquals(body, new String(Files.readAllBytes(first.toPath()), StandardCharsets.UTF_8));
        assertArrayEquals(new byte[]{0, 1, -1}, Files.readAllBytes(second.toPath()));
    }

    @Test public void concurrentDownloadsReserveDistinctFiles() throws Exception {
        CountDownLatch ready = new CountDownLatch(1);
        FutureTask<File> first = new FutureTask<>(() -> {
            assertTrue(ready.await(5, TimeUnit.SECONDS));
            return DownloadFile.utf8("one").saveIn(folder.getRoot(), "copy.txt");
        });
        new Thread(first, "file-writer").start();
        ready.countDown();
        File second = DownloadFile.utf8("two").saveIn(folder.getRoot(), "copy.txt");
        File saved = first.get(5, TimeUnit.SECONDS);
        assertNotEquals(saved, second);
        assertEquals("one", new String(Files.readAllBytes(saved.toPath()), StandardCharsets.UTF_8));
        assertEquals("two", new String(Files.readAllBytes(second.toPath()), StandardCharsets.UTF_8));
    }

    private static final class Entry implements DownloadFile.Pending {
        final ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        boolean closed;
        boolean noStream;
        boolean closeFails;
        boolean discardFails;
        boolean published = true;
        int largestWrite;
        int publishes;
        int discards;

        @Override public OutputStream open() {
            if (noStream) return null;
            return new java.io.FilterOutputStream(bytes) {
                @Override public void write(byte[] data, int offset, int length) throws IOException {
                    largestWrite = Math.max(largestWrite, length);
                    out.write(data, offset, length);
                }
                @Override public void close() throws IOException {
                    super.close();
                    closed = true;
                    if (closeFails) throw new IOException("close");
                }
            };
        }
        @Override public boolean publish() {
            assertTrue(closed);
            publishes++;
            return published;
        }
        @Override public void discard() throws IOException {
            discards++;
            if (discardFails) throw new IOException("cleanup");
        }
    }

    @Test public void publicationFollowsSuccessfulClose() throws Exception {
        Entry entry = new Entry();
        DownloadFile.utf8("中📝").savePending(entry);
        assertArrayEquals("中📝".getBytes(StandardCharsets.UTF_8), entry.bytes.toByteArray());
        assertEquals(1, entry.publishes);
        assertEquals(0, entry.discards);
    }

    @Test public void missingOutputAndCloseErrorsDiscardThePendingEntryOnce() {
        for (boolean missing : new boolean[]{true, false}) {
            Entry entry = new Entry();
            entry.noStream = missing;
            entry.closeFails = !missing;
            assertThrows(IOException.class, () -> encoded("AQ==").savePending(entry));
            assertEquals(0, entry.publishes);
            assertEquals(1, entry.discards);
        }
    }

    @Test public void failedPublicationDoesNotReportSuccessOrMaskTheFirstFailure() {
        Entry entry = new Entry();
        entry.published = false;
        entry.discardFails = true;
        IOException error = assertThrows(IOException.class, () -> DownloadFile.utf8("data").savePending(entry));
        assertEquals(1, entry.publishes);
        assertEquals(1, entry.discards);
        assertEquals("Failed to publish download", error.getMessage());
        assertEquals("cleanup", error.getSuppressed()[0].getMessage());
    }

    @Test public void largeImagesUseBoundedWrites() throws Exception {
        byte[] image = new byte[5 * 1024 * 1024];
        new Random(8).nextBytes(image);
        String data = Base64.getEncoder().encodeToString(image);
        Entry entry = new Entry();
        encoded(data).savePending(entry);
        assertTrue("largest block " + entry.largestWrite, entry.largestWrite <= 32 * 1024);
        assertArrayEquals(image, entry.bytes.toByteArray());
        assertEquals(1, entry.publishes);
    }

    @Test public void whitespaceAndPaddingAcrossBlocksPreserveEveryByte() throws Exception {
        Random random = new Random(12);
        for (int size : new int[]{0, 1, 2, 3, 24574, 24575, 24576, 24577, 24578, 49153}) {
            byte[] image = new byte[size];
            random.nextBytes(image);
            String body = Base64.getEncoder().encodeToString(image);
            int split = Math.min(body.length(), 32767);
            String wrapped = body.substring(0, split) + " \r\n\t" + body.substring(split) + "\n";
            for (String input : new String[]{body, wrapped, Base64.getEncoder().withoutPadding().encodeToString(image)}) {
                Entry entry = new Entry();
                encoded(input).savePending(entry);
                assertArrayEquals(image, entry.bytes.toByteArray());
                assertTrue(entry.closed);
                assertEquals(1, entry.publishes);
                assertEquals(0, entry.discards);
            }
        }
    }

    @Test public void invalidDataDiscardsEveryPartialOutput() throws Exception {
        String prefix = "AQID".repeat(8192);
        String paddedBoundary = "AQID".repeat(8191) + "AQ==";
        for (String data : new String[]{"!?", "AA=!", "AB=", "QQ==AQID", "A===", "\u0141A==", prefix + "A",
                prefix + "ABCD?", paddedBoundary + "\r\nAQID", paddedBoundary + "="}) {
            Entry entry = new Entry();
            assertThrows(IOException.class, () -> encoded(data).savePending(entry));
            assertTrue(entry.closed);
            assertEquals(0, entry.publishes);
            assertEquals(1, entry.discards);
            assertThrows(IOException.class, () -> encoded(data).saveIn(folder.getRoot(), "preview.png"));
            assertArrayEquals(new String[0], folder.getRoot().list());
        }
    }

    @Test public void aDecoderDroppingBytesCannotPublishAFile() {
        for (boolean shortWrite : new boolean[]{false, true}) {
            Entry entry = new Entry();
            DownloadFile file = DownloadFile.base64("AQID", (block, length) -> {
                if (shortWrite) return new byte[2];
                throw new IllegalArgumentException("bad data");
            });
            assertThrows(IOException.class, () -> file.savePending(entry));
            assertTrue(entry.closed);
            assertEquals(0, entry.publishes);
            assertEquals(1, entry.discards);
        }
    }
}
