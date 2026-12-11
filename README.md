# Civic Pulse AI

### From Civic Complaints to Evidence-Backed Municipal Action

Civic Pulse AI is an AI-powered municipal intelligence platform that transforms civic complaint data into actionable insights. It helps municipal analysts understand complaint patterns, identify unresolved requests, explore geographic hotspots, investigate operational issues, and generate evidence-backed reports.

Our goal is to make civic operations more transparent, explainable, and data-driven.

---

## Key Features

### 1. Municipal Analytics Dashboard
- Interactive KPI cards (`Matching requests`, `Unresolved requests`, `Average time to close`, and `Median closure time`).
- Interactive SVG visualizations for borough comparisons (Volume, Unresolved Rate %, Median Close Time) and daily request trends.
- Borough, problem type, date-slice, and data-anomaly filters, plus local CSV upload (`Open CSV`).
- Sortable request log table with record-level inspection modal.

### 2. NYC Live Intelligence Map
- Interactive geographic map powered by Leaflet (`leaflet` + `leaflet.heat`) and Esri World Dark Gray Base map tiles.
- Official NYC borough boundary GeoJSON overlay fetched from NYC Open Data (`gthc-hcne`).
- Live-connected NYC 311 service request data (`erm2-nwe9`) with `7d` and `30d` date range selection and manual refresh.
- Four map modes:
  - **Request Density** (heat layer over coordinate-valid records, up to 2,500 most recent points)
  - **Borough Comparison** (choropleth styled by aggregate request volume)
  - **Unresolved** (choropleth styled by non-`Closed` request share)
  - **Complaint Categories** (color-coded point markers with complaint-type filtering)
- Interactive Borough Intelligence side panel showing total requests, unresolved count/share, closed count, median closure time, leading agency, and top complaint categories.

### 3. Data Reliability Engine
- Sample coverage windows and snapshot timestamp tracking.
- Missing and anomalous record detection (e.g., non-Closed rows with a Closed Date, Closed Date earlier than Created Date, invalid/blank dates, missing fields).
- One-click anomaly filtering and record inspection.
- Transparent comparison limitations and small-sample warnings (`n < 30`).

### 4. Complaint Priority Queue
- Review-priority banding (`Critical`, `High`, `Medium`, `Recent`, `Unknown`) of unresolved requests based on age relative to the dataset snapshot timestamp.
- Agency and priority-band filtering.
- Direct record locating and inspection in the Request Log.

### 5. AI Investigation Agent
- Server-side Gemini integration (`POST /api/investigate`) grounded in deterministic metrics and verified complaint IDs from the active filtered view.
- Suggested starter questions, multi-turn conversation history, verified findings, data/scope limitations, and clickable complaint ID evidence links.

### 6. Decision Simulator
- Side-by-side comparison of three hypothetical review-selection strategies on unresolved requests (`Oldest First`, `Age Threshold`, and `Largest Agency Limit`).
- Overlap analysis, borough/agency distributions, sample ID inspection, and optional inclusion in shift brief and PDF exports.

### 7. Evidence-Linked Shift Reports
- Deterministic local operational brief linking findings to supporting complaint IDs and filter actions.
- Optional server-side Gemini explanation and recommendations (`POST /api/shift-report/ai`).
- Persistent report history stored in SQLite (`GET/POST /api/shift-reports`, `GET /api/shift-reports/:id`).
- Client-side PDF export (`pdf.js`) and clipboard brief copy.

---

## Data Sources

**NYC Open Data — 311 Service Requests from 2020 to Present**

- Dataset ID: `erm2-nwe9`
- API Endpoint: https://data.cityofnewyork.us/resource/erm2-nwe9.json

**NYC Borough Boundaries**

- Dataset ID: `gthc-hcne`
- Dataset Page: https://data.cityofnewyork.us/City-Government/Borough-Boundaries/gthc-hcne
- GeoJSON Endpoint: https://data.cityofnewyork.us/resource/gthc-hcne.geojson

The application fetches live NYC 311 aggregates and recent coordinate-valid records (up to 2,500 points) separately from the bundled historical sample (`data/requests.csv`). NYC Open Data is updated periodically at the source and should not be interpreted as a real-time emergency monitoring system.

---

## Technology Stack

| Technology | Purpose |
|---|---|
| HTML5 | Semantic dashboard structure (`index.html`) |
| CSS3 | Responsive warm-light UI & layout (`style.css`) |
| JavaScript (ES Modules) | Client-side analytics, charts, PDF export, and map logic |
| Node.js (`node:http`) | Zero-dependency HTTP server and API gateway (`server.js`) |
| SQLite (`node:sqlite`) | Local shift report persistence (`store.js`) |
| Gemini API | Server-side AI shift explanations and investigation (`gemini.js`) |
| Leaflet & `leaflet.heat` | Interactive NYC borough map, choropleths, markers, and heat surface (`live-map.js`) |
| NYC Open Data (Socrata) | Live 311 service requests and official borough boundaries (`live311.js`) |
| Esri Map Tiles | Dark gray geographic basemap tiles |

---

## Application Architecture

```text
Synapse_6/
├── index.html          # Dashboard shell, navigation, panels, and modal dialog
├── style.css           # Responsive styling and map/panel layout
├── board.js            # Main dashboard controller, filters, queue, AI & simulator UI
├── charts.js           # SVG borough comparison and daily trend charts
├── counts.js           # Deterministic metrics, reliability checks, priority bands, simulator
├── csv.js              # Local CSV parser
├── live-map.js         # Leaflet map controller, mode switching, and borough detail panel
├── pdf.js              # Client-side PDF report generator
├── server.js           # Node.js HTTP server, static hosting, and /api/* routes
├── live311.js          # NYC Open Data 311 & borough boundary client with TTL cache
├── gemini.js           # Server-side Gemini API prompts and ID-grounding validation
├── store.js            # SQLite report persistence (.data/shift_reports.db)
├── package.json        # Node package manifest (type: module, npm start)
└── data/
    └── requests.csv    # Bundled historical NYC 311 sample (8,000 records)
```

---

## Getting Started

### Prerequisites

- **Node.js 24** (or a Node.js version with `node:sqlite` support; verified on Node.js v24.16.0).
- **npm** (used to run `npm start`; `package.json` has no third-party npm dependencies).
- **Gemini API key** (optional; required only for server-side Gemini shift explanations and the AI Investigation Agent).
- **Internet connection** for live NYC Open Data (`/api/nyc311`, `/api/nyc311/boundaries`), Leaflet CDN assets, and Esri map tiles.

### 1. Clone the repository

```bash
git clone https://github.com/LakshyaMalviyaLM/synpase-project.git
```

### 2. Enter the application directory

```bash
cd synpase-project/Synapse_6
```

### 3. Install dependencies (optional / no external packages)

```bash
npm install
```

### 4. Configure environment variables

Create a `.env` file in `Synapse_6/`:

```env
GEMINI_API_KEY=your_gemini_api_key_here
```

Optional environment variables supported by the server:
- `GEMINI_MODEL` (defaults to `gemini-3.5-flash-lite`)
- `SOCRATA_APP_TOKEN` (optional NYC Open Data Socrata app token)
- `NYC311_CACHE_SECONDS` (cache TTL in seconds, minimum `30`, defaults to `300`)
- `PORT` (defaults to `3000`)

Never commit your actual API keys or `.env` file.

### 5. Start the application

```bash
npm start
```

### 6. Open the application

```text
http://localhost:3000
```

---

## Security Notes

- Keep API credentials (`GEMINI_API_KEY`, `SOCRATA_APP_TOKEN`) strictly in server-side environment variables or `.env`.
- Never expose API keys in frontend JavaScript.
- Do not commit `.env`, `.data/*.db*` SQLite database files, or local secrets.
- Static file serving in `server.js` blocks direct HTTP access to `.db`/`.sqlite` files and server/config modules (`server.js`, `gemini.js`, `store.js`, `package.json`, `package-lock.json`).
- Treat public complaint descriptions carefully as source records may contain sensitive operational details.

---

## Data Limitations

Civic Pulse AI prioritizes transparent and responsible municipal analytics:

- **Upstream availability**: Live NYC 311 data availability depends on the upstream NYC Open Data Socrata API, which can rate-limit or time out under external load.
- **Coordinate coverage**: Not every 311 complaint includes valid latitude/longitude coordinates; records without valid coordinates are counted in borough aggregates but excluded from map markers and heat surfaces, and map point payloads are capped at 2,500 most recent located records.
- **Non-normalized counts**: Borough totals reflect raw extract counts rather than population-adjusted or per-capita rates.
- **Separate data sources**: The bundled historical sample (`data/requests.csv`) and live NYC 311 endpoint are independent datasets and are not merged.
- **Advisory AI outputs**: Gemini explanations and investigation responses are decision-support summaries constrained to verified metrics and IDs, not causal conclusions.
- **Hypothetical simulations**: Decision Simulator outputs are hypothetical selection comparisons based on the active filtered snapshot, not resolution forecasts or SLA guarantees.
