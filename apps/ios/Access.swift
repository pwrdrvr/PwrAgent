import AuthenticationServices
import CryptoKit
import Network
import WebKit

enum AccessError: Error {
  case invalid, signIn, cancelled, removed, answered(Int)
  case refused, noAddress, unreachable, timeout, failed
}

/// Why a connection failed, as one word for the page to explain. It names no
/// address, token or account.
func accessFailure(_ error: Error) -> String {
  switch error {
  case AccessError.cancelled: return "access:cancelled"
  case AccessError.signIn: return "access:sign-in"
  // The computer closed the door itself. The page checks that it may say so.
  case AccessError.removed: return "access-removed"
  case AccessError.answered(let status): return "access:http-\(status)"
  case AccessError.refused: return "access:refused"
  case AccessError.noAddress: return "access:no-address"
  case AccessError.unreachable: return "access:unreachable"
  case AccessError.timeout: return "access:timeout"
  case AccessError.failed: return "access:failed"
  case let error as ConnectFailure: return error.word
  // The Keychain is closed while the iPhone is locked.
  case is Vault.Failure: return "access:storage"
  case let error as URLError:
    switch error.code {
    case .notConnectedToInternet, .dataNotAllowed, .internationalRoamingOff, .callIsActive: return "access:no-internet"
    case .timedOut: return "access:timeout"
    case .cannotFindHost, .dnsLookupFailed: return "access:no-address"
    case .cannotConnectToHost, .networkConnectionLost: return "access:unreachable"
    case .secureConnectionFailed, .serverCertificateUntrusted, .serverCertificateHasBadDate,
      .serverCertificateNotYetValid, .serverCertificateHasUnknownRoot, .appTransportSecurityRequiresSecureConnection:
      return "access:tls"
    default: return "access:failed"
    }
  default: return "access:failed"
  }
}

private func encoded(_ bytes: Data) -> String {
  bytes.base64EncodedString().replacingOccurrences(of: "+", with: "-")
    .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
}

private func randomValue() throws -> String {
  var bytes = Data(count: 32)
  guard bytes.withUnsafeMutableBytes({ SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!) }) == errSecSuccess
  else { throw AccessError.invalid }
  return encoded(bytes)
}

// Access already allows dynamic loopback callbacks on desktop. Receive the
// OAuth code only on loopback. The custom scheme just dismisses the browser.
@MainActor
private final class SignIn: NSObject, ASWebAuthenticationPresentationContextProviding {
  let listener: NWListener
  let state: String
  let window: UIWindow
  var browser: ASWebAuthenticationSession?
  var code: String?
  private var callback = ""
  private var connection: NWConnection?
  private var complete: ((Result<String, Error>) -> Void)?

  init(window: UIWindow) throws {
    self.window = window
    state = try randomValue()
    let params = NWParameters.tcp
    params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
    listener = try NWListener(using: params)
  }

  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { window }

  func close() {
    complete?(.failure(AccessError.cancelled))
    complete = nil
    browser?.cancel()
    browser = nil
    connection?.cancel()
    listener.newConnectionHandler = nil
    listener.stateUpdateHandler = nil
    listener.cancel()
  }

  func run(_ body: @escaping (String) async throws -> URL) async throws -> (String, String) {
    defer { close() }
    let deadline = Task { [weak self] in
      try await Task.sleep(for: .seconds(300))
      self?.close()
    }
    defer { deadline.cancel() }
    let received: String = try await withCheckedThrowingContinuation { continuation in
      complete = { result in continuation.resume(with: result) }
      listener.newConnectionHandler = { [weak self] client in
        MainActor.assumeIsolated {
          guard let self, self.connection == nil else { client.cancel(); return }
          self.connection = client
          client.start(queue: .main)
          self.receive(client, Data())
          DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
            if self?.connection === client { client.cancel(); self?.connection = nil }
          }
        }
      }
      listener.stateUpdateHandler = { [weak self] status in
        MainActor.assumeIsolated {
          guard let self else { return }
          if case .failed = status { self.close(); return }
          guard case .ready = status, let port = self.listener.port else { return }
          self.callback = "http://127.0.0.1:\(port.rawValue)/callback"
          Task { @MainActor [self] in
            do {
              let url = try await body(self.callback)
              guard self.complete != nil else { return }
              let browser = ASWebAuthenticationSession(url: url, callbackURLScheme: "pwragent-mobile") { [weak self] url, _ in
                Task { @MainActor in
                  guard let self, let finish = self.complete else { return }
                  self.complete = nil
                  if let code = self.code, url?.absoluteString == "pwragent-mobile://access-complete" {
                    finish(.success(code))
                  } else { finish(.failure(AccessError.cancelled)) }
                }
              }
              self.browser = browser
              browser.presentationContextProvider = self
              if !browser.start() { self.close() }
            } catch { self.close() }
          }
        }
      }
      listener.start(queue: .main)
    }
    return (received, callback)
  }

  private func receive(_ client: NWConnection, _ previous: Data) {
    client.receive(minimumIncompleteLength: 1, maximumLength: 8192 - previous.count) { [weak self] data, _, done, error in
      MainActor.assumeIsolated {
        guard let self, self.connection === client else { client.cancel(); return }
        var input = previous
        if let data { input.append(data) }
        let text = String(decoding: input, as: UTF8.self)
        guard text.contains("\r\n\r\n") else {
          if input.count < 8192 && !done && error == nil { self.receive(client, input) }
          else { client.cancel(); self.connection = nil }
          return
        }
        let request = text.prefix { $0 != "\r\n" }.split(separator: " ")
        guard request.count == 3, request[0] == "GET", self.code == nil,
          let path = URLComponents(string: String(request[1])), path.scheme == nil, path.host == nil,
          path.path == "/callback", let query = path.queryItems,
          query.filter({ $0.name == "state" }).map(\.value) == [self.state],
          query.filter({ $0.name == "code" }).count == 1,
          let code = query.first(where: { $0.name == "code" })?.value, !code.isEmpty,
          !query.contains(where: { $0.name == "error" })
        else { client.cancel(); self.connection = nil; return }
        self.code = code
        let redirect = "HTTP/1.1 302 Found\r\nLocation: pwragent-mobile://access-complete\r\nCache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        client.send(content: Data(redirect.utf8), completion: .contentProcessed { _ in client.cancel() })
      }
    }
  }
}

private struct Grant: Codable {
  let host: String
  let team: String
  let client: String
  let tokenURL: URL
  let refresh: String
  let access: String
  let expires: Date
  /// When the person signed in. Grants that older builds saved do not say.
  let signedIn: Date?
}

private final class Transport: NSObject, URLSessionWebSocketDelegate {
  @MainActor private var pending: [ObjectIdentifier: CheckedContinuation<Void, Error>] = [:]

  @MainActor func open(_ socket: URLSessionWebSocketTask) async throws {
    let key = ObjectIdentifier(socket)
    guard pending[key] == nil else { throw AccessError.invalid }
    try await withCheckedThrowingContinuation { done in
      pending[key] = done
      socket.resume()
    }
  }

  @MainActor private func finish(_ socket: URLSessionWebSocketTask, _ result: Result<Void, Error>) {
    guard let done = pending.removeValue(forKey: ObjectIdentifier(socket)) else { return }
    done.resume(with: result)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocolName: String?) {
    MainActor.assumeIsolated {
      guard protocolName == "pwragent-fed.v3" else {
        webSocketTask.cancel()
        finish(webSocketTask, .failure(AccessError.invalid))
        return
      }
      finish(webSocketTask, .success(()))
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let socket = task as? URLSessionWebSocketTask else { return }
    MainActor.assumeIsolated {
      let status = (socket.response as? HTTPURLResponse)?.statusCode ?? 0
      let denied = status == 401 || status == 403 || (300..<400).contains(status)
      finish(socket, .failure(denied ? AccessError.signIn : status >= 400 ? AccessError.answered(status) : error ?? AccessError.invalid))
    }
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {}
}

@MainActor
private protocol PhoneTransportSocket: AnyObject {
  func send(_ data: Data) async throws
  func receive() async throws -> Data
  func cancel()
}

@MainActor
private final class UrlSocket: PhoneTransportSocket {
  let task: URLSessionWebSocketTask
  init(_ task: URLSessionWebSocketTask) { self.task = task }

  func send(_ data: Data) async throws {
    try await task.send(.data(data))
  }

  func receive() async throws -> Data {
    do {
      guard case .data(let data) = try await task.receive(), data.count <= 65559 else { throw AccessError.invalid }
      return data
    } catch {
      // ERR_PEER_REVOKED. The page decides whether the computer had proved
      // who it is when this arrived.
      if task.closeCode == .policyViolation, task.closeReason == Data("515".utf8) { throw AccessError.removed }
      throw error
    }
  }

  func cancel() { task.cancel() }
}

private func isTailnetCgnatIPv4(_ host: String) -> Bool {
  let parts = host.split(separator: ".", omittingEmptySubsequences: false)
  guard parts.count == 4 else { return false }
  var octets: [Int] = []
  for part in parts {
    let text = String(part)
    guard text.range(of: #"^(?:0|[1-9]\d{0,2})$"#, options: .regularExpression) != nil,
      let value = Int(text), (0...255).contains(value)
    else { return false }
    octets.append(value)
  }
  return octets[0] == 100 && (64...127).contains(octets[1])
}

private func mapTailnetNWError(_ error: NWError?) -> AccessError {
  guard let error else { return .failed }
  switch error {
  case .posix(let code):
    switch code {
    case .ECONNREFUSED: return .refused
    case .ETIMEDOUT: return .timeout
    case .ENETUNREACH, .EHOSTUNREACH, .ECONNRESET, .ENOTCONN, .ENETDOWN: return .unreachable
    default: return .failed
    }
  case .dns:
    return .noAddress
  default:
    return .failed
  }
}

/// Direct over tailnet WebSocket using Network.framework so iOS ATS stays strict
/// for URLSession while dialing `ws://<tailnet-host>:<port>/v3/fed/ws` over WireGuard.
@MainActor
private final class TailnetSocket: PhoneTransportSocket {
  private let connection: NWConnection
  private var openContinuation: CheckedContinuation<Void, Error>?
  private var openDeadline: Task<Void, Never>?
  private var ready = false
  private var closed = false
  private var pendingError: Error?

  init(url: URL) {
    let options = NWProtocolWebSocket.Options()
    options.autoReplyPing = true
    options.maximumMessageSize = 65559
    options.setSubprotocols(["pwragent-fed.v3"])
    options.setAdditionalHeaders([(name: "X-PwrAgent-Device", value: "1")])
    let parameters = NWParameters.tcp
    parameters.defaultProtocolStack.applicationProtocols.insert(options, at: 0)
    connection = NWConnection(to: .url(url), using: parameters)
  }

  func open() async throws {
    try await withCheckedThrowingContinuation { continuation in
      openContinuation = continuation
      openDeadline = Task { @MainActor [weak self] in
        try? await Task.sleep(for: .seconds(20))
        guard let self, self.openContinuation != nil else { return }
        self.finishOpen(.failure(AccessError.timeout))
        self.connection.cancel()
      }
      connection.stateUpdateHandler = { [weak self] state in
        Task { @MainActor in
          self?.handleState(state)
        }
      }
      connection.start(queue: .main)
    }
  }

  private func finishOpen(_ result: Result<Void, Error>) {
    openDeadline?.cancel()
    openDeadline = nil
    guard let done = openContinuation else { return }
    openContinuation = nil
    done.resume(with: result)
  }

  private func handleState(_ state: NWConnection.State) {
    switch state {
    case .ready:
      guard !closed else { return }
      let meta = connection.metadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
      guard meta?.selectedSubprotocol == "pwragent-fed.v3" else {
        closed = true
        connection.cancel()
        finishOpen(.failure(AccessError.invalid))
        return
      }
      ready = true
      finishOpen(.success(()))
    case .waiting(let error):
      // Upgrade 403 and TCP ECONNREFUSED both surface as `.waiting` in Network.framework.
      if !ready {
        closed = true
        connection.cancel()
        finishOpen(.failure(mapTailnetNWError(error)))
      }
    case .failed(let error):
      let mapped = mapTailnetNWError(error)
      if !ready {
        closed = true
        connection.cancel()
        finishOpen(.failure(mapped))
      } else {
        // Keep the error for after queued close frames are drained by `receive()`.
        pendingError = pendingError ?? mapped
      }
    case .cancelled:
      closed = true
      finishOpen(.failure(AccessError.cancelled))
    default:
      break
    }
  }

  func send(_ data: Data) async throws {
    guard ready && !closed else { throw pendingError ?? AccessError.failed }
    let metadata = NWProtocolWebSocket.Metadata(opcode: .binary)
    let context = NWConnection.ContentContext(identifier: "pwf3", metadata: [metadata])
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      connection.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { error in
        Task { @MainActor in
          if let error { continuation.resume(throwing: mapTailnetNWError(error)) }
          else { continuation.resume(returning: ()) }
        }
      })
    }
  }

  func receive() async throws -> Data {
    guard ready && !closed else { throw pendingError ?? AccessError.failed }
    return try await withCheckedThrowingContinuation { continuation in
      connection.receiveMessage { [weak self] data, context, _, error in
        Task { @MainActor in
          let meta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
          if let meta, meta.opcode == .close {
            if meta.closeCode == .protocolCode(.policyViolation), data == Data("515".utf8) {
              continuation.resume(throwing: AccessError.removed)
            } else {
              continuation.resume(throwing: self?.pendingError ?? AccessError.failed)
            }
            return
          }
          if let data, meta?.opcode == .binary, data.count <= 65559 {
            continuation.resume(returning: data)
            return
          }
          if let error {
            continuation.resume(throwing: self?.pendingError ?? mapTailnetNWError(error))
            return
          }
          continuation.resume(throwing: self?.pendingError ?? AccessError.invalid)
        }
      }
    }
  }

  func cancel() {
    closed = true
    openDeadline?.cancel()
    openDeadline = nil
    finishOpen(.failure(AccessError.cancelled))
    connection.cancel()
  }
}

@MainActor
final class Access {
  private let delegate = Transport()
  private lazy var transport: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.timeoutIntervalForRequest = 20
    return URLSession(configuration: config, delegate: delegate, delegateQueue: .main)
  }()
  private var login: SignIn?
  private var sockets: [String: any PhoneTransportSocket] = [:]
  private var opening: Set<String> = []
  private var authTask: Task<Grant?, Error>?
  private var authorizing = false
  private var generation = 0

  // Navigation can close a socket while a consumed refresh token is
  // being rotated. Let handle store the replacement before disposal.
  var idle: Bool { sockets.isEmpty && opening.isEmpty && !authorizing && authTask == nil }

  func dispose() {
    reset()
    transport.invalidateAndCancel()
  }

  func reset() {
    generation += 1
    login?.close()
    authTask?.cancel()
    authTask = nil
    opening.removeAll()
    sockets.values.forEach { $0.cancel() }
    sockets.removeAll()
  }

  private func json(_ request: URLRequest) async throws -> [String: Any] {
    let (stream, response) = try await transport.bytes(for: request)
    defer { stream.task.cancel() }
    guard let http = response as? HTTPURLResponse else { throw AccessError.invalid }
    var data = Data()
    for try await byte in stream {
      guard data.count < 65536 else { throw AccessError.invalid }
      data.append(byte)
    }
    // Cloudflare's own error pages are HTML. Their status says what happened.
    let result = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    if let error = result?["error"] as? String, ["invalid_grant", "invalid_client", "unauthorized_client"].contains(error) {
      throw AccessError.signIn
    }
    guard (200..<300).contains(http.statusCode) else { throw AccessError.answered(http.statusCode) }
    guard let result else { throw AccessError.invalid }
    return result
  }

  private func trusted(_ value: Any?, _ host: String, _ team: String) throws -> URL {
    guard let raw = value as? String, let url = URL(string: raw), url.scheme == "https",
      url.user == nil, url.password == nil, url.fragment == nil, url.port == nil,
      url.host == host || url.host == team else { throw AccessError.invalid }
    return url
  }

  private func discover(host: String, team: String) async throws -> (URL, URL, URL) {
    let origin = "https://" + host
    let path = "/.well-known/oauth-authorization-server"
    var meta = try? await json(URLRequest(url: URL(string: origin + path)!))
    if meta?["registration_endpoint"] == nil {
      let resource = try await json(URLRequest(url: URL(string: origin + "/.well-known/cloudflare-access-protected-resource/")!))
      let issuer = try trusted((resource["authorization_servers"] as? [String])?.first, host, team)
      meta = try await json(URLRequest(url: issuer.appendingPathComponent(".well-known/oauth-authorization-server")))
    }
    return try (trusted(meta?["authorization_endpoint"], host, team), trusted(meta?["registration_endpoint"], host, team),
      trusted(meta?["token_endpoint"], host, team))
  }

  private func exchange(host: String, team: String, client: String, endpoint: URL, fields: [String: String],
    prior: Grant? = nil) async throws -> Grant {
    var form = URLComponents()
    var values = fields
    values["resource"] = "https://" + host
    values["client_id"] = client
    form.queryItems = values.map { URLQueryItem(name: $0.key, value: $0.value) }
    var request = URLRequest(url: endpoint)
    request.httpMethod = "POST"
    request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
    request.httpBody = Data((form.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B").utf8)
    let reply = try await json(request)
    guard let access = reply["access_token"] as? String, !access.isEmpty, access.utf8.count <= 8192,
      !access.contains(where: { $0.isWhitespace || $0.isNewline }),
      let next = (reply["refresh_token"] as? String) ?? prior?.refresh, !next.isEmpty, next.utf8.count <= 8192,
      (reply["token_type"] as? String ?? "bearer").lowercased() == "bearer",
      let lifetime = reply["expires_in"] as? Double, lifetime > 0
    else { throw AccessError.invalid }
    return Grant(host: host, team: team, client: client, tokenURL: endpoint, refresh: next, access: access,
      expires: Date().addingTimeInterval(lifetime), signedIn: prior == nil ? Date() : prior?.signedIn)
  }

  private func signIn(host: String, team: String, window: UIWindow, version: Int) async throws -> Grant {
    let (authorize, registration, endpoint) = try await discover(host: host, team: team)
    guard generation == version else { throw AccessError.cancelled }
    let session = try SignIn(window: window)
    login = session
    defer { login = nil }
    let verifier = try randomValue()
    let challenge = encoded(Data(SHA256.hash(data: Data(verifier.utf8))))
    let state = session.state
    var client = ""
    let (code, callback) = try await session.run { callback in
      var request = URLRequest(url: registration)
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONSerialization.data(withJSONObject: [
        "client_name": "PwrAgent iPhone", "redirect_uris": [callback], "token_endpoint_auth_method": "none",
        "grant_types": ["authorization_code", "refresh_token"], "response_types": ["code"], "resource": "https://" + host,
      ])
      let reply = try await self.json(request)
      guard let id = reply["client_id"] as? String, !id.isEmpty, id.count <= 512 else { throw AccessError.invalid }
      client = id
      var url = URLComponents(url: authorize, resolvingAgainstBaseURL: false)!
      url.queryItems = [
        "response_type": "code", "client_id": id, "redirect_uri": callback, "state": state,
        "code_challenge": challenge, "code_challenge_method": "S256", "resource": "https://" + host,
      ].map { URLQueryItem(name: $0.key, value: $0.value) }
      guard let result = url.url else { throw AccessError.invalid }
      return result
    }
    return try await exchange(host: host, team: team, client: client, endpoint: endpoint, fields: [
      "grant_type": "authorization_code", "code": code, "code_verifier": verifier, "redirect_uri": callback,
    ])
  }

  private func authorize(slot: String, host: String, team: String, interactive: Bool, window: UIWindow, version: Int) async throws -> Grant? {
    if let existing = authTask {
      let result = try await existing.value
      if result != nil || !interactive { return result }
    }
    let task = Task<Grant?, Error> { @MainActor in
      authorizing = true
      defer { authorizing = false }
      let name = "access." + slot
      let stored = try Vault.read(name)
      var grant = try stored.map { try JSONDecoder().decode(Grant.self, from: $0) }
      if let saved = grant, saved.host != host || saved.team != team { throw AccessError.invalid }
      if let saved = grant, saved.expires.timeIntervalSinceNow < 45 {
        do {
          // iOS stops the app soon after it leaves the screen. The server can have
          // replaced the token by then, and only this answer names the new one.
          var finishing = UIBackgroundTaskIdentifier.invalid
          let done = {
            UIApplication.shared.endBackgroundTask(finishing)
            finishing = .invalid
          }
          finishing = UIApplication.shared.beginBackgroundTask(withName: "Cloudflare sign-in", expirationHandler: done)
          defer { done() }
          let refreshed = try await exchange(host: host, team: team, client: saved.client, endpoint: saved.tokenURL,
            fields: ["grant_type": "refresh_token", "refresh_token": saved.refresh], prior: saved)
          // A refresh can rotate the token while the app backgrounds. Preserve
          // it only if the original grant has not been forgotten or replaced.
          if try Vault.read(name) == stored { try Vault.write(name, JSONEncoder().encode(refreshed)) }
          grant = refreshed
        } catch AccessError.signIn {
          if try Vault.read(name) == stored { try Vault.delete(name) }
          grant = nil
        }
      }
      guard generation == version else { throw AccessError.cancelled }
      if grant == nil {
        guard interactive else { return nil }
        let signedIn = try await signIn(host: host, team: team, window: window, version: version)
        guard generation == version else { throw AccessError.cancelled }
        try Vault.write(name, JSONEncoder().encode(signedIn))
        grant = signedIn
      }
      return grant
    }
    authTask = task
    defer { if authTask == task { authTask = nil } }
    return try await task.value
  }

  /// Whether this iPhone keeps a sign-in for this computer's address, and when
  /// the person made it. The tokens stay here. Cloudflare alone knows when it ends.
  nonisolated static func status(slot: String, host: String, team: String) throws -> String {
    var facts: [String: Any] = ["saved": false]
    if let data = try Vault.read("access." + slot), let grant = try? JSONDecoder().decode(Grant.self, from: data),
      grant.host == host, grant.team == team {
      facts["saved"] = true
      if let date = grant.signedIn { facts["since"] = Int(date.timeIntervalSince1970 * 1000) }
    }
    return String(decoding: try JSONSerialization.data(withJSONObject: facts), as: UTF8.self)
  }

  // The bundled page can request a connection, but never reads a bearer or
  // refresh token. Authorize and refresh before starting the PWF3 deadline.
  func handle(_ input: [String: String], window: UIWindow) async throws -> String {
    guard let slot = input["slot"], UUID(uuidString: slot) != nil, let action = input["action"],
      let id = input["id"], UUID(uuidString: id) != nil else { throw AccessError.invalid }
    if action == "close" {
      opening.remove(id)
      sockets.removeValue(forKey: id)?.cancel()
      return ""
    }
    if action == "send" || action == "next" {
      guard let socket = sockets[id] else { throw AccessError.invalid }
      if action == "send" {
        guard let text = input["data"], text.count <= 87412, let data = Data(base64Encoded: text), data.count <= 65559
        else { throw AccessError.invalid }
        try await socket.send(data)
        return ""
      }
      return try await socket.receive().base64EncodedString()
    }
    guard action == "open", sockets[id] == nil, !opening.contains(id), sockets.count + opening.count < 4,
      let host = input["host"], let team = input["team"],
      host.utf8.count <= 253
    else { throw AccessError.invalid }
    let isMagicDns = host.range(of: #"^[a-z0-9-]{1,63}\.[a-z0-9-]{1,63}\.ts\.net$"#, options: .regularExpression) != nil
    let isDirectTailnet = team == "tailscale-direct"
    let isServeTailnet = team == "tailscale"
    if isDirectTailnet {
      guard isMagicDns || isTailnetCgnatIPv4(host),
        let rawPort = input["port"],
        rawPort.range(of: #"^[1-9]\d{0,4}$"#, options: .regularExpression) != nil,
        let port = Int(rawPort), (1...65535).contains(port),
        let url = URL(string: "ws://\(host):\(port)/v3/fed/ws")
      else { throw AccessError.invalid }
      opening.insert(id)
      defer { opening.remove(id) }
      let version = generation
      let socket = TailnetSocket(url: url)
      opening.remove(id)
      sockets[id] = socket
      do {
        try await socket.open()
      } catch {
        sockets.removeValue(forKey: id)?.cancel()
        throw error
      }
      guard generation == version, sockets[id] === socket else {
        socket.cancel()
        throw AccessError.cancelled
      }
      return "ready"
    }
    guard host.range(of: #"^(?:[a-z0-9-]+\.)+[a-z]{2,63}$"#, options: .regularExpression) != nil,
      (isServeTailnet ? isMagicDns : team.range(of: #"^[a-z0-9-]+\.cloudflareaccess\.com$"#, options: .regularExpression) != nil)
    else { throw AccessError.invalid }
    var port: Int?
    if let rawPort = input["port"] {
      guard isServeTailnet,
        rawPort.range(of: #"^[1-9]\d{0,4}$"#, options: .regularExpression) != nil,
        let parsedPort = Int(rawPort), (1...65535).contains(parsedPort)
      else { throw AccessError.invalid }
      port = parsedPort
    }
    opening.insert(id)
    defer { opening.remove(id) }
    let version = generation
    let grant = isServeTailnet ? nil : try await authorize(slot: slot, host: host, team: team, interactive: input["interactive"] == "yes", window: window, version: version)
    guard generation == version, opening.remove(id) != nil else { throw AccessError.cancelled }
    let path = isServeTailnet ? "/pwragent-federation/v3/fed/ws" : "/v3/fed/ws"
    let authority = if let port, port != 443 { "\(host):\(port)" } else { host }
    var request = URLRequest(url: URL(string: "wss://" + authority + path)!)
    if !isServeTailnet {
      guard let grant else { return "sign-in" }
      request.setValue("Bearer " + grant.access, forHTTPHeaderField: "Authorization")
    }
    request.setValue("1", forHTTPHeaderField: "X-PwrAgent-Device")
    request.setValue("pwragent-fed.v3", forHTTPHeaderField: "Sec-WebSocket-Protocol")
    let task = transport.webSocketTask(with: request)
    task.maximumMessageSize = 65559
    let socket = UrlSocket(task)
    sockets[id] = socket
    do {
      try await delegate.open(task)
    } catch AccessError.signIn {
      sockets.removeValue(forKey: id)?.cancel()
      guard generation == version else { throw AccessError.cancelled }
      guard let grant else { throw AccessError.invalid }
      // Another connection can have renewed it meanwhile. Only the refused one goes.
      let name = "access." + slot
      if let saved = try Vault.read(name), (try? JSONDecoder().decode(Grant.self, from: saved))?.access == grant.access { try Vault.delete(name) }
      return "sign-in"
    } catch {
      sockets.removeValue(forKey: id)?.cancel()
      throw error
    }
    guard generation == version, sockets[id] === socket else {
      socket.cancel()
      throw AccessError.cancelled
    }
    return "ready"
  }
}
