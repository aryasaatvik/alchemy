import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";

export default class FailingWorker extends Cloudflare.Worker<FailingWorker>()(
  "FailingWorker",
  { main: import.meta.url },
  Effect.sync(() => {
    if (globalThis.__ALCHEMY_RUNTIME__) throw new Error("Sentry observed Effect init failure");
    return {};
  }),
) {}
