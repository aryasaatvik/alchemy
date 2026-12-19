import { expect, test } from "bun:test";
import { Credentials } from "@distilled.cloud/aws/Credentials";
import { Endpoint } from "@distilled.cloud/aws/Endpoint";
import { Region } from "@distilled.cloud/aws/Region";
import { Effect, Redacted } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { reconcileFunctionUrlPermissions } from "../../src/Lambda/FunctionUrlPermissions.ts";

const arn = "arn:aws:lambda:us-east-1:123456789012:function:example:live";
const access = {
  Sid: "FunctionURLAllowPublicAccess",
  Effect: "Allow",
  Principal: "*",
  Resource: arn,
  Action: "lambda:InvokeFunctionUrl",
  Condition: { StringEquals: { "lambda:FunctionUrlAuthType": "NONE" } },
};
const invoke = {
  ...access,
  Sid: "FunctionURLAllowPublicInvoke",
  Action: "lambda:InvokeFunction",
  Condition: { Bool: { "lambda:InvokedViaFunctionUrl": "true" } },
};

function fixture(
  statements: { Sid: string; Condition?: unknown; Resource?: string }[],
  conflict = false,
) {
  const writes: string[] = [];
  const http = HttpClient.make((req, url) =>
    Effect.gen(function* () {
      expect(url.searchParams.get("Qualifier")).toBe("live");
      let response: Response;
      if (req.method === "GET") {
        response = Response.json({
          Policy: JSON.stringify({ Statement: statements }),
          RevisionId: "r1",
        });
      } else if (req.method === "DELETE") {
        const id = url.pathname.split("/").at(-1)!;
        expect(url.searchParams.get("RevisionId")).toBe("r1");
        writes.push("remove " + id);
        statements = statements.filter((s) => s.Sid !== id);
        response = new Response(null, { status: 204 });
      } else {
        if (req.body._tag !== "Uint8Array") throw Error("missing payload");
        const data = JSON.parse(new TextDecoder().decode(req.body.body));
        const expected = data.StatementId === access.Sid ? access : invoke;
        expect(data.Action).toBe(expected.Action);
        expect(data.Principal).toBe("*");
        if (expected === access) expect(data.FunctionUrlAuthType).toBe("NONE");
        else expect(data.InvokedViaFunctionUrl).toBe(true);
        writes.push("add " + data.StatementId);
        statements.push(expected);
        response = conflict
          ? Response.json(
              { message: "concurrent writer" },
              { status: 409, headers: { "x-amzn-errortype": "ResourceConflictException" } },
            )
          : Response.json({ Statement: JSON.stringify(expected) }, { status: 201 });
        conflict = false;
      }
      return HttpClientResponse.fromWeb(req, response);
    }),
  );
  const run = (isPublic = true) =>
    Effect.runPromise(
      reconcileFunctionUrlPermissions("example", "live", isPublic ? arn : undefined).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(Endpoint, Effect.succeed("https://lambda.test")),
        Effect.provideService(Region, Effect.succeed("us-east-1")),
        Effect.provideService(
          Credentials,
          Effect.succeed({
            accessKeyId: Redacted.make("test"),
            secretAccessKey: Redacted.make("test"),
            sessionToken: undefined,
            region: "us-east-1",
          }),
        ),
      ),
    );
  return { run, writes };
}
test("repairs only a missing URL grant and converges without rewriting", async () => {
  const f = fixture([invoke]);
  await f.run();
  await f.run();
  expect(f.writes).toEqual(["add " + access.Sid]);
});
test("replaces drift, preserves unrelated grants and revokes both grants in order", async () => {
  const f = fixture([{ ...invoke, Condition: {} }, access, { Sid: "unrelated" }]);
  await f.run();
  await f.run(false);
  expect(f.writes).toEqual([
    "remove " + invoke.Sid,
    "add " + invoke.Sid,
    "remove " + access.Sid,
    "remove " + invoke.Sid,
  ]);
});
test("repairs a grant whose ARN targets a different alias", async () => {
  const f = fixture([{ ...access, Resource: arn.replace(":live", ":old") }, invoke]);
  await f.run();
  await f.run();
  expect(f.writes).toEqual(["remove " + access.Sid, "add " + access.Sid]);
});
test("observes a concurrent grant after conflict without removing it", async () => {
  const f = fixture([], true);
  await f.run();
  expect(f.writes).toEqual(["add " + access.Sid, "add " + invoke.Sid]);
});
