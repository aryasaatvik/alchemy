import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";

const init = Effect.sync(() => {
  if (globalThis.__ALCHEMY_RUNTIME__) throw new Error("entry wrapper bootstrap failure");
  return {};
});

export default class FailingViteWorker extends Cloudflare.Website.Vite<FailingViteWorker>()(
  "FailingViteWorker",
  {
    main: import.meta.url,
    rootDir: import.meta.dirname,
    entryWrapper: "./entry-wrapper",
    dev: { port: 0 },
  },
  init,
) {}
