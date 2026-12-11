function csvRecords(text) {
  const records = [];
  let record = [];
  let value = "";
  let inQuotes = false;
  let closedQuote = false;
  let line = 1;
  let recordStartLine = 1;
  const input = text.replace(/^\uFEFF/, "");

  function finishValue() {
    record.push(value);
    value = "";
    closedQuote = false;
  }

  function finishRecord() {
    finishValue();
    if (!(record.length === 1 && !record[0].trim())) {
      records.push({fields: record, line: recordStartLine});
    }
    record = [];
    recordStartLine = line;
  }

  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (inQuotes) {
      if (char === "\n" || char === "\r") {
        if (char === "\r" && input[index + 1] === "\n") index++;
        line++;
        value += "\n";
      } else if (char !== '"') {
        value += char;
      } else if (input[index + 1] === '"') {
        value += '"';
        index++;
      } else {
        inQuotes = false;
        closedQuote = true;
      }
      continue;
    }
    if (char === ",") {
      finishValue();
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && input[index + 1] === "\n") index++;
      line++;
      finishRecord();
    } else if (char === '"' && !value && !closedQuote) {
      inQuotes = true;
    } else if (closedQuote || char === '"') {
      throw new Error("A CSV field has an extra quote or text after a quote.");
    } else {
      value += char;
    }
  }
  if (inQuotes) throw new Error("A quoted CSV field never ended.");
  finishRecord();
  return records;
}

const columns = {
  id: ["unique key", "unique_key"],
  created: ["created date", "created_date"],
  closed: ["closed date", "closed_date"],
  agency: ["agency"],
  problem: ["problem", "complaint type", "complaint_type"],
  borough: ["borough"],
  status: ["status"],
};

export function readRequests(text) {
  const [headerRecord, ...records] = csvRecords(text);
  if (!headerRecord) return [];
  const header = headerRecord.fields;
  const names = header.map(name => name.trim().toLowerCase());
  const index = Object.fromEntries(Object.entries(columns).map(([field, aliases]) => {
    const matches = [];
    names.forEach((name, position) => {
      if (aliases.includes(name)) matches.push(position);
    });
    if (!matches.length) throw new Error("Missing column: " + aliases[0]);
    if (matches.length > 1) throw new Error("Duplicate column: " + aliases[0]);
    return [field, matches[0]];
  }));
  return records.map(record => {
    if (record.fields.length !== header.length) {
      throw new Error("Unexpected field count on line " + record.line + ".");
    }
    return Object.fromEntries(Object.entries(index).map(([field, position]) => [
      field, record.fields[position].trim(),
    ]));
  });
}
