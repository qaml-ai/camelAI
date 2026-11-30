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
    message: 'synthetic quota refusal',
    fields: fields as BrokeredFailure['fields'],
  };
}

describe('RPC failure ownership', () => {
  it('uses ordinary serializable records for primitive error fields', () => {
    const source = Object.assign(new Error('quota exceeded'), { code: 'DYNAMIC_QUOTA_EXCEEDED', status: 503 });
    const result = toBrokeredFailure(source);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(result.fields)).toBe(Object.prototype);
    expect(result.fields).toEqual({ code: 'DYNAMIC_QUOTA_EXCEEDED', status: 503 });
  });
  it('categorizes quota failures without logging their text', () => {
    expect(rpcErrorMetadata(new Error('Durable Object quota exceeded: private details')))
      .toEqual({ errorName: 'Error', errorCode: 'DYNAMIC_QUOTA_EXCEEDED' });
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

  it('does not evaluate metadata getters', () => {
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
      code: 'QUOTA_EXCEEDED', status: 503, retryAfter: 2, retryable: true, nullable: null,
      capability, stream, nested: { value: 'remote' },
    }, 'accessor', { get: getter, enumerable: true });

    const error = brokeredFailureToError(failure(fields));

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('Error');
    expect(error.message).toBe('synthetic quota refusal');
    expect(error).toMatchObject({ code: 'QUOTA_EXCEEDED', status: 503, retryAfter: 2, retryable: true, nullable: null });
    for (const key of ['capability', 'stream', 'nested', 'accessor']) {
      expect(Object.hasOwn(error, key)).toBe(false);
    }
    expect(getter).not.toHaveBeenCalled();
    expect(structuredClone(error).message).toBe('synthetic quota refusal');
  });

  it('does not let scalar fields overwrite the Error or change its prototype', () => {
    const fields = JSON.parse('{"code":"QUOTA_EXCEEDED","name":"poison","message":"poison","stack":"poison","cause":"poison","then":"poison","__proto__":"poison","prototype":"poison","constructor":"poison"}');
    const error = brokeredFailureToError(failure(fields));

    expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
    expect(error.name).toBe('Error');
    expect(error.message).toBe('synthetic quota refusal');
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
    const remoteFailure = failure({ code: 'QUOTA_EXCEEDED', capability: { ping() {} } });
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
    expect(error).toMatchObject({ name: 'Error', message: 'synthetic quota refusal', code: 'QUOTA_EXCEEDED' });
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
      code: 'DYNAMIC_QUOTA_EXCEEDED', capability: { ping() {} },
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
    expect(error).toMatchObject({ name: 'Error', message: 'synthetic raw rejection', code: 'DYNAMIC_QUOTA_EXCEEDED' });
    expect(Object.hasOwn(error as Error, 'capability')).toBe(false);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(events.indexOf('rpc.forward.error')).toBeGreaterThan(-1);
    expect(events.indexOf('rpc.forward.error')).toBeLessThan(events.indexOf('call.disposed'));
    expect(events).not.toContain('envelope.unwrap.before');
  });
});
