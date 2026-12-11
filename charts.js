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

function axisTicks(max, maxSteps) {
  if (max <= 0) return [{ratio: 0, value: 0}];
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

export function boroughChart(target, entries) {
  if (!entries.length) {
    empty(target, "No boroughs in this view.");
    return;
  }
  const rowHeight = 38;
  const left = 112;
  const top = 14;
  const bottom = top + rowHeight * entries.length;
  const max = Math.max(0, ...entries.map(([, count]) => count));
  const rightReserve = Math.max(58, countLabel(max).length * 7.5 + 12);
  const available = Math.max(120, 450 - left - rightReserve);
  const chart = svgNode("svg", {
    viewBox: "0 0 450 " + (bottom + 30),
    role: "img",
    "aria-label": entries.map(([name, count]) => name + ": " + count).join(", "),
  });

  for (const {ratio, value} of axisTicks(max, 4)) {
    const x = left + available * ratio;
    chart.append(
      svgNode("line", {x1: x, x2: x, y1: 0, y2: bottom, class: "guide"}),
      svgNode("text", {x, y: bottom + 19, "text-anchor": "middle", class: "axis"},
        countLabel(value)),
    );
  }

  entries.forEach(([name, count], index) => {
    const y = top + index * rowHeight;
    const width = max > 0 ? available * Math.max(0, count) / max : 0;
    const label = name.toLowerCase().replace(/\b\w/g, letter => letter.toUpperCase());
    const displayLabel = label.length > 15 ? label.slice(0, 14) + "…" : label;
    const bar = svgNode("rect", {x: left, y, width, height: 20, rx: 3, class: "borough-bar"});
    bar.append(svgNode("title", {}, label + ": " + countLabel(count)));
    chart.append(
      svgNode("text", {x: left - 10, y: y + 14, "text-anchor": "end", class: "axis"}, displayLabel),
      bar,
      svgNode("text", {x: left + width + 6, y: y + 14, class: "axis"}, countLabel(count)),
    );
  });
  target.replaceChildren(chart);
}

export function dayChart(target, entries) {
  if (!entries.length) {
    empty(target, "No readable dates in this view.");
    return;
  }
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
    const bar = svgNode("rect", {
      x: x - barWidth / 2, y: floor - height, width: barWidth, height, rx: 3, class: "day-bar",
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
  });
  target.replaceChildren(chart);
}
