const { app, BrowserWindow, ipcMain } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const net = require("net");
const { execFile } = require("child_process");
const crypto = require("crypto");
const Store = require("electron-store");

const store = new Store({
  name: "techbay-pos-store"
});

const APP_LOCK_CODE = "261086mahroofmk";
const BILL_LOCK_THRESHOLD = 5;

const DEFAULT_SUPABASE_URL = "https://ibqdujwkwgqptajgpjll.supabase.co/rest/v1";
const DEFAULT_SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImlicWR1andrd2dxcHRhamdwamxsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU2Nzk3ODMsImV4cCI6MjExMTI1NTc4M30.KmPNvy8aEnL3GyYS03lS0dW7slnRMaddIN0B0N_qw30";

const defaultTables = [
  { sync_id: "tbl-1", table_name: "Table 1", status: "EMPTY", active_kot_sync_id: "", branch_id: "" },
  { sync_id: "tbl-2", table_name: "Table 2", status: "EMPTY", active_kot_sync_id: "", branch_id: "" },
  { sync_id: "tbl-3", table_name: "Table 3", status: "EMPTY", active_kot_sync_id: "", branch_id: "" },
  { sync_id: "tbl-4", table_name: "Table 4", status: "EMPTY", active_kot_sync_id: "", branch_id: "" },
  { sync_id: "tbl-5", table_name: "Table 5", status: "EMPTY", active_kot_sync_id: "", branch_id: "" },
  { sync_id: "tbl-6", table_name: "Table 6", status: "EMPTY", active_kot_sync_id: "", branch_id: "" }
];

const defaultState = {
  auth: {
    authorized: false,
    clientId: "",
    clientName: "",
    accessKey: "",
    role: "owner",
    username: "",
    assignedBranchId: "",
    activeBranchId: ""
  },
  appLock: {
    locked: false,
    reason: "",
    billsGeneratedCount: 0,
    billDates: [],
    unlockedAnnualKeys: []
  },
  company: {
    name: "Techbay Store",
    tagline: "",
    phone: "",
    gstin: "",
    taxId: "",
    cashierName: "Admin",
    gstRate: 5,
    address: "",
    cloudEndpoint: DEFAULT_SUPABASE_URL,
    cloudApiKey: DEFAULT_SUPABASE_ANON_KEY
  },
  printer: {
    mode: "escpos",
    paperWidth: "80mm",
    driverDeviceName: "",
    silentDriver: false,
    escposTargetType: "share",
    escposSharePath: "\\\\localhost\\POS80",
    escposIp: "192.168.1.100",
    escposPort: 9100,
    cutPaper: true,
    autoPrintOnCharge: true
  },
  branches: [],
  branchUsers: [],
  products: [],
  customers: [],
  sales: [],
  saleReturns: [],
  purchases: [],
  purchaseReturns: [],
  expenses: [],
  tables: defaultTables,
  kots: [],
  syncQueue: []
};

let mainWindow = null;

function toMonthDay(dateInput) {
  const d = dateInput ? new Date(dateInput) : new Date();
  if (Number.isNaN(d.getTime())) return "";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}-${dd}`;
}

function evaluateAppLock(rawLock, now = new Date()) {
  const lock = {
    ...defaultState.appLock,
    ...(rawLock || {}),
    billDates: Array.isArray(rawLock?.billDates) ? [...rawLock.billDates] : [],
    unlockedAnnualKeys: Array.isArray(rawLock?.unlockedAnnualKeys) ? [...rawLock.unlockedAnnualKeys] : []
  };

  if (lock.locked === false && Number(lock.billsGeneratedCount || 0) < BILL_LOCK_THRESHOLD) {
    const todayMmDd = `${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const annualKey = `${now.getFullYear()}-${todayMmDd}`;
    if (lock.unlockedAnnualKeys.includes(annualKey)) {
      return {
        ...lock,
        locked: false,
        reason: ""
      };
    }
  }

  const count = Number(lock.billsGeneratedCount || 0);
  if (count >= BILL_LOCK_THRESHOLD) {
    return {
      ...lock,
      locked: true,
      reason: `App locked after ${count} bills generated. Enter unlock code to continue.`
    };
  }

  const todayMmDd = `${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const currentYear = String(now.getFullYear());
  const annualKey = `${currentYear}-${todayMmDd}`;

  const matchedBillDate = lock.billDates.find((entry) => {
    const rawDate = typeof entry === "string" ? entry : entry?.date;
    if (!rawDate) return false;
    const billYear = String(rawDate).slice(0, 4);
    const billMmDd = toMonthDay(rawDate);
    return billMmDd === todayMmDd && billYear && billYear !== currentYear;
  });

  if (matchedBillDate && !lock.unlockedAnnualKeys.includes(annualKey)) {
    const displayDate = typeof matchedBillDate === "string" ? matchedBillDate : matchedBillDate.date;
    return {
      ...lock,
      locked: true,
      reason: `Annual lock triggered on bill date anniversary (${todayMmDd}, originally billed ${displayDate}).`
    };
  }

  return {
    ...lock,
    locked: Boolean(lock.locked),
    reason: lock.locked ? lock.reason || "Application locked." : ""
  };
}

function getAppState() {
  const saved = store.get("posState", {});
  return {
    ...defaultState,
    ...saved,
    auth: { ...defaultState.auth, ...(saved.auth || {}) },
    appLock: evaluateAppLock(saved.appLock),
    company: { ...defaultState.company, ...(saved.company || {}) },
    printer: { ...defaultState.printer, ...(saved.printer || {}) },
    branches: Array.isArray(saved.branches) ? saved.branches : [],
    branchUsers: Array.isArray(saved.branchUsers) ? saved.branchUsers : [],
    products: Array.isArray(saved.products) ? saved.products : [],
    customers: Array.isArray(saved.customers) ? saved.customers : [],
    sales: Array.isArray(saved.sales) ? saved.sales : [],
    saleReturns: Array.isArray(saved.saleReturns) ? saved.saleReturns : [],
    purchases: Array.isArray(saved.purchases) ? saved.purchases : [],
    purchaseReturns: Array.isArray(saved.purchaseReturns) ? saved.purchaseReturns : [],
    expenses: Array.isArray(saved.expenses) ? saved.expenses : [],
    tables: Array.isArray(saved.tables) && saved.tables.length ? saved.tables : [...defaultTables],
    kots: Array.isArray(saved.kots) ? saved.kots : [],
    syncQueue: Array.isArray(saved.syncQueue) ? saved.syncQueue : []
  };
}

function saveAppState(nextState) {
  const merged = getAppState();
  const updated = {
    ...merged,
    ...(nextState || {}),
    auth: { ...merged.auth, ...((nextState && nextState.auth) || {}) },
    appLock: evaluateAppLock({ ...merged.appLock, ...((nextState && nextState.appLock) || {}) }),
    company: { ...merged.company, ...((nextState && nextState.company) || {}) },
    printer: { ...merged.printer, ...((nextState && nextState.printer) || {}) }
  };
  store.set("posState", updated);
  return updated;
}

function getSupabaseConfig(state) {
  const rawBase = (state.company && state.company.cloudEndpoint) || DEFAULT_SUPABASE_URL;
  const trimmedBase = rawBase.trim().replace(/\/+$/, "");
  const restBase = trimmedBase.endsWith("/rest/v1") ? trimmedBase : `${trimmedBase}/rest/v1`;
  const apiKey = ((state.company && state.company.cloudApiKey) || DEFAULT_SUPABASE_ANON_KEY).trim();
  return { restBase, apiKey };
}

function getHeaders(apiKey, includePrefer = false) {
  const headers = {
    apikey: apiKey,
    Authorization: `Bearer ${apiKey}`
  };
  if (includePrefer) {
    headers["Content-Type"] = "application/json";
    headers["Prefer"] = "resolution=merge-duplicates,return=representation";
  }
  return headers;
}

function parseJsonArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch (_) {}
  }
  return [];
}

function normalizeImageBase64(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim();
}

function resolveBranchIdForSync(payload, state) {
  const explicit = String(payload?.branch_id || payload?.branchId || "").trim();
  if (explicit) return explicit;
  const role = String(state?.auth?.role || "owner").toLowerCase();
  if (role === "branch") {
    return String(state?.auth?.assignedBranchId || state?.auth?.activeBranchId || "").trim();
  }
  return String(state?.auth?.activeBranchId || "").trim();
}

function mapQueueItemToSupabase(item, clientId, state) {
  const entity = (item.entity || "").toLowerCase();
  const p = item.payload || {};
  const nowIso = new Date().toISOString();
  const branchId = resolveBranchIdForSync(p, state);

  if (entity === "product") {
    const syncId = p.sync_id || p.id || `prod-${crypto.randomUUID().slice(0, 8)}`;
    const imageBase64 = normalizeImageBase64(p.image_base64 ?? p.imageBase64 ?? "");
    return {
      table: "products",
      onConflict: "sync_id",
      row: {
        client_id: clientId,
        branch_id: branchId || null,
        id: p.id || syncId,
        sync_id: syncId,
        name: p.name || "",
        category: p.category || "General",
        description: p.description || p.sku || "",
        cost: Number(p.cost ?? p.purchasePrice ?? 0),
        price: Number(p.price ?? p.salePrice ?? 0),
        stock: Number(p.stock ?? 0),
        unit_type: p.unit_type || "PIECE",
        unit_scale: p.unit_scale || "pcs",
        image_base64: imageBase64 || null,
        updated_at: nowIso
      }
    };
  }

  if (entity === "customer") {
    const cleanName = String(p.name || "").trim();
    const fallbackSlug = cleanName
      ? `cust-${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`
      : `cust-${crypto.randomUUID().slice(0, 8)}`;
    const syncId = String(p.sync_id || p.id || fallbackSlug).trim();
    return {
      table: "customers",
      onConflict: "sync_id",
      row: {
        client_id: clientId,
        sync_id: syncId,
        name: cleanName,
        phone: String(p.phone || "").trim(),
        address: String(p.address || "").trim(),
        notes: String(p.notes || "").trim(),
        created_at: p.created_at || p.date || nowIso,
        updated_at: nowIso
      }
    };
  }

  if (entity === "sale" || entity === "bill" || entity === "receipt") {
    const syncId = p.sync_id || p.id || `sale-${crypto.randomUUID().slice(0, 8)}`;
    const subtotal = Number(p.subtotal ?? p.total ?? 0);
    const discount = Number(p.discount ?? 0);
    const finalTotal = Number(p.final_total ?? p.total ?? Math.max(0, subtotal - discount));
    const method = p.payment_method || "Cash";
    const isCredit = method.toLowerCase() === "credit";
    const itemsList = Array.isArray(p.items) ? p.items : parseJsonArray(p.items_json);
    return {
      table: "bills",
      onConflict: "sync_id",
      row: {
        client_id: clientId,
        branch_id: branchId || null,
        id: p.id || syncId,
        sync_id: syncId,
        customer_name: p.customer_name || p.customerName || "Walk-in Customer",
        subtotal,
        discount,
        final_total: finalTotal,
        paid_amount: Number(p.paid_amount ?? (isCredit ? 0 : finalTotal)),
        credit_due: Number(p.credit_due ?? (isCredit ? finalTotal : 0)),
        payment_method: method,
        items_json: JSON.stringify(itemsList),
        created_at: p.created_at || p.date || nowIso,
        status: p.status || "COMPLETED",
        bill_text: p.bill_text || p.billText || ""
      }
    };
  }

  if (entity === "table") {
    const syncId = p.sync_id || p.id || `tbl-${crypto.randomUUID().slice(0, 8)}`;
    return {
      table: "tables",
      onConflict: "sync_id",
      row: {
        client_id: clientId,
        branch_id: branchId || null,
        sync_id: syncId,
        table_name: p.table_name || p.name || "Table",
        status: p.status || "EMPTY",
        active_kot_sync_id: p.active_kot_sync_id || "",
        updated_at: nowIso
      }
    };
  }

  if (entity === "kot") {
    const syncId = p.sync_id || p.id || crypto.randomUUID();
    return {
      table: "kots",
      onConflict: "sync_id",
      row: {
        client_id: clientId,
        branch_id: branchId || null,
        sync_id: syncId,
        table_sync_id: p.table_sync_id || "",
        table_name: p.table_name || "Takeaway",
        status: p.status || "OPEN",
        items_json: typeof p.items_json === "string" ? p.items_json : JSON.stringify(p.items || []),
        created_at: p.created_at || nowIso,
        updated_at: nowIso
      }
    };
  }

  return null;
}

async function authorizeAndPullClient(creds = {}) {
  const cleanId = String(creds?.clientId || "").trim();
  const cleanKey = String(creds?.accessKey || "").trim();
  const requestedRole = String(creds?.role || "owner").trim().toLowerCase() === "branch" ? "branch" : "owner";
  const username = String(creds?.username || "").trim();
  const requestedBranchId = String(creds?.branchId || "").trim();

  if (!cleanId || !cleanKey) {
    return { ok: false, message: "Enter both Client ID and Access Key." };
  }
  if (requestedRole === "branch" && !requestedBranchId) {
    return { ok: false, message: "Enter Assigned Branch ID for Branch login." };
  }

  const current = getAppState();
  const { restBase, apiKey } = getSupabaseConfig(current);

  try {
    const url =
      `${restBase}/client_workspaces` +
      `?client_id=eq.${encodeURIComponent(cleanId)}` +
      `&access_key=eq.${encodeURIComponent(cleanKey)}` +
      `&is_active=eq.true&select=client_id,client_name`;

    const res = await fetch(url, {
      method: "GET",
      headers: getHeaders(apiKey, false)
    });

    if (!res.ok) {
      return { ok: false, message: `Auth check failed (HTTP ${res.status}).` };
    }

    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) {
      return { ok: false, message: "Invalid Client ID or Access Key." };
    }

    const clientName = rows[0].client_name || cleanId;
    const assignedBranchId = requestedRole === "branch" ? requestedBranchId : "";
    const activeBranchId =
      requestedRole === "branch"
        ? requestedBranchId
        : String(current.auth?.activeBranchId || "").trim();

    saveAppState({
      ...current,
      auth: {
        authorized: true,
        clientId: cleanId,
        clientName,
        accessKey: cleanKey,
        role: requestedRole,
        username,
        assignedBranchId,
        activeBranchId
      },
      company: {
        ...current.company,
        name: current.company.name && current.company.name !== "Techbay Store" ? current.company.name : clientName,
        taxId: cleanId
      }
    });

    const syncRes = await syncNowWithSupabase();
    return {
      ok: true,
      clientName,
      role: requestedRole,
      assignedBranchId,
      message: `Authorized for ${clientName} (${requestedRole}). ${syncRes.message}`
    };
  } catch (err) {
    return { ok: false, message: err.message || "Network error during authorization." };
  }
}

async function syncNowWithSupabase() {
  let state = getAppState();
  const { restBase, apiKey } = getSupabaseConfig(state);
  const clientId = (state.auth && state.auth.clientId ? state.auth.clientId : state.company.taxId || "").trim();

  if (!clientId) {
    return { ok: false, message: "Authorize with Client ID before syncing." };
  }

  const remainingQueue = [];
  let pushedCount = 0;

  for (const item of state.syncQueue) {
    const mapped = mapQueueItemToSupabase(item, clientId, state);
    if (!mapped) continue;

    try {
      const endpoint = `${restBase}/${mapped.table}?on_conflict=${encodeURIComponent(mapped.onConflict)}`;
      const res = await fetch(endpoint, {
        method: "POST",
        headers: getHeaders(apiKey, true),
        body: JSON.stringify(mapped.row)
      });
      if (res.ok) {
        pushedCount++;
      } else {
        remainingQueue.push(item);
      }
    } catch (_) {
      remainingQueue.push(item);
    }
  }

  state = saveAppState({ ...state, syncQueue: remainingQueue });

  const encodedClientId = encodeURIComponent(clientId);
  let pulledBranches = 0;
  let pulledBranchUsers = 0;
  let pulledProducts = 0;
  let pulledCustomers = 0;
  let pulledTables = 0;
  let pulledKots = 0;
  let pulledBills = 0;

  try {
    // 1. Pull branches for client_id (optional table if present in Supabase)
    try {
      const brRes = await fetch(`${restBase}/branches?client_id=eq.${encodedClientId}&select=*`, {
        method: "GET",
        headers: getHeaders(apiKey, false)
      });
      if (brRes.ok) {
        const remoteBranches = await brRes.json();
        if (Array.isArray(remoteBranches)) {
          const mergedBranches = remoteBranches.map((rb, idx) => ({
            id: rb.id || rb.branch_id || `BR_${idx + 1}`,
            sync_id: rb.sync_id || rb.branch_id || rb.id || `br-${idx + 1}`,
            client_id: rb.client_id || clientId,
            branch_id: String(rb.branch_id || rb.id || `BR_${idx + 1}`).trim(),
            branch_name: String(rb.branch_name || rb.name || rb.branch_id || `Branch ${idx + 1}`).trim(),
            is_active: rb.is_active !== false
          }));
          state = saveAppState({ ...state, branches: mergedBranches });
          pulledBranches = mergedBranches.length;

          const role = String(state.auth?.role || "owner").toLowerCase();
          if (role !== "branch") {
            const currentActive = String(state.auth?.activeBranchId || "").trim();
            const stillValid = mergedBranches.some((b) => b.branch_id === currentActive);
            if (!stillValid && mergedBranches.length > 0) {
              state = saveAppState({
                ...state,
                auth: {
                  ...state.auth,
                  activeBranchId: mergedBranches[0].branch_id
                }
              });
            }
          }
        }
      }
    } catch (_) {}

    // 2. Pull branch_users for client_id (optional table if present in Supabase)
    try {
      const buRes = await fetch(`${restBase}/branch_users?client_id=eq.${encodedClientId}&select=*`, {
        method: "GET",
        headers: getHeaders(apiKey, false)
      });
      if (buRes.ok) {
        const remoteUsers = await buRes.json();
        if (Array.isArray(remoteUsers)) {
          pulledBranchUsers = remoteUsers.length;
          state = saveAppState({ ...state, branchUsers: remoteUsers });
        }
      }
    } catch (_) {}

    // 3. Pull products
    const prodRes = await fetch(`${restBase}/products?client_id=eq.${encodedClientId}&select=*`, {
      method: "GET",
      headers: getHeaders(apiKey, false)
    });
    if (prodRes.ok) {
      const remoteProducts = await prodRes.json();
      if (Array.isArray(remoteProducts)) {
        const localProducts = [...state.products];
        for (const rp of remoteProducts) {
          const syncId = (rp.sync_id || rp.id || "").trim();
          const name = (rp.name || "").trim();
          if (!name) continue;
          const idx = localProducts.findIndex(
            (lp) => (syncId && lp.sync_id === syncId) || lp.name.toLowerCase() === name.toLowerCase()
          );
          const remoteImg = normalizeImageBase64(rp.image_base64 ?? rp.imageBase64 ?? "");
          const localImg = idx >= 0 ? normalizeImageBase64(localProducts[idx].image_base64) : "";
          const mergedProd = {
            id: idx >= 0 ? localProducts[idx].id : rp.id || syncId || `P_${Date.now()}_${pulledProducts}`,
            sync_id: syncId || (idx >= 0 ? localProducts[idx].sync_id : ""),
            client_id: rp.client_id || clientId,
            branch_id: String(rp.branch_id ?? (idx >= 0 ? localProducts[idx].branch_id : "") ?? "").trim(),
            sku: idx >= 0 ? localProducts[idx].sku : rp.description || "SKU",
            name,
            category: rp.category || (idx >= 0 ? localProducts[idx].category : "General"),
            purchasePrice: Number(rp.cost ?? 0),
            salePrice: Number(rp.price ?? 0),
            stock: Number(rp.stock ?? 0),
            image_base64: remoteImg || localImg || ""
          };
          if (idx >= 0) localProducts[idx] = mergedProd;
          else localProducts.push(mergedProd);
          pulledProducts++;
        }
        state = saveAppState({ ...state, products: localProducts });
      }
    }

    // 4. Pull customers
    const custRes = await fetch(`${restBase}/customers?client_id=eq.${encodedClientId}&select=*`, {
      method: "GET",
      headers: getHeaders(apiKey, false)
    });
    if (custRes.ok) {
      const remoteCustomers = await custRes.json();
      if (Array.isArray(remoteCustomers)) {
        const localCustomers = [...state.customers];
        for (const rc of remoteCustomers) {
          const syncId = String(rc.sync_id || rc.id || "").trim();
          const name = String(rc.name || "").trim();
          if (!name && !syncId) continue;
          const idx = localCustomers.findIndex(
            (lc) =>
              (syncId && lc.sync_id === syncId) ||
              (syncId && lc.id === syncId) ||
              (name && String(lc.name || "").trim().toLowerCase() === name.toLowerCase())
          );
          const mergedCust = {
            id: idx >= 0 ? localCustomers[idx].id : rc.id || syncId || `C_${Date.now()}_${pulledCustomers}`,
            sync_id: syncId || (idx >= 0 ? localCustomers[idx].sync_id : ""),
            client_id: rc.client_id || clientId,
            name: name || (idx >= 0 ? localCustomers[idx].name : "Customer"),
            phone: String(rc.phone ?? (idx >= 0 ? localCustomers[idx].phone : "") ?? "").trim(),
            address: String(rc.address ?? (idx >= 0 ? localCustomers[idx].address : "") ?? "").trim(),
            notes: String(rc.notes ?? (idx >= 0 ? localCustomers[idx].notes : "") ?? "").trim(),
            created_at: rc.created_at || (idx >= 0 ? localCustomers[idx].created_at : new Date().toISOString())
          };
          if (idx >= 0) localCustomers[idx] = mergedCust;
          else localCustomers.push(mergedCust);
          pulledCustomers++;
        }
        state = saveAppState({ ...state, customers: localCustomers });
      }
    }

    // 5. Pull tables
    const tblRes = await fetch(`${restBase}/tables?client_id=eq.${encodedClientId}&select=*`, {
      method: "GET",
      headers: getHeaders(apiKey, false)
    });
    if (tblRes.ok) {
      const remoteTables = await tblRes.json();
      if (Array.isArray(remoteTables) && remoteTables.length > 0) {
        const localTables = [...state.tables];
        for (const rt of remoteTables) {
          const syncId = (rt.sync_id || rt.id || "").trim();
          if (!syncId) continue;
          const idx = localTables.findIndex((lt) => lt.sync_id === syncId);
          const mergedTbl = {
            sync_id: syncId,
            client_id: rt.client_id || clientId,
            branch_id: String(rt.branch_id ?? (idx >= 0 ? localTables[idx].branch_id : "") ?? "").trim(),
            table_name: (rt.table_name || "Table").trim() || "Table",
            status: (rt.status || "EMPTY").trim().toUpperCase(),
            active_kot_sync_id: (rt.active_kot_sync_id || "").trim()
          };
          if (idx >= 0) localTables[idx] = mergedTbl;
          else localTables.push(mergedTbl);
          pulledTables++;
        }
        state = saveAppState({ ...state, tables: localTables });
      }
    }

    // 6. Pull KOTs
    const kotRes = await fetch(`${restBase}/kots?client_id=eq.${encodedClientId}&select=*`, {
      method: "GET",
      headers: getHeaders(apiKey, false)
    });
    if (kotRes.ok) {
      const remoteKots = await kotRes.json();
      if (Array.isArray(remoteKots)) {
        const localKots = [...state.kots];
        for (const rk of remoteKots) {
          const syncId = (rk.sync_id || rk.id || "").trim();
          if (!syncId) continue;
          const items = parseJsonArray(rk.items_json ?? rk.items);
          const idx = localKots.findIndex((lk) => lk.sync_id === syncId);
          const mergedKot = {
            sync_id: syncId,
            client_id: rk.client_id || clientId,
            branch_id: String(rk.branch_id ?? (idx >= 0 ? localKots[idx].branch_id : "") ?? "").trim(),
            table_sync_id: (rk.table_sync_id || "").trim(),
            table_name: (rk.table_name || "Takeaway").trim() || "Takeaway",
            status: (rk.status || "OPEN").trim().toUpperCase() === "SETTLED" ? "SETTLED" : "ACTIVE",
            items,
            created_at: rk.created_at || new Date().toISOString()
          };
          if (idx >= 0) localKots[idx] = mergedKot;
          else localKots.unshift(mergedKot);
          pulledKots++;
        }
        state = saveAppState({ ...state, kots: localKots });
      }
    }

    // 7. Pull bills
    const billRes = await fetch(`${restBase}/bills?client_id=eq.${encodedClientId}&select=*`, {
      method: "GET",
      headers: getHeaders(apiKey, false)
    });
    if (billRes.ok) {
      const remoteBills = await billRes.json();
      if (Array.isArray(remoteBills)) {
        const localSales = [...state.sales];
        for (const rb of remoteBills) {
          const syncId = (rb.sync_id || rb.id || "").trim();
          if (!syncId) continue;
          const idx = localSales.findIndex((ls) => ls.sync_id === syncId || ls.id === syncId);
          const totalVal = Number(rb.final_total ?? rb.total_amount ?? 0);
          const rawItems = parseJsonArray(rb.items_json ?? rb.items);
          const normalizedItems = rawItems.map((it) => ({
            productId: it.productId ?? it.product_id ?? null,
            name: it.name ?? it.product_name ?? it.productName ?? "Item",
            price: Number(it.price ?? it.rate ?? it.unitPrice ?? 0),
            qty: Number(it.qty ?? it.quantity ?? 1)
          }));

          const totalQty =
            normalizedItems.length > 0
              ? normalizedItems.reduce((sum, it) => sum + Number(it.qty || 0), 0)
              : idx >= 0
              ? localSales[idx].qty
              : 1;

          const productSummary =
            normalizedItems.length > 0
              ? normalizedItems.map((it) => `${it.name} x${it.qty}`).join(", ")
              : idx >= 0
              ? localSales[idx].productName
              : "Synced Bill";

          const mergedSale = {
            id: idx >= 0 ? localSales[idx].id : rb.id || syncId,
            sync_id: syncId,
            client_id: rb.client_id || clientId,
            branch_id: String(rb.branch_id ?? (idx >= 0 ? localSales[idx].branch_id : "") ?? "").trim(),
            receiptNo:
              rb.receipt_no ||
              rb.receiptNo ||
              (idx >= 0 ? localSales[idx].receiptNo : `RCPT-${syncId.slice(0, 8)}`),
            customerId: null,
            customerName: rb.customer_name || "Walk-in Customer",
            productName: productSummary,
            items: normalizedItems.length > 0 ? normalizedItems : idx >= 0 ? localSales[idx].items : null,
            qty: totalQty,
            unitPrice: idx >= 0 ? localSales[idx].unitPrice : totalVal,
            subtotal: Number(rb.subtotal ?? totalVal),
            discount: Number(rb.discount ?? 0),
            total: totalVal,
            payment_method: rb.payment_method || (idx >= 0 ? localSales[idx].payment_method : "Cash"),
            date: String(rb.created_at || new Date().toISOString()).slice(0, 10),
            billText: rb.bill_text || (idx >= 0 ? localSales[idx].billText : "")
          };

          if (idx >= 0) localSales[idx] = mergedSale;
          else localSales.push(mergedSale);
          pulledBills++;
        }
        state = saveAppState({ ...state, sales: localSales });
      }
    }
  } catch (err) {
    return {
      ok: false,
      message: `Pushed ${pushedCount}, pull error: ${err.message || "network error"}`
    };
  }

  return {
    ok: true,
    message: `Synced (pushed ${pushedCount}; pulled ${pulledBranches} branches, ${pulledBranchUsers} users, ${pulledProducts} products, ${pulledCustomers} customers, ${pulledTables} tables, ${pulledKots} KOTs, ${pulledBills} bills; pending ${state.syncQueue.length})`
  };
}

function appendFourBlankLines(text) {
  const trimmed = String(text || "").replace(/(?:\r?\n[ \t]*)+$/g, "");
  return `${trimmed}\n\n\n\n`;
}

function buildEscPosBuffer(receiptData, state) {
  const ESC = 0x1b;
  const GS = 0x1d;
  const chunks = [];
  const pushBytes = (...bytes) => chunks.push(Buffer.from(bytes));
  const pushText = (txt) => chunks.push(Buffer.from(String(txt || "") + "\n", "ascii"));

  const company = state.company || {};
  const printerCfg = state.printer || {};
  const is58 = printerCfg.paperWidth === "58mm";
  const width = is58 ? 32 : 48;
  const eqLine = "=".repeat(width);

  pushBytes(ESC, 0x40);
  pushBytes(ESC, 0x61, 0x01);
  pushBytes(ESC, 0x45, 0x01);
  pushBytes(GS, 0x21, 0x11);
  pushText((company.name || "TECHBAY STORE").toUpperCase());

  pushBytes(GS, 0x21, 0x00);
  if (company.tagline) pushText(company.tagline.toUpperCase());
  pushBytes(ESC, 0x45, 0x00);
  if (company.address) pushText(company.address.toUpperCase());
  if (company.phone) pushText(`MOB.${company.phone}`);
  if (company.gstin) pushText(`GSTIN:${company.gstin.toUpperCase()}`);

  pushBytes(ESC, 0x61, 0x00);
  pushText(String(receiptData.plainTextBody || receiptData.billText || "").replace(/(?:\r?\n[ \t]*)+$/g, ""));

  pushBytes(ESC, 0x45, 0x01);
  pushBytes(GS, 0x21, 0x01);
  pushText(String(receiptData.totalBanner || "").replace(/(?:\r?\n[ \t]*)+$/g, ""));
  pushBytes(GS, 0x21, 0x00);
  pushBytes(ESC, 0x45, 0x00);

  pushText(eqLine);
  pushText(String(receiptData.paymentBanner || "").replace(/(?:\r?\n[ \t]*)+$/g, ""));
  pushText(eqLine);

  pushBytes(ESC, 0x61, 0x01);
  pushBytes(ESC, 0x45, 0x01);
  pushText("THANK YOU VISIT AGAIN");
  pushBytes(ESC, 0x45, 0x00);
  chunks.push(Buffer.from("\n\n\n\n", "ascii"));

  if (printerCfg.cutPaper !== false) {
    pushBytes(GS, 0x56, 0x42, 0x00);
  }

  return Buffer.concat(chunks);
}

function sendRawToNetwork(ip, port, buffer) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (res) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch (_) {}
      resolve(res);
    };

    socket.setTimeout(5000);
    socket.connect(Number(port || 9100), ip, () => {
      socket.write(buffer, () => {
        socket.end();
        done({ ok: true, message: `Printed via ESC/POS LAN (${ip}:${port || 9100})` });
      });
    });
    socket.on("timeout", () => done({ ok: false, message: `ESC/POS network timeout (${ip}:${port})` }));
    socket.on("error", (err) => done({ ok: false, message: `ESC/POS LAN error: ${err.message}` }));
  });
}

function sendRawToWindowsShare(sharePath, buffer) {
  return new Promise((resolve) => {
    const tmpFile = path.join(os.tmpdir(), `techbay_escpos_${Date.now()}.bin`);
    try {
      fs.writeFileSync(tmpFile, buffer);
    } catch (err) {
      return resolve({ ok: false, message: `Temp print file error: ${err.message}` });
    }

    execFile("cmd.exe", ["/c", "copy", "/b", tmpFile, sharePath], (err, _stdout, stderr) => {
      try { fs.unlinkSync(tmpFile); } catch (_) {}
      if (err) {
        return resolve({
          ok: false,
          message: `ESC/POS share print failed (${sharePath}): ${stderr || err.message}`
        });
      }
      resolve({ ok: true, message: `Printed via ESC/POS (${sharePath})` });
    });
  });
}

async function printViaElectronDriver(fullBillText, printerCfg) {
  const is58 = printerCfg.paperWidth === "58mm";
  const widthMm = is58 ? "58mm" : "80mm";
  const boxWidthPx = is58 ? "195px" : "275px";
  const fontSizePx = is58 ? "10px" : "12px";
  const textWithFooterLines = appendFourBlankLines(fullBillText);
  const escaped = textWithFooterLines
    .replace(/&/g, "&")
    .replace(/</g, "<")
    .replace(/>/g, ">");

  const printWin = new BrowserWindow({
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8" />
<style>
  @page { margin: 2mm; }
  body {
    margin: 0;
    padding: 2px;
    width: ${boxWidthPx};
    font-family: "Consolas", "Courier New", monospace;
    font-size: ${fontSizePx};
    line-height: 1.25;
    color: #000;
    white-space: pre-wrap;
    word-break: break-word;
  }
</style>
</head>
<body>${escaped}</body>
</html>`;

  await printWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);

  return new Promise((resolve) => {
    const opts = {
      silent: Boolean(printerCfg.silentDriver),
      printBackground: true
    };
    if (printerCfg.driverDeviceName) {
      opts.deviceName = printerCfg.driverDeviceName;
    }
    printWin.webContents.print(opts, (success, failureReason) => {
      try { printWin.close(); } catch (_) {}
      if (!success) {
        return resolve({ ok: false, message: `Driver print failed: ${failureReason || "cancelled"}` });
      }
      resolve({ ok: true, message: `Printed via Windows Driver (${widthMm})` });
    });
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    title: "Techbay POS",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
}

ipcMain.handle("pos:get-all", () => getAppState());

ipcMain.handle("pos:save-all", (_event, nextState) => {
  return saveAppState(nextState);
});

ipcMain.handle("pos:unlock-app", (_event, code) => {
  const inputCode = String(code || "").trim();
  if (inputCode !== APP_LOCK_CODE) {
    return { ok: false, message: "Invalid unlock code." };
  }

  const current = getAppState();
  const now = new Date();
  const todayMmDd = `${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const annualKey = `${now.getFullYear()}-${todayMmDd}`;
  const unlockedAnnualKeys = Array.from(
    new Set([...(current.appLock?.unlockedAnnualKeys || []), annualKey])
  );

  const nextState = {
    ...current,
    appLock: {
      ...current.appLock,
      locked: false,
      reason: "",
      billsGeneratedCount: 0,
      unlockedAnnualKeys
    }
  };

  store.set("posState", nextState);
  return { ok: true, message: "App unlocked.", state: nextState };
});

ipcMain.handle("pos:authorize-client", async (_event, creds) => {
  return await authorizeAndPullClient(creds || {});
});

ipcMain.handle("pos:logout-client", () => {
  const current = getAppState();
  saveAppState({
    ...current,
    auth: {
      authorized: false,
      clientId: "",
      clientName: "",
      accessKey: "",
      role: "owner",
      username: "",
      assignedBranchId: "",
      activeBranchId: ""
    }
  });
  return true;
});

ipcMain.handle("pos:sync-now", async () => {
  return await syncNowWithSupabase();
});

ipcMain.handle("pos:get-printers", async () => {
  if (!mainWindow) return [];
  try {
    return await mainWindow.webContents.getPrintersAsync();
  } catch (_) {
    return [];
  }
});

ipcMain.handle("pos:print-receipt", async (_event, payload = {}) => {
  const state = getAppState();
  const printerCfg = state.printer || {};
  const mode = payload.forceMode || printerCfg.mode || "escpos";

  if (mode === "escpos") {
    const rawBuf = buildEscPosBuffer(payload, state);
    if (printerCfg.escposTargetType === "network") {
      return await sendRawToNetwork((printerCfg.escposIp || "").trim(), printerCfg.escposPort || 9100, rawBuf);
    }
    return await sendRawToWindowsShare((printerCfg.escposSharePath || "\\\\localhost\\POS80").trim(), rawBuf);
  }

  return await printViaElectronDriver(payload.billText || "", printerCfg);
});

app.whenReady().then(() => {
  createWindow();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
