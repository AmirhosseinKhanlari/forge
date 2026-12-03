// Renders a synthetic "phone photo" set for testing native/forge-capture:
// a strongly textured box (1.6 x 1.0 x 0.6 units, each face a different high-frequency procedural texture)
// photographed from 18 azimuths x 3 elevations on a plain gray background (floating, elevations -25/15/50 deg)
// or with --floor resting on a featureless floor (elevations 10/35/60 deg), with fixed world lighting.
//
//   swiftc -O -o render_capture_set tests/native/render_capture_set.swift -framework SceneKit -framework AppKit
//   ./render_capture_set <outDir> [--format heic|png|jpg] [--azimuths 18] [--size 1600x1200] [--floor]
// Writes view_000.<ext> ... and <outDir>/../dims.json with the true box size. HEIC/JPEG carry EXIF focal length.
import AppKit
import Foundation
import ImageIO
import SceneKit
import UniformTypeIdentifiers

let args = CommandLine.arguments
guard args.count >= 2 else {
    print("usage: render_capture_set <outDir> [--format heic|png|jpg] [--azimuths 18] [--size 1600x1200]")
    exit(64)
}
let outDir = URL(fileURLWithPath: args[1])
var format = "heic"
var onFloor = false // --floor: box rests on a featureless floor (like a real tabletop capture)
var azimuths = 18
var width = 1600, height = 1200
var a = 2
while a < args.count {
    switch args[a] {
    case "--format": a += 1; format = args[a]
    case "--floor": onFloor = true
    case "--azimuths": a += 1; azimuths = Int(args[a]) ?? 18
    case "--size":
        a += 1
        let p = args[a].split(separator: "x").compactMap { Int($0) }
        if p.count == 2 { width = p[0]; height = p[1] }
    default: break
    }
    a += 1
}
try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)

// deterministic RNG
struct SplitMix: RandomNumberGenerator {
    var state: UInt64
    mutating func next() -> UInt64 {
        state &+= 0x9E3779B97F4A7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58476D1CE4E5B9
        z = (z ^ (z >> 27)) &* 0x94D049BB133111EB
        return z ^ (z >> 31)
    }
}

func textureImage(seed: UInt64, size: Int = 1024) -> NSImage {
    var rng = SplitMix(state: seed)
    let cs = CGColorSpaceCreateDeviceRGB()
    let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0, space: cs,
                        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    let baseHue = Double.random(in: 0..<1, using: &rng)
    ctx.setFillColor(NSColor(hue: baseHue, saturation: 0.5, brightness: 0.6, alpha: 1).cgColor)
    ctx.fill(CGRect(x: 0, y: 0, width: size, height: size))
    // multi-scale blobs: big patches down to fine speckle -> lots of trackable features at every distance
    for (count, minR, maxR) in [(60, 60.0, 160.0), (400, 15.0, 60.0), (3000, 3.0, 15.0), (8000, 1.0, 4.0)] {
        for _ in 0..<count {
            let x = Double.random(in: 0..<Double(size), using: &rng)
            let y = Double.random(in: 0..<Double(size), using: &rng)
            let r = Double.random(in: minR..<maxR, using: &rng)
            let hue = (baseHue + Double.random(in: -0.35..<0.35, using: &rng) + 1).truncatingRemainder(dividingBy: 1)
            let c = NSColor(hue: hue, saturation: Double.random(in: 0.3..<1, using: &rng),
                            brightness: Double.random(in: 0.1..<1, using: &rng), alpha: 1)
            ctx.setFillColor(c.cgColor)
            let rect = CGRect(x: x - r, y: y - r, width: 2 * r, height: r * Double.random(in: 0.5..<2, using: &rng))
            if Bool.random(using: &rng) { ctx.fillEllipse(in: rect) } else { ctx.fill(rect) }
        }
    }
    return NSImage(cgImage: ctx.makeImage()!, size: NSSize(width: size, height: size))
}

let boxW: CGFloat = 1.6, boxH: CGFloat = 1.0, boxL: CGFloat = 0.6
let scene = SCNScene()
scene.background.contents = NSColor(white: 0.55, alpha: 1)
let box = SCNBox(width: boxW, height: boxH, length: boxL, chamferRadius: 0.02)
box.materials = (0..<6).map { idx in
    let m = SCNMaterial()
    m.diffuse.contents = textureImage(seed: 1000 + UInt64(idx))
    m.lightingModel = .lambert
    return m
}
let boxNode = SCNNode(geometry: box)
scene.rootNode.addChildNode(boxNode)
if onFloor {
    // plain matte floor with no texture: gives nothing to reconstruct, so the scan should be just the box
    let floor = SCNFloor()
    floor.reflectivity = 0
    let fm = SCNMaterial(); fm.diffuse.contents = NSColor(white: 0.8, alpha: 1); fm.lightingModel = .lambert
    floor.materials = [fm]
    let floorNode = SCNNode(geometry: floor)
    floorNode.position = SCNVector3(0, -boxH / 2, 0)
    scene.rootNode.addChildNode(floorNode)
}

let ambient = SCNNode(); ambient.light = SCNLight(); ambient.light!.type = .ambient
ambient.light!.intensity = 450
scene.rootNode.addChildNode(ambient)
for (p, intensity) in [(SCNVector3(4, 5, 4), 700.0), (SCNVector3(-5, 3, -3), 500.0), (SCNVector3(0, -5, 2), 350.0)] {
    let n = SCNNode(); n.light = SCNLight(); n.light!.type = .omni; n.light!.intensity = intensity
    n.position = p
    scene.rootNode.addChildNode(n)
}

let vfov: CGFloat = 40
let cam = SCNCamera()
cam.fieldOfView = vfov
cam.projectionDirection = .vertical
cam.zNear = 0.1; cam.zFar = 100
let camNode = SCNNode(); camNode.camera = cam
scene.rootNode.addChildNode(camNode)

guard let device = MTLCreateSystemDefaultDevice() else { print("no Metal device"); exit(1) }
let renderer = SCNRenderer(device: device, options: nil)
renderer.scene = scene
renderer.pointOfView = camNode

// 35 mm-equivalent focal length (diagonal convention) for EXIF
let aspect = Double(width) / Double(height)
let tanHalfV = tan(Double(vfov) / 2 * .pi / 180)
let tanHalfDiag = tanHalfV * sqrt(1 + aspect * aspect)
let f35 = 43.27 / (2 * tanHalfDiag)
let sensorW = 6.17, sensorH = sensorW / aspect // pretend small phone sensor
let fmm = sensorH / (2 * tanHalfV)

let elevations: [Double] = onFloor ? [10, 35, 60] : [-25, 15, 50]
let radius = 4.0
var n = 0
let ext = format == "jpg" ? "jpg" : format
let utType: UTType = format == "png" ? .png : (format == "jpg" ? .jpeg : .heic)
for (ei, el) in elevations.enumerated() {
    for ai in 0..<azimuths {
        let az = (Double(ai) + (ei % 2 == 1 ? 0.5 : 0)) / Double(azimuths) * 2 * .pi
        let e = el * .pi / 180
        camNode.position = SCNVector3(radius * cos(e) * sin(az), radius * sin(e), radius * cos(e) * cos(az))
        camNode.look(at: SCNVector3(0, 0, 0), up: SCNVector3(0, 1, 0), localFront: SCNVector3(0, 0, -1))
        let img = renderer.snapshot(atTime: 0, with: CGSize(width: width, height: height), antialiasingMode: .multisampling4X)
        guard let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else { print("render failed"); exit(1) }
        let url = outDir.appendingPathComponent(String(format: "view_%03d.%@", n, ext))
        guard let dest = CGImageDestinationCreateWithURL(url as CFURL, utType.identifier as CFString, 1, nil) else { exit(1) }
        var props: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: 0.92]
        if format != "png" {
            props[kCGImagePropertyExifDictionary] = [
                kCGImagePropertyExifFocalLength: fmm,
                kCGImagePropertyExifFocalLenIn35mmFilm: Int(f35.rounded()),
                kCGImagePropertyExifPixelXDimension: width,
                kCGImagePropertyExifPixelYDimension: height,
            ]
            props[kCGImagePropertyTIFFDictionary] = [kCGImagePropertyTIFFMake: "Forge", kCGImagePropertyTIFFModel: "Synthetic"]
        }
        CGImageDestinationAddImage(dest, cg, props as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { print("write failed \(url.path)"); exit(1) }
        n += 1
    }
}
let dims: [String: Any] = ["width": boxW, "height": boxH, "length": boxL, "images": n, "format": format, "floor": onFloor,
                           "f35": f35.rounded()]
try JSONSerialization.data(withJSONObject: dims).write(to: outDir.deletingLastPathComponent().appendingPathComponent("dims.json"))
print("{\"ok\":true,\"images\":\(n),\"dir\":\"\(outDir.path)\"}")
