declare module 'cloudflare:workers' {
  export interface SqlStorageCursor {
    toArray(): Array<Record<string, unknown>>;
    one?(): Record<string, unknown>;
  }

  export interface SqlStorage {
    exec(query: string, ...bindings: unknown[]): SqlStorageCursor;
  }

  export interface DurableObjectStorage {
    sql: SqlStorage;
  }

  export interface DurableObjectState {
    storage: DurableObjectStorage;
    blockConcurrencyWhile(callback: () => Promise<void>): void;
    waitUntil(promise: Promise<unknown>): void;
  }

  export interface DurableObjectNamespace<T = unknown> {
    idFromName(name: string): unknown;
    get(id: unknown): T;
  }

  export class DurableObject<E = unknown> {
    protected ctx: DurableObjectState;
    protected env: E;
    constructor(ctx: DurableObjectState, env: E);
  }
}
