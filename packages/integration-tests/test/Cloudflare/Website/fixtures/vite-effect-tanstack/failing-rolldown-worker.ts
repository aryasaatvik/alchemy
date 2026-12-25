import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";

export default class FailingRolldownWorker extends Cloudflare.Worker<FailingRolldownWorker>()(
  "FailingRolldownWorker",
  {
    main: import.meta.url,
    entryWrapper: "./test/Cloudflare/Website/fixtures/vite-effect-tanstack/entry-wrapper",
    dev: { port: 0 },
  },
  Effect.sync(() => {
    if (globalThis.__ALCHEMY_RUNTIME__) throw new Error("entry wrapper bootstrap failure");
    return {};
  }),
) {}
