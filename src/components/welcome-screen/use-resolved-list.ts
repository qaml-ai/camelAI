import { useEffect, useState } from 'react';

function isPromiseLike<T>(
  value: T[] | Promise<T[]> | undefined,
): value is Promise<T[]> {
  return typeof (value as Promise<T[]> | undefined)?.then === 'function';
}

/** Resolve React Router deferred lists while preserving the last good value within the same workspace. */
export function useResolvedList<T>(
  value: T[] | Promise<T[]> | undefined,
  emptyValue: T[],
  workspaceId?: string | null,
): T[] {
  const [resolved, setResolved] = useState(() => ({
    workspaceId, items: Array.isArray(value) ? value : emptyValue,
  }));

  useEffect(() => {
    if (Array.isArray(value)) {
      setResolved({ workspaceId, items: value });
      return;
    }
    if (!isPromiseLike(value)) {
      setResolved({ workspaceId, items: emptyValue });
      return;
    }
    let cancelled = false;
    value.then(
      (next) => {
        if (!cancelled) setResolved({ workspaceId, items: next });
      },
      () => {
        if (!cancelled) setResolved({ workspaceId, items: emptyValue });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [emptyValue, value, workspaceId]);

  return resolved.workspaceId === workspaceId ? resolved.items : emptyValue;
}
