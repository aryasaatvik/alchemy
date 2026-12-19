import { describe, expect, it } from "@alchemy.run/test";
import type * as cf from "@cloudflare/workers-types";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpEffect from "effect/http/HttpEffect";
import { HttpServerError, RouteNotFound } from "effect/http/HttpServerError";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as Http from "@/Http.ts";
import { makeRequestEffect } from "@/Workers/Workerd/HttpServer.ts";

const request = (signal?: AbortSignal) =>
  new Request("https://worker.test/", { signal }) as unknown as cf.Request;

const handle = (
  request: cf.Request,
  handler: Http.HttpEffect,
  waitUntil: (promise: Promise<unknown>) => void = () => {},
): Effect.Effect<Response> =>
  makeRequestEffect(request, handler, { waitUntil } as cf.ExecutionContext);

describe("workerd HTTP request adapter", { tags: ["unit"] }, () => {
  it.effect("returns a native 499 without dispatching a pre-aborted request", () =>
    Effect.gen(function* () {
      let dispatched = false;
      const response = yield* handle(
        request(AbortSignal.abort()),
        Effect.sync(() => {
          dispatched = true;
          return HttpServerResponse.empty();
        }),
      );
      expect(response).toBeInstanceOf(Response);
      expect(response.status).toBe(499);
      expect(dispatched).toBe(false);
    }),
  );

  it.effect("interrupts a pending route, finalizes it and returns the delivered 499", () =>
    Effect.gen(function* () {
      const controller = new AbortController();
      const started = Promise.withResolvers<AbortSignal>();
      const background: Promise<unknown>[] = [];
      let finalized = false;
      const route = Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            finalized = true;
          }),
        );
        yield* HttpEffect.appendPreResponseHandler((_, response) =>
          Effect.succeed(HttpServerResponse.setHeader(response, "x-delivered", "yes")),
        );
        return yield* Effect.promise<never>((signal) => {
          started.resolve(signal);
          return new Promise(() => {});
        });
      });
      const fiber = yield* handle(request(controller.signal), route, (promise) => {
        background.push(promise);
      }).pipe(Effect.forkChild);
      const signal = yield* Effect.promise(() => started.promise);
      expect(signal.aborted).toBe(false);
      controller.abort();

      const response = yield* Fiber.join(fiber);
      expect(response).toBeInstanceOf(Response);
      expect(response.status).toBe(499);
      expect(response.headers.get("x-delivered")).toBe("yes");
      expect(signal.aborted).toBe(true);
      expect(finalized).toBe(true);
      expect(background).toHaveLength(1);
      yield* Effect.promise(() => Promise.all(background));
    }),
  );

  it.effect("preserves successful responses and typed HTTP failures", () =>
    Effect.gen(function* () {
      const success = yield* handle(request(), Effect.succeed(HttpServerResponse.text("ok")));
      expect(success.status).toBe(200);
      expect(yield* Effect.promise(() => success.text())).toBe("ok");

      const missing = yield* handle(
        request(),
        Effect.flatMap(HttpServerRequest, (request) =>
          Effect.fail(new HttpServerError({ reason: new RouteNotFound({ request }) })),
        ),
      );
      expect(missing.status).toBe(404);
    }),
  );

  it.effect("preserves the route defect response and rejects response preparation defects", () =>
    Effect.gen(function* () {
      const defect = new Error("unexpected defect");
      const response = yield* handle(request(), Effect.die(defect));
      expect(response.status).toBe(500);

      const brokenResponse = Effect.gen(function* () {
        yield* HttpEffect.appendPreResponseHandler(() => Effect.die(defect));
        return HttpServerResponse.text("ok");
      });
      const exit = yield* Effect.exit(handle(request(), brokenResponse));
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(exit.cause.reasons).toEqual([expect.objectContaining({ defect })]);
      }
    }),
  );
});
