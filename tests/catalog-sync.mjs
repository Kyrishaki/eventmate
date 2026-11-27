import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const workspaceId = 'ws-hac-cam-studio';
const project = { id: 'project-1', name: 'Project', currency: 'VND', created_at: '2026-11-01' };
const product = (id, name = id) => ({ id, name, workspace_id: project.id });
const original = product('original');
const legacy = product('legacy');
let remote = {
  workspace_id: workspaceId,
  catalog_data: { products: [original] },
  orders_data: [{ id: 'existing-order', sync_status: 'synced' }],
  updated_at: '2026-11-01T00:00:00Z',
};
let online = true;
let beforeWrite;

function readRow() {
  return { eq: () => ({ maybeSingle: async () => online ? { data: structuredClone(remote) } : { error: { message: 'offline' } } }) };
}

const client = {
  channel: () => ({ on() {}, send() {}, subscribe() {} }),
  from: () => ({
    select: readRow,
    update: (update) => ({ eq: () => ({ eq: (_column, revision) => ({ select: async () => {
      beforeWrite?.();
      beforeWrite = undefined;
      if (remote.updated_at !== revision) return { data: [] };
      remote = { ...remote, ...structuredClone(update) };
      return { data: [{ workspace_id: workspaceId }] };
    } }) }) }),
  }),
};

function store(initial) {
  let state = initial;
  const listeners = [];
  return {
    getState: () => state,
    setState: (patch) => {
      const previous = state;
      state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
      listeners.forEach((listener) => listener(state, previous));
    },
    subscribe: (listener) => listeners.push(listener),
  };
}

function device(id, initial, disk = new Map()) {
  const storage = {
    getItem: (key) => disk.get(key),
    setItem: (key, value) => disk.set(key, value),
    removeItem: (key) => disk.delete(key),
  };
  const catalog = store({ products: [], variants: [], ...initial.catalog });
  const workspaces = store({ workspaces: [], setSyncState() {}, ...initial.projects });
  const orders = store({ orders: [] });
  const modules = {
    '@/lib/supabase/client': { createClient: () => client },
    '@/stores/data-store': { useDataStore: catalog, reconcileAllocationsWithOrders() {} },
    '@/stores/workspace-store': { useWorkspaceStore: workspaces },
    '@/stores/orders-store': { useOrdersStore: orders },
    '@/stores/auth-store': { useAuthStore: store({ canEditData: () => true }) },
    '@/lib/test-data-filter': { getEffectiveOrderStatus: (order) => order.order_status },
  };
  function load(path) {
    const exports = {};
    const code = ts.transpileModule(fs.readFileSync(path, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    vm.runInNewContext(code, {
      exports,
      require: (name) => modules[name] ?? assert.fail(`Unexpected import ${name}`),
      window: { addEventListener() {} },
      console: { warn() {} },
      localStorage: storage,
      sessionStorage: { getItem: () => id },
      setTimeout() {},
      clearTimeout() {},
    });
    return exports;
  }
  modules['@/lib/order-cloud-sync'] = load('src/lib/order-cloud-sync.ts');
  modules['@/lib/catalog-sync'] = load('src/lib/catalog-sync.ts');
  return { sync: load('src/lib/cloud-sync.ts'), catalog, workspaces, disk };
}

async function run() {
  const first = device('first', {
    catalog: { products: [product('original', 'Stale copy'), legacy] },
    projects: { workspaces: [project], activeWorkspace: project },
  });
  first.sync.initCloudSync();
  assert.equal(await first.sync.fetchCloudSnapshot(), true);
  assert.equal(remote.catalog_data.workspaces[0].id, project.id);
  assert.deepEqual(remote.catalog_data.products, [original, legacy]);

  const second = device('second', {});
  assert.equal(await second.sync.fetchCloudSnapshot(), true);
  assert.equal(second.workspaces.getState().activeWorkspace.id, project.id);
  assert.deepEqual(second.catalog.getState().products, [original, legacy]);

  online = false;
  const offlineProduct = product('offline');
  first.catalog.setState({ products: [original, legacy, offlineProduct] });
  assert.equal(await first.sync.pushFullStateToCloud(), false);

  online = true;
  const concurrent = product('concurrent');
  beforeWrite = () => {
    remote.catalog_data.products.push(concurrent);
    remote.updated_at = new Date(Date.parse(remote.updated_at) + 1).toISOString();
  };
  const reloaded = device('reloaded', {}, first.disk);
  assert.equal(await reloaded.sync.fetchCloudSnapshot(), true);
  assert.deepEqual(remote.catalog_data.products, [original, legacy, concurrent, offlineProduct]);
  assert.equal(remote.orders_data[0].id, 'existing-order');
  assert.equal(first.disk.size, 0);

  assert.equal(await second.sync.fetchCloudSnapshot(), true);
  assert.deepEqual(second.catalog.getState().products, remote.catalog_data.products);
  console.log('PASS: legacy project recovery, cross-device catalog, offline reload, concurrent catalog save, order retention');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
