import {readRequests} from "./csv.js";
import {byBorough, daily, distinct, meanElapsed, prepare} from "./counts.js";
import {boroughChart, dayChart} from "./charts.js";

const byId = id => document.getElementById(id);
const numbers = new Intl.NumberFormat("en-US");
const pageSize = 12;
const borough = byId("borough");
const problem = byId("problem");
const upload = byId("upload");
let requests = [];
let loadedSourceTitle = "";
let currentPage = 0;
let loadVersion = 0;
let sortField = "createdStamp";
let sortDirection = -1;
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
  const cells = [
    request.id, request.created, request.problem, request.borough, request.agency,
    request.status, hoursText(request.elapsed),
  ];
  for (const value of cells) {
    const cell = document.createElement("td");
    cell.textContent = value || "—";
    row.append(cell);
  }
  return row;
}

function showTable(visible) {
  const pages = Math.max(1, Math.ceil(visible.length / pageSize));
  currentPage = Math.max(0, Math.min(currentPage, pages - 1));
  const first = currentPage * pageSize;
  const rows = [...visible].sort(compareRows).slice(first, first + pageSize).map(requestRow);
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
}

function render() {
  const visible = requests.filter(row => (!borough.value || row.borough === borough.value) &&
    (!problem.value || row.problem === problem.value));
  byId("count").textContent = numbers.format(visible.length);
  byId("elapsed").textContent = hoursText(meanElapsed(visible));
  boroughChart(byId("borough-chart"), byBorough(visible));
  dayChart(byId("day-chart"), daily(visible));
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
byId("prev").addEventListener("click", () => { currentPage--; render(); });
byId("next").addEventListener("click", () => { currentPage++; render(); });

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
