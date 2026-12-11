const DATA_URL = "https://data.cityofnewyork.us/resource/erm2-nwe9.json";
const BOUNDARY_URL = "https://data.cityofnewyork.us/resource/gthc-hcne.geojson?$limit=10";
const META_URL = "https://data.cityofnewyork.us/api/views/erm2-nwe9.json";
const CACHE_TTL = Math.max(30, Number(process.env.NYC311_CACHE_SECONDS) || 300) * 1000;
const CACHE = new Map();

function cacheRead(key) {
  const hit = CACHE.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  if (hit) CACHE.delete(key);
  return null;
}
function cacheWrite(key, value) { CACHE.set(key, {value, expires: Date.now() + CACHE_TTL}); }
function headers() {
  const token = String(process.env.SOCRATA_APP_TOKEN || "").trim();
  return token ? {"X-App-Token": token, Accept: "application/json"} : {Accept: "application/json"};
}
async function requestJson(url, signal) {
  const response = await fetch(url, {headers: headers(), signal});
  const body = await response.text();
  if (!response.ok) {
    const detail = body.replace(/\s+/g, " ").slice(0, 240);
    const error = new Error(response.status === 429 ? "NYC Open Data rate limit reached." : `NYC Open Data returned HTTP ${response.status}${detail ? ": " + detail : "."}`);
    error.statusCode = response.status === 429 ? 503 : 502;
    throw error;
  }
  try { return JSON.parse(body); } catch { const error = new Error("NYC Open Data returned invalid JSON."); error.statusCode=502; throw error; }
}
function buildUrl(params) {
  const url = new URL(DATA_URL);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}
function boroughName(value) {
  const name = String(value || "").trim().toUpperCase();
  return name === "STATEN ISLAND" || name === "STATEN IS" ? "STATEN ISLAND" : name;
}
function median(values) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}
function quoteSoql(value) { return `'${String(value).replace(/'/g, "''")}'`; }
function dateRange(range, from, to) {
  const now = Date.now();
  const end = to ? new Date(to) : new Date(now);
  const start = from ? new Date(from) : new Date(now - (range === "7d" ? 7 : 30) * 86400000);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end || end > new Date(now + 86400000)) {
    const error = new Error("Invalid date range."); error.statusCode = 400; throw error;
  }
  const startIso=start.toISOString(), endIso=end.toISOString();
  return {start: startIso.slice(0,10), end: endIso.slice(0,10), where: `created_date >= '${startIso.slice(0,10)}' AND created_date < '${endIso.slice(0,10)}'`};
}
function listByBorough(rows, keyName) {
  const map = new Map();
  for (const row of rows) {
    const borough = boroughName(row.borough);
    if (!borough) continue;
    const key = String(row[keyName] || "Unspecified");
    const items = map.get(borough) || [];
    items.push({name: key, count: Number(row.count) || 0}); map.set(borough, items);
  }
  for (const items of map.values()) items.sort((a,b)=>b.count-a.count||a.name.localeCompare(b.name));
  return Object.fromEntries([...map].map(([borough, items])=>[borough, items]));
}

export async function getNyc311Data(options = {}) {
  const range = ["7d", "30d"].includes(options.range) ? options.range : "30d";
  const category = String(options.category || "").trim().slice(0, 120);
  const {start, end, where: dateWhere} = dateRange(range, options.from, options.to);
  const cacheKey = `data:${start}:${end}:${category}`;
  if (!options.refresh) { const cached = cacheRead(cacheKey); if (cached) return {...cached, cached: true}; }
  if (options.refresh) CACHE.delete(cacheKey);
  const filteredWhere = dateWhere + (category ? ` AND complaint_type=${quoteSoql(category)}` : "");
  const request = (extra, timeoutMs = 15000) => {
    const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), timeoutMs);
    return requestJson(buildUrl(extra), controller.signal).finally(() => clearTimeout(timeout));
  };
  try {
    const [totals, unresolved, categories, agencies, closed, points, located, metadata] = await Promise.all([
      request({"$select":"borough,count(*) as count","$where":filteredWhere,"$group":"borough","$limit":"20"}),
      request({"$select":"borough,count(*) as count","$where":`${filteredWhere} AND status != 'Closed'`,"$group":"borough","$limit":"20"}),
      request({"$select":"borough,complaint_type,count(*) as count","$where":filteredWhere,"$group":"borough,complaint_type","$order":"count DESC","$limit":"500"}),
      request({"$select":"borough,agency,count(*) as count","$where":filteredWhere,"$group":"borough,agency","$order":"count DESC","$limit":"300"}),
      request({"$select":"borough,created_date,closed_date","$where":`${filteredWhere} AND status='Closed' AND closed_date IS NOT NULL`,"$order":"created_date DESC","$limit":"5000"}),
      request({"$select":"unique_key,created_date,borough,latitude,longitude,complaint_type,descriptor,agency,status","$where":filteredWhere+" AND latitude IS NOT NULL AND longitude IS NOT NULL","$order":"created_date DESC","$limit":"2500"}),
      request({"$select":"borough,count(*) as count","$where":filteredWhere+" AND latitude IS NOT NULL AND longitude IS NOT NULL","$group":"borough","$limit":"20"}),
      requestJson(META_URL, AbortSignal.timeout(10000)),
    ]);
    const totalBy = new Map(totals.map(r=>[boroughName(r.borough),Number(r.count)||0]));
    const unresolvedBy = new Map(unresolved.map(r=>[boroughName(r.borough),Number(r.count)||0]));
    const boroughs = [...new Set([...totalBy.keys(),...unresolvedBy.keys()])].filter(Boolean).sort();
    const closureSamples = new Map();
    for (const row of closed) {
      const created = Date.parse(row.created_date), closedAt = Date.parse(row.closed_date), borough = boroughName(row.borough);
      if (!Number.isFinite(created)||!Number.isFinite(closedAt)||closedAt<created||!borough) continue;
      const values = closureSamples.get(borough)||[]; values.push((closedAt-created)/3600000); closureSamples.set(borough,values);
    }
    const categoryBy = listByBorough(categories,"complaint_type"), agencyBy = listByBorough(agencies,"agency");
    const stats = boroughs.map(borough=>{
      const closedRows = closureSamples.get(borough)||[], total=totalBy.get(borough)||0, open=unresolvedBy.get(borough)||0;
      return {borough,total,unresolved:open,unresolvedRate:total?100*open/total:0,closed:Math.max(0,total-open),medianCloseHours:median(closedRows),validClosureSample:closedRows.length,closureSampleCapped:closed.length>=5000,topCategories:(categoryBy[borough]||[]).slice(0,3),leadingAgency:agencyBy[borough]?.[0]?.name||null};
    });
    const validPoints = points.map(row=>({id:row.unique_key,created:row.created_date,borough:boroughName(row.borough),lat:Number(row.latitude),lon:Number(row.longitude),category:row.complaint_type||"Unspecified",descriptor:row.descriptor||"",agency:row.agency||"",status:row.status||""})).filter(p=>Number.isFinite(p.lat)&&Number.isFinite(p.lon)&&p.lat>=40.4&&p.lat<=41.1&&p.lon>=-74.3&&p.lon<=-73.6);
    const locatedTotal=located.reduce((n,row)=>n+(Number(row.count)||0),0);
    const allTotal=totals.reduce((n,row)=>n+(Number(row.count)||0),0);
    const result = {ok:true,source:"NYC Open Data · 311 Service Requests from 2020 to Present (erm2-nwe9)",range:{from:start,to:end},refreshedAt:new Date().toISOString(),sourceUpdatedAt:metadata?.rowsUpdatedAt||metadata?.viewLastModified||null,stats,points:validPoints,pointLimit:2500,pointCountReturned:validPoints.length,locatedRecordCount:locatedTotal,missingCoordinateCount:Math.max(0,allTotal-locatedTotal),pointsTruncated:locatedTotal>2500,cached:false};
    cacheWrite(cacheKey,result); return result;
  } catch (error) {
    if (error.name === "AbortError" || error.name === "TimeoutError") { const e=new Error("NYC Open Data timed out. Try refresh again shortly.");e.statusCode=504;throw e; }
    throw error;
  }
}

export async function getNycBoroughBoundaries(options = {}) {
  if (!options.refresh) { const cached=cacheRead("boundaries"); if (cached) return {...cached,cached:true}; }
  CACHE.delete("boundaries");
  try {
    const data=await requestJson(BOUNDARY_URL,AbortSignal.timeout(15000));
    if (!data || data.type!=="FeatureCollection" || !Array.isArray(data.features) || !data.features.length) throw new Error("NYC Open Data returned no borough boundary geometry.");
    const result={ok:true,source:"NYC Open Data Borough Boundaries (gthc-hcne)",geojson:data,refreshedAt:new Date().toISOString(),cached:false};cacheWrite("boundaries",result);return result;
  } catch(error) { if(error.name==="AbortError"||error.name==="TimeoutError"){const e=new Error("NYC borough boundary service timed out.");e.statusCode=504;throw e;} throw error; }
}
