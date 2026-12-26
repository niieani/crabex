import type {
  CaptureDirection,
  CaptureEncoding,
  CaptureEvent,
  CaptureRequestSummary,
  CaptureRouting,
  CaptureSink,
  CaptureTransport,
  CaptureUpstreamOrigin,
  CaptureUsage,
} from "../recording/capture.ts";
import { CaptureRetention } from "../recording/capture-retention.ts";
import { observePayload } from "../recording/payload-observation.ts";
import type { ResponseTiming, StatsStore } from "../recording/stats-store.ts";
import { LOCAL_SOURCE, sourceKey, type RequestSource } from "../recording/source.ts";
import type { HarnessIdentity } from "../context/harness.ts";
import {
  transformResponseCreate,
  type ResponseCreatePayload,
  type TransformationContext,
} from "../context/transform.ts";
import type { Transformation, TransformationExecution } from "../context/transformation.ts";

/** One per process: every source's events share a sequence, but not a retention latch. */
interface RecorderState {
  sequence: number;
  retention: Map<string, CaptureRetention>;
}

/** Records the traffic of one source; `forSource` gives the recorder of another. */
export class EventRecorder {
  #state: RecorderState = { sequence: 0, retention: new Map() };
  #source: RequestSource = LOCAL_SOURCE;
  readonly #sessionId: string;
  readonly #sink: CaptureSink;
  readonly #now: () => Date;
  readonly #stats?: StatsStore;
  readonly #captures: (source: RequestSource) => boolean;

  /** `captures` is asked for every event. When it says no, stats are still counted. */
  constructor(
    sink: CaptureSink,
    now: () => Date,
    createSessionId: () => string,
    stats?: StatsStore,
    captures: (source: RequestSource) => boolean = () => true,
  ) {
    this.#sink = sink;
    this.#now = now;
    this.#sessionId = createSessionId();
    this.#stats = stats;
    this.#captures = captures;
  }

  forSource(source: RequestSource): EventRecorder {
    const recorder = new EventRecorder(
      this.#sink,
      this.#now,
      () => this.#sessionId,
      this.#stats,
      this.#captures,
    );
    recorder.#state = this.#state;
    recorder.#source = source;
    return recorder;
  }

  /** Kept apart by source, so one client's session id cannot change how another is retained. */
  #retention(): CaptureRetention {
    const key = sourceKey(this.#source);
    let retention = this.#state.retention.get(key);
    if (retention === undefined) {
      retention = new CaptureRetention();
      this.#state.retention.set(key, retention);
    }
    return retention;
  }

  /** Attributes completed-response token usage to a prior routing decision. */
  recordUsage(
    routing: CaptureRouting,
    usage: CaptureUsage,
    responseModel?: string,
    timing?: ResponseTiming,
  ): void {
    try {
      this.#stats?.recordUsage(
        routing,
        usage,
        this.#now().toISOString(),
        responseModel,
        timing,
        this.#source,
      );
    } catch {
      // stats are best-effort
    }
  }

  async record(
    transport: CaptureTransport,
    direction: CaptureDirection,
    value: string | ArrayBuffer | Uint8Array,
    encoding: CaptureEncoding,
    metadata: {
      effectivePayload?: string;
      requestSummary?: CaptureRequestSummary;
      transformationChanged?: boolean;
      transformationExecutions?: TransformationExecution[];
      harness?: HarnessIdentity;
      project?: string;
      routing?: CaptureRouting;
      /** Attribute `response.completed` usage without re-counting the route. */
      usageFor?: CaptureRouting;
      timing?: ResponseTiming;
      origin?: CaptureUpstreamOrigin;
    } = {},
  ): Promise<void> {
    const payload =
      typeof value === "string"
        ? value
        : bufferFrom(value).toString(encoding === "base64" ? "base64" : "utf8");
    const observation = observePayload(payload, direction);
    const requestSummary = metadata.requestSummary ?? observation.requestSummary;
    // Also while Capture is off: requests repeat earlier turns, so once it is on again a
    // conversation that already started must not be stored in full.
    const mode = this.#retention().modeFor(requestSummary, observation.sessionKey);
    const common = {
      sessionId: this.#sessionId,
      sequence: ++this.#state.sequence,
      timestamp: this.#now().toISOString(),
      source: this.#source,
      transport,
      direction,
      encoding,
      ...(metadata.transformationChanged === undefined
        ? {}
        : { transformationChanged: metadata.transformationChanged }),
      ...(metadata.transformationExecutions === undefined
        ? {}
        : { transformationExecutions: metadata.transformationExecutions }),
      ...(metadata.harness === undefined ? {} : { harness: metadata.harness }),
      ...(metadata.project === undefined ? {} : { project: metadata.project }),
      ...(metadata.routing === undefined ? {} : { routing: metadata.routing }),
      ...(metadata.origin === undefined ? {} : { origin: metadata.origin }),
      ...(observation.errorSummary === undefined ? {} : { errorSummary: observation.errorSummary }),
    };
    const event: CaptureEvent =
      mode === "full"
        ? {
            ...common,
            payloadMode: "full",
            payload,
            ...(metadata.effectivePayload === undefined
              ? {}
              : { effectivePayload: metadata.effectivePayload }),
          }
        : {
            ...common,
            payloadMode: "metadata",
            payloadBytes:
              typeof value === "string" ? Buffer.byteLength(value) : bufferFrom(value).byteLength,
            ...(observation.eventType === undefined ? {} : { eventType: observation.eventType }),
            ...(requestSummary === undefined ? {} : { requestSummary }),
            ...(observation.responseSummary === undefined
              ? {}
              : { responseSummary: observation.responseSummary }),
          };
    // Telemetry counters are recorded at event time so they survive capture
    // rotation and retention latching; a stats failure must not break capture.
    try {
      if (metadata.transformationExecutions !== undefined) {
        this.#stats?.recordTransformations(
          metadata.transformationExecutions,
          common.timestamp,
          this.#source,
        );
      }
      if (metadata.routing !== undefined && direction === "client_to_upstream") {
        this.#stats?.recordRouting(metadata.routing, common.timestamp, this.#source);
      }
      const usage = observation.responseSummary?.usage;
      if (usage !== undefined) {
        this.#stats?.recordUsage(
          metadata.usageFor ?? metadata.routing,
          usage,
          common.timestamp,
          observation.responseSummary?.model,
          metadata.timing,
          this.#source,
        );
      }
    } catch {
      // stats are best-effort
    }
    if (!this.#captures(this.#source)) return;
    try {
      await this.#sink.record(event);
    } catch (error) {
      throw new CaptureFailure(error);
    }
  }
}

export function processClientPayload(
  value: string | ArrayBuffer | Uint8Array,
  encoding: CaptureEncoding,
  transformations: Transformation[],
  context: TransformationContext,
): {
  value: string | ArrayBuffer | Uint8Array;
  effectivePayload?: string;
  requestSummary?: CaptureRequestSummary;
  transformationChanged?: boolean;
  transformationExecutions?: TransformationExecution[];
} {
  if (encoding !== "utf8") return { value };
  const original = typeof value === "string" ? value : bufferFrom(value).toString("utf8");
  let payload: ResponseCreatePayload;
  try {
    payload = JSON.parse(original) as ResponseCreatePayload;
  } catch {
    return { value };
  }
  if (payload === null || typeof payload !== "object" || payload.type !== "response.create") {
    return { value };
  }
  const requestSummary = observePayload(original, "client_to_upstream").requestSummary;
  if (transformations.length === 0) return { value, requestSummary };
  const result = transformResponseCreate(payload, transformations, context);
  const effectivePayload = JSON.stringify(result.payload);
  const changed = effectivePayload !== original;
  return {
    value: changed ? effectivePayload : value,
    requestSummary,
    transformationChanged: changed,
    ...(changed ? { effectivePayload } : {}),
    transformationExecutions: result.executions,
  };
}

export class CaptureFailure extends Error {
  constructor(cause: unknown) {
    super("capture failed", { cause });
  }
}

function bufferFrom(value: ArrayBuffer | Uint8Array): Buffer {
  return value instanceof ArrayBuffer
    ? Buffer.from(value)
    : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}
