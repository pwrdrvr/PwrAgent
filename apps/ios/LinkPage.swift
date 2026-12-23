import Network
import UIKit
import WebKit

private enum PageError: Error { case closed, listener }

/// A page behind a localhost link. The page's connections reach a listener on
/// this iPhone's loopback, and the bundled client carries their bytes to the
/// computer. Nothing here can reach the client's keys, bridge or cookies.
@MainActor
final class LinkPage: NSObject, WKNavigationDelegate, WKUIDelegate, UIAdaptivePresentationControllerDelegate {
  typealias Client = (_ script: String, _ arguments: [String: Any]) async -> Void

  let id: String
  private let link: URL
  private let client: Client
  private let closed: () -> Void
  private var listener: NWListener?
  private var starting: CheckedContinuation<Void, Error>?
  /// The link, at the address and port the listener got.
  private var page: URL?
  /// Settles the JavaScript dialog that is showing.
  private var answer: ((Bool) -> Void)?
  private var connections: [Int: NWConnection] = [:]
  /// Connections whose page finished sending, and those the computer finished.
  private var sent: Set<Int> = [], received: Set<Int> = []
  private var last = 0
  private var done = false
  private let computer: String
  private let content = UIViewController()
  private let web: WKWebView
  private var cover: UIView?

  init(id: String, link: URL, computer: String, client: @escaping Client, closed: @escaping () -> Void) {
    self.id = id
    self.link = link
    self.computer = computer
    self.client = client
    self.closed = closed
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    configuration.allowsInlineMediaPlayback = true
    web = WKWebView(frame: .zero, configuration: configuration)
    super.init()
    web.navigationDelegate = self
    web.uiDelegate = self
    web.allowsBackForwardNavigationGestures = true
    content.view = web
    name(link, from: computer)
    content.navigationItem.leftBarButtonItem = UIBarButtonItem(
      systemItem: .refresh, primaryAction: UIAction { [weak self] _ in self?.reload() })
    content.navigationItem.rightBarButtonItem = UIBarButtonItem(
      systemItem: .done, primaryAction: UIAction { [weak self] _ in self?.close() })
  }

  func open(over window: UIWindow) async throws {
    // Sign-in callbacks and allowed origins name the server's own port.
    var port = NWEndpoint.Port.any
    if let own = link.port.flatMap({ UInt16(exactly: $0) }).flatMap(NWEndpoint.Port.init(rawValue:)),
      let bound = try? await listen(own) { port = bound } else { port = try await listen(.any) }
    guard !done, var target = URLComponents(url: link, resolvingAgainstBaseURL: false),
      let root = window.rootViewController, root.presentedViewController == nil else { close(); throw PageError.closed }
    if target.host == "[::1]" || target.host == "::1" { target.host = "127.0.0.1" }
    target.port = Int(port.rawValue)
    guard let url = target.url else { close(); throw PageError.closed }
    page = url
    // The bundled client keeps running only while it stays in the window, so
    // cover it with a sheet and never with a full-screen presentation.
    let sheet = UINavigationController(rootViewController: content)
    sheet.modalPresentationStyle = .pageSheet
    sheet.presentationController?.delegate = self
    sheet.overrideUserInterfaceStyle = .dark
    // Behind the bar scrolls any page, so a clear bar could hide where it is from.
    let bar = UINavigationBarAppearance()
    bar.configureWithOpaqueBackground()
    sheet.navigationBar.standardAppearance = bar
    sheet.navigationBar.scrollEdgeAppearance = bar
    sheet.view.tintColor = UIColor(red: 1, green: 0x8a / 255, blue: 0x1f / 255, alpha: 1)
    for (name, action) in [(UIApplication.willResignActiveNotification, #selector(hide)),
      (UIApplication.didBecomeActiveNotification, #selector(show))] {
      NotificationCenter.default.addObserver(self, selector: action, name: name, object: nil)
    }
    web.load(URLRequest(url: url))
    root.present(sheet, animated: true)
  }

  private func listen(_ port: NWEndpoint.Port) async throws -> NWEndpoint.Port {
    let params = NWParameters.tcp
    params.allowLocalEndpointReuse = true
    params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: port)
    let listener = try NWListener(using: params)
    listener.newConnectionHandler = { [weak self] connection in
      MainActor.assumeIsolated {
        guard let self, !self.done else { connection.cancel(); return }
        self.accept(connection)
      }
    }
    do {
      try await withCheckedThrowingContinuation { (ready: CheckedContinuation<Void, Error>) in
        starting = ready
        listener.stateUpdateHandler = { [weak self] state in
          MainActor.assumeIsolated {
            guard let self, let ready = self.starting else { return }
            switch state {
            case .ready: ready.resume()
            case .failed(let error), .waiting(let error): ready.resume(throwing: error)
            case .cancelled: ready.resume(throwing: PageError.closed)
            default: return
            }
            self.starting = nil
          }
        }
        listener.start(queue: .main)
      }
    } catch {
      listener.cancel()
      throw error
    }
    guard let bound = listener.port, !done else { listener.cancel(); throw PageError.listener }
    self.listener = listener
    return bound
  }

  // MARK: Connections

  private func accept(_ connection: NWConnection) {
    last += 1
    let stream = last
    connections[stream] = connection
    connection.stateUpdateHandler = { [weak self] state in
      MainActor.assumeIsolated {
        switch state {
        case .failed, .cancelled: self?.dropped(stream)
        default: break
        }
      }
    }
    connection.start(queue: .main)
    receive(stream, connection)
  }

  private func receive(_ stream: Int, _ connection: NWConnection) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, complete, error in
      Task { @MainActor in
        guard let self, self.connections[stream] === connection else { return }
        if error != nil { connection.cancel(); return }
        if complete { self.sent.insert(stream) }
        // Returns when the computer wants more, which pauses this connection.
        await self.client("await window.localhostPage.receive(id, stream, data, end)",
          ["id": self.id, "stream": stream, "data": data?.base64EncodedString() ?? "", "end": complete])
        guard self.connections[stream] === connection else { return }
        if complete { self.settle(stream) } else { self.receive(stream, connection) }
      }
    }
  }

  func write(_ stream: Int, _ data: Data) async throws {
    guard let connection = connections[stream] else { throw PageError.closed }
    try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
      connection.send(content: data, completion: .contentProcessed { error in
        if let error { done.resume(throwing: error) } else { done.resume() }
      })
    }
  }

  func end(_ stream: Int) {
    guard let connection = connections[stream] else { return }
    received.insert(stream)
    connection.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { [weak self] _ in
      MainActor.assumeIsolated { self?.settle(stream) }
    })
  }

  func reset(_ stream: Int) {
    connections.removeValue(forKey: stream)?.forceCancel()
    sent.remove(stream)
    received.remove(stream)
  }

  private func settle(_ stream: Int) {
    if sent.contains(stream), received.contains(stream) { connections[stream]?.cancel() }
  }

  private func dropped(_ stream: Int) {
    guard connections.removeValue(forKey: stream) != nil else { return }
    let finished = sent.remove(stream) != nil && received.contains(stream)
    received.remove(stream)
    guard !finished, !done else { return }
    Task { await client("window.localhostPage.reset(id, stream)", ["id": id, "stream": stream]) }
  }

  // MARK: Page

  /// The computer ended the page. Say why in its place.
  func fail(_ message: String) {
    stopNetwork()
    explain("Page closed", message)
  }

  private func explain(_ title: String, _ message: String) {
    var configuration = UIContentUnavailableConfiguration.empty()
    configuration.image = UIImage(systemName: "network.slash")
    configuration.text = title
    configuration.secondaryText = message
    configuration.background.backgroundColor = .systemBackground
    content.contentUnavailableConfiguration = configuration
  }

  private func reload() {
    guard listener != nil else { return }
    content.contentUnavailableConfiguration = nil
    if web.url == nil, let page { web.load(URLRequest(url: page)) } else { web.reload() }
  }

  private func stopNetwork() {
    listener?.newConnectionHandler = nil
    listener?.stateUpdateHandler = nil
    listener?.cancel()
    listener = nil
    let open = connections.values
    connections.removeAll()
    sent.removeAll()
    received.removeAll()
    open.forEach { $0.forceCancel() }
  }

  func close() {
    guard !done else { return }
    done = true
    NotificationCenter.default.removeObserver(self)
    stopNetwork()
    web.stopLoading()
    answer?(false)
    content.navigationController?.dismiss(animated: true)
    closed()
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { close() }

  // The app switcher must not keep a picture of the page.
  @objc private func hide() {
    guard cover == nil, let view = content.navigationController?.view else { return }
    let black = UIView(frame: view.bounds)
    black.backgroundColor = .black
    black.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(black)
    cover = black
  }

  @objc private func show() {
    cover?.removeFromSuperview()
    cover = nil
  }

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
    let scheme = action.request.url?.scheme?.lowercased() ?? ""
    return ["http", "https", "about", "blob", "data"].contains(scheme) ? .allow : .cancel
  }

  func webView(_ webView: WKWebView, respondTo challenge: URLAuthenticationChallenge) async
    -> (URLSession.AuthChallengeDisposition, URLCredential?) {
    // A development certificate names no one. This connection ends on the
    // iPhone's own loopback, and the encrypted session carries it from there.
    let space = challenge.protectionSpace
    guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust, let trust = space.serverTrust,
      isOwn(space.host, space.port)
    else { return (.performDefaultHandling, nil) }
    return (.useCredential, URLCredential(trust: trust))
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    guard (error as NSError).code != NSURLErrorCancelled, listener != nil else { return }
    explain("Page did not load", error.localizedDescription)
  }

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    if listener != nil { content.contentUnavailableConfiguration = nil }
    guard let url = webView.url, let host = url.host else { return }
    // The page may lead anywhere. Only the listener's own pages come from the computer.
    if isOwn(host, url.port ?? (url.scheme == "https" ? 443 : 80)) { name(link, from: computer) } else { name(url, from: nil) }
  }

  /// Whether an address reaches this page's listener.
  private func isOwn(_ host: String, _ port: Int) -> Bool {
    guard let bound = listener?.port?.rawValue else { return false }
    return port == Int(bound) && (host == "localhost" || host.hasSuffix(".localhost") || host == "127.0.0.1")
  }

  private func name(_ url: URL, from computer: String?) {
    let port = url.port.map { ":\($0)" } ?? ""
    let host = url.host ?? "localhost"
    content.navigationItem.title = (host.contains(":") && !host.hasPrefix("[") ? "[" + host + "]" : host) + port
    content.navigationItem.prompt = computer.map { "From " + $0 } ?? "Another website"
  }

  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
    for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    // A link to a new tab opens here. There is only one page.
    if action.targetFrame == nil { webView.load(action.request) }
    return nil
  }

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
    _ = await ask(message, cancel: false)
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
    await ask(message, cancel: true)
  }

  private func ask(_ message: String, cancel: Bool) async -> Bool {
    guard !done, content.viewIfLoaded?.window != nil, content.presentedViewController == nil else { return false }
    return await withCheckedContinuation { waiting in
      // Closing the page takes the dialog away without pressing a button.
      answer = { [weak self] value in
        self?.answer = nil
        waiting.resume(returning: value)
      }
      let alert = UIAlertController(title: content.navigationItem.title, message: message, preferredStyle: .alert)
      if cancel { alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { [weak self] _ in self?.answer?(false) }) }
      alert.addAction(UIAlertAction(title: "OK", style: .default) { [weak self] _ in self?.answer?(true) })
      content.present(alert, animated: true)
    }
  }
}
