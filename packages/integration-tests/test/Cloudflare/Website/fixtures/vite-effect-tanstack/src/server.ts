import handler from "@tanstack/react-start/server-entry";

const key = Symbol.for("vite-effect-tanstack:framework-evaluations");
Reflect.set(globalThis, key, (Reflect.get(globalThis, key) ?? 0) + 1);

export default handler;
