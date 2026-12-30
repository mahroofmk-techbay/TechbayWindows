const { app, BrowserWindow, ipcMain, nativeImage } = require("electron");
const path = require("path");
const fs = require("fs");
const net = require("net");
const os = require("os");
const { execFile } = require("child_process");
const crypto = require("crypto");
const Shared = require("./renderer/shared.js");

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
  const remoteState = String(lock.remoteState || "");
  const remoteOpen = remoteState === "unlocked" && (!lock.remoteUntilMs || nowMs < Number(lock.remoteUntilMs));
  if (remoteState === "locked") {
    // the administrator locked this device from the backend: nothing but the backend can open it again
    lock.locked = true;
    lock.reason = `This device was locked by the administrator.${lock.remoteMessage ? " " + lock.remoteMessage : ""}`;
    return;
  }
  if (remoteOpen) {
    // the administrator unlocked this device from the backend
    lock.locked = false;
    lock.licenseExpired = false;
    lock.reason = "";
    return;
  }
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
  "branch_user",
  "expense",
  "purchase",
  "purchase_return",
  "sale_return"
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
    lastSeenAt: "",
    remoteState: "",
    remoteUntilMs: 0,
    remoteMessage: ""
  },
  device: {
    code: "",
    ref: "",
    billSeq: 0
  },
  syncMeta: {
    since: {},
    noUpdatedAt: {},
    lastSyncAt: ""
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
    cloudApiKey: DEFAULT_SUPABASE_ANON_KEY,
    logoDataUrl: "",
    upiId: "",
    receiptFooter: "THANK YOU VISIT AGAIN"
  },
  printer: {
    autoPrintKot: true,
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

function newDeviceRef() {
  return `TD-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

// A first letter for this PC (A-Z) taken from its reference; the owner can change it in Setup (A, B, C ...).
function defaultDeviceCode(ref) {
  let sum = 0;
  for (const ch of String(ref || "")) sum += ch.charCodeAt(0);
  return String.fromCharCode(65 + (sum % 26));
}

function ensureDevice(raw) {
  const dev = { code: "", ref: "", billSeq: 0, ...(raw || {}) };
  if (!dev.ref) dev.ref = newDeviceRef();
  dev.code = Shared.cleanDeviceCode(dev.code) || defaultDeviceCode(dev.ref);
  dev.billSeq = Math.max(0, Math.floor(Number(dev.billSeq || 0)));
  return dev;
}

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
    device: ensureDevice(raw.device),
    syncMeta: {
      since: { ...((raw.syncMeta && raw.syncMeta.since) || {}) },
      noUpdatedAt: { ...((raw.syncMeta && raw.syncMeta.noUpdatedAt) || {}) },
      summaryHashes: { ...((raw.syncMeta && raw.syncMeta.summaryHashes) || {}) },
      lastSyncAt: String((raw.syncMeta && raw.syncMeta.lastSyncAt) || "")
    },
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
    const clean = sanitizeSyncedData(raw);
    if (!raw.device || !raw.device.ref) {
      fs.writeFileSync(DATA_FILE, JSON.stringify(clean, null, 2));   // keep the new device reference
    }
    return clean;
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
      customer_name: String(payload.customerName || payload.customer_name || "Walk-in Customer"),
      total: Number(payload.total || 0),
      subtotal: Number(payload.subtotal ?? payload.total ?? 0),
      discount: Number(payload.discount || 0),
      payment_method: String(payload.payment_method || "Cash"),
      bill_date: String(payload.date || new Date().toISOString().slice(0, 10)),
      time_str: String(payload.timeStr || ""),
      items_json: JSON.stringify(itemsArr)
    };
    // same columns the Android app writes, so Android devices and the WhatsApp bot can read desktop bills
    const billTotal = Number(payload.total || 0);
    row.final_total = billTotal;
    row.paid_amount = payload.paid_amount != null ? Number(payload.paid_amount) : billTotal;
    row.credit_due = Number(payload.credit_due || 0);
    row.created_at = Shared.localDateTimeStr(payload);
    row.status = String(payload.status || "COMPLETED").toUpperCase();
    const baseText = String(payload.bill_text || "");
    row.bill_text = `${baseText}${baseText ? "\n" : ""}${Shared.itemsMetaLine(itemsArr)}`;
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

  const createdAtOf = (pl) =>
    String(pl.createdAtLocal || `${String(pl.date || new Date().toISOString().slice(0, 10)).slice(0, 10)} 12:00:00`);

  if (cleanEntity === "expense") {
    const row = {
      sync_id: payload.sync_id || `exp-${payload.id || Date.now()}`,
      client_id: clientId,
      title: String(payload.title || "Expense").trim(),
      category: String(payload.category || "General").trim(),
      amount: Number(payload.amount || 0),
      created_at: createdAtOf(payload)
    };
    if (branchId) row.branch_id = branchId;
    return { table: "expenses", row };
  }

  if (cleanEntity === "purchase") {
    const qty = Number(payload.qty || 0);
    const total = Number(payload.total || 0);
    const row = {
      sync_id: payload.sync_id || `purch-${payload.id || Date.now()}`,
      client_id: clientId,
      supplier_name: String(payload.supplier || payload.supplier_name || "General Supplier").trim(),
      product_name: String(payload.productName || payload.product_name || "").trim(),
      qty,
      unit_cost: qty > 0 ? total / qty : 0,
      total_amount: total,
      status: String(payload.status || "ACTIVE").toUpperCase(),
      created_at: createdAtOf(payload)
    };
    if (branchId) row.branch_id = branchId;
    return { table: "purchases", row };
  }

  if (cleanEntity === "purchase_return") {
    const row = {
      sync_id: payload.sync_id || `pr-${payload.id || Date.now()}`,
      client_id: clientId,
      purchase_sync_id: String(payload.purchase_sync_id || payload.purchaseId || ""),
      qty: Number(payload.qty || 0),
      created_at: createdAtOf(payload)
    };
    if (branchId) row.branch_id = branchId;
    return { table: "purchase_returns", row };
  }

  if (cleanEntity === "sale_return") {
    const row = {
      sync_id: payload.sync_id || `sr-${payload.id || Date.now()}`,
      client_id: clientId,
      bill_sync_id: String(payload.sale_sync_id || payload.saleId || ""),
      receipt_no: String(payload.receiptNo || ""),
      refund_amount: Number(payload.refundAmount || 0),
      created_at: createdAtOf(payload)
    };
    if (branchId) row.branch_id = branchId;
    return { table: "sale_returns", row };
  }

  return null;
}

// every row carries updated_at, so other devices can fetch only what changed
function toSupabaseRowStamped(entity, payload, clientId, defaultBranchId) {
  const mapped = toSupabaseRow(entity, payload, clientId, defaultBranchId);
  if (mapped && mapped.table !== "branches" && mapped.table !== "branch_users") {
    mapped.row.updated_at = new Date().toISOString();
  }
  return mapped;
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
      "time_str",
      "updated_at",
      "final_total",
      "paid_amount",
      "credit_due",
      "created_at",
      "status",
      "bill_text",
      "items_json",
      "unit_cost",
      "supplier_name"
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

// One table, every page (the server returns at most 1000 rows per request).
async function fetchPagedRows(endpoint, headers, table, clientId, extraFilter) {
  const rows = [];
  const pageSize = 1000;
  for (let offset = 0; offset < 500000; offset += pageSize) {
    const url =
      `${endpoint}/rest/v1/${table}?client_id=eq.${encodeURIComponent(clientId)}${extraFilter || ""}` +
      `&select=*&order=sync_id.asc&limit=${pageSize}&offset=${offset}`;
    const res = await fetch(url, { headers });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return { ok: false, status: res.status, body, rows };
    }
    const page = await res.json();
    if (!Array.isArray(page)) return { ok: false, status: res.status, body: "unexpected answer", rows };
    rows.push(...page);
    if (page.length < pageSize) break;
  }
  return { ok: true, rows };
}

function isoFromMs(ms) {
  return new Date(ms).toISOString();
}

// Downloads everything that changed since the last sync. No state is touched here (only network work).
async function fetchRemoteWorkspaceRows(endpoint, headers, clientId, syncMeta) {
  const since = (syncMeta && syncMeta.since) || {};
  const noUpdatedAt = (syncMeta && syncMeta.noUpdatedAt) || {};
  const startedAt = Date.now();
  const incremental = ["products", "customers", "tables", "kots", "expenses", "purchases", "purchase_returns", "sale_returns"];
  const tables = [
    "products", "customers", "bills", "tables", "kots", "branches", "branch_users",
    "expenses", "purchases", "purchase_returns", "sale_returns"
  ];
  const remote = { _startedAt: startedAt, _newNoUpdatedAt: {} };

  await Promise.all(
    tables.map(async (table) => {
      let filter = "";
      if (incremental.includes(table) && since[table] && !noUpdatedAt[table]) {
        // 30 minutes of overlap so a PC with a slightly wrong clock never misses a change
        filter = `&updated_at=gt.${encodeURIComponent(isoFromMs(Number(since[table]) - 30 * 60 * 1000))}`;
      } else if (table === "bills" && since.bills) {
        // bills: everything of the last 7 days again (catches returns / status changes), older ones were pulled before
        const d = new Date(Number(since.bills) - 7 * 24 * 60 * 60 * 1000);
        const pad2 = (n) => String(n).padStart(2, "0");
        const txt = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} 00:00:00`;
        filter = `&created_at=gte.${encodeURIComponent(txt)}`;
      }
      try {
        let r = await fetchPagedRows(endpoint, headers, table, clientId, filter);
        if (!r.ok && filter && r.status === 400) {
          if (table !== "bills") remote._newNoUpdatedAt[table] = true;
          r = await fetchPagedRows(endpoint, headers, table, clientId, "");
        }
        remote[table] = r;
      } catch (err) {
        remote[table] = { ok: false, status: 0, body: formatFetchError(err), rows: [] };
      }
    })
  );
  return remote;
}

// Merges downloaded rows into `state` (synchronous work only, so it can run on the freshest saved state).
async function pullRemoteWorkspaceData(clientId, state, remote) {
  const asRes = (r) => ({ ok: !!(r && r.ok), json: async () => (r && r.rows) || [] });
  const prodRes = asRes(remote.products);
  const custRes = asRes(remote.customers);
  const billRes = asRes(remote.bills);
  const tblRes = asRes(remote.tables);
  const kotRes = asRes(remote.kots);
  const branchRes = asRes(remote.branches);
  const branchUsersRes = asRes(remote.branch_users);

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
        const receiptNo = String(
          rb.receipt_no ?? rb.receiptNo ?? rb.bill_no ?? (syncId ? `AND-${syncId.replace(/[^A-Za-z0-9]/g, "").slice(-6).toUpperCase()}` : "")
        ).trim();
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
        if (rawItems.length === 0 && rb.bill_text) {
          rawItems = Shared.parseItemsMeta(rb.bill_text);   // bills made on the Android app keep their items in the receipt text
        }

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
          timeStr: String(rb.time_str ?? rb.timeStr ?? String(rb.created_at || "").slice(11, 19) ?? "").trim()
        };

        const existingIdx = state.sales.findIndex(
          (ls) =>
            (mappedSale.sync_id && ls.sync_id === mappedSale.sync_id) ||
            (!mappedSale.sync_id && mappedSale.receiptNo && ls.receiptNo === mappedSale.receiptNo)
        );
        if (existingIdx >= 0) {
          state.sales[existingIdx] = { ...state.sales[existingIdx], ...mappedSale, id: state.sales[existingIdx].id };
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

  // ---- expenses / purchases / returns (made on any device)
  const upsertBySync = (list, rec) => {
    const idx = list.findIndex((x) => x.sync_id && x.sync_id === rec.sync_id);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...rec, id: list[idx].id };
      return false;
    }
    list.push(rec);
    return true;
  };
  const dateOf = (r) => String(r.created_at || r.date || new Date().toISOString()).slice(0, 10);
  let pulledExtra = 0;

  for (const r of (remote.expenses && remote.expenses.ok ? remote.expenses.rows : [])) {
    if (!r.sync_id) continue;
    if (upsertBySync(state.expenses, {
      id: r.sync_id, sync_id: r.sync_id, client_id: clientId, branch_id: String(r.branch_id || "").trim(),
      title: String(r.title || "Expense"), category: String(r.category || "General"),
      amount: Number(r.amount || 0), date: dateOf(r)
    })) pulledExtra++;
  }
  for (const r of (remote.purchases && remote.purchases.ok ? remote.purchases.rows : [])) {
    if (!r.sync_id) continue;
    if (upsertBySync(state.purchases, {
      id: r.sync_id, sync_id: r.sync_id, client_id: clientId, branch_id: String(r.branch_id || "").trim(),
      supplier: String(r.supplier_name || r.supplier || "General Supplier"),
      productName: String(r.product_name || ""), qty: Number(r.qty || 0),
      total: Number(r.total_amount ?? r.total ?? 0), date: dateOf(r)
    })) pulledExtra++;
  }
  for (const r of (remote.purchase_returns && remote.purchase_returns.ok ? remote.purchase_returns.rows : [])) {
    if (!r.sync_id) continue;
    if (upsertBySync(state.purchaseReturns, {
      id: r.sync_id, sync_id: r.sync_id, client_id: clientId, branch_id: String(r.branch_id || "").trim(),
      purchaseId: String(r.purchase_sync_id || ""), purchase_sync_id: String(r.purchase_sync_id || ""),
      qty: Number(r.qty || 0), date: dateOf(r)
    })) pulledExtra++;
  }
  for (const r of (remote.sale_returns && remote.sale_returns.ok ? remote.sale_returns.rows : [])) {
    if (!r.sync_id) continue;
    if (upsertBySync(state.saleReturns, {
      id: r.sync_id, sync_id: r.sync_id, client_id: clientId, branch_id: String(r.branch_id || "").trim(),
      saleId: String(r.bill_sync_id || ""), sale_sync_id: String(r.bill_sync_id || ""),
      receiptNo: String(r.receipt_no || ""), refundAmount: Number(r.refund_amount || 0), date: dateOf(r)
    })) pulledExtra++;
  }

  return { pulledProducts, pulledCustomers, pulledBills, pulledTables, pulledKots, pulledBranches, pulledExtra };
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

// ---- backend lock / unlock of this device (same Supabase function the Android app uses)
async function checkRemoteDeviceLock(endpoint, headers, state) {
  try {
    const res = await fetch(`${endpoint}/rest/v1/rpc/device_lock_check`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        p_device_ref: state.device.ref,
        p_client_id: state.auth.clientId || "",
        p_bills: Array.isArray(state.sales) ? state.sales.length : 0,
        p_model: `${os.hostname()} (desktop)`
      })
    });
    if (!res.ok) return { ok: false, message: `device lock check: HTTP ${res.status}` };
    const obj = await res.json();
    const status = String(obj.status || "trial");
    return {
      ok: true,
      status,
      untilMs: obj.unlocked_until ? Date.parse(obj.unlocked_until) || 0 : 0,
      message: String(obj.message || "")
    };
  } catch (err) {
    return { ok: false, message: `device lock check: ${formatFetchError(err)}` };
  }
}

function applyRemoteLockResult(state, lockResult) {
  if (!lockResult || !lockResult.ok) return;
  const lock = state.appLock;
  if (lockResult.status === "locked" || lockResult.status === "unlocked") {
    lock.remoteState = lockResult.status;
    lock.remoteUntilMs = lockResult.untilMs || 0;
  } else {
    lock.remoteState = "";
    lock.remoteUntilMs = 0;
  }
  lock.remoteMessage = lockResult.message || "";
}

// ---- report summaries (sales, returns, purchases, expenses per branch and for ALL) so any device and the WhatsApp bot can read them
async function pushReportSummaries(endpoint, headers, clientId, state) {
  const rows = Shared.buildSummaries(state, formatLocalDate(Date.now()));
  const hashes = { ...((state.syncMeta && state.syncMeta.summaryHashes) || {}) };
  let pushed = 0;
  let firstError = "";
  for (const r of rows) {
    const t = r.totals;
    const key = `${r.branch}|${r.periodType}|${r.periodKey}`;
    const body = {
      p_client_id: clientId,
      p_branch_id: r.branch,
      p_period_type: r.periodType,
      p_period_key: r.periodKey,
      p_total_sale: t.total,
      p_cash_sale: t.cash,
      p_credit_sale: t.credit,
      p_card_sale: t.card,
      p_upi_sale: t.upi,
      p_bill_count: t.bills,
      p_sale_return: t.saleReturn,
      p_net_sale: t.netSale,
      p_purchase_total: t.purchaseGross,
      p_purchase_return: t.purchaseReturn,
      p_net_purchase: t.purchaseNet,
      p_expense_total: t.expense,
      p_cash_in_hand: t.cashInHand
    };
    const hash = JSON.stringify(body);
    if (hashes[key] === hash) continue;           // unchanged since the last push: nothing to send
    try {
      const res = await fetch(`${endpoint}/rest/v1/rpc/upsert_report_summary`, {
        method: "POST",
        headers,
        body: hash
      });
      if (res.ok) {
        hashes[key] = hash;
        pushed++;
      } else if (!firstError) {
        firstError = `report summary: HTTP ${res.status} ${await res.text().catch(() => "")}`.slice(0, 200);
      }
    } catch (err) {
      if (!firstError) firstError = `report summary: ${formatFetchError(err)}`;
    }
  }
  return { pushed, hashes, error: firstError };
}

let syncRunning = false;

async function syncNowWithSupabase() {
  if (syncRunning) return { ok: true, message: "Sync is already running" };
  syncRunning = true;
  try {
    return await runSync();
  } finally {
    syncRunning = false;
  }
}

async function runSync() {
  const state0 = readData();
  if (!state0.auth || !state0.auth.authorized || !state0.auth.clientId) {
    return { ok: false, message: "Authorize client first before syncing." };
  }

  let endpoint = DEFAULT_SUPABASE_URL;
  try {
    endpoint = normalizeSupabaseEndpoint(state0.company?.cloudEndpoint);
  } catch {
    endpoint = DEFAULT_SUPABASE_URL;
  }
  const apiKey = String(state0.company?.cloudApiKey || DEFAULT_SUPABASE_ANON_KEY).trim() || DEFAULT_SUPABASE_ANON_KEY;
  const clientId = state0.auth.clientId;
  const defaultBranchId =
    state0.auth.role === "branch"
      ? String(state0.auth.assignedBranchId || "").trim()
      : String(state0.auth.activeBranchId || "").trim();
  const headers = getSupabaseHeaders(apiKey);

  try {
    // 1) send what was changed on this device. Only the newest copy of each record is sent.
    const queue = Array.isArray(state0.syncQueue) ? state0.syncQueue.slice() : [];
    const byRecord = new Map();
    for (const item of queue) {
      const entity = String(item.entity || "").toLowerCase();
      if (!SYNCED_ENTITIES.has(entity)) continue;
      const pl = item.payload || {};
      const key = `${entity}|${pl.sync_id || pl.id || item.id}`;
      const slot = byRecord.get(key) || { ids: [], item: null };
      slot.ids.push(item.id);
      slot.item = item;
      byRecord.set(key, slot);
    }

    const sentIds = new Set();
    const errors = [];
    let pushedCount = 0;
    for (const slot of byRecord.values()) {
      const entity = String(slot.item.entity || "").toLowerCase();
      const mapped = toSupabaseRowStamped(entity, slot.item.payload || {}, clientId, defaultBranchId);
      if (!mapped) {
        slot.ids.forEach((id) => sentIds.add(id));
        continue;
      }
      try {
        await upsertSupabaseWithFallback(endpoint, headers, mapped.table, mapped.row);
        slot.ids.forEach((id) => sentIds.add(id));
        pushedCount++;
      } catch (err) {
        // the item stays in the queue and is tried again next time; other items still go through
        const msg = formatFetchError(err);
        if (errors.length < 3) errors.push(msg.slice(0, 160));
      }
    }

    // 2) is this device locked / unlocked by the administrator?
    const lockResult = await checkRemoteDeviceLock(endpoint, headers, state0);

    // 3) download what changed on other devices (network only)
    const remote = await fetchRemoteWorkspaceRows(endpoint, headers, clientId, state0.syncMeta);

    // 4) merge into the NEWEST saved state (the screen may have saved while we were waiting for the network)
    const fresh = readData();
    fresh.syncQueue = (fresh.syncQueue || []).filter((q) => !sentIds.has(q.id));
    const pulled = await pullRemoteWorkspaceData(clientId, fresh, remote);
    const lockBefore = JSON.stringify([fresh.appLock.remoteState, fresh.appLock.remoteUntilMs, fresh.appLock.remoteMessage]);
    applyRemoteLockResult(fresh, lockResult);
    const lockChanged =
      lockBefore !== JSON.stringify([fresh.appLock.remoteState, fresh.appLock.remoteUntilMs, fresh.appLock.remoteMessage]);

    fresh.syncMeta = fresh.syncMeta || { since: {}, noUpdatedAt: {} };
    fresh.syncMeta.since = fresh.syncMeta.since || {};
    fresh.syncMeta.noUpdatedAt = { ...(fresh.syncMeta.noUpdatedAt || {}), ...(remote._newNoUpdatedAt || {}) };
    const missingTables = [];
    for (const table of ["products", "customers", "bills", "tables", "kots", "expenses", "purchases", "purchase_returns", "sale_returns"]) {
      const r = remote[table];
      if (r && r.ok) {
        fresh.syncMeta.since[table] = remote._startedAt;
      } else if (r && (r.status === 404 || r.status === 400) && ["expenses", "purchases", "purchase_returns", "sale_returns"].includes(table)) {
        missingTables.push(table);
      }
    }
    fresh.syncMeta.lastSyncAt = new Date().toISOString();
    writeData(fresh);

    // 5) report summaries for every branch (after the merge, so they include bills from all devices)
    const snapshot = readData();
    const summary = await pushReportSummaries(endpoint, headers, clientId, snapshot);
    if (summary.pushed > 0) {
      const again = readData();
      again.syncMeta = again.syncMeta || { since: {}, noUpdatedAt: {} };
      again.syncMeta.summaryHashes = summary.hashes;
      writeData(again);
    }
    if (summary.error && errors.length < 3) errors.push(summary.error);
    if (!lockResult.ok && lockResult.message && errors.length < 3) errors.push(lockResult.message);
    if (missingTables.length) {
      errors.push(`Cloud tables missing (${missingTables.join(", ")}): run desktop_sync.sql in Supabase`);
    }

    const parts = [
      `${pushedCount} sent`,
      `+${pulled.pulledBills} bills`,
      `+${pulled.pulledProducts} products`,
      `+${pulled.pulledCustomers} customers`,
      `+${pulled.pulledExtra} expenses/purchases/returns`
    ];
    const pulledTotal =
      pulled.pulledBills + pulled.pulledProducts + pulled.pulledCustomers + pulled.pulledTables +
      pulled.pulledKots + pulled.pulledBranches + pulled.pulledExtra;
    return {
      ok: errors.length === 0,
      changed: pulledTotal > 0 || pushedCount > 0 || lockChanged,
      message: `Synced (${parts.join(" | ")})${errors.length ? ` - ${errors.join(" ; ")}` : ""}`
    };
  } catch (err) {
    return { ok: false, message: `Sync error: ${formatFetchError(err)}` };
  }
}

// bitmap (BGRA, 4 bytes per pixel) -> ESC/POS raster image command (GS v 0). Dark pixels are printed.
function bitmapToEscposRaster(bmp, w, h) {
  const bytesPerRow = w >> 3;
  const data = Buffer.alloc(bytesPerRow * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const alpha = bmp[i + 3];
      const lum = 0.114 * bmp[i] + 0.587 * bmp[i + 1] + 0.299 * bmp[i + 2];
      if (alpha > 127 && lum < 150) data[y * bytesPerRow + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return Buffer.concat([
    Buffer.from([0x1d, 0x76, 0x30, 0x00, bytesPerRow & 0xff, bytesPerRow >> 8, h & 0xff, h >> 8]),
    data
  ]);
}

function buildLogoRaster(dataUrl, maxWidthDots) {
  try {
    if (!dataUrl || !String(dataUrl).startsWith("data:image")) return null;
    let img = nativeImage.createFromDataURL(dataUrl);
    if (img.isEmpty()) return null;
    const size = img.getSize();
    let w = Math.max(8, Math.floor(Math.min(size.width, maxWidthDots) / 8) * 8);
    let h = Math.max(1, Math.round((size.height * w) / size.width));
    if (h > 200) {
      h = 200;
      w = Math.max(8, Math.floor((size.width * h) / size.height / 8) * 8);
    }
    img = img.resize({ width: w, height: h, quality: "best" });
    return bitmapToEscposRaster(img.toBitmap(), w, h);
  } catch {
    return null;
  }
}

// printer's own QR command (GS ( k): works on most thermal printers without drawing anything ourselves
function buildEscposQr(text) {
  const data = Buffer.from(String(text || "").slice(0, 300), "utf8");
  if (!data.length) return Buffer.alloc(0);
  const len = data.length + 3;
  return Buffer.concat([
    Buffer.from([0x1d, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00]), // model 2
    Buffer.from([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, 0x06]),       // module size
    Buffer.from([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31]),       // error correction M
    Buffer.from([0x1d, 0x28, 0x6b, len & 0xff, len >> 8, 0x31, 0x50, 0x30]),
    data,
    Buffer.from([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30])        // print it
  ]);
}

function asciiSafe(text) {
  return String(text ?? "").replace(/[^\x09\x0a\x0d\x20-\x7e]/g, "?");
}

function buildEscposBuffer(receiptPayload, printerCfg, company) {
  const ESC = 0x1b;
  const GS = 0x1d;
  const chunks = [];
  const widthDots = printerCfg.paperWidth === "58mm" ? 384 : 576;
  const footer = asciiSafe((company && company.receiptFooter) || "THANK YOU VISIT AGAIN");

  chunks.push(Buffer.from([ESC, 0x40]));
  chunks.push(Buffer.from([ESC, 0x74, 0x00]));
  chunks.push(Buffer.from([ESC, 0x4d, 0x00]));
  chunks.push(Buffer.from([ESC, 0x21, 0x00]));

  // logo (centered) and store header
  chunks.push(Buffer.from([ESC, 0x61, 0x01]));
  const isKot = !!receiptPayload.kotMode;
  const logo = isKot ? null : buildLogoRaster(company && company.logoDataUrl, Math.floor(widthDots * 0.6));
  if (logo) {
    chunks.push(logo);
    chunks.push(Buffer.from("\n", "ascii"));
  }
  const headerLines = Array.isArray(receiptPayload.headerLines) ? receiptPayload.headerLines : [];
  headerLines.forEach((line, idx) => {
    if (idx === 0) {
      chunks.push(Buffer.from([ESC, 0x45, 0x01]));
      chunks.push(Buffer.from([GS, 0x21, 0x01]));
    }
    chunks.push(Buffer.from(`${asciiSafe(String(line).trim())}\n`, "ascii"));
    if (idx === 0) {
      chunks.push(Buffer.from([GS, 0x21, 0x00]));
      chunks.push(Buffer.from([ESC, 0x45, 0x00]));
    }
  });
  chunks.push(Buffer.from([ESC, 0x61, 0x00]));
  if (logo || headerLines.length) chunks.push(Buffer.from("\n", "ascii"));

  chunks.push(Buffer.from(`${asciiSafe(receiptPayload.plainTextBody)}\n`, "ascii"));

  if (isKot) {
    chunks.push(Buffer.from("\n\n\n\n", "ascii"));
    if (printerCfg.cutPaper !== false) chunks.push(Buffer.from([GS, 0x56, 0x42, 0x00]));
    return Buffer.concat(chunks);
  }

  chunks.push(Buffer.from([ESC, 0x45, 0x01]));
  chunks.push(Buffer.from([GS, 0x21, 0x11]));
  chunks.push(Buffer.from(`${asciiSafe(receiptPayload.totalBanner)}\n`, "ascii"));

  chunks.push(Buffer.from([GS, 0x21, 0x00]));
  chunks.push(Buffer.from([ESC, 0x45, 0x00]));
  chunks.push(Buffer.from("================================================\n", "ascii"));

  chunks.push(Buffer.from([ESC, 0x45, 0x01]));
  chunks.push(Buffer.from([GS, 0x21, 0x01]));
  chunks.push(Buffer.from(`${asciiSafe(receiptPayload.paymentBanner)}\n`, "ascii"));

  chunks.push(Buffer.from([GS, 0x21, 0x00]));
  chunks.push(Buffer.from([ESC, 0x45, 0x00]));
  chunks.push(Buffer.from("================================================\n", "ascii"));

  // QR code (UPI payment link or bill reference)
  chunks.push(Buffer.from([ESC, 0x61, 0x01]));
  if (receiptPayload.qrPayload) {
    chunks.push(buildEscposQr(receiptPayload.qrPayload));
    chunks.push(Buffer.from(`\n${asciiSafe(receiptPayload.qrCaption || "Scan to pay")}\n`, "ascii"));
  }
  chunks.push(Buffer.from(`${footer}\n\n\n\n\n`, "ascii"));
  chunks.push(Buffer.from([ESC, 0x61, 0x00]));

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
  const escBuf = buildEscposBuffer(receiptPayload, printerCfg, readData().company);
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
    const company = readData().company || {};
    const logoSrc = String(company.logoDataUrl || "").startsWith("data:image") ? company.logoDataUrl : "";
    const qrSrc = String(receiptPayload.qrDataUrl || "").startsWith("data:image/png") ? receiptPayload.qrDataUrl : "";
    const headerHtml = (Array.isArray(receiptPayload.headerLines) ? receiptPayload.headerLines : [])
      .map((line, i) => `<div class="hdr${i === 0 ? " hdr-first" : ""}">${escapeXml(String(line).trim())}</div>`)
      .join("");
    const footerText = escapeXml(company.receiptFooter || "THANK YOU VISIT AGAIN");
    const isKot = !!receiptPayload.kotMode;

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
  .logo { text-align: center; margin-bottom: 2mm; }
  .logo img { max-width: 60%; max-height: 22mm; }
  .hdr { text-align: center; font-size: ${fontSizePx}; }
  .hdr-first { font-weight: 700; font-size: ${bannerSizePx}; }
  .qr { text-align: center; margin-top: 3mm; }
  .qr img { width: ${is58 ? "30mm" : "38mm"}; height: ${is58 ? "30mm" : "38mm"}; }
</style>
</head>
<body>
  <div class="wrap">
    ${logoSrc && !isKot ? `<div class="logo"><img src="${logoSrc}" /></div>` : ""}
    ${headerHtml}
    <pre>${escapeXml(receiptPayload.plainTextBody || "")}</pre>
    ${isKot ? "" : `<pre class="banner">${escapeXml(receiptPayload.totalBanner || "")}</pre>
    <pre>================================================</pre>
    <pre class="banner">${escapeXml(receiptPayload.paymentBanner || "")}</pre>
    <pre>================================================</pre>`}
    ${qrSrc && !isKot ? `<div class="qr"><img src="${qrSrc}" /><div>${escapeXml(receiptPayload.qrCaption || "Scan to pay")}</div></div>` : ""}
    ${isKot ? "" : `<div class="thanks">${footerText}</div>`}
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

function printA4Invoice(html) {
  return new Promise((resolve, reject) => {
    const printWin = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    printWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(String(html || ""))}`);
    printWin.webContents.once("did-finish-load", () => {
      printWin.webContents.print(
        { silent: false, printBackground: true, pageSize: "A4", margins: { marginType: "default" } },
        (success, failureReason) => {
          printWin.close();
          if (!success) reject(new Error(failureReason || "A4 print canceled"));
          else resolve("A4 invoice sent to the printer / PDF");
        }
      );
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
      if (mode === "a4") {
        const msg = await printA4Invoice(receiptPayload.a4Html);
        return { ok: true, message: msg };
      }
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
