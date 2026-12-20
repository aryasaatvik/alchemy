import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { promisify } from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Artifacts from "../../bindings/Artifacts.ts";
import * as RuntimeServices from "../../RuntimeServices.ts";
import {
  configProvider,
  localRuntimeLayer,
  makeTempDirectory,
  startTestWorker,
} from "../helpers/runtime.ts";

const script = `export default { async fetch(request, env) {
  const {op, name = "project", token, binding = "REPOS"} = await request.json();
  const repos = env[binding];
  try {
    switch (op) {
      case "create": return Response.json(await repos.create(name));
      case "get": return Response.json(await (await repos.get(name)).info());
      case "token": return Response.json(await (await repos.get(name)).createToken("write"));
      case "revoke": return Response.json(await (await repos.get(name)).revokeToken(token));
      case "fork": return Response.json(await (await repos.get(name)).fork("copy"));
      case "read": {
        const repo = await repos.get(name);
        const file = await repo.readFile({ ref: "main", path: "file.txt" });
        return Response.json(await file.text());
      }
      case "delete": return Response.json(await repos.delete(name));
      case "import": return Response.json(await repos.import({source:{url:"file:///invalid"},target:{name}}));
    }
  } catch (error) { return Response.json({code: error.code, message: error.message}, {status: 400}); }
} };`;

const start = (bindings = [Artifacts.local("REPOS", "templates")]) =>
  Effect.gen(function* () {
    const worker = yield* startTestWorker({
      name: "artifacts-local",
      compatibilityDate: "2026-09-03",
      compatibilityFlags: [],
      modules: [{ name: "main.js", type: "ESModule", content: script }],
      bindings,
    });
    return <T>(op: string, extra = {}) =>
      worker.fetchJson<T>("/", {
        method: "POST",
        body: JSON.stringify({ op, ...extra }),
      });
  });

const exec = promisify(execFile);
const git = (cwd: string, token: string, ...args: string[]) =>
  exec("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}`,
    },
  });

const listening = (remote: string) =>
  Effect.promise(
    () =>
      new Promise<boolean>((resolve) => {
        const socket = createConnection(Number(new URL(remote).port), "127.0.0.1");
        socket.once("connect", () => {
          socket.destroy();
          resolve(true);
        });
        socket.once("error", () => resolve(false));
      }),
  );

describe("local Artifacts", () => {
  it.live("shares a namespace across bindings and isolates other namespaces", () =>
    Effect.gen(function* () {
      const request = yield* start([
        Artifacts.local("REPOS", "templates"),
        Artifacts.local("ALIAS", "templates"),
        Artifacts.local("OTHER", "other"),
      ]);
      expect(yield* request("get")).toMatchObject({ code: "NOT_FOUND" });
      const repo = yield* request<{ id: string }>("create");
      expect(repo.id).toBeTruthy();
      expect(yield* request("get", { binding: "ALIAS" })).toMatchObject({ id: repo.id });
      expect(yield* request("create")).toMatchObject({ code: "ALREADY_EXISTS" });
      expect(yield* request("get", { binding: "OTHER" })).toMatchObject({ code: "NOT_FOUND" });
      expect(yield* request("import", { name: "bad" })).toMatchObject({ code: "INVALID_INPUT" });
      expect(yield* request("delete")).toBe(true);
      expect(yield* request("get", { binding: "ALIAS" })).toMatchObject({ code: "NOT_FOUND" });
    }).pipe(Effect.scoped, Effect.provide(localRuntimeLayer)),
  );

  it.live(
    "reopens the Git history and tokens on disk and releases the listener on shutdown",
    () =>
      Effect.gen(function* () {
        const directory = yield* makeTempDirectory();
        const cwd = yield* makeTempDirectory();
        const layer = RuntimeServices.layerRuntime({
          api: { accountId: Effect.die("Unexpected Cloudflare account lookup") },
          storage: { directory },
        }).pipe(
          Layer.provide(configProvider()),
          Layer.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
        );
        const { repo, token } = yield* Effect.gen(function* () {
          const request = yield* start();
          const repo = yield* request<{ id: string; remote: string }>("create");
          expect(repo.remote).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/git\/templates\/project.git$/);
          const token = yield* request<{ id: string; plaintext: string }>("token");
          yield* Effect.promise(async () => {
            const run = (...args: string[]) => git(cwd, token.plaintext, ...args);
            await run("init", "--initial-branch=main");
            await writeFile(`${cwd}/file.txt`, "hello");
            await run("add", "file.txt");
            await run(
              "-c",
              "user.name=Test",
              "-c",
              "user.email=test@example.test",
              "commit",
              "-m",
              "first",
            );
            await run("push", repo.remote, "main");
          });
          yield* request("fork");
          expect(yield* request("read", { name: "copy" })).toBe("hello");
          return { repo, token };
        }).pipe(Effect.scoped, Effect.provide(layer));
        expect(yield* listening(repo.remote)).toBe(false);
        yield* Effect.gen(function* () {
          const request = yield* start();
          const reopened = yield* request<{ id: string; remote: string }>("get");
          expect(reopened.id).toBe(repo.id);
          expect(yield* request("read")).toBe("hello");
          yield* Effect.promise(() =>
            git(cwd, token.plaintext, "clone", "--depth=1", reopened.remote, "clone"),
          );
          expect(yield* request("revoke", { token: token.id })).toBe(true);
          const refs = `${reopened.remote}/info/refs?service=git-upload-pack`;
          const status = yield* Effect.promise(async () => {
            const res = await fetch(refs, {
              headers: { Authorization: `Bearer ${token.plaintext}` },
            });
            await res.body?.cancel();
            return res.status;
          });
          expect(status).toBe(401);
        }).pipe(Effect.scoped, Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 60_000 },
  );
});
