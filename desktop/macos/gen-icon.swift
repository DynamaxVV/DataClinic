import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

struct IconVariant {
    let filename: String
    let pixelSize: Int
    let icnsOSType: String
}

let iconVariants: [IconVariant] = [
    IconVariant(filename: "icon_16x16.png", pixelSize: 16, icnsOSType: "icp4"),
    IconVariant(filename: "icon_16x16@2x.png", pixelSize: 32, icnsOSType: "ic11"),
    IconVariant(filename: "icon_32x32.png", pixelSize: 32, icnsOSType: "icp5"),
    IconVariant(filename: "icon_32x32@2x.png", pixelSize: 64, icnsOSType: "ic12"),
    IconVariant(filename: "icon_128x128.png", pixelSize: 128, icnsOSType: "ic07"),
    IconVariant(filename: "icon_128x128@2x.png", pixelSize: 256, icnsOSType: "ic13"),
    IconVariant(filename: "icon_256x256.png", pixelSize: 256, icnsOSType: "ic08"),
    IconVariant(filename: "icon_256x256@2x.png", pixelSize: 512, icnsOSType: "ic14"),
    IconVariant(filename: "icon_512x512.png", pixelSize: 512, icnsOSType: "ic09"),
    IconVariant(filename: "icon_512x512@2x.png", pixelSize: 1024, icnsOSType: "ic10"),
]

func srgbColor(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1.0) -> CGColor {
    let space = CGColorSpace(name: CGColorSpace.sRGB)!
    return CGColor(colorSpace: space, components: [r / 255.0, g / 255.0, b / 255.0, a])!
}

/// Builds a smooth macOS-style superellipse squircle path inside `rect`.
func makeSquirclePath(in rect: CGRect, radius: CGFloat) -> CGPath {
    return CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
}

/// Builds a crisp clinical shield path centered in a 1024x1024 top-down coordinate space.
func makeShieldPath(centerX: CGFloat, topY: CGFloat, width: CGFloat, height: CGFloat) -> CGPath {
    let halfW = width * 0.5
    let shoulderY = topY + height * 0.14
    let waistY = topY + height * 0.56
    let bottomY = topY + height

    let path = CGMutablePath()
    path.move(to: CGPoint(x: centerX, y: topY))
    path.addQuadCurve(
        to: CGPoint(x: centerX + halfW, y: shoulderY),
        control: CGPoint(x: centerX + halfW * 0.54, y: topY + height * 0.02)
    )
    path.addLine(to: CGPoint(x: centerX + halfW, y: waistY))
    path.addCurve(
        to: CGPoint(x: centerX, y: bottomY),
        control1: CGPoint(x: centerX + halfW, y: topY + height * 0.80),
        control2: CGPoint(x: centerX + halfW * 0.36, y: topY + height * 0.93)
    )
    path.addCurve(
        to: CGPoint(x: centerX - halfW, y: waistY),
        control1: CGPoint(x: centerX - halfW * 0.36, y: topY + height * 0.93),
        control2: CGPoint(x: centerX - halfW, y: topY + height * 0.80)
    )
    path.addLine(to: CGPoint(x: centerX - halfW, y: shoulderY))
    path.addQuadCurve(
        to: CGPoint(x: centerX, y: topY),
        control: CGPoint(x: centerX - halfW * 0.54, y: topY + height * 0.02)
    )
    path.closeSubpath()
    return path
}

func renderIconImage(pixelSize: Int) -> CGImage? {
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    let bitmapInfo = CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue)
    guard let ctx = CGContext(
        data: nil,
        width: pixelSize,
        height: pixelSize,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: bitmapInfo.rawValue
    ) else {
        return nil
    }

    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    ctx.interpolationQuality = .high

    // Flip to a 1024x1024 top-down canvas for crisp geometric coordinates.
    let scale = CGFloat(pixelSize) / 1024.0
    ctx.translateBy(x: 0, y: CGFloat(pixelSize))
    ctx.scaleBy(x: scale, y: -scale)

    let tileRect = CGRect(x: 92, y: 92, width: 840, height: 840)
    let tilePath = makeSquirclePath(in: tileRect, radius: 192)

    // Subtle elevation shadow for larger sizes; keep 16/32px razor-clean.
    if pixelSize >= 64 {
        ctx.saveGState()
        ctx.setShadow(
            offset: CGSize(width: 0, height: -18),
            blur: 32,
            color: srgbColor(15, 23, 42, 0.16)
        )
        ctx.setFillColor(srgbColor(247, 248, 250))
        ctx.addPath(tilePath)
        ctx.fillPath()
        ctx.restoreGState()
    }

    // Light-slate clinical card background gradient.
    ctx.saveGState()
    ctx.addPath(tilePath)
    ctx.clip()
    let bgColors = [srgbColor(255, 255, 255), srgbColor(238, 243, 247)] as CFArray
    if let bgGradient = CGGradient(colorsSpace: colorSpace, colors: bgColors, locations: [0.0, 1.0]) {
        ctx.drawLinearGradient(
            bgGradient,
            start: CGPoint(x: 512, y: tileRect.minY),
            end: CGPoint(x: 512, y: tileRect.maxY),
            options: []
        )
    }

    // Faint Swiss calibration grid lines (only visible at >= 128px so small sizes stay pure).
    if pixelSize >= 128 {
        ctx.setStrokeColor(srgbColor(203, 213, 225, 0.34))
        ctx.setLineWidth(3)
        for offset in stride(from: CGFloat(232), through: CGFloat(792), by: 140) {
            ctx.move(to: CGPoint(x: tileRect.minX, y: offset))
            ctx.addLine(to: CGPoint(x: tileRect.maxX, y: offset))
            ctx.move(to: CGPoint(x: offset, y: tileRect.minY))
            ctx.addLine(to: CGPoint(x: offset, y: tileRect.maxY))
        }
        ctx.strokePath()
    }
    ctx.restoreGState()

    // Crisp outer border ring.
    ctx.saveGState()
    ctx.addPath(tilePath)
    ctx.setStrokeColor(srgbColor(203, 213, 225, 0.95))
    ctx.setLineWidth(pixelSize <= 32 ? 26 : 12)
    ctx.strokePath()
    ctx.restoreGState()

    // Clinical teal shield emblem (#0D7377 core with subtle depth).
    let shieldPath = makeShieldPath(centerX: 512, topY: 196, width: 536, height: 632)
    ctx.saveGState()
    if pixelSize >= 64 {
        ctx.setShadow(
            offset: CGSize(width: 0, height: -10),
            blur: 22,
            color: srgbColor(13, 115, 119, 0.24)
        )
    }
    ctx.addPath(shieldPath)
    ctx.setFillColor(srgbColor(13, 115, 119))
    ctx.fillPath()
    ctx.restoreGState()

    ctx.saveGState()
    ctx.addPath(shieldPath)
    ctx.clip()
    let shieldColors = [srgbColor(17, 134, 138), srgbColor(10, 96, 100)] as CFArray
    if let shieldGradient = CGGradient(colorsSpace: colorSpace, colors: shieldColors, locations: [0.0, 1.0]) {
        ctx.drawLinearGradient(
            shieldGradient,
            start: CGPoint(x: 512, y: 196),
            end: CGPoint(x: 512, y: 828),
            options: []
        )
    }
    ctx.restoreGState()

    // Inner precision rim inside shield.
    if pixelSize >= 64 {
        let innerShield = makeShieldPath(centerX: 512, topY: 222, width: 484, height: 576)
        ctx.saveGState()
        ctx.addPath(innerShield)
        ctx.setStrokeColor(srgbColor(255, 255, 255, 0.20))
        ctx.setLineWidth(6)
        ctx.strokePath()
        ctx.restoreGState()
    }

    // Swiss clinical cross (upper-center of shield).
    let crossCenterX: CGFloat = 512
    let crossCenterY: CGFloat = 414
    let armLength: CGFloat = pixelSize <= 32 ? 248 : 228
    let armThickness: CGFloat = pixelSize <= 32 ? 84 : 72
    let crossRadius: CGFloat = 14

    let hBar = CGPath(
        roundedRect: CGRect(
            x: crossCenterX - armLength * 0.5,
            y: crossCenterY - armThickness * 0.5,
            width: armLength,
            height: armThickness
        ),
        cornerWidth: crossRadius,
        cornerHeight: crossRadius,
        transform: nil
    )
    let vBar = CGPath(
        roundedRect: CGRect(
            x: crossCenterX - armThickness * 0.5,
            y: crossCenterY - armLength * 0.5,
            width: armThickness,
            height: armLength
        ),
        cornerWidth: crossRadius,
        cornerHeight: crossRadius,
        transform: nil
    )

    ctx.saveGState()
    ctx.setFillColor(srgbColor(255, 255, 255))
    ctx.addPath(hBar)
    ctx.addPath(vBar)
    ctx.fillPath()
    ctx.restoreGState()

    // Three precision tabular gate bars at bottom of shield (right bar uses verified emerald).
    let barYBase: CGFloat = 682
    let barWidth: CGFloat = pixelSize <= 32 ? 64 : 58
    let barGap: CGFloat = pixelSize <= 32 ? 32 : 34
    let totalBarsW = barWidth * 3 + barGap * 2
    let startX = 512 - totalBarsW * 0.5
    let barSpecs: [(height: CGFloat, color: CGColor)] = [
        (64, srgbColor(255, 255, 255, 0.78)),
        (92, srgbColor(255, 255, 255, 0.94)),
        (116, srgbColor(52, 211, 153, 1.0)),
    ]

    for (idx, spec) in barSpecs.enumerated() {
        let bx = startX + CGFloat(idx) * (barWidth + barGap)
        let by = barYBase - spec.height
        let barRect = CGRect(x: bx, y: by, width: barWidth, height: spec.height)
        let barPath = CGPath(roundedRect: barRect, cornerWidth: 12, cornerHeight: 12, transform: nil)
        ctx.saveGState()
        ctx.setFillColor(spec.color)
        ctx.addPath(barPath)
        ctx.fillPath()
        ctx.restoreGState()
    }

    return ctx.makeImage()
}

func writePNG(_ image: CGImage, to url: URL) throws {
    guard let destination = CGImageDestinationCreateWithURL(
        url as CFURL,
        UTType.png.identifier as CFString,
        1,
        nil
    ) else {
        throw NSError(domain: "DataClinicIconGen", code: 1, userInfo: [
            NSLocalizedDescriptionKey: "Failed to create PNG destination at \(url.path)"
        ])
    }
    CGImageDestinationAddImage(destination, image, nil)
    if !CGImageDestinationFinalize(destination) {
        throw NSError(domain: "DataClinicIconGen", code: 2, userInfo: [
            NSLocalizedDescriptionKey: "Failed to finalize PNG at \(url.path)"
        ])
    }
}

func loadSourceImage(fromPath path: String) -> CGImage? {
    let url = URL(fileURLWithPath: path)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else {
        return nil
    }
    return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

func renderLogoFromSource(_ sourceImage: CGImage, pixelSize: Int) -> CGImage? {
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    let bitmapInfo = CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue)
    guard let ctx = CGContext(
        data: nil,
        width: pixelSize,
        height: pixelSize,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: bitmapInfo.rawValue
    ) else {
        return nil
    }

    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    ctx.interpolationQuality = .high

    let size = CGFloat(pixelSize)
    let inset = size * 0.08
    let side = size - inset * 2.0
    let tileRect = CGRect(x: inset, y: inset, width: side, height: side)
    let radius = side * 0.2237
    let tilePath = makeSquirclePath(in: tileRect, radius: radius)

    if pixelSize >= 64 {
        ctx.saveGState()
        ctx.setShadow(
            offset: CGSize(width: 0, height: -(size * 0.018)),
            blur: size * 0.032,
            color: srgbColor(15, 23, 42, 0.22)
        )
        ctx.setFillColor(srgbColor(24, 24, 23, 1.0))
        ctx.addPath(tilePath)
        ctx.fillPath()
        ctx.restoreGState()
    }

    ctx.saveGState()
    ctx.addPath(tilePath)
    ctx.clip()
    ctx.draw(sourceImage, in: tileRect)
    ctx.restoreGState()

    return ctx.makeImage()
}

func packICNSContainer(from iconsetDir: URL, to icnsURL: URL) throws {
    var chunks = Data()
    for variant in iconVariants {
        let pngURL = iconsetDir.appendingPathComponent(variant.filename)
        let pngData = try Data(contentsOf: pngURL)
        guard let tagData = variant.icnsOSType.data(using: .ascii), tagData.count == 4 else {
            continue
        }
        var chunkLen = UInt32(8 + pngData.count).bigEndian
        chunks.append(tagData)
        withUnsafeBytes(of: &chunkLen) { chunks.append(contentsOf: $0) }
        chunks.append(pngData)
    }
    var out = Data("icns".utf8)
    var totalLen = UInt32(8 + chunks.count).bigEndian
    withUnsafeBytes(of: &totalLen) { out.append(contentsOf: $0) }
    out.append(chunks)
    try out.write(to: icnsURL, options: .atomic)
}

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: swift gen-icon.swift <output.iconset> [source-logo.png] [fallback.icns]\n", stderr)
    exit(2)
}

let outputDir = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let sourcePathArg = (CommandLine.arguments.count >= 3 && !CommandLine.arguments[2].isEmpty)
    ? CommandLine.arguments[2]
    : nil
let directIcnsURL: URL? = (CommandLine.arguments.count >= 4 && !CommandLine.arguments[3].isEmpty)
    ? URL(fileURLWithPath: CommandLine.arguments[3])
    : nil
let sourceLogoImage: CGImage? = sourcePathArg.flatMap { loadSourceImage(fromPath: $0) }

do {
    try FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)
    for variant in iconVariants {
        let maybeImage = sourceLogoImage.flatMap { renderLogoFromSource($0, pixelSize: variant.pixelSize) }
            ?? renderIconImage(pixelSize: variant.pixelSize)
        guard let image = maybeImage else {
            fputs("Failed to render \(variant.filename)\n", stderr)
            exit(1)
        }
        let targetURL = outputDir.appendingPathComponent(variant.filename)
        try writePNG(image, to: targetURL)
    }
    if let icnsURL = directIcnsURL {
        try packICNSContainer(from: outputDir, to: icnsURL)
    }
} catch {
    fputs("Error generating iconset: \(error.localizedDescription)\n", stderr)
    exit(1)
}
