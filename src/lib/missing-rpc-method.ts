/**
 * Durable Object code updates can be deferred after a Worker deploy, so the new
 * Worker may call a method an instance still running older code lacks. Its
 * error names the method ("The RPC receiver does not implement the method
 * "<name>"", or "does not implement "<name>"" on older runtimes).
 */
export function isMissingRpcMethod(error: unknown, methodName: string): boolean {
  return error instanceof Error && (
    error.message.includes(`does not implement the method "${methodName}"`) ||
    error.message.includes(`does not implement "${methodName}"`)
  );
}
