import type { RankingItem } from '../../types/cloudsub.ts';
import type { embyProxyManager } from '../embyProxy.ts';
import type { store } from '../store.ts';

export type StoreInstance = typeof store;
export type EmbyProxyManagerInstance = typeof embyProxyManager;

export interface BaseRouteDeps {
  store: StoreInstance;
  embyProxyManager: EmbyProxyManagerInstance;
  port: number;
}

export interface RankingHelpers {
  cacheRankingsInStore: (items: RankingItem[]) => void;
  prepareForWebRanking: (item: RankingItem) => RankingItem;
}

export interface TmdbRouteDeps extends BaseRouteDeps, RankingHelpers {}

export type ReconcileEmbyProxyFn = () => ReturnType<EmbyProxyManagerInstance['reconcile']>;

export interface SettingsRouteDeps extends BaseRouteDeps {
  reconcileEmbyProxy: ReconcileEmbyProxyFn;
}
