const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta";

function collectAllowedIds(reportPayload) {
  const allowed = new Set();
  for (const id of reportPayload?.allowedIds || []) {
    const clean = String(id ?? "").trim();
    if (clean && clean !== "—") allowed.add(clean);
  }
  for (const rec of [...(reportPayload?.evidenceRecords || []), ...(reportPayload?.supportingRecords || [])]) {
    const id = String(rec?.id ?? "").trim();
    if (id && id !== "—") allowed.add(id);
  }
  for (const item of reportPayload?.items || []) {
    for (const ev of item?.evidence || []) {
      const id = String(ev?.id ?? "").trim();
      if (id && id !== "—") allowed.add(id);
    }
  }
  return allowed;
}

function stripJsonFence(text) {
  const trimmed = String(text || "").trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? fenced[1].trim() : trimmed;
}

function assertOnlyVerifiedIdRefs(text, allowedIds, fieldLabel) {
  const matches = String(text || "").matchAll(/#([0-9][A-Za-z0-9_-]*)/g);
  for (const match of matches) {
    const cited = match[1];
    if (!allowedIds.has(cited)) {
      throw new Error(
        `AI output cited unverified complaint ID #${cited} in ${fieldLabel}.`
      );
    }
  }
}

export function buildGeminiPrompt(reportPayload) {
  const safeInput = {
    datasetIdentity: reportPayload?.datasetIdentity || "Uploaded CSV dataset",
    snapshotLabel: reportPayload?.snapshotLabel || "unavailable",
    scopeLabel: reportPayload?.scopeLabel || "",
    filterScope: reportPayload?.filterScope || {},
    verifiedFindings: (reportPayload?.items || []).map(item => ({
      id: item.id,
      tag: item.tag,
      summary: item.summary,
      evidence: (item.evidence || []).map(ev => ({
        kind: ev.kind,
        label: ev.label,
        id: ev.id || undefined,
        agency: ev.agency || undefined,
        borough: ev.borough || undefined,
        problem: ev.problem || undefined,
        ageText: ev.ageText || undefined,
        day: ev.day || undefined,
        anomalyKey: ev.anomalyKey || undefined,
        mode: ev.mode || undefined,
      })),
    })),
    verifiedEvidenceRecords: (reportPayload?.evidenceRecords || []).map(rec => ({
      id: rec.id,
      status: rec.status,
      agency: rec.agency,
      borough: rec.borough,
      problem: rec.problem,
      created: rec.created,
      closed: rec.closed || "",
      ageText: rec.ageText || null,
      elapsedHours: rec.elapsedHours ?? null,
      evidenceNote: rec.evidenceNote || "",
    })),
    dataLimitations: reportPayload?.limits || [],
  };

  const systemInstruction = [
    "You are Civic Pulse AI, a municipal 311 operations analyst explaining ONLY verified statistics from deterministic calculations.",
    "STRICT GROUNDING RULES:",
    "1. Never invent, extrapolate, or modify any count, percentage, closure duration, date, or complaint ID.",
    "2. Only cite complaint IDs present in verifiedEvidenceRecords or verifiedFindings[*].evidence[*].id, formatted cleanly in citedIds and with '#' only for those exact IDs.",
    "3. Never claim population-normalized rates, citywide representativeness, safety severity, or shared physical addresses unless explicitly present in the input.",
    "4. Always respect dataLimitations and partial-day coverage warnings.",
    "Return valid JSON matching this exact schema:",
    JSON.stringify({
      executiveOverview: "2-3 concise sentences summarizing the verified shift report",
      findingExplanations: [
        {
          findingId: "scope|backlog|turnaround|boroughs|caveats",
          explanation: "Concise operational explanation grounded in the input metrics",
          citedIds: ["verified_id_only_if_applicable"],
        },
      ],
      recommendations: [
        {
          priority: "Immediate|Short-term|Data hygiene",
          action: "Concrete operational review step",
          rationale: "Why this follows strictly from the verified finding",
          citedIds: ["verified_id_only_if_applicable"],
          caveat: "Relevant sample or coverage limitation",
        },
      ],
    }),
  ].join("\n");

  return {
    systemInstruction,
    userContent: "VERIFIED_SHIFT_REPORT_JSON:\n" + JSON.stringify(safeInput, null, 2),
  };
}

export function verifyGroundedAiOutput(rawCandidate, reportPayload) {
  const allowedIds = collectAllowedIds(reportPayload);
  const validFindingIds = new Set((reportPayload?.items || []).map(item => item.id));

  let parsed = rawCandidate;
  if (typeof rawCandidate === "string") {
    try {
      parsed = JSON.parse(stripJsonFence(rawCandidate));
    } catch {
      throw new Error("Gemini returned malformed JSON that could not be parsed.");
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Gemini response JSON must be an object.");
  }

  const executiveOverview = String(parsed.executiveOverview || "").trim();
  if (!executiveOverview) {
    throw new Error("Gemini response omitted executiveOverview.");
  }
  assertOnlyVerifiedIdRefs(executiveOverview, allowedIds, "executiveOverview");

  if (!Array.isArray(parsed.findingExplanations) || !Array.isArray(parsed.recommendations)) {
    throw new Error("Gemini response omitted findingExplanations or recommendations.");
  }

  const findingExplanations = parsed.findingExplanations.map((entry, idx) => {
    const findingId = String(entry?.findingId || "").trim();
    const explanation = String(entry?.explanation || "").trim();
    if (!explanation) {
      throw new Error(`Gemini findingExplanations[${idx}] is missing explanation.`);
    }
    if (validFindingIds.size && findingId && !validFindingIds.has(findingId)) {
      throw new Error(`Gemini referenced unknown findingId "${findingId}".`);
    }
    assertOnlyVerifiedIdRefs(explanation, allowedIds, `findingExplanations[${idx}].explanation`);

    const citedIds = [];
    for (const rawId of Array.isArray(entry?.citedIds) ? entry.citedIds : []) {
      const cleanId = String(rawId ?? "").replace(/^#/, "").trim();
      if (!cleanId) continue;
      if (!allowedIds.has(cleanId)) {
        throw new Error(
          `AI output cited unverified complaint ID #${cleanId} in findingExplanations[${idx}].citedIds.`
        );
      }
      if (!citedIds.includes(cleanId)) citedIds.push(cleanId);
    }
    return {findingId: findingId || "general", explanation, citedIds};
  });

  const recommendations = parsed.recommendations.map((rec, idx) => {
    const priority = String(rec?.priority || "Operational").trim();
    const action = String(rec?.action || "").trim();
    const rationale = String(rec?.rationale || "").trim();
    const caveat = String(rec?.caveat || "").trim();
    if (!action || !rationale) {
      throw new Error(`Gemini recommendations[${idx}] requires both action and rationale.`);
    }
    assertOnlyVerifiedIdRefs(action, allowedIds, `recommendations[${idx}].action`);
    assertOnlyVerifiedIdRefs(rationale, allowedIds, `recommendations[${idx}].rationale`);
    assertOnlyVerifiedIdRefs(caveat, allowedIds, `recommendations[${idx}].caveat`);

    const citedIds = [];
    for (const rawId of Array.isArray(rec?.citedIds) ? rec.citedIds : []) {
      const cleanId = String(rawId ?? "").replace(/^#/, "").trim();
      if (!cleanId) continue;
      if (!allowedIds.has(cleanId)) {
        throw new Error(
          `AI output cited unverified complaint ID #${cleanId} in recommendations[${idx}].citedIds.`
        );
      }
      if (!citedIds.includes(cleanId)) citedIds.push(cleanId);
    }
    return {priority, action, rationale, citedIds, caveat};
  });

  if (!recommendations.length) {
    throw new Error("Gemini response contained zero recommendations.");
  }

  return {
    executiveOverview,
    findingExplanations,
    recommendations,
    allowedIds: [...allowedIds],
    disclaimer: "AI narrative explains only metrics and complaint IDs verified by deterministic counts.js calculations.",
  };
}

function extractCandidateText(data) {
  return data?.candidates?.[0]?.content?.parts
    ?.map(part => part?.text || "")
    .join("")
    .trim();
}

async function callGeminiJson({apiKey, model, endpointBase, fetchFn, timeoutMs, systemInstruction, userContent}) {
  const url = `${endpointBase}/models/${encodeURIComponent(model)}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      signal: controller.signal,
      body: JSON.stringify({
        systemInstruction: {parts: [{text: systemInstruction}]},
        contents: [{role: "user", parts: [{text: userContent}]}],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: "application/json",
        },
      }),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      return {
        ok: false,
        statusCode: response.status >= 400 && response.status < 600 ? response.status : 502,
        error: `Gemini API request failed (HTTP ${response.status})${detail ? ": " + detail.slice(0, 180) : "."}`,
      };
    }

    const data = await response.json();
    const candidateText = extractCandidateText(data);
    if (!candidateText) {
      return {
        ok: false,
        statusCode: 502,
        error: "Gemini API returned an empty candidate response. Deterministic results preserved.",
      };
    }

    return {ok: true, candidateText};
  } catch (error) {
    const message = error?.name === "AbortError"
      ? "Gemini API request timed out."
      : (error instanceof Error ? error.message : String(error));
    return {
      ok: false,
      statusCode: 502,
      error: message,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function requestGeminiShiftAnalysis(reportPayload, options = {}) {
  const apiKey = String(options.apiKey ?? process.env.GEMINI_API_KEY ?? "").trim();
  const model = String(options.model ?? process.env.GEMINI_MODEL ?? DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const endpointBase = String(options.endpointBase ?? DEFAULT_ENDPOINT).replace(/\/+$/, "");
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 20000;

  if (!apiKey) {
    return {
      ok: false,
      configured: false,
      grounded: false,
      model,
      statusCode: 503,
      error: "GEMINI_API_KEY is not configured on the server. Deterministic shift report preserved.",
    };
  }

  if (!reportPayload || !Array.isArray(reportPayload.items) || !reportPayload.items.length) {
    return {
      ok: false,
      configured: true,
      grounded: false,
      model,
      statusCode: 400,
      error: "Verified deterministic findings are required before calling Gemini.",
    };
  }

  if (typeof fetchFn !== "function") {
    return {
      ok: false,
      configured: true,
      grounded: false,
      model,
      statusCode: 500,
      error: "Server fetch API unavailable.",
    };
  }

  const prompt = buildGeminiPrompt(reportPayload);
  const transport = await callGeminiJson({
    apiKey,
    model,
    endpointBase,
    fetchFn,
    timeoutMs,
    systemInstruction: prompt.systemInstruction,
    userContent: prompt.userContent,
  });

  if (!transport.ok) {
    return {
      ok: false,
      configured: true,
      grounded: false,
      model,
      statusCode: transport.statusCode,
      error: transport.error,
    };
  }

  try {
    const analysis = verifyGroundedAiOutput(transport.candidateText, reportPayload);
    return {
      ok: true,
      configured: true,
      grounded: true,
      model,
      statusCode: 200,
      analysis,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      configured: true,
      grounded: false,
      model,
      statusCode: 422,
      error: message,
    };
  }
}

function collectAllowedNumbers(context) {
  const allowed = new Set(["0", "1"]);
  const registerNumber = num => {
    if (!Number.isFinite(num)) return;
    allowed.add(String(num));
    allowed.add(String(Math.round(num)));
    allowed.add(String(Math.floor(num)));
    allowed.add(String(Math.ceil(num)));
    allowed.add(num.toFixed(1));
    if (Number.isInteger(num)) {
      allowed.add(new Intl.NumberFormat("en-US").format(num));
    }
  };
  const visit = val => {
    if (typeof val === "number") {
      registerNumber(val);
    } else if (typeof val === "string") {
      for (const m of val.matchAll(/\b\d[\d,]*(?:\.\d+)?\b/g)) {
        const plain = m[0].replace(/,/g, "");
        allowed.add(plain);
        const parsed = Number(plain);
        if (Number.isFinite(parsed)) registerNumber(parsed);
      }
    } else if (Array.isArray(val)) {
      val.forEach(visit);
    } else if (val && typeof val === "object") {
      for (const [k, v] of Object.entries(val)) {
        if (typeof v === "number" && /Hours$/i.test(k)) {
          registerNumber(v / 24);
        }
        visit(v);
      }
    }
  };
  visit(context);
  return allowed;
}

function assertGroundedTextNumbers(text, allowedNumbers, fieldLabel) {
  const sanitized = String(text || "")
    .replace(/#[0-9][A-Za-z0-9_-]*/g, " ")
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ")
    .replace(/\b\d{1,2}\/\d{1,2}\/\d{4}\b/g, " ")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, " ")
    .replace(/311/g, " ");

  for (const match of sanitized.matchAll(/\b(\d[\d,]*(?:\.\d+)?)\b/g)) {
    const raw = match[1];
    const normalized = raw.replace(/,/g, "");
    if (!allowedNumbers.has(raw) && !allowedNumbers.has(normalized)) {
      throw new Error(
        `AI investigation introduced unsupported numerical claim "${raw}" in ${fieldLabel}.`
      );
    }
  }
}

function assertNoUnsupportedCausalAssertions(text, fieldLabel) {
  const str = String(text || "");
  const patterns = [
    /\b(?:caused by|due to (?:staffing|budget|underfunding)|staffing shortage|staffing shortages|sla breach|sla violation|same physical address)\b/i,
  ];
  for (const re of patterns) {
    const hit = re.exec(str);
    if (!hit) continue;
    const prefix = str.slice(Math.max(0, hit.index - 45), hit.index).toLowerCase();
    const negated = /\b(?:not|no|cannot|can't|does not|do not|unable to|without|never)\b/.test(prefix);
    if (!negated) {
      throw new Error(
        `AI investigation made unsupported claim "${hit[0]}" in ${fieldLabel}.`
      );
    }
  }
}

export function buildInvestigationPrompt({question, context, history = []}) {
  const trimmedHistory = (Array.isArray(history) ? history : [])
    .slice(-6)
    .map(turn => ({
      role: turn?.role === "assistant" ? "assistant" : "user",
      text: String(turn?.text || "").slice(0, 400),
    }))
    .filter(turn => turn.text);

  const systemInstruction = [
    "You are Civic Pulse AI Investigation Agent analyzing a NYC 311 data extract.",
    "STRICT ANTI-HALLUCINATION RULES:",
    "1. Every number, count, percentage, duration, date, and complaint ID in your answer MUST come verbatim from the provided deterministic INVESTIGATION_CONTEXT_JSON.",
    "2. Cite ONLY complaint IDs listed in supportingRecords / allowedIds, both in evidenceIds and when writing #<id> in text.",
    "3. If a question asks for information unavailable in the dataset (e.g., overall municipal performance, population-normalized rates, root operational causes, staffing levels, SLA compliance, or exact street addresses/hotspots), state clearly what the extract supports (counts, unresolved rates, observed closure times, ages) and explicitly state what it cannot establish.",
    "4. Never invent causes, staffing shortages, SLA violations, or new numbers.",
    "Return valid JSON matching this exact schema:",
    JSON.stringify({
      answer: "Direct evidence-grounded explanation answering the analyst question",
      findings: ["Concise verified findings referencing exact metrics/IDs from context"],
      evidenceIds: ["verified_id_from_allowedIds"],
      limitations: ["Relevant coverage, sample size, or causal limitations"],
      suggestedFollowUps: ["Relevant next investigation questions supported by this extract"],
    }),
  ].join("\n");

  const payload = {
    question: String(question || "").trim(),
    recentConversation: trimmedHistory,
    INVESTIGATION_CONTEXT_JSON: context,
  };

  return {
    systemInstruction,
    userContent: JSON.stringify(payload, null, 2),
  };
}

export function verifyGroundedInvestigationOutput(rawCandidate, investigationContext) {
  const allowedIds = collectAllowedIds(investigationContext);
  const allowedNumbers = collectAllowedNumbers(investigationContext);

  let parsed = rawCandidate;
  if (typeof rawCandidate === "string") {
    try {
      parsed = JSON.parse(stripJsonFence(rawCandidate));
    } catch {
      throw new Error("Gemini returned malformed JSON that could not be parsed.");
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Gemini investigation response JSON must be an object.");
  }

  const answer = String(parsed.answer || "").trim();
  if (!answer) {
    throw new Error("Gemini investigation response omitted answer.");
  }

  assertOnlyVerifiedIdRefs(answer, allowedIds, "answer");
  assertGroundedTextNumbers(answer, allowedNumbers, "answer");
  assertNoUnsupportedCausalAssertions(answer, "answer");

  const findings = [];
  if (Array.isArray(parsed.findings)) {
    parsed.findings.forEach((item, idx) => {
      const text = String(item ?? "").trim();
      if (!text) return;
      assertOnlyVerifiedIdRefs(text, allowedIds, `findings[${idx}]`);
      assertGroundedTextNumbers(text, allowedNumbers, `findings[${idx}]`);
      assertNoUnsupportedCausalAssertions(text, `findings[${idx}]`);
      findings.push(text);
    });
  }

  const evidenceIds = [];
  if (Array.isArray(parsed.evidenceIds)) {
    for (const rawId of parsed.evidenceIds) {
      const cleanId = String(rawId ?? "").replace(/^#/, "").trim();
      if (!cleanId) continue;
      if (!allowedIds.has(cleanId)) {
        throw new Error(
          `AI output cited unverified complaint ID #${cleanId} in evidenceIds.`
        );
      }
      if (!evidenceIds.includes(cleanId)) evidenceIds.push(cleanId);
    }
  }

  const limitations = [];
  if (Array.isArray(parsed.limitations)) {
    parsed.limitations.forEach((item, idx) => {
      const text = String(item ?? "").trim();
      if (!text) return;
      assertOnlyVerifiedIdRefs(text, allowedIds, `limitations[${idx}]`);
      assertGroundedTextNumbers(text, allowedNumbers, `limitations[${idx}]`);
      limitations.push(text);
    });
  }

  const suggestedFollowUps = [];
  if (Array.isArray(parsed.suggestedFollowUps)) {
    parsed.suggestedFollowUps.slice(0, 4).forEach((item, idx) => {
      const text = String(item ?? "").trim();
      if (!text) return;
      assertOnlyVerifiedIdRefs(text, allowedIds, `suggestedFollowUps[${idx}]`);
      suggestedFollowUps.push(text);
    });
  }

  return {
    answer,
    findings,
    evidenceIds,
    limitations: limitations.length
      ? limitations
      : (investigationContext?.warnings?.limits || []).slice(0, 2),
    suggestedFollowUps,
    disclaimer: "All metrics and complaint IDs are grounded strictly in active deterministic dataset calculations.",
  };
}

export async function requestGeminiInvestigation({question, context, history = []}, options = {}) {
  const cleanQuestion = String(question || "").trim();
  const apiKey = String(options.apiKey ?? process.env.GEMINI_API_KEY ?? "").trim();
  const model = String(options.model ?? process.env.GEMINI_MODEL ?? DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const endpointBase = String(options.endpointBase ?? DEFAULT_ENDPOINT).replace(/\/+$/, "");
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 20000;

  if (!apiKey) {
    return {
      ok: false,
      configured: false,
      grounded: false,
      model,
      statusCode: 503,
      error: "GEMINI_API_KEY is not configured on the server. Investigation agent requires a live server key.",
    };
  }

  if (!cleanQuestion) {
    return {
      ok: false,
      configured: true,
      grounded: false,
      model,
      statusCode: 400,
      error: "An investigation question is required.",
    };
  }

  if (!context || !context.scope || !context.stats) {
    return {
      ok: false,
      configured: true,
      grounded: false,
      model,
      statusCode: 400,
      error: "Deterministic investigation context is required.",
    };
  }

  if (Number(context.scope.activeViewRows) === 0) {
    return {
      ok: true,
      configured: true,
      grounded: true,
      emptyView: true,
      model,
      statusCode: 200,
      investigation: {
        answer: `No records match the active filters (0 of ${context.scope.totalDatasetRows ?? 0} loaded rows). Clear or adjust filters to investigate dataset records.`,
        findings: [],
        evidenceIds: [],
        limitations: context.warnings?.limits || [
          "Active view contains 0 matching records.",
        ],
        suggestedFollowUps: ["Clear active filters to inspect loaded records."],
        disclaimer: "Verified empty active view before AI call.",
      },
    };
  }

  if (typeof fetchFn !== "function") {
    return {
      ok: false,
      configured: true,
      grounded: false,
      model,
      statusCode: 500,
      error: "Server fetch API unavailable.",
    };
  }

  const prompt = buildInvestigationPrompt({question: cleanQuestion, context, history});
  const transport = await callGeminiJson({
    apiKey,
    model,
    endpointBase,
    fetchFn,
    timeoutMs,
    systemInstruction: prompt.systemInstruction,
    userContent: prompt.userContent,
  });

  if (!transport.ok) {
    return {
      ok: false,
      configured: true,
      grounded: false,
      model,
      statusCode: transport.statusCode,
      error: transport.error,
    };
  }

  try {
    const investigation = verifyGroundedInvestigationOutput(transport.candidateText, context);
    return {
      ok: true,
      configured: true,
      grounded: true,
      model,
      statusCode: 200,
      investigation,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      configured: true,
      grounded: false,
      model,
      statusCode: 422,
      error: message,
    };
  }
}
