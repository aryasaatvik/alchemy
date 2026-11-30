import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

export class NativeApi extends WorkerEntrypoint<Cloudflare.Env, { label: string }> {
  greet(name: string, punctuation: string) {
    return `${this.ctx.props.label} ${name}${punctuation}`;
  }
}

export class NativeCounter extends DurableObject {
  async increment() {
    const count = ((await this.ctx.storage.get<number>("count")) ?? 0) + 1;
    await this.ctx.storage.put("count", count);
    return { count, id: this.ctx.id.toString() };
  }
}
