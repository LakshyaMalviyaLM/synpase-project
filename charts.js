const NS = "http://www.w3.org/2000/svg";

function svgNode(tag, attrs, label) {
  const node = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (label !== undefined) node.textContent = label;
  return node;
}

function empty(target, text) {
  const item = document.createElement("p");
  item.className = "no-data";
  item.textContent = text;
  target.replaceChildren(item);
}

function countLabel(count) {
  return count.toLocaleString("en-US");
}

function axisTicks(max, maxSteps, {integer = true} = {}) {
  if (max <= 0) return [{ratio: 0, value: 0}];
  if (!integer) {
    const ticks = [];
    for (let tick = 0; tick <= maxSteps; tick++) {
      const ratio = tick / maxSteps;
      ticks.push({ratio, value: max * ratio});
    }
    return ticks;
  }
  const steps = Math.min(maxSteps, Math.max(1, Math.floor(max)));
  const ticks = [];
  for (let tick = 0; tick <= steps; tick++) {
    const ratio = tick / steps;
    const value = Math.round(max * ratio);
    if (!ticks.length || value > ticks[ticks.length - 1].value) {
      ticks.push({ratio, value});
    }
  }
  return ticks;
}

function formatTickValue(value, max, {integer = true, suffix = ""} = {}) {
  if (integer) return countLabel(value) + suffix;
  if (value === 0) return "0" + suffix;
  const decimals = max < 20 ? 1 : 0;
  return value.toFixed(decimals) + suffix;
}

function bindBarAction(node, label, isSelected, onSelect) {
  node.setAttribute("tabindex", "0");
  node.setAttribute("role", "button");
  node.setAttribute("aria-label", label);
  node.setAttribute("aria-pressed", String(isSelected));
  if (typeof node.addEventListener !== "function") return;
  node.addEventListener("click", onSelect);
  node.addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onSelect();
    }
  });
}

export function boroughChart(target, entries, options = {}) {
  if (!entries.length) {
    empty(target, "No boroughs in this view.");
    return;
  }
  const integer = options.integer ?? true;
  const suffix = options.suffix ?? "";
  const selected = options.selected || "";
  const onSelect = typeof options.onSelect === "function" ? options.onSelect : null;
  const items = entries.map(entry => {
    if (Array.isArray(entry)) {
      const [name, count] = entry;
      const numeric = Number.isFinite(count) ? Math.max(0, count) : null;
      return {
        name,
        value: numeric,
        annotation: numeric === null ? "No data" : countLabel(numeric),
        titleText: null,
      };
    }
    const numeric = Number.isFinite(entry.value) ? Math.max(0, entry.value) : null;
    return {
      name: entry.name,
      value: numeric,
      annotation: entry.annotation || (numeric === null ? "No data" : countLabel(numeric)),
      titleText: entry.titleText || null,
    };
  });

  const rowHeight = 38;
  const left = 112;
  const top = 14;
  const bottom = top + rowHeight * items.length;
  const validValues = items.map(item => item.value).filter(Number.isFinite);
  const max = validValues.length ? Math.max(0, ...validValues) : 0;
  const maxAnnotationLen = Math.max(...items.map(item => item.annotation.length));
  const rightReserve = Math.max(58, maxAnnotationLen * 6.8 + 14);
  const available = Math.max(120, 450 - left - rightReserve);

  const chart = svgNode("svg", {
    viewBox: "0 0 450 " + (bottom + 30),
    role: "img",
    "aria-label": items.map(item => item.name + ": " + item.annotation).join(", "),
  });

  for (const {ratio, value} of axisTicks(max, 4, {integer})) {
    const x = left + available * ratio;
    chart.append(
      svgNode("line", {x1: x, x2: x, y1: 0, y2: bottom, class: "guide"}),
      svgNode("text", {x, y: bottom + 19, "text-anchor": "middle", class: "axis"},
        formatTickValue(value, max, {integer, suffix})),
    );
  }

  items.forEach((item, index) => {
    const y = top + index * rowHeight;
    const width = max > 0 && item.value !== null ? available * item.value / max : 0;
    const label = item.name.toLowerCase().replace(/\b\w/g, letter => letter.toUpperCase());
    const displayLabel = label.length > 15 ? label.slice(0, 14) + "…" : label;
    const isSelected = Boolean(selected && selected === item.name);
    const barClass = "borough-bar" + (isSelected ? " is-selected" : "");
    const bar = svgNode("rect", {x: left, y, width, height: 20, rx: 3, class: barClass});
    bar.append(svgNode("title", {}, item.titleText || (label + ": " + item.annotation)));
    chart.append(
      svgNode("text", {x: left - 10, y: y + 14, "text-anchor": "end", class: "axis"}, displayLabel),
      bar,
      svgNode("text", {x: left + width + 6, y: y + 14, class: "axis"}, item.annotation),
    );
    if (onSelect) {
      const hit = svgNode("rect", {
        x: 0, y: y - 6, width: 450, height: rowHeight - 4, rx: 4,
        class: "chart-hit" + (isSelected ? " is-selected" : ""),
      });
      hit.append(svgNode("title", {}, item.titleText || (label + ": " + item.annotation)));
      bindBarAction(
        hit,
        (isSelected ? "Clear filter for " : "Filter by ") + label + " (" + item.annotation + ")",
        isSelected,
        () => onSelect(item.name),
      );
      chart.append(hit);
    }
  });
  target.replaceChildren(chart);
}

export function dayChart(target, entries, options = {}) {
  if (!entries.length) {
    empty(target, "No readable dates in this view.");
    return;
  }
  const selected = options.selected || "";
  const onSelect = typeof options.onSelect === "function" ? options.onSelect : null;
  const shown = entries.slice(-20);
  const left = 48;
  const top = 16;
  const floor = 162;
  const width = 386;
  const max = Math.max(0, ...shown.map(([, count]) => count));
  const step = width / shown.length;
  const summaryPrefix = entries.length > 20
    ? "Showing latest 20 of " + entries.length + " days: "
    : "";
  const chart = svgNode("svg", {
    viewBox: "0 0 450 198",
    role: "img",
    "aria-label": summaryPrefix + shown.map(([day, count]) => day + ": " + count).join(", "),
  });
  if (entries.length > 20) {
    chart.append(svgNode(
      "text",
      {x: left + width, y: 11, "text-anchor": "end", class: "axis"},
      "Latest 20 of " + entries.length + " days",
    ));
  }

  for (const {ratio, value} of axisTicks(max, 3)) {
    const y = floor - (floor - top) * ratio;
    chart.append(
      svgNode("line", {x1: left, x2: left + width, y1: y, y2: y, class: "guide"}),
      svgNode("text", {x: left - 8, y: y + 4, "text-anchor": "end", class: "axis"},
        countLabel(value)),
    );
  }

  shown.forEach(([day, count], index) => {
    const x = left + index * step + step / 2;
    const barWidth = Math.min(step * .72, 46);
    const height = max > 0 ? (floor - top) * Math.max(0, count) / max : 0;
    const isSelected = Boolean(selected && selected === day);
    const bar = svgNode("rect", {
      x: x - barWidth / 2, y: floor - height, width: barWidth, height, rx: 3,
      class: "day-bar" + (isSelected ? " is-selected" : ""),
    });
    bar.append(svgNode("title", {}, day + ": " + countLabel(count)));
    chart.append(bar);
    if (shown.length <= 12 && count > 0) {
      chart.append(svgNode("text", {
        x, y: Math.max(11, floor - height - 5), "text-anchor": "middle", class: "bar-value",
      }, countLabel(count)));
    }
    if (index % Math.ceil(shown.length / 7) === 0) {
      chart.append(svgNode("text", {x, y: floor + 20, "text-anchor": "middle", class: "axis"},
        day.slice(5).replace("-", "/")));
    }
    if (onSelect) {
      const hit = svgNode("rect", {
        x: left + index * step, y: top, width: step, height: floor - top, rx: 3,
        class: "chart-hit" + (isSelected ? " is-selected" : ""),
      });
      hit.append(svgNode("title", {}, day + ": " + countLabel(count)));
      bindBarAction(
        hit,
        (isSelected ? "Clear date filter " : "Filter to date ") + day + " (" + countLabel(count) + " requests)",
        isSelected,
        () => onSelect(day),
      );
      chart.append(hit);
    }
  });
  target.replaceChildren(chart);
}
