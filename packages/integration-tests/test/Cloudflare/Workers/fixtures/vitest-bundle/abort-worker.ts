import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

export default class ClientAbortWorker extends Cloudflare.Worker<ClientAbortWorker>()(
  "ClientAbortWorker",
  { main: import.meta.url },
  Effect.succeed({
    fetch: Effect.gen(function* () {
      const request = yield* Cloudflare.Request;
      if (new URL(request.url).pathname === "/pending") {
        yield* Effect.promise((signal) => fetch("https://upstream.test/", { signal }));
      }
      return HttpServerResponse.text("ready");
    }),
  }),
) {}
