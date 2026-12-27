import CryptoKit
import Foundation

// PwrDrvr Connect, contract version 1: the way to a paired computer that needs
// no Cloudflare Access. The service lists the account's devices and forwards
// frames between two of them. It is not trusted. The PWF3 handshake proves the
// computer against the key this iPhone pinned, and encrypts every record.
//
// This file has no UIKit and no Keychain in it, so that scripts/ios-connect
// can run it on a Mac against a local service.

/// Why Connect could not do something. `accessFailure` makes a word of it for the page.
enum ConnectFailure: Error, Equatable {
  case cancelled, signedOut, invalid
  /// The person said no in the browser.
  case denied
  /// The computer lets iPhones in this way, but is not online.
  case noComputer
  /// The account lists no such computer: another account, or the computer does not let iPhones in.
  case unlisted
  /// The computer does not let this iPhone in this way.
  case declined
  /// The computer did not take up the offer.
  case noAnswer
  /// The account may not use the relay now, or asked too often.
  case limit
  /// This iPhone made many connections, and keeps the rest of what the service allows for later.
  case waiting
  /// The service, or the computer, ended the connection.
  case ended
  /// The computer closed because it no longer knows this iPhone.
  case removed
  /// What the service answered, in its own word.
  case refused(Int, String)

  var word: String {
    switch self {
    case .cancelled: return "access:cancelled"
    case .signedOut: return "access:connect-sign-in"
    case .denied: return "access:connect-denied"
    case .noComputer: return "access:connect-offline"
    case .unlisted: return "access:connect-unlisted"
    case .declined: return "access:connect-declined"
    case .noAnswer: return "access:connect-no-answer"
    case .limit: return "access:connect-limit"
    case .waiting: return "access:connect-waiting"
    case .ended: return "access:connect-ended"
    case .removed: return "access-removed"
    case .invalid, .refused: return "access:connect-failed"
    }
  }
}

private func base64url(_ bytes: some Sequence<UInt8>) -> String {
  Data(bytes).base64EncodedString().replacingOccurrences(of: "+", with: "-")
    .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
}

private func bytes(base64url text: String) -> Data? {
  let plain = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
  return Data(base64Encoded: plain + String(repeating: "=", count: (4 - plain.count % 4) % 4))
}

private func hex(_ bytes: some Sequence<UInt8>) -> String { bytes.map { String(format: "%02x", $0) }.joined() }

private func random(_ count: Int) -> String {
  var generator = SystemRandomNumberGenerator()
  return base64url(Data((0..<count).map { _ in UInt8.random(in: .min ... .max, using: &generator) }))
}

private func matches(_ text: String, _ pattern: String) -> Bool {
  text.range(of: "\\A(?:" + pattern + ")\\z", options: .regularExpression) != nil
}

private let clock = ContinuousClock()

/// How long to wait before a frame fits this side's share. Both directions
/// share the service's rate, and going over it ends the session.
struct RelayPace {
  static let share = 0.45, burstSeconds = 0.75
  private let rate: Double
  private let burst: Double
  private var tokens: Double
  private var at: Double

  init(bytesPerSecond: Double, now: Double) {
    rate = bytesPerSecond * Self.share
    burst = max(bytesPerSecond * Self.burstSeconds, Double(ConnectRelay.recordLimit))
    tokens = burst
    at = now
  }

  mutating func take(_ size: Int, now: Double) -> Double {
    tokens = min(burst, tokens + max(0, now - at) * rate) - Double(size)
    at = now
    return tokens >= 0 ? 0 : -tokens / rate
  }
}

/// Keeps this iPhone below the service's 120 offers an hour. The service counts
/// in fixed hours and refuses everything after the last one, for up to an hour.
/// A bad network or many short visits to the app would get there. So a burst is
/// free, and after it a new connection waits a little: at most 60 + 50 in any hour.
/// iOS ends the app at any time and the service goes on counting, so it is saved.
struct OfferBudget {
  private struct Saved: Codable {
    let left: Double
    let at: Date
  }
  static let burst = 60.0, perHour = 50.0
  private var left = burst
  private var at: Double

  /// `now` starts again with the app. Only `date` can tell how long the app was gone.
  init(now: Double, saved: Data?, date: Date) {
    at = now
    guard let saved, let last = try? JSONDecoder().decode(Saved.self, from: saved) else { return }
    left = min(Self.burst, last.left + max(0, date.timeIntervalSince(last.at)) * Self.perHour / 3600)
  }
  func saved(date: Date) throws -> Data { try JSONEncoder().encode(Saved(left: left, at: date)) }

  mutating func ready(now: Double) -> Bool {
    left = min(Self.burst, left + max(0, now - at) * Self.perHour / 3600)
    at = now
    return left >= 1
  }
  mutating func spend() { left -= 1 }
  /// The service never counted it.
  mutating func restore() { left = min(Self.burst, left + 1) }
}

/// Refuses redirects: a proof and a token are for one address.
private final class Straight: NSObject, URLSessionWebSocketDelegate {
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}

/// One session's socket. It carries PWF3 records once both devices are there.
///
/// A direct link can take over below the same records, in the way of
/// `packages/federation/src/pwf3-quic/record-pipe.ts`: the computer moves first
/// and sends one marker as its last frame here, and then this iPhone does the
/// same. The session goes on unchanged, so nothing is sent again. The socket
/// stays open, because only the service can say that a device was removed there.
@MainActor
final class ConnectRelay {
  /// What the page gets, in order.
  enum Item: Equatable {
    case record(Data)
    /// A setup message of one attempt at a direct link. Empty ends the attempt.
    case signal(Int, Data)
    /// The direct path in use now.
    case direct(String)
  }

  nonisolated static let recordLimit = 65559
  private static let keepalive = 30.0
  private static let marker = Data([1])
  /// After each failure. UDP that is blocked here stays blocked until the network changes.
  private static let waits = [1.0, 5, 20, 60, 300]
  /// Runs once, when this side is done with the session.
  var closed: (() -> Void)?
  private let socket: URLSessionWebSocketTask
  private var pace: RelayPace
  private var heard = true
  private var over: Error?
  private var pings: Task<Void, Never>?
  /// The link that carried records is gone, and the session with it.
  private var leaving = false
  private let started = clock.now

  private var items: [Item] = []
  private var reader: CheckedContinuation<Item, Error>?
  private var reading: Task<Void, Never>?

  private enum Way { case relay, marked, direct }
  private let direct: StartDirect?
  private let servers: Data
  private var link: DirectLink?
  private var attempt = 0, failures = 0
  private var trying: Task<Void, Never>?
  private var allowed = false, up: String?, asked = false, writing = false
  private var outbound = Way.relay, inbound = Way.relay
  private var sending: CheckedContinuation<Void, Error>?

  /// `servers`: the service's own, as JSON for the link.
  init(_ socket: URLSessionWebSocketTask, bytesPerSecond: Double, direct: StartDirect? = nil, servers: Data = Data("[]".utf8)) {
    self.socket = socket
    self.direct = direct
    self.servers = servers
    pace = RelayPace(bytesPerSecond: bytesPerSecond, now: 0)
    socket.maximumMessageSize = 131072
    socket.resume()
  }

  /// Whether this build can look for a direct link at all.
  var offersDirect: Bool { direct != nil }

  /// Frames to an absent peer are dropped, so the page may not start before this.
  func ready(within seconds: Double) async throws {
    let deadline = Task { [weak self] in
      try await Task.sleep(for: .seconds(seconds))
      self?.finish(ConnectFailure.noAnswer)
    }
    defer { deadline.cancel() }
    try await withTaskCancellationHandler {
      // The computer speaks only after this iPhone has.
      guard try await read(untilPresent: true) == nil else { throw stop(.invalid) }
    } onCancel: { Task { @MainActor in self.finish(ConnectFailure.cancelled) } }
    if let over { throw over }
    pings = Task { [weak self] in
      while true {
        do { try await Task.sleep(for: .seconds(Self.keepalive)) } catch { return }
        guard let self, self.over == nil else { return }
        // A service that went silent could not say that a device was revoked.
        guard self.heard else { return self.finish(ConnectFailure.ended) }
        self.heard = false
        self.socket.send(.string("ping")) { _ in }
      }
    }
  }

  // MARK: Records

  /// The page sends one record at a time.
  func send(_ data: Data) async throws {
    if let over { throw over }
    guard !writing, sending == nil else { throw stop(.invalid) }
    if outbound == .direct {
      return try await withCheckedThrowingContinuation { done in
        sending = done
        if link?.send(data) != true { lost() }
      }
    }
    writing = true
    let wait = pace.take(data.count, now: (clock.now - started) / .seconds(1))
    if wait > 0 { try await Task.sleep(for: .seconds(wait)) }
    if let over { throw over }
    do { try await socket.send(.data(data)) } catch { throw over ?? error }
    writing = false
    move()
  }

  /// The page asks for one item at a time, which holds the computer back.
  func next() async throws -> Item {
    if !items.isEmpty { return items.removeFirst() }
    if let over { throw over }
    guard reader == nil else { throw stop(.invalid) }
    return try await withCheckedThrowingContinuation { done in
      reader = done
      pull()
    }
  }

  private func give(_ item: Item) {
    guard over == nil else { return }
    if let reader {
      self.reader = nil
      reader.resume(returning: item)
    } else { items.append(item) }
  }

  private func pull() {
    guard over == nil else { return }
    if inbound == .direct {
      if reader != nil, !asked, let link {
        asked = true
        link.read()
      }
    }
    // Once the records come another way, only an end can still arrive here.
    guard reading == nil, reader != nil || inbound != .relay else { return }
    reading = Task { [weak self] in
      guard let self else { return }
      let data: Data
      do { data = try await self.read(untilPresent: false)! } catch { return self.finish(error) }
      self.reading = nil
      if data == Self.marker, self.inbound == .relay {
        // Its records go on over a link that this side does not have any more.
        guard self.link != nil else { return self.finish(ConnectFailure.ended) }
        self.inbound = .marked
        self.settle()
      } else if data.count <= Self.marker.count || self.inbound != .relay { return self.finish(ConnectFailure.invalid) }
      else { self.give(.record(data)) }
      self.pull()
    }
  }

  private func read(untilPresent: Bool) async throws -> Data? {
    while true {
      let message: URLSessionWebSocketTask.Message
      do { message = try await socket.receive() } catch {
        if let over { throw over }
        // 4401 to 4429 are the service's own reasons. Anything else is the network.
        let known = socket.closeCode != .invalid
        let why: Error = known ? ConnectFailure.ended : error
        finish(why)
        throw why
      }
      if let over { throw over }
      heard = true
      switch message {
      case .data(let data):
        // No record is this short. The relay cannot say why a peer closed, so the peer does.
        if data.count == 2 { throw stop(data[data.startIndex] == 2 && data[data.startIndex + 1] == 3 ? .removed : .ended) }
        guard data.count <= Self.recordLimit else { throw stop(.invalid) }
        return data
      case .string(let text):
        if text == "pong" { continue }
        guard let event = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { throw stop(.invalid) }
        switch event["type"] as? String {
        case "ended": throw stop(event["reason"] as? String == "limit" ? .limit : .ended)
        case "peer":
          let present = event["present"] as? Bool == true
          if untilPresent && present { return nil }
          if !untilPresent && !present { throw stop(.ended) }
        default: continue
        }
      @unknown default: throw stop(.invalid)
      }
    }
  }

  // MARK: The direct link

  /// The computer can do it too. The page says so once the session is proved.
  func allowDirect() {
    guard !allowed, direct != nil else { return }
    allowed = true
    again()
  }

  /// Another network can have what this one did not.
  func networkChanged() {
    failures = 0
    guard allowed, link == nil else { return }
    again()
  }

  func signal(_ from: Int, _ message: Data) {
    guard from == attempt, let link else { return }
    // The computer gave this attempt up.
    if message.isEmpty { lost() } else { link.signal(message) }
  }

  private func again() {
    guard over == nil, !leaving, let direct else { return }
    trying?.cancel()
    let wait = Self.waits[min(failures, Self.waits.count - 1)]
    trying = Task { [weak self] in
      do { try await Task.sleep(for: .seconds(wait)) } catch { return }
      guard let self, self.over == nil, self.link == nil else { return }
      self.attempt += 1
      let now = self.attempt
      self.link = direct(self.servers) { [weak self] event in
        guard let self, self.over == nil, self.attempt == now, self.link != nil else { return }
        self.handle(event)
      }
    }
  }

  private func handle(_ event: DirectEvent) {
    switch event {
    case .signal(let message): give(.signal(attempt, message))
    case .up(let path):
      up = path
      settle()
    case .path(let path):
      up = path
      if inbound == .direct { give(.direct(path)) }
    case .record(let data):
      asked = false
      give(.record(data))
      pull()
    case .sent:
      let done = sending
      sending = nil
      done?.resume()
    case .ended:
      give(.signal(attempt, Data()))
      lost()
    }
  }

  /// Harmless until a direction has moved. After that, records can be missing.
  private func lost() {
    link?.stop()
    link = nil
    up = nil
    if inbound != .relay || outbound != .relay {
      guard !leaving else { return }
      leaving = true
      // A computer that removes this iPhone ends both, and says why on the relay
      // alone. The page forgets what it has only when it hears that reason.
      pull()
      Task { [weak self] in
        try? await Task.sleep(for: .seconds(1))
        self?.finish(ConnectFailure.ended)
      }
      return
    }
    failures += 1
    again()
  }

  /// The computer sent its last frame here, and the link is up.
  private func settle() {
    guard inbound == .marked, let up else { return }
    inbound = .direct
    give(.direct(up))
    pull()
    move()
  }

  /// Only between two records. The marker says that no other follows it here.
  private func move() {
    guard over == nil, !writing, outbound == .relay, inbound == .direct else { return }
    outbound = .direct
    socket.send(.data(Self.marker)) { _ in }
  }

  // MARK: The end

  private func stop(_ why: ConnectFailure) -> ConnectFailure {
    finish(why)
    return why
  }

  private func finish(_ why: Error) {
    guard over == nil else { return }
    over = why
    items = []
    trying?.cancel()
    link?.stop()
    link = nil
    reader?.resume(throwing: why)
    reader = nil
    sending?.resume(throwing: why)
    sending = nil
    // A close with a code that lands in the handshake can leave the connection open.
    if let pings {
      pings.cancel()
      socket.cancel(with: .normalClosure, reason: nil)
    } else { socket.cancel() }
    closed?()
    closed = nil
  }

  func close() { finish(ConnectFailure.cancelled) }
}

/// This iPhone's one account at the Connect service.
@MainActor
final class ConnectAccount {
  /// The Keychain on an iPhone. It throws while the iPhone is locked, which is not the same as empty.
  struct Store {
    let read: (String) throws -> Data?
    let write: (String, Data) throws -> Void
    let delete: (String) throws -> Void
  }
  private struct Login: Codable, Equatable {
    let origin: String
    let device: String
    let workspace: String
    var name: String
    let refresh: String
    let since: Date
    /// The service has this iPhone in its directory.
    var enrolled = false
  }
  /// One sign-in that waits for the browser.
  struct Request {
    let url: URL
    fileprivate let state: String
    fileprivate let verifier: String
  }

  static let client = "pwragent-ios", scheme = "com.pwrdrvr.pwragent.mobile", callback = scheme + ":/oauth/callback"
  private static let keyName = "connect.key", loginName = "connect.login", offersName = "connect.offers"
  private static let early = 60.0, offerSeconds = 20.0, bodyLimit = 1 << 20

  let origin: String
  private let store: Store
  private let web: URLSession
  private var access: (token: String, until: Date, login: Login)?
  private var refreshing: (login: Login, task: Task<String, Error>)?
  /// Where each computer was the last time, by its tag.
  private var places: [String: String] = [:]
  /// Server time minus this iPhone's.
  private var offset = 0.0
  private var quietUntil = clock.now
  private let started = clock.now
  /// One for all computers and views, and nothing resets it: the service counts them all.
  /// Absent until the first offer, as the store can still be locked before that.
  private var budget: OfferBudget?
  /// How to look for a direct link. Absent in a build without QUIC.
  var direct = Direct.start
  /// Told when a session of this account must not go on.
  var signedOut: (() -> Void)?

  init(origin: String, store: Store) {
    self.origin = origin
    self.store = store
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.timeoutIntervalForRequest = 15
    web = URLSession(configuration: config, delegate: Straight(), delegateQueue: .main)
  }

  // MARK: What is saved

  private func login() throws -> Login? {
    guard let data = try store.read(Self.loginName), let saved = try? JSONDecoder().decode(Login.self, from: data),
      // Its token must never leave for another service.
      saved.origin == origin else { return nil }
    return saved
  }

  private func key() throws -> Curve25519.Signing.PrivateKey? {
    try store.read(Self.keyName).flatMap { try? Curve25519.Signing.PrivateKey(rawRepresentation: $0) }
  }

  private static func thumbprint(_ key: Curve25519.Signing.PrivateKey) -> String {
    let x = base64url(key.publicKey.rawRepresentation)
    return base64url(SHA256.hash(data: Data(#"{"crv":"Ed25519","kty":"OKP","x":"\#(x)"}"#.utf8)))
  }

  /// The login and the key it belongs to.
  private func credentials() throws -> (Login, Curve25519.Signing.PrivateKey) {
    guard let login = try login(), let key = try key(), Self.thumbprint(key) == login.device else { throw ConnectFailure.signedOut }
    return (login, key)
  }

  /// What the page may know. The key and the tokens stay here.
  func status() throws -> String {
    var facts: [String: Any] = ["signedIn": false]
    if let (login, _) = try? credentials() {
      facts = ["signedIn": true, "workspace": login.name, "since": Int(login.since.timeIntervalSince1970 * 1000)]
    } else {
      // Locked is not signed out.
      _ = try store.read(Self.loginName)
    }
    return String(decoding: try JSONSerialization.data(withJSONObject: facts), as: UTF8.self)
  }

  private func forget(_ gone: Login? = nil) throws {
    if let gone, try login() != gone { return }
    try store.delete(Self.loginName)
    access = nil
    places = [:]
    signedOut?()
  }

  // MARK: Sign-in (RFC 8252, 7636, 9449)

  func begin() throws -> Request {
    let key: Curve25519.Signing.PrivateKey
    if let saved = try self.key() { key = saved } else {
      key = Curve25519.Signing.PrivateKey()
      try store.write(Self.keyName, key.rawRepresentation)
    }
    let state = random(32), verifier = random(48)
    var url = URLComponents(string: origin + "/oauth/authorize")!
    url.queryItems = [
      ("response_type", "code"), ("client_id", Self.client), ("redirect_uri", Self.callback), ("state", state), ("scope", "connect"),
      ("code_challenge", base64url(SHA256.hash(data: Data(verifier.utf8)))), ("code_challenge_method", "S256"),
      ("dpop_jkt", Self.thumbprint(key)),
    ].map { URLQueryItem(name: $0.0, value: $0.1) }
    guard let address = url.url else { throw ConnectFailure.invalid }
    return Request(url: address, state: state, verifier: verifier)
  }

  /// Exchanges what the browser came back with. True when a removed iPhone needs a new key, and with it one more try.
  func finish(_ request: Request, _ address: String) async throws -> Bool {
    guard address.hasPrefix(Self.callback + "?"), let query = URLComponents(string: address)?.queryItems,
      Set(query.map(\.name)).count == query.count else { throw ConnectFailure.invalid }
    let field = { (name: String) in query.first { $0.name == name }?.value }
    // RFC 9207: an answer from another server must not reach this token endpoint.
    guard field("state") == request.state, field("iss") == origin else { throw ConnectFailure.invalid }
    if field("error") == "access_denied" { throw ConnectFailure.denied }
    guard field("error") == nil, let code = field("code"), !code.isEmpty, let key = try key() else { throw ConnectFailure.invalid }
    let answer: [String: Any]
    do {
      answer = try await form("/oauth/token", ["grant_type": "authorization_code", "code": code, "redirect_uri": Self.callback,
        "code_verifier": request.verifier], key)
    } catch ConnectFailure.refused(_, "device_revoked") {
      // Someone removed this iPhone from the account. Its key is refused for good.
      try store.delete(Self.keyName)
      return true
    }
    let (login, token, until) = try tokens(answer, device: Self.thumbprint(key))
    if Task.isCancelled {
      _ = try? await form("/oauth/revoke", ["token": login.refresh], key)
      throw ConnectFailure.cancelled
    }
    if try self.login() != nil { try forget() }
    try store.write(Self.loginName, JSONEncoder().encode(login))
    access = (token, until, login)
    // It can also happen before the first connection.
    try? await enroll()
    return false
  }

  func signOut() async throws {
    let known = try? credentials()
    try forget()
    // Ends this iPhone's sessions there too. Without an answer they end by themselves.
    if let (login, key) = known { _ = try? await form("/oauth/revoke", ["token": login.refresh], key) }
  }

  private func tokens(_ answer: [String: Any], device: String, prior: Login? = nil) throws -> (Login, String, Date) {
    guard let access = answer["access_token"] as? String, !access.isEmpty, answer["product"] as? String == "pwragent",
      let refresh = answer["refresh_token"] as? String ?? prior?.refresh, !refresh.isEmpty,
      let life = answer["expires_in"] as? Double, life > 0, let workspace = answer["workspace"] as? [String: Any],
      let name = workspace["name"] as? String, let id = workspace["id"] as? String,
      // The ID becomes part of signed bytes that are split by lines.
      matches(id, "[0-9a-f]{32}") else { throw ConnectFailure.invalid }
    let login = Login(origin: origin, device: device, workspace: id, name: name, refresh: refresh,
      since: prior?.since ?? Date(), enrolled: prior?.enrolled ?? false)
    return (login, access, Date().addingTimeInterval(min(life, 86400)))
  }

  /// A current access token. Callers share one renewal. The refresh token stays
  /// the same, so an answer that is lost on a weak network costs nothing.
  private func token(_ login: Login, _ key: Curve25519.Signing.PrivateKey) async throws -> String {
    if let access, access.login.refresh == login.refresh, access.until.timeIntervalSinceNow > Self.early { return access.token }
    if let refreshing, refreshing.login.refresh == login.refresh { return try await refreshing.task.value }
    let task = Task<String, Error> { @MainActor in
      defer { if refreshing?.login.refresh == login.refresh { refreshing = nil } }
      let answer: [String: Any]
      do { answer = try await form("/oauth/token", ["grant_type": "refresh_token", "refresh_token": login.refresh], key) }
      catch ConnectFailure.refused(_, "invalid_grant") {
        // Only this answer says the login is gone. Outages do not.
        try forget(try self.login().flatMap { $0.refresh == login.refresh ? $0 : nil } ?? login)
        throw ConnectFailure.signedOut
      }
      let (next, token, until) = try tokens(answer, device: login.device, prior: login)
      // Someone signed out, or in again, while the answer was on its way.
      guard let saved = try self.login(), saved.refresh == login.refresh else { throw ConnectFailure.signedOut }
      guard next.workspace == login.workspace else { throw ConnectFailure.invalid }
      var kept = next
      kept.enrolled = saved.enrolled
      if kept != saved { try store.write(Self.loginName, JSONEncoder().encode(kept)) }
      access = (token, until, kept)
      return token
    }
    refreshing = (login, task)
    return try await task.value
  }

  // MARK: Requests

  private func proof(_ method: String, _ path: String, _ key: Curve25519.Signing.PrivateKey, token: String?) throws -> String {
    let encode = { (value: [String: Any]) in base64url(try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes])) }
    var claims: [String: Any] = ["htm": method, "htu": origin + path, "iat": Int(Date().timeIntervalSince1970 + offset), "jti": random(24)]
    if let token { claims["ath"] = base64url(SHA256.hash(data: Data(token.utf8))) }
    let header: [String: Any] = ["typ": "dpop+jwt", "alg": "EdDSA",
      "jwk": ["kty": "OKP", "crv": "Ed25519", "x": base64url(key.publicKey.rawRepresentation)]]
    let signed = try encode(header) + "." + encode(claims)
    return signed + "." + base64url(try key.signature(for: Data(signed.utf8)))
  }

  private func form(_ path: String, _ fields: [String: String], _ key: Curve25519.Signing.PrivateKey) async throws -> [String: Any] {
    var body = URLComponents()
    body.queryItems = (fields.merging(["client_id": Self.client]) { _, new in new }).map { URLQueryItem(name: $0.key, value: $0.value) }
    let data = Data((body.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B").utf8)
    do { return try await send("POST", path, key, token: nil, type: "application/x-www-form-urlencoded", body: data) }
    catch ConnectFailure.refused(_, "invalid_dpop_proof") where corrected() {
      return try await send("POST", path, key, token: nil, type: "application/x-www-form-urlencoded", body: data)
    }
  }

  private func call(_ method: String, _ path: String, _ value: [String: Any]? = nil) async throws -> [String: Any] {
    let body = try value.map { try JSONSerialization.data(withJSONObject: $0) }
    var clockTried = false, renewed = false
    while true {
      let (login, key) = try credentials()
      let token = try await token(login, key)
      do { return try await send(method, path, key, token: token, type: body == nil ? nil : "application/json", body: body) }
      catch ConnectFailure.refused(_, "invalid_dpop_proof") where !clockTried && corrected() { clockTried = true }
      catch ConnectFailure.refused(_, "invalid_token") where !renewed {
        renewed = true
        if access?.token == token { access = nil }
      } catch ConnectFailure.refused(_, "device_revoked") {
        try forget(login)
        try store.delete(Self.keyName)
        throw ConnectFailure.signedOut
      }
    }
  }

  /// What the service's clock said when it refused a proof.
  private var serverTime: Double?
  private func corrected() -> Bool {
    guard let serverTime else { return false }
    offset = serverTime - Date().timeIntervalSince1970
    self.serverTime = nil
    return true
  }

  private func send(_ method: String, _ path: String, _ key: Curve25519.Signing.PrivateKey, token: String?, type: String?, body: Data?) async throws -> [String: Any] {
    // The limit counts every request, so asking again early only prolongs it.
    guard clock.now >= quietUntil else { throw ConnectFailure.limit }
    var request = URLRequest(url: URL(string: origin + path)!)
    request.httpMethod = method
    request.httpBody = body
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    if let type { request.setValue(type, forHTTPHeaderField: "Content-Type") }
    request.setValue(try proof(method, path, key, token: token), forHTTPHeaderField: "DPoP")
    if let token { request.setValue("DPoP " + token, forHTTPHeaderField: "Authorization") }
    let (stream, response) = try await web.bytes(for: request)
    defer { stream.task.cancel() }
    guard let http = response as? HTTPURLResponse else { throw ConnectFailure.invalid }
    var data = Data()
    for try await byte in stream {
      guard data.count < Self.bodyLimit else { throw ConnectFailure.invalid }
      data.append(byte)
    }
    let answer = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    guard (200..<300).contains(http.statusCode) else {
      let code = answer?["error"] as? String ?? ""
      if code == "invalid_dpop_proof" { serverTime = (answer?["serverTime"] as? Double).map { $0 / 1000 } }
      if http.statusCode == 429 {
        let wait = http.value(forHTTPHeaderField: "Retry-After").flatMap(Double.init) ?? 60
        quietUntil = clock.now + .seconds(min(max(wait, 1), 3600))
        throw ConnectFailure.limit
      }
      throw ConnectFailure.refused(http.statusCode, matches(code, "[a-z_]{1,64}") ? code : "http_error")
    }
    if data.isEmpty { return [:] }
    guard let answer else { throw ConnectFailure.invalid }
    return answer
  }

  // MARK: A connection

  private func enroll() async throws {
    _ = try await call("PUT", "/v1/device", ["name": "iPhone", "platform": "ios", "roles": ["viewer"]])
    guard var saved = try login() else { return }
    saved.enrolled = true
    try store.write(Self.loginName, JSONEncoder().encode(saved))
  }

  /// The computer says in the directory which phone gateway it is. A hint only:
  /// the handshake checks the key. `packages/federation/src/pwr-connect/phone.ts` has the other half.
  nonisolated static func tag(gateway: Data) -> String {
    "phone." + hex(SHA256.hash(data: Data("pwragent-phone-gateway-v1\n".utf8) + gateway)).prefix(26)
  }

  private func find(_ tag: String) async throws -> String {
    guard let devices = try await call("GET", "/v1/devices")["devices"] as? [[String: Any]] else { throw ConnectFailure.invalid }
    let listed = devices.filter { ($0["capabilities"] as? [String])?.contains(tag) == true }
    guard !listed.isEmpty else { throw ConnectFailure.unlisted }
    let online = listed.filter { $0["online"] as? Bool == true }
    // A colleague's computer can say anything. The account's own comes first.
    guard let device = (online.first { $0["mine"] as? Bool == true } ?? online.first)?["deviceId"] as? String else { throw ConnectFailure.noComputer }
    places[tag] = device
    return device
  }

  /// The approved phone key vouches for this account's device, in the offer.
  private func offer(_ phone: Curve25519.Signing.PrivateKey, _ login: Login) throws -> [String] {
    let message = ["pwrconnect-identity-v1", origin, "pwragent", login.workspace, login.device, base64url(phone.publicKey.rawRepresentation)]
      .joined(separator: "\n")
    let text = Array(hex(try phone.signature(for: Data(message.utf8))))
    return ["phone"] + stride(from: 0, to: text.count, by: 26).enumerated().map { index, start in
      "v\(index)." + String(text[start..<min(start + 26, text.count)])
    }
  }

  /// The request that failed can not have left this iPhone.
  private static let unsent: Set<URLError.Code> = [.notConnectedToInternet, .dataNotAllowed, .internationalRoamingOff, .callIsActive,
    .cannotFindHost, .dnsLookupFailed, .cannotConnectToHost]

  /// Opens a relay to the computer whose key this iPhone pinned. `phone` is the key that it approved.
  func open(gateway: String, phone: Curve25519.Signing.PrivateKey) async throws -> ConnectRelay {
    guard let pinned = bytes(base64url: gateway), pinned.count == 32 else { throw ConnectFailure.invalid }
    let tag = Self.tag(gateway: pinned)
    guard try mayOffer() else { throw ConnectFailure.waiting }
    if !(try credentials().0.enrolled) { try await enroll() }
    let session = try await offered(tag, phone)
    guard let id = session["id"] as? String, matches(id, "[A-Za-z0-9_-]{1,128}") else { throw ConnectFailure.invalid }
    // Whatever goes wrong from here, the computer must not wait for this iPhone.
    let end = { [weak self] in _ = Task { @MainActor in _ = try? await self?.call("DELETE", "/v1/sessions/" + id) } }
    do {
      try Task.checkCancellation()
      try await accepted(session, id)
      let join = try await call("POST", "/v1/sessions/\(id)/join")
      guard let address = join["url"] as? String, let url = URL(string: address), let home = URL(string: origin),
        url.scheme == (home.scheme == "https" ? "wss" : "ws"), url.host == home.host, url.port == home.port, url.user == nil,
        let ticket = join["ticket"] as? String, matches(ticket, "[A-Za-z0-9._~-]{1,512}") else { throw ConnectFailure.invalid }
      guard let relay = join["relay"] as? [String: Any], let rate = relay["bytesPerSecond"] as? Double, rate > 0,
        let frame = relay["maxFrameBytes"] as? Int, frame >= ConnectRelay.recordLimit else { throw ConnectFailure.limit }
      try Task.checkCancellation()
      let socket = ConnectRelay(web.webSocketTask(with: url, protocols: ["pwrconnect.session.v1", "pwrconnect-ticket." + ticket]), bytesPerSecond: rate,
        direct: direct, servers: Self.stun(join["iceServers"]))
      do { try await socket.ready(within: Self.offerSeconds) } catch {
        socket.close()
        throw error
      }
      socket.closed = end
      return socket
    } catch {
      end()
      if Task.isCancelled { throw ConnectFailure.cancelled }
      // It may have moved to another installation that is online too. The next try asks the directory.
      if let why = error as? ConnectFailure, [.declined, .noAnswer].contains(why) { places[tag] = nil }
      // The offer is spent. It is not the same as a network that never let it out.
      throw error is URLError ? ConnectFailure.ended : error
    }
  }

  /// The service's servers that only tell this iPhone its own address. Where UDP
  /// needs a server to forward it, the relay already does that.
  private static func stun(_ value: Any?) -> Data {
    let urls = (value as? [[String: Any]] ?? []).flatMap { $0["urls"] as? [String] ?? ($0["urls"] as? String).map { [$0] } ?? [] }
      .filter { $0.hasPrefix("stun:") }
    return (try? JSONSerialization.data(withJSONObject: urls.isEmpty ? [] : [["urls": urls]])) ?? Data("[]".utf8)
  }

  private func mayOffer() throws -> Bool {
    let now = (clock.now - started) / .seconds(1)
    if budget == nil { budget = OfferBudget(now: now, saved: try store.read(Self.offersName), date: .now) }
    return budget!.ready(now: now)
  }
  /// Saved before the offer leaves, as the app can end while it waits for the answer.
  private func spendOffer() throws {
    budget?.spend()
    do { try saveOffers() } catch {
      budget?.restore()
      throw error
    }
  }
  private func restoreOffer() {
    budget?.restore()
    try? saveOffers()
  }
  private func saveOffers() throws {
    if let budget { try store.write(Self.offersName, budget.saved(date: .now)) }
  }

  private func offered(_ tag: String, _ phone: Curve25519.Signing.PrivateKey) async throws -> [String: Any] {
    var enrolled = false, known = places[tag]
    while true {
      let device: String
      if let place = known { device = place } else { device = try await find(tag) }
      let names = try offer(phone, try credentials().0)
      guard try mayOffer() else { throw ConnectFailure.waiting }
      try spendOffer()
      // Not cancelled half way: its answer names the session that has to end.
      let made = Task { @MainActor in try await call("POST", "/v1/sessions", ["targetDeviceId": device, "capabilities": names]) }
      do {
        let session = try await made.value
        guard (session["peer"] as? [String: Any])?["deviceId"] as? String == device else { throw ConnectFailure.invalid }
        return session
      } catch let error as URLError {
        guard Self.unsent.contains(error.code) else { throw ConnectFailure.noAnswer }
        restoreOffer()
        throw error
      } catch ConnectFailure.refused(_, "device_required") where !enrolled {
        restoreOffer()
        enrolled = true
        try await enroll()
      } catch ConnectFailure.refused(_, let code) where ["not_found", "device_offline"].contains(code) {
        restoreOffer()
        places[tag] = nil
        // It can have moved: another installation of the same computer.
        guard known != nil else { throw ConnectFailure.noComputer }
        known = nil
      }
    }
  }

  /// Asks until the computer has answered. This iPhone keeps no other connection to the service.
  private func accepted(_ first: [String: Any], _ id: String) async throws {
    let deadline = clock.now + .seconds(Self.offerSeconds)
    var session = first, wait = 0.15
    while true {
      switch session["state"] as? String {
      case "accepted":
        guard (session["granted"] as? [String])?.contains("phone") == true else { throw ConnectFailure.declined }
        return
      case "pending":
        guard clock.now < deadline else { throw ConnectFailure.noAnswer }
        try await Task.sleep(for: .seconds(wait))
        wait = min(wait * 1.6, 1.5)
        session = try await call("GET", "/v1/sessions/" + id)
      case "ended": throw session["endedReason"] as? String == "declined" ? ConnectFailure.declined : .ended
      default: throw ConnectFailure.invalid
      }
    }
  }
}
