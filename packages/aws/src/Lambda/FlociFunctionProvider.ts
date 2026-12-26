/**
 * The `alchemy dev` provider for `AWS.Lambda.Function`: deploys the function
 * into the floci emulator and hot-swaps its code on file change.
 *
 * Built on the shared dev-watch skeleton
 * ([DevWatchProvider](../Local/DevWatchProvider.ts)), which owns the
 * RPC-sidecar hosting, the live-provider delegation into the floci override
 * context, the instanceId-guarded watch registry, and the never-bundling dev
 * diff policy. This file supplies only the Lambda-specific parts:
 *
 * - **Watch loop** — a forked `Bundle.watch` (same rolldown config the
 *   deploy used, via [FunctionBundle](./FunctionBundle.ts)) rebuilds on file
 *   change and uploads the fresh archive to a stable per-function S3 key in
 *   the emulator's assets bucket. The first swap repoints the function's
 *   code at that key with `UpdateFunctionCode`, which enrolls floci's
 *   reactive S3 sync; every later swap is a bare `PutObject` (measured
 *   111–138 ms re-extract, warm containers drained, no stale invoke) —
 *   until an engine reconcile re-points the function at a content-addressed
 *   key, after which the next swap re-enrolls it (see `enrolledAttrs`).
 *   `bundle: false` props fs-watch the prebuilt directory instead.
 * - **Replacement rules** — functionName and durableConfig-presence changes
 *   replace, mirroring the live diff.
 * - **Precreate pinning** — floci validates the Handler FILE against the
 *   package at CreateFunction (AWS defers that to first invoke); the 503
 *   stub ships a single `index.*` module, so handler-affecting props are
 *   pinned to the stub's own shape.
 */

import { createHash } from "node:crypto";
import * as Lambda from "@distilled.cloud/aws/lambda";
import * as s3 from "@distilled.cloud/aws/s3";
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Bundle from "alchemy/Bundle/Bundle";
import * as TempRoot from "alchemy/Bundle/TempRoot";
import { canonicalHash } from "alchemy/Local/LocalProvider";
import { packEnvValue, unpackEnvValue } from "alchemy/RuntimeContext";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { Assets, AssetsLive } from "../Assets.ts";
import { AWS_SERVICE_ENDPOINTS_ENV_VAR } from "../Environment.ts";
import { flociProvidersUrl, makeDevWatchProvider } from "../Local/DevWatchProvider.ts";
import { currentAwsSessionConfig, type AwsSessionConfig } from "../Local/FlociServices.ts";
import {
  Function,
  FunctionProvider,
  layerVersionArnOf,
  type FunctionImageProps,
  type FunctionProps,
} from "./Function.ts";
import {
  inputsUnchanged,
  buildInputs,
  readBuildRecord,
  removeBuildRecord,
  writeBuildRecord,
  type FunctionBuildRecord,
} from "./FunctionBuildRecord.ts";
import { makeFunctionBundler, type FunctionBundleResult } from "./FunctionBundle.ts";

const isFunctionImageProps = (props: FunctionProps): props is FunctionImageProps =>
  props.image !== undefined;

const placementDigest = currentAwsSessionConfig.pipe(
  Effect.flatMap(({ local }) => canonicalHash(local?.lambda ?? null)),
);

/**
 * The attributes of a Function an earlier session left running, when it still
 * serves what this session would deploy: see
 * [FunctionBuildRecord](./FunctionBuildRecord.ts).
 */
const resume = Effect.fn(function* ({
  news,
  output,
  applied,
}: {
  news: FunctionProps;
  output: Function["Attributes"];
  applied: string;
}) {
  // Image functions have no build to compare against.
  if (isFunctionImageProps(news)) return undefined;
  const { dotAlchemy } = yield* AlchemyContext;
  const record = Option.getOrUndefined(yield* readBuildRecord(dotAlchemy, output.functionName));
  if (record === undefined || record.applied !== applied) return undefined;
  // Placement is session data outside a Function's props and bindings: the
  // running environment holds the endpoints the last session placed in it.
  if (record.placement !== (yield* placementDigest)) return undefined;
  if (news.bundle === false) {
    const { prebuiltCode } = yield* makeFunctionBundler;
    const { identityHash } = yield* prebuiltCode(yield* TempRoot.resolveMainPath(news.main));
    if (identityHash !== record.code) return undefined;
  } else if (!(yield* inputsUnchanged(record))) {
    return undefined;
  }
  const live = yield* Lambda.getFunction({ FunctionName: output.functionName }).pipe(
    Effect.catchTag("ResourceNotFoundException", () => Effect.undefined),
  );
  if (live?.Configuration?.CodeSha256 !== record.codeSha256) return undefined;
  // Something may have moved an alias off that code since the record was written.
  const promoted = yield* Effect.exit(promoteAliases(output.functionName));
  if (promoted._tag === "Failure") return undefined;
  // The last session may have swapped code since its attributes were persisted.
  return { ...output, code: { hash: record.code }, codeSha256: record.codeSha256 };
});

const retryConflict = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.retry({
      while: (e): boolean => e._tag === "ResourceConflictException",
      schedule: Schedule.exponential(50),
      times: 8,
    }),
  );

/**
 * Point the function's aliases at the code `$LATEST` runs. A hot swap replaces
 * only `$LATEST`, but durable executions and event source mappings invoke a
 * published version through an alias and would keep running the old code.
 *
 * Executions already started replay against the version they started on, so
 * older versions stay. Each holds a full copy of the code on disk, so beyond
 * the most recent ones only those with a running execution do; versions a stack
 * declares are never touched.
 */
const swappedVersion = { description: "alchemy dev code swap", keep: 10 };

const promoteAliases = Effect.fn(function* (functionName: string) {
  const { Aliases = [] } = yield* Lambda.listAliases({ FunctionName: functionName });
  // A weighted alias splits traffic between chosen versions; leave it alone.
  const aliases = Aliases.filter(
    (alias) => Object.keys(alias.RoutingConfig?.AdditionalVersionWeights ?? {}).length === 0,
  );
  if (aliases.length === 0) return;
  const codeOf = (Qualifier: string | undefined) =>
    Lambda.getFunctionConfiguration({ FunctionName: functionName, Qualifier }).pipe(
      Effect.map((configuration) => configuration.CodeSha256),
    );
  const latest = yield* codeOf(undefined);
  const behind = yield* Effect.filter(aliases, (alias) =>
    codeOf(alias.Name).pipe(Effect.map((code) => code !== latest)),
  );
  if (behind.length === 0) return;
  const { Version } = yield* Lambda.publishVersion({
    FunctionName: functionName,
    CodeSha256: latest,
    Description: swappedVersion.description,
  }).pipe(retryConflict);
  yield* Effect.forEach(
    behind,
    (alias) =>
      Lambda.updateAlias({
        FunctionName: functionName,
        Name: alias.Name!,
        FunctionVersion: Version,
      }).pipe(retryConflict),
    { discard: true },
  );
  // The new code is in service by now, so failing to tidy up is not a failed swap.
  yield* removeOldSwaps(functionName, Aliases).pipe(
    Effect.catchCause((cause) => Effect.logWarning(`old versions not removed`, cause)),
  );
});

const removeOldSwaps = Effect.fn(function* (
  functionName: string,
  Aliases: ReadonlyArray<Lambda.AliasConfiguration>,
) {
  const versions = yield* Lambda.listVersionsByFunction
    .items({ FunctionName: functionName })
    .pipe(Stream.runCollect);
  const outdated = Array.from(versions)
    .filter(({ Description }) => Description === swappedVersion.description)
    .sort((a, b) => Number(b.Version) - Number(a.Version))
    .slice(swappedVersion.keep)
    // `aliases` was read before the move, so this also spares what they left.
    .filter((old) => !Aliases.some((alias) => alias.FunctionVersion === old.Version));
  yield* Effect.forEach(
    outdated,
    Effect.fnUntraced(function* (old) {
      const version = { FunctionName: functionName, Qualifier: old.Version };
      const { DurableExecutions = [] } = yield* Lambda.listDurableExecutionsByFunction({
        ...version,
        Statuses: ["RUNNING"],
        MaxItems: 1,
      });
      if (DurableExecutions.length > 0) return;
      yield* Lambda.deleteFunction(version).pipe(
        Effect.catchTag("ResourceNotFoundException", () => Effect.void),
      );
    }),
    { discard: true },
  );
});

type LocalLambdaPlacement = NonNullable<NonNullable<AwsSessionConfig["local"]>["lambda"]>;

const isPackedRedacted = (value: string | undefined) =>
  Redacted.isRedacted(unpackEnvValue<unknown>(value));

/**
 * Place a local function's runtime environment inside its container (see
 * `LocalLambdaPlacement` in `AWS/Local/FlociServices.ts`). An override
 * keeps the encoding of the value it replaces: a Config-bound secret stays
 * marker-packed, so the runtime still reads it as `Redacted`.
 */
export const placeLocalLambdaEnvironment = (
  environment: Record<string, string>,
  placement: LocalLambdaPlacement | undefined,
): Record<string, string> => {
  if (placement === undefined) return environment;
  const placed = { ...environment };
  for (const [key, packed] of Object.entries(placement.environment ?? {})) {
    const value = unpackEnvValue<string | Redacted.Redacted<string>>(packed)!;
    const raw = Redacted.isRedacted(value) ? Redacted.value(value) : value;
    placed[key] = isPackedRedacted(environment[key]) ? packEnvValue(Redacted.make(raw)) : raw;
  }
  if (placement.endpoint !== undefined) {
    placed.AWS_ENDPOINT_URL = placement.endpoint;
  }
  if (Object.keys(placement.serviceEndpoints ?? {}).length > 0) {
    placed[AWS_SERVICE_ENDPOINTS_ENV_VAR] = JSON.stringify(placement.serviceEndpoints);
  }
  return placed;
};

export const FlociFunctionProvider = () =>
  makeDevWatchProvider<Function, FunctionProps, Function["Attributes"]>(
    Function,
    flociProvidersUrl(),
    {
      liveProvider: () =>
        currentAwsSessionConfig.pipe(
          Effect.map(({ local }) =>
            FunctionProvider({
              transformEnvironment: (environment) =>
                placeLocalLambdaEnvironment(environment, local?.lambda),
            }),
          ),
          Layer.unwrap,
        ),
      // A FRESH `Assets` instance: its cached bucket lookup must resolve
      // against the emulator (auto-bootstrapped there) and can never share a
      // cache with the live arm's instance.
      services: AssetsLive,
      // The restart surface of the watch loop: everything that changes WHAT
      // the watcher builds or WHERE it uploads. `build` may carry plugin
      // closures, which degrade to stable placeholders under canonical
      // hashing.
      watchConfigOf: (news, attrs) =>
        isFunctionImageProps(news)
          ? {
              functionName: attrs.functionName,
              image: news.image,
              architecture: news.architecture,
            }
          : {
              functionName: attrs.functionName,
              main: news.main,
              handler: news.handler,
              bundle: news.bundle,
              isExternal: news.isExternal,
              runtime: news.runtime,
              architecture: news.architecture,
              uploadSourceMap: news.uploadSourceMap,
              build: news.build,
            },
      // Mirrors the live diff's replacement rules.
      replaceOn: ({ olds, news, output }) =>
        Effect.sync(() => {
          const newFunctionName = news.functionName ?? output.functionName;
          if (output.functionName !== newFunctionName) {
            return { action: "replace" as const };
          }
          if (isFunctionImageProps(olds) !== isFunctionImageProps(news)) {
            return {
              action: "replace" as const,
              deleteFirst: news.functionName !== undefined,
            };
          }
          if (
            !isFunctionImageProps(olds) &&
            !isFunctionImageProps(news) &&
            !!olds.durableConfig !== !!news.durableConfig
          ) {
            return {
              action: "replace" as const,
              deleteFirst: news.functionName !== undefined,
            };
          }
          if (olds.alias !== news.alias) {
            // As in the live diff: consumers move to (or off) the alias, whose
            // ARN is not known until reconcile publishes and creates it. A
            // bare update would keep the static `qualifiedArn` stable, and
            // event source mappings would stay on the old target.
            return {
              action: "update" as const,
              stables: ["functionArn", "functionName", "roleName"],
            };
          }
          return undefined;
        }),
      normalizeProps: (props) =>
        isFunctionImageProps(props)
          ? props
          : {
              ...props,
              layers: (props.layers ?? []).map(layerVersionArnOf),
            },
      resume,
      forget: (props, previous) => {
        // A create has no attributes yet, but may reuse the name of a deleted function.
        const functionName = previous?.functionName ?? props.functionName;
        return functionName === undefined
          ? Effect.void
          : AlchemyContext.pipe(
              Effect.flatMap(({ dotAlchemy }) => removeBuildRecord(dotAlchemy, functionName)),
            );
      },
      // Floci validates the Handler FILE against the package at
      // CreateFunction (AWS defers that to first invoke). The precreate 503
      // stub ships a single `index.*` module, so a `bundle: false` /
      // custom-handler props set (`handler.handler`) would be rejected — pin
      // the stub's handler-affecting props to the stub's own shape;
      // `reconcile` applies the real Handler together with the real package.
      transformPrecreateNews: (news) =>
        isFunctionImageProps(news)
          ? news
          : {
              ...news,
              bundle: undefined,
              isExternal: undefined,
              handler: undefined,
            },
      startWatch: (ctx) =>
        Effect.gen(function* () {
          const props = ctx.news;
          if (isFunctionImageProps(props)) {
            // Image functions are converged by the delegated live provider.
            // There is no ZIP module graph to watch or hot-swap. Park instead
            // of returning: a watch loop that ends counts as dead.
            return yield* Effect.never;
          }
          const functionName = ctx.attrs.functionName;
          const bundler = yield* makeFunctionBundler;
          const assets = yield* Assets;
          const { dotAlchemy } = yield* AlchemyContext;
          const placement = yield* placementDigest;
          // What is in service, unknown while a swap is under way or after one failed.
          let lastHash: string | undefined = ctx.attrs.code?.hash;
          let codeSha256 = ctx.attrs.codeSha256;
          let reconciledAttrs = ctx.attrs;
          // The attributes object that was current when the watch loop
          // last pointed the function at the stable dev key. Every
          // engine-driven reconcile (a binding added, an env var changed,
          // …) re-uploads the bundle to a content-addressed key and
          // re-points the function THERE, silently detaching it from the
          // dev key: floci's reactive S3 sync only follows the key the
          // function is enrolled at, so every later PutObject would be
          // ignored and hot swap would be dead until the next engine
          // update. The skeleton hands the watcher a fresh attrs object per
          // reconcile, so identity (not the code hash — a source edited
          // back to its original content hashes the same) is the signal
          // that a re-point happened and the function must be re-enrolled.
          let enrolledAttrs: Function["Attributes"] | undefined;
          let startedAt = yield* Clock.currentTimeMillis;

          /** The latest build and the files it came from. */
          let built: { code: string; files: FunctionBuildRecord["files"] | undefined } | undefined;

          const observeReconcile = Effect.map(ctx.currentAttrs, (latestAttrs) => {
            if (latestAttrs !== reconciledAttrs) {
              // The engine deployed its own build since the last one seen here.
              reconciledAttrs = latestAttrs;
              lastHash = latestAttrs.code?.hash;
              codeSha256 = latestAttrs.codeSha256;
            }
            return latestAttrs;
          });

          /** Record what is in service, for a later session to {@link resume}. */
          const record = Effect.gen(function* () {
            yield* observeReconcile;
            const applied = yield* ctx.applied;
            if (
              built?.files === undefined ||
              built.code !== lastHash ||
              applied === undefined ||
              codeSha256 === undefined
            ) {
              return;
            }
            yield* writeBuildRecord(dotAlchemy, functionName, {
              version: 1,
              code: lastHash,
              codeSha256,
              applied,
              placement,
              files: built.files,
            });
          });
          // A reconcile removes the record, and unchanged sources build nothing new.
          yield* ctx.afterReconcile(record);

          // The engine only knows the version it published itself, so any later
          // update of an alias points it back at that one.
          let aliasChecks: Fiber.Fiber<void> | undefined;
          const keepAliasesPromoted = Effect.gen(function* () {
            if (aliasChecks !== undefined) yield* Fiber.interrupt(aliasChecks);
            aliasChecks = yield* ctx.withLock(promoteAliases(functionName)).pipe(
              Effect.catchCause((cause) => Effect.logWarning(`alias not updated`, cause)),
              Effect.delay("5 seconds"),
              Effect.forever,
              Effect.forkChild,
            );
          });

          const swap = Effect.fn(function* (result: FunctionBundleResult) {
            const latestAttrs = yield* observeReconcile;
            if (result.identityHash === lastHash) return;
            const { archive } = yield* result.buildArchive;
            lastHash = undefined;
            codeSha256 = undefined;
            yield* removeBuildRecord(dotAlchemy, functionName);
            const { Aliases = [] } = yield* Lambda.listAliases({ FunctionName: functionName });
            if (Aliases.length > 0) {
              // Publishing needs the new code in place, and the reactive sync
              // below deploys some time after `PutObject` returns.
              yield* Lambda.updateFunctionCode({
                FunctionName: functionName,
                ZipFile: Redacted.make(archive),
              }).pipe(retryConflict);
              enrolledAttrs = undefined;
              yield* promoteAliases(functionName);
              yield* keepAliasesPromoted;
            } else {
              const bucket = yield* assets.bucketName;
              const key = `lambda/dev/${functionName}.zip`;
              yield* s3.putObject({
                Bucket: bucket,
                Key: key,
                Body: archive,
                ContentType: "application/zip",
              });
              if (enrolledAttrs !== latestAttrs) {
                // First swap, or the engine re-pointed the function since the
                // last one: (re)point its code at the stable dev key — floci's
                // reactive S3 sync then re-extracts on every subsequent
                // PutObject with no further Lambda API calls.
                yield* Lambda.updateFunctionCode({
                  FunctionName: functionName,
                  S3Bucket: bucket,
                  S3Key: key,
                }).pipe(retryConflict);
                enrolledAttrs = latestAttrs;
              }
            }
            lastHash = result.identityHash;
            codeSha256 = createHash("sha256").update(archive).digest("base64");
            yield* Effect.logInfo(
              `code swapped in ${(yield* Clock.currentTimeMillis) - startedAt}ms`,
            );
          });
          // Locked, so a build never lands in the middle of an engine reconcile
          // that is about to deploy an older one.
          const serve = (
            result: FunctionBundleResult,
            listFiles: () => FunctionBuildRecord["files"] | undefined,
          ) =>
            ctx.withLock(
              Effect.gen(function* () {
                yield* swap(result);
                built = { code: result.identityHash, files: listFiles() };
                yield* record;
              }),
            );

          if (props.bundle === false) {
            // Prebuilt directory: no module graph to watch — fs-watch the
            // directory and re-zip it as-is (exactly like `prebuiltCode`).
            // `resume` compares the directory's own hash, so no files are listed.
            yield* ctx.withLock(
              Effect.suspend(() => {
                if (lastHash !== undefined) built = { code: lastHash, files: {} };
                return record;
              }),
            );
            const fs = yield* FileSystem.FileSystem;
            const realMain = yield* TempRoot.resolveMainPath(props.main);
            const dir = realMain.slice(0, realMain.lastIndexOf("/"));
            // Unlike Bundle.watch, fs.watch emits no initial build. Check for
            // edits made between the directory being hashed and watched.
            const changes = fs.watch(dir, { recursive: true }).pipe(Stream.debounce("200 millis"));
            const builds = ctx.resumed ? Stream.merge(changes, Stream.succeed(undefined)) : changes;
            yield* builds.pipe(
              Stream.runForEach(() =>
                Effect.gen(function* () {
                  startedAt = yield* Clock.currentTimeMillis;
                  const result = yield* bundler.prebuiltCode(realMain);
                  yield* serve(result, () => ({}));
                }).pipe(Effect.catchCause((cause) => Effect.logWarning(`code swap failed`, cause))),
              ),
            );
          } else {
            // The exact rolldown config the deploy used — incremental
            // rebuilds produce the identical artifact shape. Source map paths
            // are made stable as the deploy's are, so the first build of
            // unchanged sources hashes as the deployed code and swaps nothing:
            // a swap restarts the function under any request it is serving.
            const plan = yield* bundler.resolveBundlePlan(props);
            yield* Bundle.watch(
              plan.inputOptions,
              Bundle.withStableSourcePaths(plan.inputOptions, plan.outputOptions),
              plan.extra,
            ).pipe(
              Stream.runForEach((event) =>
                Effect.gen(function* () {
                  switch (event._tag) {
                    case "Start": {
                      startedAt = yield* Clock.currentTimeMillis;
                      return;
                    }
                    case "Error": {
                      yield* Effect.logWarning(`rebuild failed: ${event.error.message}`);
                      return;
                    }
                    case "Success": {
                      const result = yield* bundler.finishBundle(plan, event.output);
                      yield* serve(result, () => buildInputs(event.build));
                    }
                  }
                }).pipe(Effect.catchCause((cause) => Effect.logWarning(`code swap failed`, cause))),
              ),
            );
          }
        }),
    },
  );
