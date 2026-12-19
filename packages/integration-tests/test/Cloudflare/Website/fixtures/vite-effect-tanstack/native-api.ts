import { WorkerEntrypoint } from "cloudflare:workers";

export class NativeApi extends WorkerEntrypoint<Cloudflare.Env, { label: string }> {
  greet(name: string, punctuation: string) {
    return `${this.ctx.props.label} ${name}${punctuation}`;
  }
}
