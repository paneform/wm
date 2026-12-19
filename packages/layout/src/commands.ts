import { Effect, Schema } from "effect";
import { WindowDiagnostics, type WindowInspection } from "./window-inspection.js";
import type { Clock } from "./platform.js";
import { Direction } from "./direction.js";
import {
  Capabilities,
  DisplayObservation,
  Frame,
  WindowIdentity,
  WindowObservation,
} from "./schema.js";
import { EMPTY_TREE_LEAF } from "./constants.js";
import type { BspNode } from "./world.js";
import { tiledMembers } from "./layout/bsp.js";
import type { TransactionQueue, WorkUnit } from "./transactions.js";
import { classify, type WorkspaceMode, type World } from "./world.js";

// Command execution layer — docs/rewrite/engine-guide.md §Command execution
// layer + docs/rewrite/domain-schema.md §Wire protocol messages.
// CLI, WebSocket server and renderer ALL call this same layer.
// State/list queries return committed state. Explicit window observation may
// perform read-only platform I/O for privileged live diagnostics.

// ---------------------------------------------------------------------------
// Error codes (closed union per domain-schema.md)
// ---------------------------------------------------------------------------

export const CommandErrorCode = Schema.Literals([
  "invalid_request",
  "window_not_found",
  "workspace_not_found",
  "window_not_manageable",
  "window_not_controllable",
  "inventory_stale",
  "geometry_rejected",
  "geometry_verification_failed",
  "topology_unstable",
  "unresponsive",
  "paused",
  "queue_full",
  "timeout",
  "config_invalid",
  "internal_error",
]);
export type CommandErrorCode = typeof CommandErrorCode.Type;

export class CommandError extends Schema.TaggedError<CommandError>()("CommandError", {
  code: CommandErrorCode,
  message: Schema.String,
}) {}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const WorkspaceModeSchema = Schema.Literals(["bsp", "floating"]);

const PointStruct = Schema.Struct({ x: Schema.Finite, y: Schema.Finite });
const SizeStruct = Schema.Struct({ width: Schema.Finite, height: Schema.Finite });

export const Command = Schema.Union([
  Schema.Struct({ type: Schema.Literal("getState") }),
  Schema.Struct({ type: Schema.Literal("getWindows") }),
  Schema.Struct({
    type: Schema.Literal("getWindow"),
    windowId: Schema.optional(Schema.String),
    pid: Schema.optional(
      Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 2147483647 }))),
    ),
  }).pipe(
    Schema.check(
      Schema.makeFilter((command) => command.pid === undefined || command.windowId === undefined, {
        message: "observe accepts either a window ID or a PID, not both",
      }),
    ),
  ),
  Schema.Struct({ type: Schema.Literal("getDisplays") }),
  Schema.Struct({ type: Schema.Literal("getWorkspaces") }),
  Schema.Struct({ type: Schema.Literal("getTransaction"), id: Schema.String }),
  Schema.Struct({ type: Schema.Literal("probeWindowLimits"), windowId: Schema.String }),
  Schema.Struct({ type: Schema.Literal("focusWindow"), windowId: Schema.optional(Schema.String) }),
  Schema.Struct({
    type: Schema.Literal("setWindowFrame"),
    windowId: Schema.optional(Schema.String),
    frame: Frame,
    tolerance: Schema.optional(Schema.Finite),
  }),
  Schema.Struct({
    type: Schema.Literal("moveWindow"),
    windowId: Schema.optional(Schema.String),
    point: PointStruct,
  }),
  Schema.Struct({
    type: Schema.Literal("resizeWindow"),
    windowId: Schema.optional(Schema.String),
    size: SizeStruct,
  }),
  Schema.Struct({
    type: Schema.Literal("floatWindow"),
    windowId: Schema.optional(Schema.String),
    toggle: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({ type: Schema.Literal("tileWindow"), windowId: Schema.optional(Schema.String) }),
  Schema.Struct({ type: Schema.Literal("manageWindow"), windowId: Schema.optional(Schema.String) }),
  Schema.Struct({
    type: Schema.Literal("unmanageWindow"),
    windowId: Schema.optional(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("focusWorkspace"), name: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("moveWindowToWorkspace"),
    windowId: Schema.optional(Schema.String),
    workspace: Schema.String,
    follow: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("moveWorkspaceToDisplay"),
    workspace: Schema.optional(Schema.String),
    displayId: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("setWorkspaceMode"),
    workspace: Schema.optional(Schema.String),
    mode: WorkspaceModeSchema,
  }),
  Schema.Struct({ type: Schema.Literal("retile"), workspace: Schema.optional(Schema.String) }),
  Schema.Struct({ type: Schema.Literal("reconcile") }),
  Schema.Struct({ type: Schema.Literal("pause") }),
  Schema.Struct({ type: Schema.Literal("resume") }), // skhd hotkey parity (bean wm-pmys): focused/focused-relative mutations the
  // engine resolves against committed observations — the CLI only maps syntax.
  Schema.Struct({ type: Schema.Literal("togglePause") }),
  Schema.Struct({ type: Schema.Literal("moveFocusedWorkspaceToNextDisplay") }),
  Schema.Struct({ type: Schema.Literal("focusDirection"), direction: Direction }),
  Schema.Struct({ type: Schema.Literal("moveDirection"), direction: Direction }),
  Schema.Struct({ type: Schema.Literal("validateConfig") }),
  Schema.Struct({
    type: Schema.Literal("reloadConfig"),
    mode: Schema.optional(Schema.Literals(["delta", "full"])),
  }),
  Schema.Struct({
    type: Schema.Literal("subscribe"),
    topics: Schema.optional(Schema.Array(Schema.String)),
  }),
]);
export type Command = typeof Command.Type;

/** Idempotent intents safe to coalesce while pending share a receipt.
 * State-relative commands (togglePause, *Focused*, *Direction) are NEVER
 * coalescable: each press re-resolves the current focus/state, so collapsing
 * two pending presses would drop a toggle or a cycle step. floatWindow with
 * `toggle` is state-relative the same way; keep it out of this switch. */
export function coalesceKeyFor(command: Command): string | undefined {
  switch (command.type) {
    case "floatWindow":
      // Plain float is idempotent, but `toggle: true` shares the type and is
      // state-relative — coalescing two pending toggles would drop a press.
      return undefined;
    case "focusWindow":
      return command.windowId === undefined ? undefined : `focus:${command.windowId}`;
    case "focusWorkspace":
      return `focusWs:${command.name}`;
    case "pause":
      return "pause";
    case "resume":
      return "resume";
    default:
      // Repeated geometry/move commands are NOT equivalent — they escalate.
      return undefined;
  }
}

/** Explicit read-only observation remains available during a paused investigation. */
export function isAllowedWhenPaused(command: Command): boolean {
  return (
    command.type === "getWindow" || command.type === "resume" || command.type === "togglePause"
  );
}

// ---------------------------------------------------------------------------
// Results & snapshots
// ---------------------------------------------------------------------------

export const ManagedWindowSnapshot = Schema.Struct({
  ...WindowIdentity.fields,
  pid: Schema.Finite,
  bundleId: Schema.optional(Schema.String),
  executablePath: Schema.optional(Schema.String),
  classification: Schema.String,
  managed: Schema.Boolean,
  workspace: Schema.NullOr(Schema.String),
  floating: Schema.Boolean,
  parked: Schema.Boolean,
  frame: Frame,
  capabilities: Capabilities,
});
export interface ManagedWindowSnapshot extends Schema.Schema.Type<typeof ManagedWindowSnapshot> {}

interface ManagedWindowSnapshotBuilder {
  id: string;
  pid: number;
  bundleId?: string;
  executablePath?: string;
  title?: string;
  appName?: string;
  classification: string;
  managed: boolean;
  workspace: string | null;
  floating: boolean;
  parked: boolean;
  frame: typeof Frame.Type;
  capabilities: typeof Capabilities.Type;
}

export interface BspLeafSnapshot {
  readonly kind: "leaf";
  readonly windowId: string;
}

export interface BspSplitSnapshot {
  readonly kind: "split";
  readonly axis: "vertical" | "horizontal";
  readonly ratio: number;
  readonly first: BspTreeSnapshot;
  readonly second: BspTreeSnapshot;
}

export type BspTreeSnapshot = BspLeafSnapshot | BspSplitSnapshot;

export const BspTreeSnapshotSchema: Schema.Codec<BspTreeSnapshot> = Schema.suspend(() =>
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("leaf"),
      windowId: Schema.String,
    }),
    Schema.Struct({
      kind: Schema.Literal("split"),
      axis: Schema.Literals(["vertical", "horizontal"]),
      ratio: Schema.Finite,
      first: BspTreeSnapshotSchema,
      second: BspTreeSnapshotSchema,
    }),
  ]),
);

export const WorkspaceSnapshot = Schema.Struct({
  name: Schema.String,
  mode: WorkspaceModeSchema,
  members: Schema.Array(Schema.String),
  floating: Schema.Array(Schema.String),
  tree: BspTreeSnapshotSchema,
  visibleOnDisplay: Schema.NullOr(Schema.String),
  preferredDisplay: Schema.NullOr(Schema.String),
  pinnedDisplayOverride: Schema.NullOr(Schema.String),
  /** Most recently focused member; omitted when unknown (null). */
  lastFocusedMember: Schema.optional(Schema.NullOr(Schema.String)),
  windows: Schema.optional(Schema.Array(WindowIdentity)),
});
export interface WorkspaceSnapshot extends Schema.Schema.Type<typeof WorkspaceSnapshot> {}

interface WorkspaceSnapshotBuilder {
  name: string;
  mode: WorkspaceMode;
  members: readonly string[];
  floating: readonly string[];
  tree: BspTreeSnapshot;
  visibleOnDisplay: string | null;
  preferredDisplay: string | null;
  pinnedDisplayOverride: string | null;
  lastFocusedMember?: string | null;
  windows?: readonly WindowIdentity[];
}

export const PendingTransactionSnapshot = Schema.Struct({
  id: Schema.String,
  coalesceKey: Schema.NullOr(Schema.String),
  submittedAt: Schema.Finite,
});
export interface PendingTransactionSnapshot extends Schema.Schema.Type<
  typeof PendingTransactionSnapshot
> {}

export const HealthState = Schema.Literals(["healthy", "degraded", "recovering", "unhealthy"]);
export type HealthState = typeof HealthState.Type;

export const StateSnapshot = Schema.Struct({
  epoch: Schema.Finite,
  paused: Schema.Boolean,
  health: HealthState,
  focusedWorkspace: Schema.NullOr(Schema.String),
  /** Effective engine window focus (intent or observed); optional for wire compat. */
  focusedWindow: Schema.optional(Schema.NullOr(Schema.String)),
  topology: Schema.Array(DisplayObservation),
  windows: Schema.Array(ManagedWindowSnapshot),
  workspaces: Schema.Array(WorkspaceSnapshot),
  pendingTransactions: Schema.Array(PendingTransactionSnapshot),
});
export interface StateSnapshot extends Schema.Schema.Type<typeof StateSnapshot> {}

export const WindowListing = Schema.Struct({
  ...WindowObservation.fields,
  workspace: Schema.optional(Schema.NullOr(Schema.String)),
});
export interface WindowListing extends Schema.Schema.Type<typeof WindowListing> {}

export const CommandResult = Schema.Union([
  Schema.Struct({ type: Schema.Literal("state"), snapshot: StateSnapshot }),
  Schema.Struct({
    type: Schema.Literal("windows"),
    windows: Schema.Array(WindowListing),
    currentWorkspace: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal("window"),
    window: Schema.NullOr(WindowListing),
    diagnostics: Schema.optional(WindowDiagnostics),
    cachedWindow: Schema.optional(Schema.NullOr(WindowListing)),
    currentWorkspace: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({ type: Schema.Literal("displays"), displays: Schema.Array(DisplayObservation) }),
  Schema.Struct({
    type: Schema.Literal("workspaces"),
    workspaces: Schema.Array(WorkspaceSnapshot),
  }),
  Schema.Struct({
    type: Schema.Literal("transaction"),
    id: Schema.String,
    status: Schema.NullOr(Schema.String),
    appliedSteps: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("subscribed"),
    topics: Schema.Array(Schema.String),
    latestSeq: Schema.Finite,
  }),
  Schema.Struct({
    type: Schema.Literal("configChecked"),
    valid: Schema.Boolean,
    issues: Schema.Array(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("ok"), detail: Schema.optional(Schema.String) }),
  Schema.Struct({
    type: Schema.Literal("windowLimitsProbe"),
    windowId: Schema.String,
    identity: Schema.String,
    target: Schema.Union([
      Schema.Struct({
        mode: Schema.Literal("parked"),
        hostDisplayId: Schema.String,
        corner: Schema.Literals(["bottomLeft", "bottomRight", "topLeft", "topRight"]),
        retainedVisibility: Schema.Struct({ horizontal: Schema.Finite, vertical: Schema.Finite }),
        positionCorrection: Schema.Literals(["verified", "clamped"]),
      }),
    ]),
    phases: Schema.Struct({
      capability: Schema.Literal("verified"),
      parking: Schema.Literal("adoptedVerified"),
      minimumSize: Schema.Literal("verified"),
      maximumSize: Schema.Literal("verified"),
      restore: Schema.Literal("verifiedExact"),
    }),
    capability: Schema.Struct({
      source: Schema.Literal("parkedBehavioralProbe"),
      movable: Schema.Literal("supported"),
      resizable: Schema.Literal("supported"),
    }),
    positionDiagnostics: Schema.Array(
      Schema.Struct({
        sample: Schema.Literals([
          "capabilityWidth",
          "capabilityHeight",
          "minWidth",
          "minHeight",
          "maxWidth",
          "maxHeight",
        ]),
        correction: Schema.Literals(["verified", "clamped"]),
        requestedIdealPoint: Schema.Struct({ x: Schema.Finite, y: Schema.Finite }),
        observedPoint: Schema.Struct({ x: Schema.Finite, y: Schema.Finite }),
        idealRetainedVisibility: Schema.Struct({
          horizontal: Schema.Finite,
          vertical: Schema.Finite,
        }),
        actualRetainedVisibility: Schema.Struct({
          horizontal: Schema.Finite,
          vertical: Schema.Finite,
        }),
      }),
    ),
    originalFrame: Frame,
    restoredFrame: Frame,
    restoreStatus: Schema.Literal("verifiedExact"),
    testedRanges: Schema.Struct({
      width: Schema.Struct({ min: Schema.Finite, max: Schema.Finite }),
      height: Schema.Struct({ min: Schema.Finite, max: Schema.Finite }),
    }),
    findings: Schema.Struct({
      minWidth: Schema.Union([
        Schema.Struct({ kind: Schema.Literal("exact"), value: Schema.Finite }),
        Schema.Struct({ kind: Schema.Literal("noClampDownTo"), value: Schema.Finite }),
      ]),
      minHeight: Schema.Union([
        Schema.Struct({ kind: Schema.Literal("exact"), value: Schema.Finite }),
        Schema.Struct({ kind: Schema.Literal("noClampDownTo"), value: Schema.Finite }),
      ]),
      maxWidth: Schema.Union([
        Schema.Struct({ kind: Schema.Literal("exact"), value: Schema.Finite }),
        Schema.Struct({ kind: Schema.Literal("noClampThrough"), value: Schema.Finite }),
      ]),
      maxHeight: Schema.Union([
        Schema.Struct({ kind: Schema.Literal("exact"), value: Schema.Finite }),
        Schema.Struct({ kind: Schema.Literal("noClampThrough"), value: Schema.Finite }),
      ]),
    }),
    profileUpdated: Schema.Boolean,
  }),
]);
export type CommandResult = typeof CommandResult.Type;

type MutableWindowIdentity = { -readonly [Field in keyof WindowIdentity]: WindowIdentity[Field] };

function windowIdentity(window: WindowIdentity): WindowIdentity {
  const result: MutableWindowIdentity = { id: window.id };
  if (window.title !== undefined) result.title = window.title;
  if (window.appName !== undefined) result.appName = window.appName;
  return result;
}

function workspaceWindows(
  world: World,
  workspace: import("./world.js").WorkspaceState,
): WindowIdentity[] {
  const ids = new Set([
    ...tiledMembers(workspace.tree).filter((id) => id !== EMPTY_TREE_LEAF),
    ...workspace.floating,
  ]);
  return [...ids].map((id) => windowIdentity(world.windows.get(id) ?? { id }));
}

function windowMemberships(world: World) {
  const memberships = new Map<string, { workspace: string; floating: boolean }>();
  for (const workspace of world.workspaces.values()) {
    for (const id of tiledMembers(workspace.tree)) {
      if (id !== EMPTY_TREE_LEAF)
        memberships.set(id, { workspace: workspace.name, floating: false });
    }
    for (const id of workspace.floating)
      memberships.set(id, { workspace: workspace.name, floating: true });
  }
  return memberships;
}

function windowListing(
  memberships: ReturnType<typeof windowMemberships>,
  window: WindowObservation,
): WindowListing {
  return { ...window, workspace: memberships.get(window.id)?.workspace ?? null };
}

/**
 * Committed-state projection: user-facing view of topology, managed windows,
 * workspaces, focus, health and pending transaction metadata.
 */
export function projectSnapshot(
  world: World,
  health: HealthState,
  pending: readonly PendingTransactionSnapshot[],
): StateSnapshot {
  const memberToWorkspace = windowMemberships(world);

  const windows: ManagedWindowSnapshot[] = [...world.windows.values()].map((obs) => {
    const membership = memberToWorkspace.get(obs.id);
    const parked = [...world.workspaces.values()].some((ws) => ws.parkedFrames.has(obs.id));
    const snapshot: ManagedWindowSnapshotBuilder = {
      id: obs.id,
      pid: obs.pid,
      classification: classify(obs),
      managed: membership !== undefined,
      workspace: membership?.workspace ?? null,
      floating: membership?.floating ?? false,
      parked,
      frame: obs.frame satisfies typeof Frame.Type,
      capabilities: obs.capabilities,
    };
    if (obs.bundleId !== undefined) snapshot.bundleId = obs.bundleId;
    if (obs.executablePath !== undefined) snapshot.executablePath = obs.executablePath;
    if (obs.title !== undefined) snapshot.title = obs.title;
    if (obs.appName !== undefined) snapshot.appName = obs.appName;
    return snapshot;
  });

  const workspaces: WorkspaceSnapshot[] = [...world.workspaces.values()].map((ws) => {
    const snapshot: WorkspaceSnapshotBuilder = {
      name: ws.name,
      mode: ws.mode,
      members: tiledMembers(ws.tree).filter((id) => id !== EMPTY_TREE_LEAF),
      floating: [...ws.floating],
      tree: snapshotTree(ws.tree),
      visibleOnDisplay: ws.visibleOnDisplay,
      preferredDisplay: ws.preferredDisplay,
      pinnedDisplayOverride: ws.pinnedDisplayOverride,
      windows: workspaceWindows(world, ws),
    };
    if (ws.lastFocusedMember !== null) snapshot.lastFocusedMember = ws.lastFocusedMember;
    return snapshot;
  });

  return {
    epoch: world.epoch,
    paused: world.paused,
    health,
    focusedWorkspace: world.focusedWorkspace,
    ...(world.focusIntent !== null
      ? { focusedWindow: world.focusIntent.id }
      : (() => {
          for (const obs of world.windows.values()) {
            if (obs.focused) return { focusedWindow: obs.id };
          }
          return {};
        })()),
    topology: world.topology.displays.map((d) => ({ ...d })),
    windows,
    workspaces,
    pendingTransactions: [...pending],
  };
}

// ---------------------------------------------------------------------------
// Bus
// ---------------------------------------------------------------------------

export interface CommandBusDeps {
  clock: Clock;
  queue: TransactionQueue;
  /** Committed world accessor for state, membership and cached observation. */
  getWorld(): World;
  readonly observeWindow?: (
    id: string | undefined,
    pid?: number,
  ) => Effect.Effect<WindowInspection, CommandError>;
  health(): HealthState;
  /** Engine-provided mutation application (desired state + rule pass). */
  applyMutation(command: Command): Effect.Effect<CommandResult, CommandError>;
  probeWindowLimits(windowId: string): Effect.Effect<CommandResult, CommandError>;
  validateConfigCandidate(): Effect.Effect<CommandResult, CommandError>;
  reloadConfig(mode: "delta" | "full"): Effect.Effect<CommandResult, CommandError>;
  subscriptionTopics(): readonly string[];
  latestEventSeq(): number;
}

export interface CommandBus {
  execute(command: Command): Effect.Effect<CommandResult, CommandError>;
}

export const decodeCommandSync = Schema.decodeUnknownSync(Command, {
  onExcessProperty: "error",
});

export function createCommandBus(deps: CommandBusDeps): CommandBus {
  const query = (command: Command): Effect.Effect<CommandResult, CommandError> =>
    Effect.gen(function* () {
      const world = deps.getWorld();
      switch (command.type) {
        case "getState":
          return {
            type: "state",
            snapshot: projectSnapshot(world, deps.health(), []),
          };
        case "getWindows": {
          const memberships = windowMemberships(world);
          return {
            type: "windows",
            currentWorkspace: world.focusedWorkspace,
            windows: [...world.windows.values()].map((window) =>
              windowListing(memberships, window),
            ),
          };
        }
        case "getWindow": {
          const id =
            command.pid === undefined
              ? (command.windowId ??
                world.focusIntent?.id ??
                [...world.windows.values()].find((window) => window.focused)?.id)
              : undefined;
          const cached = id === undefined ? undefined : world.windows.get(id);
          const inspection =
            (id === undefined && command.pid === undefined) || deps.observeWindow === undefined
              ? undefined
              : yield* deps.observeWindow(id, command.pid);
          const latest = deps.getWorld();
          const memberships = windowMemberships(latest);
          const window = inspection === undefined ? cached : inspection.window;
          const result: Extract<CommandResult, { type: "window" }> = {
            type: "window",
            currentWorkspace: latest.focusedWorkspace,
            window: window == null ? null : windowListing(memberships, window),
          };
          if (inspection === undefined) return result;
          const observed = {
            ...result,
            cachedWindow: cached === undefined ? null : windowListing(memberships, cached),
          };
          if (inspection.diagnostics === undefined) return observed;
          return { ...observed, diagnostics: inspection.diagnostics };
        }
        case "getDisplays":
          return { type: "displays", displays: world.topology.displays.map((d) => ({ ...d })) };
        case "getWorkspaces":
          return {
            type: "workspaces",
            workspaces: projectSnapshot(world, deps.health(), []).workspaces,
          };
        case "getTransaction": {
          const history = deps.queue.history().find((r) => r.id === command.id);
          if (history !== undefined) {
            return {
              type: "transaction",
              id: history.id,
              status: history.status,
              appliedSteps: [...history.appliedSteps],
            };
          }
          const pending = deps.queue.pending().find((p) => p.id === command.id);
          return {
            type: "transaction",
            id: command.id,
            status: pending !== undefined ? "pending" : null,
            appliedSteps: [],
          };
        }
        case "validateConfig":
          return yield* deps.validateConfigCandidate();
        case "reloadConfig":
          return yield* deps.reloadConfig(command.mode ?? "delta");
        case "subscribe":
          return {
            type: "subscribed",
            topics: [...deps.subscriptionTopics()],
            latestSeq: deps.latestEventSeq(),
          };
        default:
          return yield* mutate(command);
      }
    });

  const mutate = (command: Command): Effect.Effect<CommandResult, CommandError> => {
    const world = deps.getWorld();

    const windowId = windowIdOf(command);
    if (windowId !== null && !world.windows.has(windowId)) {
      return Effect.fail(
        new CommandError({
          code: "window_not_found",
          message: `unknown window ${windowId}`,
        }),
      );
    }

    let structuredResult: CommandResult | undefined;
    const unit: WorkUnit = {
      id: `cmd:${deps.clock.now()}:${Math.floor(Math.random() * 1e9).toString(36)}`,
      coalesceKey: command.type === "probeWindowLimits" ? undefined : coalesceKeyFor(command),
      steps: [
        {
          name: command.type,
          run: () =>
            command.type === "probeWindowLimits"
              ? Effect.tap(deps.probeWindowLimits(command.windowId), (result) =>
                  Effect.sync(() => {
                    structuredResult = result;
                  }),
                )
              : deps.applyMutation(command),
        },
      ],
    };

    return Effect.flatMap(Effect.mapError(deps.queue.submit(unit), mapSubmitError), (receipt) =>
      receipt.status === "completed"
        ? structuredResult !== undefined
          ? Effect.succeed(structuredResult)
          : Effect.succeed<CommandResult>({ type: "ok", detail: receipt.id })
        : receipt.status === "timeout"
          ? Effect.fail(new CommandError({ code: "timeout", message: "operation timed out" }))
          : Effect.fail(
              new CommandError({
                code: mapStepCode(receipt.error?.code),
                message: receipt.error?.message ?? "operation failed",
              }),
            ),
    );
  };

  const execute = (raw: Command): Effect.Effect<CommandResult, CommandError> =>
    Effect.gen(function* () {
      if (deps.getWorld().paused && !isAllowedWhenPaused(raw)) {
        return yield* Effect.fail(
          new CommandError({ code: "paused", message: "engine is paused" }),
        );
      }
      switch (raw.type) {
        case "getState":
        case "getWindows":
        case "getWindow":
        case "getDisplays":
        case "getWorkspaces":
        case "getTransaction":
        case "validateConfig":
        case "reloadConfig":
        case "subscribe":
          return yield* query(raw);
        default:
          return yield* mutate(raw);
      }
    });

  return {
    execute,
  };
}

function snapshotTree(node: BspNode): BspTreeSnapshot {
  return node.kind === "leaf"
    ? { kind: "leaf", windowId: node.windowId }
    : {
        kind: "split",
        axis: node.axis,
        ratio: node.ratio,
        first: snapshotTree(node.first),
        second: snapshotTree(node.second),
      };
}

function windowIdOf(command: Command): string | null {
  switch (command.type) {
    case "focusWindow":
    case "setWindowFrame":
    case "moveWindow":
    case "resizeWindow":
    case "floatWindow":
    case "tileWindow":
    case "manageWindow":
    case "unmanageWindow":
    case "moveWindowToWorkspace":
    case "probeWindowLimits":
      return command.windowId ?? null;
    default:
      return null;
  }
}

function mapSubmitError(error: import("./transactions.js").SubmitError): CommandError {
  return error.code === "queue_full"
    ? new CommandError({ code: "queue_full", message: "transaction queue is full" })
    : new CommandError({ code: "invalid_request", message: error.detail });
}

export function mapStepCode(code: string | undefined): CommandErrorCode {
  switch (code) {
    case "geometry_rejected":
      return "geometry_rejected";
    case "geometry_verification_failed":
      return "geometry_verification_failed";
    case "rejected":
      return "geometry_rejected";
    case "unresponsive":
      return "unresponsive";
    case "not_controllable":
      return "window_not_controllable";
    case "stale":
      return "inventory_stale";
    case "window_not_found":
      return "window_not_found";
    case "workspace_not_found":
      return "workspace_not_found";
    case "window_not_manageable":
      return "window_not_manageable";
    case "window_not_controllable":
      return "window_not_controllable";
    case "topology_unstable":
      return "topology_unstable";
    case "inventory_stale":
      return "inventory_stale";
    case "config_invalid":
      return "config_invalid";
    case "internal_error":
      return "internal_error";
    default:
      return "internal_error";
  }
}
