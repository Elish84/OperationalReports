// public/js/dashboard.js (v6)
import { db, functions } from "./firebase-init.js";
import { initGlobalAuthUI, watchAuth, waitForAuthReady } from "./auth.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/9.22.2/firebase-functions.js";
import {
  collection,
  getDocs,
  query,
  orderBy,
  limit,
  startAfter,
  where,
  Timestamp,
} from "https://www.gstatic.com/firebasejs/9.22.2/firebase-firestore.js";
import { fetchLists, populateSelect } from "./lists.js";

const el = (id) => document.getElementById(id);
const dashStatus = el("dashStatus");
const loginStatus = el("loginStatus");
const daysSelect = el("daysBack");
const customRange = el("customDateRange");
const dateFrom = el("dateFrom");
const dateTo = el("dateTo");
const waTextEl = el("waText");
const typeFilterEl = el("typeFilter");

Chart.defaults.color = "rgba(255,255,255,0.92)";
Chart.defaults.font.family = "system-ui, -apple-system, Segoe UI, Roboto, Arial";
Chart.defaults.font.size = 13;

let SECTORS = ["אלון מורה", "איתמר", "ברכה", "לב השומרון"]; // Default until loaded
const OTHER_LABEL = "מפקדים";
const OFFENSIVE_TYPE = "סיכום פעילות התקפית ⚔️";
const DRONE_TYPE = "סיכום פעילות רחפן 🚁";
const charts = new Map();
let lastAgg = null;
let lastRangeLabel = "";
let globalLists = null;

const val = (id, defaultVal = "") => el(id)?.value || defaultVal;

function isoDate(d) { const pad = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function toDateMaybe(ts) { if (!ts) return null; if (typeof ts?.toDate === "function") return ts.toDate(); if (typeof ts === "string") { const d = new Date(ts); return isNaN(d.getTime()) ? null : d; } return null; }
function getEventDate(d) { return toDateMaybe(d?.eventAt) || toDateMaybe(d?.createdAt); }
function normalizeRole(v) { return String(v || "").trim().replace(/[״“”]/g, '"'); }
function normalizeType(v) { return String(v || '').replace(' ⚔️', '').replace(' 🚁', '').trim(); }
function readRole(data) { return normalizeRole(data?.role || data?.meta?.role); }
function readSector(data) { return String(data?.sector || data?.meta?.sector || "").trim(); }

initGlobalAuthUI(false);

watchAuth(async (u) => {
  const isRealAdmin = u && !u.isAnonymous;
  if (loginStatus) loginStatus.textContent = isRealAdmin ? `✅ מחובר: ${u.email}` : "🔒 לא מחובר (מצב צפייה)";
  if (isRealAdmin) {
    dashStatus.innerHTML = '✅ מחובר. בחר טווח ולחץ על <b>טען נתונים</b>';
  }
});

function isMobileDevice() {
  return window.innerWidth < 768 || /Android|iPhone|iPad|iPod|Mobi/i.test(navigator.userAgent);
}

// Extract only the minimal fields needed for dashboard aggregation so we don't keep
// large text fields or 768-float AI embedding vectors in mobile RAM.
function toLightRecord(raw) {
  return {
    eventDate: getEventDate(raw),
    sector: readSector(raw),
    deployment: raw?.meta?.deployment || raw?.operationalEmployment || "",
    observationsIntegration: raw?.observationsIntegration || "",
    type: raw?.type || "לא ידוע",
    role: readRole(raw)
  };
}

const getDashboardRecordsFn = httpsCallable(functions, "getDashboardRecords");
let serverSideFetchBroken = false;

// Preferred path: a Cloud Function that reads the records with the Admin SDK and returns
// ONLY the 6 light fields we chart (select()). The huge embedding vectors never reach the
// phone, so even thousands of records are a few hundred KB.
async function fetchViaFunction(fromDate) {
  const res = await getDashboardRecordsFn({ sinceMs: fromDate ? fromDate.getTime() : null });
  const rows = res?.data?.records || [];
  return rows.map((r) => ({
    eventDate: r.eventMs ? new Date(r.eventMs) : null,
    sector: String(r.sector || "").trim(),
    deployment: r.deployment || "",
    observationsIntegration: r.observationsIntegration || "",
    type: r.type || "לא ידוע",
    role: normalizeRole(r.role)
  }));
}

// Fallback path (function not deployed yet / failed): page through Firestore directly in
// small batches. Slower and heavier, because the SDK downloads the full documents.
async function fetchViaFirestore(fromDate, maxDocs) {
  const all = [];
  let cursor = null;
  const sinceTs = fromDate ? Timestamp.fromDate(fromDate) : null;
  const batchSize = isMobileDevice() ? 100 : 300;

  while (all.length < maxDocs) {
    const qParts = [collection(db, "reviews"), orderBy("createdAt", "desc"), limit(batchSize)];
    if (sinceTs) qParts.push(where("createdAt", ">=", sinceTs));
    if (cursor) qParts.push(startAfter(cursor));

    const snap = await getDocs(query(...qParts));
    const n = snap.docs.length;
    for (let i = 0; i < n; i++) all.push(toLightRecord(snap.docs[i].data()));
    cursor = n ? snap.docs[n - 1] : null;

    if (dashStatus && all.length > 0) dashStatus.textContent = `טוען רשומות (${all.length})...`;
    if (n < batchSize) break;

    // Let the garbage collector reclaim the previous batch before pulling the next one
    await new Promise((r) => setTimeout(r, isMobileDevice() ? 60 : 15));
  }
  return all;
}

async function fetchAllReviews(fromDate = null, maxDocs = 5000) {
  if (!serverSideFetchBroken) {
    try {
      if (dashStatus) dashStatus.textContent = "טוען רשומות...";
      return await fetchViaFunction(fromDate);
    } catch (err) {
      console.warn("[Dashboard] Server-side fetch unavailable, falling back to Firestore paging:", err?.code || err?.message || err);
      serverSideFetchBroken = true;
    }
  }
  return fetchViaFirestore(fromDate, maxDocs);
}

function aggregate(lightDocs, { fromDate, toDateEnd, typeFilter, obsFilter, deploymentFilter }) {
  const bySector = {}; SECTORS.forEach((s) => { bySector[s] = { byType: {}, totals: { tzmm: 0, other: 0 } }; });
  const typesSet = new Set(); let kept = 0;
  for (const item of lightDocs) {
    const ev = item.eventDate; if (!ev) continue; if (fromDate && ev < fromDate) continue; if (toDateEnd && ev > toDateEnd) continue;
    const sector = item.sector; if (!SECTORS.includes(sector)) continue;
    if (deploymentFilter && item.deployment !== deploymentFilter) continue;
    if (obsFilter === 'כל התצפיות') {
      if (!item.observationsIntegration || item.observationsIntegration === 'ללא') continue;
    } else if (obsFilter && item.observationsIntegration !== obsFilter) continue;
    const rawType = item.type || "לא ידוע";
    let type = rawType;
    if (normalizeType(rawType) === normalizeType(OFFENSIVE_TYPE)) type = OFFENSIVE_TYPE;
    else if (normalizeType(rawType) === normalizeType(DRONE_TYPE)) type = DRONE_TYPE;
    if (typeFilter && normalizeType(type) !== normalizeType(typeFilter)) continue;
    const isTzmm = item.role === 'צמ"מ' || item.role === 'צמ״מ';
    const bucket = bySector[sector]; typesSet.add(type);
    if (!bucket.byType[type]) bucket.byType[type] = { tzmm: 0, other: 0 };
    if (isTzmm) { bucket.byType[type].tzmm++; bucket.totals.tzmm++; } else { bucket.byType[type].other++; bucket.totals.other++; }
    kept++;
  }
  return { bySector, types: [...typesSet].sort(), kept };
}

// Owl Tactical color palette
const COLOR_TZMM = "#34d399";       // Emerald
const COLOR_TZMM_HOVER = "#10b981";
const COLOR_CMD = "#38bdf8";        // Sky-Cyan
const COLOR_CMD_HOVER = "#0ea5e9";
const GRID_COLOR = "rgba(255,255,255,0.07)";
const TICK_COLOR = "rgba(226,232,240,0.88)";

const TYPE_STYLE = {
  "ביקורת קצה מבצעי":      { short: "ביקורת קצה",     color: "#38bdf8" },
  "תרגול משימה":           { short: "תרגול משימה",    color: "#34d399" },
  "תרגיל מסגרתי אורגני":   { short: "תרגיל אורגני",   color: "#818cf8" },
  "תרגיל משולב כוחות":     { short: "תרגיל משולב",    color: "#fbbf24" },
  "סיכום פעילות התקפית":   { short: "פעילות התקפית",  color: "#fb7185" },
  "סיכום פעילות רחפן":     { short: "פעילות רחפן",    color: "#2dd4bf" },
  "ביקורת חמ״ל":           { short: "ביקורת חמ״ל",    color: "#c084fc" },
};
const FALLBACK_COLORS = ["#38bdf8", "#34d399", "#fbbf24", "#818cf8", "#fb7185", "#2dd4bf", "#c084fc"];

function getTypeShortLabel(type) {
  const norm = normalizeType(type);
  return TYPE_STYLE[norm]?.short || norm;
}

function getTypeColor(type, fallbackIdx = 0) {
  const norm = normalizeType(type);
  return TYPE_STYLE[norm]?.color || FALLBACK_COLORS[fallbackIdx % FALLBACK_COLORS.length];
}

function renderKPIs(agg, rangeLabel) {
  const row = el("kpiRow");
  if (!row) return;
  let totalTzmm = 0, totalCmd = 0;
  let topSector = "—", topCount = 0;

  for (const s of SECTORS) {
    const sec = agg.bySector[s];
    if (!sec) continue;
    totalTzmm += sec.totals.tzmm;
    totalCmd += sec.totals.other;
    const sum = sec.totals.tzmm + sec.totals.other;
    if (sum > topCount) {
      topCount = sum;
      topSector = s;
    }
  }
  const grandTotal = totalTzmm + totalCmd;
  const pct = (n) => grandTotal > 0 ? `${Math.round((n / grandTotal) * 100)}% מהסה״כ` : "0%";

  el("kpiTotal").textContent = grandTotal.toLocaleString("he-IL");
  el("kpiRange").textContent = rangeLabel || "";
  el("kpiTzmm").textContent = totalTzmm.toLocaleString("he-IL");
  el("kpiTzmmPct").textContent = pct(totalTzmm);
  el("kpiCmd").textContent = totalCmd.toLocaleString("he-IL");
  el("kpiCmdPct").textContent = pct(totalCmd);
  el("kpiTopSector").textContent = topCount > 0 ? topSector : "—";
  el("kpiTopSectorCount").textContent = topCount > 0 ? `${topCount} דוחות` : "אין נתונים";
  row.classList.remove("hidden");
}

function renderChartForSector(canvasId, labels, countsByType) {
  const ctx = document.getElementById(canvasId); if (!ctx) return; charts.get(canvasId)?.destroy();
  const mobile = isMobileDevice();
  const shortLabels = labels.map(getTypeShortLabel);

  const chart = new Chart(ctx, {
    type: "bar",
    data: {
      labels: shortLabels,
      datasets: [
        {
          label: 'צמ״מ',
          data: labels.map((t) => countsByType[t]?.tzmm || 0),
          backgroundColor: COLOR_TZMM,
          hoverBackgroundColor: COLOR_TZMM_HOVER,
          borderRadius: 6,
          borderSkipped: false,
          maxBarThickness: 22,
          stack: "s"
        },
        {
          label: OTHER_LABEL,
          data: labels.map((t) => countsByType[t]?.other || 0),
          backgroundColor: COLOR_CMD,
          hoverBackgroundColor: COLOR_CMD_HOVER,
          borderRadius: 6,
          borderSkipped: false,
          maxBarThickness: 22,
          stack: "s"
        }
      ]
    },
    options: {
      indexAxis: "y",
      responsive: true,
      maintainAspectRatio: false,
      devicePixelRatio: mobile ? Math.min(window.devicePixelRatio || 1, 1.5) : undefined,
      animation: mobile ? false : { duration: 450 },
      scales: {
        x: {
          stacked: true,
          beginAtZero: true,
          grid: { color: GRID_COLOR },
          border: { display: false },
          ticks: { precision: 0, color: TICK_COLOR, font: { size: 11 } }
        },
        y: {
          stacked: true,
          grid: { display: false },
          border: { display: false },
          ticks: { color: TICK_COLOR, font: { size: mobile ? 11 : 12, weight: "600" } }
        }
      },
      plugins: {
        legend: { display: false }, // Single shared legend is rendered above the sector grid
        tooltip: {
          rtl: true,
          backgroundColor: "rgba(11,18,32,0.95)",
          borderColor: "rgba(255,255,255,0.12)",
          borderWidth: 1,
          padding: 10,
          callbacks: {
            title: (items) => {
              const idx = items[0]?.dataIndex ?? 0;
              return labels[idx] || "";
            }
          }
        }
      }
    },
  });
  charts.set(canvasId, chart);
}

function renderCommandersBySectorChart(agg) {
  const canvasId = 'chart_commanders_by_sector';
  const ctx = document.getElementById(canvasId);
  if (!ctx) return;
  charts.get(canvasId)?.destroy();

  const labels = SECTORS;
  // Only show types that actually have commander reports, keeping the legend clean & minimal
  const activeTypes = agg.types.filter((type) =>
    labels.some((sector) => (agg.bySector[sector]?.byType?.[type]?.other || 0) > 0)
  );
  const types = activeTypes.length ? activeTypes : ['אין נתונים'];

  const datasets = types.map((type, idx) => ({
    label: getTypeShortLabel(type),
    fullType: type,
    data: labels.map((sector) => agg.bySector[sector]?.byType?.[type]?.other || 0),
    backgroundColor: type === 'אין נתונים' ? 'rgba(148,163,184,0.3)' : getTypeColor(type, idx),
    borderRadius: 6,
    borderSkipped: false,
    maxBarThickness: 44,
    stack: 'commanders'
  }));

  const mobile = isMobileDevice();
  const chart = new Chart(ctx, {
    type: 'bar',
    data: { labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      devicePixelRatio: mobile ? Math.min(window.devicePixelRatio || 1, 1.5) : undefined,
      animation: mobile ? false : { duration: 450 },
      scales: {
        x: {
          stacked: true,
          grid: { display: false },
          border: { display: false },
          ticks: { color: TICK_COLOR, font: { size: mobile ? 11 : 12, weight: "600" } }
        },
        y: {
          stacked: true,
          beginAtZero: true,
          grid: { color: GRID_COLOR },
          border: { display: false },
          ticks: { precision: 0, color: TICK_COLOR, font: { size: 11 } }
        }
      },
      plugins: {
        legend: {
          position: 'bottom',
          rtl: true,
          labels: {
            usePointStyle: true,
            pointStyle: 'circle',
            boxWidth: 8,
            boxHeight: 8,
            padding: mobile ? 10 : 14,
            color: TICK_COLOR,
            font: { size: mobile ? 11 : 12 }
          }
        },
        tooltip: {
          rtl: true,
          backgroundColor: "rgba(11,18,32,0.95)",
          borderColor: "rgba(255,255,255,0.12)",
          borderWidth: 1,
          padding: 10,
          callbacks: {
            label: (item) => {
              const name = item.dataset.fullType || item.dataset.label;
              return ` ${name}: ${item.parsed.y}`;
            }
          }
        }
      }
    }
  });
  charts.set(canvasId, chart);
}

function buildWhatsappText(agg, rangeLabel) {
  let totalTzmm = 0, totalOther = 0; const lines = [];
  for (const sector of SECTORS) { const sec = agg.bySector[sector]; totalTzmm += sec.totals.tzmm; totalOther += sec.totals.other; }
  lines.push(`📊 סטאטוס ביקורות/תרגילים`, `🗓️ ${rangeLabel}`, `🦉 ${totalTzmm} | 🪖 ${totalOther}  (סה"כ ${totalTzmm + totalOther})`, typeFilterEl?.value === OFFENSIVE_TYPE ? "⚔️ סינון: פעילות התקפית בלבד" : "", "");
  for (const sector of SECTORS) {
    const sec = agg.bySector[sector]; const tot = sec.totals.tzmm + sec.totals.other; if (!tot) continue;
    lines.push(`📍 *${sector}* — 🦉${sec.totals.tzmm} | 🪖${sec.totals.other} (${tot})`);
    for (const t of agg.types) { const c = sec.byType[t]; if (!c) continue; const tt = c.tzmm + c.other; if (!tt) continue; lines.push(`   • ${t}: 🦉${c.tzmm} | 🪖${c.other} (${tt})`); }
    lines.push("");
  }
  return lines.join("\n").trim();
}

function getDateRange() {
  const today = new Date();
  const mode = daysSelect?.value || '30';
  let fromDate = null, toDateEnd = null, label = '';
  if (mode === 'custom') {
    fromDate = dateFrom?.value ? new Date(`${dateFrom.value}T00:00:00`) : null;
    toDateEnd = dateTo?.value ? new Date(`${dateTo.value}T23:59:59`) : new Date();
    label = `${dateFrom?.value || 'התחלה'} עד ${dateTo?.value || isoDate(today)}`;
  } else {
    const days = Number(mode || 30);
    fromDate = new Date(Date.now() - days * 86400000);
    toDateEnd = new Date();
    label = `${days} ימים אחרונים`;
  }
  return { fromDate, toDateEnd, label };
}

function renderTable(agg) {
  const lines = [];
  for (const sector of SECTORS) {
    const sec = agg.bySector[sector];
    lines.push(`${sector}: צמ״מ ${sec.totals.tzmm} | מפקדים ${sec.totals.other} | סה"כ ${sec.totals.tzmm + sec.totals.other}`);
    for (const t of agg.types) {
      const c = sec.byType[t]; if (!c) continue;
      lines.push(`  - ${t}: צמ״מ ${c.tzmm} | מפקדים ${c.other} | סה"כ ${c.tzmm + c.other}`);
    }
    lines.push('');
  }
  el('table').textContent = lines.join('\n').trim();
}

// The "active" deployment for this user: the active deployment this device reports on
// (saved device profile) if there is one, otherwise the first deployment marked active.
function pickDefaultDeployment(lists) {
  const deps = (lists?.deployments || []).map(d => typeof d === 'object' ? d : { name: d, active: true });
  const active = deps.filter(d => d.active && d.name);
  if (!active.length) return "";
  try {
    const devId = localStorage.getItem("8109_device_id");
    const prof = devId ? JSON.parse(localStorage.getItem("8109_device_profile_" + devId) || "null") : null;
    if (prof?.deployment && active.some(d => d.name === prof.deployment)) return prof.deployment;
  } catch (_) {}
  return active[0].name;
}

async function initDashboard() {
  try {
    if (!globalLists) {
      console.log("[Dashboard] Initializing filters...");
      globalLists = await fetchLists();
      console.log("[Dashboard] Lists loaded:", globalLists);
      
      const deploymentOptions = (globalLists.deployments || []).map(d => typeof d === 'object' ? d.name : d);
      populateSelect("deploymentFilter", deploymentOptions, val("deploymentFilter"), "הכל");

      // Default the deployment filter to the user's active deployment (can still be changed)
      if (!val("deploymentFilter")) {
        const defaultDep = pickDefaultDeployment(globalLists);
        if (defaultDep && deploymentOptions.includes(defaultDep)) {
          const depSel = el("deploymentFilter");
          if (depSel) depSel.value = defaultDep;
        }
      }
      
      updateDashboardSectors(); // Set initial SECTORS
      
      populateSelect("obsFilter", globalLists.observations, val("obsFilter"), "הכל", { value: "כל התצפיות", text: "כל התצפיות" });
    }
  } catch (e) {
    console.error("Dashboard Init Error:", e);
  }
}

function updateDashboardSectors() {
  if (!globalLists) return;
  const depName = val("deploymentFilter");
  const depObj = (globalLists.deployments || []).find(d => (typeof d === 'object' ? d.name : d) === depName);
  
  if (depObj && typeof depObj === 'object' && Array.isArray(depObj.sectors)) {
    const valid = depObj.sectors.filter(s => s && s.trim() !== "");
    if (valid.length > 0) {
      SECTORS = valid;
      return;
    }
  }
  // Fallback to all sectors from list or default
  if (globalLists.sectors && globalLists.sectors.length > 0) {
    SECTORS = globalLists.sectors;
  }
}

let cachedLightDocs = null;
let cachedFetchKey = "";

async function loadDashboard() {
  try {
    dashStatus.textContent = 'טוען...';
    await waitForAuthReady();
    await initDashboard();
    
    const { fromDate, toDateEnd, label } = getDateRange();
    const fetchKey = fromDate ? String(fromDate.getTime()) : "all";
    
    let lightDocs;
    if (cachedLightDocs && cachedFetchKey === fetchKey) {
      lightDocs = cachedLightDocs;
    } else {
      // 60s Timeout for initial fetch
      let timerId;
      const timeout = new Promise((_, rej) => {
        timerId = setTimeout(() => rej(new Error("Timeout (60s)")), 60000);
      });
      try {
        lightDocs = await Promise.race([fetchAllReviews(fromDate), timeout]);
        cachedLightDocs = lightDocs;
        cachedFetchKey = fetchKey;
      } finally {
        clearTimeout(timerId);
      }
    }

    const obsFilterEl = document.getElementById("obsFilter");
    const deploymentFilterEl = document.getElementById("deploymentFilter");
    
    dashStatus.textContent = 'מנתח נתונים...';
    const agg = aggregate(lightDocs, { 
      fromDate, 
      toDateEnd, 
      typeFilter: typeFilterEl?.value || '', 
      obsFilter: obsFilterEl?.value || '',
      deploymentFilter: deploymentFilterEl?.value || ''
    });
    lastAgg = agg; lastRangeLabel = label;
    const labels = agg.types.length ? agg.types : ['אין נתונים'];
    
    // Destroy existing sector charts BEFORE clearing DOM to release GPU/Canvas memory on mobile
    try {
      for (const [key, ch] of charts.entries()) {
        if (key.startsWith("chart_sector_")) {
          ch.destroy();
          charts.delete(key);
        }
      }

      const container = el("sectorChartsContainer");
      const chartHeight = Math.max(190, labels.length * 40 + 44);
      if (container) {
        container.innerHTML = "";
        SECTORS.forEach((s, i) => {
          const secTotals = agg.bySector[s]?.totals || { tzmm: 0, other: 0 };
          const secSum = secTotals.tzmm + secTotals.other;
          const card = document.createElement("div");
          card.className = "card";
          card.innerHTML = `
            <div class="sector-card-head">
              <h3>${s}</h3>
              <div class="sector-pills">
                <span class="sector-pill tzmm">צמ״מ ${secTotals.tzmm}</span>
                <span class="sector-pill cmd">מפקדים ${secTotals.other}</span>
                <span class="sector-pill">סה״כ ${secSum}</span>
              </div>
            </div>
            <div class="chartWrap" style="height:${chartHeight}px"><canvas id="chart_sector_${i}"></canvas></div>`;
          container.appendChild(card);
        });
      }
      
      // Render KPI summary cards, commanders chart, and counts table
      renderKPIs(agg, label);
      renderCommandersBySectorChart(agg);
      renderTable(agg);

      // Sequential render for sector charts so mobile GPU isn't overwhelmed
      for (let i = 0; i < SECTORS.length; i++) {
        const s = SECTORS[i];
        await new Promise(resolve => setTimeout(resolve, 40));
        renderChartForSector(`chart_sector_${i}`, labels, agg.bySector[s].byType);
      }
    } catch (chartErr) {
      console.error("Chart Rendering Error:", chartErr);
    }
    
    dashStatus.textContent = `✅ נטען ${agg.kept} רשומות (${label})`;
  } catch (e) {
    console.error("Dashboard Load Error:", e);
    const retryIcon = '<button class="primary" onclick="window.location.reload()" style="padding:4px 8px;font-size:12px;margin-top:5px">נסה שוב 🔃</button>';
    dashStatus.innerHTML = `❌ שגיאה בטעינה: <br><small>${e.message || e}</small><br>${retryIcon}`;
  }
}

function toggleCustomRange() { customRange?.classList.toggle('hidden', daysSelect?.value !== 'custom'); }
daysSelect?.addEventListener('change', toggleCustomRange); toggleCustomRange();
el('deploymentFilter')?.addEventListener('change', () => {
  updateDashboardSectors();
  // Optionally auto-reload, but usually users click 'Load'
});
el('loadBtn')?.addEventListener('click', loadDashboard);
el('waExportBtn')?.addEventListener('click', async () => { if (!lastAgg) return; const txt = buildWhatsappText(lastAgg, lastRangeLabel || 'טווח נבחר'); waTextEl.value = txt; try { await navigator.clipboard.writeText(txt); } catch {} dashStatus.textContent = '📋 הועתק לוואטסאפ'; const link='https://wa.me/?text='+encodeURIComponent(txt); el('openWaLink').href = link; });
el('copyWaBtn')?.addEventListener('click', async ()=>{ try { await navigator.clipboard.writeText(waTextEl.value || ''); dashStatus.textContent='📋 הטקסט הועתק'; } catch (e) { console.error(e); } });

initDashboard();
