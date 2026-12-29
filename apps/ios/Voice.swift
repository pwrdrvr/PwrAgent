import AVFAudio
import CallKit
import UIKit
import WebKit

/// Lets the page use the microphone during one voice call, and closes it after.
/// The page asks first, and nothing it does later can open the microphone again.
@MainActor
final class VoiceAudio: NSObject, @preconcurrency CXCallObserverDelegate {
  private(set) var active = false
  private weak var view: WKWebView?
  private let calls = CXCallObserver()
  private var capture: NSKeyValueObservation?
  private var interruptions: NSObjectProtocol?
  private var routeChanges: NSObjectProtocol?
  private(set) var lastRoute: String?
  private var turn = 0

  func handle(_ action: String, in view: WKWebView) async -> String {
    switch action {
    case "begin": return await begin(view)
    case "end": end()
    case "latency": return active ? String(AVAudioSession.sharedInstance().outputLatency) : ""
    case "settings":
      if let url = URL(string: UIApplication.openSettingsURLString) { await UIApplication.shared.open(url) }
    default: return "invalid"
    }
    return ""
  }

  private func begin(_ view: WKWebView) async -> String {
    turn += 1
    lastRoute = nil
    let mine = turn
    guard await AVAudioApplication.requestRecordPermission() else { return "denied" }
    // The person can end the call while iOS asks.
    guard mine == turn else { return "ended" }
    active = true
    self.view = view
    // A phone that locks by itself cannot take a spoken yes.
    UIApplication.shared.isIdleTimerDisabled = true
    calls.setDelegate(self, queue: .main)
    interruptions = NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
      let began = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt).flatMap(AVAudioSession.InterruptionType.init) == .began
      MainActor.assumeIsolated { self?.tell("audio", began) }
    }
    // The page may capture only between begin and end, whatever went wrong in it.
    capture = view.observe(\.microphoneCaptureState) { [weak self] view, _ in
      MainActor.assumeIsolated {
        if self?.active != true, view.microphoneCaptureState != .none { view.setMicrophoneCaptureState(.none) }
        self?.sampleRoute()
      }
    }
    routeChanges = NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { self?.sampleRoute() }
    }
    // The observer only reports changes. A phone call may already have the sound.
    tellCalls()
    return "granted"
  }

  func end() {
    turn += 1
    active = false
    view?.setMicrophoneCaptureState(.none)
    UIApplication.shared.isIdleTimerDisabled = false
    calls.setDelegate(nil, queue: nil)
    if let interruptions { NotificationCenter.default.removeObserver(interruptions) }
    interruptions = nil
    if let routeChanges { NotificationCenter.default.removeObserver(routeChanges) }
    routeChanges = nil
  }

  /// The app's session during WebKit capture. This cannot identify the microphone WebKit used.
  private func sampleRoute() {
    guard active, view?.microphoneCaptureState == .active else { return }
    let route = AVAudioSession.sharedInstance().currentRoute
    func types(_ ports: [AVAudioSessionPortDescription]) -> String {
      ports.isEmpty ? "unknown" : ports.map { $0.portType.rawValue }.joined(separator: ", ")
    }
    lastRoute = "iOS session during capture (latest call, last observed): in \(types(route.inputs)), out \(types(route.outputs)). WebKit mic unverified."
  }

  func callObserver(_ observer: CXCallObserver, callChanged call: CXCall) { tellCalls() }

  private func tellCalls() {
    tell("phone", calls.calls.contains { !$0.hasEnded && ($0.hasConnected || $0.isOutgoing) })
  }

  /// `source` is one of two fixed words, so it needs no escaping.
  private func tell(_ source: String, _ interrupted: Bool) {
    guard active else { return }
    view?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('pwragent-audio', { detail: { source: '\(source)', interrupted: \(interrupted) } }))")
  }
}
