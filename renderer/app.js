let state = null;
let selectedTable = null; // null = Takeaway
let draftLines = [];
let saleCartLines = [];
let activeSaleDraftId = null;
let latestReceiptPayload = null;
let pendingProductImageBase64 = "";
let pendingBarcodeImageBase64 = "";

const SYNCED_ENTITIES = new Set([
  "product",
  "customer",
  "sale",
  "bill",
  "receipt",
  "table",
  "kot",
  "purchase",
  "expense",
  "sale_return",
  "purchase_return",
  "branch",
  "branch_user"
]);
const BILL_LOCK_THRESHOLD = 25;
const CHART_COLORS = ["#2563eb", "#0ea5e9", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#ec4899", "#14b8a6"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function showNotice(msg) {
  const el = document.getElementById("topNotice");
  if (!el) return;
  el.textContent = msg;
  setTimeout(() => {
    if (el.textContent === msg) el.textContent = "";
  }, 5000);
}

// --- MULTI-BRANCH SESSION & FILTER HELPERS ---
function ensureBranchState() {
  if (!state) return;
  if (!state.auth || typeof state.auth !== "object") {
    state.auth = {
      authorized: false,
      clientId: "",
      clientName: "",
      role: "owner",
      username: "",
      assignedBranchId: "",
      activeBranchId: ""
    };
  }
  if (!Array.isArray(state.branches)) state.branches = [];
  if (!Array.isArray(state.branchUsers)) state.branchUsers = [];
  if (!Array.isArray(state.saleDrafts)) state.saleDrafts = [];

  const role = String(state.auth.role || "owner").toLowerCase() === "branch" ? "branch" : "owner";
  state.auth.role = role;

  if (role === "branch") {
    const lockedBranch = String(state.auth.assignedBranchId || state.auth.activeBranchId || "").trim();
    state.auth.assignedBranchId = lockedBranch;
    state.auth.activeBranchId = lockedBranch;
  } else {
    state.auth.assignedBranchId = "";
    const clientBranches = getClientBranches();
    const currentActive = String(state.auth.activeBranchId || "").trim();
    const validActive = clientBranches.some(
      (b) => String(b.branch_id || b.id || b.sync_id).trim() === currentActive
    );
    if (!validActive) {
      const firstBranch = clientBranches[0];
      state.auth.activeBranchId = firstBranch
        ? String(firstBranch.branch_id || firstBranch.id || firstBranch.sync_id || "").trim()
        : "";
    }
  }
}

function getClientId() {
  return String(state?.auth?.clientId || state?.company?.taxId || "").trim();
}

function getUserRole() {
  return String(state?.auth?.role || "owner").toLowerCase() === "branch" ? "branch" : "owner";
}

function getActiveBranchId() {
  ensureBranchState();
  if (getUserRole() === "branch") {
    return String(state?.auth?.assignedBranchId || "").trim();
  }
  return String(state?.auth?.activeBranchId || "").trim();
}

function getClientBranches() {
  const cid = getClientId();
  const list = Array.isArray(state?.branches) ? state.branches : [];
  if (!cid) return list;
  const matched = list.filter((b) => !b.client_id || String(b.client_id).trim() === cid);
  return matched.length ? matched : list;
}

function getBranchDisplayName(branchId) {
  const target = String(branchId || "").trim();
  if (!target) return "All Branches";
  const found = (state?.branches || []).find(
    (b) => String(b.branch_id || b.id || b.sync_id || "").trim() === target
  );
  if (found) {
    return String(found.branch_name || found.name || target).trim();
  }
  return target;
}

function stampBranchFields(record) {
  if (!record || typeof record !== "object") return record;
  const cid = getClientId();
  const bid = getActiveBranchId();
  if (cid && !record.client_id) record.client_id = cid;
  if (!String(record.branch_id || "").trim() && bid) {
    record.branch_id = bid;
  }
  return record;
}

function matchesActiveBranch(record) {
  const cid = getClientId();
  if (cid && record?.client_id && String(record.client_id).trim() !== cid) {
    return false;
  }
  const activeBid = getActiveBranchId();
  if (!activeBid) return true;
  const recBid = String(record?.branch_id || record?.branchId || "").trim();
  if (!recBid) return getUserRole() === "owner";
  return recBid === activeBid;
}

function getScopedProducts() {
  return (state?.products || []).filter(matchesActiveBranch);
}

function getScopedCustomers() {
  const cid = getClientId();
  const list = Array.isArray(state?.customers) ? state.customers : [];
  if (!cid) return list;
  return list.filter((c) => !c.client_id || String(c.client_id).trim() === cid);
}

function getScopedSales() {
  return (state?.sales || []).filter(matchesActiveBranch);
}

function getScopedPurchases() {
  return (state?.purchases || []).filter(matchesActiveBranch);
}

function getScopedPurchaseReturns() {
  return (state?.purchaseReturns || []).filter(matchesActiveBranch);
}

function getScopedExpenses() {
  return (state?.expenses || []).filter(matchesActiveBranch);
}

function getScopedSaleReturns() {
  return (state?.saleReturns || []).filter(matchesActiveBranch);
}

function getScopedTables() {
  return (state?.tables || []).filter(matchesActiveBranch);
}

function getScopedKots() {
  return (state?.kots || []).filter(matchesActiveBranch);
}

function getScopedSaleDrafts() {
  return (state?.saleDrafts || []).filter(matchesActiveBranch);
}

function enqueueSync(entity, payload) {
  const cleanEntity = String(entity || "").toLowerCase();
  if (!SYNCED_ENTITIES.has(cleanEntity)) return;
  const stamped = stampBranchFields({ ...payload });
  if (!Array.isArray(state.syncQueue)) state.syncQueue = [];
  state.syncQueue.push({
    id: `${cleanEntity}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    entity: cleanEntity,
    payload: stamped,
    createdAt: new Date().toISOString()
  });
}

async function persist() {
  ensureBranchState();
  state = await window.posApi.saveAll(state);
  ensureBranchState();
  renderAll();
}

async function reloadAndRefreshAll() {
  state = await window.posApi.getAll();
  ensureBranchState();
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
  if (tabId === "tab-sale") {
    setTimeout(() => {
      const bcInput = document.getElementById("saleBarcodeInput");
      if (bcInput) bcInput.focus();
    }, 50);
  }
}

function renderBranchHeaderControls() {
  const role = getUserRole();
  const activeBranchId = getActiveBranchId();
  const roleBadge = document.getElementById("activeRoleBadge");
  const switcherWrap = document.getElementById("ownerBranchSwitcherWrap");
  const branchSelect = document.getElementById("topBranchSelect");
  const fixedBadge = document.getElementById("fixedBranchBadge");

  if (roleBadge) {
    roleBadge.textContent =
      role === "branch"
        ? `Role: Branch (${getBranchDisplayName(activeBranchId)})`
        : "Role: Owner";
  }

  if (role === "branch") {
    if (switcherWrap) switcherWrap.style.display = "none";
    if (fixedBadge) {
      fixedBadge.style.display = "inline-block";
      fixedBadge.textContent = `Branch: ${getBranchDisplayName(activeBranchId)} (${activeBranchId || "LOCKED"})`;
    }
    return;
  }

  if (fixedBadge) fixedBadge.style.display = "none";
  if (switcherWrap) switcherWrap.style.display = "flex";
  if (!branchSelect) return;

  const branches = getClientBranches();
  const opts = [];
  if (!branches.length) {
    opts.push(`<option value="">Default Branch</option>`);
  } else {
    for (const b of branches) {
      const bid = String(b.branch_id || b.id || b.sync_id || "").trim();
      const bname = String(b.branch_name || b.name || bid).trim();
      opts.push(`<option value="${escapeAttr(bid)}">${escapeXml(bname)} (${escapeXml(bid)})</option>`);
    }
  }
  branchSelect.innerHTML = opts.join("");
  if (activeBranchId && Array.from(branchSelect.options).some((o) => o.value === activeBranchId)) {
    branchSelect.value = activeBranchId;
  } else if (branchSelect.options.length > 0) {
    branchSelect.selectedIndex = 0;
    state.auth.activeBranchId = branchSelect.value;
  }
}

function applyAuthVisibility() {
  const isAuthed = Boolean(state && state.auth && state.auth.authorized);
  document.getElementById("authGate").style.display = isAuthed ? "none" : "flex";
  const shell = document.getElementById("appShell");
  if (isAuthed) shell.classList.add("active");
  else shell.classList.remove("active");

  const ownerAdminCard = document.getElementById("ownerBranchAdminCard");
  if (ownerAdminCard) {
    ownerAdminCard.style.display = isAuthed && getUserRole() === "owner" ? "block" : "none";
  }

  if (isAuthed) {
    const label = state.auth.clientName
      ? `Client: ${state.auth.clientName} (${state.auth.clientId})`
      : `Client: ${state.auth.clientId}`;
    document.getElementById("activeClientLabel").textContent = label;
    renderBranchHeaderControls();
  }
}

function escapeXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeAttr(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function resolveProductImageSrc(prod) {
  const raw = String(prod?.image_base64 || prod?.imageBase64 || "").trim();
  if (!raw) return "";
  if (raw.startsWith("data:image/")) return raw;
  return `data:image/jpeg;base64,${raw}`;
}

function resolveBarcodeImageSrc(prod) {
  const raw = String(prod?.barcode_image_base64 || prod?.barcodeImageBase64 || "").trim();
  if (!raw) return "";
  if (raw.startsWith("data:image/")) return raw;
  return `data:image/jpeg;base64,${raw}`;
}

function setProductImagePreview(src) {
  const img = document.getElementById("prodImagePreview");
  if (!img) return;
  if (src) {
    img.src = src;
    img.style.display = "block";
  } else {
    img.src = "";
    img.style.display = "none";
  }
}

function setBarcodeImagePreview(src) {
  const img = document.getElementById("prodBarcodePreview");
  if (!img) return;
  if (src) {
    img.src = src;
    img.style.display = "block";
  } else {
    img.src = "";
    img.style.display = "none";
  }
}

function compressImageFileToDataUrl(file, maxSize = 256, quality = 0.78) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read image file."));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("Invalid image format."));
      img.onload = () => {
        let { width, height } = img;
        if (width > height && width > maxSize) {
          height = Math.round((height * maxSize) / width);
          width = maxSize;
        } else if (height >= width && height > maxSize) {
          width = Math.round((width * maxSize) / height);
          height = maxSize;
        }
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, width);
        canvas.height = Math.max(1, height);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      img.src = String(reader.result || "");
    };
    reader.readAsDataURL(file);
  });
}

async function decodeBarcodeFromDataUrl(dataUrl) {
  if (!dataUrl || typeof window.BarcodeDetector !== "function") return "";
  try {
    const detector = new window.BarcodeDetector({
      formats: ["ean_13", "ean_8", "code_128", "code_39", "upc_a", "upc_e", "qr_code"]
    });
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    const codes = await detector.detect(img);
    if (Array.isArray(codes) && codes.length > 0 && codes[0].rawValue) {
      return String(codes[0].rawValue).trim();
    }
  } catch (_) {}
  return "";
}

// --- DEDICATED SALE PAGE (BARCODE SCAN, PRODUCT DROPDOWN & DRAFTS) ---
function findProductByBarcodeOrQuery(query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return null;
  const scoped = getScopedProducts();
  return (
    scoped.find((p) => String(p.barcode || "").trim().toLowerCase() === q) ||
    scoped.find((p) => String(p.sku || "").trim().toLowerCase() === q) ||
    scoped.find((p) => String(p.name || "").trim().toLowerCase() === q) ||
    null
  );
}

function addProductToSaleCart(prod, qty = 1) {
  if (!prod) return;
  const cleanQty = Math.max(1, Number(qty || 1));
  const existing = saleCartLines.find(
    (l) =>
      (l.productId && prod.id && l.productId === prod.id) ||
      (String(l.name || "").toLowerCase() === String(prod.name || "").toLowerCase() &&
        Number(l.price) === Number(prod.salePrice || 0))
  );
  if (existing) {
    existing.qty = Number(existing.qty || 1) + cleanQty;
  } else {
    saleCartLines.push({
      productId: prod.id,
      barcode: String(prod.barcode || "").trim(),
      sku: String(prod.sku || "").trim(),
      name: prod.name,
      price: Number(prod.salePrice || 0),
      qty: cleanQty
    });
  }
  renderSalePage();
}

function resetSaleCart() {
  saleCartLines = [];
  activeSaleDraftId = null;
  const discEl = document.getElementById("saleDiscountInput");
  const custNameEl = document.getElementById("saleCustomerName");
  const custSelEl = document.getElementById("saleCustomerSelect");
  if (discEl) discEl.value = "0";
  if (custNameEl) custNameEl.value = "";
  if (custSelEl) custSelEl.value = "";
  renderSalePage();
}

function renderSalePage() {
  const saleProdSel = document.getElementById("saleProductSelect");
  const saleCustSel = document.getElementById("saleCustomerSelect");
  const cartBody = document.getElementById("saleCartBody");
  const totalEl = document.getElementById("saleGrandTotal");
  const draftBadge = document.getElementById("saleActiveDraftBadge");
  const tilesEl = document.getElementById("saleProductTiles");
  const draftsBody = document.getElementById("tblSaleDrafts");
  const draftCountEl = document.getElementById("saleDraftCount");

  const scopedProducts = getScopedProducts();
  const scopedCustomers = getScopedCustomers();
  const scopedDrafts = getScopedSaleDrafts();

  if (draftBadge) {
    draftBadge.style.display = activeSaleDraftId ? "inline-block" : "none";
    draftBadge.textContent = activeSaleDraftId ? `Editing Draft: ${activeSaleDraftId}` : "";
  }

  if (saleProdSel) {
    const prevVal = saleProdSel.value;
    saleProdSel.innerHTML = scopedProducts.length
      ? scopedProducts
          .map((p) => {
            const bc = p.barcode ? ` [${escapeXml(p.barcode)}]` : "";
            return `<option value="${escapeAttr(p.id)}">${escapeXml(p.name)}${bc} — ${Number(p.salePrice || 0).toFixed(2)} (Stk: ${Number(p.stock || 0)})</option>`;
          })
          .join("")
      : `<option value="">No products in active branch</option>`;
    if (prevVal && scopedProducts.some((p) => String(p.id) === prevVal)) {
      saleProdSel.value = prevVal;
    }
  }

  if (saleCustSel) {
    const prevCust = saleCustSel.value;
    saleCustSel.innerHTML =
      `<option value="">-- Walk-in / Manual Name --</option>` +
      scopedCustomers
        .map((c) => `<option value="${escapeAttr(c.name)}">${escapeXml(c.name)}${c.phone ? ` (${escapeXml(c.phone)})` : ""}</option>`)
        .join("");
    if (prevCust && Array.from(saleCustSel.options).some((o) => o.value === prevCust)) {
      saleCustSel.value = prevCust;
    }
  }

  let subtotal = 0;
  if (cartBody) {
    if (!saleCartLines.length) {
      cartBody.innerHTML = `<tr><td colspan="6" class="muted">Scan barcode, pick from dropdown, or tap a product tile.</td></tr>`;
    } else {
      cartBody.innerHTML = "";
      saleCartLines.forEach((line, idx) => {
        const qty = Math.max(1, Number(line.qty || 1));
        const rate = Number(line.price || 0);
        const amt = qty * rate;
        subtotal += amt;
        const codeLabel = line.barcode || line.sku || "-";
        const tr = document.createElement("tr");
        tr.innerHTML = `
          <td>${escapeXml(codeLabel)}</td>
          <td><strong>${escapeXml(line.name)}</strong></td>
          <td>
            <div class="qty-stepper">
              <button type="button" class="secondary dec-btn">−</button>
              <span>${qty}</span>
              <button type="button" class="inc-btn">+</button>
            </div>
          </td>
          <td>${rate.toFixed(2)}</td>
          <td>${amt.toFixed(2)}</td>
          <td><button type="button" class="danger rm-btn">✕</button></td>
        `;
        tr.querySelector(".dec-btn").addEventListener("click", () => {
          if (line.qty > 1) {
            line.qty -= 1;
          } else {
            saleCartLines.splice(idx, 1);
          }
          renderSalePage();
        });
        tr.querySelector(".inc-btn").addEventListener("click", () => {
          line.qty = Number(line.qty || 1) + 1;
          renderSalePage();
        });
        tr.querySelector(".rm-btn").addEventListener("click", () => {
          saleCartLines.splice(idx, 1);
          renderSalePage();
        });
        cartBody.appendChild(tr);
      });
    }
  }

  const discount = Math.min(subtotal, Math.max(0, Number(document.getElementById("saleDiscountInput")?.value || 0)));
  const netTotal = Math.max(0, subtotal - discount);
  if (totalEl) totalEl.textContent = `Total: ${netTotal.toFixed(2)}`;

  if (tilesEl) {
    const q = String(document.getElementById("saleProductSearch")?.value || "").trim().toLowerCase();
    const filtered = scopedProducts.filter((p) => {
      if (!q) return true;
      return (
        String(p.name || "").toLowerCase().includes(q) ||
        String(p.barcode || "").toLowerCase().includes(q) ||
        String(p.sku || "").toLowerCase().includes(q)
      );
    });
    tilesEl.innerHTML = "";
    for (const p of filtered) {
      const imgSrc = resolveProductImageSrc(p);
      const tile = document.createElement("div");
      tile.className = "tile";
      tile.innerHTML = `
        ${imgSrc ? `<img class="tile-img" src="${escapeAttr(imgSrc)}" alt="${escapeAttr(p.name)}" />` : ""}
        <div style="font-weight:700;">${escapeXml(p.name)}</div>
        <div style="margin-top:4px;font-weight:600;">${Number(p.salePrice || 0).toFixed(2)}</div>
        <div style="font-size:11px;color:#475569;margin-top:3px;">${p.barcode ? `BC: ${escapeXml(p.barcode)} | ` : ""}Stk: ${Number(p.stock || 0)}</div>
      `;
      tile.addEventListener("click", () => addProductToSaleCart(p, 1));
      tilesEl.appendChild(tile);
    }
  }

  if (draftCountEl) draftCountEl.textContent = `${scopedDrafts.length} drafts`;
  if (draftsBody) {
    if (!scopedDrafts.length) {
      draftsBody.innerHTML = `<tr><td colspan="5" class="muted">No saved drafts for this branch.</td></tr>`;
    } else {
      draftsBody.innerHTML = "";
      scopedDrafts
        .slice()
        .reverse()
        .forEach((d) => {
          const itemsArr = Array.isArray(d.items) ? d.items : [];
          const itemCount = itemsArr.reduce((sum, it) => sum + Number(it.qty || 1), 0);
          const draftAmt = itemsArr.reduce((sum, it) => sum + Number(it.qty || 1) * Number(it.price || 0), 0);
          const tr = document.createElement("tr");
          tr.innerHTML = `
            <td>${escapeXml(d.id)}</td>
            <td>${escapeXml(d.customerName || "Walk-in")}</td>
            <td>${itemCount}</td>
            <td>${draftAmt.toFixed(2)}</td>
            <td class="row">
              <button type="button" class="resume-draft-btn" style="padding:4px 8px;font-size:12px;">Resume</button>
              <button type="button" class="danger del-draft-btn" style="padding:4px 8px;font-size:12px;">Delete</button>
            </td>
          `;
          tr.querySelector(".resume-draft-btn").addEventListener("click", () => {
            activeSaleDraftId = d.id;
            saleCartLines = itemsArr.map((it) => ({ ...it }));
            const cNameEl = document.getElementById("saleCustomerName");
            const payEl = document.getElementById("salePaymentMethod");
            const discInput = document.getElementById("saleDiscountInput");
            if (cNameEl) cNameEl.value = d.customerName || "";
            if (payEl && d.paymentMethod) payEl.value = d.paymentMethod;
            if (discInput) discInput.value = String(Number(d.discount || 0));
            renderSalePage();
            showNotice(`Resumed draft ${d.id}`);
          });
          tr.querySelector(".del-draft-btn").addEventListener("click", async () => {
            state.saleDrafts = (state.saleDrafts || []).filter((x) => x.id !== d.id);
            if (activeSaleDraftId === d.id) activeSaleDraftId = null;
            await persist();
            showNotice(`Deleted draft ${d.id}`);
          });
          draftsBody.appendChild(tr);
        });
    }
  }
}

// --- STATISTICS & STANDARD CHART RENDERERS (DONUT, RECTANGULAR BAR, CURVE) ---
function parseSaleDateParts(sale) {
  const raw = String(sale?.date || sale?.created_at || "").slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (match) {
    return { year: match[1], month: match[2], day: match[3], isoDate: raw };
  }
  const now = new Date();
  return {
    year: String(now.getFullYear()),
    month: String(now.getMonth() + 1).padStart(2, "0"),
    day: String(now.getDate()).padStart(2, "0"),
    isoDate: now.toISOString().slice(0, 10)
  };
}

function extractSaleItems(sale) {
  if (Array.isArray(sale.items) && sale.items.length > 0) {
    return sale.items.map((it) => {
      const qty = Number(it.qty ?? it.quantity ?? 1);
      const price = Number(it.price ?? it.rate ?? it.unitPrice ?? 0);
      return {
        name: String(it.name ?? it.product_name ?? it.productName ?? "Item").trim() || "Item",
        qty,
        amount: Number(it.amount ?? qty * price)
      };
    });
  }
  const fallbackQty = Number(sale.qty || 1);
  const fallbackTotal = Number(sale.total || 0);
  const fallbackName = String(sale.productName || "Bill Item").trim() || "Bill Item";
  return [{ name: fallbackName, qty: fallbackQty, amount: fallbackTotal }];
}

function renderDonutChart(container, series) {
  if (!container) return;
  const clean = (series || []).filter((s) => Number(s.value || 0) > 0);
  const total = clean.reduce((sum, s) => sum + Number(s.value || 0), 0);
  if (!clean.length || total <= 0) {
    container.innerHTML = `<div class="muted">No data for selected filter.</div>`;
    return;
  }

  const size = 165;
  const cx = size / 2;
  const cy = size / 2;
  const rOuter = 64;
  const rInner = 38;
  let angleAcc = -Math.PI / 2;
  const paths = [];

  clean.slice(0, 7).forEach((item, i) => {
    const val = Number(item.value || 0);
    const sliceAngle = (val / total) * Math.PI * 2;
    const x1 = cx + rOuter * Math.cos(angleAcc);
    const y1 = cy + rOuter * Math.sin(angleAcc);
    const endAngle = angleAcc + sliceAngle;
    const x2 = cx + rOuter * Math.cos(endAngle);
    const y2 = cy + rOuter * Math.sin(endAngle);

    const ix1 = cx + rInner * Math.cos(endAngle);
    const iy1 = cy + rInner * Math.sin(endAngle);
    const ix2 = cx + rInner * Math.cos(angleAcc);
    const iy2 = cy + rInner * Math.sin(angleAcc);

    const largeArc = sliceAngle > Math.PI ? 1 : 0;
    const color = CHART_COLORS[i % CHART_COLORS.length];

    if (clean.length === 1 || sliceAngle >= Math.PI * 1.999) {
      paths.push(
        `<circle cx="${cx}" cy="${cy}" r="${rOuter}" fill="${color}" />` +
        `<circle cx="${cx}" cy="${cy}" r="${rInner}" fill="#fcfcfd" />`
      );
    } else {
      const d = [
        `M ${x1.toFixed(2)} ${y1.toFixed(2)}`,
        `A ${rOuter} ${rOuter} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`,
        `L ${ix1.toFixed(2)} ${iy1.toFixed(2)}`,
        `A ${rInner} ${rInner} 0 ${largeArc} 0 ${ix2.toFixed(2)} ${iy2.toFixed(2)}`,
        "Z"
      ].join(" ");
      paths.push(`<path d="${d}" fill="${color}" />`);
    }
    angleAcc = endAngle;
  });

  const legendHtml = clean
    .slice(0, 7)
    .map((item, i) => {
      const pct = ((Number(item.value || 0) / total) * 100).toFixed(1);
      const color = CHART_COLORS[i % CHART_COLORS.length];
      return `
        <div class="legend-item">
          <span><span class="legend-swatch" style="background:${color};"></span>${escapeXml(item.label)}</span>
          <strong>${Number(item.value).toFixed(2)} (${pct}%)</strong>
        </div>
      `;
    })
    .join("");

  container.innerHTML = `
    <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" style="flex-shrink:0;">
      ${paths.join("")}
      <text x="${cx}" y="${cy - 3}" text-anchor="middle" font-size="10" fill="#64748b">TOTAL</text>
      <text x="${cx}" y="${cy + 12}" text-anchor="middle" font-size="11" font-weight="700" fill="#0f172a">${total.toFixed(0)}</text>
    </svg>
    <div class="legend-list">${legendHtml}</div>
  `;
}

function renderRectangularBarChart(container, series) {
  if (!container) return;
  const rows = (series || []).slice(0, 14);
  const maxVal = Math.max(0, ...rows.map((r) => Number(r.value || 0)));
  if (!rows.length || maxVal <= 0) {
    container.innerHTML = `<div class="muted">No data for selected filter.</div>`;
    return;
  }

  const width = 460;
  const height = 195;
  const padLeft = 42;
  const padRight = 12;
  const padTop = 16;
  const padBottom = 34;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const step = plotW / rows.length;
  const barW = Math.max(8, Math.min(34, step * 0.62));

  const gridLines = [0, 0.5, 1]
    .map((ratio) => {
      const y = padTop + plotH * (1 - ratio);
      const label = (maxVal * ratio).toFixed(0);
      return `
        <line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${width - padRight}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-dasharray="3,3" />
        <text x="${padLeft - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="10" fill="#64748b">${label}</text>
      `;
    })
    .join("");

  const bars = rows
    .map((r, i) => {
      const val = Number(r.value || 0);
      const h = (val / maxVal) * plotH;
      const x = padLeft + i * step + (step - barW) / 2;
      const y = padTop + plotH - h;
      const color = CHART_COLORS[i % CHART_COLORS.length];
      const shortLabel = String(r.label || "").slice(0, 8);
      return `
        <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, h).toFixed(1)}" rx="2" fill="${color}" />
        <text x="${(x + barW / 2).toFixed(1)}" y="${height - 12}" text-anchor="middle" font-size="9.5" fill="#475569">${escapeXml(shortLabel)}</text>
      `;
    })
    .join("");

  container.innerHTML = `
    <svg class="svg-chart" viewBox="0 0 ${width} ${height}">
      ${gridLines}
      <line x1="${padLeft}" y1="${padTop + plotH}" x2="${width - padRight}" y2="${padTop + plotH}" stroke="#94a3b8" />
      ${bars}
    </svg>
  `;
}

function renderCurveChart(container, series) {
  if (!container) return;
  const rows = series || [];
  const maxVal = Math.max(0, ...rows.map((r) => Number(r.value || 0)));
  if (!rows.length || maxVal <= 0) {
    container.innerHTML = `<div class="muted">No trend data for selected filter.</div>`;
    return;
  }

  const width = 460;
  const height = 195;
  const padLeft = 42;
  const padRight = 14;
  const padTop = 16;
  const padBottom = 34;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const pts = rows.map((r, i) => {
    const x = rows.length === 1 ? padLeft + plotW / 2 : padLeft + (i / (rows.length - 1)) * plotW;
    const y = padTop + plotH - (Number(r.value || 0) / maxVal) * plotH;
    return { x, y, label: String(r.label || ""), value: Number(r.value || 0) };
  });

  let pathD = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const midX = ((prev.x + curr.x) / 2).toFixed(1);
    pathD += ` C ${midX} ${prev.y.toFixed(1)}, ${midX} ${curr.y.toFixed(1)}, ${curr.x.toFixed(1)} ${curr.y.toFixed(1)}`;
  }

  const areaD = `${pathD} L ${pts[pts.length - 1].x.toFixed(1)} ${(padTop + plotH).toFixed(1)} L ${pts[0].x.toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`;

  const stepLabel = Math.max(1, Math.ceil(pts.length / 8));
  const xLabels = pts
    .filter((_, idx) => idx % stepLabel === 0 || idx === pts.length - 1)
    .map(
      (p) => `<text x="${p.x.toFixed(1)}" y="${height - 12}" text-anchor="middle" font-size="9.5" fill="#475569">${escapeXml(p.label.slice(0, 7))}</text>`
    )
    .join("");

  const dots = pts
    .map((p) => `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3" fill="#2563eb" />`)
    .join("");

  container.innerHTML = `
    <svg class="svg-chart" viewBox="0 0 ${width} ${height}">
      <line x1="${padLeft}" y1="${padTop}" x2="${width - padRight}" y2="${padTop}" stroke="#e2e8f0" stroke-dasharray="3,3" />
      <line x1="${padLeft}" y1="${padTop + plotH / 2}" x2="${width - padRight}" y2="${padTop + plotH / 2}" stroke="#e2e8f0" stroke-dasharray="3,3" />
      <line x1="${padLeft}" y1="${padTop + plotH}" x2="${width - padRight}" y2="${padTop + plotH}" stroke="#94a3b8" />
      <text x="${padLeft - 6}" y="${padTop + 4}" text-anchor="end" font-size="10" fill="#64748b">${maxVal.toFixed(0)}</text>
      <text x="${padLeft - 6}" y="${padTop + plotH + 3}" text-anchor="end" font-size="10" fill="#64748b">0</text>
      <path d="${areaD}" fill="rgba(37, 99, 235, 0.14)" />
      <path d="${pathD}" fill="none" stroke="#2563eb" stroke-width="2.5" />
      ${dots}
      ${xLabels}
    </svg>
  `;
}

function syncYearDropdowns(sales) {
  const yearsSet = new Set([String(new Date().getFullYear())]);
  for (const s of sales || []) {
    const parts = parseSaleDateParts(s);
    if (parts.year) yearsSet.add(parts.year);
  }
  const sortedYears = Array.from(yearsSet).sort((a, b) => Number(b) - Number(a));
  const latestYear = sortedYears[0];

  const yearSelects = [
    { el: document.getElementById("itemStatYear"), allowAll: true },
    { el: document.getElementById("dailyStatYear"), allowAll: false },
    { el: document.getElementById("monthlyStatYear"), allowAll: false }
  ];

  for (const { el, allowAll } of yearSelects) {
    if (!el) continue;
    const prev = el.value;
    const options = [];
    if (allowAll) options.push(`<option value="ALL">All Years</option>`);
    for (const yr of sortedYears) {
      options.push(`<option value="${yr}">${yr}</option>`);
    }
    el.innerHTML = options.join("");
    if (prev && Array.from(el.options).some((o) => o.value === prev)) {
      el.value = prev;
    } else {
      el.value = allowAll ? "ALL" : latestYear;
    }
  }
}

function renderStatisticsDashboard() {
  const sales = getScopedSales();
  const products = getScopedProducts();
  syncYearDropdowns(sales);

  const now = new Date();
  const currentMonth = String(now.getMonth() + 1).padStart(2, "0");
  const currentYear = String(now.getFullYear());
  const todayIso = now.toISOString().slice(0, 10);

  const captionEl = document.getElementById("statsPeriodCaption");
  if (captionEl) {
    const activeBid = getActiveBranchId();
    captionEl.textContent = activeBid
      ? `Branch: ${getBranchDisplayName(activeBid)} (${activeBid})`
      : "All branches analytics";
  }

  if (document.getElementById("dailyStatMonth") && !document.getElementById("dailyStatMonth").dataset.initialized) {
    document.getElementById("dailyStatMonth").value = currentMonth;
    document.getElementById("dailyStatMonth").dataset.initialized = "1";
  }

  const totalRevenue = sales.reduce((sum, s) => sum + Number(s.total || 0), 0);
  const todayRevenue = sales
    .filter((s) => parseSaleDateParts(s).isoDate === todayIso)
    .reduce((sum, s) => sum + Number(s.total || 0), 0);
  const monthRevenue = sales
    .filter((s) => {
      const p = parseSaleDateParts(s);
      return p.year === currentYear && p.month === currentMonth;
    })
    .reduce((sum, s) => sum + Number(s.total || 0), 0);
  const avgBill = sales.length ? totalRevenue / sales.length : 0;

  if (document.getElementById("statsKpiGrid")) {
    document.getElementById("statsKpiGrid").innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">Total Sales</div>
        <div class="kpi-value">${totalRevenue.toFixed(2)}</div>
        <div class="kpi-sub">${sales.length} bills</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Today's Sales</div>
        <div class="kpi-value">${todayRevenue.toFixed(2)}</div>
        <div class="kpi-sub">${todayIso}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">This Month (${MONTH_NAMES[now.getMonth()]} ${currentYear})</div>
        <div class="kpi-value">${monthRevenue.toFixed(2)}</div>
        <div class="kpi-sub">Current calendar month</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Average Bill Value</div>
        <div class="kpi-value">${avgBill.toFixed(2)}</div>
        <div class="kpi-sub">${products.length} products</div>
      </div>
    `;
  }

  const selItemMonth = document.getElementById("itemStatMonth")?.value || "ALL";
  const selItemYear = document.getElementById("itemStatYear")?.value || "ALL";
  const itemMap = new Map();

  for (const s of sales) {
    const p = parseSaleDateParts(s);
    if (selItemYear !== "ALL" && p.year !== selItemYear) continue;
    if (selItemMonth !== "ALL" && p.month !== selItemMonth) continue;

    for (const it of extractSaleItems(s)) {
      const existing = itemMap.get(it.name) || { name: it.name, qty: 0, amount: 0 };
      existing.qty += Number(it.qty || 0);
      existing.amount += Number(it.amount || 0);
      itemMap.set(it.name, existing);
    }
  }

  const itemRows = Array.from(itemMap.values()).sort((a, b) => b.amount - a.amount);
  const itemGrandTotal = itemRows.reduce((sum, r) => sum + r.amount, 0);

  renderDonutChart(
    document.getElementById("itemDonutChart"),
    itemRows.map((r) => ({ label: r.name, value: r.amount }))
  );
  renderRectangularBarChart(
    document.getElementById("itemBarChart"),
    itemRows.map((r) => ({ label: r.name, value: r.amount }))
  );
  if (document.getElementById("tblItemStats")) {
    document.getElementById("tblItemStats").innerHTML = itemRows.length
      ? itemRows
          .map((r) => {
            const pct = itemGrandTotal > 0 ? ((r.amount / itemGrandTotal) * 100).toFixed(1) : "0.0";
            return `<tr><td>${escapeXml(r.name)}</td><td>${r.qty}</td><td>${r.amount.toFixed(2)}</td><td>${pct}%</td></tr>`;
          })
          .join("")
      : `<tr><td colspan="4" class="muted">No item sales for this filter.</td></tr>`;
  }

  const selDailyMonth = document.getElementById("dailyStatMonth")?.value || currentMonth;
  const selDailyYear = document.getElementById("dailyStatYear")?.value || currentYear;
  const dailyMap = new Map();

  for (const s of sales) {
    const p = parseSaleDateParts(s);
    if (p.year === selDailyYear && p.month === selDailyMonth) {
      const cur = dailyMap.get(p.isoDate) || { date: p.isoDate, dayLabel: p.day, bills: 0, total: 0 };
      cur.bills += 1;
      cur.total += Number(s.total || 0);
      dailyMap.set(p.isoDate, cur);
    }
  }

  const dailyRows = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));
  renderCurveChart(
    document.getElementById("dailyCurveChart"),
    dailyRows.map((d) => ({ label: d.dayLabel, value: d.total }))
  );
  renderRectangularBarChart(
    document.getElementById("dailyBarChart"),
    dailyRows.map((d) => ({ label: d.dayLabel, value: d.total }))
  );
  if (document.getElementById("tblDailyStats")) {
    document.getElementById("tblDailyStats").innerHTML = dailyRows.length
      ? dailyRows
          .map((d) => `<tr><td>${d.date}</td><td>${d.bills}</td><td>${d.total.toFixed(2)}</td></tr>`)
          .join("")
      : `<tr><td colspan="3" class="muted">No daily sales in ${selDailyMonth}/${selDailyYear}.</td></tr>`;
  }

  const selMonthlyYear = document.getElementById("monthlyStatYear")?.value || currentYear;
  const monthlyRows = MONTH_NAMES.map((mName, idx) => {
    const mKey = String(idx + 1).padStart(2, "0");
    let bills = 0;
    let total = 0;
    for (const s of sales) {
      const p = parseSaleDateParts(s);
      if (p.year === selMonthlyYear && p.month === mKey) {
        bills += 1;
        total += Number(s.total || 0);
      }
    }
    return { monthKey: mKey, label: mName, bills, total };
  });

  renderRectangularBarChart(
    document.getElementById("monthlyBarChart"),
    monthlyRows.map((m) => ({ label: m.label, value: m.total }))
  );
  renderCurveChart(
    document.getElementById("monthlyCurveChart"),
    monthlyRows.map((m) => ({ label: m.label, value: m.total }))
  );
  if (document.getElementById("tblMonthlyStats")) {
    document.getElementById("tblMonthlyStats").innerHTML = monthlyRows
      .map((m) => `<tr><td>${m.label} (${selMonthlyYear})</td><td>${m.bills}</td><td>${m.total.toFixed(2)}</td></tr>`)
      .join("");
  }

  const yearlyMap = new Map();
  for (const s of sales) {
    const p = parseSaleDateParts(s);
    const cur = yearlyMap.get(p.year) || { year: p.year, bills: 0, total: 0 };
    cur.bills += 1;
    cur.total += Number(s.total || 0);
    yearlyMap.set(p.year, cur);
  }
  const yearlyRows = Array.from(yearlyMap.values()).sort((a, b) => a.year.localeCompare(b.year));

  renderRectangularBarChart(
    document.getElementById("yearlyBarChart"),
    yearlyRows.map((y) => ({ label: y.year, value: y.total }))
  );
  renderDonutChart(
    document.getElementById("yearlyDonutChart"),
    yearlyRows.map((y) => ({ label: y.year, value: y.total }))
  );
  renderCurveChart(
    document.getElementById("yearlyCurveChart"),
    yearlyRows.map((y) => ({ label: y.year, value: y.total }))
  );
  if (document.getElementById("tblYearlyStats")) {
    document.getElementById("tblYearlyStats").innerHTML = yearlyRows.length
      ? yearlyRows
          .map((y) => `<tr><td>${y.year}</td><td>${y.bills}</td><td>${y.total.toFixed(2)}</td></tr>`)
          .join("")
      : `<tr><td colspan="3" class="muted">No yearly sales recorded yet.</td></tr>`;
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
        matchesActiveBranch(p) &&
        ((line.productId && p.id === line.productId) ||
          (line.barcode && String(p.barcode || "").trim() === String(line.barcode).trim()) ||
          p.name.trim().toLowerCase() === String(line.name || "").trim().toLowerCase())
    );
    if (prod) {
      prod.stock = Math.max(0, Number(prod.stock || 0) - soldQty);
      enqueueSync("product", prod);
    }
  }
}

async function finalizeBill({ lines, customerName, paymentMethod, discount, targetTable }) {
  const now = new Date();
  const dateStr = formatDateDDMMYYYY(now);
  const timeStr = formatTimeHHMMSS(now);
  const isoDate = now.toISOString().slice(0, 10);

  const billedLines = lines.map((l) => ({ ...l }));
  const subtotal = billedLines.reduce((acc, l) => acc + Number(l.price || 0) * Number(l.qty || 0), 0);
  const cleanDiscount = Math.min(subtotal, Math.max(0, Number(discount || 0)));
  const total = Math.max(0, subtotal - cleanDiscount);
  const cleanCustomer = (customerName || "v").trim() || "v";
  const cleanPayment = paymentMethod || "Cash";
  const cashier = (state.company.cashierName || state.auth.username || state.auth.clientName || "Admin").trim();

  const prefix = (state.company.name || "TB").replace(/[^A-Za-z]/g, "").slice(0, 2).toUpperCase() || "TB";
  const monthTag = now.toLocaleString("en-US", { month: "short" }).toUpperCase();
  const billNo = `${prefix} ${monthTag}${state.sales.length + 11630}`;
  const syncId = `bill-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  const formatted = buildFormattedReceipt({
    billNo,
    dateStr,
    timeStr,
    cashier,
    customerName: cleanCustomer,
    lines: billedLines,
    discount: cleanDiscount,
    paymentMethod: cleanPayment
  });

  latestReceiptPayload = formatted;

  const sale = stampBranchFields({
    id: "S" + Date.now(),
    sync_id: syncId,
    receiptNo: billNo,
    customerId: null,
    customerName: cleanCustomer,
    productName: billedLines.map((l) => `${l.name} x${l.qty}`).join(", "),
    items: billedLines,
    qty: billedLines.reduce((acc, l) => acc + Number(l.qty || 0), 0),
    unitPrice: total,
    subtotal,
    discount: cleanDiscount,
    total,
    payment_method: cleanPayment,
    date: isoDate,
    timeStr,
    billText: formatted.billText
  });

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
    billDates,
    // the yearly licence starts counting from the very first bill on this device
    firstBillAt: (state.appLock && state.appLock.firstBillAt) || new Date().toISOString()
  };

  if (targetTable) {
    if (targetTable.active_kot_sync_id) {
      const kot = state.kots.find((k) => k.sync_id === targetTable.active_kot_sync_id);
      if (kot) kot.status = "SETTLED";
      enqueueSync("kot", {
        sync_id: targetTable.active_kot_sync_id,
        table_sync_id: targetTable.sync_id,
        table_name: targetTable.table_name,
        status: "SETTLED",
        items_json: "[]"
      });
    }
    targetTable.status = "EMPTY";
    targetTable.active_kot_sync_id = "";
    stampBranchFields(targetTable);
    const idx = state.tables.findIndex((t) => t.sync_id === targetTable.sync_id);
    if (idx >= 0) state.tables[idx] = { ...targetTable };
    enqueueSync("table", targetTable);
  }

  if (latestBillPreview) {
    latestBillPreview.textContent = formatted.billText;
  }
  if (receiptSaleSelect) {
    receiptSaleSelect.value = sale.id;
  }

  await persist();
  showNotice(`Bill ${billNo} generated — Sales, Receipt, Products, Dashboard & Report updated`);

  if (state.printer && state.printer.autoPrintOnCharge) {
    await triggerPrint(formatted);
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
  const tables = getScopedTables();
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
      <div style="font-weight:700;font-size:15px;">${escapeXml(tbl.table_name)}</div>
      <span class="badge ${isActive ? "active" : "empty"}">${escapeXml(tbl.status)}</span>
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
      <td>${escapeXml(line.name)}</td>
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
  for (const p of getScopedProducts()) {
    if (q && !p.name.toLowerCase().includes(q)) continue;
    const imgSrc = resolveProductImageSrc(p);
    const tile = document.createElement("div");
    tile.className = "tile";
    tile.innerHTML = `
      ${imgSrc ? `<img class="tile-img" src="${escapeAttr(imgSrc)}" alt="${escapeAttr(p.name)}" />` : ""}
      <div style="font-weight:700;">${escapeXml(p.name)}</div>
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

function renderSetupBranchesAdmin() {
  if (getUserRole() !== "owner") return;
  const branches = getClientBranches();
  const branchUsers = Array.isArray(state?.branchUsers) ? state.branchUsers : [];
  const tblBranches = document.getElementById("tblSetupBranches");
  const selBranchUserBranch = document.getElementById("newBranchUserBranchId");
  const tblUsers = document.getElementById("tblSetupBranchUsers");

  if (tblBranches) {
    tblBranches.innerHTML = branches.length
      ? branches
          .map((b) => {
            const bid = String(b.branch_id || b.id || b.sync_id || "").trim();
            const bname = String(b.branch_name || b.name || bid).trim();
            const active = b.is_active !== false ? "Active" : "Inactive";
            return `
              <tr>
                <td><strong>${escapeXml(bid)}</strong></td>
                <td>${escapeXml(bname)}</td>
                <td>${active}</td>
                <td><button type="button" class="secondary switch-br-btn" data-bid="${escapeAttr(bid)}" style="padding:4px 8px;font-size:12px;">Switch To</button></td>
              </tr>
            `;
          })
          .join("")
      : `<tr><td colspan="4" class="muted">No branches added yet. Create one above.</td></tr>`;

    tblBranches.querySelectorAll(".switch-br-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const bid = btn.dataset.bid || "";
        state.auth.activeBranchId = bid;
        await persist();
        showNotice(`Active branch set to ${getBranchDisplayName(bid)}`);
      });
    });
  }

  if (selBranchUserBranch) {
    const prev = selBranchUserBranch.value;
    selBranchUserBranch.innerHTML = branches.length
      ? branches
          .map((b) => {
            const bid = String(b.branch_id || b.id || b.sync_id || "").trim();
            const bname = String(b.branch_name || b.name || bid).trim();
            return `<option value="${escapeAttr(bid)}">${escapeXml(bname)} (${escapeXml(bid)})</option>`;
          })
          .join("")
      : `<option value="">Add a branch first</option>`;
    if (prev && Array.from(selBranchUserBranch.options).some((o) => o.value === prev)) {
      selBranchUserBranch.value = prev;
    }
  }

  if (tblUsers) {
    tblUsers.innerHTML = branchUsers.length
      ? branchUsers
          .map((u) => `
            <tr>
              <td>${escapeXml(u.branch_id || "-")}</td>
              <td><strong>${escapeXml(u.username || "-")}</strong></td>
              <td>${escapeXml(u.role || "branch")}</td>
              <td>${u.is_active !== false ? "Active" : "Inactive"}</td>
            </tr>
          `)
          .join("")
      : `<tr><td colspan="4" class="muted">No branch user credentials saved yet.</td></tr>`;
  }
}

function getSaleReceiptLines(sale) {
  if (Array.isArray(sale.items) && sale.items.length > 0) {
    return sale.items;
  }
  return [{ name: sale.productName || "Item", qty: Number(sale.qty || 1), price: Number(sale.total || 0) }];
}

function renderReceipt() {
  const scopedSales = getScopedSales();
  const sale =
    scopedSales.find((s) => s.id === receiptSaleSelect.value) || scopedSales[scopedSales.length - 1];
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

function renderBranchBreakdownReport(allSales) {
  const section = document.getElementById("branchReportSection");
  const tbody = document.getElementById("tblBranchReport");
  if (!section || !tbody) return;

  if (getUserRole() !== "owner") {
    section.style.display = "none";
    tbody.innerHTML = "";
    return;
  }

  section.style.display = "block";
  const map = new Map();

  for (const b of getClientBranches()) {
    const bid = String(b.branch_id || b.id || b.sync_id || "").trim();
    if (bid) {
      map.set(bid, {
        branchId: bid,
        branchName: String(b.branch_name || b.name || bid).trim(),
        bills: 0,
        cash: 0,
        upi: 0,
        creditDue: 0,
        total: 0
      });
    }
  }

  for (const s of allSales || []) {
    const bid = String(s.branch_id || s.branchId || "DEFAULT").trim() || "DEFAULT";
    const row = map.get(bid) || {
      branchId: bid,
      branchName: getBranchDisplayName(bid),
      bills: 0,
      cash: 0,
      upi: 0,
      creditDue: 0,
      total: 0
    };
    const amt = Number(s.total || 0);
    const method = String(s.payment_method || "Cash").toLowerCase();
    row.bills += 1;
    row.total += amt;
    if (method === "upi") row.upi += amt;
    else if (method === "credit") row.creditDue += amt;
    else row.cash += amt;
    map.set(bid, row);
  }

  const rows = Array.from(map.values());
  tbody.innerHTML = rows.length
    ? rows
        .map(
          (r) => `
          <tr>
            <td>${escapeXml(r.branchName)} (${escapeXml(r.branchId)})</td>
            <td>${r.bills}</td>
            <td>${r.cash.toFixed(2)}</td>
            <td>${r.upi.toFixed(2)}</td>
            <td>${r.creditDue.toFixed(2)}</td>
            <td><strong>${r.total.toFixed(2)}</strong></td>
          </tr>
        `
        )
        .join("")
    : `<tr><td colspan="6" class="muted">No branch sales recorded yet.</td></tr>`;
}

function renderReport() {
  const sales = getScopedSales();
  const saleReturns = getScopedSaleReturns();
  const purchases = getScopedPurchases();
  const purchaseReturns = getScopedPurchaseReturns();
  const expenses = getScopedExpenses();
  const products = getScopedProducts();
  const tables = getScopedTables();
  const kots = getScopedKots();

  const salesSum = sales.reduce((acc, s) => acc + Number(s.total || 0), 0);
  const creditDueSum = sales
    .filter((s) => String(s.payment_method || "").toLowerCase() === "credit")
    .reduce((acc, s) => acc + Number(s.total || 0), 0);
  const srSum = saleReturns.reduce((acc, r) => acc + Number(r.refundAmount || 0), 0);
  const purchSum = purchases.reduce((acc, p) => acc + Number(p.total || 0), 0);
  const prCount = purchaseReturns.length;
  const prQtySum = purchaseReturns.reduce((acc, r) => acc + Number(r.qty || 0), 0);
  const expSum = expenses.reduce((acc, e) => acc + Number(e.amount || 0), 0);
  const stockValue = products.reduce(
    (acc, p) => acc + Number(p.stock || 0) * Number(p.purchasePrice || 0),
    0
  );
  const activeTables = tables.filter((t) => t.status === "ACTIVE").length;
  const openKots = kots.filter((k) => k.status === "ACTIVE").length;
  const netSales = salesSum - srSum;
  const cashInHand = netSales - creditDueSum - purchSum - expSum;
  const netAfterCosts = netSales - purchSum - expSum;
  const billsInCycle = Number(state.appLock?.billsGeneratedCount || 0);
  const activeBranchId = getActiveBranchId();
  const scopeLabel = activeBranchId
    ? `${getBranchDisplayName(activeBranchId)} (${activeBranchId})`
    : "All Branches";

  reportSummary.innerHTML = `
    <p><strong>Report Scope:</strong> ${escapeXml(scopeLabel)}</p>
    <p><strong>Total Bills / Receipts:</strong> ${sales.length}</p>
    <p><strong>Bills Since Last Unlock (Locks at ${BILL_LOCK_THRESHOLD}):</strong> ${billsInCycle} / ${BILL_LOCK_THRESHOLD}</p>
    <p><strong>Yearly License Valid Until:</strong> ${
      state.appLock && state.appLock.licenseValidUntil
        ? escapeXml(String(state.appLock.licenseValidUntil).slice(0, 10))
        : "Starts with the first bill"
    }</p>
    <p><strong>Gross Sales:</strong> ${salesSum.toFixed(2)}</p>
    <p><strong>Credit Due:</strong> ${creditDueSum.toFixed(2)}</p>
    <p><strong>Sale Returns:</strong> ${srSum.toFixed(2)}</p>
    <p><strong>Net Sales:</strong> ${netSales.toFixed(2)}</p>
    <p><strong>Active Tables / Open KOTs:</strong> ${activeTables} active tables | ${openKots} open KOTs</p>
    <p><strong>Total Purchases (${purchases.length} entries):</strong> ${purchSum.toFixed(2)}</p>
    <p><strong>Purchase Returns (${prCount} entries / ${prQtySum.toFixed(2)} qty):</strong> ${prQtySum.toFixed(2)} units</p>
    <p><strong>Total Expenses (${expenses.length} entries):</strong> ${expSum.toFixed(2)}</p>
    <p><strong>Cash in Hand:</strong> ${cashInHand.toFixed(2)}</p>
    <p><strong>Inventory Cost Value (${products.length} products):</strong> ${stockValue.toFixed(2)}</p>
    <p><strong>Net Cashflow (Net Sales - Purchases - Expenses):</strong> ${netAfterCosts.toFixed(2)}</p>
    <p><strong>Pending Cloud Sync Queue:</strong> ${state.syncQueue.length}</p>
  `;

  renderBranchBreakdownReport(state.sales || []);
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
  ensureBranchState();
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

  const prodScopeHint = document.getElementById("prodBranchScopeHint");
  if (prodScopeHint) {
    const activeBid = getActiveBranchId();
    prodScopeHint.textContent = activeBid
      ? `Branch Products: ${getBranchDisplayName(activeBid)} (${activeBid})`
      : "Branch Products: All";
  }

  const prevReceiptId = receiptSaleSelect.value;
  const prevSrId = srSaleSelect.value;
  const prevPrId = prPurchaseSelect.value;
  const prevPurchProdId = purchProduct.value;

  const scopedProducts = getScopedProducts();
  const scopedCustomers = getScopedCustomers();
  const scopedSales = getScopedSales();
  const scopedPurchases = getScopedPurchases();
  const scopedPurchaseReturns = getScopedPurchaseReturns();
  const scopedExpenses = getScopedExpenses();
  const scopedSaleReturns = getScopedSaleReturns();

  renderSalePage();
  renderTablesGrid();
  renderBillingBox();
  renderPosTiles();
  renderStatisticsDashboard();
  renderSetupBranchesAdmin();

  quickBillProduct.innerHTML = scopedProducts
    .map((p, idx) => `<option value="${idx}">${escapeXml(p.name)} (${Number(p.salePrice || 0).toFixed(2)})</option>`)
    .join("");

  tblProducts.innerHTML = scopedProducts
    .map((p) => {
      const imgSrc = resolveProductImageSrc(p);
      const bcImgSrc = resolveBarcodeImageSrc(p);
      const imgCell = imgSrc
        ? `<img class="prod-thumb" src="${escapeAttr(imgSrc)}" alt="${escapeAttr(p.name)}" />`
        : `<span class="muted">-</span>`;
      const bcText = p.barcode ? `<strong>${escapeXml(p.barcode)}</strong>` : `<span class="muted">-</span>`;
      const bcThumb = bcImgSrc
        ? `<img class="prod-thumb" src="${escapeAttr(bcImgSrc)}" alt="Barcode" style="margin-top:4px;height:28px;" />`
        : "";
      return `<tr><td>${imgCell}</td><td>${bcText}${bcThumb}</td><td>${escapeXml(p.sku || "-")}</td><td>${escapeXml(p.name)}</td><td>${Number(p.purchasePrice || 0).toFixed(2)}</td><td>${Number(p.salePrice || 0).toFixed(2)}</td><td>${p.stock}</td></tr>`;
    })
    .join("");

  purchProduct.innerHTML = scopedProducts
    .map((p) => `<option value="${escapeAttr(p.id)}">${escapeXml(p.name)} (Stock: ${p.stock})</option>`)
    .join("");
  if (prevPurchProdId && scopedProducts.some((p) => p.id === prevPurchProdId)) {
    purchProduct.value = prevPurchProdId;
  }

  tblCustomers.innerHTML = scopedCustomers
    .map((c) => `<tr><td>${escapeXml(c.name)}</td><td>${escapeXml(c.phone)}</td><td>${escapeXml(c.address)}</td></tr>`)
    .join("");

  tblSales.innerHTML = scopedSales
    .slice()
    .reverse()
    .map((s) => `<tr><td>${escapeXml(s.receiptNo)}</td><td>${escapeXml(s.customerName)}</td><td>${Number(s.total || 0).toFixed(2)}</td><td>${escapeXml(s.date)}</td></tr>`)
    .join("");

  srSaleSelect.innerHTML = scopedSales
    .slice()
    .reverse()
    .map((s) => `<option value="${escapeAttr(s.id)}">${escapeXml(s.receiptNo)} - ${Number(s.total || 0).toFixed(2)}</option>`)
    .join("");
  if (prevSrId && scopedSales.some((s) => s.id === prevSrId)) srSaleSelect.value = prevSrId;

  receiptSaleSelect.innerHTML = scopedSales
    .slice()
    .reverse()
    .map((s) => `<option value="${escapeAttr(s.id)}">${escapeXml(s.receiptNo)} (${escapeXml(s.date)})</option>`)
    .join("");
  if (prevReceiptId && scopedSales.some((s) => s.id === prevReceiptId)) {
    receiptSaleSelect.value = prevReceiptId;
  } else if (scopedSales.length) {
    receiptSaleSelect.value = scopedSales[scopedSales.length - 1].id;
  }

  tblSaleReturns.innerHTML = scopedSaleReturns
    .slice()
    .reverse()
    .map((r) => `<tr><td>${escapeXml(r.id)}</td><td>${escapeXml(r.receiptNo)}</td><td>${Number(r.refundAmount || 0).toFixed(2)}</td><td>${escapeXml(r.date)}</td></tr>`)
    .join("");

  tblPurchases.innerHTML = scopedPurchases
    .slice()
    .reverse()
    .map((p) => `<tr><td>${escapeXml(p.id)}</td><td>${escapeXml(p.supplier)}</td><td>${escapeXml(p.productName)}</td><td>${p.qty}</td><td>${Number(p.total || 0).toFixed(2)}</td></tr>`)
    .join("");

  prPurchaseSelect.innerHTML = scopedPurchases
    .slice()
    .reverse()
    .map((p) => `<option value="${escapeAttr(p.id)}">${escapeXml(p.id)} - ${escapeXml(p.productName)} (Qty: ${p.qty})</option>`)
    .join("");
  if (prevPrId && scopedPurchases.some((p) => p.id === prevPrId)) prPurchaseSelect.value = prevPrId;

  tblPurchaseReturns.innerHTML = scopedPurchaseReturns
    .slice()
    .reverse()
    .map((r) => `<tr><td>${escapeXml(r.id)}</td><td>${escapeXml(r.purchaseId)}</td><td>${r.qty}</td><td>${escapeXml(r.date)}</td></tr>`)
    .join("");

  tblExpenses.innerHTML = scopedExpenses
    .slice()
    .reverse()
    .map((e) => `<tr><td>${escapeXml(e.title)}</td><td>${escapeXml(e.category)}</td><td>${Number(e.amount || 0).toFixed(2)}</td><td>${escapeXml(e.date)}</td></tr>`)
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

["itemStatMonth", "itemStatYear", "dailyStatMonth", "dailyStatYear", "monthlyStatYear"].forEach((id) => {
  const el = document.getElementById(id);
  if (el) el.addEventListener("change", renderStatisticsDashboard);
});

const topBranchSelectEl = document.getElementById("topBranchSelect");
if (topBranchSelectEl) {
  topBranchSelectEl.addEventListener("change", async (e) => {
    if (getUserRole() !== "owner") {
      e.target.value = getActiveBranchId();
      return;
    }
    state.auth.activeBranchId = String(e.target.value || "").trim();
    selectedTable = null;
    draftLines = [];
    saleCartLines = [];
    activeSaleDraftId = null;
    document.getElementById("activeTargetLabel").textContent = "Takeaway";
    document.getElementById("posGridTargetLabel").textContent = "Target: Takeaway";
    await persist();
    showNotice(`Switched branch to ${getBranchDisplayName(state.auth.activeBranchId)}`);
  });
}

// --- SALE PAGE EVENT HANDLERS ---
const saleBarcodeInputEl = document.getElementById("saleBarcodeInput");
function handleBarcodeScanSubmit() {
  const raw = String(saleBarcodeInputEl?.value || "").trim();
  if (!raw) return;
  const prod = findProductByBarcodeOrQuery(raw);
  if (!prod) {
    showNotice(`No product found for barcode/code "${raw}" in active branch`);
    saleBarcodeInputEl.select();
    return;
  }
  addProductToSaleCart(prod, 1);
  saleBarcodeInputEl.value = "";
  saleBarcodeInputEl.focus();
  showNotice(`Scanned: ${prod.name}`);
}

if (saleBarcodeInputEl) {
  saleBarcodeInputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleBarcodeScanSubmit();
    }
  });
}

const btnScanBarcodeAddEl = document.getElementById("btnScanBarcodeAdd");
if (btnScanBarcodeAddEl) {
  btnScanBarcodeAddEl.addEventListener("click", handleBarcodeScanSubmit);
}

const btnSaleDropdownAddEl = document.getElementById("btnSaleDropdownAdd");
if (btnSaleDropdownAddEl) {
  btnSaleDropdownAddEl.addEventListener("click", () => {
    const prodId = document.getElementById("saleProductSelect")?.value || "";
    const qty = Math.max(1, Number(document.getElementById("saleProductQty")?.value || 1));
    const prod = getScopedProducts().find((p) => String(p.id) === prodId);
    if (!prod) {
      showNotice("Select a product first");
      return;
    }
    addProductToSaleCart(prod, qty);
    const qtyEl = document.getElementById("saleProductQty");
    if (qtyEl) qtyEl.value = "1";
  });
}

const saleCustomerSelectEl = document.getElementById("saleCustomerSelect");
if (saleCustomerSelectEl) {
  saleCustomerSelectEl.addEventListener("change", () => {
    const nameEl = document.getElementById("saleCustomerName");
    if (nameEl && saleCustomerSelectEl.value) {
      nameEl.value = saleCustomerSelectEl.value;
    }
  });
}

const saleDiscountInputEl = document.getElementById("saleDiscountInput");
if (saleDiscountInputEl) {
  saleDiscountInputEl.addEventListener("input", renderSalePage);
}

const saleProductSearchEl = document.getElementById("saleProductSearch");
if (saleProductSearchEl) {
  saleProductSearchEl.addEventListener("input", renderSalePage);
}

const btnNewSaleCartEl = document.getElementById("btnNewSaleCart");
if (btnNewSaleCartEl) {
  btnNewSaleCartEl.addEventListener("click", resetSaleCart);
}

const btnSaveSaleDraftEl = document.getElementById("btnSaveSaleDraft");
if (btnSaveSaleDraftEl) {
  btnSaveSaleDraftEl.addEventListener("click", async () => {
    if (!saleCartLines.length) {
      showNotice("Add items before saving a draft");
      return;
    }
    const custName = (document.getElementById("saleCustomerName")?.value || "").trim() || "Walk-in";
    const payMethod = document.getElementById("salePaymentMethod")?.value || "Cash";
    const discount = Math.max(0, Number(document.getElementById("saleDiscountInput")?.value || 0));

    if (!Array.isArray(state.saleDrafts)) state.saleDrafts = [];
    if (activeSaleDraftId) {
      const idx = state.saleDrafts.findIndex((d) => d.id === activeSaleDraftId);
      if (idx >= 0) {
        state.saleDrafts[idx] = stampBranchFields({
          ...state.saleDrafts[idx],
          customerName: custName,
          paymentMethod: payMethod,
          discount,
          items: saleCartLines.map((l) => ({ ...l })),
          updatedAt: new Date().toISOString()
        });
      }
      showNotice(`Updated draft ${activeSaleDraftId}`);
    } else {
      const draftId = "DRF" + Date.now().toString().slice(-6);
      state.saleDrafts.push(
        stampBranchFields({
          id: draftId,
          customerName: custName,
          paymentMethod: payMethod,
          discount,
          items: saleCartLines.map((l) => ({ ...l })),
          createdAt: new Date().toISOString()
        })
      );
      showNotice(`Saved draft ${draftId}`);
    }

    resetSaleCart();
    await persist();
  });
}

const btnCompleteSaleBillEl = document.getElementById("btnCompleteSaleBill");
if (btnCompleteSaleBillEl) {
  btnCompleteSaleBillEl.addEventListener("click", async () => {
    if (state && state.appLock && state.appLock.locked) {
      applyLockScreenVisibility();
      return;
    }
    if (!saleCartLines.length) {
      showNotice("Add items to complete the sale");
      return;
    }
    const custName = (document.getElementById("saleCustomerName")?.value || "").trim() || "v";
    const payMethod = document.getElementById("salePaymentMethod")?.value || "Cash";
    const discount = Math.max(0, Number(document.getElementById("saleDiscountInput")?.value || 0));

    if (activeSaleDraftId) {
      state.saleDrafts = (state.saleDrafts || []).filter((d) => d.id !== activeSaleDraftId);
    }

    const linesCopy = saleCartLines.map((l) => ({ ...l }));
    resetSaleCart();
    await finalizeBill({
      lines: linesCopy,
      customerName: custName,
      paymentMethod: payMethod,
      discount,
      targetTable: null
    });
  });
}

// --- PRODUCT IMAGE & BARCODE IMAGE UPLOAD ---
prodImageFile.addEventListener("change", async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) {
    pendingProductImageBase64 = "";
    setProductImagePreview("");
    return;
  }
  try {
    const dataUrl = await compressImageFileToDataUrl(file, 256, 0.78);
    pendingProductImageBase64 = dataUrl;
    setProductImagePreview(dataUrl);
  } catch (err) {
    pendingProductImageBase64 = "";
    setProductImagePreview("");
    showNotice(err.message || "Failed to load product image");
  }
});

btnClearProdImage.addEventListener("click", () => {
  pendingProductImageBase64 = "";
  prodImageFile.value = "";
  setProductImagePreview("");
});

const prodBarcodeImageFileEl = document.getElementById("prodBarcodeImageFile");
if (prodBarcodeImageFileEl) {
  prodBarcodeImageFileEl.addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) {
      pendingBarcodeImageBase64 = "";
      setBarcodeImagePreview("");
      return;
    }
    try {
      const dataUrl = await compressImageFileToDataUrl(file, 480, 0.85);
      pendingBarcodeImageBase64 = dataUrl;
      setBarcodeImagePreview(dataUrl);
      const decoded = await decodeBarcodeFromDataUrl(dataUrl);
      const bcInput = document.getElementById("prodBarcode");
      if (decoded && bcInput) {
        bcInput.value = decoded;
        showNotice(`Barcode detected: ${decoded}`);
      } else {
        showNotice("Barcode image attached — enter or scan barcode digits if not auto-detected");
      }
    } catch (err) {
      pendingBarcodeImageBase64 = "";
      setBarcodeImagePreview("");
      showNotice(err.message || "Failed to load barcode image");
    }
  });
}

const btnClearBarcodeImageEl = document.getElementById("btnClearBarcodeImage");
if (btnClearBarcodeImageEl) {
  btnClearBarcodeImageEl.addEventListener("click", () => {
    pendingBarcodeImageBase64 = "";
    if (prodBarcodeImageFileEl) prodBarcodeImageFileEl.value = "";
    setBarcodeImagePreview("");
  });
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
  const loginRole = (document.getElementById("authLoginRole")?.value || "owner").toLowerCase();
  const username = (document.getElementById("authUsername")?.value || "").trim();
  const branchId = (document.getElementById("authBranchId")?.value || "").trim();
  const branchPassword = (document.getElementById("authBranchPassword")?.value || "").trim();

  if (loginRole === "branch" && !branchId) {
    authGateStatus.textContent = "Enter Assigned Branch ID for Branch login.";
    return;
  }

  authGateStatus.textContent = "Verifying workspace & pulling branches, products, customers, bills, tables & KOTs...";

  const res = await window.posApi.authorizeClient({
    clientId,
    accessKey,
    role: loginRole,
    username,
    branchId: loginRole === "branch" ? branchId : ""
  });
  authGateStatus.textContent = res.message;

  if (res.ok) {
    await reloadAndRefreshAll();

    if (loginRole === "branch") {
      const matchingUsers = (state.branchUsers || []).filter(
        (u) =>
          u.is_active !== false &&
          String(u.branch_id || "").trim().toLowerCase() === branchId.toLowerCase()
      );
      if (matchingUsers.length > 0) {
        const matchedUser = matchingUsers.find((u) => {
          const uMatch = !username || String(u.username || "").trim().toLowerCase() === username.toLowerCase();
          const expectedPass = String(u.password || u.access_key || "").trim();
          const pMatch = !expectedPass || expectedPass === branchPassword;
          return uMatch && pMatch;
        });
        if (!matchedUser) {
          await window.posApi.logoutClient();
          await reloadAndRefreshAll();
          authGateStatus.textContent = "Invalid branch username or password for this branch.";
          return;
        }
      }
      state.auth.role = "branch";
      state.auth.username = username;
      state.auth.assignedBranchId = branchId;
      state.auth.activeBranchId = branchId;
    } else {
      state.auth.role = "owner";
      state.auth.username = username;
      state.auth.assignedBranchId = "";
      const firstBranch = getClientBranches()[0];
      state.auth.activeBranchId = firstBranch
        ? String(firstBranch.branch_id || firstBranch.id || firstBranch.sync_id || "").trim()
        : "";
    }

    selectedTable = null;
    draftLines = [];
    saleCartLines = [];
    activeSaleDraftId = null;
    await persist();
    showTab("tab-sale");
    showNotice(res.message);
  }
});

btnLogoutClient.addEventListener("click", async () => {
  await window.posApi.logoutClient();
  await reloadAndRefreshAll();
  authClientId.value = "";
  authAccessKey.value = "";
  const uEl = document.getElementById("authUsername");
  const bEl = document.getElementById("authBranchId");
  const bpEl = document.getElementById("authBranchPassword");
  if (uEl) uEl.value = "";
  if (bEl) bEl.value = "";
  if (bpEl) bpEl.value = "";
  authGateStatus.textContent = "";
  renderAll();
});

// --- OWNER BRANCH & BRANCH USER ADMIN HANDLERS ---
const btnCreateBranchEl = document.getElementById("btnCreateBranch");
if (btnCreateBranchEl) {
  btnCreateBranchEl.addEventListener("click", async () => {
    if (getUserRole() !== "owner") return;
    const rawId = (document.getElementById("newBranchId")?.value || "").trim();
    const rawName = (document.getElementById("newBranchName")?.value || "").trim();
    if (!rawId || !rawName) {
      showNotice("Enter both Branch ID and Branch Name");
      return;
    }
    const cid = getClientId();
    const exists = (state.branches || []).some(
      (b) => String(b.branch_id || "").trim().toLowerCase() === rawId.toLowerCase()
    );
    const branchObj = {
      id: rawId,
      sync_id: `br-${rawId.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      client_id: cid,
      branch_id: rawId,
      branch_name: rawName,
      is_active: true
    };
    if (exists) {
      state.branches = state.branches.map((b) =>
        String(b.branch_id || "").trim().toLowerCase() === rawId.toLowerCase() ? { ...b, ...branchObj } : b
      );
    } else {
      state.branches.push(branchObj);
    }
    if (!state.auth.activeBranchId) {
      state.auth.activeBranchId = rawId;
    }
    enqueueSync("branch", branchObj);
    document.getElementById("newBranchId").value = "";
    document.getElementById("newBranchName").value = "";
    await persist();
    showNotice(`Saved branch ${rawName} (${rawId})`);
  });
}

const btnCreateBranchUserEl = document.getElementById("btnCreateBranchUser");
if (btnCreateBranchUserEl) {
  btnCreateBranchUserEl.addEventListener("click", async () => {
    if (getUserRole() !== "owner") return;
    const targetBid = (document.getElementById("newBranchUserBranchId")?.value || "").trim();
    const uname = (document.getElementById("newBranchUsername")?.value || "").trim();
    const pass = (document.getElementById("newBranchPassword")?.value || "").trim();
    if (!targetBid || !uname || !pass) {
      showNotice("Select branch and enter username & password");
      return;
    }
    const cid = getClientId();
    const userObj = {
      id: `bu_${targetBid}_${uname}`,
      sync_id: `bu-${targetBid.toLowerCase()}-${uname.toLowerCase()}`.replace(/[^a-z0-9-]+/g, "-"),
      client_id: cid,
      branch_id: targetBid,
      username: uname,
      password: pass,
      role: "branch",
      is_active: true
    };
    if (!Array.isArray(state.branchUsers)) state.branchUsers = [];
    const idx = state.branchUsers.findIndex(
      (u) =>
        String(u.branch_id || "").trim().toLowerCase() === targetBid.toLowerCase() &&
        String(u.username || "").trim().toLowerCase() === uname.toLowerCase()
    );
    if (idx >= 0) state.branchUsers[idx] = userObj;
    else state.branchUsers.push(userObj);

    enqueueSync("branch_user", userObj);
    document.getElementById("newBranchUsername").value = "";
    document.getElementById("newBranchPassword").value = "";
    await persist();
    showNotice(`Saved credentials for ${uname} (${targetBid})`);
  });
}

btnSelectTakeaway.addEventListener("click", selectTakeaway);

btnAddTable.addEventListener("click", async () => {
  const name = prompt("Enter new table name:");
  if (!name || !name.trim()) return;
  const cleanName = name.trim();
  const syncId = `tbl-${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${Date.now().toString().slice(-5)}`;
  const tbl = stampBranchFields({
    sync_id: syncId,
    table_name: cleanName,
    status: "EMPTY",
    active_kot_sync_id: ""
  });
  state.tables.push(tbl);
  enqueueSync("table", tbl);
  await persist();
  showNotice(`Added ${cleanName} — Tables & Report updated`);
});

btnQuickAddItem.addEventListener("click", () => {
  const scopedProducts = getScopedProducts();
  const prod = scopedProducts[Number(quickBillProduct.value)];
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
    kot = stampBranchFields({
      sync_id: `kot-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      table_sync_id: tableSyncId,
      table_name: tableName,
      status: "ACTIVE",
      items: [],
      created_at: new Date().toISOString()
    });
    state.kots.unshift(kot);
  } else {
    stampBranchFields(kot);
  }

  for (const item of draftLines) {
    const existing = kot.items.find((x) => x.name === item.name && Number(x.price) === Number(item.price));
    if (existing) existing.qty = Number(existing.qty) + Number(item.qty);
    else kot.items.push({ ...item });
  }

  if (selectedTable) {
    selectedTable.status = "ACTIVE";
    selectedTable.active_kot_sync_id = kot.sync_id;
    stampBranchFields(selectedTable);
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
  const linesCopy = draftLines.map((l) => ({ ...l }));
  const custName = (billCustomerName.value || "v").trim() || "v";
  const payMethod = billPaymentMethod.value || "Cash";
  const disc = Math.max(0, Number(billDiscount.value || 0));
  const tblRef = selectedTable;

  draftLines = [];
  billDiscount.value = "0";
  selectedTable = null;
  document.getElementById("activeTargetLabel").textContent = "Takeaway";

  await finalizeBill({
    lines: linesCopy,
    customerName: custName,
    paymentMethod: payMethod,
    discount: disc,
    targetTable: tblRef
  });
});

btnPrintFromBox.addEventListener("click", async () => {
  if (!latestReceiptPayload) {
    showNotice("Generate a bill first to print");
    return;
  }
  await triggerPrint(latestReceiptPayload);
});

function getSelectedReceiptPayload() {
  const scopedSales = getScopedSales();
  const sale =
    scopedSales.find((s) => s.id === receiptSaleSelect.value) || scopedSales[scopedSales.length - 1];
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
  const barcodeVal = (document.getElementById("prodBarcode")?.value || "").trim();
  const prod = stampBranchFields({
    id: "P" + Date.now(),
    sync_id: `prod-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    barcode: barcodeVal,
    sku: prodSku.value.trim() || "SKU",
    name,
    purchasePrice: Number(prodBuy.value || 0),
    salePrice: Number(prodSell.value || 0),
    stock: Number(prodStock.value || 0),
    image_base64: pendingProductImageBase64 || "",
    barcode_image_base64: pendingBarcodeImageBase64 || ""
  });
  state.products.push(prod);
  enqueueSync("product", prod);
  prodName.value = prodSku.value = prodBuy.value = prodSell.value = prodStock.value = "";
  const bcEl = document.getElementById("prodBarcode");
  if (bcEl) bcEl.value = "";
  prodImageFile.value = "";
  if (prodBarcodeImageFileEl) prodBarcodeImageFileEl.value = "";
  pendingProductImageBase64 = "";
  pendingBarcodeImageBase64 = "";
  setProductImagePreview("");
  setBarcodeImagePreview("");
  await persist();
  showNotice(`Added ${prod.name} to ${getBranchDisplayName(prod.branch_id)}`);
});

btnAddCustomer.addEventListener("click", async () => {
  const name = custName.value.trim();
  if (!name) return;
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "cust";
  const nowIso = new Date().toISOString();
  const cust = {
    id: "C" + Date.now(),
    sync_id: `cust-${slug}-${Date.now().toString().slice(-5)}`,
    client_id: getClientId(),
    name,
    phone: custPhone.value.trim(),
    address: custAddress.value.trim(),
    notes: "",
    created_at: nowIso
  };
  state.customers.push(cust);
  enqueueSync("customer", cust);
  custName.value = custPhone.value = custAddress.value = "";
  await persist();
  showNotice(`Added customer ${cust.name} — Queued for sync`);
});

btnCreatePurchase.addEventListener("click", async () => {
  const scopedProducts = getScopedProducts();
  const prod = scopedProducts.find((p) => p.id === purchProduct.value);
  const qty = Number(purchQty.value || 0);
  if (!prod || qty <= 0) return;
  prod.stock = Number(prod.stock || 0) + qty;
  const purch = stampBranchFields({
    id: "PUR" + Date.now(),
    sync_id: `purch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    supplier: purchSupplier.value.trim() || "General Supplier",
    productName: prod.name,
    qty,
    total: Number(prod.purchasePrice || 0) * qty,
    date: new Date().toISOString().slice(0, 10)
  });
  state.purchases.push(purch);
  enqueueSync("product", prod);
  enqueueSync("purchase", purch);
  purchSupplier.value = purchQty.value = "";
  await persist();
  showNotice("Purchase recorded — Stock, Purchase Return & Report updated");
});

btnAddPurchaseReturn.addEventListener("click", async () => {
  const purch = getScopedPurchases().find((p) => p.id === prPurchaseSelect.value);
  const qty = Number(prQty.value || 0);
  if (!purch || qty <= 0) return;
  const prod = getScopedProducts().find((p) => p.name === purch.productName);
  if (prod) {
    prod.stock = Math.max(0, Number(prod.stock || 0) - qty);
    enqueueSync("product", prod);
  }
  const pr = stampBranchFields({
    id: "PR" + Date.now(),
    sync_id: `pr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    purchaseId: purch.id,
    qty,
    date: new Date().toISOString().slice(0, 10)
  });
  state.purchaseReturns.push(pr);
  enqueueSync("purchase_return", pr);
  prQty.value = "";
  await persist();
  showNotice("Purchase return recorded — Stock & Report updated");
});

btnAddExpense.addEventListener("click", async () => {
  const title = expTitle.value.trim();
  const amount = Number(expAmount.value || 0);
  if (!title || amount <= 0) return;
  const exp = stampBranchFields({
    id: "E" + Date.now(),
    sync_id: `exp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    title,
    category: expCategory.value.trim() || "General",
    amount,
    date: new Date().toISOString().slice(0, 10)
  });
  state.expenses.push(exp);
  enqueueSync("expense", exp);
  expTitle.value = expCategory.value = expAmount.value = "";
  await persist();
  showNotice("Expense added — Report updated");
});

btnAddSaleReturn.addEventListener("click", async () => {
  const sale = getScopedSales().find((s) => s.id === srSaleSelect.value);
  const refundAmount = Number(srAmount.value || 0);
  if (!sale || refundAmount <= 0) return;
  const sr = stampBranchFields({
    id: "SR" + Date.now(),
    sync_id: `sr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    saleId: sale.id,
    receiptNo: sale.receiptNo,
    refundAmount,
    date: new Date().toISOString().slice(0, 10)
  });
  state.saleReturns.push(sr);
  enqueueSync("sale_return", sr);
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
  showNotice("Synced Branches, Branch Users, Products, Customers, Bills/Receipts, Tables & KOTs");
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
