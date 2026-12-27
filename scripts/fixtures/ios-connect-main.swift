import CryptoKit
import Foundation

// Runs Connect.swift on a Mac: one JSON call per input line, and for each one
// JSON answer with its number, in the order they finish. Argument: the service's origin.
// "store" shows what the Keychain would hold, for the test alone.
struct Locked: Error {}
@MainActor final class Items {
  var saved: [String: Data] = [:]
  var locked = false
}

@MainActor func run() async {
  let items = Items()
  let account = ConnectAccount(origin: CommandLine.arguments[1], store: .init(
    read: { if items.locked { throw Locked() }; return items.saved[$0] },
    write: { if items.locked { throw Locked() }; items.saved[$0] = $1 },
    delete: { if items.locked { throw Locked() }; items.saved[$0] = nil }))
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
      return "ready"
    case "send":
      try await relay(id).send(Data(base64Encoded: call["data"]!)!)
      return ""
    case "next": return try await relay(id).next().base64EncodedString()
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
