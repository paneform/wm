import AppKit
import Foundation

/// Serializes every stdout/stderr write; stdout carries protocol JSON only,
/// one object per line. Human logs go to stderr.
final class LineWriter: @unchecked Sendable {
  private let lock = NSLock()
  private let output: FileHandle
  private let errors: FileHandle

  init(output: FileHandle = .standardOutput, errors: FileHandle = .standardError) {
    self.output = output
    self.errors = errors
  }

  func write(line: String) {
    lock.lock()
    defer { lock.unlock() }
    output.write(Data((line + "\n").utf8))
  }

  func log(_ message: String) {
    lock.lock()
    defer { lock.unlock() }
    errors.write(Data((message + "\n").utf8))
  }
}

/// Request router and protocol lifecycle. stdin ops are dispatched as
/// concurrent tasks; results are correlated by reqId. Events flow once the
/// engine sends `subscribe`.
@MainActor
final class SidecarServer {
  private let input: FileHandle
  private let writer: LineWriter
  private lazy var inventory = InventoryService { [weak self] event in
    self?.forward(event)
  }
  private var subscribed = false
  private var inFlight = 0
  private var shutdownRequested = false
  private lazy var keyMonitor = KeyMonitor { [weak self] action in
    Task { @MainActor in self?.forward(.keybind(action: action)) }
  }

  init(input: FileHandle = .standardInput, writer: LineWriter = LineWriter()) {
    self.input = input
    self.writer = writer
  }

  func start() {
    // AppKit's NSScreen cache only updates when NSApplication exists.
    _ = NSApplication.shared
    if let line = Wire.encodeLine(
      ReadyMessage(
        version: Wire.version,
        accessibility: Permissions.accessibilityGranted,
        screenRecording: Permissions.screenRecordingGranted))
    {
      writer.write(line: line)
    }
    inventory.start()
    installSignalHandlers()
    startStdinReader()
  }

  // MARK: stdin

  private func startStdinReader() {
    let input = input
    let thread = Thread { [weak self] in
      var buffered = Data()
      while true {
        let chunk = input.availableData
        guard !chunk.isEmpty else { break }
        buffered.append(chunk)
        while let newline = buffered.firstIndex(of: 0x0A) {
          let line = String(decoding: buffered[..<newline], as: UTF8.self)
          buffered.removeSubrange(...newline)
          self?.receive(line: line)
        }
      }
      if !buffered.isEmpty { self?.receive(line: String(decoding: buffered, as: UTF8.self)) }
      Task { @MainActor in self?.stdinClosed() }
    }
    thread.name = "sidecar-stdin"
    thread.start()
  }

  nonisolated private func receive(line: String) {
    Task { @MainActor in self.handle(line: line) }
  }

  private func handle(line: String) {
    let trimmed = line.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty else { return }
    guard let request = Wire.decodeRequest(trimmed) else {
      writer.log("[wm-sidecar] unparseable request line")
      send(
        ErrorMessage(
          reqId: nil,
          error: .init(code: "invalid_request", detail: "request is not valid protocol JSON")))
      return
    }
    inFlight += 1
    Task { @MainActor in
      await self.dispatch(request)
      self.inFlight -= 1
      if self.shutdownRequested && self.inFlight == 0 { exit(0) }
    }
  }

  /// EOF on stdin: finish outstanding work, then exit cleanly.
  private func stdinClosed() {
    shutdownRequested = true
    if inFlight == 0 { exit(0) }
  }

  private func installSignalHandlers() {
    for name in [SIGTERM, SIGINT] {
      signal(name, SIG_IGN)
      let source = DispatchSource.makeSignalSource(signal: name, queue: .main)
      source.setEventHandler { exit(0) }
      source.resume()
    }
  }

  // MARK: Dispatch

  private func dispatch(_ request: RequestMessage) async {
    switch request.op {
    case "ping":
      send(ResultMessage(reqId: requestId(request), result: .pong(version: Wire.version)))

    case "permissionsStatus":
      send(ResultMessage(reqId: requestId(request), result: .permissions(Permissions.current)))

    case "requestPermissions":
      // TCC prompts MUST originate from this executable to be attributed
      // to wm-sidecar; both calls are idempotent when already granted.
      _ = Permissions.requestAccessibility()
      _ = Permissions.requestScreenRecording()
      send(ResultMessage(reqId: requestId(request), result: .permissions(Permissions.current)))

    case "openPermissionsSettings":
      guard let target = request.target else {
        return sendError(
          request, code: "invalid_request",
          detail: "openPermissionsSettings requires \"target\"")
      }
      guard Permissions.openSettings(target: target) else {
        return sendError(
          request, code: "invalid_request",
          detail: "unknown settings target \(target)")
      }
      send(ResultMessage(reqId: requestId(request), result: .opened))

    case "subscribe":
      subscribed = true
      send(ResultMessage(reqId: requestId(request), result: .subscribed))

    case "configureKeybinds":
      guard let keybinds = request.keybinds else {
        return sendError(
          request, code: "invalid_request", detail: "configureKeybinds requires keybinds")
      }
      do {
        try keyMonitor.configure(keybinds, alwaysSwallowing: request.alwaysSwallow ?? [])
        send(ResultMessage(reqId: requestId(request), result: .keybindsConfigured(keybinds.count)))
      } catch KeyMonitorError.permissionDenied {
        sendError(
          request, code: "permission",
          detail: "Input Monitoring permission is required for keybinds")
      } catch {
        sendError(request, code: "invalid_request", detail: String(describing: error))
      }

    case "setHotkeySwallowing":
      guard let swallow = request.swallow else {
        return sendError(
          request, code: "invalid_request", detail: "setHotkeySwallowing requires \"swallow\"")
      }
      keyMonitor.setHotkeySwallowing(swallow)
      send(ResultMessage(reqId: requestId(request), result: .hotkeySwallowing(swallow)))

    case "getTopology":
      if let topology = inventory.currentTopology() {
        send(ResultMessage(reqId: requestId(request), result: .topology(topology)))
      } else {
        sendError(request, code: "unavailable", detail: "topology not yet observed")
      }

    case "getWindows":
      guard let observation = inventory.currentInventory() else {
        return sendError(request, code: "unavailable", detail: "window observation is unavailable")
      }
      send(ResultMessage(reqId: requestId(request), result: .inventory(observation)))

    case "getWindow":
      guard let id = request.id else {
        return sendError(request, code: "invalid_request", detail: "getWindow requires \"id\"")
      }
      guard let meta = inventory.metadata(for: id) else {
        if inventory.observationUnavailable(for: id) {
          return sendError(
            request, code: "unavailable", detail: "window observation is unavailable")
        }
        return send(ResultMessage(reqId: requestId(request), result: .window(nil)))
      }
      send(
        ResultMessage(
          reqId: requestId(request),
          result: .window(inventory.liveObservation(for: meta))))

    case "inspectWindow":
      guard let id = request.id else {
        return sendError(request, code: "invalid_request", detail: "inspectWindow requires id")
      }
      send(
        ResultMessage(reqId: requestId(request), result: .inspection(inventory.inspectWindow(id))))

    case "inspectApplication":
      guard let pid = request.pid, pid > 0 else {
        return sendError(
          request, code: "invalid_request", detail: "inspectApplication requires a positive pid")
      }
      let diagnostics = WindowInspector.collect(
        windowId: nil, meta: nil, element: nil, resolutionError: nil, pid: pid)
      send(
        ResultMessage(
          reqId: requestId(request),
          result: .inspection(.init(window: nil, diagnostics: diagnostics))))

    case "setWindowFrame":
      await dispatchWrite(request)

    case "executeBatch":
      await dispatchBatch(request)

    case "focusWindow":
      guard let id = request.id else {
        return sendError(request, code: "invalid_request", detail: "focusWindow requires \"id\"")
      }
      inventory.refreshTopology()
      guard let meta = inventory.metadata(for: id) else {
        return sendError(request, code: "not_found", detail: "unknown window \(id)")
      }
      send(
        ResultMessage(
          reqId: requestId(request),
          result: .focus(
            await inventory.focus(meta: meta, expectedIdentity: request.expectedIdentity))))

    default:
      sendError(request, code: "invalid_request", detail: "unknown op \(request.op)")
    }
  }

  /// mode=frame does size→position→size bookends; position/size do a single
  /// component write against a merged target.
  private func dispatchWrite(_ request: RequestMessage) async {
    inventory.refreshTopology()
    guard let id = request.id else {
      return sendError(request, code: "invalid_request", detail: "setWindowFrame requires \"id\"")
    }
    guard let frameValue = request.frame else {
      return sendError(
        request, code: "invalid_request", detail: "setWindowFrame requires \"frame\"")
    }
    let mode = request.mode ?? "frame"
    guard ["frame", "position", "size"].contains(mode) else {
      return sendError(request, code: "invalid_request", detail: "invalid mode \(mode)")
    }
    guard let meta = inventory.metadata(for: id) else {
      return sendError(request, code: "not_found", detail: "unknown window \(id)")
    }
    FocusLatencyTrace.record("geometry_received", windowId: id)
    let components: [GeometryAdapter.Component] =
      mode == "position"
      ? [.position]
      : mode == "size" ? [.size] : [.size, .position, .size]
    var target = GeometryAdapter.componentTarget(
      Rect(frameValue), baseline: meta.frame, components: components)
    // Wall-clock duration for failure reports: a long failed write is stall
    // evidence; an instant one is a refusal.
    let durationClock = ContinuousClock()
    let durationStart = durationClock.now
    func elapsedMs() -> Double {
      let elapsed = durationClock.now - durationStart
      return Double(elapsed.components.seconds) * 1_000
        + Double(elapsed.components.attoseconds) / 1e15
    }
    // A write to an app whose AX messaging is currently stalled must never
    // read as clamp evidence downstream — report the stall fact alongside.
    func annotated(_ value: WriteValue) -> WriteValue {
      var value = value
      value.appStalled = inventory.isStalled(pid: meta.pid)
      return value
    }
    do {
      let write = try await inventory.write(
        meta: meta,
        requested: target,
        components: components,
        expectedIdentity: request.expectedIdentity)
      send(ResultMessage(reqId: requestId(request), result: .write(annotated(write))))
    } catch let error as AdapterError {
      if error != .stale {
        do {
          target = try inventory.mergedTarget(meta: meta) { baseline in
            baseline = GeometryAdapter.componentTarget(
              Rect(frameValue), baseline: baseline, components: components)
          }
          let settlement = try await inventory.settleAfterRejectedWrite(
            meta: meta, requested: target, expectedIdentity: request.expectedIdentity)
          return send(
            ResultMessage(
              reqId: requestId(request),
              result: .write(
                annotated(
                  WriteValue(
                    requested: target.frameValue,
                    observed: settlement.frame.frameValue,
                    stable: settlement.stable,
                    stableReads: settlement.stableReads,
                    errorKind: error.wireCode,
                    durationMs: elapsedMs())))))
        } catch let settlementError as AdapterError {
          let observed = inventory.currentObservedFrame(for: meta) ?? target
          return send(
            ResultMessage(
              reqId: requestId(request),
              result: .write(
                annotated(
                  WriteValue(
                    requested: target.frameValue,
                    observed: observed.frameValue,
                    stable: false,
                    errorKind: settlementError.wireCode,
                    durationMs: elapsedMs())))))
        } catch {}
      }
      let observed = inventory.currentObservedFrame(for: meta) ?? target
      send(
        ResultMessage(
          reqId: requestId(request),
          result: .write(
            annotated(
              WriteValue(
                requested: target.frameValue,
                observed: observed.frameValue,
                stable: false,
                errorKind: error.wireCode,
                durationMs: elapsedMs())))))
    } catch {
      let observed = inventory.currentObservedFrame(for: meta) ?? target
      send(
        ResultMessage(
          reqId: requestId(request),
          result: .write(
            annotated(
              WriteValue(
                requested: target.frameValue,
                observed: observed.frameValue,
                stable: false,
                errorKind: AdapterError.rejected.wireCode,
                durationMs: elapsedMs())))))
    }
  }

  /// Captures every target before mutation, then runs dependency waves.
  /// Same-window operations are serialized; independent windows overlap
  /// while AX settle sleeps suspend. Aggregate results are request ordered.
  private func dispatchBatch(_ request: RequestMessage) async {
    inventory.refreshTopology()
    guard let operations = request.operations else {
      return sendError(request, code: "invalid_request", detail: "executeBatch requires operations")
    }
    let metas = Dictionary(
      uniqueKeysWithValues: Set(operations.map(\.windowId)).compactMap {
        id in inventory.metadata(for: id).map { (id, $0) }
      })
    var pending = Set(operations.indices)
    var results: [Int: BatchOperationResultValue] = [:]
    while !pending.isEmpty {
      var windows = Set<String>()
      let ready = pending.sorted().filter { index in
        let operation = operations[index]
        guard
          (operation.dependsOn ?? []).allSatisfy({ dependency in
            results.values.contains(where: { $0.operationId == dependency })
          }), !windows.contains(operation.windowId)
        else { return false }
        windows.insert(operation.windowId)
        return true
      }
      guard !ready.isEmpty else {
        for index in pending {
          results[index] = batchFailure(
            operations[index], code: "rejected", detail: "cyclic or unknown dependency")
        }
        break
      }
      await withTaskGroup(of: (Int, BatchOperationResultValue).self) { group in
        for index in ready {
          let operation = operations[index]
          let meta = metas[operation.windowId]
          group.addTask {
            (index, await self.executeBatchOperation(operation, meta: meta))
          }
        }
        for await (index, result) in group { results[index] = result }
      }
      pending.subtract(ready)
    }
    let ordered = operations.indices.map { results[$0]! }
    send(
      ResultMessage(
        reqId: requestId(request),
        result: .batch(
          BatchResultValue(
            operations: ordered,
            completed: ordered.filter { $0.error == nil }.count,
            failed: ordered.filter { $0.error != nil }.count))))
  }

  private func executeBatchOperation(
    _ operation: BatchOperationValue,
    meta: WindowMeta?
  ) async -> BatchOperationResultValue {
    guard let meta else {
      return batchFailure(operation, code: "not_found", detail: "unknown window")
    }
    do {
      if operation.kind == "focus" {
        let focus = await inventory.focus(
          meta: meta, expectedIdentity: operation.expectedIdentity)
        return BatchOperationResultValue(
          operationId: operation.operationId,
          frontmostPid: focus.frontmostPid,
          focused: focus.focused,
          main: focus.main,
          error: focus.error)
      }
      guard operation.kind == "setFrame", let frame = operation.frame else {
        return batchFailure(operation, code: "invalid_request", detail: "invalid batch operation")
      }
      let write = try await inventory.write(
        meta: meta, requested: Rect(frame), components: [.size, .position, .size],
        expectedIdentity: operation.expectedIdentity)
      return BatchOperationResultValue(
        operationId: operation.operationId, requested: write.requested,
        observed: write.observed, stable: write.stable,
        stableReads: write.stableReads, error: nil)
    } catch let error as AdapterError {
      if operation.kind == "setFrame", let frame = operation.frame, error != .stale {
        do {
          let settlement = try await inventory.settleAfterRejectedWrite(
            meta: meta, requested: Rect(frame), expectedIdentity: operation.expectedIdentity)
          return BatchOperationResultValue(
            operationId: operation.operationId, requested: frame,
            observed: settlement.frame.frameValue, stable: settlement.stable,
            stableReads: settlement.stableReads,
            error: BatchErrorValue(
              code: error.wireCode,
              detail:
                "setFrame failed (\(error.wireCode)); observed=\(settlement.frame.frameValue); stable=\(settlement.stable); stableReads=\(settlement.stableReads)"
            ))
        } catch let settlementError as AdapterError {
          return batchFailure(
            operation, code: settlementError.wireCode,
            detail: "setFrame readback failed (\(settlementError.wireCode))")
        } catch {
          return batchFailure(operation, code: "rejected", detail: "setFrame readback failed")
        }
      }
      return batchFailure(
        operation, code: error.wireCode,
        detail: "\(operation.kind) failed (\(error.wireCode))")
    } catch {
      return batchFailure(operation, code: "rejected", detail: "batch operation failed")
    }
  }

  private func batchFailure(_ operation: BatchOperationValue, code: String, detail: String)
    -> BatchOperationResultValue
  {
    BatchOperationResultValue(
      operationId: operation.operationId, requested: operation.frame,
      observed: nil, stable: false, stableReads: 0,
      error: BatchErrorValue(code: code, detail: detail))
  }

  // MARK: Output

  fileprivate func forward(_ event: EventMessage) {
    guard subscribed else { return }
    if let line = Wire.encodeLine(event) { writer.write(line: line) }
  }

  private func send(_ message: ResultMessage) {
    guard let line = Wire.encodeLine(message) else { return }
    writer.write(line: line)
  }

  private func send(_ message: ErrorMessage) {
    guard let line = Wire.encodeLine(message) else { return }
    writer.write(line: line)
  }

  private func sendError(_ request: RequestMessage, code: String, detail: String?) {
    send(ErrorMessage(reqId: request.reqId, error: .init(code: code, detail: detail)))
  }

  private func requestId(_ request: RequestMessage) -> String {
    request.reqId ?? ""
  }
}
