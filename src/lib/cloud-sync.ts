'use client';

import { createClient } from '@/lib/supabase/client';
import { useDataStore, DataStoreState, reconcileAllocationsWithOrders } from '@/stores/data-store';
import { useOrdersStore } from '@/stores/orders-store';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { useAuthStore } from '@/stores/auth-store';
import { Order } from '@/types/database';
import { getEffectiveOrderStatus } from '@/lib/test-data-filter';
import { applyCatalogChanges, backfillLegacyProjects, catalogKeys, diffCatalog, mergeCatalogChanges, summarizeWorkspace } from '@/lib/catalog-sync';
import type { CatalogChanges, CloudCatalogPayload } from '@/lib/catalog-sync';

export interface CloudSyncSnapshot {
  workspace_id: string;
  catalog_data: CloudCatalogPayload;
  orders_data: Order[];
  updated_at: string;
  updated_by?: string;
}

const DEFAULT_WORKSPACE_ID = 'ws-hac-cam-studio';
const SYNC_CHANNEL_NAME = 'eventmate_cloud_sync_channel';

// Unique client identifier per browser session to prevent echo loops
function getOrCreateClientId(): string {
  if (typeof window === 'undefined') return 'server';
  let id = sessionStorage.getItem('eventmate_client_sync_id');
  if (!id) {
    id = `client-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 7)}`;
    sessionStorage.setItem('eventmate_client_sync_id', id);
  }
  return id;
}

let isInitialized = false;
let syncChannel: ReturnType<ReturnType<typeof createClient>['channel']> | null = null;
let saveDebounceTimer: NodeJS.Timeout | null = null;
let isApplyingRemoteUpdate = false;
const latestSnapshots = new Map<string, number>();
const pendingCatalogs = new Map<string, CatalogChanges>();
const catalogSaves = new Map<string, Promise<boolean>>();

function pendingCatalog(workspaceId: string): CatalogChanges {
  if (!pendingCatalogs.has(workspaceId)) {
    try {
      pendingCatalogs.set(workspaceId, JSON.parse(localStorage.getItem(`eventmate_catalog_pending:${workspaceId}`) || '{}'));
    } catch {
      pendingCatalogs.set(workspaceId, {});
    }
  }
  return pendingCatalogs.get(workspaceId)!;
}

function storePendingCatalog(workspaceId: string, changes: CatalogChanges) {
  pendingCatalogs.set(workspaceId, changes);
  try {
    const key = `eventmate_catalog_pending:${workspaceId}`;
    if (Object.keys(changes).length) localStorage.setItem(key, JSON.stringify(changes));
    else localStorage.removeItem(key);
  } catch (error) {
    console.warn('[CloudSync] Could not retain pending catalog changes on disk:', error);
  }
}

function localCatalog(data = useDataStore.getState()): CloudCatalogPayload {
  return {
    events: data.events,
    booths: data.booths,
    categories: data.categories,
    products: data.products,
    variants: data.variants,
    allocations: data.allocations,
    workspaces: useWorkspaceStore.getState().workspaces.map(summarizeWorkspace),
  };
}

function shouldKeepLocalOrder(localOrder: Order, incomingOrder: Order): boolean {
  const localStatus = getEffectiveOrderStatus(localOrder);
  const incomingStatus = getEffectiveOrderStatus(incomingOrder);
  const localIsTerminal = localStatus === 'cancelled' || localStatus === 'refunded';
  const incomingIsTerminal = incomingStatus === 'cancelled' || incomingStatus === 'refunded';

  // A completed copy from an older device must never resurrect a voided/refunded order.
  if (localIsTerminal && !incomingIsTerminal) return true;

  const localUpdatedAt = Date.parse(localOrder.updated_at || '');
  const incomingUpdatedAt = Date.parse(incomingOrder.updated_at || '');
  return Number.isFinite(localUpdatedAt) && Number.isFinite(incomingUpdatedAt) && localUpdatedAt > incomingUpdatedAt;
}

/**
 * Initializes the two-way Realtime & Cloud sync engine with Supabase.
 */
export function initCloudSync(workspaceId = DEFAULT_WORKSPACE_ID) {
  if (typeof window === 'undefined' || isInitialized) return;
  isInitialized = true;

  const clientId = getOrCreateClientId();
  const supabase = createClient();
  const workspaceStore = useWorkspaceStore.getState();

  // 1. Initial hydration: Fetch latest snapshot from Supabase table
  fetchCloudSnapshot(workspaceId);

  // 2. Setup Realtime Channel (Both Database changes & Mesh Broadcast)
  try {
    syncChannel = supabase.channel(SYNC_CHANNEL_NAME, {
      config: { broadcast: { self: false } },
    });

    // Layer A: Listen for database changes on public.app_sync_state
    syncChannel.on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'app_sync_state',
        filter: `workspace_id=eq.${workspaceId}`,
      },
      (payload) => {
        const snapshot = payload.new as CloudSyncSnapshot;
        if (snapshot.workspace_id === workspaceId && snapshot.updated_by !== clientId) {
          applyCloudSnapshot(snapshot);
        }
      }
    );

    // Layer B: Refresh from storage when another client sends a sync notification.
    syncChannel.on(
      'broadcast',
      { event: 'CATALOG_UPDATE' },
      ({ payload }: { payload: { clientId: string } }) => {
        if (payload && payload.clientId !== clientId) {
          void fetchCloudSnapshot(workspaceId);
        }
      }
    );

    syncChannel.on(
      'broadcast',
      { event: 'ORDER_UPSERT' },
      ({ payload }: { payload: { clientId: string; order: Order } }) => {
        if (payload && payload.clientId !== clientId) {
          void fetchCloudSnapshot(workspaceId);
        }
      }
    );

    // Layer C: Realtime Force-Logout Broadcast when account password is randomized / recycled
    syncChannel.on(
      'broadcast',
      { event: 'FORCE_LOGOUT_ACCOUNT' },
      ({ payload }: { payload: { accountId: string; username: string; newSessionEpoch: number } }) => {
        if (payload) {
          try {
            const authState = useAuthStore.getState();
            if (
              authState.user &&
              (authState.user.id === payload.accountId ||
                authState.user.username?.toLowerCase() === payload.username.toLowerCase())
            ) {
              console.warn('[CloudSync] Account session invalidated remotely by admin. Logging out...');
              authState.logout();
              if (typeof window !== 'undefined' && !window.location.pathname.includes('/login')) {
                window.location.assign(new URL('/login?reason=forced_logout', window.location.origin));
              }
            }
          } catch (e) {
            console.warn('[CloudSync] Error handling force logout broadcast:', e);
          }
        }
      }
    );

    syncChannel.subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        void fetchCloudSnapshot(workspaceId);
      } else if (status === 'CHANNEL_ERROR') {
        workspaceStore.setSyncState('pending');
      }
    });
  } catch (err) {
    console.warn('[CloudSync] Realtime channel subscription fallback:', err);
  }

  // 3. Setup Zustand auto-sync subscribers: Any local edits automatically sync to cloud & peers
  setupStoreSubscribers(workspaceId);
  const refresh = () => void fetchCloudSnapshot(workspaceId);
  window.addEventListener('online', refresh);
  window.addEventListener('focus', refresh);
  useAuthStore.subscribe((state, previous) => {
    if (state.canEditData() && state.user !== previous.user) refresh();
  });
}

/**
 * Automatically listens to Zustand store changes and pushes deltas to peers & cloud
 */
function setupStoreSubscribers(workspaceId: string) {
  // Listen to useDataStore (Products, Variants, Categories, Events, Booths, Allocations)
  useDataStore.subscribe((state, prevState) => {
    if (isApplyingRemoteUpdate) return;

    // Guard: Only authenticated users with edit permissions can push catalog changes to cloud/peers
    const authState = useAuthStore.getState();
    if (!authState.canEditData()) return;

    queueCatalogChanges(diffCatalog(localCatalog(prevState), localCatalog(state)), workspaceId);
  });

  useWorkspaceStore.subscribe((state, previous) => {
    if (isApplyingRemoteUpdate || state.workspaces === previous.workspaces || !useAuthStore.getState().canEditData()) return;
    queueCatalogChanges(diffCatalog(
      { workspaces: previous.workspaces.map(summarizeWorkspace) },
      { workspaces: state.workspaces.map(summarizeWorkspace) },
    ), workspaceId);
  });

  // Listen to useOrdersStore (Orders)
  useOrdersStore.subscribe((state, prevState) => {
    if (isApplyingRemoteUpdate) return;

    // Guard: Only logged-in users with order creation permission can sync orders
    const authUser = useAuthStore.getState().user;
    const canSyncOrder = authUser && ['owner', 'admin', 'manager', 'cashier', 'collab_partner'].includes(authUser.role);
    if (!canSyncOrder) return;

    if (state.orders !== prevState.orders && state.orders.length > 0) {
      const previousOrdersById = new Map(prevState.orders.map((order) => [order.id, order]));
      const changedOrders = state.orders.filter((order) => {
        const previous = previousOrdersById.get(order.id);
        return !previous || previous.updated_at !== order.updated_at || previous.order_status !== order.order_status;
      });

      changedOrders.forEach(syncOrderCreated);
    }
  });
}

/**
 * Fetch latest snapshot from Supabase table
 */
export async function fetchCloudSnapshot(workspaceId = DEFAULT_WORKSPACE_ID): Promise<boolean> {
  const workspaceStore = useWorkspaceStore.getState();
  workspaceStore.setSyncState('syncing');

  try {
    const supabase = createClient();
    const { data, error } = await supabase
      .from('app_sync_state')
      .select('*')
      .eq('workspace_id', workspaceId)
      .maybeSingle();

    if (error) {
      console.warn('[CloudSync] Could not load cloud snapshot:', error.message);
      workspaceStore.setSyncState('syncFailed');
      return false;
    }

    if (data) {
      applyCloudSnapshot(data as CloudSyncSnapshot);
      if (useAuthStore.getState().canEditData() && Object.keys(pendingCatalog(workspaceId)).length) {
        return pushFullStateToCloud(workspaceId);
      }
      updateSyncStatus(workspaceId);
      return true;
    } else {
      if (useAuthStore.getState().canEditData()) return pushFullStateToCloud(workspaceId);
      workspaceStore.setSyncState('online');
      return false;
    }
  } catch (err) {
    console.warn('[CloudSync] Error fetching snapshot:', err);
    workspaceStore.setSyncState('syncFailed');
    return false;
  }
}

/**
 * Apply cloud snapshot into local Zustand stores
 */
export function applyCloudSnapshot(snapshot: CloudSyncSnapshot) {
  if (!snapshot) return;
  const revision = Date.parse(snapshot.updated_at);
  if (revision < (latestSnapshots.get(snapshot.workspace_id) ?? 0)) return;
  latestSnapshots.set(snapshot.workspace_id, revision);
  const wasApplyingRemoteUpdate = isApplyingRemoteUpdate;
  isApplyingRemoteUpdate = true;

  try {
    const { catalog_data, orders_data } = snapshot;
    if (catalog_data) {
      const workspaceId = snapshot.workspace_id;
      const pending = pendingCatalog(workspaceId);
      const catalog = applyCatalogChanges(catalog_data, pending);
      const changes = backfillLegacyProjects(localCatalog(), catalog);
      for (const key of catalogKeys) {
        const queuedIds = new Set(pending[key]?.map((change) => change.id));
        const entries = changes[key]?.filter((change) => !queuedIds.has(change.id));
        if (entries?.length) changes[key] = entries;
        else delete changes[key];
      }
      if (useAuthStore.getState().canEditData()) {
        // Publish existing project identities so cloud products can be found on another device.
        queueCatalogChanges(changes, workspaceId);
      }
      applyCatalogDelta(applyCatalogChanges(catalog, changes), workspaceId);
    }

    if (orders_data && Array.isArray(orders_data)) {
      const ordersStore = useOrdersStore.getState();
      const currentOrders = ordersStore.orders;
      const existingIds = new Set(currentOrders.map((o) => o.id));

      const merged = [...currentOrders];
      const terminalOrdersToRepair: Order[] = [];
      for (const remoteOrder of orders_data) {
        if (!existingIds.has(remoteOrder.id)) {
          merged.unshift(remoteOrder);
          existingIds.add(remoteOrder.id);
        } else {
          const idx = merged.findIndex((o) => o.id === remoteOrder.id);
          if (idx !== -1 && shouldKeepLocalOrder(merged[idx], remoteOrder)) {
            if (getEffectiveOrderStatus(merged[idx]) !== getEffectiveOrderStatus(remoteOrder)) {
              terminalOrdersToRepair.push(merged[idx]);
            }
          } else if (idx !== -1) {
            merged[idx] = remoteOrder;
          }
        }
      }
      useOrdersStore.setState({ orders: merged });

      // Automatically reconcile inventory allocations with authoritative orders
      reconcileAllocationsWithOrders(merged);

      // Repair the cloud snapshot when it contained a stale completed copy.
      terminalOrdersToRepair.forEach(syncOrderCreated);
    }
  } finally {
    isApplyingRemoteUpdate = wasApplyingRemoteUpdate;
  }
}

/**
 * Apply authoritative catalog updates into useDataStore (Overwrites cleanly so deletions propagate)
 */
export function applyCatalogDelta(delta: CloudCatalogPayload, workspaceId = DEFAULT_WORKSPACE_ID) {
  const wasApplyingRemoteUpdate = isApplyingRemoteUpdate;
  isApplyingRemoteUpdate = true;
  const completedEventsToRepair: NonNullable<CloudCatalogPayload['events']> = [];
  try {
    const updates: Partial<DataStoreState> = {};

    if (Array.isArray(delta.products)) {
      updates.products = delta.products;
    }

    if (Array.isArray(delta.variants)) {
      updates.variants = delta.variants;
    }

    if (Array.isArray(delta.categories)) {
      updates.categories = delta.categories;
    }

    if (Array.isArray(delta.events)) {
      const localEvents = useDataStore.getState().events;
      const localEventsById = new Map(localEvents.map((event) => [event.id, event]));
      updates.events = delta.events.map((incomingEvent) => {
        const localEvent = localEventsById.get(incomingEvent.id);
        const sameSchedule = localEvent &&
          Date.parse(localEvent.start_date) === Date.parse(incomingEvent.start_date) &&
          Date.parse(localEvent.end_date) === Date.parse(incomingEvent.end_date);

        // A stale snapshot from another device must not reopen an event that this
        // device already marked completed for the same schedule.
        if (sameSchedule && localEvent.status === 'completed' && incomingEvent.status !== 'completed') {
          completedEventsToRepair.push(localEvent);
          return localEvent;
        }

        return incomingEvent;
      });
    }

    if (Array.isArray(delta.booths)) {
      updates.booths = delta.booths;
    }

    if (Array.isArray(delta.allocations)) {
      updates.allocations = delta.allocations;
    }

    if (Object.keys(updates).length > 0) {
      useDataStore.setState(updates);
    }
    if (Array.isArray(delta.workspaces)) {
      const { activeWorkspace, workspaces } = useWorkspaceStore.getState();
      const localById = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
      const next = delta.workspaces.map((workspace) => ({
        owner_id: '', updated_at: '', ...localById.get(workspace.id), ...workspace,
      }));
      const defaultWorkspace = localById.get(DEFAULT_WORKSPACE_ID);
      if (defaultWorkspace && !next.some((workspace) => workspace.id === DEFAULT_WORKSPACE_ID)) next.unshift(defaultWorkspace);
      useWorkspaceStore.setState({
        workspaces: next,
        activeWorkspace: next.find((workspace) => workspace.id === activeWorkspace?.id) ?? next[0] ?? null,
      });
    }
  } finally {
    isApplyingRemoteUpdate = wasApplyingRemoteUpdate;
  }
  if (useAuthStore.getState().canEditData()) {
    queueCatalogChanges({ events: completedEventsToRepair.map((row) => ({ id: row.id, row })) }, workspaceId);
  }
}

/**
 * Apply single order upsert into useOrdersStore
 */
export function applyOrderUpsert(order: Order) {
  if (!order || !order.id) return;
  const wasApplyingRemoteUpdate = isApplyingRemoteUpdate;
  isApplyingRemoteUpdate = true;
  try {
    const ordersStore = useOrdersStore.getState();
    const currentOrders = ordersStore.orders;
    const idx = currentOrders.findIndex((o) => o.id === order.id);

    if (idx !== -1 && shouldKeepLocalOrder(currentOrders[idx], order)) {
      syncOrderCreated(currentOrders[idx]);
    } else if (idx !== -1) {
      const updated = [...currentOrders];
      updated[idx] = order;
      useOrdersStore.setState({ orders: updated });
    } else {
      useOrdersStore.setState({ orders: [order, ...currentOrders] });
    }
  } finally {
    isApplyingRemoteUpdate = wasApplyingRemoteUpdate;
  }
}

function queueCatalogChanges(changes: CatalogChanges, workspaceId: string) {
  for (const key of catalogKeys) {
    if (!changes[key]?.length) delete changes[key];
  }
  if (!Object.keys(changes).length) return;
  storePendingCatalog(workspaceId, mergeCatalogChanges(pendingCatalog(workspaceId), changes));
  useWorkspaceStore.getState().setSyncState('pending');
  if (saveDebounceTimer) clearTimeout(saveDebounceTimer);
  saveDebounceTimer = setTimeout(() => {
    void pushFullStateToCloud(workspaceId);
  }, 400);
}

function updateSyncStatus(workspaceId: string) {
  const pending = Object.keys(pendingCatalog(workspaceId)).length > 0 ||
    useOrdersStore.getState().orders.some((order) => order.sync_status === 'pending_sync');
  useWorkspaceStore.getState().setSyncState(pending ? 'pending' : 'synced');
}

/**
 * Triggers an order sync to Supabase & peer devices
 */
export function syncOrderCreated(order: Order) {

  // One persistence path for automatic sync and manual retries.
  useOrdersStore.setState((state) => ({ orders: state.orders.map((item) =>
    item.id === order.id && item.updated_at === order.updated_at
      ? { ...item, sync_status: 'pending_sync' } : item) }));
  void useOrdersStore.getState().syncPendingOrders().catch(() =>
    useWorkspaceStore.getState().setSyncState('pending'));

}

/** Serialize catalog writes in this browser and retry if another device saves first. */
export function pushFullStateToCloud(workspaceId = DEFAULT_WORKSPACE_ID): Promise<boolean> {
  const running = catalogSaves.get(workspaceId);
  if (running) return running;

  const save = saveCatalog(workspaceId).finally(() => catalogSaves.delete(workspaceId));
  catalogSaves.set(workspaceId, save);
  return save;
}

async function saveCatalog(workspaceId: string): Promise<boolean> {
  if (!useAuthStore.getState().canEditData()) return false;
  const clientId = getOrCreateClientId();
  const workspaceStore = useWorkspaceStore.getState();
  try {
    const supabase = createClient();
    for (let attempt = 0; attempt < 4; attempt++) {
      const { data: remote, error: readError } = await supabase.from('app_sync_state')
        .select('catalog_data,updated_at').eq('workspace_id', workspaceId).maybeSingle();
      if (readError) throw readError;
      if (!useAuthStore.getState().canEditData()) return false;

      const pending = pendingCatalog(workspaceId);
      if (remote && !Object.keys(pending).length) {
        updateSyncStatus(workspaceId);
        return true;
      }

      const catalog = applyCatalogChanges(remote?.catalog_data ?? localCatalog(), pending);
      const revision = Math.max(Date.now(), remote ? Date.parse(remote.updated_at) + 1 : 0);
      const updated = { catalog_data: catalog, updated_at: new Date(revision).toISOString(), updated_by: clientId };
      if (remote) {
        const { error, data } = await supabase.from('app_sync_state').update(updated)
          .eq('workspace_id', workspaceId).eq('updated_at', remote.updated_at).select('workspace_id');
        if (error) throw error;
        if (!data?.length) continue;
      } else {
        const { error } = await supabase.from('app_sync_state')
          .insert({ ...updated, workspace_id: workspaceId, orders_data: [] });
        if (error?.code === '23505') continue;
        if (error) throw error;
      }

      const remaining = pendingCatalog(workspaceId);
      const unsaved: CatalogChanges = {};
      for (const key of catalogKeys) {
        const saved = new Set(pending[key]);
        const entries = remaining[key]?.filter((change) => !saved.has(change));
        if (entries?.length) unsaved[key] = entries;
      }
      storePendingCatalog(workspaceId, unsaved);
      if (revision >= (latestSnapshots.get(workspaceId) ?? 0)) {
        latestSnapshots.set(workspaceId, revision);
        applyCatalogDelta(applyCatalogChanges(catalog, unsaved), workspaceId);
      }
      updateSyncStatus(workspaceId);

      // Peers fetch the committed snapshot, including when database Realtime is unavailable.
      void syncChannel?.send({ type: 'broadcast', event: 'CATALOG_UPDATE', payload: { clientId } });
      if (!Object.keys(unsaved).length) return true;
    }
  } catch (error) {
    console.warn('[CloudSync] Could not save cloud catalog:', error);
  }

  workspaceStore.setSyncState('syncFailed');
  return false;
}

/**
 * Broadcasts a force-logout signal across peer devices via Supabase mesh and local tabs via BroadcastChannel.
 */
export function broadcastForceLogout(accountId: string, username: string, newSessionEpoch: number) {
  // 1. Supabase Realtime Mesh Broadcast to other connected phones / tablets / laptops
  try {
    if (syncChannel) {
      syncChannel.send({
        type: 'broadcast',
        event: 'FORCE_LOGOUT_ACCOUNT',
        payload: { accountId, username, newSessionEpoch },
      });
    }
  } catch (err) {
    console.warn('[CloudSync] Could not broadcast force logout over realtime channel:', err);
  }

  // 2. Local BroadcastChannel for other tabs & windows in the current browser
  if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
    try {
      const bc = new BroadcastChannel('eventmate_auth_events');
      bc.postMessage({ type: 'FORCE_LOGOUT_ACCOUNT', accountId, username, newSessionEpoch });
      bc.close();
    } catch {
      // ignore
    }
  }
}
