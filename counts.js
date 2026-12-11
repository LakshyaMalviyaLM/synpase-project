const hour = 3600000;
const intFmt = new Intl.NumberFormat("en-US");
const fmtCount = n => intFmt.format(n);

function clock(year, month, day, hours, minutes, seconds) {
  const value = new Date(Date.UTC(year, month - 1, day, hours, minutes, seconds));
  if (value.getUTCFullYear() !== year || value.getUTCMonth() !== month - 1 ||
      value.getUTCDate() !== day || hours > 23 || minutes > 59 || seconds > 59) {
    return null;
  }
  return value.getTime();
}

function timestamp(text) {
  if (!text) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(text);
  if (iso) {
    const base = clock(...iso.slice(1, 7).map(part => Number(part || 0)));
    if (base === null || !iso[7]) return base;
    if (iso[7].toUpperCase() === "Z") return base;
    const tz = /^([+-])(\d{2}):?(\d{2})$/.exec(iso[7]);
    if (!tz) return null;
    const oh = Number(tz[2]);
    const om = Number(tz[3]);
    if (oh > 23 || om > 59) return null;
    const offsetMs = (tz[1] === "+" ? 1 : -1) * (oh * 60 + om) * 60000;
    return base - offsetMs;
  }

  const parts = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([AP]M))?)?$/i.exec(text);
  if (!parts) return null;
  const [, month, day, year, h, m, s, period] = parts;
  let hours = Number(h || 0);
  if (period) {
    if (hours < 1 || hours > 12) return null;
    hours = hours % 12 + (period.toUpperCase() === "PM" ? 12 : 0);
  }
  return clock(Number(year), Number(month), Number(day), hours, Number(m || 0), Number(s || 0));
}

function isClosedStatus(row) {
  return (row.status || "").trim().toLowerCase() === "closed";
}

function resolveCreatedStamp(row) {
  return row.createdStamp !== undefined ? row.createdStamp : timestamp(row.created);
}

function resolveClosedStamp(row) {
  return row.closedStamp !== undefined ? row.closedStamp : timestamp(row.closed);
}

function validElapsedTimes(rows) {
  return rows
    .filter(row => isClosedStatus(row) && Number.isFinite(row.elapsed) && row.elapsed >= 0)
    .map(row => row.elapsed);
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function snapshotTimestamp(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  let max = null;
  for (const row of rows) {
    for (const stamp of [resolveCreatedStamp(row), resolveClosedStamp(row)]) {
      if (Number.isFinite(stamp) && (max === null || stamp > max)) {
        max = stamp;
      }
    }
  }
  return max;
}

export function prepare(rows) {
  const parsed = rows.map(row => {
    const createdStamp = timestamp(row.created);
    const closedStamp = timestamp(row.closed);
    const closedText = (row.closed || "").trim();
    const isClosed = isClosedStatus(row);
    const isUnresolved = !isClosed;
    const hasInvalidCreated = createdStamp === null;
    const hasInvalidClosed = Boolean(closedText) && closedStamp === null;
    const hasClosedWhileOpen = isUnresolved && Boolean(closedText);
    const hasClosedBeforeCreated = isClosed && createdStamp !== null &&
      closedStamp !== null && closedStamp < createdStamp;
    const elapsed = isClosed && createdStamp !== null && closedStamp !== null && closedStamp >= createdStamp
      ? (closedStamp - createdStamp) / hour
      : null;
    return {
      ...row,
      borough: (row.borough || "").trim().toUpperCase(),
      createdStamp,
      closedStamp,
      day: createdStamp === null ? "" : new Date(createdStamp).toISOString().slice(0, 10),
      isUnresolved,
      elapsed,
      hasInvalidCreated,
      hasInvalidClosed,
      hasClosedWhileOpen,
      hasClosedBeforeCreated,
    };
  });

  const asOf = snapshotTimestamp(parsed);
  return parsed.map(row => ({
    ...row,
    ageHours: row.isUnresolved && row.createdStamp !== null && asOf !== null && asOf >= row.createdStamp
      ? (asOf - row.createdStamp) / hour
      : null,
  }));
}

export function distinct(rows, field) {
  return [...new Set(rows.map(row => row[field]).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right));
}

function countBy(rows, field) {
  const counts = new Map();
  for (const row of rows) {
    const value = row[field];
    if (value) counts.set(value, (counts.get(value) || 0) + 1);
  }
  return [...counts.entries()];
}

export function daily(rows) {
  return countBy(rows, "day").sort(([left], [right]) => left.localeCompare(right));
}

export function byBorough(rows) {
  return countBy(rows, "borough").sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export function meanElapsed(rows) {
  const times = validElapsedTimes(rows);
  if (!times.length) return null;
  return times.reduce((sum, time) => sum + time, 0) / times.length;
}

export function medianElapsed(rows) {
  return median(validElapsedTimes(rows));
}

export function byAgencyBacklog(rows) {
  const unresolved = rows.filter(row => row.isUnresolved ?? !isClosedStatus(row));
  const totalUnresolved = unresolved.length;
  if (!totalUnresolved) return [];

  const groups = new Map();
  for (const row of unresolved) {
    const agency = (row.agency || "").trim() || "UNSPECIFIED";
    if (!groups.has(agency)) groups.set(agency, []);
    groups.get(agency).push(row);
  }

  return [...groups.entries()].map(([agency, records]) => {
    const problemCounts = new Map();
    let oldestAgeHours = null;

    for (const row of records) {
      const problem = (row.problem || "").trim() || "Unspecified";
      problemCounts.set(problem, (problemCounts.get(problem) || 0) + 1);
      if (Number.isFinite(row.ageHours) && row.ageHours >= 0 &&
          (oldestAgeHours === null || row.ageHours > oldestAgeHours)) {
        oldestAgeHours = row.ageHours;
      }
    }

    const [topProblem, topProblemCount] = [...problemCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];

    const sortedRecords = [...records].sort((a, b) => {
      const aAge = Number.isFinite(a.ageHours) ? a.ageHours : -1;
      const bAge = Number.isFinite(b.ageHours) ? b.ageHours : -1;
      if (bAge !== aAge) return bAge - aAge;
      return String(a.id || "").localeCompare(String(b.id || ""));
    });

    return {
      agency,
      count: records.length,
      backlogShare: (records.length / totalUnresolved) * 100,
      oldestAgeHours,
      topProblem,
      topProblemCount,
      records: sortedRecords,
    };
  }).sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    const aOld = a.oldestAgeHours ?? -1;
    const bOld = b.oldestAgeHours ?? -1;
    if (bOld !== aOld) return bOld - aOld;
    return a.agency.localeCompare(b.agency);
  });
}

export function boroughMetrics(rows) {
  const groups = new Map();
  for (const row of rows) {
    const borough = (row.borough || "").trim().toUpperCase() || "UNSPECIFIED";
    if (!groups.has(borough)) groups.set(borough, []);
    groups.get(borough).push(row);
  }

  return [...groups.entries()].map(([borough, groupRows]) => {
    const totalCount = groupRows.length;
    const unresolvedCount = groupRows.filter(row => row.isUnresolved ?? !isClosedStatus(row)).length;
    const validTimes = validElapsedTimes(groupRows);
    const closedValidCount = validTimes.length;
    return {
      borough,
      totalCount,
      unresolvedCount,
      unresolvedPct: totalCount ? (unresolvedCount / totalCount) * 100 : 0,
      closedValidCount,
      medianCloseHours: median(validTimes),
      meanCloseHours: closedValidCount
        ? validTimes.reduce((sum, time) => sum + time, 0) / closedValidCount
        : null,
    };
  }).sort((a, b) => b.totalCount - a.totalCount || a.borough.localeCompare(b.borough));
}

export function sampleWindow(rows) {
  const snapshotStamp = snapshotTimestamp(rows);
  const byDay = new Map();
  let unresolvedCount = 0;
  let validClosedCount = 0;
  let closedWithBlankDateCount = 0;
  let closedWithInvalidDateCount = 0;
  let closedWhileOpenCount = 0;
  let closedBeforeCreatedCount = 0;
  let invalidCreatedCount = 0;
  let invalidClosedCount = 0;
  let missingBoroughCount = 0;
  let missingAgencyCount = 0;
  let missingProblemCount = 0;
  let missingClosedDateCount = 0;

  for (const row of rows) {
    const createdStamp = resolveCreatedStamp(row);
    const closedStamp = resolveClosedStamp(row);
    const closedText = (row.closed || "").trim();
    const boroughText = (row.borough || "").trim().toUpperCase();
    const agencyText = (row.agency || "").trim().toUpperCase();
    const problemText = (row.problem || "").trim().toUpperCase();
    const isClosed = isClosedStatus(row);

    if (!boroughText || boroughText === "UNSPECIFIED") missingBoroughCount++;
    if (!agencyText || agencyText === "UNSPECIFIED") missingAgencyCount++;
    if (!problemText || problemText === "UNSPECIFIED") missingProblemCount++;
    if (!closedText) missingClosedDateCount++;

    if (createdStamp === null) {
      invalidCreatedCount++;
    } else {
      const day = row.day || new Date(createdStamp).toISOString().slice(0, 10);
      const entry = byDay.get(day) || {day, count: 0, earliestStamp: createdStamp, latestStamp: createdStamp};
      entry.count++;
      if (createdStamp < entry.earliestStamp) entry.earliestStamp = createdStamp;
      if (createdStamp > entry.latestStamp) entry.latestStamp = createdStamp;
      byDay.set(day, entry);
    }

    if (Boolean(closedText) && closedStamp === null) invalidClosedCount++;

    if (!isClosed) {
      unresolvedCount++;
      if (closedText) closedWhileOpenCount++;
    } else {
      if (!closedText) closedWithBlankDateCount++;
      if (Boolean(closedText) && closedStamp === null) closedWithInvalidDateCount++;
      if (createdStamp !== null && closedStamp !== null && closedStamp < createdStamp) {
        closedBeforeCreatedCount++;
      }
      const elapsed = row.elapsed !== undefined
        ? row.elapsed
        : (createdStamp !== null && closedStamp !== null && closedStamp >= createdStamp
            ? (closedStamp - createdStamp) / hour
            : null);
      if (Number.isFinite(elapsed) && elapsed >= 0) {
        validClosedCount++;
      }
    }
  }

  const days = [...byDay.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .map(entry => {
      const spanHours = (entry.latestStamp - entry.earliestStamp) / hour;
      return {
        ...entry,
        spanHours,
        isPartialDay: spanHours < 20,
        earliestTime: new Date(entry.earliestStamp).toISOString().slice(11, 19),
        latestTime: new Date(entry.latestStamp).toISOString().slice(11, 19),
      };
    });

  const partialDayCount = days.filter(day => day.isPartialDay).length;
  const spans = days.map(day => day.spanHours);
  const minSpanHours = spans.length ? Math.min(...spans) : null;
  const maxSpanHours = spans.length ? Math.max(...spans) : null;

  return {
    totalRows: rows.length,
    snapshotStamp,
    days,
    coverage: {
      dayCount: days.length,
      partialDayCount,
      minSpanHours,
      maxSpanHours,
      hasUnevenCoverage: days.length > 1 && (maxSpanHours - minSpanHours) >= 2,
      dayChartTruncated: days.length > 20,
      dayChartHiddenCount: Math.max(0, days.length - 20),
    },
    quality: {
      totalRows: rows.length,
      unresolvedCount,
      validClosedCount,
      closedWithBlankDateCount,
      closedWithInvalidDateCount,
      closedWhileOpenCount,
      closedBeforeCreatedCount,
      invalidCreatedCount,
      invalidClosedCount,
      missingBoroughCount,
      missingAgencyCount,
      missingProblemCount,
      missingClosedDateCount,
    },
  };
}

function pluralWord(count, singular, plural = singular + "s") {
  return count === 1 ? singular : plural;
}

export function buildComparisonLimits(datasetWin, viewWin, boroughStats = []) {
  if (!datasetWin?.totalRows || !viewWin?.totalRows) {
    return [
      "No records match the active view — adjust filters or open a CSV to evaluate coverage and comparison limits.",
    ];
  }

  const limits = [];
  const days = viewWin.days || [];
  const cov = viewWin.coverage || {};
  const q = viewWin.quality || {};

  if (!days.length) {
    limits.push(
      "No readable Created Date timestamps exist in this view, so daily intake trends and unresolved ages cannot be compared."
    );
  } else {
    if (cov.partialDayCount > 0) {
      const spanRange = cov.minSpanHours.toFixed(1) === cov.maxSpanHours.toFixed(1)
        ? cov.minSpanHours.toFixed(1) + " h"
        : cov.minSpanHours.toFixed(1) + "–" + cov.maxSpanHours.toFixed(1) + " h";
      if (cov.partialDayCount === days.length) {
        limits.push(
          "Incomplete daily coverage: all " + days.length + " sampled " +
          pluralWord(days.length, "day") + " span partial hours (" + spanRange +
          ") rather than full 24-hour citywide volume — not representative of all NYC requests."
        );
      } else {
        limits.push(
          "Incomplete daily coverage: " + cov.partialDayCount + " of " + days.length +
          " sampled " + pluralWord(days.length, "day") +
          " cover partial time windows (<20 h span), so daily totals are not directly comparable to full days."
        );
      }
    } else {
      limits.push(
        "Sample covers " + days.length + " " + pluralWord(days.length, "day") +
        " with >=20 h daily Created Date spans, but remains scoped to this uploaded extract rather than all NYC requests."
      );
    }

    if (cov.hasUnevenCoverage) {
      const bySpan = [...days].sort((a, b) => a.spanHours - b.spanHours || a.day.localeCompare(b.day));
      const shortest = bySpan[0];
      const longest = bySpan[bySpan.length - 1];
      limits.push(
        "Uneven cutoff windows: " + shortest.day + " ends at " + shortest.latestTime.slice(0, 5) +
        " (" + shortest.spanHours.toFixed(1) + " h span) vs " + longest.day + " ending at " +
        longest.latestTime.slice(0, 5) + " (" + longest.spanHours.toFixed(1) +
        " h span); compare day-to-day counts cautiously."
      );
    }
  }

  if (cov.dayChartTruncated) {
    limits.push(
      "Daily chart limit: the Requests by day chart shows only the latest 20 of " +
      days.length + " readable " + pluralWord(days.length, "day") + " (" +
      cov.dayChartHiddenCount + " earlier " + pluralWord(cov.dayChartHiddenCount, "day") + " omitted)."
    );
  }

  limits.push(
    "Borough counts and unresolved totals represent raw extract volume without population, geographic area, or service-level normalization."
  );

  const smallSamples = (boroughStats || []).filter(
    b => b.totalCount > 0 && (b.totalCount < 30 || b.closedValidCount < 30)
  );
  if (smallSamples.length) {
    const listText = smallSamples.map(b => {
      if (b.totalCount < 30) {
        return b.borough + " (" + b.totalCount + " " + pluralWord(b.totalCount, "row") + ")";
      }
      return b.borough + " (" + b.closedValidCount + " valid Closed " +
        pluralWord(b.closedValidCount, "row") + ")";
    }).join(", ");
    limits.push(
      "Small-sample warning: " + listText + " — percentages and closure times on small counts (<30) fluctuate widely."
    );
  }

  const missingParts = [];
  if (q.missingBoroughCount) missingParts.push(q.missingBoroughCount + " unspecified/blank Borough");
  if (q.missingAgencyCount) missingParts.push(q.missingAgencyCount + " missing Agency");
  if (q.missingProblemCount) missingParts.push(q.missingProblemCount + " missing Problem");
  if (missingParts.length) {
    limits.push(
      "Missing category values in active view (" + missingParts.join(", ") +
      ") affect group-level comparisons and remain grouped under Unspecified."
    );
  }

  const snapText = viewWin.snapshotStamp !== null
    ? new Date(viewWin.snapshotStamp).toISOString().slice(0, 16).replace("T", " ")
    : datasetWin.snapshotStamp !== null
      ? new Date(datasetWin.snapshotStamp).toISOString().slice(0, 16).replace("T", " ")
      : "unavailable";
  limits.push(
    "Review-priority bands measure unresolved age relative to the dataset snapshot (" +
    snapText + "), not live clock time, safety risk, or shared physical locations."
  );

  return limits;
}

export const PRIORITY_BANDS = ["Critical", "High", "Medium", "Recent", "Unknown"];

export function priorityBand(ageHours) {
  if (!Number.isFinite(ageHours) || ageHours < 0) {
    return {key: "Unknown", label: "Unknown age", rule: "missing or invalid Created Date"};
  }
  const days = ageHours / 24;
  if (days >= 30) return {key: "Critical", label: "Critical", rule: "30+ days open"};
  if (days >= 7) return {key: "High", label: "High", rule: "7 to <30 days open"};
  if (days >= 1) return {key: "Medium", label: "Medium", rule: "1 to <7 days open"};
  return {key: "Recent", label: "Recent", rule: "<1 day open"};
}

function formatAgeLabel(ageHours) {
  if (!Number.isFinite(ageHours) || ageHours < 0) return "Unknown";
  if (ageHours >= 24) return (ageHours / 24).toFixed(1) + " d";
  return ageHours.toFixed(1) + " h";
}

function compareQueueIds(leftId, rightId) {
  const a = String(leftId ?? "").trim();
  const b = String(rightId ?? "").trim();
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const diff = BigInt(a) - BigInt(b);
    if (diff !== 0n) return diff < 0n ? -1 : 1;
  }
  return a.localeCompare(b);
}

export function priorityQueue(rows, options = {}) {
  const agencyBacklog = byAgencyBacklog(rows);
  const bandCounts = Object.fromEntries(PRIORITY_BANDS.map(band => [band, 0]));
  if (!agencyBacklog.length) {
    return {totalUnresolved: 0, bandCounts, agencies: [], items: []};
  }

  const totalUnresolved = agencyBacklog.reduce((sum, entry) => sum + entry.count, 0);
  const problemCounts = new Map();
  for (const group of agencyBacklog) {
    for (const row of group.records) {
      const problem = (row.problem || "").trim() || "Unspecified";
      problemCounts.set(problem, (problemCounts.get(problem) || 0) + 1);
    }
  }

  const allItems = [];
  for (const group of agencyBacklog) {
    for (const row of group.records) {
      const ageHours = Number.isFinite(row.ageHours) && row.ageHours >= 0 ? row.ageHours : null;
      const bandInfo = priorityBand(ageHours);
      bandCounts[bandInfo.key]++;

      const problem = (row.problem || "").trim() || "Unspecified";
      const borough = (row.borough || "").trim().toUpperCase() || "UNSPECIFIED";
      const status = (row.status || "").trim() || "Unresolved";
      const problemCount = problemCounts.get(problem) || 1;
      const ageText = formatAgeLabel(ageHours);
      const ageClause = ageHours !== null
        ? "Open " + ageText + " (" + bandInfo.key + ": " + bandInfo.rule + ")"
        : "Age unavailable (" + bandInfo.rule + ")";
      const agencyClause = group.agency + " holds " + group.count + "/" + totalUnresolved +
        " unresolved (" + group.backlogShare.toFixed(1) + "%)";
      const problemClause = problem + " (" + problemCount + " open in view)";
      const qualityClause = row.hasClosedWhileOpen
        ? ' · Note: Closed Date populated while status is "' + status + '"'
        : "";

      allItems.push({
        record: row,
        id: row.id || "—",
        agency: group.agency,
        problem,
        borough,
        created: row.created || "—",
        status,
        ageHours,
        ageDays: ageHours !== null ? ageHours / 24 : null,
        ageText,
        band: bandInfo.key,
        bandLabel: bandInfo.label,
        bandRule: bandInfo.rule,
        agencyCount: group.count,
        agencyShare: group.backlogShare,
        problemCount,
        reason: ageClause + " · " + agencyClause + " · " + problemClause + qualityClause,
      });
    }
  }

  allItems.sort((a, b) => {
    const aValid = a.ageHours !== null ? 1 : 0;
    const bValid = b.ageHours !== null ? 1 : 0;
    if (bValid !== aValid) return bValid - aValid;
    if (a.ageHours !== null && b.ageHours !== null && b.ageHours !== a.ageHours) {
      return b.ageHours - a.ageHours;
    }
    if (b.agencyCount !== a.agencyCount) return b.agencyCount - a.agencyCount;
    if (b.problemCount !== a.problemCount) return b.problemCount - a.problemCount;
    return compareQueueIds(a.id, b.id);
  });

  const agencyFilter = (options.agency || "").trim();
  const bandFilter = (options.band || "").trim();
  const items = allItems.filter(item =>
    (!agencyFilter || item.agency === agencyFilter) &&
    (!bandFilter || item.band === bandFilter)
  );

  return {
    totalUnresolved,
    bandCounts,
    agencies: agencyBacklog.map(({agency, count}) => ({agency, count})),
    items,
  };
}

function formatSnapStamp(stamp) {
  if (!Number.isFinite(stamp)) return "unavailable";
  return new Date(stamp).toISOString().slice(0, 16).replace("T", " ");
}

function longestClosedRecord(rows) {
  let best = null;
  for (const row of rows) {
    if (!isClosedStatus(row) || !Number.isFinite(row.elapsed) || row.elapsed < 0) continue;
    if (!best || row.elapsed > best.elapsed ||
        (row.elapsed === best.elapsed && compareQueueIds(row.id, best.id) < 0)) {
      best = row;
    }
  }
  return best;
}

export function buildShiftReport(datasetRows, viewRows = datasetRows, context = {}) {
  const datasetList = Array.isArray(datasetRows) ? datasetRows : [];
  const viewList = Array.isArray(viewRows) ? viewRows : [];
  const datasetWin = context.datasetWin || sampleWindow(datasetList);
  const viewWin = context.viewWin || (viewList === datasetList ? datasetWin : sampleWindow(viewList));
  const bStats = context.boroughStats || boroughMetrics(viewList);
  const queue = context.queueOverview || priorityQueue(viewList);
  const agencyBacklog = context.agencyBacklog || byAgencyBacklog(viewList);
  const limits = context.limits || buildComparisonLimits(datasetWin, viewWin, bStats);
  const meanHours = context.meanHours !== undefined ? context.meanHours : meanElapsed(viewList);
  const medianHours = context.medianHours !== undefined ? context.medianHours : medianElapsed(viewList);
  const snapStamp = datasetWin.snapshotStamp !== null ? datasetWin.snapshotStamp : viewWin.snapshotStamp;
  const snapLabel = formatSnapStamp(snapStamp);

  if (!datasetWin.totalRows) {
    return {
      snapshotLabel: snapLabel,
      scopeLabel: "No dataset loaded",
      footnote: "Load a CSV file to generate an evidence-linked shift report.",
      items: [],
      limits,
      textSummary: "Civic Pulse AI · Shift Report\nNo dataset loaded.",
    };
  }

  const isFiltered = viewWin.totalRows !== datasetWin.totalRows || Boolean(context.filterSummary);
  const scopeLabel = isFiltered
    ? "Filtered view: " + fmtCount(viewWin.totalRows) + " of " + fmtCount(datasetWin.totalRows) + " rows"
    : "Full extract: " + fmtCount(datasetWin.totalRows) + " " + pluralWord(datasetWin.totalRows, "row");

  if (!viewWin.totalRows) {
    const emptySummary = "0 of " + fmtCount(datasetWin.totalRows) + " loaded " +
      pluralWord(datasetWin.totalRows, "row") + " match the active filters" +
      (context.filterSummary ? " (" + context.filterSummary + ")" : "") + ".";
    return {
      snapshotLabel: snapLabel,
      scopeLabel,
      footnote: "Deterministic local synthesis · Snapshot " + snapLabel + " · Clear active filters to inspect extract rows.",
      items: [
        {
          id: "scope",
          tag: "Scope",
          tone: "neutral",
          summary: emptySummary,
          evidence: [{kind: "clearFilters", label: "Clear active filters"}],
        },
      ],
      limits,
      textSummary: "Civic Pulse AI · Evidence-Linked Shift Report\nSnapshot: " + snapLabel + "\n" + emptySummary,
    };
  }

  const items = [];
  const viewPct = ((viewWin.totalRows / datasetWin.totalRows) * 100).toFixed(1);
  const days = viewWin.days || [];
  const peakDay = days.length
    ? [...days].sort((a, b) => b.count - a.count || a.day.localeCompare(b.day))[0]
    : null;
  const scopeEvidence = [];
  let scopeText = "Active view covers " + fmtCount(viewWin.totalRows) + " of " + fmtCount(datasetWin.totalRows) +
    " loaded " + pluralWord(datasetWin.totalRows, "row") + " (" + viewPct + "%)" +
    (context.filterSummary ? " [" + context.filterSummary + "]" : "") +
    " across " + fmtCount(days.length) + " sampled " + pluralWord(days.length, "day") +
    " as of snapshot " + snapLabel + ".";
  if (peakDay) {
    const partialNote = peakDay.isPartialDay
      ? ", " + peakDay.spanHours.toFixed(1) + " h partial window — not full 24h NYC intake"
      : "";
    scopeText += " Peak sampled day is " + peakDay.day + " with " + fmtCount(peakDay.count) + " " +
      pluralWord(peakDay.count, "request") + " (" + peakDay.earliestTime.slice(0, 5) +
      "–" + peakDay.latestTime.slice(0, 5) + partialNote + ").";
    scopeEvidence.push({kind: "day", day: peakDay.day, label: "Filter " + peakDay.day});
  }
  scopeEvidence.push({kind: "section", target: "reliability", label: "Coverage windows"});
  items.push({
    id: "scope",
    tag: "Scope",
    tone: "neutral",
    summary: scopeText,
    evidence: scopeEvidence,
  });

  if (queue.totalUnresolved > 0) {
    const topAgency = agencyBacklog[0];
    const oldestItem = queue.items[0] || null;
    const unresolvedShare = ((queue.totalUnresolved / viewWin.totalRows) * 100).toFixed(1);
    const critCount = queue.bandCounts.Critical || 0;
    const highCount = queue.bandCounts.High || 0;
    const unkCount = queue.bandCounts.Unknown || 0;
    let backlogText = fmtCount(queue.totalUnresolved) + " of " + fmtCount(viewWin.totalRows) + " " +
      pluralWord(viewWin.totalRows, "row") + " remain unresolved (" + unresolvedShare + "%): " +
      fmtCount(critCount) + " Critical (30+ d), " + fmtCount(highCount) + " High (7–<30 d)" +
      (unkCount ? ", " + fmtCount(unkCount) + " Unknown age" : "") + ".";
    if (topAgency) {
      backlogText += " Top agency backlog is " + topAgency.agency + " with " +
        fmtCount(topAgency.count) + "/" + fmtCount(queue.totalUnresolved) + " unresolved (" +
        topAgency.backlogShare.toFixed(1) + "%), led by " + topAgency.topProblem +
        " (" + fmtCount(topAgency.topProblemCount) + ").";
    }
    if (oldestItem) {
      backlogText += " Oldest tracked case is #" + oldestItem.id + " (" + oldestItem.agency +
        ", " + oldestItem.borough + "), open " + oldestItem.ageText + ".";
    }
    const backlogEvidence = [];
    if (oldestItem?.record) {
      backlogEvidence.push({kind: "record", record: oldestItem.record, label: "Inspect #" + oldestItem.id});
      backlogEvidence.push({kind: "locate", record: oldestItem.record, label: "Locate #" + oldestItem.id + " in log"});
    }
    if (topAgency) {
      backlogEvidence.push({kind: "queueAgency", agency: topAgency.agency, label: "Queue: " + topAgency.agency});
    }
    items.push({
      id: "backlog",
      tag: "Backlog",
      tone: critCount > 0 ? "warn" : "neutral",
      summary: backlogText,
      evidence: backlogEvidence,
    });
  } else {
    items.push({
      id: "backlog",
      tag: "Backlog",
      tone: "ok",
      summary: "0 unresolved requests in this view (all " + fmtCount(viewWin.totalRows) + " matching " +
        pluralWord(viewWin.totalRows, "row") + " carry Closed status).",
      evidence: [],
    });
  }

  const q = viewWin.quality;
  const closedExclusions = q.unresolvedCount + q.closedWithBlankDateCount +
    q.closedWithInvalidDateCount + q.closedBeforeCreatedCount +
    (q.invalidCreatedCount ? viewList.filter(r => isClosedStatus(r) && r.createdStamp === null).length : 0);
  const turnaroundEvidence = [];
  if (q.validClosedCount > 0 && meanHours !== null && medianHours !== null) {
    const longest = longestClosedRecord(viewList);
    const skewRatio = medianHours > 0 ? meanHours / medianHours : null;
    let turnText = "Valid Closed turnaround spans " + fmtCount(q.validClosedCount) + " of " +
      fmtCount(viewWin.totalRows) + " " + pluralWord(viewWin.totalRows, "row") + " (" +
      fmtCount(viewWin.totalRows - q.validClosedCount) + " excluded): median " +
      medianHours.toFixed(1) + " h vs mean " + meanHours.toFixed(1) + " h.";
    if (skewRatio !== null && skewRatio >= 2 && longest) {
      turnText += " Mean is " + skewRatio.toFixed(1) + "x higher than median because long-tail closures (up to " +
        longest.elapsed.toFixed(1) + " h on #" + longest.id + ") pull the average upward.";
    } else if (longest) {
      turnText += " Longest valid Closed case is #" + longest.id + " (" + longest.elapsed.toFixed(1) + " h).";
    }
    if (longest) {
      turnaroundEvidence.push({
        kind: "record",
        record: longest,
        label: "Inspect longest Closed (#" + longest.id + ")",
      });
    }
    if (q.closedBeforeCreatedCount > 0) {
      turnaroundEvidence.push({
        kind: "anomaly",
        anomalyKey: "closedBeforeCreated",
        label: "Inspect " + fmtCount(q.closedBeforeCreatedCount) + " closed-before-created",
      });
    }
    items.push({
      id: "turnaround",
      tag: "Turnaround",
      tone: "neutral",
      summary: turnText,
      evidence: turnaroundEvidence,
    });
  } else {
    if (q.unresolvedCount > 0) {
      turnaroundEvidence.push({
        kind: "anomaly",
        anomalyKey: "unresolved",
        label: "Inspect " + fmtCount(q.unresolvedCount) + " unresolved",
      });
    }
    items.push({
      id: "turnaround",
      tag: "Turnaround",
      tone: "warn",
      summary: "No valid Closed turnaround durations available in this view (" +
        fmtCount(closedExclusions) + " excluded rows: non-Closed, blank/invalid Closed Date, or closed before creation).",
      evidence: turnaroundEvidence,
    });
  }

  const namedBoroughs = bStats.filter(b => b.borough !== "UNSPECIFIED" && b.totalCount > 0);
  const boroughCandidates = namedBoroughs.length ? namedBoroughs : bStats.filter(b => b.totalCount > 0);
  if (boroughCandidates.length) {
    const highestUnresolved = [...boroughCandidates].sort(
      (a, b) => b.unresolvedPct - a.unresolvedPct || b.unresolvedCount - a.unresolvedCount ||
        a.borough.localeCompare(b.borough)
    )[0];
    const medianPool = boroughCandidates.filter(b => b.medianCloseHours !== null);
    const slowestMedian = medianPool.length
      ? [...medianPool].sort((a, b) => b.medianCloseHours - a.medianCloseHours || a.borough.localeCompare(b.borough))[0]
      : null;
    const smallBoroughs = boroughCandidates.filter(b => b.totalCount < 30 || b.closedValidCount < 30);

    let bText = "";
    const bEvidence = [];
    if (highestUnresolved) {
      bText += "Highest unresolved share is " + highestUnresolved.borough + " at " +
        highestUnresolved.unresolvedPct.toFixed(1) + "% (" + fmtCount(highestUnresolved.unresolvedCount) + "/" +
        fmtCount(highestUnresolved.totalCount) + " " + pluralWord(highestUnresolved.totalCount, "row") + ").";
      bEvidence.push({kind: "boroughMetric", mode: "unresolved", label: "Compare Unresolved %"});
      if (highestUnresolved.borough !== "UNSPECIFIED") {
        bEvidence.push({kind: "borough", borough: highestUnresolved.borough, label: "Filter " + highestUnresolved.borough});
      }
    }
    if (slowestMedian) {
      bText += " Slowest median valid closure is " + slowestMedian.borough + " at " +
        slowestMedian.medianCloseHours.toFixed(1) + " h (n=" + fmtCount(slowestMedian.closedValidCount) + " Closed).";
      bEvidence.push({kind: "boroughMetric", mode: "median", label: "Compare Median h"});
    }
    if (smallBoroughs.length) {
      bText += " Small-sample caution (<30 obs) on " + smallBoroughs.map(b => b.borough).join(", ") + ".";
    } else {
      bText += " Raw borough counts are not population-normalized.";
    }
    items.push({
      id: "boroughs",
      tag: "Boroughs",
      tone: smallBoroughs.length ? "warn" : "neutral",
      summary: bText.trim(),
      evidence: bEvidence,
    });
  }

  const closedInvalidOrBlank = q.closedWithBlankDateCount + q.closedWithInvalidDateCount;
  const anomalyParts = [];
  const caveatEvidence = [];
  if (q.closedWhileOpenCount > 0) {
    anomalyParts.push(q.closedWhileOpenCount + " non-Closed " + pluralWord(q.closedWhileOpenCount, "row") + " with Closed Date");
    caveatEvidence.push({kind: "anomaly", anomalyKey: "closedWhileOpen", label: "Inspect " + q.closedWhileOpenCount + " Open+ClosedDate"});
  }
  if (q.closedBeforeCreatedCount > 0) {
    anomalyParts.push(q.closedBeforeCreatedCount + " closed-before-created");
    if (!turnaroundEvidence.some(e => e.kind === "anomaly" && e.anomalyKey === "closedBeforeCreated")) {
      caveatEvidence.push({kind: "anomaly", anomalyKey: "closedBeforeCreated", label: "Inspect " + q.closedBeforeCreatedCount + " negative duration"});
    }
  }
  if (closedInvalidOrBlank > 0) {
    anomalyParts.push(closedInvalidOrBlank + " Closed blank/invalid Closed Date");
    caveatEvidence.push({kind: "anomaly", anomalyKey: "closedInvalidOrBlank", label: "Inspect " + closedInvalidOrBlank + " Closed missing date"});
  }
  if (q.invalidCreatedCount > 0 || q.invalidClosedCount > 0) {
    anomalyParts.push((q.invalidCreatedCount + q.invalidClosedCount) + " invalid date strings");
    caveatEvidence.push({kind: "anomaly", anomalyKey: "invalidDates", label: "Inspect invalid dates"});
  }
  const missingCatCount = q.missingBoroughCount + q.missingAgencyCount + q.missingProblemCount;
  if (missingCatCount > 0) {
    anomalyParts.push(missingCatCount + " missing Borough/Agency/Problem entries");
    caveatEvidence.push({kind: "anomaly", anomalyKey: "missingFields", label: "Inspect missing categories"});
  }

  const caveatText = anomalyParts.length
    ? "Tracked data-quality limits in view: " + anomalyParts.join("; ") +
      ". All review-priority ages reflect snapshot " + snapLabel +
      ", and extract totals do not represent all NYC 311 demand."
    : "No timestamp or missing-category anomalies detected in this view, though review-priority ages reflect snapshot " +
      snapLabel + " and extract totals remain non-representative of all NYC.";

  items.push({
    id: "caveats",
    tag: "Caveats",
    tone: anomalyParts.length ? "warn" : "neutral",
    summary: caveatText,
    evidence: caveatEvidence,
  });

  const textSummary = [
    "Civic Pulse AI · Evidence-Linked Shift Report",
    scopeLabel + " · Snapshot: " + snapLabel,
    "",
    ...items.map(item => "[" + item.tag + "] " + item.summary),
    "",
    "Comparison limitations:",
    ...limits.map(line => "- " + line),
  ].join("\n");

  return {
    snapshotLabel: snapLabel,
    scopeLabel,
    footnote: "Deterministic local synthesis · No external AI API · Snapshot " + snapLabel +
      " · Extract totals are not representative of all NYC.",
    items,
    limits,
    textSummary,
  };
}

function problemMetrics(rows) {
  const groups = new Map();
  for (const row of rows) {
    const problem = (row.problem || "").trim() || "Unspecified";
    if (!groups.has(problem)) groups.set(problem, []);
    groups.get(problem).push(row);
  }
  return [...groups.entries()].map(([problem, groupRows]) => {
    const totalCount = groupRows.length;
    const unresolvedCount = groupRows.filter(r => r.isUnresolved ?? !isClosedStatus(r)).length;
    const validTimes = validElapsedTimes(groupRows);
    const closedValidCount = validTimes.length;
    const med = median(validTimes);
    return {
      problem,
      totalCount,
      unresolvedCount,
      closedValidCount,
      medianCloseHours: med !== null ? Number(med.toFixed(1)) : null,
      meanCloseHours: closedValidCount
        ? Number((validTimes.reduce((s, t) => s + t, 0) / closedValidCount).toFixed(1))
        : null,
    };
  });
}

function recordFlags(row) {
  const flags = [];
  if (row.hasClosedWhileOpen) flags.push("closedWhileOpen");
  if (row.hasClosedBeforeCreated) flags.push("closedBeforeCreated");
  if (row.hasInvalidCreated) flags.push("invalidCreated");
  if (row.hasInvalidClosed) flags.push("invalidClosed");
  if (!row.borough || row.borough === "UNSPECIFIED") flags.push("missingBorough");
  if (!(row.agency || "").trim()) flags.push("missingAgency");
  if (!(row.problem || "").trim()) flags.push("missingProblem");
  return flags;
}

function serializeSupportRecord(row) {
  const ageHours = row.isUnresolved && Number.isFinite(row.ageHours) && row.ageHours >= 0
    ? Number(row.ageHours.toFixed(1))
    : null;
  return {
    id: row.id || "—",
    status: row.status || "—",
    agency: (row.agency || "").trim() || "UNSPECIFIED",
    borough: (row.borough || "").trim().toUpperCase() || "UNSPECIFIED",
    problem: (row.problem || "").trim() || "Unspecified",
    created: row.created || "",
    closed: row.closed || "",
    elapsedHours: Number.isFinite(row.elapsed) ? Number(row.elapsed.toFixed(1)) : null,
    ageHours,
    ageText: ageHours !== null ? formatAgeLabel(ageHours) : (row.isUnresolved ? "Unknown" : null),
    flags: recordFlags(row),
  };
}

export function buildInvestigationContext(datasetRows, viewRows = datasetRows, options = {}) {
  const datasetList = Array.isArray(datasetRows) ? datasetRows : [];
  const viewList = Array.isArray(viewRows) ? viewRows : [];
  const datasetWin = options.datasetWin || sampleWindow(datasetList);
  const viewWin = options.viewWin || (viewList === datasetList ? datasetWin : sampleWindow(viewList));
  const bStats = options.boroughStats || boroughMetrics(viewList);
  const queue = options.queueOverview || priorityQueue(viewList);
  const agencyBacklog = options.agencyBacklog || byAgencyBacklog(viewList);
  const limits = options.limits || buildComparisonLimits(datasetWin, viewWin, bStats);
  const meanHours = options.meanHours !== undefined ? options.meanHours : meanElapsed(viewList);
  const medianHours = options.medianHours !== undefined ? options.medianHours : medianElapsed(viewList);
  const snapStamp = datasetWin.snapshotStamp !== null ? datasetWin.snapshotStamp : viewWin.snapshotStamp;
  const snapLabel = formatSnapStamp(snapStamp);

  const shiftReport = options.shiftReport || buildShiftReport(datasetList, viewList, {
    datasetWin,
    viewWin,
    boroughStats: bStats,
    queueOverview: queue,
    agencyBacklog,
    limits,
    meanHours,
    medianHours,
    filterSummary: options.filterSummary || "",
  });

  const pMetrics = problemMetrics(viewList);
  const topUnresolvedProblems = [...pMetrics]
    .filter(p => p.unresolvedCount > 0)
    .sort((a, b) => b.unresolvedCount - a.unresolvedCount || b.totalCount - a.totalCount || a.problem.localeCompare(b.problem))
    .slice(0, 8);
  const longestMedianProblems = [...pMetrics]
    .filter(p => p.closedValidCount >= 5 && p.medianCloseHours !== null)
    .sort((a, b) => b.medianCloseHours - a.medianCloseHours || b.closedValidCount - a.closedValidCount || a.problem.localeCompare(b.problem))
    .slice(0, 8);

  const maxRecords = 24;
  const supportingRecords = [];
  const seenIds = new Set();
  const pushRecord = row => {
    if (!row || supportingRecords.length >= maxRecords) return;
    const key = String(row.id ?? "").trim();
    if (!key || seenIds.has(key)) return;
    seenIds.add(key);
    supportingRecords.push(serializeSupportRecord(row));
  };

  // Match entities mentioned in question first (bounded up to 6)
  const qLower = String(options.question || "").toLowerCase();
  if (qLower) {
    let qMatches = 0;
    for (const row of viewList) {
      if (qMatches >= 6) break;
      const idText = String(row.id || "").toLowerCase();
      const bText = (row.borough || "").toLowerCase();
      const aText = (row.agency || "").toLowerCase();
      const pText = (row.problem || "").toLowerCase();
      if ((idText && qLower.includes(idText)) ||
          (bText && bText !== "unspecified" && qLower.includes(bText)) ||
          (aText && aText.length >= 2 && qLower.includes(aText)) ||
          (pText && pText.length >= 4 && qLower.includes(pText))) {
        const before = supportingRecords.length;
        pushRecord(row);
        if (supportingRecords.length > before) qMatches++;
      }
    }
  }

  for (const item of queue.items.slice(0, 6)) pushRecord(item.record);
  for (const ag of agencyBacklog.slice(0, 3)) {
    for (const rec of ag.records.slice(0, 2)) pushRecord(rec);
  }
  const longestClosed = [...viewList]
    .filter(r => isClosedStatus(r) && Number.isFinite(r.elapsed) && r.elapsed >= 0)
    .sort((a, b) => b.elapsed - a.elapsed || compareQueueIds(a.id, b.id))
    .slice(0, 4);
  for (const rec of longestClosed) pushRecord(rec);

  for (const rec of viewList.filter(r => r.hasClosedWhileOpen).slice(0, 2)) pushRecord(rec);
  for (const rec of viewList.filter(r => r.hasClosedBeforeCreated).slice(0, 2)) pushRecord(rec);
  for (const rec of viewList.filter(r => r.hasInvalidCreated || r.hasInvalidClosed).slice(0, 2)) pushRecord(rec);

  const q = viewWin.quality;
  const viewTotal = viewWin.totalRows;

  return {
    scope: {
      datasetIdentity: options.datasetIdentity || "Loaded 311 CSV dataset",
      totalDatasetRows: datasetWin.totalRows,
      activeViewRows: viewTotal,
      viewSharePct: datasetWin.totalRows ? Number(((viewTotal / datasetWin.totalRows) * 100).toFixed(1)) : 0,
      filterSummary: options.filterSummary || "",
      filterScope: options.filterScope || {},
      snapshotLabel: snapLabel,
      dayCount: viewWin.days.length,
      partialDayCount: viewWin.coverage.partialDayCount,
      days: viewWin.days.map(d => ({
        day: d.day,
        count: d.count,
        earliestTime: d.earliestTime.slice(0, 5),
        latestTime: d.latestTime.slice(0, 5),
        spanHours: Number(d.spanHours.toFixed(1)),
        isPartialDay: d.isPartialDay,
      })),
    },
    stats: {
      unresolvedCount: q.unresolvedCount,
      unresolvedPct: viewTotal ? Number(((q.unresolvedCount / viewTotal) * 100).toFixed(1)) : 0,
      validClosedCount: q.validClosedCount,
      meanCloseHours: meanHours !== null ? Number(meanHours.toFixed(1)) : null,
      medianCloseHours: medianHours !== null ? Number(medianHours.toFixed(1)) : null,
      bandCount: PRIORITY_BANDS.length,
      bandCounts: queue.bandCounts,
      boroughCount: bStats.length,
      agencies: agencyBacklog.slice(0, 12).map(a => ({
        agency: a.agency,
        unresolvedCount: a.count,
        backlogSharePct: Number(a.backlogShare.toFixed(1)),
        oldestAgeHours: a.oldestAgeHours !== null ? Number(a.oldestAgeHours.toFixed(1)) : null,
        oldestAgeDays: a.oldestAgeHours !== null ? Number((a.oldestAgeHours / 24).toFixed(1)) : null,
        topProblem: a.topProblem,
        topProblemCount: a.topProblemCount,
      })),
      boroughs: bStats.map(b => ({
        borough: b.borough,
        totalCount: b.totalCount,
        unresolvedCount: b.unresolvedCount,
        unresolvedPct: Number(b.unresolvedPct.toFixed(1)),
        closedValidCount: b.closedValidCount,
        medianCloseHours: b.medianCloseHours !== null ? Number(b.medianCloseHours.toFixed(1)) : null,
        meanCloseHours: b.meanCloseHours !== null ? Number(b.meanCloseHours.toFixed(1)) : null,
      })),
      topUnresolvedProblems,
      longestMedianProblems,
    },
    supportingRecords,
    warnings: {
      quality: q,
      limits,
    },
    shiftSummary: {
      scopeLabel: shiftReport.scopeLabel,
      items: (shiftReport.items || []).map(({id, tag, summary}) => ({id, tag, summary})),
    },
    allowedIds: supportingRecords.map(r => r.id).filter(id => id && id !== "—"),
  };
}

function clampSimLimit(value, fallback, min = 1, max = 500) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, Math.floor(n));
}

function clampThresholdDays(value, fallback = 7) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(3650, n);
}

function distributionList(items, picker) {
  const counts = new Map();
  for (const item of items) {
    const key = picker(item) || "UNSPECIFIED";
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({name, count}))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

function ageDistribution(items) {
  const bandCounts = Object.fromEntries(PRIORITY_BANDS.map(band => [band, 0]));
  const ages = [];
  for (const item of items) {
    const band = priorityBand(item.ageHours).key;
    bandCounts[band]++;
    if (Number.isFinite(item.ageHours) && item.ageHours >= 0) {
      ages.push(item.ageHours);
    }
  }
  return {
    classifiedCount: ages.length,
    unknownCount: items.length - ages.length,
    minHours: ages.length ? Number(Math.min(...ages).toFixed(1)) : null,
    maxHours: ages.length ? Number(Math.max(...ages).toFixed(1)) : null,
    medianHours: ages.length ? Number(median(ages).toFixed(1)) : null,
    bandCounts,
  };
}

export function simulateDecisionStrategies(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const oldestLimit = clampSimLimit(options.oldestLimit, 20, 1, 500);
  const thresholdDays = clampThresholdDays(options.thresholdDays, 7);
  const agencyLimit = clampSimLimit(options.agencyLimit, 20, 1, 500);

  const snapStamp = Number.isFinite(options.snapshotStamp)
    ? options.snapshotStamp
    : snapshotTimestamp(list);
  const snapshotLabel = formatSnapStamp(snapStamp);

  const queue = priorityQueue(list);
  const agenciesRanked = byAgencyBacklog(list);
  const allUnresolved = queue.items;
  const totalRowsInView = list.length;
  const totalUnresolved = allUnresolved.length;
  const excludedClosedCount = totalRowsInView - totalUnresolved;

  const itemByRecord = new Map(allUnresolved.map(item => [item.record, item]));
  const datedOldestItems = allUnresolved.filter(item => Number.isFinite(item.ageHours) && item.ageHours >= 0);
  const unknownDateItems = allUnresolved.filter(item => !Number.isFinite(item.ageHours) || item.ageHours < 0);

  // Strategy A: Oldest N dated unresolved requests (missing dates excluded from age ranking)
  const oldestSelected = datedOldestItems.slice(0, oldestLimit);

  // Strategy B: Unresolved requests with age >= thresholdDays * 24 hours
  const thresholdHours = thresholdDays * 24;
  const thresholdSelected = datedOldestItems.filter(item => item.ageHours >= thresholdHours);

  // Strategy C: Largest agency backlog first (ties broken deterministically by count desc, oldestAge desc, agency asc)
  const agencySelected = [];
  for (const group of agenciesRanked) {
    if (agencySelected.length >= agencyLimit) break;
    for (const rec of group.records) {
      if (agencySelected.length >= agencyLimit) break;
      const item = itemByRecord.get(rec);
      if (item) agencySelected.push(item);
    }
  }

  const strategiesRaw = [
    {
      key: "oldestFirst",
      title: "A. Oldest First",
      ruleLabel: "Top " + fmtCount(oldestLimit) + " oldest dated unresolved " + pluralWord(oldestLimit, "request"),
      items: oldestSelected,
      excludedUnknownDateCount: unknownDateItems.length,
    },
    {
      key: "ageThreshold",
      title: "B. Age Threshold",
      ruleLabel: "Unresolved requests open >= " + thresholdDays + " " + pluralWord(thresholdDays, "day") + " (" + thresholdHours.toFixed(0) + " h)",
      items: thresholdSelected,
      excludedUnknownDateCount: unknownDateItems.length,
    },
    {
      key: "largestAgency",
      title: "C. Largest Agency Backlog",
      ruleLabel: "Up to " + fmtCount(agencyLimit) + " " + pluralWord(agencyLimit, "request") +
        " ordered by agency backlog count, oldest age, then agency name",
      items: agencySelected,
      excludedUnknownDateCount: 0,
      topAgency: agenciesRanked[0]?.agency || null,
    },
  ];

  const setsByKey = new Map(
    strategiesRaw.map(s => [s.key, new Set(s.items.map(item => item.record))])
  );

  const strategies = {};
  for (const entry of strategiesRaw) {
    const ownSet = setsByKey.get(entry.key);
    const otherKeys = strategiesRaw.map(s => s.key).filter(k => k !== entry.key);
    const overlapWith = {};
    for (const k of otherKeys) {
      const otherSet = setsByKey.get(k);
      let count = 0;
      for (const rec of ownSet) {
        if (otherSet.has(rec)) count++;
      }
      overlapWith[k] = count;
    }

    const uniqueItems = entry.items.filter(item =>
      otherKeys.every(k => !setsByKey.get(k).has(item.record))
    );
    const overlapAnyCount = entry.items.length - uniqueItems.length;
    const selectedUnknownCount = entry.items.filter(
      item => !Number.isFinite(item.ageHours) || item.ageHours < 0
    ).length;

    strategies[entry.key] = {
      key: entry.key,
      title: entry.title,
      ruleLabel: entry.ruleLabel,
      selectedCount: entry.items.length,
      totalUnresolved,
      selectionSharePct: totalUnresolved
        ? Number(((entry.items.length / totalUnresolved) * 100).toFixed(1))
        : 0,
      selectedIds: entry.items.map(item => item.id),
      selectedRecords: entry.items.map(item => item.record),
      agencies: distributionList(entry.items, item => item.agency),
      boroughs: distributionList(entry.items, item => item.borough),
      problems: distributionList(entry.items, item => item.problem),
      ageStats: ageDistribution(entry.items),
      missingDateCountInSelection: selectedUnknownCount,
      unclassifiedDateCount: unknownDateItems.length,
      excludedUnknownDateCount: entry.excludedUnknownDateCount,
      overlapWith,
      overlapAnyCount,
      uniqueIds: uniqueItems.map(item => item.id),
      uniqueCount: uniqueItems.length,
    };
  }

  const allThreeOverlapCount = allUnresolved.filter(item =>
    strategiesRaw.every(s => setsByKey.get(s.key).has(item.record))
  ).length;
  const combinedUnionSet = new Set();
  for (const s of setsByKey.values()) {
    for (const rec of s) combinedUnionSet.add(rec);
  }

  const topAgencyNote = agenciesRanked.length
    ? agenciesRanked[0].agency + " (" + fmtCount(agenciesRanked[0].count) + " unresolved)"
    : "none";

  return {
    params: {oldestLimit, thresholdDays, agencyLimit},
    scope: {
      totalRowsInView,
      totalUnresolved,
      excludedClosedCount,
      datedUnresolvedCount: datedOldestItems.length,
      unknownDateUnresolvedCount: unknownDateItems.length,
      snapshotLabel,
      filterSummary: options.filterSummary || "",
    },
    strategies,
    comparison: {
      allThreeOverlapCount,
      combinedUnionCount: combinedUnionSet.size,
      topBacklogAgency: topAgencyNote,
      textSummary:
        `Hypothetical What-If Review Selection (Snapshot ${snapshotLabel}; ${fmtCount(totalUnresolved)} non-Closed in view, ${fmtCount(excludedClosedCount)} Closed excluded): ` +
        `Oldest First (N=${oldestLimit}) selects ${fmtCount(strategies.oldestFirst.selectedCount)}; ` +
        `Age Threshold (>=${thresholdDays}d) selects ${fmtCount(strategies.ageThreshold.selectedCount)}; ` +
        `Largest Agency Backlog (N=${agencyLimit}, top=${topAgencyNote}) selects ${fmtCount(strategies.largestAgency.selectedCount)}. ` +
        `All-three overlap: ${fmtCount(allThreeOverlapCount)} request(s). Note: hypothetical review-queue slices only — does not predict resolution or measure capacity/safety.`,
    },
    assumptions: [
      "Simulated selections only — shows which open records match each review rule, not whether or when requests will close.",
      "Closed requests (" + fmtCount(excludedClosedCount) + " in view) are strictly excluded from all three review strategies.",
      "Does not estimate staffing capacity, turnaround speedups, safety risk, or physical address clustering.",
      unknownDateItems.length
        ? fmtCount(unknownDateItems.length) + " unresolved " + pluralWord(unknownDateItems.length, "request") +
          " have missing/invalid Created Date and are excluded from age-ranked Strategies A & B without inventing ages."
        : "All unresolved records in this view have readable Created Date timestamps measured relative to snapshot " + snapshotLabel + ".",
    ],
  };
}
