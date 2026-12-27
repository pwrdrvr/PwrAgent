import Foundation
#if PWRAGENT_DIRECT
import PwrAgentLink
#endif

/// What happens on a direct link, in order.
enum DirectEvent: Equatable {
  /// A setup message for the computer. The encrypted session carries it.
  case signal(Data)
  /// The link is up on this side, over "direct-lan" or "direct-wan".
  case up(String)
  case path(String)
  case record(Data)
  /// The oldest record that was not confirmed is on its way.
  case sent
  /// The last event.
  case ended(String)
}

/// A UDP path straight to the computer, below one session's encrypted records.
/// It is trusted no more than the relay is.
@MainActor
protocol DirectLink: AnyObject {
  func signal(_ message: Data)
  /// False when it can take no record now.
  func send(_ record: Data) -> Bool
  /// Allows one more record to arrive.
  func read()
  /// Nothing happens after this.
  func stop()
}

typealias StartDirect = @MainActor (_ servers: Data, _ event: @escaping @MainActor (DirectEvent) -> Void) -> DirectLink

enum Direct {
  #if PWRAGENT_DIRECT
  static let start: StartDirect? = { NativeLink(servers: $0, event: $1) }
  #else
  /// This build has no QUIC in it. See "Direct connections" in README.md.
  static let start: StartDirect? = nil
  #endif
}

#if PWRAGENT_DIRECT
/// `link/src/lib.rs`, in this process.
@MainActor
private final class NativeLink: DirectLink {
  /// Lives until `stop` returns, which is as long as the library may call.
  private final class Listener: @unchecked Sendable {
    @MainActor var event: (@MainActor (DirectEvent) -> Void)?
  }
  private let listener = Listener()
  private var link: OpaquePointer?
  // For tests with both ends on one Mac, where some new UDP sockets get no traffic between its own addresses.
  #if PWRAGENT_LOOPBACK
  private static let loopback = true
  #else
  private static let loopback = false
  #endif

  init(servers: Data, event: @escaping @MainActor (DirectEvent) -> Void) {
    listener.event = event
    link = servers.withUnsafeBytes { bytes in
      pwr_link_start(bytes.bindMemory(to: UInt8.self).baseAddress, bytes.count, Self.loopback, Unmanaged.passUnretained(listener).toOpaque()) { context, kind, bytes, length in
        let listener = Unmanaged<Listener>.fromOpaque(context!).takeUnretainedValue()
        let data = bytes.map { Data(bytes: $0, count: length) } ?? Data()
        let event: DirectEvent
        switch Int(kind) {
        case Int(PWR_LINK_SIGNAL): event = .signal(data)
        case Int(PWR_LINK_UP): event = .up(String(decoding: data, as: UTF8.self))
        case Int(PWR_LINK_PATH): event = .path(String(decoding: data, as: UTF8.self))
        case Int(PWR_LINK_RECORD): event = .record(data)
        case Int(PWR_LINK_SENT): event = .sent
        default: event = .ended(String(decoding: data, as: UTF8.self))
        }
        // The main queue keeps their order. A Task for each would not.
        DispatchQueue.main.async { MainActor.assumeIsolated { listener.event?(event) } }
      }
    }
  }

  deinit { if let link { pwr_link_stop(link) } }

  func signal(_ message: Data) { if let link { message.withUnsafeBytes { pwr_link_signal(link, $0.bindMemory(to: UInt8.self).baseAddress, $0.count) } } }

  func send(_ record: Data) -> Bool {
    guard let link else { return false }
    return record.withUnsafeBytes { pwr_link_send(link, $0.bindMemory(to: UInt8.self).baseAddress, $0.count) }
  }

  func read() { if let link { pwr_link_read(link) } }

  func stop() {
    listener.event = nil
    if let link { pwr_link_stop(link) }
    link = nil
  }
}
#endif
