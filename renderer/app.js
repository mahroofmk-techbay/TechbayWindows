let state = null;
let selectedTable = null; // null = Takeaway
let draftLines = [];
let latestReceiptPayload = null;

const SYNCED_ENTITIES = new Set(["product", "sale", "bill", "receipt", "table", "kot"]);
const BILL_LOCK_THRESHOLD = 5;

function showNotice(msg) {
  const el = document.getElementById("topNotice");
  if (!el) return;
  el.textContent = msg;
  setTimeout(() => {
    if (el.textContent === msg) el.textContent = "";
  }, 5000);
}

function enqueueSync(entity, payload) {
  const cleanEntity = String(entity || "").toLowerCase();
  if (!SYNCED_ENTITIES.has(cleanEntity)) return;
  if (!Array.isArray(state.syncQueue)) state.syncQueue = [];
  state.syncQueue.push({
    id: `${cleanEntity}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    entity: cleanEntity,
    payload,
    createdAt: new Date().toISOString()
  });
}

async function persist() {
  state = await window.posApi.saveAll(state);
  renderAll();
}

async function reloadAndRefreshAll() {
  state = await window.posApi.getAll();
  await populatePrinterDropdown();
  renderAll();
}

function applyLockScreenVisibility() {
  const overlay = document.getElementById("appLockOverlay");
  const reasonEl = document.getElementById("appLockReason");
  if (!overlay) return;

  const isLocked = Boolean(state && state.appLock && state.appLock.locked);
  overlay.classList.toggle("active", isLocked);
  if (isLocked && reasonEl) {
    reasonEl.textContent =
      state.appLock.reason || "Application locked. Enter unlock code to continue.";
  }
}

function showTab(tabId) {
  document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tabId));
  document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
  const targetPanel = document.getElementById(tabId);
  if (targetPanel) targetPanel.classList.add("active");
  const activeBtn = document.querySelector(`.nav-btn[data-tab="${tabId}"]`);
  if (activeBtn) document.getElementById("headerTitle").textContent = activeBtn.textContent;
  renderAll();
}

function applyAuthVisibility() {
  const isAuthed = Boolean(state && state.auth && state.auth.authorized);
  document.getElementById("authGate").style.display = isAuthed ? "none" : "flex";
  const shell = document.getElementById("appShell");
  if (isAuthed) shell.classList.add("active");
  else shell.classList.remove("active");

  if (isAuthed) {
    const label = state.auth.clientName
      ? `Client: ${state.auth.clientName} (${state.auth.clientId})`
      : `Client: ${state.auth.clientId}`;
    document.getElementById("activeClientLabel").textContent = label;
  }
}

// --- RECEIPT FORMATTER (80mm / 58mm GST LAYOUT WITH 4 TRAILING BLANK LINES) ---
function padRight(str, len) {
  const s = String(str || "");
  return s.length >= len ? s.slice(0, len) : s + " ".repeat(len - s.length);
}

function padLeft(str, len) {
  const s = String(str || "");
  return s.length >= len ? s.slice(0, len) : " ".repeat(len - s.length) + s;
}

function centerText(str, width) {
  const s = String(str || "").trim();
  if (s.length >= width) return s.slice(0, width);
  const left = Math.floor((width - s.length) / 2);
  return " ".repeat(left) + s;
}

function formatDateDDMMYYYY(dateObj) {
  const dd = String(dateObj.getDate()).padStart(2, "0");
  const mm = String(dateObj.getMonth() + 1).padStart(2, "0");
  const yyyy = dateObj.getFullYear();
  return `${dd}-${mm}-${yyyy}`;
}

function formatTimeHHMMSS(dateObj) {
  const hh = String(dateObj.getHours()).padStart(2, "0");
  const mi = String(dateObj.getMinutes()).padStart(2, "0");
  const ss = String(dateObj.getSeconds()).padStart(2, "0");
  return `${hh}:${mi}:${ss}`;
}

function buildFormattedReceipt({
  billNo,
  dateStr,
  timeStr,
  cashier,
  customerName,
  lines,
  discount,
  paymentMethod
}) {
  const company = state.company || {};
  const is58 = state.printer && state.printer.paperWidth === "58mm";
  const width = is58 ? 32 : 48;
  const eq = "=".repeat(width);

  const storeName = (company.name || "UDUPI GARDEN").toUpperCase();
  const tagline = (company.tagline || "").toUpperCase();
  const address = (company.address || "").toUpperCase();
  const phone = (company.phone || "").trim();
  const gstin = (company.gstin || "").toUpperCase().trim();
  const gstRate = Number(company.gstRate ?? 5);

  const headerLines = [centerText(storeName, width)];
  if (tagline) headerLines.push(centerText(tagline, width));
  if (address) headerLines.push(centerText(address, width));
  if (phone) headerLines.push(centerText(`MOB.${phone}`, width));
  if (gstin) headerLines.push(centerText(`GSTIN:${gstin}`, width));

  const metaLines = [
    `${padRight("Bill no", 14)}: ${billNo}`,
    `${padRight("Date", 14)}: ${padRight(dateStr, 12)} Time : ${timeStr}`,
    `${padRight("Cashier", 14)}: ${cashier}`,
    `${padRight("Customer Name", 14)}: ${customerName}`,
    eq
  ];

  const itemRows = [];
  let totalQty = 0;
  let grossSubtotal = 0;

  if (!is58) {
    metaLines.push("SI ITEM NAME        QTY       RATE     AMOUNT");
    metaLines.push(eq);

    lines.forEach((l, idx) => {
      const qty = Number(l.qty || 1);
      const rate = Number(l.price || 0);
      const amt = qty * rate;
      totalQty += qty;
      grossSubtotal += amt;

      const si = padRight(String(idx + 1), 3);
      const nameCol = padRight(String(l.name || "").toUpperCase(), 16);
      const qtyCol = padLeft(`${qty.toFixed(1)}NOS`, 7);
      const rateCol = padLeft(rate.toFixed(2), 9);
      const amtCol = padLeft(`${amt.toFixed(2)}A`, 11);
      itemRows.push(`${si}${nameCol} ${qtyCol} ${rateCol} ${amtCol}`);
    });
  } else {
    metaLines.push("SI ITEM         QTY    RATE   AMT");
    metaLines.push(eq);

    lines.forEach((l, idx) => {
      const qty = Number(l.qty || 1);
      const rate = Number(l.price || 0);
      const amt = qty * rate;
      totalQty += qty;
      grossSubtotal += amt;

      const si = padRight(String(idx + 1), 2);
      const nameCol = padRight(String(l.name || "").toUpperCase(), 10);
      const qtyCol = padLeft(`${qty.toFixed(1)}`, 4);
      const rateCol = padLeft(rate.toFixed(0), 6);
      const amtCol = padLeft(`${amt.toFixed(2)}A`, 8);
      itemRows.push(`${si}${nameCol} ${qtyCol} ${rateCol} ${amtCol}`);
    });
  }

  const cleanDiscount = Math.min(grossSubtotal, Math.max(0, Number(discount || 0)));
  const finalTotal = Math.max(0, grossSubtotal - cleanDiscount);

  const taxableVal = gstRate > 0 ? finalTotal / (1 + gstRate / 100) : finalTotal;
  const totalTax = Math.max(0, finalTotal - taxableVal);
  const halfTax = totalTax / 2;
  const halfRate = gstRate / 2;

  const summaryLines = [
    eq,
    `${padRight(`Total Item(s): ${lines.length} /Qty : ${totalQty.toFixed(3)}`, width - 12)}${padLeft(finalTotal.toFixed(2), 12)}`,
    eq
  ];

  if (cleanDiscount > 0) {
    summaryLines.push(`${padRight("Discount", width - 12)}${padLeft(`-${cleanDiscount.toFixed(2)}`, 12)}`);
  }

  if (!is58) {
    summaryLines.push("Tax(%) CGSTAMT SGSTAMT TaxableVal     TotAmt");
    summaryLines.push(eq);
    summaryLines.push(`        (${halfRate.toFixed(1)}%)  (${halfRate.toFixed(1)}%)`);
    summaryLines.push(
      `${padRight(`A ${gstRate.toFixed(2)}`, 8)}${padLeft(halfTax.toFixed(2), 6)}${padLeft(halfTax.toFixed(2), 8)}${padLeft(taxableVal.toFixed(2), 11)}${padLeft(totalTax.toFixed(2), 11)}`
    );
  } else {
    summaryLines.push("Tax% CGST  SGST  TaxVal  TotTax");
    summaryLines.push(eq);
    summaryLines.push(
      `A${gstRate.toFixed(0)}% ${padLeft(halfTax.toFixed(2), 5)} ${padLeft(halfTax.toFixed(2), 5)} ${padLeft(taxableVal.toFixed(2), 7)} ${padLeft(totalTax.toFixed(2), 6)}`
    );
  }

  summaryLines.push(eq);
  summaryLines.push(`${padRight("Total Tax Amount", width - 12)}${padLeft(totalTax.toFixed(2), 12)}`);
  summaryLines.push(eq);

  const totalBanner = `${padRight("TOTAL", width - 14)}${padLeft(finalTotal.toFixed(2), 14)}`;
  const payLabel = paymentMethod.toLowerCase().includes("payment") ? paymentMethod : `${paymentMethod} Payment`;
  const paymentBanner = `${padRight(payLabel, width - 14)}${padLeft(finalTotal.toFixed(2), 14)}`;

  const plainTextBody = [...metaLines, ...itemRows, ...summaryLines].join("\n");
  const fullBillText = [
    ...headerLines,
    plainTextBody,
    totalBanner,
    eq,
    paymentBanner,
    eq,
    centerText("THANK YOU VISIT AGAIN", width),
    "",
    "",
    "",
    ""
  ].join("\n");

  return {
    billText: fullBillText,
    plainTextBody,
    totalBanner,
    paymentBanner
  };
}

function deductSoldStock(lines) {
  if (!Array.isArray(state.products) || !Array.isArray(lines)) return;
  for (const line of lines) {
    const soldQty = Number(line.qty || 0);
    if (soldQty <= 0) continue;
    const prod = state.products.find(
      (p) =>
        (line.productId && p.id === line.productId) ||
        p.name.trim().toLowerCase() === String(line.name || "").trim().toLowerCase()
    );
    if (prod) {
      prod.stock = Math.max(0, Number(prod.stock || 0) - soldQty);
      enqueueSync("product", prod);
    }
  }
}

function selectTakeaway() {
  selectedTable = null;
  draftLines = [];
  document.getElementById("activeTargetLabel").textContent = "Takeaway";
  document.getElementById("posGridTargetLabel").textContent = "Target: Takeaway";
  renderBillingBox();
  renderTablesGrid();
}

function onTouchTable(tbl) {
  selectedTable = tbl;
  document.getElementById("activeTargetLabel").textContent = `${tbl.table_name} (${tbl.status})`;
  document.getElementById("posGridTargetLabel").textContent = `Target: ${tbl.table_name}`;

  draftLines = [];
  if (tbl.status === "ACTIVE" && tbl.active_kot_sync_id && Array.isArray(state.kots)) {
    const kot = state.kots.find((k) => k.sync_id === tbl.active_kot_sync_id && k.status === "ACTIVE");
    if (kot && Array.isArray(kot.items)) {
      draftLines = kot.items.map((it) => ({
        productId: it.productId || null,
        name: it.name,
        price: Number(it.price || 0),
        qty: Number(it.qty || 1)
      }));
    }
  }

  renderTablesGrid();
  renderBillingBox();

  const choice = confirm(
    `${tbl.table_name} (${tbl.status})\n\nOK = Add More items (POS Grid)\nCancel = Stay in Billing Box to Generate Bill`
  );
  if (choice) {
    showTab("tab-dashboard");
  }
}

function addItemToDraft(prod, qty = 1) {
  if (!prod) return;
  const cleanQty = Math.max(1, Number(qty || 1));
  const existing = draftLines.find(
    (l) => (l.productId && l.productId === prod.id) || (l.name === prod.name && Number(l.price) === Number(prod.salePrice))
  );
  if (existing) {
    existing.qty = Number(existing.qty) + cleanQty;
  } else {
    draftLines.push({
      productId: prod.id,
      name: prod.name,
      price: Number(prod.salePrice || 0),
      qty: cleanQty
    });
  }
  renderBillingBox();
}

function renderTablesGrid() {
  const tables = state.tables || [];
  const activeCount = tables.filter((t) => t.status === "ACTIVE").length;
  const emptyCount = tables.length - activeCount;
  document.getElementById("tableSummaryCount").textContent = `Active: ${activeCount} | Empty: ${emptyCount}`;

  const container = document.getElementById("tableCardsContainer");
  container.innerHTML = "";
  for (const tbl of tables) {
    const isActive = tbl.status === "ACTIVE";
    const isSel = selectedTable && selectedTable.sync_id === tbl.sync_id;
    const card = document.createElement("div");
    card.className = `table-card ${isActive ? "active" : "empty"} ${isSel ? "selected" : ""}`;
    card.innerHTML = `
      <div style="font-weight:700;font-size:15px;">${tbl.table_name}</div>
      <span class="badge ${isActive ? "active" : "empty"}">${tbl.status}</span>
      <div style="font-size:12px;color:#475569;">${isActive ? "Tap: Add More / Bill" : "Tap to start order"}</div>
    `;
    card.addEventListener("click", () => onTouchTable(tbl));
    container.appendChild(card);
  }
}

function renderBillingBox() {
  const body = document.getElementById("billingBoxBody");
  body.innerHTML = "";
  let subtotal = 0;

  draftLines.forEach((line, idx) => {
    const lineTotal = Number(line.price || 0) * Number(line.qty || 0);
    subtotal += lineTotal;
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${line.name}</td>
      <td>${line.qty}</td>
      <td>${Number(line.price || 0).toFixed(2)}</td>
      <td>${lineTotal.toFixed(2)}</td>
      <td><button type="button" class="danger">✕</button></td>
    `;
    tr.querySelector("button").addEventListener("click", () => {
      draftLines.splice(idx, 1);
      renderBillingBox();
    });
    body.appendChild(tr);
  });

  const discount = Math.min(subtotal, Math.max(0, Number(document.getElementById("billDiscount").value || 0)));
  const total = Math.max(0, subtotal - discount);
  document.getElementById("billingBoxTotal").textContent = `Total: ${total.toFixed(2)}`;
}

function renderPosTiles() {
  const q = (document.getElementById("posSearch").value || "").trim().toLowerCase();
  const container = document.getElementById("posProductTiles");
  container.innerHTML = "";
  for (const p of state.products || []) {
    if (q && !p.name.toLowerCase().includes(q)) continue;
    const tile = document.createElement("div");
    tile.className = "tile";
    tile.innerHTML = `
      <div style="font-weight:700;">${p.name}</div>
      <div style="margin-top:6px;">${Number(p.salePrice || 0).toFixed(2)}</div>
      <div style="font-size:11px;opacity:0.9;margin-top:4px;">Stock: ${Number(p.stock || 0)}</div>
    `;
    tile.addEventListener("click", () => {
      addItemToDraft(p, 1);
      showTab("tab-tables");
      showNotice(`Added ${p.name}`);
    });
    container.appendChild(tile);
  }
}

function getSaleReceiptLines(sale) {
  if (Array.isArray(sale.items) && sale.items.length > 0) {
    return sale.items;
  }
  return [{ name: sale.productName || "Item", qty: Number(sale.qty || 1), price: Number(sale.total || 0) }];
}

function renderReceipt() {
  const sale = state.sales.find((s) => s.id === receiptSaleSelect.value) || state.sales[state.sales.length - 1];
  if (!sale) {
    receiptPreview.textContent = "No sales recorded yet.";
    return;
  }
  if (sale.billText && (!Array.isArray(sale.items) || sale.items.length === 0)) {
    receiptPreview.textContent = sale.billText;
    return;
  }
  const built = buildFormattedReceipt({
    billNo: sale.receiptNo,
    dateStr: sale.date,
    timeStr: sale.timeStr || "12:00:00",
    cashier: state.company.cashierName || "Admin",
    customerName: sale.customerName || "v",
    lines: getSaleReceiptLines(sale),
    discount: sale.discount || 0,
    paymentMethod: sale.payment_method || "Cash"
  });
  receiptPreview.textContent = built.billText;
}

function renderReport() {
  const salesSum = state.sales.reduce((acc, s) => acc + Number(s.total || 0), 0);
  const srSum = state.saleReturns.reduce((acc, r) => acc + Number(r.refundAmount || 0), 0);
  const purchSum = state.purchases.reduce((acc, p) => acc + Number(p.total || 0), 0);
  const prCount = (state.purchaseReturns || []).length;
  const prQtySum = (state.purchaseReturns || []).reduce((acc, r) => acc + Number(r.qty || 0), 0);
  const expSum = (state.expenses || []).reduce((acc, e) => acc + Number(e.amount || 0), 0);
  const stockValue = (state.products || []).reduce(
    (acc, p) => acc + Number(p.stock || 0) * Number(p.purchasePrice || 0),
    0
  );
  const activeTables = (state.tables || []).filter((t) => t.status === "ACTIVE").length;
  const openKots = (state.kots || []).filter((k) => k.status === "ACTIVE").length;
  const netSales = salesSum - srSum;
  const netAfterCosts = netSales - purchSum - expSum;
  const billsInCycle = Number(state.appLock?.billsGeneratedCount || 0);

  reportSummary.innerHTML = `
    <p><strong>Total Bills / Receipts:</strong> ${state.sales.length}</p>
    <p><strong>Bills Since Last Unlock (Locks at ${BILL_LOCK_THRESHOLD}):</strong> ${billsInCycle} / ${BILL_LOCK_THRESHOLD}</p>
    <p><strong>Gross Sales:</strong> ${salesSum.toFixed(2)}</p>
    <p><strong>Sale Returns:</strong> ${srSum.toFixed(2)}</p>
    <p><strong>Net Sales:</strong> ${netSales.toFixed(2)}</p>
    <p><strong>Active Tables / Open KOTs:</strong> ${activeTables} active tables | ${openKots} open KOTs</p>
    <p><strong>Total Purchases (${state.purchases.length} entries):</strong> ${purchSum.toFixed(2)}</p>
    <p><strong>Purchase Returns (${prCount} entries / ${prQtySum.toFixed(2)} qty):</strong> ${prQtySum.toFixed(2)} units</p>
    <p><strong>Total Expenses (${(state.expenses || []).length} entries):</strong> ${expSum.toFixed(2)}</p>
    <p><strong>Inventory Cost Value (${state.products.length} products):</strong> ${stockValue.toFixed(2)}</p>
    <p><strong>Net Cashflow (Net Sales - Purchases - Expenses):</strong> ${netAfterCosts.toFixed(2)}</p>
    <p><strong>Pending Cloud Sync Queue:</strong> ${state.syncQueue.length}</p>
  `;
}

async function populatePrinterDropdown() {
  const printers = await window.posApi.getPrinters();
  const savedName = (state.printer && state.printer.driverDeviceName) || "";
  prtDriverDevice.innerHTML = `<option value="">System Default / Show Dialog</option>`;
  for (const p of printers || []) {
    const opt = document.createElement("option");
    opt.value = p.name;
    opt.textContent = p.displayName || p.name;
    if (p.name === savedName) opt.selected = true;
    prtDriverDevice.appendChild(opt);
  }
}

function renderAll() {
  if (!state) return;
  applyAuthVisibility();
  applyLockScreenVisibility();

  compName.value = state.company.name || "";
  compTagline.value = state.company.tagline || "";
  compPhone.value = state.company.phone || "";
  compGstin.value = state.company.gstin || "";
  compAddress.value = state.company.address || "";
  compCashier.value = state.company.cashierName || "";
  compGstRate.value = state.company.gstRate ?? 5;
  compTax.value = state.company.taxId || "";
  if (cloudEndpoint) cloudEndpoint.value = state.company.cloudEndpoint || "";
  if (cloudApiKey) cloudApiKey.value = state.company.cloudApiKey || "";

  const prt = state.printer || {};
  prtMode.value = prt.mode || "escpos";
  prtPaperWidth.value = prt.paperWidth || "80mm";
  prtAutoPrint.checked = Boolean(prt.autoPrintOnCharge);
  prtEscposType.value = prt.escposTargetType || "share";
  prtEscposShare.value = prt.escposSharePath || "\\\\localhost\\POS80";
  prtEscposIp.value = prt.escposIp || "192.168.1.100";
  prtEscposPort.value = prt.escposPort || 9100;
  prtCutPaper.checked = prt.cutPaper !== false;
  prtSilentDriver.checked = Boolean(prt.silentDriver);

  const prevReceiptId = receiptSaleSelect.value;
  const prevSrId = srSaleSelect.value;
  const prevPrId = prPurchaseSelect.value;
  const prevPurchProdId = purchProduct.value;

  renderTablesGrid();
  renderBillingBox();
  renderPosTiles();

  quickBillProduct.innerHTML = state.products
    .map((p, idx) => `<option value="${idx}">${p.name} (${Number(p.salePrice || 0).toFixed(2)})</option>`)
    .join("");

  tblProducts.innerHTML = state.products
    .map(
      (p) =>
        `<tr><td>${p.sku || "-"}</td><td>${p.name}</td><td>${Number(p.purchasePrice || 0).toFixed(2)}</td><td>${Number(p.salePrice || 0).toFixed(2)}</td><td>${p.stock}</td></tr>`
    )
    .join("");

  purchProduct.innerHTML = state.products
    .map((p) => `<option value="${p.id}">${p.name} (Stock: ${p.stock})</option>`)
    .join("");
  if (prevPurchProdId && state.products.some((p) => p.id === prevPurchProdId)) {
    purchProduct.value = prevPurchProdId;
  }

  tblCustomers.innerHTML = state.customers
    .map((c) => `<tr><td>${c.name}</td><td>${c.phone}</td><td>${c.address}</td></tr>`)
    .join("");

  tblSales.innerHTML = state.sales
    .slice()
    .reverse()
    .map((s) => `<tr><td>${s.receiptNo}</td><td>${s.customerName}</td><td>${Number(s.total || 0).toFixed(2)}</td><td>${s.date}</td></tr>`)
    .join("");

  srSaleSelect.innerHTML = state.sales
    .slice()
    .reverse()
    .map((s) => `<option value="${s.id}">${s.receiptNo} - ${Number(s.total || 0).toFixed(2)}</option>`)
    .join("");
  if (prevSrId && state.sales.some((s) => s.id === prevSrId)) srSaleSelect.value = prevSrId;

  receiptSaleSelect.innerHTML = state.sales
    .slice()
    .reverse()
    .map((s) => `<option value="${s.id}">${s.receiptNo} (${s.date})</option>`)
    .join("");
  if (prevReceiptId && state.sales.some((s) => s.id === prevReceiptId)) {
    receiptSaleSelect.value = prevReceiptId;
  } else if (state.sales.length) {
    receiptSaleSelect.value = state.sales[state.sales.length - 1].id;
  }

  tblSaleReturns.innerHTML = state.saleReturns
    .slice()
    .reverse()
    .map((r) => `<tr><td>${r.id}</td><td>${r.receiptNo}</td><td>${Number(r.refundAmount || 0).toFixed(2)}</td><td>${r.date}</td></tr>`)
    .join("");

  tblPurchases.innerHTML = state.purchases
    .slice()
    .reverse()
    .map((p) => `<tr><td>${p.id}</td><td>${p.supplier}</td><td>${p.productName}</td><td>${p.qty}</td><td>${Number(p.total || 0).toFixed(2)}</td></tr>`)
    .join("");

  prPurchaseSelect.innerHTML = state.purchases
    .slice()
    .reverse()
    .map((p) => `<option value="${p.id}">${p.id} - ${p.productName} (Qty: ${p.qty})</option>`)
    .join("");
  if (prevPrId && state.purchases.some((p) => p.id === prevPrId)) prPurchaseSelect.value = prevPrId;

  tblPurchaseReturns.innerHTML = state.purchaseReturns
    .slice()
    .reverse()
    .map((r) => `<tr><td>${r.id}</td><td>${r.purchaseId}</td><td>${r.qty}</td><td>${r.date}</td></tr>`)
    .join("");

  tblExpenses.innerHTML = (state.expenses || [])
    .slice()
    .reverse()
    .map((e) => `<tr><td>${e.title}</td><td>${e.category}</td><td>${Number(e.amount || 0).toFixed(2)}</td><td>${e.date}</td></tr>`)
    .join("");

  renderReceipt();
  renderReport();
}

async function triggerPrint(receiptObj, forceMode = null) {
  const payload = {
    ...receiptObj,
    forceMode
  };
  const res = await window.posApi.printReceipt(payload);
  showNotice(res.message || (res.ok ? "Printed" : "Print failed"));
  return res;
}

btnUnlockApp.addEventListener("click", async () => {
  const code = unlockCodeInput.value;
  const res = await window.posApi.unlockApp(code);
  if (!res.ok) {
    appLockStatus.textContent = res.message || "Invalid unlock code.";
    return;
  }
  unlockCodeInput.value = "";
  appLockStatus.textContent = "";
  await reloadAndRefreshAll();
  showNotice("App unlocked");
});

document.querySelectorAll(".nav-btn").forEach((btn) =>
  btn.addEventListener("click", () => showTab(btn.dataset.tab))
);

btnAuthorizeClient.addEventListener("click", async () => {
  const clientId = authClientId.value.trim();
  const accessKey = authAccessKey.value.trim();
  authGateStatus.textContent = "Verifying workspace & pulling products, bills, tables & KOTs...";

  const res = await window.posApi.authorizeClient({ clientId, accessKey });
  authGateStatus.textContent = res.message;

  if (res.ok) {
    await reloadAndRefreshAll();
    selectedTable = null;
    draftLines = [];
    renderAll();
    showTab("tab-tables");
    showNotice(res.message);
  }
});

btnLogoutClient.addEventListener("click", async () => {
  await window.posApi.logoutClient();
  await reloadAndRefreshAll();
  authClientId.value = "";
  authAccessKey.value = "";
  authGateStatus.textContent = "";
  renderAll();
});

btnSelectTakeaway.addEventListener("click", selectTakeaway);

btnAddTable.addEventListener("click", async () => {
  const name = prompt("Enter new table name:");
  if (!name || !name.trim()) return;
  const cleanName = name.trim();
  const syncId = `tbl-${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${Date.now().toString().slice(-5)}`;
  const tbl = { sync_id: syncId, table_name: cleanName, status: "EMPTY", active_kot_sync_id: "" };
  state.tables.push(tbl);
  enqueueSync("table", tbl);
  await persist();
  showNotice(`Added ${cleanName} — Tables & Report updated`);
});

btnQuickAddItem.addEventListener("click", () => {
  const prod = state.products[Number(quickBillProduct.value)];
  addItemToDraft(prod, Number(quickBillQty.value || 1));
});

billDiscount.addEventListener("input", renderBillingBox);
posSearch.addEventListener("input", renderPosTiles);

btnAddMoreKot.addEventListener("click", async () => {
  if (!draftLines.length) {
    showNotice("Add items before sending KOT");
    return;
  }
  const tableSyncId = selectedTable ? selectedTable.sync_id : "";
  const tableName = selectedTable ? selectedTable.table_name : "Takeaway";
  let kot = null;

  if (selectedTable && selectedTable.active_kot_sync_id) {
    kot = state.kots.find((k) => k.sync_id === selectedTable.active_kot_sync_id && k.status === "ACTIVE");
  }
  if (!kot) {
    kot = {
      sync_id: `kot-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      table_sync_id: tableSyncId,
      table_name: tableName,
      status: "ACTIVE",
      items: [],
      created_at: new Date().toISOString()
    };
    state.kots.unshift(kot);
  }

  for (const item of draftLines) {
    const existing = kot.items.find((x) => x.name === item.name && Number(x.price) === Number(item.price));
    if (existing) existing.qty = Number(existing.qty) + Number(item.qty);
    else kot.items.push({ ...item });
  }

  if (selectedTable) {
    selectedTable.status = "ACTIVE";
    selectedTable.active_kot_sync_id = kot.sync_id;
    const idx = state.tables.findIndex((t) => t.sync_id === selectedTable.sync_id);
    if (idx >= 0) state.tables[idx] = { ...selectedTable };
    enqueueSync("table", selectedTable);
  }

  enqueueSync("kot", {
    ...kot,
    status: "OPEN",
    items_json: JSON.stringify(kot.items)
  });

  await persist();
  showNotice(`KOT saved for ${tableName} — Tables & Report updated`);
});

btnGenerateBill.addEventListener("click", async () => {
  if (state && state.appLock && state.appLock.locked) {
    applyLockScreenVisibility();
    return;
  }
  if (!draftLines.length) {
    showNotice("Add items to generate a bill");
    return;
  }

  const now = new Date();
  const dateStr = formatDateDDMMYYYY(now);
  const timeStr = formatTimeHHMMSS(now);
  const isoDate = now.toISOString().slice(0, 10);

  const billedLines = draftLines.map((l) => ({ ...l }));
  const subtotal = billedLines.reduce((acc, l) => acc + Number(l.price || 0) * Number(l.qty || 0), 0);
  const discount = Math.min(subtotal, Math.max(0, Number(billDiscount.value || 0)));
  const total = Math.max(0, subtotal - discount);
  const customerName = (billCustomerName.value || "v").trim() || "v";
  const paymentMethod = billPaymentMethod.value || "Cash";
  const cashier = (state.company.cashierName || state.auth.clientName || "Admin").trim();

  const prefix = (state.company.name || "TB").replace(/[^A-Za-z]/g, "").slice(0, 2).toUpperCase() || "TB";
  const monthTag = now.toLocaleString("en-US", { month: "short" }).toUpperCase();
  const billNo = `${prefix} ${monthTag}${state.sales.length + 11630}`;
  const syncId = `bill-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  const formatted = buildFormattedReceipt({
    billNo,
    dateStr,
    timeStr,
    cashier,
    customerName,
    lines: billedLines,
    discount,
    paymentMethod
  });

  latestReceiptPayload = formatted;

  const sale = {
    id: "S" + Date.now(),
    sync_id: syncId,
    receiptNo: billNo,
    customerId: null,
    customerName,
    productName: billedLines.map((l) => `${l.name} x${l.qty}`).join(", "),
    items: billedLines,
    qty: billedLines.reduce((acc, l) => acc + Number(l.qty || 0), 0),
    unitPrice: total,
    subtotal,
    discount,
    total,
    payment_method: paymentMethod,
    date: isoDate,
    timeStr,
    billText: formatted.billText
  };

  deductSoldStock(billedLines);
  state.sales.push(sale);
  enqueueSync("sale", sale);

  const prevCount = Number(state.appLock?.billsGeneratedCount || 0);
  const nextCount = prevCount + 1;
  const billDates = Array.isArray(state.appLock?.billDates) ? [...state.appLock.billDates] : [];
  if (!billDates.includes(isoDate)) {
    billDates.push(isoDate);
  }
  state.appLock = {
    ...state.appLock,
    billsGeneratedCount: nextCount,
    billDates
  };

  if (selectedTable) {
    if (selectedTable.active_kot_sync_id) {
      const kot = state.kots.find((k) => k.sync_id === selectedTable.active_kot_sync_id);
      if (kot) kot.status = "SETTLED";
      enqueueSync("kot", {
        sync_id: selectedTable.active_kot_sync_id,
        table_sync_id: selectedTable.sync_id,
        table_name: selectedTable.table_name,
        status: "SETTLED",
        items_json: "[]"
      });
    }
    selectedTable.status = "EMPTY";
    selectedTable.active_kot_sync_id = "";
    const idx = state.tables.findIndex((t) => t.sync_id === selectedTable.sync_id);
    if (idx >= 0) state.tables[idx] = { ...selectedTable };
    enqueueSync("table", selectedTable);
  }

  latestBillPreview.textContent = formatted.billText;
  draftLines = [];
  billDiscount.value = "0";
  selectedTable = null;
  document.getElementById("activeTargetLabel").textContent = "Takeaway";
  receiptSaleSelect.value = sale.id;

  await persist();
  showNotice(`Bill ${billNo} generated — Sales, Receipt, Products & Report updated`);

  if (state.printer && state.printer.autoPrintOnCharge) {
    await triggerPrint(formatted);
  }
});

btnPrintFromBox.addEventListener("click", async () => {
  if (!latestReceiptPayload) {
    showNotice("Generate a bill first to print");
    return;
  }
  await triggerPrint(latestReceiptPayload);
});

function getSelectedReceiptPayload() {
  const sale = state.sales.find((s) => s.id === receiptSaleSelect.value) || state.sales[state.sales.length - 1];
  if (!sale) return null;
  return buildFormattedReceipt({
    billNo: sale.receiptNo,
    dateStr: sale.date,
    timeStr: sale.timeStr || "12:00:00",
    cashier: state.company.cashierName || "Admin",
    customerName: sale.customerName || "v",
    lines: getSaleReceiptLines(sale),
    discount: sale.discount || 0,
    paymentMethod: sale.payment_method || "Cash"
  });
}

btnPrintNow.addEventListener("click", async () => {
  const p = getSelectedReceiptPayload();
  if (p) await triggerPrint(p);
});

btnPrintDriverNow.addEventListener("click", async () => {
  const p = getSelectedReceiptPayload();
  if (p) await triggerPrint(p, "driver");
});

btnPrintEscposNow.addEventListener("click", async () => {
  const p = getSelectedReceiptPayload();
  if (p) await triggerPrint(p, "escpos");
});

btnRefreshPrinters.addEventListener("click", async () => {
  await populatePrinterDropdown();
  printerStatusMsg.textContent = "Printer list refreshed.";
});

btnSavePrinter.addEventListener("click", async () => {
  state.printer = {
    mode: prtMode.value,
    paperWidth: prtPaperWidth.value,
    driverDeviceName: prtDriverDevice.value,
    silentDriver: prtSilentDriver.checked,
    escposTargetType: prtEscposType.value,
    escposSharePath: prtEscposShare.value.trim() || "\\\\localhost\\POS80",
    escposIp: prtEscposIp.value.trim() || "192.168.1.100",
    escposPort: Number(prtEscposPort.value || 9100),
    cutPaper: prtCutPaper.checked,
    autoPrintOnCharge: prtAutoPrint.checked
  };
  await persist();
  printerStatusMsg.textContent = "Printer settings saved.";
  showNotice("Printer settings saved");
});

function buildSampleReceipt() {
  const now = new Date();
  return buildFormattedReceipt({
    billNo: "UG NOV11630",
    dateStr: formatDateDDMMYYYY(now),
    timeStr: formatTimeHHMMSS(now),
    cashier: state.company.cashierName || "udupi garden",
    customerName: "v",
    lines: [
      { name: "GHEE MASALA DOSE", qty: 1, price: 110 },
      { name: "COFFEE.", qty: 1, price: 25 },
      { name: "TEA", qty: 1, price: 20 }
    ],
    discount: 0,
    paymentMethod: "Cash Payment"
  });
}

btnTestEscpos.addEventListener("click", async () => {
  const res = await triggerPrint(buildSampleReceipt(), "escpos");
  printerStatusMsg.textContent = res.message;
});

btnTestDriver.addEventListener("click", async () => {
  const res = await triggerPrint(buildSampleReceipt(), "driver");
  printerStatusMsg.textContent = res.message;
});

btnSaveCompany.addEventListener("click", async () => {
  const existingEndpoint = (state.company && state.company.cloudEndpoint) || "";
  const existingApiKey = (state.company && state.company.cloudApiKey) || "";

  state.company = {
    ...state.company,
    name: compName.value.trim() || "Techbay Store",
    tagline: compTagline.value.trim(),
    phone: compPhone.value.trim(),
    gstin: compGstin.value.trim(),
    address: compAddress.value.trim(),
    cashierName: compCashier.value.trim() || "Admin",
    gstRate: Number(compGstRate.value ?? 5),
    taxId: compTax.value.trim(),
    cloudEndpoint: (cloudEndpoint && cloudEndpoint.value.trim()) || existingEndpoint,
    cloudApiKey: (cloudApiKey && cloudApiKey.value.trim()) || existingApiKey
  };
  await persist();
  showNotice("Setup & receipt header saved — All tabs refreshed");
});

btnAddProduct.addEventListener("click", async () => {
  const name = prodName.value.trim();
  if (!name) return;
  const prod = {
    id: "P" + Date.now(),
    sync_id: `prod-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    sku: prodSku.value.trim() || "SKU",
    name,
    purchasePrice: Number(prodBuy.value || 0),
    salePrice: Number(prodSell.value || 0),
    stock: Number(prodStock.value || 0)
  };
  state.products.push(prod);
  enqueueSync("product", prod);
  prodName.value = prodSku.value = prodBuy.value = prodSell.value = prodStock.value = "";
  await persist();
  showNotice(`Added ${prod.name} — Products, POS Grid, Billing, Purchase & Report updated`);
});

btnAddCustomer.addEventListener("click", async () => {
  const name = custName.value.trim();
  if (!name) return;
  const cust = {
    id: "C" + Date.now(),
    name,
    phone: custPhone.value.trim(),
    address: custAddress.value.trim()
  };
  state.customers.push(cust);
  custName.value = custPhone.value = custAddress.value = "";
  await persist();
  showNotice(`Added customer ${cust.name}`);
});

btnCreatePurchase.addEventListener("click", async () => {
  const prod = state.products.find((p) => p.id === purchProduct.value);
  const qty = Number(purchQty.value || 0);
  if (!prod || qty <= 0) return;
  prod.stock = Number(prod.stock || 0) + qty;
  const purch = {
    id: "PUR" + Date.now(),
    supplier: purchSupplier.value.trim() || "General Supplier",
    productName: prod.name,
    qty,
    total: Number(prod.purchasePrice || 0) * qty,
    date: new Date().toISOString().slice(0, 10)
  };
  state.purchases.push(purch);
  enqueueSync("product", prod);
  purchSupplier.value = purchQty.value = "";
  await persist();
  showNotice("Purchase recorded — Stock, Purchase Return & Report updated");
});

btnAddPurchaseReturn.addEventListener("click", async () => {
  const purch = state.purchases.find((p) => p.id === prPurchaseSelect.value);
  const qty = Number(prQty.value || 0);
  if (!purch || qty <= 0) return;
  const prod = state.products.find((p) => p.name === purch.productName);
  if (prod) {
    prod.stock = Math.max(0, Number(prod.stock || 0) - qty);
    enqueueSync("product", prod);
  }
  state.purchaseReturns.push({
    id: "PR" + Date.now(),
    purchaseId: purch.id,
    qty,
    date: new Date().toISOString().slice(0, 10)
  });
  prQty.value = "";
  await persist();
  showNotice("Purchase return recorded — Stock & Report updated");
});

btnAddExpense.addEventListener("click", async () => {
  const title = expTitle.value.trim();
  const amount = Number(expAmount.value || 0);
  if (!title || amount <= 0) return;
  const exp = {
    id: "E" + Date.now(),
    sync_id: `exp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    title,
    category: expCategory.value.trim() || "General",
    amount,
    date: new Date().toISOString().slice(0, 10)
  };
  state.expenses.push(exp);
  expTitle.value = expCategory.value = expAmount.value = "";
  await persist();
  showNotice("Expense added — Report updated");
});

btnAddSaleReturn.addEventListener("click", async () => {
  const sale = state.sales.find((s) => s.id === srSaleSelect.value);
  const refundAmount = Number(srAmount.value || 0);
  if (!sale || refundAmount <= 0) return;
  state.saleReturns.push({
    id: "SR" + Date.now(),
    saleId: sale.id,
    receiptNo: sale.receiptNo,
    refundAmount,
    date: new Date().toISOString().slice(0, 10)
  });
  srAmount.value = "";
  await persist();
  showNotice("Sale return recorded — Report & Receipt updated");
});

receiptSaleSelect.addEventListener("change", renderReceipt);

btnSyncCloud.addEventListener("click", async () => {
  syncStatus.textContent = "Syncing...";
  const res = await window.posApi.syncNow();
  syncStatus.textContent = res.message;
  await reloadAndRefreshAll();
  showNotice("Synced Products, Bills/Receipts, Tables & KOTs — All tabs updated");
});

(async function init() {
  await reloadAndRefreshAll();
  if (state && state.auth && state.auth.authorized && state.auth.clientId && !(state.appLock && state.appLock.locked)) {
    syncStatus.textContent = "Syncing...";
    const res = await window.posApi.syncNow();
    syncStatus.textContent = res.message;
    await reloadAndRefreshAll();
  }
})();
