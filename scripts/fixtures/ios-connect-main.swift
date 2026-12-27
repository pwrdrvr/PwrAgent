import CryptoKit
import Foundation
import Network

// Runs Connect.swift on a Mac: one JSON call per input line, and for each one
// JSON answer with its number, in the order they finish. Arguments: the service's origin,
// and how to look for a direct link: nothing, "native", "stand-in" or "faults:" and their names.
// "store" shows what the Keychain would hold, for the test alone.
struct Locked: Error {}
@MainActor final class Items {
  var saved: [String: Data] = [:]
  var locked = false
}

/// The dialer's half of fixture-link.mjs: loopback TCP in place of QUIC.
/// `faults` names what goes wrong with each attempt, in order.
@MainActor final class StandIn: DirectLink {
  static var faults: [String] = []
  private let event: @MainActor (DirectEvent) -> Void
  private let fault: String?
  private var line: NWConnection?
  private var pinned = false, over = false, credit = 0, buffer = Data()

  init(_ servers: Data, _ event: @escaping @MainActor (DirectEvent) -> Void) {
    self.event = event
    fault = Self.faults.isEmpty ? nil : Self.faults.removeFirst()
    let pin = Data([1]) + Data((0..<32).map { _ in UInt8.random(in: 0...255) })
    later { $0.event(.signal(pin)) }
  }
  private func later(_ run: @escaping @MainActor (StandIn) -> Void) {
    DispatchQueue.main.async { MainActor.assumeIsolated { if !self.over { run(self) } } }
  }
  private func end(_ why: String) {
    guard !over else { return }
    line?.cancel()
    event(.ended(why))
    over = true
  }
  func signal(_ message: Data) {
    if message.first == 1 {
      pinned = true
      if fault == "no-path" { later { $0.end("no-path") } }
      return
    }
    guard pinned, fault != "silent", let start = try? JSONSerialization.jsonObject(with: message.dropFirst()) as? [String: Any],
      let port = start["port"] as? Int else { return }
    let line = NWConnection(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: UInt16(port))!, using: .tcp)
    self.line = line
    line.stateUpdateHandler = { state in
      MainActor.assumeIsolated {
        switch state {
        case .ready:
          line.send(content: Data([0]), completion: .idempotent)
          self.event(.up("direct-lan"))
          self.receive()
          if self.fault == "late" { DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { MainActor.assumeIsolated { self.end("path-lost") } } }
        case .failed: self.end("path-lost")
        default: break
        }
      }
    }
    line.start(queue: .main)
  }
  private func receive() {
    line?.receive(minimumIncompleteLength: 1, maximumLength: 30000) { data, _, done, error in
      MainActor.assumeIsolated {
        self.buffer += data ?? Data()
        self.deliver()
        if done || error != nil { self.end("peer") } else { self.receive() }
      }
    }
  }
  private func deliver() {
    while !over, credit > 0, buffer.count >= 4 {
      let size = buffer.prefix(4).reduce(0) { $0 << 8 | Int($1) }
      guard buffer.count >= 4 + size else { return }
      credit -= 1
      let record = Data(buffer.dropFirst(4).prefix(size))
      buffer = Data(buffer.dropFirst(4 + size))
      event(.record(record))
    }
  }
  func send(_ record: Data) -> Bool {
    guard let line, !over else { return false }
    let size = withUnsafeBytes(of: UInt32(record.count).bigEndian) { Data($0) }
    line.send(content: size + record, completion: .contentProcessed { error in
      MainActor.assumeIsolated { if !self.over { if error == nil { self.event(.sent) } else { self.end("peer") } } }
    })
    return true
  }
  func read() {
    credit += 1
    later { $0.deliver() }
  }
  func stop() {
    over = true
    line?.cancel()
  }
}

@MainActor func run() async {
  let items = Items()
  let account = ConnectAccount(origin: CommandLine.arguments[1], store: .init(
    read: { if items.locked { throw Locked() }; return items.saved[$0] },
    write: { if items.locked { throw Locked() }; items.saved[$0] = $1 },
    delete: { if items.locked { throw Locked() }; items.saved[$0] = nil }))
  let mode = CommandLine.arguments.count > 2 ? CommandLine.arguments[2] : ""
  if mode.isEmpty { account.direct = nil }
  else if mode != "native" { account.direct = { servers, event in StandIn(servers, event) } }
  if mode.hasPrefix("faults:") { StandIn.faults = mode.dropFirst(7).split(separator: ",").map(String.init) }
  var request: ConnectAccount.Request?
  var relays: [String: ConnectRelay] = [:]
  var opening: [String: Task<ConnectRelay, Error>] = [:]
  account.signedOut = {
    opening.values.forEach { $0.cancel() }
    relays.values.forEach { $0.close() }
  }
  // The page can still send or listen after it closed, as ConnectBridge.swift expects.
  @MainActor func relay(_ id: String) throws -> ConnectRelay {
    guard let relay = relays[id] else { throw ConnectFailure.cancelled }
    return relay
  }
  @MainActor func handle(_ call: [String: String]) async throws -> String {
    let id = call["id"] ?? ""
    switch call["do"] {
    case "begin":
      request = try account.begin()
      return request!.url.absoluteString
    case "finish": return try await account.finish(request!, call["url"]!) ? "again" : "done"
    case "status": return try account.status()
    case "signOut":
      try await account.signOut()
      return ""
    case "lock":
      items.locked = call["data"] == "yes"
      return ""
    case "store": return String(decoding: try JSONSerialization.data(withJSONObject: items.saved.mapValues { $0.base64EncodedString() }), as: UTF8.self)
    case "restore":
      let values = try JSONSerialization.jsonObject(with: Data(call["data"]!.utf8)) as! [String: String]
      items.saved = values.mapValues { Data(base64Encoded: $0)! }
      return ""
    case "tag": return ConnectAccount.tag(gateway: Data(base64Encoded: call["data"]!)!)
    case "open":
      let phone = try Curve25519.Signing.PrivateKey(rawRepresentation: Data(base64Encoded: call["phone"]!)!)
      let task = Task { @MainActor in try await account.open(gateway: call["key"]!, phone: phone) }
      opening[id] = task
      defer { opening[id] = nil }
      relays[id] = try await task.value
      return relays[id]!.offersDirect ? "ready:direct" : "ready"
    case "send":
      try await relay(id).send(Data(base64Encoded: call["data"]!)!)
      return ""
    case "next":
      switch try await relay(id).next() {
      case .record(let data): return data.base64EncodedString()
      case .signal(let attempt, let data): return "signal:\(attempt):" + data.base64EncodedString()
      case .direct(let path): return "direct:" + path
      }
    case "direct":
      try relay(id).allowDirect()
      return ""
    case "signal":
      relays[id]?.signal(Int(call["attempt"]!)!, Data(base64Encoded: call["data"]!)!)
      return ""
    case "network":
      relays[id]?.networkChanged()
      return ""
    case "close":
      opening[id]?.cancel()
      relays.removeValue(forKey: id)?.close()
      return ""
    case "pace":
      // Sizes and the milliseconds between them, for comparison with RelayPace in shared-relay.ts.
      let steps = try JSONSerialization.jsonObject(with: Data(call["data"]!.utf8)) as! [[Double]]
      var now = 0.0, pace = RelayPace(bytesPerSecond: Double(id)!, now: 0)
      let waits = steps.map { step in
        now += step[1] / 1000
        return pace.take(Int(step[0]), now: now) * 1000
      }
      return String(decoding: try JSONSerialization.data(withJSONObject: waits), as: UTF8.self)
    case "budget":
      // For each time in milliseconds, whether an offer may go out then. Below zero, iOS ended the app just before it.
      let times = try JSONSerialization.jsonObject(with: Data(call["data"]!.utf8)) as! [Double]
      var budget = OfferBudget(now: 0, saved: nil, date: Date(timeIntervalSince1970: 0)), saved: Data?, started = 0.0
      let answers = try times.map { time in
        let now = abs(time) / 1000, date = Date(timeIntervalSince1970: now)
        if time < 0 {
          started = now
          budget = OfferBudget(now: 0, saved: saved, date: date)
        }
        guard budget.ready(now: now - started) else { return false }
        budget.spend()
        saved = try budget.saved(date: date)
        return true
      }
      return String(decoding: try JSONSerialization.data(withJSONObject: answers), as: UTF8.self)
    default: throw Locked()
    }
  }
  do {
    for try await line in FileHandle.standardInput.bytes.lines {
      let call = try JSONSerialization.jsonObject(with: Data(line.utf8)) as! [String: String]
      Task { @MainActor in
        var answer = ["n": call["n"]!]
        do { answer["ok"] = try await handle(call) }
        catch let error as ConnectFailure { answer["error"] = error.word }
        catch let error as URLError { answer["error"] = "url:\(error.code.rawValue)" }
        catch { answer["error"] = "\(error)" }
        var bytes = try! JSONSerialization.data(withJSONObject: answer)
        bytes.append(10)
        FileHandle.standardOutput.write(bytes)
      }
    }
  } catch {}
}

await run()
