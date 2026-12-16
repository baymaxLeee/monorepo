import { Skeleton } from "@repo/design-system";
import { getErrorMessage } from "@repo/shared";
import { getDesktopBridge } from "@repo/shared/desktop";
import { useEffect, useState } from "react";
import { Navigate, useNavigate, useParams } from "react-router-dom";

import { LocalSession } from "./LocalSession";
import { LocalChatTransport, type LocalChatSnapshot } from "./transport";

export function Component() {
  const bridge = getDesktopBridge();
  const { id } = useParams();
  const navigate = useNavigate();
  const [loaded, setLoaded] = useState<{ sessionSnapshot: LocalChatSnapshot; transport: LocalChatTransport } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!bridge || !id) return;
    let mounted = true;
    let activeLoaded = false;
    const transport = new LocalChatTransport(bridge, id);
    setLoaded(null);
    setError(null);
    const load = () =>
      void transport
        .load()
        .then((sessionSnapshot) => {
          if (mounted) {
            activeLoaded = true;
            setError(null);
            setLoaded({ sessionSnapshot, transport });
          } else transport.dispose();
        })
        .catch((cause) => {
          if (mounted) setError(getErrorMessage(cause));
        });
    load();
    const off = bridge.subscribe((event) => {
      if (event.type === "runtime-ready" && !activeLoaded) load();
    });
    return () => {
      mounted = false;
      off();
      transport.dispose();
    };
  }, [bridge, id]);

  if (!id) return <Navigate to="/platform/chat/conversations?location=local" replace />;
  if (!bridge) {
    return (
      <p role="alert" className="p-14 text-sm">
        请使用桌面应用打开此本地会话。
      </p>
    );
  }
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {error ? (
        <p role="alert" className="p-4 text-sm text-destructive">
          {error}
        </p>
      ) : loaded?.sessionSnapshot.id === id ? (
        <LocalSession
          key={id}
          bridge={bridge}
          initial={loaded.sessionSnapshot}
          transport={loaded.transport}
          onOpenFork={(next) => void navigate(`/platform/chat/local/${next}`)}
        />
      ) : (
        <Skeleton className="m-6 h-32" />
      )}
    </div>
  );
}
