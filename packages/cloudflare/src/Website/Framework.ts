import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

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
