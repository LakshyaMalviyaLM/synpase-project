import {readRequests} from "./csv.js";
import {
  PRIORITY_BANDS,
  boroughMetrics,
  buildComparisonLimits,
  buildInvestigationContext,
  buildShiftReport,
  byAgencyBacklog,
  daily,
  distinct,
  meanElapsed,
  medianElapsed,
  prepare,
  priorityBand,
  priorityQueue,
  sampleWindow,
  simulateDecisionStrategies,
  snapshotTimestamp,
} from "./counts.js";
import {boroughChart, dayChart} from "./charts.js";
import {generateShiftReportPdf} from "./pdf.js";

const byId = id => document.getElementById(id);
const numbers = new Intl.NumberFormat("en-US");
const pageSize = 12;
const queuePreviewLimit = 12;
const borough = byId("borough");
const problem = byId("problem");
const upload = byId("upload");
let requests = [];
let loadedSourceTitle = "";
let currentPage = 0;
let loadVersion = 0;
let sortField = "createdStamp";
let sortDirection = -1;
let boroughMetricMode = "volume";
let selectedDay = "";
let selectedAnomaly = "";
let showAllQueue = false;
let highlightedRecord = null;
let currentReportSummary = "";
let currentReportData = null;
let currentReportPayload = null;
let currentAiState = {status: "idle", error: "", analysis: null, model: null};
let backendStatus = null;
let currentReopenedReport = null;
let investigationTurns = [];
let investigationPending = false;
let latestRenderSnapshot = null;
let latestSimulation = null;

const INVESTIGATION_STARTERS = [
  "Why are there so many unresolved requests?",
  "Which agency has the largest unresolved backlog?",
  "Show the oldest unresolved complaints.",
  "Compare boroughs by unresolved rate.",
  "Which complaint categories have longer observed closure times?",
  "Identify unusual data-quality patterns.",
  "Explain the data limitations of this analysis.",
];
const sortButtons = [...document.querySelectorAll("[data-sort]")];
const boroughMetricButtons = [...document.querySelectorAll("[data-borough-metric]")];

const ANOMALY_FILTERS = {
  closedWhileOpen: {
    label: "Non-Closed rows with populated Closed Date",
    test: row => row.hasClosedWhileOpen,
  },
  closedBeforeCreated: {
    label: "Closed rows with Closed Date earlier than Created Date",
    test: row => row.hasClosedBeforeCreated,
  },
  unresolved: {
    label: "Unresolved (non-Closed) requests",
    test: row => row.isUnresolved,
  },
  closedInvalidOrBlank: {
    label: "Closed rows with blank or invalid Closed Date",
    test: row => !row.isUnresolved && (!(row.closed || "").trim() || row.hasInvalidClosed),
  },
  invalidDates: {
    label: "Rows with invalid Created or Closed Date",
    test: row => row.hasInvalidCreated || row.hasInvalidClosed,
  },
  missingFields: {
    label: "Rows with missing/unspecified Borough, Agency, or Problem",
    test: row => {
      const b = (row.borough || "").trim().toUpperCase();
      const a = (row.agency || "").trim().toUpperCase();
      const p = (row.problem || "").trim().toUpperCase();
      return !b || b === "UNSPECIFIED" || !a || a === "UNSPECIFIED" || !p || p === "UNSPECIFIED";
    },
  },
};

function isMissingSortValue(value) {
  return value === null || value === undefined || value === "" ||
    (typeof value === "number" && !Number.isFinite(value)) ||
    (typeof value === "string" && !value.trim());
}

function compareIds(leftId, rightId) {
  const a = String(leftId ?? "").trim();
  const b = String(rightId ?? "").trim();
  const isInt = /^-?\d+$/;
  if (isInt.test(a) && isInt.test(b)) {
    const diff = BigInt(a) - BigInt(b);
    if (diff !== 0n) return diff < 0n ? -1 : 1;
    return a.localeCompare(b);
  }
  const isNum = /^-?\d+(?:\.\d+)?$/;
  if (isNum.test(a) && isNum.test(b)) {
    const numA = Number(a);
    const numB = Number(b);
    if (Number.isFinite(numA) && Number.isFinite(numB) && numA !== numB) {
      return numA - numB;
    }
  }
  return a.localeCompare(b);
}

function compareRows(left, right) {
  const a = left[sortField];
  const b = right[sortField];
  const aMissing = isMissingSortValue(a);
  const bMissing = isMissingSortValue(b);
  if (aMissing && bMissing) return compareIds(left.id, right.id);
  if (aMissing) return 1;
  if (bMissing) return -1;

  const step = typeof a === "number" && typeof b === "number"
    ? a - b
    : String(a).localeCompare(String(b));
  if (step === 0) return compareIds(left.id, right.id);
  return step * sortDirection;
}

function updateSortLabels() {
  for (const button of sortButtons) {
    const header = button.closest("th");
    if (button.dataset.sort === sortField) {
      header.setAttribute("aria-sort", sortDirection === 1 ? "ascending" : "descending");
    } else {
      header.removeAttribute("aria-sort");
    }
  }
}

for (const button of sortButtons) {
  button.addEventListener("click", () => {
    const field = button.dataset.sort;
    if (field === sortField) {
      sortDirection *= -1;
    } else {
      sortField = field;
      sortDirection = 1;
    }
    updateSortLabels();
    newView();
  });
}

function selectOptions(select, values, placeholder) {
  select.replaceChildren(new Option(placeholder, ""));
  for (const value of values) select.add(new Option(value, value));
}

function hoursText(hours) {
  return Number.isFinite(hours) ? hours.toFixed(1) + " h" : "—";
}

function plural(count, singular, pluralForm = singular + "s") {
  return count === 1 ? singular : pluralForm;
}

function requestRow(request) {
  const row = document.createElement("tr");
  if (request === highlightedRecord) {
    row.className = "is-highlighted";
    row.setAttribute("aria-current", "true");
  }
  const cells = [
    request.id, request.created, request.problem, request.borough, request.agency,
    request.status, hoursText(request.elapsed),
  ];
  cells.forEach((value, index) => {
    const cell = document.createElement("td");
    if (index === 0) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "id-link";
      btn.textContent = value || "—";
      btn.setAttribute("aria-label", "Inspect request " + (value || "unknown"));
      btn.addEventListener("click", () => openRecordInspector(request));
      cell.append(btn);
    } else if (index === 5) {
      const badge = document.createElement("span");
      badge.className = "status-badge " + (request.isUnresolved ? "status-open" : "status-closed");
      badge.textContent = value || "—";
      cell.append(badge);
    } else {
      cell.textContent = value || "—";
    }
    row.append(cell);
  });
  return row;
}

function visibleRows() {
  const anomalyRule = selectedAnomaly ? ANOMALY_FILTERS[selectedAnomaly] : null;
  return requests.filter(row =>
    (!borough.value || row.borough === borough.value) &&
    (!problem.value || row.problem === problem.value) &&
    (!selectedDay || row.day === selectedDay) &&
    (!anomalyRule || anomalyRule.test(row))
  );
}

function openRecordInspector(request) {
  const dialog = byId("record-dialog");
  if (!dialog) return;

  const sub = byId("dialog-sub");
  if (sub) {
    sub.textContent = "Request #" + (request.id || "—") + " · " + (request.status || "—");
  }

  const fieldsEl = byId("dialog-fields");
  if (fieldsEl) {
    const snapStamp = snapshotTimestamp(requests.length ? requests : [request]);
    const band = priorityBand(request.ageHours);
    const ageLabel = request.isUnresolved
      ? (Number.isFinite(request.ageHours)
          ? (request.ageHours >= 24
              ? (request.ageHours / 24).toFixed(1) + " d (" + band.key + ": " + band.rule + ")"
              : request.ageHours.toFixed(1) + " h (" + band.key + ": " + band.rule + ")")
          : "Unknown (missing/invalid Created Date)")
      : "Not applicable (Closed)";

    const pairs = [
      ["Unique Key", request.id || "—"],
      ["Status", request.status || "—"],
      ["Created Date", request.created || "— (blank)"],
      ["Closed Date", request.closed || "— (blank)"],
      ["Agency", request.agency || "—"],
      ["Borough", request.borough || "—"],
      ["Problem", request.problem || "—"],
      ["Close time", hoursText(request.elapsed)],
      ["Unresolved age (at snapshot " + formatSnapshotLabel(snapStamp) + ")", ageLabel],
    ];
    const nodes = [];
    for (const [label, val] of pairs) {
      const dt = document.createElement("dt");
      dt.textContent = label;
      const dd = document.createElement("dd");
      dd.textContent = val;
      nodes.push(dt, dd);
    }
    fieldsEl.replaceChildren(...nodes);
  }

  const flagsEl = byId("dialog-flags-list");
  if (flagsEl) {
    const flags = [];
    if (!request.isUnresolved && Number.isFinite(request.elapsed)) {
      flags.push("Valid Closed duration included in mean and median closure calculations.");
    }
    if (request.isUnresolved) {
      flags.push("Status is non-Closed; excluded from closure-time averages and tracked in Priority Queue.");
    }
    if (request.hasClosedWhileOpen) {
      flags.push("Populated Closed Date while status is non-Closed (excluded from closure times).");
    }
    if (request.hasClosedBeforeCreated) {
      flags.push("Closed Date is earlier than Created Date (excluded to prevent negative closure hours).");
    }
    if (request.hasInvalidCreated) {
      flags.push("Created Date is missing or invalid (excluded from daily trends and age ranking).");
    }
    if (request.hasInvalidClosed) {
      flags.push("Closed Date is invalid and cannot be parsed.");
    }
    if (!request.borough || request.borough === "UNSPECIFIED") {
      flags.push("Borough is blank or UNSPECIFIED.");
    }
    if (!flags.length) {
      flags.push("No data-quality anomalies detected on this record.");
    }
    flagsEl.replaceChildren(...flags.map(text => {
      const li = document.createElement("li");
      li.textContent = text;
      return li;
    }));
  }

  if (typeof dialog.showModal === "function") {
    dialog.showModal();
  } else {
    dialog.open = true;
  }
}

function formatSnapshotLabel(stamp) {
  if (!Number.isFinite(stamp)) return "unavailable";
  return new Date(stamp).toISOString().slice(0, 16).replace("T", " ");
}

function queueSelectOptions(select, items, placeholder) {
  if (!select) return;
  const previous = select.value;
  select.replaceChildren(new Option(placeholder, ""));
  for (const {value, label} of items) select.add(new Option(label, value));
  select.value = items.some(item => item.value === previous) ? previous : "";
}

function locateRequest(record) {
  const sorted = [...visibleRows()].sort(compareRows);
  const index = sorted.indexOf(record);
  if (index === -1) return;
  currentPage = Math.floor(index / pageSize);
  highlightedRecord = record;
  render();
  const rowEl = [...(byId("requests")?.children || [])].find(
    el => el.className === "is-highlighted"
  );
  if (rowEl && typeof rowEl.scrollIntoView === "function") {
    rowEl.scrollIntoView({behavior: "smooth", block: "center"});
  }
}

function showQueue(visible) {
  const list = byId("priority-queue");
  if (!list) return;

  const agencySelect = byId("queue-agency");
  const bandSelect = byId("queue-band");
  const note = byId("queue-note");
  const bandsEl = byId("queue-bands");
  const label = byId("queue-label");
  const moreBtn = byId("queue-more");

  const snap = snapshotTimestamp(requests.length ? requests : visible);
  if (note) {
    note.textContent =
      "Review-priority bands only (not official municipal urgency or safety ratings). " +
      "Ages measured relative to dataset snapshot " + formatSnapshotLabel(snap) + ".";
  }

  const overview = priorityQueue(visible);
  queueSelectOptions(
    agencySelect,
    overview.agencies.map(({agency, count}) => ({
      value: agency,
      label: agency + " (" + numbers.format(count) + ")",
    })),
    "All agencies"
  );

  const bandTitles = {
    Critical: "Critical (30+ days)",
    High: "High (7 to <30 days)",
    Medium: "Medium (1 to <7 days)",
    Recent: "Recent (<1 day)",
    Unknown: "Unknown age",
  };
  queueSelectOptions(
    bandSelect,
    PRIORITY_BANDS.map(key => ({
      value: key,
      label: bandTitles[key] + " (" + numbers.format(overview.bandCounts[key] || 0) + ")",
    })),
    "All priority bands"
  );

  if (bandsEl) {
    const pills = PRIORITY_BANDS.map(key => {
      const pill = document.createElement("span");
      pill.className = "band-pill band-" + key.toLowerCase();
      pill.textContent = key + ": " + numbers.format(overview.bandCounts[key] || 0);
      return pill;
    });
    bandsEl.replaceChildren(...pills);
  }

  const filtered = priorityQueue(visible, {
    agency: agencySelect?.value || "",
    band: bandSelect?.value || "",
  });
  const total = filtered.items.length;
  const shownCount = showAllQueue ? total : Math.min(total, queuePreviewLimit);
  const items = filtered.items.slice(0, shownCount).map(item => {
    const li = document.createElement("li");
    li.className = "queue-item";

    const main = document.createElement("div");
    main.className = "queue-main";

    const meta = document.createElement("div");
    meta.className = "queue-meta";

    const badge = document.createElement("span");
    badge.className = "band-pill band-" + item.band.toLowerCase();
    badge.textContent = item.band;

    const idEl = document.createElement("span");
    idEl.className = "queue-id";
    idEl.textContent = "#" + item.id;

    const ageEl = document.createElement("span");
    ageEl.className = "queue-age";
    ageEl.textContent = item.ageText;

    const agencyEl = document.createElement("span");
    agencyEl.textContent = item.agency + " · " + item.borough;

    const probEl = document.createElement("span");
    probEl.className = "queue-problem";
    probEl.textContent = item.problem;

    const createdEl = document.createElement("span");
    createdEl.textContent = "Created " + item.created;

    meta.append(badge, idEl, ageEl, agencyEl, probEl, createdEl);

    const reasonEl = document.createElement("p");
    reasonEl.className = "queue-reason";
    reasonEl.textContent = item.reason;

    main.append(meta, reasonEl);

    const locateBtn = document.createElement("button");
    locateBtn.type = "button";
    locateBtn.className = "locate-button";
    locateBtn.textContent = "Locate in log";
    locateBtn.addEventListener("click", () => locateRequest(item.record));

    li.append(main, locateBtn);
    return li;
  });

  if (!items.length) {
    const empty = document.createElement("li");
    empty.className = "no-data";
    empty.textContent = "No unresolved requests in this view.";
    items.push(empty);
  }
  list.replaceChildren(...items);

  if (label) {
    label.textContent = total
      ? (shownCount < total
          ? "Top " + numbers.format(shownCount) + " of " + numbers.format(total) + " unresolved"
          : numbers.format(total) + " unresolved")
      : "0 unresolved";
  }
  if (moreBtn) {
    moreBtn.hidden = total <= queuePreviewLimit;
    moreBtn.textContent = showAllQueue
      ? "Show top " + queuePreviewLimit
      : "Show all " + numbers.format(total) + " unresolved";
  }
}

function showBoroughComparison(stats) {
  const target = byId("borough-chart");
  if (!target) return;

  for (const button of boroughMetricButtons) {
    button.setAttribute(
      "aria-pressed",
      String(button.dataset.boroughMetric === boroughMetricMode)
    );
  }

  const subtitle = byId("borough-subtitle");
  const legendText = byId("borough-legend-text");
  const warningEl = byId("borough-warning");

  let entries = [];
  let chartOptions = {integer: true, suffix: ""};
  let smallSamples = [];

  if (boroughMetricMode === "unresolved") {
    if (subtitle) subtitle.textContent = "Share of each borough's requests with non-Closed status";
    if (legendText) legendText.textContent = "Unresolved %";
    chartOptions = {integer: false, suffix: "%"};
    entries = [...stats]
      .sort((a, b) =>
        b.unresolvedPct - a.unresolvedPct ||
        b.unresolvedCount - a.unresolvedCount ||
        a.borough.localeCompare(b.borough)
      )
      .map(b => ({
        name: b.borough,
        value: b.unresolvedPct,
        annotation: b.unresolvedPct.toFixed(1) + "% (" +
          numbers.format(b.unresolvedCount) + "/" + numbers.format(b.totalCount) + ")",
        titleText: b.borough + ": " + b.unresolvedPct.toFixed(1) + "% unresolved (" +
          numbers.format(b.unresolvedCount) + " of " + numbers.format(b.totalCount) + " " +
          plural(b.totalCount, "request") + ")",
      }));
    smallSamples = stats
      .filter(b => b.totalCount > 0 && b.totalCount < 30)
      .map(b => b.borough + " (n=" + numbers.format(b.totalCount) + ")");
  } else if (boroughMetricMode === "median") {
    if (subtitle) subtitle.textContent = "Median close duration across valid Closed requests only";
    if (legendText) legendText.textContent = "Median hours";
    chartOptions = {integer: false, suffix: " h"};
    entries = [...stats]
      .sort((a, b) => {
        if (a.medianCloseHours === null && b.medianCloseHours === null) {
          return a.borough.localeCompare(b.borough);
        }
        if (a.medianCloseHours === null) return 1;
        if (b.medianCloseHours === null) return -1;
        return b.medianCloseHours - a.medianCloseHours || a.borough.localeCompare(b.borough);
      })
      .map(b => {
        if (b.medianCloseHours === null) {
          return {
            name: b.borough,
            value: null,
            annotation: "No Closed (n=0)",
            titleText: b.borough + ": No valid Closed durations (n=0)",
          };
        }
        return {
          name: b.borough,
          value: b.medianCloseHours,
          annotation: b.medianCloseHours.toFixed(1) + " h (n=" + numbers.format(b.closedValidCount) + ")",
          titleText: b.borough + ": " + b.medianCloseHours.toFixed(1) + " h median (n=" +
            numbers.format(b.closedValidCount) + " valid Closed)",
        };
      });
    smallSamples = stats
      .filter(b => b.totalCount > 0 && b.closedValidCount < 30)
      .map(b => b.borough + " (n=" + numbers.format(b.closedValidCount) + " Closed)");
  } else {
    if (subtitle) subtitle.textContent = "Raw extract volume (not population-normalized or performance)";
    if (legendText) legendText.textContent = "Total requests";
    entries = stats.map(b => ({
      name: b.borough,
      value: b.totalCount,
      annotation: numbers.format(b.totalCount) + " (n=" + numbers.format(b.totalCount) + ")",
      titleText: b.borough + ": " + numbers.format(b.totalCount) + " " +
        plural(b.totalCount, "request"),
    }));
    smallSamples = stats
      .filter(b => b.totalCount > 0 && b.totalCount < 30)
      .map(b => b.borough + " (n=" + numbers.format(b.totalCount) + ")");
  }

  boroughChart(target, entries, {
    ...chartOptions,
    selected: borough.value,
    onSelect: name => {
      borough.value = borough.value === name ? "" : name;
      newView();
    },
  });

  if (warningEl) {
    warningEl.hidden = !smallSamples.length;
    if (smallSamples.length) {
      warningEl.textContent =
        "Small sample (<30): " + smallSamples.join(", ") +
        " — see Data Reliability below.";
    }
  }
}

function showReliability(visible, boroughStats, precomputed = {}) {
  const windowsEl = byId("reliability-windows");
  const anomaliesEl = byId("reliability-anomalies");
  const limitsEl = byId("reliability-limits");
  if (!windowsEl || !anomaliesEl) return;

  const sourceRows = requests.length ? requests : visible;
  const datasetWin = precomputed.datasetWin || sampleWindow(sourceRows);
  const viewWin = precomputed.viewWin || sampleWindow(visible);
  const snapLabel = formatSnapshotLabel(datasetWin.snapshotStamp);

  const summaryEl = byId("reliability-summary");
  if (summaryEl) {
    summaryEl.textContent = datasetWin.totalRows
      ? numbers.format(viewWin.totalRows) + " " + plural(viewWin.totalRows, "row") + " in active view · " +
        numbers.format(datasetWin.totalRows) + " total loaded · " +
        datasetWin.days.length + " sampled " + plural(datasetWin.days.length, "day")
      : "No dataset loaded.";
  }

  const snapChip = byId("snapshot-chip");
  if (snapChip) {
    snapChip.textContent = datasetWin.snapshotStamp !== null
      ? "Snapshot " + snapLabel
      : "No valid timestamps";
  }

  const windowItems = viewWin.days.map(day => {
    const li = document.createElement("li");
    const spanTag = day.isPartialDay ? ", " + day.spanHours.toFixed(1) + " h partial window" : "";
    li.textContent = day.day + ": " + numbers.format(day.count) + " " +
      plural(day.count, "request") + " (" + day.earliestTime.slice(0, 5) + "–" +
      day.latestTime.slice(0, 5) + spanTag + ")";
    return li;
  });
  if (!windowItems.length) {
    const li = document.createElement("li");
    li.textContent = "No readable Created Date windows in this view.";
    windowItems.push(li);
  }
  windowsEl.replaceChildren(...windowItems);

  const q = viewWin.quality;
  const closedInvalidOrBlank = q.closedWithBlankDateCount + q.closedWithInvalidDateCount;
  const anomalyEntries = [
    {
      text: numbers.format(q.validClosedCount) + " valid Closed " +
        plural(q.validClosedCount, "request") + " included in average and median closure times.",
      filterKey: null,
      count: q.validClosedCount,
    },
    {
      text: numbers.format(q.unresolvedCount) + " unresolved (non-Closed) " +
        plural(q.unresolvedCount, "request") + " excluded from closure averages.",
      filterKey: "unresolved",
      count: q.unresolvedCount,
    },
    {
      text: numbers.format(q.closedWhileOpenCount) + " non-Closed " +
        plural(q.closedWhileOpenCount, "row") + " carry a populated Closed Date and stay excluded from closure times.",
      filterKey: "closedWhileOpen",
      count: q.closedWhileOpenCount,
    },
    {
      text: numbers.format(closedInvalidOrBlank) + " Closed " +
        plural(closedInvalidOrBlank, "row") + " excluded due to blank or invalid Closed Date (" +
        numbers.format(q.closedWithBlankDateCount) + " blank, " +
        numbers.format(q.closedWithInvalidDateCount) + " invalid).",
      filterKey: "closedInvalidOrBlank",
      count: closedInvalidOrBlank,
    },
    {
      text: numbers.format(q.closedBeforeCreatedCount) + " Closed " +
        plural(q.closedBeforeCreatedCount, "row") + " excluded because Closed Date is earlier than Created Date.",
      filterKey: "closedBeforeCreated",
      count: q.closedBeforeCreatedCount,
    },
    {
      text: numbers.format(q.invalidCreatedCount) + " " +
        plural(q.invalidCreatedCount, "row") + " excluded from daily trend and age calculations due to invalid/missing Created Date; " +
        numbers.format(q.invalidClosedCount) + " " + plural(q.invalidClosedCount, "row") + " have invalid Closed Date.",
      filterKey: "invalidDates",
      count: q.invalidCreatedCount + q.invalidClosedCount,
    },
    {
      text: "Missing fields in view: " + numbers.format(q.missingBoroughCount) + " unspecified/blank Borough, " +
        numbers.format(q.missingAgencyCount) + " missing Agency, " +
        numbers.format(q.missingProblemCount) + " missing Problem, " +
        numbers.format(q.missingClosedDateCount) + " blank Closed Date.",
      filterKey: "missingFields",
      count: q.missingBoroughCount + q.missingAgencyCount + q.missingProblemCount,
    },
  ];
  anomaliesEl.replaceChildren(...anomalyEntries.map(entry => {
    const li = document.createElement("li");
    const span = document.createElement("span");
    span.textContent = entry.text;
    if (entry.filterKey && entry.count > 0) {
      li.className = "anomaly-row";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "anomaly-inspect";
      const active = selectedAnomaly === entry.filterKey;
      btn.textContent = active ? "Showing" : "Inspect";
      btn.setAttribute("aria-pressed", String(active));
      btn.addEventListener("click", () => {
        selectedAnomaly = selectedAnomaly === entry.filterKey ? "" : entry.filterKey;
        currentPage = 0;
        highlightedRecord = null;
        render();
        if (selectedAnomaly) {
          const recEl = byId("records");
          if (recEl && typeof recEl.scrollIntoView === "function") {
            recEl.scrollIntoView({behavior: "smooth", block: "start"});
          }
        }
      });
      li.append(span, btn);
    } else {
      li.append(span);
    }
    return li;
  }));

  if (limitsEl) {
    const limitLines = precomputed.limits || buildComparisonLimits(datasetWin, viewWin, boroughStats);
    limitsEl.replaceChildren(...limitLines.map(text => {
      const li = document.createElement("li");
      li.textContent = text;
      return li;
    }));
  }
}

function activeFilterSummary() {
  const parts = [];
  if (borough.value) parts.push("Borough: " + borough.value);
  if (problem.value) parts.push("Problem: " + problem.value);
  if (selectedDay) parts.push("Day: " + selectedDay);
  if (selectedAnomaly && ANOMALY_FILTERS[selectedAnomaly]) {
    parts.push("Anomaly: " + ANOMALY_FILTERS[selectedAnomaly].label);
  }
  return parts.join(", ");
}

function applyEvidenceAction(action) {
  if (!action) return;
  if (action.kind === "record" && action.record) {
    openRecordInspector(action.record);
  } else if (action.kind === "locate" && action.record) {
    locateRequest(action.record);
  } else if (action.kind === "queueAgency" && action.agency) {
    const agencySelect = byId("queue-agency");
    const bandSelect = byId("queue-band");
    if (bandSelect) bandSelect.value = "";
    if (agencySelect) agencySelect.value = action.agency;
    showAllQueue = false;
    showQueue(visibleRows());
    byId("priority")?.scrollIntoView?.({behavior: "smooth", block: "start"});
  } else if (action.kind === "day" && action.day) {
    selectedDay = selectedDay === action.day ? "" : action.day;
    newView();
  } else if (action.kind === "borough" && action.borough) {
    borough.value = borough.value === action.borough ? "" : action.borough;
    newView();
  } else if (action.kind === "boroughMetric" && action.mode) {
    boroughMetricMode = action.mode;
    showBoroughComparison(boroughMetrics(visibleRows()));
    byId("analytics")?.scrollIntoView?.({behavior: "smooth", block: "start"});
  } else if (action.kind === "anomaly" && action.anomalyKey && ANOMALY_FILTERS[action.anomalyKey]) {
    selectedAnomaly = selectedAnomaly === action.anomalyKey ? "" : action.anomalyKey;
    currentPage = 0;
    highlightedRecord = null;
    render();
    if (selectedAnomaly) {
      byId("records")?.scrollIntoView?.({behavior: "smooth", block: "start"});
    }
  } else if (action.kind === "clearFilters") {
    borough.value = "";
    problem.value = "";
    selectedDay = "";
    selectedAnomaly = "";
    newView();
  } else if (action.kind === "section" && action.target) {
    byId(action.target)?.scrollIntoView?.({behavior: "smooth", block: "start"});
  }
}

function showShiftReport(visible, precomputed = {}) {
  const listEl = byId("shift-report-list");
  if (!listEl) return;

  const report = buildShiftReport(requests, visible, {
    ...precomputed,
    filterSummary: activeFilterSummary(),
  });
  const includeSim = Boolean(byId("sim-include-report")?.checked && latestSimulation?.comparison?.textSummary);
  if (includeSim) {
    report.items = [
      ...report.items,
      {
        id: "simulation",
        tag: "Simulation",
        tone: "neutral",
        summary: latestSimulation.comparison.textSummary,
        evidence: [{kind: "section", target: "simulator", label: "Open simulator"}],
      },
    ];
    report.textSummary = report.textSummary + "\n\n[Simulation] " + latestSimulation.comparison.textSummary;
  }
  currentReportData = report;
  currentReportSummary = report.textSummary;
  currentReportPayload = buildReportPayload(visible, report);
  currentAiState = {
    status: "idle",
    error: "",
    analysis: null,
    model: backendStatus?.gemini?.model || null,
  };
  renderAiBox();

  const scopeChip = byId("report-scope-chip");
  if (scopeChip) scopeChip.textContent = report.scopeLabel;

  const footnoteEl = byId("report-caveat-note");
  if (footnoteEl) footnoteEl.textContent = report.footnote;

  const copyBtn = byId("report-copy");
  if (copyBtn) {
    copyBtn.textContent = "Copy brief";
    copyBtn.disabled = !report.items.length;
  }
  const aiBtn = byId("report-ai-btn");
  if (aiBtn) aiBtn.disabled = !report.items.length;
  const saveBtn = byId("report-save");
  if (saveBtn) saveBtn.disabled = !report.items.length;
  const pdfBtn = byId("report-export-pdf");
  if (pdfBtn) pdfBtn.disabled = !report.items.length;

  if (!report.items.length) {
    const empty = document.createElement("li");
    empty.className = "no-data";
    empty.textContent = "No dataset loaded for shift briefing.";
    listEl.replaceChildren(empty);
    return;
  }

  listEl.replaceChildren(...report.items.map(item => {
    const li = document.createElement("li");
    li.className = "report-item report-item-" + (item.tone || "neutral");
    li.dataset.reportId = item.id;

    const head = document.createElement("div");
    head.className = "report-item-head";

    const tag = document.createElement("span");
    tag.className = "report-tag";
    tag.textContent = item.tag;

    const summary = document.createElement("p");
    summary.className = "report-summary";
    summary.textContent = item.summary;

    head.append(tag, summary);
    li.append(head);

    if (item.evidence?.length) {
      const actions = document.createElement("div");
      actions.className = "report-evidence";
      for (const action of item.evidence) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "evidence-action";
        btn.textContent = action.label;
        btn.addEventListener("click", () => applyEvidenceAction(action));
        actions.append(btn);
      }
      li.append(actions);
    }

    return li;
  }));
}

function summarizeRecordEvidence(record) {
  if (!record) return null;
  const ageText = record.isUnresolved && Number.isFinite(record.ageHours)
    ? (record.ageHours >= 24 ? (record.ageHours / 24).toFixed(1) + " d" : record.ageHours.toFixed(1) + " h")
    : null;
  return {
    id: record.id || "—",
    status: record.status || "—",
    agency: record.agency || "UNSPECIFIED",
    borough: record.borough || "UNSPECIFIED",
    problem: record.problem || "Unspecified",
    created: record.created || "",
    closed: record.closed || "",
    elapsedHours: Number.isFinite(record.elapsed) ? Number(record.elapsed.toFixed(2)) : null,
    ageText,
  };
}

function buildReportPayload(visible, report) {
  const seenIds = new Set();
  const evidenceRecords = [];
  const findings = (report.items || []).map(item => ({
    id: item.id,
    tag: item.tag,
    tone: item.tone,
    summary: item.summary,
    evidence: (item.evidence || []).map(ev => {
      const rec = ev.record;
      if (rec && rec.id && !seenIds.has(rec.id)) {
        seenIds.add(rec.id);
        evidenceRecords.push(summarizeRecordEvidence(rec));
      }
      return {
        kind: ev.kind,
        label: ev.label,
        id: rec?.id || undefined,
        agency: ev.agency || rec?.agency || undefined,
        borough: ev.borough || rec?.borough || undefined,
        problem: rec?.problem || undefined,
        ageText: rec?.isUnresolved && Number.isFinite(rec.ageHours)
          ? (rec.ageHours >= 24 ? (rec.ageHours / 24).toFixed(1) + " d" : rec.ageHours.toFixed(1) + " h")
          : undefined,
        day: ev.day || undefined,
        anomalyKey: ev.anomalyKey || undefined,
        mode: ev.mode || undefined,
      };
    }),
  }));

  return {
    datasetIdentity: loadedSourceTitle || "No dataset loaded",
    snapshotLabel: report.snapshotLabel,
    scopeLabel: report.scopeLabel,
    filterScope: {
      borough: borough.value,
      problem: problem.value,
      selectedDay,
      selectedAnomaly,
      filterSummary: activeFilterSummary(),
      viewRowCount: visible.length,
      totalRowCount: requests.length,
    },
    items: findings,
    evidenceRecords,
    limits: report.limits || [],
    footnote: report.footnote || "",
    textSummary: report.textSummary || "",
  };
}

function inspectCitedId(citedId, fallbackRecords = []) {
  const cleanId = String(citedId || "").replace(/^#/, "").trim();
  const liveMatch = requests.find(r => String(r.id) === cleanId);
  if (liveMatch) {
    openRecordInspector(liveMatch);
    return;
  }
  const savedMatch = fallbackRecords.find(r => String(r.id) === cleanId);
  if (savedMatch) {
    openRecordInspector({
      ...savedMatch,
      isUnresolved: (savedMatch.status || "").trim().toLowerCase() !== "closed",
      elapsed: savedMatch.elapsedHours ?? null,
      ageHours: null,
    });
  }
}

function createCitationChips(citedIds, fallbackRecords = []) {
  if (!citedIds?.length) return null;
  const wrap = document.createElement("div");
  wrap.className = "report-evidence";
  for (const id of citedIds) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "evidence-action";
    btn.textContent = "Inspect #" + id;
    btn.addEventListener("click", () => inspectCitedId(id, fallbackRecords));
    wrap.append(btn);
  }
  return wrap;
}

function renderAiBox() {
  const badge = byId("ai-status-badge");
  const statusEl = byId("ai-status");
  const contentEl = byId("ai-content");
  const overviewEl = byId("ai-overview");
  const expEl = byId("ai-explanations");
  const recEl = byId("ai-recommendations");
  const discEl = byId("ai-disclaimer");
  if (!statusEl || !contentEl) return;

  delete statusEl.dataset.state;
  if (currentAiState.status === "loading") {
    if (badge) badge.textContent = "Analyzing…";
    statusEl.textContent = "Sending verified deterministic shift report to server-side Gemini API…";
    contentEl.hidden = true;
    return;
  }

  if (currentAiState.status === "error") {
    if (badge) badge.textContent = "AI unavailable";
    statusEl.dataset.state = "error";
    const baseError = currentAiState.error || "Gemini AI is unavailable.";
    statusEl.textContent = /deterministic/i.test(baseError)
      ? baseError
      : baseError + " Deterministic report above remains intact and verified.";
    contentEl.hidden = true;
    return;
  }

  if (currentAiState.status === "ready" && currentAiState.analysis) {
    const a = currentAiState.analysis;
    if (badge) badge.textContent = "Grounded · " + (currentAiState.model || "Gemini");
    statusEl.dataset.state = "ok";
    statusEl.textContent = "Gemini explanation verified against deterministic findings and record IDs.";
    contentEl.hidden = false;

    if (overviewEl) overviewEl.textContent = a.executiveOverview || "";
    if (expEl) {
      expEl.replaceChildren(...(a.findingExplanations || []).map(entry => {
        const li = document.createElement("li");
        const text = document.createElement("p");
        text.className = "report-summary";
        text.textContent = "[" + (entry.findingId || "Finding") + "] " + (entry.explanation || "");
        li.append(text);
        const chips = createCitationChips(entry.citedIds, currentReportPayload?.evidenceRecords || []);
        if (chips) li.append(chips);
        return li;
      }));
    }
    if (recEl) {
      recEl.replaceChildren(...(a.recommendations || []).map(rec => {
        const li = document.createElement("li");
        li.className = "ai-rec-item";

        const head = document.createElement("div");
        head.className = "ai-rec-head";
        const badgePill = document.createElement("span");
        badgePill.className = "report-tag";
        badgePill.textContent = rec.priority || "Action";
        const actionSpan = document.createElement("span");
        actionSpan.textContent = rec.action || "";
        head.append(badgePill, actionSpan);
        li.append(head);

        if (rec.rationale) {
          const rat = document.createElement("p");
          rat.className = "ai-rec-rationale";
          rat.textContent = rec.rationale;
          li.append(rat);
        }
        if (rec.caveat) {
          const cav = document.createElement("p");
          cav.className = "ai-rec-caveat";
          cav.textContent = "Caveat: " + rec.caveat;
          li.append(cav);
        }
        const chips = createCitationChips(rec.citedIds, currentReportPayload?.evidenceRecords || []);
        if (chips) li.append(chips);
        return li;
      }));
    }
    if (discEl) discEl.textContent = a.disclaimer || "";
    return;
  }

  contentEl.hidden = true;
  if (backendStatus && backendStatus.available === false) {
    if (badge) badge.textContent = "Static mode";
    statusEl.textContent =
      "Node backend not active — deterministic report & PDF export work locally; run node server.js with GEMINI_API_KEY to enable Gemini explanations.";
  } else if (backendStatus && backendStatus.gemini?.configured === false) {
    if (badge) badge.textContent = "Key missing";
    statusEl.dataset.state = "error";
    statusEl.textContent =
      "GEMINI_API_KEY is not configured on the server. Deterministic report preserved cleanly.";
  } else if (backendStatus && backendStatus.gemini?.configured) {
    if (badge) badge.textContent = "Configured";
    statusEl.textContent =
      "Click Explain with Gemini to generate grounded explanations & recommendations for the current view.";
  } else {
    if (badge) badge.textContent = "Deterministic";
    statusEl.textContent =
      "Deterministic shift report active. Click Explain with Gemini when running via node server.js.";
  }
}

async function readJsonSafe(response) {
  if (typeof response?.json === "function") {
    return response.json();
  }
  const text = await response.text();
  return JSON.parse(text);
}

function buildPersistDocument() {
  if (!currentReportPayload) return null;
  const aiReady = currentAiState.status === "ready" && currentAiState.analysis;
  const aiStatus = aiReady
    ? {
        used: true,
        grounded: true,
        model: currentAiState.model || null,
        executiveOverview: currentAiState.analysis.executiveOverview,
        findingExplanations: currentAiState.analysis.findingExplanations || [],
        note: currentAiState.analysis.disclaimer || "Grounded against deterministic metrics.",
      }
    : {
        used: false,
        grounded: false,
        model: currentAiState.model || null,
        executiveOverview: "",
        findingExplanations: [],
        note: currentAiState.status === "error"
          ? "AI unavailable: " + currentAiState.error
          : "Deterministic report only (AI explanation not requested or unconfigured).",
      };
  const persistDoc = {
    datasetIdentity: currentReportPayload.datasetIdentity,
    filterScope: currentReportPayload.filterScope,
    snapshotLabel: currentReportPayload.snapshotLabel,
    scopeLabel: currentReportPayload.scopeLabel,
    findings: currentReportPayload.items,
    evidence: currentReportPayload.evidenceRecords,
    recommendations: aiReady ? (currentAiState.analysis.recommendations || []) : [],
    aiStatus,
    limits: currentReportPayload.limits,
    footnote: currentReportPayload.footnote,
    textSummary: currentReportPayload.textSummary,
  };
  if (byId("sim-include-report")?.checked && latestSimulation) {
    persistDoc.simulation = serializeSimulationForReport(latestSimulation);
  }
  return persistDoc;
}

function readSimOptions() {
  return {
    oldestLimit: byId("sim-oldest-n")?.value ?? 20,
    thresholdDays: byId("sim-threshold-days")?.value ?? 7,
    agencyLimit: byId("sim-agency-n")?.value ?? 20,
  };
}

function serializeSimulationForReport(sim) {
  if (!sim || !sim.strategies) return null;
  const strategies = {};
  for (const [key, entry] of Object.entries(sim.strategies)) {
    const {selectedRecords, ...rest} = entry;
    strategies[key] = rest;
  }
  return {
    params: sim.params,
    scope: sim.scope,
    strategies,
    comparison: sim.comparison,
    assumptions: sim.assumptions,
  };
}

function formatDistSlice(list, limit = 4) {
  if (!list?.length) return "None";
  const top = list.slice(0, limit).map(entry => `${entry.name} (${numbers.format(entry.count)})`);
  return list.length > limit ? top.join(", ") + ` + ${list.length - limit} more` : top.join(", ");
}

function renderSimulator(visible, snap = {}) {
  const panelsEl = byId("sim-panels");
  if (!panelsEl) return;

  const sim = simulateDecisionStrategies(visible, {
    ...readSimOptions(),
    snapshotStamp: snap.datasetWin?.snapshotStamp,
    filterSummary: activeFilterSummary(),
  });
  latestSimulation = sim;

  const scopeChip = byId("sim-scope-chip");
  if (scopeChip) {
    scopeChip.textContent =
      numbers.format(sim.scope.totalRowsInView) + " " + plural(sim.scope.totalRowsInView, "row") +
      " · Snapshot " + sim.scope.snapshotLabel;
  }

  const summaryEl = byId("sim-summary");
  if (summaryEl) {
    const filterTag = sim.scope.filterSummary ? " [" + sim.scope.filterSummary + "]" : "";
    summaryEl.textContent =
      "Active view" + filterTag + ": " + numbers.format(sim.scope.totalRowsInView) + " " +
      plural(sim.scope.totalRowsInView, "row") + " (" +
      numbers.format(sim.scope.totalUnresolved) + " unresolved, " +
      numbers.format(sim.scope.excludedClosedCount) + " Closed excluded). " +
      "All-three overlap: " + numbers.format(sim.comparison.allThreeOverlapCount) +
      " · Combined unique union: " + numbers.format(sim.comparison.combinedUnionCount) +
      " · Top agency backlog: " + sim.comparison.topBacklogAgency + ".";
  }

  const labelsByKey = {
    oldestFirst: "Oldest First",
    ageThreshold: "Age Threshold",
    largestAgency: "Largest Agency",
  };
  const order = ["oldestFirst", "ageThreshold", "largestAgency"];

  panelsEl.replaceChildren(...order.map(key => {
    const s = sim.strategies[key];
    const card = document.createElement("article");
    card.className = "sim-card";
    card.dataset.strategy = key;

    const head = document.createElement("div");
    head.className = "sim-card-head";
    const h3 = document.createElement("h3");
    h3.textContent = s.title;
    const chip = document.createElement("span");
    chip.className = "count-chip";
    chip.textContent = numbers.format(s.selectedCount) + " / " + numbers.format(s.totalUnresolved) +
      " (" + s.selectionSharePct.toFixed(1) + "%)";
    head.append(h3, chip);

    const rule = document.createElement("p");
    rule.className = "sim-rule";
    rule.textContent = s.ruleLabel;

    const metrics = document.createElement("div");
    metrics.className = "sim-metrics";
    metrics.textContent =
      "Selected: " + numbers.format(s.selectedCount) +
      " · Unique: " + numbers.format(s.uniqueCount) +
      " · Shared w/ others: " + numbers.format(s.overlapAnyCount);

    const otherLabels = Object.entries(s.overlapWith || {})
      .map(([okKey, count]) => (labelsByKey[okKey] || okKey) + ": " + numbers.format(count))
      .join(" · ");
    const overlapBox = document.createElement("p");
    overlapBox.className = "sim-overlap";
    overlapBox.textContent =
      "Overlap — " + otherLabels +
      (s.excludedUnknownDateCount
        ? " · Excluded missing/invalid Created Date: " + numbers.format(s.excludedUnknownDateCount)
        : " · Missing-date rows selected: " + numbers.format(s.missingDateCountInSelection));

    const dist = document.createElement("div");
    dist.className = "sim-dist";

    const addDistLine = (label, text) => {
      const p = document.createElement("p");
      const strong = document.createElement("strong");
      strong.textContent = label + ": ";
      p.append(strong, text);
      dist.append(p);
    };

    const ageBandsText = PRIORITY_BANDS
      .filter(b => s.ageStats.bandCounts[b] > 0)
      .map(b => `${b} ${numbers.format(s.ageStats.bandCounts[b])}`)
      .join(", ") || "None";
    const ageRangeText = s.ageStats.classifiedCount
      ? `min ${(s.ageStats.minHours / 24).toFixed(1)}d, med ${(s.ageStats.medianHours / 24).toFixed(1)}d, max ${(s.ageStats.maxHours / 24).toFixed(1)}d`
      : "No readable ages";

    addDistLine("Agencies", formatDistSlice(s.agencies, 4));
    addDistLine("Boroughs", formatDistSlice(s.boroughs, 4));
    addDistLine("Categories", formatDistSlice(s.problems, 3));
    addDistLine("Age spread", ageRangeText + " (" + ageBandsText + ")");
    if (s.uniqueCount > 0) {
      const uPreview = s.uniqueIds.slice(0, 6).map(id => "#" + id).join(", ") +
        (s.uniqueIds.length > 6 ? ` + ${s.uniqueIds.length - 6} more` : "");
      addDistLine("Unique IDs", uPreview);
    }

    const idsWrap = document.createElement("div");
    idsWrap.className = "sim-ids";
    if (!s.selectedRecords.length) {
      const empty = document.createElement("span");
      empty.className = "sim-rule";
      empty.textContent = "No unresolved requests selected under this rule.";
      idsWrap.append(empty);
    } else {
      const shown = s.selectedRecords.slice(0, 12);
      for (const rec of shown) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "evidence-action";
        btn.textContent = "#" + (rec.id || "—");
        btn.setAttribute("aria-label", "Inspect complaint " + (rec.id || "unknown"));
        btn.addEventListener("click", () => openRecordInspector(rec));
        idsWrap.append(btn);
      }
      if (s.selectedRecords.length > shown.length) {
        const more = document.createElement("span");
        more.className = "sim-rule";
        more.textContent = `+ ${numbers.format(s.selectedRecords.length - shown.length)} more`;
        idsWrap.append(more);
      }
    }

    card.append(head, rule, metrics, overlapBox, dist, idsWrap);
    return card;
  }));

  const assumptionsEl = byId("sim-assumptions");
  if (assumptionsEl) {
    assumptionsEl.replaceChildren(...sim.assumptions.map(text => {
      const li = document.createElement("li");
      li.textContent = text;
      return li;
    }));
  }
}

async function generateAiReport() {
  if (!currentReportPayload || !currentReportPayload.items?.length) return;
  currentAiState = {status: "loading", error: "", analysis: null, model: backendStatus?.gemini?.model || null};
  renderAiBox();
  try {
    const response = await fetch("/api/shift-report/ai", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify(currentReportPayload),
    });
    const data = await readJsonSafe(response).catch(() => null);
    if (!response.ok || !data?.ok || !data?.analysis) {
      throw new Error(
        data?.error || (response.status === 404
          ? "Node backend endpoint /api/shift-report/ai not reachable (start with node server.js)."
          : "Gemini request failed (HTTP " + response.status + ").")
      );
    }
    currentAiState = {
      status: "ready",
      error: "",
      analysis: data.analysis,
      model: data.model || null,
    };
  } catch (error) {
    currentAiState = {
      status: "error",
      error: error instanceof Error ? error.message : String(error),
      analysis: null,
      model: backendStatus?.gemini?.model || null,
    };
  }
  renderAiBox();
}

function renderReportHistoryList(reports = []) {
  const listEl = byId("report-history-list");
  if (!listEl) return;
  if (!reports.length) {
    const empty = document.createElement("li");
    empty.className = "no-data";
    empty.textContent = "No saved shift reports recorded yet.";
    listEl.replaceChildren(empty);
    return;
  }
  listEl.replaceChildren(...reports.map(entry => {
    const li = document.createElement("li");
    li.className = "history-item";

    const meta = document.createElement("div");
    meta.className = "history-meta";

    const title = document.createElement("span");
    title.className = "history-title";
    title.textContent = entry.reportId + " · " + (entry.datasetIdentity || "Dataset");

    const sub = document.createElement("span");
    sub.className = "history-sub";
    sub.textContent =
      (entry.createdAt ? entry.createdAt.slice(0, 19).replace("T", " ") + " UTC · " : "") +
      (entry.scopeLabel || "") +
      (entry.aiUsed ? " · Gemini grounded" : " · Deterministic");

    meta.append(title, sub);

    const reopenBtn = document.createElement("button");
    reopenBtn.type = "button";
    reopenBtn.textContent = "Reopen";
    reopenBtn.addEventListener("click", () => reopenSavedReport(entry.reportId));

    li.append(meta, reopenBtn);
    return li;
  }));
}

async function loadReportHistory({preserveStatus = false} = {}) {
  const statusEl = byId("history-status");
  if (!statusEl) return;
  if (!preserveStatus) {
    delete statusEl.dataset.state;
    statusEl.textContent = "Loading saved shift reports…";
  }
  try {
    const response = await fetch("/api/shift-reports?limit=15");
    const data = await readJsonSafe(response).catch(() => null);
    if (!response.ok || !data?.ok) {
      throw new Error(
        data?.error || (response.status === 404
          ? "Report database requires Node backend (start with node server.js)."
          : "Database unavailable (HTTP " + response.status + ").")
      );
    }
    if (!preserveStatus) {
      statusEl.dataset.state = "ok";
      statusEl.textContent = "SQLite report history ready (" + numbers.format(data.reports.length) + " saved " +
        plural(data.reports.length, "report") + ").";
    }
    renderReportHistoryList(data.reports || []);
  } catch (error) {
    statusEl.dataset.state = "error";
    statusEl.textContent = error instanceof Error ? error.message : String(error);
    renderReportHistoryList([]);
  }
}

async function saveCurrentReport() {
  const statusEl = byId("history-status");
  const doc = buildPersistDocument();
  if (!doc || !statusEl) return;

  delete statusEl.dataset.state;
  statusEl.textContent = "Saving shift report to SQLite…";
  try {
    const response = await fetch("/api/shift-reports", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify(doc),
    });
    const data = await readJsonSafe(response).catch(() => null);
    if (!response.ok || !data?.ok || !data?.persisted || !data?.report) {
      throw new Error(
        data?.error || (response.status === 404
          ? "Report was NOT saved: Node backend unavailable (start with node server.js)."
          : "Report was NOT saved to database (HTTP " + response.status + ").")
      );
    }
    statusEl.dataset.state = "ok";
    statusEl.textContent = "Saved " + data.report.reportId + " to SQLite.";
    await loadReportHistory({preserveStatus: true});
  } catch (error) {
    statusEl.dataset.state = "error";
    statusEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function renderReopenedReport(doc) {
  const box = byId("reopened-report-box");
  if (!box) return;
  currentReopenedReport = doc;
  box.hidden = false;

  const titleEl = byId("reopened-title");
  if (titleEl) titleEl.textContent = "Saved Report " + (doc.reportId || "");
  const metaEl = byId("reopened-meta");
  if (metaEl) {
    metaEl.textContent =
      (doc.datasetIdentity || "") + " · " + (doc.scopeLabel || "") +
      " · Snapshot " + (doc.snapshotLabel || "unavailable") +
      (doc.createdAt ? " · Saved " + doc.createdAt.slice(0, 19).replace("T", " ") + " UTC" : "");
  }

  const findingsEl = byId("reopened-findings");
  if (findingsEl) {
    findingsEl.replaceChildren(...(doc.findings || []).map(item => {
      const li = document.createElement("li");
      li.className = "report-item report-item-" + (item.tone || "neutral");
      const head = document.createElement("div");
      head.className = "report-item-head";
      const tag = document.createElement("span");
      tag.className = "report-tag";
      tag.textContent = item.tag || "Finding";
      const p = document.createElement("p");
      p.className = "report-summary";
      p.textContent = item.summary || "";
      head.append(tag, p);
      li.append(head);

      const idRefs = (item.evidence || []).map(ev => ev.id).filter(Boolean);
      const chips = createCitationChips(idRefs, doc.evidence || []);
      if (chips) li.append(chips);
      return li;
    }));
  }

  const recsEl = byId("reopened-recommendations");
  if (recsEl) {
    const recs = doc.recommendations || [];
    if (!recs.length) {
      const li = document.createElement("li");
      li.className = "no-data";
      li.textContent = doc.aiStatus?.note || "No AI recommendations saved in this report.";
      recsEl.replaceChildren(li);
    } else {
      recsEl.replaceChildren(...recs.map(rec => {
        const li = document.createElement("li");
        li.className = "ai-rec-item";
        const head = document.createElement("div");
        head.className = "ai-rec-head";
        const tag = document.createElement("span");
        tag.className = "report-tag";
        tag.textContent = rec.priority || "Action";
        const text = document.createElement("span");
        text.textContent = rec.action || "";
        head.append(tag, text);
        li.append(head);
        if (rec.rationale) {
          const rat = document.createElement("p");
          rat.className = "ai-rec-rationale";
          rat.textContent = rec.rationale;
          li.append(rat);
        }
        const chips = createCitationChips(rec.citedIds, doc.evidence || []);
        if (chips) li.append(chips);
        return li;
      }));
    }
  }

  const limEl = byId("reopened-limits");
  if (limEl) {
    limEl.replaceChildren(...(doc.limits || []).map(text => {
      const li = document.createElement("li");
      li.textContent = text;
      return li;
    }));
  }
}

async function reopenSavedReport(reportId) {
  const statusEl = byId("history-status");
  if (statusEl) {
    delete statusEl.dataset.state;
    statusEl.textContent = "Loading saved report " + reportId + "…";
  }
  try {
    const response = await fetch("/api/shift-reports/" + encodeURIComponent(reportId));
    const data = await readJsonSafe(response).catch(() => null);
    if (!response.ok || !data?.ok || !data?.report) {
      throw new Error(data?.error || "Could not reopen report " + reportId + ".");
    }
    if (statusEl) {
      statusEl.dataset.state = "ok";
      statusEl.textContent = "Reopened saved report " + reportId + ".";
    }
    renderReopenedReport(data.report);
  } catch (error) {
    if (statusEl) {
      statusEl.dataset.state = "error";
      statusEl.textContent = error instanceof Error ? error.message : String(error);
    }
  }
}

function triggerPdfDownload(reportDoc, buttonEl) {
  if (!reportDoc) return;
  const pdfBytes = generateShiftReportPdf(reportDoc);
  const fileBase = (reportDoc.reportId || "civic-pulse-shift-report")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-");
  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function" && typeof Blob !== "undefined") {
    const blob = new Blob([pdfBytes], {type: "application/pdf"});
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = fileBase + ".pdf";
    link.click?.();
    if (typeof URL.revokeObjectURL === "function") {
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    }
  }
  if (buttonEl) {
    buttonEl.textContent = "PDF downloaded";
    setTimeout(() => {
      if (buttonEl.textContent === "PDF downloaded") {
        buttonEl.textContent = buttonEl.id === "reopened-pdf" ? "Export saved PDF" : "Export PDF";
      }
    }, 2000);
  }
}

async function refreshBackendStatus() {
  try {
    const response = await fetch("/api/health");
    const data = await readJsonSafe(response).catch(() => null);
    if (!response.ok || data?.backend !== "node") {
      backendStatus = {available: false};
      renderAiBox();
      const histStatus = byId("history-status");
      if (histStatus) {
        histStatus.textContent =
          "Report history requires the Node backend (start with node server.js).";
      }
      renderReportHistoryList([]);
      return;
    }
    backendStatus = {available: true, ...data};
    renderAiBox();
    renderInvestigationPanel();
    if (data.database?.connected) {
      await loadReportHistory();
    } else {
      const histStatus = byId("history-status");
      if (histStatus) {
        histStatus.dataset.state = "error";
        histStatus.textContent = data.database?.configured
          ? "Database connection failed: " + (data.database.error || "unavailable")
          : "Report database unavailable: " + (data.database?.error || "disabled.");
      }
      renderReportHistoryList([]);
    }
  } catch {
    backendStatus = {available: false};
    renderAiBox();
    renderInvestigationPanel();
  }
}

function initInvestigationStarters() {
  const wrap = byId("investigation-starters");
  if (!wrap) return;
  wrap.replaceChildren(...INVESTIGATION_STARTERS.map(question => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "starter-chip";
    btn.textContent = question;
    btn.addEventListener("click", () => {
      const input = byId("investigation-input");
      if (input) input.value = question;
      return submitInvestigation(question);
    });
    return btn;
  }));
}

function inferInvestigationEntityActions(answerText, findings, context) {
  const combined = [answerText || "", ...(findings || [])].join(" ").toLowerCase();
  const actions = [];
  const seen = new Set();
  const pushAction = action => {
    const key = action.kind + ":" + (action.borough || action.agency || action.anomalyKey || "");
    if (seen.has(key)) return;
    seen.add(key);
    actions.push(action);
  };

  for (const b of context?.stats?.boroughs || []) {
    if (b.borough && b.borough !== "UNSPECIFIED" && combined.includes(b.borough.toLowerCase())) {
      pushAction({kind: "borough", borough: b.borough, label: "Filter " + b.borough});
    }
  }
  for (const ag of (context?.stats?.agencies || []).slice(0, 5)) {
    if (ag.agency && ag.agency !== "UNSPECIFIED" && new RegExp("\\b" + ag.agency.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "i").test(combined)) {
      pushAction({kind: "queueAgency", agency: ag.agency, label: "Queue: " + ag.agency});
    }
  }
  const q = context?.warnings?.quality || {};
  if (q.closedWhileOpenCount > 0 && /non-closed|closed date.*open|open.*closed date/i.test(combined)) {
    pushAction({kind: "anomaly", anomalyKey: "closedWhileOpen", label: "Inspect " + q.closedWhileOpenCount + " Open+ClosedDate"});
  }
  if (q.closedBeforeCreatedCount > 0 && /earlier than created|closed before|negative/i.test(combined)) {
    pushAction({kind: "anomaly", anomalyKey: "closedBeforeCreated", label: "Inspect " + q.closedBeforeCreatedCount + " closed-before-created"});
  }
  return actions.slice(0, 4);
}

function renderInvestigationStatus() {
  const statusEl = byId("investigation-status");
  if (!statusEl) return;
  delete statusEl.dataset.state;
  if (investigationPending) {
    statusEl.textContent = "Investigating verified dataset facts with Gemini…";
  } else if (!requests.length) {
    statusEl.textContent = "Load a CSV dataset to start investigating.";
  } else if (backendStatus && backendStatus.available === false) {
    statusEl.textContent = "Node backend not active — run node server.js with GEMINI_API_KEY to use the AI Investigation Agent.";
  } else if (backendStatus && backendStatus.gemini?.configured === false) {
    statusEl.dataset.state = "error";
    statusEl.textContent = "GEMINI_API_KEY is not configured on the server. Investigation agent requires a live key.";
  } else {
    const last = investigationTurns[investigationTurns.length - 1];
    if (last?.role === "error") {
      statusEl.dataset.state = "error";
      statusEl.textContent = last.text;
    } else if (last?.role === "assistant") {
      statusEl.dataset.state = "ok";
      statusEl.textContent = "Verified response grounded against active dataset view.";
    } else {
      statusEl.textContent = "Ask a question about the active filtered dataset or choose a suggested prompt below.";
    }
  }
}

function renderInvestigationPanel() {
  const scopeChip = byId("investigation-scope-chip");
  if (scopeChip) {
    scopeChip.textContent = currentReportData?.scopeLabel || "Active view";
  }

  const sendBtn = byId("investigation-send");
  if (sendBtn) {
    sendBtn.disabled = investigationPending || !requests.length;
    sendBtn.textContent = investigationPending ? "Investigating…" : "Ask agent";
  }
  const clearBtn = byId("investigation-clear");
  if (clearBtn) {
    clearBtn.disabled = investigationPending || !investigationTurns.length;
  }
  for (const btn of byId("investigation-starters")?.children || []) {
    btn.disabled = investigationPending || !requests.length;
  }

  renderInvestigationStatus();

  const threadEl = byId("investigation-thread");
  if (!threadEl) return;

  if (!investigationTurns.length) {
    const empty = document.createElement("p");
    empty.className = "no-data";
    empty.textContent = "No investigation messages yet. Ask a question above or select one of the suggested prompts.";
    threadEl.replaceChildren(empty);
    return;
  }

  threadEl.replaceChildren(...investigationTurns.map(turn => {
    const card = document.createElement("article");
    card.className = "chat-turn chat-turn-" + turn.role;

    const roleEl = document.createElement("span");
    roleEl.className = "chat-role";
    roleEl.textContent = turn.role === "user"
      ? "Analyst" + (turn.scopeLabel ? " · " + turn.scopeLabel : "")
      : turn.role === "error"
        ? "Investigation error"
        : "Civic Pulse Investigation Agent" + (turn.model ? " · " + turn.model : "");

    const textEl = document.createElement("p");
    textEl.className = "chat-answer";
    textEl.textContent = turn.text;

    card.append(roleEl, textEl);

    if (turn.role === "assistant") {
      if (turn.findings?.length) {
        const fHead = document.createElement("span");
        fHead.className = "chat-subhead";
        fHead.textContent = "Verified findings";
        const ul = document.createElement("ul");
        ul.className = "chat-bullets";
        ul.replaceChildren(...turn.findings.map(item => {
          const li = document.createElement("li");
          li.textContent = item;
          return li;
        }));
        card.append(fHead, ul);
      }

      if (turn.limitations?.length) {
        const lHead = document.createElement("span");
        lHead.className = "chat-subhead";
        lHead.textContent = "Data & scope limitations";
        const ul = document.createElement("ul");
        ul.className = "chat-bullets";
        ul.replaceChildren(...turn.limitations.map(item => {
          const li = document.createElement("li");
          li.textContent = item;
          return li;
        }));
        card.append(lHead, ul);
      }

      const evWrap = document.createElement("div");
      evWrap.className = "report-evidence";
      for (const id of turn.evidenceIds || []) {
        const inspectBtn = document.createElement("button");
        inspectBtn.type = "button";
        inspectBtn.className = "evidence-action";
        inspectBtn.textContent = "Inspect #" + id;
        inspectBtn.addEventListener("click", () => inspectCitedId(id, turn.fallbackRecords || []));
        evWrap.append(inspectBtn);

        const visibleMatch = visibleRows().find(r => String(r.id) === String(id));
        if (visibleMatch) {
          const locBtn = document.createElement("button");
          locBtn.type = "button";
          locBtn.className = "evidence-action";
          locBtn.textContent = "Locate #" + id;
          locBtn.addEventListener("click", () => locateRequest(visibleMatch));
          evWrap.append(locBtn);
        }
      }
      for (const action of turn.entityActions || []) {
        const actBtn = document.createElement("button");
        actBtn.type = "button";
        actBtn.className = "evidence-action";
        actBtn.textContent = action.label;
        actBtn.addEventListener("click", () => applyEvidenceAction(action));
        evWrap.append(actBtn);
      }
      if (evWrap.children.length) {
        card.append(evWrap);
      }

      if (turn.suggestedFollowUps?.length) {
        const fWrap = document.createElement("div");
        fWrap.className = "starter-chips";
        for (const follow of turn.suggestedFollowUps) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "starter-chip";
          btn.textContent = follow;
          btn.disabled = investigationPending;
          btn.addEventListener("click", () => {
            const input = byId("investigation-input");
            if (input) input.value = follow;
            return submitInvestigation(follow);
          });
          fWrap.append(btn);
        }
        card.append(fWrap);
      }
    }

    return card;
  }));
}

async function submitInvestigation(rawQuestion) {
  const question = String(rawQuestion || "").trim();
  if (!question || investigationPending || !requests.length) return;

  const visible = visibleRows();
  const snap = latestRenderSnapshot || {};
  const context = buildInvestigationContext(requests, visible, {
    datasetIdentity: loadedSourceTitle || "Loaded CSV dataset",
    filterSummary: activeFilterSummary(),
    filterScope: currentReportPayload?.filterScope || {},
    question,
    datasetWin: snap.datasetWin,
    viewWin: snap.viewWin,
    boroughStats: snap.boroughStats,
    queueOverview: snap.queueOverview,
    agencyBacklog: snap.agencyBacklog,
    limits: snap.limits,
    meanHours: snap.meanHours,
    medianHours: snap.medianHours,
    shiftReport: currentReportData,
  });

  const historyPayload = investigationTurns
    .filter(t => t.role === "user" || t.role === "assistant")
    .slice(-6)
    .map(t => ({role: t.role, text: t.text}));

  investigationTurns.push({
    role: "user",
    text: question,
    scopeLabel: currentReportData?.scopeLabel || "",
  });
  investigationPending = true;
  renderInvestigationPanel();

  try {
    const response = await fetch("/api/investigate", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({question, context, history: historyPayload}),
    });
    const data = await readJsonSafe(response).catch(() => null);
    if (!response.ok || !data?.ok || !data?.investigation) {
      throw new Error(
        data?.error || (response.status === 404
          ? "Investigation endpoint requires Node backend (start with node server.js)."
          : "Investigation request failed (HTTP " + response.status + ").")
      );
    }

    const inv = data.investigation;
    investigationTurns.push({
      role: "assistant",
      text: inv.answer,
      findings: inv.findings || [],
      evidenceIds: inv.evidenceIds || [],
      fallbackRecords: context.supportingRecords || [],
      entityActions: inferInvestigationEntityActions(inv.answer, inv.findings, context),
      limitations: inv.limitations || [],
      suggestedFollowUps: inv.suggestedFollowUps || [],
      model: data.model || null,
    });
  } catch (error) {
    investigationTurns.push({
      role: "error",
      text: error instanceof Error ? error.message : String(error),
    });
  } finally {
    investigationPending = false;
    renderInvestigationPanel();
  }
}

function showTable(visible) {
  const pages = Math.max(1, Math.ceil(visible.length / pageSize));
  currentPage = Math.max(0, Math.min(currentPage, pages - 1));
  const first = currentPage * pageSize;
  const sorted = [...visible].sort(compareRows);
  const pageSlice = sorted.slice(first, first + pageSize);
  const rows = pageSlice.map(requestRow);
  if (!rows.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 7;
    cell.className = "no-data";
    cell.textContent = "No requests to show.";
    row.append(cell);
    rows.push(row);
  }
  byId("requests").replaceChildren(...rows);
  byId("page-label").textContent = visible.length
    ? (first + 1) + "–" + Math.min(visible.length, first + pageSize) + " of " + numbers.format(visible.length)
    : "0 requests";
  byId("prev").disabled = currentPage === 0;
  byId("next").disabled = currentPage === pages - 1;

  const locateBanner = byId("locate-banner");
  const locateText = byId("locate-text");
  if (locateBanner && locateText) {
    const showBanner = highlightedRecord !== null && pageSlice.includes(highlightedRecord);
    locateBanner.hidden = !showBanner;
    if (showBanner) {
      locateText.textContent =
        "Highlighted request #" + (highlightedRecord.id || "—") +
        " on page " + (currentPage + 1) + " of " + pages + ".";
    }
  }
}

function render() {
  const visible = visibleRows();
  const datasetWin = sampleWindow(requests);
  const win = requests.length && visible.length === requests.length ? datasetWin : sampleWindow(visible);
  const q = win.quality;
  const totalLoaded = requests.length;
  const queueOverview = priorityQueue(visible);
  const agencyBacklog = byAgencyBacklog(visible);
  const meanHours = meanElapsed(visible);
  const medianHours = medianElapsed(visible);

  byId("count").textContent = numbers.format(visible.length);
  const countNote = byId("count-note");
  if (countNote) {
    const share = totalLoaded ? ((visible.length / totalLoaded) * 100).toFixed(1) : "0.0";
    countNote.textContent = totalLoaded
      ? (visible.length === totalLoaded
          ? "100% of loaded extract"
          : share + "% of " + numbers.format(totalLoaded) + " loaded")
      : "No dataset loaded";
  }

  const unresolvedEl = byId("unresolved-count");
  if (unresolvedEl) unresolvedEl.textContent = numbers.format(q.unresolvedCount);
  const unresolvedNote = byId("unresolved-note");
  if (unresolvedNote) {
    const pct = visible.length ? ((q.unresolvedCount / visible.length) * 100).toFixed(1) : "0.0";
    const oldest = queueOverview.items[0]?.ageText;
    unresolvedNote.textContent = visible.length
      ? pct + "% of view" + (oldest ? " · oldest " + oldest : "")
      : "Non-Closed status";
  }

  byId("elapsed").textContent = hoursText(meanHours);
  const elapsedNote = byId("elapsed-note");
  if (elapsedNote) {
    elapsedNote.textContent = q.validClosedCount
      ? "Across " + numbers.format(q.validClosedCount) + " valid Closed " +
        plural(q.validClosedCount, "request")
      : "No valid Closed durations";
  }

  const medianEl = byId("median-elapsed");
  if (medianEl) medianEl.textContent = hoursText(medianHours);
  const medianNote = byId("median-note");
  if (medianNote) {
    medianNote.textContent = q.validClosedCount
      ? "50th percentile (" + numbers.format(q.validClosedCount) + " Closed)"
      : "No valid Closed durations";
  }

  const evidenceBar = byId("active-evidence");
  const evidenceText = byId("evidence-text");
  if (evidenceBar && evidenceText) {
    const parts = [];
    if (selectedDay) parts.push("Created day: " + selectedDay);
    if (selectedAnomaly && ANOMALY_FILTERS[selectedAnomaly]) {
      parts.push("Anomaly: " + ANOMALY_FILTERS[selectedAnomaly].label);
    }
    evidenceBar.hidden = !parts.length;
    if (parts.length) {
      evidenceText.textContent =
        "Visual evidence filter — " + parts.join(" · ") +
        " (" + numbers.format(visible.length) + " " + plural(visible.length, "row") + ")";
    }
  }

  const stats = boroughMetrics(visible);
  const limits = buildComparisonLimits(
    requests.length ? datasetWin : win,
    win,
    stats
  );
  latestRenderSnapshot = {
    datasetWin: requests.length ? datasetWin : win,
    viewWin: win,
    boroughStats: stats,
    queueOverview,
    agencyBacklog,
    limits,
    meanHours,
    medianHours,
  };
  renderSimulator(visible, latestRenderSnapshot);
  showShiftReport(visible, latestRenderSnapshot);
  renderInvestigationPanel();
  showBoroughComparison(stats);
  dayChart(byId("day-chart"), daily(visible), {
    selected: selectedDay,
    onSelect: day => {
      selectedDay = selectedDay === day ? "" : day;
      newView();
    },
  });
  showQueue(visible);
  showReliability(visible, stats, {
    datasetWin: requests.length ? datasetWin : win,
    viewWin: win,
    limits,
  });
  showTable(visible);
}

function showFile(text, title) {
  if (!text || !text.trim()) {
    throw new Error("The CSV file is empty.");
  }
  const nextRequests = prepare(readRequests(text));
  requests = nextRequests;
  loadedSourceTitle = title;

  currentPage = 0;
  selectedDay = "";
  selectedAnomaly = "";
  showAllQueue = false;
  highlightedRecord = null;
  if (byId("queue-agency")) byId("queue-agency").value = "";
  if (byId("queue-band")) byId("queue-band").value = "";
  selectOptions(borough, distinct(requests, "borough"), "All boroughs");
  selectOptions(problem, distinct(requests, "problem"), "All problems");
  byId("source-name").textContent = title;
  const status = byId("status");
  delete status.dataset.state;
  status.textContent = numbers.format(requests.length) + " " + plural(requests.length, "request") + " loaded";
  render();
}

function showUploadError(fileName, error) {
  const message = error instanceof Error ? error.message : String(error);
  const status = byId("status");
  status.dataset.state = "error";
  if (loadedSourceTitle) {
    byId("source-name").textContent =
      "Previously loaded: " + loadedSourceTitle + " (failed to open " + fileName + ")";
    status.textContent =
      "Failed to load \"" + fileName + "\": " + message +
      " Still showing previously loaded dataset (" + loadedSourceTitle + ").";
  } else {
    byId("source-name").textContent = "Failed to load " + fileName;
    status.textContent = "Failed to load \"" + fileName + "\": " + message;
  }
}

function newView() {
  currentPage = 0;
  highlightedRecord = null;
  render();
}

byId("filters").addEventListener("submit", event => event.preventDefault());
byId("filters").addEventListener("reset", event => {
  event.preventDefault();
  borough.value = "";
  problem.value = "";
  selectedDay = "";
  selectedAnomaly = "";
  newView();
});
byId("evidence-clear")?.addEventListener("click", () => {
  selectedDay = "";
  selectedAnomaly = "";
  newView();
});
byId("dialog-close")?.addEventListener("click", () => {
  const dialog = byId("record-dialog");
  if (dialog) {
    if (typeof dialog.close === "function") dialog.close();
    else dialog.open = false;
  }
});
byId("record-dialog")?.addEventListener("click", event => {
  const dialog = byId("record-dialog");
  if (event.target === dialog && typeof dialog.close === "function") {
    dialog.close();
  }
});
borough.addEventListener("change", newView);
problem.addEventListener("change", newView);
for (const button of boroughMetricButtons) {
  button.addEventListener("click", () => {
    const mode = button.dataset.boroughMetric;
    if (!mode || mode === boroughMetricMode) return;
    boroughMetricMode = mode;
    const visible = visibleRows();
    const stats = boroughMetrics(visible);
    showBoroughComparison(stats);
  });
}
byId("queue-agency")?.addEventListener("change", () => {
  showAllQueue = false;
  showQueue(visibleRows());
});
byId("queue-band")?.addEventListener("change", () => {
  showAllQueue = false;
  showQueue(visibleRows());
});
byId("queue-reset")?.addEventListener("click", () => {
  if (byId("queue-agency")) byId("queue-agency").value = "";
  if (byId("queue-band")) byId("queue-band").value = "";
  showAllQueue = false;
  showQueue(visibleRows());
});
byId("queue-more")?.addEventListener("click", () => {
  showAllQueue = !showAllQueue;
  showQueue(visibleRows());
});
byId("locate-clear")?.addEventListener("click", () => {
  highlightedRecord = null;
  render();
});
byId("prev").addEventListener("click", () => { currentPage--; highlightedRecord = null; render(); });
byId("next").addEventListener("click", () => { currentPage++; highlightedRecord = null; render(); });
byId("report-copy")?.addEventListener("click", async () => {
  const copyBtn = byId("report-copy");
  if (!copyBtn || !currentReportSummary) return;
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(currentReportSummary);
      copyBtn.textContent = "Copied";
    } else {
      copyBtn.textContent = "Clipboard unavailable";
    }
  } catch {
    copyBtn.textContent = "Copy blocked";
  }
});
byId("report-ai-btn")?.addEventListener("click", generateAiReport);
byId("report-save")?.addEventListener("click", saveCurrentReport);
byId("history-refresh")?.addEventListener("click", loadReportHistory);
byId("report-export-pdf")?.addEventListener("click", () => {
  triggerPdfDownload(buildPersistDocument(), byId("report-export-pdf"));
});
byId("reopened-pdf")?.addEventListener("click", () => {
  triggerPdfDownload(currentReopenedReport, byId("reopened-pdf"));
});
byId("reopened-close")?.addEventListener("click", () => {
  const box = byId("reopened-report-box");
  if (box) box.hidden = true;
  currentReopenedReport = null;
});
byId("investigation-form")?.addEventListener("submit", event => {
  event.preventDefault();
  const input = byId("investigation-input");
  const q = input?.value?.trim() || "";
  if (!q || investigationPending || !requests.length) return;
  if (input) input.value = "";
  return submitInvestigation(q);
});
byId("investigation-clear")?.addEventListener("click", () => {
  if (investigationPending) return;
  investigationTurns = [];
  renderInvestigationPanel();
});
const refreshSimulatorAndReport = () => {
  const visible = visibleRows();
  const snap = latestRenderSnapshot || {datasetWin: sampleWindow(requests)};
  renderSimulator(visible, snap);
  if (byId("sim-include-report")?.checked) {
    showShiftReport(visible, snap);
  }
};
byId("sim-form")?.addEventListener("submit", event => {
  event.preventDefault();
  refreshSimulatorAndReport();
});
for (const simInputId of ["sim-oldest-n", "sim-threshold-days", "sim-agency-n"]) {
  byId(simInputId)?.addEventListener("change", refreshSimulatorAndReport);
}
byId("sim-include-report")?.addEventListener("change", () => {
  showShiftReport(visibleRows(), latestRenderSnapshot || {});
});
byId("sim-reset")?.addEventListener("click", () => {
  if (byId("sim-oldest-n")) byId("sim-oldest-n").value = "20";
  if (byId("sim-threshold-days")) byId("sim-threshold-days").value = "7";
  if (byId("sim-agency-n")) byId("sim-agency-n").value = "20";
  if (byId("sim-include-report")) byId("sim-include-report").checked = false;
  renderSimulator(visibleRows(), latestRenderSnapshot || {datasetWin: sampleWindow(requests)});
  showShiftReport(visibleRows(), latestRenderSnapshot || {});
});

upload.addEventListener("change", async () => {
  const file = upload.files[0];
  if (!file) return;
  const version = ++loadVersion;
  upload.value = "";
  try {
    const text = await file.text();
    if (version === loadVersion) showFile(text, file.name);
  } catch (error) {
    if (version === loadVersion) showUploadError(file.name, error);
  }
});

async function openSample() {
  try {
    const response = await fetch("data/requests.csv");
    if (!response.ok) throw new Error("Could not open the sample CSV.");
    const text = await response.text();
    if (!loadVersion) showFile(text, "NYC Open Data · August request sample");
  } catch (error) {
    if (!loadVersion) {
      const message = error instanceof Error ? error.message : String(error);
      const status = byId("status");
      status.dataset.state = "error";
      status.textContent = message + " Use Open CSV to choose a file.";
      byId("source-name").textContent = "Sample CSV unavailable";
      render();
    }
  }
}

byId("prev").disabled = true;
byId("next").disabled = true;
initInvestigationStarters();
openSample();
if (typeof window !== "undefined") {
  refreshBackendStatus();
}
