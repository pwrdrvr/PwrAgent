import ImageIO
import PhotosUI
import UIKit
import UniformTypeIdentifiers

/// Photos the person chooses in the iPhone's own picker. It runs outside the
/// app and hands over only what they choose, so it needs no permission.
@MainActor
final class PhotoPicker: NSObject, PHPickerViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
  private var choosing: CheckedContinuation<[NSItemProvider], Never>?
  private weak var picker: PHPickerViewController?

  /// The chosen photos in the order they were chosen. Cancelling chooses none.
  func choose(_ limit: Int, over window: UIWindow) async -> [NSItemProvider] {
    guard choosing == nil, var top = window.rootViewController else { return [] }
    while let next = top.presentedViewController, !next.isBeingDismissed { top = next }
    var configuration = PHPickerConfiguration()
    configuration.filter = .images
    // Zero would mean no limit.
    configuration.selectionLimit = max(1, min(8, limit))
    configuration.selection = .ordered
    // JPEG in place of HEIC, where the photo library can say it as well.
    configuration.preferredAssetRepresentationMode = .compatible
    let picker = PHPickerViewController(configuration: configuration)
    picker.delegate = self
    picker.presentationController?.delegate = self
    self.picker = picker
    return await withCheckedContinuation { continuation in
      choosing = continuation
      top.present(picker, animated: true)
    }
  }

  /// The page that asked is gone, so nobody is waiting for an answer.
  func cancel() {
    picker?.presentingViewController?.dismiss(animated: false)
    finish([])
  }

  private func finish(_ chosen: [NSItemProvider]) {
    choosing?.resume(returning: chosen)
    choosing = nil
  }

  func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    picker.presentingViewController?.dismiss(animated: true)
    finish(results.map(\.itemProvider))
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { finish([]) }
}

enum Photos {
  /// The photos as the page takes them, in the order they were chosen. One
  /// that cannot be read keeps its place, empty, so the page can say so.
  static func encoded(_ providers: [NSItemProvider]) async -> String {
    var photos: [[String: String]] = []
    // One at a time. Eight photographs at once can take all the memory.
    for provider in providers.prefix(8) {
      let photo = await data(provider).flatMap(prepare)
      photos.append(["type": photo?.type ?? "image/jpeg", "data": photo?.data.base64EncodedString() ?? ""])
    }
    return (try? JSONSerialization.data(withJSONObject: photos)).map { String(decoding: $0, as: UTF8.self) } ?? "[]"
  }

  private static func data(_ provider: NSItemProvider) async -> Data? {
    guard let type = provider.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: .image) == true }) else { return nil }
    return await withCheckedContinuation { continuation in
      _ = provider.loadDataRepresentation(forTypeIdentifier: type) { data, _ in continuation.resume(returning: data) }
    }
  }

  /// A screenshot stays exact. Anything else is drawn upright at the most
  /// pixels a provider reads, which leaves out where and when it was taken.
  static func prepare(_ data: Data) -> (type: String, data: Data)? {
    autoreleasepool {
      guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
        let facts = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
        let width = facts[kCGImagePropertyPixelWidth] as? Double, let height = facts[kCGImagePropertyPixelHeight] as? Double,
        width > 0, height > 0 else { return nil }
      if CGImageSourceGetType(source) as String? == UTType.png.identifier, data.count <= 8_388_608 { return ("image/png", data) }
      let scale = min(1, (4_194_304 / (width * height)).squareRoot())
      let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceShouldCacheImmediately: true, kCGImageSourceThumbnailMaxPixelSize: max(1, (max(width, height) * scale).rounded(.down))]
      guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
      let format = UIGraphicsImageRendererFormat()
      format.scale = 1
      format.opaque = true
      let box = CGRect(x: 0, y: 0, width: image.width, height: image.height)
      return ("image/jpeg", UIGraphicsImageRenderer(size: box.size, format: format).jpegData(withCompressionQuality: 0.92) { context in
        UIColor.white.setFill()
        context.fill(box)
        UIImage(cgImage: image).draw(in: box)
      })
    }
  }
}
