/**
 * Generates the hardened `__chiridion_wrapper.mjs` module injected around every
 * hosted Dynamic Worker and Durable Object Facet.
 *
 * Non-negotiable runtime invariants (verified on live Cloudflare edge):
 * 1. ZERO top-level I/O (no crypto.randomUUID(), fetch(), or storage calls at module eval).
 * 2. NEVER wrap `ctx` in a Proxy — workerd C++ brand checks reject Proxy(ctx).
 *    Instead, patch native `ctx.storage.sql.exec` and `ctx.storage.{setAlarm,getAlarm,deleteAlarm}`
 *    via `Object.defineProperty`.
 * 3. Direct WebSocket pass-through via `TenantDoRouter` RPC (`fetchObject`), never an HTTP loopback.
 * 4. Native structured-clone RPC for DO methods (`rpcObject`), never URL query serialization.
 */

import {
  extractCodemodeLoaderBindingNames,
  type DynamicWorkerBundleRecord,
} from '../../../main/src/dynamic-worker-registry';
import { createHash } from 'node:crypto';
import { quotaExceededMessage } from './quota-policy';
import { SNAPSHOT_SCHEMA_SQL } from './read-only-snapshot';
import { READ_ONLY_SNAPSHOT_HELPERS_SOURCE } from './read-only-snapshot-helpers.generated';

/** Force regeneration of the temporary instrumented wrappers on dispatcher deploy. */
export function wrapperDiagnosticRevision(_app: string): string {
  return '';
}

function quotedModuleSpecifier(moduleName: string): string {
  return JSON.stringify(moduleName.startsWith('.') ? moduleName : `./${moduleName}`);
}

export function assertValidClassIdentifier(className: string): void {
  if (!/^[$A-Z_a-z][$\w]*$/.test(className) || className === 'default') {
    throw new Error(`Invalid Durable Object class name: ${className}`);
  }
}

/**
 * Returns true if `query` is a single space-reclaiming / maintenance statement
 * (`DELETE`, `VACUUM`, `DROP TABLE|INDEX|TRIGGER|VIEW`, or safe reclaim/inspect
 * `PRAGMA`) that should remain allowed when `sql.databaseSize` is over cap so
 * apps can delete data and recover without getting wedged.
 *
 * Rejects multi-statement queries (`;`) to prevent smuggling `INSERT`/`UPDATE`.
 */
export function isDbReclaimSql(query: unknown): boolean {
  if (typeof query !== 'string') return false;
  let s = query;
  while (true) {
    s = s.trimStart();
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n');
      s = nl === -1 ? '' : s.slice(nl + 1);
      continue;
    }
    if (s.startsWith('/*')) {
      const end = s.indexOf('*/');
      if (end === -1) return false;
      s = s.slice(end + 2);
      continue;
    }
    break;
  }
  const trimmed = s.replace(/;+\s*$/, '');
  if (!trimmed || trimmed.includes(';')) return false;
  return /^(?:DELETE\b|VACUUM\b|DROP\s+(?:TABLE|INDEX|TRIGGER|VIEW)\b|PRAGMA\s+(?:incremental_vacuum|freelist_count|page_count|page_size|table_info|index_list)\b)/i.test(
    trimmed,
  );
}

export function generateDynamicWorkerWrapperSource(
  record: DynamicWorkerBundleRecord,
  options?: { readOnlyCapability?: string },
): string {
  const readOnlyCapability = options?.readOnlyCapability;
  const readOnlyEnabled = typeof readOnlyCapability === 'string' && readOnlyCapability.length > 0;
  const classNames = [...new Set(Object.values(record.doBindings))];
  for (const className of classNames) {
    assertValidClassIdentifier(className);
  }
  const codemodeBindingNames = extractCodemodeLoaderBindingNames(record.bindings);
  const diagnosticConfig = wrapperDiagnosticRevision(record.dispatchScriptName) ? {
    appHash: createHash('sha256').update(record.dispatchScriptName).digest('hex').slice(0, 24),
    classHashes: Object.fromEntries(classNames.map((name) => [name, createHash('sha256').update(name).digest('hex').slice(0, 24)])),
  } : null;

  const durableObjectExports = classNames
    .map(
      (className) =>
        `export class ${className} extends ChiridionMeteredDurableObject {\n` +
        (readOnlyEnabled ? `  constructor(...args) {\n` +
          `    if (_getPrototypeOf(ChiridionMeteredDurableObject) !== DurableObject) throw new _TypeError("SNAPSHOT_CLASS_TAMPERED");\n` +
          `    let eligible = false;\n` +
          `    try { assertReadOnlySnapshotPrimordials(); const guard = _apply(_wmGet, readOnlyClassGuards, [new.target]); eligible = !!guard && guard(); } catch {}\n` +
          `    const instance = readOnlyConstruct(ChiridionMeteredDurableObject, args, new.target);\n` +
          `    if (eligible) {\n` +
          `      // Bootstrap only this opted destination's native cursor descriptors before customer code runs.\n` +
          `      // Do not iterate the SELECT cursor or charge customer SQL metrics.\n` +
          `      try {\n` +
          `        const sql = _apply(_wmGet, doSqlInstances, [instance]);\n` +
          `        const entry = sql && _apply(_wmGet, meteredSqlInstances, [sql]);\n` +
          `        if (entry && typeof entry.nativeExec === "function") readOnlyCursorObserver.capture(_apply(entry.nativeExec, sql, ["SELECT 1"]));\n` +
          `      } catch {}\n` +
          `      _apply(_wmSet, readOnlyEligibleInstances, [instance, true]);\n` +
          `    }\n` +
          `    return readOnlyPreventExtensions(instance);\n` +
          `  }\n` : '') +
        `  static __chiridionClassName = ${JSON.stringify(className)};\n` +
        `}`,
    )
    .join('\n\n');

  return `
import { DurableObject } from "cloudflare:workers";

const USER_MAIN_MODULE = ${quotedModuleSpecifier(record.mainModule)};
const CODEMODE_BINDING_NAMES = ${JSON.stringify(codemodeBindingNames)};
const ROUTER_DIAGNOSTIC = ${JSON.stringify(diagnosticConfig)};
const quotaExceededMessage = ${quotaExceededMessage.toString()};${readOnlyEnabled ? `
const {
  assertReadOnlySnapshotPrimordials,
  readOnlyCursorObserver,
  createReadOnlyPrototypeGuard,
  readOnlySnapshotQuery,
  finishReadOnlySqlSnapshot,
} = (() => {
${READ_ONLY_SNAPSHOT_HELPERS_SOURCE}
  const assertReadOnlySnapshotPrimordials = createReadOnlySnapshotGuard();
  return {
    assertReadOnlySnapshotPrimordials,
    readOnlyCursorObserver: createReadOnlyCursorObserver(assertReadOnlySnapshotPrimordials),
    createReadOnlyPrototypeGuard,
    readOnlySnapshotQuery,
    finishReadOnlySqlSnapshot,
  };
})();
const readOnlyClassGuards = new WeakMap();
const readOnlyEligibleInstances = new WeakMap();
const SNAPSHOT_SCHEMA_SQL = ${JSON.stringify(SNAPSHOT_SCHEMA_SQL)};
const readOnlySnapshotCapability = ${JSON.stringify(readOnlyCapability)};
const readOnlyConstruct = Reflect.construct;
const readOnlyPreventExtensions = Object.preventExtensions;
const snapshotCharCodeAt = String.prototype.charCodeAt;
const SnapshotError = Error;` : ''}

// Snapshot primordials before dynamic user module import so isolate global or
// prototype tampering cannot bypass SQLite metering, dbSize enforcement, or flushing.
const _Number = Number;
const _TypeError = TypeError;
const _ObjectProto = Object.prototype;
const _ObjectCreate = Object.create;
const _ObjectFreeze = Object.freeze;
const _hasOwnProperty = Object.prototype.hasOwnProperty;
const _defineProperty = Object.defineProperty;
const _getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const _getPrototypeOf = Object.getPrototypeOf;
const _ReflectOwnKeys = Reflect.ownKeys;
const _Set = Set;
const _SetHas = Set.prototype.has;
const _SetAdd = Set.prototype.add;
const _wmGet = WeakMap.prototype.get;
const _wmSet = WeakMap.prototype.set;
const _apply = Reflect.apply;
const _MathMax = Math.max;
const _MathFloor = Math.floor;
const _DateNow = Date.now;
const _strTrimStart = String.prototype.trimStart;
const _strStartsWith = String.prototype.startsWith;
const _strIndexOf = String.prototype.indexOf;
const _strSlice = String.prototype.slice;
const _strIncludes = String.prototype.includes;
const _reExec = RegExp.prototype.exec;
const _trailingSemiRe = /;+\\s*$/;
const _isDbReclaimRe = /^(?:DELETE\\b|VACUUM\\b|DROP\\s+(?:TABLE|INDEX|TRIGGER|VIEW)\\b|PRAGMA\\s+(?:incremental_vacuum|freelist_count|page_count|page_size|table_info|index_list)\\b)/i;

// No tenant object ids, method names, arguments, values, or error text leave here.
function appDiagnostic(component, className) {
  if (!ROUTER_DIAGNOSTIC) return undefined;
  try {
    const startedAt = Date.now();
    const context = { traceId: crypto.randomUUID(), startedAt };
    const spanId = crypto.randomUUID();
    return {
      context,
      phase(phase, fields = {}) {
        try {
          console.log("tenant_router_diagnostic", {
            ...fields, event: "tenant_router_diagnostic", version: 1, component, phase,
            traceId: context.traceId, spanId, appHash: ROUTER_DIAGNOSTIC.appHash,
            classHash: ROUTER_DIAGNOSTIC.classHashes[className],
            elapsedMs: Math.max(0, Date.now() - startedAt),
            traceElapsedMs: Math.max(0, Date.now() - context.startedAt),
          });
        } catch {}
      },
      error(phase, error) {
        let errorName = "Error", errorCode = "RPC_FAILURE";
        try {
          const name = Object.getOwnPropertyDescriptor(error, "name")?.value;
          if (["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "AbortError", "TimeoutError", "DataCloneError"].includes(name)) errorName = name;
          const code = Object.getOwnPropertyDescriptor(error, "code")?.value;
          if (["DYNAMIC_MIGRATION_PENDING", "CHIRIDION_QUOTA_EXCEEDED"].includes(code)) errorCode = code;
        } catch {}
        this.phase(phase, { errorName, errorCode });
      },
    };
  } catch { return undefined; }
}

class QuotaExceededError extends Error {
  constructor(tier, reason, limit, observed) {
    super(quotaExceededMessage(tier, reason));
    this.name = "QuotaExceededError";
    this.code = "CHIRIDION_QUOTA_EXCEEDED";
    this.reason = reason;
    this.limit = limit;
    this.observed = observed;
  }
}

class DynamicDurableObjectId {
  constructor(value, name) {
    this.value = String(value);
    if (name !== undefined) this.name = name;
  }
  toString() {
    return this.value;
  }
  equals(other) {
    return Boolean(other) && String(other) === this.value;
  }
}

class DynamicDurableObjectStub {
  constructor(router, appId, className, id, name) {
    this.__router = router;
    this.__appId = appId;
    this.__className = className;
    this.id = id;
    if (name !== undefined) this.name = name;
  }
  fetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return this.__router.fetchObject(
      this.__appId,
      this.__className,
      this.id.toString(),
      request,
    );
  }
  __rpc(method, args) {
    const diagnostic = appDiagnostic("app.doRpc", this.__className);
    if (!diagnostic) return this.__router.rpcObject(
      this.__appId,
      this.__className,
      this.id.toString(),
      method,
      args,
    );
    // Return the observed chain itself: no detached/un-awaited observer promise.
    return (async () => {
      diagnostic.phase("call.before");
      try {
        const call = this.__router.rpcObject(this.__appId, this.__className, this.id.toString(), method, args, diagnostic.context);
        diagnostic.phase("call.created");
        const result = await call;
        diagnostic.phase("call.fulfilled", { valueType: typeof result });
        diagnostic.phase("return");
        return result;
      } catch (error) {
        diagnostic.error("call.rejected", error);
        diagnostic.phase("throw");
        throw error;
      }
    })();
  }
}

class DynamicDurableObjectNamespace {
  constructor(router, appId, className) {
    this.__router = router;
    this.__appId = appId;
    this.__className = className;
  }
  idFromName(name) {
    const str = String(name);
    return new DynamicDurableObjectId("name:" + str, str);
  }
  idFromString(id) {
    return new DynamicDurableObjectId(String(id));
  }
  newUniqueId() {
    return new DynamicDurableObjectId("unique:" + crypto.randomUUID());
  }
  get(id) {
    const stub = new DynamicDurableObjectStub(
      this.__router,
      this.__appId,
      this.__className,
      id,
      id?.name,
    );
    return new Proxy(stub, {
      get(target, property, receiver) {
        if (typeof property !== "string") {
          return Reflect.get(target, property, receiver);
        }
        if (property in target || property === "then") {
          return Reflect.get(target, property, receiver);
        }
        return (...args) => target.__rpc(property, args);
      },
    });
  }
  getByName(name) {
    return this.get(this.idFromName(name));
  }
  jurisdiction() {
    return this;
  }
}

function createCodemodeLoaderShim(proxy) {
  const wrap = (id, getSpec) => {
    let specPromise;
    const resolveSpec = () => {
      if (!specPromise) {
        specPromise = Promise.resolve().then(() => getSpec());
      }
      return specPromise;
    };
    return {
      getEntrypoint(entrypointName) {
        return new Proxy(
          { [Symbol.dispose]() {} },
          {
            get(target, prop) {
              if (prop === Symbol.dispose || prop === "then") {
                return target[prop];
              }
              if (prop === "fetch") {
                return async (input, init) => {
                  const spec = await resolveSpec();
                  const request = input instanceof Request ? input : new Request(input, init);
                  return proxy.fetchEntrypoint(id, spec, entrypointName, request);
                };
              }
              return async (...args) => {
                const spec = await resolveSpec();
                return proxy.invokeEntrypoint(id, spec, entrypointName, String(prop), args);
              };
            },
          },
        );
      },
      [Symbol.dispose]() {},
    };
  };

  return {
    load(spec) {
      return wrap(null, () => spec);
    },
    get(id, getCode) {
      return wrap(id == null ? null : String(id), getCode);
    },
  };
}

function snapshotQuotaLimits(rawLimits) {
  if (!rawLimits || typeof rawLimits !== "object") return null;
  const snapshot = _ObjectCreate(null);
  _defineProperty(snapshot, "maxDbSizeBytes", {
    __proto__: null,
    enumerable: true,
    configurable: false,
    writable: false,
    value: _Number(rawLimits.maxDbSizeBytes) || 0,
  });
  _defineProperty(snapshot, "maxRowsWrittenPerEvent", {
    __proto__: null,
    enumerable: true,
    configurable: false,
    writable: false,
    value: _Number(rawLimits.maxRowsWrittenPerEvent) || 0,
  });
  _defineProperty(snapshot, "maxRowsReadPerEvent", {
    __proto__: null,
    enumerable: true,
    configurable: false,
    writable: false,
    value: _Number(rawLimits.maxRowsReadPerEvent) || 0,
  });
  _defineProperty(snapshot, "maxRowsWrittenPerDay", {
    __proto__: null,
    enumerable: true,
    configurable: false,
    writable: false,
    value: _Number(rawLimits.maxRowsWrittenPerDay) || 0,
  });
  _defineProperty(snapshot, "maxRowsReadPerDay", {
    __proto__: null,
    enumerable: true,
    configurable: false,
    writable: false,
    value: _Number(rawLimits.maxRowsReadPerDay) || 0,
  });
  return _ObjectFreeze(snapshot);
}

function buildTenantEnv(env) {
  const nextEnv = _ObjectCreate(null);
  const doBindings = env?.__CHIRIDION_DO_BINDINGS || null;
  const router = env?.__CHIRIDION_DO_ROUTER;
  const appId = env?.__CHIRIDION_APP_ID;
  const codemodeProxy = env?.__CHIRIDION_CODEMODE_PROXY;
  const overriddenKeys = new _Set();
  if (router && appId && doBindings && typeof doBindings === "object") {
    const doKeys = _ReflectOwnKeys(doBindings);
    for (let i = 0; i < doKeys.length; i += 1) {
      const bindingName = doKeys[i];
      if (typeof bindingName !== "string") continue;
      const desc = _getOwnPropertyDescriptor(doBindings, bindingName);
      if (!desc || !desc.enumerable) continue;
      _apply(_SetAdd, overriddenKeys, [bindingName]);
    }
  }
  if (codemodeProxy && CODEMODE_BINDING_NAMES.length > 0) {
    for (let i = 0; i < CODEMODE_BINDING_NAMES.length; i += 1) {
      _apply(_SetAdd, overriddenKeys, [CODEMODE_BINDING_NAMES[i]]);
    }
  }

  if (env && typeof env === "object") {
    const copiedKeys = new _Set();
    let current = env;
    while (current && current !== _ObjectProto) {
      const keys = _ReflectOwnKeys(current);
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        if (
          (typeof key === "string" && _apply(_strStartsWith, key, ["__CHIRIDION_"])) ||
          (current !== env && key === "constructor") ||
          _apply(_SetHas, overriddenKeys, [key]) ||
          _apply(_SetHas, copiedKeys, [key])
        ) {
          continue;
        }
        _apply(_SetAdd, copiedKeys, [key]);
        const desc = _getOwnPropertyDescriptor(current, key);
        if (!desc) continue;
        const hasGet = _apply(_hasOwnProperty, desc, ["get"]);
        const hasSet = _apply(_hasOwnProperty, desc, ["set"]);
        if (hasGet || hasSet) {
          const getter = hasGet ? desc.get : undefined;
          const setter = hasSet ? desc.set : undefined;
          _defineProperty(nextEnv, key, {
            __proto__: null,
            enumerable: !!desc.enumerable,
            configurable: !!desc.configurable,
            get: typeof getter === "function" ? () => _apply(getter, env, []) : undefined,
            set: typeof setter === "function" ? (value) => _apply(setter, env, [value]) : undefined,
          });
        } else {
          _defineProperty(nextEnv, key, {
            __proto__: null,
            enumerable: !!desc.enumerable,
            configurable: !!desc.configurable,
            writable: !!desc.writable,
            value: desc.value,
          });
        }
      }
      current = _getPrototypeOf(current);
    }
  }

  if (router && appId && doBindings && typeof doBindings === "object") {
    const doKeys = _ReflectOwnKeys(doBindings);
    for (let i = 0; i < doKeys.length; i += 1) {
      const bindingName = doKeys[i];
      if (typeof bindingName !== "string") continue;
      const desc = _getOwnPropertyDescriptor(doBindings, bindingName);
      if (!desc || !desc.enumerable) continue;
      _defineProperty(nextEnv, bindingName, {
        __proto__: null,
        enumerable: true,
        configurable: true,
        writable: true,
        value: new DynamicDurableObjectNamespace(router, appId, doBindings[bindingName]),
      });
    }
  }
  if (codemodeProxy && CODEMODE_BINDING_NAMES.length > 0) {
    const loaderShim = createCodemodeLoaderShim(codemodeProxy);
    for (let i = 0; i < CODEMODE_BINDING_NAMES.length; i += 1) {
      _defineProperty(nextEnv, CODEMODE_BINDING_NAMES[i], {
        __proto__: null,
        enumerable: true,
        configurable: true,
        writable: true,
        value: loaderShim,
      });
    }
  }
  return nextEnv;
}

let userModulePromise;
function getUserModule() {
  userModulePromise ||= import(USER_MAIN_MODULE);
  return userModulePromise;
}

function createMeteredSqlCursor(rawCursor, meter) {
  let lastRead = 0;
  let lastWritten = 0;

  const syncDelta = () => {
    const curRead = _Number(rawCursor.rowsRead) || 0;
    const curWritten = _Number(rawCursor.rowsWritten) || 0;
    const dRead = _MathMax(0, curRead - lastRead);
    const dWritten = _MathMax(0, curWritten - lastWritten);
    if (dRead > 0 || dWritten > 0) {
      if (dRead > 0) lastRead = curRead;
      if (dWritten > 0) lastWritten = curWritten;
      meter.record(dRead, dWritten);
    }
  };

  // Capture any rows read/written eagerly during exec() preparation.
  syncDelta();

  const cursor = {
    get columnNames() {
      return rawCursor.columnNames;
    },
    get rowsRead() {
      syncDelta();
      return rawCursor.rowsRead;
    },
    get rowsWritten() {
      syncDelta();
      return rawCursor.rowsWritten;
    },
    next() {
      const result = rawCursor.next();
      syncDelta();
      return result;
    },
    toArray() {
      const rows = [];
      for (const row of rawCursor) {
        syncDelta();
        rows.push(row);
      }
      syncDelta();
      return rows;
    },
    one() {
      const result = rawCursor.one();
      syncDelta();
      return result;
    },
    raw() {
      const rawIter = rawCursor.raw();
      return {
        next() {
          const result = rawIter.next();
          syncDelta();
          return result;
        },
        [Symbol.iterator]() {
          return this;
        },
      };
    },
    [Symbol.iterator]() {
      return {
        next() {
          const result = rawCursor.next();
          syncDelta();
          return result;
        },
      };
    },
  };
  return cursor;
}

function isDbReclaimSql(query) {
  if (typeof query !== "string") return false;
  let s = query;
  while (true) {
    s = _apply(_strTrimStart, s, []);
    if (_apply(_strStartsWith, s, ["--"])) {
      const nl = _apply(_strIndexOf, s, ["\\n"]);
      s = nl === -1 ? "" : _apply(_strSlice, s, [nl + 1]);
      continue;
    }
    if (_apply(_strStartsWith, s, ["/*"])) {
      const end = _apply(_strIndexOf, s, ["*/"]);
      if (end === -1) return false;
      s = _apply(_strSlice, s, [end + 2]);
      continue;
    }
    break;
  }
  const semiMatch = _apply(_reExec, _trailingSemiRe, [s]);
  const trimmed = semiMatch ? _apply(_strSlice, s, [0, semiMatch.index]) : s;
  if (!trimmed || _apply(_strIncludes, trimmed, [";"])) return false;
  return _apply(_reExec, _isDbReclaimRe, [trimmed]) !== null;
}

const meteredSqlInstances = new WeakMap();
const nativeSqlExecByProto = new WeakMap();
const nativeDbSizeGetterByProto = new WeakMap();
const doSqlInstances = new WeakMap();

function readNativeDbSize(sql) {
  if (!sql || (typeof sql !== "object" && typeof sql !== "function")) return 0;
  const entry = _apply(_wmGet, meteredSqlInstances, [sql]);
  if (entry && typeof entry.nativeDbSizeGetter === "function") {
    return _Number(_apply(entry.nativeDbSizeGetter, sql, [])) || 0;
  }
  return _Number(sql.databaseSize) || 0;
}

function installNativeStoragePatches(ctx, env, meter) {
  const storage = ctx.storage;
  if (!storage) return undefined;

  let capturedSql;

  // 1. Patch SqlStorage.prototype.exec and ctx.storage.sql.exec via Object.defineProperty
  //    (never Proxy(ctx)!), locking both down (configurable: false, writable: false) so
  //    user code cannot delete the own property or call SqlStorage.prototype.exec directly
  //    to bypass row metering, AppQuotaDO, or maxDbSizeBytes.
  try {
    const sql = storage.sql;
    if (sql && (typeof sql === "object" || typeof sql === "function")) {
      capturedSql = sql;
    }
    if (sql && typeof sql.exec === "function") {
      let execOwner = _getPrototypeOf(sql);
      while (
        execOwner &&
        execOwner !== _ObjectProto &&
        !_apply(_hasOwnProperty, execOwner, ["exec"])
      ) {
        execOwner = _getPrototypeOf(execOwner);
      }
      const hasProtoExec = !!(execOwner && execOwner !== _ObjectProto);

      // Capture native databaseSize getter on prototype before user code runs so
      // own-property shadowing or Object.setPrototypeOf(sql, ...) cannot bypass
      // maxDbSizeBytes.
      let sizeOwner = _getPrototypeOf(sql);
      while (
        sizeOwner &&
        sizeOwner !== _ObjectProto &&
        !_apply(_hasOwnProperty, sizeOwner, ["databaseSize"])
      ) {
        sizeOwner = _getPrototypeOf(sizeOwner);
      }
      let nativeDbSizeGetter =
        sizeOwner && sizeOwner !== _ObjectProto
          ? _apply(_wmGet, nativeDbSizeGetterByProto, [sizeOwner])
          : undefined;
      if (sizeOwner && sizeOwner !== _ObjectProto && !nativeDbSizeGetter) {
        const sizeDesc = _getOwnPropertyDescriptor(sizeOwner, "databaseSize");
        if (
          sizeDesc &&
          _apply(_hasOwnProperty, sizeDesc, ["get"]) &&
          typeof sizeDesc.get === "function"
        ) {
          nativeDbSizeGetter = sizeDesc.get;
          _apply(_wmSet, nativeDbSizeGetterByProto, [sizeOwner, nativeDbSizeGetter]);
        }
      }
      if (!nativeDbSizeGetter) {
        const ownSizeDesc = _getOwnPropertyDescriptor(sql, "databaseSize");
        if (
          ownSizeDesc &&
          _apply(_hasOwnProperty, ownSizeDesc, ["get"]) &&
          typeof ownSizeDesc.get === "function"
        ) {
          nativeDbSizeGetter = ownSizeDesc.get;
        }
      }

      let nativeExec = hasProtoExec ? _apply(_wmGet, nativeSqlExecByProto, [execOwner]) : undefined;
      if (!nativeExec) {
        const protoDesc = hasProtoExec ? _getOwnPropertyDescriptor(execOwner, "exec") : undefined;
        const hasProtoExecValue =
          !!protoDesc &&
          _apply(_hasOwnProperty, protoDesc, ["value"]) &&
          typeof protoDesc.value === "function";
        nativeExec = hasProtoExecValue ? protoDesc.value : sql.exec;
        if (hasProtoExec && hasProtoExecValue) {
          _apply(_wmSet, nativeSqlExecByProto, [execOwner, nativeExec]);
          try {
            _defineProperty(execOwner, "exec", {
              __proto__: null,
              configurable: false,
              writable: false,
              value: function meteredProtoExec(query) {
                const entry = _apply(_wmGet, meteredSqlInstances, [this]);
                if (!entry) {
                  throw new _TypeError("Illegal invocation");
                }
                entry.meter.checkDbSize(this, query);
                const rawCursor = _apply(entry.nativeExec, this, arguments);${readOnlyEnabled ? '\n                readOnlyCursorObserver.capture(rawCursor);' : ''}
                return createMeteredSqlCursor(rawCursor, entry.meter);
              },
            });
          } catch {
            // Prototype property may already be non-configurable in some runtimes.
          }
        }
      }

      _apply(_wmSet, meteredSqlInstances, [
        sql,
        { __proto__: null, meter, nativeExec, nativeDbSizeGetter },
      ]);
      _defineProperty(sql, "exec", {
        __proto__: null,
        configurable: false,
        writable: false,
        value: function meteredExec(query) {
          meter.checkDbSize(sql, query);
          const rawCursor = _apply(nativeExec, sql, arguments);${readOnlyEnabled ? '\n          readOnlyCursorObserver.capture(rawCursor);' : ''}
          return createMeteredSqlCursor(rawCursor, meter);
        },
      });
    }
  } catch {
    // Non-SQLite storage or unsupported in local mock.
  }

  // 2. Patch ctx.storage.{setAlarm, getAlarm, deleteAlarm} via AlarmMediator RPC
  //    to work around workerd #6810 ("Facets currently cannot set alarms.").
  const alarmMediator = env.__CHIRIDION_ALARM_MEDIATOR;
  if (alarmMediator) {
    _defineProperty(storage, "setAlarm", {
      __proto__: null,
      configurable: true,
      writable: true,
      value: function bridgedSetAlarm(scheduledTime, options) {
        const ts = scheduledTime instanceof Date ? scheduledTime.getTime() : _Number(scheduledTime);
        return alarmMediator.setAlarm(ts, options);
      },
    });
    _defineProperty(storage, "getAlarm", {
      __proto__: null,
      configurable: true,
      writable: true,
      value: function bridgedGetAlarm(options) {
        return alarmMediator.getAlarm(options);
      },
    });
    _defineProperty(storage, "deleteAlarm", {
      __proto__: null,
      configurable: true,
      writable: true,
      value: function bridgedDeleteAlarm(options) {
        return alarmMediator.deleteAlarm(options);
      },
    });
  }

  return capturedSql;
}

class ChiridionMeteredDurableObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.__rawCtx = ctx;
    this.__rawEnv = env;
    this.__tenantEnv = buildTenantEnv(env);
    this.__userInstancePromise = undefined;
    const limits = snapshotQuotaLimits(env?.__CHIRIDION_QUOTA_LIMITS);
    const maxDbSizeBytes = limits ? limits.maxDbSizeBytes : 0;
    const maxRowsWrittenPerEvent = limits ? limits.maxRowsWrittenPerEvent : 0;
    const maxRowsReadPerEvent = limits ? limits.maxRowsReadPerEvent : 0;
    const maxRowsWrittenPerDay = limits ? limits.maxRowsWrittenPerDay : 0;
    const maxRowsReadPerDay = limits ? limits.maxRowsReadPerDay : 0;
    this.__limits = limits;
    // Unversioned legacy hosts supplied one enforced snapshot and no quota tier.
    // Current hosts supply tier metadata and an explicit enforcement snapshot;
    // a missing snapshot on that path must still fail open. Honor Workerd's
    // inherited bindings, but never an Object.prototype injection.
    let enforcedOwner = env;
    let hasEnforcedLimits = false;
    let hasQuotaTier = false;
    while (enforcedOwner && enforcedOwner !== _ObjectProto) {
      if (_getOwnPropertyDescriptor(enforcedOwner, "__CHIRIDION_ENFORCED_QUOTA_LIMITS")) {
        hasEnforcedLimits = true;
        break;
      }
      if (_getOwnPropertyDescriptor(enforcedOwner, "__CHIRIDION_QUOTA_TIER")) hasQuotaTier = true;
      enforcedOwner = _getPrototypeOf(enforcedOwner);
    }
    const enforcedLimits = hasEnforcedLimits ? env.__CHIRIDION_ENFORCED_QUOTA_LIMITS
      : hasQuotaTier ? null : env?.__CHIRIDION_QUOTA_LIMITS;
    this.__enforcedLimits = snapshotQuotaLimits(enforcedLimits);
    this.__quotaDay = _MathFloor(_DateNow() / 86400000);
    this.__observedQuotaDay = this.__quotaDay;
    this.__observedQuotaReasons = _ObjectCreate(null);
    const snapshotIsCurrent = _Number(env?.__CHIRIDION_DAILY_QUOTA_DAY) === this.__quotaDay;
    this.__dailyRowsRead = snapshotIsCurrent ? (_Number(env?.__CHIRIDION_DAILY_ROWS_READ) || 0) : 0;
    this.__dailyRowsWritten = snapshotIsCurrent ? (_Number(env?.__CHIRIDION_DAILY_ROWS_WRITTEN) || 0) : 0;
    this.__eventRowsRead = 0;
    this.__eventRowsWritten = 0;
    this.__totalDeltaRead = 0;
    this.__totalDeltaWritten = 0;
    this.__quotaTrips = 0;
    this.__lastTripReason = null;

    const self = this;
    this.__meter = {
      checkDbSize(sql, query) {
        if (!limits || !maxDbSizeBytes) return;
        const size = readNativeDbSize(sql);
        if (size > maxDbSizeBytes && !isDbReclaimSql(query)) {
          self.__trip("db_size_bytes", maxDbSizeBytes, size);
        }
      },
      record(dRead, dWritten) {
        self.__eventRowsRead += dRead;
        self.__eventRowsWritten += dWritten;
        self.__totalDeltaRead += dRead;
        self.__totalDeltaWritten += dWritten;
        self.__dailyRowsRead += dRead;
        self.__dailyRowsWritten += dWritten;
        if (!limits) return;
        if (maxRowsWrittenPerEvent > 0 && self.__eventRowsWritten > maxRowsWrittenPerEvent) {
          self.__trip("event_rows_written", maxRowsWrittenPerEvent, self.__eventRowsWritten);
        }
        if (maxRowsReadPerEvent > 0 && self.__eventRowsRead > maxRowsReadPerEvent) {
          self.__trip("event_rows_read", maxRowsReadPerEvent, self.__eventRowsRead);
        }
        const projectedWritten = self.__dailyRowsWritten;
        if (maxRowsWrittenPerDay > 0 && projectedWritten > maxRowsWrittenPerDay) {
          self.__trip("daily_rows_written", maxRowsWrittenPerDay, projectedWritten);
        }
        const projectedRead = self.__dailyRowsRead;
        if (maxRowsReadPerDay > 0 && projectedRead > maxRowsReadPerDay) {
          self.__trip("daily_rows_read", maxRowsReadPerDay, projectedRead);
        }
      },
    };

    const capturedSql = installNativeStoragePatches(ctx, env, this.__meter);
    if (capturedSql) {
      _apply(_wmSet, doSqlInstances, [this, capturedSql]);
    }
  }

  __trip(reason, limit, observed) {
    const key = reason === "daily_rows_written" ? "maxRowsWrittenPerDay"
      : reason === "daily_rows_read" ? "maxRowsReadPerDay"
      : reason === "event_rows_written" ? "maxRowsWrittenPerEvent"
      : reason === "event_rows_read" ? "maxRowsReadPerEvent"
      : reason === "db_size_bytes" ? "maxDbSizeBytes" : "";
    const enforced = key && this.__enforcedLimits && this.__enforcedLimits[key] > 0;
    const day = _MathFloor(_DateNow() / 86400000);
    if (day !== this.__observedQuotaDay) {
      this.__observedQuotaDay = day;
      this.__observedQuotaReasons = _ObjectCreate(null);
    }
    // Avoid a reporter RPC for every SQL operation after an observed limit. The
    // app counter owns cross-facet deduplication; this bounds the facet's traffic.
    if (!enforced && this.__observedQuotaReasons[reason]) return;
    if (!enforced) this.__observedQuotaReasons[reason] = true;
    this.__quotaTrips += 1;
    this.__lastTripReason = reason;
    const reporter = this.__rawEnv.__CHIRIDION_QUOTA_REPORTER;
    if (reporter && typeof reporter.reportQuotaTrip === "function") {
      try {
        const promise = reporter.reportQuotaTrip(reason, limit, observed, this.__quotaTrips);
        if (promise && typeof promise.catch === "function") {
          const reported = promise.catch((error) => console.warn("[app-quota] failed to report quota trip", { reason, error: String(error) }));
          this.__rawCtx.waitUntil(reported);
        }
      } catch {}
    }
    if (enforced) {
      throw new QuotaExceededError(this.__rawEnv.__CHIRIDION_QUOTA_TIER || "exempt", reason, limit, observed);
    }
  }

  __beginEvent() {
    const day = _MathFloor(_DateNow() / 86400000);
    if (day !== this.__quotaDay) {
      this.__quotaDay = day;
      this.__dailyRowsRead = 0;
      this.__dailyRowsWritten = 0;
      // Keep unflushed usage deltas for accounting, independent of today's budget.
    }
    this.__eventRowsRead = 0;
    this.__eventRowsWritten = 0;
  }

  __chiridionFlushMetrics() {
    const deltaRead = this.__totalDeltaRead;
    const deltaWritten = this.__totalDeltaWritten;
    this.__totalDeltaRead = 0;
    this.__totalDeltaWritten = 0;
    let dbSizeBytes = 0;
    try {
      const capturedSql = _apply(_wmGet, doSqlInstances, [this]);
      dbSizeBytes = readNativeDbSize(capturedSql ?? this.__rawCtx?.storage?.sql);
    } catch {}
    const trips = this.__quotaTrips;
    const lastTripReason = this.__lastTripReason;
    this.__quotaTrips = 0;
    this.__lastTripReason = null;
    return {
      rowsRead: deltaRead,
      rowsWritten: deltaWritten,
      dbSizeBytes,
      trips,
      lastTripReason,
    };
  }

${readOnlyEnabled ? `  async __chiridionReadOnlySnapshot(capability, maxBytes) {
    const expected = readOnlySnapshotCapability;
    if (typeof expected !== "string" || typeof capability !== "string" || expected.length !== capability.length) {
      throw new SnapshotError("SNAPSHOT_AUTH_REQUIRED");
    }
    let different = 0;
    for (let i = 0; i < expected.length; i += 1) {
      different |= _apply(snapshotCharCodeAt, expected, [i]) ^ _apply(snapshotCharCodeAt, capability, [i]);
    }
    if (different !== 0) throw new SnapshotError("SNAPSHOT_AUTH_REQUIRED");
    if (_apply(_wmGet, readOnlyEligibleInstances, [this]) !== true) throw new SnapshotError("SNAPSHOT_CONSTRUCTOR_UNTRUSTED");
    assertReadOnlySnapshotPrimordials();
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 4 * 1024 * 1024) throw new SnapshotError("SNAPSHOT_BUDGET_INVALID");
    const sql = _apply(_wmGet, doSqlInstances, [this]);
    const entry = sql && _apply(_wmGet, meteredSqlInstances, [sql]);
    if (!entry || typeof entry.nativeExec !== "function") throw new SnapshotError("SNAPSHOT_SQL_UNAVAILABLE");
    const read = (query) => readOnlyCursorObserver.read(entry.nativeExec, sql, query, maxBytes);
    const schema = read(SNAPSHOT_SCHEMA_SQL).rows.map((row) => ({ name: row[0], sql: row[1] }));
    const columns = schema.map((table) => read('SELECT * FROM "' + table.name.replace(/"/g, '""') + '" LIMIT 0').columns);
    const result = read(readOnlySnapshotQuery(schema, columns));
    // Every native SQL read finishes synchronously before hashing yields.
    return finishReadOnlySqlSnapshot(schema, result, maxBytes, assertReadOnlySnapshotPrimordials);
  }

` : ''}  async __getUserInstance() {
    if (!this.__userInstancePromise) {
      this.__userInstancePromise = getUserModule().then((mod) => {
        const className = this.constructor.__chiridionClassName;
        const UserClass = mod[className];
        if (typeof UserClass !== "function") {
          throw new Error("Durable Object class not found in user bundle: " + className);
        }
        return new UserClass(this.__rawCtx, this.__tenantEnv);
      }).catch((error) => {
        // A quota-limited constructor can succeed after midnight or a limit
        // change. Keep unrelated constructor failures cached as before.
        if (error?.code === "CHIRIDION_QUOTA_EXCEEDED") this.__userInstancePromise = undefined;
        throw error;
      });
    }
    return this.__userInstancePromise;
  }

  async fetch(request) {
    this.__beginEvent();
    try {
      const instance = await this.__getUserInstance();
      if (typeof instance.fetch !== "function") {
        return new Response("Durable Object fetch handler not found", { status: 404 });
      }
      return await instance.fetch(request);
    } catch (error) {
      if (error?.code === "CHIRIDION_QUOTA_EXCEEDED") {
        return new Response(error.message, { status: 429, headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-CamelAI-Quota-Exceeded": error.reason,
        } });
      }
      throw error;
    }
  }

  async __chiridionRunAlarm(alarmInfo) {
    this.__beginEvent();
    const instance = await this.__getUserInstance();
    if (typeof instance.alarm === "function") {
      return instance.alarm(alarmInfo);
    }
  }

  async alarm(alarmInfo) {
    return this.__chiridionRunAlarm(alarmInfo);
  }

  async webSocketMessage(ws, message) {
    this.__beginEvent();
    const instance = await this.__getUserInstance();
    if (typeof instance.webSocketMessage === "function") {
      return instance.webSocketMessage(ws, message);
    }
  }

  async webSocketClose(ws, code, reason, wasClean) {
    this.__beginEvent();
    const instance = await this.__getUserInstance();
    if (typeof instance.webSocketClose === "function") {
      return instance.webSocketClose(ws, code, reason, wasClean);
    }
  }

  async webSocketError(ws, error) {
    this.__beginEvent();
    const instance = await this.__getUserInstance();
    if (typeof instance.webSocketError === "function") {
      return instance.webSocketError(ws, error);
    }
  }

  async __chiridionCallMethod(method, args) {
    const diagnostic = appDiagnostic("app.facetRpc", this.constructor.__chiridionClassName);
    this.__beginEvent();
    diagnostic?.phase("loader.before");
    try {
      const instance = await this.__getUserInstance();
      diagnostic?.phase("loader.after");
      const fn = instance?.[method];
      if (typeof fn !== "function") {
        throw new Error("Durable Object method not found: " + method);
      }
      if (!diagnostic) return fn.apply(instance, args);
      diagnostic.phase("handler.before");
      const result = await fn.apply(instance, args);
      diagnostic.phase("handler.after", { valueType: typeof result });
      diagnostic.phase("return");
      return result;
    } catch (error) {
      diagnostic?.error("error", error);
      diagnostic?.phase("throw");
      throw error;
    }
  }
}

${readOnlyEnabled ? `const readOnlySnapshotMethod = ChiridionMeteredDurableObject.prototype.__chiridionReadOnlySnapshot;
_defineProperty(ChiridionMeteredDurableObject.prototype, "__chiridionReadOnlySnapshot", {
  value: readOnlySnapshotMethod, writable: false, configurable: false,
});

` : ''}${durableObjectExports}${readOnlyEnabled ? classNames.map((className) => `
_defineProperty(${className}.prototype, "__chiridionReadOnlySnapshot", {
  value: readOnlySnapshotMethod, writable: false, configurable: false,
});
_apply(_wmSet, readOnlyClassGuards, [${className}, createReadOnlyPrototypeGuard(${className}.prototype)]);`).join('') : ''}

export default {
  async fetch(request, env, ctx) {
    const diagnostic = appDiagnostic("app.fetch");
    const tenantEnv = buildTenantEnv(env);
    diagnostic?.phase("loader.before");
    try {
      const mod = await getUserModule();
      diagnostic?.phase("loader.after");
      const handler = mod.default;
      if (!handler || typeof handler.fetch !== "function") {
        return new Response("User worker default fetch handler not found", { status: 500 });
      }
      if (!diagnostic) return handler.fetch(request, tenantEnv, ctx);
      diagnostic.phase("handler.before");
      const response = await handler.fetch(request, tenantEnv, ctx);
      diagnostic.phase("handler.after");
      diagnostic.phase("return");
      return response;
    } catch (error) {
      diagnostic?.error("error", error);
      diagnostic?.phase("throw");
      throw error;
    }
  },
};
`;
}
