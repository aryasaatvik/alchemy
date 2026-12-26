import { describe, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { Action } from "@/Action.ts";
import { isResolved } from "@/Diff.ts";
import * as ProviderLayer from "@/Local/ProviderLayer.ts";
import * as Output from "@/Output.ts";
import * as Provider from "@/Provider.ts";
import type { ProviderMode } from "@/ProviderMode.ts";
import { Resource } from "@/Resource";
import { Stack } from "@/Stack";
import { State, type ResourceState } from "@/State";
import { inDev, TestLayers, TestResource } from "./test.resources.ts";

/** A stand-in for a dev server: every new session starts it again. */
interface Server extends Resource<
  "Test.Server",
  { url: string; session: number; upstreams?: Record<string, string> },
  { url: string; upstreams: Record<string, string> }
> {}
const Server = Resource<Server>("Test.Server");

interface Run {
  /** `id` and the upstream values each reconcile was given, in order. */
  readonly calls: { id: string; upstreams: Record<string, string> }[];
  readonly before?: (id: string) => Effect.Effect<void, Error>;
}
// The provider layer is built once, so each test hands its run over by stack.
const runs = new Map<string, Run>();

const server = (mode: ProviderMode) =>
  Provider.effect(
    Server,
    Effect.succeed({
      updatesTogether: true,
      list: () => Effect.succeed([]),
      diff: Effect.fn(function* ({ news, olds }) {
        if (!isResolved(news)) return undefined;
        return JSON.stringify(news) === JSON.stringify(olds)
          ? { action: "noop" as const }
          : { action: "update" as const };
      }),
      reconcile: Effect.fn(function* ({ id, news }) {
        const run = runs.get((yield* Stack).name);
        const upstreams = news.upstreams ?? {};
        run?.calls.push({ id, upstreams });
        yield* run?.before?.(id) ?? Effect.void;
        return { url: news.url, upstreams };
      }),
      delete: () => Effect.void,
      mode,
    }),
  );

const { test } = Test.make({
  providers: Layer.mergeAll(
    TestLayers(),
    ProviderLayer.dual(Server, { live: () => server("live"), local: () => server("local") }),
  ),
});

const chain = (session: number, apiUrl: string) =>
  Effect.gen(function* () {
    const api = yield* Server("Api", { session, url: apiUrl });
    const agents = yield* Server("Agents", {
      session,
      url: "agents",
      upstreams: { api: api.url },
    });
    const web = yield* Server("Web", {
      session,
      url: "web",
      upstreams: { api: api.url, agents: agents.url },
    });
    return { web: web.upstreams };
  });

const record = (stackName: string, before?: Run["before"]): Run => {
  const run: Run = { calls: [], before };
  runs.set(stackName, run);
  return run;
};

const stored = Effect.fn(function* (fqn: string) {
  const state = yield* yield* State;
  const { name, stage } = yield* Stack;
  return (yield* state.get({ stack: name, stage, fqn })) as ResourceState | undefined;
});

describe("local updates together", { tags: ["unit", "local"] }, () => {
  test.provider("dependents start while their upstream is still updating", (stack) =>
    Effect.gen(function* () {
      yield* inDev(stack.deploy(chain(1, "api")));

      const webStarted = yield* Deferred.make<void>();
      // The first upstream finishes only once the last dependent has started.
      const run = record(stack.name, (id) =>
        id === "Api"
          ? Deferred.await(webStarted)
          : id === "Web"
            ? Effect.asVoid(Deferred.succeed(webStarted, undefined))
            : Effect.void,
      );
      const output = yield* inDev(stack.deploy(chain(2, "api"))).pipe(Effect.timeout("10 seconds"));

      expect(output.web).toEqual({ api: "api", agents: "agents" });
      // Nothing moved, so nobody runs twice.
      expect(run.calls.map(({ id }) => id).sort()).toEqual(["Agents", "Api", "Web"]);
      yield* stack.destroy();
    }),
  );

  test.provider("a dependent runs again when its upstream's output moved", (stack) =>
    Effect.gen(function* () {
      yield* inDev(stack.deploy(chain(1, "api")));
      const run = record(stack.name);
      const output = yield* inDev(stack.deploy(chain(2, "api-moved")));

      expect(output.web).toEqual({ api: "api-moved", agents: "agents" });
      for (const id of ["Agents", "Web"]) {
        const seen = run.calls.filter((call) => call.id === id);
        expect(seen.at(-1)?.upstreams.api).toBe("api-moved");
        expect((yield* stored(id))?.attr).toMatchObject({ upstreams: { api: "api-moved" } });
      }
      expect(run.calls.filter(({ id }) => id === "Api")).toHaveLength(1);
      yield* stack.destroy();
    }),
  );

  test.provider("a dependent that did not opt in still waits for the whole chain", (stack) =>
    Effect.gen(function* () {
      const ran: string[] = [];
      const Publish = Action("Publish", ({ web }: { web: string; session: number }) =>
        Effect.sync(() => {
          ran.push(web);
          return {};
        }),
      );
      const program = (session: number) =>
        Effect.gen(function* () {
          const api = yield* Server("Api", { session, url: "api" });
          const web = yield* Server("Web", { session, url: "web", upstreams: { api: api.url } });
          yield* Publish({ web: web.url, session });
        });
      yield* inDev(stack.deploy(program(1)));
      ran.length = 0;

      const webDone = yield* Deferred.make<void>();
      record(stack.name, (id) =>
        id === "Web"
          ? Effect.asVoid(Deferred.succeed(webDone, undefined))
          : Deferred.await(webDone).pipe(
              Effect.andThen(Effect.sleep("50 millis")),
              Effect.andThen(Effect.sync(() => ran.push("api finished"))),
            ),
      );
      yield* inDev(stack.deploy(program(2)));
      expect(ran).toEqual(["api finished", "web"]);

      // Nor does it run when the start of the chain failed.
      ran.length = 0;
      record(stack.name, (id) =>
        id === "Api" ? Effect.fail(new Error("api did not start")) : Effect.void,
      );
      expect(Exit.isFailure(yield* Effect.exit(inDev(stack.deploy(program(3)))))).toBe(true);
      expect(ran).toEqual([]);
      expect((yield* stored("Web"))?.status).toBe("updating");
      yield* stack.destroy();
    }),
  );

  test.provider("still waits for upstreams that do not opt in", (stack) =>
    Effect.gen(function* () {
      const program = (session: number, value: string) =>
        Effect.gen(function* () {
          const database = yield* TestResource("Database", { string: value });
          yield* Server("Api", { session, url: "api", upstreams: { database: database.string } });
        });
      yield* inDev(stack.deploy(program(1, "v1")));
      const run = record(stack.name);
      yield* inDev(stack.deploy(program(2, "v2")));
      expect(run.calls).toEqual([{ id: "Api", upstreams: { database: "v2" } }]);
      yield* stack.destroy();
    }),
  );

  test.provider("a failed upstream fails the apply, and the next one recovers", (stack) =>
    Effect.gen(function* () {
      yield* inDev(stack.deploy(chain(1, "api")));
      record(stack.name, (id) =>
        id === "Api" ? Effect.fail(new Error("api did not start")) : Effect.void,
      );
      expect(Exit.isFailure(yield* Effect.exit(inDev(stack.deploy(chain(2, "moved")))))).toBe(true);
      expect((yield* stored("Api"))?.status).toBe("updating");

      record(stack.name);
      const output = yield* inDev(stack.deploy(chain(2, "moved")));
      expect(output.web).toEqual({ api: "moved", agents: "agents" });
      yield* stack.destroy();
    }),
  );

  test.provider("a dependent that cannot run on its upstream's last output waits for it", (stack) =>
    Effect.gen(function* () {
      // `port` is new in the second session: neither reading nor starting
      // on the output of the first one can work.
      const program = (session: number, url: string) =>
        Effect.gen(function* () {
          const api = yield* Server("Api", { session, url });
          yield* Server("Web", {
            session,
            url: "web",
            upstreams:
              session === 1
                ? {}
                : { port: api.url.pipe(Output.map((value) => value.match(/:(\d+)/)![1]!)) },
          });
          yield* Server("Agents", { session, url: "agents", upstreams: { api: api.url } });
        });
      yield* inDev(stack.deploy(program(1, "api")));
      const run = record(stack.name, (id) => {
        const call = run.calls.findLast((made) => made.id === id)!;
        return id === "Agents" && call.upstreams.api === "api"
          ? Effect.fail(new Error("no port"))
          : Effect.void;
      });
      yield* inDev(stack.deploy(program(2, "api:80")));
      expect((yield* stored("Web"))?.attr).toMatchObject({ upstreams: { port: "80" } });
      expect((yield* stored("Agents"))?.attr).toMatchObject({ upstreams: { api: "api:80" } });

      // Nor may it need the upstream to be up already, with nothing new to read.
      let apiUp = false;
      record(stack.name, (id) =>
        id === "Api"
          ? Effect.sync(() => {
              apiUp = true;
            }).pipe(Effect.delay("50 millis"))
          : apiUp
            ? Effect.void
            : Effect.fail(new Error("connection refused")),
      );
      yield* inDev(stack.deploy(program(3, "api:80")));

      // Once its upstreams are done, a failure is final.
      const failing = record(stack.name, (id) =>
        id === "Agents" ? Effect.fail(new Error("agents did not start")) : Effect.void,
      );
      const exit = yield* Effect.exit(inDev(stack.deploy(program(4, "api:80"))));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failing.calls.filter(({ id }) => id === "Agents")).toHaveLength(2);
      record(stack.name);
      yield* stack.destroy();
    }),
  );

  test.provider("a deploy keeps its order", (stack) =>
    Effect.gen(function* () {
      yield* stack.deploy(chain(1, "api"));
      const run = record(stack.name);
      yield* stack.deploy(chain(2, "api-moved"));
      expect(run.calls).toEqual([
        { id: "Api", upstreams: {} },
        { id: "Agents", upstreams: { api: "api-moved" } },
        { id: "Web", upstreams: { api: "api-moved", agents: "agents" } },
      ]);
      yield* stack.destroy();
    }),
  );
});
