import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * The framework server handler supplied by an Effect implementation of
 * `Cloudflare.Website.Vite`. Yield the service during Worker initialization
 * and use `fetch(request)` from a request handler to forward the Web request
 * with the current Worker's environment and execution context. The result
 * is an `Effect<Response>`.
 *
 * Alchemy supplies the service in the generated runtime entry. The Effect
 * module can use it without loading the framework server at plan time.
 * At runtime, the first request forwarded to the framework loads the handler
 * and the Worker isolate reuses it for subsequent requests.
 *
 * @primitive
 * @product Website
 */
export const Framework = Context.Reference<{
  readonly fetch: (request: Request) => Effect.Effect<Response>;
}>("Cloudflare.Website.Framework", {
  defaultValue: () => {
    throw new Error(
      "Website.Framework is only available to an Effect implementation of Website.Vite",
    );
  },
});

export const frameworkPlanStub = {
  fetch: () =>
    Effect.die(new Error("Website.Framework.fetch is only available in a Vite Worker request")),
};
