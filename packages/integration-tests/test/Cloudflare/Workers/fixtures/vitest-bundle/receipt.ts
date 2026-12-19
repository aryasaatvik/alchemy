import * as Cloudflare from "@alchemy.run/cloudflare";
import type { RuntimeContext } from "alchemy";
import * as Effect from "effect/Effect";

declare const __RECEIPT_CLASS__: string;

export class Receipt extends Cloudflare.DurableObject<
  Receipt,
  { read: () => Effect.Effect<string, never, RuntimeContext> }
>()("Receipt", {
  className: typeof __RECEIPT_CLASS__ === "string" ? __RECEIPT_CLASS__ : "ReceiptClass",
}) {}

export const ReceiptLive = Receipt.make(
  Effect.gen(function* () {
    const migrations = yield* Cloudflare.SqlMigrations(
      "./test/Cloudflare/Workers/fixtures/vitest-bundle/migrations",
    );
    return Effect.gen(function* () {
      const state = yield* Cloudflare.DurableObjectState;
      yield* migrations.apply().pipe(Effect.orDie);
      return {
        read: () =>
          state.storage.sql.exec<{ value: string }>("SELECT value FROM receipts").pipe(
            Effect.flatMap((cursor) => cursor.one()),
            Effect.map(({ value }) => value),
          ),
      };
    });
  }),
);
