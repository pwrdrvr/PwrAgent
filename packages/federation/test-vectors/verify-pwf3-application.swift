// Standalone fixture reader, independent of the iOS TypeScript client.
// The subset below covers these examples, not general RPC dispatch.
import Foundation
import CoreFoundation

enum Failure: Int, Error {
  case protocolViolation = 0x101, unsupported = 0x102, denied = 0x202, invalid = 0x404
}

enum Value: Equatable {
  case uint(UInt64), flag(Bool), text(String), bytes([UInt8]), array([Value]), record([Int: Value])

  subscript(_ key: Int) -> Value? {
    if case let .record(fields) = self { return fields[key] }
    return nil
  }
}

func hex(_ text: String) throws -> [UInt8] {
  var bytes = [UInt8]()
  var rest = text[...]
  while !rest.isEmpty {
    let pair = rest.prefix(2)
    guard pair.count == 2, let byte = UInt8(pair, radix: 16) else { throw Failure.protocolViolation }
    bytes.append(byte)
    rest.removeFirst(2)
  }
  return bytes
}

struct Reader {
  var data: ArraySlice<UInt8>

  mutating func byte() throws -> UInt8 {
    guard let b = data.popFirst() else { throw Failure.protocolViolation }
    return b
  }

  mutating func read() throws -> Value {
    let initial = try byte()
    if initial == 245 || initial == 244 { return .flag(initial == 245) }
    let info = Int(initial & 31)
    guard info < 28 else { throw Failure.protocolViolation }
    var n = UInt64(info)
    if info >= 24 {
      n = 0
      for _ in 0..<(1 << (info - 24)) { n = (n << 8) | UInt64(try byte()) }
      guard n >= [24, 256, 65536, 4294967296][info - 24] else { throw Failure.protocolViolation }
    }
    if initial < 32 { return .uint(n) }
    guard n <= UInt64(data.count) else { throw Failure.protocolViolation }
    let count = Int(n)
    switch initial >> 5 {
    case 2, 3:
      let bytes = data.prefix(count)
      data.removeFirst(count)
      if initial >> 5 == 2 { return .bytes(Array(bytes)) }
      guard let s = String(bytes: bytes, encoding: .utf8) else { throw Failure.protocolViolation }
      return .text(s)
    case 4:
      var items = [Value]()
      for _ in 0..<count { items.append(try read()) }
      return .array(items)
    case 5:
      var fields = [Int: Value]()
      var last = 0
      for _ in 0..<count {
        guard case let .uint(number) = try read(), let key = Int(exactly: number), key > last else {
          throw Failure.protocolViolation
        }
        last = key
        fields[key] = try read()
      }
      return .record(fields)
    default: throw Failure.protocolViolation
    }
  }
}

// One-based field numbers. Dashes mark absent keys. Select by the complete
// set of names, never by JSON member order or a descriptor from the producer.
let layouts = [
  "version ephemeral nonce offeredFeatures offeredProfiles requestedScopes", "role receiveScopes",
  "collectionId scope - - anchor", "kind projection selector", "threadId backend",
  "kind collectionRev snapshot rangeRev baselineToken ops - totalHint",
  "kind collectionRev snapshot rangeRev - - nextCursor", "epoch seq",
  "thread viewOnly", "thread header snapshot", "threadId - - - - workspaceCount inline manifest",
  "thread limit beforeTurnId", "thread limit - gapCursor", "thread limit - - desktop",
  "turns - gapCursor snapshot", "turns - - snapshot", "turnId items gapAfterOffset", "turnId items",
  "itemId role content origin offset", "itemId role content origin offset entry",
  "tag owner requestId createdAtMs payloadHash target typedInput callerScope",
  "tag owner requestId createdAtMs payloadHash target typedInput",
  "tag owner requestId target callerScope", "tag owner requestId target",
  "requestId owner payloadHash state acceptedAtMs updatedAtMs expiresAtMs queueEntryId - - tag target snapshot",
  "input resources queuePolicy", "input - expectedTurnId fallback", "title expectedName",
  "repository pr", "expectedHead expectedBase strategy", "owner", "columns rows",
  "direction digest length name mediaType requestedLifetime purpose target",
  "direction purpose target selector", "kind thread", "kind projectKey", "path", "scope query limit",
  "ref", "transferId digest length name mediaType owner lifetime purpose",
  "subId topic scope resume", "subId current", "subId current reasonCode", "typedState snapshot",
  "subId baseSeq newSeq events - epoch", "dirId", "dirId path - - - gitFlags ahead behind branchCount commitCount gitRev",
  "tag selector", "threadId backend - durableFiles", "textIndex kinds",
  "input resources queuePolicy" + String(repeating: " -", count: 18) + " durableFiles",
  "epoch baseSeq newSeq upserts removes", "peerId displayName coreFeatures domainProfiles statusFlags desktop",
  "role status capabilities", "owner kind", "owner kind thread",
].map { $0.components(separatedBy: " ") }

func expected(_ object: Any) throws -> Value {
  if let s = object as? String { return .text(s) }
  if let n = object as? NSNumber {
    if CFGetTypeID(n) == CFBooleanGetTypeID() { return .flag(n.boolValue) }
    return .uint(n.uint64Value)
  }
  if let a = object as? [Any] { return .array(try a.map(expected)) }
  guard let fields = object as? [String: Any] else { throw Failure.invalid }
  if let s = fields["uint64"] as? String, let n = UInt64(s) { return .uint(n) }
  if let s = fields["bytes"] as? String { return .bytes(try hex(s)) }
  var result = [Int: Value]()
  if let pairs = fields["map"] as? [[Any]] {
    for pair in pairs { result[pair[0] as! Int] = try expected(pair[1]) }
  } else {
    guard let layout = layouts.first(where: { Set($0).subtracting(["-"]) == Set(fields.keys) }) else {
      throw Failure.invalid
    }
    for (index, name) in layout.enumerated() where name != "-" {
      result[index + 1] = try expected(fields[name]!)
    }
  }
  return .record(result)
}

// Exercise each negative rule against its valid control as well.
func check(_ v: Value, _ schema: String, _ context: [String: Any]) throws {
  switch schema {
  case "ClientInit":
    guard case let .uint(bits) = v[4], bits & 256 != 0 else { throw Failure.unsupported }
  case "SESSION_ROLE.client":
    guard case let .record(fields) = v, fields.count == 2, v[1] == .uint(1) else { throw Failure.invalid }
    guard v[2] == .uint(0) else { throw Failure.denied }
  case "collection.read.codex":
    guard v[2]?[1] == .text("exact") else { throw Failure.invalid }
  case "collection.Delta", "collection.Delta.zero":
    guard case let .uint(total) = v[8], total <= UInt32.max, v[6] == .array([.array([.uint(1), .uint(0)])])
      else { throw Failure.invalid }
  case "events.subscribe.ack":
    guard case .uint = v[2]?[1], case .uint = v[2]?[2] else { throw Failure.invalid }
  case "operator.batch":
    guard case let .array(events) = v[4] else { throw Failure.invalid }
    for event in events {
      guard case .text = event[1], case let .text(kind) = event[2],
        ["requests", "questions", "seen"].contains(kind) else { throw Failure.invalid }
    }
  case "command.dispatch.files":
    guard case let .array(kinds) = v[7]?[22]?[2] else { throw Failure.invalid }
    for value in kinds {
      guard case let .text(kind) = value, ["file", "sizedFile", "image", "namedImage"].contains(kind)
        else { throw Failure.invalid }
    }
  case "thread.describe":
    if let role = context["role"] as? Int, let grants = context["grants"] as? Int {
      guard role != 3, grants & 1 != 0 else { throw Failure.denied }
    }
  default: break
  }
}

func verify(_ test: [String: Any], negative: Bool) throws {
  let name = test["name"] as! String
  do {
    var reader = Reader(data: try hex(test["hex"] as! String)[...])
    let value = try reader.read()
    guard reader.data.isEmpty else { throw Failure.protocolViolation }
    let schema = (test["schema"] ?? test["method"] ?? name) as! String
    try check(value, schema, test)
    if negative { fatalError(name) }
    guard value == (try expected(test["expected"]!)) else { fatalError(name) }
  } catch let failure as Failure {
    guard negative, failure.rawValue == test["error"] as? Int else { fatalError("\(name) \(failure)") }
  }
}

let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
  .appendingPathComponent("../../shared/src/contracts/pwf3-golden-vectors.json")
let cases = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: [[String: Any]]]
for test in cases["positive"]! { try verify(test, negative: false) }
for test in cases["negative"]! { try verify(test, negative: true) }
print("Verified PWF3 application values", cases["positive"]!.count, cases["negative"]!.count)
