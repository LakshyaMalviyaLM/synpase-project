const $ = id => document.getElementById(id);
const modeButtons = [...document.querySelectorAll("[data-live-mode]")];
const mapEl = $("live-map");
if (mapEl && globalThis.L) {
  const L = globalThis.L;
  const map = L.map(mapEl, {zoomControl:true, preferCanvas:true}).setView([40.71,-73.91],10);
  L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}", {maxZoom:16, attribution:'Tiles &copy; <a href="https://www.esri.com/">Esri</a> &mdash; data from Esri, TomTom, Garmin, FAO, NOAA, USGS, EPA, NPS'}).addTo(map);
  let boundaryLayer=null, heatLayer=null, requestLayer=null, liveData=null, selectedBorough="", mode="density", pending=false;
  const fmt = new Intl.NumberFormat("en-US");
  const boroughAliases = {"STATEN IS":"STATEN ISLAND","STATEN ISLAND":"STATEN ISLAND","MANHATTAN":"MANHATTAN","BRONX":"BRONX","QUEENS":"QUEENS","BROOKLYN":"BROOKLYN"};
  function canonicalBorough(value) { const name=String(value||"").trim().toUpperCase();return boroughAliases[name]||name; }
  function featureBorough(feature) { const p=feature?.properties||{};return canonicalBorough(p.boroname||p.boro_name||p.borough||p.name); }
  function statsFor(name) { return liveData?.stats?.find(item=>canonicalBorough(item.borough)===name); }
  function metricValue(stat) { if(!stat)return null;if(mode==="unresolved")return stat.unresolvedRate;if(mode==="borough")return stat.total;return stat.total; }
  function color(value,max) { if(!Number.isFinite(value)||!max)return "#31485a";const t=value/max;return t>.8?"#ec7768":t>.6?"#f2a35e":t>.4?"#e2c66b":t>.2?"#66b7a9":"#3d788b"; }
  function polygonStyle(feature) { const name=featureBorough(feature),stat=statsFor(name),value=metricValue(stat),max=Math.max(0,...(liveData?.stats||[]).map(metricValue).filter(Number.isFinite));return {color:name===selectedBorough?"#f4f8fa":"#8db2c2",weight:name===selectedBorough?3:1.5,fillColor:color(value,max),fillOpacity:stat?.total ? .35 : .12}; }
  function showDetail(name) {
    selectedBorough=name||"";const stat=statsFor(selectedBorough),target=$("live-detail");if(!target)return;target.replaceChildren();
    const h=document.createElement("h3");h.textContent=selectedBorough?selectedBorough.replace(/\b\w/g,c=>c.toUpperCase()):"Borough intelligence";target.append(h);
    if(!selectedBorough||!stat){const p=document.createElement("p");p.textContent=selectedBorough?"No records for this borough in the selected range.":"Select a borough boundary to inspect live aggregates.";target.append(p);return;}
    const rows=[["Total requests",fmt.format(stat.total)],["Unresolved",`${fmt.format(stat.unresolved)} (${stat.unresolvedRate.toFixed(1)}%)`],["Closed",fmt.format(stat.closed)],["Median closure",stat.medianCloseHours===null?"Unavailable":""],["Valid closure sample",fmt.format(stat.validClosureSample)],["Leading agency",stat.leadingAgency||"Unavailable"]];
    if(stat.medianCloseHours!==null)rows[3][1]=`${stat.medianCloseHours.toFixed(1)} h`;
    const dl=document.createElement("dl");dl.className="pulse-metrics";for(const [label,value]of rows){const dt=document.createElement("dt"),dd=document.createElement("dd");dt.textContent=label;dd.textContent=value;dl.append(dt,dd);}target.append(dl);
    const h4=document.createElement("h4");h4.textContent="Top complaint categories";target.append(h4);const ul=document.createElement("ul");ul.className="live-top-list";for(const item of stat.topCategories||[]){const li=document.createElement("li");li.textContent=`${item.name} · ${fmt.format(item.count)}`;ul.append(li);}if(!ul.childElementCount){const li=document.createElement("li");li.textContent="Unavailable";ul.append(li);}target.append(ul);
    if(stat.closureSampleCapped){const note=document.createElement("p");note.className="pulse-quality";note.textContent="Median closure is based on the latest 5,000 valid closed records returned for calculation; the sample is capped.";target.append(note);}
    const updated=document.createElement("p");updated.className="live-updated-note";updated.textContent=`Records used in range: ${fmt.format(stat.total)}. Refreshed ${new Date(liveData.refreshedAt).toLocaleString()}.`;target.append(updated);
  }
  function renderLayers() {
    if(boundaryLayer){boundaryLayer.setStyle(polygonStyle);boundaryLayer.eachLayer(layer=>{const name=featureBorough(layer.feature);layer.unbindTooltip();layer.bindTooltip(name,{sticky:true});});}
    if(heatLayer){map.removeLayer(heatLayer);heatLayer=null;}if(requestLayer){map.removeLayer(requestLayer);requestLayer=null;}
    if(!liveData)return;
    if(mode==="density"){
      if(L.heatLayer){heatLayer=L.heatLayer(liveData.points.map(p=>[p.lat,p.lon,.65]),{radius:20,blur:18,maxZoom:16,gradient:{.25:"#3f8990",.55:"#e4bd62",.85:"#ed765e"}}).addTo(map);}
      else {requestLayer=L.layerGroup(liveData.points.map(p=>L.circleMarker([p.lat,p.lon],{radius:4,color:"#b8f0dd",fillColor:"#28a68d",fillOpacity:.55,weight:1}).bindTooltip(`#${p.id} · ${p.category} · ${p.status}`).on("click",()=>{}))).addTo(map);}
    } else if(mode==="category") {
      const palette=["#38bdf8","#fbbf24","#fb7185","#a78bfa","#34d399","#f97316","#e879f9"];
      requestLayer=L.layerGroup(liveData.points.map(p=>L.circleMarker([p.lat,p.lon],{radius:4,color:"#e7f2f6",weight:.6,fillColor:palette[Math.abs([...p.category].reduce((n,c)=>n+c.charCodeAt(0),0))%palette.length],fillOpacity:.75}).bindTooltip(`<b>${escapeHtml(p.category)}</b><br>${escapeHtml(p.descriptor)}<br>Request #${escapeHtml(p.id)}`))).addTo(map);
    }
  }
  function escapeHtml(value){return String(value).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
  async function loadData(refresh=false) {
    if(pending)return;pending=true;const status=$("live-map-status"),updated=$("live-updated");status.textContent="Fetching aggregate statistics and recent records from NYC Open Data…";status.classList.remove("is-error");
    try {
      const params=new URLSearchParams({range:$("live-range")?.value||"30d"});const category=$("live-category")?.value||"";if(category&&mode==="category")params.set("category",category);if(refresh)params.set("refresh","1");
      const [dataResponse,boundaryResponse]=await Promise.all([fetch("/api/nyc311?"+params),fetch("/api/nyc311/boundaries"+(refresh?"?refresh=1":""))]);
      const data=await dataResponse.json();if(!dataResponse.ok||!data.ok)throw new Error(data.error||"Live data is unavailable.");liveData=data;
      if(!boundaryResponse.ok)throw new Error("NYC borough boundary data is unavailable.");const boundaries=await boundaryResponse.json();if(!boundaries.ok||!boundaries.geojson?.features?.length)throw new Error(boundaries.error||"No official borough boundaries were returned.");
      if(boundaryLayer)map.removeLayer(boundaryLayer);boundaryLayer=L.geoJSON(boundaries.geojson,{style:polygonStyle,onEachFeature:(feature,layer)=>{const name=featureBorough(feature);layer.on({click:()=>showDetail(name),mouseover:()=>layer.setStyle({weight:3,color:"#f7e6aa"}),mouseout:()=>boundaryLayer.resetStyle(layer)});layer.bindTooltip(name);}}).addTo(map);
      const bounds=boundaryLayer.getBounds();if(bounds.isValid())map.fitBounds(bounds,{padding:[18,18]});
      renderLayers();showDetail(selectedBorough);
      const categories=[...new Set((data.stats||[]).flatMap(stat=>(stat.topCategories||[]).map(item=>item.name)))].sort();const select=$("live-category"),old=select?.value;if(select){select.replaceChildren(new Option("All complaint types",""),...categories.map(name=>new Option(name,name)));if(categories.includes(old))select.value=old;}
      $("live-category-wrap").hidden=mode!=="category";
      status.textContent=`${fmt.format(data.stats.reduce((n,s)=>n+s.total,0))} requests in range · ${fmt.format(data.pointCountReturned)} of ${fmt.format(data.locatedRecordCount)} coordinate-valid records shown${data.pointsTruncated?" (map point limit reached)":""} · ${fmt.format(data.missingCoordinateCount)} without coordinates.`;
      const sourceStamp=Number(data.sourceUpdatedAt);const sourceUpdated=Number.isFinite(sourceStamp)?new Date(sourceStamp<1000000000000?sourceStamp*1000:sourceStamp):new Date(data.sourceUpdatedAt);
      updated.textContent="Fetched "+new Date(data.refreshedAt).toLocaleTimeString()+ (data.sourceUpdatedAt?" · Source updated "+sourceUpdated.toLocaleDateString():"")+(data.cached?" · cached":"");
      const unresolvedTotal=data.stats.reduce((n,s)=>n+s.unresolved,0);$("live-legend").textContent=mode==="unresolved"?`Unresolved means source status is not “Closed”: ${fmt.format(unresolvedTotal)} in range.`:mode==="borough"?"Borough fill shows request count from server-side aggregates; click a borough for its counts and share.":mode==="category"?"Colored points are individual public records with valid coordinates; colors distinguish complaint types.":"Heat surface uses individual public records with valid source coordinates (up to 2,500 most recent).";
    } catch(error) {status.textContent=error.message;status.classList.add("is-error");updated.textContent=liveData?"Live data unavailable · showing last successful response":"Live data unavailable";if(!liveData){if(boundaryLayer){map.removeLayer(boundaryLayer);boundaryLayer=null;}if(heatLayer){map.removeLayer(heatLayer);heatLayer=null;}if(requestLayer){map.removeLayer(requestLayer);requestLayer=null;}showDetail("");}}
    finally{pending=false;}
  }
  modeButtons.forEach(button=>button.addEventListener("click",()=>{mode=button.dataset.liveMode;modeButtons.forEach(item=>item.setAttribute("aria-pressed",String(item===button)));$("live-category-wrap").hidden=mode!=="category";if(liveData){if(mode==="category")loadData();else{renderLayers();$("live-legend").textContent=mode==="density"?"Heat surface shows up to 2,500 most recent coordinate-valid public records.":mode==="borough"?"Borough fill shows aggregate request volume; click a borough for its comparison.":"Borough fill shows unresolved request rate; unresolved means source status is not ‘Closed’.";}}}));
  $("live-range")?.addEventListener("change",()=>loadData());$("live-category")?.addEventListener("change",()=>loadData());$("live-refresh")?.addEventListener("click",()=>loadData(true));
  loadData();setTimeout(()=>map.invalidateSize(),200);
}
