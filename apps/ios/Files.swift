import QuickLook
import UIKit
import UniformTypeIdentifiers

/// One file that a reply links, in the iPhone's own viewer or, for text, in
/// `TextPage`. Both can also share it or save it. The client writes the bytes
/// it read. They stay in a temporary folder, encrypted while the iPhone is
/// locked, until the viewer closes.
@MainActor
final class ReplyFile: NSObject, QLPreviewControllerDataSource, QLPreviewControllerDelegate, UIAdaptivePresentationControllerDelegate {
  enum Failure: Error { case invalid }
  /// As much as a computer sends of one file.
  private static let limit = 32 * 1024 * 1024
  private static let folder = FileManager.default.temporaryDirectory.appendingPathComponent("ReplyFiles", isDirectory: true)

  private var id: String?
  private var file: URL?
  private var size = 0
  private weak var viewer: UIViewController?
  private weak var cover: UIView?

  override init() {
    super.init()
    // The app can end while a file is open.
    try? FileManager.default.removeItem(at: Self.folder)
    for (name, action) in [(UIApplication.willResignActiveNotification, #selector(hide)),
      (UIApplication.didBecomeActiveNotification, #selector(unhide))] {
      NotificationCenter.default.addObserver(self, selector: action, name: name, object: nil)
    }
  }

  // The app switcher must not keep a picture of the file.
  @objc private func hide() {
    guard cover == nil, let view = viewer?.viewIfLoaded else { return }
    let black = UIView(frame: view.bounds)
    black.backgroundColor = .black
    black.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(black)
    cover = black
  }

  @objc private func unhide() { cover?.removeFromSuperview() }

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
    case "show": try show(file, line: input["line"].flatMap(Int.init), scale: input["scale"].flatMap(Double.init) ?? 1, over: window)
    case "drop": discard()
    default: throw Failure.invalid
    }
  }

  private func show(_ file: URL, line: Int?, scale: Double, over window: UIWindow) throws {
    guard let root = window.rootViewController, root.presentedViewController == nil else { throw Failure.invalid }
    let viewer: UIViewController
    if let text = Self.text(file, line: line) {
      viewer = UINavigationController(rootViewController: TextPage(text, of: file, line: line, scale: scale) { [weak self] in self?.close() })
    } else {
      let preview = QLPreviewController()
      preview.dataSource = self
      preview.delegate = self
      viewer = preview
    }
    viewer.overrideUserInterfaceStyle = .dark
    // The bundled client keeps its connection only while it stays in the
    // window, so cover it with a sheet and never with the whole screen.
    viewer.modalPresentationStyle = .pageSheet
    // Quick Look reports its own end.
    if viewer is UINavigationController { viewer.presentationController?.delegate = self }
    self.viewer = viewer
    root.present(viewer, animated: true)
  }

  /// What `TextPage` shows, or nothing for a file that Quick Look shows better.
  private static func text(_ file: URL, line: Int?) -> String? {
    // The system takes some source files, such as `.ts`, for video. Real video is never UTF-8.
    if let type = UTType(filenameExtension: file.pathExtension), !type.conforms(to: .audiovisualContent),
      QLPreviewController.canPreview(file as NSURL) {
      let isText = (type.conforms(to: .text) || type.conforms(to: .propertyList)) && !type.conforms(to: .image)
      let drawn: [UTType] = [.html, .rtf, .delimitedText, .vCard, .calendarEvent, .threeDContent]
      // A link to a line of a page or a table means its source.
      guard isText, line != nil || !drawn.contains(where: type.conforms) else { return nil }
    }
    guard let bytes = try? Data(contentsOf: file, options: .mappedIfSafe), !bytes.contains(0) else { return nil }
    return String(data: bytes, encoding: .utf8)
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

  private func close() { viewer?.dismiss(animated: true) { self.discard() } }
  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { discard() }

  func numberOfPreviewItems(in controller: QLPreviewController) -> Int { file == nil ? 0 : 1 }
  func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem { file! as NSURL }
  func previewController(_ controller: QLPreviewController, editingModeFor previewItem: any QLPreviewItem) -> QLPreviewItemEditingMode { .disabled }
  func previewControllerDidDismiss(_ controller: QLPreviewController) { discard() }
}

/// Source code and other plain text in a fixed-width font, at the line that
/// the link names.
@MainActor
final class TextPage: UIViewController, UITextViewDelegate {
  /// Without TextKit 2, which can miss a line far down a long file.
  private let reader = UITextView(usingTextLayoutManager: false)
  private let file: URL
  private var target: NSRange?
  /// Where the line starts, while the page still scrolls to it.
  private var goal: Int?
  /// What VoiceOver says in place of the mark.
  private var heard = ""

  init(_ text: String, of file: URL, line: Int?, scale: Double, close: @escaping () -> Void) {
    self.file = file
    target = line.flatMap { Self.range(ofLine: $0, in: text) }
    super.init(nibName: nil, bundle: nil)
    title = file.lastPathComponent
    let font = UIFont.monospacedSystemFont(ofSize: 13 * min(max(scale, 0.5), 2), weight: .regular)
    let shown = NSMutableAttributedString(string: text, attributes: [
      .font: UIFontMetrics(forTextStyle: .body).scaledFont(for: font), .foregroundColor: UIColor.label,
    ])
    if let target, let line {
      // With the line's end, so that an empty line has a mark too.
      let marked = NSRange(target.location..<min(NSMaxRange(target) + 1, shown.length))
      shown.addAttribute(.backgroundColor, value: Self.accent.withAlphaComponent(0.3), range: marked)
      heard = "Line \(line). " + (text as NSString).substring(with: target).prefix(200)
    }
    reader.attributedText = shown
    reader.adjustsFontForContentSizeCategory = true
    reader.delegate = self
    reader.isEditable = false
    reader.alwaysBounceVertical = true
    reader.textContainerInset = UIEdgeInsets(top: 12, left: 10, bottom: 12, right: 10)
    reader.isFindInteractionEnabled = true
    navigationItem.leftBarButtonItems = [
      UIBarButtonItem(systemItem: .action, primaryAction: UIAction { [weak self] _ in self?.share() }),
      UIBarButtonItem(systemItem: .search, primaryAction: UIAction { [weak self] _ in
        self?.reader.findInteraction?.presentFindNavigator(showingReplace: false)
      }),
    ]
    navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { _ in close() })
  }

  required init?(coder: NSCoder) { nil }

  private static let accent = UIColor(red: 1, green: 0x8a / 255, blue: 0x1f / 255, alpha: 1)

  override func loadView() {
    view = reader
    view.tintColor = Self.accent
  }

  override func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    navigationController?.navigationBar.tintColor = Self.accent
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    // UIKit drops a scroll that starts while the sheet still moves.
    guard let target else { return }
    self.target = nil
    // Half a screen below the text lets any line, even the last, come to the middle.
    reader.contentInset.bottom = reader.bounds.height / 2
    // Only to its start: a line of a minified file is longer than the screen.
    goal = target.location
    reader.scrollRangeToVisible(NSRange(location: target.location, length: 0))
    UIAccessibility.post(notification: .announcement, argument: NSAttributedString(string: heard, attributes: [
      .accessibilitySpeechAnnouncementPriority: UIAccessibilityPriority.high,
    ]))
  }

  /// The scroll went by guessed heights. UIKit has now measured the text, so
  /// put the line where it belongs, a third of the way down.
  func scrollViewDidEndScrollingAnimation(_ scrollView: UIScrollView) {
    guard let goal, let start = reader.position(from: reader.beginningOfDocument, offset: goal) else { return }
    self.goal = nil
    let y = reader.caretRect(for: start).minY - reader.bounds.height / 3
    reader.setContentOffset(CGPoint(x: 0, y: max(y, -reader.adjustedContentInset.top)), animated: false)
  }

  func scrollViewWillBeginDragging(_ scrollView: UIScrollView) { goal = nil }

  /// Lines end as editors count them: LF, CR LF or CR. A line past the end is none.
  static func range(ofLine line: Int, in text: String) -> NSRange? {
    guard line > 0 else { return nil }
    let units = Array(text.utf16)
    let end = { (start: Int) in units[start...].firstIndex { $0 == 10 || $0 == 13 } }
    var start = 0
    for _ in 1..<line {
      guard let at = end(start) else { return nil }
      start = at + (units[at] == 13 && at + 1 < units.count && units[at + 1] == 10 ? 2 : 1)
    }
    return NSRange(start..<(end(start) ?? units.count))
  }

  private func share() {
    let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
    sheet.overrideUserInterfaceStyle = .dark
    sheet.popoverPresentationController?.sourceItem = navigationItem.leftBarButtonItem
    present(sheet, animated: true)
  }
}
