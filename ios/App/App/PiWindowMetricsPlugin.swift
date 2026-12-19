import UIKit
import Capacitor
import GameController

/// Native iOS/iPadOS window metrics plugin implementing `tablet/SHARED-CONTRACT.md`.
///
/// Reports logical window bounds (`view.bounds`, never `UIScreen.main.bounds`),
/// iPadOS multitasking mode (`full` / `split` / `slide-over` / `stage-manager`),
/// external hardware keyboard presence via `GCKeyboard`, and exact split/floating
/// keyboard overlap computed via `view.convert(kbFrame, from: nil)`.
@objc(PiWindowMetricsPlugin)
public class PiWindowMetricsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PiWindowMetricsPlugin"
    public let jsName = "PiWindowMetrics"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getMetrics", returnType: CAPPluginReturnPromise),
    ]

    private static let minEmitInterval: TimeInterval = 1.0 / 60.0
    private var lastEmitTime: TimeInterval = 0
    private var pendingEmitWorkItem: DispatchWorkItem?
    private var currentKeyboardInset: CGFloat = 0
    private var hardwareKeyboardConnected: Bool = false
    private var lastPayloadSignature: String = ""

    override public func load() {
        super.load()
        hardwareKeyboardConnected = Self.detectHardwareKeyboard()
        let nc = NotificationCenter.default
        if #available(iOS 14.0, *) {
            nc.addObserver(
                self,
                selector: #selector(handleHardwareKeyboardChange),
                name: NSNotification.Name.GCKeyboardDidConnect,
                object: nil
            )
            nc.addObserver(
                self,
                selector: #selector(handleHardwareKeyboardChange),
                name: NSNotification.Name.GCKeyboardDidDisconnect,
                object: nil
            )
        }
    }

    deinit {
        pendingEmitWorkItem?.cancel()
        NotificationCenter.default.removeObserver(self)
    }

    @objc func getMetrics(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.reject("Plugin deallocated")
                return
            }
            guard let view = self.bridge?.viewController?.view else {
                call.resolve(self.fallbackPayload())
                return
            }
            call.resolve(self.buildPayload(from: view))
        }
    }

    /// Triggered by `PiBridgeViewController` on layout, rotation, trait, and keyboard frame changes.
    func update(from view: UIView, keyboardInsetBottom: CGFloat? = nil, force: Bool = false) {
        if let inset = keyboardInsetBottom {
            currentKeyboardInset = max(0, inset)
        }
        let payload = buildPayload(from: view)
        let signature = Self.signatureOf(payload)
        if !force && signature == lastPayloadSignature {
            return
        }
        lastPayloadSignature = signature
        emitThrottled(payload)
    }

    static func currentFormFactorIsCompact(for view: UIView) -> Bool {
        return view.bounds.width < 700.0
    }

    static func computeKeyboardOverlap(in view: UIView, keyboardScreenFrame: CGRect) -> CGFloat {
        let kbInView = view.convert(keyboardScreenFrame, from: nil)
        let overlap = view.bounds.intersection(kbInView)
        if overlap.isNull || overlap.height < 1.0 {
            return 0.0
        }
        return overlap.height.rounded()
    }

    static func inferWindowMode(for view: UIView) -> String {
        let isPad = view.traitCollection.userInterfaceIdiom == .pad
        guard isPad else {
            return "full"
        }
        let winSize = view.bounds.size
        guard let screenBounds = view.window?.windowScene?.screen.bounds ?? view.window?.screen.bounds else {
            return "full"
        }
        let screenW = screenBounds.width
        let screenH = screenBounds.height
        let w = winSize.width
        let h = winSize.height
        if abs(w - screenW) < 2.0 && abs(h - screenH) < 2.0 {
            return "full"
        }
        if w <= 375.0 && h >= screenH * 0.7 {
            return "slide-over"
        }
        if h >= screenH * 0.92 && w < screenW {
            return "split"
        }
        return "stage-manager"
    }

    private static func detectHardwareKeyboard() -> Bool {
        if #available(iOS 14.0, *) {
            return GCKeyboard.coalesced != nil
        }
        return false
    }

    @objc private func handleHardwareKeyboardChange() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.hardwareKeyboardConnected = Self.detectHardwareKeyboard()
            guard let view = self.bridge?.viewController?.view else { return }
            self.update(from: view, force: true)
        }
    }

    private func buildPayload(from view: UIView) -> [String: Any] {
        let isPad = view.traitCollection.userInterfaceIdiom == .pad
        let w = max(0, Int(view.bounds.width.rounded()))
        let h = max(0, Int(view.bounds.height.rounded()))
        return [
            "platform": "ios",
            "deviceClass": isPad ? "tablet" : "phone",
            "width": w,
            "height": h,
            "windowMode": Self.inferWindowMode(for: view),
            "foldingFeatures": [],
            "hardwareKeyboardConnected": hardwareKeyboardConnected,
            "keyboardInsetBottom": max(0, Int(currentKeyboardInset.rounded())),
        ]
    }

    private func fallbackPayload() -> [String: Any] {
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        return [
            "platform": "ios",
            "deviceClass": isPad ? "tablet" : "phone",
            "width": 0,
            "height": 0,
            "windowMode": "full",
            "foldingFeatures": [],
            "hardwareKeyboardConnected": hardwareKeyboardConnected,
            "keyboardInsetBottom": max(0, Int(currentKeyboardInset.rounded())),
        ]
    }

    private static func signatureOf(_ payload: [String: Any]) -> String {
        let w = payload["width"] as? Int ?? 0
        let h = payload["height"] as? Int ?? 0
        let mode = payload["windowMode"] as? String ?? "full"
        let cls = payload["deviceClass"] as? String ?? "phone"
        let hw = payload["hardwareKeyboardConnected"] as? Bool ?? false
        let kb = payload["keyboardInsetBottom"] as? Int ?? 0
        return "\(cls)|\(w)x\(h)|\(mode)|\(hw ? 1 : 0)|\(kb)"
    }

    private func emitThrottled(_ payload: [String: Any]) {
        let now = CACurrentMediaTime()
        let elapsed = now - lastEmitTime
        if elapsed >= Self.minEmitInterval {
            pendingEmitWorkItem?.cancel()
            pendingEmitWorkItem = nil
            lastEmitTime = now
            notifyListeners("windowMetricsChange", data: payload)
            return
        }
        pendingEmitWorkItem?.cancel()
        let delay = max(0.001, Self.minEmitInterval - elapsed)
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.pendingEmitWorkItem = nil
            self.lastEmitTime = CACurrentMediaTime()
            self.notifyListeners("windowMetricsChange", data: payload)
        }
        pendingEmitWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }
}
