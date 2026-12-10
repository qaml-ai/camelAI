import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, type Location } from "react-router";
import { toast } from "sonner";

// The router can retain its Location after the purchase tracker cleans the browser URL.
// Reopening Code in the same navigation should not announce a completed checkout again.
const settledReturns = new WeakSet<Location>();

/** Observe the tree after checkout. Its edit access can lag behind Stripe's redirect. */
export function useCodeCheckoutReturn(refresh: () => void) {
  const location = useLocation();
  const [checkout] = useState(() => new URLSearchParams(location.search).get("checkout") === "success" ? location : null);
  const loading = useRef<string | number | undefined>(undefined);
  const timers = useRef<number[]>([]);
  const finalAttempt = useRef(false);

  useEffect(() => () => {
    timers.current.forEach(window.clearTimeout);
    if (loading.current !== undefined) toast.dismiss(loading.current);
  }, []);

  return useCallback((allowed: boolean) => {
    if (!checkout || settledReturns.has(checkout)) return;
    if (allowed || finalAttempt.current) {
      settledReturns.add(checkout);
      timers.current.forEach(window.clearTimeout);
      const options = { id: loading.current };
      if (allowed) toast.success("You can edit code now.", options);
      else toast("Your upgrade is still processing. Refresh in a minute to edit.", options);
      loading.current = undefined;
    } else if (!timers.current.length) {
      loading.current = toast.loading("Finishing your upgrade…");
      timers.current = [2000, 5000, 10000].map(delay => window.setTimeout(() => {
        finalAttempt.current = delay === 10000;
        refresh();
      }, delay));
    }
  }, [checkout, refresh]);
}
