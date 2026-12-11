const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const MARGIN_LEFT = 48;
const MARGIN_RIGHT = 48;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_LEFT - MARGIN_RIGHT;
const TOP_START = 738;
const BOTTOM_LIMIT = 54;

function toWinAnsiSafe(text) {
  const input = String(text ?? "");
  let out = "";
  for (const ch of input) {
    const code = ch.codePointAt(0);
    if (code === 0x2013) out += String.fromCharCode(0x96); // en-dash
    else if (code === 0x2014) out += String.fromCharCode(0x97); // em-dash
    else if (code === 0x2022) out += String.fromCharCode(0x95); // bullet
    else if (code === 0x00b7) out += String.fromCharCode(0xb7); // middle dot
    else if (code === 0x2018 || code === 0x2019) out += "'";
    else if (code === 0x201c || code === 0x201d) out += '"';
    else if (code === 0x2265) out += ">=";
    else if (code === 0x2264) out += "<=";
    else if (code === 0x00d7) out += "x";
    else if (code === 0x2192) out += "->";
    else if (code === 0x000a || code === 0x000d) out += " ";
    else if (code >= 0x20 && code <= 0x7e) out += ch;
    else out += " ";
  }
  return out;
}

function escapePdfLiteral(text) {
  return toWinAnsiSafe(text)
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

function wrapText(text, fontSize, maxWidth = CONTENT_WIDTH) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return [""];
  const avgCharWidth = fontSize * 0.51;
  const maxChars = Math.max(18, Math.floor(maxWidth / avgCharWidth));
  const words = clean.split(" ");
  const lines = [];
  let current = "";

  for (const word of words) {
    const candidate = current ? current + " " + word : word;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      if (word.length > maxChars) {
        let rest = word;
        while (rest.length > maxChars) {
          lines.push(rest.slice(0, maxChars));
          rest = rest.slice(maxChars);
        }
        current = rest;
      } else {
        current = word;
      }
    }
  }
  if (current) lines.push(current);
  return lines;
}

export function generateShiftReportPdf(payload = {}) {
  const pages = [];
  let ops = [];
  let y = TOP_START;

  const pushPage = () => {
    if (ops.length) pages.push(ops);
    ops = [];
    y = TOP_START;
  };

  const ensureSpace = neededHeight => {
    if (y - neededHeight < BOTTOM_LIMIT) {
      pushPage();
    }
  };

  const drawTextLine = (text, x, yPos, {font = "F1", size = 10, color = "0.10 0.16 0.22"} = {}) => {
    ops.push(`${color} rg`);
    ops.push(`BT /${font} ${size} Tf 1 0 0 1 ${x} ${yPos} Tm (${escapePdfLiteral(text)}) Tj ET`);
  };

  const drawSectionTitle = title => {
    ensureSpace(30);
    y -= 6;
    drawTextLine(title, MARGIN_LEFT, y, {font: "F2", size: 12, color: "0.05 0.12 0.17"});
    y -= 5;
    ops.push("0.84 0.88 0.91 RG 0.75 w");
    ops.push(`${MARGIN_LEFT} ${y} m ${PAGE_WIDTH - MARGIN_RIGHT} ${y} l S`);
    y -= 13;
  };

  const drawParagraph = (text, {font = "F1", size = 9.5, indent = 0, lineHeight = 13, color = "0.15 0.24 0.30"} = {}) => {
    const lines = wrapText(text, size, CONTENT_WIDTH - indent);
    for (const line of lines) {
      ensureSpace(lineHeight + 2);
      drawTextLine(line, MARGIN_LEFT + indent, y, {font, size, color});
      y -= lineHeight;
    }
  };

  // Header banner
  ops.push("0.05 0.12 0.17 rg");
  ops.push(`0 ${PAGE_HEIGHT - 74} ${PAGE_WIDTH} 74 re f`);
  drawTextLine("Civic Pulse AI - Evidence-Linked Shift Report", MARGIN_LEFT, PAGE_HEIGHT - 32, {
    font: "F2",
    size: 16,
    color: "1 1 1",
  });
  drawTextLine(
    "Municipal Operations Intelligence · " + (payload.reportId ? "Report " + payload.reportId : "Live Session Brief"),
    MARGIN_LEFT,
    PAGE_HEIGHT - 52,
    {font: "F1", size: 9.5, color: "0.78 0.87 0.92"}
  );
  y = PAGE_HEIGHT - 96;

  // Metadata summary box
  drawSectionTitle("1. Report Summary & Scope");
  drawParagraph("Dataset: " + (payload.datasetIdentity || "Loaded 311 CSV extract"), {font: "F2", size: 9.5});
  drawParagraph("Scope: " + (payload.scopeLabel || "Active dashboard view") +
    (payload.filterScope?.filterSummary ? " (" + payload.filterScope.filterSummary + ")" : ""), {size: 9.5});
  drawParagraph(
    "Snapshot reference: " + (payload.snapshotLabel || "unavailable") +
    " · Generated: " + (payload.createdAt || new Date().toISOString()),
    {size: 9, color: "0.30 0.38 0.44"}
  );
  if (payload.aiStatus?.executiveOverview) {
    y -= 4;
    drawParagraph("AI Executive Explanation: " + payload.aiStatus.executiveOverview, {
      font: "F1",
      size: 9.5,
      indent: 8,
    });
  } else {
    y -= 2;
    drawParagraph(
      "AI Status: " + (payload.aiStatus?.note || "Deterministic verification brief only (no AI narrative attached)."),
      {size: 9, indent: 8, color: "0.35 0.42 0.48"}
    );
  }

  // Verified findings & evidence references
  drawSectionTitle("2. Verified Findings & Evidence References");
  const findings = Array.isArray(payload.findings) ? payload.findings : [];
  if (!findings.length) {
    drawParagraph("No findings generated for this view.");
  } else {
    for (const item of findings) {
      ensureSpace(26);
      drawParagraph("[" + (item.tag || "Finding") + "] " + (item.summary || ""), {
        font: "F2",
        size: 9.5,
      });
      const evLabels = (item.evidence || []).map(ev => {
        const parts = [ev.label || ev.kind];
        if (ev.id) parts.push("#" + ev.id);
        if (ev.agency) parts.push(ev.agency);
        if (ev.borough) parts.push(ev.borough);
        if (ev.ageText) parts.push("age " + ev.ageText);
        return parts.join(" ");
      });
      if (evLabels.length) {
        drawParagraph("Evidence references: " + evLabels.join(" | "), {
          size: 8.5,
          indent: 12,
          lineHeight: 11.5,
          color: "0.21 0.42 0.64",
        });
      }
      y -= 4;
    }
  }

  // Supporting evidence records
  const evidenceRecords = Array.isArray(payload.evidence) ? payload.evidence : [];
  if (evidenceRecords.length) {
    drawSectionTitle("3. Supporting Record Citations");
    for (const rec of evidenceRecords) {
      const desc =
        "#" + (rec.id || "-") + " · " + (rec.status || "-") + " · " +
        (rec.agency || "-") + " · " + (rec.borough || "-") + " · " +
        (rec.problem || "-") +
        (rec.ageText ? " · Age " + rec.ageText : "") +
        (Number.isFinite(rec.elapsedHours) ? " · Closed in " + rec.elapsedHours.toFixed(1) + " h" : "");
      drawParagraph("• " + desc, {size: 8.8, indent: 6, lineHeight: 12});
    }
  }

  // AI Explanations & Recommendations
  drawSectionTitle(evidenceRecords.length ? "4. Grounded AI Explanations & Recommendations" : "3. Grounded AI Explanations & Recommendations");
  const aiExplanations = Array.isArray(payload.aiStatus?.findingExplanations)
    ? payload.aiStatus.findingExplanations
    : [];
  const recommendations = Array.isArray(payload.recommendations) ? payload.recommendations : [];

  if (aiExplanations.length) {
    for (const exp of aiExplanations) {
      const refs = exp.citedIds?.length ? " [Refs: " + exp.citedIds.map(id => "#" + id).join(", ") + "]" : "";
      drawParagraph("• (" + (exp.findingId || "Finding") + ") " + exp.explanation + refs, {
        size: 9,
        indent: 6,
        lineHeight: 12.5,
      });
    }
    y -= 3;
  }

  if (recommendations.length) {
    for (const rec of recommendations) {
      const refs = rec.citedIds?.length ? " [Refs: " + rec.citedIds.map(id => "#" + id).join(", ") + "]" : "";
      drawParagraph("[" + (rec.priority || "Action") + "] " + (rec.action || "") + refs, {
        font: "F2",
        size: 9.2,
        indent: 6,
      });
      if (rec.rationale) {
        drawParagraph("Rationale: " + rec.rationale, {size: 8.8, indent: 14, lineHeight: 12});
      }
      if (rec.caveat) {
        drawParagraph("Caveat: " + rec.caveat, {size: 8.5, indent: 14, lineHeight: 11.5, color: "0.45 0.35 0.10"});
      }
      y -= 3;
    }
  } else {
    drawParagraph(
      payload.aiStatus?.note ||
      "No AI-generated recommendations were attached. Operational review should rely strictly on the verified findings and Priority Queue above.",
      {size: 9, color: "0.35 0.42 0.48"}
    );
  }

  // Optional What-If Simulation summary
  const sim = payload.simulation;
  if (sim && sim.strategies) {
    const simNum = evidenceRecords.length ? 5 : 4;
    drawSectionTitle(`${simNum}. Hypothetical What-If Review Simulation (Non-Predictive)`);
    if (sim.comparison?.textSummary) {
      drawParagraph(sim.comparison.textSummary, {size: 9});
    }
    for (const key of ["oldestFirst", "ageThreshold", "largestAgency"]) {
      const s = sim.strategies[key];
      if (!s) continue;
      const sampleIds = (s.selectedIds || []).slice(0, 6).map(id => "#" + id).join(", ");
      const topAg = s.agencies?.[0] ? `${s.agencies[0].name} (${s.agencies[0].count})` : "none";
      drawParagraph(
        `• ${s.title}: ${s.selectedCount} of ${s.totalUnresolved} unresolved (${s.selectionSharePct}%), ` +
        `unique ${s.uniqueCount}, overlap ${s.overlapAnyCount}, top agency ${topAg}` +
        (sampleIds ? `, sample IDs ${sampleIds}` : ""),
        {size: 8.7, indent: 6, lineHeight: 12}
      );
    }
    for (const note of sim.assumptions || []) {
      drawParagraph("Assumption: " + note, {size: 8.3, indent: 12, lineHeight: 11, color: "0.45 0.35 0.10"});
    }
  }

  // Data limitations
  const limitNum = (evidenceRecords.length ? 5 : 4) + (sim && sim.strategies ? 1 : 0);
  drawSectionTitle(`${limitNum}. Data Reliability & Comparison Limitations`);
  const limits = Array.isArray(payload.limits) ? payload.limits : [];
  if (!limits.length) {
    drawParagraph("Sample totals remain scoped to the loaded extract and do not represent citywide 311 demand.", {size: 9});
  } else {
    for (const lim of limits) {
      drawParagraph("• " + lim, {size: 8.8, indent: 6, lineHeight: 12});
    }
  }
  if (payload.footnote) {
    y -= 4;
    drawParagraph(payload.footnote, {size: 8.3, color: "0.35 0.42 0.48"});
  }

  pushPage();

  // Append running footers with page numbers
  const totalPages = pages.length;
  const completedStreams = pages.map((pageOps, idx) => {
    const footerOps = [
      "0.84 0.88 0.91 RG 0.5 w",
      `${MARGIN_LEFT} 40 m ${PAGE_WIDTH - MARGIN_RIGHT} 40 l S`,
      "0.35 0.42 0.48 rg",
      `BT /F1 8 Tf 1 0 0 1 ${MARGIN_LEFT} 27 Tm (${escapePdfLiteral(
        "Civic Pulse AI · Deterministic Municipal Operations Brief · Snapshot " + (payload.snapshotLabel || "unavailable")
      )}) Tj ET`,
      `BT /F1 8 Tf 1 0 0 1 ${PAGE_WIDTH - MARGIN_RIGHT - 56} 27 Tm (${escapePdfLiteral(
        `Page ${idx + 1} of ${totalPages}`
      )}) Tj ET`,
    ];
    return [...pageOps, ...footerOps].join("\n");
  });

  // Assemble valid PDF 1.4 objects
  const objects = [];
  objects.push("<< /Type /Catalog /Pages 2 0 R >>"); // 1
  const pageObjectIds = completedStreams.map((_, i) => 5 + i * 2);
  objects.push(`<< /Type /Pages /Kids [${pageObjectIds.map(id => id + " 0 R").join(" ")}] /Count ${totalPages} >>`); // 2
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"); // 3
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>"); // 4

  for (let i = 0; i < completedStreams.length; i++) {
    const contentId = 6 + i * 2;
    const streamStr = completedStreams[i];
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    objects.push(`<< /Length ${streamStr.length} >>\nstream\n${streamStr}\nendstream`);
  }

  const parts = ["%PDF-1.4\n"];
  const offsets = [0];
  let cursor = parts[0].length;

  for (let i = 0; i < objects.length; i++) {
    offsets.push(cursor);
    const chunk = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    parts.push(chunk);
    cursor += chunk.length;
  }

  const xrefOffset = cursor;
  parts.push(`xref\n0 ${objects.length + 1}\n`);
  parts.push("0000000000 65535 f \n");
  for (let i = 1; i < offsets.length; i++) {
    parts.push(String(offsets[i]).padStart(10, "0") + " 00000 n \n");
  }
  parts.push(
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  );

  const rawPdf = parts.join("");
  return Uint8Array.from(rawPdf, ch => ch.charCodeAt(0) & 0xff);
}
