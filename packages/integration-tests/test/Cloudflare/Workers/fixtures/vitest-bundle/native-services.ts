import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class NativeServices extends Context.Service<
  NativeServices,
  { readonly build: number; readonly value: string; readonly scopes: WeakSet<object> }
>()("NativeServices") {}

let builds = 0;
export const nativeServices = Layer.effect(
  NativeServices,
  Effect.sync(() => ({ build: ++builds, value: "shared layer", scopes: new WeakSet() })),
);
