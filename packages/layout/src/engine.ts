import {
  Deferred,
  Effect,
  Result,
  Exit,
  Fiber,
  FiberSet,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import type { ConfigSource, PlatformAdapter, Clock } from "./platform.js";
import {
  TopologyObservation,
  WindowObservation,
  WindowInventory,
  sameWindowInstance,
  windowIdentityFingerprint,
} from "./schema.js";
import { WindowInspection } from "./window-inspection.js";
import type {
  Constraints,
  DisplayId,
  DisplayObservation,
  ExpectedWindowIdentity,
  Frame,
  GeometryRequest,
  PlatformError,
  WindowId,
  WriteObservation,
  WorkspaceName,
} from "./schema.js";
import type { DomainTopic } from "./events.js";
import {
  classify,
  recordFocusedMember,
  type BspNode,
  type ProfileKey,
  type ParkingCorner,
  type ParkingVisibility,
  type World,
  type SplitAxis,
  type WorkspaceState,
} from "./world.js";
import {
  DEFAULT_TOLERANCE,
  EMPTY_TREE_LEAF,
  PARKING_ACCEPTANCE_PT,
  POLICY_CHAIN,
  PROMOTION_SAMPLES,
  type LayoutPolicy,
} from "./constants.js";
import {
  center,
  clampFrameToBounds,
  classifyWrite,
  containsPoint,
  withinTolerance,
} from "./geometry.js";
import type {
  PlatformBatchOperation,
  PlatformBatchOperationResult,
  PlatformFocusResult,
} from "./platform.js";
import { applyGeometryRequest, type GeometryFailure } from "./geometry-service.js";
import {
  candidatesFrom,
  contextFingerprint,
  emptyLearningStore,
  effectiveConstraints,
  markCooperation,
  noteExactFrame,
  profileKeyString,
  recordCandidates,
  setVerifiedConstraints,
  type LearningStore,
} from "./learn.js";
import {
  cornerFeasible,
  cornerTarget,
  defaultParkingVisibility,
  findParkingFact,
  withParkingFact,
  CORNER_PRIORITY,
} from "./parking.js";
import {
  boundsFromConstraints,
  contentRect,
  constraintsResolver,
  firstLeaf,
  insertLeaf,
  isEmptyTree,
  planLayout,
  removeLeaf,
  tiledMembers,
} from "./layout/bsp.js";
import { moveGeometrically } from "./layout/geometric-move.js";
import { directionalFocusNeighbor, type DirectionalFocusCandidate } from "./direction.js";
import { insertionDisplay, planWindowInsertion } from "./insertion-frame.js";
import type { Action } from "./actions.js";
import { dedupeActions } from "./actions.js";
import {
  createCommandBus,
  decodeCommandSync,
  projectSnapshot,
  type Command,
  type CommandBus,
  type CommandErrorCode,
  type CommandResult,
  type HealthState,
  type PendingTransactionSnapshot,
  type StateSnapshot,
} from "./commands.js";
import { CommandError, mapStepCode } from "./commands.js";
import { createEventBus, type DomainEvent, type EventBus } from "./events.js";
import { RULES } from "./rules/index.js";
import type { RuleContext, TombstoneRecord } from "./rules/index.js";
import { isSuppressedWhenPaused } from "./rules/respect-pause.js";
import { createTransactionQueue, type TransactionQueue, type WorkUnit } from "./transactions.js";
import {
  applyConfigDelta,
  applyConfigFull,
  effectiveSettings,
  globalSettings,
  parseConfigSafe,
  type Config,
  type EffectiveWorkspaceSettings,
} from "./config.js";
import {
  learningFromObservationDocument,
  mergeLearningChanges,
  observationDocumentFromLearning,
  ObservationStoreError,
  type ObservationSnapshot,
  type ObservationStore,
  type WorkspacePersistentState,
} from "./observation-store.js";
import {
  inferInitialTree,
  resolveInitialLayout,
  type EngineInitialLayout,
} from "./initial-layout.js";
import { pickWorkspace } from "./rules/assign-new-windows.js";
import { isIgnoredSurface } from "./rules/rule.js";
import { runLifecycle } from "./lifecycle.js";

// Engine pipeline — docs/rewrite/engine-guide.md §Pipeline.
// Platform events are HINTS that trigger re-querying snapshots; rules produce
// an Action plan; the transaction executor applies actions via adapter
// primitives with verification; commits bump the World epoch and emit events.

export interface EngineOptions {
  adapter: PlatformAdapter;
  configSource: ConfigSource;
  clock: Clock;
  /** Optional durable learning boundary. Implementations live in the host. */
  observationStore?: ObservationStore;
  /** Start observation/config/event processing while suppressing mutations. */
  initiallyPaused?: boolean;
  /** Construction-only exact scene hydration. Startup observes but does not reconcile it. */
  initialLayout?: EngineInitialLayout;
}

export interface ShutdownWindowReport {
  readonly id: string;
  readonly pid: number;
  readonly app: string | null;
  readonly bundle: string | null;
  readonly title: string | null;
  readonly workspace: WorkspaceName | null;
  readonly display: DisplayId | null;
  readonly frame: Frame;
  readonly restore: "ok" | "failed" | null;
}

export interface ShutdownReport {
  readonly restored: number;
  readonly failed: number;
  readonly source: "live" | "committed";
  readonly displays: ReadonlyArray<{
    readonly id: DisplayId;
    readonly frame: Frame;
    readonly workArea: Frame;
  }>;
  readonly windows: ReadonlyArray<ShutdownWindowReport>;
}

export interface Engine {
  start(): Effect.Effect<void, CommandError>;
  stop(): Effect.Effect<ShutdownReport>;
  execute(command: Command): Effect.Effect<CommandResult, CommandError>;
  state(): Effect.Effect<StateSnapshot>;
  events(): Stream.Stream<DomainEvent>;
  reconcile(): Effect.Effect<void>;
  /** Test/ops hook: toggles the transaction queue's recovery mode. */
  setRecovery(active: boolean): void;
  /** Deterministic gate introspection for tests (review round 4, issue 1). */
  gateState(): { busy: boolean; rerunQueued: boolean };
}

interface HealthRef {
  state: HealthState;
  issues: string[];
}

type StepFailure = { code: string; message: string; diagnostic?: string };
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export const createEngine = (options: EngineOptions): Effect.Effect<Engine> =>
  Effect.gen(function* () {
    const { adapter, configSource, clock, observationStore } = options;

    const loadedObservations: Result.Result<ObservationSnapshot | null, ObservationStoreError> =
      observationStore === undefined
        ? Result.succeed(null)
        : yield* Effect.result(observationStore.load());
    let observationStoreFailed = loadedObservations._tag === "Failure";
    let observationRevision = "memory";
    let initialLearning = emptyLearningStore();
    let initialWorkspaceState: WorkspacePersistentState | undefined;
    if (loadedObservations._tag === "Success" && loadedObservations.success !== null) {
      try {
        if (
          loadedObservations.success.revision.length === 0 ||
          loadedObservations.success.revision.length > 256
        ) {
          throw new ObservationStoreError("invalid", "observation revision is invalid");
        }
        initialLearning = learningFromObservationDocument(loadedObservations.success.document);
        initialWorkspaceState = loadedObservations.success.document.workspaceState;
        observationRevision = loadedObservations.success.revision;
      } catch {
        observationStoreFailed = true;
      }
    }

    let world: World = {
      topology: { displays: [] },
      windows: new Map(),
      workspaces:
        options.initialLayout === undefined ? new Map([["1", emptyWorkspace("1")]]) : new Map(),
      focusedWorkspace:
        options.initialLayout === undefined ? "1" : options.initialLayout.focusedWorkspace,
      profiles: new Map(initialLearning.profiles),
      parkingFacts: [],
      paused: options.initiallyPaused ?? false,
      epoch: 0,
      focusIntent: null,
    };
    let config: Config = {};
    let learning: LearningStore = initialLearning;
    let persistedLearning: LearningStore = initialLearning;
    let learningDirty = false;
    /** Last workspace section written to the store; dirty detection for restarts. */
    let lastSavedWorkspaceStateJson: string | null =
      initialWorkspaceState === undefined ? null : JSON.stringify(initialWorkspaceState);
    const tombstones = new Map<WindowId, TombstoneRecord>();
    const knownInstances = new Map<WindowId, WindowObservation>();
    const overrides = { managed: new Set<WindowId>(), unmanaged: new Set<WindowId>() };
    const firstSeen = new Map<WindowId, Frame>();
    const startupQuarantine = new Set<WindowId>();
    let startupRollbackIncomplete = false;
    const shutdownRestoreIntents = new Map<
      WindowId,
      { readonly frame: Frame; readonly displayId: DisplayId }
    >();
    const health: HealthRef = { state: "healthy", issues: [] };
    const operationScope = yield* Scope.make();
    const fibers = yield* FiberSet.make().pipe(Scope.provide(operationScope));
    // Effect 3 started FiberSet fibers on the next scheduler microtask. Effect 4
    // starts them synchronously unless deferred, and its default dispatcher
    // uses setImmediate for deferred starts. Flush the parent dispatcher on the
    // next microtask so background fibers keep the original scheduling order
    // relative to transactions and Effect race timeouts.
    const forkInSet = <A, E>(
      effect: Effect.Effect<A, E>,
    ): Effect.Effect<Fiber.Fiber<A, E>, never, never> =>
      Effect.withFiber((parent) =>
        Effect.tap(FiberSet.run(fibers, effect, { startImmediately: false }), () =>
          Effect.sync(() => {
            void Promise.resolve().then(() => parent.currentDispatcher.flush());
          }),
        ),
      );
    /**
     * Focus tracking (review round 2, issue 6): the authoritative engine
     * intent lives in `world.focusIntent` (atomic with every swap). This
     * shadow records the LAST snapshot report for bootstrap change detection.
     * Once a command or ordered focus event establishes authoritative focus,
     * cached snapshots cannot supersede it, even when their reported ID changes.
     */
    let lastObservedFocusId: WindowId | null | undefined = undefined;
    let focusGeneration = 0;
    let hasAuthoritativeFocus = false;
    let topologyEventGeneration = 0;
    let verifiedTopologyGeneration = -1;
    let commandFocusTarget: WindowId | null = null;
    let commandFocusEchoSeen = false;
    let commandFocusSequence = 0;
    let commandFocusExpectedChange = false;
    const pendingCommandFocusEchoes = new Map<WindowId, number>();
    const beginCommandFocus = (id: WindowId | null): void => {
      commandFocusSequence += 1;
      commandFocusTarget = id;
      commandFocusEchoSeen = false;
      commandFocusExpectedChange = id !== null && world.focusIntent?.id !== id;
    };
    const rememberCommandFocusEcho = (id: WindowId | null, focused: boolean | undefined): void => {
      if (id !== null && focused === true && !commandFocusEchoSeen && commandFocusExpectedChange)
        pendingCommandFocusEchoes.set(id, commandFocusSequence);
    };
    const discardCommandFocusEchoesThrough = (sequence: number): void => {
      for (const [id, generation] of pendingCommandFocusEchoes) {
        if (generation <= sequence) pendingCommandFocusEchoes.delete(id);
      }
    };
    const consumeCommandFocusEcho = (id: WindowId | null): boolean => {
      if (id === null) return false;
      if (id === commandFocusTarget) {
        commandFocusEchoSeen = true;
        discardCommandFocusEchoesThrough(commandFocusSequence);
        return true;
      }
      const sequence = pendingCommandFocusEchoes.get(id);
      if (sequence === undefined) return false;
      // An ordered later focus retires older expected echoes, including
      // commands that did not actually change the OS focus at all.
      discardCommandFocusEchoesThrough(sequence);
      return true;
    };
    /**
     * Focus signals consumed from ordered PlatformEvent.focus_changed
     * occurrences (review round 3, issue 5). An event is authoritative newer
     * information: it supersedes the intent even when its id equals the last
     * STALE snapshot report (change-detection alone cannot express that).
     * Signals arriving while a compound transaction holds the gate are
     * applied right after commit, before the rerun reconcile.
     */
    interface ReconcileBatch {
      readonly removals: ReadonlySet<WindowId>;
      readonly closures?: Set<WindowId> | undefined;
      readonly focusSignals: (WindowId | null)[];
    }

    let pendingBatch: ReconcileBatch = { removals: new Set(), focusSignals: [] };
    const pendingFocusSignals: (WindowId | null)[] = [];

    const applyFocusSignal = (id: WindowId | null, authoritative = true): void => {
      // A command commits its own focus atomically. Its activation echo must
      // not select a workspace before commit, or resurrect it after rollback.
      if (authoritative && commandFocusTarget !== null && id === commandFocusTarget) return;
      // Deliberately does NOT touch lastObservedFocusId: the event is AHEAD
      // of observation snapshots; polluting snapshot-side state would make
      // the very next refresh look like a competing "change".
      focusGeneration += 1;
      hasAuthoritativeFocus ||= authoritative;
      world = {
        ...recordFocusedMember(world, id, true),
        focusIntent: id === null ? null : { id, generation: focusGeneration },
      };
    };

    const bus: EventBus = createEventBus();
    const queue: TransactionQueue = createTransactionQueue({
      clock,
      onDiagnostic: () => {},
    });
    /** Exclusive command/reconcile mutex (review round 3, issue 6). */
    const reconcileGate = yield* Semaphore.make(1);
    const stopDone = yield* Deferred.make<ShutdownReport>();
    let reconciling = false;
    let reconcileAgain = false;
    let stopping = false;
    let stopped = false;
    let shutdownReport: ShutdownReport | null = null;

    const setHealth = (next: HealthState, issue?: string): void => {
      if (issue !== undefined && !health.issues.includes(issue)) health.issues.push(issue);
      health.state = next;
      bus.publish("health", { state: next, issues: [...health.issues] });
    };

    const setNativeHotkeySwallowing = (enabled: boolean): Effect.Effect<void, CommandError> =>
      adapter.setHotkeySwallowing === undefined
        ? Effect.void
        : Effect.mapError(
            adapter.setHotkeySwallowing(enabled),
            (error) =>
              new CommandError({
                code: "internal_error",
                message: error.detail ?? "native hotkey swallowing control failed",
              }),
          );

    if (observationStoreFailed) setHealth("degraded", "observation_store_unavailable");

    // ------------------------------------------------------------------
    // Observation helpers
    // ------------------------------------------------------------------

    const primaryDisplay = (): DisplayObservation | undefined =>
      world.topology.displays.find((d) => d.primary) ?? world.topology.displays[0];

    const displayOf = (id: DisplayId | null): DisplayObservation | undefined =>
      id === null ? undefined : world.topology.displays.find((d) => d.id === id);

    const workAreaFor = (observation: WindowObservation): Frame => {
      const cx = observation.frame.x + observation.frame.width / 2;
      const cy = observation.frame.y + observation.frame.height / 2;
      const host = world.topology.displays.find(
        (d) =>
          cx >= d.workArea.x &&
          cx < d.workArea.x + d.workArea.width &&
          cy >= d.workArea.y &&
          cy < d.workArea.y + d.workArea.height,
      );
      return host?.workArea ?? primaryDisplay()?.workArea ?? observation.frame;
    };

    const makeCtx = (): RuleContext & { startupQuarantine: ReadonlySet<WindowId> } => ({
      config,
      now: clock.now(),
      tombstones,
      overrides: { managed: overrides.managed, unmanaged: overrides.unmanaged },
      contextFingerprint: contextFingerprint(world.topology),
      settings: (name, displayId) => effectiveSettings(config, name, displayId),
      globalSettings: () => globalSettings(config),
      startupQuarantine,
    });

    // Boundary validation: observations entering the engine are Schema-checked.
    const validatedTopology = (): Effect.Effect<TopologyObservation, string> =>
      Effect.mapError(
        Effect.flatMap(adapter.getTopology(), (raw) =>
          Schema.decodeUnknownEffect(TopologyObservation)(raw),
        ),
        () => "invalid topology observation",
      );

    const validatedInventory = (): Effect.Effect<WindowInventory, string> =>
      Effect.mapError(
        Effect.flatMap(
          adapter.getWindowInventory?.() ??
            Effect.map(adapter.getWindows(), (windows) => ({
              windows,
              unavailableWindowIds: [],
              closedWindowIds: [],
            })),
          (raw) => Schema.decodeUnknownEffect(WindowInventory)(raw),
        ),
        () => "invalid window observations",
      );

    const validatedWindows = (): Effect.Effect<ReadonlyArray<WindowObservation>, string> =>
      Effect.map(validatedInventory(), (inventory) => inventory.windows);

    const startupWindows = (): Effect.Effect<ReadonlyArray<WindowObservation>, string> =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const result = yield* Effect.result(validatedWindows());
          if (result._tag === "Success") return result.success;
          yield* clock.sleep(250);
        }
        return yield* validatedWindows();
      });

    // ------------------------------------------------------------------
    // Learning integration (evidence-gated)
    // ------------------------------------------------------------------

    const profileKeyOfObs = (observation: WindowObservation): ProfileKey | null => {
      const application = observation.bundleId ?? observation.executablePath;
      if (application === undefined) return null;
      const key: ProfileKey = {
        application,
        role: observation.role,
        contextFingerprint: contextFingerprint(world.topology),
      };
      if (observation.subrole !== undefined) key.subrole = observation.subrole;
      return key;
    };

    const constraintsFor = (observation: WindowObservation) => {
      const key = profileKeyOfObs(observation);
      const learnedProfile = key === null ? undefined : world.profiles.get(profileKeyString(key));
      return effectiveConstraints(
        observation.constraints,
        learnedProfile?.constraints,
        observation.frame,
      );
    };

    const focusSatisfied = (
      result: PlatformFocusResult,
      observation: WindowObservation,
    ): boolean => {
      if (
        result.error !== undefined &&
        result.error.code !== "rejected" &&
        result.error.code !== "not_controllable"
      ) {
        return false;
      }
      return result.frontmostPid === observation.pid && result.focused === true;
    };

    const refreshWindowAfterStale = (id: WindowId): Effect.Effect<void> =>
      Effect.matchEffect(adapter.getWindow(id), {
        onFailure: () => Effect.void,
        onSuccess: (current) =>
          Effect.sync(() => {
            const windows = new Map(world.windows);
            if (current === null) windows.delete(id);
            else windows.set(id, current);
            world = { ...world, windows };
          }),
      });

    const hasStableSizeClampEvidence = (
      result: PlatformBatchOperationResult,
      observation: WindowObservation,
      requested: Frame,
      observed: Frame,
      tolerance: number,
    ): boolean =>
      (result.stableReads ?? 0) >= 3 &&
      observation.capabilities.resizable === "supported" &&
      Math.abs(observed.x - requested.x) <= tolerance &&
      Math.abs(observed.y - requested.y) <= tolerance &&
      (Math.abs(observed.width - requested.width) > tolerance ||
        Math.abs(observed.height - requested.height) > tolerance);

    const syncProfiles = (): void => {
      world = { ...world, profiles: new Map(learning.profiles) };
    };

    const setLearning = (next: LearningStore): void => {
      if (next === learning) return;
      learning = next;
      learningDirty = true;
      syncProfiles();
    };

    /**
     * Durable workspace arrangement for restarts: focus plus where each
     * workspace was last revealed. Compared by signature so pure reconcile
     * passes never rewrite the store.
     */
    const workspaceStateFromWorld = (): WorkspacePersistentState => ({
      focusedWorkspace: world.focusedWorkspace,
      workspaces: [...world.workspaces.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((workspace) => ({
          name: workspace.name,
          visibleOnDisplay: workspace.visibleOnDisplay,
          pinnedDisplayOverride: workspace.pinnedDisplayOverride,
        })),
    });

    const persistLearning = (): Effect.Effect<void, ObservationStoreError> => {
      const workspaceState = workspaceStateFromWorld();
      const workspaceStateJson = JSON.stringify(workspaceState);
      const workspaceStateDirty = workspaceStateJson !== lastSavedWorkspaceStateJson;
      if (!learningDirty && !workspaceStateDirty) return Effect.void;
      if (observationStore === undefined) {
        learningDirty = false;
        lastSavedWorkspaceStateJson = workspaceStateJson;
        return Effect.void;
      }
      return Effect.gen(function* () {
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const base = persistedLearning;
          const local = learning;
          const document = yield* Effect.try({
            try: () => observationDocumentFromLearning(local, workspaceState),
            catch: (error) =>
              error instanceof ObservationStoreError
                ? error
                : new ObservationStoreError("invalid", String(error)),
          });
          const saved = yield* Effect.result(observationStore.save(observationRevision, document));
          if (saved._tag === "Success") {
            const installed = yield* Effect.try({
              try: () => {
                if (saved.success.revision.length === 0 || saved.success.revision.length > 256) {
                  throw new ObservationStoreError("invalid", "observation revision is invalid");
                }
                return learningFromObservationDocument(saved.success.document);
              },
              catch: (error) =>
                error instanceof ObservationStoreError
                  ? error
                  : new ObservationStoreError("invalid", String(error)),
            });
            learning = installed;
            persistedLearning = learning;
            observationRevision = saved.success.revision;
            learningDirty = false;
            lastSavedWorkspaceStateJson = workspaceStateJson;
            observationStoreFailed = false;
            syncProfiles();
            return;
          }
          if (saved.failure.code === "durability" && saved.failure.committed !== undefined) {
            const committed = saved.failure.committed;
            const installed = yield* Effect.try({
              try: () => {
                if (committed.revision.length === 0 || committed.revision.length > 256) {
                  throw new ObservationStoreError("invalid", "observation revision is invalid");
                }
                return learningFromObservationDocument(committed.document);
              },
              catch: (error) =>
                error instanceof ObservationStoreError
                  ? error
                  : new ObservationStoreError("invalid", String(error)),
            });
            learning = installed;
            persistedLearning = installed;
            observationRevision = committed.revision;
            learningDirty = false;
            lastSavedWorkspaceStateJson = workspaceStateJson;
            observationStoreFailed = true;
            syncProfiles();
            setHealth("degraded", "observation_store_durability");
            return;
          }
          if (saved.failure.code === "busy" && attempt < 3) {
            yield* clock.sleep(25 * (attempt + 1));
            continue;
          }
          if (saved.failure.code === "conflict" && attempt < 3) {
            const remoteSnapshot = yield* observationStore.load();
            const remote = yield* Effect.try({
              try: () => {
                if (remoteSnapshot.revision.length === 0 || remoteSnapshot.revision.length > 256) {
                  throw new ObservationStoreError("invalid", "observation revision is invalid");
                }
                return learningFromObservationDocument(remoteSnapshot.document);
              },
              catch: (error) =>
                error instanceof ObservationStoreError
                  ? error
                  : new ObservationStoreError("invalid", String(error)),
            });
            learning = mergeLearningChanges(base, local, remote);
            persistedLearning = remote;
            observationRevision = remoteSnapshot.revision;
            learningDirty = true;
            reconcileAgain = true;
            syncProfiles();
            continue;
          }
          return yield* Effect.fail(saved.failure);
        }
      });
    };

    const persistLearningBestEffort = (): Effect.Effect<void> =>
      Effect.catch(persistLearning(), (error) =>
        Effect.sync(() => {
          learning = persistedLearning;
          learningDirty = false;
          syncProfiles();
          observationStoreFailed = true;
          setHealth("degraded", `observation_store_${error.code}`);
        }),
      );

    const installObservationSnapshot = (
      snapshot: ObservationSnapshot,
    ): Effect.Effect<boolean, ObservationStoreError> =>
      Effect.try({
        try: () => {
          if (snapshot.revision === observationRevision) return false;
          if (snapshot.revision.length === 0 || snapshot.revision.length > 256) {
            throw new ObservationStoreError("invalid", "observation revision is invalid");
          }
          learning = learningFromObservationDocument(snapshot.document);
          persistedLearning = learning;
          observationRevision = snapshot.revision;
          learningDirty = false;
          observationStoreFailed = false;
          syncProfiles();
          return true;
        },
        catch: (error) =>
          error instanceof ObservationStoreError
            ? error
            : new ObservationStoreError("invalid", String(error)),
      });

    const learnFrom = (
      observation: WindowObservation,
      requested: Frame,
      outcome: "exact" | "constrained" | "stableClamp" | "progressing" | "failed",
      observed: Frame,
      samples = 1,
      confirmed = false,
      suppliedScan?: ReturnType<typeof candidatesFrom>,
    ): void => {
      const key = profileKeyOfObs(observation);
      if (key === null) return;
      if (outcome === "exact") {
        // Exact contradiction replaces a learned bound + resets pending.
        const result = noteExactFrame(learning, key, observed, 1);
        if (result.replaced.length > 0) setLearning(result.store);
        return;
      }
      if (outcome !== "constrained" && outcome !== "stableClamp") return;
      const scan =
        suppliedScan ??
        candidatesFrom({
          outcome,
          requested,
          observed,
          initial: firstSeen.get(observation.id) ?? observation.frame,
          workArea: workAreaFor(observation),
          tolerance: 1,
          confirmed,
        });
      if (scan.candidates.length > 0) {
        const evidenceSamples = confirmed ? Math.max(samples, PROMOTION_SAMPLES) : samples;
        let next = learning;
        for (let sample = 0; sample < evidenceSamples; sample += 1) {
          next = recordCandidates(next, key, scan.candidates).store;
        }
        setLearning(next);
      }
    };

    // ------------------------------------------------------------------
    // Desired-state mutations
    // ------------------------------------------------------------------

    const emptyTreeLeafNode = (): BspNode => ({ kind: "leaf", windowId: EMPTY_TREE_LEAF });

    const ensureWorkspace = (name: string): WorkspaceState => {
      const existing = world.workspaces.get(name);
      if (existing !== undefined) return existing;
      const created: WorkspaceState = {
        name,
        mode: "bsp",
        tree: emptyTreeLeafNode(),
        floating: new Set(),
        visibleOnDisplay:
          (world.focusedWorkspace !== null
            ? world.workspaces.get(world.focusedWorkspace)?.visibleOnDisplay
            : undefined) ??
          primaryDisplay()?.id ??
          null,
        preferredDisplay: null,
        pinnedDisplayOverride: null,
        parkedFrames: new Map(),
        lastFocusedMember: null,
      };
      world = { ...world, workspaces: new Map(world.workspaces).set(name, created) };
      return created;
    };

    const syncConfiguredWorkspaces = (): void => {
      const workspaces = new Map(world.workspaces);
      const names = new Set([
        ...workspaces.keys(),
        ...(config.workspaces ?? []).map((workspace) => workspace.name),
      ]);
      for (const name of names) {
        const settings = effectiveSettings(config, name);
        const existing = workspaces.get(name) ?? emptyWorkspace(name);
        workspaces.set(name, {
          ...existing,
          mode: settings.mode,
          preferredDisplay: settings.preferredDisplay,
        });
      }
      world = { ...world, workspaces };
    };

    const workspaceContaining = (windowId: WindowId): WorkspaceState | undefined =>
      [...world.workspaces.values()].find(
        (ws) => tiledMembers(ws.tree).includes(windowId) || ws.floating.has(windowId),
      );

    const removeFromMembership = (windowId: WindowId, from: WorkspaceState): WorkspaceState => {
      const remaining = tiledMembers(from.tree).filter((id) => id !== windowId);
      let tree = removeLeaf(from.tree, windowId);
      if (tree === null || remaining.length === 0) tree = emptyTreeLeafNode();
      const floating = new Set(from.floating);
      floating.delete(windowId);
      const parkedFrames = new Map(from.parkedFrames);
      parkedFrames.delete(windowId);
      return {
        ...from,
        tree,
        floating,
        parkedFrames,
        lastFocusedMember: from.lastFocusedMember === windowId ? null : from.lastFocusedMember,
        lastFocusedTiledMember:
          from.lastFocusedTiledMember === windowId ? null : (from.lastFocusedTiledMember ?? null),
      };
    };

    const commitWorkspace = (updated: WorkspaceState): void => {
      world = {
        ...world,
        workspaces: new Map(world.workspaces).set(updated.name, updated),
      };
    };

    const insertTiledInto = (
      workspaceName: string,
      windowId: WindowId,
      besideHint?: WindowId | null,
      axis?: SplitAxis,
    ): void => {
      world = insertTiledIntoIn(world, workspaceName, windowId, world, besideHint, axis);
    };

    const doFloat = (windowId: WindowId): void => {
      const home = [...world.workspaces.values()].find((ws) =>
        tiledMembers(ws.tree).includes(windowId),
      );
      if (home === undefined) return;
      const updated = removeFromMembership(windowId, home);
      commitWorkspace({ ...updated, floating: new Set(updated.floating).add(windowId) });
    };

    const doTile = (windowId: WindowId): void => {
      const home = [...world.workspaces.values()].find((ws) => ws.floating.has(windowId));
      if (home === undefined) return;
      const updated = removeFromMembership(windowId, home);
      commitWorkspace(updated);
      insertTiledInto(home.name, windowId);
    };

    const doRemove = (windowId: WindowId, remember = true): void => {
      const home = workspaceContaining(windowId);
      if (home === undefined) return;
      const wasFloating = home.floating.has(windowId);
      const updated = removeFromMembership(windowId, home);
      commitWorkspace(updated);
      const observation = knownInstances.get(windowId) ?? world.windows.get(windowId);
      if (!remember || observation === undefined) return;
      tombstones.set(windowId, {
        workspace: home.name,
        floating: wasFloating,
        tree: home.tree,
        parkedFrame: home.parkedFrames.get(windowId) ?? null,
        anchor: firstLeaf(updated.tree),
        observation,
      });
    };

    const forgetWindowInstance = (id: WindowId): void => {
      doRemove(id, false);
      tombstones.delete(id);
      knownInstances.delete(id);
      firstSeen.delete(id);
      shutdownRestoreIntents.delete(id);
      overrides.managed.delete(id);
      overrides.unmanaged.delete(id);
    };

    // ------------------------------------------------------------------
    // Geometry application
    // ------------------------------------------------------------------

    const stepFailure = (error: GeometryFailure): StepFailure => ({
      code:
        error.code === "stale"
          ? "inventory_stale"
          : error.code === "unresponsive"
            ? "unresponsive"
            : "geometry_rejected",
      message: error.detail ?? "geometry operation failed",
      diagnostic: JSON.stringify({
        outcome: error.outcome,
        observed: error.observed ?? null,
        durationMs: error.durationMs ?? null,
      }),
    });

    const geometryContextFor = (
      observation: WindowObservation,
      expectedIdentity?: ExpectedWindowIdentity,
    ) => {
      const key = profileKeyOfObs(observation);
      return {
        constraints: constraintsFor(observation),
        initialFrame: firstSeen.get(observation.id) ?? observation.frame,
        workArea: workAreaFor(observation),
        correctiveAttemptCount:
          key === null
            ? undefined
            : world.profiles.get(profileKeyString(key))?.correctiveAttemptCount,
        expectedIdentity,
      };
    };

    // Scoped by applyPhase under the gate; nested workspace actions report their writes too.
    let phaseWrites: Set<WindowId> | null = null;

    const writeFrame = (
      windowId: WindowId,
      frame: Frame,
      tolerance?: number,
      parkingDisplayId?: DisplayId,
      parkingDisplays = world.topology.displays,
      observationOverride?: WindowObservation,
      expectedIdentity?: ExpectedWindowIdentity,
      observeMovement?: (observation: WindowObservation) => void,
    ) =>
      Effect.gen(function* () {
        phaseWrites?.add(windowId);
        const observation = observationOverride ?? world.windows.get(windowId);
        if (observation === undefined) {
          return yield* Effect.fail<StepFailure>({
            code: "window_not_found",
            message: `unknown window ${windowId}`,
          });
        }
        const request: Mutable<GeometryRequest> = { windowId, frame };
        if (tolerance !== undefined) request.tolerance = tolerance;
        if (parkingDisplayId !== undefined) request.acceptance = "parkingStablePositionClamp";
        const result = yield* Effect.result(
          applyGeometryRequest(
            { adapter, clock },
            request,
            geometryContextFor(observation, expectedIdentity),
          ),
        );
        if (result._tag === "Failure") {
          // An AX messaging timeout is evidence of a stalled app — record it.
          // It must never feed constraint learning (only "rejected" does).
          if (result.failure.code === "unresponsive") {
            bus.publish("diagnostic", {
              code: "write_unresponsive",
              detail: `window ${windowId} (pid ${observation.pid}): ${result.failure.detail ?? "AX messaging timed out"}${
                result.failure.durationMs !== undefined
                  ? ` after ${Math.round(result.failure.durationMs)}ms`
                  : ""
              }`,
            });
          }
          // Resistant behavior marks cooperation (profile-informed skip ahead).
          // A stalled app cannot refuse anything: rejected evidence during a
          // stall is an unanswered mutation, not a clamp (bean wm-ixs4).
          const key = profileKeyOfObs(observation);
          if (
            key !== null &&
            result.failure.code === "rejected" &&
            result.failure.appStalled !== true
          ) {
            setLearning(markCooperation(learning, key, true));
          }
          if (
            result.failure.code === "rejected" &&
            result.failure.appStalled !== true &&
            result.failure.observed !== undefined &&
            result.failure.stable === true &&
            (result.failure.stableReads ?? 0) >= 3 &&
            observation.capabilities.resizable === "supported" &&
            Math.abs(result.failure.observed.x - frame.x) <= (tolerance ?? DEFAULT_TOLERANCE) &&
            Math.abs(result.failure.observed.y - frame.y) <= (tolerance ?? DEFAULT_TOLERANCE)
          ) {
            learnFrom(
              observation,
              frame,
              "stableClamp",
              result.failure.observed,
              result.failure.stableReads,
              true,
            );
          }
          if (
            result.failure.code === "rejected" &&
            result.failure.observed !== undefined &&
            result.failure.stable === true &&
            (result.failure.stableReads ?? 0) >= 3
          ) {
            const observed = result.failure.observed;
            const failedAxes = (["x", "y"] as const).filter(
              (axis) =>
                Math.abs(frame[axis] - observation.frame[axis]) >
                  (tolerance ?? DEFAULT_TOLERANCE) &&
                Math.abs(observed[axis] - observation.frame[axis]) <=
                  (tolerance ?? DEFAULT_TOLERANCE),
            );
            if (failedAxes.length > 0) {
              observeMovement?.({
                ...observation,
                frame: observed,
                capabilities: {
                  ...observation.capabilities,
                  movable: "inconclusive",
                  movableEvidence: "geometry_operation",
                },
              });
              bus.publish("diagnostic", {
                code: "geometry_move_refused",
                detail: `window ${windowId} failed ${failedAxes.join("/")}; request=${JSON.stringify(frame)}; readback=${JSON.stringify(observed)}`,
              });
            }
          }
          return yield* Effect.fail(stepFailure(result.failure));
        }
        if (
          parkingDisplayId !== undefined &&
          (parkingDisplays.some((display) =>
            containsPoint(display.frame, center(result.success.frame)),
          ) ||
            !cornerFeasible(result.success.frame, parkingDisplayId, parkingDisplays))
        ) {
          return yield* Effect.fail<StepFailure>({
            code: "geometry_rejected",
            message: `window ${windowId} parking clamp intersects connected display topology`,
          });
        }
        learnFrom(
          observation,
          frame,
          result.success.outcome,
          result.success.frame,
          result.success.outcome === "stableClamp" ? result.success.attemptsUsed : 1,
          result.success.learningConfirmed,
          result.success.learning,
        );
        if (result.success.outcome === "progressing") {
          bus.publish("diagnostic", {
            code: "geometry_progressing",
            detail: `window ${windowId} still animating toward target`,
          });
        }
        if (
          Math.abs(result.success.frame.x - observation.frame.x) >
            (tolerance ?? DEFAULT_TOLERANCE) ||
          Math.abs(result.success.frame.y - observation.frame.y) > (tolerance ?? DEFAULT_TOLERANCE)
        ) {
          observeMovement?.({
            ...observation,
            frame: result.success.frame,
            capabilities: {
              ...observation.capabilities,
              movable: "supported",
              movableEvidence: "geometry_operation",
            },
          });
        }
        return result.success;
      });

    interface ChosenCorner {
      readonly corner: ParkingCorner;
      readonly visibility: ParkingVisibility;
    }

    const chooseCorner = (
      display: DisplayObservation,
      size: { width: number; height: number },
    ): ChosenCorner => {
      for (const corner of CORNER_PRIORITY) {
        const fact = findParkingFact(world.parkingFacts, display, corner);
        const visibility = fact?.visibility ?? defaultParkingVisibility();
        const target = cornerTarget(display, corner, size, visibility);
        if (cornerFeasible(target, display.id, world.topology.displays)) {
          return { corner, visibility };
        }
      }
      return { corner: "bottomLeft", visibility: defaultParkingVisibility() };
    };

    const factFingerprint = (display: DisplayObservation): string =>
      `${display.id}|${display.scale}|${JSON.stringify(display.frame)}|${JSON.stringify(display.workArea)}`;

    const parkMembersOf = (workspaceName: string): Effect.Effect<void, StepFailure> =>
      Effect.gen(function* () {
        const workspace = world.workspaces.get(workspaceName);
        if (workspace === undefined) return;
        const display =
          displayOf(workspace.visibleOnDisplay) ??
          displayOf(workspace.pinnedDisplayOverride) ??
          displayOf(workspace.preferredDisplay) ??
          primaryDisplay();
        if (display === undefined) return;

        const members = [...tiledMembers(workspace.tree), ...workspace.floating].filter((id) => {
          if (id === EMPTY_TREE_LEAF) return false;
          const obs = world.windows.get(id);
          return (
            obs !== undefined && !obs.minimized && !obs.hidden && classify(obs) !== "transient"
          );
        });

        for (const id of members) {
          const observation = world.windows.get(id);
          if (observation === undefined) continue;
          const intended = workspace.parkedFrames.get(id);
          if (
            intended !== undefined &&
            withinTolerance(observation.frame, intended, PARKING_ACCEPTANCE_PT)
          ) {
            continue; // already at durable intent
          }

          const size = { width: observation.frame.width, height: observation.frame.height };
          const chosen = chooseCorner(display, size);
          const target = cornerTarget(display, chosen.corner, size, chosen.visibility);

          const result = yield* Effect.result(
            writeFrame(id, target, PARKING_ACCEPTANCE_PT, display.id),
          );
          if (result._tag === "Failure") {
            return yield* Effect.fail(result.failure);
          }
          shutdownRestoreIntents.set(id, {
            frame: { ...observation.frame },
            displayId: display.id,
          });

          const current = world.workspaces.get(workspaceName);
          if (current !== undefined) {
            commitWorkspace({
              ...current,
              parkedFrames: new Map(current.parkedFrames).set(
                id,
                result.success.frame satisfies Frame,
              ),
            });
          }
          world = {
            ...world,
            parkingFacts: withParkingFact(world.parkingFacts, {
              displayId: display.id,
              corner: chosen.corner,
              visibility: chosen.visibility,
              fingerprint:
                findParkingFact(world.parkingFacts, display, chosen.corner)?.fingerprint ??
                factFingerprint(display),
            }),
          };
        }
      });

    /**
     * Restored frames for a revealed workspace's floating members still at
     * their parking spots: the pre-park frame, clamped into the revealing
     * display's work area (same policy as shutdownTargetFor).
     */
    const floatingRestores = (
      workspace: WorkspaceState,
      display: DisplayObservation,
      observationOf: (id: WindowId) => WindowObservation | undefined,
    ): Array<{ id: WindowId; frame: Frame }> => {
      const restores: Array<{ id: WindowId; frame: Frame }> = [];
      for (const id of workspace.floating) {
        if (!workspace.parkedFrames.has(id)) continue;
        const observation = observationOf(id);
        if (observation === undefined || observation.minimized || observation.hidden) continue;
        if (classify(observation) === "transient") continue;
        const fallback =
          shutdownRestoreIntents.get(id)?.frame ?? firstSeen.get(id) ?? observation.frame;
        restores.push({ id, frame: clampFrameToBounds(fallback, display.workArea) });
      }
      return restores;
    };

    const retileVisible = (workspaceName: string): Effect.Effect<void, StepFailure> =>
      Effect.gen(function* () {
        const workspace = world.workspaces.get(workspaceName);
        if (workspace === undefined || workspace.mode !== "bsp") return;
        const display = displayOf(workspace.visibleOnDisplay);
        if (display === undefined) return;
        const frames = plannedWorkspaceFrames(workspace, display);
        for (const [id, frame] of frames) {
          const obs = world.windows.get(id);
          if (obs === undefined || obs.minimized || obs.hidden) continue;
          if (withinTolerance(obs.frame, frame, 1)) continue;
          yield* writeFrame(id, frame, 1);
        }
        yield* restoreFloatingMembers(workspaceName, workspace, display);
      });

    /** Write restored frames for parked floating members and clear their
     * durable parked intents — reveal is the unpark of floating members. */
    const restoreFloatingMembers = (
      workspaceName: WorkspaceName,
      workspace: WorkspaceState,
      display: DisplayObservation,
    ): Effect.Effect<void, StepFailure> =>
      Effect.gen(function* () {
        for (const { id, frame } of floatingRestores(workspace, display, (id) =>
          world.windows.get(id),
        )) {
          const result = yield* Effect.result(writeFrame(id, frame, 1));
          if (result._tag === "Failure") return yield* Effect.fail(result.failure);
          const current = world.workspaces.get(workspaceName);
          if (current !== undefined && current.parkedFrames.has(id)) {
            const parkedFrames = new Map(current.parkedFrames);
            parkedFrames.delete(id);
            commitWorkspace({ ...current, parkedFrames });
          }
        }
      });

    const revealWorkspace = (
      workspaceName: string,
      displayId: DisplayId,
    ): Effect.Effect<void, StepFailure> =>
      Effect.gen(function* () {
        ensureWorkspace(workspaceName);
        // External activation already chose the window. Reveal it before any
        // old-workspace parking or peer tiling can delay the visible response.
        yield* revealFocusedMember(workspaceName, displayId);
        applyPendingFocusSignals();
        if (world.focusedWorkspace !== workspaceName) return;
        // Finish parking the displaced workspace after the selected window is visible.
        const displaced = [...world.workspaces.values()].find(
          (ws) => ws.visibleOnDisplay === displayId && ws.name !== workspaceName,
        );
        if (displaced !== undefined) {
          yield* parkMembersOf(displaced.name);
          const displacedCurrent = world.workspaces.get(displaced.name);
          if (displacedCurrent !== undefined) {
            commitWorkspace({ ...displacedCurrent, visibleOnDisplay: null });
          }
        }
        const moved = world.workspaces.get(workspaceName);
        if (moved !== undefined) {
          commitWorkspace({ ...moved, visibleOnDisplay: displayId });
        }
        yield* retileVisible(workspaceName);
      });

    const focusedRevealTarget = (workspace: WorkspaceState, display: DisplayObservation) => {
      const id = world.focusIntent?.id;
      if (!hasAuthoritativeFocus || id === undefined || !isMemberOf(workspace, id)) return null;
      const observation = world.windows.get(id);
      if (observation === undefined || classify(observation) !== "normal") return null;
      const target = workspace.floating.has(id)
        ? clampFrameToBounds(
            shutdownRestoreIntents.get(id)?.frame ?? firstSeen.get(id) ?? observation.frame,
            display.workArea,
          )
        : plannedWorkspaceFrames(workspace, display).get(id);
      return target === undefined ? null : { id, observation, target };
    };

    const revealFocusedMember = (
      name: WorkspaceName,
      displayId: DisplayId,
    ): Effect.Effect<void, StepFailure> =>
      Effect.gen(function* () {
        const workspace = world.workspaces.get(name);
        const display = displayOf(displayId);
        if (workspace === undefined || display === undefined) return;
        const reveal = focusedRevealTarget(workspace, display);
        if (reveal === null || withinTolerance(reveal.observation.frame, reveal.target, 1)) return;
        const observed = yield* writeFocusedReveal(reveal);
        world = {
          ...world,
          windows: new Map(world.windows).set(reveal.id, {
            ...reveal.observation,
            frame: observed,
          }),
        };
      });

    interface FocusedReveal {
      id: WindowId;
      observation: WindowObservation;
      target: Frame;
    }

    const focusedRevealFailure = (id: WindowId, code?: string, detail?: string): StepFailure => ({
      code:
        code === "stale" || code === "not_found"
          ? "inventory_stale"
          : code === "unresponsive"
            ? "unresponsive"
            : "geometry_rejected",
      message: detail ?? `focused reveal ${id} failed (${code ?? "unknown"})`,
    });

    const focusedRevealWrite = (reveal: FocusedReveal) => {
      const expected = { fingerprint: windowIdentityFingerprint(reveal.observation) };
      const sizeMatches =
        Math.abs(reveal.observation.frame.width - reveal.target.width) <= 1 &&
        Math.abs(reveal.observation.frame.height - reveal.target.height) <= 1;
      return sizeMatches
        ? adapter.setWindowPosition(reveal.id, { x: reveal.target.x, y: reveal.target.y }, expected)
        : adapter.setWindowFrame(reveal.id, reveal.target, expected);
    };

    const repairFocusedReveal = (reveal: FocusedReveal) =>
      Effect.map(
        writeFrame(
          reveal.id,
          reveal.target,
          1,
          undefined,
          world.topology.displays,
          reveal.observation,
          { fingerprint: windowIdentityFingerprint(reveal.observation) },
        ),
        (verified) => verified.frame,
      );

    const verifyFocusedReveal = (
      reveal: FocusedReveal,
      result: WriteObservation,
    ): Effect.Effect<Frame, StepFailure> => {
      if (
        result.errorKind === "stale" ||
        result.errorKind === "not_found" ||
        result.errorKind === "unresponsive"
      ) {
        return Effect.fail(focusedRevealFailure(reveal.id, result.errorKind));
      }
      return result.errorKind === undefined &&
        result.stable &&
        withinTolerance(result.observed, reveal.target, 1)
        ? Effect.succeed(result.observed)
        : repairFocusedReveal(reveal);
    };

    const writeFocusedReveal = (reveal: FocusedReveal): Effect.Effect<Frame, StepFailure> => {
      phaseWrites?.add(reveal.id);
      return Effect.flatMap(
        Effect.mapError(focusedRevealWrite(reveal), (error) =>
          focusedRevealFailure(reveal.id, error.code, error.detail),
        ),
        (result) => verifyFocusedReveal(reveal, result),
      );
    };

    const applyAction = (action: Action): Effect.Effect<unknown, StepFailure> =>
      Effect.gen(function* () {
        switch (action.kind) {
          case "setFrame": {
            const result = yield* writeFrame(action.windowId, action.frame);
            const observation = world.windows.get(action.windowId);
            if (observation !== undefined) {
              world = {
                ...world,
                windows: new Map(world.windows).set(action.windowId, {
                  ...observation,
                  frame: result.frame,
                }),
              };
            }
            return result;
          }
          case "setPosition": {
            const observation = world.windows.get(action.windowId);
            if (observation === undefined) {
              return yield* Effect.fail({
                code: "window_not_found",
                message: `unknown window ${action.windowId}`,
              });
            }
            return yield* writeFrame(action.windowId, {
              ...observation.frame,
              x: action.point.x,
              y: action.point.y,
            });
          }
          case "focusWindow": {
            const observation = world.windows.get(action.windowId);
            if (observation === undefined) {
              return yield* Effect.fail({
                code: "window_not_found",
                message: `unknown window ${action.windowId}`,
              } satisfies StepFailure);
            }
            beginCommandFocus(action.windowId);
            const attempted = yield* Effect.result(
              adapter.focusWindow(action.windowId, {
                fingerprint: windowIdentityFingerprint(observation),
              }),
            );
            if (attempted._tag === "Failure") {
              if (attempted.failure.code === "stale")
                yield* refreshWindowAfterStale(action.windowId);
              return yield* Effect.fail({
                code:
                  attempted.failure.code === "stale"
                    ? "inventory_stale"
                    : "window_not_controllable",
                message: attempted.failure.detail ?? "focus refused",
              } satisfies StepFailure);
            }
            rememberCommandFocusEcho(action.windowId, attempted.success.focused);
            const result = attempted.success;
            if (!focusSatisfied(result, observation)) {
              if (result.error?.code === "stale") yield* refreshWindowAfterStale(action.windowId);
              return yield* Effect.fail({
                code:
                  result.error?.code === "stale" ? "inventory_stale" : "window_not_controllable",
                message: result.error?.detail ?? "focus refused",
              } satisfies StepFailure);
            }
            return result;
          }
          case "insertWindow":
            // A startup inventory and its matching window_added event can plan
            // concurrently. Preserve the first committed membership.
            if (workspaceContaining(action.windowId) !== undefined) return;
            {
              const tombstone = tombstones.get(action.windowId);
              const observation = world.windows.get(action.windowId);
              if (
                tombstone !== undefined &&
                observation !== undefined &&
                tombstone.workspace === action.workspace &&
                observation.id === action.windowId
              ) {
                const workspace = ensureWorkspace(action.workspace);
                const surviving = tiledMembers(tombstone.tree).filter(
                  (id) => id !== action.windowId,
                );
                if (
                  !tombstone.floating &&
                  surviving.length === tiledMembers(workspace.tree).length &&
                  surviving.every((id) => tiledMembers(workspace.tree).includes(id))
                ) {
                  commitWorkspace({
                    ...workspace,
                    tree: tombstone.tree,
                    parkedFrames:
                      tombstone.parkedFrame === null
                        ? workspace.parkedFrames
                        : new Map(workspace.parkedFrames).set(
                            action.windowId,
                            tombstone.parkedFrame,
                          ),
                  });
                  world = recordFocusedMember(
                    world,
                    world.focusIntent?.id ?? null,
                    hasAuthoritativeFocus && world.focusIntent?.id === action.windowId,
                  );
                  tombstones.delete(action.windowId);
                  return;
                }
              }
            }
            if (action.floating === true) {
              const workspace = ensureWorkspace(action.workspace);
              commitWorkspace({
                ...workspace,
                floating: new Set(workspace.floating).add(action.windowId),
                parkedFrames: (() => {
                  const frame = tombstones.get(action.windowId)?.parkedFrame;
                  return frame == null
                    ? workspace.parkedFrames
                    : new Map(workspace.parkedFrames).set(action.windowId, frame);
                })(),
              });
            } else {
              insertTiledInto(action.workspace, action.windowId, action.beside, action.axis);
            }
            world = recordFocusedMember(
              world,
              world.focusIntent?.id ?? null,
              hasAuthoritativeFocus && world.focusIntent?.id === action.windowId,
            );
            tombstones.delete(action.windowId);
            return;
          case "removeWindow":
            doRemove(action.windowId);
            return;
          case "floatWindow":
            doFloat(action.windowId);
            return;
          case "tileWindow":
            doTile(action.windowId);
            return;
          case "parkWorkspace":
            return yield* parkMembersOf(action.workspace);
          case "revealWorkspace":
            return yield* revealWorkspace(action.workspace, action.displayId);
          case "assignWorkspaceDisplay": {
            const workspace = ensureWorkspace(action.workspace);
            commitWorkspace({
              ...(world.workspaces.get(workspace.name) ?? workspace),
              pinnedDisplayOverride: action.displayId,
            });
            return yield* revealWorkspace(action.workspace, action.displayId);
          }
          case "learnConstraints": {
            const observation = world.windows.get(action.windowId);
            if (observation !== undefined) {
              const learnedFrame = { ...observation.frame };
              if (action.minWidth !== undefined) learnedFrame.width = action.minWidth;
              if (action.minHeight !== undefined) learnedFrame.height = action.minHeight;
              learnFrom(observation, observation.frame, "stableClamp", learnedFrame);
            }
            return;
          }
          case "emitDiagnostic":
            bus.publish("diagnostic", { code: action.code, detail: action.detail ?? "" });
            return;
        }
      });

    // ------------------------------------------------------------------
    // Rule pass → plan → transaction execution
    // ------------------------------------------------------------------

    const runRules = (): Action[] => {
      const ctx = makeCtx();
      const actions: Action[] = [];
      for (const rule of RULES) {
        try {
          if (!rule.applies(world, ctx)) continue;
          actions.push(...rule.run(world, ctx));
        } catch (error) {
          bus.publish("diagnostic", {
            code: "rule_error",
            detail: `${rule.name}: ${String(error)}`,
          });
        }
      }
      return dedupeActions(actions.filter((a) => !(world.paused && isSuppressedWhenPaused(a))));
    };

    /** Command-visible reconcile failure (review issue 1: propagate, never swallow). */
    interface ReconcileFailure {
      readonly code: CommandErrorCode;
      readonly message: string;
    }

    interface PlanOutcome {
      readonly applied: number;
      readonly failure: ReconcileFailure | null;
    }

    const executePlan = (actions: readonly Action[]): Effect.Effect<PlanOutcome> =>
      Effect.gen(function* () {
        if (actions.length === 0) return { applied: 0, failure: null };

        const steps = actions.map((action) => {
          const windowId: WindowId | null = "windowId" in action ? action.windowId : null;
          const compensatable =
            windowId !== null && (action.kind === "setFrame" || action.kind === "setPosition");
          let previousFrame: Frame | null = null;

          return {
            name: `${action.kind}:${windowId ?? ""}`,
            run: () =>
              Effect.gen(function* () {
                if (windowId !== null) {
                  previousFrame = world.windows.get(windowId)?.frame ?? null;
                }
                return yield* applyAction(action);
              }),
            compensate:
              compensatable && windowId !== null
                ? () =>
                    previousFrame !== null
                      ? Effect.asVoid(
                          Effect.ignore(
                            adapter.setWindowPosition(windowId, {
                              x: previousFrame.x,
                              y: previousFrame.y,
                            }),
                          ),
                        )
                      : Effect.void
                : undefined,
          };
        });

        const unit: WorkUnit = {
          id: `plan:e${world.epoch}:${Math.floor(clock.now())}`,
          steps,
        };
        const submitted = yield* Effect.result(queue.submit(unit));
        if (submitted._tag === "Failure") {
          bus.publish("diagnostic", {
            code: submitted.failure.code,
            detail: "plan submission rejected",
          });
          return {
            applied: 0,
            failure: {
              code:
                submitted.failure.code === "queue_full"
                  ? "queue_full"
                  : mapStepCode(submitted.failure.code),
              message: "plan submission rejected",
            },
          };
        }
        const receipt = submitted.success;
        yield* persistLearningBestEffort();
        if (receipt.status === "failed" && receipt.error !== undefined) {
          bus.publish("diagnostic", {
            code: receipt.error.code,
            detail: `plan ${receipt.id}: ${receipt.error.message}`,
          });
        }
        const failure: ReconcileFailure | null =
          receipt.status === "failed"
            ? {
                code: mapStepCode(receipt.error?.code),
                message: receipt.error?.message ?? "operation failed",
              }
            : receipt.status === "timeout"
              ? { code: "timeout", message: "operation timed out" }
              : null;
        return { applied: receipt.appliedSteps.length, failure };
      });

    interface PhaseObservation {
      readonly topology: TopologyObservation | null;
      readonly windows: readonly WindowObservation[] | null;
      readonly before: string;
      readonly failure: ReconcileFailure | null;
      readonly topologyGeneration?: number;
      readonly inventory?: WindowInventory;
    }

    const observePhase = (batch: ReconcileBatch): Effect.Effect<PhaseObservation> =>
      Effect.gen(function* () {
        const topologyGeneration = topologyEventGeneration;
        const before = convergenceFingerprint();
        if (queue.isRecovering()) {
          return {
            topology: null,
            windows: null,
            before,
            failure: { code: "internal_error", message: "transaction queue is recovering" },
          };
        }
        const topology = yield* Effect.result(validatedTopology());
        if (topology._tag === "Failure") {
          setHealth("degraded");
          bus.publish("topology", { status: "invalid" });
          return {
            topology: null,
            windows: null,
            before,
            failure: { code: "inventory_stale", message: "invalid topology observation" },
          };
        }
        const inventory = yield* Effect.result(validatedInventory());
        if (inventory._tag === "Failure") {
          setHealth("degraded", "inventory_stale");
          bus.publish("diagnostic", { code: "inventory_invalid", detail: inventory.failure });
          return {
            topology: null,
            windows: null,
            before,
            failure: { code: "inventory_stale", message: inventory.failure },
          };
        }
        const authoritativeEmpty =
          !world.paused &&
          world.windows.size > 0 &&
          [...world.windows.keys()].every((id) => batch.removals.has(id));
        if (
          inventory.success.windows.length === 0 &&
          inventory.success.unavailableWindowIds.length === 0 &&
          inventory.success.closedWindowIds.length === 0 &&
          world.windows.size > 0 &&
          topology.success.displays.length > 0 &&
          !authoritativeEmpty
        ) {
          setHealth("degraded", "inventory_stale");
          bus.publish("diagnostic", {
            code: "inventory_unavailable",
            detail: "ignored transient full-zero window inventory",
          });
          return {
            topology: null,
            windows: null,
            before,
            failure: { code: "inventory_stale", message: "window inventory is unavailable" },
          };
        }
        return {
          topology: topology.success,
          windows: inventory.success.windows,
          inventory: inventory.success,
          before,
          failure: null,
          topologyGeneration,
        };
      });

    const membershipFocusPhase = (
      observation: PhaseObservation,
      batch: ReconcileBatch,
      verifiedWindows: ReadonlyMap<WindowId, WindowObservation>,
    ): PhaseObservation => {
      if (observation.topology === null || observation.windows === null) return observation;
      for (const id of batch.closures ?? []) forgetWindowInstance(id);
      batch.closures?.clear();
      for (const id of observation.inventory?.closedWindowIds ?? []) {
        if (!observation.windows.some((window) => window.id === id)) forgetWindowInstance(id);
      }
      const windows = new Map<WindowId, WindowObservation>();
      for (const item of observation.windows) {
        const known = knownInstances.get(item.id) ?? tombstones.get(item.id)?.observation;
        if (known !== undefined && !sameWindowInstance(known, item)) forgetWindowInstance(item.id);
        knownInstances.set(item.id, item);
        const verified = verifiedWindows.get(item.id);
        windows.set(
          item.id,
          verified !== undefined &&
            windowIdentityFingerprint(verified) === windowIdentityFingerprint(item)
            ? { ...item, frame: verified.frame, capabilities: verified.capabilities }
            : item,
        );
        if (!firstSeen.has(item.id)) firstSeen.set(item.id, item.frame);
      }
      for (const id of firstSeen.keys()) {
        if (!windows.has(id)) {
          firstSeen.delete(id);
          shutdownRestoreIntents.delete(id);
        }
      }
      world = { ...world, topology: observation.topology, windows };
      if (observation.topologyGeneration === topologyEventGeneration) {
        verifiedTopologyGeneration = topologyEventGeneration;
      }
      // Include signals that arrived during the observation reads. Processing
      // each signal in order preserves a tiled focus even when a later signal
      // targets a not-yet-managed window or transient surface.
      const focusSignals = [...batch.focusSignals.splice(0), ...pendingFocusSignals.splice(0)];
      for (const focus of focusSignals) applyFocusSignal(focus);
      const reportedId = [...windows.values()].find((item) => item.focused)?.id ?? null;
      if (reportedId !== lastObservedFocusId) {
        lastObservedFocusId = reportedId;
        // Snapshots can lag commands/events and carry inactive app-local flags.
        // Bootstrap from them only until an authoritative focus is established.
        if (focusSignals.length === 0 && !hasAuthoritativeFocus) {
          applyFocusSignal(reportedId, false);
        }
      } else if (world.focusIntent !== null && !windows.has(world.focusIntent.id)) {
        world = { ...world, focusIntent: null };
      }
      world = recordFocusedMember(world, world.focusIntent?.id ?? null);
      return observation;
    };

    const planPhase = (observation: PhaseObservation): readonly Action[] =>
      observation.failure !== null ? [] : runRules();

    const applyPendingFocusSignals = (): void => {
      for (const focus of pendingFocusSignals.splice(0)) applyFocusSignal(focus);
    };

    interface AppliedPhase {
      readonly observation: PhaseObservation;
      readonly actions: readonly Action[];
      readonly outcome: PlanOutcome;
      readonly writtenIds: ReadonlySet<WindowId>;
    }

    const applyPhase = (
      observation: PhaseObservation,
      actions: readonly Action[],
    ): Effect.Effect<AppliedPhase> =>
      Effect.gen(function* () {
        const writtenIds = new Set<WindowId>();
        phaseWrites = writtenIds;
        const outcome = yield* Effect.ensuring(
          executePlan(actions),
          Effect.sync(() => {
            phaseWrites = null;
          }),
        );
        if (actions.length > 0 || outcome.applied > 0) world = { ...world, epoch: world.epoch + 1 };
        return { observation, actions, outcome, writtenIds };
      });

    interface VerifiedPhase {
      readonly planned: number;
      readonly applied: number;
      readonly converged: boolean;
      readonly failure: ReconcileFailure | null;
    }

    const refreshVerifyPhase = (
      phase: AppliedPhase,
      verifiedWindows: Map<WindowId, WindowObservation>,
    ): Effect.Effect<VerifiedPhase> =>
      Effect.gen(function* () {
        for (const id of phase.writtenIds) {
          const expected = world.windows.get(id);
          const live = yield* Effect.result(adapter.getWindow(id));
          if (
            expected === undefined ||
            live._tag === "Failure" ||
            live.success === null ||
            windowIdentityFingerprint(live.success) !== windowIdentityFingerprint(expected)
          ) {
            return {
              planned: phase.actions.length,
              applied: phase.outcome.applied,
              converged: false,
              failure: { code: "inventory_stale", message: `window ${id} changed during refresh` },
            };
          }
          verifiedWindows.set(id, live.success);
          world = { ...world, windows: new Map(world.windows).set(id, live.success) };
        }
        const requiresRefresh =
          phase.outcome.applied > 0 &&
          phase.actions.some((action) => action.kind === "removeWindow");
        return {
          planned: phase.actions.length,
          applied: phase.outcome.applied,
          converged:
            phase.observation.failure === null &&
            phase.outcome.failure === null &&
            !requiresRefresh &&
            convergenceFingerprint() === phase.observation.before,
          failure: phase.observation.failure ?? phase.outcome.failure,
        };
      });

    /**
     * Exclusive command/reconcile section (review round 3, issue 6): proper
     * semaphore suspension — commands wait behind legitimately slow
     * reconciliation instead of bounded spinning. `reconciling` mirrors busy
     * state so background passes can defer-and-rerun instead of queuing.
     */
    const runExclusive = <A, E>(inner: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      Effect.acquireUseRelease(
        Effect.gen(function* () {
          yield* Semaphore.take(reconcileGate, 1);
          reconciling = true;
        }),
        () => inner,
        () =>
          Effect.gen(function* () {
            // A platform focus event observed during writes is newer than the
            // operation. Install it before a waiting command acquires the gate.
            // Splicing makes delivery exactly-once even when reconciliation retries.
            applyPendingFocusSignals();
            commandFocusTarget = null;
            reconciling = false;
            yield* Semaphore.release(reconcileGate, 1);
          }),
      );

    const MAX_CONVERGENCE_PASSES = 16;
    type CycleResult = { readonly ok: true } | { readonly ok: false; readonly error: CommandError };
    let pendingCycle: Deferred.Deferred<CycleResult> | null = null;
    let lifecycleRunning = false;

    const convergenceFingerprint = (): string => {
      const snapshot = projectSnapshot(world, health.state, []);
      return JSON.stringify({ ...snapshot, epoch: 0, pendingTransactions: [] });
    };

    const runConvergentCycle = (batch: ReconcileBatch): Effect.Effect<CycleResult> =>
      runExclusive(
        Effect.gen(function* () {
          let plannedActions = 0;
          let appliedSteps = 0;
          let passBatch = batch;
          const verifiedWindows = new Map<WindowId, WindowObservation>();
          for (let pass = 0; pass < MAX_CONVERGENCE_PASSES; pass += 1) {
            yield* prioritizeKnownFocus(passBatch);
            const result = yield* runLifecycle(
              {
                observe: observePhase,
                membershipFocus: (observation, currentBatch) =>
                  membershipFocusPhase(observation, currentBatch, verifiedWindows),
                plan: planPhase,
                apply: (actions, observation) => applyPhase(observation, actions),
                refreshVerify: (applied) => refreshVerifyPhase(applied, verifiedWindows),
                publish: (verified) =>
                  Effect.sync(() => {
                    plannedActions += verified.planned;
                    appliedSteps += verified.applied;
                    if (verified.failure !== null) {
                      setHealth("degraded", "reconciliation_failed");
                      bus.publish("diagnostic", {
                        code: "reconciliation_failed",
                        detail: verified.failure.message,
                        removedWindowIds: [...batch.removals],
                      });
                    } else if (verified.converged) {
                      if (
                        health.state === "degraded" &&
                        !observationStoreFailed &&
                        !startupRollbackIncomplete
                      )
                        setHealth("healthy");
                      bus.publish("reconciliation", {
                        epoch: world.epoch,
                        plannedActions,
                        appliedSteps,
                        removedWindowIds: [...batch.removals],
                      });
                    }
                    return verified;
                  }),
              },
              passBatch,
            );
            passBatch = { removals: new Set(), focusSignals: [] };
            if (result.failure !== null) {
              return { ok: false, error: new CommandError(result.failure) };
            }
            if (result.converged) {
              // Flush durable workspace arrangement changes driven by this
              // cycle (external focus selection, rule reveals/parks).
              yield* persistLearningBestEffort();
              return { ok: true };
            }
          }
          setHealth("degraded", "reconciliation_nonconvergent");
          bus.publish("diagnostic", {
            code: "reconciliation_nonconvergent",
            detail: `refused to continue after ${MAX_CONVERGENCE_PASSES} passes`,
            removedWindowIds: [...batch.removals],
          });
          return {
            ok: false,
            error: new CommandError({
              code: "timeout",
              message: `reconciliation did not converge after ${MAX_CONVERGENCE_PASSES} passes`,
            }),
          };
        }),
      );

    const mergePendingBatch = (batch: ReconcileBatch): void => {
      pendingBatch = {
        removals: new Set([...batch.removals, ...pendingBatch.removals]),
        closures: new Set([...(batch.closures ?? []), ...(pendingBatch.closures ?? [])]),
        focusSignals: [...batch.focusSignals, ...pendingBatch.focusSignals],
      };
    };

    const lifecycleLoop = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        while (!stopping && !stopped && pendingCycle !== null) {
          const completion = pendingCycle;
          const batch = pendingBatch;
          pendingCycle = null;
          pendingBatch = { removals: new Set(), focusSignals: [] };
          const interrupted: CycleResult = {
            ok: false,
            error: new CommandError({
              code: "internal_error",
              message: "reconciliation was interrupted",
            }),
          };
          const result = yield* Effect.onInterrupt(runConvergentCycle(batch), () =>
            Deferred.succeed(completion, interrupted),
          );
          if (!result.ok) mergePendingBatch(batch);
          yield* Deferred.succeed(completion, result);
          if (reconcileAgain) {
            reconcileAgain = false;
            pendingCycle ??= yield* Deferred.make<CycleResult>();
          }
        }
        lifecycleRunning = false;
        if (!stopping && !stopped && pendingCycle !== null) yield* startLifecycleLoop();
      });

    const startLifecycleLoop = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (lifecycleRunning || stopping || stopped) return;
        lifecycleRunning = true;
        yield* forkInSet(lifecycleLoop());
      });

    const requestReconcile = (awaitSettled: boolean): Effect.Effect<void, CommandError> =>
      Effect.gen(function* () {
        if (stopping || stopped) return;
        const completion = pendingCycle ?? (yield* Deferred.make<CycleResult>());
        pendingCycle = completion;
        yield* startLifecycleLoop();
        if (awaitSettled) {
          const result = yield* Deferred.await(completion);
          if (!result.ok) return yield* Effect.fail(result.error);
        }
      });

    const gatedReconcile = (): Effect.Effect<void, CommandError> => requestReconcile(true);

    /** A known focus target needs no inventory round trips before its first
     * guarded write. Changed topology/removals still take the full observe path. */
    const prioritizeKnownFocus = (batch: ReconcileBatch): Effect.Effect<void> =>
      Effect.gen(function* () {
        for (const id of batch.focusSignals.splice(0)) applyFocusSignal(id);
        applyPendingFocusSignals();
        if (
          world.paused ||
          queue.isRecovering() ||
          verifiedTopologyGeneration !== topologyEventGeneration
        )
          return;
        const id = world.focusIntent?.id;
        const workspace = id === undefined ? undefined : workspaceContaining(id);
        if (
          id === undefined ||
          batch.removals.has(id) ||
          workspace === undefined ||
          workspace.visibleOnDisplay !== null ||
          // A parked intent workspace is only revealed when focus selection
          // AGREES (fresh signal for that window, or a command focused one of
          // its members). A deliberate workspace focus — e.g. an empty
          // workspace — must not be overridden by the stale previous intent,
          // or the parked window flickers between parked and tiled frames.
          workspace.name !== world.focusedWorkspace
        )
          return;
        const displayId = workspaceFocusDisplay(world, workspace.name);
        if (displayId !== null)
          yield* Effect.ignore(revealFocusedMember(workspace.name, displayId));
      });

    // ------------------------------------------------------------------
    // Compound command transaction core — pure reducer → scoped plan →
    // verified executor → atomic commit with buffered events.
    //
    //   runExclusive (semaphore) — whole operation holds the reconcile mutex.
    //   CAPTURE  (interruptible) — identity+frame from the ADAPTER; missing
    //                              required window ⇒ inventory_stale, zero
    //                              mutations.
    //   TENTATIVE (interruptible) — strict validations, PURE reducer over an
    //                              isolated draft, scoped plan build, paused
    //                              check, sequential verified writes.
    //   FINALIZE (uninterruptible, onExit) — success: atomic committed swap +
    //                              buffered event flush; failure OR
    //                              interruption: draft discarded and
    //                              identity-checked frame compensation with
    //                              readback verification; impossibility ⇒
    //                              degraded health (never unguarded retries).
    // ------------------------------------------------------------------

    type BufferedEvent = { topic: DomainTopic; payload: Parameters<EventBus["publish"]>[1] };

    type CompoundIntent =
      | { kind: "retile"; workspace: WorkspaceName }
      | { kind: "park"; workspace: WorkspaceName; displayId: DisplayId | null };

    /** Physical frame capture WITH identity for safe compensation. */
    interface CapturedFrame {
      readonly id: WindowId;
      readonly identity: string;
      readonly frame: Frame;
      /** Precondition handed to the adapter's ATOMIC identity-guarded write. */
      readonly expected: ExpectedWindowIdentity;
    }

    type TrackedWindowIds =
      | { readonly kind: "known"; readonly ids: readonly WindowId[] }
      | { readonly kind: "deferred"; readonly resolve: () => readonly WindowId[] | null };

    interface PlannedWrite {
      readonly windowId: WindowId;
      readonly frame: Frame;
      readonly tolerance?: number | undefined;
      readonly parkingWorkspace?: WorkspaceName | undefined;
      readonly parkingDisplayId?: DisplayId | undefined;
    }

    // --- pure state operations over an explicit World parameter ---

    const primaryDisplayIn = (w: World): DisplayObservation | undefined =>
      w.topology.displays.find((d) => d.primary) ?? w.topology.displays[0];

    const displayOfIn = (w: World, id: DisplayId | null): DisplayObservation | undefined =>
      id === null ? undefined : w.topology.displays.find((d) => d.id === id);

    const ensureWorkspaceIn = (w: World, name: string): World => {
      if (w.workspaces.has(name)) return w;
      const focusedVisible =
        w.focusedWorkspace !== null
          ? w.workspaces.get(w.focusedWorkspace)?.visibleOnDisplay
          : undefined;
      const created: WorkspaceState = {
        name,
        mode: "bsp",
        tree: { kind: "leaf", windowId: EMPTY_TREE_LEAF },
        floating: new Set(),
        visibleOnDisplay: focusedVisible ?? primaryDisplayIn(w)?.id ?? null,
        preferredDisplay: null,
        pinnedDisplayOverride: null,
        parkedFrames: new Map(),
        lastFocusedMember: null,
      };
      return { ...w, workspaces: new Map(w.workspaces).set(name, created) };
    };

    const workspaceContainingIn = (w: World, windowId: WindowId): WorkspaceState | undefined =>
      [...w.workspaces.values()].find(
        (ws) => tiledMembers(ws.tree).includes(windowId) || ws.floating.has(windowId),
      );

    /** Shared logical insertion planning for automatic placement and command drafts. */
    const insertTiledIntoIn = (
      w: World,
      wsName: string,
      windowId: WindowId,
      framesWorld: World,
      besideHint?: WindowId | null,
      axis?: SplitAxis,
    ): World => {
      const withWs = ensureWorkspaceIn(w, wsName);
      const ws = withWs.workspaces.get(wsName);
      if (ws === undefined) return withWs;
      const insertionHost = insertionDisplay(withWs, ws, undefined);
      const settings = effectiveSettings(config, wsName, insertionHost?.id);
      const plan = planWindowInsertion({
        world: withWs,
        workspace: ws,
        newId: windowId,
        margins: settings.margins,
        gap: settings.gap,
        resolve: constraintsResolver((id) => {
          const obs = framesWorld.windows.get(id);
          return obs === undefined ? {} : constraintsFor(obs);
        }),
        beside: besideHint,
        axis,
      });
      // Commands must retain membership even without a display; their layout verification
      // rejects infeasible geometry before committing the draft.
      const tree =
        plan?.tree ??
        (isEmptyTree(ws.tree)
          ? { kind: "leaf" as const, windowId }
          : (insertLeaf(ws.tree, firstLeaf(ws.tree)!, windowId) ?? ws.tree));
      return {
        ...withWs,
        workspaces: new Map(withWs.workspaces).set(wsName, {
          ...ws,
          tree,
        }),
      };
    };

    const moveWindowBetweenWorkspacesIn = (
      w: World,
      windowId: WindowId,
      workspaceName: string,
      framesWorld: World,
    ): World => {
      const source = workspaceContainingIn(w, windowId);
      if (source?.name === workspaceName) return w;
      const wasFloating = source?.floating.has(windowId) ?? false;
      let next = w;
      if (source !== undefined) {
        next = {
          ...next,
          workspaces: new Map(next.workspaces).set(
            source.name,
            removeFromMembership(windowId, source),
          ),
        };
      }
      const destinationExisted = next.workspaces.has(workspaceName);
      next = ensureWorkspaceIn(next, workspaceName);
      if (!destinationExisted) {
        const created = next.workspaces.get(workspaceName)!;
        next = {
          ...next,
          workspaces: new Map(next.workspaces).set(workspaceName, {
            ...created,
            visibleOnDisplay: null,
          }),
        };
      }
      const target = next.workspaces.get(workspaceName)!;
      if (wasFloating) {
        return {
          ...next,
          workspaces: new Map(next.workspaces).set(workspaceName, {
            ...target,
            floating: new Set(target.floating).add(windowId),
          }),
        };
      }
      return insertTiledIntoIn(next, workspaceName, windowId, framesWorld);
    };

    /** Reveal a workspace on a display inside the DRAFT: parks the displaced
     * workspace's intent (carrying its ORIGINAL display) and queues retiles. */
    const revealIn = (
      draft0: World,
      intents: CompoundIntent[],
      wsName: string,
      displayId: DisplayId,
    ): World => {
      let draft = ensureWorkspaceIn(draft0, wsName);
      const displaced = [...draft.workspaces.values()].find(
        (w) => w.visibleOnDisplay === displayId && w.name !== wsName,
      );
      if (displaced !== undefined) {
        intents.push({
          kind: "park",
          workspace: displaced.name,
          displayId: displaced.visibleOnDisplay,
        });
        draft = {
          ...draft,
          workspaces: new Map(draft.workspaces).set(displaced.name, {
            ...displaced,
            visibleOnDisplay: null,
          }),
        };
      }
      const ws = draft.workspaces.get(wsName)!;
      draft = {
        ...draft,
        workspaces: new Map(draft.workspaces).set(wsName, { ...ws, visibleOnDisplay: displayId }),
      };
      intents.push({ kind: "retile", workspace: wsName });
      return draft;
    };

    // --- scoped plan builder (pure) ---

    interface PlanAccessors {
      observationOf(id: WindowId): WindowObservation | undefined;
      constraintsFor(obs: WindowObservation): Constraints;
      settingsFor(name: string, displayId?: DisplayId): EffectiveWorkspaceSettings;
      ignoredSurface(obs: WindowObservation): boolean;
    }

    type BuiltPlan =
      | {
          ok: true;
          writes: PlannedWrite[];
          targets: PlannedWrite[];
          draft: World;
          policy: LayoutPolicy | null;
        }
      | { ok: false; error: CommandError };

    const buildCompoundPlan = (
      start: World,
      intents: readonly CompoundIntent[],
      acc: PlanAccessors,
      policies?: readonly LayoutPolicy[],
    ): BuiltPlan => {
      const writes: PlannedWrite[] = [];
      const targets: PlannedWrite[] = [];
      let draft = start;
      let selectedPolicy: LayoutPolicy | null = null;

      const planRetile = (wsName: WorkspaceName): CommandError | null => {
        const ws = draft.workspaces.get(wsName);
        if (ws === undefined || ws.mode !== "bsp") return null;
        const display = displayOfIn(draft, ws.visibleOnDisplay);
        if (display === undefined) {
          if (ws.visibleOnDisplay !== null) {
            return new CommandError({
              code: "topology_unstable",
              message: `display ${ws.visibleOnDisplay} hosting workspace ${wsName} is gone`,
            });
          }
          return null; // not visible anywhere — nothing to tile
        }
        const settings = acc.settingsFor(wsName, display.id);
        const resolver = constraintsResolver((id) => {
          const obs = acc.observationOf(id);
          return obs === undefined ? undefined : acc.constraintsFor(obs);
        });
        const plan = planLayout(
          {
            tree: ws.tree,
            content: contentRect(display, settings.margins),
            gap: settings.gap,
            resolve: resolver,
          },
          policies,
        );
        if (!plan.feasible) {
          return new CommandError({
            code: "geometry_rejected",
            message: `layout infeasible for workspace ${wsName}`,
          });
        }
        selectedPolicy = plan.policy;
        if (ws.parkedFrames.size > 0) {
          draft = {
            ...draft,
            workspaces: new Map(draft.workspaces).set(wsName, {
              ...ws,
              parkedFrames: new Map(),
            }),
          };
        }
        for (const [id, frame] of plan.frames) {
          const obs = acc.observationOf(id);
          if (obs === undefined || obs.minimized || obs.hidden) continue;
          targets.push({ windowId: id, frame });
          if (!withinTolerance(obs.frame, frame, DEFAULT_TOLERANCE)) {
            writes.push({ windowId: id, frame });
          }
        }
        for (const { id, frame } of floatingRestores(ws, display, acc.observationOf)) {
          targets.push({ windowId: id, frame });
          const obs = acc.observationOf(id);
          if (obs === undefined) continue;
          if (!withinTolerance(obs.frame, frame, DEFAULT_TOLERANCE)) {
            writes.push({ windowId: id, frame });
          }
        }
        return null;
      };

      const planPark = (
        wsName: WorkspaceName,
        originalDisplayId: DisplayId | null,
      ): CommandError | null => {
        const ws = draft.workspaces.get(wsName);
        if (ws === undefined) return null;
        // Park on the display the workspace ORIGINALLY occupied — visibility
        // was already cleared in the draft, so the intent carries it.
        const display = originalDisplayId
          ? displayOfIn(draft, originalDisplayId)
          : (displayOfIn(
              draft,
              ws.visibleOnDisplay ?? ws.pinnedDisplayOverride ?? ws.preferredDisplay,
            ) ?? primaryDisplayIn(draft));
        if (display === undefined) {
          if (originalDisplayId !== null) {
            return new CommandError({
              code: "topology_unstable",
              message: `display ${originalDisplayId} hosting displaced workspace ${wsName} is gone`,
            });
          }
          return null;
        }
        const memberIds = [...tiledMembers(ws.tree), ...ws.floating].filter(
          (id) => id !== EMPTY_TREE_LEAF && draft.windows.has(id),
        );
        for (const id of memberIds) {
          const observation = draft.windows.get(id);
          if (observation === undefined) continue;
          if (
            observation.minimized ||
            observation.hidden ||
            classify(observation) === "transient" ||
            acc.ignoredSurface(observation)
          ) {
            continue;
          }
          const intended = ws.parkedFrames.get(id);
          if (
            intended !== undefined &&
            withinTolerance(observation.frame, intended, PARKING_ACCEPTANCE_PT)
          ) {
            continue; // already at durable intent
          }
          const size = { width: observation.frame.width, height: observation.frame.height };
          let chosen: (typeof CORNER_PRIORITY)[number] | null = null;
          let visibility = defaultParkingVisibility();
          for (const corner of CORNER_PRIORITY) {
            const fact = findParkingFact(draft.parkingFacts, display, corner);
            visibility = fact?.visibility ?? defaultParkingVisibility();
            const target = cornerTarget(display, corner, size, visibility);
            if (cornerFeasible(target, display.id, draft.topology.displays)) {
              chosen = corner;
              break;
            }
          }
          const corner = chosen ?? "bottomLeft";
          const target = cornerTarget(display, corner, size, visibility);
          writes.push({
            windowId: id,
            frame: target,
            tolerance: PARKING_ACCEPTANCE_PT,
            parkingWorkspace: wsName,
            parkingDisplayId: display.id,
          });
          targets.push({
            windowId: id,
            frame: target,
            tolerance: PARKING_ACCEPTANCE_PT,
            parkingWorkspace: wsName,
            parkingDisplayId: display.id,
          });
          draft = {
            ...draft,
            workspaces: new Map(draft.workspaces).set(wsName, {
              ...draft.workspaces.get(wsName)!,
              parkedFrames: new Map(ws.parkedFrames).set(id, target),
            }),
          };
          const existingFact = findParkingFact(draft.parkingFacts, display, corner);
          draft = {
            ...draft,
            parkingFacts: withParkingFact(draft.parkingFacts, {
              displayId: display.id,
              corner,
              visibility,
              fingerprint:
                existingFact?.fingerprint ??
                `${display.id}|${display.scale}|${JSON.stringify(display.frame)}|${JSON.stringify(display.workArea)}`,
            }),
          };
        }
        return null;
      };

      for (const intent of intents) {
        const error =
          intent.kind === "retile"
            ? planRetile(intent.workspace)
            : planPark(intent.workspace, intent.displayId);
        if (error !== null) return { ok: false, error };
      }
      return { ok: true, writes, targets, draft, policy: selectedPolicy };
    };

    interface CompoundCtx {
      preFrames: CapturedFrame[];
      events: BufferedEvent[];
      intents: CompoundIntent[];
      draft: World;
      finalDraft: World;
      learning: LearningStore;
      persistedLearning: LearningStore;
      observationRevision: string;
      observationStoreFailed: boolean;
      learningDirty: boolean;
      shutdownRestores: Array<{
        readonly windowId: WindowId;
        readonly frame: Frame;
        readonly displayId: DisplayId;
      }>;
      committed: boolean;
      noOp: boolean;
      preserveLearning: boolean;
      appliedActions: number;
      focusedWindow: WindowId | null;
    }

    const rollbackCompound = (ctx: CompoundCtx): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (!ctx.preserveLearning) {
          learning = ctx.learning;
          persistedLearning = ctx.persistedLearning;
          observationRevision = ctx.observationRevision;
          observationStoreFailed = ctx.observationStoreFailed;
          learningDirty = ctx.learningDirty;
          syncProfiles();
        }
        let incomplete = false;
        for (const cap of [...ctx.preFrames].reverse()) {
          const observedNow = yield* Effect.result(adapter.getWindow(cap.id));
          if (observedNow._tag === "Failure" || observedNow.success === null) {
            incomplete = true;
            continue;
          }
          if (windowIdentityFingerprint(observedNow.success) !== cap.identity) {
            incomplete = true;
            bus.publish("diagnostic", {
              code: "rollback_identity_changed",
              detail: `window ${cap.id}: replacement detected; compensation skipped`,
            });
            continue;
          }
          if (withinTolerance(observedNow.success.frame, cap.frame, DEFAULT_TOLERANCE)) continue;
          const written = yield* Effect.result(
            adapter.setWindowFrame(cap.id, { ...cap.frame }, { ...cap.expected }),
          );
          if (written._tag === "Failure") {
            incomplete = true;
            bus.publish("diagnostic", {
              code: "rollback_write_refused",
              detail: `window ${cap.id}: restoration refused (${written.failure.code})`,
            });
            continue;
          }
          if (!withinTolerance(written.success.observed, cap.frame, DEFAULT_TOLERANCE)) {
            incomplete = true;
          }
        }
        if (incomplete) setHealth("degraded", "rollback_incomplete");
        if (ctx.preserveLearning) yield* persistLearningBestEffort();
      });

    /**
     * Execute a compound command transactionally (see block comment above).
     */
    const executeCompound = (
      trackedIds: TrackedWindowIds,
      reduce: (tools: {
        intents: CompoundIntent[];
        buffer: BufferedEvent[];
        /** Committed world at entry — topology-policy frame source. */
        base: World;
      }) => (world0: World) => World,
      validateDraft?: (draft: World) => CommandError | null,
      focusAfter?: (draft: World) => WindowId | null,
      retryLayoutPolicies = false,
      prepare?: () => CommandError | null,
    ): Effect.Effect<void, CommandError> =>
      runExclusive(
        Effect.gen(function* () {
          const prepareError = prepare?.() ?? null;
          if (prepareError !== null) return yield* Effect.fail(prepareError);
          // ---- capture phase: INTERRUPTIBLE, before any mutation. A
          // required affected window that is missing/unreadable fails
          // inventory_stale with ZERO mutations performed.
          const preFrames: CapturedFrame[] = [];
          const capturedIds =
            trackedIds.kind === "deferred" ? trackedIds.resolve() : trackedIds.ids;
          if (capturedIds === null) return;
          for (const id of capturedIds) {
            const current = yield* Effect.result(adapter.getWindow(id));
            if (current._tag === "Failure" || current.success === null) {
              return yield* Effect.fail(
                new CommandError({
                  code: "inventory_stale",
                  message: `affected window ${id} could not be captured`,
                }),
              );
            }
            const captured = current.success;
            const identity = windowIdentityFingerprint(captured);
            preFrames.push({
              id,
              identity,
              frame: { ...captured.frame },
              // REQUIRED-NULLABLE semantics collapse into one exact token:
              // subrole is ALWAYS present as null or the real value.
              expected: { fingerprint: identity },
            });
          }
          const ctx: CompoundCtx = {
            preFrames,
            events: [],
            intents: [],
            draft: world,
            finalDraft: world,
            learning,
            persistedLearning,
            observationRevision,
            observationStoreFailed,
            learningDirty,
            shutdownRestores: [],
            committed: false,
            noOp: false,
            preserveLearning: false,
            appliedActions: 0,
            focusedWindow: null,
          };

          // ---- tentative phase; finalize on ANY exit incl. interruption.
          return yield* Effect.onExit(
            Effect.gen(function* () {
              if (queue.isRecovering()) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "internal_error",
                    message: "engine recovery in progress",
                  }),
                );
              }
              const windowsFresh = yield* Effect.result(validatedWindows());
              if (windowsFresh._tag === "Failure") {
                return yield* Effect.fail(
                  new CommandError({
                    code: "inventory_stale",
                    message: "window inventory invalid",
                  }),
                );
              }
              const topoFresh = yield* Effect.result(validatedTopology());
              if (topoFresh._tag === "Failure") {
                return yield* Effect.fail(
                  new CommandError({
                    code: "topology_unstable",
                    message: "topology observation invalid",
                  }),
                );
              }
              ctx.draft = {
                ...world,
                topology: topoFresh.success,
                windows: new Map(windowsFresh.success.map((o) => [o.id, o])),
              };
              const draftError = validateDraft?.(ctx.draft) ?? null;
              if (draftError !== null) return yield* Effect.fail(draftError);
              const freshDraft = ctx.draft;
              ctx.draft = reduce({ intents: ctx.intents, buffer: ctx.events, base: world })(
                freshDraft,
              );
              if (ctx.draft === freshDraft && ctx.intents.length === 0 && ctx.events.length === 0) {
                ctx.noOp = true;
                return ctx.draft;
              }
              const built = buildCompoundPlan(ctx.draft, ctx.intents, {
                observationOf: (id) => ctx.draft.windows.get(id),
                constraintsFor: (obs) => constraintsFor(obs),
                settingsFor: (name, displayId) => effectiveSettings(config, name, displayId),
                ignoredSurface: (obs) =>
                  classify(obs) !== "normal" &&
                  classify(obs) !== "transient" &&
                  !overrides.managed.has(obs.id),
              });
              if (!built.ok) return yield* Effect.fail(built.error);
              if (world.paused && built.writes.length > 0) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "paused",
                    message: "engine is paused; required geometry plan suppressed",
                  }),
                );
              }
              let applied = 0;
              let finalDraft = built.draft;
              const captured = new Map(ctx.preFrames.map((frame) => [frame.id, frame]));
              const movementEvidence = new Map<WindowId, WindowObservation>();
              const observeMovement = (observation: WindowObservation): void => {
                movementEvidence.set(observation.id, observation);
              };
              const refreshCaptured = (start: World) =>
                Effect.gen(function* () {
                  const windows = new Map(start.windows);
                  for (const cap of ctx.preFrames) {
                    const current = yield* Effect.result(adapter.getWindow(cap.id));
                    if (
                      current._tag === "Failure" ||
                      current.success === null ||
                      windowIdentityFingerprint(current.success) !== cap.identity
                    ) {
                      return yield* Effect.fail(
                        new CommandError({
                          code: "inventory_stale",
                          message: `window ${cap.id} changed during layout fallback`,
                        }),
                      );
                    }
                    const retained = movementEvidence.get(cap.id);
                    windows.set(
                      cap.id,
                      retained === undefined
                        ? current.success
                        : { ...current.success, capabilities: retained.capabilities },
                    );
                  }
                  return { ...start, windows };
                });
              const retryPolicies = (start: World) =>
                Effect.gen(function* () {
                  ctx.preserveLearning = true;
                  let retryDraft = start;
                  let lastError = new CommandError({
                    code: "geometry_rejected",
                    message: "all layout policies failed physical verification",
                  });
                  const selectedIndex =
                    built.policy === null
                      ? -1
                      : POLICY_CHAIN.findIndex((policy) => policy === built.policy);
                  for (const policy of POLICY_CHAIN.slice(selectedIndex + 1)) {
                    retryDraft = yield* refreshCaptured(retryDraft);
                    const retryBuilt = buildCompoundPlan(
                      retryDraft,
                      ctx.intents,
                      {
                        observationOf: (id) => retryDraft.windows.get(id),
                        constraintsFor: (obs) => constraintsFor(obs),
                        settingsFor: (name, displayId) =>
                          effectiveSettings(config, name, displayId),
                        ignoredSurface: (obs) =>
                          classify(obs) !== "normal" &&
                          classify(obs) !== "transient" &&
                          !overrides.managed.has(obs.id),
                      },
                      [policy],
                    );
                    if (!retryBuilt.ok) {
                      lastError = retryBuilt.error;
                      continue;
                    }
                    let attemptDraft = retryBuilt.draft;
                    let verified = true;
                    for (const wr of retryBuilt.writes) {
                      const observation = attemptDraft.windows.get(wr.windowId);
                      const cap = captured.get(wr.windowId);
                      if (observation === undefined) {
                        return yield* Effect.fail(
                          new CommandError({
                            code: "inventory_stale",
                            message: `window ${wr.windowId} vanished during layout fallback`,
                          }),
                        );
                      }
                      const result = yield* Effect.result(
                        writeFrame(
                          wr.windowId,
                          wr.frame,
                          wr.tolerance,
                          wr.parkingDisplayId,
                          attemptDraft.topology.displays,
                          observation,
                          cap?.expected,
                          observeMovement,
                        ),
                      );
                      if (result._tag === "Failure") {
                        if (result.failure.code === "inventory_stale") {
                          return yield* Effect.fail(
                            new CommandError({
                              code: "inventory_stale",
                              message: `window ${wr.windowId}: ${result.failure.message}`,
                            }),
                          );
                        }
                        lastError = new CommandError({
                          code: mapStepCode(result.failure.code),
                          message: `window ${wr.windowId}: ${result.failure.message}`,
                        });
                        retryDraft = yield* refreshCaptured(attemptDraft);
                        verified = false;
                        break;
                      }
                      attemptDraft = {
                        ...attemptDraft,
                        windows: new Map(attemptDraft.windows).set(wr.windowId, {
                          ...observation,
                          frame: result.success.frame,
                        }),
                      };
                      if (result.success.outcome === "progressing") {
                        lastError = new CommandError({
                          code: "geometry_rejected",
                          message: `window ${wr.windowId} did not settle for ${policy} layout`,
                        });
                        retryDraft = yield* refreshCaptured(attemptDraft);
                        verified = false;
                        break;
                      }
                    }
                    if (!verified) continue;
                    attemptDraft = yield* refreshCaptured(attemptDraft);
                    const targetsVerified = retryBuilt.targets.every((target) => {
                      const observation = attemptDraft.windows.get(target.windowId);
                      return (
                        observation !== undefined &&
                        withinTolerance(
                          observation.frame,
                          target.frame,
                          target.tolerance ?? DEFAULT_TOLERANCE,
                        )
                      );
                    });
                    if (targetsVerified) {
                      return { draft: attemptDraft, writes: retryBuilt.writes.length };
                    }
                    lastError = new CommandError({
                      code: "geometry_rejected",
                      message: `${policy} layout did not settle at every target`,
                    });
                    retryDraft = attemptDraft;
                  }
                  return yield* Effect.fail(lastError);
                });
              const writeOperations: PlatformBatchOperation[] = built.writes.map((wr, index) => ({
                operationId: `write:${index}:${wr.windowId}`,
                kind: "setFrame",
                windowId: wr.windowId,
                frame: wr.frame,
                expectedIdentity: captured.get(wr.windowId)!.expected,
              }));
              const focusId = focusAfter?.(built.draft) ?? null;
              const focusCapture = focusId === null ? undefined : captured.get(focusId);
              const operations: PlatformBatchOperation[] = [...writeOperations];
              if (focusId !== null && focusCapture !== undefined) {
                operations.push({
                  operationId: `focus:${focusId}`,
                  kind: "focus",
                  windowId: focusId,
                  expectedIdentity: focusCapture.expected,
                  dependsOn: writeOperations
                    .filter((operation) => operation.windowId === focusId)
                    .map((operation) => operation.operationId),
                });
              }
              const sequentialBatch = () =>
                Effect.gen(function* () {
                  const results: PlatformBatchOperationResult[] = [];
                  for (const operation of operations) {
                    if (operation.kind === "focus") {
                      const outcome = yield* Effect.result(
                        adapter.focusWindow(operation.windowId, operation.expectedIdentity),
                      );
                      results.push(
                        outcome._tag === "Failure"
                          ? { operationId: operation.operationId, error: outcome.failure }
                          : { operationId: operation.operationId, ...outcome.success },
                      );
                      continue;
                    }
                    const outcome = yield* Effect.result(
                      adapter.setWindowFrame(
                        operation.windowId,
                        operation.frame,
                        operation.expectedIdentity,
                      ),
                    );
                    if (outcome._tag === "Failure") {
                      results.push({ operationId: operation.operationId, error: outcome.failure });
                      continue;
                    }
                    const write = outcome.success;
                    const result: Mutable<PlatformBatchOperationResult> = {
                      operationId: operation.operationId,
                      requested: write.requested,
                      observed: write.observed,
                      stable: write.stable,
                      stableReads: write.stableReads,
                    };
                    if (write.errorKind !== undefined) result.error = { code: write.errorKind };
                    results.push(result);
                  }
                  return {
                    operations: results,
                    completed: results.filter((result) => result.error === undefined).length,
                    failed: results.filter((result) => result.error !== undefined).length,
                  };
                });
              beginCommandFocus(focusId);
              const batch = yield* Effect.mapError(
                operations.length === 0
                  ? Effect.succeed({ operations: [], completed: 0, failed: 0 })
                  : (adapter.executeBatch?.({ operations }) ?? sequentialBatch()),
                (error) =>
                  new CommandError({
                    code: mapStepCode(error.code),
                    message: error.detail ?? "native batch failed",
                  }),
              );
              rememberCommandFocusEcho(focusId, batch.operations[built.writes.length]?.focused);
              const fatalBatchResult = built.writes
                .map((_, index) => batch.operations[index])
                .find(
                  (result) =>
                    result?.error?.code === "stale" || result?.error?.code === "not_found",
                );
              if (fatalBatchResult?.error !== undefined) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "inventory_stale",
                    message:
                      fatalBatchResult.error.detail ?? "window identity changed during batch",
                  }),
                );
              }
              const batchObservations = new Map(finalDraft.windows);
              const learnedBatchClamp = new Set<WindowId>();
              for (let index = 0; index < built.writes.length; index += 1) {
                const wr = built.writes[index]!;
                const result = batch.operations[index]!;
                const observation = batchObservations.get(wr.windowId);
                if (observation === undefined || result.observed === undefined) continue;
                const observed = result.observed;
                finalDraft = {
                  ...finalDraft,
                  windows: new Map(finalDraft.windows).set(wr.windowId, {
                    ...observation,
                    frame: observed,
                  }),
                };
                if (
                  (result.error === undefined ||
                    result.error.code === "rejected" ||
                    result.error.code === "not_controllable") &&
                  result.stable === true &&
                  (result.stableReads ?? 0) >= 3
                ) {
                  const failedAxes = (["x", "y"] as const).filter(
                    (axis) =>
                      Math.abs(wr.frame[axis] - observation.frame[axis]) >
                        (wr.tolerance ?? DEFAULT_TOLERANCE) &&
                      Math.abs(observed[axis] - observation.frame[axis]) <=
                        (wr.tolerance ?? DEFAULT_TOLERANCE),
                  );
                  if (failedAxes.length > 0) {
                    observeMovement({
                      ...observation,
                      frame: observed,
                      capabilities: {
                        ...observation.capabilities,
                        movable: "inconclusive",
                        movableEvidence: "geometry_operation",
                      },
                    });
                    bus.publish("diagnostic", {
                      code: "geometry_move_refused",
                      detail: `window ${wr.windowId} failed ${failedAxes.join("/")}; request=${JSON.stringify(wr.frame)}; readback=${JSON.stringify(observed)}`,
                    });
                  } else if (
                    Math.abs(observed.x - observation.frame.x) >
                      (wr.tolerance ?? DEFAULT_TOLERANCE) ||
                    Math.abs(observed.y - observation.frame.y) > (wr.tolerance ?? DEFAULT_TOLERANCE)
                  ) {
                    observeMovement({
                      ...observation,
                      frame: observed,
                      capabilities: {
                        ...observation.capabilities,
                        movable: "supported",
                        movableEvidence: "geometry_operation",
                      },
                    });
                  }
                }
                if (
                  hasStableSizeClampEvidence(
                    result,
                    observation,
                    wr.frame,
                    observed,
                    wr.tolerance ?? DEFAULT_TOLERANCE,
                  )
                ) {
                  learnFrom(
                    observation,
                    wr.frame,
                    "stableClamp",
                    observed,
                    result.stableReads,
                    true,
                  );
                  learnedBatchClamp.add(wr.windowId);
                }
              }
              let recoveredWithFallback = false;
              for (let index = 0; index < built.writes.length; index += 1) {
                const wr = built.writes[index]!;
                const batchResult = batch.operations[index]!;
                const observation = batchObservations.get(wr.windowId)!;
                const observed = batchResult.observed ?? observation.frame;
                const tolerance = wr.tolerance ?? DEFAULT_TOLERANCE;
                const stableSizeClamp = hasStableSizeClampEvidence(
                  batchResult,
                  observation,
                  wr.frame,
                  observed,
                  tolerance,
                );
                const rejectedClamp =
                  stableSizeClamp &&
                  (batchResult.error?.code === "rejected" ||
                    batchResult.error?.code === "not_controllable");
                if (batchResult.error !== undefined && !rejectedClamp) {
                  if (
                    retryLayoutPolicies &&
                    batchResult.error.code !== "stale" &&
                    batchResult.error.code !== "not_found"
                  ) {
                    if (batchResult.observed !== undefined) {
                      finalDraft = {
                        ...finalDraft,
                        windows: new Map(finalDraft.windows).set(wr.windowId, {
                          ...observation,
                          frame: batchResult.observed,
                        }),
                      };
                    }
                    const fallback = yield* Effect.result(retryPolicies(finalDraft));
                    if (fallback._tag === "Failure") return yield* Effect.fail(fallback.failure);
                    finalDraft = fallback.success.draft;
                    applied += fallback.success.writes;
                    recoveredWithFallback = true;
                    break;
                  }
                  return yield* Effect.fail(
                    new CommandError({
                      code: mapStepCode(batchResult.error.code),
                      message: `window ${wr.windowId}: ${batchResult.error.detail ?? "native batch operation failed"}`,
                    }),
                  );
                }
                const classifiedOutcome = classifyWrite({
                  requested: wr.frame,
                  observed,
                  tolerance,
                  stable: batchResult.stable ?? false,
                  constraints: constraintsFor(observation),
                  initialFrame: firstSeen.get(wr.windowId) ?? observation.frame,
                  previousObserved: observation.frame,
                  acceptStablePositionClamp: wr.parkingDisplayId !== undefined,
                });
                const nativeConfirmedSizeClamp = stableSizeClamp;
                const outcome = nativeConfirmedSizeClamp ? "stableClamp" : classifiedOutcome;
                const confirmedStableClamp = outcome === "stableClamp" && nativeConfirmedSizeClamp;
                const parkingSafe =
                  wr.parkingDisplayId === undefined ||
                  (!finalDraft.topology.displays.some((display) =>
                    containsPoint(display.frame, center(observed)),
                  ) &&
                    cornerFeasible(observed, wr.parkingDisplayId, finalDraft.topology.displays));
                const acceptedInitial =
                  parkingSafe &&
                  (outcome === "exact" ||
                    outcome === "constrained" ||
                    (outcome === "stableClamp" &&
                      (wr.parkingDisplayId !== undefined || confirmedStableClamp)));
                const result = acceptedInitial
                  ? { _tag: "Success" as const, success: { frame: observed, outcome } }
                  : yield* Effect.result(
                      writeFrame(
                        wr.windowId,
                        wr.frame,
                        wr.tolerance,
                        wr.parkingDisplayId,
                        finalDraft.topology.displays,
                        observation,
                        captured.get(wr.windowId)?.expected,
                        observeMovement,
                      ),
                    );
                if (result._tag === "Failure") {
                  if (retryLayoutPolicies && result.failure.code !== "inventory_stale") {
                    const fallback = yield* Effect.result(retryPolicies(finalDraft));
                    if (fallback._tag === "Failure") return yield* Effect.fail(fallback.failure);
                    finalDraft = fallback.success.draft;
                    applied += fallback.success.writes;
                    recoveredWithFallback = true;
                    break;
                  }
                  return yield* Effect.fail(
                    new CommandError({
                      code: mapStepCode(result.failure.code),
                      message: `window ${wr.windowId}: ${result.failure.message}; target=${JSON.stringify(wr.frame)}${result.failure.diagnostic === undefined ? "" : `; ${result.failure.diagnostic}`}`,
                    }),
                  );
                }
                if (result.success.outcome === "progressing") {
                  if (retryLayoutPolicies) {
                    finalDraft = {
                      ...finalDraft,
                      windows: new Map(finalDraft.windows).set(wr.windowId, {
                        ...observation,
                        frame: result.success.frame,
                      }),
                    };
                    const fallback = yield* Effect.result(retryPolicies(finalDraft));
                    if (fallback._tag === "Failure") return yield* Effect.fail(fallback.failure);
                    finalDraft = fallback.success.draft;
                    applied += fallback.success.writes;
                    recoveredWithFallback = true;
                    break;
                  }
                  return yield* Effect.fail(
                    new CommandError({
                      code: "geometry_rejected",
                      message: `window ${wr.windowId} did not settle at target`,
                    }),
                  );
                }
                if (observation !== undefined) {
                  if (acceptedInitial && !learnedBatchClamp.has(wr.windowId)) {
                    learnFrom(
                      observation,
                      wr.frame,
                      outcome,
                      observed,
                      confirmedStableClamp ? batchResult.stableReads : 1,
                      confirmedStableClamp,
                    );
                  }
                  finalDraft = {
                    ...finalDraft,
                    windows: new Map(finalDraft.windows).set(wr.windowId, {
                      ...observation,
                      frame: result.success.frame,
                    }),
                  };
                }
                if (wr.parkingWorkspace !== undefined) {
                  const workspace = finalDraft.workspaces.get(wr.parkingWorkspace);
                  if (workspace !== undefined) {
                    finalDraft = {
                      ...finalDraft,
                      workspaces: new Map(finalDraft.workspaces).set(wr.parkingWorkspace, {
                        ...workspace,
                        parkedFrames: new Map(workspace.parkedFrames).set(
                          wr.windowId,
                          result.success.frame,
                        ),
                      }),
                    };
                  }
                  const beforeParking = captured.get(wr.windowId);
                  if (beforeParking !== undefined && wr.parkingDisplayId !== undefined) {
                    ctx.shutdownRestores.push({
                      windowId: wr.windowId,
                      frame: { ...beforeParking.frame },
                      displayId: wr.parkingDisplayId,
                    });
                  }
                }
                applied += 1;
              }
              if (recoveredWithFallback) {
                // The initial native batch already attempted every write. The
                // successful fallback draft is authoritative for finalization.
                applied += built.writes.length;
              }
              if (retryLayoutPolicies && !recoveredWithFallback) {
                finalDraft = yield* refreshCaptured(finalDraft);
                const targetsVerified = built.targets.every((target) => {
                  const observation = finalDraft.windows.get(target.windowId);
                  return (
                    observation !== undefined &&
                    withinTolerance(
                      observation.frame,
                      target.frame,
                      target.tolerance ?? DEFAULT_TOLERANCE,
                    )
                  );
                });
                if (!targetsVerified) {
                  const fallback = yield* Effect.result(retryPolicies(finalDraft));
                  if (fallback._tag === "Failure") return yield* Effect.fail(fallback.failure);
                  finalDraft = fallback.success.draft;
                  applied += fallback.success.writes;
                }
              }
              const focusResult = batch.operations[built.writes.length];
              const focusObservation =
                focusId === null ? undefined : finalDraft.windows.get(focusId);
              if (
                focusResult !== undefined &&
                focusObservation !== undefined &&
                !focusSatisfied(focusResult, focusObservation)
              ) {
                return yield* Effect.fail(
                  new CommandError({
                    code: mapStepCode(focusResult.error?.code),
                    message: focusResult.error?.detail ?? `focus ${focusId} failed`,
                  }),
                );
              }
              if (focusId !== null && focusResult !== undefined) {
                ctx.focusedWindow = focusId;
                focusGeneration += 1;
                finalDraft = {
                  ...finalDraft,
                  focusIntent: { id: focusId, generation: focusGeneration },
                };
                finalDraft = recordFocusedMember(finalDraft, focusId, true);
                applied += 1;
              }
              ctx.appliedActions = applied;
              ctx.finalDraft = finalDraft;
              yield* Effect.uninterruptible(
                Effect.sync(() => {
                  ctx.committed = true;
                }),
              );
              return ctx.draft;
            }),
            (exit) =>
              Effect.gen(function* () {
                if (ctx.noOp) return;
                if (exit._tag === "Success" || ctx.committed) {
                  hasAuthoritativeFocus ||= ctx.focusedWindow !== null;
                  world = {
                    ...ctx.finalDraft,
                    profiles: new Map(learning.profiles),
                    epoch: ctx.finalDraft.epoch + 1,
                  };
                  // Persistence is deliberately NOT on the command path: the
                  // store save is synchronous, fsync-heavy IO (~16ms measured)
                  // and would tax every hotkey. Durable state flushes at the
                  // next converged reconcile and at engine stop instead.
                  for (const restore of ctx.shutdownRestores) {
                    shutdownRestoreIntents.set(restore.windowId, {
                      frame: restore.frame,
                      displayId: restore.displayId,
                    });
                  }
                  for (const event of ctx.events) bus.publish(event.topic, event.payload);
                  bus.publish("reconciliation", {
                    epoch: world.epoch,
                    plannedActions: ctx.appliedActions,
                    appliedSteps: ctx.appliedActions,
                  });
                  return;
                }
                yield* rollbackCompound(ctx);
              }),
          );
        }),
      );

    // ------------------------------------------------------------------
    // Focused-window / directional resolution (bean wm-pmys parity commands)
    // ------------------------------------------------------------------

    /** Authoritative focus, including dialogs; snapshot flags are bootstrap-only. */
    const anyFocusedObservation = (): WindowObservation | null => {
      if (hasAuthoritativeFocus) {
        return world.focusIntent === null
          ? null
          : (world.windows.get(world.focusIntent.id) ?? null);
      }
      for (const observation of world.windows.values()) {
        if (observation.focused) return observation;
      }
      return null;
    };

    /**
     * Engine-truth focus: the live focus intent from committed world —
     * engine-issued or adopted-from-change. Survives stale snapshots until
     * an authoritative newer platform change supersedes it (issue 6).
     */
    const logicalFocusedObservation = (): WindowObservation | null => {
      const intent = world.focusIntent;
      if (intent === null) return null;
      const observation = world.windows.get(intent.id);
      return observation !== undefined && classify(observation) === "normal" ? observation : null;
    };

    const isMemberOf = (workspace: WorkspaceState, windowId: WindowId): boolean =>
      tiledMembers(workspace.tree).includes(windowId) || workspace.floating.has(windowId);

    /** Live member ids (tiled + floating) of a workspace, stable order. */
    const memberIdsOf = (wsName: WorkspaceName | null | undefined): WindowId[] => {
      const ws = wsName === null || wsName === undefined ? undefined : world.workspaces.get(wsName);
      if (ws === undefined) return [];
      return [...tiledMembers(ws.tree), ...ws.floating].filter(
        (id) => id !== EMPTY_TREE_LEAF && world.windows.has(id),
      );
    };

    /** Live members of whichever workspace currently occupies a display. */
    const occupantIdsOfDisplay = (displayId: DisplayId | null): WindowId[] => {
      if (displayId === null) return [];
      const occupant = [...world.workspaces.values()].find(
        (ws) => ws.visibleOnDisplay === displayId,
      );
      return occupant === undefined ? [] : memberIdsOf(occupant.name);
    };

    // ------------------------------------------------------------------
    // (compound transaction core lives above — pure reducer/plan/executor)
    // ------------------------------------------------------------------

    /**
     * Focused target for moveFocusedWindowToWorkspace (review issue 5):
     * engine logical focus wins; otherwise an OBSERVED focused window is
     * used iff normal — if one exists but is not manageable the command
     * FAILS rather than guessing. The lastFocusedMember fallback applies
     * only when NO focused observation exists at all, and only when that
     * member is still live and still a member.
     */
    const resolveFocusedMoveTarget = (): Effect.Effect<WindowId, CommandError> =>
      Effect.gen(function* () {
        const logical = logicalFocusedObservation();
        if (logical !== null) return logical.id;
        const observed = anyFocusedObservation();
        if (observed !== null) {
          if (classify(observed) === "normal") return observed.id;
          return yield* Effect.fail(
            new CommandError({
              code: "window_not_manageable",
              message: "the focused window is not a manageable normal window",
            }),
          );
        }
        const wsName = world.focusedWorkspace;
        const ws = wsName === null ? undefined : world.workspaces.get(wsName);
        const candidate = ws?.lastFocusedMember ?? null;
        if (
          ws !== undefined &&
          candidate !== null &&
          world.windows.has(candidate) &&
          isMemberOf(ws, candidate)
        ) {
          return candidate;
        }
        return yield* Effect.fail(
          new CommandError({
            code: "window_not_found",
            message: "no focused window and no live fallback member in the focused workspace",
          }),
        );
      });

    const focusedWorkspaceForCommand = (): WorkspaceState | undefined => {
      const focused = logicalFocusedObservation() ?? anyFocusedObservation();
      const containing = focused === null ? undefined : workspaceContainingIn(world, focused.id);
      if (containing !== undefined) return containing;
      return world.focusedWorkspace === null
        ? undefined
        : world.workspaces.get(world.focusedWorkspace);
    };

    interface DirectionContext {
      readonly workspaceName: WorkspaceName;
      readonly workspace: WorkspaceState;
      readonly originId: WindowId;
      readonly focusCandidates: readonly DirectionalFocusCandidate[];
    }

    const directionContextIn = (source: World): DirectionContext | CommandError => {
      const wsName = source.focusedWorkspace;
      const workspace = wsName === null ? undefined : source.workspaces.get(wsName);
      if (wsName === null || workspace === undefined) {
        return new CommandError({ code: "workspace_not_found", message: "no focused workspace" });
      }
      if (workspace.mode !== "bsp") {
        return new CommandError({
          code: "window_not_manageable",
          message: `directional commands require a bsp-mode workspace (${wsName} is ${workspace.mode})`,
        });
      }
      const intentId = source.focusIntent?.id;
      const logical = intentId === undefined ? undefined : source.windows.get(intentId);
      const observed = hasAuthoritativeFocus
        ? undefined
        : [...source.windows.values()].find((observation) => observation.focused);
      const focusedNormal =
        logical !== undefined && classify(logical) === "normal"
          ? logical
          : observed !== undefined && classify(observed) === "normal"
            ? observed
            : undefined;
      const fallback =
        workspace.lastFocusedMember !== null &&
        source.windows.has(workspace.lastFocusedMember) &&
        isMemberOf(workspace, workspace.lastFocusedMember)
          ? workspace.lastFocusedMember
          : null;
      const originId =
        focusedNormal !== undefined && isMemberOf(workspace, focusedNormal.id)
          ? focusedNormal.id
          : (fallback ?? tiledMembers(workspace.tree)[0] ?? [...workspace.floating][0]);
      if (originId === undefined || originId === EMPTY_TREE_LEAF) {
        return new CommandError({ code: "window_not_found", message: "workspace has no members" });
      }
      const focusCandidates = [...tiledMembers(workspace.tree), ...workspace.floating]
        .filter((id) => id !== originId && id !== EMPTY_TREE_LEAF && source.windows.has(id))
        .map((id) => ({ id, frame: source.windows.get(id)!.frame }));
      return { workspaceName: wsName, workspace, originId, focusCandidates };
    };

    /**
     * Resolve the focused workspace plus a deterministic origin for
     * directional commands (logical/observed focus → lastFocusedMember →
     * first member). Non-BSP workspaces are rejected with a structured error
     * (review issue 4). Candidates keep stable order (tiled traversal, then
     * floating).
     */
    const resolveDirectionContext = (): Effect.Effect<DirectionContext, CommandError> =>
      Effect.flatMap(
        Effect.sync(() => directionContextIn(world)),
        (context) =>
          context instanceof CommandError ? Effect.fail(context) : Effect.succeed(context),
      );

    // ------------------------------------------------------------------
    // Command layer wiring
    // ------------------------------------------------------------------

    const failIfStopping = (): Effect.Effect<void, CommandError> =>
      stopping || stopped
        ? Effect.fail(new CommandError({ code: "internal_error", message: "engine is stopping" }))
        : Effect.void;

    const reloadConfigNow = (mode: "delta" | "full"): Effect.Effect<CommandResult, CommandError> =>
      Effect.gen(function* () {
        yield* failIfStopping();
        const raw = yield* configSource.load();
        const parsed = parseConfigSafe(raw);
        if (!parsed.ok) {
          setHealth("degraded", "config_invalid");
          bus.publish("config", { status: "invalid", issues: parsed.error.issues.slice(0, 4) });
          return {
            type: "configChecked",
            valid: false,
            issues: [...parsed.error.issues],
          };
        }
        const candidate =
          mode === "delta" ? applyConfigDelta(config, raw) : applyConfigFull(config, raw);
        if (configSource.prepare !== undefined) {
          const prepared = yield* Effect.result(configSource.prepare(candidate, mode));
          if (prepared._tag === "Failure") {
            setHealth("degraded", "config_invalid");
            bus.publish("config", {
              status: "invalid",
              issues: prepared.failure.issues.slice(0, 4),
            });
            return { type: "configChecked", valid: false, issues: [...prepared.failure.issues] };
          }
        }
        yield* failIfStopping();
        config = candidate;
        setHealth("healthy");
        bus.publish("config", { status: "applied", mode });
        yield* Effect.ignore(gatedReconcile());
        return { type: "configChecked", valid: true, issues: [] };
      });

    // ------------------------------------------------------------------
    // Reusable explicit mutations (shared by direct + focused commands)
    // ------------------------------------------------------------------

    /** Move a window into a workspace, preserving its floating mode.
     * Moving into the CURRENT workspace is a no-op: repeated hotkey presses
     * and races with auto-assignment must never churn the tree or reset
     * lastFocusedMember. */
    const moveWindowBetweenWorkspaces = (windowId: WindowId, workspaceName: string): void => {
      const source = workspaceContaining(windowId);
      if (source?.name === workspaceName) return;
      const wasFloating = source?.floating.has(windowId) ?? false;
      if (source !== undefined) {
        commitWorkspace(removeFromMembership(windowId, source));
      }
      const target = ensureWorkspace(workspaceName);
      if (wasFloating) {
        const current = world.workspaces.get(target.name)!;
        commitWorkspace({
          ...current,
          floating: new Set(current.floating).add(windowId),
        });
      } else {
        insertTiledInto(target.name, windowId);
      }
    };

    const probeWindowLimits = (windowId: WindowId): Effect.Effect<CommandResult, CommandError> =>
      runExclusive(
        Effect.gen(function* () {
          yield* failIfStopping();
          const initial = yield* Effect.mapError(
            adapter.getWindow(windowId),
            (error) =>
              new CommandError({
                code: mapStepCode(error.code),
                message: error.detail ?? "window read failed",
              }),
          );
          if (initial === null) {
            return yield* Effect.fail(
              new CommandError({
                code: "window_not_found",
                message: `unknown window ${windowId}`,
              }),
            );
          }
          if (initial.hidden || initial.minimized || initial.fullscreen) {
            return yield* Effect.fail(
              new CommandError({
                code: "window_not_controllable",
                message: `window ${windowId} must be non-hidden, non-minimized, and non-fullscreen`,
              }),
            );
          }
          if (classify(initial) !== "normal") {
            return yield* Effect.fail(
              new CommandError({
                code: "window_not_controllable",
                message: `window ${windowId} is not a controllable normal window`,
              }),
            );
          }

          const identity = windowIdentityFingerprint(initial);
          const expected: ExpectedWindowIdentity = { fingerprint: identity };
          const originalFrame = { ...initial.frame };
          let restorationPending = false;
          let expectedPhysicalFrame = originalFrame;
          const topology = yield* Effect.mapError(
            validatedTopology(),
            (message) => new CommandError({ code: "topology_unstable", message }),
          );
          if (topology.displays.length === 0) {
            return yield* Effect.fail(
              new CommandError({
                code: "topology_unstable",
                message: "no connected display work areas",
              }),
            );
          }
          const maxTestWidth = Math.max(
            ...topology.displays.map((display) => display.workArea.width),
          );
          const maxTestHeight = Math.max(
            ...topology.displays.map((display) => display.workArea.height),
          );
          const topologyKey = JSON.stringify(topology.displays);
          const topologyFingerprint = contextFingerprint(topology);
          const parkedWorkspace = [...world.workspaces.values()].find(
            (workspace) =>
              workspace.visibleOnDisplay === null && workspace.parkedFrames.has(windowId),
          );
          const durableParkedFrame = parkedWorkspace?.parkedFrames.get(windowId);
          const parkedCandidates: Array<{
            display: DisplayObservation;
            corner: ParkingCorner;
            visibility: ParkingVisibility;
          }> = [];
          if (durableParkedFrame !== undefined) {
            for (const display of topology.displays) {
              for (const corner of CORNER_PRIORITY) {
                const fact =
                  findParkingFact(world.parkingFacts, display, corner) ??
                  world.parkingFacts.find(
                    (candidate) =>
                      candidate.displayId === display.id &&
                      candidate.corner === corner &&
                      candidate.fingerprint === factFingerprint(display),
                  ) ??
                  null;
                if (
                  fact !== null &&
                  withinTolerance(
                    cornerTarget(display, corner, durableParkedFrame, fact.visibility),
                    durableParkedFrame,
                    DEFAULT_TOLERANCE,
                  ) &&
                  cornerFeasible(durableParkedFrame, display.id, topology.displays)
                ) {
                  parkedCandidates.push({ display, corner, visibility: fact.visibility });
                }
              }
            }
            if (parkedCandidates.length !== 1) {
              return yield* Effect.fail(
                new CommandError({
                  code: "geometry_verification_failed",
                  message: `durable parked intent for ${windowId} cannot be attributed safely`,
                }),
              );
            }
          }
          const parked = parkedCandidates[0];
          const parkedWorkspaceName = parkedWorkspace?.name;
          const exactFrame = (a: Frame, b: Frame): boolean =>
            a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
          if (parked === undefined) {
            return yield* Effect.fail(
              new CommandError({
                code: "window_not_controllable",
                message: `window ${windowId} must have uniquely attributable durable parked intent`,
              }),
            );
          }

          type SampleName =
            | "capabilityWidth"
            | "capabilityHeight"
            | "minWidth"
            | "minHeight"
            | "maxWidth"
            | "maxHeight";
          type PositionDiagnostic = {
            sample: SampleName;
            correction: "verified" | "clamped";
            requestedIdealPoint: { x: number; y: number };
            observedPoint: { x: number; y: number };
            idealRetainedVisibility: ParkingVisibility;
            actualRetainedVisibility: ParkingVisibility;
          };
          const retainedVisibility = (frame: Frame): ParkingVisibility => {
            const maxX = parked.display.frame.x + parked.display.frame.width;
            const maxY = parked.display.frame.y + parked.display.frame.height;
            const left = parked.corner === "bottomLeft" || parked.corner === "topLeft";
            const bottom = parked.corner === "bottomLeft" || parked.corner === "bottomRight";
            return {
              horizontal: left ? frame.x + frame.width - parked.display.frame.x : maxX - frame.x,
              vertical: bottom ? maxY - frame.y : frame.y + frame.height - parked.display.frame.y,
            };
          };
          const safelyParked = (frame: Frame): boolean => {
            const visibility = retainedVisibility(frame);
            const midpoint = center(frame);
            const centerOnDisplay = topology.displays.some(
              (display) =>
                midpoint.x >= display.frame.x &&
                midpoint.x <= display.frame.x + display.frame.width &&
                midpoint.y >= display.frame.y &&
                midpoint.y <= display.frame.y + display.frame.height,
            );
            const overlapsOtherDisplay = topology.displays.some(
              (display) =>
                display.id !== parked.display.id &&
                Math.max(
                  0,
                  Math.min(frame.x + frame.width, display.frame.x + display.frame.width) -
                    Math.max(frame.x, display.frame.x),
                ) *
                  Math.max(
                    0,
                    Math.min(frame.y + frame.height, display.frame.y + display.frame.height) -
                      Math.max(frame.y, display.frame.y),
                  ) >
                  0,
            );
            const endpointKeepsCenterOffDisplay =
              visibility.horizontal <= frame.width || visibility.vertical <= frame.height;
            return (
              visibility.horizontal > 0 &&
              visibility.vertical > 0 &&
              (visibility.horizontal <= frame.width ||
                frame.width <= parked.visibility.horizontal) &&
              (visibility.vertical <= frame.height || frame.height <= parked.visibility.vertical) &&
              !centerOnDisplay &&
              !overlapsOtherDisplay &&
              endpointKeepsCenterOffDisplay &&
              cornerFeasible(frame, parked.display.id, topology.displays)
            );
          };

          const verifyGuards = (): Effect.Effect<void, CommandError> =>
            Effect.gen(function* () {
              const currentTopology = yield* Effect.mapError(
                validatedTopology(),
                (message) => new CommandError({ code: "topology_unstable", message }),
              );
              if (JSON.stringify(currentTopology.displays) !== topologyKey) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "topology_unstable",
                    message: "display topology changed during limit probe",
                  }),
                );
              }
              if (
                contextFingerprint(world.topology) !== topologyFingerprint ||
                JSON.stringify(world.topology.displays) !== topologyKey
              ) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "topology_unstable",
                    message: "committed topology no longer matches the captured probe topology",
                  }),
                );
              }
              const currentWorkspace =
                parkedWorkspaceName === undefined
                  ? undefined
                  : world.workspaces.get(parkedWorkspaceName);
              const currentDurableFrame = currentWorkspace?.parkedFrames.get(windowId);
              const currentParkingFact = world.parkingFacts.find(
                (fact) =>
                  fact.displayId === parked.display.id &&
                  fact.corner === parked.corner &&
                  fact.fingerprint === factFingerprint(parked.display),
              );
              if (
                currentWorkspace === undefined ||
                currentWorkspace.visibleOnDisplay !== null ||
                (!tiledMembers(currentWorkspace.tree).includes(windowId) &&
                  !currentWorkspace.floating.has(windowId)) ||
                currentDurableFrame === undefined ||
                !exactFrame(currentDurableFrame, durableParkedFrame!) ||
                currentParkingFact === undefined ||
                currentParkingFact.visibility.horizontal !== parked.visibility.horizontal ||
                currentParkingFact.visibility.vertical !== parked.visibility.vertical ||
                !exactFrame(
                  cornerTarget(
                    parked.display,
                    parked.corner,
                    currentDurableFrame,
                    currentParkingFact.visibility,
                  ),
                  currentDurableFrame,
                )
              ) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "inventory_stale",
                    message: `workspace membership, visibility, parked intent, or parking fact for ${windowId} changed during limit probe`,
                  }),
                );
              }
            });

          const readSame = (
            checkDiagnosticGuards = true,
            requiredFrame?: Frame,
          ): Effect.Effect<WindowObservation, CommandError> =>
            Effect.gen(function* () {
              if (checkDiagnosticGuards) yield* verifyGuards();
              const observation = yield* Effect.mapError(
                adapter.getWindow(windowId),
                (error) =>
                  new CommandError({
                    code: mapStepCode(error.code),
                    message: error.detail ?? "window read failed",
                  }),
              );
              if (observation === null || windowIdentityFingerprint(observation) !== identity) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "inventory_stale",
                    message: `window ${windowId} identity changed during limit probe`,
                  }),
                );
              }
              if (
                checkDiagnosticGuards &&
                (observation.hidden ||
                  observation.minimized ||
                  observation.fullscreen ||
                  classify(observation) !== "normal" ||
                  observation.capabilities.movable === "fixed" ||
                  observation.capabilities.resizable === "fixed")
              ) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "window_not_controllable",
                    message: `window ${windowId} became hidden, minimized, fullscreen, non-normal, or fixed during limit probe`,
                  }),
                );
              }
              if (requiredFrame !== undefined && !exactFrame(observation.frame, requiredFrame)) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "inventory_stale",
                    message: `window ${windowId} physical frame drifted during limit probe`,
                  }),
                );
              }
              return observation;
            });

          const writeAndRead = (
            frame: Frame,
            checkDiagnosticGuards = true,
          ): Effect.Effect<Frame, CommandError> =>
            Effect.gen(function* () {
              yield* readSame(checkDiagnosticGuards, expectedPhysicalFrame);
              restorationPending = true;
              const write = yield* Effect.mapError(
                adapter.setWindowFrame(windowId, frame, expected),
                (error) =>
                  new CommandError({
                    code: mapStepCode(error.code),
                    message: error.detail ?? "probe write failed",
                  }),
              );
              if (!write.stable) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "geometry_verification_failed",
                    message: `window ${windowId} did not settle during limit probe`,
                  }),
                );
              }
              const observed = (yield* readSame(checkDiagnosticGuards)).frame;
              expectedPhysicalFrame = observed;
              return observed;
            });

          const restore = (): Effect.Effect<Frame, CommandError> =>
            Effect.gen(function* () {
              yield* readSame(false);
              const write = yield* Effect.mapError(
                adapter.setWindowFrame(windowId, originalFrame, expected),
                (error) =>
                  new CommandError({
                    code: mapStepCode(error.code),
                    message: error.detail ?? "restore write failed",
                  }),
              );
              if (!write.stable) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "geometry_verification_failed",
                    message: `window ${windowId} did not settle while restoring the limit probe`,
                  }),
                );
              }
              const restored = (yield* readSame(false)).frame;
              if (!exactFrame(restored, originalFrame)) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "geometry_verification_failed",
                    message: `failed to restore window ${windowId} after limit probe`,
                  }),
                );
              }
              expectedPhysicalFrame = originalFrame;
              restorationPending = false;
              return restored;
            });

          const sample = (
            name: SampleName,
            size: { width: number; height: number },
          ): Effect.Effect<{ frame: Frame; diagnostic: PositionDiagnostic }, CommandError> =>
            Effect.gen(function* () {
              const trialVisibility = {
                horizontal: Math.min(parked.visibility.horizontal, size.width),
                vertical: Math.min(parked.visibility.vertical, size.height),
              };
              const requested = cornerTarget(parked.display, parked.corner, size, trialVisibility);
              if (!cornerFeasible(requested, parked.display.id, topology.displays)) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "geometry_verification_failed",
                    message: `parked trial for ${windowId} would overlap another display`,
                  }),
                );
              }
              const outcome = yield* Effect.result(
                Effect.gen(function* () {
                  const observed = yield* writeAndRead(requested);
                  const probesWidth =
                    name === "capabilityWidth" || name === "minWidth" || name === "maxWidth";
                  if (
                    (probesWidth && observed.height !== size.height) ||
                    (!probesWidth && observed.width !== size.width)
                  ) {
                    return yield* Effect.fail(
                      new CommandError({
                        code: "geometry_verification_failed",
                        message: `limit probe changed the orthogonal dimension for ${windowId}`,
                      }),
                    );
                  }
                  const correctedTarget = cornerTarget(parked.display, parked.corner, observed, {
                    horizontal: Math.min(parked.visibility.horizontal, observed.width),
                    vertical: Math.min(parked.visibility.vertical, observed.height),
                  });
                  if (!cornerFeasible(correctedTarget, parked.display.id, topology.displays)) {
                    return yield* Effect.fail(
                      new CommandError({
                        code: "geometry_verification_failed",
                        message: `clamped parked trial for ${windowId} would overlap another display`,
                      }),
                    );
                  }
                  yield* readSame();
                  const correction = yield* Effect.mapError(
                    adapter.setWindowPosition(
                      windowId,
                      { x: correctedTarget.x, y: correctedTarget.y },
                      expected,
                    ),
                    (error) =>
                      new CommandError({
                        code: mapStepCode(error.code),
                        message: error.detail ?? "parking correction failed",
                      }),
                  );
                  if (!correction.stable) {
                    return yield* Effect.fail(
                      new CommandError({
                        code: "geometry_verification_failed",
                        message: `window ${windowId} did not settle after parking correction`,
                      }),
                    );
                  }
                  const corrected = (yield* readSame()).frame;
                  if (corrected.width !== observed.width || corrected.height !== observed.height) {
                    return yield* Effect.fail(
                      new CommandError({
                        code: "geometry_verification_failed",
                        message: `parking correction changed measured dimensions for ${windowId}`,
                      }),
                    );
                  }
                  if (!safelyParked(corrected)) {
                    return yield* Effect.fail(
                      new CommandError({
                        code: "geometry_verification_failed",
                        message: `parking correction moved ${windowId} onscreen, to another corner, or across displays`,
                      }),
                    );
                  }
                  const correctionStatus = exactFrame(corrected, correctedTarget)
                    ? ("verified" as const)
                    : ("clamped" as const);
                  return {
                    frame: corrected,
                    diagnostic: {
                      sample: name,
                      correction: correctionStatus,
                      requestedIdealPoint: { x: correctedTarget.x, y: correctedTarget.y },
                      observedPoint: { x: corrected.x, y: corrected.y },
                      idealRetainedVisibility: trialVisibility,
                      actualRetainedVisibility: retainedVisibility(corrected),
                    },
                  };
                }),
              );
              const restored = yield* Effect.result(restore());
              if (restored._tag === "Failure") {
                return yield* Effect.fail(
                  new CommandError({
                    code: "geometry_verification_failed",
                    message: `limit probe aborted and original frame restoration failed: ${restored.failure.message}`,
                  }),
                );
              }
              if (outcome._tag === "Failure") return yield* Effect.fail(outcome.failure);
              return outcome.success;
            });

          return yield* Effect.onExit(
            Effect.gen(function* () {
              if (!exactFrame(initial.frame, durableParkedFrame!) || !safelyParked(initial.frame)) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "inventory_stale",
                    message: `window ${windowId} is no longer physically parked at its durable frame`,
                  }),
                );
              }
              const positionNudge = {
                x:
                  originalFrame.x +
                  (parked.corner === "bottomLeft" || parked.corner === "topLeft" ? 1 : -1),
                y:
                  originalFrame.y +
                  (parked.corner === "bottomLeft" || parked.corner === "bottomRight" ? -1 : 1),
              };
              yield* readSame(true, expectedPhysicalFrame);
              restorationPending = true;
              const positionWrite = yield* Effect.mapError(
                adapter.setWindowPosition(windowId, positionNudge, expected),
                (error) =>
                  new CommandError({
                    code: mapStepCode(error.code),
                    message: error.detail ?? "capability position write failed",
                  }),
              );
              const positionObserved = (yield* readSame()).frame;
              expectedPhysicalFrame = positionObserved;
              const positionSupported =
                positionWrite.stable &&
                positionObserved.x === positionNudge.x &&
                positionObserved.y === positionNudge.y &&
                positionObserved.width === originalFrame.width &&
                positionObserved.height === originalFrame.height &&
                safelyParked(positionObserved);
              const capabilityRestore = yield* Effect.result(restore());
              if (capabilityRestore._tag === "Failure") {
                return yield* Effect.fail(
                  new CommandError({
                    code: "geometry_verification_failed",
                    message: `capability probe aborted and original frame restoration failed: ${capabilityRestore.failure.message}`,
                  }),
                );
              }
              if (!positionSupported) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "window_not_controllable",
                    message: `parked behavioral capability probe found fixed or inconclusive positioning for ${windowId}`,
                  }),
                );
              }

              let capabilityWidth = yield* sample("capabilityWidth", {
                width: Math.max(1, originalFrame.width - 1),
                height: originalFrame.height,
              });
              if (capabilityWidth.frame.width === originalFrame.width) {
                capabilityWidth = yield* sample("capabilityWidth", {
                  width: originalFrame.width + 1,
                  height: originalFrame.height,
                });
              }
              let capabilityHeight = yield* sample("capabilityHeight", {
                width: originalFrame.width,
                height: Math.max(1, originalFrame.height - 1),
              });
              if (capabilityHeight.frame.height === originalFrame.height) {
                capabilityHeight = yield* sample("capabilityHeight", {
                  width: originalFrame.width,
                  height: originalFrame.height + 1,
                });
              }
              const widthResizable =
                capabilityWidth.frame.width !== originalFrame.width &&
                capabilityWidth.frame.height === originalFrame.height;
              const heightResizable =
                capabilityHeight.frame.height !== originalFrame.height &&
                capabilityHeight.frame.width === originalFrame.width;
              if (!widthResizable || !heightResizable) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "window_not_controllable",
                    message: `parked behavioral capability probe found fixed or inconclusive sizing for ${windowId}`,
                  }),
                );
              }
              const minWidth = yield* sample("minWidth", {
                width: 1,
                height: originalFrame.height,
              });
              const minHeight = yield* sample("minHeight", {
                width: originalFrame.width,
                height: 1,
              });
              const maxWidthSample = yield* sample("maxWidth", {
                width: maxTestWidth,
                height: originalFrame.height,
              });
              const maxHeightSample = yield* sample("maxHeight", {
                width: originalFrame.width,
                height: maxTestHeight,
              });
              const minWidthFrame = minWidth.frame;
              const minHeightFrame = minHeight.frame;
              const maxWidthFrame = maxWidthSample.frame;
              const maxHeightFrame = maxHeightSample.frame;
              const positionDiagnostics = [
                capabilityWidth.diagnostic,
                capabilityHeight.diagnostic,
                minWidth.diagnostic,
                minHeight.diagnostic,
                maxWidthSample.diagnostic,
                maxHeightSample.diagnostic,
              ];
              const restoredFrame = (yield* readSame()).frame;
              if (!exactFrame(restoredFrame, originalFrame)) {
                return yield* Effect.fail(
                  new CommandError({
                    code: "geometry_verification_failed",
                    message: `window ${windowId} was not restored after limit probe`,
                  }),
                );
              }

              const minWidthFinding =
                minWidthFrame.width === 1
                  ? ({ kind: "noClampDownTo", value: 1 } as const)
                  : ({ kind: "exact", value: minWidthFrame.width } as const);
              const minHeightFinding =
                minHeightFrame.height === 1
                  ? ({ kind: "noClampDownTo", value: 1 } as const)
                  : ({ kind: "exact", value: minHeightFrame.height } as const);
              const maxWidth =
                maxWidthFrame.width < maxTestWidth
                  ? ({ kind: "exact", value: maxWidthFrame.width } as const)
                  : ({ kind: "noClampThrough", value: maxTestWidth } as const);
              const maxHeight =
                maxHeightFrame.height < maxTestHeight
                  ? ({ kind: "exact", value: maxHeightFrame.height } as const)
                  : ({ kind: "noClampThrough", value: maxTestHeight } as const);
              const application = initial.bundleId ?? initial.executablePath;
              const key: ProfileKey | null =
                application === undefined
                  ? null
                  : {
                      application,
                      role: initial.role,
                      contextFingerprint: topologyFingerprint,
                    };
              if (key !== null && initial.subrole !== undefined) key.subrole = initial.subrole;
              let profileUpdated = false;
              if (key !== null) {
                const verifiedConstraints: Mutable<Constraints> = {};
                if (minWidthFinding.kind === "exact") {
                  verifiedConstraints.minWidth = minWidthFinding.value;
                }
                if (minHeightFinding.kind === "exact") {
                  verifiedConstraints.minHeight = minHeightFinding.value;
                }
                if (maxWidth.kind === "exact") verifiedConstraints.maxWidth = maxWidth.value;
                if (maxHeight.kind === "exact") verifiedConstraints.maxHeight = maxHeight.value;
                if (Object.keys(verifiedConstraints).length > 0) {
                  const previousLearning = learning;
                  const previousPersistedLearning = persistedLearning;
                  const previousObservationRevision = observationRevision;
                  const previousObservationStoreFailed = observationStoreFailed;
                  const previousDirty = learningDirty;
                  setLearning(setVerifiedConstraints(learning, key, verifiedConstraints));
                  const persisted = yield* Effect.result(persistLearning());
                  if (persisted._tag === "Failure") {
                    learning = previousLearning;
                    persistedLearning = previousPersistedLearning;
                    observationRevision = previousObservationRevision;
                    observationStoreFailed = previousObservationStoreFailed;
                    learningDirty = previousDirty;
                    syncProfiles();
                    return yield* Effect.fail(
                      new CommandError({
                        code: "internal_error",
                        message: `observation persistence failed: ${persisted.failure.message}`,
                      }),
                    );
                  }
                  profileUpdated = true;
                }
              }
              return {
                type: "windowLimitsProbe" as const,
                windowId,
                identity,
                target: {
                  mode: "parked" as const,
                  hostDisplayId: parked.display.id,
                  corner: parked.corner,
                  retainedVisibility: parked.visibility,
                  positionCorrection: positionDiagnostics.some(
                    (entry) => entry.correction === "clamped",
                  )
                    ? ("clamped" as const)
                    : ("verified" as const),
                },
                phases: {
                  capability: "verified",
                  parking: "adoptedVerified",
                  minimumSize: "verified",
                  maximumSize: "verified",
                  restore: "verifiedExact",
                } as const,
                capability: {
                  source: "parkedBehavioralProbe",
                  movable: "supported",
                  resizable: "supported",
                } as const,
                positionDiagnostics,
                originalFrame,
                restoredFrame,
                restoreStatus: "verifiedExact" as const,
                testedRanges: {
                  width: { min: 1, max: maxTestWidth },
                  height: { min: 1, max: maxTestHeight },
                },
                findings: {
                  minWidth: minWidthFinding,
                  minHeight: minHeightFinding,
                  maxWidth,
                  maxHeight,
                },
                profileUpdated,
              };
            }),
            () =>
              restorationPending
                ? Effect.uninterruptible(restore()).pipe(Effect.ignore)
                : Effect.void,
          );
        }),
      );

    type ResolveTarget<C> = C extends Command
      ? C extends { type: "getWindow" }
        ? C
        : "windowId" extends keyof C
          ? Omit<C, "windowId"> & { windowId: string }
          : C extends { type: "moveWorkspaceToDisplay" | "setWorkspaceMode" }
            ? Omit<C, "workspace"> & { workspace: string }
            : C
      : never;
    type ResolvedCommand = ResolveTarget<Command>;
    const resolveCommandTarget = (raw: Command): Effect.Effect<ResolvedCommand, CommandError> =>
      Effect.gen(function* () {
        const windowTypes = [
          "focusWindow",
          "setWindowFrame",
          "moveWindow",
          "resizeWindow",
          "floatWindow",
          "tileWindow",
          "manageWindow",
          "unmanageWindow",
          "moveWindowToWorkspace",
        ];
        if (windowTypes.includes(raw.type) && "windowId" in raw && raw.windowId !== undefined) {
          // SAFETY: This window mutation already has its required explicit target.
          return raw as ResolvedCommand;
        }
        if (windowTypes.includes(raw.type)) {
          // SAFETY: Every window mutation without a target gets a live resolved ID.
          return { ...raw, windowId: yield* resolveFocusedMoveTarget() } as ResolvedCommand;
        }
        if (raw.type === "moveWorkspaceToDisplay" || raw.type === "setWorkspaceMode") {
          const workspace = raw.workspace ?? focusedWorkspaceForCommand()?.name;
          if (workspace === undefined)
            return yield* Effect.fail(
              new CommandError({ code: "workspace_not_found", message: "no focused workspace" }),
            );
          // SAFETY: Both workspace-targeted mutations now have a defined workspace.
          return { ...raw, workspace } as ResolvedCommand;
        }
        // SAFETY: Remaining variants have no optional mutation target to resolve.
        return raw as ResolvedCommand;
      });
    const workspaceFocusDisplay = (source: World, name: WorkspaceName): DisplayId | null => {
      const workspace = source.workspaces.get(name);
      const connected = (id: DisplayId | null | undefined): DisplayId | null =>
        id != null && source.topology.displays.some((display) => display.id === id) ? id : null;
      return (
        connected(workspace?.visibleOnDisplay) ??
        connected(workspace?.pinnedDisplayOverride) ??
        connected(workspace?.preferredDisplay) ??
        primaryDisplayIn(source)?.id ??
        null
      );
    };

    const workspaceFocusMember = (
      source: World,
      name: WorkspaceName,
      selectedId?: WindowId,
    ): WindowId | null => {
      const workspace = source.workspaces.get(name);
      if (workspace === undefined) return null;
      const members = [...tiledMembers(workspace.tree), ...workspace.floating].filter(
        (id) => id !== EMPTY_TREE_LEAF && source.windows.has(id),
      );
      if (selectedId !== undefined) return members.includes(selectedId) ? selectedId : null;
      return workspace.lastFocusedMember !== null && members.includes(workspace.lastFocusedMember)
        ? workspace.lastFocusedMember
        : (members[0] ?? null);
    };

    const workspaceFocusCapture = (name: WorkspaceName) => {
      const displayId = workspaceFocusDisplay(world, name);
      const ids = Array.from(
        new Set([
          ...memberIdsOf(world.focusedWorkspace),
          ...memberIdsOf(name),
          ...occupantIdsOfDisplay(displayId),
        ]),
      );
      return { displayId, tracked: { kind: "known" as const, ids } };
    };

    const workspaceFocusReducer =
      (name: WorkspaceName, displayId: DisplayId | null) =>
      ({ intents, buffer }: { intents: CompoundIntent[]; buffer: BufferedEvent[] }) =>
      (w0: World): World => {
        let w = ensureWorkspaceIn(w0, name);
        w = { ...w, focusedWorkspace: name };
        // An empty destination has no member to focus: retire the previous
        // focus intent. Parking the old workspace while its window stays the
        // intent would re-reveal it every pass (empty-workspace flicker).
        if (workspaceFocusMember(w, name) === null) w = { ...w, focusIntent: null };
        buffer.push({ topic: "focus", payload: { workspace: name } });
        if (displayId !== null) w = revealIn(w, intents, name, displayId);
        return w;
      };

    const validateWorkspaceFocus = (
      draft: World,
      name: WorkspaceName,
      displayId: DisplayId | null,
      selectedId?: WindowId,
    ): CommandError | null => {
      if (workspaceFocusDisplay(draft, name) !== displayId) {
        return new CommandError({
          code: "topology_unstable",
          message: "focus workspace destination changed during capture",
        });
      }
      return selectedId !== undefined && workspaceFocusMember(draft, name, selectedId) === null
        ? new CommandError({
            code: "inventory_stale",
            message: `focus window ${selectedId} vanished during capture`,
          })
        : null;
    };

    const focusWorkspaceMember = (name: WorkspaceName, selectedId?: WindowId) => {
      const { displayId, tracked } = workspaceFocusCapture(name);
      return executeCompound(
        tracked,
        workspaceFocusReducer(name, displayId),
        (draft) => validateWorkspaceFocus(draft, name, displayId, selectedId),
        (draft) => workspaceFocusMember(draft, name, selectedId),
      );
    };

    const applyMutation = (raw: Command): Effect.Effect<CommandResult, CommandError> =>
      Effect.gen(function* () {
        yield* failIfStopping();
        const command = yield* resolveCommandTarget(raw);
        switch (command.type) {
          case "pause":
            yield* setNativeHotkeySwallowing(false);
            world = { ...world, paused: true };
            bus.publish("pause", { paused: true });
            break;
          case "resume":
            yield* setNativeHotkeySwallowing(true);
            world = { ...world, paused: false };
            bus.publish("pause", { paused: false });
            yield* Effect.ignore(gatedReconcile());
            break;
          case "togglePause": {
            // Atomic read-modify-write on committed state inside the
            // serialized transaction step — never a CLI query + race.
            const next = !world.paused;
            yield* setNativeHotkeySwallowing(!next);
            world = { ...world, paused: next };
            bus.publish("pause", { paused: next });
            if (!next) yield* Effect.ignore(gatedReconcile());
            break;
          }
          case "moveWindowToWorkspace": {
            const windowId = command.windowId;
            if (command.follow === false) {
              const sourceWs = workspaceContaining(windowId);
              if (sourceWs?.name === command.workspace) break;
              const movingFocused =
                world.focusIntent?.id === windowId || world.windows.get(windowId)?.focused === true;
              const remainingFocus = movingFocused
                ? (memberIdsOf(sourceWs?.name ?? "").find((id) => id !== windowId) ?? null)
                : null;
              const affected = [
                ...new Set([
                  windowId,
                  ...(sourceWs ? memberIdsOf(sourceWs.name) : []),
                  ...memberIdsOf(command.workspace),
                ]),
              ];
              yield* executeCompound(
                { kind: "known", ids: affected },
                ({ intents, base }) =>
                  (w0) => {
                    const w = moveWindowBetweenWorkspacesIn(w0, windowId, command.workspace, base);
                    intents.push({ kind: "retile", workspace: command.workspace });
                    if (
                      sourceWs &&
                      sourceWs.name !== command.workspace &&
                      sourceWs.visibleOnDisplay !== null
                    )
                      intents.push({ kind: "retile", workspace: sourceWs.name });
                    return movingFocused && remainingFocus === null
                      ? { ...w, focusIntent: null }
                      : w;
                  },
                undefined,
                () => remainingFocus,
              );
              break;
            }
            // Actual membership drives the display decision — NOT
            // world.focusedWorkspace (review issue 2).
            const sourceWs =
              workspaceContainingIn(world, windowId) ??
              (world.focusedWorkspace === null
                ? undefined
                : world.workspaces.get(world.focusedWorkspace));
            const sourceDisplay =
              sourceWs?.visibleOnDisplay ??
              sourceWs?.pinnedDisplayOverride ??
              sourceWs?.preferredDisplay ??
              primaryDisplay()?.id ??
              null;
            const destPre = world.workspaces.get(command.workspace);
            const preferredDestDisplay = destPre
              ? (destPre.visibleOnDisplay ??
                destPre.pinnedDisplayOverride ??
                destPre.preferredDisplay ??
                sourceDisplay)
              : sourceDisplay;
            // An EXISTING destination keeps its current visible display; only
            // a new/unassigned destination inherits the source's display.
            const destDisplay =
              displayOf(preferredDestDisplay) !== undefined ? preferredDestDisplay : sourceDisplay;
            const affected = Array.from(
              new Set([
                windowId,
                ...(sourceWs ? memberIdsOf(sourceWs.name) : []),
                ...memberIdsOf(command.workspace),
                ...occupantIdsOfDisplay(destDisplay),
              ]),
            );
            yield* executeCompound(
              { kind: "known", ids: affected },
              ({ intents, buffer, base }) =>
                (w0) => {
                  let w = moveWindowBetweenWorkspacesIn(w0, windowId, command.workspace, base);
                  // skhd parity (skhdrc: "…and follow it to the destination"):
                  // focus follows the moved window.
                  w = { ...w, focusedWorkspace: command.workspace };
                  buffer.push({ topic: "focus", payload: { workspace: command.workspace } });
                  if (destDisplay !== null) {
                    w = revealIn(w, intents, command.workspace, destDisplay);
                    // When the destination kept its OWN display elsewhere, the
                    // source stays visible with its remaining members — retile it.
                    if (
                      sourceWs !== undefined &&
                      sourceWs.name !== command.workspace &&
                      destDisplay !== sourceDisplay
                    ) {
                      intents.push({ kind: "retile", workspace: sourceWs.name });
                    }
                  }
                  return w;
                },
              undefined,
              () => windowId,
            );
            break;
          }
          case "moveFocusedWorkspaceToNextDisplay": {
            let selectedWorkspaceName: WorkspaceName | null = null;
            let selectedDisplayId: DisplayId | null = null;
            let capturedDisplayIds = "";
            yield* executeCompound(
              {
                kind: "deferred",
                resolve: () => {
                  const selected = focusedWorkspaceForCommand();
                  selectedWorkspaceName = selected?.name ?? null;
                  capturedDisplayIds = world.topology.displays
                    .map((display) => display.id)
                    .join("\0");
                  if (selected === undefined || world.topology.displays.length === 0) return [];
                  if (world.topology.displays.length === 1) return null;
                  const currentId =
                    selected.visibleOnDisplay ??
                    selected.pinnedDisplayOverride ??
                    selected.preferredDisplay;
                  const currentIndex = world.topology.displays.findIndex(
                    (display) => display.id === currentId,
                  );
                  selectedDisplayId =
                    world.topology.displays[
                      (currentIndex + 1 + world.topology.displays.length) %
                        world.topology.displays.length
                    ]!.id;
                  const displaced = [...world.workspaces.values()].find(
                    (workspace) =>
                      workspace.name !== selected.name &&
                      workspace.visibleOnDisplay === selectedDisplayId,
                  );
                  return Array.from(
                    new Set([
                      ...memberIdsOf(selected.name),
                      ...(displaced === undefined ? [] : memberIdsOf(displaced.name)),
                      ...occupantIdsOfDisplay(selectedDisplayId),
                    ]),
                  );
                },
              },
              ({ intents }) =>
                (w0) => {
                  if (selectedWorkspaceName === null || selectedDisplayId === null) return w0;
                  const ws = w0.workspaces.get(selectedWorkspaceName);
                  if (ws === undefined) return w0;
                  const w = {
                    ...w0,
                    workspaces: new Map(w0.workspaces).set(selectedWorkspaceName, {
                      ...ws,
                      pinnedDisplayOverride: selectedDisplayId,
                    }),
                  };
                  return revealIn(w, intents, selectedWorkspaceName, selectedDisplayId);
                },
              (draft) => {
                if (
                  selectedWorkspaceName === null ||
                  !draft.workspaces.has(selectedWorkspaceName)
                ) {
                  return new CommandError({
                    code: "workspace_not_found",
                    message: "no focused workspace",
                  });
                }
                return draft.topology.displays.length === 0
                  ? new CommandError({
                      code: "topology_unstable",
                      message: "no connected displays",
                    })
                  : draft.topology.displays.map((display) => display.id).join("\0") !==
                      capturedDisplayIds
                    ? new CommandError({
                        code: "topology_unstable",
                        message: "display topology changed during workspace move",
                      })
                    : null;
              },
            );
            break;
          }
          case "focusDirection": {
            // Exclusive: origin resolution + focus + lastFocusedMember must
            // observe/apply authoritative signals atomically (issue 4).
            yield* runExclusive(
              Effect.gen(function* () {
                const ctx = yield* resolveDirectionContext();
                const originObs = world.windows.get(ctx.originId);
                if (originObs === undefined) {
                  return yield* Effect.fail(
                    new CommandError({
                      code: "window_not_found",
                      message: "focused window vanished",
                    }),
                  );
                }
                const neighborId = directionalFocusNeighbor({
                  direction: command.direction,
                  origin: originObs.frame,
                  candidates: ctx.focusCandidates,
                });
                if (neighborId === null) {
                  return;
                }
                const applied = yield* Effect.result(
                  applyAction({ kind: "focusWindow", windowId: neighborId }),
                );
                if (applied._tag === "Failure") {
                  return yield* Effect.fail(
                    new CommandError({
                      code: mapStepCode(applied.failure.code),
                      message: applied.failure.message,
                    }),
                  );
                }
                focusGeneration += 1;
                hasAuthoritativeFocus = true;
                world = {
                  ...world,
                  focusIntent: { id: neighborId, generation: focusGeneration },
                };
                const ws = world.workspaces.get(ctx.workspaceName);
                if (ws !== undefined) world = recordFocusedMember(world, neighborId, true);
              }),
            );
            break;
          }
          case "moveDirection": {
            let ctx!: DirectionContext;
            // Transactional: the scoped plan (retile of THIS workspace only)
            // must verify before the tree commit becomes visible; on failure
            // or interruption nothing is committed and frames restore
            // identity-safely.
            yield* executeCompound(
              {
                kind: "deferred",
                resolve: () => {
                  const workspace = world.workspaces.get(ctx.workspaceName);
                  return workspace === undefined
                    ? null
                    : tiledMembers(workspace.tree).filter((id) => id !== EMPTY_TREE_LEAF);
                },
              },
              ({ intents }) =>
                (w0) => {
                  const wsNow = w0.workspaces.get(ctx.workspaceName)!;
                  if (wsNow.floating.has(ctx.originId)) return w0;
                  const frames = new Map<WindowId, Frame>();
                  for (const id of tiledMembers(wsNow.tree)) {
                    const observation = w0.windows.get(id);
                    if (observation !== undefined) frames.set(id, observation.frame);
                  }
                  const tree = moveGeometrically({
                    tree: wsNow.tree,
                    movedId: ctx.originId,
                    direction: command.direction,
                    frames,
                    gap: effectiveSettings(
                      config,
                      ctx.workspaceName,
                      wsNow.visibleOnDisplay ?? undefined,
                    ).gap,
                    groups: config.experiments?.directionalMoveGroups ?? false,
                  });
                  if (tree === wsNow.tree) return w0;
                  intents.push({ kind: "retile", workspace: ctx.workspaceName });
                  return {
                    ...w0,
                    workspaces: new Map(w0.workspaces).set(ctx.workspaceName, {
                      ...wsNow,
                      tree,
                      lastFocusedMember: ctx.originId,
                    }),
                  };
                },
              undefined,
              undefined,
              true,
              () => {
                const resolved = directionContextIn(world);
                if (resolved instanceof CommandError) return resolved;
                if (resolved.workspace.floating.has(resolved.originId)) {
                  return new CommandError({
                    code: "window_not_manageable",
                    message:
                      "the focused window is floating; directional swaps require tiled windows",
                  });
                }
                ctx = resolved;
                return null;
              },
            );
            break;
          }
          case "manageWindow":
            overrides.managed.add(command.windowId);
            overrides.unmanaged.delete(command.windowId);
            yield* Effect.ignore(gatedReconcile());
            break;
          case "unmanageWindow": {
            overrides.unmanaged.add(command.windowId);
            overrides.managed.delete(command.windowId);
            doRemove(command.windowId);
            yield* Effect.ignore(gatedReconcile());
            break;
          }
          case "floatWindow": {
            // `toggle` is state-relative (like togglePause): the floating/tiled
            // decision reads committed membership inside the serialized
            // transaction step, never before the queue.
            if (command.toggle === true) {
              const isFloating = [...world.workspaces.values()].some((ws) =>
                ws.floating.has(command.windowId),
              );
              if (isFloating) doTile(command.windowId);
              else doFloat(command.windowId);
            } else {
              doFloat(command.windowId);
            }
            yield* Effect.ignore(gatedReconcile());
            break;
          }
          case "tileWindow":
            doTile(command.windowId);
            yield* Effect.ignore(gatedReconcile());
            break;
          case "focusWorkspace": {
            yield* focusWorkspaceMember(command.name);
            break;
          }
          case "moveWorkspaceToDisplay": {
            const displaced = [...world.workspaces.values()].find(
              (w) => w.name !== command.workspace && w.visibleOnDisplay === command.displayId,
            );
            const affected = Array.from(
              new Set([
                ...memberIdsOf(command.workspace),
                ...(displaced ? memberIdsOf(displaced.name) : []),
                ...occupantIdsOfDisplay(command.displayId),
              ]),
            );
            yield* executeCompound(
              { kind: "known", ids: affected },
              ({ intents }) =>
                (w0) => {
                  let w = ensureWorkspaceIn(w0, command.workspace);
                  w = {
                    ...w,
                    workspaces: new Map(w.workspaces).set(command.workspace, {
                      ...w.workspaces.get(command.workspace)!,
                      pinnedDisplayOverride: command.displayId,
                    }),
                  };
                  return revealIn(w, intents, command.workspace, command.displayId);
                },
              (draft) =>
                draft.topology.displays.some((display) => display.id === command.displayId)
                  ? null
                  : new CommandError({
                      code: "topology_unstable",
                      message: `destination display ${command.displayId} disappeared during capture`,
                    }),
            );
            break;
          }
          case "setWorkspaceMode": {
            const ws = world.workspaces.get(command.workspace);
            if (ws !== undefined) commitWorkspace({ ...ws, mode: command.mode });
            yield* Effect.ignore(gatedReconcile());
            break;
          }
          case "retile": {
            // User-invoked STRICT scoped reconcile: retile every visible BSP
            // workspace (or the named one only). A NAMED workspace that does
            // not exist is a structured failure with no epoch/event bump
            // (review round 3, issue 7).
            if (command.workspace && !world.workspaces.has(command.workspace)) {
              return yield* Effect.fail(
                new CommandError({
                  code: "workspace_not_found",
                  message: `unknown workspace ${command.workspace}`,
                }),
              );
            }
            const targets = command.workspace
              ? [command.workspace]
              : [...world.workspaces.values()]
                  .filter((ws) => ws.visibleOnDisplay !== null)
                  .map((ws) => ws.name);
            const affected = Array.from(new Set(targets.flatMap((t) => memberIdsOf(t))));
            yield* executeCompound({ kind: "known", ids: affected }, ({ intents }) => (w0) => {
              for (const t of targets) intents.push({ kind: "retile", workspace: t });
              return w0;
            });
            break;
          }
          case "reconcile":
            yield* gatedReconcile();
            break;
          case "focusWindow": {
            const workspace = workspaceContaining(command.windowId);
            if (workspace !== undefined && workspace.visibleOnDisplay === null) {
              yield* focusWorkspaceMember(workspace.name, command.windowId);
              break;
            }
            yield* runExclusive(
              Effect.gen(function* () {
                const applied = yield* Effect.result(
                  applyAction({ kind: "focusWindow", windowId: command.windowId }),
                );
                // Command stays success-tolerant (existing contract), but
                // engine focus intent records only REAL successes.
                if (applied._tag === "Success") {
                  focusGeneration += 1;
                  hasAuthoritativeFocus = true;
                  world = {
                    ...world,
                    focusIntent: { id: command.windowId, generation: focusGeneration },
                  };
                  world = recordFocusedMember(world, command.windowId, true);
                } else if (applied.failure.code !== "window_not_controllable") {
                  return yield* Effect.fail(
                    new CommandError({
                      code: mapStepCode(applied.failure.code),
                      message: applied.failure.message,
                    }),
                  );
                }
              }),
            );
            break;
          }
          case "setWindowFrame":
          case "moveWindow":
          case "resizeWindow": {
            const observation = world.windows.get(command.windowId);
            if (observation === undefined) {
              return yield* Effect.fail(
                new CommandError({
                  code: "window_not_found",
                  message: `unknown window ${command.windowId}`,
                }),
              );
            }
            const target =
              command.type === "setWindowFrame"
                ? command.frame
                : command.type === "moveWindow"
                  ? { ...observation.frame, x: command.point.x, y: command.point.y }
                  : {
                      ...observation.frame,
                      width: command.size.width,
                      height: command.size.height,
                    };
            const outcome = yield* runExclusive(
              Effect.gen(function* () {
                const written = yield* Effect.result(writeFrame(command.windowId, target));
                yield* persistLearningBestEffort();
                return written;
              }),
            );
            if (outcome._tag === "Failure") {
              return yield* Effect.fail(
                new CommandError({
                  code: mapStepCode(outcome.failure.code),
                  message: outcome.failure.message,
                }),
              );
            }
            yield* Effect.ignore(gatedReconcile());
            break;
          }
          default:
            break;
        }
        return { type: "ok", detail: command.type };
      });

    const pendingMeta = (): PendingTransactionSnapshot[] =>
      queue.pending().map((p) => ({
        id: p.id,
        coalesceKey: p.coalesceKey,
        submittedAt: p.submittedAt,
      }));

    const inspectionRead = (id: WindowId | undefined, pid?: number) => {
      if (pid !== undefined) return adapter.inspectApplication?.(pid);
      if (id === undefined) return undefined;
      return (
        adapter.inspectWindow?.(id) ?? Effect.map(adapter.getWindow(id), (window) => ({ window }))
      );
    };

    const decodeInspection = (raw: WindowInspection, id: WindowId | undefined, pid?: number) => {
      const parsed = Schema.decodeUnknownResult(WindowInspection)(raw);
      if (
        Result.isFailure(parsed) ||
        (parsed.success.window !== null && parsed.success.window.id !== id) ||
        (parsed.success.diagnostics !== undefined &&
          (parsed.success.diagnostics.target.windowId !== (id ?? null) ||
            (pid !== undefined && parsed.success.diagnostics.target.pid !== pid)))
      ) {
        return Effect.fail(
          new CommandError({ code: "inventory_stale", message: "invalid live window inspection" }),
        );
      }
      return Effect.succeed(parsed.success);
    };

    const observeWindow = (
      id: WindowId | undefined,
      pid?: number,
    ): Effect.Effect<WindowInspection, CommandError> =>
      Effect.gen(function* () {
        const read = inspectionRead(id, pid);
        if (read === undefined)
          return yield* Effect.fail(
            new CommandError({
              code: "invalid_request",
              message: "application inspection is not supported by this platform",
            }),
          );
        const raw = yield* Effect.mapError(
          read,
          (error) =>
            new CommandError({
              code: mapStepCode(error.code),
              message: error.detail ?? "window observation failed",
            }),
        );
        return yield* decodeInspection(raw, id, pid);
      });

    const commandBus: CommandBus = createCommandBus({
      clock,
      queue,
      getWorld: () => world,
      observeWindow,
      health: () => health.state,
      applyMutation,
      probeWindowLimits,
      validateConfigCandidate: () =>
        Effect.succeed({ type: "configChecked", valid: true, issues: [] }),
      reloadConfig: reloadConfigNow,
      subscriptionTopics: () => [
        "health",
        "config",
        "topology",
        "workspace",
        "window",
        "focus",
        "transaction",
        "reconciliation",
        "repair",
        "pause",
        "diagnostic",
      ],
      latestEventSeq: () => bus.latestSeq(),
    });

    const shutdownDisplayFor = (
      workspace: WorkspaceState,
      windowId: WindowId,
    ): DisplayObservation | undefined => {
      const savedDisplay = shutdownRestoreIntents.get(windowId)?.displayId ?? null;
      return (
        displayOf(savedDisplay) ??
        displayOf(workspace.pinnedDisplayOverride) ??
        displayOf(workspace.preferredDisplay) ??
        primaryDisplay()
      );
    };

    const plannedWorkspaceFrames = (
      workspace: WorkspaceState,
      display: DisplayObservation,
    ): ReadonlyMap<WindowId, Frame> => {
      if (workspace.mode !== "bsp") return new Map();
      const settings = effectiveSettings(config, workspace.name, display.id);
      const plan = planLayout({
        tree: workspace.tree,
        content: contentRect(display, settings.margins),
        gap: settings.gap,
        resolve: constraintsResolver((id) => {
          const observation = world.windows.get(id);
          return observation === undefined ? {} : constraintsFor(observation);
        }),
      });
      return plan.feasible ? plan.frames : new Map();
    };

    const shutdownTargetFor = (
      workspace: WorkspaceState,
      windowId: WindowId,
      display: DisplayObservation,
      tiledFrames: ReadonlyMap<WindowId, Frame>,
    ): Frame | undefined => {
      if (!workspace.floating.has(windowId)) {
        const tiled = tiledFrames.get(windowId);
        if (tiled !== undefined) return tiled;
      }
      const fallback =
        shutdownRestoreIntents.get(windowId)?.frame ??
        firstSeen.get(windowId) ??
        world.windows.get(windowId)?.frame;
      return fallback === undefined ? undefined : clampFrameToBounds(fallback, display.workArea);
    };

    interface ShutdownWrite {
      readonly windowId: WindowId;
      readonly frame: Frame;
      readonly display: DisplayObservation;
      readonly expectedIdentity: ExpectedWindowIdentity;
    }

    interface ShutdownRestoration {
      readonly restored: number;
      readonly failed: number;
      readonly outcomes: ReadonlyMap<WindowId, "ok" | "failed">;
      readonly frames: ReadonlyMap<WindowId, Frame>;
    }

    const planShutdownWrites = () => {
      const layouts = new Map<string, ReadonlyMap<WindowId, Frame>>();
      const writes: ShutdownWrite[] = [];
      const skipped: WindowId[] = [];
      for (const workspace of world.workspaces.values()) {
        for (const windowId of workspace.parkedFrames.keys()) {
          const observation = world.windows.get(windowId);
          const display = shutdownDisplayFor(workspace, windowId);
          if (observation === undefined || display === undefined) {
            skipped.push(windowId);
            continue;
          }
          const layoutKey = `${workspace.name}\u0000${display.id}`;
          const tiledFrames = layouts.get(layoutKey) ?? plannedWorkspaceFrames(workspace, display);
          layouts.set(layoutKey, tiledFrames);
          const frame = shutdownTargetFor(workspace, windowId, display, tiledFrames);
          if (frame === undefined) {
            skipped.push(windowId);
            continue;
          }
          writes.push({
            windowId,
            frame,
            display,
            expectedIdentity: { fingerprint: windowIdentityFingerprint(observation) },
          });
        }
      }
      return { writes, skipped };
    };

    const executeShutdownWrites = (
      writes: readonly ShutdownWrite[],
    ): Effect.Effect<readonly PlatformBatchOperationResult[]> => {
      const operations: PlatformBatchOperation[] = writes.map((write, index) => ({
        operationId: `shutdown:${index}:${write.windowId}`,
        kind: "setFrame",
        windowId: write.windowId,
        frame: write.frame,
        expectedIdentity: write.expectedIdentity,
      }));
      if (operations.length === 0) return Effect.succeed([]);
      if (adapter.executeBatch !== undefined) {
        return Effect.match(adapter.executeBatch({ operations }), {
          onFailure: (error) =>
            operations.map((operation) => ({ operationId: operation.operationId, error })),
          onSuccess: (batch) => batch.operations,
        });
      }
      return Effect.all(
        writes.map((write, index) =>
          Effect.match(
            adapter.setWindowFrame(write.windowId, write.frame, write.expectedIdentity),
            {
              onFailure: (error): PlatformBatchOperationResult => ({
                operationId: operations[index]!.operationId,
                error,
              }),
              onSuccess: (result): PlatformBatchOperationResult => {
                const operationResult: Mutable<PlatformBatchOperationResult> = {
                  operationId: operations[index]!.operationId,
                  observed: result.observed,
                  requested: result.requested,
                  stable: result.stable,
                };
                if (result.errorKind !== undefined) {
                  operationResult.error = { code: result.errorKind };
                }
                return operationResult;
              },
            },
          ),
        ),
        { concurrency: "unbounded" },
      );
    };

    const restoreParkedWindows = (): Effect.Effect<ShutdownRestoration> =>
      Effect.gen(function* () {
        const plan = planShutdownWrites();
        const results = yield* executeShutdownWrites(plan.writes);
        const outcomes = new Map<WindowId, "ok" | "failed">(
          plan.skipped.map((id) => [id, "failed"]),
        );
        const frames = new Map<WindowId, Frame>();
        let restored = 0;
        let failed = plan.skipped.length;
        for (let index = 0; index < plan.writes.length; index += 1) {
          const write = plan.writes[index]!;
          const result = results[index];
          if (result?.observed !== undefined) frames.set(write.windowId, result.observed);
          const visible =
            result !== undefined &&
            result.error === undefined &&
            result.stable === true &&
            result.observed !== undefined &&
            containsPoint(write.display.workArea, center(result.observed));
          if (visible) {
            restored += 1;
            outcomes.set(write.windowId, "ok");
          } else {
            failed += 1;
            outcomes.set(write.windowId, "failed");
            bus.publish("diagnostic", {
              code: "shutdown_restore_failed",
              detail: `window ${write.windowId}: stable visible readback not confirmed`,
            });
          }
        }
        bus.publish("diagnostic", {
          code: "shutdown_restore_complete",
          detail: JSON.stringify({ restored, failed }),
        });
        return { restored, failed, outcomes, frames };
      });

    const applicationName = (window: WindowObservation): string | null => {
      const path = window.executablePath;
      if (path !== undefined) return path.split("/").filter(Boolean).at(-1) ?? path;
      return window.bundleId ?? null;
    };

    const shutdownWorkspaceMap = (): ReadonlyMap<WindowId, WorkspaceName> => {
      const memberships = new Map<WindowId, WorkspaceName>();
      for (const workspace of world.workspaces.values()) {
        for (const id of [...tiledMembers(workspace.tree), ...workspace.floating]) {
          memberships.set(id, workspace.name);
        }
      }
      return memberships;
    };

    const shutdownWindowReport = (
      window: WindowObservation,
      restoration: ShutdownRestoration,
      memberships: ReadonlyMap<WindowId, WorkspaceName>,
    ): ShutdownWindowReport => {
      const frame = restoration.frames.get(window.id) ?? window.frame;
      return {
        id: window.id,
        pid: window.pid,
        app: applicationName(window),
        bundle: window.bundleId ?? null,
        title: window.title ?? null,
        workspace: memberships.get(window.id) ?? null,
        display:
          world.topology.displays.find((display) => containsPoint(display.frame, center(frame)))
            ?.id ?? null,
        frame,
        restore: restoration.outcomes.get(window.id) ?? null,
      };
    };

    const buildShutdownReport = (
      windows: ReadonlyArray<WindowObservation>,
      restoration: ShutdownRestoration,
      source: ShutdownReport["source"],
    ): ShutdownReport => {
      const memberships = shutdownWorkspaceMap();
      const reportWindows = windows.map((window) =>
        shutdownWindowReport(window, restoration, memberships),
      );
      reportWindows.sort(
        (a, b) =>
          (a.app ?? "").localeCompare(b.app ?? "") ||
          (a.title ?? "").localeCompare(b.title ?? "") ||
          a.id.localeCompare(b.id),
      );
      return {
        restored: restoration.restored,
        failed: restoration.failed,
        source,
        displays: world.topology.displays.map(({ id, frame, workArea }) => ({
          id,
          frame,
          workArea,
        })),
        windows: reportWindows,
      };
    };

    const collectShutdownReport = (
      restoration: ShutdownRestoration,
    ): Effect.Effect<ShutdownReport> =>
      Effect.map(Effect.result(adapter.getWindows()), (inventory) =>
        inventory._tag === "Success"
          ? buildShutdownReport([...inventory.success], restoration, "live")
          : buildShutdownReport([...world.windows.values()], restoration, "committed"),
      );

    const preserveOrdinaryStartup = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (world.paused) return;
        const topology = yield* Effect.orDie(validatedTopology());
        const observations = yield* Effect.orDie(startupWindows());
        const windows = new Map(observations.map((observation) => [observation.id, observation]));
        lastObservedFocusId = observations.find((observation) => observation.focused)?.id ?? null;
        world = { ...world, topology, windows };
        // Durable workspace arrangement (v2 observation documents): restore
        // focus and visibility before admission so placement and the
        // reveal-focused-workspace rule agree with the pre-restart desktop.
        // v1 documents (section absent) skip restoration and keep the
        // previous default-focused-startup behavior.
        if (initialWorkspaceState !== undefined) {
          const connected = new Set(topology.displays.map((display) => display.id));
          const claimed = new Set<DisplayId>();
          const workspaces = new Map(world.workspaces);
          for (const entry of initialWorkspaceState.workspaces) {
            const existing = workspaces.get(entry.name) ?? emptyWorkspace(entry.name);
            const visibleOnDisplay =
              entry.visibleOnDisplay !== null &&
              connected.has(entry.visibleOnDisplay) &&
              !claimed.has(entry.visibleOnDisplay)
                ? entry.visibleOnDisplay
                : null;
            if (visibleOnDisplay !== null) claimed.add(visibleOnDisplay);
            workspaces.set(entry.name, {
              ...existing,
              visibleOnDisplay,
              pinnedDisplayOverride:
                entry.pinnedDisplayOverride !== null && connected.has(entry.pinnedDisplayOverride)
                  ? entry.pinnedDisplayOverride
                  : null,
            });
          }
          const restoredFocus = initialWorkspaceState.focusedWorkspace;
          world = {
            ...world,
            workspaces,
            focusedWorkspace:
              restoredFocus === null || workspaces.has(restoredFocus)
                ? restoredFocus
                : world.focusedWorkspace,
          };
        }
        for (const observation of observations) {
          firstSeen.set(observation.id, observation.frame);
          knownInstances.set(observation.id, observation);
        }

        const ctx = makeCtx();
        const groups = new Map<WorkspaceName, WindowObservation[]>();
        for (const observation of observations) {
          // Hidden/minimized windows retain ordinary per-window admission because
          // their frames are not reliable evidence of the visible arrangement.
          if (
            observation.hidden ||
            observation.minimized ||
            classify(observation) !== "normal" ||
            isIgnoredSurface(world, ctx, observation)
          ) {
            continue;
          }
          const target = pickWorkspace(world, ctx, observation);
          if (target === null) continue;
          const settings = effectiveSettings(config, target);
          if (settings.mode !== "bsp") continue;
          const group = groups.get(target) ?? [];
          group.push(observation);
          groups.set(target, group);
        }

        for (const [name, members] of groups) {
          const existing = world.workspaces.get(name) ?? emptyWorkspace(name);
          if (!isEmptyTree(existing.tree)) continue;
          const overlaps = members.some((member, index) =>
            members
              .slice(index + 1)
              .some(
                (other) =>
                  Math.min(member.frame.x + member.frame.width, other.frame.x + other.frame.width) >
                    Math.max(member.frame.x, other.frame.x) &&
                  Math.min(
                    member.frame.y + member.frame.height,
                    other.frame.y + other.frame.height,
                  ) > Math.max(member.frame.y, other.frame.y),
              ),
          );
          if (overlaps) continue;
          const display =
            displayOf(existing.visibleOnDisplay) ??
            displayOf(existing.pinnedDisplayOverride) ??
            displayOf(existing.preferredDisplay) ??
            primaryDisplay();
          if (display === undefined) continue;
          const settings = effectiveSettings(config, name, display.id);
          const content = contentRect(display, settings.margins);
          const tree = inferInitialTree(members, content, settings.gap);
          if (tree === null) continue;
          const plan = planLayout({
            tree,
            content,
            gap: settings.gap,
            resolve: constraintsResolver((id) => {
              const observation = windows.get(id);
              return observation === undefined ? {} : constraintsFor(observation);
            }),
          });
          if (!plan.feasible) {
            for (const member of members) startupQuarantine.add(member.id);
            bus.publish("diagnostic", {
              code: "startup_admission_infeasible",
              detail: `workspace ${name}: inferred group is infeasible`,
            });
            continue;
          }

          const attempted: WindowObservation[] = [];
          let committed = false;
          const rollback = Effect.uninterruptible(
            Effect.gen(function* () {
              let incomplete = false;
              for (const member of [...attempted].reverse()) {
                const expected = { fingerprint: windowIdentityFingerprint(member) };
                const restored = yield* Effect.result(
                  writeFrame(
                    member.id,
                    member.frame,
                    DEFAULT_TOLERANCE,
                    undefined,
                    topology.displays,
                    member,
                    expected,
                  ),
                );
                const current = yield* Effect.result(adapter.getWindow(member.id));
                if (
                  restored._tag === "Failure" ||
                  current._tag === "Failure" ||
                  current.success === null ||
                  windowIdentityFingerprint(current.success) !== expected.fingerprint ||
                  !withinTolerance(current.success.frame, member.frame, DEFAULT_TOLERANCE)
                ) {
                  incomplete = true;
                }
              }
              if (incomplete) {
                startupRollbackIncomplete = true;
                setHealth("degraded", "startup_rollback_incomplete");
              }
            }),
          );
          const admitted = yield* Effect.result(
            Effect.onExit(
              Effect.gen(function* () {
                for (const member of members) {
                  const frame = plan.frames.get(member.id);
                  if (
                    frame === undefined ||
                    withinTolerance(member.frame, frame, DEFAULT_TOLERANCE)
                  )
                    continue;
                  attempted.push(member);
                  const result = yield* writeFrame(
                    member.id,
                    frame,
                    DEFAULT_TOLERANCE,
                    undefined,
                    topology.displays,
                    member,
                    { fingerprint: windowIdentityFingerprint(member) },
                  );
                  if (result.outcome === "progressing") {
                    return yield* Effect.fail<StepFailure>({
                      code: "geometry_rejected",
                      message: `window ${member.id} did not settle at startup target`,
                    });
                  }
                }

                const currentTopology = yield* Effect.mapError(validatedTopology(), (message) => ({
                  code: "inventory_stale" as const,
                  message,
                }));
                const currentDisplay = currentTopology.displays.find(
                  (candidate) => candidate.id === display.id,
                );
                if (
                  currentDisplay === undefined ||
                  JSON.stringify(currentDisplay.frame) !== JSON.stringify(display.frame) ||
                  JSON.stringify(currentDisplay.workArea) !== JSON.stringify(display.workArea)
                ) {
                  return yield* Effect.fail<StepFailure>({
                    code: "inventory_stale",
                    message: `display ${display.id} changed during startup admission`,
                  });
                }
                for (const member of members) {
                  const target = plan.frames.get(member.id);
                  const current = yield* Effect.mapError(adapter.getWindow(member.id), (error) => ({
                    code:
                      error.code === "stale"
                        ? ("inventory_stale" as const)
                        : ("geometry_rejected" as const),
                    message: error.detail ?? `could not verify window ${member.id}`,
                  }));
                  if (
                    target === undefined ||
                    current === null ||
                    windowIdentityFingerprint(current) !== windowIdentityFingerprint(member) ||
                    !withinTolerance(current.frame, target, DEFAULT_TOLERANCE)
                  ) {
                    return yield* Effect.fail<StepFailure>({
                      code: "inventory_stale",
                      message: `window ${member.id} changed during startup admission`,
                    });
                  }
                }
                if (stopping || stopped) {
                  return yield* Effect.fail<StepFailure>({
                    code: "inventory_stale",
                    message: "engine stopped during startup admission",
                  });
                }
                commitWorkspace({
                  ...existing,
                  mode: settings.mode,
                  tree,
                  preferredDisplay: settings.preferredDisplay,
                  lastFocusedMember:
                    members.find((member) => member.focused)?.id ?? existing.lastFocusedMember,
                  lastFocusedTiledMember:
                    members.find((member) => member.focused)?.id ??
                    existing.lastFocusedTiledMember ??
                    null,
                });
                committed = true;
              }),
              () => (committed ? Effect.void : rollback),
            ),
          );
          if (admitted._tag === "Failure") {
            for (const member of members) startupQuarantine.add(member.id);
            bus.publish("diagnostic", {
              code: "startup_admission_failed",
              detail: `workspace ${name}: ${admitted.failure.message}`,
            });
          }
        }
      });

    const runOperation = <A, E>(operation: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      Effect.flatMap(forkInSet(operation), (fiber) =>
        Fiber.join(fiber).pipe(
          Effect.onInterrupt(() => Fiber.interrupt(fiber).pipe(Effect.asVoid)),
        ),
      );

    const hydrateInitialLayout = (initialLayout: EngineInitialLayout): Effect.Effect<void> =>
      Effect.gen(function* () {
        const topology = yield* Effect.orDie(validatedTopology());
        const observations = yield* Effect.orDie(startupWindows());
        const windows = new Map(observations.map((observation) => [observation.id, observation]));
        const resolved = resolveInitialLayout(
          initialLayout,
          new Map(observations.map((observation) => [observation.id, observation.frame])),
          new Set(topology.displays.map((display) => display.id)),
          (name, displayId) => {
            const settings = effectiveSettings(config, name, displayId ?? undefined);
            const display = topology.displays.find((candidate) => candidate.id === displayId);
            return {
              content: display === undefined ? undefined : contentRect(display, settings.margins),
              gap: settings.gap,
            };
          },
        );
        const focused = observations.find((observation) => observation.focused)?.id ?? null;
        const workspaces = new Map<WorkspaceName, WorkspaceState>();
        for (const workspace of resolved) {
          const settings = effectiveSettings(
            config,
            workspace.name,
            workspace.visibleOnDisplay ?? undefined,
          );
          const lastFocusedMember =
            focused !== null &&
            (workspace.floating.has(focused) ||
              (workspace.tree !== null && tiledMembers(workspace.tree).includes(focused)))
              ? focused
              : null;
          workspaces.set(workspace.name, {
            ...emptyWorkspace(workspace.name),
            mode: settings.mode,
            tree: workspace.tree ?? emptyTreeLeafNode(),
            floating: workspace.floating,
            visibleOnDisplay: workspace.visibleOnDisplay,
            preferredDisplay: settings.preferredDisplay,
            lastFocusedMember,
            lastFocusedTiledMember:
              lastFocusedMember !== null &&
              tiledMembers(workspace.tree ?? emptyTreeLeafNode()).includes(lastFocusedMember)
                ? lastFocusedMember
                : null,
          });
        }
        for (const observation of observations) {
          firstSeen.set(observation.id, observation.frame);
          knownInstances.set(observation.id, observation);
        }
        lastObservedFocusId = focused;
        if (focused !== null) focusGeneration += 1;
        world = {
          ...world,
          topology,
          windows,
          workspaces,
          focusedWorkspace: initialLayout.focusedWorkspace,
          focusIntent: focused === null ? null : { id: focused, generation: focusGeneration },
        };
      });

    // ------------------------------------------------------------------
    // Lifecycle
    // ------------------------------------------------------------------

    return {
      start: () =>
        Effect.gen(function* () {
          // Synchronize before loading keybinds so initially-paused startup
          // never briefly swallows bindings while the native tap is active.
          yield* setNativeHotkeySwallowing(!world.paused);
          let startupReady = false;
          const loaded = yield* Effect.result(configSource.load());
          if (loaded._tag === "Success") {
            const parsed = parseConfigSafe(loaded.success);
            if (parsed.ok) {
              const prepared =
                configSource.prepare === undefined
                  ? Result.succeed(undefined)
                  : yield* Effect.result(configSource.prepare(parsed.config, "full"));
              if (prepared._tag === "Success") {
                config = parsed.config;
                if (options.initialLayout === undefined) syncConfiguredWorkspaces();
              } else {
                setHealth("degraded", "config_invalid");
                bus.publish("config", {
                  status: "invalid",
                  issues: prepared.failure.issues.slice(0, 4),
                });
              }
            } else setHealth("degraded", "config_invalid");
          } else {
            setHealth("degraded", "config_unavailable");
          }

          if (options.initialLayout !== undefined) {
            yield* hydrateInitialLayout(options.initialLayout);
          }

          if (observationStore !== undefined) {
            yield* forkInSet(
              Stream.runForEach(observationStore.changes(observationRevision), (snapshot) =>
                Effect.gen(function* () {
                  const installed = yield* Effect.result(
                    runExclusive(installObservationSnapshot(snapshot)),
                  );
                  if (installed._tag === "Failure") {
                    setHealth("degraded", `observation_store_${installed.failure.code}`);
                    return;
                  }
                  if (installed.success && startupReady) yield* Effect.ignore(gatedReconcile());
                }),
              ).pipe(
                Effect.catch((error) =>
                  Effect.sync(() => {
                    setHealth("degraded", `observation_store_${error.code}`);
                  }),
                ),
              ),
            );
          }

          // Hotload: delta-reload each change; invalid candidate keeps prior.
          yield* forkInSet(
            Stream.runForEach(configSource.changes(), () =>
              Effect.gen(function* () {
                const candidate = yield* Effect.result(configSource.load());
                if (candidate._tag === "Failure") return;
                const parsed = parseConfigSafe(candidate.success);
                if (!parsed.ok) {
                  setHealth("degraded", "config_invalid");
                  bus.publish("config", {
                    status: "invalid",
                    issues: parsed.error.issues.slice(0, 4),
                  });
                  return;
                }
                const next = applyConfigDelta(config, candidate.success);
                if (configSource.prepare !== undefined) {
                  const prepared = yield* Effect.result(configSource.prepare(next, "delta"));
                  if (prepared._tag === "Failure") {
                    setHealth("degraded", "config_invalid");
                    bus.publish("config", {
                      status: "invalid",
                      issues: prepared.failure.issues.slice(0, 4),
                    });
                    return;
                  }
                }
                config = next;
                setHealth("healthy");
                bus.publish("config", { status: "hotloaded" });
                if (startupReady) yield* Effect.ignore(gatedReconcile());
              }),
            ),
          );

          // SINGLE event subscription (production adapter.events is a
          // single-consumer AsyncIterable): focus signals AND reconcile
          // requests are consumed from one ordered runForEach — never two
          // competing subscribers (review round 3 final, issue 1).
          yield* forkInSet(
            Stream.runForEach(adapter.events, (event) =>
              Effect.gen(function* () {
                // Stall telemetry is identification, not layout input: record
                // and continue without triggering a reconcile pass.
                if (event.kind === "ax_stall" || event.kind === "ax_recover") {
                  const detail =
                    event.kind === "ax_stall"
                      ? `pid ${event.pid}${event.app !== undefined ? ` (${event.app})` : ""} — AX messaging timed out`
                      : `pid ${event.pid} — AX messaging recovered`;
                  bus.publish("diagnostic", { code: event.kind, detail });
                  return;
                }
                if (!startupReady) {
                  if (options.initialLayout === undefined && event.kind === "focus_changed") {
                    pendingFocusSignals.push(event.windowId);
                  }
                  return;
                }
                if (event.kind === "window_removed") {
                  pendingBatch = {
                    ...pendingBatch,
                    removals: new Set(pendingBatch.removals).add(event.windowId),
                    closures:
                      event.closed === true
                        ? new Set(pendingBatch.closures).add(event.windowId)
                        : pendingBatch.closures,
                  };
                }
                if (
                  event.kind === "topology_changed" ||
                  event.kind === "space_changed" ||
                  event.kind === "sleep" ||
                  event.kind === "wake"
                )
                  topologyEventGeneration += 1;
                if (event.kind === "focus_changed") {
                  // Command echoes still request observation, but cannot become
                  // a new workspace selection before commit or after rollback.
                  if (!consumeCommandFocusEcho(event.windowId)) {
                    pendingCommandFocusEchoes.clear();
                    pendingFocusSignals.push(event.windowId);
                  }
                }
                yield* Effect.ignore(requestReconcile(false));
              }),
            ),
          );

          if (options.initialLayout === undefined) {
            yield* runOperation(
              runExclusive(
                Effect.andThen(
                  preserveOrdinaryStartup(),
                  Effect.sync(() => {
                    // Membership now exists, so retain intermediate tiled
                    // focus before reconciliation admits later windows.
                    applyPendingFocusSignals();
                  }),
                ),
              ),
            );
            // Initial reconcile + rule pass (lenient at startup; diagnostics only).
            yield* Effect.ignore(gatedReconcile());
            startupQuarantine.clear();
            if (startupRollbackIncomplete) {
              setHealth("degraded", "startup_rollback_incomplete");
            }
          }

          if (options.initialLayout !== undefined) yield* Effect.yieldNow;
          startupReady = true;

          bus.publish("health", { state: health.state, issues: [...health.issues] });
        }),
      stop: () =>
        Effect.suspend(() => {
          if (stopped && shutdownReport !== null) return Effect.succeed(shutdownReport);
          if (stopping) return Deferred.await(stopDone);
          stopping = true;
          return Effect.ensuring(
            Effect.uninterruptible(
              Effect.gen(function* () {
                yield* Scope.close(operationScope, Exit.void);
                reconcileAgain = false;
                if (pendingCycle !== null) {
                  yield* Deferred.succeed(pendingCycle, {
                    ok: false,
                    error: new CommandError({
                      code: "internal_error",
                      message: "engine stopped before reconciliation settled",
                    }),
                  });
                  pendingCycle = null;
                }
                const restoration = yield* runExclusive(restoreParkedWindows());
                // Last-chance flush of the durable workspace arrangement.
                yield* persistLearningBestEffort();
                shutdownReport = yield* collectShutdownReport(restoration);
              }),
            ),
            Effect.gen(function* () {
              stopped = true;
              bus.publish("diagnostic", { code: "engine_stopped", detail: "" });
              const report =
                shutdownReport ??
                buildShutdownReport(
                  [...world.windows.values()],
                  { restored: 0, failed: 0, outcomes: new Map(), frames: new Map() },
                  "committed",
                );
              shutdownReport = report;
              yield* Deferred.succeed(stopDone, report);
            }),
          ).pipe(Effect.andThen(Deferred.await(stopDone)));
        }),
      execute: (command: Command) =>
        Effect.suspend(() =>
          stopping || stopped
            ? Effect.fail(
                new CommandError({ code: "internal_error", message: "engine is stopping" }),
              )
            : runOperation(
                Effect.flatMap(
                  Effect.try({
                    try: () => decodeCommandSync(command),
                    catch: () =>
                      new CommandError({ code: "invalid_request", message: "malformed command" }),
                  }),
                  (validated) => commandBus.execute(validated),
                ),
              ),
        ),
      state: () => Effect.succeed(projectSnapshot(world, health.state, pendingMeta())),
      events: () => bus.events(),
      reconcile: () =>
        Effect.suspend(() =>
          stopping || stopped ? Effect.void : Effect.ignore(runOperation(gatedReconcile())),
        ),
      setRecovery: (active: boolean) => queue.setRecovery(active),
      gateState: () => ({
        busy: reconciling,
        rerunQueued: pendingCycle !== null || reconcileAgain || (lifecycleRunning && reconciling),
      }),
    };
  });

function emptyWorkspace(name: string): WorkspaceState {
  return {
    name,
    mode: "bsp",
    tree: { kind: "leaf", windowId: EMPTY_TREE_LEAF },
    floating: new Set(),
    visibleOnDisplay: null,
    preferredDisplay: null,
    pinnedDisplayOverride: null,
    parkedFrames: new Map(),
    lastFocusedMember: null,
  };
}
