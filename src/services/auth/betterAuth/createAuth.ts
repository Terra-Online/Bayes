import { AsyncLocalStorage } from "node:async_hooks";

import { betterAuth, type BetterAuthOptions } from "better-auth";
import { getSchema } from "better-auth/db";

import { toSerializableError } from "@/lib/errors";
import type { Bindings } from "@/types/app";

import { createAuthConfiguration } from "./configuration";
import { sameAuthCacheEnvironment, sameAuthEnvironment } from "./environment";
import * as schemaCache from "./schemaCache";
import { wrapDatabaseWithSchemaCache, type SchemaQueryResults } from "./schemaCacheWrapper";
import { installSessionLookup } from "./sessionLookup";
import { installUserCreation } from "./userCreation";

type AuthInvocation = {
  onError?: (error: unknown) => void;
  redactLogs?: boolean;
  waitUntil?: (promise: Promise<unknown>) => void;
};
const authInvocation = new AsyncLocalStorage<AuthInvocation>();

export function getAuthWaitUntil() {
  return authInvocation.getStore()?.waitUntil;
}

function buildAuth(
  env: Bindings,
  schemaQueryResults: SchemaQueryResults | undefined,
  sessionOnly: boolean,
) {
  const options = {
    ...createAuthConfiguration(env, sessionOnly),
    logger: {
      log: (level, message, ...args) => {
        if (authInvocation.getStore()?.redactLogs) {
          return;
        }
        const log = level === "error" ? console.error : console.warn;
        log(`[Better Auth]: ${message}`, ...args);
      },
    },
    onAPIError: {
      onError: (error, ctx) => {
        const invocation = authInvocation.getStore();
        invocation?.onError?.(error);
        if (invocation?.redactLogs) {
          return;
        }
        console.error("[better-auth][api-error]", {
          oauthStateStrategy: ctx.oauthConfig.storeStateStrategy,
          hasSession: Boolean(ctx.session),
          error: toSerializableError(error),
        });
      },
    },
  } satisfies BetterAuthOptions;
  const wrapped = wrapDatabaseWithSchemaCache(
    env.DB,
    schemaQueryResults,
    () => new Set(Object.keys(getSchema(options))),
  );
  return { auth: betterAuth({ ...options, database: wrapped.db }), wrapped };
}

type Auth = ReturnType<typeof buildAuth>["auth"];
type AuthFacade = Auth & { getReadyContext(): Auth["$context"] };

type AuthRuntime = { env: Bindings; auth: Auth; ready: Promise<void>; defaultFacade?: AuthFacade };
const requestAuthContext = new AsyncLocalStorage<WeakMap<D1Database, AuthRuntime>>();

export function runWithAuthRequest<T>(handler: () => T): T {
  return requestAuthContext.run(new WeakMap(), handler);
}

function startRuntime(env: Bindings, sessionOnly: boolean): AuthRuntime {
  const currentSlot = schemaCache.getOrInit(env.DB);
  const requestEnv = { ...env };
  const { auth, wrapped } = buildAuth(requestEnv, currentSlot.schemaQueryResults, sessionOnly);
  const ready = auth.$context.then(async (context) => {
    if (sessionOnly) {
      installSessionLookup(context.adapter, requestEnv.DB);
    } else {
      installUserCreation(context.adapter, requestEnv.DB);
    }
    await context.checkSchema?.();
    if (!currentSlot.schemaQueryResults) {
      currentSlot.schemaQueryResults = new Map(wrapped.getUncachedResults());
    }
  });
  return { env: requestEnv, auth, ready };
}

// Kysely serializes work on a connection. Lend a completed reader to exactly one
// getSession call, taking it out of circulation before the first await. Overlapping
// requests never wait for a free reader. Limit idle memory after a burst.
const MAX_IDLE_READERS = 4;
const readerPools = new WeakMap<D1Database, { env: Bindings; idle: AuthRuntime[] }>();

export async function withSessionReader<T>(
  env: Bindings,
  read: (
    auth: Pick<Auth, "options" | "$context">,
    getSession: Auth["api"]["getSession"],
  ) => Promise<T>,
): Promise<T> {
  const db = env.DB;
  let pool = readerPools.get(db);
  if (
    !pool ||
    !sameAuthCacheEnvironment(pool.env, env) ||
    pool.env.FRONTEND_ORIGIN_ADDITIONS !== env.FRONTEND_ORIGIN_ADDITIONS
  ) {
    pool = { env: { ...env }, idle: [] };
    readerPools.set(db, pool);
  }
  const runtime = pool.idle.pop() ?? startRuntime(env, true);
  await runtime.ready;
  const { auth } = runtime;
  const result = await authInvocation.run({}, () => read(auth, auth.api.getSession));
  if (pool.idle.length < MAX_IDLE_READERS && readerPools.get(db) === pool) {
    pool.idle.push(runtime);
  }
  return result;
}

export function createAuth(env: Bindings, options?: AuthInvocation): AuthFacade {
  const runtimesByDB = requestAuthContext.getStore();
  let runtime = runtimesByDB?.get(env.DB);
  if (!runtime || !sameAuthEnvironment(runtime.env, env)) {
    runtime = startRuntime(env, false);
    runtimesByDB?.set(env.DB, runtime);
    void runtime.ready.catch(() => {
      if (runtimesByDB && runtimesByDB.get(env.DB) === runtime) {
        runtimesByDB.delete(env.DB);
      }
    });
  }
  if (!options && runtime.defaultFacade) {
    return runtime.defaultFacade;
  }
  const { auth, ready } = runtime;
  // Each request owns its Kysely connection/lock and pending checks. Only plain,
  // successfully validated schema results are shared across requests.
  const handler: Auth["handler"] = (request) =>
    ready.then(() => authInvocation.run(options ?? {}, () => auth.handler(request)));
  const api = new Proxy(auth.api, {
    get(target, key, receiver) {
      const endpoint = Reflect.get(target, key, receiver);
      if (typeof endpoint !== "function") {
        return endpoint;
      }
      return new Proxy(endpoint, {
        apply(fn, thisArg, args) {
          return ready.then(() =>
            authInvocation.run(options ?? {}, () => Reflect.apply(fn, thisArg, args)),
          );
        },
      });
    },
  });
  const facade = {
    ...auth,
    handler,
    fetch: handler,
    api,
    getReadyContext() {
      return ready.then(() => auth.$context);
    },
  };
  if (!options) {
    runtime.defaultFacade = facade;
  }
  return facade;
}
