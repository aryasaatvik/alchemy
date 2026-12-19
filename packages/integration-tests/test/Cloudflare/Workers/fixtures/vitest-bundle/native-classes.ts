import { runEffect, WorkerExecutionContext } from "@alchemy.run/cloudflare";
import { createDynamicWorkflowEntrypoint } from "@cloudflare/dynamic-workflows";
import { Agent, type Connection } from "agents";
import { RuntimeContext } from "alchemy/RuntimeContext";
import type { WorkflowStep } from "cloudflare:workers";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { NativeServices } from "./native-services.ts";

export class DashboardAgent extends Agent<Cloudflare.Env, number> {
  override initialState = 0;
  readonly instance = crypto.randomUUID();

  async increment(amount: number, label: string) {
    this.setState(this.state + amount);
    return { label, state: this.state, instance: this.instance, arguments: arguments.length };
  }

  reject() {
    throw new Error("native rejection");
  }

  getState() {
    return { state: this.state, instance: this.instance };
  }

  scheduleReceipt(when: number | Date, payload: string) {
    return this.schedule(when, "receipt", payload).then(({ id }) => id);
  }

  override async alarm() {
    await this.ctx.storage.put("alarm", true);
    await super.alarm();
  }

  async receipt(payload: string) {
    const services = await this.readServices();
    await this.ctx.storage.put(`receipt:${payload}`, services);
  }

  readServices() {
    const ctx = this.ctx;
    return runEffect(
      { ctx, env: this.env },
      Effect.gen(function* () {
        yield* RuntimeContext;
        const execution = yield* WorkerExecutionContext;
        const { build, value, scopes } = yield* NativeServices;
        const scope = yield* Effect.scope;
        if (scopes.has(scope)) return yield* Effect.die(new Error("reused native callback scope"));
        scopes.add(scope);
        yield* Effect.addFinalizer(() => Effect.promise(() => ctx.storage.put("finalized", true)));
        const config = yield* Config.String("NATIVE_FIXTURE");
        return { build, value, config, contextMatches: (execution.raw as object) === ctx };
      }),
    );
  }

  async interrupt() {
    const controller = new AbortController();
    let interrupted = false;
    let begin!: () => void;
    const started = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const call = runEffect(
      { ctx: this.ctx, env: this.env },
      Effect.sync(begin).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            interrupted = true;
          }),
        ),
      ),
      { signal: controller.signal },
    );
    await started;
    controller.abort();
    return call.then(
      () => {
        throw new Error("expected interruption");
      },
      () => interrupted,
    );
  }

  rejectEffect() {
    return runEffect({ ctx: this.ctx, env: this.env }, Effect.fail(new Error("Effect rejection")));
  }

  override onRequest() {
    return Response.json(this.getState());
  }

  override onConnect(connection: Connection) {
    connection.setState({ instance: this.instance, state: this.state });
  }

  override onMessage(connection: Connection, _message: string | ArrayBuffer) {
    connection.send(JSON.stringify({ attachment: connection.state, instance: this.instance }));
  }
}

// The dispatcher hands our runner the original workerd WorkflowStep.
export const AgentModuleWorkflow = createDynamicWorkflowEntrypoint<Cloudflare.Env, string>(
  async ({ metadata }) => ({
    async run(event, step: WorkflowStep) {
      const { version } = metadata;
      if (typeof version !== "number") throw new Error("expected numeric version");
      return step.do("record", async () => ({ metadata: { version }, payload: event.payload }));
    },
  }),
);
