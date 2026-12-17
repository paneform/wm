import CoreGraphics
import Testing

@testable import wm_sidecar

@Suite struct TopologySourceTests {
  private let displayID: CGDirectDisplayID = 2

  @Test func rejectsStaleScreenWhenNewMonitorReusesNumericDisplayID() {
    let currentDisplay = TopologySource.CGDisplaySnapshot(
      displayID: displayID,
      id: "display:2d2c5925-01f2-453c-acbc-79140c2ad850",
      frame: Rect(x: -1742, y: -1440, width: 5120, height: 1440),
      pixelWidth: 5120,
      primary: false)
    let staleScreen = TopologySource.ScreenSnapshot(
      displayID: displayID,
      frame: CGRect(x: -1030, y: 0, width: 3440, height: 1440),
      visibleFrame: CGRect(x: -1030, y: 0, width: 3440, height: 1440),
      backingScale: 1)

    let topology = TopologySource.displays(
      cgDisplays: [currentDisplay], screens: [displayID: staleScreen])

    let display = topology.displays[0]
    #expect(display.id == "display:2d2c5925-01f2-453c-acbc-79140c2ad850")
    #expect(display.frame == FrameValue(x: -1742, y: -1440, width: 5120, height: 1440))
    #expect(display.workArea == display.frame)
    #expect(display.scale == 1)
  }

  @Test func detectsResolutionChangeOnSameDisplayWithStaleScreenSnapshot() {
    let currentDisplay = TopologySource.CGDisplaySnapshot(
      displayID: displayID,
      id: "display:2d2c5925-01f2-453c-acbc-79140c2ad850",
      frame: Rect(x: 0, y: 0, width: 3840, height: 1080),
      pixelWidth: 3840,
      primary: true)
    let staleScreen = TopologySource.ScreenSnapshot(
      displayID: displayID,
      frame: CGRect(x: 0, y: 0, width: 5120, height: 1440),
      visibleFrame: CGRect(x: 0, y: 0, width: 5120, height: 1440),
      backingScale: 1)

    let topology = TopologySource.displays(
      cgDisplays: [currentDisplay], screens: [displayID: staleScreen])

    let display = topology.displays[0]
    #expect(display.id == "display:2d2c5925-01f2-453c-acbc-79140c2ad850")
    #expect(display.frame == FrameValue(x: 0, y: 0, width: 3840, height: 1080))
    #expect(display.workArea == display.frame)
  }

  @Test func usesUpdatedScreenGeometryAfterResolutionChange() {
    let currentDisplay = TopologySource.CGDisplaySnapshot(
      displayID: displayID,
      id: "display:2d2c5925-01f2-453c-acbc-79140c2ad850",
      frame: Rect(x: -1920, y: 0, width: 1920, height: 1080),
      pixelWidth: 3840,
      primary: false)
    let updatedScreen = TopologySource.ScreenSnapshot(
      displayID: displayID,
      frame: CGRect(x: -1920, y: 0, width: 1920, height: 1080),
      visibleFrame: CGRect(x: -1920, y: 0, width: 1920, height: 1042),
      backingScale: 2)

    let topology = TopologySource.displays(
      cgDisplays: [currentDisplay], screens: [displayID: updatedScreen])

    let display = topology.displays[0]
    #expect(display.frame == FrameValue(x: -1920, y: 0, width: 1920, height: 1080))
    #expect(display.workArea == FrameValue(x: -1920, y: 38, width: 1920, height: 1042))
    #expect(display.scale == 2)
  }

  @Test func rejectsOutOfBoundsVisibleFrameFromMismatchedCache() {
    let currentDisplay = TopologySource.CGDisplaySnapshot(
      displayID: displayID,
      id: "display:2d2c5925-01f2-453c-acbc-79140c2ad850",
      frame: Rect(x: 0, y: 0, width: 3840, height: 1080),
      pixelWidth: 3840,
      primary: true)
    let screen = TopologySource.ScreenSnapshot(
      displayID: displayID,
      frame: CGRect(x: 0, y: 0, width: 3840, height: 1080),
      visibleFrame: CGRect(x: 0, y: 0, width: 5120, height: 1440),
      backingScale: 1)

    let topology = TopologySource.displays(
      cgDisplays: [currentDisplay], screens: [displayID: screen])

    #expect(topology.displays[0].workArea == topology.displays[0].frame)
  }
}
