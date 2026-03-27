# Geospatial Local SEO Data Extractor
**Localized Search Intelligence & Fast-Loop Visualization Engine (v3.0)**

This tool automates the extraction of local SEO performance data from Google Business Profiles (GBP) using the Google Maps Platform APIs, formats it as a standardized JSON output, and visualizes it as an interactive dashboard. Built with Google AI Studio + Google Maps Platform

---

## What This Tool Does

This tool extracts structured local business intelligence from Google Business Profiles (GBP) using the Google Maps Platform APIs, formats it as a standardized JSON output, and visualizes it as an interactive dashboard.

**Use case:** Local SEO competitive analysis — find top competitors in any US city for any service category, ranked by review strength, proximity, and review velocity.

---

## Files

| File | Description |
|------|-------------|
| `gbp_visualizer.html` | Self-contained visualization dashboard — open directly in any browser |
| `README.md` | This file |

---

## Visualization Dashboard (`gbp_visualizer.html`)

Open the file directly in Chrome or Edge — **no server, no install, no API key needed**.

### 6 Panels

| Panel | What it shows |
|-------|--------------|
| 🗺️ **Competitor Map** | Interactive Leaflet map · city-center radius circle · color-coded rank pins |
| ⭐ **Rating vs Review Volume** | Dual-axis bar + line chart per competitor |
| 📈 **Review Velocity** | Grouped bar: new reviews in last 30 days vs 90 days |
| 📡 **Proximity Bubble** | Distance from city center vs rating, bubble = review count |
| 🏢 **Business Profiles** | Ranked competitor table with status badge |
| 🔍 **Signals + Exec Log** | Service term pills · geo modifier pills · step-by-step API execution log |

### Loading Your Data

1. Run the system prompt in **Google AI Studio** with your inputs
2. Copy the full JSON response
3. Open `gbp_visualizer.html` in a browser
4. Paste JSON into the **input bar** at the top → click **Load →**
5. All panels update instantly

The JSON is stored in `sessionStorage` (temporary — clears when the tab closes).

---

## System Prompt (Google AI Studio)

The AI agent is configured as:

- **Role:** GBP Fast-Loop Data Extractor (`GBP-FLD-v3.0`)
- **Model:** Gemini 1.5 Pro or Gemini 2.0 Flash
- **Temperature:** 0.1 (deterministic data extraction)
- **Function Calling:** Required (4 functions)

### Required Input Variables

| Variable | Type | Options |
|----------|------|---------|
| `service_category` | string | e.g. `"plumber"`, `"hvac contractor"` |
| `city` | string | e.g. `"Roseville"` |
| `state` | string | 2-letter US state e.g. `"CA"` |
| `county` | string | optional |
| `search_radius_miles` | enum | `5`, `10`, `15`, `20` |
| `max_competitors` | integer | 1–10 (default: 5) |

### Required Google Maps Platform APIs (4 Function Declarations)

1. `google_maps_geocode` — resolves city center coordinates
2. `google_maps_text_search` — fallback text-based search
3. `google_maps_nearby_search` — finds competitors within radius
4. `google_maps_place_details` — retrieves full business profile per result

### Error Handling

The prompt uses a **retry-loop protocol**: 3 attempts per API call with query broadening, graceful degradation, and per-business skip logic. A full `execution_log` is included in every output.

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| AI Model | Google Gemini (via AI Studio) |
| API | Google Maps Platform — Places API (New) + Geocoding API |
| Map | Leaflet.js + CartoDB dark tiles (no key needed in HTML) |
| Charts | Chart.js 4 |
| Memory | Browser `sessionStorage` |
| Font | Inter (Google Fonts) |

---

## Output JSON Structure

```json
{
  "extraction_metadata": { "tool_version": "GBP-FLD-v3.0", "timestamp_utc": "...", "query": {} },
  "business_profiles": [ { "place_id": "...", "avg_rating": 4.8, "review_velocity": {}, ... } ],
  "localized_signals": { "common_service_terms": [], "geo_modifiers": [] },
  "execution_log": [ { "step": "...", "status": "success", "attempts": 1 } ],
  "visualization_simulation": { "map_config": {}, "chart_config": {} },
  "errors": []
}
```

---

## License

MIT — free to use and modify.
