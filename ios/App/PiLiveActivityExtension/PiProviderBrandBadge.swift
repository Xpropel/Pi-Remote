import SwiftUI

/// Official 24x24 vector AI provider brand badge for iOS Dynamic Island & Lock Screen Live Activities.
///
/// Mirrors Android's `ProviderBrandBitmap.java` 1:1 across all 43 mainstream AI model creators
/// & gateways using exact normalized 24x24 official SVG paths (@lobehub/icons-static-svg, MIT)
/// rendered natively via SwiftUI vector `Shape` layers with zero external bitmap dependencies.
@available(iOS 16.1, *)
enum PiProviderBrand: String, CaseIterable {
    case deepseek
    case anthropic
    case openai
    case google
    case qwen
    case zhipu
    case moonshot
    case minimax
    case stepfun
    case doubao
    case xai
    case mistral
    case meta
    case baidu
    case hunyuan
    case yi
    case baichuan
    case spark
    case xiaomi
    case longcat
    case internlm
    case sensenova
    case cohere
    case perplexity
    case nvidia
    case microsoft
    case amazon
    case openrouter
    case siliconcloud
    case groq
    case ollama
    case github
    case azure
    case huggingface
    case together
    case fireworks
    case cloudflare
    case cerebras
    case modelscope
    case vllm
    case lmstudio
    case deepinfra
    case vercel
    case generic

    private static func compile(_ pattern: String) -> NSRegularExpression? {
        try? NSRegularExpression(pattern: pattern, options: [])
    }

    // Stage 1: Model creators / families (matched first on modelId, then provider)
    private static let creatorRules: [(NSRegularExpression?, PiProviderBrand)] = [
        (compile(#"deepseek|\bds[-_]?v?\d|\bds[-_]?r\d"#), .deepseek),
        (compile(#"anthropic|claude|sonnet|opus|haiku"#), .anthropic),
        (compile(#"openai|chatgpt|\bgpt(?:\b|[-_.\s]?\d)|codex|\bo[1345](?:[-_.\s]|$)|dall[-_]?e|whisper"#), .openai),
        (compile(#"gemini|gemma|\bgoogle\b|imagen|\bveo[-_\s]?\d|\bpalm\b"#), .google),
        (compile(#"qwen|\bqwq\b|\bqvq\b|tongyi|alibaba|dashscope|wanx"#), .qwen),
        (compile(#"zhipu|bigmodel|chatglm|codegeex|\bglm[-_.\s]?\d|\bz\.ai\b|\bzai\b"#), .zhipu),
        (compile(#"moonshot|kimi"#), .moonshot),
        (compile(#"minimax|abab"#), .minimax),
        (compile(#"stepfun|\bstep[-_.\s]?\d"#), .stepfun),
        (compile(#"doubao|bytedance|volcengine|volces|\bseed[-_](?:1|2|coder|thinking|oss|pro)"#), .doubao),
        (compile(#"\bxai\b|x-ai|grok"#), .xai),
        (compile(#"mistral|mixtral|codestral|pixtral|ministral|devstral|magistral"#), .mistral),
        (compile(#"\bmeta\b|meta[-_]llama|\bllama|\bcode[-_]?llama"#), .meta),
        (compile(#"baidu|wenxin|ernie|qianfan"#), .baidu),
        (compile(#"hunyuan|tencent"#), .hunyuan),
        (compile(#"01[-_]?ai|lingyi|\byi[-_.]?(?:\d|large|medium|lightning|vision|coder|spark|vl)"#), .yi),
        (compile(#"baichuan"#), .baichuan),
        (compile(#"iflytek|xinghuo|\bspark[-_.\s]?(?:desk|lite|pro|max|ultra|v?\d|x\d|general)"#), .spark),
        (compile(#"xiaomi|\bmimo[-_.\s]?(?:v?\d|pro|flash|vl|audio)"#), .xiaomi),
        (compile(#"longcat|meituan"#), .longcat),
        (compile(#"internlm|internvl|shusheng"#), .internlm),
        (compile(#"sensenova|sensetime"#), .sensenova),
        (compile(#"cohere|\bcommand[-_](?:r|a|light|nightly)|\baya[-_]"#), .cohere),
        (compile(#"perplexity|\bsonar(?:[-_]|$)"#), .perplexity),
        (compile(#"nvidia|nemotron"#), .nvidia),
        (compile(#"\bphi[-_.]?\d|microsoft"#), .microsoft),
        (compile(#"\bnova[-_](?:pro|lite|micro|premier|sonic|canvas|reel|2)"#), .amazon),
    ]

    // Stage 2: Gateways, cloud hosts & local runtimes (fallback)
    private static let hostRules: [(NSRegularExpression?, PiProviderBrand)] = [
        (compile(#"openrouter"#), .openrouter),
        (compile(#"siliconflow|siliconcloud"#), .siliconcloud),
        (compile(#"\bgroq\b"#), .groq),
        (compile(#"\bollama\b"#), .ollama),
        (compile(#"copilot|github"#), .github),
        (compile(#"azure"#), .azure),
        (compile(#"bedrock|amazon"#), .amazon),
        (compile(#"vertex"#), .google),
        (compile(#"huggingface|\bhf[-_]?inference\b"#), .huggingface),
        (compile(#"together"#), .together),
        (compile(#"fireworks"#), .fireworks),
        (compile(#"cloudflare"#), .cloudflare),
        (compile(#"cerebras"#), .cerebras),
        (compile(#"modelscope"#), .modelscope),
        (compile(#"\bvllm\b"#), .vllm),
        (compile(#"lm[-_]?studio"#), .lmstudio),
        (compile(#"deepinfra"#), .deepinfra),
        (compile(#"vercel"#), .vercel),
    ]

    private static func firstMatch(in text: String, rules: [(NSRegularExpression?, PiProviderBrand)]) -> PiProviderBrand? {
        guard !text.isEmpty else { return nil }
        let nsRange = NSRange(text.startIndex..<text.endIndex, in: text)
        for (regex, brand) in rules {
            if let regex, regex.firstMatch(in: text, options: [], range: nsRange) != nil {
                return brand
            }
        }
        return nil
    }

    static func resolve(provider: String, modelId: String) -> PiProviderBrand {
        let m = modelId.lowercased()
        let p = provider.lowercased()
        if let hit = firstMatch(in: m, rules: creatorRules) { return hit }
        if let hit = firstMatch(in: p, rules: creatorRules) { return hit }
        if let hit = firstMatch(in: p, rules: hostRules) { return hit }
        if let hit = firstMatch(in: m, rules: hostRules) { return hit }
        return .generic
    }
}

// MARK: - Vector Layer Primitives (24x24 normalized space)

@available(iOS 16.1, *)
private enum PiBrandLayer {
    case solid(d: String, argb: UInt32, eo: Bool)
    case gradient(
        d: String,
        userSpace: Bool,
        x1: CGFloat,
        y1: CGFloat,
        x2: CGFloat,
        y2: CGFloat,
        argbs: [UInt32],
        stops: [CGFloat],
        eo: Bool
    )
    case circle(cx: CGFloat, cy: CGFloat, r: CGFloat, argb: UInt32)
    case oval(l: CGFloat, t: CGFloat, r: CGFloat, b: CGFloat, argb: UInt32)
}

@available(iOS 16.1, *)
private func piColorFromARGB(_ argb: UInt32) -> Color {
    let a = Double((argb >> 24) & 0xFF) / 255.0
    let r = Double((argb >> 16) & 0xFF) / 255.0
    let g = Double((argb >> 8) & 0xFF) / 255.0
    let b = Double(argb & 0xFF) / 255.0
    return Color(.sRGB, red: r, green: g, blue: b, opacity: a)
}

@available(iOS 16.1, *)
private struct PiNormEllipseShape: Shape {
    let l: CGFloat
    let t: CGFloat
    let r: CGFloat
    let b: CGFloat

    func path(in rect: CGRect) -> Path {
        let sx = rect.width / 24.0
        let sy = rect.height / 24.0
        let box = CGRect(
            x: rect.minX + l * sx,
            y: rect.minY + t * sy,
            width: (r - l) * sx,
            height: (b - t) * sy
        )
        return Path(ellipseIn: box)
    }
}

// MARK: - Compact SVG Path Parser (24x24 normalized coordinate space)

@available(iOS 16.1, *)
private struct PiSvgPathShape: Shape {
    let d: String

    func path(in rect: CGRect) -> Path {
        let raw = PiSvgPathParser.parse(d)
        let sx = rect.width / 24.0
        let sy = rect.height / 24.0
        var transform = CGAffineTransform(translationX: rect.minX, y: rect.minY)
        transform = transform.scaledBy(x: sx, y: sy)
        return raw.applying(transform)
    }
}

@available(iOS 16.1, *)
private enum PiSvgPathParser {
    private static let cacheLock = NSLock()
    private static var cache: [String: Path] = [:]

    static func parse(_ d: String) -> Path {
        cacheLock.lock()
        if let hit = cache[d] {
            cacheLock.unlock()
            return hit
        }
        cacheLock.unlock()

        let built = buildPath(from: d)
        cacheLock.lock()
        cache[d] = built
        cacheLock.unlock()
        return built
    }

    private static func buildPath(from d: String) -> Path {
        var path = Path()
        let chars = Array(d.unicodeScalars)
        let n = chars.count
        var i = 0

        func skipSep() {
            while i < n {
                let v = chars[i].value
                if v == 0x20 || v == 0x09 || v == 0x0A || v == 0x0D || v == 0x2C {
                    i += 1
                } else {
                    break
                }
            }
        }

        func isCommand(_ sc: UnicodeScalar) -> Bool {
            let v = sc.value
            return (v >= 65 && v <= 90) || (v >= 97 && v <= 122)
        }

        func readFlag() -> Bool? {
            skipSep()
            guard i < n else { return nil }
            let ch = chars[i]
            if ch == "0" { i += 1; return false }
            if ch == "1" { i += 1; return true }
            return nil
        }

        func readNumber() -> Double? {
            skipSep()
            guard i < n else { return nil }
            let start = i
            if chars[i] == "+" || chars[i] == "-" { i += 1 }
            var hasDigit = false
            while i < n && chars[i].value >= 48 && chars[i].value <= 57 {
                hasDigit = true
                i += 1
            }
            if i < n && chars[i] == "." {
                i += 1
                while i < n && chars[i].value >= 48 && chars[i].value <= 57 {
                    hasDigit = true
                    i += 1
                }
            }
            guard hasDigit else {
                i = start
                return nil
            }
            if i < n && (chars[i] == "e" || chars[i] == "E") {
                let expStart = i
                i += 1
                if i < n && (chars[i] == "+" || chars[i] == "-") { i += 1 }
                var expDigits = false
                while i < n && chars[i].value >= 48 && chars[i].value <= 57 {
                    expDigits = true
                    i += 1
                }
                if !expDigits { i = expStart }
            }
            let str = String(String.UnicodeScalarView(chars[start..<i]))
            return Double(str)
        }

        var cx: Double = 0, cy: Double = 0
        var sx: Double = 0, sy: Double = 0
        var lastCtrlX: Double = 0, lastCtrlY: Double = 0
        var lastCmd: UnicodeScalar = " "
        var cmd: UnicodeScalar = " "

        while i < n {
            skipSep()
            guard i < n else { break }
            if isCommand(chars[i]) {
                cmd = chars[i]
                i += 1
            } else if cmd == " " {
                break
            }

            switch cmd {
            case "M", "m":
                guard let x = readNumber(), let y = readNumber() else { i = n; break }
                let nx = (cmd == "m") ? cx + x : x
                let ny = (cmd == "m") ? cy + y : y
                path.move(to: CGPoint(x: nx, y: ny))
                cx = nx; cy = ny; sx = nx; sy = ny
                lastCtrlX = cx; lastCtrlY = cy
                lastCmd = cmd
                cmd = (cmd == "m") ? "l" : "L"

            case "L", "l":
                guard let x = readNumber(), let y = readNumber() else { i = n; break }
                let nx = (cmd == "l") ? cx + x : x
                let ny = (cmd == "l") ? cy + y : y
                path.addLine(to: CGPoint(x: nx, y: ny))
                cx = nx; cy = ny
                lastCtrlX = cx; lastCtrlY = cy
                lastCmd = cmd

            case "H", "h":
                guard let x = readNumber() else { i = n; break }
                let nx = (cmd == "h") ? cx + x : x
                path.addLine(to: CGPoint(x: nx, y: cy))
                cx = nx
                lastCtrlX = cx; lastCtrlY = cy
                lastCmd = cmd

            case "V", "v":
                guard let y = readNumber() else { i = n; break }
                let ny = (cmd == "v") ? cy + y : y
                path.addLine(to: CGPoint(x: cx, y: ny))
                cy = ny
                lastCtrlX = cx; lastCtrlY = cy
                lastCmd = cmd

            case "C", "c":
                guard let x1 = readNumber(), let y1 = readNumber(),
                      let x2 = readNumber(), let y2 = readNumber(),
                      let x = readNumber(), let y = readNumber() else { i = n; break }
                let rel = (cmd == "c")
                let c1x = rel ? cx + x1 : x1, c1y = rel ? cy + y1 : y1
                let c2x = rel ? cx + x2 : x2, c2y = rel ? cy + y2 : y2
                let nx = rel ? cx + x : x, ny = rel ? cy + y : y
                path.addCurve(
                    to: CGPoint(x: nx, y: ny),
                    control1: CGPoint(x: c1x, y: c1y),
                    control2: CGPoint(x: c2x, y: c2y)
                )
                lastCtrlX = c2x; lastCtrlY = c2y
                cx = nx; cy = ny
                lastCmd = cmd

            case "S", "s":
                guard let x2 = readNumber(), let y2 = readNumber(),
                      let x = readNumber(), let y = readNumber() else { i = n; break }
                let rel = (cmd == "s")
                let c1x: Double
                let c1y: Double
                if lastCmd == "C" || lastCmd == "c" || lastCmd == "S" || lastCmd == "s" {
                    c1x = 2 * cx - lastCtrlX
                    c1y = 2 * cy - lastCtrlY
                } else {
                    c1x = cx; c1y = cy
                }
                let c2x = rel ? cx + x2 : x2, c2y = rel ? cy + y2 : y2
                let nx = rel ? cx + x : x, ny = rel ? cy + y : y
                path.addCurve(
                    to: CGPoint(x: nx, y: ny),
                    control1: CGPoint(x: c1x, y: c1y),
                    control2: CGPoint(x: c2x, y: c2y)
                )
                lastCtrlX = c2x; lastCtrlY = c2y
                cx = nx; cy = ny
                lastCmd = cmd

            case "Q", "q":
                guard let x1 = readNumber(), let y1 = readNumber(),
                      let x = readNumber(), let y = readNumber() else { i = n; break }
                let rel = (cmd == "q")
                let qx = rel ? cx + x1 : x1, qy = rel ? cy + y1 : y1
                let nx = rel ? cx + x : x, ny = rel ? cy + y : y
                path.addQuadCurve(to: CGPoint(x: nx, y: ny), control: CGPoint(x: qx, y: qy))
                lastCtrlX = qx; lastCtrlY = qy
                cx = nx; cy = ny
                lastCmd = cmd

            case "A", "a":
                guard let rxIn = readNumber(), let ryIn = readNumber(),
                      let xAxisRot = readNumber(),
                      let largeArc = readFlag(), let sweep = readFlag(),
                      let x = readNumber(), let y = readNumber() else { i = n; break }
                let rel = (cmd == "a")
                let nx = rel ? cx + x : x
                let ny = rel ? cy + y : y
                addSvgArc(
                    to: &path,
                    x0: cx, y0: cy,
                    rxIn: rxIn, ryIn: ryIn,
                    angleDeg: xAxisRot,
                    largeArc: largeArc, sweep: sweep,
                    x1: nx, y1: ny
                )
                cx = nx; cy = ny
                lastCtrlX = cx; lastCtrlY = cy
                lastCmd = cmd

            case "Z", "z":
                path.closeSubpath()
                cx = sx; cy = sy
                lastCtrlX = cx; lastCtrlY = cy
                lastCmd = cmd
                cmd = " "

            default:
                i = n
            }
        }
        return path
    }

    /// Standard W3C SVG F.6.5 elliptical arc conversion into cubic bezier segments.
    private static func addSvgArc(
        to path: inout Path,
        x0: Double, y0: Double,
        rxIn: Double, ryIn: Double,
        angleDeg: Double,
        largeArc: Bool, sweep: Bool,
        x1: Double, y1: Double
    ) {
        if abs(x0 - x1) < 1e-9 && abs(y0 - y1) < 1e-9 { return }
        var rx = abs(rxIn)
        var ry = abs(ryIn)
        if rx < 1e-9 || ry < 1e-9 {
            path.addLine(to: CGPoint(x: x1, y: y1))
            return
        }

        let phi = angleDeg * .pi / 180.0
        let cosPhi = cos(phi)
        let sinPhi = sin(phi)

        let dx2 = (x0 - x1) / 2.0
        let dy2 = (y0 - y1) / 2.0
        let x1p = cosPhi * dx2 + sinPhi * dy2
        let y1p = -sinPhi * dx2 + cosPhi * dy2

        let lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry)
        if lambda > 1.0 {
            let scale = sqrt(lambda)
            rx *= scale
            ry *= scale
        }

        let rx2 = rx * rx
        let ry2 = ry * ry
        let x1p2 = x1p * x1p
        let y1p2 = y1p * y1p

        let num = max(0.0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2)
        let den = rx2 * y1p2 + ry2 * x1p2
        let coef = (largeArc == sweep ? -1.0 : 1.0) * (den > 1e-12 ? sqrt(num / den) : 0.0)
        let cxp = coef * (rx * y1p / ry)
        let cyp = coef * (-ry * x1p / rx)

        let cxCenter = cosPhi * cxp - sinPhi * cyp + (x0 + x1) / 2.0
        let cyCenter = sinPhi * cxp + cosPhi * cyp + (y0 + y1) / 2.0

        func vecAngle(_ ux: Double, _ uy: Double, _ vx: Double, _ vy: Double) -> Double {
            let dot = ux * vx + uy * vy
            let mag = sqrt((ux * ux + uy * uy) * (vx * vx + vy * vy))
            let ratio = max(-1.0, min(1.0, mag > 1e-12 ? dot / mag : 1.0))
            let sign = (ux * vy - uy * vx) < 0 ? -1.0 : 1.0
            return sign * acos(ratio)
        }

        let theta1 = vecAngle(1.0, 0.0, (x1p - cxp) / rx, (y1p - cyp) / ry)
        var dTheta = vecAngle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry)
        if !sweep && dTheta > 0 { dTheta -= 2.0 * .pi }
        else if sweep && dTheta < 0 { dTheta += 2.0 * .pi }

        let segs = max(1, Int(ceil(abs(dTheta) / (.pi / 2.0))))
        let delta = dTheta / Double(segs)
        let alpha = (4.0 / 3.0) * tan(delta / 4.0)

        for seg in 0..<segs {
            let t1 = theta1 + Double(seg) * delta
            let t2 = t1 + delta
            let cos1 = cos(t1), sin1 = sin(t1)
            let cos2 = cos(t2), sin2 = sin(t2)

            let e1x = cos1 - alpha * sin1
            let e1y = sin1 + alpha * cos1
            let e2x = cos2 + alpha * sin2
            let e2y = sin2 - alpha * cos2

            func mapPt(_ px: Double, _ py: Double) -> CGPoint {
                let x = cosPhi * (rx * px) - sinPhi * (ry * py) + cxCenter
                let y = sinPhi * (rx * px) + cosPhi * (ry * py) + cyCenter
                return CGPoint(x: x, y: y)
            }

            path.addCurve(
                to: mapPt(cos2, sin2),
                control1: mapPt(e1x, e1y),
                control2: mapPt(e2x, e2y)
            )
        }
    }
}

// MARK: - Official Normalized 24x24 Brand Catalog (43 brands — 1:1 parity with Android ProviderBrandBitmap.java)

@available(iOS 16.1, *)
private enum PiBrandCatalog {
    static let genericDiamond: [PiBrandLayer] = [
        .solid(d: "M 12 3.5 L 14.5 9.5 L 20.5 12 L 14.5 14.5 L 12 20.5 L 9.5 14.5 L 3.5 12 L 9.5 9.5 Z", argb: 0xFFE4E4E7, eo: false),
    ]

    static func layers(for brand: PiProviderBrand) -> [PiBrandLayer] {
        switch brand {
        case .deepseek:
            return [
            .solid(d: "M 23.748 4.482 c -.254 -.124 -.364 .113 -.512 .234 c -.051 .039 -.094 .09 -.137 .136 c -.372 .397 -.806 .657 -1.373 .626 c -.829 -.046 -1.537 .214 -2.163 .848 c -.133 -.782 -.575 -1.248 -1.247 -1.548 c -.352 -.156 -.708 -.311 -.955 -.65 c -.172 -.241 -.219 -.51 -.305 -.774 c -.055 -.16 -.11 -.323 -.293 -.35 c -.2 -.031 -.278 .136 -.356 .276 c -.313 .572 -.434 1.202 -.422 1.84 c .027 1.436 .633 2.58 1.838 3.393 c .137 .093 .172 .187 .129 .323 c -.082 .28 -.18 .552 -.266 .833 c -.055 .179 -.137 .217 -.329 .14 a 5.526 5.526 0 0 1 -1.736 -1.18 c -.857 -.828 -1.631 -1.742 -2.597 -2.458 a 11.365 11.365 0 0 0 -.689 -.471 c -.985 -.957 .13 -1.743 .388 -1.836 c .27 -.098 .093 -.432 -.779 -.428 c -.872 .004 -1.67 .295 -2.687 .684 a 3.055 3.055 0 0 1 -.465 .137 a 9.597 9.597 0 0 0 -2.883 -.102 c -1.885 .21 -3.39 1.102 -4.497 2.623 C .082 8.606 -.231 10.684 .152 12.85 c .403 2.284 1.569 4.175 3.36 5.653 c 1.858 1.533 3.997 2.284 6.438 2.14 c 1.482 -.085 3.133 -.284 4.994 -1.86 c .47 .234 .962 .327 1.78 .397 c .63 .059 1.236 -.03 1.705 -.128 c .735 -.156 .684 -.837 .419 -.961 c -2.155 -1.004 -1.682 -.595 -2.113 -.926 c 1.096 -1.296 2.746 -2.642 3.392 -7.003 c .05 -.347 .007 -.565 0 -.845 c -.004 -.17 .035 -.237 .23 -.256 a 4.173 4.173 0 0 0 1.545 -.475 c 1.396 -.763 1.96 -2.015 2.093 -3.517 c .02 -.23 -.004 -.467 -.247 -.588 z M 11.581 18 c -2.089 -1.642 -3.102 -2.183 -3.52 -2.16 c -.392 .024 -.321 .471 -.235 .763 c .09 .288 .207 .486 .371 .739 c .114 .167 .192 .416 -.113 .603 c -.673 .416 -1.842 -.14 -1.897 -.167 c -1.361 -.802 -2.5 -1.86 -3.301 -3.307 c -.774 -1.393 -1.224 -2.887 -1.298 -4.482 c -.02 -.386 .093 -.522 .477 -.592 a 4.696 4.696 0 0 1 1.529 -.039 c 2.132 .312 3.946 1.265 5.468 2.774 c .868 .86 1.525 1.887 2.202 2.891 c .72 1.066 1.494 2.082 2.48 2.914 c .348 .292 .625 .514 .891 .677 c -.802 .09 -2.14 .11 -3.054 -.614 z m 1 -6.44 a .306 .306 0 0 1 .415 -.287 a .302 .302 0 0 1 .2 .288 a .306 .306 0 0 1 -.31 .307 a .303 .303 0 0 1 -.304 -.308 z m 3.11 1.596 c -.2 .081 -.399 .151 -.59 .16 a 1.245 1.245 0 0 1 -.798 -.254 c -.274 -.23 -.47 -.358 -.552 -.758 a 1.73 1.73 0 0 1 .016 -.588 c .07 -.327 -.008 -.537 -.239 -.727 c -.187 -.156 -.426 -.199 -.688 -.199 a .559 .559 0 0 1 -.254 -.078 c -.11 -.054 -.2 -.19 -.114 -.358 c .028 -.054 .16 -.186 .192 -.21 c .356 -.202 .767 -.136 1.146 .016 c .352 .144 .618 .408 1.001 .782 c .391 .451 .462 .576 .685 .914 c .176 .265 .336 .537 .445 .848 c .067 .195 -.019 .354 -.25 .452 z", argb: 0xFF4D6BFE, eo: false),
            ]
        case .anthropic:
            return [
            .solid(d: "M 4.709 15.955 l 4.72 -2.647 l .08 -.23 l -.08 -.128 H 9.2 l -.79 -.048 l -2.698 -.073 l -2.339 -.097 l -2.266 -.122 l -.571 -.121 L 0 11.784 l .055 -.352 l .48 -.321 l .686 .06 l 1.52 .103 l 2.278 .158 l 1.652 .097 l 2.449 .255 h .389 l .055 -.157 l -.134 -.098 l -.103 -.097 l -2.358 -1.596 l -2.552 -1.688 l -1.336 -.972 l -.724 -.491 l -.364 -.462 l -.158 -1.008 l .656 -.722 l .881 .06 l .225 .061 l .893 .686 l 1.908 1.476 l 2.491 1.833 l .365 .304 l .145 -.103 l .019 -.073 l -.164 -.274 l -1.355 -2.446 l -1.446 -2.49 l -.644 -1.032 l -.17 -.619 a 2.97 2.97 0 0 1 -.104 -.729 L 6.283 .134 L 6.696 0 l .996 .134 l .42 .364 l .62 1.414 l 1.002 2.229 l 1.555 3.03 l .456 .898 l .243 .832 l .091 .255 h .158 V 9.01 l .128 -1.706 l .237 -2.095 l .23 -2.695 l .08 -.76 l .376 -.91 l .747 -.492 l .584 .28 l .48 .685 l -.067 .444 l -.286 1.851 l -.559 2.903 l -.364 1.942 h .212 l .243 -.242 l .985 -1.306 l 1.652 -2.064 l .73 -.82 l .85 -.904 l .547 -.431 h 1.033 l .76 1.129 l -.34 1.166 l -1.064 1.347 l -.881 1.142 l -1.264 1.7 l -.79 1.36 l .073 .11 l .188 -.02 l 2.856 -.606 l 1.543 -.28 l 1.841 -.315 l .833 .388 l .091 .395 l -.328 .807 l -1.969 .486 l -2.309 .462 l -3.439 .813 l -.042 .03 l .049 .061 l 1.549 .146 l .662 .036 h 1.622 l 3.02 .225 l .79 .522 l .474 .638 l -.079 .485 l -1.215 .62 l -1.64 -.389 l -3.829 -.91 l -1.312 -.329 h -.182 v .11 l 1.093 1.068 l 2.006 1.81 l 2.509 2.33 l .127 .578 l -.322 .455 l -.34 -.049 l -2.205 -1.657 l -.851 -.747 l -1.926 -1.62 h -.128 v .17 l .444 .649 l 2.345 3.521 l .122 1.08 l -.17 .353 l -.608 .213 l -.668 -.122 l -1.374 -1.925 l -1.415 -2.167 l -1.143 -1.943 l -.14 .08 l -.674 7.254 l -.316 .37 l -.729 .28 l -.607 -.461 l -.322 -.747 l .322 -1.476 l .389 -1.924 l .315 -1.53 l .286 -1.9 l .17 -.632 l -.012 -.042 l -.14 .018 l -1.434 1.967 l -2.18 2.945 l -1.726 1.845 l -.414 .164 l -.717 -.37 l .067 -.662 l .401 -.589 l 2.388 -3.036 l 1.44 -1.882 l .93 -1.086 l -.006 -.158 h -.055 L 4.132 18.56 l -1.13 .146 l -.487 -.456 l .061 -.746 l .231 -.243 l 1.908 -1.312 l -.006 .006 z", argb: 0xFFD97757, eo: false),
            ]
        case .openai:
            return [
            .solid(d: "M 9.205 8.658 v -2.26 c 0 -.19 .072 -.333 .238 -.428 l 4.543 -2.616 c .619 -.357 1.356 -.523 2.117 -.523 c 2.854 0 4.662 2.212 4.662 4.566 c 0 .167 0 .357 -.024 .547 l -4.71 -2.759 a .797 .797 0 0 0 -.856 0 l -5.97 3.473 z m 10.609 8.8 V 12.06 c 0 -.333 -.143 -.57 -.429 -.737 l -5.97 -3.473 l 1.95 -1.118 a .433 .433 0 0 1 .476 0 l 4.543 2.617 c 1.309 .76 2.189 2.378 2.189 3.948 c 0 1.808 -1.07 3.473 -2.76 4.163 z M 7.802 12.703 l -1.95 -1.142 c -.167 -.095 -.239 -.238 -.239 -.428 V 5.899 c 0 -2.545 1.95 -4.472 4.591 -4.472 c 1 0 1.927 .333 2.712 .928 L 8.23 5.067 c -.285 .166 -.428 .404 -.428 .737 v 6.898 z M 12 15.128 l -2.795 -1.57 v -3.33 L 12 8.658 l 2.795 1.57 v 3.33 L 12 15.128 z m 1.796 7.23 c -1 0 -1.927 -.332 -2.712 -.927 l 4.686 -2.712 c .285 -.166 .428 -.404 .428 -.737 v -6.898 l 1.974 1.142 c .167 .095 .238 .238 .238 .428 v 5.233 c 0 2.545 -1.974 4.472 -4.614 4.472 z m -5.637 -5.303 l -4.544 -2.617 c -1.308 -.761 -2.188 -2.378 -2.188 -3.948 A 4.482 4.482 0 0 1 4.21 6.327 v 5.423 c 0 .333 .143 .571 .428 .738 l 5.947 3.449 l -1.95 1.118 a .432 .432 0 0 1 -.476 0 z m -.262 3.9 c -2.688 0 -4.662 -2.021 -4.662 -4.519 c 0 -.19 .024 -.38 .047 -.57 l 4.686 2.71 c .286 .167 .571 .167 .856 0 l 5.97 -3.448 v 2.26 c 0 .19 -.07 .333 -.237 .428 l -4.543 2.616 c -.619 .357 -1.356 .523 -2.117 .523 z m 5.899 2.83 a 5.947 5.947 0 0 0 5.827 -4.756 C 22.287 18.339 24 15.84 24 13.296 c 0 -1.665 -.713 -3.282 -1.998 -4.448 c .119 -.5 .19 -.999 .19 -1.498 c 0 -3.401 -2.759 -5.947 -5.946 -5.947 c -.642 0 -1.26 .095 -1.88 .31 A 5.962 5.962 0 0 0 10.205 0 a 5.947 5.947 0 0 0 -5.827 4.757 C 1.713 5.447 0 7.945 0 10.49 c 0 1.666 .713 3.283 1.998 4.448 c -.119 .5 -.19 1 -.19 1.499 c 0 3.401 2.759 5.946 5.946 5.946 c .642 0 1.26 -.095 1.88 -.309 a 5.96 5.96 0 0 0 4.162 1.713 z", argb: 0xFFF4F4F5, eo: true),
            ]
        case .google:
            return [
            .solid(d: "M 20.616 10.835 a 14.147 14.147 0 0 1 -4.45 -3.001 a 14.111 14.111 0 0 1 -3.678 -6.452 a .503 .503 0 0 0 -.975 0 a 14.134 14.134 0 0 1 -3.679 6.452 a 14.155 14.155 0 0 1 -4.45 3.001 c -.65 .28 -1.318 .505 -2.002 .678 a .502 .502 0 0 0 0 .975 c .684 .172 1.35 .397 2.002 .677 a 14.147 14.147 0 0 1 4.45 3.001 a 14.112 14.112 0 0 1 3.679 6.453 a .502 .502 0 0 0 .975 0 c .172 -.685 .397 -1.351 .677 -2.003 a 14.145 14.145 0 0 1 3.001 -4.45 a 14.113 14.113 0 0 1 6.453 -3.678 a .503 .503 0 0 0 0 -.975 a 13.245 13.245 0 0 1 -2.003 -.678 z", argb: 0xFF3186FF, eo: false),
            .gradient(d: "M 20.616 10.835 a 14.147 14.147 0 0 1 -4.45 -3.001 a 14.111 14.111 0 0 1 -3.678 -6.452 a .503 .503 0 0 0 -.975 0 a 14.134 14.134 0 0 1 -3.679 6.452 a 14.155 14.155 0 0 1 -4.45 3.001 c -.65 .28 -1.318 .505 -2.002 .678 a .502 .502 0 0 0 0 .975 c .684 .172 1.35 .397 2.002 .677 a 14.147 14.147 0 0 1 4.45 3.001 a 14.112 14.112 0 0 1 3.679 6.453 a .502 .502 0 0 0 .975 0 c .172 -.685 .397 -1.351 .677 -2.003 a 14.145 14.145 0 0 1 3.001 -4.45 a 14.113 14.113 0 0 1 6.453 -3.678 a .503 .503 0 0 0 0 -.975 a 13.245 13.245 0 0 1 -2.003 -.678 z", userSpace: true, x1: 7.0, y1: 15.5, x2: 11.0, y2: 12.0, argbs: [0xFF08B962, 0x0008B962], stops: [0.0, 1.0], eo: false),
            .gradient(d: "M 20.616 10.835 a 14.147 14.147 0 0 1 -4.45 -3.001 a 14.111 14.111 0 0 1 -3.678 -6.452 a .503 .503 0 0 0 -.975 0 a 14.134 14.134 0 0 1 -3.679 6.452 a 14.155 14.155 0 0 1 -4.45 3.001 c -.65 .28 -1.318 .505 -2.002 .678 a .502 .502 0 0 0 0 .975 c .684 .172 1.35 .397 2.002 .677 a 14.147 14.147 0 0 1 4.45 3.001 a 14.112 14.112 0 0 1 3.679 6.453 a .502 .502 0 0 0 .975 0 c .172 -.685 .397 -1.351 .677 -2.003 a 14.145 14.145 0 0 1 3.001 -4.45 a 14.113 14.113 0 0 1 6.453 -3.678 a .503 .503 0 0 0 0 -.975 a 13.245 13.245 0 0 1 -2.003 -.678 z", userSpace: true, x1: 8.0, y1: 5.5, x2: 11.5, y2: 11.0, argbs: [0xFFF94543, 0x00F94543], stops: [0.0, 1.0], eo: false),
            .gradient(d: "M 20.616 10.835 a 14.147 14.147 0 0 1 -4.45 -3.001 a 14.111 14.111 0 0 1 -3.678 -6.452 a .503 .503 0 0 0 -.975 0 a 14.134 14.134 0 0 1 -3.679 6.452 a 14.155 14.155 0 0 1 -4.45 3.001 c -.65 .28 -1.318 .505 -2.002 .678 a .502 .502 0 0 0 0 .975 c .684 .172 1.35 .397 2.002 .677 a 14.147 14.147 0 0 1 4.45 3.001 a 14.112 14.112 0 0 1 3.679 6.453 a .502 .502 0 0 0 .975 0 c .172 -.685 .397 -1.351 .677 -2.003 a 14.145 14.145 0 0 1 3.001 -4.45 a 14.113 14.113 0 0 1 6.453 -3.678 a .503 .503 0 0 0 0 -.975 a 13.245 13.245 0 0 1 -2.003 -.678 z", userSpace: true, x1: 3.5, y1: 13.5, x2: 17.5, y2: 12.0, argbs: [0xFFFABC12, 0x00FABC12], stops: [0.0, 0.46], eo: false),
            ]
        case .qwen:
            return [
            .solid(d: "M 19.713 2.825 h -5.907 c 0 -.251 -.066 -.503 -.196 -.728 L 12.819 .728 A 1.46 1.46 0 0 0 11.559 0 h -1.58 c -.52 0 -1 .275 -1.26 .728 l -2.42 4.19 a 1.45 1.45 0 0 0 0 1.453 l .791 1.37 c .26 .448 .74 .727 1.26 .727 h 11.36 c .52 0 1 -.275 1.26 -.728 l .79 -1.37 a 1.45 1.45 0 0 0 0 -1.451 l -.79 -1.37 a 1.46 1.46 0 0 0 -1.26 -.728 z M .195 9.905 l 2.951 5.115 a 1.46 1.46 0 0 0 -.531 .531 l -.791 1.37 a 1.45 1.45 0 0 0 0 1.452 l .79 1.37 c .26 .448 .74 .727 1.26 .727 h 4.84 c .52 0 1 -.275 1.26 -.728 l .79 -1.37 a 1.45 1.45 0 0 0 0 -1.451 L 5.086 7.083 a 1.46 1.46 0 0 0 -1.26 -.728 h -1.58 c -.52 0 -1 .276 -1.26 .728 l -.79 1.37 a 1.45 1.45 0 0 0 0 1.452 m 15.888 13.367 l 2.951 -5.115 c .217 .125 .469 .196 .728 .196 h 1.582 c .52 0 1 -.275 1.26 -.728 l .79 -1.37 a 1.45 1.45 0 0 0 0 -1.451 l -2.42 -4.191 a 1.46 1.46 0 0 0 -1.259 -.728 h -1.582 c -.52 0 -1 .276 -1.259 .728 l -5.678 9.838 a 1.45 1.45 0 0 0 0 1.452 l .79 1.37 c .26 .448 .74 .727 1.26 .727 h 1.582 c .52 0 1 -.275 1.26 -.728 z", argb: 0xFF615CED, eo: false),
            ]
        case .zhipu:
            return [
            .solid(d: "M 11.991 23.503 a .24 .24 0 0 0 -.244 .248 a .24 .24 0 0 0 .244 .249 a .24 .24 0 0 0 .245 -.249 a .24 .24 0 0 0 -.22 -.247 l -.025 -.001 z M 9.671 5.365 a 1.697 1.697 0 0 1 1.099 2.132 l -.071 .172 l -.016 .04 l -.018 .054 c -.07 .16 -.104 .32 -.104 .498 c -.035 .71 .47 1.279 1.186 1.314 h .366 c 1.309 .053 2.338 1.173 2.286 2.523 c -.052 1.332 -1.152 2.38 -2.478 2.327 h -.174 c -.715 .018 -1.274 .64 -1.239 1.368 c 0 .124 .018 .23 .053 .337 c .209 .373 .54 .658 .96 .8 c .75 .23 1.517 -.125 1.9 -.782 l .018 -.035 c .402 -.64 1.17 -.96 1.92 -.711 c .854 .284 1.378 1.226 1.099 2.167 a 1.661 1.661 0 0 1 -2.077 1.102 a 1.711 1.711 0 0 1 -.907 -.711 l -.017 -.035 c -.2 -.323 -.463 -.58 -.851 -.711 l -.056 -.018 a 1.646 1.646 0 0 0 -1.954 .746 a 1.66 1.66 0 0 1 -1.065 .764 a 1.677 1.677 0 0 1 -1.989 -1.279 c -.209 -.906 .332 -1.83 1.257 -2.043 a 1.51 1.51 0 0 1 .296 -.035 h .018 c .68 -.071 1.151 -.622 1.116 -1.333 a 1.307 1.307 0 0 0 -.227 -.693 a 2.515 2.515 0 0 1 -.366 -1.403 a 2.39 2.39 0 0 1 .366 -1.208 c .14 -.195 .21 -.444 .227 -.693 c .018 -.71 -.506 -1.261 -1.186 -1.332 l -.07 -.018 a 1.43 1.43 0 0 1 -.299 -.07 l -.05 -.019 a 1.7 1.7 0 0 1 -1.047 -2.114 a 1.68 1.68 0 0 1 2.094 -1.101 z m -5.575 10.11 c .26 -.264 .639 -.367 .994 -.27 c .355 .096 .633 .379 .728 .74 c .095 .362 -.007 .748 -.267 1.013 c -.402 .41 -1.053 .41 -1.455 0 a 1.062 1.062 0 0 1 0 -1.482 z m 14.845 -.294 c .359 -.09 .738 .024 .992 .297 c .254 .274 .344 .665 .237 1.025 c -.107 .36 -.396 .634 -.756 .718 c -.551 .128 -1.1 -.22 -1.23 -.781 a 1.05 1.05 0 0 1 .757 -1.26 z m -.064 -4.39 c .314 .32 .49 .753 .49 1.206 c 0 .452 -.176 .886 -.49 1.206 c -.315 .32 -.74 .5 -1.185 .5 c -.444 0 -.87 -.18 -1.184 -.5 a 1.727 1.727 0 0 1 0 -2.412 a 1.654 1.654 0 0 1 2.369 0 z m -11.243 .163 c .364 .484 .447 1.128 .218 1.691 a 1.665 1.665 0 0 1 -2.188 .923 c -.855 -.36 -1.26 -1.358 -.907 -2.228 a 1.68 1.68 0 0 1 1.33 -1.038 c .593 -.08 1.183 .169 1.547 .652 z m 11.545 -4.221 c .368 0 .708 .2 .892 .524 c .184 .324 .184 .724 0 1.048 a 1.026 1.026 0 0 1 -.892 .524 c -.568 0 -1.03 -.47 -1.03 -1.048 c 0 -.579 .462 -1.048 1.03 -1.048 z m -14.358 0 c .368 0 .707 .2 .891 .524 c .184 .324 .184 .724 0 1.048 a 1.026 1.026 0 0 1 -.891 .524 c -.569 0 -1.03 -.47 -1.03 -1.048 c 0 -.579 .461 -1.048 1.03 -1.048 z m 10.031 -1.475 c .925 0 1.675 .764 1.675 1.706 s -.75 1.705 -1.675 1.705 s -1.674 -.763 -1.674 -1.705 c 0 -.942 .75 -1.706 1.674 -1.706 z m -2.626 -.684 c .362 -.082 .653 -.356 .761 -.718 a 1.062 1.062 0 0 0 -.238 -1.028 a 1.017 1.017 0 0 0 -.996 -.294 c -.547 .14 -.881 .7 -.752 1.257 c .13 .558 .675 .907 1.225 .783 z m 0 16.876 c .359 -.087 .644 -.36 .75 -.72 a 1.062 1.062 0 0 0 -.237 -1.019 a 1.018 1.018 0 0 0 -.985 -.301 a 1.037 1.037 0 0 0 -.762 .717 c -.108 .361 -.017 .754 .239 1.028 c .245 .263 .606 .377 .953 .305 l .043 -.01 z M 17.19 3.5 a .631 .631 0 0 0 .628 -.64 c 0 -.355 -.279 -.64 -.628 -.64 a .631 .631 0 0 0 -.628 .64 c 0 .355 .28 .64 .628 .64 z m -10.38 0 a .631 .631 0 0 0 .628 -.64 c 0 -.355 -.28 -.64 -.628 -.64 a .631 .631 0 0 0 -.628 .64 c 0 .355 .279 .64 .628 .64 z m -5.182 7.852 a .631 .631 0 0 0 -.628 .64 c 0 .354 .28 .639 .628 .639 a .63 .63 0 0 0 .627 -.606 l .001 -.034 a .62 .62 0 0 0 -.628 -.64 z m 5.182 9.13 a .631 .631 0 0 0 -.628 .64 c 0 .355 .279 .64 .628 .64 a .631 .631 0 0 0 .628 -.64 c 0 -.355 -.28 -.64 -.628 -.64 z m 10.38 .018 a .631 .631 0 0 0 -.628 .64 c 0 .355 .28 .64 .628 .64 a .631 .631 0 0 0 .628 -.64 c 0 -.355 -.279 -.64 -.628 -.64 z m 5.182 -9.148 a .631 .631 0 0 0 -.628 .64 c 0 .354 .279 .639 .628 .639 a .631 .631 0 0 0 .628 -.64 c 0 -.355 -.28 -.64 -.628 -.64 z m -.384 -4.992 a .24 .24 0 0 0 .244 -.249 a .24 .24 0 0 0 -.244 -.249 a .24 .24 0 0 0 -.244 .249 c 0 .142 .122 .249 .244 .249 z M 11.991 .497 a .24 .24 0 0 0 .245 -.248 A .24 .24 0 0 0 11.99 0 a .24 .24 0 0 0 -.244 .249 c 0 .133 .108 .236 .223 .247 l .021 .001 z M 2.011 6.36 a .24 .24 0 0 0 .245 -.249 a .24 .24 0 0 0 -.244 -.249 a .24 .24 0 0 0 -.244 .249 a .24 .24 0 0 0 .244 .249 z m 0 11.263 a .24 .24 0 0 0 -.243 .248 a .24 .24 0 0 0 .244 .249 a .24 .24 0 0 0 .244 -.249 a .252 .252 0 0 0 -.244 -.248 z m 19.995 -.018 a .24 .24 0 0 0 -.245 .248 a .24 .24 0 0 0 .245 .25 a .24 .24 0 0 0 .244 -.25 a .252 .252 0 0 0 -.244 -.248 z", argb: 0xFF3859FF, eo: false),
            ]
        case .moonshot:
            return [
            .solid(d: "M 21.846 0 a 1.923 1.923 0 1 1 0 3.846 H 20.15 a .226 .226 0 0 1 -.227 -.226 V 1.923 C 19.923 .861 20.784 0 21.846 0 z", argb: 0xFF1783FF, eo: false),
            .solid(d: "M 11.065 11.199 l 7.257 -7.2 c .137 -.136 .06 -.41 -.116 -.41 H 14.3 a .164 .164 0 0 0 -.117 .051 l -7.82 7.756 c -.122 .12 -.302 .013 -.302 -.179 V 3.82 c 0 -.127 -.083 -.23 -.185 -.23 H 3.186 c -.103 0 -.186 .103 -.186 .23 V 19.77 c 0 .128 .083 .23 .186 .23 h 2.69 c .103 0 .186 -.102 .186 -.23 v -3.25 c 0 -.069 .025 -.135 .069 -.178 l 2.424 -2.406 a .158 .158 0 0 1 .205 -.023 l 6.484 4.772 a 7.677 7.677 0 0 0 3.453 1.283 c .108 .012 .2 -.095 .2 -.23 v -3.06 c 0 -.117 -.07 -.212 -.164 -.227 a 5.028 5.028 0 0 1 -2.027 -.807 l -5.613 -4.064 c -.117 -.078 -.132 -.279 -.028 -.381 z", argb: 0xFFF4F4F5, eo: false),
            ]
        case .minimax:
            return [
            .gradient(d: "M 16.278 2 c 1.156 0 2.093 .927 2.093 2.07 v 12.501 a .74 .74 0 0 0 .744 .709 a .74 .74 0 0 0 .743 -.709 V 9.099 a 2.06 2.06 0 0 1 2.071 -2.049 A 2.06 2.06 0 0 1 24 9.1 v 6.561 a .649 .649 0 0 1 -.652 .645 a .649 .649 0 0 1 -.653 -.645 V 9.1 a .762 .762 0 0 0 -.766 -.758 a .762 .762 0 0 0 -.766 .758 v 7.472 a 2.037 2.037 0 0 1 -2.048 2.026 a 2.037 2.037 0 0 1 -2.048 -2.026 v -12.5 a .785 .785 0 0 0 -.788 -.753 a .785 .785 0 0 0 -.789 .752 l -.001 15.904 A 2.037 2.037 0 0 1 13.441 22 a 2.037 2.037 0 0 1 -2.048 -2.026 V 18.04 c 0 -.356 .292 -.645 .652 -.645 c .36 0 .652 .289 .652 .645 v 1.934 c 0 .263 .142 .506 .372 .638 c .23 .131 .514 .131 .744 0 a .734 .734 0 0 0 .372 -.638 V 4.07 c 0 -1.143 .937 -2.07 2.093 -2.07 z m -5.674 0 c 1.156 0 2.093 .927 2.093 2.07 v 11.523 a .648 .648 0 0 1 -.652 .645 a .648 .648 0 0 1 -.652 -.645 V 4.07 a .785 .785 0 0 0 -.789 -.78 a .785 .785 0 0 0 -.789 .78 v 14.013 a 2.06 2.06 0 0 1 -2.07 2.048 a 2.06 2.06 0 0 1 -2.071 -2.048 V 9.1 a .762 .762 0 0 0 -.766 -.758 a .762 .762 0 0 0 -.766 .758 v 3.8 a 2.06 2.06 0 0 1 -2.071 2.049 A 2.06 2.06 0 0 1 0 12.9 v -1.378 c 0 -.357 .292 -.646 .652 -.646 c .36 0 .653 .29 .653 .646 V 12.9 c 0 .418 .343 .757 .766 .757 s .766 -.339 .766 -.757 V 9.099 a 2.06 2.06 0 0 1 2.07 -2.048 a 2.06 2.06 0 0 1 2.071 2.048 v 8.984 c 0 .419 .343 .758 .767 .758 c .423 0 .766 -.339 .766 -.758 V 4.07 c 0 -1.143 .937 -2.07 2.093 -2.07 z", userSpace: false, x1: 0.0, y1: 0.5006, x2: 1.0018, y2: 0.5006, argbs: [0xFFE2167E, 0xFFFE603C], stops: [0.0, 1.0], eo: false),
            ]
        case .stepfun:
            return [
            .gradient(d: "M 22.012 0 h 1.032 v .927 H 24 v .968 h -.956 V 3.78 h -1.032 V 1.896 h -1.878 v -.97 h 1.878 V 0 z M 2.6 12.371 V 1.87 h .969 v 10.502 h -.97 z m 10.423 .66 h 10.95 v .918 h -6.208 v 9.579 h -4.742 V 13.03 z M 5.629 3.333 v 12.356 H 0 v 4.51 h 10.386 V 8 L 20.859 8 l -.003 -4.668 l -15.227 .001 z", userSpace: true, x1: 1.646, y1: 1.916, x2: 18.342, y2: 22.091, argbs: [0xFF01A9FF, 0xFF0160FF], stops: [0.0, 1.0], eo: true),
            ]
        case .doubao:
            return [
            .solid(d: "M 5.31 15.756 c .172 -3.75 1.883 -5.999 2.549 -6.739 c -3.26 2.058 -5.425 5.658 -6.358 8.308 v 1.12 C 1.501 21.513 4.226 24 7.59 24 a 6.59 6.59 0 0 0 2.2 -.375 c .353 -.12 .7 -.248 1.039 -.378 c .913 -.899 1.65 -1.91 2.243 -2.992 c -4.877 2.431 -7.974 .072 -7.763 -4.5 l .002 .001 z", argb: 0xFF1E37FC, eo: false),
            .solid(d: "M 22.57 10.283 c -1.212 -.901 -4.109 -2.404 -7.397 -2.8 c .295 3.792 .093 8.766 -2.1 12.773 a 12.782 12.782 0 0 1 -2.244 2.992 c 3.764 -1.448 6.746 -3.457 8.596 -5.219 c 2.82 -2.683 3.353 -5.178 3.361 -6.66 a 2.737 2.737 0 0 0 -.216 -1.084 v -.002 z", argb: 0xFF37E1BE, eo: false),
            .solid(d: "M 14.303 1.867 C 12.955 .7 11.248 0 9.39 0 C 7.532 0 5.883 .677 4.545 1.807 C 2.791 3.29 1.627 5.557 1.5 8.125 v 9.201 c .932 -2.65 3.097 -6.25 6.357 -8.307 c .5 -.318 1.025 -.595 1.569 -.829 c 1.883 -.801 3.878 -.932 5.746 -.706 c -.222 -2.83 -.718 -5.002 -.87 -5.617 h .001 z", argb: 0xFFA569FF, eo: false),
            .solid(d: "M 17.305 4.961 a 199.47 199.47 0 0 1 -1.08 -1.094 c -.202 -.213 -.398 -.419 -.586 -.622 l -1.333 -1.378 c .151 .615 .648 2.786 .869 5.617 c 3.288 .395 6.185 1.898 7.396 2.8 c -1.306 -1.275 -3.475 -3.487 -5.266 -5.323 z", argb: 0xFF1E37FC, eo: false),
            ]
        case .xai:
            return [
            .solid(d: "M 9.27 15.29 l 7.978 -5.897 c .391 -.29 .95 -.177 1.137 .272 c .98 2.369 .542 5.215 -1.41 7.169 c -1.951 1.954 -4.667 2.382 -7.149 1.406 l -2.711 1.257 c 3.889 2.661 8.611 2.003 11.562 -.953 c 2.341 -2.344 3.066 -5.539 2.388 -8.42 l .006 .007 c -.983 -4.232 .242 -5.924 2.75 -9.383 c .06 -.082 .12 -.164 .179 -.248 l -3.301 3.305 v -.01 L 9.267 15.292 M 7.623 16.723 c -2.792 -2.67 -2.31 -6.801 .071 -9.184 c 1.761 -1.763 4.647 -2.483 7.166 -1.425 l 2.705 -1.25 a 7.808 7.808 0 0 0 -1.829 -1 A 8.975 8.975 0 0 0 5.984 5.83 c -2.533 2.536 -3.33 6.436 -1.962 9.764 c 1.022 2.487 -.653 4.246 -2.34 6.022 c -.599 .63 -1.199 1.259 -1.682 1.925 l 7.62 -6.815", argb: 0xFFF4F4F5, eo: true),
            ]
        case .mistral:
            return [
            .solid(d: "M 3.428 3.4 h 3.429 v 3.428 H 3.428 V 3.4 z m 13.714 0 h 3.43 v 3.428 h -3.43 V 3.4 z", argb: 0xFFFFD800, eo: false),
            .solid(d: "M 3.428 6.828 h 6.857 v 3.429 H 3.429 V 6.828 z m 10.286 0 h 6.857 v 3.429 h -6.857 V 6.828 z", argb: 0xFFFFAF00, eo: false),
            .solid(d: "M 3.428 10.258 h 17.144 v 3.428 H 3.428 v -3.428 z", argb: 0xFFFF8205, eo: false),
            .solid(d: "M 3.428 13.686 h 3.429 v 3.428 H 3.428 v -3.428 z m 6.858 0 h 3.429 v 3.428 h -3.429 v -3.428 z m 6.856 0 h 3.43 v 3.428 h -3.43 v -3.428 z", argb: 0xFFFA500F, eo: false),
            .solid(d: "M 0 17.114 h 10.286 v 3.429 H 0 v -3.429 z m 13.714 0 H 24 v 3.429 H 13.714 v -3.429 z", argb: 0xFFE10500, eo: false),
            ]
        case .meta:
            return [
            .gradient(d: "M 6.897 4 h -.024 l -.031 2.615 h .022 c 1.715 0 3.046 1.357 5.94 6.246 l .175 .297 l .012 .02 l 1.62 -2.438 l -.012 -.019 a 48.763 48.763 0 0 0 -1.098 -1.716 a 28.01 28.01 0 0 0 -1.175 -1.629 C 10.413 4.932 8.812 4 6.896 4 z", userSpace: false, x1: 0.759, y1: 0.892, x2: 0.2631, y2: 0.1219, argbs: [0xFF0867DF, 0xFF0668E1, 0xFF0064E0], stops: [0.0006, 0.4539, 0.8591], eo: false),
            .gradient(d: "M 6.873 4 C 4.95 4.01 3.247 5.258 2.02 7.17 a 4.352 4.352 0 0 0 -.01 .017 l 2.254 1.231 l .011 -.017 c .718 -1.083 1.61 -1.774 2.568 -1.785 h .021 L 6.896 4 h -.023 z", userSpace: false, x1: 0.2167, y1: 0.7587, x2: 0.9707, y2: 0.2399, argbs: [0xFF0064DF, 0xFF0064E0], stops: [0.1323, 0.9988], eo: false),
            .gradient(d: "M 2.019 7.17 l -.011 .017 C 1.2 8.447 .598 9.995 .274 11.664 l -.005 .022 l 2.534 .6 l .004 -.022 c .27 -1.467 .786 -2.828 1.456 -3.845 l .011 -.017 L 2.02 7.17 z", userSpace: false, x1: 0.3826, y1: 0.8913, x2: 0.6089, y2: 0.1613, argbs: [0xFF0072EC, 0xFF0064DF], stops: [0.0147, 0.6881], eo: false),
            .gradient(d: "M 2.807 12.264 l -2.533 -.6 l -.005 .022 c -.177 .918 -.267 1.851 -.269 2.786 v .023 l 2.598 .233 v -.023 a 12.591 12.591 0 0 1 .21 -2.44 z", userSpace: false, x1: 0.4703, y1: 0.9019, x2: 0.5215, y2: 0.1574, argbs: [0xFF007CF6, 0xFF0072EC], stops: [0.0731, 0.9943], eo: false),
            .gradient(d: "M 2.677 15.537 a 5.462 5.462 0 0 1 -.079 -.813 v -.022 L 0 14.468 v .024 a 8.89 8.89 0 0 0 .146 1.652 l 2.535 -.585 a 4.106 4.106 0 0 1 -.004 -.022 z", userSpace: false, x1: 0.5215, y1: 0.583, x2: 0.4759, y2: 0.37, argbs: [0xFF007FF9, 0xFF007CF6], stops: [0.0731, 1.0], eo: false),
            .gradient(d: "M 3.27 16.89 c -.284 -.31 -.484 -.756 -.589 -1.328 l -.004 -.021 l -2.535 .585 l .004 .021 c .192 1.01 .568 1.85 1.106 2.487 l .014 .017 l 2.018 -1.745 a 2.106 2.106 0 0 1 -.015 -.016 z", userSpace: false, x1: 0.3769, y1: 0.125, x2: 0.6196, y2: 0.6362, argbs: [0xFF007FF9, 0xFF0082FB], stops: [0.0731, 1.0], eo: false),
            .solid(d: "M 10.78 9.654 c -1.528 2.35 -2.454 3.825 -2.454 3.825 c -2.035 3.2 -2.739 3.917 -3.871 3.917 a 1.545 1.545 0 0 1 -1.186 -.508 l -2.017 1.744 l .014 .017 C 2.01 19.518 3.058 20 4.356 20 c 1.963 0 3.374 -.928 5.884 -5.33 l 1.766 -3.13 a 41.283 41.283 0 0 0 -1.227 -1.886 z", argb: 0xFF0082FB, eo: false),
            .gradient(d: "M 13.502 5.946 l -.016 .016 c -.4 .43 -.786 .908 -1.16 1.416 c .378 .483 .768 1.024 1.175 1.63 c .48 -.743 .928 -1.345 1.367 -1.807 l .016 -.016 l -1.382 -1.24 z", userSpace: false, x1: 0.3481, y1: 0.6886, x2: 0.6231, y2: 0.2317, argbs: [0xFF007FF8, 0xFF0082FB], stops: [0.2799, 0.9141], eo: false),
            .solid(d: "M 20.918 5.713 C 19.853 4.633 18.583 4 17.225 4 c -1.432 0 -2.637 .787 -3.723 1.944 l -.016 .016 l 1.382 1.24 l .016 -.017 c .715 -.747 1.408 -1.12 2.176 -1.12 c .826 0 1.6 .39 2.27 1.075 l .015 .016 l 1.589 -1.425 l -.016 -.016 z", argb: 0xFF0082FB, eo: false),
            .gradient(d: "M 23.998 14.125 c -.06 -3.467 -1.27 -6.566 -3.064 -8.396 l -.016 -.016 l -1.588 1.424 l .015 .016 c 1.35 1.392 2.277 3.98 2.361 6.971 v .023 h 2.292 v -.022 z", userSpace: false, x1: 0.4376, y1: 0.0624, x2: 0.576, y2: 0.9851, argbs: [0xFF0082FB, 0xFF0081FA], stops: [0.0, 0.9995], eo: false),
            .gradient(d: "M 23.998 14.15 v -.023 h -2.292 v .022 c .004 .14 .006 .282 .006 .424 c 0 .815 -.121 1.474 -.368 1.95 l -.011 .022 l 1.708 1.782 l .013 -.02 c .62 -.96 .946 -2.293 .946 -3.91 c 0 -.083 0 -.165 -.002 -.247 z", userSpace: false, x1: 0.6006, y1: 0.0466, x2: 0.3988, y2: 0.6908, argbs: [0xFF0081FA, 0xFF0080F9], stops: [0.0619, 1.0], eo: false),
            .gradient(d: "M 21.344 16.52 l -.011 .02 c -.214 .402 -.519 .67 -.917 .787 l .778 2.462 a 3.493 3.493 0 0 0 .438 -.182 a 3.558 3.558 0 0 0 1.366 -1.218 l .044 -.065 l .012 -.02 l -1.71 -1.784 z", userSpace: false, x1: 0.3028, y1: 0.5932, x2: 0.6108, y2: 0.3324, argbs: [0xFF027AF3, 0xFF0080F9], stops: [0.0, 1.0], eo: false),
            .gradient(d: "M 19.92 17.393 c -.262 0 -.492 -.039 -.718 -.14 l -.798 2.522 c .449 .153 .927 .222 1.46 .222 c .492 0 .943 -.073 1.352 -.215 l -.78 -2.462 c -.167 .05 -.341 .075 -.517 .073 z", userSpace: false, x1: 0.2043, y1: 0.5, x2: 0.8211, y2: 0.5, argbs: [0xFF0377EF, 0xFF0279F1], stops: [0.0, 0.9994], eo: false),
            .gradient(d: "M 18.323 16.534 l -.014 -.017 l -1.836 1.914 l .016 .017 c .637 .682 1.246 1.105 1.937 1.337 l .797 -2.52 c -.291 -.125 -.573 -.353 -.9 -.731 z", userSpace: false, x1: 0.403, y1: 0.353, x2: 0.7239, y2: 0.5781, argbs: [0xFF0471E9, 0xFF0377EF], stops: [0.0019, 1.0], eo: false),
            .gradient(d: "M 18.309 16.515 c -.55 -.642 -1.232 -1.712 -2.303 -3.44 l -1.396 -2.336 l -.011 -.02 l -1.62 2.438 l .012 .02 l .989 1.668 c .959 1.61 1.74 2.774 2.493 3.585 l .016 .016 l 1.834 -1.914 a 2.353 2.353 0 0 1 -.014 -.017 z", userSpace: false, x1: 0.3225, y1: 0.1972, x2: 0.68, y2: 0.8491, argbs: [0xFF0867DF, 0xFF0471E9], stops: [0.2765, 1.0], eo: false),
            ]
        case .baidu:
            return [
            .gradient(d: "M 11.32 1.176 a 1.4 1.4 0 0 1 1.36 0 l 8.64 4.843 c .421 .234 .68 .67 .68 1.141 v 9.68 c 0 .472 -.259 .908 -.68 1.143 l -8.64 4.84 a 1.4 1.4 0 0 1 -1.36 0 l -8.64 -4.84 A 1.31 1.31 0 0 1 2 16.84 V 7.159 c 0 -.471 .259 -.907 .68 -1.142 l 8.64 -4.84 z m 7.42 13.839 V 8.227 L 12.002 12 L 12 19.551 l 6.059 -3.394 a 1.31 1.31 0 0 0 .68 -1.142 z M 12.68 4.833 a 1.393 1.393 0 0 0 -1.36 0 L 5.944 7.846 c -.421 .235 -.68 .67 -.68 1.142 v 6.027 c 0 .47 .259 .905 .68 1.142 l 2.795 1.566 V 11.09 a 1.546 1.546 0 0 0 .221 .79 a 1.527 1.527 0 0 1 -.216 -.834 l .004 -.094 l .02 -.15 l .018 -.084 l .017 -.062 l .039 -.117 l .062 -.142 l .035 -.065 l .081 -.13 l .094 -.122 l .084 -.091 l .08 -.075 l .125 -.1 l .071 -.048 l .134 -.076 l 5.87 -3.29 l -2.796 -1.566 z", userSpace: false, x1: 0.0915, y1: 0.7518, x2: 0.9053, y2: 0.2503, argbs: [0xFF0A51C3, 0xFF23A4FB], stops: [0.0, 1.0], eo: false),
            .solid(d: "M 12 11.088 c 0 -.875 -.73 -1.584 -1.631 -1.584 a 1.66 1.66 0 0 0 -.855 .237 c -.027 .016 -.055 .033 -.08 .05 a 2.361 2.361 0 0 0 -.123 .093 c -.022 .02 -.045 .038 -.066 .059 l -.048 .045 l -.063 .067 c -.014 .016 -.028 .031 -.04 .048 a 2.303 2.303 0 0 0 -.094 .125 l -.042 .069 a 1.7 1.7 0 0 0 -.07 .13 l -.036 .081 a .764 .764 0 0 0 -.022 .06 c -.01 .03 -.02 .058 -.028 .087 l -.017 .062 a .883 .883 0 0 0 -.03 .16 c -.002 .025 -.007 .05 -.008 .074 a 1.527 1.527 0 0 0 .213 .929 c .302 .508 .85 .792 1.414 .792 c .277 0 .558 -.068 .814 -.212 l .815 -.457 v -.914 L 12 11.088 z", argb: 0xFF012F8D, eo: false),
            ]
        case .hunyuan:
            return [
            .circle(cx: 12.0, cy: 12.0, r: 12.0, argb: 0xFF0055E9),
            .solid(d: "M 12 0 c .518 0 1.028 .033 1.528 .096 A 6.188 6.188 0 0 1 12.12 12.28 l -.12 .001 c -2.99 0 -5.242 2.179 -5.554 5.11 c -.223 2.086 .353 4.412 2.242 6.146 C 3.672 22.1 0 17.479 0 12 C 0 5.373 5.373 0 12 0 z", argb: 0xFFA8DFF5, eo: false),
            .solid(d: "M 5.286 5 a 2.438 2.438 0 0 1 .682 3.38 c -3.962 5.966 -3.215 10.743 2.648 15.136 C 3.636 22.056 0 17.452 0 12 c 0 -1.787 .39 -3.482 1.09 -5.006 c .253 -.435 .525 -.872 .817 -1.311 A 2.438 2.438 0 0 1 5.286 5 z", argb: 0xFF0055E9, eo: false),
            .solid(d: "M 12.98 .04 c .272 .021 .543 .053 .81 .093 c .583 .106 1.117 .254 1.538 .44 c 6.638 2.927 8.07 10.052 1.748 15.642 a 4.125 4.125 0 0 1 -5.822 -.358 c -1.51 -1.706 -1.3 -4.184 .357 -5.822 c .858 -.848 3.108 -1.223 4.045 -2.441 c 1.257 -1.634 2.122 -6.009 -2.523 -7.506 L 12.98 .039 z", argb: 0xFF00BCFF, eo: false),
            .solid(d: "M 13.528 .096 A 6.187 6.187 0 0 1 12 12.281 a 5.75 5.75 0 0 0 -1.71 .255 c .147 -.905 .595 -1.784 1.321 -2.501 c .858 -.848 3.108 -1.223 4.045 -2.441 c 1.27 -1.651 2.14 -6.104 -2.676 -7.554 c .184 .014 .367 .033 .548 .056 z", argb: 0xFFECECEE, eo: false),
            ]
        case .yi:
            return [
            .solid(d: "M 18.62 13.927 c .611 0 1.107 .505 1.107 1.128 v 5.817 c 0 .623 -.496 1.128 -1.108 1.128 a 1.118 1.118 0 0 1 -1.108 -1.128 v -5.817 c 0 -.623 .496 -1.128 1.108 -1.128 z M 16.59 3.052 a 1.094 1.094 0 0 1 1.562 -.129 c .466 .404 .522 1.116 .126 1.59 l -5.938 7.111 v 9.147 c 0 .624 -.496 1.129 -1.108 1.129 a 1.118 1.118 0 0 1 -1.108 -1.129 v -9.477 l .003 -.088 l .01 -.087 c .015 -.232 .102 -.462 .261 -.654 l 6.192 -7.413 z M 2.906 2.256 a 1.094 1.094 0 0 1 1.559 .157 l 4.387 5.45 a 1.142 1.142 0 0 1 -.155 1.587 a 1.094 1.094 0 0 1 -1.559 -.157 l -4.387 -5.45 a 1.144 1.144 0 0 1 .06 -1.498 l .095 -.09 z", argb: 0xFFF4F4F5, eo: true),
            .oval(l: 18.792, t: 9.313, r: 21.5, b: 12.071, argb: 0xFF00FF25),
            ]
        case .baichuan:
            return [
            .gradient(d: "M 7.333 2 h -3.2 l -2 4.333 V 17.8 L 0 22 h 5.2 l 2.028 -4.2 L 7.333 2 z m 7.334 0 h -5.2 v 20 h 5.2 V 2 z M 16.8 7.733 H 22 V 22 h -5.2 V 7.733 z M 22 2 h -5.2 v 4.133 H 22 V 2 z", userSpace: false, x1: 0.1776, y1: 0.0868, x2: 1.0, y2: 0.9132, argbs: [0xFFFEC13E, 0xFFFF6933], stops: [0.0, 1.0], eo: false),
            ]
        case .spark:
            return [
            .solid(d: "M 2 13.08 C 2 9.182 4.772 6.367 9.32 2.122 c -.65 7.883 6.41 8.272 5.023 12.214 c -.99 2.815 -4.244 1.949 -4.59 1.342 c 0 0 1.212 .347 1.385 -.866 c .174 -1.213 -2.252 -1.862 -3.81 -4.937 c -2.6 2.988 -.954 9.008 4.2 9.008 c 4.764 0 6.583 -4.937 4.894 -8.099 c 0 0 4.071 .693 4.418 3.811 c .346 3.119 -3.638 8.533 -9.095 8.403 C 6.288 22.868 2 18.84 2 13.08 z", argb: 0xFF3DC8F9, eo: false),
            .solid(d: "M 17.852 6.107 L 11.615 0 c -.52 5.933 .866 8.374 4.894 9.485 c 2.729 .753 3.307 1.04 4.504 2.772 c -.338 -2.407 -.78 -3.812 -3.161 -6.15 z", argb: 0xFFEA0100, eo: false),
            .solid(d: "M 9.033 18.323 c .709 .354 1.542 .56 2.495 .56 c 4.764 0 6.583 -4.937 4.894 -8.099 c 0 0 4.071 .693 4.418 3.811 c .156 1.403 -.565 3.27 -1.902 4.89 c -3.458 1.57 -7.29 .84 -9.905 -1.162 z", argb: 0xFF1652D8, eo: true),
            ]
        case .xiaomi:
            return [
            .solid(d: "M .958 15.936 a .459 .459 0 0 1 .459 .44 v 2.729 a .46 .46 0 0 1 -.918 0 v -2.729 a .459 .459 0 0 1 .459 -.44 z m 4.814 -2.035 a .46 .46 0 0 1 .553 .45 v 4.754 a .458 .458 0 1 1 -.918 0 V 15.48 L 3.74 17.202 a .462 .462 0 0 1 -.655 .016 a .462 .462 0 0 1 -.065 -.082 L .628 14.67 a .459 .459 0 0 1 .658 -.637 l 2.124 2.187 l 2.127 -2.188 a .46 .46 0 0 1 .235 -.13 z m 2.068 .004 a .46 .46 0 0 1 .458 .445 v 4.755 a .46 .46 0 0 1 -.458 .458 a .459 .459 0 0 1 -.458 -.458 V 14.35 a .459 .459 0 0 1 .458 -.445 z m 1.973 2.014 a .46 .46 0 0 1 .46 .457 v 2.729 a .46 .46 0 0 1 -.784 .324 a .46 .46 0 0 1 -.134 -.324 v -2.729 a .46 .46 0 0 1 .458 -.458 z m .002 -2.045 a .458 .458 0 0 1 .328 .157 l 2.127 2.19 l 2.125 -2.19 a .459 .459 0 0 1 .784 .318 v 4.756 a .46 .46 0 0 1 -.455 .458 a .46 .46 0 0 1 -.458 -.458 V 15.48 l -1.667 1.723 a .46 .46 0 0 1 -.65 .008 l -.005 -.005 c 0 -.002 -.002 -.002 -.004 -.003 l -2.455 -2.534 a .46 .46 0 0 1 -.008 -.667 a .461 .461 0 0 1 .338 -.128 z m 6.797 1.206 a .46 .46 0 0 1 .53 .651 A 1.966 1.966 0 0 0 19.81 18.4 a .462 .462 0 0 1 .623 .18 a .46 .46 0 0 1 -.181 .624 a 2.863 2.863 0 0 1 -1.38 .353 l -.142 -.004 a 2.88 2.88 0 0 1 -2.393 -4.263 a .461 .461 0 0 1 .274 -.21 z m .864 -.931 a 2.884 2.884 0 0 1 3.915 3.914 a .46 .46 0 0 1 -.402 .24 l -.057 -.004 a .458 .458 0 0 1 -.164 -.055 a .46 .46 0 0 1 -.182 -.622 a 1.967 1.967 0 0 0 -2.669 -2.67 a .459 .459 0 1 1 -.441 -.803 z M 9.59 6.368 c 1.481 0 1.696 1.202 1.696 1.654 v 2.648 h -.917 v -.432 c -.26 .346 -.792 .535 -1.36 .535 c -.133 0 -1.289 -.03 -1.384 -1.136 c -.082 -.932 .675 -1.61 2.053 -1.61 h .691 c 0 -.563 -.367 -.886 -.983 -.886 c -.44 .013 -.864 .174 -1.2 .458 l -.36 -.664 c .484 -.379 1.012 -.567 1.764 -.567 z m 4.427 .1 c 1.263 0 2.082 .97 2.083 2.15 c 0 1.181 -.824 2.154 -2.083 2.154 c -1.26 0 -2.084 -.972 -2.084 -2.152 c 0 -1.18 .82 -2.153 2.084 -2.153 z m 6.801 .015 c .68 0 1.202 .465 1.197 1.548 v 2.642 H 21.1 V 8.29 c 0 -.312 -.002 -.98 -.63 -.98 s -.628 .667 -.628 .838 v 2.524 h -.89 V 8.148 c 0 -.17 -.001 -.838 -.63 -.838 c -.628 0 -.628 .668 -.628 .98 v 2.383 h -.917 v -4.03 h .917 V 7 a 1.22 1.22 0 0 1 .947 -.516 c .398 0 .76 .193 .982 .686 a 1.321 1.321 0 0 1 1.195 -.686 z m -18.093 .872 l 1.457 -1.772 H 5.32 L 3.311 8.07 l 2.14 2.602 H 4.24 L 2.725 8.796 L 1.21 10.672 H 0 L 2.138 8.07 L .13 5.583 h 1.138 l 1.458 1.772 z m 4.149 3.317 h -.916 V 6.644 h .916 v 4.028 z m 16.99 0 h -.916 V 6.644 h .916 v 4.028 z M 9.925 8.71 c -1.055 0 -1.359 .412 -1.326 .742 c .032 .329 .324 .537 .757 .537 a 1.013 1.013 0 0 0 1.014 -.968 l .002 -.31 h -.447 z M 14.018 7.3 c -.663 0 -1.184 .487 -1.184 1.32 c 0 .832 .52 1.32 1.184 1.32 c .662 0 1.182 -.49 1.182 -1.32 c 0 -.832 -.52 -1.32 -1.182 -1.32 z M 6.417 5.001 a .568 .568 0 0 1 .587 .582 a .588 .588 0 0 1 -1.175 0 A .57 .57 0 0 1 6.417 5 z m 16.991 0 a .57 .57 0 0 1 .592 .582 a .588 .588 0 0 1 -1.174 0 a .57 .57 0 0 1 .357 -.542 a .572 .572 0 0 1 .225 -.04 z", argb: 0xFFF4F4F5, eo: true),
            ]
        case .longcat:
            return [
            .solid(d: "M .507 19.883 a .507 .507 0 0 1 -.489 -.642 L 4.29 3.745 a 1.013 1.013 0 0 1 1.533 -.578 l 5.622 3.687 a 1.013 1.013 0 0 0 1.11 0 L 18.2 3.165 a 1.013 1.013 0 0 1 1.532 .58 l 4.25 15.497 a .506 .506 0 0 1 -.49 .64 H 18.07 a 6.297 6.297 0 0 0 1.53 -4.115 v -.177 a 6.09 6.09 0 0 0 -1.513 -4.017 l -.697 -3.495 a .438 .438 0 0 0 -.694 -.266 L 14.07 9.781 a .748 .748 0 0 1 -.654 .121 a 5.156 5.156 0 0 0 -2.833 0 a .746 .746 0 0 1 -.653 -.121 L 7.302 7.81 a .435 .435 0 0 0 -.688 .269 l -.675 3.652 a 5.36 5.36 0 0 0 -1.539 3.76 v .333 c 0 1.474 .527 2.9 1.488 4.02 l .032 .038 H .507 z", argb: 0xFF29E154, eo: true),
            .solid(d: "M 9.213 16.843 h 1.52 v -3.546 h -1.29 l -.23 3.546 z m 5.573 0 h -1.52 v -3.546 h 1.29 l .23 3.546 z", argb: 0xFFF4F4F5, eo: false),
            ]
        case .internlm:
            return [
            .solid(d: "M 5.54 19.662 s 2.24 -.25 2.365 -.29 c .125 -.042 2.45 .082 2.45 .082 l 1.493 .374 l 1.37 .498 l .373 .125 l 2.033 -.748 l 2.45 -.373 l 1.659 .041 l 1.286 .166 l .54 .166 l -.042 2.242 l -1.12 -.291 l -2.159 -.166 l -1.494 .124 l -1.286 .291 l -1.161 .374 l -.83 .332 l -1.744 -.664 l -2.116 -.416 H 7.158 l -1.618 .291 v -2.158 z", argb: 0x80858599, eo: false),
            .solid(d: "M 13.46 23 c -3.773 -2.078 -7.78 -.832 -7.82 -.819 l -.453 .144 v -2.86 l .24 -.078 c .174 -.056 4.324 -1.354 8.366 .871 l -.333 .607 c -3.244 -1.786 -6.66 -1.115 -7.58 -.885 V 21.4 c 1.203 -.286 4.595 -.834 7.913 .993 L 13.46 23 V 23 z", argb: 0xFF858599, eo: false),
            .solid(d: "M 13.413 23 l -.334 -.607 c 3.319 -1.827 6.71 -1.279 7.914 -.993 v -1.419 c -.92 -.231 -4.337 -.9 -7.58 .885 l -.334 -.607 c 4.042 -2.225 8.192 -.927 8.366 -.87 l .24 .077 v 2.862 l -.452 -.147 c -.04 -.013 -4.046 -1.258 -7.82 .819 z", argb: 0xFF858599, eo: false),
            .solid(d: "M 17.756 16.476 a .904 .904 0 0 0 -.264 -.651 a .822 .822 0 0 0 -.632 -.255 a .997 .997 0 0 0 -.644 .293 c -.175 .212 -.26 .433 -.259 .685 a .874 .874 0 0 0 .256 .632 c .175 .187 .39 .272 .644 .255 c .246 0 .459 -.1 .633 -.293 a .97 .97 0 0 0 .268 -.667 l -.002 .001 z M 10.769 17.143 a .928 .928 0 0 0 .264 -.658 a .993 .993 0 0 0 -.262 -.679 a .908 .908 0 0 0 -.633 -.227 a 1.089 1.089 0 0 0 -.644 .274 a 1.005 1.005 0 0 0 -.265 .685 c 0 .25 .089 .465 .264 .643 c .17 .187 .383 .271 .636 .255 c .26 -.008 .471 -.1 .639 -.293 z", argb: 0x80858599, eo: false),
            .solid(d: "M 13.4 19.65 c -.693 0 -1.374 -.058 -1.895 -.192 c -1.403 -.36 -2.52 -1.01 -3.413 -1.986 c -.929 -1.017 -.988 -1.996 -1.05 -3.033 c -.008 -.133 -.016 -.267 -.026 -.405 c -.083 -1.147 -.626 -2.941 -.631 -2.958 l -.043 -.141 l .086 -.119 A 6.966 6.966 0 0 1 9.44 8.441 c 1.128 -.47 2.47 -.716 4.105 -.752 c 2.721 -.159 5.688 .973 7.056 2.692 l .086 .109 l -.62 2.89 c -.006 .155 -.052 .968 -.276 2.63 c -.263 1.947 -2.668 3.061 -3.903 3.377 c -.628 .162 -1.57 .262 -2.488 .262 z m -6.41 -8.603 c .134 .46 .538 1.912 .613 2.944 c .01 .139 .018 .277 .026 .412 c .06 1.01 .109 1.809 .896 2.672 c .815 .89 1.837 1.484 3.125 1.814 c 1.092 .28 3.061 .194 4.091 -.071 c .887 -.228 3.24 -1.19 3.468 -2.889 c .24 -1.786 .272 -2.593 .273 -2.6 v -.026 l .572 -2.664 c -.9 -1.728 -1.433 -2.082 -2.578 -2.514 c -1.206 -.455 -2.677 .075 -3.903 .148 h -.01 c -3.126 .068 -5.418 -.935 -6.574 2.773 h .001 z", argb: 0xFF858599, eo: false),
            .solid(d: "M 19.545 10.862 c .223 .573 .317 .86 .526 1.386 c 0 0 .552 -.887 .727 -1.522 c .175 -.641 .068 -1.458 -.07 -2.221 c -.344 -1.282 -.612 -1.381 -1.647 -2.14 a 8.668 8.668 0 0 0 -1.565 -.84 a 12.303 12.303 0 0 0 -3.83 -.8 a 12.175 12.175 0 0 0 -3.842 .57 a 8.258 8.258 0 0 0 -1.602 .745 c -1.075 .695 -1.823 1.674 -2.24 2.932 c -.112 .473 -.29 .927 -.245 1.365 c .2 2.01 1.512 2.893 1.422 2.409 c -.117 -.625 -.042 -.994 .119 -1.592 c .304 -1.13 1.025 -1.965 2.163 -2.497 h .004 c .221 -.062 1.344 -.7 2.834 .062 c .396 .17 1.088 .629 1.434 .618 c .347 -.01 .846 -.345 1.21 -.572 c .683 -.428 1.33 -.574 2.184 -.303 c 1.243 .39 2.005 1.274 2.418 2.401 z", argb: 0xFF858599, eo: false),
            .solid(d: "M 1.217 9.86 l .934 .274 l 1.071 -.055 l .77 -.522 l .825 -.742 l .604 -.825 l .77 -.797 l .741 -.467 l 1.016 -.22 l -.687 1.209 l -.577 .576 l -1.209 1.676 l -.549 .825 l -.632 .44 l -.907 .604 s -.797 .165 -.879 .192 c -.081 .028 -.741 .138 -.741 .138 l -.577 -.028 l -.44 -.137 l .412 -.825 l .056 -.604 v -.714 l -.001 .002 z", argb: 0x80858599, eo: false),
            .solid(d: "M 3.607 5.108 l -.083 .63 l -.22 .441 l -.274 .412 l -.688 .412 l .825 .412 l .907 .357 l .934 .193 l .412 .028 l .99 -.688 l 1.043 -.934 l -.357 -.11 l -1.29 -.137 l -.963 -.358 l -.687 -.356 l -.55 -.302 z", argb: 0x80858599, eo: false),
            .solid(d: "M 1.521 12.399 c -.29 0 -.596 -.018 -.917 -.051 L 0 12.278 l .298 -.19 l .159 -.173 c .022 -.033 .085 -.144 .19 -.377 v -.002 c .17 -.365 .228 -.975 .177 -1.813 l -.036 -.564 l .435 .36 c .454 .376 1.024 .466 1.74 .272 c .64 -.182 1.337 -.78 2.068 -1.774 c .673 -.968 1.64 -1.624 2.88 -1.952 l .116 -.031 l .783 .61 l -.704 -.05 a 2.182 2.182 0 0 0 -.191 .206 l -.014 .017 l -.018 .016 c -.404 .718 -.982 1.426 -1.56 2.201 l -.008 .014 c -.089 .156 -.18 .317 -.279 .477 v .009 l -.032 .051 c -.592 .962 -1.243 1.683 -1.935 2.145 c -.635 .445 -1.49 .67 -2.548 .67 v -.001 z m -.5 -.505 c 1.194 .077 2.124 -.112 2.77 -.567 l .005 -.003 c .626 -.417 1.223 -1.078 1.773 -1.964 a .244 .244 0 0 1 .041 -.074 c .098 -.159 .19 -.321 .28 -.48 v -.001 c .392 -.75 .842 -1.417 1.343 -1.988 c -.748 .33 -1.341 .82 -1.8 1.481 l -.004 .006 c -.808 1.101 -1.572 1.742 -2.333 1.958 c -.673 .182 -1.263 .15 -1.764 -.095 c .01 .69 -.068 1.207 -.237 1.573 c -.026 .058 -.05 .108 -.072 .153 h -.002 z", argb: 0xFF858599, eo: false),
            .solid(d: "M 1.577 12.399 c -.29 0 -.596 -.018 -.917 -.051 l .05 -.486 c 1.371 .145 2.425 -.035 3.136 -.535 l .006 -.003 c .626 -.417 1.222 -1.078 1.772 -1.963 a .277 .277 0 0 1 .079 -.116 l .32 .37 a .22 .22 0 0 0 .072 -.141 l -.005 .058 l -.03 .052 c -.592 .962 -1.243 1.683 -1.935 2.145 c -.636 .445 -1.49 .67 -2.548 .67 z M 5.751 7.717 a 9.381 9.381 0 0 1 -.311 .016 c -.823 .029 -1.7 -.2 -2.615 -.682 c .792 -.512 1.013 -1.096 .982 -1.621 c .189 .15 .386 .281 .591 .393 c 1.345 .758 2.766 .878 5.195 .198 l -.165 -.46 c -2.308 .637 -3.558 .532 -4.793 -.165 a 3.803 3.803 0 0 1 -.967 -.759 l -.033 -.036 l -.5 -.542 l .094 .697 c .014 .058 .3 1.417 -1.01 2.08 l -.398 .201 l .383 .228 c 1.073 .638 2.114 .96 3.094 .96 l .453 -.507 v -.001 z M 11.93 15.21 a .405 .405 0 0 1 -.366 -.253 c -.326 -.745 -.582 -1.055 -.969 -1.525 c -.39 -.474 -1.223 -1.277 -1.36 -1.393 c -.184 -.156 -.236 -.368 -.126 -.515 c .055 -.072 .219 -.219 .556 .005 c .683 .452 2.198 1.812 2.608 2.904 c .15 .397 0 .667 -.201 .749 a .367 .367 0 0 1 -.143 .028 h .001 z M 14.877 15.23 a .37 .37 0 0 1 -.146 -.03 c -.201 -.085 -.346 -.357 -.192 -.752 c .424 -1.086 1.957 -2.427 2.645 -2.87 c .34 -.22 .502 -.072 .556 .002 c .109 .147 .054 .358 -.131 .512 c -.139 .115 -.982 .905 -1.379 1.376 c -.392 .465 -.651 .772 -.988 1.513 a .404 .404 0 0 1 -.364 .25 v -.002 z", argb: 0xFF858599, eo: false),
            .solid(d: "M 16.382 3.316 c .01 -.566 -.265 -1.054 -.827 -1.462 c -.57 -.4 -1.252 -.602 -2.045 -.608 c -.792 -.006 -1.471 .189 -2.031 .587 c -.563 .401 -.85 .884 -.857 1.445 c .002 .176 .017 .336 .04 .486 c 2.1 -.676 3.981 -.62 5.64 .167 c .045 -.21 .072 -.414 .08 -.616 v .001 z", argb: 0x80858599, eo: false),
            .solid(d: "M 7.6 14.716 l -.01 -.024 a 1.824 1.824 0 0 1 -.072 -.192 l -.059 -.189 l -.388 .013 l -.03 .326 c .002 .013 .009 .044 .016 .1 v .011 c .003 .02 .004 .036 .008 .052 a .555 .555 0 0 1 -.164 .431 c -.112 .12 -.258 .172 -.45 .164 c -.24 -.01 -.32 -.105 -.358 -.176 c -.105 -.19 -.112 -.291 -.107 -.336 c .015 -.123 .04 -.254 .077 -.385 c .055 -.206 .013 -.444 -.126 -.708 l -.143 -.272 a 1.787 1.787 0 0 1 -.14 -.384 a .974 .974 0 0 1 .022 -.458 a .641 .641 0 0 1 .264 -.374 a .695 .695 0 0 1 .496 -.1 l .015 .002 h .015 c .192 0 .349 .02 .469 .051 a 2.208 2.208 0 0 1 -.027 -.58 a 1.5 1.5 0 0 0 -.38 -.107 H 6.52 l -.095 -.008 a 1.369 1.369 0 0 0 -.826 .189 c -.272 .16 -.456 .394 -.544 .7 a 1.691 1.691 0 0 0 -.03 .815 c .008 .041 .017 .09 .033 .136 c .043 .135 .113 .285 .21 .446 c .148 .243 .193 .323 .205 .35 l .005 .009 c .018 .033 .022 .084 .01 .15 l -.005 .023 a 7.4 7.4 0 0 1 -.034 .172 c -.115 .298 -.127 .574 -.036 .815 a .964 .964 0 0 0 .486 .558 c .134 .066 .288 .108 .46 .125 c .094 .01 .192 .01 .294 .005 a .957 .957 0 0 0 .784 -.454 a 1.13 1.13 0 0 0 .17 -.87 l -.004 -.026 H 7.6 z M 21.925 12.059 a 1.165 1.165 0 0 0 -.556 -.697 h -.001 a 1.325 1.325 0 0 0 -.797 -.175 l -.031 .003 l -.093 .011 h -.008 a 1.553 1.553 0 0 0 -.528 .197 a 1.959 1.959 0 0 1 -.016 .563 l .1 -.04 c .128 -.053 .302 -.095 .532 -.13 l .013 -.002 a .567 .567 0 0 1 .474 .103 c .155 .113 .26 .254 .32 .428 c .05 .164 .057 .305 .022 .43 a 2.77 2.77 0 0 1 -.144 .41 a 9.169 9.169 0 0 1 -.191 .383 a .908 .908 0 0 0 -.102 .57 c .024 .176 .05 .322 .078 .446 a .608 .608 0 0 1 -.036 .329 l -.003 .006 c -.037 .117 -.235 .18 -.35 .208 c -.263 .063 -.381 -.033 -.451 -.12 a .78 .78 0 0 1 -.173 -.51 l .004 -.053 a .806 .806 0 0 1 .014 -.093 l -.008 -.337 l -.431 .01 l -.046 .185 a 1.285 1.285 0 0 1 -.064 .188 l -.011 .027 l -.005 .029 c -.05 .307 .013 .598 .187 .868 l .004 .006 c .19 .274 .463 .426 .787 .437 c .087 .005 .17 .002 .25 -.004 c .192 -.018 .363 -.069 .509 -.15 a .992 .992 0 0 0 .459 -.567 c .085 -.252 .068 -.527 -.05 -.816 l -.03 -.171 l -.002 -.013 a .306 .306 0 0 1 .015 -.18 c .045 -.108 .106 -.233 .181 -.375 c .098 -.173 .162 -.32 .196 -.444 a .665 .665 0 0 0 .033 -.152 a 1.75 1.75 0 0 0 -.053 -.806 l .002 -.002 z M 16.59 3.853 c .033 -.185 .053 -.359 .06 -.533 c .012 -.648 -.301 -1.209 -.93 -1.667 c -.609 -.427 -1.344 -.646 -2.184 -.653 c -.843 -.008 -1.575 .207 -2.176 .633 c -.628 .45 -.951 1.002 -.96 1.643 v .006 c .002 .128 .01 .256 .026 .39 a .38 .38 0 0 0 -.095 .23 v .01 c 0 .216 .032 .433 .097 .643 l .001 .006 c .09 .265 .245 .518 .46 .75 l .063 .068 l .567 .063 c .485 .282 1.132 .433 1.928 .447 h .103 c .587 0 1.1 -.072 1.527 -.213 l .011 -.004 c .16 -.063 .316 -.138 .465 -.224 c .452 .043 .791 -.18 .965 -.633 l .043 -.046 l -.002 -.065 c .067 -.205 .184 -.608 .03 -.851 h .001 z M 11.643 2.03 c .514 -.365 1.149 -.547 1.888 -.542 c .74 .006 1.38 .196 1.903 .562 c .497 .361 .735 .774 .727 1.255 c -.004 .089 -.01 .18 -.023 .274 a 6.882 6.882 0 0 0 -2.685 -.527 c -.816 0 -1.67 .13 -2.558 .39 a 4.038 4.038 0 0 1 -.006 -.165 c .006 -.482 .253 -.89 .754 -1.247 z m 4.513 2.293 l -.165 .357 s -.215 .311 -.45 .272 l -.092 -.015 l -.078 .049 a 2.724 2.724 0 0 1 -.454 .226 c -.397 .13 -.89 .192 -1.462 .184 c -.708 -.014 -1.276 -.14 -1.688 -.38 l -.037 -.021 l -.048 -.03 l -.491 -.054 c -.094 -.11 -.226 -.34 -.226 -.34 l -.135 -.392 l -.008 -.204 c 1.988 -.626 3.79 -.574 5.355 .155 c .002 .029 -.02 .193 -.02 .193 z m .147 .364 v -.004 l .003 .004 h -.003 z", argb: 0xFF858599, eo: false),
            ]
        case .sensenova:
            return [
            .solid(d: "M 23 8.333 h -7.333 v 7.334 H 23 V 8.333 z", argb: 0xFF06FDB7, eo: false),
            .solid(d: "M 1 1 v 14.667 h 7.333 V 8.333 h 7.334 V 1 H 1 z", argb: 0xFF5B2AD8, eo: false),
            .solid(d: "M 14.038 4.333 h .17 l 1.459 1.456 v .17 l -1.63 -1.626 z M 13.224 4.333 h .17 l 2.273 2.268 v .17 l -2.443 -2.438 z M 12.41 4.333 h .17 l 3.087 3.08 v .17 l -3.257 -3.25 z M 11.596 4.333 h .17 l 3.9 3.892 v .108 h -.06 l -4.01 -4 z M 10.782 4.333 h .17 l 4.01 4 h -.17 l -4.01 -4 z M 9.968 4.333 h .17 l 4.009 4 h -.17 l -4.01 -4 z M 9.154 4.333 h .17 l 4.009 4 h -.17 l -4.01 -4 z M 8.34 4.333 h .17 l 4.01 4 h -.17 l -4.01 -4 z M 7.521 4.333 h .17 l 4.01 4 h -.17 l -4.01 -4 z M 6.707 4.333 h .17 l 4.01 4 h -.17 l -4.01 -4 z M 5.892 4.333 h .17 l 4.009 4 h -.17 l -4.01 -4 z M 5.077 4.333 h .17 l 4.01 4 h -.17 l -4.01 -4 z M 4.333 4.403 v -.07 h .1 l 4.01 4 h -.11 v .06 l -4 -3.99 z M 4.333 5.215 v -.17 l 4 3.991 v .17 l -4 -3.99 z M 4.333 6.027 v -.17 l 4 3.991 v .17 l -4 -3.99 z M 4.333 6.84 v -.17 l 4 3.99 v .17 l -4 -3.99 z M 4.333 7.652 v -.17 l 4 3.99 v .17 l -4 -3.99 z M 4.333 8.464 v -.17 l 4 3.99 v .17 l -4 -3.99 z M 4.333 9.276 v -.17 l 4 3.991 v .17 l -4 -3.991 z M 4.333 10.088 v -.17 l 4 3.991 v .17 l -4 -3.991 z M 4.333 10.9 v -.17 l 4 3.991 v .17 l -4 -3.991 z M 4.333 11.712 v -.17 l 4 3.991 v .134 h -.036 l -3.964 -3.955 z M 4.333 12.526 v -.17 l 3.318 3.31 h -.17 l -3.148 -3.14 z M 4.333 13.34 v -.169 l 2.502 2.496 h -.17 L 4.333 13.34 z M 4.333 14.152 v -.169 l 1.688 1.684 h -.17 l -1.518 -1.514 z M 4.333 14.965 v -.17 l .874 .872 h -.17 l -.704 -.702 z M 15.667 5.146 l -.815 -.813 h .17 l .645 .644 v .169 z", argb: 0xFF06FDB7, eo: false),
            .solid(d: "M 23 15.667 h -7.333 V 23 H 23 v -7.333 z", argb: 0xFF5B2AD8, eo: false),
            .solid(d: "M 15.667 15.667 H 8.333 V 23 h 7.334 v -7.333 z", argb: 0xFF06FDB7, eo: false),
            ]
        case .cohere:
            return [
            .solid(d: "M 8.128 14.099 c .592 0 1.77 -.033 3.398 -.703 c 1.897 -.781 5.672 -2.2 8.395 -3.656 c 1.905 -1.018 2.74 -2.366 2.74 -4.18 A 4.56 4.56 0 0 0 18.1 1 H 7.549 A 6.55 6.55 0 0 0 1 7.55 c 0 3.617 2.745 6.549 7.128 6.549 z", argb: 0xFF39594D, eo: true),
            .solid(d: "M 9.912 18.61 a 4.387 4.387 0 0 1 2.705 -4.052 l 3.323 -1.38 c 3.361 -1.394 7.06 1.076 7.06 4.715 a 5.104 5.104 0 0 1 -5.105 5.104 l -3.597 -.001 a 4.386 4.386 0 0 1 -4.386 -4.387 z", argb: 0xFFD18EE2, eo: true),
            .solid(d: "M 4.776 14.962 A 3.775 3.775 0 0 0 1 18.738 v .489 a 3.776 3.776 0 0 0 7.551 0 v -.49 a 3.775 3.775 0 0 0 -3.775 -3.775 z", argb: 0xFFFF7759, eo: false),
            ]
        case .perplexity:
            return [
            .solid(d: "M 19.785 0 v 7.272 H 22.5 V 17.62 h -2.935 V 24 l -7.037 -6.194 v 6.145 h -1.091 v -6.152 L 4.392 24 v -6.465 H 1.5 V 7.188 h 2.884 V 0 l 7.053 6.494 V .19 h 1.09 v 6.49 L 19.786 0 z m -7.257 9.044 v 7.319 l 5.946 5.234 V 14.44 l -5.946 -5.397 z m -1.099 -.08 l -5.946 5.398 v 7.235 l 5.946 -5.234 V 8.965 z m 8.136 7.58 h 1.844 V 8.349 H 13.46 l 6.105 5.54 v 2.655 z m -8.982 -8.28 H 2.59 v 8.195 h 1.8 v -2.576 l 6.192 -5.62 z M 5.475 2.476 v 4.71 h 5.115 l -5.115 -4.71 z m 13.219 0 l -5.115 4.71 h 5.115 v -4.71 z", argb: 0xFF22B8CD, eo: false),
            ]
        case .nvidia:
            return [
            .solid(d: "M 10.212 8.976 V 7.62 c .127 -.01 .256 -.017 .388 -.021 c 3.596 -.117 5.957 3.184 5.957 3.184 s -2.548 3.647 -5.282 3.647 a 3.227 3.227 0 0 1 -1.063 -.175 v -4.109 c 1.4 .174 1.681 .812 2.523 2.258 l 1.873 -1.627 a 4.905 4.905 0 0 0 -3.67 -1.846 a 6.594 6.594 0 0 0 -.729 .044 m 0 -4.476 v 2.025 c .13 -.01 .259 -.019 .388 -.024 c 5.002 -.174 8.261 4.226 8.261 4.226 s -3.743 4.69 -7.643 4.69 c -.338 0 -.675 -.031 -1.007 -.092 v 1.25 c .278 .038 .558 .057 .838 .057 c 3.629 0 6.253 -1.91 8.794 -4.169 c .421 .347 2.146 1.193 2.501 1.564 c -2.416 2.083 -8.048 3.763 -11.24 3.763 c -.308 0 -.603 -.02 -.894 -.048 V 19.5 H 24 v -15 H 10.21 z m 0 9.756 v 1.068 c -3.356 -.616 -4.287 -4.21 -4.287 -4.21 a 7.173 7.173 0 0 1 4.287 -2.138 v 1.172 h -.005 a 3.182 3.182 0 0 0 -2.502 1.178 s .615 2.276 2.507 2.931 m -5.961 -3.3 c 1.436 -1.935 3.604 -3.148 5.961 -3.336 V 6.523 C 5.81 6.887 2 10.723 2 10.723 s 2.158 6.427 8.21 7.015 v -1.166 C 5.77 16 4.25 10.958 4.25 10.958 h -.002 z", argb: 0xFF74B71B, eo: false),
            ]
        case .microsoft:
            return [
            .solid(d: "M 11.49 2 H 2 v 9.492 h 9.492 V 2 h -.002 z", argb: 0xFFF25022, eo: false),
            .solid(d: "M 22 2 h -9.492 v 9.492 H 22 V 2 z", argb: 0xFF7FBA00, eo: false),
            .solid(d: "M 11.49 12.508 H 2 V 22 h 9.492 v -9.492 h -.002 z", argb: 0xFF00A4EF, eo: false),
            .solid(d: "M 22 12.508 h -9.492 V 22 H 22 v -9.492 z", argb: 0xFFFFB900, eo: false),
            ]
        case .amazon:
            return [
            .gradient(d: "M 13.05 15.513 h 3.08 c .214 0 .389 .177 .389 .394 v 1.82 a 1.704 1.704 0 0 1 1.296 1.661 c 0 .943 -.755 1.708 -1.685 1.708 c -.931 0 -1.686 -.765 -1.686 -1.708 c 0 -.807 .554 -1.484 1.297 -1.662 v -1.425 h -2.69 v 4.663 a .395 .395 0 0 1 -.188 .338 l -2.69 1.641 a .385 .385 0 0 1 -.405 -.002 l -4.926 -3.086 a .395 .395 0 0 1 -.185 -.336 V 16.3 L 2.196 14.87 A .395 .395 0 0 1 2 14.555 L 2 14.528 V 9.406 c 0 -.14 .073 -.27 .192 -.34 l 2.465 -1.462 V 4.448 c 0 -.129 .062 -.249 .165 -.322 l .021 -.014 L 9.77 1.058 a .385 .385 0 0 1 .407 0 l 2.69 1.675 a .395 .395 0 0 1 .185 .336 V 7.6 h 3.856 V 5.683 a 1.704 1.704 0 0 1 -1.296 -1.662 c 0 -.943 .755 -1.708 1.685 -1.708 c .931 0 1.685 .765 1.685 1.708 c 0 .807 -.553 1.484 -1.296 1.662 v 2.311 a .391 .391 0 0 1 -.389 .394 h -4.245 v 1.806 h 6.624 a 1.69 1.69 0 0 1 1.64 -1.313 c .93 0 1.685 .764 1.685 1.707 c 0 .943 -.754 1.708 -1.685 1.708 a 1.69 1.69 0 0 1 -1.64 -1.314 H 13.05 v 1.937 h 4.953 l .915 1.18 a 1.66 1.66 0 0 1 .84 -.227 c .931 0 1.685 .764 1.685 1.707 c 0 .943 -.754 1.708 -1.685 1.708 c -.93 0 -1.685 -.765 -1.685 -1.708 c 0 -.346 .102 -.668 .276 -.937 l -.724 -.935 H 13.05 v 1.806 z M 9.973 1.856 L 7.93 3.122 V 6.09 h -.778 V 3.604 L 5.435 4.669 v 2.945 l 2.11 1.36 L 9.712 7.61 V 5.334 h .778 V 7.83 c 0 .136 -.07 .263 -.184 .335 L 7.963 9.638 v 2.081 l 1.422 1.009 l -.446 .646 l -1.406 -.998 l -1.53 1.005 l -.423 -.66 l 1.605 -1.055 v -1.99 L 5.038 8.29 l -2.26 1.34 v 1.676 l 1.972 -1.189 l .398 .677 l -2.37 1.429 V 14.3 l 2.166 1.258 l 2.27 -1.368 l .397 .677 l -2.176 1.311 V 19.3 l 1.876 1.175 l 2.365 -1.426 l .398 .678 l -2.017 1.216 l 1.918 1.201 l 2.298 -1.403 v -5.78 l -4.758 2.893 l -.4 -.675 l 5.158 -3.136 V 3.289 L 9.972 1.856 z M 16.13 18.47 a .913 .913 0 0 0 -.908 .92 c 0 .507 .406 .918 .908 .918 a .913 .913 0 0 0 .907 -.919 a .913 .913 0 0 0 -.907 -.92 z m 3.63 -3.81 a .913 .913 0 0 0 -.908 .92 c 0 .508 .406 .92 .907 .92 a .913 .913 0 0 0 .908 -.92 a .913 .913 0 0 0 -.908 -.92 z m 1.555 -4.99 a .913 .913 0 0 0 -.908 .92 c 0 .507 .407 .918 .908 .918 a .913 .913 0 0 0 .907 -.919 a .913 .913 0 0 0 -.907 -.92 z M 17.296 3.1 a .913 .913 0 0 0 -.907 .92 c 0 .508 .406 .92 .907 .92 a .913 .913 0 0 0 .908 -.92 a .913 .913 0 0 0 -.908 -.92 z", userSpace: false, x1: 0.8, y1: 0.2, x2: 0.2, y2: 0.8, argbs: [0xFF6350FB, 0xFF3D8FFF, 0xFF9AD8F8], stops: [0.0, 0.5, 1.0], eo: false),
            ]
        case .openrouter:
            return [
            .solid(d: "M 18.654 3.87 a 5.087 5.087 0 1 1 0 10.174 L 23.7 19.09 c .64 .641 .187 1.737 -.72 1.737 H 8.48 a 8.479 8.479 0 0 1 0 -16.958 h 10.175 z M 8.479 7.26 a 5.087 5.087 0 1 0 0 10.176 a 5.087 5.087 0 0 0 0 -10.175 z", argb: 0xFFF4F4F5, eo: true),
            ]
        case .siliconcloud:
            return [
            .solid(d: "M 22.956 6.521 H 12.522 c -.577 0 -1.044 .468 -1.044 1.044 v 3.13 c 0 .577 -.466 1.044 -1.043 1.044 H 1.044 c -.577 0 -1.044 .467 -1.044 1.044 v 4.174 C 0 17.533 .467 18 1.044 18 h 10.434 c .577 0 1.044 -.467 1.044 -1.043 v -3.13 c 0 -.578 .466 -1.044 1.043 -1.044 h 9.391 c .577 0 1.044 -.467 1.044 -1.044 V 7.565 c 0 -.576 -.467 -1.044 -1.044 -1.044 z", argb: 0xFF6E29F6, eo: true),
            ]
        case .groq:
            return [
            .solid(d: "M 12.036 2 c -3.853 -.035 -7 3 -7.036 6.781 c -.035 3.782 3.055 6.872 6.908 6.907 h 2.42 v -2.566 h -2.292 c -2.407 .028 -4.38 -1.866 -4.408 -4.23 c -.029 -2.362 1.901 -4.298 4.308 -4.326 h .1 c 2.407 0 4.358 1.915 4.365 4.278 v 6.305 c 0 2.342 -1.944 4.25 -4.323 4.279 a 4.375 4.375 0 0 1 -3.033 -1.252 l -1.851 1.818 A 7 7 0 0 0 12.029 22 h .092 c 3.803 -.056 6.858 -3.083 6.879 -6.816 v -6.5 C 18.907 4.963 15.817 2 12.036 2 z", argb: 0xFFF4F4F5, eo: true),
            ]
        case .ollama:
            return [
            .solid(d: "M 7.905 1.09 c .216 .085 .411 .225 .588 .41 c .295 .306 .544 .744 .734 1.263 c .191 .522 .315 1.1 .362 1.68 a 5.054 5.054 0 0 1 2.049 -.636 l .051 -.004 c .87 -.07 1.73 .087 2.48 .474 c .101 .053 .2 .11 .297 .17 c .05 -.569 .172 -1.134 .36 -1.644 c .19 -.52 .439 -.957 .733 -1.264 a 1.67 1.67 0 0 1 .589 -.41 c .257 -.1 .53 -.118 .796 -.042 c .401 .114 .745 .368 1.016 .737 c .248 .337 .434 .769 .561 1.287 c .23 .934 .27 2.163 .115 3.645 l .053 .04 l .026 .019 c .757 .576 1.284 1.397 1.563 2.35 c .435 1.487 .216 3.155 -.534 4.088 l -.018 .021 l .002 .003 c .417 .762 .67 1.567 .724 2.4 l .002 .03 c .064 1.065 -.2 2.137 -.814 3.19 l -.007 .01 l .01 .024 c .472 1.157 .62 2.322 .438 3.486 l -.006 .039 a .651 .651 0 0 1 -.747 .536 a .648 .648 0 0 1 -.54 -.742 c .167 -1.033 .01 -2.069 -.48 -3.123 a .643 .643 0 0 1 .04 -.617 l .004 -.006 c .604 -.924 .854 -1.83 .8 -2.72 c -.046 -.779 -.325 -1.544 -.8 -2.273 a .644 .644 0 0 1 .18 -.886 l .009 -.006 c .243 -.159 .467 -.565 .58 -1.12 a 4.229 4.229 0 0 0 -.095 -1.974 c -.205 -.7 -.58 -1.284 -1.105 -1.683 c -.595 -.454 -1.383 -.673 -2.38 -.61 a .653 .653 0 0 1 -.632 -.371 c -.314 -.665 -.772 -1.141 -1.343 -1.436 a 3.288 3.288 0 0 0 -1.772 -.332 c -1.245 .099 -2.343 .801 -2.67 1.686 a .652 .652 0 0 1 -.61 .425 c -1.067 .002 -1.893 .252 -2.497 .703 c -.522 .39 -.878 .935 -1.066 1.588 a 4.07 4.07 0 0 0 -.068 1.886 c .112 .558 .331 1.02 .582 1.269 l .008 .007 c .212 .207 .257 .53 .109 .785 c -.36 .622 -.629 1.549 -.673 2.44 c -.05 1.018 .186 1.902 .719 2.536 l .016 .019 a .643 .643 0 0 1 .095 .69 c -.576 1.236 -.753 2.252 -.562 3.052 a .652 .652 0 0 1 -1.269 .298 c -.243 -1.018 -.078 -2.184 .473 -3.498 l .014 -.035 l -.008 -.012 a 4.339 4.339 0 0 1 -.598 -1.309 l -.005 -.019 a 5.764 5.764 0 0 1 -.177 -1.785 c .044 -.91 .278 -1.842 .622 -2.59 l .012 -.026 l -.002 -.002 c -.293 -.418 -.51 -.953 -.63 -1.545 l -.005 -.024 a 5.352 5.352 0 0 1 .093 -2.49 c .262 -.915 .777 -1.701 1.536 -2.269 c .06 -.045 .123 -.09 .186 -.132 c -.159 -1.493 -.119 -2.73 .112 -3.67 c .127 -.518 .314 -.95 .562 -1.287 c .27 -.368 .614 -.622 1.015 -.737 c .266 -.076 .54 -.059 .797 .042 z m 4.116 9.09 c .936 0 1.8 .313 2.446 .855 c .63 .527 1.005 1.235 1.005 1.94 c 0 .888 -.406 1.58 -1.133 2.022 c -.62 .375 -1.451 .557 -2.403 .557 c -1.009 0 -1.871 -.259 -2.493 -.734 c -.617 -.47 -.963 -1.13 -.963 -1.845 c 0 -.707 .398 -1.417 1.056 -1.946 c .668 -.537 1.55 -.849 2.485 -.849 z m 0 .896 a 3.07 3.07 0 0 0 -1.916 .65 c -.461 .37 -.722 .835 -.722 1.25 c 0 .428 .21 .829 .61 1.134 c .455 .347 1.124 .548 1.943 .548 c .799 0 1.473 -.147 1.932 -.426 c .463 -.28 .7 -.686 .7 -1.257 c 0 -.423 -.246 -.89 -.683 -1.256 c -.484 -.405 -1.14 -.643 -1.864 -.643 z m .662 1.21 l .004 .004 c .12 .151 .095 .37 -.056 .49 l -.292 .23 v .446 a .375 .375 0 0 1 -.376 .373 a .375 .375 0 0 1 -.376 -.373 v -.46 l -.271 -.218 a .347 .347 0 0 1 -.052 -.49 a .353 .353 0 0 1 .494 -.051 l .215 .172 l .22 -.174 a .353 .353 0 0 1 .49 .051 z m -5.04 -1.919 c .478 0 .867 .39 .867 .871 a .87 .87 0 0 1 -.868 .871 a .87 .87 0 0 1 -.867 -.87 a .87 .87 0 0 1 .867 -.872 z m 8.706 0 c .48 0 .868 .39 .868 .871 a .87 .87 0 0 1 -.868 .871 a .87 .87 0 0 1 -.867 -.87 a .87 .87 0 0 1 .867 -.872 z M 7.44 2.3 l -.003 .002 a .659 .659 0 0 0 -.285 .238 l -.005 .006 c -.138 .189 -.258 .467 -.348 .832 c -.17 .692 -.216 1.631 -.124 2.782 c .43 -.128 .899 -.208 1.404 -.237 l .01 -.001 l .019 -.034 c .046 -.082 .095 -.161 .148 -.239 c .123 -.771 .022 -1.692 -.253 -2.444 c -.134 -.364 -.297 -.65 -.453 -.813 a .628 .628 0 0 0 -.107 -.09 L 7.44 2.3 z m 9.174 .04 l -.002 .001 a .628 .628 0 0 0 -.107 .09 c -.156 .163 -.32 .45 -.453 .814 c -.29 .794 -.387 1.776 -.23 2.572 l .058 .097 l .008 .014 h .03 a 5.184 5.184 0 0 1 1.466 .212 c .086 -1.124 .038 -2.043 -.128 -2.722 c -.09 -.365 -.21 -.643 -.349 -.832 l -.004 -.006 a .659 .659 0 0 0 -.285 -.239 h -.004 z", argb: 0xFFF4F4F5, eo: true),
            ]
        case .github:
            return [
            .solid(d: "M 19.245 5.364 c 1.322 1.36 1.877 3.216 2.11 5.817 c .622 0 1.2 .135 1.592 .654 l .73 .964 c .21 .278 .323 .61 .323 .955 v 2.62 c 0 .339 -.173 .669 -.453 .868 C 20.239 19.602 16.157 21.5 12 21.5 c -4.6 0 -9.205 -2.583 -11.547 -4.258 c -.28 -.2 -.452 -.53 -.453 -.868 v -2.62 c 0 -.345 .113 -.679 .321 -.956 l .73 -.963 c .392 -.517 .974 -.654 1.593 -.654 l .029 -.297 c .25 -2.446 .81 -4.213 2.082 -5.52 c 2.461 -2.54 5.71 -2.851 7.146 -2.864 h .198 c 1.436 .013 4.685 .323 7.146 2.864 z m -7.244 4.328 c -.284 0 -.613 .016 -.962 .05 c -.123 .447 -.305 .85 -.57 1.108 c -1.05 1.023 -2.316 1.18 -2.994 1.18 c -.638 0 -1.306 -.13 -1.851 -.464 c -.516 .165 -1.012 .403 -1.044 .996 a 65.882 65.882 0 0 0 -.063 2.884 l -.002 .48 c -.002 .563 -.005 1.126 -.013 1.69 c .002 .326 .204 .63 .51 .765 c 2.482 1.102 4.83 1.657 6.99 1.657 c 2.156 0 4.504 -.555 6.985 -1.657 a .854 .854 0 0 0 .51 -.766 c .03 -1.682 .006 -3.372 -.076 -5.053 c -.031 -.596 -.528 -.83 -1.046 -.996 c -.546 .333 -1.212 .464 -1.85 .464 c -.677 0 -1.942 -.157 -2.993 -1.18 c -.266 -.258 -.447 -.661 -.57 -1.108 c -.32 -.032 -.64 -.049 -.96 -.05 z m -2.525 4.013 c .539 0 .976 .426 .976 .95 v 1.753 c 0 .525 -.437 .95 -.976 .95 a .964 .964 0 0 1 -.976 -.95 v -1.752 c 0 -.525 .437 -.951 .976 -.951 z m 5 0 c .539 0 .976 .426 .976 .95 v 1.753 c 0 .525 -.437 .95 -.976 .95 a .964 .964 0 0 1 -.976 -.95 v -1.752 c 0 -.525 .437 -.951 .976 -.951 z M 7.635 5.087 c -1.05 .102 -1.935 .438 -2.385 .906 c -.975 1.037 -.765 3.668 -.21 4.224 c .405 .394 1.17 .657 1.995 .657 h .09 c .649 -.013 1.785 -.176 2.73 -1.11 c .435 -.41 .705 -1.433 .675 -2.47 c -.03 -.834 -.27 -1.52 -.63 -1.813 c -.39 -.336 -1.275 -.482 -2.265 -.394 z m 6.465 .394 c -.36 .292 -.6 .98 -.63 1.813 c -.03 1.037 .24 2.06 .675 2.47 c .968 .957 2.136 1.104 2.776 1.11 h .044 c .825 0 1.59 -.263 1.995 -.657 c .555 -.556 .765 -3.187 -.21 -4.224 c -.45 -.468 -1.335 -.804 -2.385 -.906 c -.99 -.088 -1.875 .058 -2.265 .394 z M 12 7.615 c -.24 0 -.525 .015 -.84 .044 c .03 .16 .045 .336 .06 .526 l -.001 .159 a 2.94 2.94 0 0 1 -.014 .25 c .225 -.022 .425 -.027 .612 -.028 h .366 c .187 0 .387 .006 .612 .028 c -.015 -.146 -.015 -.277 -.015 -.409 c .015 -.19 .03 -.365 .06 -.526 a 9.29 9.29 0 0 0 -.84 -.044 z", argb: 0xFFF4F4F5, eo: true),
            ]
        case .azure:
            return [
            .gradient(d: "M 7.242 1.613 A 1.11 1.11 0 0 1 8.295 .857 h 6.977 L 8.03 22.316 a 1.11 1.11 0 0 1 -1.052 .755 h -5.43 a 1.11 1.11 0 0 1 -1.053 -1.466 L 7.242 1.613 z", userSpace: true, x1: 8.247, y1: 1.626, x2: 1.002, y2: 23.03, argbs: [0xFF114A8B, 0xFF0669BC], stops: [0.0, 1.0], eo: false),
            .solid(d: "M 18.397 15.296 H 7.4 a .51 .51 0 0 0 -.347 .882 l 7.066 6.595 c .206 .192 .477 .298 .758 .298 h 6.226 l -2.706 -7.775 z", argb: 0xFF0078D4, eo: false),
            .gradient(d: "M 15.272 .857 H 7.497 L 0 23.071 h 7.775 l 1.596 -4.73 l 5.068 4.73 h 6.665 l -2.707 -7.775 h -7.998 L 15.272 .857 z", userSpace: true, x1: 14.042, y1: 15.302, x2: 12.324, y2: 15.888, argbs: [0x4D000000, 0x33000000, 0x1A000000, 0x0D000000, 0x00000000], stops: [0.0, 0.071, 0.321, 0.623, 1.0], eo: false),
            .gradient(d: "M 17.193 1.613 a 1.11 1.11 0 0 0 -1.052 -.756 h -7.81 h .035 c .477 0 .9 .304 1.052 .756 l 6.748 19.992 a 1.11 1.11 0 0 1 -1.052 1.466 h -.12 h 7.895 a 1.11 1.11 0 0 0 1.052 -1.466 L 17.193 1.613 z", userSpace: true, x1: 12.841, y1: 1.626, x2: 20.793, y2: 22.814, argbs: [0xFF3CCBF4, 0xFF2892DF], stops: [0.0, 1.0], eo: false),
            ]
        case .huggingface:
            return [
            .solid(d: "M 2.25 11.535 c 0 -3.407 1.847 -6.554 4.844 -8.258 a 9.822 9.822 0 0 1 9.687 0 c 2.997 1.704 4.844 4.851 4.844 8.258 c 0 5.266 -4.337 9.535 -9.687 9.535 S 2.25 16.8 2.25 11.535 z", argb: 0xFFFF9D0B, eo: false),
            .solid(d: "M 11.938 20.086 c 4.797 0 8.687 -3.829 8.687 -8.551 c 0 -4.722 -3.89 -8.55 -8.687 -8.55 c -4.798 0 -8.688 3.828 -8.688 8.55 c 0 4.722 3.89 8.55 8.688 8.55 z", argb: 0xFFFFD21E, eo: false),
            .solid(d: "M 11.875 15.113 c 2.457 0 3.25 -2.156 3.25 -3.263 c 0 -.576 -.393 -.394 -1.023 -.089 c -.582 .283 -1.365 .675 -2.224 .675 c -1.798 0 -3.25 -1.693 -3.25 -.586 c 0 1.107 .79 3.263 3.25 3.263 h -.003 z", argb: 0xFFFF323D, eo: false),
            .solid(d: "M 14.76 9.21 c .32 .108 .445 .753 .767 .585 c .447 -.233 .707 -.708 .659 -1.204 a 1.235 1.235 0 0 0 -.879 -1.059 a 1.262 1.262 0 0 0 -1.33 .394 c -.322 .384 -.377 .92 -.14 1.36 c .153 .283 .638 -.177 .925 -.079 l -.002 .003 z m -5.887 0 c -.32 .108 -.448 .753 -.768 .585 a 1.226 1.226 0 0 1 -.658 -1.204 c .048 -.495 .395 -.913 .878 -1.059 a 1.262 1.262 0 0 1 1.33 .394 c .322 .384 .377 .92 .14 1.36 c -.152 .283 -.64 -.177 -.925 -.079 l .003 .003 z m 1.12 5.34 a 2.166 2.166 0 0 1 1.325 -1.106 c .07 -.02 .144 .06 .219 .171 l .192 .306 c .069 .1 .139 .175 .209 .175 c .074 0 .15 -.074 .223 -.172 l .205 -.302 c .08 -.11 .157 -.188 .234 -.165 c .537 .168 .986 .536 1.25 1.026 c .932 -.724 1.275 -1.905 1.275 -2.633 c 0 -.508 -.306 -.426 -.81 -.19 l -.616 .296 c -.52 .24 -1.148 .48 -1.824 .48 c -.676 0 -1.302 -.24 -1.823 -.48 l -.589 -.283 c -.52 -.248 -.838 -.342 -.838 .177 c 0 .703 .32 1.831 1.187 2.56 l .18 .14 z", argb: 0xFF3A3B45, eo: false),
            .solid(d: "M 17.812 10.366 a .806 .806 0 0 0 .813 -.8 c 0 -.441 -.364 -.8 -.813 -.8 a .806 .806 0 0 0 -.812 .8 c 0 .442 .364 .8 .812 .8 z m -11.624 0 a .806 .806 0 0 0 .812 -.8 c 0 -.441 -.364 -.8 -.812 -.8 a .806 .806 0 0 0 -.813 .8 c 0 .442 .364 .8 .813 .8 z M 4.515 13.073 c -.405 0 -.765 .162 -1.017 .46 a 1.455 1.455 0 0 0 -.333 .925 a 1.801 1.801 0 0 0 -.485 -.074 c -.387 0 -.737 .146 -.985 .409 a 1.41 1.41 0 0 0 -.2 1.722 a 1.302 1.302 0 0 0 -.447 .694 c -.06 .222 -.12 .69 .2 1.166 a 1.267 1.267 0 0 0 -.093 1.236 c .238 .533 .81 .958 1.89 1.405 l .24 .096 c .768 .3 1.473 .492 1.478 .494 c .89 .243 1.808 .375 2.732 .394 c 1.465 0 2.513 -.443 3.115 -1.314 c .93 -1.342 .842 -2.575 -.274 -3.763 l -.151 -.154 c -.692 -.684 -1.155 -1.69 -1.25 -1.912 c -.195 -.655 -.71 -1.383 -1.562 -1.383 c -.46 .007 -.889 .233 -1.15 .605 c -.25 -.31 -.495 -.553 -.715 -.694 a 1.87 1.87 0 0 0 -.993 -.312 z m 14.97 0 c .405 0 .767 .162 1.017 .46 c .216 .262 .333 .588 .333 .925 c .158 -.047 .322 -.071 .487 -.074 c .388 0 .738 .146 .985 .409 a 1.41 1.41 0 0 1 .2 1.722 c .22 .178 .377 .422 .445 .694 c .06 .222 .12 .69 -.2 1.166 c .244 .37 .279 .836 .093 1.236 c -.238 .533 -.81 .958 -1.889 1.405 l -.239 .096 c -.77 .3 -1.475 .492 -1.48 .494 c -.89 .243 -1.808 .375 -2.732 .394 c -1.465 0 -2.513 -.443 -3.115 -1.314 c -.93 -1.342 -.842 -2.575 .274 -3.763 l .151 -.154 c .695 -.684 1.157 -1.69 1.252 -1.912 c .195 -.655 .708 -1.383 1.56 -1.383 c .46 .007 .889 .233 1.15 .605 c .25 -.31 .495 -.553 .718 -.694 c .244 -.162 .523 -.265 .814 -.3 l .176 -.012 z", argb: 0xFFFF9D0B, eo: false),
            .solid(d: "M 9.785 20.132 c .688 -.994 .638 -1.74 -.305 -2.667 c -.945 -.928 -1.495 -2.288 -1.495 -2.288 s -.205 -.788 -.672 -.714 c -.468 .074 -.81 1.25 .17 1.971 c .977 .721 -.195 1.21 -.573 .534 c -.375 -.677 -1.405 -2.416 -1.94 -2.751 c -.532 -.332 -.907 -.148 -.782 .541 c .125 .687 2.357 2.35 2.14 2.707 c -.218 .362 -.983 -.42 -.983 -.42 S 2.953 14.9 2.43 15.46 c -.52 .558 .398 1.026 1.7 1.803 c 1.308 .778 1.41 .985 1.225 1.28 c -.187 .295 -3.07 -2.1 -3.34 -1.083 c -.27 1.011 2.943 1.304 2.745 2.006 c -.2 .7 -2.265 -1.324 -2.685 -.537 c -.425 .79 2.913 1.718 2.94 1.725 c 1.075 .276 3.813 .859 4.77 -.522 z m 4.432 0 c -.687 -.994 -.64 -1.74 .305 -2.667 c .943 -.928 1.493 -2.288 1.493 -2.288 s .205 -.788 .675 -.714 c .465 .074 .807 1.25 -.17 1.971 c -.98 .721 .195 1.21 .57 .534 c .377 -.677 1.407 -2.416 1.94 -2.751 c .532 -.332 .91 -.148 .782 .541 c -.125 .687 -2.355 2.35 -2.137 2.707 c .215 .362 .98 -.42 .98 -.42 S 21.05 14.9 21.57 15.46 c .52 .558 -.395 1.026 -1.7 1.803 c -1.308 .778 -1.408 .985 -1.225 1.28 c .187 .295 3.07 -2.1 3.34 -1.083 c .27 1.011 -2.94 1.304 -2.743 2.006 c .2 .7 2.263 -1.324 2.685 -.537 c .423 .79 -2.912 1.718 -2.94 1.725 c -1.077 .276 -3.815 .859 -4.77 -.522 z", argb: 0xFFFFD21E, eo: false),
            ]
        case .together:
            return [
            .solid(d: "M 23.197 4.503 A 6 6 0 0 0 15 2.307 a 5.973 5.973 0 0 0 -2.995 4.933 l 5.996 .008 v .515 h -5.996 c .039 .937 .298 1.87 .8 2.74 a 6 6 0 1 0 10.39 -6 z", argb: 0xFFEF2CC1, eo: false),
            .solid(d: "M .805 4.5 A 6 6 0 0 0 3 12.697 a 5.972 5.972 0 0 0 5.77 .127 L 5.779 7.627 l .446 -.257 l 2.997 5.192 A 6 6 0 1 0 .804 4.5 z", argb: 0xFFCAAEF5, eo: false),
            .solid(d: "M 12 23.894 a 6 6 0 0 0 5.999 -6 c 0 -2.13 -1.1 -3.996 -2.775 -5.06 l -3.005 5.189 l -.444 -.258 l 2.997 -5.192 A 6 6 0 1 0 12 23.894 z", argb: 0xFFFC4C02, eo: false),
            ]
        case .fireworks:
            return [
            .solid(d: "M 14.8 5 l -2.801 6.795 L 9.195 5 H 7.397 l 3.072 7.428 a 1.64 1.64 0 0 0 3.038 .002 L 16.598 5 H 14.8 z m 1.196 10.352 l 5.124 -5.244 l -.699 -1.669 l -5.596 5.739 a 1.664 1.664 0 0 0 -.343 1.807 a 1.642 1.642 0 0 0 1.516 1.012 L 16 17 l 8 -.02 l -.699 -1.669 l -7.303 .041 h -.002 z M 2.88 10.104 l .699 -1.669 l 5.596 5.739 c .468 .479 .603 1.189 .343 1.807 a 1.643 1.643 0 0 1 -1.516 1.012 l -8 -.018 l -.002 .002 l .699 -1.669 l 7.303 .042 l -5.122 -5.246 z", argb: 0xFF5019C5, eo: true),
            ]
        case .cloudflare:
            return [
            .solid(d: "M 16.493 17.4 c .135 -.52 .08 -.983 -.161 -1.338 c -.215 -.328 -.592 -.519 -1.05 -.519 l -8.663 -.109 a .148 .148 0 0 1 -.135 -.082 c -.027 -.054 -.027 -.109 -.027 -.163 c .027 -.082 .108 -.164 .189 -.164 l 8.744 -.11 c 1.05 -.054 2.153 -.9 2.556 -1.937 l .511 -1.31 c .027 -.055 .027 -.11 .027 -.164 C 17.92 8.91 15.66 7 12.942 7 c -2.503 0 -4.628 1.638 -5.381 3.903 a 2.432 2.432 0 0 0 -1.803 -.491 c -1.21 .109 -2.153 1.092 -2.287 2.32 c -.027 .328 0 .628 .054 .9 C 1.56 13.688 0 15.326 0 17.319 c 0 .19 .027 .355 .027 .545 c 0 .082 .08 .137 .161 .137 h 15.983 c .08 0 .188 -.055 .215 -.164 l .107 -.437", argb: 0xFFF38020, eo: false),
            .solid(d: "M 19.238 11.75 h -.242 c -.054 0 -.108 .054 -.135 .109 l -.35 1.2 c -.134 .52 -.08 .983 .162 1.338 c .215 .328 .592 .518 1.05 .518 l 1.855 .11 c .054 0 .108 .027 .135 .082 c .027 .054 .027 .109 .027 .163 c -.027 .082 -.108 .164 -.188 .164 l -1.91 .11 c -1.05 .054 -2.153 .9 -2.557 1.937 l -.134 .355 c -.027 .055 .026 .137 .107 .137 h 6.592 c .081 0 .162 -.055 .162 -.137 c .107 -.41 .188 -.846 .188 -1.31 c -.027 -2.62 -2.153 -4.777 -4.762 -4.777", argb: 0xFFFCAD32, eo: false),
            ]
        case .cerebras:
            return [
            .solid(d: "M 14.121 2.701 a 9.299 9.299 0 0 0 0 18.598 V 22.7 c -5.91 0 -10.7 -4.791 -10.7 -10.701 S 8.21 1.299 14.12 1.299 V 2.7 z m 4.752 3.677 A 7.353 7.353 0 1 0 9.42 17.643 l -.901 1.074 a 8.754 8.754 0 0 1 -1.08 -12.334 a 8.755 8.755 0 0 1 12.335 -1.08 l -.901 1.075 z m -2.255 .844 a 5.407 5.407 0 0 0 -5.048 9.563 l -.656 1.24 a 6.81 6.81 0 0 1 6.358 -12.043 l -.654 1.24 z M 14.12 8.539 a 3.46 3.46 0 1 0 0 6.922 v 1.402 a 4.863 4.863 0 0 1 0 -9.726 v 1.402 z", argb: 0xFFF15A29, eo: true),
            .solid(d: "M 15.407 10.836 a 2.24 2.24 0 0 0 -.51 -.409 a 1.084 1.084 0 0 0 -.544 -.152 c -.255 0 -.483 .047 -.684 .14 a 1.58 1.58 0 0 0 -.84 .912 c -.074 .203 -.11 .416 -.11 .631 c 0 .218 .036 .43 .11 .631 a 1.594 1.594 0 0 0 .84 .913 c .2 .093 .43 .14 .684 .14 c .216 0 .417 -.046 .602 -.135 c .188 -.09 .35 -.225 .475 -.392 l .928 1.006 c -.14 .14 -.3 .261 -.482 .363 a 3.367 3.367 0 0 1 -1.083 .38 c -.17 .026 -.317 .04 -.44 .04 a 3.315 3.315 0 0 1 -1.182 -.21 a 2.825 2.825 0 0 1 -.961 -.597 a 2.816 2.816 0 0 1 -.644 -.929 a 2.987 2.987 0 0 1 -.238 -1.21 c 0 -.444 .08 -.847 .238 -1.21 c .15 -.35 .368 -.666 .643 -.929 c .278 -.261 .605 -.464 .962 -.596 a 3.315 3.315 0 0 1 1.182 -.21 c .355 0 .712 .068 1.072 .204 c .361 .138 .685 .36 .944 .649 l -.962 .97 z", argb: 0xFFF4F4F5, eo: false),
            ]
        case .modelscope:
            return [
            .solid(d: "M 0 7.967 h 2.667 v 2.667 H 0 z M 8 10.633 h 2.667 V 13.3 H 8 z", argb: 0xFF36CED0, eo: false),
            .solid(d: "M 0 10.633 h 2.667 V 13.3 H 0 z M 2.667 13.3 h 2.666 v 2.667 H 8 v 2.666 H 2.667 V 13.3 z M 2.667 5.3 H 8 v 2.667 H 5.333 v 2.666 H 2.667 V 5.3 z M 10.667 13.3 h 2.667 v 2.667 h -2.667 z", argb: 0xFF624AFF, eo: false),
            .solid(d: "M 24 7.967 h -2.667 v 2.667 H 24 z M 16 10.633 h -2.667 V 13.3 H 16 z", argb: 0xFF36CED0, eo: false),
            .solid(d: "M 24 10.633 h -2.667 V 13.3 H 24 z M 21.333 13.3 h -2.666 v 2.667 H 16 v 2.666 h 5.333 V 13.3 z M 21.333 5.3 H 16 v 2.667 h 2.667 v 2.666 h 2.666 V 5.3 z", argb: 0xFF624AFF, eo: false),
            ]
        case .vllm:
            return [
            .solid(d: "M 0 4.973 h 9.324 V 23 L 0 4.973 z", argb: 0xFFFDB515, eo: false),
            .solid(d: "M 13.986 4.351 L 22.378 0 l -6.216 23 H 9.324 l 4.662 -18.649 z", argb: 0xFF30A2FF, eo: false),
            ]
        case .lmstudio:
            return [
            .solid(d: "M 2.84 2 a 1.273 1.273 0 1 0 0 2.547 h 14.107 a 1.273 1.273 0 1 0 0 -2.547 H 2.84 z M 7.935 5.33 a 1.273 1.273 0 0 0 0 2.548 H 22.04 a 1.274 1.274 0 0 0 0 -2.547 H 7.935 z M 3.624 9.935 c 0 -.704 .57 -1.274 1.274 -1.274 h 14.106 a 1.274 1.274 0 0 1 0 2.547 H 4.898 c -.703 0 -1.274 -.57 -1.274 -1.273 z M 1.273 12.188 a 1.273 1.273 0 1 0 0 2.547 H 15.38 a 1.274 1.274 0 0 0 0 -2.547 H 1.273 z M 3.624 16.792 c 0 -.704 .57 -1.274 1.274 -1.274 h 14.106 a 1.273 1.273 0 1 1 0 2.547 H 4.898 c -.703 0 -1.274 -.57 -1.274 -1.273 z M 13.029 18.849 a 1.273 1.273 0 1 0 0 2.547 h 9.698 a 1.273 1.273 0 1 0 0 -2.547 h -9.698 z", argb: 0x4DF4F4F5, eo: true),
            .solid(d: "M 2.84 2 a 1.273 1.273 0 1 0 0 2.547 h 10.287 a 1.274 1.274 0 0 0 0 -2.547 H 2.84 z M 7.935 5.33 a 1.273 1.273 0 0 0 0 2.548 H 18.22 a 1.274 1.274 0 0 0 0 -2.547 H 7.935 z M 3.624 9.935 c 0 -.704 .57 -1.274 1.274 -1.274 h 10.286 a 1.273 1.273 0 0 1 0 2.547 H 4.898 c -.703 0 -1.274 -.57 -1.274 -1.273 z M 1.273 12.188 a 1.273 1.273 0 1 0 0 2.547 H 11.56 a 1.274 1.274 0 0 0 0 -2.547 H 1.273 z M 3.624 16.792 c 0 -.704 .57 -1.274 1.274 -1.274 h 10.286 a 1.273 1.273 0 1 1 0 2.547 H 4.898 c -.703 0 -1.274 -.57 -1.274 -1.273 z M 13.029 18.849 a 1.273 1.273 0 1 0 0 2.547 h 5.78 a 1.273 1.273 0 1 0 0 -2.547 h -5.78 z", argb: 0xFFF4F4F5, eo: true),
            ]
        case .deepinfra:
            return [
            .solid(d: "M 3.294 7.821 A 2.297 2.297 0 0 1 1 5.527 a 2.297 2.297 0 0 1 2.294 -2.295 A 2.297 2.297 0 0 1 5.59 5.527 A 2.297 2.297 0 0 1 3.294 7.82 z m 0 -3.688 a 1.396 1.396 0 0 0 0 2.79 a 1.396 1.396 0 0 0 0 -2.79 z M 3.294 14.293 A 2.297 2.297 0 0 1 1 11.998 a 2.297 2.297 0 0 1 2.294 -2.294 a 2.297 2.297 0 0 1 2.295 2.294 a 2.297 2.297 0 0 1 -2.295 2.295 z m 0 -3.688 a 1.395 1.395 0 0 0 0 2.788 a 1.395 1.395 0 1 0 0 -2.788 z M 3.294 20.761 A 2.297 2.297 0 0 1 1 18.467 a 2.297 2.297 0 0 1 2.294 -2.295 a 2.297 2.297 0 0 1 2.295 2.295 a 2.297 2.297 0 0 1 -2.295 2.294 z m 0 -3.688 a 1.396 1.396 0 0 0 0 2.79 a 1.396 1.396 0 0 0 0 -2.79 z M 20.738 7.821 a 2.297 2.297 0 0 1 -2.295 -2.294 a 2.297 2.297 0 0 1 2.294 -2.295 a 2.297 2.297 0 0 1 2.295 2.295 a 2.297 2.297 0 0 1 -2.294 2.294 z m 0 -3.688 a 1.396 1.396 0 1 0 1.395 1.395 c 0 -.77 -.626 -1.395 -1.395 -1.395 z M 20.738 14.293 a 2.297 2.297 0 0 1 -2.295 -2.295 a 2.297 2.297 0 0 1 2.294 -2.294 a 2.297 2.297 0 0 1 2.295 2.294 a 2.297 2.297 0 0 1 -2.294 2.295 z m 0 -3.688 c -.769 0 -1.395 .625 -1.395 1.393 a 1.396 1.396 0 0 0 2.79 0 c 0 -.77 -.626 -1.393 -1.395 -1.393 z M 20.738 20.761 a 2.297 2.297 0 0 1 -2.295 -2.294 a 2.297 2.297 0 0 1 2.294 -2.295 a 2.297 2.297 0 0 1 2.295 2.295 a 2.297 2.297 0 0 1 -2.294 2.294 z m 0 -3.688 a 1.396 1.396 0 1 0 1.395 1.395 c 0 -.77 -.626 -1.395 -1.395 -1.395 z M 12.016 11.057 a 2.297 2.297 0 0 1 -2.294 -2.294 a 2.297 2.297 0 0 1 2.294 -2.295 a 2.297 2.297 0 0 1 2.295 2.295 a 2.297 2.297 0 0 1 -2.295 2.294 z m 0 -3.688 a 1.396 1.396 0 1 0 1.395 1.395 c 0 -.77 -.625 -1.395 -1.395 -1.395 z M 12.017 4.589 a 2.297 2.297 0 0 1 -2.295 -2.295 A 2.297 2.297 0 0 1 12.017 0 a 2.297 2.297 0 0 1 2.294 2.294 a 2.297 2.297 0 0 1 -2.294 2.295 z m 0 -3.688 a 1.396 1.396 0 1 0 1.395 1.395 c 0 -.77 -.626 -1.395 -1.395 -1.395 z M 12.017 17.529 a 2.297 2.297 0 0 1 -2.295 -2.295 a 2.297 2.297 0 0 1 2.295 -2.294 a 2.297 2.297 0 0 1 2.294 2.294 a 2.297 2.297 0 0 1 -2.294 2.295 z m 0 -3.688 a 1.396 1.396 0 1 0 1.395 1.395 c 0 -.77 -.626 -1.395 -1.395 -1.395 z M 12.016 24 a 2.297 2.297 0 0 1 -2.294 -2.295 a 2.297 2.297 0 0 1 2.294 -2.294 a 2.297 2.297 0 0 1 2.295 2.294 A 2.297 2.297 0 0 1 12.016 24 z m 0 -3.688 a 1.396 1.396 0 1 0 1.395 1.395 c 0 -.77 -.625 -1.395 -1.395 -1.395 z", argb: 0xFF2A3275, eo: false),
            .solid(d: "M 8.363 8.222 a .742 .742 0 0 1 -.277 -.053 l -1.494 -.596 a .75 .75 0 1 1 .557 -1.392 l 1.493 .595 a .75 .75 0 0 1 -.278 1.446 h -.001 z M 8.363 14.566 a .743 .743 0 0 1 -.277 -.053 l -1.494 -.595 a .75 .75 0 1 1 .557 -1.393 l 1.493 .596 a .75 .75 0 0 1 -.278 1.445 h -.001 z M 17.124 11.397 a .741 .741 0 0 1 -.277 -.054 l -1.493 -.595 a .75 .75 0 1 1 .555 -1.392 l 1.493 .595 a .75 .75 0 0 1 -.278 1.446 z M 17.124 5.05 a .744 .744 0 0 1 -.277 -.054 L 15.354 4.4 a .75 .75 0 0 1 .555 -1.392 l 1.493 .596 a .75 .75 0 0 1 -.278 1.445 z M 17.124 17.739 a .743 .743 0 0 1 -.277 -.053 l -1.494 -.596 a .75 .75 0 1 1 .556 -1.392 l 1.493 .596 a .75 .75 0 0 1 -.278 1.445 z M 6.91 17.966 a .75 .75 0 0 1 -.279 -1.445 l 1.494 -.595 a .749 .749 0 1 1 .556 1.392 l -1.493 .595 a .743 .743 0 0 1 -.277 .053 H 6.91 z M 6.91 11.66 a .75 .75 0 0 1 -.279 -1.446 l 1.494 -.595 a .75 .75 0 0 1 .556 1.392 l -1.493 .595 a .743 .743 0 0 1 -.277 .053 H 6.91 z M 6.91 5.033 a .75 .75 0 0 1 -.279 -1.446 l 1.494 -.595 a .75 .75 0 0 1 .556 1.392 l -1.493 .596 a .744 .744 0 0 1 -.277 .053 H 6.91 z M 8.363 21.364 a .743 .743 0 0 1 -.277 -.053 l -1.494 -.596 a .75 .75 0 0 1 .555 -1.392 l 1.494 .595 a .75 .75 0 0 1 -.278 1.446 z M 15.63 8.223 a .75 .75 0 0 1 -.278 -1.447 l 1.494 -.595 a .75 .75 0 0 1 .556 1.393 l -1.494 .595 a .744 .744 0 0 1 -.276 .054 h -.002 z M 15.63 14.567 a .75 .75 0 0 1 -.278 -1.446 l 1.494 -.596 a .75 .75 0 0 1 .556 1.394 l -1.494 .595 a .743 .743 0 0 1 -.276 .053 h -.002 z M 15.63 21.363 a .749 .749 0 0 1 -.278 -1.445 l 1.494 -.595 a .75 .75 0 1 1 .555 1.392 l -1.494 .595 a .741 .741 0 0 1 -.277 .053 z", argb: 0xFF5699DB, eo: false),
            ]
        case .vercel:
            return [
            .solid(d: "M 12 0 l 12 20.785 H 0 L 12 0 z", argb: 0xFFF4F4F5, eo: true),
            ]
        case .generic:
            return genericDiamond
        }
    }
}

// MARK: - SwiftUI Provider Brand Badge View

@available(iOS 16.1, *)
struct PiProviderBrandBadge: View {
    let provider: String
    let modelId: String
    let accentColor: Color
    let highlightedBorder: Bool
    let size: CGFloat
    /// Optional explicit concentric corner radius (`R_inner = max(8, R_outer - padding)`).
    var cornerRadius: CGFloat? = nil

    var body: some View {
        let brand = PiProviderBrand.resolve(provider: provider, modelId: modelId)
        let iconSize = size * 0.64
        let resolvedRadius = cornerRadius ?? max(8, size * 0.28)
        let hasModelIdentity = !provider.trimmingCharacters(in: .whitespaces).isEmpty
            || !modelId.trimmingCharacters(in: .whitespaces).isEmpty

        ZStack {
            RoundedRectangle(cornerRadius: resolvedRadius, style: .continuous)
                .fill(Color(red: 0.137, green: 0.141, blue: 0.165)) // #23242A
                .overlay(
                    RoundedRectangle(cornerRadius: resolvedRadius, style: .continuous)
                        .strokeBorder(
                            LinearGradient(
                                colors: highlightedBorder
                                    ? [accentColor.opacity(0.78), accentColor.opacity(0.36)]
                                    : [Color.white.opacity(0.22), Color.white.opacity(0.08)],
                                startPoint: .top,
                                endPoint: .bottom
                            ),
                            lineWidth: highlightedBorder ? 1.0 : 0.5
                        )
                )

            if brand == .generic && !hasModelIdentity {
                Text("Pi")
                    .font(.system(size: size * 0.44, weight: .bold, design: .rounded))
                    .tracking(-0.4)
                    .foregroundStyle(Color(red: 0.973, green: 0.973, blue: 0.980))
            } else {
                let layers = PiBrandCatalog.layers(for: brand)
                ZStack {
                    ForEach(layers.indices, id: \.self) { idx in
                        renderLayer(layers[idx])
                    }
                }
                .frame(width: iconSize, height: iconSize)
            }
        }
        .frame(width: size, height: size)
    }

    @ViewBuilder
    private func renderLayer(_ layer: PiBrandLayer) -> some View {
        switch layer {
        case let .solid(d, argb, eo):
            PiSvgPathShape(d: d)
                .fill(piColorFromARGB(argb), style: FillStyle(eoFill: eo))
        case let .gradient(d, userSpace, x1, y1, x2, y2, argbs, stops, eo):
            let points = gradientUnitPoints(d: d, userSpace: userSpace, x1: x1, y1: y1, x2: x2, y2: y2)
            let gradientStops: [Gradient.Stop] = zip(argbs, stops).map { argb, loc in
                Gradient.Stop(color: piColorFromARGB(argb), location: loc)
            }
            PiSvgPathShape(d: d)
                .fill(
                    LinearGradient(
                        gradient: Gradient(stops: gradientStops),
                        startPoint: points.start,
                        endPoint: points.end
                    ),
                    style: FillStyle(eoFill: eo)
                )
        case let .circle(cx, cy, r, argb):
            PiNormEllipseShape(l: cx - r, t: cy - r, r: cx + r, b: cy + r)
                .fill(piColorFromARGB(argb))
        case let .oval(l, t, r, b, argb):
            PiNormEllipseShape(l: l, t: t, r: r, b: b)
                .fill(piColorFromARGB(argb))
        }
    }

    private func gradientUnitPoints(
        d: String,
        userSpace: Bool,
        x1: CGFloat,
        y1: CGFloat,
        x2: CGFloat,
        y2: CGFloat
    ) -> (start: UnitPoint, end: UnitPoint) {
        if userSpace {
            return (
                UnitPoint(x: x1 / 24.0, y: y1 / 24.0),
                UnitPoint(x: x2 / 24.0, y: y2 / 24.0)
            )
        }
        let bounds = PiSvgPathParser.parse(d).boundingRect
        let gx1 = bounds.minX + x1 * bounds.width
        let gy1 = bounds.minY + y1 * bounds.height
        let gx2 = bounds.minX + x2 * bounds.width
        let gy2 = bounds.minY + y2 * bounds.height
        return (
            UnitPoint(x: gx1 / 24.0, y: gy1 / 24.0),
            UnitPoint(x: gx2 / 24.0, y: gy2 / 24.0)
        )
    }
}
