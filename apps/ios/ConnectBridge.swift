import AuthenticationServices
import CryptoKit
import WebKit

/// The bundled page's way to Connect. The page asks for a connection to a
/// paired computer and gets its records. It never sees a token or a key.
@MainActor
final class ConnectBridge: NSObject, ASWebAuthenticationPresentationContextProviding {
  /// Marked for testing in the service's own documentation. A release for others needs a decision about it first.
  private static var origin: String {
    #if DEBUG && targetEnvironment(simulator)
    if let test = ProcessInfo.processInfo.environment["PWRAGENT_CONNECT_ORIGIN"], test.hasPrefix("http://127.0.0.1:") { return test }
    #endif
    return "https://connect.pwrapps.dev"
  }
  private let account = ConnectAccount(origin: origin, store: .init(read: Vault.read, write: Vault.write, delete: Vault.delete))
  private var relays: [String: (slot: String, relay: ConnectRelay)] = [:]
  private var opening: [String: (slot: String, task: Task<ConnectRelay, Error>)] = [:]
  private var signIn: Task<Void, Error>?
  private var browser: ASWebAuthenticationSession?
  private var returned: CheckedContinuation<String, Error>?
  private var window: UIWindow?

  override init() {
    super.init()
    account.signedOut = { [weak self] in self?.close() }
  }

  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { window ?? ASPresentationAnchor() }

  /// End the connections to one computer, or to all of them.
  func close(_ slot: String? = nil) {
    for (id, one) in opening where slot == nil || one.slot == slot {
      opening[id] = nil
      one.task.cancel()
    }
    for (id, one) in relays where slot == nil || one.slot == slot {
      relays[id] = nil
      one.relay.close()
    }
  }

  /// A relay session can look for a direct link again at once.
  func networkChanged() { relays.values.forEach { $0.relay.networkChanged() } }

  func handle(_ input: [String: String], window: UIWindow) async throws -> String {
    switch input["connect"] {
    case "status": return try account.status()
    case "signIn":
      guard signIn == nil else { throw ConnectFailure.cancelled }
      let task = Task { @MainActor in
        self.window = window
        // A second time only when this iPhone's key had been removed from the account.
        if try await once(), try await once() { throw ConnectFailure.invalid }
      }
      signIn = task
      defer {
        signIn = nil
        self.window = nil
      }
      try await task.value
      return try account.status()
    case "signOut":
      signIn?.cancel()
      settle(.failure(ConnectFailure.cancelled))
      try await account.signOut()
      return try account.status()
    case "relay": return try await relay(input)
    default: throw ConnectFailure.invalid
    }
  }

  /// The browser comes back by the app's own scheme. The system hands it to
  /// this session alone, so no other app or page can answer.
  private func once() async throws -> Bool {
    let request = try account.begin()
    let address: String = try await withCheckedThrowingContinuation { done in
      returned = done
      let next = ASWebAuthenticationSession(url: request.url, callbackURLScheme: ConnectAccount.scheme) { [weak self] url, _ in
        Task { @MainActor in self?.settle(url.map { .success($0.absoluteString) } ?? .failure(ConnectFailure.cancelled)) }
      }
      next.presentationContextProvider = self
      browser = next
      if !next.start() { settle(.failure(ConnectFailure.cancelled)) }
    }
    return try await account.finish(request, address)
  }

  /// The browser can report more than once, or not at all when the app closes it.
  private func settle(_ result: Result<String, Error>) {
    browser?.cancel()
    browser = nil
    returned?.resume(with: result)
    returned = nil
  }

  private func relay(_ input: [String: String]) async throws -> String {
    guard let slot = input["slot"], UUID(uuidString: slot) != nil, let id = input["id"], UUID(uuidString: id) != nil
    else { throw ConnectFailure.invalid }
    switch input["action"] {
    case "close":
      opening.removeValue(forKey: id)?.task.cancel()
      relays.removeValue(forKey: id)?.relay.close()
      return ""
    case "send":
      guard let relay = relays[id]?.relay, let text = input["data"], text.count <= 87412, let data = Data(base64Encoded: text),
        data.count <= ConnectRelay.recordLimit else { throw ConnectFailure.invalid }
      try await relay.send(data)
      return ""
    case "direct":
      relays[id]?.relay.allowDirect()
      return ""
    case "signal":
      // The session can end while one is on its way.
      guard let relay = relays[id]?.relay else { return "" }
      guard let attempt = input["attempt"].flatMap(Int.init), let text = input["data"], text.count <= 12288,
        let data = Data(base64Encoded: text) else { throw ConnectFailure.invalid }
      relay.signal(attempt, data)
      return ""
    case "next":
      guard let relay = relays[id]?.relay else { throw ConnectFailure.invalid }
      do {
        // Base64 has no colon in it.
        switch try await relay.next() {
        case .record(let data): return data.base64EncodedString()
        case .signal(let attempt, let data): return "signal:\(attempt):" + data.base64EncodedString()
        case .direct(let path): return "direct:" + path
        }
      } catch {
        relays[id] = nil
        throw error
      }
    case "open":
      guard relays[id] == nil, opening[id] == nil, relays.count + opening.count < 16, let gateway = input["key"],
        let raw = try Vault.read("sign." + slot) else { throw ConnectFailure.invalid }
      let phone = try Curve25519.Signing.PrivateKey(rawRepresentation: raw)
      let task = Task { @MainActor in try await account.open(gateway: gateway, phone: phone) }
      opening[id] = (slot, task)
      let relay: ConnectRelay
      do { relay = try await task.value } catch {
        opening[id] = nil
        throw error
      }
      // The page gave up, or forgot this computer, while it opened.
      guard opening.removeValue(forKey: id) != nil else {
        relay.close()
        throw ConnectFailure.cancelled
      }
      relays[id] = (slot, relay)
      return relay.offersDirect ? "ready:direct" : "ready"
    default: throw ConnectFailure.invalid
    }
  }
}
