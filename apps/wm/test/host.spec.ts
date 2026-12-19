import { describe, expect, test } from "vitest";
import { Effect, Fiber, Stream } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createFileConfigSource, resolveConfigPath, stripJsonc } from "../src/config-file.ts";
import { buildCommand, buildKeybindCommand, helpFor, parseArgs, USAGE } from "../src/cli-args.ts";
import { legacySketchybarSnapshot } from "../src/sketchybar.ts";
import {
  emptyObservationDocument,
  OBSERVATION_SCHEMA_VERSION,
  type ObservationDocument,
  type StateSnapshot,
} from "@paneform/layout";
import { createFileObservationStore, resolveObservationPath } from "../src/observation-file.ts";

describe("stripJsonc", () => {
  test("removes comments and trailing commas", () => {
    const jsonc = `{
      // line comment
      /* block
         comment */
      "gap": 8, // trailing comment
      "workspaces": ["a", "b",],
    }`;
    expect(JSON.parse(stripJsonc(jsonc))).toEqual({ gap: 8, workspaces: ["a", "b"] });
  });

  test("keeps comment-like content inside strings", () => {
    expect(JSON.parse(stripJsonc(`{ "url": "http://x//y" }`))).toEqual({ url: "http://x//y" });
  });
});

describe("SketchyBar compatibility", () => {
  test("groups workspaces by actual display state and preserves native display ids", () => {
    const snapshot = {
      health: "healthy",
      focusedWorkspace: "T",
      topology: [
        {
          id: "display:built-in",
          nativeId: "1",
          primary: true,
          frame: { x: 0, y: 0, width: 1512, height: 982 },
        },
        {
          id: "display:dell",
          nativeId: "4",
          primary: false,
          frame: { x: 1512, y: 0, width: 1920, height: 1080 },
        },
      ],
      windows: [
        {
          id: "w1",
          executablePath: "/Applications/Ghostty.app/Contents/MacOS/ghostty",
          // Hidden workspace T is parked with a one-point strip on the built-in display.
          frame: { x: -1511, y: 930, width: 1512, height: 950 },
        },
      ],
      workspaces: [
        {
          name: "1",
          members: [],
          floating: [],
          preferredDisplay: "display:built-in",
          visibleOnDisplay: null,
          pinnedDisplayOverride: null,
        },
        {
          name: "T",
          members: ["w1"],
          floating: [],
          preferredDisplay: "display:dell",
          visibleOnDisplay: null,
          pinnedDisplayOverride: "display:dell",
        },
      ],
    } as unknown as StateSnapshot;

    expect(legacySketchybarSnapshot(snapshot)).toMatchObject({
      focused_workspace_name: "T",
      displays: [
        {
          identifiers: { cg_direct_display_id: "1" },
          workspaces: [{ name: "1" }, { name: "T", windows: [{ app_name: "ghostty" }] }],
        },
        { identifiers: { cg_direct_display_id: "4" }, workspaces: [] },
      ],
    });
  });
});

describe("resolveConfigPath", () => {
  test("WM_CONFIG wins and fresh XDG or home paths use the Paneform namespace", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-config-path-"));

    expect(resolveConfigPath({ WM_CONFIG: "/tmp/a.jsonc", XDG_CONFIG_HOME: root })).toBe(
      "/tmp/a.jsonc",
    );
    expect(resolveConfigPath({ XDG_CONFIG_HOME: root })).toBe(
      path.join(root, "paneform/wm/config.jsonc"),
    );
    expect(resolveConfigPath({ HOME: root })).toBe(
      path.join(root, ".config/paneform/wm/config.jsonc"),
    );

    fs.rmSync(root, { recursive: true, force: true });
  });

  test("always uses the canonical path even when only a legacy config exists", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-config-path-"));
    const legacy = path.join(root, "wm/config.jsonc");
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, "{}\n");

    expect(resolveConfigPath({ XDG_CONFIG_HOME: root })).toBe(
      path.join(root, "paneform/wm/config.jsonc"),
    );

    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("createFileConfigSource", () => {
  test("load parses JSONC and changes() fires after debounce", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wm-config-"));
    const file = path.join(dir, "config.jsonc");
    fs.writeFileSync(file, '{ "gap": 8 }\n');
    const source = createFileConfigSource(file);

    const loaded = await Effect.runPromise(source.load());
    expect(loaded).toEqual({ gap: 8 });

    let changes = 0;
    const fiber = Effect.runFork(
      Stream.runForEach(Stream.take(source.changes(), 1), () => Effect.sync(() => changes++)),
    );
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(file, '{ "gap": 12 }\n');
    await new Promise((r) => setTimeout(r, 400));
    await Effect.runPromise(Fiber.await(fiber).pipe(Effect.orDie));
    expect(changes).toBe(1);
    expect(await Effect.runPromise(source.load())).toEqual({ gap: 12 });

    fs.rmSync(dir, { recursive: true, force: true });
  }, 5000);
});

describe("file observation store", () => {
  const documentWithMaximum = (maxWidth: number): ObservationDocument => ({
    schemaVersion: OBSERVATION_SCHEMA_VERSION,
    profiles: [
      {
        key: {
          application: "com.apple.systempreferences",
          role: "AXWindow",
          contextFingerprint: "display-a",
        },
        constraints: { maxWidth },
        sampleCount: 3,
        confidence: "learned",
        correctiveAttemptCount: 0,
        cooperative: false,
      },
    ],
    pending: [],
  });

  test("resolves WM_OBSERVATIONS, XDG state, and home paths", () => {
    expect(resolveObservationPath({ WM_OBSERVATIONS: "/tmp/custom.json" })).toBe(
      "/tmp/custom.json",
    );
    expect(resolveObservationPath({ XDG_STATE_HOME: "/state" })).toBe(
      "/state/wm/observations.json",
    );
    expect(resolveObservationPath({ HOME: "/home/test" })).toBe(
      "/home/test/.local/state/wm/observations.json",
    );
  });

  test("atomically round-trips observations and rejects stale revisions", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wm-observations-"));
    const file = path.join(directory, "observations.json");
    const store = createFileObservationStore(file);
    const initial = await Effect.runPromise(store.load());
    expect(initial.document).toEqual(emptyObservationDocument());

    const saved = await Effect.runPromise(store.save(initial.revision, documentWithMaximum(723)));
    expect((await Effect.runPromise(store.load())).document.profiles[0]?.constraints.maxWidth).toBe(
      723,
    );

    const conflict = await Effect.runPromise(
      Effect.result(store.save(initial.revision, documentWithMaximum(800))),
    );
    expect(conflict._tag).toBe("Failure");
    if (conflict._tag === "Failure") expect(conflict.failure.code).toBe("conflict");
    expect(saved.revision).not.toBe(initial.revision);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("emits externally replaced documents", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wm-observations-watch-"));
    const file = path.join(directory, "observations.json");
    const store = createFileObservationStore(file);
    const initial = await Effect.runPromise(store.load());
    const fiber = Effect.runFork(
      Stream.runCollect(Stream.take(store.changes(initial.revision), 1)),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    fs.writeFileSync(file, `${JSON.stringify(documentWithMaximum(723))}\n`, { mode: 0o600 });

    const changes = await Effect.runPromise(Fiber.join(fiber));
    expect(Array.from(changes)[0]?.document.profiles[0]?.constraints.maxWidth).toBe(723);
    fs.rmSync(directory, { recursive: true, force: true });
  }, 5000);

  test("closes the load-to-watch gap with an immediate catch-up read", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wm-observations-catchup-"));
    const file = path.join(directory, "observations.json");
    const store = createFileObservationStore(file);
    const initial = await Effect.runPromise(store.load());
    fs.writeFileSync(file, `${JSON.stringify(documentWithMaximum(723))}\n`, { mode: 0o600 });

    const changes = await Effect.runPromise(
      Stream.runCollect(Stream.take(store.changes(initial.revision), 1)),
    );

    expect(Array.from(changes)[0]?.document.profiles[0]?.constraints.maxWidth).toBe(723);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("ignores an invalid live replacement and keeps watching from the last good revision", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wm-observations-invalid-live-"));
    const file = path.join(directory, "observations.json");
    const store = createFileObservationStore(file);
    const initial = await Effect.runPromise(store.load());
    const valid = await Effect.runPromise(store.save(initial.revision, documentWithMaximum(723)));
    let changes = 0;
    const fiber = Effect.runFork(
      Stream.runForEach(store.changes(valid.revision), () => Effect.sync(() => (changes += 1))),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    fs.writeFileSync(file, "invalid\n", { mode: 0o600 });
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(changes).toBe(0);
    await Effect.runPromise(Fiber.interrupt(fiber));
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("rejects a save while another writer holds the store lock", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wm-observations-lock-"));
    const file = path.join(directory, "observations.json");
    const store = createFileObservationStore(file);
    const initial = await Effect.runPromise(store.load());
    fs.writeFileSync(`${file}.lock`, "other writer\n", { mode: 0o600 });

    const result = await Effect.runPromise(
      Effect.result(store.save(initial.revision, documentWithMaximum(723))),
    );

    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure.code).toBe("busy");
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("quarantines an invalid startup document instead of failing", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wm-observations-corrupt-"));
    const file = path.join(directory, "observations.json");
    fs.writeFileSync(file, "not json\n");

    const loaded = await Effect.runPromise(createFileObservationStore(file).load());

    expect(loaded.document).toEqual(emptyObservationDocument());
    expect(
      fs.readdirSync(directory).some((entry) => entry.startsWith("observations.json.corrupt-")),
    ).toBe(true);
    fs.rmSync(directory, { recursive: true, force: true });
  });
});

describe("parseArgs / buildCommand", () => {
  test("contextual help shares command and argument descriptions", () => {
    expect(helpFor(["window", "assign"])).toContain("The name of a workspace.");
    expect(helpFor(["window", "assign"])).toContain("window ID");
    expect(helpFor(["service", "start"])).toContain(
      "Start the window manager and manage the current desktop.",
    );
    expect(helpFor([])).toBe(USAGE);
    const nativeHelp = helpFor(["window", "assign", "--sidecar", "/tmp/wm"]);
    expect(nativeHelp).toContain("window assign");
    expect(nativeHelp).not.toContain("service start");
  });
  test("does not silently discard reserved-property flags", () => {
    expect(parseArgs(["retile", "--__proto__"]).command).toBeNull();
    expect(parseArgs(["workspace", "move-window", "A", "--__proto__"]).command).toBeNull();
  });
  test("human-friendly keybind actions map directly to engine commands", () => {
    expect(buildKeybindCommand("window assign S")).toEqual({
      type: "moveWindowToWorkspace",
      workspace: "S",
      follow: true,
    });
    expect(buildKeybindCommand("workspace focus S")).toEqual({
      type: "focusWorkspace",
      name: "S",
    });
    expect(buildKeybindCommand("pause --toggle")).toEqual({ type: "togglePause" });
    expect(buildKeybindCommand("not a command")).toBeNull();
  });
  test("--help short-circuits to usage", () => {
    const parsed = parseArgs(["--help"]);
    expect(parsed.help).toBe(true);
    expect(parsed.command).toBeNull();
    expect(USAGE).toContain("wm serve");
  });

  test("verbs map onto engine commands", () => {
    expect(buildCommand("state", [])).toEqual({ type: "getState" });
    expect(buildCommand("window", ["focus", "--window", "window:cg:1"])).toEqual({
      type: "focusWindow",
      windowId: "window:cg:1",
    });
    expect(buildCommand("window", ["move", "position", "10", "20", "--window", "w1"])).toEqual({
      type: "moveWindow",
      windowId: "w1",
      point: { x: 10, y: 20 },
    });
    expect(buildCommand("window", ["observe", "--window", "window:cg:1"])).toEqual({
      type: "getWindow",
      windowId: "window:cg:1",
    });
    expect(buildCommand("window", ["probe-limits", "window:cg:1"])).toBeNull();
    expect(
      buildCommand("window", ["frame", "set", "10", "20", "800", "600", "--window", "w1"]),
    ).toBeNull();
    expect(buildCommand("debug-frame", ["set", "w1", "10", "20", "0", "600"])).toBeNull();
    expect(buildCommand("debug-frame", ["set", "w1", "x", "20", "800", "600"])).toBeNull();
    expect(buildCommand("workspace", ["focus", "dev"])).toEqual({
      type: "focusWorkspace",
      name: "dev",
    });
    expect(buildCommand("config", ["reload", "full"])).toEqual({
      type: "reloadConfig",
      mode: "full",
    });
    expect(buildCommand("unknown-verb", [])).toBeNull();
    expect(buildCommand("float", [])).toBeNull(); // missing id
  });

  test("serve flag routes to daemon mode", () => {
    const parsed = parseArgs(["serve", "--port", "9999"]);
    expect(parsed.serve).toBe(true);
    expect(parsed.flags["port"]).toBe("9999");
    expect(parsed.command).toBeNull();
  });

  test("host flags do not alter command syntax", () => {
    expect(parseArgs(["state", "--url", "ws://127.0.0.1:17832"]).command).toEqual({
      type: "getState",
    });
    expect(parseArgs(["state", "--unknown"]).command).toBeNull();
  });
});

describe("skhd hotkey syntax parity (bean wm-pmys)", () => {
  test("`wm pause --toggle` maps to togglePause", () => {
    const parsed = parseArgs(["pause", "--toggle"]);
    expect(parsed.command).toEqual({ type: "togglePause" });
    expect(buildCommand("workspace", ["pause"], {})).toBeNull(); // requires --toggle
  });

  test("`wm window float --toggle` toggles via the floatWindow payload", () => {
    expect(parseArgs(["window", "float"]).command).toEqual({ type: "floatWindow" });
    expect(parseArgs(["window", "float", "--toggle"]).command).toEqual({
      type: "floatWindow",
      toggle: true,
    });
    expect(parseArgs(["window", "float", "--toggle", "--window", "w1"]).command).toEqual({
      type: "floatWindow",
      toggle: true,
      windowId: "w1",
    });
    expect(parseArgs(["window", "float", "--toggle=true"]).command).toBeNull();
  });

  test("`wm window assign NAME` assigns the FOCUSED window", () => {
    for (const name of ["1", "9", "A", "W"]) {
      expect(parseArgs(["window", "assign", name]).command).toEqual({
        type: "moveWindowToWorkspace",
        workspace: name,
        follow: true,
      });
    }
  });

  test("explicit target and no-follow are independent", () => {
    expect(
      parseArgs(["window", "assign", "dev", "--window", "win:7", "--no-follow"]).command,
    ).toEqual({
      type: "moveWindowToWorkspace",
      windowId: "win:7",
      workspace: "dev",
      follow: false,
    });
    expect(buildCommand("workspace", ["move-window"], {})).toBeNull();
  });

  test("`wm workspace move display next` maps to moveFocusedWorkspaceToNextDisplay", () => {
    expect(parseArgs(["workspace", "move", "display", "next"]).command).toEqual({
      type: "moveFocusedWorkspaceToNextDisplay",
    });
    expect(buildCommand("workspace", ["move", "prev"], {})).toBeNull();
    // The explicit display form is unaffected.
    expect(
      parseArgs(["workspace", "move", "display", "display:x", "--workspace", "dev"]).command,
    ).toEqual({
      type: "moveWorkspaceToDisplay",
      workspace: "dev",
      displayId: "display:x",
    });
  });

  test("workspace focus cannot fall through to workspace movement", () => {
    for (const name of ["T", "M", "1", "next", "move"]) {
      expect(parseArgs(["workspace", "focus", name]).command).toEqual({
        type: "focusWorkspace",
        name,
      });
    }
    expect(parseArgs(["workspace", "focus", "T", "next"]).command).toBeNull();
    expect(parseArgs(["workspace", "move", "T"]).command).toBeNull();
  });

  test("`wm window focus DIR` maps onto focusDirection for all four directions", () => {
    for (const direction of ["left", "right", "up", "down"] as const) {
      expect(buildCommand("window", ["focus", direction])).toEqual({
        type: "focusDirection",
        direction,
      });
      expect(parseArgs(["window", "focus", direction]).command).toEqual({
        type: "focusDirection",
        direction,
      });
    }
  });

  test("`wm window move DIR` maps onto moveDirection for all four directions", () => {
    for (const direction of ["left", "right", "up", "down"] as const) {
      expect(buildCommand("window", ["move", direction])).toEqual({
        type: "moveDirection",
        direction,
      });
      expect(parseArgs(["window", "move", direction]).command).toEqual({
        type: "moveDirection",
        direction,
      });
    }
  });

  test("malformed directional invocations return null", () => {
    expect(parseArgs(["window", "focus", "diagonal"]).command).toBeNull();
    expect(parseArgs(["window", "focus"]).command).toBeNull();
    expect(parseArgs(["window"]).command).toBeNull();
    expect(parseArgs(["window", "resize", "left"]).command).toBeNull();
    expect(buildCommand("window", ["focus", "LEFT"], {})).toBeNull(); // case-sensitive
  });

  test("excess arguments are rejected for every new form (exact arity)", () => {
    expect(parseArgs(["window", "focus", "left", "now"]).command).toBeNull();
    expect(parseArgs(["window", "move", "up", "down"]).command).toBeNull();
    expect(parseArgs(["workspace", "pause", "--toggle", "extra"]).command).toBeNull();
    expect(parseArgs(["workspace", "move", "next", "display:x"]).command).toBeNull();
    // Two positionals ARE the explicit ID form (arity-disambiguated); a third
    // positional is excess and rejected.
    expect(parseArgs(["workspace", "move-window", "win:1", "dev", "extra"]).command).toBeNull();
    // Valid forms still parse with identical tokens.
    expect(parseArgs(["window", "focus", "left"]).command).toEqual({
      type: "focusDirection",
      direction: "left",
    });
    expect(parseArgs(["window", "assign", "dev", "--window", "win:1"]).command).toEqual({
      type: "moveWindowToWorkspace",
      windowId: "win:1",
      workspace: "dev",
      follow: true,
    });
  });
});
