const hour = 3600000;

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
  let closedWhileOpenCount = 0;
  let closedBeforeCreatedCount = 0;
  let invalidCreatedCount = 0;
  let invalidClosedCount = 0;

  for (const row of rows) {
    const createdStamp = resolveCreatedStamp(row);
    const closedStamp = resolveClosedStamp(row);
    const closedText = (row.closed || "").trim();
    const isClosed = isClosedStatus(row);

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
    .map(entry => ({
      ...entry,
      earliestTime: new Date(entry.earliestStamp).toISOString().slice(11, 19),
      latestTime: new Date(entry.latestStamp).toISOString().slice(11, 19),
    }));

  return {
    totalRows: rows.length,
    snapshotStamp,
    days,
    quality: {
      totalRows: rows.length,
      unresolvedCount,
      validClosedCount,
      closedWithBlankDateCount,
      closedWhileOpenCount,
      closedBeforeCreatedCount,
      invalidCreatedCount,
      invalidClosedCount,
    },
  };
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
