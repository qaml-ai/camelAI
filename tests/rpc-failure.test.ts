import { describe, expect, it, vi } from 'vitest';
import {
  brokeredFailureToError,
  forwardRpcResult,
  rpcErrorMetadata,
  toBrokeredFailure,
  unwrapRpcOutcome,
  type BrokeredFailure,
} from '../workers/main/src/rpc-result';

function failure(fields?: object): BrokeredFailure {
  return {
    __brokerFailure: true,
    name: 'Error',
    message: 'synthetic migration refusal',
    fields: fields as BrokeredFailure['fields'],
  };
}

describe('RPC failure ownership', () => {
  it('uses ordinary serializable records for primitive error fields', () => {
    const source = Object.assign(new Error('migration pending'), { code: 'DYNAMIC_MIGRATION_PENDING', status: 503 });
    const result = toBrokeredFailure(source);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(result.fields)).toBe(Object.prototype);
    expect(result.fields).toEqual({ code: 'DYNAMIC_MIGRATION_PENDING', status: 503 });
  });
  it.each([
    ['WfP hex id has already been adopted by another name', 'LEGACY_NAME_CONFLICT'],
    ['Cannot replace an existing named destination with different named state', 'LEGACY_NAMED_STATE_CONFLICT'],
    ['Legacy routing coordination timed out', 'LEGACY_CONTROL_TIMEOUT'],
  ])('categorizes platform failure %s without logging its text', (message, errorCode) => {
    expect(rpcErrorMetadata(new Error(message))).toEqual({ errorName: 'Error', errorCode });
  });

  it('logs only a generic category for custom tenant names, codes and messages', () => {
    const error = Object.assign(new Error('private tenant message'), {
      name: 'private-tenant-name', code: 'PRIVATE_TENANT_CODE',
    });
    const metadata = rpcErrorMetadata(error);
    expect(metadata).toEqual({ errorName: 'CustomError', errorCode: 'RPC_FAILURE' });
    expect(JSON.stringify(metadata)).not.toContain('private');
    expect(JSON.stringify(metadata)).not.toContain('PRIVATE_TENANT_CODE');
  });

  it('recognizes the platform migration code and does not evaluate metadata getters', () => {
    expect(rpcErrorMetadata(Object.assign(new Error('migration pending'), {
      code: 'DYNAMIC_MIGRATION_PENDING',
    }))).toEqual({ errorName: 'Error', errorCode: 'DYNAMIC_MIGRATION_PENDING' });
    const getter = vi.fn(() => { throw new Error('private getter'); });
    const unknown = Object.defineProperties({}, {
      name: { get: getter }, message: { get: getter }, code: { get: getter },
    });
    expect(rpcErrorMetadata(unknown)).toEqual({ errorName: 'Error', errorCode: 'RPC_FAILURE' });
    expect(getter).not.toHaveBeenCalled();
  });

  it('copies scalar data fields while excluding capabilities, streams and accessors', () => {
    const getter = vi.fn(() => { throw new Error('must not read an RPC accessor'); });
    const capability = { ping: () => 'remote' };
    const stream = new ReadableStream({ start(controller) { controller.close(); } });
    const fields = Object.defineProperty({
      code: 'MIGRATION_PENDING', status: 503, retryAfter: 2, retryable: true, nullable: null,
      capability, stream, nested: { value: 'remote' },
    }, 'accessor', { get: getter, enumerable: true });

    const error = brokeredFailureToError(failure(fields));

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('Error');
    expect(error.message).toBe('synthetic migration refusal');
    expect(error).toMatchObject({ code: 'MIGRATION_PENDING', status: 503, retryAfter: 2, retryable: true, nullable: null });
    for (const key of ['capability', 'stream', 'nested', 'accessor']) {
      expect(Object.hasOwn(error, key)).toBe(false);
    }
    expect(getter).not.toHaveBeenCalled();
    expect(structuredClone(error).message).toBe('synthetic migration refusal');
  });

  it('does not let scalar fields overwrite the Error or change its prototype', () => {
    const fields = JSON.parse('{"code":"MIGRATION_PENDING","name":"poison","message":"poison","stack":"poison","cause":"poison","then":"poison","__proto__":"poison","prototype":"poison","constructor":"poison"}');
    const error = brokeredFailureToError(failure(fields));

    expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
    expect(error.name).toBe('Error');
    expect(error.message).toBe('synthetic migration refusal');
    expect(error.stack).not.toBe('poison');
    for (const key of ['cause', 'then', '__proto__', 'prototype', 'constructor']) {
      expect(Object.hasOwn(error, key)).toBe(false);
    }
  });

  it('does not evaluate malformed error name or message accessors', () => {
    const getter = vi.fn(() => { throw new Error('must not read an RPC accessor'); });
    const malformed = Object.defineProperties({ __brokerFailure: true }, {
      name: { get: getter, enumerable: true },
      message: { get: getter, enumerable: true },
      fields: { get: getter, enumerable: true },
    }) as BrokeredFailure;

    const error = brokeredFailureToError(malformed);

    expect(error).toBeInstanceOf(Error);
    expect(typeof error.name).toBe('string');
    expect(typeof error.message).toBe('string');
    expect(getter).not.toHaveBeenCalled();
  });

  it('detaches the rejection before disposing the reply and call, and records unwrap failure', async () => {
    const events: string[] = [];
    const remoteFailure = failure({ code: 'MIGRATION_PENDING', capability: { ping() {} } });
    const reply = {
      ok: false as const,
      error: remoteFailure,
      [Symbol.dispose]() {
        events.push('reply.disposed');
        remoteFailure.name = 'DisposedError';
        remoteFailure.message = 'disposed reply';
        remoteFailure.fields!.code = 'DISPOSED';
      },
    };
    const call = Object.assign(Promise.resolve(reply), {
      [Symbol.dispose]() { events.push('call.disposed'); },
    });
    const scope = { waitUntil: vi.fn() };

    const error = await forwardRpcResult(scope, call, unwrapRpcOutcome, (phase) => events.push(phase))
      .then(() => { throw new Error('expected rejection'); }, (rejection: unknown) => rejection);

    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ name: 'Error', message: 'synthetic migration refusal', code: 'MIGRATION_PENDING' });
    expect(Object.hasOwn(error as Error, 'capability')).toBe(false);
    expect(events).toContain('envelope.unwrap.error');
    expect(events.indexOf('envelope.unwrap.error')).toBeLessThan(events.indexOf('reply.disposed'));
    expect(events.indexOf('envelope.unwrap.error')).toBeLessThan(events.indexOf('call.disposed'));
    expect(events).not.toContain('envelope.unwrap.after');
    expect(scope.waitUntil).not.toHaveBeenCalled();
  });

  it('detaches a raw call rejection before disposing its owner exactly once', async () => {
    const events: string[] = [];
    const remoteError = Object.assign(new Error('synthetic raw rejection'), {
      code: 'DYNAMIC_MIGRATION_PENDING', capability: { ping() {} },
    });
    const dispose = vi.fn(() => {
      events.push('call.disposed');
      remoteError.message = 'disposed owner';
      remoteError.code = 'DISPOSED';
    });
    const call = Object.assign(Promise.reject(remoteError), { [Symbol.dispose]: dispose });

    const error = await forwardRpcResult({ waitUntil: vi.fn() }, call, undefined, (phase) => events.push(phase))
      .then(() => { throw new Error('expected rejection'); }, (rejection: unknown) => rejection);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBe(remoteError);
    expect(error).toMatchObject({ name: 'Error', message: 'synthetic raw rejection', code: 'DYNAMIC_MIGRATION_PENDING' });
    expect(Object.hasOwn(error as Error, 'capability')).toBe(false);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(events.indexOf('rpc.forward.error')).toBeGreaterThan(-1);
    expect(events.indexOf('rpc.forward.error')).toBeLessThan(events.indexOf('call.disposed'));
    expect(events).not.toContain('envelope.unwrap.before');
  });
});
