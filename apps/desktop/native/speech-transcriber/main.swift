import Foundation
import AVFoundation
import Speech

private let defaultSampleRate = 24_000
private let minSampleRate = 8_000
private let maxSampleRate = 48_000
private let stdinReadChunkBytes = 4_800 // 100 ms of 24 kHz mono Int16 PCM

private struct StatusResponse: Encodable {
  let speech: String
  let engine: String
  let locales: [String]
  let supportedLocales: [String]
}

private struct InstallResponse: Encodable {
  let status: String
  let locale: String
}

private struct StreamReadyEvent: Encodable {
  let kind = "ready"
  let locale: String
  let engine: String
}

private struct StreamFinalEvent: Encodable {
  let kind = "final"
  let text: String
}

private struct StreamVolatileEvent: Encodable {
  let kind = "volatile"
  let text: String
}

private struct StreamDoneEvent: Encodable {
  let kind = "done"
  let text: String
}

private struct StreamErrorEvent: Encodable {
  let kind = "error"
  let code: String
}

private let stdoutLock = NSLock()

private func writeLine<T: Encodable>(_ value: T) {
  guard var data = try? JSONEncoder().encode(value) else { return }
  data.append(0x0A)
  stdoutLock.lock()
  defer { stdoutLock.unlock() }
  try? FileHandle.standardOutput.write(contentsOf: data)
}

private func fail(_ code: String, asStreamEvent: Bool = false) -> Never {
  if asStreamEvent {
    writeLine(StreamErrorEvent(code: code))
  }
  try? FileHandle.standardError.write(contentsOf: Data((code + "\n").utf8))
  exit(1)
}

private func isValidLocaleIdentifier(_ value: String) -> Bool {
  guard !value.isEmpty, value.count <= 35 else { return false }
  return value.unicodeScalars.allSatisfy { scalar in
    let v = scalar.value
    return (v >= 0x30 && v <= 0x39) // 0-9
      || (v >= 0x41 && v <= 0x5A) // A-Z
      || (v >= 0x61 && v <= 0x7A) // a-z
      || v == 0x2D // -
      || v == 0x5F // _
  }
}

private func parseOptions(_ args: ArraySlice<String>) -> (locale: String?, rate: Int)? {
  var locale: String?
  var rate = defaultSampleRate
  var index = args.startIndex
  while index < args.endIndex {
    let flag = args[index]
    index = args.index(after: index)
    guard index < args.endIndex else { return nil }
    let value = args[index]
    index = args.index(after: index)
    switch flag {
    case "--locale":
      guard isValidLocaleIdentifier(value) else { return nil }
      locale = value
    case "--rate":
      guard let parsed = Int(value), (minSampleRate...maxSampleRate).contains(parsed) else {
        return nil
      }
      rate = parsed
    default:
      return nil
    }
  }
  return (locale, rate)
}

private func formatSegmentDelta(hasCommitted: Bool, piece: String) -> String {
  let trimmed = piece.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmed.isEmpty else { return "" }
  if !hasCommitted { return trimmed }
  if let first = trimmed.first, ",.!?;:)]}".contains(first) {
    return trimmed
  }
  return " " + trimmed
}

@available(macOS 26.0, *)
private func chooseLocale(
  preferred: String?,
  installed: [Locale],
  supportedMatch: (Locale) async -> Locale?
) async -> Locale? {
  guard !installed.isEmpty else { return nil }
  let requested = preferred.map(Locale.init(identifier:)) ?? Locale.current
  if let exact = await supportedMatch(requested),
     installed.contains(where: { $0.identifier == exact.identifier }) {
    return exact
  }
  if let reqLang = requested.language.languageCode?.identifier.lowercased(),
     let sameLang = installed.first(where: {
       $0.language.languageCode?.identifier.lowercased() == reqLang
     }) {
    return sameLang
  }
  if let enUS = installed.first(where: { $0.identifier == "en_US" || $0.identifier == "en-US" }) {
    return enUS
  }
  return installed.first
}

@available(macOS 26.0, *)
private func chooseSupportedLocale(
  preferred: String?,
  supported: [Locale],
  supportedMatch: (Locale) async -> Locale?
) async -> Locale? {
  guard !supported.isEmpty else { return nil }
  let requested = preferred.map(Locale.init(identifier:)) ?? Locale.current
  if let exact = await supportedMatch(requested) {
    return exact
  }
  if let reqLang = requested.language.languageCode?.identifier.lowercased(),
     let sameLang = supported.first(where: {
       $0.language.languageCode?.identifier.lowercased() == reqLang
     }) {
    return sameLang
  }
  if let enUS = supported.first(where: { $0.identifier == "en_US" || $0.identifier == "en-US" }) {
    return enUS
  }
  return supported.first
}

@available(macOS 26.0, *)
private enum ActiveEngine {
  case dictation(Locale)
  case speech(Locale)

  var name: String {
    switch self {
    case .dictation: return "dictation"
    case .speech: return "speech"
    }
  }

  var locale: Locale {
    switch self {
    case .dictation(let locale), .speech(let locale): return locale
    }
  }
}

@available(macOS 26.0, *)
private func resolveInstalledEngine(preferred: String?) async -> ActiveEngine? {
  // Prefer DictationTranscriber for interactive composer dictation (built-in punctuation
  // and volatile results). Fall back to SpeechTranscriber if dictation assets are absent
  // while SpeechTranscriber assets are installed.
  let dictationInstalled = await DictationTranscriber.installedLocales
  if let locale = await chooseLocale(
    preferred: preferred,
    installed: dictationInstalled,
    supportedMatch: { await DictationTranscriber.supportedLocale(equivalentTo: $0) }
  ) {
    return .dictation(locale)
  }
  if SpeechTranscriber.isAvailable {
    let speechInstalled = await SpeechTranscriber.installedLocales
    if let locale = await chooseLocale(
      preferred: preferred,
      installed: speechInstalled,
      supportedMatch: { await SpeechTranscriber.supportedLocale(equivalentTo: $0) }
    ) {
      return .speech(locale)
    }
  }
  return nil
}

@available(macOS 26.0, *)
private func runStatus() async {
  let dictationInstalled = await DictationTranscriber.installedLocales
  let dictationSupported = await DictationTranscriber.supportedLocales
  if !dictationInstalled.isEmpty {
    writeLine(StatusResponse(
      speech: "ready",
      engine: "dictation",
      locales: dictationInstalled.map(\.identifier).sorted(),
      supportedLocales: dictationSupported.map(\.identifier).sorted()
    ))
    return
  }
  if SpeechTranscriber.isAvailable {
    let speechInstalled = await SpeechTranscriber.installedLocales
    let speechSupported = await SpeechTranscriber.supportedLocales
    if !speechInstalled.isEmpty {
      writeLine(StatusResponse(
        speech: "ready",
        engine: "speech",
        locales: speechInstalled.map(\.identifier).sorted(),
        supportedLocales: speechSupported.map(\.identifier).sorted()
      ))
      return
    }
    if !dictationSupported.isEmpty || !speechSupported.isEmpty {
      let supported = (!dictationSupported.isEmpty ? dictationSupported : speechSupported)
        .map(\.identifier).sorted()
      writeLine(StatusResponse(
        speech: "assets-missing",
        engine: !dictationSupported.isEmpty ? "dictation" : "speech",
        locales: [],
        supportedLocales: supported
      ))
      return
    }
  } else if !dictationSupported.isEmpty {
    writeLine(StatusResponse(
      speech: "assets-missing",
      engine: "dictation",
      locales: [],
      supportedLocales: dictationSupported.map(\.identifier).sorted()
    ))
    return
  }
  writeLine(StatusResponse(
    speech: "unsupported",
    engine: "none",
    locales: [],
    supportedLocales: []
  ))
}

@available(macOS 26.0, *)
private func installModuleAssets(module: any SpeechModule, locale: Locale) async {
  do {
    let initialStatus = await AssetInventory.status(forModules: [module])
    if initialStatus == .installed {
      writeLine(InstallResponse(status: "already-installed", locale: locale.identifier))
      return
    }
    if initialStatus == .unsupported {
      fail("unsupported")
    }
    guard let request = try await AssetInventory.assetInstallationRequest(supporting: [module]) else {
      fail("failed")
    }
    try await request.downloadAndInstall()
    let finalStatus = await AssetInventory.status(forModules: [module])
    guard finalStatus == .installed else {
      fail("failed")
    }
    writeLine(InstallResponse(status: "installed", locale: locale.identifier))
  } catch {
    fail("failed")
  }
}

@available(macOS 26.0, *)
private func runInstallAssets(preferredLocale: String?) async {
  let dictationSupported = await DictationTranscriber.supportedLocales
  if let locale = await chooseSupportedLocale(
    preferred: preferredLocale,
    supported: dictationSupported,
    supportedMatch: { await DictationTranscriber.supportedLocale(equivalentTo: $0) }
  ) {
    let module = DictationTranscriber(
      locale: locale,
      contentHints: [.shortForm],
      transcriptionOptions: [.punctuation],
      reportingOptions: [.volatileResults, .frequentFinalization],
      attributeOptions: []
    )
    await installModuleAssets(module: module, locale: locale)
    return
  }
  if SpeechTranscriber.isAvailable {
    let speechSupported = await SpeechTranscriber.supportedLocales
    if let locale = await chooseSupportedLocale(
      preferred: preferredLocale,
      supported: speechSupported,
      supportedMatch: { await SpeechTranscriber.supportedLocale(equivalentTo: $0) }
    ) {
      let module = SpeechTranscriber(
        locale: locale,
        transcriptionOptions: [],
        reportingOptions: [.volatileResults, .fastResults],
        attributeOptions: []
      )
      await installModuleAssets(module: module, locale: locale)
      return
    }
  }
  fail("unsupported")
}

private func makeInputBuffer(from bytes: Data, format: AVAudioFormat) -> AVAudioPCMBuffer? {
  let frameCount = AVAudioFrameCount(bytes.count / 2)
  guard frameCount > 0,
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount),
        let channel = buffer.int16ChannelData else {
    return nil
  }
  buffer.frameLength = frameCount
  bytes.withUnsafeBytes { raw in
    if let base = raw.baseAddress {
      memcpy(channel[0], base, Int(frameCount) * 2)
    }
  }
  return buffer
}

private func convertBuffer(
  _ input: AVAudioPCMBuffer,
  converter: AVAudioConverter,
  targetFormat: AVAudioFormat
) -> AVAudioPCMBuffer? {
  let ratio = targetFormat.sampleRate / input.format.sampleRate
  let estimatedFrames = AVAudioFrameCount(ceil(Double(input.frameLength) * ratio)) + 64
  guard let output = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: estimatedFrames) else {
    return nil
  }
  var consumed = false
  var error: NSError?
  let status = converter.convert(to: output, error: &error) { _, outStatus in
    if consumed {
      outStatus.pointee = .noDataNow
      return nil
    }
    consumed = true
    outStatus.pointee = .haveData
    return input
  }
  guard error == nil, (status == .haveData || status == .inputRanDry), output.frameLength > 0 else {
    return nil
  }
  return output
}

@available(macOS 26.0, *)
private func runStream(preferredLocale: String?, sampleRate: Int) async {
  guard let engine = await resolveInstalledEngine(preferred: preferredLocale) else {
    let supported = await DictationTranscriber.supportedLocales
    let speechSupported = SpeechTranscriber.isAvailable ? await SpeechTranscriber.supportedLocales : []
    fail((!supported.isEmpty || !speechSupported.isEmpty) ? "assets-missing" : "unsupported", asStreamEvent: true)
  }

  guard let inputFormat = AVAudioFormat(
    commonFormat: .pcmFormatInt16,
    sampleRate: Double(sampleRate),
    channels: 1,
    interleaved: true
  ) else {
    fail("failed", asStreamEvent: true)
  }

  let (inputStream, continuation) = AsyncStream.makeStream(of: AnalyzerInput.self)

  do {
    let modules: [any SpeechModule]
    let dictationModule: DictationTranscriber?
    let speechModule: SpeechTranscriber?

    switch engine {
    case .dictation(let locale):
      let transcriber = DictationTranscriber(
        locale: locale,
        contentHints: [.shortForm],
        transcriptionOptions: [.punctuation],
        reportingOptions: [.volatileResults, .frequentFinalization],
        attributeOptions: []
      )
      dictationModule = transcriber
      speechModule = nil
      modules = [transcriber]
    case .speech(let locale):
      let transcriber = SpeechTranscriber(
        locale: locale,
        transcriptionOptions: [],
        reportingOptions: [.volatileResults, .fastResults],
        attributeOptions: []
      )
      dictationModule = nil
      speechModule = transcriber
      modules = [transcriber]
    }

    let targetFormat = await SpeechAnalyzer.bestAvailableAudioFormat(
      compatibleWith: modules,
      considering: inputFormat
    ) ?? inputFormat
    let needsConversion = targetFormat.commonFormat != inputFormat.commonFormat
      || targetFormat.sampleRate != inputFormat.sampleRate
      || targetFormat.channelCount != inputFormat.channelCount
      || targetFormat.isInterleaved != inputFormat.isInterleaved
    let converter = needsConversion ? AVAudioConverter(from: inputFormat, to: targetFormat) : nil
    if needsConversion && converter == nil {
      fail("failed", asStreamEvent: true)
    }

    let analyzer = SpeechAnalyzer(modules: modules)
    try await analyzer.prepareToAnalyze(in: targetFormat)

    let collectTask = Task { () -> String in
      var committed = ""
      var volatile = ""
      func handleResult(text: AttributedString, isFinal: Bool) {
        let delta = formatSegmentDelta(hasCommitted: !committed.isEmpty, piece: String(text.characters))
        if isFinal {
          if !delta.isEmpty {
            committed.append(delta)
            writeLine(StreamFinalEvent(text: delta))
          } else if !volatile.isEmpty {
            writeLine(StreamVolatileEvent(text: ""))
          }
          volatile = ""
        } else {
          volatile = delta
          writeLine(StreamVolatileEvent(text: delta))
        }
      }
      do {
        if let dictationModule {
          for try await result in dictationModule.results {
            handleResult(text: result.text, isFinal: result.isFinal)
          }
        } else if let speechModule {
          for try await result in speechModule.results {
            handleResult(text: result.text, isFinal: result.isFinal)
          }
        }
      } catch {
        // Propagate mid-session recognizer errors immediately instead of waiting for stdin EOF.
        continuation.finish()
        fail("failed", asStreamEvent: true)
      }
      if !volatile.isEmpty {
        committed.append(volatile)
      }
      return committed
    }

    try await analyzer.start(inputSequence: inputStream)
    writeLine(StreamReadyEvent(locale: engine.locale.identifier, engine: engine.name))

    // Read raw mono Int16 PCM from stdin on a background queue so Swift concurrency
    // threads are never blocked by synchronous pipe reads.
    await withCheckedContinuation { (readDone: CheckedContinuation<Void, Never>) in
      DispatchQueue.global(qos: .userInitiated).async {
        let stdin = FileHandle.standardInput
        var carry = Data()
        while true {
          let chunk: Data
          do {
            guard let read = try stdin.read(upToCount: stdinReadChunkBytes), !read.isEmpty else {
              break
            }
            chunk = read
          } catch {
            break
          }
          var working = carry.isEmpty ? chunk : (carry + chunk)
          if working.count % 2 == 1 {
            carry = Data([working.removeLast()])
          } else {
            carry.removeAll(keepingCapacity: true)
          }
          guard let pcm = makeInputBuffer(from: working, format: inputFormat) else {
            continue
          }
          if let converter {
            if let converted = convertBuffer(pcm, converter: converter, targetFormat: targetFormat) {
              continuation.yield(AnalyzerInput(buffer: converted))
            }
          } else {
            continuation.yield(AnalyzerInput(buffer: pcm))
          }
        }
        continuation.finish()
        readDone.resume()
      }
    }

    try await analyzer.finalizeAndFinishThroughEndOfInput()
    let finalText = await collectTask.value
    writeLine(StreamDoneEvent(text: finalText.trimmingCharacters(in: .whitespacesAndNewlines)))
  } catch {
    continuation.finish()
    fail("failed", asStreamEvent: true)
  }
}

let arguments = CommandLine.arguments
guard arguments.count >= 2 else {
  fail("invalid-command")
}
let command = arguments[1]
guard ["status", "stream", "install-assets"].contains(command) else {
  fail("invalid-command")
}
guard let options = parseOptions(arguments.dropFirst(2)) else {
  fail("invalid-request", asStreamEvent: command == "stream")
}

if #available(macOS 26.0, *) {
  switch command {
  case "status":
    await runStatus()
  case "install-assets":
    await runInstallAssets(preferredLocale: options.locale)
  case "stream":
    await runStream(preferredLocale: options.locale, sampleRate: options.rate)
  default:
    fail("invalid-command")
  }
} else {
  if command == "status" {
    writeLine(StatusResponse(
      speech: "needs-macos-26",
      engine: "none",
      locales: [],
      supportedLocales: []
    ))
  } else {
    fail("needs-macos-26", asStreamEvent: command == "stream")
  }
}
