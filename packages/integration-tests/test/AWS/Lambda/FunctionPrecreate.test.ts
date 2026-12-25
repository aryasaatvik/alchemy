/**
 * Offline coverage for `AWS.Lambda.Function`'s precreate stub.
 *
 * Precreate runs against UNRESOLVED props: a layer built in the same deploy
 * (e.g. `layers: [managedArn, collectorConfigLayer]`) is still an Output
 * when the stub is created. These tests drive the provider against an
 * in-memory IAM + Lambda fake, so they pin the exact requests without a
 * cloud account.
 */
import { AWSEnvironment } from "@alchemy.run/aws/Environment";
import * as Lambda from "@alchemy.run/aws/Lambda";
import {
  functionLogGroupGuard,
  LambdaRolePolicyMaxBytes,
  renderFunctionPolicy,
} from "@alchemy.run/aws/Lambda/FunctionPolicy";
import { Docker } from "@alchemy.run/docker/Docker";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import { mock as mockCredentials } from "@distilled.cloud/aws/Credentials";
import * as Region from "@distilled.cloud/aws/Region";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import { noopSession } from "alchemy/Report";
import { ResourceContext } from "alchemy/ResourceContext";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";

const ACCOUNT_ID = "123456789012";
const MANAGED_LAYER =
  "arn:aws:lambda:us-east-1:901920570463:layer:aws-otel-collector-amd64-ver-0-102-1:1";

/** In-memory IAM + Lambda account served over a fake HTTP client. */
const makeCloud = (options: { failCreateFunction?: boolean; aliasVersion?: string } = {}) => {
  const roles = new Map<string, Set<string>>();
  const roleTags = new Map<string, string>();
  const functions = new Set<string>();
  const inlinePolicies = new Map<string, Map<string, string>>();
  const logGroups = new Map<string, Record<string, string>>();
  const requests: string[] = [];
  const createFunctionBodies: Array<Record<string, unknown>> = [];

  const xml = (body: string, status = 200) =>
    new Response(body, { status, headers: { "content-type": "text/xml" } });
  const iamXml = (action: string, result = "") =>
    xml(
      `<${action}Response xmlns="https://iam.amazonaws.com/doc/2010-05-08/"><${action}Result>${result}</${action}Result><ResponseMetadata><RequestId>r</RequestId></ResponseMetadata></${action}Response>`,
    );
  const roleXml = (roleName: string) =>
    `<Role><Path>/</Path><RoleName>${roleName}</RoleName><RoleId>AROATEST</RoleId><Arn>arn:aws:iam::${ACCOUNT_ID}:role/${roleName}</Arn><CreateDate>2026-01-01T00:00:00Z</CreateDate><Tags>${roleTags.get(roleName) ?? ""}</Tags></Role>`;

  const handleIam = (params: URLSearchParams) => {
    const action = params.get("Action")!;
    const roleName = params.get("RoleName") ?? "";
    const policies = roles.get(roleName);
    if (action !== "CreateRole" && policies === undefined) {
      return xml(
        `<ErrorResponse xmlns="https://iam.amazonaws.com/doc/2010-05-08/"><Error><Type>Sender</Type><Code>NoSuchEntity</Code><Message>not found</Message></Error><RequestId>r</RequestId></ErrorResponse>`,
        404,
      );
    }
    switch (action) {
      case "GetRole":
        return iamXml(action, roleXml(roleName));
      case "CreateRole":
        roles.set(roleName, new Set());
        const tags = [...params.keys()].filter((key) => /^Tags\.member\.\d+\.Key$/.test(key));
        roleTags.set(
          roleName,
          tags
            .map(
              (key) =>
                `<member><Key>${params.get(key)}</Key><Value>${params.get(key.slice(0, -3) + "Value")}</Value></member>`,
            )
            .join(""),
        );
        inlinePolicies.set(roleName, new Map());
        return iamXml(action, roleXml(roleName));
      case "GetRolePolicy": {
        const policy = inlinePolicies.get(roleName)?.get(params.get("PolicyName")!);
        return policy === undefined
          ? xml(
              `<ErrorResponse xmlns="https://iam.amazonaws.com/doc/2010-05-08/"><Error><Type>Sender</Type><Code>NoSuchEntity</Code><Message>not found</Message></Error><RequestId>r</RequestId></ErrorResponse>`,
              404,
            )
          : iamXml(action, `<PolicyDocument>${encodeURIComponent(policy)}</PolicyDocument>`);
      }
      case "PutRolePolicy":
        inlinePolicies.get(roleName)!.set(params.get("PolicyName")!, params.get("PolicyDocument")!);
        return iamXml(action);
      case "ListRolePolicies":
        return iamXml(
          action,
          `<PolicyNames>${[...inlinePolicies.get(roleName)!.keys()].map((name) => `<member>${name}</member>`).join("")}</PolicyNames><IsTruncated>false</IsTruncated>`,
        );
      case "DeleteRolePolicy":
        inlinePolicies.get(roleName)!.delete(params.get("PolicyName")!);
        return iamXml(action);
      case "AttachRolePolicy":
        policies!.add(params.get("PolicyArn")!);
        return iamXml(action);
      case "DetachRolePolicy":
        policies!.delete(params.get("PolicyArn")!);
        return iamXml(action);
      case "ListAttachedRolePolicies":
        return iamXml(
          action,
          `<AttachedPolicies>${[...policies!]
            .map(
              (arn) =>
                `<member><PolicyName>${arn.split("/").pop()}</PolicyName><PolicyArn>${arn}</PolicyArn></member>`,
            )
            .join("")}</AttachedPolicies><IsTruncated>false</IsTruncated>`,
        );
      case "DeleteRole":
        if (policies!.size !== 0 || inlinePolicies.get(roleName)!.size !== 0) {
          throw new Error(`role ${roleName} still has policies`);
        }
        roles.delete(roleName);
        inlinePolicies.delete(roleName);
        roleTags.delete(roleName);
        inlinePolicies.delete(roleName);
        return iamXml(action);
      default:
        throw new Error(`unexpected IAM action ${action}`);
    }
  };

  const lambdaJson = (status: number, body: unknown, errorType?: string) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json",
        ...(errorType ? { "x-amzn-errortype": errorType } : {}),
      },
    });

  const handleLambda = (method: string, pathname: string, body: string) => {
    if (method === "POST" && pathname === "/2015-03-31/functions") {
      const request = JSON.parse(body) as Record<string, unknown>;
      createFunctionBodies.push(request);
      if (options.failCreateFunction) {
        return lambdaJson(400, { message: "stub rejected" }, "InvalidParameterValueException");
      }
      const name = request.FunctionName as string;
      functions.add(name);
      return lambdaJson(201, {
        FunctionName: name,
        FunctionArn: `arn:aws:lambda:us-east-1:${ACCOUNT_ID}:function:${name}`,
      });
    }
    if (pathname.endsWith("/versions") && method === "POST")
      return lambdaJson(201, { Version: "7" });
    if (pathname.endsWith("/aliases/live") && method === "GET")
      return options.aliasVersion
        ? lambdaJson(200, { FunctionVersion: options.aliasVersion })
        : lambdaJson(404, {}, "ResourceNotFoundException");
    if (pathname.endsWith("/aliases/live") && method === "PUT") return lambdaJson(200, {});
    if (pathname.endsWith("/aliases") && method === "POST") return lambdaJson(201, {});
    if (pathname.endsWith("/runtime-management-config"))
      return lambdaJson(200, { UpdateRuntimeOn: "Manual", RuntimeVersionArn: "old-pin" });
    // Precreate prefers updating a function `observe` admitted; a missing
    // one falls back to create.
    const code = pathname.match(/^\/2015-03-31\/functions\/([^/]+)\/code$/);
    if (method === "PUT" && code && !functions.has(decodeURIComponent(code[1]!))) {
      return lambdaJson(404, { message: "Function not found" }, "ResourceNotFoundException");
    }
    const get = pathname.match(/^\/2015-03-31\/functions\/([^/]+)$/);
    if (method === "GET" && get) {
      return functions.has(decodeURIComponent(get[1]!))
        ? lambdaJson(200, { Configuration: {} })
        : lambdaJson(404, { message: "not found" }, "ResourceNotFoundException");
    }
    throw new Error(`unexpected Lambda request ${method} ${pathname}`);
  };

  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.hostname}${url.pathname}${url.search}`);
      const raw = request.body as { body?: Uint8Array };
      const body = new TextDecoder().decode(raw.body ?? new Uint8Array());
      const logs = () => {
        const target = request.headers["x-amz-target"];
        const input = JSON.parse(body) as {
          logGroupName: string;
          tags: Record<string, string>;
          resourceArn: string;
        };
        if (target?.endsWith(".CreateLogGroup")) logGroups.set(input.logGroupName, input.tags);
        else if (target?.endsWith(".ListTagsForResource")) {
          const name = input.resourceArn.split(":log-group:")[1]!;
          return lambdaJson(200, { tags: logGroups.get(name) });
        } else if (target?.endsWith(".DeleteLogGroup")) logGroups.delete(input.logGroupName);
        else throw new Error(`unexpected Logs operation ${target}`);
        return lambdaJson(200, {});
      };
      const response = url.hostname.startsWith("logs.")
        ? logs()
        : url.hostname.startsWith("iam.")
          ? handleIam(new URLSearchParams(body))
          : request.headers["x-amz-target"] === "AmazonSSM.DeleteParameter"
            ? lambdaJson(200, {})
            : handleLambda(request.method, url.pathname, body);
      return HttpClientResponse.fromWeb(request, response);
    }),
  );

  const layer = Layer.mergeAll(
    mockCredentials,
    Region.of("us-east-1"),
    Layer.succeed(HttpClient.HttpClient, client),
    // Zip functions never build images; any Docker call is a test bug.
    Layer.succeed(Docker, {} as Docker["Service"]),
    Layer.succeed(
      AWSEnvironment,
      Effect.succeed({
        accountId: ACCOUNT_ID,
        region: "us-east-1",
        credentials: Effect.die("offline test must not resolve credentials"),
      }),
    ),
  );

  return { roles, functions, inlinePolicies, logGroups, requests, createFunctionBodies, layer };
};

const { test } = Test.make({
  providers: Lambda.FunctionProvider().pipe(Layer.provide(makeCloud().layer)),
});

/** A layer created in the same deploy: unresolved while precreate runs. */
const collectorConfigLayer = Output.of({
  Type: "AWS.Lambda.LayerVersion",
  LogicalId: "CollectorConfig",
  FQN: "CollectorConfig",
  Namespace: undefined,
} as any) as unknown as Lambda.LayerRef;

const precreate = (
  id: string,
  cloud: ReturnType<typeof makeCloud>,
  layers: Lambda.LayerRef[] = [],
  props: Partial<Lambda.FunctionZipProps> = {},
) =>
  Effect.gen(function* () {
    const provider = yield* Provider.findProvider(Lambda.Function);
    return yield* provider.precreate!({
      id,
      fqn: id,
      instanceId: "0123456789abcdef0123456789abcdef",
      news: {
        main: "./handler.ts",
        layers,
        ...props,
      },
      bindings: [],
      session: { ...noopSession, note: () => Effect.void },
    }).pipe(
      Effect.provideService(ResourceContext, {
        logicalId: id,
        fqn: id,
        instanceId: "0123456789abcdef0123456789abcdef",
        type: Lambda.Function.Type,
      }),
      // The engine provides the stack's cloud services at the call site.
      Effect.provide(cloud.layer),
    );
  });

test.provider(
  "precreate omits Layers while a layer is still an unresolved Output",
  () =>
    Effect.gen(function* () {
      const cloud = makeCloud();
      const output = yield* precreate("LayeredStub", cloud, [MANAGED_LAYER, collectorConfigLayer]);

      expect(cloud.createFunctionBodies).toHaveLength(1);
      // Reconcile attaches the resolved layer set; the stub sends no key.
      expect(cloud.createFunctionBodies[0]).not.toHaveProperty("Layers");
      expect(cloud.functions.has(output.functionName)).toBe(true);
      expect(cloud.roles.has(output.roleName)).toBe(true);
    }),
  { tags: ["unit", "provider:aws", "provider:aws:lambda", "local"] },
);

test.provider(
  "a failed precreate releases the execution role it created",
  () =>
    Effect.gen(function* () {
      const cloud = makeCloud({ failCreateFunction: true });
      const exit = yield* Effect.exit(precreate("FailedStub", cloud));

      expect(Exit.isFailure(exit)).toBe(true);
      expect(cloud.createFunctionBodies).toHaveLength(1);
      // No function exists, so destroy's recovery `read` finds nothing and
      // drops the row — the role must not outlive the failed precreate.
      expect(cloud.functions.size).toBe(0);
      expect([...cloud.roles.keys()]).toEqual([]);
      expect(cloud.inlinePolicies.size).toBe(0);
      expect(cloud.logGroups.size).toBe(0);
    }),
  { tags: ["unit", "provider:aws", "provider:aws:lambda", "local"] },
);

test.provider(
  "a failed first reconcile releases the owned role and log group even without a stub",
  () =>
    Effect.gen(function* () {
      const cloud = makeCloud({ failCreateFunction: true });
      const provider = yield* Provider.findProvider(Lambda.Function);
      const id = "FailedCreate";
      const instanceId = "0123456789abcdef0123456789abcdef";
      const exit = yield* Effect.exit(
        provider
          .reconcile({
            id,
            fqn: id,
            instanceId,
            news: {
              main: new URL("./named-handler.ts", import.meta.url).pathname,
              isExternal: true,
              functionName: "failed-create",
            },
            olds: undefined,
            output: undefined,
            bindings: [],
            session: { ...noopSession, note: () => Effect.void },
          })
          .pipe(
            Effect.provideService(ResourceContext, {
              logicalId: id,
              fqn: id,
              instanceId,
              type: Lambda.Function.Type,
            }),
            Effect.provide(cloud.layer),
          ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("stub rejected");
      expect(cloud.createFunctionBodies).toHaveLength(1);
      expect(cloud.roles.size).toBe(0);
      expect(cloud.logGroups.size).toBe(0);
    }),
  { tags: ["unit", "provider:aws", "provider:aws:lambda", "local"] },
);

class PolicyPlanFunction extends Lambda.Function<PolicyPlanFunction>()("PolicyPlanFunction") {}

test.provider(
  "rejects an oversized resolved inline policy during a fresh plan before cloud writes",
  (stack) =>
    Effect.gen(function* () {
      const cloud = makeCloud();
      const program = PolicyPlanFunction.pipe(
        Effect.provide(
          PolicyPlanFunction.make(
            {
              main: new URL("./named-handler.ts", import.meta.url).pathname,
              functionName: "policy-plan",
            },
            Effect.gen(function* () {
              const host = yield* Lambda.Function;
              yield* host.bind`oversized`({
                policyStatements: [
                  { Effect: "Allow", Action: ["s3:GetObject"], Resource: ["x".repeat(11000)] },
                ],
              });
              return {};
            }),
          ),
        ),
      );
      const exit = yield* Effect.exit(stack.plan(program).pipe(Effect.provide(cloud.layer)));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("LambdaRolePolicyTooLarge");
      expect(cloud.roles.size).toBe(0);
      expect(cloud.requests.some((request) => request.startsWith("POST iam."))).toBe(false);
    }),
  { tags: ["unit", "provider:aws", "provider:aws:lambda", "local"] },
);

for (const source of ["prop", "binding"] as const) {
  test.provider(
    `counts resolved ${source} destination grants in the plan-time policy budget`,
    (stack) =>
      Effect.gen(function* () {
        const cloud = makeCloud();
        const functionName = "policy-destination";
        const guard = functionLogGroupGuard("us-east-1", ACCOUNT_ID, functionName);
        const grant = { Effect: "Allow" as const, Action: ["s3:GetObject"], Resource: [""] };
        const overhead = (yield* renderFunctionPolicy(functionName, [grant], guard)).sizeBytes;
        const policyStatements = [
          {
            ...grant,
            Resource: ["x".repeat(LambdaRolePolicyMaxBytes - overhead)],
          },
        ];
        const withoutDestination = yield* renderFunctionPolicy(
          functionName,
          policyStatements,
          guard,
        );
        expect(withoutDestination.sizeBytes).toBe(LambdaRolePolicyMaxBytes);
        const eventInvokeConfig = {
          destinationConfig: {
            OnFailure: { Destination: `arn:aws:sqs:us-east-1:${ACCOUNT_ID}:failures` },
          },
        };
        const program = PolicyPlanFunction.pipe(
          Effect.provide(
            PolicyPlanFunction.make(
              {
                main: new URL("./named-handler.ts", import.meta.url).pathname,
                functionName,
                eventInvokeConfig: source === "prop" ? eventInvokeConfig : undefined,
              },
              Effect.gen(function* () {
                const host = yield* Lambda.Function;
                yield* host.bind`large-policy`({ policyStatements });
                if (source === "binding") {
                  yield* host.bind`failure-destination`({ eventInvokeConfig });
                }
                return {};
              }),
            ),
          ),
        );
        const exit = yield* Effect.exit(stack.plan(program).pipe(Effect.provide(cloud.layer)));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("LambdaRolePolicyTooLarge");
        expect(cloud.requests.some((request) => request.startsWith("POST iam."))).toBe(false);
      }),
    { tags: ["unit", "provider:aws", "provider:aws:lambda", "local"] },
  );
}

test.provider(
  "validates known policy grants even when binding environment values are unresolved",
  () =>
    Effect.gen(function* () {
      const cloud = makeCloud();
      const provider = yield* Provider.findProvider(Lambda.Function);
      const exit = yield* Effect.exit(
        provider.validate!({
          id: "PolicyPendingEnv",
          fqn: "PolicyPendingEnv",
          news: { main: "./handler.ts" },
          output: undefined,
          bindings: [
            {
              sid: "known-policy",
              data: {
                env: { PENDING: collectorConfigLayer },
                policyStatements: [
                  { Effect: "Allow", Action: ["s3:GetObject"], Resource: ["x".repeat(11000)] },
                ],
              },
            },
          ],
        }).pipe(Effect.provide(cloud.layer)),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("LambdaRolePolicyTooLarge");
      expect(cloud.requests).toHaveLength(0);
    }),
  { tags: ["unit", "provider:aws", "provider:aws:lambda", "local"] },
);
for (const runtimeManagementConfig of [
  { updateRuntimeOn: "Manual", runtimeVersionArn: "new-pin" },
  { updateRuntimeOn: "Auto" },
] as const) {
  test.provider(
    `precreate pins the serving numbered version before alias creation: ${runtimeManagementConfig.updateRuntimeOn}`,
    () =>
      Effect.gen(function* () {
        const cloud = makeCloud({
          aliasVersion: runtimeManagementConfig.updateRuntimeOn === "Auto" ? "6" : undefined,
        });
        yield* precreate("PinnedAlias", cloud, [], { alias: "live", runtimeManagementConfig });
        const publish = cloud.requests.findIndex(
          (r) => r.startsWith("POST ") && r.endsWith("/versions"),
        );
        const pin = cloud.requests.findIndex(
          (r) => r.startsWith("PUT ") && r.endsWith("/runtime-management-config?Qualifier=7"),
        );
        const alias = cloud.requests.findIndex(
          (r) =>
            (r.startsWith("POST ") && r.endsWith("/aliases")) ||
            (r.startsWith("PUT ") && r.endsWith("/aliases/live")),
        );
        expect(publish).toBeGreaterThan(-1);
        expect(pin).toBeGreaterThan(publish);
        expect(alias).toBeGreaterThan(pin);
      }),
    { tags: ["unit", "local", "provider:aws:lambda"] },
  );
}
test.provider(
  "precreate validates its injected environment before creating cloud resources",
  () =>
    Effect.gen(function* () {
      const cloud = makeCloud();
      const exit = yield* Effect.exit(
        precreate("OverBudgetStub", cloud, [], { maxEnvironmentBytes: 32 }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(cloud.requests).toEqual([]);
    }),
  { tags: ["unit", "provider:aws", "provider:aws:lambda", "local"] },
);

test.provider(
  "precreate keeps timeout telemetry configuration in its final environment",
  () =>
    Effect.gen(function* () {
      const cloud = makeCloud();
      yield* precreate("TimeoutStub", cloud, [], { timeoutMargin: Duration.millis(123) });
      expect(cloud.createFunctionBodies[0]?.Environment).toMatchObject({
        Variables: { ALCHEMY_LAMBDA_TIMEOUT_GRACE_MS: "1000", ALCHEMY_AWS_ACCOUNT_ID: ACCOUNT_ID },
      });
    }),
  { tags: ["unit", "provider:aws", "provider:aws:lambda", "local"] },
);

test.provider(
  "reconcile validates the complete UTF-8 environment before mutating cloud resources",
  () =>
    Effect.gen(function* () {
      const cloud = makeCloud();
      const provider = yield* Provider.findProvider(Lambda.Function);
      const exit = yield* Effect.exit(
        provider
          .reconcile({
            id: "OverBudget",
            fqn: "OverBudget",
            instanceId: "0123456789abcdef0123456789abcdef",
            news: { main: "./handler.ts", env: { UNICODE: "नमस्ते".repeat(300) } },
            olds: undefined,
            output: undefined,
            bindings: [],
            session: { ...noopSession, note: () => Effect.void },
          })
          .pipe(Effect.provide(cloud.layer)),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(cloud.requests).toEqual([]);
    }),
  { tags: ["unit", "provider:aws", "provider:aws:lambda", "local"] },
);
