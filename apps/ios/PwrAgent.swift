import CryptoKit
import LocalAuthentication
import Network
import SafariServices
import Security
import SwiftUI
import UniformTypeIdentifiers
import WebKit

@main
struct PwrAgentPhone: App {
  @StateObject private var bridge = PhoneBridge()
  @Environment(\.scenePhase) private var phase

  var body: some Scene {
    WindowGroup {
      ZStack {
        Color.black.ignoresSafeArea()
        Reader(bridge: bridge)
          .ignoresSafeArea(.container, edges: .bottom)
        if phase != .active { Color.black.ignoresSafeArea() }
      }
      .preferredColorScheme(.dark)
      .onOpenURL { bridge.open($0) }
      .onChange(of: phase) { _, phase in
        if phase == .active { bridge.resumeStartup() }
      }
      .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in
        bridge.resumeStartup()
      }
      .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataWillBecomeUnavailableNotification)) { _ in
        bridge.lockStorage()
      }
    }
  }
}

private struct Reader: UIViewRepresentable {
  let bridge: PhoneBridge
  func makeUIView(context: Context) -> WKWebView { bridge.makeView() }
  func updateUIView(_ view: WKWebView, context: Context) {}
}

/// What a person chose in Settings. None of it is secret, so it stays out of
/// the Keychain. The page owns the format and Swift reads only what it acts on.
enum Preferences {
  private static let key = "preferences"
  static var json: String { UserDefaults.standard.string(forKey: key) ?? "{}" }
  static var opensLinksHere: Bool {
    let values = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any]
    return values?["links"] as? String == "app"
  }

  static func write(_ json: String) throws {
    guard json.utf8.count <= 8192, try JSONSerialization.jsonObject(with: Data(json.utf8)) is [String: Any]
    else { throw Vault.Failure.invalid }
    UserDefaults.standard.set(json, forKey: key)
  }
}

enum Vault {
  enum Failure: Error { case invalid, protectedDataUnavailable }
  static func query(_ name: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "com.pwrdrvr.pwragent.connect.v3",
      kSecAttrAccount as String: name,
    ]
  }

  static func read(_ name: String) throws -> Data? {
    var q = query(name)
    q[kSecReturnData as String] = true
    var item: CFTypeRef?
    let status = SecItemCopyMatching(q as CFDictionary, &item)
    if status == errSecInteractionNotAllowed { throw Failure.protectedDataUnavailable }
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let bytes = item as? Data else { throw Failure.invalid }
    return bytes
  }

  static func write(_ name: String, _ bytes: Data) throws {
    guard bytes.count <= 131072 else { throw Failure.invalid }
    let q = query(name)
    let values: [String: Any] = [
      kSecValueData as String: bytes,
      kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
    ]
    let status = SecItemUpdate(q as CFDictionary, values as CFDictionary)
    if status == errSecSuccess { return }
    guard status == errSecItemNotFound,
      SecItemAdd(q.merging(values) { _, new in new } as CFDictionary, nil) == errSecSuccess
    else { throw Failure.invalid }
  }

  static func delete(_ name: String) throws {
    let status = SecItemDelete(query(name) as CFDictionary)
    if status != errSecSuccess && status != errSecItemNotFound { throw Failure.invalid }
  }

  // The Keychain holds text. A draft's images are files beside it, under the
  // same lock: unreadable while the iPhone is locked, and never in a backup.
  static func images(_ slot: String) throws -> URL {
    var folder = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
      appropriateFor: nil, create: true).appendingPathComponent("DraftImages/" + slot, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.complete])
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try folder.setResourceValues(values)
    return folder
  }

  static func image(_ action: String, _ slot: String, _ input: [String: String]) throws -> String {
    let folder = try images(slot)
    if action == "sweepImages" {
      guard let kept = try JSONSerialization.jsonObject(with: Data((input["data"] ?? "").utf8)) as? [String]
      else { throw Failure.invalid }
      for file in try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
      where !kept.contains(file.lastPathComponent) { try FileManager.default.removeItem(at: file) }
      return ""
    }
    guard let name = input["image"], UUID(uuidString: name) != nil else { throw Failure.invalid }
    let file = folder.appendingPathComponent(name)
    if action == "readImage" {
      guard FileManager.default.fileExists(atPath: file.path) else { return "" }
      return try Data(contentsOf: file).base64EncodedString()
    }
    guard let bytes = Data(base64Encoded: input["data"] ?? ""), !bytes.isEmpty, bytes.count <= 5 * 1024 * 1024
    else { throw Failure.invalid }
    try bytes.write(to: file, options: [.atomic, .completeFileProtection])
    return ""
  }

  static func handle(_ input: [String: String]) throws -> String {
    guard let action = input["action"], let slot = input["slot"],
      slot == "hosts" || UUID(uuidString: slot) != nil else { throw Failure.invalid }
    let data = input["data"] ?? ""
    let signingSlot = "sign." + slot
    switch action {
    case "read":
      guard let bytes = try read(slot) else { return "" }
      // Only a missing item represents a new installation. Never decode
      // corrupt bytes into replacement characters and save them back.
      guard let value = String(data: bytes, encoding: .utf8), slot != "hosts" || !value.isEmpty
      else { throw Failure.invalid }
      return value
    case "write":
      try write(slot, Data(data.utf8))
    case "readMerges", "writeMerges":
      guard slot != "hosts", try read(signingSlot) != nil else { throw Failure.invalid }
      let name = "merges." + slot
      if action == "readMerges" {
        guard let value = String(data: try read(name) ?? Data(), encoding: .utf8) else { throw Failure.invalid }
        return value
      }
      try write(name, Data(data.utf8))
    case "readLocal", "writeLocal":
      guard slot != "hosts" else { throw Failure.invalid }
      let name = "local." + slot
      if action == "readLocal" { return String(decoding: try read(name) ?? Data(), as: UTF8.self) }
      try write(name, Data(data.utf8))
    case "forget":
      guard slot != "hosts" else { throw Failure.invalid }
      try FileManager.default.removeItem(at: images(slot))
      try delete("merges." + slot)
      try delete("local." + slot)
      try delete("access." + slot)
      try delete(signingSlot)
      try delete(slot)
    case "accessStatus":
      guard slot != "hosts", let host = input["host"], let team = input["team"] else { throw Failure.invalid }
      return try Access.status(slot: slot, host: host, team: team)
    case "signOut":
      // The pairing, drafts and pending replies stay. Only the sign-in goes.
      guard slot != "hosts" else { throw Failure.invalid }
      try delete("access." + slot)
    case "writeImage", "readImage", "sweepImages":
      guard slot != "hosts" else { throw Failure.invalid }
      return try image(action, slot, input)
    case "public", "sign":
      guard slot != "hosts" else { throw Failure.invalid }
      let key: Curve25519.Signing.PrivateKey
      if let raw = try read(signingSlot) {
        key = try Curve25519.Signing.PrivateKey(rawRepresentation: raw)
      } else {
        guard action == "public" else { throw Failure.invalid }
        key = Curve25519.Signing.PrivateKey()
        try write(signingSlot, key.rawRepresentation)
      }
      if action == "public" { return key.publicKey.rawRepresentation.base64EncodedString() }
      guard data.utf8.count < 512, let message = Data(base64Encoded: data),
        message.starts(with: Data("PWF3-handshake-client-v3\0".utf8)),
        message.suffix(32) == key.publicKey.rawRepresentation else { throw Failure.invalid }
      return try key.signature(for: message).base64EncodedString()
    default: throw Failure.invalid
    }
    return ""
  }
}

// Only the app's signed, bundled client can call the bridge. No remote pages,
// iframes, injected invitation scripts, cloud-synced keys or plaintext logs.
@MainActor
private final class PhoneBridge: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply {
  // Each paired owner has independent Access refresh and socket state.
  private var connections: [String: Access] = [:]
  private let paths = NWPathMonitor()
  private var lastPath: NWPath?
  private weak var view: WKWebView?
  private var invitation: String?
  private var ready = false
  private var linkPage: LinkPage?
  private let photos = PhotoPicker()
  private let replyFile = ReplyFile()
  private let saved = Saved(folder: URL.applicationSupportDirectory.appendingPathComponent("Saved", isDirectory: true))
  private let voice = VoiceAudio()
  private let connect = ConnectBridge()
  private var launchRevoked = false
  private var page: URL { Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "Web")! }

  override init() {
    super.init()
    // A satisfied path can still be a handoff between Wi-Fi and cellular.
    // Pass a hint only. The authenticated viewer tests the actual socket.
    paths.pathUpdateHandler = { [weak self] path in
      Task { @MainActor [weak self] in
        guard let self else { return }
        let previous = self.lastPath
        self.lastPath = path
        guard let previous, previous != path, path.status == .satisfied else { return }
        self.view?.evaluateJavaScript("window.dispatchEvent(new Event('pwragent-network-change'))")
        self.connect.networkChanged()
      }
    }
    paths.start(queue: .main)
  }

  deinit { paths.cancel() }

  func makeView() -> WKWebView {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    // The voice of a call starts to play when the computer answers, not at the tap.
    configuration.mediaTypesRequiringUserActionForPlayback = []
    configuration.allowsInlineMediaPlayback = true
    configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "phone")
    introduce(to: configuration.userContentController)
    let reader = WKWebView(frame: .zero, configuration: configuration)
    reader.navigationDelegate = self
    reader.uiDelegate = self
    reader.isOpaque = false
    reader.scrollView.backgroundColor = .black
    reader.scrollView.contentInsetAdjustmentBehavior = .never
    // SwiftUI makes room for the keyboard. WebKit would as well, and when an
    // animation drops a frame it keeps part of that: the page is too short,
    // and scrolled until a sheet's title is off the screen.
    for name in [UIResponder.keyboardWillShowNotification, UIResponder.keyboardDidShowNotification,
      UIResponder.keyboardWillHideNotification, UIResponder.keyboardDidHideNotification,
      UIResponder.keyboardWillChangeFrameNotification, UIResponder.keyboardDidChangeFrameNotification] {
      NotificationCenter.default.removeObserver(reader, name: name, object: nil)
    }
    view = reader
    reader.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
    return reader
  }

  /// Tell the page which app it is in and what the person prefers before it
  /// runs, so that nothing is drawn one way and then another.
  private func introduce(to controller: WKUserContentController, reloaded: Bool = false) {
    let info = Bundle.main.infoDictionary ?? [:]
    let facts: [String: Any] = [
      "reloaded": reloaded, "version": info["CFBundleShortVersionString"] as? String ?? "", "build": info["CFBundleVersion"] as? String ?? "",
      "system": UIDevice.current.systemVersion, "preferences": Preferences.json,
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: facts) else { return }
    controller.removeAllUserScripts()
    controller.addUserScript(WKUserScript(source: "window.phoneApp = " + String(decoding: data, as: UTF8.self),
      injectionTime: .atDocumentStart, forMainFrameOnly: true))
  }

  func open(_ url: URL) {
    guard url.scheme == "pwragent-mobile", url.host == "pair", url.absoluteString.utf8.count <= 2048 else { return }
    invitation = url.absoluteString
    deliver()
  }

  func resumeStartup() {
    view?.evaluateJavaScript("window.storageAvailable?.()")
  }

  func lockStorage() { saved.close() }

  /// The threads and lists kept to show without a connection.
  private func saved(_ input: [String: String]) async throws -> String {
    guard UIApplication.shared.isProtectedDataAvailable else { throw Vault.Failure.protectedDataUnavailable }
    return try await withCheckedThrowingContinuation { done in saved.perform(input) { done.resume(with: $0) } }
  }

  /// Whether later voice calls may start Full Access threads without a tap.
  /// It stays on this iPhone. Taking it back holds for this run, even when the
  /// Keychain cannot delete it or the page starts again.
  private func voiceLaunch(_ choice: String) throws -> String {
    if choice == "ask" { launchRevoked = true }
    guard UIApplication.shared.isProtectedDataAvailable else { throw Vault.Failure.protectedDataUnavailable }
    let name = "voice-launch"
    switch choice {
    case "read":
      guard try Vault.read(name) == Data("always".utf8) else { return "ask" }
      return launchRevoked ? "revoked" : "always"
    case "always":
      try Vault.write(name, Data(choice.utf8))
      launchRevoked = false
    case "ask": try Vault.delete(name)
    default: throw Vault.Failure.invalid
    }
    return choice
  }

  private func deliver() {
    guard ready, let invitation, let view else { return }
    self.invitation = nil
    view.callAsyncJavaScript("await window.pairPhone(invite)", arguments: ["invite": invitation], in: nil, in: .page) { _ in }
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    ready = true
    deliver()
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    connections.values.forEach { $0.dispose() }
    connections.removeAll()
    connect.close()
    linkPage?.close()
    photos.cancel()
    voice.end()
    ready = false
    // The page starts again, with the preferences as they are now.
    introduce(to: webView.configuration.userContentController, reloaded: true)
    webView.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
  }

  /// Only the bundled page, only the microphone, and only during a call that the person started.
  func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
    type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
    decisionHandler(webView === view && webView.url == page && frame.isMainFrame && type == .microphone && voice.active ? .grant : .deny)
  }

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    // A transcript link can leave the reader only through a user activation.
    // Keep remote pages out of the WebView that owns the phone bridge.
    if webView === view, webView.url == page, action.sourceFrame.isMainFrame,
      action.navigationType == .linkActivated, let url = action.request.url,
      url.scheme == "https", url.host?.isEmpty == false, url.user == nil, url.password == nil {
      decisionHandler(.cancel)
      if Preferences.opensLinksHere, let root = webView.window?.rootViewController, root.presentedViewController == nil {
        // A sheet, as a full screen would take the page out of the window and stop it.
        let safari = SFSafariViewController(url: url)
        safari.modalPresentationStyle = .pageSheet
        root.present(safari, animated: true)
      } else { UIApplication.shared.open(url) }
      return
    }
    decisionHandler(action.targetFrame?.isMainFrame == true && action.request.url == page ? .allow : .cancel)
  }

  /// The clipboard's images, when it holds more than the page was `given`.
  /// WebKit leaves out one with only a format web pages cannot read, such as
  /// HEIC. The page asks only while it handles the person's own Paste.
  private func pasteImages(given: Int) throws -> String {
    // Types alone answer for an ordinary Paste, without reading it again.
    let held = (UIPasteboard.general.types(forItemSet: nil) ?? []).filter { types in
      types.contains { UTType($0)?.conforms(to: .image) == true }
    }.count
    guard held > given else { return "[]" }
    // The pasteboard's own list of images leaves out one it holds only as HEIC data.
    let images = UIPasteboard.general.items.compactMap { item in
      item.lazy.filter { UTType($0.key)?.conforms(to: .image) == true }
        .compactMap { $0.value as? UIImage ?? ($0.value as? Data).flatMap(UIImage.init(data:)) }.first
    }
    let encoded = images.enumerated().map { index, image in
      // Name every image, so the page can say how many it leaves out.
      guard index < 8, image.size.width > 0, image.size.height > 0 else { return "" }
      return autoreleasepool {
        let pixels = CGSize(width: image.size.width * image.scale, height: image.size.height * image.scale)
        let scale = min(1, (4_194_304 / (pixels.width * pixels.height)).squareRoot())
        let size = CGSize(width: max(1, floor(pixels.width * scale)), height: max(1, floor(pixels.height * scale)))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        return UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.92) { context in
          UIColor.white.setFill()
          context.fill(CGRect(origin: .zero, size: size))
          image.draw(in: CGRect(origin: .zero, size: size))
        }.base64EncodedString()
      }
    }
    return String(decoding: try JSONSerialization.data(withJSONObject: encoded), as: UTF8.self)
  }

  /// One page behind a localhost link. The client opened its port already.
  private func link(_ action: String, _ input: [String: String], over window: UIWindow) async throws {
    guard let id = input["id"], UUID(uuidString: id) != nil else { throw Vault.Failure.invalid }
    if action == "open" {
      guard linkPage == nil, let raw = input["url"], let url = URL(string: raw), ["http", "https"].contains(url.scheme),
        let host = url.host, host == "localhost" || host.hasSuffix(".localhost") || ["127.0.0.1", "::1", "[::1]"].contains(host),
        url.user == nil, url.password == nil else { throw Vault.Failure.invalid }
      let opened = LinkPage(id: id, link: url, computer: input["computer"] ?? "Computer", client: { [weak self] script, arguments in
        _ = try? await self?.view?.callAsyncJavaScript(script, arguments: arguments, in: nil, contentWorld: .page)
      }, closed: { [weak self] in
        guard let self, self.linkPage?.id == id else { return }
        self.linkPage = nil
        Task { _ = try? await self.view?.callAsyncJavaScript("window.localhostPage.closed(id)", arguments: ["id": id], in: nil, contentWorld: .page) }
      })
      linkPage = opened
      do { try await opened.open(over: window) }
      catch {
        opened.close()
        throw error
      }
      return
    }
    guard let linkPage, linkPage.id == id else { throw Vault.Failure.invalid }
    switch action {
    case "close": linkPage.close()
    case "fail": linkPage.fail(input["message"] ?? "")
    default:
      guard let stream = Int(input["stream"] ?? "") else { throw Vault.Failure.invalid }
      switch action {
      case "write":
        guard let data = Data(base64Encoded: input["data"] ?? "") else { throw Vault.Failure.invalid }
        try await linkPage.write(stream, data)
      case "end": linkPage.end(stream)
      case "reset": linkPage.reset(stream)
      default: throw Vault.Failure.invalid
      }
    }
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
    replyHandler: @escaping (Any?, String?) -> Void) {
    guard message.frameInfo.isMainFrame, message.webView === view, view?.url == page,
      let input = message.body as? [String: String] else {
      replyHandler(nil, "Invalid local client")
      return
    }
    if input["action"] == "confirmMerge" {
      guard let slot = input["slot"], UUID(uuidString: slot) != nil,
        view?.window?.windowScene?.activationState == .foregroundActive else {
        replyHandler(nil, "Not active")
        return
      }
      Task { @MainActor in
        let context = LAContext()
        defer { context.invalidate() }
        do {
          guard try await context.evaluatePolicy(.deviceOwnerAuthentication,
            localizedReason: "Confirm the merge you selected in PwrAgent."),
            self.view === message.webView, self.view?.url == self.page,
            UIApplication.shared.isProtectedDataAvailable else { throw Vault.Failure.invalid }
          replyHandler("approved", nil)
        } catch { replyHandler(nil, "Merge not confirmed") }
      }
      return
    }
    if let action = input["voice"] {
      Task { @MainActor in replyHandler(await self.voice.handle(action, in: message.webView!), nil) }
      return
    }
    if let choice = input["voiceLaunch"] {
      do { replyHandler(try voiceLaunch(choice), nil) } catch { replyHandler(nil, "storage-error") }
      return
    }
    if let action = input["page"], let window = view?.window {
      Task { @MainActor in
        do {
          try await self.link(action, input, over: window)
          replyHandler("", nil)
        } catch { replyHandler(nil, "This iPhone could not open the page.") }
      }
      return
    }
    if let action = input["file"], let window = view?.window {
      do {
        try replyFile.handle(action, input, over: window)
        replyHandler("", nil)
      } catch { replyHandler(nil, "This iPhone could not open the file.") }
      return
    }
    if input["saved"] != nil {
      Task { @MainActor in
        do { replyHandler(try await self.saved(input), nil) }
        catch Vault.Failure.protectedDataUnavailable { replyHandler(nil, "protected-data-unavailable") }
        catch { replyHandler(nil, "storage-error") }
      }
      return
    }
    // Signing out keeps what this iPhone read. Only its connections end.
    if input["action"] == "signOut", let slot = input["slot"] { connections.removeValue(forKey: slot)?.dispose() }
    if input["action"] == "forget", let slot = input["slot"] {
      connections.removeValue(forKey: slot)?.dispose()
      connect.close(slot)
      // What this computer sent goes first. Without its keys, nothing on
      // this iPhone would still name the pairing that the rows belong to.
      Task { @MainActor in
        do {
          do { _ = try await self.saved(["saved": "forget", "slot": slot]) }
          catch Vault.Failure.protectedDataUnavailable { throw Vault.Failure.protectedDataUnavailable }
          // A cache that cannot be edited can go. The keys must not stay for it.
          catch { _ = try? await self.saved(["saved": "clear"]) }
          let done = try Vault.handle(input)
          replyHandler(done, nil)
        } catch Vault.Failure.protectedDataUnavailable { replyHandler(nil, "protected-data-unavailable") }
        catch { replyHandler(nil, "storage-error") }
      }
      return
    }
    if input["connect"] != nil, let window = view?.window {
      Task { @MainActor in
        do { replyHandler(try await self.connect.handle(input, window: window), nil) }
        catch { replyHandler(nil, accessFailure(error)) }
      }
      return
    }
    if input["id"] != nil, let window = view?.window {
      guard let slot = input["slot"], UUID(uuidString: slot) != nil else {
        replyHandler(nil, "Invalid computer")
        return
      }
      if input["action"] == "open", connections[slot] == nil, connections.count < 33 {
        connections[slot] = Access()
      }
      guard let access = connections[slot] else {
        replyHandler(nil, "Disconnected")
        return
      }
      Task { @MainActor in
        // A superseded open can finish by throwing after the close returned.
        defer {
          if access.idle, connections[slot] === access {
            connections.removeValue(forKey: slot)
            access.dispose()
          }
        }
        do { replyHandler(try await access.handle(input, window: window), nil) }
        catch { replyHandler(nil, accessFailure(error)) }
      }
      return
    }
    if input["action"] == "pickPhotos" {
      guard let window = view?.window, let limit = Int(input["limit"] ?? ""), limit > 0 else {
        replyHandler(nil, "This iPhone could not open its photos.")
        return
      }
      Task { @MainActor in replyHandler(await Photos.encoded(await self.photos.choose(limit, over: window)), nil) }
      return
    }
    if input["action"] == "copy" {
      var text = input["data"] ?? ""
      if input["voiceRoute"] == "include" { text += "\n  " + (voice.lastRoute ?? "iOS session during capture: not observed") }
      UIPasteboard.general.string = text
      replyHandler("", nil)
      return
    }
    if input["action"] == "writePreferences" {
      do {
        try Preferences.write(input["data"] ?? "")
        replyHandler("", nil)
      } catch { replyHandler(nil, "storage-error") }
      return
    }
    if input["action"] == "pasteImages" {
      do { replyHandler(try pasteImages(given: Int(input["given"] ?? "") ?? 0), nil) } catch { replyHandler(nil, "storage-error") }
      return
    }
    do {
      guard UIApplication.shared.isProtectedDataAvailable else { throw Vault.Failure.protectedDataUnavailable }
      replyHandler(try Vault.handle(input), nil)
    }
    catch Vault.Failure.protectedDataUnavailable { replyHandler(nil, "protected-data-unavailable") }
    catch { replyHandler(nil, "storage-error") }
  }
}
