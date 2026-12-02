import ActivityKit
import SwiftUI
import WidgetKit

// MARK: - Phase Visual Tokens

@available(iOS 16.1, *)
private struct PiPhaseStyle {
    let accent: Color
    let badgeBg: Color
    let badgeText: Color
    let statusIcon: String

    static func of(_ phase: String, hasTasks: Bool = false) -> PiPhaseStyle {
        switch phase {
        case "done":
            return PiPhaseStyle(
                accent: Color(red: 0.133, green: 0.773, blue: 0.369), // #22C55E
                badgeBg: Color(red: 0.133, green: 0.773, blue: 0.369).opacity(0.20),
                badgeText: Color(red: 0.525, green: 0.937, blue: 0.675),
                statusIcon: "checkmark.circle.fill"
            )
        case "asking":
            return PiPhaseStyle(
                accent: Color(red: 0.545, green: 0.361, blue: 0.965), // #8B5CF6 violet asking accent
                badgeBg: Color(red: 0.545, green: 0.361, blue: 0.965).opacity(0.22),
                badgeText: Color(red: 0.867, green: 0.839, blue: 0.996), // #DDD6FE soft lavender
                statusIcon: "questionmark.circle.fill"
            )
        case "waiting":
            return PiPhaseStyle(
                accent: Color(red: 0.961, green: 0.620, blue: 0.043), // #F59E0B
                badgeBg: Color(red: 0.961, green: 0.620, blue: 0.043).opacity(0.20),
                badgeText: Color(red: 0.992, green: 0.824, blue: 0.380),
                statusIcon: "exclamationmark.circle.fill"
            )
        case "error":
            return PiPhaseStyle(
                accent: Color(red: 0.937, green: 0.267, blue: 0.267), // #EF4444
                badgeBg: Color(red: 0.937, green: 0.267, blue: 0.267).opacity(0.20),
                badgeText: Color(red: 0.988, green: 0.647, blue: 0.647),
                statusIcon: "xmark.circle.fill"
            )
        case "running":
            return PiPhaseStyle(
                accent: Color(red: 0.357, green: 0.553, blue: 0.937), // #5B8DEF v3 cobalt accent
                badgeBg: Color(red: 0.357, green: 0.553, blue: 0.937).opacity(0.20),
                badgeText: Color(red: 0.745, green: 0.847, blue: 0.996),
                statusIcon: "terminal.fill"
            )
        default:
            let tint = hasTasks
                ? Color(red: 0.357, green: 0.553, blue: 0.937) // #5B8DEF v3 cobalt task progress
                : Color(red: 0.973, green: 0.973, blue: 0.980) // #F8F8FA obsidian white
            return PiPhaseStyle(
                accent: tint,
                badgeBg: Color.white.opacity(0.12),
                badgeText: Color(red: 0.945, green: 0.945, blue: 0.960),
                statusIcon: "sparkles"
            )
        }
    }
}

/// Model telemetry line matching Android ColorOS 17 Row 2:
/// `<modelId> · ◔24% · <live 60fps timer / Worked 8s>`
@available(iOS 16.1, *)
private struct PiModelTelemetryLine: View {
    let state: PiLiveActivityAttributes.ContentState
    let compact: Bool

    var body: some View {
        let model = state.compactModelLabel
        let ring = state.contextRingText
        let hasPrefix = !model.isEmpty || !ring.isEmpty

        HStack(alignment: .firstTextBaseline, spacing: 4) {
            if !model.isEmpty {
                Text(model)
                    .font(.system(size: compact ? 11 : 11.5, weight: .medium, design: .rounded))
                    .foregroundStyle(Color.white.opacity(0.74))
                    .lineLimit(1)
                    .truncationMode(.middle)
                if state.isFastModel {
                    Image(systemName: "bolt.fill")
                        .font(.system(size: compact ? 8.5 : 9, weight: .bold))
                        .foregroundStyle(Color(red: 0.961, green: 0.620, blue: 0.043))
                }
            }
            if !model.isEmpty && !ring.isEmpty {
                Text("·")
                    .font(.system(size: compact ? 11 : 11.5, weight: .medium))
                    .foregroundStyle(Color.white.opacity(0.38))
            }
            if !ring.isEmpty {
                Text(ring)
                    .font(.system(size: compact ? 10.5 : 11, weight: .medium, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(Color.white.opacity(0.66))
                    .lineLimit(1)
            }
            if !compact && !hasPrefix {
                Text("Pi-Remote")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(Color.white.opacity(0.48))
                    .lineLimit(1)
            }
        }
    }
}

/// Up to 3 focused task checklist rows ("✓ ..." / "▸ ..." / "○ ...").
@available(iOS 16.1, *)
private struct PiTaskRowsView: View {
    let lines: [String]
    let compact: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 2 : 3) {
            ForEach(Array(lines.prefix(3).enumerated()), id: \.offset) { _, line in
                let isDone = line.hasPrefix("✓")
                let isActive = line.hasPrefix("▸")
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(String(line.prefix(1)))
                        .font(.system(size: compact ? 10.5 : 11.5, weight: .bold))
                        .foregroundStyle(
                            isDone
                                ? Color(red: 0.133, green: 0.773, blue: 0.369)
                                : isActive
                                    ? Color(red: 0.357, green: 0.553, blue: 0.937)
                                    : Color.white.opacity(0.42)
                        )
                        .frame(width: 12, alignment: .center)
                    Text(String(line.dropFirst()).trimmingCharacters(in: .whitespaces))
                        .font(.system(size: compact ? 11.5 : 12.5, weight: isActive ? .semibold : .regular))
                        .foregroundStyle(
                            isActive
                                ? Color.white
                                : isDone
                                    ? Color.white.opacity(0.76)
                                    : Color.white.opacity(0.50)
                        )
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Progress track with deterministic milestone dots when task nodes are active.
@available(iOS 16.1, *)
private struct PiMilestoneProgressTrack: View {
    let state: PiLiveActivityAttributes.ContentState

    private var resolvedFraction: Double {
        if state.phase == "done" || state.phase == "error" { return 1.0 }
        if state.phase == "asking" { return 0.72 }
        if state.phase == "waiting" { return 0.65 }
        if state.progress >= 0 && state.progress <= 100 && state.taskTotal > 0 {
            return max(0.06, min(1.0, Double(state.progress) / 100.0))
        }
        return state.phase == "running" ? 0.58 : (state.phase == "thinking" ? 0.46 : 0.38)
    }

    var body: some View {
        let hasTasks = state.taskTotal > 0 && state.progress >= 0
        let style = PiPhaseStyle.of(state.phase, hasTasks: hasTasks)
        let showPoints = state.taskTotal >= 2 && state.taskTotal <= 8 && (hasTasks || state.phase == "done")
        let allDone = state.phase == "done"

        GeometryReader { geo in
            let w = geo.size.width
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(Color.white.opacity(0.14))
                    .frame(height: 4)
                Capsule()
                    .fill(style.accent)
                    .frame(width: max(8, w * resolvedFraction), height: 4)

                if showPoints {
                    ForEach(1..<state.taskTotal, id: \.self) { idx in
                        let ratio = Double(idx) / Double(state.taskTotal)
                        let reached = allDone || idx <= state.taskCompleted
                        Circle()
                            .fill(reached ? Color(red: 0.133, green: 0.773, blue: 0.369) : Color(red: 0.443, green: 0.443, blue: 0.478))
                            .overlay(Circle().strokeBorder(Color(red: 0.078, green: 0.078, blue: 0.086), lineWidth: 1))
                            .frame(width: 7, height: 7)
                            .offset(x: max(0, min(w - 7, w * ratio - 3.5)))
                    }
                }
            }
            .frame(maxHeight: .infinity, alignment: .center)
        }
        .frame(height: 8)
    }
}

// MARK: - Lock Screen & Notification Banner View (4-slot semantic parity with Android)

@available(iOS 16.1, *)
private struct PiLockScreenLiveView: View {
    let state: PiLiveActivityAttributes.ContentState

    var body: some View {
        let hasTasks = !state.taskLines.isEmpty
        let style = PiPhaseStyle.of(state.phase, hasTasks: hasTasks)
        let isActive = state.isActiveWorkPhase
        let isTerminalOrAlert = state.phase == "done" || state.phase == "asking" || state.phase == "waiting" || state.phase == "error"
        let secondary = state.secondaryLiveLine

        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 11) {
                // Leading: Official AI Provider Brand Icon with concentric Lock Screen radius (R_inner = 11pt)
                PiProviderBrandBadge(
                    provider: state.modelProvider,
                    modelId: state.modelId,
                    accentColor: style.accent,
                    highlightedBorder: isTerminalOrAlert,
                    size: 40,
                    cornerRadius: 11
                )

                // Row 1 (Conversation title) + Row 2 (Model · Context Ring)
                VStack(alignment: .leading, spacing: 2.5) {
                    Text(state.cardHeadline)
                        .font(.system(size: 14.5, weight: .semibold, design: .rounded))
                        .tracking(-0.2)
                        .foregroundStyle(.white)
                        .lineLimit(1)

                    PiModelTelemetryLine(state: state, compact: false)
                }

                Spacer(minLength: 6)

                // Trailing live timer or terminal status pill with hairline border & baseline alignment
                if isActive {
                    HStack(alignment: .center, spacing: 5) {
                        Circle()
                            .fill(style.accent)
                            .frame(width: 6, height: 6)
                        Text(state.startedAt, style: .timer)
                            .font(.system(size: 12, weight: .semibold, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(.white)
                            .multilineTextAlignment(.trailing)
                    }
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(Color.white.opacity(0.10)))
                    .overlay(Capsule().strokeBorder(Color.white.opacity(0.10), lineWidth: 0.5))
                } else {
                    let dur = state.terminalDurationText
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        Image(systemName: style.statusIcon)
                            .font(.system(size: 11, weight: .semibold))
                        Text(dur.isEmpty ? state.cleanChip : "\(state.cleanChip) \(dur)")
                            .font(.system(size: 11.5, weight: .semibold, design: .rounded))
                            .monospacedDigit()
                    }
                    .foregroundStyle(style.badgeText)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(style.badgeBg))
                    .overlay(Capsule().strokeBorder(style.accent.opacity(0.28), lineWidth: 0.5))
                }
            }

            // Row 3 (3-node task list or primary active work line)
            if hasTasks {
                PiTaskRowsView(lines: state.taskLines, compact: false)
                    .padding(.leading, 2)
            } else {
                Text(state.primaryWorkLine)
                    .font(.system(size: 12.5, weight: .regular))
                    .foregroundStyle(Color.white.opacity(0.82))
                    .lineLimit(2)
            }

            // Row 4 (Live thinking excerpt / running bash script with middle truncation for long paths)
            if !secondary.isEmpty {
                Text(secondary)
                    .font(.system(size: 11.5, weight: .regular))
                    .foregroundStyle(Color.white.opacity(0.56))
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            PiMilestoneProgressTrack(state: state)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 13)
        .activityBackgroundTint(Color(red: 0.078, green: 0.078, blue: 0.086))
        .activitySystemActionForegroundColor(.white)
    }
}

// MARK: - Live Activity Widget Configuration

@available(iOS 16.1, *)
struct PiLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: PiLiveActivityAttributes.self) { context in
            PiLockScreenLiveView(state: context.state)
                .widgetURL(URL(string: "pi-remote://live"))
        } dynamicIsland: { context in
            let state = context.state
            let hasTasks = !state.taskLines.isEmpty
            let style = PiPhaseStyle.of(state.phase, hasTasks: hasTasks)
            let isActive = state.isActiveWorkPhase
            let isTerminalOrAlert = state.phase == "done" || state.phase == "asking" || state.phase == "waiting" || state.phase == "error"
            let secondary = state.secondaryLiveLine

            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    PiProviderBrandBadge(
                        provider: state.modelProvider,
                        modelId: state.modelId,
                        accentColor: style.accent,
                        highlightedBorder: isTerminalOrAlert,
                        size: 38,
                        cornerRadius: 12
                    )
                    .padding(.leading, 4)
                }

                DynamicIslandExpandedRegion(.trailing) {
                    VStack(alignment: .trailing, spacing: 3) {
                        if isActive {
                            Text(state.startedAt, style: .timer)
                                .font(.system(size: 13, weight: .semibold, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(.white)
                                .frame(minWidth: 42, alignment: .trailing)
                            Text(state.cleanChip.uppercased())
                                .font(.system(size: 9, weight: .bold, design: .rounded))
                                .tracking(0.5)
                                .foregroundStyle(style.accent.opacity(0.88))
                        } else {
                            let dur = state.terminalDurationText
                            HStack(alignment: .firstTextBaseline, spacing: 4) {
                                Image(systemName: style.statusIcon)
                                    .font(.system(size: 10.5, weight: .semibold))
                                Text(dur.isEmpty ? state.cleanChip : "\(state.cleanChip) \(dur)")
                                    .font(.system(size: 11.5, weight: .semibold, design: .rounded))
                                    .monospacedDigit()
                            }
                            .foregroundStyle(style.badgeText)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Capsule().fill(style.badgeBg))
                            .overlay(Capsule().strokeBorder(style.accent.opacity(0.28), lineWidth: 0.5))
                        }
                    }
                    .padding(.trailing, 4)
                }

                DynamicIslandExpandedRegion(.center) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(state.cardHeadline)
                            .font(.system(size: 14, weight: .semibold, design: .rounded))
                            .tracking(-0.2)
                            .foregroundStyle(.white)
                            .lineLimit(1)
                        PiModelTelemetryLine(state: state, compact: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }

                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 5) {
                        if hasTasks {
                            PiTaskRowsView(lines: state.taskLines, compact: true)
                        } else {
                            Text(state.primaryWorkLine)
                                .font(.system(size: 12, weight: .regular))
                                .foregroundStyle(Color.white.opacity(0.80))
                                .lineLimit(2)
                        }
                        if !secondary.isEmpty {
                            Text(secondary)
                                .font(.system(size: 11, weight: .regular))
                                .foregroundStyle(Color.white.opacity(0.54))
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        PiMilestoneProgressTrack(state: state)
                    }
                    .padding(.horizontal, 6)
                    .padding(.top, 2)
                    .padding(.bottom, 2)
                }
            } compactLeading: {
                HStack(spacing: 4) {
                    Text("Pi")
                        .font(.system(size: 13, weight: .bold, design: .rounded))
                        .tracking(-0.3)
                        .foregroundStyle(.white)
                    Circle()
                        .fill(style.accent)
                        .frame(width: 5, height: 5)
                }
                .padding(.leading, 4)
            } compactTrailing: {
                Text(state.cleanChip)
                    .font(.system(size: 12, weight: .semibold, design: .rounded))
                    .foregroundStyle(isActive ? Color.white : style.badgeText)
                    .lineLimit(1)
                    .padding(.trailing, 4)
            } minimal: {
                ZStack {
                    Circle()
                        .strokeBorder(style.accent.opacity(0.85), lineWidth: 1.4)
                    Text("Pi")
                        .font(.system(size: 10.5, weight: .bold, design: .rounded))
                        .tracking(-0.3)
                        .foregroundStyle(.white)
                }
                .padding(2)
            }
            .widgetURL(URL(string: "pi-remote://live"))
            .keylineTint(style.accent)
        }
    }
}

@available(iOS 16.1, *)
@main
struct PiLiveActivityWidgetBundle: WidgetBundle {
    var body: some Widget {
        PiLiveActivityWidget()
    }
}
