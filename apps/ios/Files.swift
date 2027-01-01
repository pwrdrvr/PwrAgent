import QuickLook
import UIKit
import UniformTypeIdentifiers

/// One file that a reply links, in the iPhone's own viewer, which can also
/// share it or save it. The client writes the bytes it read. They stay in a
/// temporary folder, encrypted while the iPhone is locked, until the viewer
/// closes.
@MainActor
final class ReplyFile: NSObject, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
  enum Failure: Error { case invalid }
  /// As much as a computer sends of one file.
  private static let limit = 32 * 1024 * 1024
  private static let folder = FileManager.default.temporaryDirectory.appendingPathComponent("ReplyFiles", isDirectory: true)

  private var id: String?
  private var file: URL?
  private var size = 0
  private weak var viewer: QLPreviewController?

  override init() {
    super.init()
    // The app can end while a file is open.
    try? FileManager.default.removeItem(at: Self.folder)
  }

  func handle(_ action: String, _ input: [String: String], over window: UIWindow) throws {
    guard let id = input["id"], UUID(uuidString: id) != nil else { throw Failure.invalid }
    if action == "begin" {
      guard viewer == nil else { throw Failure.invalid }
      discard()
      let folder = Self.folder.appendingPathComponent(id, isDirectory: true)
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      let file = folder.appendingPathComponent(Self.name(input["name"] ?? ""))
      try Data().write(to: file, options: .completeFileProtection)
      (self.id, self.file, size) = (id, file, 0)
      return
    }
    guard self.id == id, let file, viewer == nil else {
      if action == "drop" { return }
      throw Failure.invalid
    }
    switch action {
    case "write":
      guard let bytes = Data(base64Encoded: input["data"] ?? ""), size + bytes.count <= Self.limit else { throw Failure.invalid }
      let handle = try FileHandle(forWritingTo: file)
      defer { try? handle.close() }
      try handle.seekToEnd()
      try handle.write(contentsOf: bytes)
      size += bytes.count
    case "show": try show(file, over: window)
    case "drop": discard()
    default: throw Failure.invalid
    }
  }

  private func show(_ file: URL, over window: UIWindow) throws {
    guard let root = window.rootViewController, root.presentedViewController == nil else { throw Failure.invalid }
    self.file = try Self.viewable(file)
    let viewer = QLPreviewController()
    viewer.dataSource = self
    viewer.delegate = self
    viewer.overrideUserInterfaceStyle = .dark
    // The bundled client keeps its connection only while it stays in the
    // window, so cover it with a sheet and never with the whole screen.
    viewer.modalPresentationStyle = .pageSheet
    self.viewer = viewer
    root.present(viewer, animated: true)
  }

  /// Quick Look knows a file by its extension. Show source code and other text
  /// that it has no type for as plain text.
  private static func viewable(_ file: URL) throws -> URL {
    // The system takes some source files, such as `.ts`, for video.
    let media = UTType(filenameExtension: file.pathExtension)?.conforms(to: .audiovisualContent) ?? false
    if !media, QLPreviewController.canPreview(file as NSURL) { return file }
    guard let bytes = try? Data(contentsOf: file, options: .mappedIfSafe), !bytes.contains(0),
      String(data: bytes, encoding: .utf8) != nil else { return file }
    let text = file.appendingPathExtension("txt")
    try FileManager.default.moveItem(at: file, to: text)
    return text
  }

  /// A plain file name, whatever the computer calls it.
  static func name(_ raw: String) -> String {
    let plain = String(raw.map { "/\\:".contains($0) || $0.isNewline ? "-" : $0 }).trimmingCharacters(in: .controlCharacters)
    guard !plain.isEmpty, plain != ".", plain != ".." else { return "File" }
    if plain.utf8.count <= 200 { return plain }
    let ending = (plain as NSString).pathExtension
    return String(plain.prefix(40)) + (ending.isEmpty || ending.utf8.count > 20 ? "" : "." + ending)
  }

  private func discard() {
    if let file { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    (id, file, size) = (nil, nil, 0)
  }

  func numberOfPreviewItems(in controller: QLPreviewController) -> Int { file == nil ? 0 : 1 }
  func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem { file! as NSURL }
  func previewController(_ controller: QLPreviewController, editingModeFor previewItem: any QLPreviewItem) -> QLPreviewItemEditingMode { .disabled }
  func previewControllerDidDismiss(_ controller: QLPreviewController) { discard() }
}
