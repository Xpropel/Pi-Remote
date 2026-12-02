import Foundation
#if canImport(ActivityKit)
import ActivityKit

/// Shared ActivityKit attributes compiled into both the main iOS App target
/// and the PiLiveActivityExtension WidgetKit target so Dynamic Island and
/// Lock Screen Live Activities stay strictly type-compatible.
///
/// Mirrors Android's upgraded 7-state Fluid Cloud model & 4-slot semantic card:
///   - Top compact capsule: static "Pi" wordmark + English status word
///     ("Working" / "Thinking" / "Running" / "Asking" / "Confirm" / "Worked" / "Failed")
///   - Expanded Dynamic Island & Lock Screen card:
///       Leading : Official AI provider brand icon badge (13 brands + Pi fallback)
///       Row 1   : Active conversation title (`sessionTitle`)
///       Row 2   : Model ID · Context ring (`◔24%`) · Live 60fps timer / final duration
///       Row 3   : Active task (`▸ ...`) or 3-node task list, else live thinking / tool
///       Row 4   : Secondary live thinking / running script detail + milestone progress track
@available(iOS 16.1, *)
public struct PiLiveActivityAttributes: ActivityAttributes {
    public struct ContentState: Codable, Hashable {
        /// "working" | "thinking" | "running" | "asking" | "waiting" | "done" | "error"
        public var phase: String
        /// Strictly ASCII English compact capsule status word (no trailing "...")
        public var chip: String
        /// Fallback headline (e.g. "Working · 1/3", "Thinking", "Worked")
        public var title: String
        /// Fallback readable detail
        public var detail: String
        /// Row 1 bold conversation title (e.g. "Say hello in one short sentence")
        public var sessionTitle: String
        /// Active model provider ID ("deepseek", "anthropic", "openai", "google", etc.)
        public var modelProvider: String
        /// Active model ID ("deepseek-v4.1-flash", "claude-sonnet-4-6", etc.)
        public var modelId: String
        /// Context window usage integer (0...100), or -1 when unknown
        public var contextPercent: Int
        /// Focused single-line active task ("▸ ...") or completed summary ("✓ ...")
        public var activeTask: String
        /// Live thinking excerpt / running tool command detail
        public var liveActivityText: String
        /// Optional up to 3 focused task nodes ("✓ ..." / "▸ ..." / "○ ...")
        public var taskLines: [String]
        /// Deterministic progress (0...100) when task nodes are active, or -1 for indeterminate
        public var progress: Int
        public var taskCompleted: Int
        public var taskTotal: Int
        /// Start timestamp used by SwiftUI `Text(startedAt, style: .timer)` for 60fps native timing
        public var startedAt: Date
        /// Completion timestamp for frozen terminal duration ("Worked 8s"), nil while active
        public var finishedAt: Date?

        public init(
            phase: String,
            chip: String,
            title: String,
            detail: String,
            sessionTitle: String = "",
            modelProvider: String = "",
            modelId: String = "",
            contextPercent: Int = -1,
            activeTask: String = "",
            liveActivityText: String = "",
            taskLines: [String] = [],
            progress: Int = -1,
            taskCompleted: Int = 0,
            taskTotal: Int = 0,
            startedAt: Date,
            finishedAt: Date? = nil
        ) {
            self.phase = phase
            self.chip = chip
            self.title = title
            self.detail = detail
            self.sessionTitle = sessionTitle
            self.modelProvider = modelProvider
            self.modelId = modelId
            self.contextPercent = contextPercent
            self.activeTask = activeTask
            self.liveActivityText = liveActivityText
            self.taskLines = taskLines
            self.progress = progress
            self.taskCompleted = taskCompleted
            self.taskTotal = taskTotal
            self.startedAt = startedAt
            self.finishedAt = finishedAt
        }

        public var isActiveWorkPhase: Bool {
            return phase == "working" || phase == "thinking" || phase == "running"
        }

        public var cleanChip: String {
            let trimmed = chip.replacingOccurrences(of: "\\.+$", with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
            switch phase {
            case "thinking": return "Thinking"
            case "running": return "Running"
            case "asking": return "Asking"
            case "waiting": return "Confirm"
            case "done": return "Worked"
            case "error": return "Failed"
            default: return "Working"
            }
        }

        /// Row 1 bold headline: prefers active conversation title, falls back to status title.
        public var cardHeadline: String {
            let s = sessionTitle.trimmingCharacters(in: .whitespacesAndNewlines)
            return s.isEmpty ? title : s
        }

        /// True when the active model targets a Fast service tier / variant (synced with Web model menu Fast switch).
        public var isFastModel: Bool {
            let trimmed = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return false }
            return trimmed.range(of: "(?:^|[-_/:.\\s])fast(?:$|[-_/:.\\s])", options: [.regularExpression, .caseInsensitive]) != nil
        }

        /// Shortened model label without provider prefix, trailing date stamp, or redundant "-fast" tag.
        /// Uses middle truncation so critical model version suffixes (e.g. "-4-6", "-flash", "-1m") stay visible.
        public var compactModelLabel: String {
            var s = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
            if let slash = s.lastIndex(of: "/"), s.index(after: slash) < s.endIndex {
                s = String(s[s.index(after: slash)...])
            }
            s = s.replacingOccurrences(of: "-\\d{4,8}$", with: "", options: .regularExpression)
            if isFastModel {
                s = s.replacingOccurrences(of: "[-_\\s]fast$", with: "", options: [.regularExpression, .caseInsensitive])
            }
            if s.count > 22 {
                let tailLen = 9
                let headLen = 12
                let head = String(s.prefix(headLen)).trimmingCharacters(in: .whitespacesAndNewlines)
                let tail = String(s.suffix(tailLen)).trimmingCharacters(in: .whitespacesAndNewlines)
                return "\(head)…\(tail)"
            }
            return s
        }

        /// Context ring glyph matching Android Fluid Cloud (`○` / `◔` / `◑` / `◕` / `●`).
        public var contextRingText: String {
            guard contextPercent >= 0 && contextPercent <= 100 else { return "" }
            let glyph: String
            if contextPercent <= 0 { glyph = "○" }
            else if contextPercent <= 35 { glyph = "◔" }
            else if contextPercent <= 65 { glyph = "◑" }
            else if contextPercent <= 89 { glyph = "◕" }
            else { glyph = "●" }
            return "\(glyph)\(contextPercent)%"
        }

        /// Frozen terminal duration label ("8s" / "1m12s") when finishedAt is recorded.
        public var terminalDurationText: String {
            guard let end = finishedAt else { return "" }
            let secs = max(1, Int(end.timeIntervalSince(startedAt)))
            if secs < 60 { return "\(secs)s" }
            return "\(secs / 60)m\(secs % 60)s"
        }

        /// Primary work line: active task if present, else picked task line or live thinking/tool detail.
        public var primaryWorkLine: String {
            let act = activeTask.trimmingCharacters(in: .whitespacesAndNewlines)
            if !act.isEmpty { return act }
            if let picked = taskLines.first(where: { $0.hasPrefix("▸") })
                ?? taskLines.first(where: { $0.hasPrefix("○") })
                ?? taskLines.last {
                return picked
            }
            let live = liveActivityText.trimmingCharacters(in: .whitespacesAndNewlines)
            return live.isEmpty ? detail : live
        }

        /// Secondary live activity line shown beneath an active task when distinct.
        public var secondaryLiveLine: String {
            let hasTask = !activeTask.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !taskLines.isEmpty
            guard hasTask else { return "" }
            let live = liveActivityText.trimmingCharacters(in: .whitespacesAndNewlines)
            if live.isEmpty || live == primaryWorkLine { return "" }
            return live
        }
    }

    public var roomId: String

    public init(roomId: String = "active") {
        self.roomId = roomId
    }
}
#endif
