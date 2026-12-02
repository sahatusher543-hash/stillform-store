import * as React from "react";
import { Link } from "react-router";
import { backendConfigured, call } from "@/lib/firebase";
import { demoStore } from "@/demo/store";
import { localCatalog } from "./local";
import type { Catalog } from "./types";

// The storefront reads all content through this context. Without Firebase
// configured it shows the local demo collection; with Firebase it loads the
// published catalogue from Firestore.

export type CatalogSource = "demo" | "live";

interface CatalogState {
  catalog: Catalog;
  source: CatalogSource;
  /** Fetches the catalogue again (after an order, or a change in the dashboard). */
  reload: () => Promise<void>;
}

interface CatalogGateState {
  catalog: Catalog | null;
  source: CatalogSource;
  failed: boolean;
  retry: () => void;
  reload: () => Promise<void>;
}

const CatalogContext = React.createContext<CatalogGateState | null>(null);

const noSubscribe = () => () => undefined;
const noSnapshot = () => null;

const fetchCatalog = () => call<Catalog>("storefront_catalog");

export function CatalogProvider({ children, catalog: fixed }: { children: React.ReactNode; catalog?: Catalog }) {
  const live = !fixed && backendConfigured;
  const demo = __DEMO_DASHBOARD__ && !fixed;
  const demoCatalog = React.useSyncExternalStore(
    demo ? demoStore.subscribe : noSubscribe,
    demo ? demoStore.storefront : noSnapshot,
  );
  const [stored, setCatalog] = React.useState<Catalog | null>(fixed ?? (live ? null : localCatalog));
  const catalog = demo ? demoCatalog : stored;
  const [failed, setFailed] = React.useState(false);

  const reload = React.useCallback(async () => {
    if (!live) return;
    setFailed(false);
    setCatalog(await fetchCatalog());
  }, [live]);

  React.useEffect(() => {
    if (!live) return;
    let cancelled = false;
    fetchCatalog().then(
      (loaded) => !cancelled && setCatalog(loaded),
      () => !cancelled && setFailed(true),
    );
    return () => {
      cancelled = true;
    };
  }, [live, failed]);

  const retry = React.useCallback(() => setFailed(false), []);

  const value = React.useMemo<CatalogGateState>(
    () => ({ catalog, source: (live ? "live" : "demo") as CatalogSource, failed, retry, reload }),
    [catalog, live, failed, retry, reload],
  );

  return <CatalogContext.Provider value={value}>{children}</CatalogContext.Provider>;
}

/** Guards storefront routes until the catalog has loaded (leaves /admin unblocked). */
export function StorefrontGate({ children }: { children: React.ReactNode }) {
  const state = React.useContext(CatalogContext);
  if (!state) throw new Error("StorefrontGate must be used inside <CatalogProvider>");
  if (state.failed && !state.catalog) return <StoreUnavailable onRetry={state.retry} />;
  if (!state.catalog) return <StoreLoading />;
  return <>{children}</>;
}

function StoreLoading() {
  return (
    <div role="status" aria-label="Loading the store" className="grid min-h-svh place-items-center">
      <span className="type-wide animate-pulse text-[13px] tracking-[0.34em] text-muted-foreground motion-reduce:animate-none">STILLFORM</span>
    </div>
  );
}

function StoreUnavailable({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="mx-auto flex min-h-svh max-w-md flex-col justify-center gap-6 px-6">
      <p className="label text-muted-foreground">Store unavailable</p>
      <h1 className="type-wide text-3xl font-extralight leading-tight">The collection couldn&rsquo;t be loaded.</h1>
      <p className="text-[15px] leading-relaxed text-muted-foreground">
        Check your connection and try again. If you run this store, make sure you published <code className="text-ink">firestore.rules</code> in Firebase Console → Firestore → Rules.
      </p>
      <div className="flex flex-wrap items-center gap-6">
        <button type="button" onClick={onRetry} className="label link-draw py-1">
          Try again
        </button>
        <Link to="/admin" className="label text-muted-foreground hover:text-foreground">
          Open Studio →
        </Link>
      </div>
    </div>
  );
}

export function useCatalog(): Catalog {
  const state = React.useContext(CatalogContext);
  if (!state || !state.catalog) throw new Error("useCatalog must be used inside loaded <StorefrontGate>");
  return state.catalog;
}

export function useCatalogState(): CatalogState {
  const state = React.useContext(CatalogContext);
  if (!state) throw new Error("useCatalogState must be used inside <CatalogProvider>");
  return { catalog: state.catalog ?? localCatalog, source: state.source, reload: state.reload };
}
