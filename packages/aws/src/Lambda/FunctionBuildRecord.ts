/**
 * What an `alchemy dev` Function is serving, and every input that decided it.
 *
 * A restarted dev session has two ways to be wrong about a Function whose
 * props did not change: redeploy code that is already running, or call the
 * Function ready while it still runs code from before an offline edit. The
 * watch loop ([FlociFunctionProvider](./FlociFunctionProvider.ts)) writes this
 * record after each build it has put in service, and the next session resumes
 * the Function only while everything in it still holds.
 *
 * Installed packages are covered by the lockfile rather than file by file. A
 * new file that shadows an existing import changes nothing recorded here; the
 * resumed watch loop's own first build picks that up.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import type * as Bundle from "alchemy/Bundle/Bundle";
import { lockfileNames } from "alchemy/Bundle/InstalledPackages";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const FunctionBuildRecord = Schema.Struct({
  version: Schema.Literal(1),
  /** The bundle's identity hash (`Function["Attributes"].code.hash`). */
  code: Schema.String,
  /** The archive's `CodeSha256`, as Lambda reports it. */
  codeSha256: Schema.String,
  /** Digest of the props and bindings of the last reconcile that finished. */
  applied: Schema.String,
  /** Digest of the session's environment placement, applied outside props. */
  placement: Schema.String,
  /** SHA-256 per absolute path; `null` for a manifest that did not exist. */
  files: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
});
export type FunctionBuildRecord = typeof FunctionBuildRecord.Type;

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(FunctionBuildRecord));

const digest = (file: string): string | null => {
  try {
    return createHash("sha256").update(fs.readFileSync(file)).digest("base64url");
  } catch {
    return null;
  }
};

/**
 * The files that decided a build, or `undefined` when one changed or went away
 * after that build started: its contents now are not the ones that were built.
 */
export const buildInputs = (
  build: Bundle.BundleWatchEvent.Build | undefined,
): FunctionBuildRecord["files"] | undefined => {
  if (build === undefined) return undefined;
  // `./schema.sql?raw` is the file `./schema.sql`.
  const modules = build.modules
    .map((id) => id.replace(/\?.*$/s, ""))
    .filter((id) => path.isAbsolute(id) && !/[\\/]node_modules[\\/]/.test(id));
  const files = new Set(modules);
  const directories = new Set<string>();
  for (const module of modules) {
    for (
      let directory = path.dirname(module);
      !directories.has(directory);
      directory = path.dirname(directory)
    ) {
      directories.add(directory);
    }
  }
  for (const directory of directories) {
    // Module resolution and transforms read these; one appearing counts too.
    files.add(path.join(directory, "package.json"));
    files.add(path.join(directory, "tsconfig.json"));
    try {
      for (const name of fs.readdirSync(directory)) {
        if (/^tsconfig\..*json$/.test(name) || lockfileNames.some((lock) => lock === name)) {
          files.add(path.join(directory, name));
        }
      }
    } catch {
      // An unreadable ancestor holds nothing the build could have read.
    }
  }
  const digests: Record<string, string | null> = {};
  for (const file of files) {
    const changedAt = fs.statSync(file, { throwIfNoEntry: false })?.ctimeMs;
    if (changedAt !== undefined && changedAt > build.startedAt) return undefined;
    digests[file] = digest(file);
  }
  return modules.length === 0 || modules.some((module) => digests[module] === null)
    ? undefined
    : digests;
};

const recordPath = (dotAlchemy: string, functionName: string) =>
  path.join(dotAlchemy, "floci", "functions", `${functionName}.json`);

export const readBuildRecord = (dotAlchemy: string, functionName: string) =>
  Effect.sync(() => {
    try {
      return decode(fs.readFileSync(recordPath(dotAlchemy, functionName), "utf8"));
    } catch {
      return decode(undefined);
    }
  });

export const writeBuildRecord = (
  dotAlchemy: string,
  functionName: string,
  record: FunctionBuildRecord,
) =>
  Effect.sync(() => {
    const file = recordPath(dotAlchemy, functionName);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(record));
    fs.renameSync(temporary, file);
  });

/** Call before changing the Function, so an interrupted change leaves nothing to resume from. */
export const removeBuildRecord = (dotAlchemy: string, functionName: string) =>
  Effect.sync(() => fs.rmSync(recordPath(dotAlchemy, functionName), { force: true }));

/** Whether every recorded input still has the contents that were built. */
export const inputsUnchanged = (record: FunctionBuildRecord) =>
  Effect.sync(() =>
    Object.entries(record.files).every(([file, expected]) => digest(file) === expected),
  );
