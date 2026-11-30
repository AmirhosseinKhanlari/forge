// forge-cutout: remove the background from a photo with Apple's on-device Vision subject lifting.
//   forge-cutout in.(jpg|png|heic) out.png [--pad 0.06] [--white]
// Writes a PNG with a transparent background (or white with --white), cropped to the subject with padding.
// Prints JSON: {"ok":true,"width":..,"height":..,"subjects":n}
import AppKit
import CoreImage
import Foundation
import Vision

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
    print("{\"ok\":false,\"error\":\"\(msg.replacingOccurrences(of: "\"", with: "'"))\"}")
    exit(1)
}

let args = CommandLine.arguments
guard args.count >= 3 else { fail("usage: forge-cutout in out.png [--pad 0.06] [--white]") }
let inURL = URL(fileURLWithPath: args[1])
let outURL = URL(fileURLWithPath: args[2])
var pad: CGFloat = 0.06
var white = false
var i = 3
while i < args.count {
    if args[i] == "--pad", i + 1 < args.count { pad = CGFloat(Double(args[i + 1]) ?? 0.06); i += 1 }
    if args[i] == "--white" { white = true }
    i += 1
}

guard let input = CIImage(contentsOf: inURL, options: [.applyOrientationProperty: true]) else { fail("cannot read image") }
let handler = VNImageRequestHandler(ciImage: input, options: [:])
let request = VNGenerateForegroundInstanceMaskRequest()
do { try handler.perform([request]) } catch { fail("vision failed: \(error.localizedDescription)") }
guard let result = request.results?.first, !result.allInstances.isEmpty else { fail("no subject found") }

let maskBuffer: CVPixelBuffer
do {
    maskBuffer = try result.generateScaledMaskForImage(forInstances: result.allInstances, from: handler)
} catch { fail("mask failed: \(error.localizedDescription)") }

let mask = CIImage(cvPixelBuffer: maskBuffer)
let background = white ? CIImage(color: CIColor.white).cropped(to: input.extent) : CIImage(color: CIColor.clear).cropped(to: input.extent)
guard let blend = CIFilter(name: "CIBlendWithMask") else { fail("no blend filter") }
blend.setValue(input, forKey: kCIInputImageKey)
blend.setValue(background, forKey: kCIInputBackgroundImageKey)
blend.setValue(mask, forKey: kCIInputMaskImageKey)
guard var output = blend.outputImage else { fail("blend failed") }

// crop to the subject's bounding box (from the mask) with padding
let ctx = CIContext()
if let maskCG = ctx.createCGImage(mask, from: mask.extent) {
    let w = maskCG.width, h = maskCG.height
    var minX = w, minY = h, maxX = 0, maxY = 0
    if let data = maskCG.dataProvider?.data, let ptr = CFDataGetBytePtr(data) {
        let bpr = maskCG.bytesPerRow, bpp = maskCG.bitsPerPixel / 8
        for y in stride(from: 0, to: h, by: 2) {
            for x in stride(from: 0, to: w, by: 2) where ptr[y * bpr + x * bpp] > 32 {
                minX = min(minX, x); maxX = max(maxX, x); minY = min(minY, y); maxY = max(maxY, y)
            }
        }
    }
    if maxX > minX && maxY > minY {
        let bw = CGFloat(maxX - minX), bh = CGFloat(maxY - minY)
        let side = max(bw, bh) * (1 + 2 * pad)
        let cx = CGFloat(minX) + bw / 2, cyTop = CGFloat(minY) + bh / 2
        // CGImage rows go top-down; CIImage y goes bottom-up
        let rect = CGRect(x: cx - side / 2, y: input.extent.height - cyTop - side / 2, width: side, height: side)
        let bg = (white ? CIImage(color: CIColor.white) : CIImage(color: CIColor.clear)).cropped(to: rect)
        output = output.cropped(to: rect.intersection(input.extent)).composited(over: bg)
        output = output.transformed(by: CGAffineTransform(translationX: -rect.minX, y: -rect.minY))
    }
}

guard let cg = ctx.createCGImage(output, from: output.extent) else { fail("render failed") }
let rep = NSBitmapImageRep(cgImage: cg)
guard let png = rep.representation(using: .png, properties: [:]) else { fail("png encode failed") }
do { try png.write(to: outURL) } catch { fail("write failed") }
print("{\"ok\":true,\"width\":\(cg.width),\"height\":\(cg.height),\"subjects\":\(result.allInstances.count)}")
