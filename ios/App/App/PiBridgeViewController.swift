import UIKit
import Capacitor
import CoreImage
import PhotosUI
import UniformTypeIdentifiers
import Vision

/// Custom Capacitor ViewController that registers Pi-Remote's local iOS native plugins
/// (`PiLiveUpdatePlugin`, `PiFileSharePlugin`, `PiQrPhotoPlugin`) and mirrors
/// Android's keyboard/resume viewport hygiene so returning from background never leaves
/// a stale keyboard offset or empty bottom void in WKWebView.
class PiBridgeViewController: CAPBridgeViewController {
    private var fastResyncWorkItem: DispatchWorkItem?
    private var settledResyncWorkItem: DispatchWorkItem?

    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(PiLiveUpdatePlugin())
        bridge?.registerPluginInstance(PiFileSharePlugin())
        bridge?.registerPluginInstance(PiQrPhotoPlugin())
    }

    override open func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        configureWebViewScrollBehavior()
    }

    override open func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        scheduleWebViewViewportResync()
    }

    /// Cleanly dismiss soft keyboard before entering background so WKWebView does not
    /// preserve a stale bottom keyboard gap when the user resumes Pi-Remote.
    func dismissKeyboardForBackground() {
        cancelScheduledResync()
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
        sv.contentInsetAdjustmentBehavior = .never
        sv.bounces = false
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
