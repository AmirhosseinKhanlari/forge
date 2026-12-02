// forge-cu: tiny computer-use helper for Forge (macOS).
// Coordinates are global screen points (top-left origin, like CGEvent / screencapture -R).
//
//   forge-cu windows [ownerSubstring]        JSON list of on-screen windows
//   forge-cu click X Y [left|right] [count]  mouse click (count 2 = double-click)
//   forge-cu move X Y
//   forge-cu drag X1 Y1 X2 Y2
//   forge-cu scroll X Y DY [DX]              wheel scroll at a point (lines; negative DY scrolls down)
//   forge-cu type "text"                     types unicode text
//   forge-cu key combo                       e.g. cmd+s, return, escape, cmd+shift+g, tab, f5
//   forge-cu activate "App Name"             bring app to front
//   forge-cu trusted                         prints {"accessibility":true|false}
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import Vision

func out(_ obj: Any) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       let s = String(data: data, encoding: .utf8) { print(s) }
}

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
    exit(1)
}

let args = CommandLine.arguments
guard args.count >= 2 else { fail("usage: forge-cu <command> ...") }
let src = CGEventSource(stateID: .hidSystemState)

func post(_ e: CGEvent?) { e?.post(tap: .cghidEventTap) }

func num(_ i: Int) -> Double {
    guard args.count > i, let v = Double(args[i]) else { fail("missing numeric argument \(i)") }
    return v
}

let keyCodes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13,
    "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25,
    "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36,
    "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46,
    ".": 47, "tab": 48, "space": 49, "`": 50, "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109,
    "f11": 103, "f12": 111, "home": 115, "pageup": 116, "forwarddelete": 117, "end": 119, "pagedown": 121,
    "left": 123, "right": 124, "down": 125, "up": 126,
]

switch args[1] {
case "frontmost":
    out(["app": NSWorkspace.shared.frontmostApplication?.localizedName ?? ""])

case "owner-at":
    // owner of the topmost normal window containing the point (front-to-back order)
    let p = CGPoint(x: num(2), y: num(3))
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    var owner = ""
    for w in list {
        let layer = w[kCGWindowLayer as String] as? Int ?? 0
        if layer != 0 { continue }
        let b = w[kCGWindowBounds as String] as? [String: Double] ?? [:]
        let r = CGRect(x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
        if r.contains(p) { owner = w[kCGWindowOwnerName as String] as? String ?? ""; break }
    }
    out(["owner": owner])

case "ocr":
    // forge-cu ocr image.png X Y W H  -> text found in that pixel rectangle (top-left origin)
    guard args.count >= 7, let img = NSImage(contentsOfFile: args[2]),
          let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else { fail("ocr needs image x y w h") }
    let W = Double(cg.width), H = Double(cg.height)
    let x = max(0, num(3)), y = max(0, num(4)), w = min(W - x, num(5)), h = min(H - y, num(6))
    guard w > 4, h > 4, let crop = cg.cropping(to: CGRect(x: x, y: y, width: w, height: h)) else { out(["text": [String]()]); exit(0) }
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.usesLanguageCorrection = false
    do { try VNImageRequestHandler(cgImage: crop, options: [:]).perform([req]) } catch { fail("ocr failed") }
    let texts = (req.results ?? []).compactMap { $0.topCandidates(1).first?.string }
    out(["text": texts])

case "trusted":
    // Both are answered for the responsible app (Forge.app), which is the one listed in System Settings.
    // Preflight never shows a prompt; without Screen Recording, screencapture returns only the desktop.
    out(["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess()])

case "request":
    // Asking (not just checking) is what puts Forge into the Accessibility and Screen Recording lists
    // and shows macOS's own prompt; a plain check never registers the app.
    let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    let ax = AXIsProcessTrustedWithOptions(opts)
    let screen = CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess()
    out(["accessibility": ax, "screenRecording": screen])

case "windows":
    let filter = args.count > 2 ? args[2].lowercased() : nil
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    var res: [[String: Any]] = []
    for w in list {
        let owner = w[kCGWindowOwnerName as String] as? String ?? ""
        let layer = w[kCGWindowLayer as String] as? Int ?? 0
        if layer != 0 { continue }
        if let f = filter, !owner.lowercased().contains(f) { continue }
        let b = w[kCGWindowBounds as String] as? [String: Double] ?? [:]
        if (b["Width"] ?? 0) < 80 || (b["Height"] ?? 0) < 80 { continue }
        res.append([
            "id": w[kCGWindowNumber as String] as? Int ?? 0,
            "owner": owner,
            "pid": w[kCGWindowOwnerPID as String] as? Int ?? 0,
            "title": w[kCGWindowName as String] as? String ?? "",
            "x": b["X"] ?? 0, "y": b["Y"] ?? 0, "w": b["Width"] ?? 0, "h": b["Height"] ?? 0,
        ])
    }
    out(res)

case "move":
    post(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: num(2), y: num(3)), mouseButton: .left))
    out(["ok": true])

case "click":
    let p = CGPoint(x: num(2), y: num(3))
    let right = args.count > 4 && args[4] == "right"
    let count = args.count > 5 ? Int(args[5]) ?? 1 : 1
    let down: CGEventType = right ? .rightMouseDown : .leftMouseDown
    let up: CGEventType = right ? .rightMouseUp : .leftMouseUp
    let btn: CGMouseButton = right ? .right : .left
    post(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: btn))
    usleep(60_000)
    for i in 1...max(1, count) {
        let d = CGEvent(mouseEventSource: src, mouseType: down, mouseCursorPosition: p, mouseButton: btn)
        d?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        post(d)
        usleep(30_000)
        let u = CGEvent(mouseEventSource: src, mouseType: up, mouseCursorPosition: p, mouseButton: btn)
        u?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        post(u)
        usleep(60_000)
    }
    out(["ok": true])

case "drag":
    let a = CGPoint(x: num(2), y: num(3)), b = CGPoint(x: num(4), y: num(5))
    post(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: a, mouseButton: .left))
    usleep(50_000)
    post(CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: a, mouseButton: .left))
    let steps = 24
    for i in 1...steps {
        let t = Double(i) / Double(steps)
        let p = CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
        post(CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: p, mouseButton: .left))
        usleep(12_000)
    }
    post(CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: b, mouseButton: .left))
    out(["ok": true])

case "scroll":
    let p = CGPoint(x: num(2), y: num(3))
    post(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left))
    usleep(40_000)
    let dy = Int32(num(4)), dx = args.count > 5 ? Int32(num(5)) : 0
    post(CGEvent(scrollWheelEvent2Source: src, units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0))
    out(["ok": true])

case "type":
    guard args.count > 2 else { fail("type needs text") }
    for ch in args[2].utf16 {
        var c = ch
        let d = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true)
        d?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c)
        post(d)
        let u = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false)
        u?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c)
        post(u)
        usleep(8_000)
    }
    out(["ok": true])

case "key":
    guard args.count > 2 else { fail("key needs a combo") }
    var flags: CGEventFlags = []
    var code: CGKeyCode? = nil
    for part in args[2].lowercased().split(separator: "+").map(String.init) {
        switch part {
        case "cmd", "command": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "alt", "option", "opt": flags.insert(.maskAlternate)
        case "ctrl", "control": flags.insert(.maskControl)
        default: code = keyCodes[part]
        }
    }
    guard let k = code else { fail("unknown key in \(args[2])") }
    let d = CGEvent(keyboardEventSource: src, virtualKey: k, keyDown: true); d?.flags = flags; post(d)
    usleep(30_000)
    let u = CGEvent(keyboardEventSource: src, virtualKey: k, keyDown: false); u?.flags = flags; post(u)
    out(["ok": true])

case "activate":
    guard args.count > 2 else { fail("activate needs an app name") }
    let name = args[2].lowercased()
    let apps = NSWorkspace.shared.runningApplications.filter { ($0.localizedName ?? "").lowercased().contains(name) }
    if let app = apps.first {
        app.activate(options: [.activateAllWindows])
        out(["ok": true, "pid": Int(app.processIdentifier)])
    } else {
        out(["ok": false, "error": "not running"])
    }

default:
    fail("unknown command \(args[1])")
}
