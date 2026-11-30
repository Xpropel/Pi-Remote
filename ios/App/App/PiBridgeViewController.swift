import UIKit
import Capacitor

/// Custom Capacitor ViewController that registers Pi-Remote's local iOS native plugins
/// (`PiLiveUpdatePlugin` for Dynamic Island & Lock Screen Live Activities) and mirrors
/// Android's keyboard/resume viewport hygiene so returning from background never leaves
/// a stale keyboard offset or empty bottom void in WKWebView.
class PiBridgeViewController: CAPBridgeViewController {
    private var fastResyncWorkItem: DispatchWorkItem?
    private var settledResyncWorkItem: DispatchWorkItem?

    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(PiLiveUpdatePlugin())
        bridge?.registerPluginInstance(PiFileSharePlugin())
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
