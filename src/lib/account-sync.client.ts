import { useEffect } from "react";

// Share one channel per document. BroadcastChannel excludes the sending instance.
let channel: BroadcastChannel | undefined;

function accountChannel() {
  if (typeof BroadcastChannel === "undefined") return;
  return channel ??= new BroadcastChannel("camelai:account");
}

export function announceAccountChange() {
  accountChannel()?.postMessage({ type: "account-changed" });
}

export function useAnnounceRenderedAccount(userId: string | undefined) {
  useEffect(() => {
    if (typeof window === "undefined" || !userId) return;
    let previous: string | null;
    try {
      const key = "camelai:last-account";
      previous = window.localStorage.getItem(key);
      if (previous === userId) return;
      window.localStorage.setItem(key, userId);
    } catch {
      return;
    }
    if (previous !== null) announceAccountChange();
  }, [userId]);
}

export function useReloadOnAccountChange() {
  useEffect(() => {
    const channel = accountChannel();
    if (!channel) return;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "account-changed") window.location.reload();
    };
    channel.addEventListener("message", onMessage);
    return () => channel.removeEventListener("message", onMessage);
  }, []);
}
