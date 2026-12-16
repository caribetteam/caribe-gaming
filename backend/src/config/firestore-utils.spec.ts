import { afterEach, describe, expect, it, vi } from 'vitest';

const runTransactionMock = vi.fn();
vi.mock('./firebase.js', () => ({ getDb: () => ({ runTransaction: runTransactionMock }) }));

const { runTransaction } = await import('./firestore-utils.js');

const quota = () => Object.assign(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'), { code: 8 });
const aborted = () => Object.assign(new Error('10 ABORTED: contention'), { code: 10 });

/** Como o SDK: roda a função uma vez (maxAttempts: 1) e, se ela falhar, rejeita com o erro dado. */
function sdkRunningOnce(outerError?: (inner: unknown) => unknown) {
  runTransactionMock.mockImplementation(async (fn: (t: unknown) => Promise<unknown>, options: { maxAttempts?: number }) => {
    expect(options).toEqual({ maxAttempts: 1 });
    try {
      return await fn({});
    } catch (inner) {
      throw outerError ? outerError(inner) : inner;
    }
  });
}

describe('runTransaction', () => {
  afterEach(() => runTransactionMock.mockReset());

  it('fails at once when the quota is exhausted (no retries for minutes)', async () => {
    sdkRunningOnce();
    const fn = vi.fn().mockRejectedValue(quota());
    await expect(runTransaction(fn)).rejects.toMatchObject({ code: 8 });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('reports the quota error even when the SDK rethrows a different rollback error', async () => {
    sdkRunningOnce(() => Object.assign(new Error('3 INVALID_ARGUMENT'), { code: 3 }));
    await expect(runTransaction(vi.fn().mockRejectedValue(quota()))).rejects.toMatchObject({ code: 8 });
  });

  it('fails at once when the commit hits the quota', async () => {
    runTransactionMock.mockRejectedValue(quota());
    await expect(runTransaction(async () => 1)).rejects.toMatchObject({ code: 8 });
    expect(runTransactionMock).toHaveBeenCalledTimes(1);
  });

  it('retries a contention conflict (ABORTED) and returns the result', async () => {
    runTransactionMock.mockRejectedValueOnce(aborted()).mockRejectedValueOnce(aborted()).mockResolvedValue('ok');
    await expect(runTransaction(async () => 'ok')).resolves.toBe('ok');
    expect(runTransactionMock).toHaveBeenCalledTimes(3);
  });

  it('gives up after 5 conflicts', async () => {
    runTransactionMock.mockRejectedValue(aborted());
    await expect(runTransaction(async () => 1)).rejects.toMatchObject({ code: 10 });
    expect(runTransactionMock).toHaveBeenCalledTimes(5);
  });

  it('does not retry an error thrown on purpose by the transaction (e.g. 409)', async () => {
    sdkRunningOnce();
    const erro = Object.assign(new Error('pedido já pago'), { statusCode: 409 });
    const fn = vi.fn().mockRejectedValue(erro);
    await expect(runTransaction(fn)).rejects.toBe(erro);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
