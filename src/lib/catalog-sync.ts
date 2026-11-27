import type { DataStoreState } from '@/stores/data-store';
import type { Workspace } from '@/types/database';
import { orderContent } from '@/lib/order-cloud-sync';

type WorkspaceSummary = Pick<Workspace,
  'id' | 'name' | 'slug' | 'currency' | 'is_collab' | 'created_at'
>;

export const catalogKeys = ['events', 'booths', 'categories', 'products', 'variants', 'allocations', 'workspaces'] as const;
type CatalogKey = typeof catalogKeys[number];
export type CloudCatalogPayload = Partial<Pick<DataStoreState, Exclude<CatalogKey, 'workspaces'>> & {
  workspaces: WorkspaceSummary[];
}>;

type CatalogRow = NonNullable<CloudCatalogPayload[CatalogKey]>[number];
type CatalogChange = { id: string; row: CatalogRow | null; onlyIfMissing?: true };
export type CatalogChanges = Partial<Record<CatalogKey, CatalogChange[]>>;

export function summarizeWorkspace({ id, name, slug, currency, is_collab, created_at }: Workspace): WorkspaceSummary {
  return { id, name, slug, currency, is_collab: Boolean(is_collab), created_at };
}

export function diffCatalog(before: CloudCatalogPayload, after: CloudCatalogPayload): CatalogChanges {
  const changes: CatalogChanges = {};
  for (const key of catalogKeys) {
    if (!after[key] || before[key] === after[key]) continue;
    const previous = new Map(before[key]?.map((row) => [row.id, row]));
    const entries: CatalogChange[] = [];
    for (const row of after[key]) {
      const oldRow = previous.get(row.id);
      if (row !== oldRow && orderContent(row) !== orderContent(oldRow)) entries.push({ id: row.id, row });
      previous.delete(row.id);
    }
    for (const id of previous.keys()) entries.push({ id, row: null });
    if (entries.length) changes[key] = entries;
  }
  return changes;
}

export function mergeCatalogChanges(previous: CatalogChanges, next: CatalogChanges): CatalogChanges {
  const merged = { ...previous };
  for (const key of catalogKeys) {
    if (!next[key]) continue;
    const rows = new Map(previous[key]?.map((change) => [change.id, change]));
    for (const change of next[key]) {
      if (!change.onlyIfMissing || !rows.has(change.id)) rows.set(change.id, change);
    }
    merged[key] = [...rows.values()];
  }
  return merged;
}

export function applyCatalogChanges(catalog: CloudCatalogPayload, changes: CatalogChanges): CloudCatalogPayload {
  const result = { ...catalog };
  for (const key of catalogKeys) {
    if (!changes[key]) continue;
    const rows = new Map(catalog[key]?.map((row) => [row.id, row]));
    for (const { id, row, onlyIfMissing } of changes[key]) {
      if (onlyIfMissing && rows.has(id)) continue;
      if (row) rows.set(id, row);
      else rows.delete(id);
    }
    Object.assign(result, { [key]: [...rows.values()] });
  }
  return result;
}

export function backfillLegacyProjects(local: CloudCatalogPayload, remote: CloudCatalogPayload): CatalogChanges {
  const remoteProjects = new Set(remote.workspaces?.map((workspace) => workspace.id));
  const referencedProjects = new Set([
    ...(remote.products?.map((product) => product.workspace_id) ?? []),
    ...(local.products?.map((product) => product.workspace_id) ?? []),
    ...(remote.events?.map((event) => event.workspace_id) ?? []),
  ]);
  const workspaces = (local.workspaces ?? []).filter((workspace) =>
    !remoteProjects.has(workspace.id) && (!remote.workspaces || referencedProjects.has(workspace.id)));
  const legacyProjects = new Set(workspaces.filter((workspace) => workspace.created_at).map((workspace) => workspace.id));
  const remoteProductIds = new Set(remote.products?.map((product) => product.id));
  const products = local.products?.filter((product) =>
    legacyProjects.has(product.workspace_id) && !remoteProductIds.has(product.id));
  const productIds = new Set(products?.map((product) => product.id));
  const categoryIds = new Set(products?.map((product) => product.category_id));
  const remoteVariantIds = new Set(remote.variants?.map((variant) => variant.id));
  const remoteCategoryIds = new Set(remote.categories?.map((category) => category.id));
  const changes = diffCatalog({}, {
    workspaces,
    products,
    variants: local.variants?.filter((variant) => productIds.has(variant.product_id) && !remoteVariantIds.has(variant.id)),
    categories: local.categories?.filter((category) => categoryIds.has(category.id) && !remoteCategoryIds.has(category.id)),
  });
  for (const key of catalogKeys) {
    for (const change of changes[key] ?? []) change.onlyIfMissing = true;
  }
  return changes;
}
