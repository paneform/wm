import AppKit
import CoreGraphics
import Foundation

/// Display inventory anchored on fresh Core Graphics display geometry, enriched
/// with AppKit screen snapshots only when their frames agree with CG. AppKit's
/// `NSScreen.screens` list can be stale or retain an entry for a transient
/// display ID reused by a different monitor, so `visibleFrame` and `backingScale`
/// are never trusted without validating the matching screen frame first.
/// Online-but-inactive displays (sleeping clamshell, mirrored-off) are
/// deliberately kept so topology reconciliation does not churn during sleep.
enum TopologySource {
  static func onlineDisplayList() -> [CGDirectDisplayID]? {
    var capacity: UInt32 = 8
    while true {
      var ids = [CGDirectDisplayID](repeating: 0, count: Int(capacity))
      var count: UInt32 = 0
      guard CGGetOnlineDisplayList(capacity, &ids, &count) == .success else { return nil }
      guard count > capacity else { return Array(ids.prefix(Int(count))) }
      capacity = count
    }
  }

  struct ScreenSnapshot {
    var displayID: CGDirectDisplayID
    var frame: CGRect
    var visibleFrame: CGRect
    var backingScale: CGFloat
  }

  struct CGDisplaySnapshot: Equatable, Sendable {
    var displayID: CGDirectDisplayID
    var id: String
    var frame: Rect
    var pixelWidth: Int
    var primary: Bool
  }

  @MainActor
  static func screenSnapshots() -> [CGDirectDisplayID: ScreenSnapshot] {
    var result: [CGDirectDisplayID: ScreenSnapshot] = [:]
    for screen in NSScreen.screens {
      guard
        let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
      else {
        continue
      }
      let displayID = number.uint32Value
      if result[displayID] == nil {
        result[displayID] = ScreenSnapshot(
          displayID: displayID,
          frame: screen.frame,
          visibleFrame: screen.visibleFrame,
          backingScale: screen.backingScaleFactor)
      }
    }
    return result
  }

  static func cgSnapshots(online: [CGDirectDisplayID]) -> [CGDisplaySnapshot] {
    online.map { displayID in
      let uuid = Self.uuidString(for: displayID)
      let id = uuid.map { "display:\($0.lowercased())" } ?? "display:\(displayID)"
      return CGDisplaySnapshot(
        displayID: displayID,
        id: id,
        frame: CoordinateConversion.cgBoundsToOS(CGDisplayBounds(displayID)),
        pixelWidth: Int(CGDisplayPixelsWide(displayID)),
        primary: CGDisplayIsMain(displayID) != 0)
    }
  }

  /// Builds the canonical display inventory from fresh Core Graphics records.
  /// AppKit enrichment is used only for a screen whose frame still matches the
  /// CG display; mismatches (monitor swap with reused numeric ID, resolution
  /// change, stale cached screen) fall back to the CG frame and pixel scale.
  static func displays(
    cgDisplays: [CGDisplaySnapshot],
    screens: [CGDirectDisplayID: ScreenSnapshot]
  ) -> TopologyValue {
    let tolerance = 1.0
    let displays = cgDisplays.map { display -> DisplayValue in
      let screen = screens[display.displayID].flatMap { screen -> ScreenSnapshot? in
        guard Self.screenMatchesDisplay(screen, frame: display.frame, tolerance: tolerance) else {
          return nil
        }
        return screen
      }
      let workArea: Rect
      if let screen {
        let candidate = CoordinateConversion.nsScreenRectToOS(
          screen.visibleFrame, displayNSFrame: screen.frame, displayOSFrame: display.frame)
        if Self.rect(candidate, isContainedIn: display.frame, tolerance: tolerance) {
          workArea = candidate
        } else {
          workArea = display.frame
        }
      } else {
        workArea = display.frame
      }
      let scale: Double
      if let screen {
        scale = Double(screen.backingScale)
      } else if display.pixelWidth > 0 && display.frame.width > 0 {
        scale = Double(display.pixelWidth) / display.frame.width
      } else {
        scale = 1
      }
      return DisplayValue(
        id: display.id,
        nativeId: String(display.displayID),
        frame: display.frame.frameValue,
        workArea: workArea.frameValue,
        scale: scale,
        primary: display.primary)
    }
    return TopologyValue(displays: Self.sorted(displays))
  }

  /// Convenience entry point backed by live Core Graphics calls.
  static func displays(
    online: [CGDirectDisplayID],
    screens: [CGDirectDisplayID: ScreenSnapshot]
  ) -> TopologyValue {
    displays(cgDisplays: cgSnapshots(online: online), screens: screens)
  }

  /// NSScreen frames are y-up while CG bounds are y-down; the vertical origin is
  /// not compared because canonical work-area y is anchored on the fresh CG
  /// frame. Horizontal position and dimensions must agree.
  static func screenMatchesDisplay(
    _ screen: ScreenSnapshot, frame: Rect, tolerance: Double = 1
  ) -> Bool {
    abs(Double(screen.frame.minX) - frame.x) <= tolerance
      && abs(Double(screen.frame.width) - frame.width) <= tolerance
      && abs(Double(screen.frame.height) - frame.height) <= tolerance
  }

  private static func rect(_ rect: Rect, isContainedIn container: Rect, tolerance: Double) -> Bool {
    rect.isUsable
      && rect.x >= container.x - tolerance
      && rect.y >= container.y - tolerance
      && rect.x + rect.width <= container.x + container.width + tolerance
      && rect.y + rect.height <= container.y + container.height + tolerance
  }

  /// Primary first, then x, y, id.
  static func sorted(_ displays: [DisplayValue]) -> [DisplayValue] {
    displays.sorted { lhs, rhs in
      if lhs.primary != rhs.primary { return lhs.primary }
      if lhs.frame.x != rhs.frame.x { return lhs.frame.x < rhs.frame.x }
      if lhs.frame.y != rhs.frame.y { return lhs.frame.y < rhs.frame.y }
      return lhs.id < rhs.id
    }
  }

  private static func uuidString(for displayID: CGDirectDisplayID) -> String? {
    guard let value = CGDisplayCreateUUIDFromDisplayID(displayID)?.takeRetainedValue() else {
      return nil
    }
    return CFUUIDCreateString(nil, value) as String?
  }
}
