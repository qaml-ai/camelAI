/** Request-scoped dependencies shared by direct calls and WorkerEntrypoint wrappers. */
export interface VirtualServiceScope<Env, Props> {
  env: Env;
  props: Props;
  waitUntil: (promise: Promise<unknown>) => void;
}
