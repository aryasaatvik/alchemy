import * as Lambda from "@distilled.cloud/aws/lambda";
import type { PackageInstall } from "alchemy/Bundle/InstalledPackages";
import type { InputProps } from "alchemy/Input";
import * as Output from "alchemy/Output";
import type { PlatformServices } from "alchemy/Platform";
import { CurrentRuntimeContext, RuntimeContext } from "alchemy/RuntimeContext";
import { toSeconds, toWireDays } from "alchemy/Util/Duration";
import { effectClass, taggedFunction, isEffectOf } from "alchemy/Util/effect";
import type { DistributiveOmit } from "alchemy/Util/types";
import * as Config from "effect/Config";
import type { ConfigError } from "effect/Config";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Effectable from "effect/Effectable";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type { Scope } from "effect/Scope";
import * as Stream from "effect/Stream";
import type { DurableExecutionContext, DurableStep } from "./Durable.ts";
import { DURABLE_SDK_MODULE, encodeDurableEnvelope, makeDurableListener } from "./DurableBridge.ts";
import { Function, type FunctionProps, type FunctionServices } from "./Function.ts";
import type { HandlerContext } from "./InvocationDeadline.ts";
import { qualifierOf } from "./QualifiedArn.ts";

type TypeId = "AWS.Lambda.DurableFunction";
const TypeId = "AWS.Lambda.DurableFunction" as const;

/**
 * The services available inside a durable function's run body.
 *
 * The bridge provides all of them per durable invocation: `DurableStep`
 * powers `Durable.step`/`Durable.sleep`/`Durable.waitForCallback`,
 * `DurableExecutionContext` carries the execution ARN, `HandlerContext` is
 * the raw `lambda.Context`, and a fresh `Scope` scopes per-invocation
 * resources.
 *
 * Deliberately narrow: cloud clients (`Credentials`/`Region`-requiring
 * effects) are NOT provided to the body directly — resolve typed binding
 * clients in the init phase and call them inside `Durable.step`, which is
 * exactly the determinism law the replay model requires.
 */
export type DurableRunServices =
  | DurableStep
  | DurableExecutionContext
  | HandlerContext
  | Scope
  // Runtime-only binding clients (`Alchemy.RuntimeContext`); provided per
  // invocation from the function's own runtime context.
  | RuntimeContext;

/**
 * A durable function implementation: a function from a typed `Input` payload
 * to an Effect producing the execution's `Result`. Code outside
 * `Durable.step` re-runs on every replay and must be deterministic.
 */
export type DurableFunctionImpl<Input = unknown, Result = unknown> = (
  input: Input,
) => Effect.Effect<Result, never, DurableRunServices>;

/**
 * Services satisfied by the DurableFunction's own machinery (or the engine)
 * and therefore excluded from the caller-facing requirements of the returned
 * Effect/Layer.
 */
export type DurableFunctionInitServices =
  | FunctionServices
  | PlatformServices
  | Function
  | DurableFunctionScope
  | DurableRunServices;

/**
 * Properties of an {@link DurableFunction | AWS.Lambda.DurableFunction}.
 *
 * A DurableFunction accepts every {@link FunctionProps | Function prop}
 * except `functionUrl` (every invocation of a durable function arrives as the
 * durable-execution envelope — there is no HTTP surface), plus the
 * `DurableConfig` tuning knobs below.
 */
/** The DurableConfig tuning knobs a DurableFunction adds to Function props. */
export interface DurableFunctionTuning {
  /**
   * Maximum total duration of a durable execution, from start to terminal
   * state (minimum 60 seconds, maximum 1 year). Rounded up to whole seconds.
   * @default 24 hours (AWS default)
   */
  executionTimeout?: Duration.Input;
  /**
   * How long completed execution history is retained (e.g. `"7 days"`;
   * 1–90 days). Rounded to whole days on the wire.
   * @default "14 days" (AWS default)
   */
  retentionPeriod?: Duration.Input;
}

/**
 * Props of a {@link DurableFunction}: any Function props that carry a
 * `main` — the orchestrator body is an Effect that has to be bundled into
 * an entrypoint — minus `functionUrl` (every invocation arrives as the
 * durable envelope, so there is no HTTP surface), plus the DurableConfig
 * knobs.
 *
 * Selected by SHAPE (`Extract<…, { main: string }>`), not by packaging, so
 * any future main-bearing variant is durable-capable automatically; a
 * prebuilt `image` function is excluded because it has no `main` for the
 * `impl` Effect to live in.
 *
 * The Omit DISTRIBUTES over the union: a bare `Omit` computes the COMMON
 * keys and merges the members, which would make `main` optional and let
 * `image` through alongside it.
 */
export type DurableFunctionProps = DistributiveOmit<
  Extract<FunctionProps, { main: string }>,
  "functionUrl" | "durableConfig"
> &
  DurableFunctionTuning;

/**
 * Options for starting a durable execution.
 */
export interface DurableStartOptions<Input = unknown> {
  /**
   * Idempotent execution name (`DurableExecutionName`): starting again with
   * the same name and payload reattaches to the existing execution; the same
   * name with a different payload fails with
   * `DurableExecutionAlreadyStartedException`.
   */
  name?: string;
  /** The typed input payload delivered to the durable function body. */
  params?: Input;
  /**
   * Function version or alias to pin the execution to. Durable executions
   * replay against the version they started on. `$LATEST` is suitable for
   * disposable development; production starts should target an immutable
   * numbered {@link Version} or a stable {@link Alias}.
   * @default the function's `alias` when set, otherwise `$LATEST`
   */
  qualifier?: string;
}

/** Options for a named durable start whose execution identity is required. */
export interface DurableNamedStartOptions<Input = unknown> extends DurableStartOptions<Input> {
  name: string;
}

/** Options for an anonymous durable start. */
export interface DurableAnonymousStartOptions<Input = unknown> extends Omit<
  DurableStartOptions<Input>,
  "name"
> {
  name?: never;
}

/**
 * A started durable execution reference.
 */
export interface DurableExecutionRef {
  /** ARN of the durable execution (when returned by the Invoke response). */
  executionArn: string | undefined;
  statusCode: number | undefined;
}

/** A named durable start whose exact execution identity was resolved. */
export interface DurableNamedExecutionRef extends DurableExecutionRef {
  executionArn: string;
}

/**
 * Lambda accepted a named durable start but its execution identity did not
 * become observable within Alchemy's bounded exact-name lookup window.
 */
export class DurableExecutionIdentityUnavailable extends Data.TaggedError(
  "DurableExecutionIdentityUnavailable",
)<{
  functionName: string;
  executionName: string;
}> {
  override get message() {
    return (
      `Durable execution "${this.executionName}" was accepted by ` +
      `"${this.functionName}", but its ARN did not become observable.`
    );
  }
}

/** Lambda returned more than one execution for one exact durable name. */
export class AmbiguousDurableExecutionIdentity extends Data.TaggedError(
  "AmbiguousDurableExecutionIdentity",
)<{
  functionName: string;
  executionName: string;
  executionArns: string[];
}> {
  override get message() {
    return (
      `Durable execution "${this.executionName}" on ` +
      `"${this.functionName}" resolved to multiple ARNs.`
    );
  }
}

export type DurableStartError =
  | Lambda.InvokeError
  | Lambda.ListDurableExecutionsByFunctionError
  | DurableExecutionIdentityUnavailable
  | AmbiguousDurableExecutionIdentity;

/**
 * The typed durable-execution handle: start, inspect, stop, and complete
 * callbacks of durable executions of this function. Returned by
 * `yield* MyDurableFunction` (as part of {@link DurableFunction}) and, inside
 * the function's own init phase, by {@link DurableFunctionScope}.
 */
export interface DurableFunctionHandle<Input = unknown, Result = unknown> {
  Type: TypeId;
  name: string;
  /** @internal phantom */
  Result?: Result;
  /**
   * Start a durable execution (async `Invoke` with the alchemy payload
   * envelope). Returns immediately; the execution progresses through
   * checkpointed re-invocations.
   */
  start(
    options: DurableNamedStartOptions<Input>,
  ): Effect.Effect<DurableNamedExecutionRef, DurableStartError>;
  start(
    options?: DurableAnonymousStartOptions<Input>,
  ): Effect.Effect<DurableExecutionRef, Lambda.InvokeError>;
  start(options: DurableStartOptions<Input>): Effect.Effect<DurableExecutionRef, DurableStartError>;
  /** Fetch the execution's status/result. */
  get(
    executionArn: string,
  ): Effect.Effect<Lambda.GetDurableExecutionResponse, Lambda.GetDurableExecutionError>;
  /** List executions of this function, optionally filtered by name/status. */
  list(options?: {
    name?: string;
    statuses?: Lambda.ExecutionStatus[];
    /** Function version or alias whose durable executions should be listed. */
    qualifier?: string;
  }): Effect.Effect<
    Lambda.ListDurableExecutionsByFunctionResponse,
    Lambda.ListDurableExecutionsByFunctionError
  >;
  /** Stop a running execution. */
  stop(
    executionArn: string,
    error?: Lambda.ErrorObject,
  ): Effect.Effect<Lambda.StopDurableExecutionResponse, Lambda.StopDurableExecutionError>;
  /** Complete a `Durable.waitForCallback` from the outside. */
  sendCallbackSuccess(
    callbackId: string,
    result?: unknown,
  ): Effect.Effect<void, Lambda.SendDurableExecutionCallbackSuccessError>;
  sendCallbackFailure(
    callbackId: string,
    error?: Lambda.ErrorObject,
  ): Effect.Effect<void, Lambda.SendDurableExecutionCallbackFailureError>;
  sendCallbackHeartbeat(
    callbackId: string,
  ): Effect.Effect<void, Lambda.SendDurableExecutionCallbackHeartbeatError>;
}

/**
 * The value produced by `yield* MyDurableFunction`: the typed
 * {@link DurableFunctionHandle} plus references to the underlying
 * {@link Function} resource and its key attributes.
 */
export interface DurableFunction<Input = unknown, Result = unknown> extends DurableFunctionHandle<
  Input,
  Result
> {
  /** The underlying Lambda {@link Function} resource owned by this wrapper. */
  function: Function;
  /** Physical name of the underlying Lambda function. */
  functionName: Function["functionName"];
  /** ARN of the underlying Lambda function. */
  functionArn: Function["functionArn"];
}

/**
 * Inside a DurableFunction's init phase, resolves the function's own
 * {@link DurableFunctionHandle} (e.g. for chained self-starts). Also what
 * `yield* AWS.Lambda.DurableFunction` (the bare namespace value) resolves.
 */
export class DurableFunctionScope extends Context.Service<
  DurableFunctionScope,
  DurableFunctionHandle
>()("AWS.Lambda.DurableFunctionScope") {}

export interface DurableFunctionClass {
  <_Self>(): {
    <Input = unknown, Result = unknown, PropsReq = never, InitReq = never>(
      id: string,
      props:
        | InputProps<DurableFunctionProps>
        | Effect.Effect<InputProps<DurableFunctionProps>, ConfigError, PropsReq>,
      impl: Effect.Effect<DurableFunctionImpl<Input, Result>, ConfigError, InitReq>,
    ): Effect.Effect<
      DurableFunction<Input, Result>,
      never,
      Function["Providers"] | Exclude<PropsReq | InitReq, DurableFunctionInitServices>
    > & {
      new (_: never): DurableFunctionImpl<Input, Result>;
    };
    <const Id extends string>(
      id: Id,
    ): Effect.Effect<DurableFunction, never, Function["Providers"]> & {
      make<Input = unknown, Result = unknown, PropsReq = never, InitReq = never>(
        props:
          | InputProps<DurableFunctionProps>
          | Effect.Effect<InputProps<DurableFunctionProps>, ConfigError, PropsReq>,
        impl: Effect.Effect<DurableFunctionImpl<Input, Result>, ConfigError, InitReq>,
      ): Layer.Layer<
        _Self,
        never,
        Function["Providers"] | Exclude<PropsReq | InitReq, DurableFunctionInitServices>
      >;
      new (_: never): {};
    };
  };
  <Input = unknown, Result = unknown, PropsReq = never, InitReq = never>(
    id: string,
    props:
      | InputProps<DurableFunctionProps>
      | Effect.Effect<InputProps<DurableFunctionProps>, ConfigError, PropsReq>,
    impl: Effect.Effect<DurableFunctionImpl<Input, Result>, ConfigError, InitReq>,
  ): Effect.Effect<
    DurableFunction<Input, Result>,
    never,
    Function["Providers"] | Exclude<PropsReq | InitReq, DurableFunctionInitServices>
  >;
}

/**
 * Where the composed init stashes the {@link DurableFunction} value on the
 * owned Function instance so `yield*` of any authoring form can produce it.
 * A symbol key passes through the Resource proxy untouched (string props
 * fabricate `Output.PropExpr` accessors).
 */
const DurableHandleKey = Symbol.for("alchemy/AWS.Lambda.DurableFunction");

/**
 * Vendor the Durable Execution SDK into the artifact. `build.install` roots
 * are excluded from the bundle and npm-installed into the zip targeting the
 * function's architecture, so this single entry both externalizes the SDK
 * (the bridge dynamic-imports it at runtime) and ships it. Respects an
 * explicit user entry (e.g. a pinned version).
 */
const withDurableSdkInstall = (install: PackageInstall | undefined): PackageInstall => {
  if (install === undefined) {
    return [DURABLE_SDK_MODULE];
  }
  if (Array.isArray(install)) {
    return install.includes(DURABLE_SDK_MODULE) ? install : [...install, DURABLE_SDK_MODULE];
  }
  const record = install as Readonly<Record<string, string>>;
  return DURABLE_SDK_MODULE in record ? record : { ...record, [DURABLE_SDK_MODULE]: "*" };
};

/**
 * Lower DurableFunction props onto the base Function's props: split off the
 * DurableConfig knobs into the internal wire-level `durableConfig` channel,
 * disable the Function URL (durable invocations are the only surface), and
 * vendor the Durable Execution SDK.
 */
const mapDurableProps = (props: DurableFunctionProps): FunctionProps => {
  const { executionTimeout, retentionPeriod, build, ...rest } =
    props ?? ({} as DurableFunctionProps);
  const executionTimeoutSeconds = toSeconds(executionTimeout);
  const retentionPeriodDays = toWireDays(retentionPeriod);
  return {
    ...rest,
    // Every invocation of a DurableConfig'd function arrives as the durable
    // envelope — a Function URL could never be served.
    functionUrl: false,
    build: {
      ...build,
      install: withDurableSdkInstall(build?.install),
    },
    durableConfig: {
      ...(executionTimeoutSeconds !== undefined
        ? { ExecutionTimeout: executionTimeoutSeconds }
        : {}),
      ...(retentionPeriodDays !== undefined ? { RetentionPeriodInDays: retentionPeriodDays } : {}),
    },
  };
};

const mapDurablePropsInput = (props: unknown) =>
  isEffectOf<DurableFunctionProps>(props)
    ? Effect.map(props, mapDurableProps)
    : mapDurableProps(props as DurableFunctionProps);

const durableSelfManagementActions = {
  list: ["lambda:ListDurableExecutionsByFunction"],
  execution: [
    "lambda:GetDurableExecution",
    "lambda:StopDurableExecution",
    "lambda:SendDurableExecutionCallbackSuccess",
    "lambda:SendDurableExecutionCallbackFailure",
    "lambda:SendDurableExecutionCallbackHeartbeat",
  ],
} as const;

const makeDurableSelfManagementPolicyStatements = (
  functionArn: string | Output.Output<string>,
  qualifiedFunctionArn: string | Output.Output<string>,
) => [
  {
    Effect: "Allow" as const,
    Action: [...durableSelfManagementActions.list],
    Resource: [functionArn, qualifiedFunctionArn],
  },
  {
    Effect: "Allow" as const,
    Action: [...durableSelfManagementActions.execution],
    Resource: [qualifiedFunctionArn],
  },
];

const makeDurableListRequest = (
  functionName: string,
  options?: {
    name?: string;
    statuses?: Lambda.ExecutionStatus[];
    qualifier?: string;
  },
): Lambda.ListDurableExecutionsByFunctionRequest => {
  const name = options?.name;
  const qualifier = options?.qualifier;

  // Lambda scopes a DurableExecutionName to the function, not one version, and
  // rejects the exact-name filter whenever the request is qualified — as a
  // separate Qualifier or as a `name:qualifier` FunctionName alike. The name
  // already identifies at most one execution, so the lookup drops the qualifier.
  if (name !== undefined) {
    return {
      FunctionName: functionName,
      DurableExecutionName: name,
      Statuses: options?.statuses,
    };
  }

  return {
    FunctionName: functionName,
    DurableExecutionName: name,
    Statuses: options?.statuses,
    Qualifier: qualifier,
  };
};

/** @internal Resolve one execution name across all versions and pages. */
export const findDurableExecutionArn = <R>(
  list: (
    request: Lambda.ListDurableExecutionsByFunctionRequest,
  ) => Stream.Stream<Lambda.Execution, Lambda.ListDurableExecutionsByFunctionError, R>,
  functionName: string,
  executionName: string,
) =>
  list({ FunctionName: functionName, DurableExecutionName: executionName }).pipe(
    Stream.filter((execution) => execution.DurableExecutionName === executionName),
    Stream.runFold(
      () => new Set<string>(),
      (arns, execution) => arns.add(execution.DurableExecutionArn),
    ),
    Effect.flatMap((arns) =>
      arns.size > 1
        ? Effect.fail(
            new AmbiguousDurableExecutionIdentity({
              functionName,
              executionName,
              executionArns: [...arns],
            }),
          )
        : Effect.succeed(arns.values().next().value),
    ),
  );

const makeDurableHandle = (options: {
  name: string;
  host: Function;
  functionName: Effect.Effect<string>;
  /** Qualifier executions start on unless a start names one: the alias or `$LATEST`. */
  qualifier: Effect.Effect<string>;
}) =>
  Effect.gen(function* () {
    const { name, host, functionName, qualifier } = options;
    // Resolve the distilled operations once at init — they close over the
    // ambient Credentials/Region/HttpClient so the handle's runtime
    // callables need no cloud services of their own.
    const invoke = yield* Lambda.invoke;
    const getDurableExecution = yield* Lambda.getDurableExecution;
    const listDurableExecutionsByFunction = yield* Lambda.listDurableExecutionsByFunction;
    const stopDurableExecution = yield* Lambda.stopDurableExecution;
    const sendCallbackSuccess = yield* Lambda.sendDurableExecutionCallbackSuccess;
    const sendCallbackFailure = yield* Lambda.sendDurableExecutionCallbackFailure;
    const sendCallbackHeartbeat = yield* Lambda.sendDurableExecutionCallbackHeartbeat;

    function start(
      options: DurableNamedStartOptions<any>,
    ): Effect.Effect<DurableNamedExecutionRef, DurableStartError>;
    function start(
      options?: DurableAnonymousStartOptions<any>,
    ): Effect.Effect<DurableExecutionRef, Lambda.InvokeError>;
    function start(
      options: DurableStartOptions<any>,
    ): Effect.Effect<DurableExecutionRef, DurableStartError>;
    function start(
      options?: DurableStartOptions<any>,
    ): Effect.Effect<DurableExecutionRef, DurableStartError> {
      return Effect.gen(function* () {
        const resolvedFunctionName = yield* functionName;
        const resolvedQualifier = options?.qualifier ?? (yield* qualifier);
        const response = yield* invoke({
          FunctionName: resolvedFunctionName,
          InvocationType: "Event",
          DurableExecutionName: options?.name,
          Qualifier: resolvedQualifier,
          Payload: encodeDurableEnvelope(name, options?.params),
        });
        const executionRef = {
          executionArn: response.DurableExecutionArn,
          statusCode: response.StatusCode,
        };

        if (executionRef.executionArn !== undefined || options?.name === undefined) {
          return executionRef;
        }

        const executionName = options.name;
        const executionArn = yield* findDurableExecutionArn(
          listDurableExecutionsByFunction.items,
          resolvedFunctionName,
          executionName,
        ).pipe(
          Effect.map(Option.fromNullishOr),
          Effect.repeat({
            schedule: Schedule.spaced("100 millis"),
            until: Option.isSome,
            times: 2,
          }),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new DurableExecutionIdentityUnavailable({
                    functionName: resolvedFunctionName,
                    executionName,
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
        );

        return {
          executionArn,
          statusCode: response.StatusCode,
        };
      });
    }

    const handle: DurableFunctionHandle<any, any> = {
      Type: TypeId,
      name,
      start,
      get: (executionArn) => getDurableExecution({ DurableExecutionArn: executionArn }),
      list: (options) =>
        Effect.gen(function* () {
          const resolvedFunctionName = yield* functionName;
          return yield* listDurableExecutionsByFunction(
            makeDurableListRequest(resolvedFunctionName, options),
          );
        }),
      stop: (executionArn, error) =>
        stopDurableExecution({
          DurableExecutionArn: executionArn,
          Error: error,
        }),
      sendCallbackSuccess: (callbackId, result) =>
        sendCallbackSuccess({
          CallbackId: callbackId,
          Result: result === undefined ? undefined : JSON.stringify(result),
        }).pipe(Effect.asVoid),
      sendCallbackFailure: (callbackId, error) =>
        sendCallbackFailure({
          CallbackId: callbackId,
          Error: error,
        }).pipe(Effect.asVoid),
      sendCallbackHeartbeat: (callbackId) =>
        sendCallbackHeartbeat({ CallbackId: callbackId }).pipe(Effect.asVoid),
    };

    return {
      ...handle,
      function: host,
      functionName: boundFunctionNameOf(host),
      functionArn: Output.named(host.functionArn, `${host.LogicalId}.functionArn`),
    } satisfies DurableFunction<any, any>;
  });

const bindDurableReference = (caller: Function, target: Function, name: string) =>
  globalThis.__ALCHEMY_RUNTIME__
    ? Effect.void
    : caller.bind`Allow(${caller}, AWS.Lambda.DurableFunction.Reference(${name}))`({
        policyStatements: [
          {
            Effect: "Allow",
            Action: ["lambda:InvokeFunction"],
            Resource: [target.functionArn, Output.interpolate`${target.functionArn}:*`],
          },
          ...makeDurableSelfManagementPolicyStatements(
            target.functionArn,
            Output.interpolate`${target.functionArn}:*`,
          ),
        ],
      });

/**
 * The target's start qualifier under the binding key `<LogicalId>.qualifier`,
 * the key the target's own self handle uses. Yielding an unnamed `Output.map`
 * derives the key from the mapping function's source text.
 */
const boundQualifierOf = (target: Function) =>
  Output.named(qualifierOf(target), `${target.LogicalId}.qualifier`);

// Resource refs have a different expression name from declarations. Both must
// read the same key captured by the caller's plan-time binding.
const boundFunctionNameOf = (target: Function) =>
  Output.named(target.functionName, `${target.LogicalId}.functionName`);

/**
 * Build a management-plane handle for a Durable Function owned by another
 * Lambda. Unlike the function's self handle, this binds the target's deployed
 * physical name into the ambient caller Function.
 */
export const reference = <Input = unknown, Result = unknown>(
  durable: DurableFunction<Input, Result>,
) =>
  Effect.gen(function* () {
    const caller = yield* Function;
    yield* bindDurableReference(caller, durable.function, durable.name);
    const functionName = yield* durable.functionName;
    const qualifier = yield* boundQualifierOf(durable.function);
    return yield* makeDurableHandle({
      name: durable.name,
      host: durable.function,
      functionName,
      qualifier,
    });
  });

const resolveDurableHandle = (id: string) => (instance: unknown) => {
  // Output references synthesize property expressions for arbitrary symbols;
  // only an initialized host can carry the in-process self handle.
  const handle = Output.isOutput(instance)
    ? undefined
    : (instance as Record<symbol, unknown> | undefined)?.[DurableHandleKey];
  if (handle !== undefined) {
    return Effect.succeed(handle as DurableFunction<any, any>);
  }
  if (instance !== undefined) {
    // A nested DurableFunction is a reference when another platform is
    // booting at runtime. Its handler init must not run in the parent, but
    // callers still need the management-plane handle backed by its resource.
    const host = instance as Function;
    return Effect.gen(function* () {
      const caller = yield* Function;
      yield* bindDurableReference(caller, host, id);
      // A nested handle crosses a Lambda boundary, so bind the child's
      // deployed name into the parent while its init graph is being built.
      const functionName = yield* boundFunctionNameOf(host);
      const qualifier = yield* boundQualifierOf(host);
      return yield* makeDurableHandle({ name: id, host, functionName, qualifier });
    });
  }
  return Effect.die(
    new Error(
      `AWS.Lambda.DurableFunction<${id}> has no durable handle — provide ` +
        `its implementation (\`${id}.make(props, impl)\` or an inline ` +
        `form) before yielding it.`,
    ),
  );
};

// Only the owning entrypoint runs the durable initializer. Inside a caller's
// runtime, resolve the target using the identity bound when the caller was planned.
const isNestedRuntime = Effect.map(
  CurrentRuntimeContext,
  (runtime) => globalThis.__ALCHEMY_RUNTIME__ && runtime !== undefined,
);

/**
 * Compose the user's orchestrator init effect into the owned Function's init
 * effect: resolve the durable management-plane clients, self-bind the
 * checkpoint-protocol IAM onto the function's own execution role, register
 * the durable listener on the owned entrypoint, and stash the typed handle
 * for `yield* MyDurableFunction`.
 */
const composeDurableImpl = (
  name: string,
  impl: Effect.Effect<DurableFunctionImpl<any, any>, any, any>,
): Effect.Effect<void, any, any> =>
  Effect.gen(function* () {
    // Self: the Function resource this wrapper owns (the Platform machinery
    // provides `Function.Self` during its own init).
    const host = yield* Function;

    // Executions start on the alias when the function sets one.
    // Typed like the iterator `FunctionName` resolves through, whose
    // RuntimeContext the host always provides.
    // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- the host provides RuntimeContext at runtime
    const Qualifier = qualifierOf(host).bind(`${host.LogicalId}.qualifier`) as Effect.Effect<
      Effect.Effect<string>
    >;

    if (!globalThis.__ALCHEMY_RUNTIME__) {
      // Self-binding: the statements land on this function's own execution
      // role through the standard bindings channel (precreate makes the stub,
      // reconcile applies the collected bindings).
      yield* host.bind`Allow(${host}, AWS.Lambda.DurableFunction(${name}))`({
        policyStatements: [
          // The checkpoint/replay protocol the Durable Execution SDK
          // drives from inside the handler.
          {
            Effect: "Allow",
            Action: ["lambda:CheckpointDurableExecution", "lambda:GetDurableExecutionState"],
            Resource: [host.functionArn, Output.interpolate`${host.functionArn}:*`],
          },
          // Self-start (handle.start) and chained self-invokes.
          {
            Effect: "Allow",
            Action: ["lambda:InvokeFunction"],
            Resource: [host.functionArn, Output.interpolate`${host.functionArn}:*`],
          },
          // Listing is authorized against the function and its qualified
          // version/alias ARNs. Execution management and the callback methods
          // exposed by DurableFunctionHandle are scoped to executions
          // belonging to this function. History remains ungranted because the
          // handle does not expose it.
          ...makeDurableSelfManagementPolicyStatements(
            host.functionArn,
            Output.interpolate`${host.functionArn}:*`,
          ),
        ],
      });
    }

    // Lambda already supplies its own physical name at runtime. Reading that
    // standard environment value keeps the self-handle out of the Function's
    // deploy-time props; binding host.functionName here would make the
    // Function depend on its own output and deadlock plan resolution.
    const handle = yield* makeDurableHandle({
      name,
      host,
      functionName: Config.String("AWS_LAMBDA_FUNCTION_NAME").pipe(Effect.orDie),
      qualifier: Effect.flatten(Qualifier),
    });

    // Resolve the body function. Bindings resolved in the impl's init close
    // over their services; the returned closure's only leftover requirements
    // are DurableRunServices, provided per invocation by the bridge.
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the impl's init requirements are the host's, erased by composeDurableImpl
    const fn = yield* (impl as Effect.Effect<DurableFunctionImpl<any, any>>).pipe(
      Effect.provideService(DurableFunctionScope, handle),
    );
    const runtime = yield* RuntimeContext;

    yield* host.listen(
      makeDurableListener({
        name,
        run: (input) =>
          // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- remaining run services are provided per invocation by the durable bridge
          fn(input).pipe(Effect.provideService(RuntimeContext, runtime)) as Effect.Effect<unknown>,
      }),
    );

    // Expose the full DurableFunction value (handle + resource refs) to
    // `yield* MyDurableFunction` for every authoring form.
    (host as unknown as Record<symbol, unknown>)[DurableHandleKey] = handle;
  });

/**
 * An AWS Lambda Durable Function — a code-first, replay-based orchestrator
 * that IS a durable Lambda Function. `AWS.Lambda.DurableFunction` is a
 * wrapper of {@link Function}: it owns the underlying Lambda function,
 * configures its `DurableConfig` at `CreateFunction` (durability is a
 * create-time property — a DurableFunction is always durable), registers the
 * durable-execution listener on the owned entrypoint, self-binds the
 * checkpoint-protocol IAM (`lambda:CheckpointDurableExecution`,
 * `lambda:GetDurableExecutionState`) onto the execution role, and vendors the
 * open-source `@aws/durable-execution-sdk-js` into the artifact (install it
 * in your project: `npm i @aws/durable-execution-sdk-js`).
 *
 * Executions progress by checkpoint + replay: a `Durable.sleep` or
 * `Durable.waitForCallback` suspends the execution with zero compute billed
 * until Lambda re-invokes the same function version to resume, and completed
 * `Durable.step`s replay from the checkpoint log without re-executing.
 *
 * Every invocation of a durable function arrives as the durable-execution
 * envelope, so a DurableFunction has no HTTP surface (`functionUrl` is disabled) —
 * it does one thing: run durable orchestrations. Reusing a logical id
 * between a plain `Function` and a `DurableFunction` replaces the physical
 * function (DurableConfig cannot be flipped in place).
 *
 * ### Defining a Durable Function
 * **Example:** Class form with steps and a durable sleep
 * ```typescript
 * export class OrderFlow extends AWS.Lambda.DurableFunction<OrderFlow>()(
 *   "OrderFlow",
 *   {
 *     main: import.meta.url,
 *     executionTimeout: "1 hour",
 *     retentionPeriod: "7 days",
 *   },
 *   Effect.gen(function* () {
 *     // init: resolve typed binding clients (IAM lands on this function's role)
 *     const putItem = yield* AWS.DynamoDB.PutItem(table);
 *
 *     return Effect.fn(function* (input: { orderId: string }) {
 *       const reserved = yield* AWS.Lambda.Durable.step(
 *         "reserve",
 *         putItem({ Item: { pk: { S: input.orderId } } }).pipe(Effect.orDie),
 *         { retry: { limit: 3, delay: "5 seconds" } },
 *       );
 *       yield* AWS.Lambda.Durable.sleep("cooldown", "10 minutes");
 *       return { orderId: input.orderId, reserved };
 *     });
 *   }),
 * ) {}
 * ```
 *
 * **Example:** Tag + default export (entrypoint form)
 * ```typescript
 * // order-flow.ts — `main` points at this module
 * export class OrderFlow extends AWS.Lambda.DurableFunction<OrderFlow>()(
 *   "OrderFlow",
 * ) {}
 *
 * export default OrderFlow.make(
 *   { main: import.meta.url, executionTimeout: "1 hour" },
 *   Effect.gen(function* () {
 *     return Effect.fn(function* (input: { orderId: string }) {
 *       return yield* AWS.Lambda.Durable.step("work", doWork(input));
 *     });
 *   }),
 * );
 * ```
 *
 * **Example:** Inline effect form
 * ```typescript
 * const flow = yield* AWS.Lambda.DurableFunction(
 *   "OrderFlow",
 *   { main: "./src/order-flow.ts" },
 *   Effect.gen(function* () {
 *     return Effect.fn(function* (input: { orderId: string }) {
 *       return yield* AWS.Lambda.Durable.step("work", doWork(input));
 *     });
 *   }),
 * );
 * ```
 *
 * ### Starting and Monitoring Executions
 * **Example:** Starting an execution
 * ```typescript
 * const orders = yield* OrderFlow;
 * const ref = yield* orders.start({
 *   name: "order-123", // idempotent start
 *   params: { orderId: "123" },
 *   qualifier: "live",
 * });
 * ```
 *
 * **Example:** Publish and promote for production
 * ```typescript
 * const orders = yield* OrderFlow;
 * const version = yield* AWS.Lambda.Version("OrderFlowVersion", {
 *   function: orders.function,
 * });
 * yield* AWS.Lambda.Alias("OrderFlowLive", {
 *   version,
 *   aliasName: "live",
 * });
 *
 * const ref = yield* orders.start({
 *   name: "order-123",
 *   params: { orderId: "123" },
 *   qualifier: "live",
 * });
 * ```
 *
 * **Example:** Checking status
 * ```typescript
 * const execution = yield* orders.get(ref.executionArn!);
 * // execution.Status: "RUNNING" | "SUCCEEDED" | "FAILED" | ...
 * ```
 *
 * ### External Callbacks
 * **Example:** Waiting for an approval
 * ```typescript
 * const approval = yield* AWS.Lambda.Durable.waitForCallback<{ ok: boolean }>(
 *   "approve",
 *   (callbackId) => storeCallbackId(callbackId),
 *   { timeout: "1 day" },
 * );
 * ```
 *
 * @resource
 */
export const DurableFunction: DurableFunctionClass = taggedFunction(DurableFunctionScope, ((
  ...args: [] | [id: string] | [id: string, props: unknown, impl: Effect.Effect<any, any, any>]
) => {
  if (args.length === 0) {
    // `DurableFunction<Self>()` — the binder for the class/tag forms.
    return DurableFunction;
  }
  const [id, props, impl] = args;
  if (impl === undefined) {
    // Tag form: `class OrderFlow extends DurableFunction<OrderFlow>()("OrderFlow") {}`
    // + `export default OrderFlow.make(props, impl)`.
    const fnTag = (Function as any)()(id);
    return Object.assign(
      function (props: unknown, impl: Effect.Effect<any, any, any>) {
        return Effect.flatMap(
          Effect.flatMap(isNestedRuntime, (nested) =>
            nested
              ? Function.ref(id)
              : fnTag(mapDurablePropsInput(props), composeDurableImpl(id, impl)),
          ),
          resolveDurableHandle(id),
        );
      },
      fnTag,
      {
        make: (props: unknown, impl: Effect.Effect<any, any, any>) =>
          isNestedRuntime.pipe(
            Effect.map((nested) =>
              nested
                ? Layer.effect(fnTag.Self, Function.ref(id))
                : fnTag.make(mapDurablePropsInput(props), composeDurableImpl(id, impl)),
            ),
            Layer.unwrap,
          ),
      },
      Effectable.Prototype({
        label: `${TypeId}<${id}>`,
        evaluate: () =>
          Effect.flatMap(
            Effect.serviceOption(fnTag.Self),
            Option.match({
              onNone: () => resolveDurableHandle(id)(undefined),
              onSome: resolveDurableHandle(id),
            }),
          ),
      }),
    );
  }
  // Inline forms (eager effect / inline class): delegate to the Function
  // platform with lowered props and the composed durable init.
  return effectClass(
    Effect.flatMap(
      Effect.flatMap(isNestedRuntime, (nested) =>
        nested
          ? Function.ref(id)
          : ((Function as any)(
              id,
              mapDurablePropsInput(props),
              composeDurableImpl(id, impl),
            ) as Effect.Effect<Function>),
      ),
      resolveDurableHandle(id),
    ),
  );
}) as any);
