import Foundation
import UIKit
import UserNotifications
import Capacitor
#if canImport(ActivityKit)
import ActivityKit
#endif

/// Native iOS Dynamic Island & Lock Screen Live Activities bridge (`PiLiveUpdate`).
///
/// Mirrors Android's upgraded 6-state Fluid Cloud controller (`LiveUpdateService`):
///   - Zero periodic re-post flashing (no 900ms dot ticker, no trailing "...")
///   - Strict English compact capsule words: Working / Thinking / Running / Worked / Confirm / Failed
///   - 4-slot expanded Dynamic Island & Lock Screen card:
///       Leading : Official AI provider brand badge (13 brands + Pi fallback)
///       Row 1   : Active conversation title (`sessionTitle`)
///       Row 2   : `<modelId> · <contextRing %> · <60fps timer / Worked Xs>`
///       Row 3   : Active task (`▸ ...`) / 3-node checklist, else live thinking / running tool
///       Row 4   : Secondary live thinking / script detail + deterministic milestone progress track
///   - Keeps terminal `Worked` / `Failed` actively glowing in Dynamic Island for 8.5s / 10s
///     via `update(...)` before ending with `.immediate`, protected by `beginBackgroundTask`.
@objc(PiLiveUpdatePlugin)
public class PiLiveUpdatePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PiLiveUpdatePlugin"
    public let jsName = "PiLiveUpdate"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openPromotionSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestBatteryOptimization", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "update", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clear", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "runDemo", returnType: CAPPluginReturnPromise),
    ]

    private var currentPhase: String = "idle"
    private var chipBase: String = "Working"
    private var titleBase: String = "Working"
    private var detailText: String = "Generating response"
    private var sessionTitle: String = ""
    private var modelProvider: String = ""
    private var modelId: String = ""
    private var contextPercent: Int = -1
    private var activeTask: String = ""
    private var liveActivityText: String = ""
    private var taskLines: [String] = []
    private var progress: Int = -1
    private var taskCompleted: Int = 0
    private var taskTotal: Int = 0
    private var startedAt: Date = Date()
    private var finishedAt: Date? = nil
    private var roomId: String = "active"
    private var demoTimers: [Timer] = []
    private var dismissTimer: Timer?
    private var hasActiveLiveActivity: Bool = false
    private var bgTaskId: UIBackgroundTaskIdentifier = .invalid

    public override func load() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleDidEnterBackground),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleDidBecomeActive),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--pi-live-demo-asking") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
                _ = self?.startAskingDemoPreview()
            }
        } else if ProcessInfo.processInfo.arguments.contains("--pi-live-demo") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
                _ = self?.startDemoSequence()
            }
        }
        #endif
    }

    deinit {
        let timers = demoTimers
        demoTimers.removeAll()
        let dismiss = dismissTimer
        dismissTimer = nil
        let taskId = bgTaskId
        bgTaskId = .invalid
        let cleanup = {
            for timer in timers {
                timer.invalidate()
            }
            dismiss?.invalidate()
            if taskId != .invalid {
                UIApplication.shared.endBackgroundTask(taskId)
            }
        }
        if Thread.isMainThread {
            cleanup()
        } else {
            DispatchQueue.main.async(execute: cleanup)
        }
        NotificationCenter.default.removeObserver(self)
    }

    @objc private func handleDidEnterBackground() {
        if isActiveWorkPhase(currentPhase) || currentPhase == "waiting" || currentPhase == "asking" || dismissTimer != nil {
            beginBackgroundKeepAlive()
        }
    }

    @objc private func handleDidBecomeActive() {
        endBackgroundKeepAlive()
    }

    private func beginBackgroundKeepAlive() {
        guard bgTaskId == .invalid else { return }
        bgTaskId = UIApplication.shared.beginBackgroundTask(withName: "PiRemoteLiveActivity") { [weak self] in
            DispatchQueue.main.async {
                self?.endBackgroundKeepAlive()
            }
        }
    }

    private func endBackgroundKeepAlive() {
        guard bgTaskId != .invalid else { return }
        let id = bgTaskId
        bgTaskId = .invalid
        UIApplication.shared.endBackgroundTask(id)
    }

    @objc func getStatus(_ call: CAPPluginCall) {
        let majorVersion = ProcessInfo.processInfo.operatingSystemVersion.majorVersion
        let liveSupported = isLiveActivitiesSupportedOS()
        let activitiesEnabled = areLiveActivitiesEnabled()

        UNUserNotificationCenter.current().getNotificationSettings { settings in
            let notifGranted =
                settings.authorizationStatus == .authorized
                || settings.authorizationStatus == .provisional
                || settings.authorizationStatus == .ephemeral
            DispatchQueue.main.async {
                call.resolve([
                    "supported": liveSupported,
                    "sdkInt": majorVersion,
                    "notificationGranted": notifGranted || activitiesEnabled,
                    "canPostPromoted": activitiesEnabled,
                    "hasPromotableLast": self.hasActiveLiveActivity,
                    "ignoringBatteryOptimizations": true,
                    "phase": self.currentPhase,
                    "platform": "ios",
                ])
            }
        }
    }

    @objc func requestPermission(_ call: CAPPluginCall) {
        let activitiesEnabled = areLiveActivitiesEnabled()
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound]) { granted, _ in
            DispatchQueue.main.async {
                call.resolve([
                    "granted": granted || activitiesEnabled,
                    "canPostPromoted": activitiesEnabled,
                ])
            }
        }
    }

    @objc func openPromotionSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let url = URL(string: UIApplication.openSettingsURLString),
                  UIApplication.shared.canOpenURL(url) else {
                call.resolve(["opened": false])
                return
            }
            UIApplication.shared.open(url, options: [:]) { opened in
                call.resolve(["opened": opened])
            }
        }
    }

    @objc func requestBatteryOptimization(_ call: CAPPluginCall) {
        call.resolve(["opened": false, "alreadyIgnoring": true])
    }

    @objc func update(_ call: CAPPluginCall) {
        let nextPhase = sanitizePhase(call.getString("phase") ?? "idle")
        if nextPhase == "idle" {
            DispatchQueue.main.async {
                self.stopAllAndClear()
                call.resolve(["ok": true, "phase": "idle"])
            }
            return
        }

        let chip = cleanWord(
            sanitizeAscii(call.getString("chip"), fallback: defaultChip(for: nextPhase), maxLen: 12),
            fallback: defaultChip(for: nextPhase),
            maxLen: 10
        )
        let title = sanitizeCardLine(call.getString("title"), fallback: defaultTitle(for: nextPhase), maxLen: 56)
        let nextSessionTitle = sanitizeCardLine(call.getString("sessionTitle"), fallback: "", maxLen: 56)
        let nextProvider = sanitizeAscii(call.getString("modelProvider"), fallback: "", maxLen: 28)
        let nextModelId = sanitizeCardLine(call.getString("modelId"), fallback: "", maxLen: 36)
        let nextContextPct = call.getInt("contextPercent") ?? -1
        let nextActiveTask = sanitizeCardLine(call.getString("activeTask"), fallback: "", maxLen: 56)
        let nextLiveActivity = sanitizeCardLine(call.getString("liveActivityText"), fallback: "", maxLen: 120)
        let rawTaskLines = call.getArray("taskLines", String.self)
        let cleanTasks = sanitizeTaskLines(rawTaskLines)
        let detail = cleanTasks.isEmpty
            ? sanitizeCardMultiline(call.getString("detail"), fallback: defaultDetail(for: nextPhase), maxLen: 180)
            : cleanTasks.joined(separator: "\n")
        let nextProgress = call.getInt("progress") ?? -1
        let nextCompleted = call.getInt("taskCompleted") ?? 0
        let nextTotal = call.getInt("taskTotal") ?? 0
        let nextRoom = sanitizeAscii(call.getString("roomId"), fallback: "active", maxLen: 48)
        let startedMs = call.getDouble("startedAt") ?? 0

        DispatchQueue.main.async {
            self.cancelDemoTimers()
            self.dismissTimer?.invalidate()
            self.dismissTimer = nil

            let phaseChanged = nextPhase != self.currentPhase
            self.currentPhase = nextPhase
            self.chipBase = chip
            self.titleBase = title
            self.sessionTitle = nextSessionTitle
            self.modelProvider = nextProvider
            self.modelId = nextModelId
            self.contextPercent = (nextContextPct >= 0 && nextContextPct <= 100) ? nextContextPct : -1
            self.activeTask = nextActiveTask
            self.liveActivityText = nextLiveActivity
            self.taskLines = cleanTasks
            self.detailText = detail
            self.progress = (nextProgress >= 0 && nextProgress <= 100) ? nextProgress : -1
            self.taskCompleted = max(0, nextCompleted)
            self.taskTotal = max(0, nextTotal)
            self.roomId = nextRoom
            if startedMs > 0 {
                self.startedAt = Date(timeIntervalSince1970: startedMs / 1000.0)
            } else if phaseChanged && self.isActiveWorkPhase(nextPhase) {
                self.startedAt = Date()
            }
            if nextPhase == "done" || nextPhase == "error" {
                self.finishedAt = Date()
            } else {
                self.finishedAt = nil
            }

            let dismissDelay = self.autoDismissDelay(for: nextPhase)
            if self.isActiveWorkPhase(nextPhase) || nextPhase == "waiting" || nextPhase == "asking" || dismissDelay != nil {
                if UIApplication.shared.applicationState == .background {
                    self.beginBackgroundKeepAlive()
                }
            } else {
                self.endBackgroundKeepAlive()
            }

            let ok = self.pushToActivityKit(staleAfterSeconds: dismissDelay)
            if let delay = dismissDelay {
                self.scheduleDismissEnd(after: delay)
            }

            call.resolve([
                "ok": ok,
                "phase": nextPhase,
                "canPostPromoted": self.areLiveActivitiesEnabled(),
                "reason": ok ? "" : (self.areLiveActivitiesEnabled() ? "extension_unavailable" : "live_activities_disabled"),
            ])
        }
    }

    @objc func clear(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.stopAllAndClear()
            call.resolve(["ok": true])
        }
    }

    /// 4-stage rich preview mirroring Android's latest `LiveUpdateService` ACTION_DEMO:
    ///   0.0s: Working · 1/3 (DeepSeek brand badge, 24% context, 3 task nodes + 45% milestone)
    ///   3.0s: Thinking      (live reasoning excerpt)
    ///   6.0s: Running       (active task + bash · npm run build:ios + 68% milestone)
    ///   9.0s: Worked · 3/3  (all 3 tasks complete + 100% emerald -> stays in Dynamic Island 8.5s)
    @objc func runDemo(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let ok = self.startDemoSequence()
            call.resolve([
                "ok": ok,
                "canPostPromoted": self.areLiveActivitiesEnabled(),
                "reason": ok ? "" : (self.areLiveActivitiesEnabled() ? "extension_unavailable" : "live_activities_disabled"),
            ])
        }
    }

    @discardableResult
    private func startDemoSequence() -> Bool {
        self.cancelDemoTimers()
        self.dismissTimer?.invalidate()
        self.dismissTimer = nil

        let demoStart = Date()
        self.currentPhase = "working"
        self.chipBase = "Working"
        self.titleBase = "Working · 1/3"
        self.sessionTitle = "Say hello in one short sentence"
        self.modelProvider = "deepseek"
        self.modelId = "deepseek-v4.1-flash"
        self.contextPercent = 24
        self.activeTask = "▸ Update Dynamic Island card"
        self.liveActivityText = "Syncing provider brand icons and 4-slot layout"
        self.taskLines = [
            "✓ Inspect relay state",
            "▸ Update Dynamic Island card",
            "○ Verify on iPhone",
        ]
        self.detailText = self.taskLines.joined(separator: "\n")
        self.progress = 45
        self.taskCompleted = 1
        self.taskTotal = 3
        self.startedAt = demoStart
        self.finishedAt = nil
        self.roomId = "demo"

        let ok = self.pushToActivityKit(staleAfterSeconds: nil)

        let t1 = Timer.scheduledTimer(withTimeInterval: 3.0, repeats: false) { [weak self] _ in
            guard let self = self else { return }
            self.currentPhase = "thinking"
            self.chipBase = "Thinking"
            self.titleBase = "Thinking"
            self.contextPercent = 25
            self.activeTask = ""
            self.liveActivityText = "Evaluating iOS Dynamic Island layout and keyboard resume insets"
            self.taskLines = []
            self.detailText = self.liveActivityText
            self.progress = -1
            self.taskCompleted = 0
            self.taskTotal = 0
            self.finishedAt = nil
            _ = self.pushToActivityKit(staleAfterSeconds: nil)
        }
        let t2 = Timer.scheduledTimer(withTimeInterval: 6.0, repeats: false) { [weak self] _ in
            guard let self = self else { return }
            self.currentPhase = "running"
            self.chipBase = "Running"
            self.titleBase = "Running"
            self.contextPercent = 26
            self.activeTask = "▸ Update Dynamic Island card"
            self.liveActivityText = "bash · npm run build:ios"
            self.taskLines = [
                "✓ Inspect relay state",
                "▸ Update Dynamic Island card",
                "○ Verify on iPhone",
            ]
            self.detailText = self.liveActivityText
            self.progress = 68
            self.taskCompleted = 1
            self.taskTotal = 3
            self.finishedAt = nil
            _ = self.pushToActivityKit(staleAfterSeconds: nil)
        }
        let t3 = Timer.scheduledTimer(withTimeInterval: 8.5, repeats: false) { [weak self] _ in
            guard let self = self else { return }
            self.currentPhase = "asking"
            self.chipBase = "Asking"
            self.titleBase = "Question for you"
            self.contextPercent = 26
            self.activeTask = ""
            self.liveActivityText = "Should I deploy the release build to production?"
            self.taskLines = []
            self.detailText = self.liveActivityText
            self.progress = -1
            self.taskCompleted = 0
            self.taskTotal = 0
            self.finishedAt = nil
            _ = self.pushToActivityKit(staleAfterSeconds: nil)
        }
        let t4 = Timer.scheduledTimer(withTimeInterval: 11.5, repeats: false) { [weak self] _ in
            guard let self = self else { return }
            self.currentPhase = "done"
            self.chipBase = "Worked"
            self.titleBase = "Worked · 3/3"
            self.contextPercent = 27
            self.activeTask = "✓ All 3 tasks completed"
            self.liveActivityText = "Response ready · Tap to view"
            self.taskLines = [
                "✓ Inspect relay state",
                "✓ Update Dynamic Island card",
                "✓ Verify on iPhone",
            ]
            self.detailText = self.liveActivityText
            self.progress = 100
            self.taskCompleted = 3
            self.taskTotal = 3
            self.finishedAt = Date()
            _ = self.pushToActivityKit(staleAfterSeconds: 8.5)
            self.scheduleDismissEnd(after: 8.5)
        }
        self.demoTimers = [t1, t2, t3, t4]
        return ok
    }

    @discardableResult
    private func startAskingDemoPreview() -> Bool {
        self.cancelDemoTimers()
        self.dismissTimer?.invalidate()
        self.dismissTimer = nil
        self.currentPhase = "asking"
        self.chipBase = "Asking"
        self.titleBase = "Question for you"
        self.sessionTitle = "Deploy v2.2.2 iOS Release"
        self.modelProvider = "deepseek"
        self.modelId = "deepseek-v4.1-flash"
        self.contextPercent = 26
        self.activeTask = ""
        self.liveActivityText = "Should I deploy the release build to production?"
        self.taskLines = []
        self.detailText = self.liveActivityText
        self.progress = -1
        self.taskCompleted = 0
        self.taskTotal = 0
        self.startedAt = Date()
        self.finishedAt = nil
        self.roomId = "demo"
        return self.pushToActivityKit(staleAfterSeconds: 30)
    }

    // MARK: - ActivityKit Engine

    private func isLiveActivitiesSupportedOS() -> Bool {
        if #available(iOS 16.1, *) {
            return true
        }
        return false
    }

    private func areLiveActivitiesEnabled() -> Bool {
        #if canImport(ActivityKit)
        if #available(iOS 16.1, *) {
            return ActivityAuthorizationInfo().areActivitiesEnabled
        }
        #endif
        return false
    }

    @discardableResult
    private func pushToActivityKit(staleAfterSeconds: TimeInterval?) -> Bool {
        #if canImport(ActivityKit)
        if #available(iOS 16.1, *) {
            guard ActivityAuthorizationInfo().areActivitiesEnabled else {
                hasActiveLiveActivity = false
                return false
            }

            let state = PiLiveActivityAttributes.ContentState(
                phase: currentPhase,
                chip: chipBase,
                title: titleBase,
                detail: detailText,
                sessionTitle: sessionTitle,
                modelProvider: modelProvider,
                modelId: modelId,
                contextPercent: contextPercent,
                activeTask: activeTask,
                liveActivityText: liveActivityText,
                taskLines: taskLines,
                progress: progress,
                taskCompleted: taskCompleted,
                taskTotal: taskTotal,
                startedAt: startedAt,
                finishedAt: finishedAt
            )
            let staleDate = Date().addingTimeInterval(staleAfterSeconds ?? 180)

            let existing = Activity<PiLiveActivityAttributes>.activities
            if let current = existing.first {
                hasActiveLiveActivity = true
                Task {
                    if #available(iOS 16.2, *) {
                        await current.update(ActivityContent(state: state, staleDate: staleDate))
                    } else {
                        await current.update(using: state)
                    }
                }
                return true
            }

            let attributes = PiLiveActivityAttributes(roomId: roomId)
            do {
                if #available(iOS 16.2, *) {
                    _ = try Activity.request(
                        attributes: attributes,
                        content: ActivityContent(state: state, staleDate: staleDate),
                        pushType: nil
                    )
                } else {
                    _ = try Activity.request(
                        attributes: attributes,
                        contentState: state,
                        pushType: nil
                    )
                }
                hasActiveLiveActivity = true
                return true
            } catch {
                hasActiveLiveActivity = false
                return false
            }
        }
        #endif
        return false
    }

    private func cancelDemoTimers() {
        for timer in demoTimers {
            timer.invalidate()
        }
        demoTimers.removeAll()
    }

    private func endAllLiveActivitiesImmediately() {
        #if canImport(ActivityKit)
        if #available(iOS 16.1, *) {
            let activities = Activity<PiLiveActivityAttributes>.activities
            for activity in activities {
                Task {
                    if #available(iOS 16.2, *) {
                        await activity.end(nil, dismissalPolicy: .immediate)
                    } else {
                        await activity.end(dismissalPolicy: .immediate)
                    }
                }
            }
        }
        #endif
    }

    private func stopAllAndClear() {
        cancelDemoTimers()
        dismissTimer?.invalidate()
        dismissTimer = nil
        endBackgroundKeepAlive()
        currentPhase = "idle"
        sessionTitle = ""
        modelProvider = ""
        modelId = ""
        contextPercent = -1
        activeTask = ""
        liveActivityText = ""
        taskLines = []
        progress = -1
        taskCompleted = 0
        taskTotal = 0
        finishedAt = nil
        hasActiveLiveActivity = false
        endAllLiveActivitiesImmediately()
    }

    /// Hold terminal "Worked" / "Failed" pill actively in Dynamic Island + Lock Screen
    /// for `seconds` before ending the ActivityKit session cleanly.
    private func scheduleDismissEnd(after seconds: TimeInterval) {
        dismissTimer?.invalidate()
        dismissTimer = Timer.scheduledTimer(withTimeInterval: seconds, repeats: false) { [weak self] _ in
            guard let self = self else { return }
            self.dismissTimer = nil
            self.currentPhase = "idle"
            self.hasActiveLiveActivity = false
            self.endAllLiveActivitiesImmediately()
            self.endBackgroundKeepAlive()
        }
    }

    private func isActiveWorkPhase(_ p: String) -> Bool {
        return p == "working" || p == "thinking" || p == "running"
    }

    private func autoDismissDelay(for p: String) -> TimeInterval? {
        if p == "done" { return 8.5 }
        if p == "error" { return 10.0 }
        return nil
    }

    private func sanitizePhase(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "working": return "working"
        case "thinking": return "thinking"
        case "running": return "running"
        case "asking": return "asking"
        case "waiting": return "waiting"
        case "done": return "done"
        case "error": return "error"
        default: return "idle"
        }
    }

    private func cleanWord(_ raw: String, fallback: String, maxLen: Int) -> String {
        let s = raw.replacingOccurrences(of: "\\.+$", with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let base = s.isEmpty ? fallback : s
        if base.count > maxLen {
            return String(base.prefix(maxLen)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return base
    }

    /// Strictly ASCII English for compact Dynamic Island status chip and provider identifiers.
    private func sanitizeAscii(_ raw: String?, fallback: String, maxLen: Int) -> String {
        guard let raw = raw else { return fallback }
        var out = ""
        for scalar in raw.unicodeScalars {
            if (scalar.value >= 0x20 && scalar.value <= 0x7E) || scalar == "·" {
                out.unicodeScalars.append(scalar)
            }
        }
        let cleaned = out.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty { return fallback }
        if cleaned.count > maxLen {
            return String(cleaned.prefix(maxLen)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return cleaned
    }

    /// Clean single-line Unicode text for conversation titles, task node names, and model IDs.
    private func sanitizeCardLine(_ raw: String?, fallback: String, maxLen: Int) -> String {
        guard let raw = raw else { return fallback }
        let cleaned = raw
            .components(separatedBy: .controlCharacters).joined(separator: " ")
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty { return fallback }
        if cleaned.count <= maxLen { return cleaned }
        return String(cleaned.prefix(max(1, maxLen - 1))).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
    }

    /// Clean multiline Unicode text for expanded card body (thinking excerpt / tool command).
    private func sanitizeCardMultiline(_ raw: String?, fallback: String, maxLen: Int) -> String {
        guard let raw = raw else { return fallback }
        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let cleaned = normalized
            .replacingOccurrences(of: "[ \\t]+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty { return fallback }
        if cleaned.count <= maxLen { return cleaned }
        return String(cleaned.prefix(max(1, maxLen - 1))).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
    }

    private func sanitizeTaskLines(_ raw: [String]?) -> [String] {
        guard let raw = raw, !raw.isEmpty else { return [] }
        var result: [String] = []
        for item in raw.prefix(3) {
            let clean = sanitizeCardLine(item, fallback: "", maxLen: 52)
            if !clean.isEmpty { result.append(clean) }
        }
        return result
    }

    private func defaultChip(for p: String) -> String {
        switch p {
        case "thinking": return "Thinking"
        case "running": return "Running"
        case "asking": return "Asking"
        case "waiting": return "Confirm"
        case "done": return "Worked"
        case "error": return "Failed"
        default: return "Working"
        }
    }

    private func defaultTitle(for p: String) -> String {
        switch p {
        case "thinking": return "Thinking"
        case "running": return "Running"
        case "asking": return "Question for you"
        case "waiting": return "Action required"
        case "done": return "Worked"
        case "error": return "Failed"
        default: return "Working"
        }
    }

    private func defaultDetail(for p: String) -> String {
        switch p {
        case "thinking": return "Reasoning"
        case "running": return "Running script"
        case "asking": return "Tap to reply in Pi-Remote"
        case "waiting": return "Tap to confirm in Pi-Remote"
        case "done": return "Response ready · Tap to view"
        case "error": return "Tap to inspect error"
        default: return "Generating response"
        }
    }
}
