import { execFile } from "node:child_process";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { assertSupportedGitVersion, gitEnvironment } from "../../bindings/artifacts/GitClient.ts";
import { startGitSidecar } from "../../bindings/artifacts/GitServer.ts";
import { makeTempDirectory } from "../helpers/runtime.ts";

describe("Artifacts Git backend", () => {
  it("requires a Git version that can isolate the global config", () => {
    expect(() => assertSupportedGitVersion("git version 2.31.9")).toThrow("2.32");
    expect(() => assertSupportedGitVersion("git version 2.32.0.windows.1")).not.toThrow();
    expect(() => assertSupportedGitVersion("git version 2.50.1 (Apple Git-155)")).not.toThrow();
  });

  it("keeps host credentials and Git overrides out of subprocesses", () => {
    const env = gitEnvironment({
      HOME: "/home/host",
      PATH: "/bin",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: "private",
      GIT_SSL_NO_VERIFY: "1",
      CLOUDFLARE_API_TOKEN: "private",
    });
    expect(env).toMatchObject({
      PATH: "/bin",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    });
    expect(env.HOME).not.toBe("/home/host");
    expect(env.GIT_SSL_NO_VERIFY).toBeUndefined();
    expect(env.CLOUDFLARE_API_TOKEN).toBeUndefined();
  });

  it.live("only removes abandoned staging directories on upgrade", () =>
    Effect.gen(function* () {
      const root = yield* makeTempDirectory();
      yield* Effect.promise(async () => {
        const { stdout } = await promisify(execFile)(process.execPath, ["-p", "process.pid"]);
        const abandoned = `.artifacts-stage-${stdout.trim()}-ABCDEF`;
        const active = `.artifacts-import-${process.pid}-ABCDEF`;
        const unknown = ".artifacts-stage-ABCDEF";
        for (const name of [abandoned, active, unknown]) await mkdir(path.join(root, name));
        const server = await startGitSidecar(root);
        await server.close();
        const remaining = await readdir(root);
        expect(remaining).toContain(active);
        expect(remaining).toContain(unknown);
        expect(remaining).not.toContain(abandoned);
        await mkdir(path.join(root, "a".repeat(64)));
        await expect(startGitSidecar(root)).rejects.toThrow("Unsupported draft");
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("restricts backend requests to the namespace Worker", () =>
    Effect.gen(function* () {
      const directory = yield* makeTempDirectory();
      const server = yield* Effect.acquireRelease(
        Effect.promise(() => startGitSidecar(directory)),
        (server) => Effect.promise(() => server.close()),
      );
      const request = (secret: string) =>
        Effect.promise(async () => {
          const res = await fetch(`http://${server.address}/__local_artifacts__`, {
            method: "POST",
            headers: { "X-Local-Artifacts-Backend": secret },
            body: JSON.stringify({
              action: "create",
              name: "../outside",
              namespace: "test",
              generation: "1",
            }),
          });
          await res.body?.cancel();
          return res.status;
        });
      expect(yield* request("wrong")).toBe(403);
      expect(yield* request(server.secret)).toBe(400);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
