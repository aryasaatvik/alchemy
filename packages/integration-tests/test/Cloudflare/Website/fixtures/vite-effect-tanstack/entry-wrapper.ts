import type { WorkerEntryWrapper } from "@alchemy.run/cloudflare";

const wrap: WorkerEntryWrapper = (Worker) =>
  new Proxy(Worker, {
    construct(target, [ctx, env]) {
      const instance = new target(ctx, env);
      const fetch = instance.fetch;
      if (fetch === undefined) throw new Error("Expected a Worker fetch handler");
      Object.defineProperty(instance, "fetch", {
        async value(request: Request) {
          try {
            const response: Response = await fetch.call(instance, request);
            const wrapped = new Response(response.body, response);
            wrapped.headers.set("x-entry-wrapper", "active");
            return wrapped;
          } catch (error) {
            return new Response(String(error), { status: 599 });
          }
        },
      });
      return instance;
    },
  });

export default wrap;
