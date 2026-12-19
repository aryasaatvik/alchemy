import * as Cloudflare from "@alchemy.run/cloudflare";
import type { DurableObjectStub } from "@alchemy.run/cloudflare/Workers/DurableObject";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

type Assert<T extends true> = T;
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type RequirementsOf<T> = T extends Effect.Effect<infer _A, infer _E, infer R> ? R : never;

/** What callers see: no method requires anything. */
interface LedgerShape {
  readonly add: (amount: number) => Effect.Effect<number>;
  readonly total: Effect.Effect<number>;
  readonly entries: () => Stream.Stream<number>;
}

class Ledger extends Cloudflare.DurableObject<Ledger, LedgerShape>()("Ledger") {}

class Unprovided extends Context.Service<Unprovided, { readonly value: number }>()(
  "durable-object-make/types/Unprovided",
) {}

// The implementation uses what the host gives every call (the runtime
// context, the instance's state, the call's scope) without providing it.
export const LedgerLive = Ledger.make(
  Effect.gen(function* () {
    return Effect.gen(function* () {
      return {
        add: (amount: number) =>
          Effect.gen(function* () {
            yield* RuntimeContext;
            yield* Effect.addFinalizer(() => Effect.void);
            return amount;
          }),
        total: Effect.map(Cloudflare.DurableObjectState, () => 0),
        entries: () => Stream.fromEffect(Effect.map(RuntimeContext, () => 1)),
      };
    });
  }),
);

// Anything else the methods require is still the implementation's to provide.
export const UnprovidedLive = Ledger.make(
  // @ts-expect-error `Unprovided` is not something the host gives a call.
  Effect.gen(function* () {
    return Effect.gen(function* () {
      return {
        add: (amount: number) =>
          Effect.gen(function* () {
            const { value } = yield* Unprovided;
            return value + amount;
          }),
        total: Effect.succeed(0),
        entries: () => Stream.make(1),
      };
    });
  }),
);

// Callers and stubs keep the declared shape.
type LedgerStub = DurableObjectStub<Ledger>;
type _AddRequiresNothing = Assert<Equal<RequirementsOf<ReturnType<LedgerStub["add"]>>, never>>;
type _TotalRequiresNothing = Assert<Equal<RequirementsOf<LedgerStub["total"]>, never>>;
