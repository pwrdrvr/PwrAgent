import Foundation

// Runs Saved.swift on a Mac: one JSON call per input line, one JSON answer per output line.
// Arguments: folder, most threads, most bytes.
let arguments = CommandLine.arguments
var time = 0.0
var limits = Saved.Limits()
limits.threads = Int(arguments[2])!
limits.bytes = Int(arguments[3])!
let saved = Saved(folder: URL(fileURLWithPath: arguments[1]), limits: limits, now: { time })
while let line = readLine() {
  let call = try JSONSerialization.jsonObject(with: Data(line.utf8)) as! [String: String]
  if let now = call["now"] { time = Double(now)! }
  let answer: [String: String]
  do { answer = ["ok": try saved.handle(call)] } catch { answer = ["error": "\(error)"] }
  print(String(decoding: try JSONSerialization.data(withJSONObject: answer), as: UTF8.self))
}
