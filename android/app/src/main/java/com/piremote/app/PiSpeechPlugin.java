package com.piremote.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.media.audiofx.AcousticEchoCanceler;
import android.media.audiofx.NoiseSuppressor;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.LocaleList;
import android.os.Looper;
import android.provider.Settings;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.Base64;
import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Native Android speech & audio capture plugin (`PiSpeech`):
 *   1. Real-time system speech recognition (`android.speech.SpeechRecognizer`) fallback.
 *   2. Native hardware 16kHz 16-bit mono PCM WAV recording (`android.media.AudioRecord`) with
 *      hardware NoiseSuppressor / AcousticEchoCanceler and live RMS metering for Relay Cloud STT
 *      (DashScope Qwen3 / DeepSeek ASR / OpenAI Whisper) without WebView getUserMedia glitches.
 */
@CapacitorPlugin(
    name = "PiSpeech",
    permissions = {
        @Permission(strings = { Manifest.permission.RECORD_AUDIO }, alias = "microphone")
    }
)
public class PiSpeechPlugin extends Plugin {
    private static final long LEVEL_EMIT_INTERVAL_MS = 80L;
    private static final long STOP_SAFETY_TIMEOUT_MS = 2200L;
    private static final int WAV_SAMPLE_RATE = 16000;
    private static final long MIN_RECORDING_MS = 250L;
    private static final long DEFAULT_MAX_RECORDING_MS = 90_000L;
    private static final long HARD_MAX_RECORDING_MS = 120_000L;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    @Nullable private SpeechRecognizer recognizer = null;
    @Nullable private Runnable pendingStopTimeout = null;
    private int sessionToken = 0;
    private long lastLevelEmitMs = 0L;
    private boolean active = false;

    private final Object recordLock = new Object();
    private volatile boolean recording = false;
    private int recordToken = 0;
    @Nullable private AudioRecord audioRecord = null;
    @Nullable private NoiseSuppressor noiseSuppressor = null;
    @Nullable private AcousticEchoCanceler echoCanceler = null;
    @Nullable private Thread recordThread = null;
    @Nullable private ByteArrayOutputStream pcmBuffer = null;
    private long recordStartedAtMs = 0L;

    @PluginMethod
    public void isAvailable(PluginCall call) {
        JSObject ret = new JSObject();
        Context ctx = getContext();
        boolean hasMicHardware = ctx != null
            && (ctx.getPackageManager() == null || ctx.getPackageManager().hasSystemFeature(PackageManager.FEATURE_MICROPHONE));
        int minBuf = hasMicHardware
            ? AudioRecord.getMinBufferSize(WAV_SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            : AudioRecord.ERROR_BAD_VALUE;
        ret.put("available", isAnyRecognizerAvailable(ctx));
        ret.put("wavRecorder", hasMicHardware && minBuf > 0);
        call.resolve(ret);
    }

    @PluginMethod
    public void start(PluginCall call) {
        Context ctx = getContext();
        if (!isAnyRecognizerAvailable(ctx)) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", "service-not-allowed");
            call.resolve(ret);
            return;
        }
        if (hasMicPermission(ctx)) {
            String lang = resolveLanguageTag(call.getString("lang"));
            mainHandler.post(() -> beginRecognition(lang, call));
            return;
        }
        requestPermissionForAlias("microphone", call, "onMicPermissionResult");
    }

    @PermissionCallback
    private void onMicPermissionResult(PluginCall call) {
        boolean granted = getPermissionState("microphone") == PermissionState.GRANTED
            || hasMicPermission(getContext());
        if (!granted) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", "not-allowed");
            call.resolve(ret);
            return;
        }
        String lang = resolveLanguageTag(call.getString("lang"));
        mainHandler.post(() -> beginRecognition(lang, call));
    }

    @PluginMethod
    public void stop(PluginCall call) {
        mainHandler.post(() -> {
            final int activeToken = sessionToken;
            if (pendingStopTimeout != null) {
                mainHandler.removeCallbacks(pendingStopTimeout);
                pendingStopTimeout = null;
            }
            if (recognizer != null && active) {
                try {
                    recognizer.stopListening();
                } catch (Throwable ignored) {
                    /* ignore */
                }
                Runnable timeout = () -> {
                    pendingStopTimeout = null;
                    if (sessionToken == activeToken && active) {
                        sessionToken += 1;
                        teardownOnMain(true);
                    }
                };
                pendingStopTimeout = timeout;
                mainHandler.postDelayed(timeout, STOP_SAFETY_TIMEOUT_MS);
            } else {
                teardownOnMain(false);
            }
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void abort(PluginCall call) {
        mainHandler.post(() -> {
            sessionToken += 1;
            teardownOnMain(true);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void startWavRecording(PluginCall call) {
        Context ctx = getContext();
        if (hasMicPermission(ctx)) {
            beginWavRecording(call);
            return;
        }
        requestPermissionForAlias("microphone", call, "onRecordMicPermissionResult");
    }

    @PermissionCallback
    private void onRecordMicPermissionResult(PluginCall call) {
        boolean granted = getPermissionState("microphone") == PermissionState.GRANTED
            || hasMicPermission(getContext());
        if (!granted) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", "not-allowed");
            call.resolve(ret);
            return;
        }
        beginWavRecording(call);
    }

    @PluginMethod
    public void stopWavRecording(PluginCall call) {
        final Thread workerToJoin;
        final ByteArrayOutputStream capturedPcm;
        final long startedAt;
        final boolean wasRecording;
        final int stopToken;
        synchronized (recordLock) {
            wasRecording = recording;
            recording = false;
            recordToken += 1;
            stopToken = recordToken;
            workerToJoin = recordThread;
            recordThread = null;
            capturedPcm = pcmBuffer;
            pcmBuffer = null;
            startedAt = recordStartedAtMs;
            if (audioRecord != null) {
                try {
                    if (audioRecord.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                        audioRecord.stop();
                    }
                } catch (Throwable ignored) {
                    /* ignore stop races */
                }
            }
        }
        if (!wasRecording) {
            releaseAudioHardwareForToken(stopToken);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("tooShort", true);
            ret.put("durationMs", 0);
            call.resolve(ret);
            return;
        }
        new Thread(() -> {
            if (workerToJoin != null) {
                try {
                    workerToJoin.join(700L);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            }
            releaseAudioHardwareForToken(stopToken);
            long durationMs = Math.max(0L, System.currentTimeMillis() - startedAt);
            byte[] pcm = capturedPcm != null ? capturedPcm.toByteArray() : new byte[0];
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("durationMs", durationMs);
            if (durationMs < MIN_RECORDING_MS || pcm.length == 0) {
                ret.put("tooShort", true);
            } else {
                byte[] wav = wrapPcm16AsWav(pcm, WAV_SAMPLE_RATE);
                ret.put("base64", Base64.encodeToString(wav, Base64.NO_WRAP));
                ret.put("mimeType", "audio/wav");
            }
            mainHandler.post(() -> call.resolve(ret));
        }, "PiSpeechWavFinalize").start();
    }

    @PluginMethod
    public void cancelWavRecording(PluginCall call) {
        stopWavRecordingInternal(true);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @SuppressLint("MissingPermission")
    private void beginWavRecording(PluginCall call) {
        // Synchronously release any active SpeechRecognizer before acquiring AudioRecord.
        if (Looper.myLooper() == Looper.getMainLooper()) {
            teardownOnMain(false);
        } else {
            CountDownLatch latch = new CountDownLatch(1);
            mainHandler.post(() -> {
                try {
                    teardownOnMain(false);
                } finally {
                    latch.countDown();
                }
            });
            try {
                latch.await(400L, TimeUnit.MILLISECONDS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
        stopWavRecordingInternal(true);

        Context ctx = getContext();
        if (!hasMicPermission(ctx)) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", "not-allowed");
            call.resolve(ret);
            return;
        }

        int requestedMaxMs = call.getInt("maxDurationMs", (int) DEFAULT_MAX_RECORDING_MS);
        long clampedMaxMs = Math.max(3000L, Math.min(HARD_MAX_RECORDING_MS, requestedMaxMs));
        int minBuf = AudioRecord.getMinBufferSize(
            WAV_SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT
        );
        if (minBuf <= 0) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", "no-device");
            call.resolve(ret);
            return;
        }
        int bufferBytes = Math.max(minBuf * 2, 4096);
        AudioRecord recorder = createBestAudioRecord(bufferBytes);
        if (recorder == null) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", "start_failed");
            call.resolve(ret);
            return;
        }

        NoiseSuppressor ns = null;
        AcousticEchoCanceler aec = null;
        try {
            int audioSessionId = recorder.getAudioSessionId();
            if (NoiseSuppressor.isAvailable()) {
                ns = NoiseSuppressor.create(audioSessionId);
                if (ns != null) ns.setEnabled(true);
            }
            if (AcousticEchoCanceler.isAvailable()) {
                aec = AcousticEchoCanceler.create(audioSessionId);
                if (aec != null) aec.setEnabled(true);
            }
        } catch (Throwable ignored) {
            /* DSP effects are optional */
        }

        try {
            recorder.startRecording();
        } catch (Throwable err) {
            releaseEffects(ns, aec);
            try {
                recorder.release();
            } catch (Throwable ignored) {
                /* ignore */
            }
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", "start_failed");
            call.resolve(ret);
            return;
        }

        final int activeToken;
        final ByteArrayOutputStream out = new ByteArrayOutputStream(WAV_SAMPLE_RATE * 2 * 8);
        final long startedAt = System.currentTimeMillis();
        synchronized (recordLock) {
            recordToken += 1;
            activeToken = recordToken;
            audioRecord = recorder;
            noiseSuppressor = ns;
            echoCanceler = aec;
            pcmBuffer = out;
            recordStartedAtMs = startedAt;
            recording = true;
        }

        final long maxBytes = (WAV_SAMPLE_RATE * 2L * clampedMaxMs) / 1000L;
        Thread worker = new Thread(() -> {
            short[] frame = new short[1024];
            byte[] leBytes = new byte[frame.length * 2];
            long lastEmit = 0L;
            boolean autoStopped = false;
            try {
                while (recording) {
                    int read = recorder.read(frame, 0, frame.length);
                    if (read <= 0) {
                        if (!recording) break;
                        continue;
                    }
                    double sumSq = 0.0;
                    for (int i = 0; i < read; i++) {
                        short s = frame[i];
                        leBytes[i * 2] = (byte) (s & 0xFF);
                        leBytes[i * 2 + 1] = (byte) ((s >>> 8) & 0xFF);
                        double norm = s / 32768.0;
                        sumSq += norm * norm;
                    }
                    synchronized (recordLock) {
                        if (!recording || recordToken != activeToken || pcmBuffer != out) break;
                        out.write(leBytes, 0, read * 2);
                    }
                    long now = System.currentTimeMillis();
                    long elapsed = Math.max(0L, now - startedAt);
                    if (now - lastEmit >= 70L) {
                        lastEmit = now;
                        double rms = Math.sqrt(sumSq / read);
                        double level = Math.max(0.0, Math.min(1.0, rms * 5.5));
                        JSObject ev = new JSObject();
                        ev.put("level", level);
                        ev.put("durationMs", elapsed);
                        mainHandler.post(() -> {
                            if (recording && recordToken == activeToken) {
                                notifyListeners("wavLevel", ev);
                            }
                        });
                    }
                    if (elapsed >= clampedMaxMs || out.size() >= maxBytes) {
                        autoStopped = true;
                        break;
                    }
                }
            } catch (Throwable ignored) {
                /* stopped externally or audio interrupted */
            }
            if (autoStopped) {
                boolean emitNow = false;
                int autoStopToken = -1;
                byte[] pcm = new byte[0];
                synchronized (recordLock) {
                    if (recording && recordToken == activeToken) {
                        recording = false;
                        recordToken += 1;
                        autoStopToken = recordToken;
                        recordThread = null;
                        pcm = out.toByteArray();
                        pcmBuffer = null;
                        emitNow = true;
                    }
                }
                if (emitNow) {
                    releaseAudioHardwareForToken(autoStopToken);
                    long durationMs = Math.max(0L, System.currentTimeMillis() - startedAt);
                    JSObject ev = new JSObject();
                    ev.put("ok", true);
                    ev.put("durationMs", durationMs);
                    if (durationMs < MIN_RECORDING_MS || pcm.length == 0) {
                        ev.put("tooShort", true);
                    } else {
                        byte[] wav = wrapPcm16AsWav(pcm, WAV_SAMPLE_RATE);
                        ev.put("base64", Base64.encodeToString(wav, Base64.NO_WRAP));
                        ev.put("mimeType", "audio/wav");
                    }
                    mainHandler.post(() -> notifyListeners("wavAutoStop", ev));
                }
            }
        }, "PiSpeechWavRecorder");
        synchronized (recordLock) {
            recordThread = worker;
        }
        worker.start();

        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("sampleRate", WAV_SAMPLE_RATE);
        call.resolve(ret);
    }

    @SuppressLint("MissingPermission")
    @Nullable
    private static AudioRecord createBestAudioRecord(int bufferBytes) {
        int[] sources = new int[] {
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            MediaRecorder.AudioSource.MIC
        };
        for (int src : sources) {
            AudioRecord candidate = null;
            try {
                candidate = new AudioRecord(
                    src,
                    WAV_SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufferBytes
                );
                if (candidate.getState() == AudioRecord.STATE_INITIALIZED) {
                    return candidate;
                }
                candidate.release();
            } catch (Throwable ignored) {
                if (candidate != null) {
                    try {
                        candidate.release();
                    } catch (Throwable ignored2) {
                        /* ignore */
                    }
                }
            }
        }
        return null;
    }

    private void stopWavRecordingInternal(boolean discard) {
        Thread workerToJoin;
        synchronized (recordLock) {
            recording = false;
            recordToken += 1;
            workerToJoin = recordThread;
            recordThread = null;
            if (discard) {
                pcmBuffer = null;
            }
            if (audioRecord != null) {
                try {
                    if (audioRecord.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                        audioRecord.stop();
                    }
                } catch (Throwable ignored) {
                    /* ignore */
                }
            }
        }
        if (workerToJoin != null && workerToJoin != Thread.currentThread()) {
            try {
                workerToJoin.join(350L);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
        releaseAudioHardware();
    }

    private void releaseAudioHardwareForToken(int expectedToken) {
        AudioRecord rec;
        NoiseSuppressor ns;
        AcousticEchoCanceler aec;
        synchronized (recordLock) {
            if (recordToken != expectedToken) return;
            rec = audioRecord;
            ns = noiseSuppressor;
            aec = echoCanceler;
            audioRecord = null;
            noiseSuppressor = null;
            echoCanceler = null;
        }
        releaseEffects(ns, aec);
        if (rec != null) {
            try {
                if (rec.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                    rec.stop();
                }
            } catch (Throwable ignored) {
                /* ignore */
            }
            try {
                rec.release();
            } catch (Throwable ignored) {
                /* ignore */
            }
        }
    }

    private void releaseAudioHardware() {
        AudioRecord rec;
        NoiseSuppressor ns;
        AcousticEchoCanceler aec;
        synchronized (recordLock) {
            rec = audioRecord;
            ns = noiseSuppressor;
            aec = echoCanceler;
            audioRecord = null;
            noiseSuppressor = null;
            echoCanceler = null;
        }
        releaseEffects(ns, aec);
        if (rec != null) {
            try {
                if (rec.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                    rec.stop();
                }
            } catch (Throwable ignored) {
                /* ignore */
            }
            try {
                rec.release();
            } catch (Throwable ignored) {
                /* ignore */
            }
        }
    }

    private static void releaseEffects(@Nullable NoiseSuppressor ns, @Nullable AcousticEchoCanceler aec) {
        if (ns != null) {
            try {
                ns.release();
            } catch (Throwable ignored) {
                /* ignore */
            }
        }
        if (aec != null) {
            try {
                aec.release();
            } catch (Throwable ignored) {
                /* ignore */
            }
        }
    }

    /** Wrap raw 16-bit mono little-endian PCM bytes in a standard 44-byte RIFF/WAVE header. */
    static byte[] wrapPcm16AsWav(byte[] pcm, int sampleRate) {
        int dataLen = pcm.length;
        int totalLen = 44 + dataLen;
        byte[] wav = new byte[totalLen];
        int byteRate = sampleRate * 2;
        int riffChunkSize = 36 + dataLen;
        wav[0] = 'R'; wav[1] = 'I'; wav[2] = 'F'; wav[3] = 'F';
        wav[4] = (byte) (riffChunkSize & 0xFF);
        wav[5] = (byte) ((riffChunkSize >>> 8) & 0xFF);
        wav[6] = (byte) ((riffChunkSize >>> 16) & 0xFF);
        wav[7] = (byte) ((riffChunkSize >>> 24) & 0xFF);
        wav[8] = 'W'; wav[9] = 'A'; wav[10] = 'V'; wav[11] = 'E';
        wav[12] = 'f'; wav[13] = 'm'; wav[14] = 't'; wav[15] = ' ';
        wav[16] = 16; wav[17] = 0; wav[18] = 0; wav[19] = 0; // PCM chunk size
        wav[20] = 1; wav[21] = 0; // PCM format
        wav[22] = 1; wav[23] = 0; // mono
        wav[24] = (byte) (sampleRate & 0xFF);
        wav[25] = (byte) ((sampleRate >>> 8) & 0xFF);
        wav[26] = (byte) ((sampleRate >>> 16) & 0xFF);
        wav[27] = (byte) ((sampleRate >>> 24) & 0xFF);
        wav[28] = (byte) (byteRate & 0xFF);
        wav[29] = (byte) ((byteRate >>> 8) & 0xFF);
        wav[30] = (byte) ((byteRate >>> 16) & 0xFF);
        wav[31] = (byte) ((byteRate >>> 24) & 0xFF);
        wav[32] = 2; wav[33] = 0; // blockAlign
        wav[34] = 16; wav[35] = 0; // bitsPerSample
        wav[36] = 'd'; wav[37] = 'a'; wav[38] = 't'; wav[39] = 'a';
        wav[40] = (byte) (dataLen & 0xFF);
        wav[41] = (byte) ((dataLen >>> 8) & 0xFF);
        wav[42] = (byte) ((dataLen >>> 16) & 0xFF);
        wav[43] = (byte) ((dataLen >>> 24) & 0xFF);
        System.arraycopy(pcm, 0, wav, 44, dataLen);
        return wav;
    }

    @Override
    protected void handleOnDestroy() {
        stopWavRecordingInternal(true);
        if (Looper.myLooper() == Looper.getMainLooper()) {
            sessionToken += 1;
            teardownOnMain(false);
        } else {
            mainHandler.post(() -> {
                sessionToken += 1;
                teardownOnMain(false);
            });
        }
        super.handleOnDestroy();
    }

    private void beginRecognition(@Nullable String rawLang, PluginCall call) {
        teardownOnMain(false);
        sessionToken += 1;
        final int activeToken = sessionToken;
        lastLevelEmitMs = 0L;

        Context ctx = getContext();
        if (ctx == null) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", "service-not-allowed");
            call.resolve(ret);
            return;
        }
        SpeechRecognizer nextRecognizer = createBestRecognizer(ctx);
        if (nextRecognizer == null) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", "service-not-allowed");
            call.resolve(ret);
            return;
        }

        String locale = resolveLanguageTag(rawLang);
        recognizer = nextRecognizer;
        active = true;

        nextRecognizer.setRecognitionListener(new RecognitionListener() {
            @Override
            public void onReadyForSpeech(Bundle params) {
                /* ready */
            }

            @Override
            public void onBeginningOfSpeech() {
                /* speaking started */
            }

            @Override
            public void onRmsChanged(float rmsdB) {
                if (sessionToken != activeToken || !active) return;
                long now = System.currentTimeMillis();
                if (now - lastLevelEmitMs < LEVEL_EMIT_INTERVAL_MS) return;
                lastLevelEmitMs = now;
                // Android SpeechRecognizer typically reports rmsdB in roughly [-2, 10]
                double normalized = Math.max(0.0, Math.min(1.0, (rmsdB + 2.0) / 12.0));
                JSObject data = new JSObject();
                data.put("level", normalized);
                notifyListeners("level", data);
            }

            @Override
            public void onBufferReceived(byte[] buffer) {
                /* unused */
            }

            @Override
            public void onEndOfSpeech() {
                /* waiting for final results */
            }

            @Override
            public void onError(int error) {
                if (sessionToken != activeToken) return;
                String code = mapErrorCode(error);
                JSObject err = new JSObject();
                err.put("code", code);
                notifyListeners("error", err);
                sessionToken += 1;
                teardownOnMain(true);
            }

            @Override
            public void onResults(Bundle results) {
                if (sessionToken != activeToken) return;
                String text = extractBestTranscript(results);
                if (!text.isEmpty()) {
                    JSObject data = new JSObject();
                    data.put("text", text);
                    data.put("isFinal", true);
                    notifyListeners("result", data);
                }
                sessionToken += 1;
                teardownOnMain(true);
            }

            @Override
            public void onPartialResults(Bundle partialResults) {
                if (sessionToken != activeToken || !active) return;
                String text = extractBestTranscript(partialResults);
                if (!text.isEmpty()) {
                    JSObject data = new JSObject();
                    data.put("text", text);
                    data.put("isFinal", false);
                    notifyListeners("result", data);
                }
            }

            @Override
            public void onEvent(int eventType, Bundle params) {
                /* unused */
            }
        });

        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, locale);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, locale);
        intent.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, ctx.getPackageName());

        try {
            nextRecognizer.startListening(intent);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Throwable err) {
            teardownOnMain(false);
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", "start_failed");
            call.resolve(ret);
        }
    }

    private void teardownOnMain(boolean emitEnd) {
        active = false;
        if (pendingStopTimeout != null) {
            mainHandler.removeCallbacks(pendingStopTimeout);
            pendingStopTimeout = null;
        }
        if (recognizer != null) {
            try {
                recognizer.cancel();
            } catch (Throwable ignored) {
                /* ignore */
            }
            try {
                recognizer.destroy();
            } catch (Throwable ignored) {
                /* ignore */
            }
            recognizer = null;
        }
        if (emitEnd) {
            notifyListeners("end", new JSObject());
        }
    }

    static String resolveLanguageTag(@Nullable String rawLang) {
        if (rawLang != null) {
            String trimmed = rawLang.trim();
            if (!trimmed.isEmpty()) {
                return trimmed;
            }
        }
        return defaultLocaleTag();
    }

    @Nullable
    static String matchLocaleTag(@Nullable Locale locale) {
        if (locale == null) return null;
        String lang = locale.getLanguage();
        if (lang == null || lang.isEmpty()) return null;
        String lower = lang.toLowerCase(Locale.ROOT);
        int sep = -1;
        for (int i = 0; i < lower.length(); i++) {
            char c = lower.charAt(i);
            if (c == '-' || c == '_') {
                sep = i;
                break;
            }
        }
        String primary = sep >= 0 ? lower.substring(0, sep) : lower;
        if (primary.equals("zh")) return "zh-CN";
        if (primary.equals("ja")) return "ja-JP";
        if (primary.equals("ko")) return "ko-KR";
        if (primary.equals("es")) return "es-ES";
        if (primary.equals("fr")) return "fr-FR";
        if (primary.equals("en")) return "en-US";
        return null;
    }

    static String defaultLocaleTag() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            LocaleList list = LocaleList.getDefault();
            if (list != null) {
                for (int i = 0; i < list.size(); i++) {
                    String matched = matchLocaleTag(list.get(i));
                    if (matched != null) return matched;
                }
            }
        }
        String matched = matchLocaleTag(Locale.getDefault());
        return matched != null ? matched : "en-US";
    }

    private static boolean hasMicPermission(@Nullable Context ctx) {
        if (ctx == null) return false;
        return ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO)
            == PackageManager.PERMISSION_GRANTED;
    }

    private static boolean hasSelectedRecognitionService(Context ctx) {
        try {
            String selected = Settings.Secure.getString(ctx.getContentResolver(), "voice_recognition_service");
            return selected != null && !selected.trim().isEmpty();
        } catch (Throwable ignored) {
            return true;
        }
    }

    private static boolean isAnyRecognizerAvailable(@Nullable Context ctx) {
        if (ctx == null) return false;
        if (hasSelectedRecognitionService(ctx)) {
            try {
                if (SpeechRecognizer.isRecognitionAvailable(ctx)) return true;
            } catch (Throwable ignored) {
                /* ignore */
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            try {
                if (SpeechRecognizer.isOnDeviceRecognitionAvailable(ctx)) return true;
            } catch (Throwable ignored) {
                /* ignore */
            }
        }
        return false;
    }

    @Nullable
    private static SpeechRecognizer createBestRecognizer(@Nullable Context ctx) {
        if (ctx == null) return null;
        if (hasSelectedRecognitionService(ctx)) {
            try {
                if (SpeechRecognizer.isRecognitionAvailable(ctx)) {
                    return SpeechRecognizer.createSpeechRecognizer(ctx);
                }
            } catch (Throwable ignored) {
                /* fall through */
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            try {
                if (SpeechRecognizer.isOnDeviceRecognitionAvailable(ctx)) {
                    return SpeechRecognizer.createOnDeviceSpeechRecognizer(ctx);
                }
            } catch (Throwable ignored) {
                /* ignore */
            }
        }
        return null;
    }

    private static String extractBestTranscript(@Nullable Bundle bundle) {
        if (bundle == null) return "";
        ArrayList<String> matches = bundle.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        if (matches == null || matches.isEmpty()) return "";
        String first = matches.get(0);
        return first == null ? "" : first.trim();
    }

    private static String mapErrorCode(int error) {
        switch (error) {
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:
                return "not-allowed";
            case SpeechRecognizer.ERROR_NO_MATCH:
            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT:
                return "no-speech";
            case SpeechRecognizer.ERROR_AUDIO:
                return "audio-capture";
            case SpeechRecognizer.ERROR_NETWORK:
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
                return "network";
            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY:
                return "busy";
            case SpeechRecognizer.ERROR_SERVER:
            case SpeechRecognizer.ERROR_CLIENT:
                return "recognition_error";
            default:
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                    && (error == SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED
                        || error == SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE)) {
                    return "language-not-supported";
                }
                return "recognition_error";
        }
    }
}
