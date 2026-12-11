import {readRequests} from "./csv.js";
import {
  PRIORITY_BANDS,
  byBorough,
  daily,
  distinct,
  meanElapsed,
  medianElapsed,
  prepare,
  priorityQueue,
  sampleWindow,
  snapshotTimestamp,
} from "./counts.js";
import {boroughChart, dayChart} from "./charts.js";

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
let showAllQueue = false;
let highlightedRecord = null;
const sortButtons = [...document.querySelectorAll("[data-sort]")];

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
    if (index === 5) {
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
  return requests.filter(row => (!borough.value || row.borough === borough.value) &&
    (!problem.value || row.problem === problem.value));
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

function showReliability(visible) {
  const windowsEl = byId("reliability-windows");
  const anomaliesEl = byId("reliability-anomalies");
  if (!windowsEl || !anomaliesEl) return;

  const sourceRows = requests.length ? requests : visible;
  const datasetWin = sampleWindow(sourceRows);
  const viewWin = sampleWindow(visible);
  const snapLabel = formatSnapshotLabel(datasetWin.snapshotStamp);

  const summaryEl = byId("reliability-summary");
  if (summaryEl) {
    summaryEl.textContent = datasetWin.totalRows
      ? numbers.format(viewWin.totalRows) + " rows in active view · " +
        numbers.format(datasetWin.totalRows) + " total loaded · " +
        datasetWin.days.length + " sampled day(s)"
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
    li.textContent = day.day + ": " + numbers.format(day.count) +
      " requests (" + day.earliestTime.slice(0, 5) + "–" + day.latestTime.slice(0, 5) + ")";
    return li;
  });
  if (!windowItems.length) {
    const li = document.createElement("li");
    li.textContent = "No readable Created Date windows in this view.";
    windowItems.push(li);
  }
  windowsEl.replaceChildren(...windowItems);

  const q = viewWin.quality;
  const anomalyLines = [
    numbers.format(q.validClosedCount) + " valid Closed requests included in mean/median closure times.",
    numbers.format(q.unresolvedCount) + " unresolved (non-Closed) requests excluded from closure averages.",
    numbers.format(q.closedWhileOpenCount) + " non-Closed rows carry a populated Closed Date (treated as unresolved).",
    numbers.format(q.closedBeforeCreatedCount) + " Closed rows have Closed Date earlier than Created Date (excluded from closure times).",
    numbers.format(q.invalidCreatedCount + q.invalidClosedCount) + " rows have invalid date strings (" +
      numbers.format(q.invalidCreatedCount) + " Created, " + numbers.format(q.invalidClosedCount) + " Closed).",
  ];
  anomaliesEl.replaceChildren(...anomalyLines.map(text => {
    const li = document.createElement("li");
    li.textContent = text;
    return li;
  }));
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
  const win = sampleWindow(visible);
  const q = win.quality;
  const totalLoaded = requests.length;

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
    const queueOverview = priorityQueue(visible);
    const oldest = queueOverview.items[0]?.ageText;
    unresolvedNote.textContent = visible.length
      ? pct + "% of view" + (oldest ? " · oldest " + oldest : "")
      : "Non-Closed status";
  }

  byId("elapsed").textContent = hoursText(meanElapsed(visible));
  const elapsedNote = byId("elapsed-note");
  if (elapsedNote) {
    elapsedNote.textContent = q.validClosedCount
      ? "Across " + numbers.format(q.validClosedCount) + " valid Closed requests"
      : "No valid Closed durations";
  }

  const medianEl = byId("median-elapsed");
  if (medianEl) medianEl.textContent = hoursText(medianElapsed(visible));
  const medianNote = byId("median-note");
  if (medianNote) {
    medianNote.textContent = q.validClosedCount
      ? "50th percentile (" + numbers.format(q.validClosedCount) + " Closed)"
      : "No valid Closed durations";
  }

  boroughChart(byId("borough-chart"), byBorough(visible));
  dayChart(byId("day-chart"), daily(visible));
  showQueue(visible);
  showReliability(visible);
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
  showAllQueue = false;
  highlightedRecord = null;
  if (byId("queue-agency")) byId("queue-agency").value = "";
  if (byId("queue-band")) byId("queue-band").value = "";
  selectOptions(borough, distinct(requests, "borough"), "All boroughs");
  selectOptions(problem, distinct(requests, "problem"), "All problems");
  byId("source-name").textContent = title;
  const status = byId("status");
  delete status.dataset.state;
  status.textContent = numbers.format(requests.length) + " requests loaded";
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
  newView();
});
borough.addEventListener("change", newView);
problem.addEventListener("change", newView);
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
openSample();
