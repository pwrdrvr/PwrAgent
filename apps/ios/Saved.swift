import Foundation
import SQLite3

/// The threads and lists this iPhone keeps to show without a connection.
///
/// A cache, never the only copy of anything: the computer has every row. So a
/// file from another version, or one that SQLite calls damaged, is replaced by
/// an empty one. A file that iOS will not open yet, as while the iPhone is
/// locked, is an error and stays as it is.
///
/// The page decides what a row means. This side stores its text, bounds how
/// much there is and how old it gets, and deletes it. Values only ever reach
/// SQL as bound parameters.
final class Saved: @unchecked Sendable {
  enum Failure: Error { case invalid, damaged, sqlite(Int32) }

  struct Limits {
    var bytes = 64 * 1024 * 1024
    var threads = 200
    var age: TimeInterval = 30 * 24 * 3600
  }

  static let version: Int32 = 1
  private static let schema = """
    CREATE TABLE copies(pairing TEXT NOT NULL, key TEXT NOT NULL, meta TEXT NOT NULL,
      confirmed REAL NOT NULL, used REAL NOT NULL, bytes INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(pairing, key)) WITHOUT ROWID;
    CREATE TABLE rows(pairing TEXT NOT NULL, key TEXT NOT NULL, id TEXT NOT NULL,
      at INTEGER NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY(pairing, key, id),
      FOREIGN KEY(pairing, key) REFERENCES copies(pairing, key) ON DELETE CASCADE) WITHOUT ROWID;
    """

  private let folder: URL
  private let limits: Limits
  private let now: () -> TimeInterval
  private var db: OpaquePointer?
  // One queue keeps the page's order, and disk work off the main thread.
  private let queue = DispatchQueue(label: "com.pwrdrvr.pwragent.saved", qos: .userInitiated)

  init(folder: URL, limits: Limits = Limits(), now: @escaping () -> TimeInterval = { Date().timeIntervalSince1970 }) {
    self.folder = folder
    self.limits = limits
    self.now = now
  }

  deinit { sqlite3_close_v2(db) }

  func perform(_ input: [String: String], _ done: @escaping (Result<String, Error>) -> Void) {
    queue.async { done(Result { try self.handle(input) }) }
  }

  /// Let go of the file before iOS takes its key away.
  func close() {
    queue.async {
      sqlite3_close_v2(self.db)
      self.db = nil
    }
  }

  func handle(_ input: [String: String]) throws -> String {
    do { return try act(input) }
    catch Failure.damaged {
      try erase()
      return try act(input)
    }
  }

  private func act(_ input: [String: String]) throws -> String {
    switch input["saved"] {
    case "read": return try read(name(input["pairing"]), name(input["key"]))
    case "put": return try put(name(input["pairing"]), name(input["key"]), input["data"] ?? "")
    case "drop":
      let pairing = try name(input["pairing"])
      if let key = input["key"] { try run("DELETE FROM copies WHERE pairing=? AND key=?", [pairing, name(key)]) }
      else { try forget(pairing) }
      try scrub()
    case "forget":
      // Every pairing this iPhone ever had with one computer.
      guard let slot = input["slot"], UUID(uuidString: slot) != nil else { throw Failure.invalid }
      try run("DELETE FROM copies WHERE substr(pairing, 1, 37)=?", [slot + "."])
      try run("DELETE FROM copies WHERE pairing='app'", [])
      try scrub()
    case "keep":
      guard let kept = try JSONSerialization.jsonObject(with: Data((input["data"] ?? "").utf8)) as? [String]
      else { throw Failure.invalid }
      for pairing in try strings("SELECT DISTINCT pairing FROM copies")
      where !kept.contains(where: { pairing == $0 || pairing.hasPrefix($0 + ".") }) {
        try run("DELETE FROM copies WHERE pairing=?", [pairing])
      }
      try expire()
    case "size":
      let threads = try number("SELECT count(*) FROM copies WHERE pairing<>'app' AND key<>'list'")
      return "{\"bytes\":\(size),\"threads\":\(threads)}"
    case "clear": try erase()
    default: throw Failure.invalid
    }
    return ""
  }

  /// One pairing, with every computer that was read through it.
  private func forget(_ pairing: String) throws {
    try run("DELETE FROM copies WHERE pairing=? OR substr(pairing, 1, length(?)+1)=? || '.'", [pairing, pairing, pairing])
  }

  private func name(_ value: String?) throws -> String {
    guard let value, !value.isEmpty, value.utf8.count <= 2048 else { throw Failure.invalid }
    return value
  }

  private func read(_ pairing: String, _ key: String) throws -> String {
    try expire()
    var meta: String?
    try query("SELECT meta FROM copies WHERE pairing=? AND key=?", [pairing, key]) { meta = text($0, 0) }
    guard let meta else { return "" }
    var rows: [[Any]] = []
    try query("SELECT at, id, body FROM rows WHERE pairing=? AND key=? ORDER BY at", [pairing, key]) {
      rows.append([sqlite3_column_int64($0, 0), text($0, 1), text($0, 2)])
    }
    return String(decoding: try JSONSerialization.data(withJSONObject: ["meta": meta, "rows": rows]), as: UTF8.self)
  }

  /// One transaction for everything that changed, so a stop at any point
  /// leaves the copy from before or the one from after. Returns its row count.
  private func put(_ pairing: String, _ key: String, _ data: String) throws -> String {
    guard data.utf8.count <= 16 * 1024 * 1024,
      let change = try JSONSerialization.jsonObject(with: Data(data.utf8)) as? [String: Any],
      let meta = change["meta"] as? String, let at = change["at"] as? Double, let replace = change["replace"] as? Bool,
      let remove = change["remove"] as? [String], let rows = change["rows"] as? [[Any]] else { throw Failure.invalid }
    return try transaction {
      if replace { try run("DELETE FROM copies WHERE pairing=? AND key=?", [pairing, key]) }
      try run("""
        INSERT INTO copies(pairing, key, meta, confirmed, used) VALUES(?, ?, ?, ?, ?)
        ON CONFLICT DO UPDATE SET meta=excluded.meta, confirmed=excluded.confirmed, used=excluded.used
        """, [pairing, key, meta, at / 1000, now()])
      for id in remove { try run("DELETE FROM rows WHERE pairing=? AND key=? AND id=?", [pairing, key, id]) }
      for row in rows {
        guard row.count == 3, let at = row[0] as? Int64, let id = row[1] as? String, let body = row[2] as? String
        else { throw Failure.invalid }
        try run("INSERT INTO rows(pairing, key, id, at, body) VALUES(?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET at=excluded.at, body=excluded.body",
          [pairing, key, id, at, body])
      }
      try run("""
        UPDATE copies SET bytes=(SELECT coalesce(sum(length(CAST(body AS BLOB))), 0) FROM rows WHERE rows.pairing=copies.pairing AND rows.key=copies.key)
        WHERE pairing=? AND key=?
        """, [pairing, key])
      try evict(pairing, key)
      return String(try number("SELECT count(*) FROM rows WHERE pairing=? AND key=?", [pairing, key]))
    }
  }

  /// Drop the threads left longest ago until the rest fit. Never the one being written.
  private func evict(_ pairing: String, _ key: String) throws {
    let others = "FROM copies WHERE pairing<>'app' AND key<>'list' AND NOT (pairing=? AND key=?)"
    var (count, bytes) = (try number("SELECT count(*) FROM copies WHERE pairing<>'app' AND key<>'list'"),
      try number("SELECT coalesce(sum(bytes), 0) FROM copies"))
    guard count > limits.threads || bytes > limits.bytes else { return }
    var old: [(String, String, Int64)] = []
    try query("SELECT pairing, key, bytes " + others + " ORDER BY used", [pairing, key]) {
      old.append((text($0, 0), text($0, 1), sqlite3_column_int64($0, 2)))
    }
    for (pairing, key, size) in old where count > limits.threads || bytes > limits.bytes {
      try run("DELETE FROM copies WHERE pairing=? AND key=?", [pairing, key])
      (count, bytes) = (count - 1, bytes - size)
    }
  }

  private func expire() throws {
    let oldest = now() - limits.age
    guard try number("SELECT count(*) FROM copies WHERE confirmed<?", [oldest]) > 0 else { return }
    try run("DELETE FROM copies WHERE confirmed<?", [oldest])
    try scrub()
  }

  /// Deleted text must not stay readable in the write-ahead log.
  private func scrub() throws { try exec("PRAGMA wal_checkpoint(TRUNCATE)") }

  private var files: [URL] { ["", "-wal", "-shm"].map { folder.appendingPathComponent("saved.db" + $0) } }
  private var size: Int {
    files.reduce(0) { $0 + ((try? FileManager.default.attributesOfItem(atPath: $1.path)[.size] as? Int) ?? 0) }
  }

  private func erase() throws {
    sqlite3_close_v2(db)
    db = nil
    for file in files where FileManager.default.fileExists(atPath: file.path) { try FileManager.default.removeItem(at: file) }
  }

  // MARK: SQLite

  private func open() throws -> OpaquePointer {
    if let db { return db }
    var home = folder
    #if os(iOS)
    try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.complete])
    let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX | SQLITE_OPEN_FILEPROTECTION_COMPLETE
    #else
    try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX
    #endif
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try home.setResourceValues(values)
    var opened: OpaquePointer?
    let status = sqlite3_open_v2(files[0].path, &opened, flags, nil)
    guard status == SQLITE_OK, let opened else {
      sqlite3_close_v2(opened)
      throw failure(status)
    }
    db = opened
    do {
      try exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON")
      let found = Int32(try number("PRAGMA user_version"))
      if found == 0 { try exec("BEGIN IMMEDIATE; " + Self.schema + " PRAGMA user_version=\(Self.version); COMMIT") }
      // A later build adds its steps here. Any other version is not ours to read.
      else if found != Self.version { throw Failure.damaged }
    } catch {
      sqlite3_close_v2(db)
      db = nil
      throw error
    }
    return opened
  }

  private func failure(_ status: Int32) -> Failure {
    status & 0xff == SQLITE_CORRUPT || status & 0xff == SQLITE_NOTADB ? .damaged : .sqlite(status)
  }

  private func exec(_ sql: String) throws {
    let status = sqlite3_exec(try open(), sql, nil, nil, nil)
    if status != SQLITE_OK { throw failure(status) }
  }

  private func transaction<T>(_ body: () throws -> T) throws -> T {
    try exec("BEGIN IMMEDIATE")
    do {
      let result = try body()
      try exec("COMMIT")
      return result
    } catch {
      // A failed COMMIT can leave the transaction open.
      if let db, sqlite3_get_autocommit(db) == 0 { sqlite3_exec(db, "ROLLBACK", nil, nil, nil) }
      throw error
    }
  }

  private func query(_ sql: String, _ values: [Any] = [], _ each: (OpaquePointer) -> Void = { _ in }) throws {
    let db = try open()
    var statement: OpaquePointer?
    let prepared = sqlite3_prepare_v2(db, sql, -1, &statement, nil)
    guard prepared == SQLITE_OK, let statement else { throw failure(prepared) }
    defer { sqlite3_finalize(statement) }
    let copied = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    for (i, value) in values.enumerated() {
      let at = Int32(i + 1)
      switch value {
      case let value as String: sqlite3_bind_text(statement, at, value, Int32(value.utf8.count), copied)
      case let value as Int64: sqlite3_bind_int64(statement, at, value)
      case let value as Double: sqlite3_bind_double(statement, at, value)
      default: throw Failure.invalid
      }
    }
    while true {
      let status = sqlite3_step(statement)
      if status == SQLITE_DONE { return }
      guard status == SQLITE_ROW else { throw failure(status) }
      each(statement)
    }
  }

  private func run(_ sql: String, _ values: [Any]) throws { try query(sql, values) }

  private func number(_ sql: String, _ values: [Any] = []) throws -> Int64 {
    var result: Int64 = 0
    try query(sql, values) { result = sqlite3_column_int64($0, 0) }
    return result
  }

  private func strings(_ sql: String) throws -> [String] {
    var result: [String] = []
    try query(sql) { result.append(text($0, 0)) }
    return result
  }

  private func text(_ statement: OpaquePointer, _ column: Int32) -> String {
    guard let bytes = sqlite3_column_blob(statement, column) else { return "" }
    return String(decoding: UnsafeRawBufferPointer(start: bytes, count: Int(sqlite3_column_bytes(statement, column))), as: UTF8.self)
  }
}
