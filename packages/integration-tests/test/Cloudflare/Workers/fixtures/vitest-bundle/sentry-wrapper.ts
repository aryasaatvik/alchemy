import type { WorkerEntryWrapper } from "@alchemy.run/cloudflare";
import { withSentry } from "@sentry/cloudflare";
import type {} from "./sentry-receipts.ts";

const wrap: WorkerEntryWrapper = (worker) =>
  withSentry(
    () => ({
      dsn: "https://public@example.invalid/1",
      transport: () => ({
        send: async (envelope) => {
          (globalThis.entryWrapperEvents ??= []).push(envelope);
          return {};
        },
        flush: async () => true,
      }),
    }),
    worker,
  );

export default wrap;
