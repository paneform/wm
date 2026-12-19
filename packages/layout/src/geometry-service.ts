import { Effect } from "effect";
import type { Clock, PlatformAdapter } from "./platform.js";
import type {
  Constraints,
  ExpectedWindowIdentity,
  Frame,
  GeometryOutcome,
  GeometryRequest,
  WindowId,
  WindowObservation,
  WriteObservation,
} from "./schema.js";
import { windowIdentityFingerprint } from "./schema.js";
import {
  DEFAULT_ATTEMPTS,
  DEFAULT_TOLERANCE,
  SETTLE_MAX_READS,
  SETTLE_POLL_DELAY_MS,
} from "./constants.js";
import {
  classifyWrite,
  ladderStartIndex,
  normalizedDistance,
  strategyAt,
  withinTolerance,
} from "./geometry.js";
import { candidatesFrom, type CandidateScan } from "./learn.js";

// Geometry service — applies GeometryRequests through PlatformAdapter
// primitives with settle polling, classification, and retry-ladder escalation.
// Success is `exact | constrained` only; mid-animation budget exhaustion is
// reported honestly as `progressing`, never clobbered as failure.

export interface GeometryCallContext {
  /** Known + viable bounds used by the constrained classifier. */
  constraints: Constraints;
  /** Untouched frame at operation start (initial-frame guard). */
  initialFrame: Frame;
  /** Work area of the window's display (learning flush guard). */
  workArea: Frame;
  /** Profile-informed early skip when corrective fallbacks were needed before. */
  correctiveAttemptCount?: number | undefined;
  /** Transaction-captured identity that every read and write must retain. */
  expectedIdentity?: ExpectedWindowIdentity | undefined;
}

export interface GeometrySuccess {
  outcome: "exact" | "constrained" | "stableClamp";
  frame: Frame;
  strategy: string;
  attemptsUsed: number;
  learning: CandidateScan;
  learningConfirmed: boolean;
}

export interface GeometryProgressing {
  outcome: "progressing";
  frame: Frame;
  strategy: string;
  attemptsUsed: number;
  learning: CandidateScan;
  learningConfirmed: false;
}

export type GeometryResult = GeometrySuccess | GeometryProgressing;

export interface GeometryFailure {
  code: "stale" | "rejected" | "unresponsive" | "unavailable" | "invalid";
  outcome: GeometryOutcome | "error";
  /** Last observed frame so callers can inspect/recover. */
  observed?: Frame | undefined;
  stable?: boolean | undefined;
  stableReads?: number | undefined;
  /** Adapter-reported wall-clock duration of the failed write, in ms. */
  durationMs?: number | undefined;
  /** Owning app's AX messaging was stalled at settle time. */
  appStalled?: boolean | undefined;
  detail?: string | undefined;
}

const readWindow = (
  adapter: PlatformAdapter,
  id: WindowId,
): Effect.Effect<WindowObservation, GeometryFailure> =>
  Effect.mapError(adapter.getWindow(id), (error): GeometryFailure => ({
    code:
      error.code === "permission" || error.code === "unavailable"
        ? "unavailable"
        : error.code === "stale"
          ? "stale"
          : "rejected",
    outcome: "error",
    detail: error.detail ?? error.code,
  })).pipe(
    Effect.flatMap((observed) =>
      observed === null
        ? Effect.fail<GeometryFailure>({
            code: "stale",
            outcome: "error",
            detail: "window not found during geometry operation",
          })
        : Effect.succeed(observed),
    ),
  );

interface Readback {
  observation: WindowObservation;
  matchedTarget: boolean;
  distanceToTarget: number;
}

/** Settle polling: ≤11 reads via injected Clock.sleep, stop early on match. */
const settlePoll = (
  adapter: PlatformAdapter,
  clock: Clock,
  id: WindowId,
  target: Frame,
  tolerance: number,
  expected?: ExpectedWindowIdentity,
): Effect.Effect<Readback, GeometryFailure> => {
  const distance = (frame: Frame): number => normalizedDistance(frame, target);
  return Effect.gen(function* () {
    let current = yield* readWindow(adapter, id);
    if (expected !== undefined && windowIdentityFingerprint(current) !== expected.fingerprint) {
      return yield* Effect.fail<GeometryFailure>({ code: "stale", outcome: "error" });
    }
    let best: Readback = {
      observation: current,
      matchedTarget: withinTolerance(current.frame, target, tolerance),
      distanceToTarget: distance(current.frame),
    };
    for (let read = 1; read < SETTLE_MAX_READS && !best.matchedTarget; read++) {
      yield* clock.sleep(SETTLE_POLL_DELAY_MS);
      current = yield* readWindow(adapter, id);
      if (expected !== undefined && windowIdentityFingerprint(current) !== expected.fingerprint) {
        return yield* Effect.fail<GeometryFailure>({ code: "stale", outcome: "error" });
      }
      const next: Readback = {
        observation: current,
        matchedTarget: withinTolerance(current.frame, target, tolerance),
        distanceToTarget: distance(current.frame),
      };
      if (next.distanceToTarget < best.distanceToTarget) best = next;
      if (best.matchedTarget) break;
    }
    return best;
  });
};

type StrategyWrite = "frame" | "position" | "size";
type StrategyPlan = StrategyWrite[];

function strategyWrites(strategy: string): StrategyPlan {
  switch (strategy) {
    case "positionSize":
      return ["frame"];
    case "sizeOnly":
      return ["size"];
    case "sizePositionSize":
      return ["size", "position", "size"];
    case "convergedSizePositionSize":
      // Double size bookend: many apps re-anchor their origin when resized.
      return ["size", "position", "size", "size"];
    default:
      return ["position", "size"];
  }
}

const writeFramePart = (
  adapter: PlatformAdapter,
  id: WindowId,
  part: StrategyWrite,
  frame: Frame,
  expected: ExpectedWindowIdentity,
): Effect.Effect<{ frame: Frame; appStalled: boolean | undefined }, GeometryFailure> => {
  const failMap = (error: { code?: string; detail?: string | undefined }): GeometryFailure => ({
    // Identity-replacement aborts must keep their `stale` semantics
    // (platform-contract §4) instead of flattening to a generic rejection.
    // `unresponsive` (AX messaging timeout) must survive too: it distinguishes
    // a hung app from a refusal, so learning never treats it as a clamp.
    code:
      error.code === "stale"
        ? "stale"
        : error.code === "unresponsive"
          ? "unresponsive"
          : "rejected",
    outcome: "error",
    detail: error.detail ?? "write refused",
  });
  const result =
    part === "frame"
      ? adapter.setWindowFrame(id, frame, expected)
      : part === "position"
        ? adapter.setWindowPosition(id, { x: frame.x, y: frame.y }, expected)
        : adapter.setWindowSize(id, { width: frame.width, height: frame.height }, expected);
  return Effect.mapError(result, failMap).pipe(
    Effect.flatMap((observation: WriteObservation) =>
      observation.errorKind === undefined
        ? Effect.succeed({ frame: observation.observed, appStalled: observation.appStalled })
        : Effect.fail<GeometryFailure>({
            code:
              observation.errorKind === "stale"
                ? "stale"
                : observation.errorKind === "unresponsive"
                  ? "unresponsive"
                  : "rejected",
            outcome: "error",
            observed: observation.observed,
            stable: observation.stable,
            stableReads: observation.stableReads,
            durationMs: observation.durationMs,
            appStalled: observation.appStalled,
            detail: `write refused (${observation.errorKind})`,
          }),
    ),
  );
};

/**
 * Apply one geometry request. Attempts walk the retry ladder starting at
 * `ladderStartIndex(correctiveAttemptCount)`; each attempt ends in settle
 * polling + classification. Learning candidates are extracted for the engine.
 */
export function applyGeometryRequest(
  deps: { adapter: PlatformAdapter; clock: Clock },
  request: GeometryRequest,
  context: GeometryCallContext,
): Effect.Effect<GeometryResult, GeometryFailure> {
  const tolerance = request.tolerance ?? DEFAULT_TOLERANCE;
  const attempts = request.attempts ?? DEFAULT_ATTEMPTS;
  const target = request.frame;

  const loop = (
    attemptIndex: number,
    previousGuardedReadback?: WindowObservation,
  ): Effect.Effect<GeometryResult, GeometryFailure> =>
    Effect.gen(function* () {
      if (attemptIndex >= attempts) {
        // Budget exhausted without success.
        const last = yield* readWindow(deps.adapter, request.windowId).pipe(Effect.result);
        return yield* Effect.fail<GeometryFailure>({
          code: "rejected",
          outcome: "failed",
          observed: last._tag === "Success" ? last.success.frame : undefined,
          detail: "geometry attempts exhausted",
        });
      }

      const strategy = strategyAt(ladderStartIndex(context.correctiveAttemptCount) + attemptIndex);
      const baseline = yield* readWindow(deps.adapter, request.windowId);
      const identity = windowIdentityFingerprint(baseline);
      const expected = context.expectedIdentity ?? { fingerprint: identity };
      if (identity !== expected.fingerprint) {
        return yield* Effect.fail<GeometryFailure>({ code: "stale", outcome: "error" });
      }

      let observedFrame = baseline.frame;
      let writeAppStalled: boolean | undefined;
      for (const part of strategyWrites(strategy)) {
        const identityCheck = yield* Effect.result(readWindow(deps.adapter, request.windowId));
        if (
          identityCheck._tag === "Failure" ||
          windowIdentityFingerprint(identityCheck.success) !== identity
        ) {
          return yield* Effect.fail<GeometryFailure>({
            code: "stale",
            outcome: "error",
            observed: identityCheck._tag === "Success" ? identityCheck.success.frame : undefined,
            detail: "window identity changed mid-write",
          });
        }
        const written = yield* writeFramePart(
          deps.adapter,
          request.windowId,
          part,
          target,
          expected,
        );
        observedFrame = written.frame;
        writeAppStalled = written.appStalled;
      }

      const readback = yield* settlePoll(
        deps.adapter,
        deps.clock,
        request.windowId,
        target,
        tolerance,
        expected,
      );

      // A stalled app never answered the write: identical readbacks across
      // attempts are NOT a size clamp. The service must not claim the window
      // "refused" when the evidence is an unanswered mutation (bean wm-ixs4).
      const repeatedStableSizeClamp =
        writeAppStalled !== true &&
        previousGuardedReadback !== undefined &&
        previousGuardedReadback.capabilities.resizable === "supported" &&
        readback.observation.capabilities.resizable === "supported" &&
        withinTolerance(previousGuardedReadback.frame, readback.observation.frame, tolerance) &&
        Math.abs(readback.observation.frame.x - target.x) <= tolerance &&
        Math.abs(readback.observation.frame.y - target.y) <= tolerance &&
        (Math.abs(readback.observation.frame.width - target.width) > tolerance ||
          Math.abs(readback.observation.frame.height - target.height) > tolerance);

      const classified = classifyWrite({
        requested: target,
        observed: readback.observation.frame,
        tolerance,
        stable: true,
        constraints: context.constraints,
        initialFrame: context.initialFrame,
        previousObserved: baseline.frame,
        acceptStablePositionClamp: request.acceptance === "parkingStablePositionClamp",
      });
      const outcome = repeatedStableSizeClamp ? "stableClamp" : classified;

      const learning = candidatesFrom({
        outcome,
        requested: target,
        observed: readback.observation.frame,
        initial: context.initialFrame,
        workArea: context.workArea,
        tolerance,
        confirmed: repeatedStableSizeClamp,
      });

      if (outcome === "exact" || outcome === "constrained") {
        return {
          outcome,
          frame: readback.observation.frame,
          strategy,
          attemptsUsed: attemptIndex + 1,
          learning,
          learningConfirmed: false,
        } satisfies GeometryResult;
      }

      if (attemptIndex + 1 >= attempts) {
        if (outcome === "stableClamp") {
          return {
            outcome,
            frame: readback.observation.frame,
            strategy,
            attemptsUsed: attemptIndex + 1,
            learning,
            learningConfirmed: repeatedStableSizeClamp,
          } satisfies GeometryResult;
        }
        if (outcome === "progressing") {
          // Report progressing honestly — never clobber a window animating
          // toward its target (engine-guide §Geometry transactions).
          return {
            outcome: "progressing",
            frame: readback.observation.frame,
            strategy,
            attemptsUsed: attemptIndex + 1,
            learning,
            learningConfirmed: false,
          } satisfies GeometryResult;
        }
        return yield* Effect.fail<GeometryFailure>({
          code: "rejected",
          outcome,
          observed: readback.observation.frame,
          appStalled: writeAppStalled,
          detail: `geometry write ${outcome}${writeAppStalled === true ? " (app stalled)" : ""}`,
        });
      }

      return yield* loop(attemptIndex + 1, readback.observation);
    });

  return loop(0);
}
