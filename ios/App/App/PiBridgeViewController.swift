import UIKit
import AVFoundation
import Capacitor
import CoreImage
import PhotosUI
import Speech
import UniformTypeIdentifiers
import Vision

/// Custom Capacitor ViewController that registers Pi-Remote's local iOS native plugins
/// (`PiLiveUpdatePlugin`, `PiFileSharePlugin`, `PiQrPhotoPlugin`, `PiSpeechPlugin`, `PiWindowMetricsPlugin`)
/// and mirrors Android's keyboard/resume viewport hygiene so returning from background never leaves
/// a stale keyboard offset or empty bottom void in WKWebView.
class PiBridgeViewController: CAPBridgeViewController, UIGestureRecognizerDelegate {
    private var fastResyncWorkItem: DispatchWorkItem?
    private var settledResyncWorkItem: DispatchWorkItem?
    private var edgeBackGesture: UIScreenEdgePanGestureRecognizer?
    private var windowMetricsPlugin: PiWindowMetricsPlugin?
    private var lastKeyboardOverlap: CGFloat = 0

    /// Adaptive OLED canvas color matching native iOS & iPadOS App-Grade islands (`#F2F2F7` light / `#000000` dark).
    static let adaptiveCanvasColor: UIColor = UIColor { traits in
        if traits.userInterfaceStyle == .dark {
            return UIColor(red: 0.0, green: 0.0, blue: 0.0, alpha: 1.0)
        }
        return UIColor(red: 242.0 / 255.0, green: 242.0 / 255.0, blue: 247.0 / 255.0, alpha: 1.0)
    }

    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(PiLiveUpdatePlugin())
        bridge?.registerPluginInstance(PiFileSharePlugin())
        bridge?.registerPluginInstance(PiQrPhotoPlugin())
        bridge?.registerPluginInstance(PiSpeechPlugin())
        let metrics = PiWindowMetricsPlugin()
        windowMetricsPlugin = metrics
        bridge?.registerPluginInstance(metrics)
    }

    override open func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.adaptiveCanvasColor
        webView?.backgroundColor = Self.adaptiveCanvasColor
        configureWebViewScrollBehavior()
        installLeftEdgeBackGesture()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleKeyboardWillChangeFrame(_:)),
            name: UIResponder.keyboardWillChangeFrameNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleKeyboardDidHide),
            name: UIResponder.keyboardDidHideNotification,
            object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    override open var canBecomeFirstResponder: Bool {
        return true
    }

    override open var keyCommands: [UIKeyCommand]? {
        let specs: [(input: String, flags: UIKeyModifierFlags, title: String, action: String, priority: Bool)] = [
            ("k", .command, "Command Palette", "palette", false),
            ("n", .command, "New Session", "new-session", false),
            ("b", .command, "Toggle Sidebar", "toggle-sidebar", false),
            ("\\", .command, "Toggle Side Panel", "toggle-pane", false),
            ("1", .command, "Shell Panel", "pane:shell", false),
            ("2", .command, "Terminal Panel", "pane:terminal", false),
            ("3", .command, "Changes Panel", "pane:changes", false),
            ("4", .command, "Files Panel", "pane:file", false),
            (".", .command, "Stop Generation", "stop", true),
            ("[", .command, "Previous Session", "prev-session", true),
            ("]", .command, "Next Session", "next-session", true),
        ]
        return specs.map { spec in
            let cmd = UIKeyCommand(
                input: spec.input,
                modifierFlags: spec.flags,
                action: #selector(handleNativeKeyCommand(_:))
            )
            cmd.discoverabilityTitle = spec.title
            if #available(iOS 15.0, *), spec.priority {
                cmd.wantsPriorityOverSystemBehavior = true
            }
            return cmd
        }
    }

    @objc private func handleNativeKeyCommand(_ command: UIKeyCommand) {
        guard let input = command.input else { return }
        let action: String
        switch input {
        case "k": action = "palette"
        case "n": action = "new-session"
        case "b": action = "toggle-sidebar"
        case "\\": action = "toggle-pane"
        case "1": action = "pane:shell"
        case "2": action = "pane:terminal"
        case "3": action = "pane:changes"
        case "4": action = "pane:file"
        case ".": action = "stop"
        case "[": action = "prev-session"
        case "]": action = "next-session"
        default: return
        }
        let js = "window.dispatchEvent(new CustomEvent('pi:native-shortcut',{detail:{action:'\(action)'}}));"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    override open func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        windowMetricsPlugin?.update(from: view, keyboardInsetBottom: lastKeyboardOverlap, force: true)
        scheduleWebViewViewportResync()
    }

    override open func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        windowMetricsPlugin?.update(from: view, keyboardInsetBottom: lastKeyboardOverlap)
    }

    override open func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        super.viewWillTransition(to: size, with: coordinator)
        coordinator.animate(alongsideTransition: nil) { [weak self] _ in
            guard let self = self else { return }
            self.windowMetricsPlugin?.update(from: self.view, keyboardInsetBottom: self.lastKeyboardOverlap, force: true)
            self.resyncWebViewViewportNow()
        }
    }

    override open func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
        super.traitCollectionDidChange(previousTraitCollection)
        windowMetricsPlugin?.update(from: view, keyboardInsetBottom: lastKeyboardOverlap)
    }

    private func installLeftEdgeBackGesture() {
        guard edgeBackGesture == nil else { return }
        let edge = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(handleLeftEdgeSwipeBack(_:)))
        edge.edges = .left
        edge.cancelsTouchesInView = false
        edge.delegate = self
        view.addGestureRecognizer(edge)
        edgeBackGesture = edge
    }

    public func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        if gestureRecognizer === edgeBackGesture {
            // Only intercept left-edge swipe-back on compact phone / Slide Over widths so iPadOS
            // Split View, Stage Manager, and sidebar gestures never conflict.
            return PiWindowMetricsPlugin.currentFormFactorIsCompact(for: view)
        }
        return true
    }

    public func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        return true
    }

    @objc private func handleLeftEdgeSwipeBack(_ recognizer: UIScreenEdgePanGestureRecognizer) {
        guard recognizer.state == .ended else { return }
        guard PiWindowMetricsPlugin.currentFormFactorIsCompact(for: view) else { return }
        let translation = recognizer.translation(in: view)
        let velocity = recognizer.velocity(in: view)
        let horizontalIntent = translation.x > 0 && abs(translation.x) > abs(translation.y) * 1.15
        guard horizontalIntent && (translation.x >= 52 || velocity.x >= 380) else { return }
        let feedback = UIImpactFeedbackGenerator(style: .light)
        feedback.impactOccurred()
        webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('pi:ios-edge-back'));", completionHandler: nil)
    }

    @objc private func handleKeyboardWillChangeFrame(_ notification: Notification) {
        guard
            let userInfo = notification.userInfo,
            let frameValue = userInfo[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue
        else { return }
        let kbScreenFrame = frameValue.cgRectValue
        let overlap = PiWindowMetricsPlugin.computeKeyboardOverlap(in: view, keyboardScreenFrame: kbScreenFrame)
        lastKeyboardOverlap = overlap
        windowMetricsPlugin?.update(from: view, keyboardInsetBottom: overlap)
    }

    @objc private func handleKeyboardDidHide() {
        lastKeyboardOverlap = 0
        windowMetricsPlugin?.update(from: view, keyboardInsetBottom: 0)
        resetWebViewScrollInsets()
        webView?.evaluateJavaScript("window.dispatchEvent(new Event('resize'));", completionHandler: nil)
    }

    /// Cleanly dismiss soft keyboard before entering background so WKWebView does not
    /// preserve a stale bottom keyboard gap when the user resumes Pi-Remote.
    func dismissKeyboardForBackground() {
        cancelScheduledResync()
        lastKeyboardOverlap = 0
        windowMetricsPlugin?.update(from: view, keyboardInsetBottom: 0)
        view.endEditing(true)
        webView?.endEditing(true)
        resetWebViewScrollInsets()
    }

    /// Re-sync WKWebView layout and scroll insets immediately and after iOS animation
    /// settles (140ms / 350ms), matching Android MainActivity's two-phase resume cadence.
    func scheduleWebViewViewportResync() {
        cancelScheduledResync()
        resyncWebViewViewportNow()

        let fast = DispatchWorkItem { [weak self] in
            self?.resyncWebViewViewportNow()
        }
        let settled = DispatchWorkItem { [weak self] in
            self?.resyncWebViewViewportNow()
        }
        fastResyncWorkItem = fast
        settledResyncWorkItem = settled
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.14, execute: fast)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: settled)
    }

    private func cancelScheduledResync() {
        fastResyncWorkItem?.cancel()
        fastResyncWorkItem = nil
        settledResyncWorkItem?.cancel()
        settledResyncWorkItem = nil
    }

    private func configureWebViewScrollBehavior() {
        guard let sv = webView?.scrollView else { return }
        sv.backgroundColor = Self.adaptiveCanvasColor
        sv.contentInsetAdjustmentBehavior = .never
        sv.bounces = false
        sv.alwaysBounceVertical = false
        sv.alwaysBounceHorizontal = false
        sv.showsVerticalScrollIndicator = false
        sv.showsHorizontalScrollIndicator = false
    }

    private func resetWebViewScrollInsets() {
        guard let wv = webView else { return }
        let sv = wv.scrollView
        if sv.contentInset != .zero {
            sv.contentInset = .zero
        }
        if sv.verticalScrollIndicatorInsets != .zero {
            sv.verticalScrollIndicatorInsets = .zero
        }
        if sv.contentOffset != .zero {
            sv.setContentOffset(.zero, animated: false)
        }
    }

    private func resyncWebViewViewportNow() {
        configureWebViewScrollBehavior()
        resetWebViewScrollInsets()
        if let wv = webView {
            wv.setNeedsLayout()
            wv.layoutIfNeeded()
            wv.evaluateJavaScript("window.dispatchEvent(new Event('resize'));", completionHandler: nil)
        }
    }
}

/// Native iOS file export/share bridge (`UIActivityViewController`).
///
/// iOS WKWebView ignores `<a href="blob:..." download>` clicks under `capacitor://localhost`.
/// Writing the downloaded payload to a sanitized temp file and presenting the system share sheet
/// gives users native Save to Files, AirDrop, Copy, and Open In support for code, Markdown,
/// images, and binary files.
@objc(PiFileSharePlugin)
public class PiFileSharePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PiFileSharePlugin"
    public let jsName = "PiFileShare"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "shareFile", returnType: CAPPluginReturnPromise),
    ]

    @objc func shareFile(_ call: CAPPluginCall) {
        let rawName = call.getString("name") ?? "download"
        let encoding = (call.getString("encoding") ?? "utf8").lowercased()
        guard let payload = call.getString("data") else {
            call.resolve(["ok": false, "error": "Missing file payload"])
            return
        }

        let fileData: Data
        if encoding == "base64" {
            guard let decoded = Data(base64Encoded: payload, options: .ignoreUnknownCharacters) else {
                call.resolve(["ok": false, "error": "Invalid base64 file content"])
                return
            }
            fileData = decoded
        } else {
            fileData = Data(payload.utf8)
        }

        let safeName = sanitizeFilename(rawName)
        let exportDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("PiRemoteExports", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: exportDir, withIntermediateDirectories: true)
            if let existing = try? FileManager.default.contentsOfDirectory(
                at: exportDir,
                includingPropertiesForKeys: [.contentModificationDateKey]
            ) {
                let cutoff = Date().addingTimeInterval(-300)
                for item in existing {
                    let mod = (try? item.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                    if mod < cutoff || item.lastPathComponent == safeName {
                        try? FileManager.default.removeItem(at: item)
                    }
                }
            }
            let fileURL = exportDir.appendingPathComponent(safeName)
            try fileData.write(to: fileURL, options: .atomic)

            DispatchQueue.main.async { [weak self] in
                guard let rootVC = self?.bridge?.viewController else {
                    call.resolve(["ok": false, "error": "No active view controller"])
                    return
                }
                var presenter: UIViewController = rootVC
                while let next = presenter.presentedViewController {
                    presenter = next
                }
                let sheet = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
                if let pop = sheet.popoverPresentationController {
                    pop.sourceView = presenter.view
                    pop.sourceRect = CGRect(
                        x: presenter.view.bounds.midX,
                        y: presenter.view.bounds.midY,
                        width: 1,
                        height: 1
                    )
                    pop.permittedArrowDirections = []
                }
                presenter.present(sheet, animated: true) {
                    call.resolve(["ok": true])
                }
            }
        } catch {
            call.resolve(["ok": false, "error": error.localizedDescription])
        }
    }

    private func sanitizeFilename(_ raw: String) -> String {
        let base = URL(fileURLWithPath: raw.replacingOccurrences(of: "\\", with: "/")).lastPathComponent
        let forbidden = CharacterSet(charactersIn: "<>:\"/\\|?*").union(.controlCharacters)
        let cleaned = base.unicodeScalars.map { forbidden.contains($0) ? "_" : String($0) }.joined()
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty || cleaned == "." || cleaned == ".." {
            return "download"
        }
        return cleaned
    }
}

/// Native iOS photo-library QR code scanner (`PHPickerViewController` + Apple `Vision`).
///
/// Uses iOS 14+'s out-of-process `PHPickerViewController` (zero camera permission and zero full
/// photo-library permission prompt) combined with `VNDetectBarcodesRequest` (.qr) plus a CoreImage
/// `CIColorInvert` fallback so even high-res tall screenshots or dark-mode inverted terminal QR
/// codes decode reliably on the first try.
@objc(PiQrPhotoPlugin)
public class PiQrPhotoPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PiQrPhotoPlugin"
    public let jsName = "PiQrPhoto"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "pickAndScanQr", returnType: CAPPluginReturnPromise),
    ]

    private var activeSession: PickerSession?

    @objc func pickAndScanQr(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self else {
                call.resolve(["ok": false, "error": "Plugin unavailable"])
                return
            }
            guard let rootVC = self.bridge?.viewController else {
                call.resolve(["ok": false, "error": "No active view controller"])
                return
            }

            if let stale = self.activeSession {
                stale.finish(["ok": false, "cancelled": true])
                self.activeSession = nil
            }

            var config = PHPickerConfiguration()
            config.selectionLimit = 1
            config.filter = .images

            let picker = PHPickerViewController(configuration: config)
            let session = PickerSession(call: call) { [weak self] in
                self?.activeSession = nil
            }
            self.activeSession = session
            picker.delegate = session
            picker.presentationController?.delegate = session

            var presenter: UIViewController = rootVC
            while let next = presenter.presentedViewController {
                presenter = next
            }
            presenter.present(picker, animated: true)
        }
    }

    private final class PickerSession: NSObject, PHPickerViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
        private let call: CAPPluginCall
        private let onRelease: () -> Void
        private var finished = false

        init(call: CAPPluginCall, onRelease: @escaping () -> Void) {
            self.call = call
            self.onRelease = onRelease
        }

        func finish(_ payload: [String: Any]) {
            DispatchQueue.main.async {
                guard !self.finished else { return }
                self.finished = true
                self.call.resolve(payload)
                self.onRelease()
            }
        }

        func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
            finish(["ok": false, "cancelled": true])
        }

        func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
            picker.dismiss(animated: true)
            guard let provider = results.first?.itemProvider else {
                finish(["ok": false, "cancelled": true])
                return
            }

            let imageType = UTType.image.identifier
            if provider.hasItemConformingToTypeIdentifier(imageType) {
                provider.loadDataRepresentation(forTypeIdentifier: imageType) { [weak self] data, _ in
                    guard let self else { return }
                    if let data, !data.isEmpty {
                        self.decodeImageData(data)
                        return
                    }
                    self.loadUIImageFallback(from: provider)
                }
            } else {
                loadUIImageFallback(from: provider)
            }
        }

        private func loadUIImageFallback(from provider: NSItemProvider) {
            guard provider.canLoadObject(ofClass: UIImage.self) else {
                finish(["ok": false, "notFound": true])
                return
            }
            provider.loadObject(ofClass: UIImage.self) { [weak self] obj, _ in
                guard let self else { return }
                guard let uiImage = obj as? UIImage else {
                    self.finish(["ok": false, "notFound": true])
                    return
                }
                DispatchQueue.global(qos: .userInitiated).async {
                    if let qr = Self.detectQr(in: uiImage) {
                        self.finish(["ok": true, "text": qr])
                    } else {
                        self.finish(["ok": false, "notFound": true])
                    }
                }
            }
        }

        private func decodeImageData(_ data: Data) {
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let self else { return }
                if let qr = Self.detectQr(in: data) {
                    self.finish(["ok": true, "text": qr])
                } else {
                    self.finish(["ok": false, "notFound": true])
                }
            }
        }

        private static func detectQr(in data: Data) -> String? {
            if let hit = runVisionQr(handler: VNImageRequestHandler(data: data, options: [:])) {
                return hit
            }
            if let ci = CIImage(data: data), let inverted = invertImage(ci) {
                return runVisionQr(handler: VNImageRequestHandler(ciImage: inverted, options: [:]))
            }
            return nil
        }

        private static func detectQr(in image: UIImage) -> String? {
            if let cg = image.cgImage {
                if let hit = runVisionQr(handler: VNImageRequestHandler(cgImage: cg, options: [:])) {
                    return hit
                }
                let ci = CIImage(cgImage: cg)
                if let inverted = invertImage(ci) {
                    return runVisionQr(handler: VNImageRequestHandler(ciImage: inverted, options: [:]))
                }
            }
            if let ci = image.ciImage {
                if let hit = runVisionQr(handler: VNImageRequestHandler(ciImage: ci, options: [:])) {
                    return hit
                }
                if let inverted = invertImage(ci) {
                    return runVisionQr(handler: VNImageRequestHandler(ciImage: inverted, options: [:]))
                }
            }
            return nil
        }

        private static func invertImage(_ ci: CIImage) -> CIImage? {
            guard let filter = CIFilter(name: "CIColorInvert") else { return nil }
            filter.setValue(ci, forKey: kCIInputImageKey)
            return filter.outputImage
        }

        private static func runVisionQr(handler: VNImageRequestHandler) -> String? {
            let request = VNDetectBarcodesRequest()
            request.symbologies = [.qr]
            do {
                try handler.perform([request])
            } catch {
                return nil
            }
            guard let observations = request.results else { return nil }
            for obs in observations {
                if let raw = obs.payloadStringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !raw.isEmpty {
                    return raw
                }
            }
            return nil
        }
    }
}

/// Native iOS real-time speech-to-text plugin (`SFSpeechRecognizer` + `AVAudioEngine`).
///
/// Apple WKWebView does not expose the browser Web Speech API (`webkitSpeechRecognition`).
/// This plugin streams partial & final transcripts plus live normalized RMS microphone amplitude
/// so the Design System v3 Voice Input waveform works natively on iPhone & iPad.
/// Native iOS real-time speech-to-text (`SFSpeechRecognizer` + `AVAudioEngine`) and
/// 16kHz 16-bit mono PCM WAV recorder (`AVAudioRecorder`) for Cloud Relay STT.
///
/// iOS WKWebView does not expose `webkitSpeechRecognition`, and `getUserMedia` under
/// `capacitor://localhost` repeatedly triggers web-origin prompts and WebAudio suspension.
/// Providing both native live recognition and native CoreAudio 16kHz WAV capture gives
/// iPhone users one-time OS TCC mic permission, hardware resampling, live RMS metering,
/// and instant teardown on background or phone-call interruptions.
@objc(PiSpeechPlugin)
public class PiSpeechPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PiSpeechPlugin"
    public let jsName = "PiSpeech"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "abort", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startWavRecording", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopWavRecording", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelWavRecording", returnType: CAPPluginReturnPromise),
    ]

    private let audioEngine = AVAudioEngine()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var recognizer: SFSpeechRecognizer?
    private var sessionToken: Int = 0
    private var lastLevelEmit: TimeInterval = 0

    // Native 16kHz 16-bit mono PCM WAV recorder state (Cloud Relay STT)
    private var wavRecorder: AVAudioRecorder?
    private var wavFileUrl: URL?
    private var wavStartedAt: Date?
    private var wavMeterTimer: Timer?
    private var wavMaxDurationMs: Double = 90_000
    private var wavToken: Int = 0

    public override func load() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleAudioInterruption(_:)),
            name: AVAudioSession.interruptionNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleEnterBackground),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
    }

    deinit {
        let timer = wavMeterTimer
        wavMeterTimer = nil
        if let timer {
            if Thread.isMainThread {
                timer.invalidate()
            } else {
                DispatchQueue.main.async {
                    timer.invalidate()
                }
            }
        }
        NotificationCenter.default.removeObserver(self)
    }

    @objc private func handleAudioInterruption(_ notification: Notification) {
        guard let info = notification.userInfo,
              let typeVal = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeVal),
              type == .began else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.recognitionTask != nil || self.audioEngine.isRunning {
                self.sessionToken += 1
                self.teardown(emitEnd: true)
            }
            if self.wavRecorder != nil {
                self.wavToken += 1
                self.teardownWavRecorder(deleteFile: true)
                self.notifyListeners("wavAutoStop", data: ["ok": false, "error": "interrupted"])
            }
        }
    }

    @objc private func handleEnterBackground() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.recognitionTask != nil || self.audioEngine.isRunning {
                self.sessionToken += 1
                self.teardown(emitEnd: true)
            }
            if self.wavRecorder != nil {
                self.wavToken += 1
                self.teardownWavRecorder(deleteFile: true)
                self.notifyListeners("wavAutoStop", data: ["ok": false, "error": "backgrounded"])
            }
        }
    }

    static func resolveSpeechLocaleIdentifier(_ raw: String?, preferredLanguages: [String] = Locale.preferredLanguages) -> String {
        let explicit = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !explicit.isEmpty {
            return explicit
        }
        for candidate in preferredLanguages {
            let normalized = candidate.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let primary = normalized.split(whereSeparator: { $0 == "-" || $0 == "_" }).first.map(String.init) ?? ""
            switch primary {
            case "zh": return "zh-CN"
            case "ja": return "ja-JP"
            case "ko": return "ko-KR"
            case "es": return "es-ES"
            case "fr": return "fr-FR"
            case "en": return "en-US"
            default: continue
            }
        }
        return "en-US"
    }

    @objc func isAvailable(_ call: CAPPluginCall) {
        let locale = Locale(identifier: Self.resolveSpeechLocaleIdentifier(nil))
        let speechReady = (SFSpeechRecognizer(locale: locale) ?? SFSpeechRecognizer())?.isAvailable ?? false
        call.resolve([
            "available": speechReady,
            "wavRecorder": true,
        ])
    }

    @objc func start(_ call: CAPPluginCall) {
        let lang = call.getString("lang")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        SFSpeechRecognizer.requestAuthorization { [weak self] speechStatus in
            guard let self else {
                call.resolve(["ok": false, "error": "unavailable"])
                return
            }
            guard speechStatus == .authorized else {
                call.resolve(["ok": false, "error": "not-allowed"])
                return
            }
            AVAudioSession.sharedInstance().requestRecordPermission { [weak self] micGranted in
                guard let self else {
                    call.resolve(["ok": false, "error": "unavailable"])
                    return
                }
                guard micGranted else {
                    call.resolve(["ok": false, "error": "not-allowed"])
                    return
                }
                DispatchQueue.main.async {
                    self.beginRecognition(lang: lang, call: call)
                }
            }
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self else {
                call.resolve(["ok": true])
                return
            }
            let activeToken = self.sessionToken
            if self.audioEngine.isRunning {
                self.audioEngine.stop()
                self.audioEngine.inputNode.removeTap(onBus: 0)
            }
            self.recognitionRequest?.endAudio()
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.8) { [weak self] in
                guard let self, self.sessionToken == activeToken, self.recognitionTask != nil else { return }
                self.sessionToken += 1
                self.teardown(emitEnd: true)
            }
            call.resolve(["ok": true])
        }
    }

    @objc func abort(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self else {
                call.resolve(["ok": true])
                return
            }
            self.sessionToken += 1
            self.teardown(emitEnd: true)
            call.resolve(["ok": true])
        }
    }

    // MARK: - Native 16kHz 16-bit Mono PCM WAV Recorder (Cloud Relay STT)

    @objc func startWavRecording(_ call: CAPPluginCall) {
        let maxMs = max(3000.0, min(120_000.0, call.getDouble("maxDurationMs") ?? 90_000.0))
        AVAudioSession.sharedInstance().requestRecordPermission { [weak self] granted in
            guard let self else {
                call.resolve(["ok": false, "error": "unavailable"])
                return
            }
            guard granted else {
                call.resolve(["ok": false, "error": "not-allowed"])
                return
            }
            DispatchQueue.main.async {
                self.beginWavRecording(maxDurationMs: maxMs, call: call)
            }
        }
    }

    @objc func stopWavRecording(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self else {
                call.resolve(["ok": false, "error": "unavailable"])
                return
            }
            self.wavToken += 1
            let result = self.finishWavRecordingPayload()
            call.resolve(result)
        }
    }

    @objc func cancelWavRecording(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self else {
                call.resolve(["ok": true])
                return
            }
            self.wavToken += 1
            self.teardownWavRecorder(deleteFile: true)
            call.resolve(["ok": true])
        }
    }

    private func beginWavRecording(maxDurationMs: Double, call: CAPPluginCall) {
        // Mutual exclusion with live SFSpeechRecognizer
        if recognitionTask != nil || audioEngine.isRunning {
            sessionToken += 1
            teardown(emitEnd: true)
        }
        teardownWavRecorder(deleteFile: true)
        wavToken += 1
        let activeToken = wavToken
        wavMaxDurationMs = maxDurationMs

        let audioSession = AVAudioSession.sharedInstance()
        do {
            try audioSession.setCategory(.playAndRecord, mode: .measurement, options: [.defaultToSpeaker, .allowBluetooth, .duckOthers])
            try audioSession.setActive(true, options: .notifyOthersOnDeactivation)
        } catch {
            call.resolve(["ok": false, "error": "audio-capture"])
            return
        }

        let tmpUrl = FileManager.default.temporaryDirectory
            .appendingPathComponent("pi-stt-\(UUID().uuidString).wav")
        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatLinearPCM),
            AVSampleRateKey: 16000.0,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
            AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
        ]

        do {
            let recorder = try AVAudioRecorder(url: tmpUrl, settings: settings)
            recorder.isMeteringEnabled = true
            guard recorder.prepareToRecord(), recorder.record() else {
                try? FileManager.default.removeItem(at: tmpUrl)
                try? audioSession.setActive(false, options: .notifyOthersOnDeactivation)
                call.resolve(["ok": false, "error": "start_failed"])
                return
            }
            wavRecorder = recorder
            wavFileUrl = tmpUrl
            wavStartedAt = Date()
        } catch {
            try? FileManager.default.removeItem(at: tmpUrl)
            try? audioSession.setActive(false, options: .notifyOthersOnDeactivation)
            call.resolve(["ok": false, "error": "start_failed"])
            return
        }

        let timer = Timer.scheduledTimer(withTimeInterval: 0.08, repeats: true) { [weak self] _ in
            guard let self, self.wavToken == activeToken, let recorder = self.wavRecorder else { return }
            let elapsedMs = max(0.0, Date().timeIntervalSince(self.wavStartedAt ?? Date()) * 1000.0)
            recorder.updateMeters()
            let powerDb = recorder.averagePower(forChannel: 0)
            let linear = powerDb.isFinite ? pow(10.0, Double(powerDb) / 20.0) : 0.0
            let normalized = min(1.0, max(0.0, linear * 2.8))
            self.notifyListeners("wavLevel", data: [
                "level": normalized,
                "durationMs": Int(elapsedMs),
            ])
            if elapsedMs >= self.wavMaxDurationMs {
                self.wavToken += 1
                let payload = self.finishWavRecordingPayload()
                self.notifyListeners("wavAutoStop", data: payload)
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        wavMeterTimer = timer
        call.resolve(["ok": true])
    }

    private func finishWavRecordingPayload() -> [String: Any] {
        guard let recorder = wavRecorder else {
            teardownWavRecorder(deleteFile: true)
            return ["ok": false, "error": "not-recording"]
        }
        let durationMs = Int(max(0.0, Date().timeIntervalSince(wavStartedAt ?? Date()) * 1000.0))
        let fileUrl = wavFileUrl
        recorder.stop()
        teardownWavRecorder(deleteFile: false)

        defer {
            if let url = fileUrl {
                try? FileManager.default.removeItem(at: url)
            }
        }

        guard durationMs >= 250, let url = fileUrl, let data = try? Data(contentsOf: url), data.count > 44 else {
            return ["ok": true, "tooShort": true, "durationMs": durationMs]
        }
        return [
            "ok": true,
            "base64": data.base64EncodedString(),
            "durationMs": durationMs,
            "mimeType": "audio/wav",
        ]
    }

    private func teardownWavRecorder(deleteFile: Bool) {
        wavMeterTimer?.invalidate()
        wavMeterTimer = nil
        if let recorder = wavRecorder {
            if recorder.isRecording {
                recorder.stop()
            }
            wavRecorder = nil
        }
        let url = wavFileUrl
        wavFileUrl = nil
        wavStartedAt = nil
        if deleteFile, let url {
            try? FileManager.default.removeItem(at: url)
        }
        if recognitionTask == nil && !audioEngine.isRunning {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    private func beginRecognition(lang: String, call: CAPPluginCall) {
        if wavRecorder != nil {
            wavToken += 1
            teardownWavRecorder(deleteFile: true)
        }
        teardown(emitEnd: false)
        sessionToken += 1
        let activeToken = sessionToken

        let locale = Locale(identifier: Self.resolveSpeechLocaleIdentifier(lang))
        guard let speechRecognizer = SFSpeechRecognizer(locale: locale) ?? SFSpeechRecognizer(),
              speechRecognizer.isAvailable else {
            call.resolve(["ok": false, "error": "service-not-allowed"])
            return
        }
        recognizer = speechRecognizer

        let audioSession = AVAudioSession.sharedInstance()
        do {
            try audioSession.setCategory(.record, mode: .measurement, options: [.duckOthers])
            try audioSession.setActive(true, options: .notifyOthersOnDeactivation)
        } catch {
            call.resolve(["ok": false, "error": "audio-capture"])
            return
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        recognitionRequest = request

        let inputNode = audioEngine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0 && format.channelCount > 0 else {
            teardown(emitEnd: false)
            call.resolve(["ok": false, "error": "audio-capture"])
            return
        }
        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            request.append(buffer)
            self?.emitAudioLevelIfDue(buffer: buffer, token: activeToken)
        }

        audioEngine.prepare()
        do {
            try audioEngine.start()
        } catch {
            teardown(emitEnd: false)
            call.resolve(["ok": false, "error": "start_failed"])
            return
        }

        recognitionTask = speechRecognizer.recognitionTask(with: request) { [weak self] result, error in
            guard let self else { return }
            DispatchQueue.main.async {
                guard self.sessionToken == activeToken else { return }
                if let result {
                    let text = result.bestTranscription.formattedString
                    self.notifyListeners("result", data: [
                        "text": text,
                        "isFinal": result.isFinal,
                    ])
                    if result.isFinal {
                        self.sessionToken += 1
                        self.teardown(emitEnd: true)
                    }
                    return
                }
                if let error {
                    let nsErr = error as NSError
                    // Code 216 / 203 indicate normal user-initiated cancellation or no speech
                    let code = (nsErr.code == 216 || nsErr.code == 203) ? "no-speech" : "recognition_error"
                    self.notifyListeners("error", data: ["code": code])
                    self.sessionToken += 1
                    self.teardown(emitEnd: true)
                }
            }
        }

        call.resolve(["ok": true])
    }

    private func emitAudioLevelIfDue(buffer: AVAudioPCMBuffer, token: Int) {
        let now = CACurrentMediaTime()
        guard now - lastLevelEmit >= 0.08 else { return }
        lastLevelEmit = now
        guard let ch = buffer.floatChannelData?[0] else { return }
        let frameLength = Int(buffer.frameLength)
        guard frameLength > 0 else { return }
        var sumSq: Float = 0
        for i in 0..<frameLength {
            let s = ch[i]
            sumSq += s * s
        }
        let rms = sqrt(sumSq / Float(frameLength))
        let normalized = min(1.0, max(0.0, Double(rms * 14.0)))
        DispatchQueue.main.async { [weak self] in
            guard let self, self.sessionToken == token else { return }
            self.notifyListeners("level", data: ["level": normalized])
        }
    }

    private func teardown(emitEnd: Bool) {
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        audioEngine.inputNode.removeTap(onBus: 0)
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        if emitEnd {
            notifyListeners("end", data: [:])
        }
    }
}
