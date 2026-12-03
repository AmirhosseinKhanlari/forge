// forge-capture: photos -> textured 3D model with Apple's on-device photogrammetry (RealityKit Object Capture).
//   forge-capture <imagesDir> <outputDir> [--detail preview|reduced|medium|full|raw]
//                 [--ordering unordered|sequential] [--sensitivity normal|high] [--no-masking] [--usdz]
// Reads HEIC/JPG/PNG/TIFF from imagesDir (non-recursive). Writes an OBJ (+ .mtl + texture PNGs) into outputDir,
// and with --usdz also outputDir/model.usdz from the same reconstruction.
// Stdout is JSON lines:
//   {"event":"start","images":N,"supported":true,"detail":"medium"}
//   {"event":"progress","fraction":0.42,"stage":"meshGeneration"}      (throttled to >= 0.5 % steps or stage change)
//   {"event":"warning","message":"..."}                                 (invalid/skipped samples, downsampling, ...)
//   final: {"ok":true,"obj":"/abs/model.obj","usdz":"/abs/model.usdz"?,"faces":n,"vertices":n,"seconds":t}
//      or: {"ok":false,"error":"..."}
// Exit codes: 0 ok, 1 failure, 2 photogrammetry unsupported on this Mac, 64 usage, 130 cancelled (SIGTERM/SIGINT).
import Foundation
import ModelIO
import RealityKit

setvbuf(stdout, nil, _IOLBF, 0)

func emit(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: [.withoutEscapingSlashes]),
       let s = String(data: data, encoding: .utf8) {
        print(s)
        fflush(stdout)
    }
}

func describe(_ error: Error) -> String {
    if let e = error as? PhotogrammetrySession.Error {
        switch e {
        case .invalidImages(let u): return "invalid or unreadable images in \(u.path)"
        case .invalidOutput(let u): return "invalid output location \(u.path)"
        case .insufficientStorage(let bytes): return "not enough disk space (needs \(bytes / 1_000_000) MB)"
        @unknown default: return e.localizedDescription
        }
    }
    return error.localizedDescription
}

/// JSON number with a fixed number of decimals (JSONSerialization prints raw Doubles as 0.0060000000000000001).
func num(_ x: Double, _ places: Int = 3) -> NSDecimalNumber {
    NSDecimalNumber(string: String(format: "%.\(places)f", x))
}

func fail(_ msg: String, code: Int32 = 1) -> Never {
    FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
    emit(["ok": false, "error": msg])
    exit(code)
}

let usage = "usage: forge-capture <imagesDir> <outputDir> [--detail preview|reduced|medium|full|raw] [--ordering unordered|sequential] [--sensitivity normal|high] [--no-masking] [--usdz]"
let args = CommandLine.arguments
guard args.count >= 3 else { fail(usage, code: 64) }

let imagesDir = URL(fileURLWithPath: args[1], isDirectory: true).standardizedFileURL
let outputDir = URL(fileURLWithPath: args[2], isDirectory: true).standardizedFileURL // trailing slash => RealityKit writes OBJ
var detailName = "medium"
var orderingName = "unordered"
var sensitivityName = "normal"
var masking = true
var wantUSDZ = false
var i = 3
while i < args.count {
    let a = args[i]
    func value() -> String {
        guard i + 1 < args.count else { fail("missing value for \(a)", code: 64) }
        i += 1
        return args[i].lowercased()
    }
    switch a {
    case "--detail": detailName = value()
    case "--ordering": orderingName = value()
    case "--sensitivity": sensitivityName = value()
    case "--no-masking": masking = false
    case "--usdz": wantUSDZ = true
    default: fail("unknown argument \(a). \(usage)", code: 64)
    }
    i += 1
}

let details: [String: PhotogrammetrySession.Request.Detail] = [
    "preview": .preview, "reduced": .reduced, "medium": .medium, "full": .full, "raw": .raw,
]
guard let detail = details[detailName] else { fail("bad --detail \(detailName) (preview|reduced|medium|full|raw)", code: 64) }
guard ["unordered", "sequential"].contains(orderingName) else { fail("bad --ordering \(orderingName) (unordered|sequential)", code: 64) }
guard ["normal", "high"].contains(sensitivityName) else { fail("bad --sensitivity \(sensitivityName) (normal|high)", code: 64) }

guard PhotogrammetrySession.isSupported else {
    fail("Object Capture photogrammetry is not supported on this Mac (needs Apple silicon or a Mac with a capable GPU and enough memory)", code: 2)
}

// ---- inputs ----
let fm = FileManager.default
var isDir: ObjCBool = false
guard fm.fileExists(atPath: imagesDir.path, isDirectory: &isDir), isDir.boolValue else { fail("images folder not found: \(imagesDir.path)") }
let imageExts: Set<String> = ["heic", "heif", "jpg", "jpeg", "png", "tif", "tiff"]
let imageFiles = ((try? fm.contentsOfDirectory(at: imagesDir, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])) ?? [])
    .filter { imageExts.contains($0.pathExtension.lowercased()) }
let minImages = 10
if imageFiles.count < minImages {
    fail("need at least \(minImages) photos (HEIC/JPG/PNG) of the object from all sides; found \(imageFiles.count) in \(imagesDir.path). 30-80 overlapping photos work best.")
}
let maxImages = PhotogrammetrySession.limits.maximumNumberOfInputImages
if maxImages > 0 && imageFiles.count > maxImages {
    fail("too many photos: \(imageFiles.count) (this Mac's limit is \(maxImages))")
}

do { try fm.createDirectory(at: outputDir, withIntermediateDirectories: true) } catch {
    fail("cannot create output folder: \(error.localizedDescription)")
}
// remove stale OBJ outputs from an earlier run so we report the right file
let preexisting = (try? fm.contentsOfDirectory(at: outputDir, includingPropertiesForKeys: nil)) ?? []
for f in preexisting where f.lastPathComponent.hasPrefix("baked_mesh") || ["obj", "mtl"].contains(f.pathExtension.lowercased()) {
    try? fm.removeItem(at: f)
}

// ---- session ----
var config = PhotogrammetrySession.Configuration()
config.sampleOrdering = orderingName == "sequential" ? .sequential : .unordered
config.featureSensitivity = sensitivityName == "high" ? .high : .normal
config.isObjectMaskingEnabled = masking

let session: PhotogrammetrySession
do { session = try PhotogrammetrySession(input: imagesDir, configuration: config) } catch {
    fail("could not start photogrammetry: \(describe(error))")
}

let started = Date()
var cancelled = false
var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT] {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .global())
    src.setEventHandler {
        cancelled = true
        session.cancel()
        // if the session doesn't report cancellation promptly, exit anyway
        DispatchQueue.global().asyncAfter(deadline: .now() + 5) {
            emit(["ok": false, "error": "cancelled", "cancelled": true])
            exit(130)
        }
    }
    src.resume()
    signalSources.append(src)
}

emit(["event": "start", "images": imageFiles.count, "supported": true, "detail": detailName,
      "ordering": orderingName, "sensitivity": sensitivityName, "masking": masking])

// A directory URL makes RealityKit write OBJ + MTL + textures; a .usdz file URL writes USDZ.
let objRequest = PhotogrammetrySession.Request.modelFile(url: outputDir, detail: detail)
let usdzURL = outputDir.appendingPathComponent("model.usdz")
var requests = [objRequest]
if wantUSDZ { requests.append(.modelFile(url: usdzURL, detail: detail)) }

func stageName(_ s: PhotogrammetrySession.Output.ProcessingStage?) -> String? {
    guard let s else { return nil }
    switch s {
    case .preProcessing: return "preProcessing"
    case .imageAlignment: return "imageAlignment"
    case .pointCloudGeneration: return "pointCloudGeneration"
    case .meshGeneration: return "meshGeneration"
    case .textureMapping: return "textureMapping"
    case .optimization: return "optimization"
    @unknown default: return "processing"
    }
}

/// Counts faces/vertices in an OBJ without loading it into memory as a whole string.
func objStats(_ url: URL) -> (faces: Int, vertices: Int) {
    guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { return (0, 0) }
    var faces = 0, verts = 0
    var atLineStart = true
    data.withUnsafeBytes { (buf: UnsafeRawBufferPointer) in
        let n = buf.count
        var k = 0
        while k < n {
            let c = buf[k]
            if atLineStart && k + 1 < n && (buf[k + 1] == 0x20 || buf[k + 1] == 0x09) {
                if c == 0x66 { faces += 1 } else if c == 0x76 { verts += 1 } // 'f ' / 'v '
            }
            atLineStart = (c == 0x0A)
            k += 1
        }
    }
    return (faces, verts)
}

func findOBJ(in dir: URL) -> URL? {
    let files = (try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
    return files.filter { $0.pathExtension.lowercased() == "obj" }
        .max { a, b in
            let da = (try? a.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            let db = (try? b.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            return da < db
        }
}

/// Fallback if RealityKit wrote something other than OBJ: convert a USD(Z) with ModelIO.
func exportOBJ(fromUSD usd: URL, to obj: URL) -> Bool {
    let asset = MDLAsset(url: usd)
    asset.loadTextures()
    guard MDLAsset.canExportFileExtension("obj") else { return false }
    do { try asset.export(to: obj); return true } catch { return false }
}

var lastFraction = -1.0
var lastStage = ""
var objResult: URL?
var usdzResult: URL?
var requestErrors: [String] = []

do {
    try session.process(requests: requests)
    for try await output in session.outputs {
        switch output {
        case .requestProgress(let req, let fraction):
            if req != objRequest && wantUSDZ { break } // both requests share the reconstruction; report one
            if fraction - lastFraction >= 0.005 || fraction >= 1.0 && lastFraction < 1.0 {
                lastFraction = fraction
                emit(["event": "progress", "fraction": num(fraction), "stage": lastStage.isEmpty ? "processing" : lastStage])
            }
        case .requestProgressInfo(_, let info):
            if let s = stageName(info.processingStage), s != lastStage {
                lastStage = s
                var ev: [String: Any] = ["event": "progress", "fraction": num(max(0, lastFraction)), "stage": s]
                if let eta = info.estimatedRemainingTime { ev["eta"] = num(eta, 1) }
                emit(ev)
            }
        case .invalidSample(let id, let reason):
            emit(["event": "warning", "message": "image \(id) was rejected: \(reason)"])
        case .skippedSample(let id):
            emit(["event": "warning", "message": "image \(id) was skipped (could not be aligned with the others)"])
        case .automaticDownsampling:
            emit(["event": "warning", "message": "images were downsampled automatically (not enough memory for full resolution)"])
        case .stitchingIncomplete:
            emit(["event": "warning", "message": "some photos could not be stitched into the model; the result may be partial. Take more overlapping photos."])
        case .inputComplete:
            break
        case .requestComplete(let req, let result):
            if case .modelFile(let url) = result {
                if req == objRequest { objResult = url } else { usdzResult = url }
            }
        case .requestError(_, let error):
            requestErrors.append(describe(error))
        case .processingCancelled:
            emit(["ok": false, "error": "cancelled", "cancelled": true])
            exit(130)
        case .processingComplete:
            break
        @unknown default:
            break
        }
        if case .processingComplete = output { break }
    }
} catch {
    if cancelled { emit(["ok": false, "error": "cancelled", "cancelled": true]); exit(130) }
    fail("photogrammetry failed: \(describe(error))")
}
if cancelled { emit(["ok": false, "error": "cancelled", "cancelled": true]); exit(130) }

// ---- locate / convert output ----
var objURL: URL?
if let r = objResult {
    var d: ObjCBool = false
    if fm.fileExists(atPath: r.path, isDirectory: &d), d.boolValue { objURL = findOBJ(in: r) }
    else if r.pathExtension.lowercased() == "obj" { objURL = r }
}
if objURL == nil { objURL = findOBJ(in: outputDir) }
if objURL == nil {
    // RealityKit didn't write OBJ: look for a USD(Z) it wrote (or the --usdz one) and convert it
    let usdCandidates = ((try? fm.contentsOfDirectory(at: outputDir, includingPropertiesForKeys: nil)) ?? [])
        .filter { ["usdz", "usd", "usdc", "usda"].contains($0.pathExtension.lowercased()) }
    for usd in [usdzResult].compactMap({ $0 }) + usdCandidates {
        let target = outputDir.appendingPathComponent("model.obj")
        if exportOBJ(fromUSD: usd, to: target), fm.fileExists(atPath: target.path) {
            objURL = target
            emit(["event": "warning", "message": "converted \(usd.lastPathComponent) to OBJ with ModelIO"])
            break
        }
    }
}

guard let obj = objURL else {
    let why = requestErrors.isEmpty ? "no model was produced" : requestErrors.joined(separator: "; ")
    fail("reconstruction failed: \(why). Make sure the photos overlap well and show the object from all sides.")
}

let stats = objStats(obj)
if stats.faces == 0 { fail("reconstruction produced an empty mesh (\(obj.path))") }
var final: [String: Any] = [
    "ok": true, "obj": obj.path, "faces": stats.faces, "vertices": stats.vertices,
    "seconds": num(Date().timeIntervalSince(started), 1), "detail": detailName,
]
if let u = usdzResult, fm.fileExists(atPath: u.path) { final["usdz"] = u.path }
if !requestErrors.isEmpty { final["warnings"] = requestErrors }
emit(final)
exit(0)
