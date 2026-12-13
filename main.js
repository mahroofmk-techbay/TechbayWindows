const { app, BrowserWindow, ipcMain } = require("electron");
const path = require("path");
const fs = require("fs");
const net = require("net");
const os = require("os");
const { execFile } = require("child_process");

const DATA_FILE = path.join(app.getPath("userData"), "pos-data.json");

const DEFAULT_SUPABASE_URL = "https://ibqdujwkwgqptajgpjll.supabase.co";
const DEFAULT_SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImlicWR1andrd2dxcHRhamdwamxsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU2Nzk3ODMsImV4cCI6MjExMTI1NTc4M30.KmPNvy8aEnL3GyYS03lS0dW7slnRMaddIN0B0N_qw30";

const BILL_LOCK_THRESHOLD = 25;          // bills allowed before the device locks (was 5)
const UNLOCK_CODE = "151292694";         // unlocks the bill-limit lock (unchanged)
const YEARLY_KEY_BASE = "261086mahroofmk"; // yearly licence key = this text + the year, e.g. 261086mahroofmk2027

function yearlyKeyFor(year) {
  return `${YEARLY_KEY_BASE}${year}`;
}

function addYearsIso(iso, years) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  d.setFullYear(d.getFullYear() + years);
  return d.toISOString();
}

function formatLocalDate(msOrIso) {
  const d = new Date(msOrIso);
  if (Number.isNaN(d.getTime())) return "";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

// Date of the first bill ever made on this device (used only when it was not stored yet).
function findFirstBillIso(sales, billDates) {
  let best = "";
  const consider = (value) => {
    const m = String(value || "").match(/^(\d{4}-\d{2}-\d{2})/);
    if (m && (!best || m[1] < best)) best = m[1];
  };
  (Array.isArray(sales) ? sales : []).forEach((s) => consider(s && (s.date || s.createdAt || s.created_at)));
  (Array.isArray(billDates) ? billDates : []).forEach(consider);
  if (!best) return "";
  const d = new Date(`${best}T00:00:00`);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

// Decides whether the app must be locked. Two reasons:
//  1) 25 bills generated since the last unlock
//  2) one year (and every following year) has passed since the first bill
function applyLockRules(merged) {
  const lock = merged.appLock;

  // "now" can never go backwards: setting the PC clock back does not avoid the yearly lock.
  const seenMs = Date.parse(lock.lastSeenAt || "");
  const nowMs = Math.max(Date.now(), Number.isNaN(seenMs) ? 0 : seenMs);
  lock.lastSeenAt = new Date(nowMs).toISOString();

  if (!lock.firstBillAt) {
    const first = findFirstBillIso(merged.sales, lock.billDates);
    if (first) lock.firstBillAt = first;
  }
  if (lock.firstBillAt && !lock.licenseValidUntil) {
    lock.licenseValidUntil = addYearsIso(lock.firstBillAt, 1);
  }

  const validUntilMs = Date.parse(lock.licenseValidUntil || "");
  const licenseExpired = !Number.isNaN(validUntilMs) && nowMs >= validUntilMs;
  const count = Number(lock.billsGeneratedCount || 0);
  const billLimitReached = count >= BILL_LOCK_THRESHOLD;

  lock.licenseExpired = licenseExpired;
  lock.locked = licenseExpired || billLimitReached;
  if (licenseExpired) {
    lock.reason = `Yearly license ended on ${formatLocalDate(validUntilMs)}. Enter the yearly license key to continue.`;
  } else if (billLimitReached) {
    lock.reason = `Generated ${count} bills. Enter unlock code to continue.`;
  } else {
    lock.reason = "";
  }
}

// Checks the entered key and, when it is right, updates state.appLock (the caller saves it).
function tryUnlock(state, enteredCode) {
  const code = String(enteredCode || "").trim();
  const lock = state.appLock;
  const seenMs = Date.parse(lock.lastSeenAt || "");
  const nowMs = Math.max(Date.now(), Number.isNaN(seenMs) ? 0 : seenMs);

  // Year in the key = year the licence ended (the lock year) or the current year.
  const years = new Set([new Date(nowMs).getFullYear()]);
  const validUntil = new Date(lock.licenseValidUntil || "");
  if (!Number.isNaN(validUntil.getTime())) years.add(validUntil.getFullYear());
  const isYearlyKey = Array.from(years).some((y) => code === yearlyKeyFor(y));
  const isBillKey = code === UNLOCK_CODE;

  if (lock.licenseExpired) {
    if (!isYearlyKey) {
      return {
        ok: false,
        message: isBillKey
          ? "The yearly license has ended. Enter the yearly license key."
          : "Invalid unlock code."
      };
    }
    // Next anniversary of the first bill that is still in the future.
    let next = addYearsIso(lock.licenseValidUntil, 1);
    while (next && Date.parse(next) <= nowMs) next = addYearsIso(next, 1);
    lock.licenseValidUntil = next;
  } else if (!isYearlyKey && !isBillKey) {
    return { ok: false, message: "Invalid unlock code." };
  }

  state.appLock = {
    ...lock,
    locked: false,
    reason: "",
    licenseExpired: false,
    billsGeneratedCount: 0,
    billDates: [],
    lastUnlockedAt: new Date().toISOString()
  };
  return { ok: true, message: "Application unlocked." };
}

const SYNCED_ENTITIES = new Set([
  "product",
  "customer",
  "sale",
  "bill",
  "receipt",
  "table",
  "kot",
  "branch",
  "branch_user"
]);

const DEFAULT_STATE = {
  auth: {
    authorized: false,
    clientId: "",
    clientName: "",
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
    lastUnlockedAt: null,
    firstBillAt: "",
    licenseValidUntil: "",
    lastSeenAt: ""
  },
  company: {
    name: "UDUPI GARDEN",
    tagline: "VEG RESTAURANT",
    address: "NEAR BUS STAND PUTTUR - 574201",
    phone: "9448169086",
    gstin: "29AAKFU0123A1Z5",
    cashierName: "udupi garden",
    gstRate: 5,
    taxId: "",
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
  tables: [],
  kots: [],
  saleDrafts: [],
  products: [],
  customers: [],
  purchases: [],
  purchaseReturns: [],
  expenses: [],
  sales: [],
  saleReturns: [],
  syncQueue: []
};

function sanitizeSyncedData(raw) {
  const merged = {
    ...DEFAULT_STATE,
    ...raw,
    auth: {
      ...DEFAULT_STATE.auth,
      ...(raw.auth || {})
    },
    appLock: {
      ...DEFAULT_STATE.appLock,
      ...(raw.appLock || {}),
      billsGeneratedCount: Number(raw.appLock?.billsGeneratedCount || 0),
      billDates: Array.isArray(raw.appLock?.billDates) ? raw.appLock.billDates : []
    },
    company: {
      ...DEFAULT_STATE.company,
      ...(raw.company || {}),
      cloudEndpoint: (raw.company && raw.company.cloudEndpoint) || DEFAULT_SUPABASE_URL,
      cloudApiKey: (raw.company && raw.company.cloudApiKey) || DEFAULT_SUPABASE_ANON_KEY
    },
    printer: { ...DEFAULT_STATE.printer, ...(raw.printer || {}) },
    branches: Array.isArray(raw.branches) ? raw.branches : [],
    branchUsers: Array.isArray(raw.branchUsers) ? raw.branchUsers : [],
    tables: Array.isArray(raw.tables) ? raw.tables : [],
    kots: Array.isArray(raw.kots) ? raw.kots : [],
    saleDrafts: Array.isArray(raw.saleDrafts) ? raw.saleDrafts : [],
    products: Array.isArray(raw.products) ? raw.products : [],
    customers: Array.isArray(raw.customers) ? raw.customers : [],
    purchases: Array.isArray(raw.purchases) ? raw.purchases : [],
    purchaseReturns: Array.isArray(raw.purchaseReturns) ? raw.purchaseReturns : [],
    expenses: Array.isArray(raw.expenses) ? raw.expenses : [],
    sales: Array.isArray(raw.sales) ? raw.sales : [],
    saleReturns: Array.isArray(raw.saleReturns) ? raw.saleReturns : [],
    syncQueue: Array.isArray(raw.syncQueue)
      ? raw.syncQueue.filter((q) => q && SYNCED_ENTITIES.has(String(q.entity || "").toLowerCase()))
      : []
  };

  applyLockRules(merged);

  return merged;
}

function readData() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      fs.writeFileSync(DATA_FILE, JSON.stringify(DEFAULT_STATE, null, 2));
      return JSON.parse(JSON.stringify(DEFAULT_STATE));
    }
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    return sanitizeSyncedData(raw);
  } catch {
    return JSON.parse(JSON.stringify(DEFAULT_STATE));
  }
}

function writeData(data) {
  const clean = sanitizeSyncedData(data);
  fs.writeFileSync(DATA_FILE, JSON.stringify(clean, null, 2));
  return clean;
}

function getSupabaseHeaders(apiKey, extra = {}) {
  return {
    "Content-Type": "application/json",
    apikey: apiKey,
    Authorization: `Bearer ${apiKey}`,
    ...extra
  };
}

function normalizeSupabaseEndpoint(rawEndpoint) {
  const candidate = String(rawEndpoint || "").trim() || DEFAULT_SUPABASE_URL;
  const withProtocol = /^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`;
  const parsed = new URL(withProtocol);
  return parsed.toString().replace(/\/+$/, "");
}

function formatFetchError(err) {
  if (!err) return "Unknown network error";
  const parts = [];
  if (err.message) parts.push(err.message);
  if (err.cause) {
    if (err.cause.code) parts.push(`code=${err.cause.code}`);
    if (err.cause.message && err.cause.message !== err.message) {
      parts.push(err.cause.message);
    }
  }
  return parts.join(" | ") || String(err);
}

function escapeXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toSupabaseRow(entity, payload, clientId, defaultBranchId = "") {
  const cleanEntity = String(entity || "").toLowerCase();
  const branchId = String(payload.branch_id || payload.branchId || defaultBranchId || "").trim();

  if (cleanEntity === "branch") {
    const bid = String(payload.branch_id || payload.id || "").trim();
    const syncId = payload.sync_id || `br-${bid.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
    return {
      table: "branches",
      row: {
        sync_id: syncId,
        client_id: clientId,
        branch_id: bid,
        branch_name: String(payload.branch_name || payload.name || bid).trim(),
        is_active: payload.is_active !== false
      }
    };
  }

  if (cleanEntity === "branch_user") {
    const bid = String(payload.branch_id || branchId || "").trim();
    const uname = String(payload.username || "").trim();
    const syncId =
      payload.sync_id || `bu-${bid.toLowerCase()}-${uname.toLowerCase()}`.replace(/[^a-z0-9-]+/g, "-");
    return {
      table: "branch_users",
      row: {
        sync_id: syncId,
        client_id: clientId,
        branch_id: bid,
        username: uname,
        password: String(payload.password || "").trim(),
        role: String(payload.role || "branch").trim(),
        is_active: payload.is_active !== false
      }
    };
  }

  if (cleanEntity === "product") {
    const slug =
      String(payload.name || "item")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "item";
    const syncId = payload.sync_id || `prod-${slug}-${payload.id || Date.now()}`;
    const row = {
      sync_id: syncId,
      client_id: clientId,
      name: String(payload.name || "").trim(),
      price: Number(payload.salePrice ?? payload.price ?? 0),
      purchase_price: Number(payload.purchasePrice ?? payload.purchase_price ?? 0),
      stock: Number(payload.stock ?? 0),
      sku: String(payload.sku || "").trim(),
      barcode: String(payload.barcode || "").trim(),
      image_base64: String(payload.image_base64 || payload.imageBase64 || "").trim(),
      barcode_image_base64: String(payload.barcode_image_base64 || payload.barcodeImageBase64 || "").trim()
    };
    if (branchId) row.branch_id = branchId;
    return { table: "products", row };
  }

  if (cleanEntity === "customer") {
    const slug =
      String(payload.name || "cust")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "cust";
    const syncId = payload.sync_id || `cust-${slug}-${payload.id || Date.now()}`;
    const row = {
      sync_id: syncId,
      client_id: clientId,
      name: String(payload.name || "").trim(),
      phone: String(payload.phone || "").trim(),
      address: String(payload.address || "").trim(),
      notes: String(payload.notes || "").trim()
    };
    if (branchId) row.branch_id = branchId;
    return { table: "customers", row };
  }

  if (cleanEntity === "sale" || cleanEntity === "bill" || cleanEntity === "receipt") {
    const syncId = payload.sync_id || `bill-${payload.receiptNo || payload.id || Date.now()}`;
    const itemsArr =
      Array.isArray(payload.items) && payload.items.length > 0
        ? payload.items.map((it) => ({
            name: it.name,
            barcode: it.barcode || "",
            sku: it.sku || "",
            qty: Number(it.qty || 1),
            price: Number(it.price || 0)
          }))
        : [
            {
              name: payload.productName || "Item",
              qty: Number(payload.qty || 1),
              price: Number(payload.unitPrice ?? payload.total ?? 0)
            }
          ];

    const row = {
      sync_id: syncId,
      client_id: clientId,
      receipt_no: String(payload.receiptNo || payload.receipt_no || syncId),
      customer_name: String(payload.customerName || payload.customer_name || "v"),
      total: Number(payload.total || 0),
      subtotal: Number(payload.subtotal ?? payload.total ?? 0),
      discount: Number(payload.discount || 0),
      payment_method: String(payload.payment_method || "Cash"),
      bill_date: String(payload.date || new Date().toISOString().slice(0, 10)),
      time_str: String(payload.timeStr || ""),
      items_json: JSON.stringify(itemsArr)
    };
    if (branchId) row.branch_id = branchId;
    return { table: "bills", row };
  }

  if (cleanEntity === "table") {
    const tName = String(payload.table_name || "Table").trim();
    const slug = tName.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "table";
    const syncId = payload.sync_id || `tbl-${slug}`;
    const row = {
      sync_id: syncId,
      client_id: clientId,
      table_name: tName,
      status: String(payload.status || "EMPTY").toUpperCase(),
      active_kot_sync_id: String(payload.active_kot_sync_id || "")
    };
    if (branchId) row.branch_id = branchId;
    return { table: "tables", row };
  }

  if (cleanEntity === "kot") {
    const syncId = payload.sync_id || `kot-${Date.now()}`;
    const itemsJson =
      typeof payload.items_json === "string"
        ? payload.items_json
        : JSON.stringify(Array.isArray(payload.items) ? payload.items : []);
    const row = {
      sync_id: syncId,
      client_id: clientId,
      table_sync_id: String(payload.table_sync_id || ""),
      table_name: String(payload.table_name || "Takeaway"),
      status: String(payload.status || "OPEN").toUpperCase(),
      items_json: itemsJson
    };
    if (branchId) row.branch_id = branchId;
    return { table: "kots", row };
  }

  return null;
}

async function upsertSupabaseWithFallback(endpoint, headers, table, row) {
  let res = await fetch(`${endpoint}/rest/v1/${table}?on_conflict=sync_id`, {
    method: "POST",
    headers: {
      ...headers,
      Prefer: "resolution=merge-duplicates,return=minimal"
    },
    body: JSON.stringify(row)
  });

  if (!res.ok) {
    const errText = await res.text();
    const optionalCols = [
      "branch_id",
      "barcode",
      "barcode_image_base64",
      "image_base64",
      "purchase_price",
      "sku",
      "notes",
      "subtotal",
      "discount",
      "payment_method",
      "time_str"
    ];
    let stripped = false;
    const retryRow = { ...row };
    for (const col of optionalCols) {
      if (errText.includes(col) && col in retryRow) {
        delete retryRow[col];
        stripped = true;
      }
    }
    if (stripped) {
      res = await fetch(`${endpoint}/rest/v1/${table}?on_conflict=sync_id`, {
        method: "POST",
        headers: {
          ...headers,
          Prefer: "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify(retryRow)
      });
      if (!res.ok) {
        const retryErr = await res.text();
        throw new Error(`${table} sync error (${res.status}): ${retryErr}`);
      }
      return;
    }
    throw new Error(`${table} sync error (${res.status}): ${errText}`);
  }
}

async function pullRemoteWorkspaceData(endpoint, headers, clientId, state) {
  const encodedClient = encodeURIComponent(clientId);

  const [prodRes, custRes, billRes, tblRes, kotRes, branchRes, branchUsersRes] = await Promise.all([
    fetch(`${endpoint}/rest/v1/products?client_id=eq.${encodedClient}&select=*`, { headers }),
    fetch(`${endpoint}/rest/v1/customers?client_id=eq.${encodedClient}&select=*`, { headers }),
    fetch(`${endpoint}/rest/v1/bills?client_id=eq.${encodedClient}&select=*`, { headers }),
    fetch(`${endpoint}/rest/v1/tables?client_id=eq.${encodedClient}&select=*`, { headers }),
    fetch(`${endpoint}/rest/v1/kots?client_id=eq.${encodedClient}&select=*`, { headers }),
    fetch(`${endpoint}/rest/v1/branches?client_id=eq.${encodedClient}&select=*`, { headers }).catch(() => null),
    fetch(`${endpoint}/rest/v1/branch_users?client_id=eq.${encodedClient}&select=*`, { headers }).catch(() => null)
  ]);

  let pulledProducts = 0;
  let pulledCustomers = 0;
  let pulledBills = 0;
  let pulledTables = 0;
  let pulledKots = 0;
  let pulledBranches = 0;

  if (branchRes && branchRes.ok) {
    const remoteBranches = await branchRes.json();
    if (Array.isArray(remoteBranches)) {
      for (const rb of remoteBranches) {
        const bid = String(rb.branch_id || rb.id || rb.sync_id || "").trim();
        if (!bid) continue;
        const bname = String(rb.branch_name || rb.name || bid).trim();
        const existingIdx = state.branches.findIndex(
          (lb) =>
            (rb.sync_id && lb.sync_id === rb.sync_id) ||
            String(lb.branch_id || lb.id || "").trim() === bid
        );
        const mappedBranch = {
          id: rb.id || bid,
          sync_id: rb.sync_id || `br-${bid}`,
          client_id: clientId,
          branch_id: bid,
          branch_name: bname,
          is_active: rb.is_active !== false
        };
        if (existingIdx >= 0) {
          state.branches[existingIdx] = { ...state.branches[existingIdx], ...mappedBranch };
        } else {
          state.branches.push(mappedBranch);
          pulledBranches++;
        }
      }
    }
  }

  if (branchUsersRes && branchUsersRes.ok) {
    const remoteUsers = await branchUsersRes.json();
    if (Array.isArray(remoteUsers)) {
      state.branchUsers = remoteUsers.map((ru) => ({
        id: ru.id || ru.sync_id || `bu_${ru.branch_id}_${ru.username}`,
        sync_id: ru.sync_id || `bu-${ru.branch_id}-${ru.username}`,
        client_id: clientId,
        branch_id: String(ru.branch_id || "").trim(),
        username: String(ru.username || "").trim(),
        password: String(ru.password || "").trim(),
        role: String(ru.role || "branch").trim().toLowerCase(),
        is_active: ru.is_active !== false
      }));
    }
  }

  if (prodRes.ok) {
    const remoteProds = await prodRes.json();
    if (Array.isArray(remoteProds)) {
      for (const rp of remoteProds) {
        const name = String(rp.name || "").trim();
        if (!name) continue;
        const remoteBranchId = String(rp.branch_id || "").trim();
        const existingIdx = state.products.findIndex((lp) => {
          if (rp.sync_id && lp.sync_id === rp.sync_id) return true;
          const localBranchId = String(lp.branch_id || "").trim();
          return (
            lp.name.trim().toLowerCase() === name.toLowerCase() &&
            localBranchId === remoteBranchId
          );
        });
        const mappedProd = {
          id:
            existingIdx >= 0
              ? state.products[existingIdx].id
              : rp.sync_id || `P_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
          sync_id: rp.sync_id || `prod-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
          client_id: clientId,
          branch_id: remoteBranchId,
          barcode: String(
            rp.barcode ?? (existingIdx >= 0 ? state.products[existingIdx].barcode : "") ?? ""
          ).trim(),
          sku: rp.sku || (existingIdx >= 0 ? state.products[existingIdx].sku : "SKU"),
          name,
          purchasePrice: Number(
            rp.purchase_price ?? (existingIdx >= 0 ? state.products[existingIdx].purchasePrice : 0)
          ),
          salePrice: Number(rp.price ?? 0),
          stock: Number(rp.stock ?? 0),
          image_base64: String(
            rp.image_base64 ?? (existingIdx >= 0 ? state.products[existingIdx].image_base64 : "") ?? ""
          ),
          barcode_image_base64: String(
            rp.barcode_image_base64 ??
              (existingIdx >= 0 ? state.products[existingIdx].barcode_image_base64 : "") ??
              ""
          )
        };
        if (existingIdx >= 0) {
          state.products[existingIdx] = mappedProd;
        } else {
          state.products.push(mappedProd);
          pulledProducts++;
        }
      }
    }
  }

  if (custRes.ok) {
    const remoteCusts = await custRes.json();
    if (Array.isArray(remoteCusts)) {
      for (const rc of remoteCusts) {
        const name = String(rc.name || "").trim();
        if (!name) continue;
        const phone = String(rc.phone || "").trim();
        const existingIdx = state.customers.findIndex(
          (lc) =>
            (rc.sync_id && lc.sync_id === rc.sync_id) ||
            (lc.name.trim().toLowerCase() === name.toLowerCase() &&
              String(lc.phone || "").trim() === phone)
        );
        const mappedCust = {
          id:
            existingIdx >= 0
              ? state.customers[existingIdx].id
              : rc.sync_id || `C_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
          sync_id: rc.sync_id || `cust-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
          client_id: clientId,
          branch_id: String(rc.branch_id || "").trim(),
          name,
          phone,
          address: String(rc.address || "").trim(),
          notes: String(rc.notes || "").trim()
        };
        if (existingIdx >= 0) {
          state.customers[existingIdx] = mappedCust;
        } else {
          state.customers.push(mappedCust);
          pulledCustomers++;
        }
      }
    }
  }

  if (billRes.ok) {
    const remoteBills = await billRes.json();
    if (Array.isArray(remoteBills)) {
      for (const rb of remoteBills) {
        if (!rb || typeof rb !== "object") continue;
        const statusUpper = String(rb.status || "COMPLETED").trim().toUpperCase();
        if (statusUpper === "DRAFT" || statusUpper === "DISCARDED") continue;

        const syncId = String(rb.sync_id || rb.id || "").trim();
        const receiptNo = String(rb.receipt_no ?? rb.receiptNo ?? rb.bill_no ?? syncId).trim();
        if (!receiptNo && !syncId) continue;

        let rawItems = rb.items_json ?? rb.items ?? [];
        if (typeof rawItems === "string") {
          try {
            rawItems = rawItems.trim() ? JSON.parse(rawItems) : [];
          } catch {
            rawItems = [];
          }
        }
        if (!Array.isArray(rawItems)) rawItems = [];

        const itemsArr = rawItems.map((it) => {
          const itemObj = it && typeof it === "object" ? it : { name: String(it || "Item") };
          const qty = Number(itemObj.qty ?? itemObj.quantity ?? 1) || 1;
          const price = Number(itemObj.price ?? itemObj.rate ?? itemObj.unitPrice ?? 0) || 0;
          return {
            name: String(itemObj.name ?? itemObj.item_name ?? itemObj.productName ?? "Item").trim(),
            barcode: String(itemObj.barcode || "").trim(),
            sku: String(itemObj.sku || "").trim(),
            qty,
            price
          };
        });

        const total =
          Number(rb.total ?? rb.final_total ?? rb.total_amount ?? rb.subtotal ?? 0) || 0;
        const subtotal = Number(rb.subtotal ?? rb.sub_total ?? total) || 0;
        const rawDateSource = String(
          rb.bill_date || rb.billDate || rb.date || rb.created_at || new Date().toISOString()
        ).trim();
        const rawDate = rawDateSource.slice(0, 10);

        const mappedSale = {
          id: syncId || `S_${receiptNo}`,
          sync_id: syncId || `bill-${receiptNo}`,
          client_id: String(rb.client_id || clientId).trim(),
          branch_id: String(rb.branch_id ?? rb.branchId ?? "").trim(),
          receiptNo: receiptNo || syncId,
          customerId: rb.customer_id ?? null,
          customerName: String(rb.customer_name ?? rb.customerName ?? "Walk-in Customer").trim(),
          productName:
            itemsArr.length > 0
              ? itemsArr.map((it) => `${it.name} x${it.qty}`).join(", ")
              : String(rb.product_name || rb.productName || "Bill Items"),
          items: itemsArr,
          qty:
            itemsArr.length > 0
              ? itemsArr.reduce((acc, it) => acc + Number(it.qty || 1), 0)
              : Number(rb.qty || 1),
          unitPrice: Number(rb.unitPrice ?? rb.unit_price ?? total) || 0,
          subtotal,
          discount: Number(rb.discount ?? 0) || 0,
          paid_amount: Number(rb.paid_amount ?? total) || 0,
          credit_due: Number(rb.credit_due ?? 0) || 0,
          payment_method: String(
            rb.payment_method ?? rb.paymentMethod ?? rb.payment_mode ?? "Cash"
          ).trim(),
          bill_text: String(rb.bill_text ?? ""),
          status: statusUpper,
          total,
          date: rawDate,
          timeStr: String(rb.time_str ?? rb.timeStr ?? "").trim()
        };

        const existingIdx = state.sales.findIndex(
          (ls) =>
            (mappedSale.sync_id && ls.sync_id === mappedSale.sync_id) ||
            (mappedSale.receiptNo && ls.receiptNo === mappedSale.receiptNo)
        );
        if (existingIdx >= 0) {
          state.sales[existingIdx] = { ...state.sales[existingIdx], ...mappedSale };
        } else {
          state.sales.push(mappedSale);
          pulledBills++;
        }
      }
    }
  }

  if (tblRes.ok) {
    const remoteTables = await tblRes.json();
    if (Array.isArray(remoteTables)) {
      for (const rt of remoteTables) {
        const tName = String(rt.table_name || "").trim();
        if (!tName) continue;
        const syncId = rt.sync_id || `tbl-${tName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
        const mappedTbl = {
          sync_id: syncId,
          client_id: clientId,
          branch_id: String(rt.branch_id || "").trim(),
          table_name: tName,
          status: String(rt.status || "EMPTY").toUpperCase() === "ACTIVE" ? "ACTIVE" : "EMPTY",
          active_kot_sync_id: String(rt.active_kot_sync_id || "")
        };
        const existingIdx = state.tables.findIndex(
          (lt) =>
            lt.sync_id === syncId ||
            (lt.table_name.toLowerCase() === tName.toLowerCase() &&
              String(lt.branch_id || "").trim() === mappedTbl.branch_id)
        );
        if (existingIdx >= 0) {
          state.tables[existingIdx] = mappedTbl;
        } else {
          state.tables.push(mappedTbl);
          pulledTables++;
        }
      }
    }
  }

  if (kotRes.ok) {
    const remoteKots = await kotRes.json();
    if (Array.isArray(remoteKots)) {
      for (const rk of remoteKots) {
        const syncId = String(rk.sync_id || "").trim();
        if (!syncId) continue;
        let itemsArr = [];
        try {
          itemsArr = JSON.parse(rk.items_json || "[]");
        } catch {
          itemsArr = [];
        }
        const rawStatus = String(rk.status || "OPEN").toUpperCase();
        const mappedKot = {
          sync_id: syncId,
          client_id: clientId,
          branch_id: String(rk.branch_id || "").trim(),
          table_sync_id: String(rk.table_sync_id || ""),
          table_name: String(rk.table_name || "Takeaway"),
          status: rawStatus === "SETTLED" || rawStatus === "CLOSED" ? "SETTLED" : "ACTIVE",
          items: itemsArr,
          created_at: rk.created_at || new Date().toISOString()
        };
        const existingIdx = state.kots.findIndex((lk) => lk.sync_id === syncId);
        if (existingIdx >= 0) {
          state.kots[existingIdx] = mappedKot;
        } else {
          state.kots.push(mappedKot);
          pulledKots++;
        }
      }
    }
  }

  return { pulledProducts, pulledCustomers, pulledBills, pulledTables, pulledKots, pulledBranches };
}

async function fetchWorkspaceMatch(endpoint, headers, table, cleanId, cleanKey) {
  const attempts = [
    `${endpoint}/rest/v1/${table}?client_id=eq.${encodeURIComponent(cleanId)}&access_key=eq.${encodeURIComponent(cleanKey)}&select=*`,
    `${endpoint}/rest/v1/${table}?workspace_id=eq.${encodeURIComponent(cleanId)}&access_key=eq.${encodeURIComponent(cleanKey)}&select=*`,
    `${endpoint}/rest/v1/${table}?client_id=eq.${encodeURIComponent(cleanId)}&select=*`
  ];

  let lastStatus = 0;
  let lastBody = "";

  for (const url of attempts) {
    const res = await fetch(url, { headers });
    if (res.ok) {
      const rows = await res.json();
      if (Array.isArray(rows) && rows.length > 0) {
        if (url.includes("&select=*") && !url.includes("access_key=")) {
          const matched = rows.filter((r) => {
            const possibleKeys = [r.access_key, r.api_key, r.passcode, r.password, r.pin, r.key]
              .filter((v) => v !== undefined && v !== null)
              .map((v) => String(v).trim());
            return possibleKeys.includes(cleanKey);
          });
          if (matched.length > 0) {
            return { ok: true, rows: matched };
          }
          return { ok: false, notFound: true, message: "Invalid Client ID or Access Key." };
        }
        return { ok: true, rows };
      }
      lastStatus = res.status;
      lastBody = "No matching record";
    } else {
      lastStatus = res.status;
      lastBody = await res.text();
    }
  }

  return {
    ok: false,
    status: lastStatus,
    message: `Table "${table}" (${lastStatus}): ${lastBody}`
  };
}

async function authorizeClientWithSupabase({ clientId, accessKey, role, username, branchId }) {
  const cleanId = String(clientId || "").trim();
  const cleanKey = String(accessKey || "").trim();
  const cleanRole =
    String(role || "owner").trim().toLowerCase() === "branch" ? "branch" : "owner";
  const cleanUsername = String(username || "").trim();
  const cleanBranchId = cleanRole === "branch" ? String(branchId || "").trim() : "";

  if (!cleanId || !cleanKey) {
    return { ok: false, message: "Enter both Client ID and Access Key." };
  }
  if (cleanRole === "branch" && !cleanBranchId) {
    return { ok: false, message: "Enter Assigned Branch ID for Branch login." };
  }

  const state = readData();
  let endpoint = DEFAULT_SUPABASE_URL;
  try {
    endpoint = normalizeSupabaseEndpoint(state.company?.cloudEndpoint);
  } catch {
    endpoint = DEFAULT_SUPABASE_URL;
  }

  const apiKey = String(state.company?.cloudApiKey || DEFAULT_SUPABASE_ANON_KEY).trim() || DEFAULT_SUPABASE_ANON_KEY;
  const headers = getSupabaseHeaders(apiKey);

  try {
    const authTables = ["client_workspaces", "clients"];
    let matchedRows = null;
    const errors = [];

    for (const tbl of authTables) {
      const result = await fetchWorkspaceMatch(endpoint, headers, tbl, cleanId, cleanKey);
      if (result.ok && result.rows && result.rows.length > 0) {
        matchedRows = result.rows;
        break;
      }
      if (result.notFound) {
        return { ok: false, message: result.message };
      }
      errors.push(result.message);
    }

    if (!matchedRows) {
      const joinedErr = errors.join(" | ");
      if (joinedErr.includes("permission denied") || joinedErr.includes("42501")) {
        return {
          ok: false,
          message: "Permission denied (RLS) reading workspace table. Check Supabase RLS policies for anon key."
        };
      }
      return {
        ok: false,
        message: `Invalid Client ID or Access Key. (${joinedErr})`
      };
    }

    const client = matchedRows[0];
    if (client.is_active === false || String(client.status || "").toLowerCase() === "inactive") {
      return { ok: false, message: "This client license is inactive. Contact administrator." };
    }

    const resolvedClientId = String(client.client_id || client.workspace_id || cleanId).trim();
    const resolvedClientName = String(
      client.client_name || client.workspace_name || client.business_name || resolvedClientId
    ).trim();

    state.auth = {
      authorized: true,
      clientId: resolvedClientId,
      clientName: resolvedClientName,
      role: cleanRole,
      username: cleanUsername,
      assignedBranchId: cleanBranchId,
      activeBranchId: cleanBranchId
    };
    state.company.taxId = resolvedClientId;
    state.company.cloudEndpoint = endpoint;
    state.company.cloudApiKey = apiKey;

    let pulled = {
      pulledProducts: 0,
      pulledCustomers: 0,
      pulledBills: 0,
      pulledTables: 0,
      pulledKots: 0,
      pulledBranches: 0
    };

    try {
      pulled = await pullRemoteWorkspaceData(endpoint, headers, resolvedClientId, state);
    } catch (pullErr) {
      console.error("Workspace pull warning:", pullErr.message);
    }

    if (cleanRole === "owner" && !state.auth.activeBranchId && state.branches.length > 0) {
      state.auth.activeBranchId = String(state.branches[0].branch_id || "").trim();
    }
    writeData(state);

    const roleMsg =
      cleanRole === "branch"
        ? `Branch: ${cleanBranchId}`
        : `Owner (${state.branches.length} branches)`;

    return {
      ok: true,
      message: `Authorized ${state.auth.clientName} [${roleMsg}] — Pulled ${pulled.pulledProducts} products, ${pulled.pulledCustomers} customers, ${pulled.pulledBills} bills`
    };
  } catch (err) {
    return { ok: false, message: `Connection failed: ${formatFetchError(err)}` };
  }
}

async function syncNowWithSupabase() {
  const state = readData();
  if (!state.auth || !state.auth.authorized || !state.auth.clientId) {
    return { ok: false, message: "Authorize client first before syncing." };
  }

  let endpoint = DEFAULT_SUPABASE_URL;
  try {
    endpoint = normalizeSupabaseEndpoint(state.company?.cloudEndpoint);
  } catch {
    endpoint = DEFAULT_SUPABASE_URL;
  }
  const apiKey = String(state.company?.cloudApiKey || DEFAULT_SUPABASE_ANON_KEY).trim() || DEFAULT_SUPABASE_ANON_KEY;
  const clientId = state.auth.clientId;
  const defaultBranchId =
    state.auth.role === "branch"
      ? String(state.auth.assignedBranchId || "").trim()
      : String(state.auth.activeBranchId || "").trim();
  const headers = getSupabaseHeaders(apiKey);

  try {
    let pushedCount = 0;
    const queue = Array.isArray(state.syncQueue) ? state.syncQueue : [];

    for (const item of queue) {
      const entity = String(item.entity || "").toLowerCase();
      if (!SYNCED_ENTITIES.has(entity)) {
        continue;
      }

      const mapped = toSupabaseRow(entity, item.payload || {}, clientId, defaultBranchId);
      if (!mapped) continue;

      await upsertSupabaseWithFallback(endpoint, headers, mapped.table, mapped.row);
      pushedCount++;
    }

    state.syncQueue = [];

    const pulled = await pullRemoteWorkspaceData(endpoint, headers, clientId, state);
    writeData(state);

    return {
      ok: true,
      message: `Synced (${pushedCount} pushed | +${pulled.pulledProducts} products, +${pulled.pulledCustomers} customers, +${pulled.pulledBills} bills)`
    };
  } catch (err) {
    return { ok: false, message: `Sync error: ${formatFetchError(err)}` };
  }
}

function buildEscposBuffer(receiptPayload, printerCfg) {
  const ESC = 0x1b;
  const GS = 0x1d;
  const chunks = [];

  chunks.push(Buffer.from([ESC, 0x40]));
  chunks.push(Buffer.from([ESC, 0x74, 0x00]));
  chunks.push(Buffer.from([ESC, 0x4d, 0x00]));
  chunks.push(Buffer.from([ESC, 0x21, 0x00]));
  chunks.push(Buffer.from(`${receiptPayload.plainTextBody || ""}\n`, "ascii"));

  chunks.push(Buffer.from([ESC, 0x45, 0x01]));
  chunks.push(Buffer.from([GS, 0x21, 0x11]));
  chunks.push(Buffer.from(`${receiptPayload.totalBanner || ""}\n`, "ascii"));

  chunks.push(Buffer.from([GS, 0x21, 0x00]));
  chunks.push(Buffer.from([ESC, 0x45, 0x00]));
  chunks.push(Buffer.from("================================================\n", "ascii"));

  chunks.push(Buffer.from([ESC, 0x45, 0x01]));
  chunks.push(Buffer.from([GS, 0x21, 0x01]));
  chunks.push(Buffer.from(`${receiptPayload.paymentBanner || ""}\n`, "ascii"));

  chunks.push(Buffer.from([GS, 0x21, 0x00]));
  chunks.push(Buffer.from([ESC, 0x45, 0x00]));
  chunks.push(Buffer.from("================================================\n", "ascii"));
  chunks.push(Buffer.from("             THANK YOU VISIT AGAIN\n\n\n\n\n", "ascii"));

  if (printerCfg.cutPaper !== false) {
    chunks.push(Buffer.from([GS, 0x56, 0x42, 0x00]));
  }

  return Buffer.concat(chunks);
}

function sendRawToNetwork(ip, port, buffer) {
  return new Promise((resolve, reject) => {
    const client = new net.Socket();
    client.setTimeout(5000);
    client.connect(Number(port || 9100), ip, () => {
      client.write(buffer, () => {
        client.end();
        resolve();
      });
    });
    client.on("error", (err) => reject(err));
    client.on("timeout", () => {
      client.destroy();
      reject(new Error("Network printer connection timed out"));
    });
  });
}

function sendRawToWindowsShare(sharePath, buffer) {
  return new Promise((resolve, reject) => {
    const tmpFile = path.join(os.tmpdir(), `techbay_escpos_${Date.now()}.bin`);
    fs.writeFileSync(tmpFile, buffer);
    execFile("cmd.exe", ["/c", "copy", "/b", tmpFile, sharePath], (err, stdout, stderr) => {
      try {
        fs.unlinkSync(tmpFile);
      } catch {}
      if (err) {
        reject(new Error(stderr || stdout || err.message));
      } else {
        resolve();
      }
    });
  });
}

async function printViaEscpos(receiptPayload, printerCfg) {
  const escBuf = buildEscposBuffer(receiptPayload, printerCfg);
  if (printerCfg.escposTargetType === "network") {
    if (!printerCfg.escposIp) {
      throw new Error("Network printer IP is not configured.");
    }
    await sendRawToNetwork(printerCfg.escposIp, printerCfg.escposPort || 9100, escBuf);
    return `Printed via ESC/POS TCP (${printerCfg.escposIp}:${printerCfg.escposPort || 9100})`;
  }
  const targetShare = printerCfg.escposSharePath || "\\\\localhost\\POS80";
  await sendRawToWindowsShare(targetShare, escBuf);
  return `Printed via ESC/POS Share (${targetShare})`;
}

function printViaWindowsDriver(receiptPayload, printerCfg) {
  return new Promise((resolve, reject) => {
    const is58 = printerCfg.paperWidth === "58mm";
    const pageWidthCss = is58 ? "58mm" : "80mm";
    const bodyWidthCss = is58 ? "54mm" : "76mm";
    const fontSizePx = is58 ? "10px" : "11.5px";
    const bannerSizePx = is58 ? "14px" : "17px";

    const printWin = new BrowserWindow({
      show: false,
      webPreferences: {
        sandbox: true
      }
    });

    const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8" />
<style>
  @page { size: ${pageWidthCss} auto; margin: 0; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: ${bodyWidthCss};
    background: #fff;
    color: #000;
    font-family: "Consolas", "Courier New", monospace;
    font-size: ${fontSizePx};
    line-height: 1.25;
  }
  .wrap { padding: 3mm 2mm 6mm 2mm; }
  pre {
    margin: 0;
    white-space: pre;
    font-family: "Consolas", "Courier New", monospace;
    font-size: ${fontSizePx};
  }
  .banner {
    font-weight: 700;
    font-size: ${bannerSizePx};
    letter-spacing: 0.2px;
    margin: 2px 0;
  }
  .thanks {
    text-align: center;
    margin-top: 6px;
    font-weight: 600;
  }
</style>
</head>
<body>
  <div class="wrap">
    <pre>${escapeXml(receiptPayload.plainTextBody || "")}</pre>
    <pre class="banner">${escapeXml(receiptPayload.totalBanner || "")}</pre>
    <pre>================================================</pre>
    <pre class="banner">${escapeXml(receiptPayload.paymentBanner || "")}</pre>
    <pre>================================================</pre>
    <div class="thanks">THANK YOU VISIT AGAIN</div>
    <pre>


</pre>
  </div>
</body>
</html>`;

    printWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    printWin.webContents.once("did-finish-load", () => {
      const options = {
        silent: Boolean(printerCfg.silentDriver),
        printBackground: false,
        margins: { marginType: "none" }
      };
      if (printerCfg.driverDeviceName) {
        options.deviceName = printerCfg.driverDeviceName;
      }

      printWin.webContents.print(options, (success, failureReason) => {
        printWin.close();
        if (!success) {
          reject(new Error(failureReason || "Windows driver print canceled or failed"));
        } else {
          resolve(
            `Printed via Windows Driver${printerCfg.driverDeviceName ? ` (${printerCfg.driverDeviceName})` : ""}`
          );
        }
      });
    });
  });
}

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    title: "Techbay POS",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
}

app.whenReady().then(() => {
  ipcMain.handle("pos:getAll", () => readData());
  ipcMain.handle("pos:saveAll", (_, newData) => writeData(newData));

  ipcMain.handle("pos:authorizeClient", async (_, creds) => {
    return authorizeClientWithSupabase(creds || {});
  });

  ipcMain.handle("pos:logoutClient", () => {
    const state = readData();
    state.auth = {
      authorized: false,
      clientId: "",
      clientName: "",
      role: "owner",
      username: "",
      assignedBranchId: "",
      activeBranchId: ""
    };
    return writeData(state);
  });

  ipcMain.handle("pos:unlockApp", (_, enteredCode) => {
    const state = readData();
    const result = tryUnlock(state, enteredCode);
    if (result.ok) writeData(state);
    return result;
  });

  ipcMain.handle("pos:syncNow", async () => {
    return syncNowWithSupabase();
  });

  ipcMain.handle("pos:getPrinters", async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return [];
    return await mainWindow.webContents.getPrintersAsync();
  });

  ipcMain.handle("pos:printReceipt", async (_, receiptPayload) => {
    const state = readData();
    const printerCfg = state.printer || DEFAULT_STATE.printer;
    const mode = receiptPayload.forceMode || printerCfg.mode || "escpos";

    try {
      if (mode === "driver") {
        const msg = await printViaWindowsDriver(receiptPayload, printerCfg);
        return { ok: true, message: msg };
      }
      const msg = await printViaEscpos(receiptPayload, printerCfg);
      return { ok: true, message: msg };
    } catch (err) {
      return { ok: false, message: `Print failed: ${formatFetchError(err)}` };
    }
  });

  createWindow();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
