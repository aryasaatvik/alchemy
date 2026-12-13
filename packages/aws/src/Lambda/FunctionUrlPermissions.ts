import * as Lambda from "@distilled.cloud/aws/lambda";
import { deepEqual } from "alchemy/Diff";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

const grants = [
  {
    request: {
      StatementId: "FunctionURLAllowPublicAccess",
      Action: "lambda:InvokeFunctionUrl",
      FunctionUrlAuthType: "NONE",
    },
    condition: { StringEquals: { "lambda:FunctionUrlAuthType": "NONE" } },
  },
  {
    request: {
      StatementId: "FunctionURLAllowPublicInvoke",
      Action: "lambda:InvokeFunction",
      InvokedViaFunctionUrl: true,
    },
    condition: { Bool: { "lambda:InvokedViaFunctionUrl": "true" } },
  },
] as const;

// Both statements mutate the same policy. Re-read after a conflict instead of
// assuming that a duplicate SID means the existing grant must be removed.
export const reconcileFunctionUrlPermissions = Effect.fn(function* (
  FunctionName: string,
  Qualifier: string | undefined,
  publicArn: string | undefined,
) {
  const target = { FunctionName, Qualifier };
  for (const { request, condition } of grants) {
    yield* Effect.gen(function* () {
      const policy = yield* Lambda.getPolicy(target).pipe(
        Effect.catchTag("ResourceNotFoundException", () => Effect.succeed(undefined)),
      );
      const statements: { Sid: string }[] = policy?.Policy
        ? JSON.parse(policy.Policy).Statement
        : [];
      const current = statements.find((statement) => statement.Sid === request.StatementId);
      if (current) {
        if (
          publicArn &&
          deepEqual(current, {
            Sid: request.StatementId,
            Effect: "Allow",
            Principal: "*",
            Action: request.Action,
            Resource: publicArn,
            Condition: condition,
          })
        )
          return;
        yield* Lambda.removePermission({
          ...target,
          StatementId: request.StatementId,
          RevisionId: policy?.RevisionId,
        }).pipe(Effect.catchTag("ResourceNotFoundException", () => Effect.void));
      }
      if (publicArn) {
        yield* Lambda.addPermission({ ...target, ...request, Principal: "*" });
      }
    }).pipe(
      Effect.retry({
        while: (error) =>
          error._tag === "ResourceConflictException" ||
          error._tag === "PreconditionFailedException" ||
          error._tag === "TooManyRequestsException",
        schedule: Schedule.max([Schedule.exponential(100), Schedule.recurs(6)]),
      }),
    );
  }
});
