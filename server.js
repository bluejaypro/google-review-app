/**
 * GBP Fast-Loop Data Extractor — Backend Server
 * Version: GBP-FLD-v3.0
 *
 * Implements the full system prompt execution workflow using real
 * Google Maps Platform API calls. API key is never exposed to the browser.
 *
 * Endpoints:
 *   GET  /api/health          — health check
 *   POST /api/extract         — main extraction (all 5 steps)
 *   GET  /api/validate-key    — confirms API key is set
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.GOOGLE_MAPS_API_KEY;

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname))); // serve gbp_visualizer.html

// ─── Constants ────────────────────────────────────────────────────────────────
const RADIUS_MAP = { 5: 8047, 10: 16093, 15: 24140, 20: 32187 };
const ZOOM_MAP = { 5: 12, 10: 11, 15: 10, 20: 9 };
const RANK_COLORS = ['#34A853', '#FBBC04', '#EA4335', '#8ab4f8', '#f28b82',
    '#a8c7fa', '#fcad70', '#81c995', '#ff8bcb', '#c58af9'];

const VALID_STATES = new Set([
    'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA',
    'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
    'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT',
    'VA', 'WA', 'WV', 'WI', 'WY', 'DC'
]);

// ─── Google Maps API base URLs ─────────────────────────────────────────────
const GEOCODE_URL = 'https://maps.googleapis.com/maps/api/geocode/json';
const PLACES_BASE = 'https://places.googleapis.com/v1/places';
const NEARBY_URL = `${PLACES_BASE}:searchNearby`;
const TEXT_SEARCH_URL = `${PLACES_BASE}:searchText`;

// Fields requested from Places API (New) — minimizes cost
const PLACE_FIELD_MASK = [
    'places.id',
    'places.displayName',
    'places.primaryType',
    'places.types',
    'places.formattedAddress',
    'places.location',
    'places.nationalPhoneNumber',
    'places.websiteUri',
    'places.rating',
    'places.userRatingCount',
    'places.businessStatus',
    'places.googleMapsUri',
    'places.regularOpeningHours',
    'places.reviews'
].join(',');

const DETAIL_FIELD_MASK = [
    'id',
    'displayName',
    'primaryType',
    'types',
    'formattedAddress',
    'location',
    'nationalPhoneNumber',
    'websiteUri',
    'rating',
    'userRatingCount',
    'businessStatus',
    'googleMapsUri',
    'reviews'
].join(',');

// ─── Utility: Haversine distance (miles) ──────────────────────────────────────
function haversine(lat1, lng1, lat2, lng2) {
    const R = 3958.8; // Earth radius in miles
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLng = (lng2 - lng1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 +
        Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
    return parseFloat((R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))).toFixed(2));
}

// ─── Utility: Review velocity calculation ─────────────────────────────────────
function computeVelocity(reviews, totalReviews) {
    if (!reviews || reviews.length === 0) {
        return { reviews_last_30d: null, reviews_last_90d: null, avg_monthly_reviews: null };
    }
    const now = Date.now();
    const ms30 = 30 * 24 * 60 * 60 * 1000;
    const ms90 = 90 * 24 * 60 * 60 * 1000;
    let count30 = 0, count90 = 0, earliest = now;

    reviews.forEach(r => {
        const t = new Date(r.publishTime || r.relativePublishTimeDescription || 0).getTime();
        if (!isNaN(t)) {
            if (now - t <= ms30) count30++;
            if (now - t <= ms90) count90++;
            if (t < earliest) earliest = t;
        }
    });

    const monthsSinceFirst = Math.max(1, (now - earliest) / (1000 * 60 * 60 * 24 * 30));
    return {
        reviews_last_30d: count30,
        reviews_last_90d: count90,
        avg_monthly_reviews: parseFloat((totalReviews / monthsSinceFirst).toFixed(1))
    };
}

// ─── Utility: Validate API response fields ────────────────────────────────────
function validatePlace(place) {
    const corrections = [];
    if (!place.displayName?.text) {
        return { valid: false, corrections: ['Missing displayName — skipped'] };
    }
    const lat = place.location?.latitude;
    const lng = place.location?.longitude;
    if (lat == null || lng == null || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        return { valid: false, corrections: ['Invalid coordinates — skipped'] };
    }
    if (place.rating != null && (place.rating < 0 || place.rating > 5)) {
        place.rating = null;
        corrections.push(`${place.displayName.text}: rating out of range, set to null`);
    }
    if (place.userRatingCount != null && place.userRatingCount < 0) {
        place.userRatingCount = 0;
        corrections.push(`${place.displayName.text}: negative userRatingCount, corrected to 0`);
    }
    return { valid: true, corrections };
}

// ─── Retry loop wrapper ───────────────────────────────────────────────────────
async function withRetry(stepName, attempts, fn, errorAccumulator) {
    let lastError = null;
    for (let i = 1; i <= attempts; i++) {
        try {
            const result = await fn(i);
            return { success: true, data: result, attempts: i, lastError: null };
        } catch (err) {
            lastError = err.response?.data?.error?.message || err.message || 'Unknown error';
            errorAccumulator.count += 1;
        }
    }
    return { success: false, data: null, attempts, lastError };
}

// ─── STEP 1: Geocode city center ──────────────────────────────────────────────
async function geocodeCityCenter(city, state, country, errorAcc) {
    const address = `${city}, ${state}, ${country}`;
    const result = await withRetry('geocode_centroid', 3, async (attempt) => {
        const resp = await axios.get(GEOCODE_URL, {
            params: { address, key: API_KEY, components: `country:${country}` }
        });
        if (resp.data.status !== 'OK' || !resp.data.results.length) {
            throw new Error(`Geocode failed (attempt ${attempt}): ${resp.data.status}`);
        }
        return resp.data.results[0].geometry.location;
    }, errorAcc);

    return result;
}

// ─── STEP 2: Nearby search ────────────────────────────────────────────────────
async function nearbySearch(lat, lng, radiusMeters, serviceCategory, maxResults, errorAcc) {
    const body = {
        locationRestriction: {
            circle: { center: { latitude: lat, longitude: lng }, radius: radiusMeters }
        },
        includedTypes: [serviceCategory.toLowerCase().replace(/\s+/g, '_')],
        maxResultCount: Math.min(maxResults, 20),
        rankPreference: 'DISTANCE'
    };

    const result = await withRetry('nearby_search', 3, async (attempt) => {
        const headers = {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': API_KEY,
            'X-Goog-FieldMask': PLACE_FIELD_MASK
        };
        let resp;
        if (attempt === 1 || attempt === 2) {
            // Attempt 2: broaden by removing type filter, widen radius +25%
            const broadBody = attempt === 2
                ? { ...body, includedTypes: undefined, locationRestriction: { circle: { center: { latitude: lat, longitude: lng }, radius: Math.round(radiusMeters * 1.25) } } }
                : body;
            resp = await axios.post(NEARBY_URL, broadBody, { headers });
        } else {
            // Attempt 3: fall back to text search
            const textBody = {
                textQuery: `${serviceCategory} near ${lat},${lng}`,
                maxResultCount: Math.min(maxResults, 20),
                locationBias: { circle: { center: { latitude: lat, longitude: lng }, radius: radiusMeters * 1.5 } }
            };
            resp = await axios.post(TEXT_SEARCH_URL, textBody, { headers: { ...headers, 'X-Goog-FieldMask': PLACE_FIELD_MASK } });
        }
        const places = resp.data.places || [];
        if (places.length === 0) throw new Error(`No results (attempt ${attempt})`);
        return places;
    }, errorAcc);

    return result;
}

// ─── STEP 2b: Place details ───────────────────────────────────────────────────
async function getPlaceDetails(placeId, errorAcc) {
    const result = await withRetry(`place_details:${placeId}`, 3, async () => {
        const resp = await axios.get(`${PLACES_BASE}/${placeId}`, {
            headers: {
                'X-Goog-Api-Key': API_KEY,
                'X-Goog-FieldMask': DETAIL_FIELD_MASK
            }
        });
        return resp.data;
    }, errorAcc);
    return result;
}

// ─── STEP 5: Extract localized signals ────────────────────────────────────────
function extractSignals(profiles) {
    const termFreq = {};
    const geoTerms = new Set();
    const noiseWords = new Set(['and', 'the', 'for', 'with', 'from', 'that', 'this', 'llc', 'inc', 'co', 'company', 'services', 'service', 'corp', 'corporation', 'partnership', 'limited', 'plumbing', 'plumber', 'heating', 'cooling', 'hvac', 'drain', 'sewer', 'water', 'repair', 'emergency', 'fast', 'local', 'best', 'top', 'rated', 'licensed', 'of', 'by', 'at', 'on', 'in', 'near', 'around']);

    profiles.forEach(p => {
        // Mine business names for unique terms
        const words = (p.business_name || '').toLowerCase().split(/[\s,&-]+/);
        words.forEach(w => {
            if (w.length > 3 && !noiseWords.has(w)) {
                termFreq[w] = (termFreq[w] || 0) + 1;
            }
        });

        // Mine primary/secondary categories
        const cats = [p.primary_category, ...(p.secondary_categories || [])].filter(Boolean);
        cats.forEach(cat => {
            const term = cat.replace(/_/g, ' ').toLowerCase();
            termFreq[term] = (termFreq[term] || 0) + 1;
        });

        // Mine address for geo modifiers
        const addrParts = (p.formatted_address || '').split(',');
        addrParts.forEach(part => {
            const trimmed = part.trim();
            // Skip zip codes and "USA"
            if (trimmed && !/^\d{5}(-\d{4})?$/.test(trimmed) && !trimmed.includes('USA')) {
                geoTerms.add(trimmed);
            }
            // Extract zip codes separately
            const zipMatch = trimmed.match(/\b\d{5}\b/);
            if (zipMatch) geoTerms.add(zipMatch[0]);
        });
    });

    // Sort terms by frequency
    const serviceTerms = Object.entries(termFreq)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 12)
        .map(([w]) => w);

    return {
        common_service_terms: serviceTerms,
        geo_modifiers: Array.from(geoTerms).slice(0, 12)
    };
}

// ─── Build visualization_simulation object ────────────────────────────────────
function buildVisualizationConfig(profiles, centroid, radiusMeters, radiusMiles) {
    const zoomLevel = ZOOM_MAP[radiusMiles] || 11;

    const markers = profiles.map((p, i) => ({
        place_id: p.place_id,
        lat: p.coordinates.lat,
        lng: p.coordinates.lng,
        label: p.business_name,
        color: RANK_COLORS[i] || '#8ab4f8',
        tooltip: `${p.business_name} | ★${p.avg_rating} | ${p.total_reviews} reviews`
    }));

    return {
        map_config: {
            center: centroid,
            zoom_level: zoomLevel,
            radius_circle: { radius_meters: radiusMeters, stroke_color: '#4285F4', fill_opacity: 0.08 },
            markers
        },
        chart_config: {
            competitor_bar_chart: {
                x_axis: 'business_name',
                y_axis: 'avg_rating',
                secondary_y: 'total_reviews',
                sort: 'ranking_position ASC',
                data: profiles.map(p => ({ business_name: p.business_name, avg_rating: p.avg_rating, total_reviews: p.total_reviews }))
            },
            review_velocity_chart: {
                x_axis: 'business_name',
                y_values: ['reviews_last_30d', 'reviews_last_90d'],
                chart_type: 'grouped_bar',
                data: profiles.map(p => ({
                    business_name: p.business_name,
                    reviews_last_30d: p.review_velocity?.reviews_last_30d ?? null,
                    reviews_last_90d: p.review_velocity?.reviews_last_90d ?? null
                }))
            },
            proximity_scatter: {
                x_axis: 'distance_from_centroid_miles',
                y_axis: 'avg_rating',
                bubble_size: 'total_reviews',
                data: profiles.map(p => ({
                    business_name: p.business_name,
                    distance_from_centroid_miles: p.distance_from_centroid_miles,
                    avg_rating: p.avg_rating,
                    total_reviews: p.total_reviews
                }))
            }
        }
    };
}

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN EXTRACTION ENDPOINT
// ═══════════════════════════════════════════════════════════════════════════════
app.post('/api/extract', async (req, res) => {
    const startTime = Date.now();
    const executionLog = [];
    const errors = [];
    const errorAcc = { count: 0 };

    // ── Input validation ──────────────────────────────────────────────────────
    let { service_category, city, state, county = null, country = 'US', search_radius_miles, max_competitors = 5 } = req.body;

    if (!service_category?.trim()) return res.status(400).json({ error: 'service_category is required' });
    if (!city?.trim()) return res.status(400).json({ error: 'city is required' });
    if (!state?.trim()) return res.status(400).json({ error: 'state is required' });
    if (!VALID_STATES.has(state.toUpperCase())) return res.status(400).json({ error: 'invalid state abbreviation' });
    if (![5, 10, 15, 20].includes(Number(search_radius_miles))) return res.status(400).json({ error: 'search_radius_miles must be 5, 10, 15, or 20' });
    if (!API_KEY || API_KEY === 'YOUR_API_KEY_HERE') return res.status(500).json({ error: 'GOOGLE_MAPS_API_KEY not configured in .env' });

    search_radius_miles = Number(search_radius_miles);
    max_competitors = Math.min(Number(max_competitors) || 5, 10);
    state = state.toUpperCase();
    const radiusMeters = RADIUS_MAP[search_radius_miles];

    // ── Abort check ───────────────────────────────────────────────────────────
    const checkAbort = () => {
        if (errorAcc.count >= 9) {
            throw { aborted: true, message: 'Too many API failures. Check API key, quotas, and input parameters.' };
        }
    };

    try {
        // ════════════════════════════════════════
        // STEP 1 — Geocode city center
        // ════════════════════════════════════════
        const geocodeResult = await geocodeCityCenter(city, state, country, errorAcc);
        checkAbort();

        if (!geocodeResult.success) {
            executionLog.push({ step: 'geocode_centroid', status: 'degraded', attempts: geocodeResult.attempts, last_error: geocodeResult.lastError, businesses_skipped: 0, validation_corrections: [] });
            errors.push(`Geocoding failed: ${geocodeResult.lastError}`);
            return res.status(502).json({ error: 'geocoding_failed', message: geocodeResult.lastError, execution_log: executionLog, errors });
        }

        const centroid = { lat: parseFloat(geocodeResult.data.lat.toFixed(6)), lng: parseFloat(geocodeResult.data.lng.toFixed(6)) };
        executionLog.push({ step: 'geocode_centroid', status: 'success', attempts: geocodeResult.attempts, last_error: null, businesses_skipped: 0, validation_corrections: [] });

        // ════════════════════════════════════════
        // STEP 2 — Nearby search
        // ════════════════════════════════════════
        const nearbyResult = await nearbySearch(centroid.lat, centroid.lng, radiusMeters, service_category, max_competitors, errorAcc);
        checkAbort();

        let rawPlaces = [];
        if (!nearbyResult.success) {
            executionLog.push({ step: 'nearby_search', status: 'degraded', attempts: nearbyResult.attempts, last_error: nearbyResult.lastError, businesses_skipped: 0, validation_corrections: [] });
            errors.push(`Nearby search failed: ${nearbyResult.lastError}`);
        } else {
            rawPlaces = nearbyResult.data.slice(0, max_competitors);
            executionLog.push({ step: 'nearby_search', status: 'success', attempts: nearbyResult.attempts, last_error: null, businesses_skipped: 0, validation_corrections: [] });
        }

        // ════════════════════════════════════════
        // STEP 2b — Place details loop (per-business)
        // ════════════════════════════════════════
        const detailValidationCorrections = [];
        let detailsSkipped = 0;
        const detailedPlaces = [];

        for (const place of rawPlaces) {
            checkAbort();
            const placeId = place.id;
            const detailResult = await getPlaceDetails(placeId, errorAcc);

            if (!detailResult.success) {
                detailsSkipped++;
                detailValidationCorrections.push(`${placeId}: details failed after 3 attempts — skipped`);
                continue;
            }

            const detail = detailResult.data;
            const { valid, corrections } = validatePlace(detail);
            detailValidationCorrections.push(...corrections);
            if (!valid) { detailsSkipped++; continue; }

            detailedPlaces.push({ raw: place, detail });
        }

        executionLog.push({ step: 'place_details_loop', status: detailsSkipped > 0 ? 'degraded' : 'success', attempts: 1, last_error: null, businesses_skipped: detailsSkipped, validation_corrections: detailValidationCorrections });

        // ════════════════════════════════════════
        // STEP 3 — Compute review velocity +
        // STEP 4 — Competitor proximity analysis
        // ════════════════════════════════════════
        const velocityCorrections = [];

        let rawProfiles = detailedPlaces.map(({ detail }, idx) => {
            const lat = parseFloat((detail.location?.latitude || 0).toFixed(6));
            const lng = parseFloat((detail.location?.longitude || 0).toFixed(6));
            const rating = detail.rating != null ? parseFloat(detail.rating.toFixed(1)) : null;
            const totalReviews = detail.userRatingCount || 0;
            const reviews = detail.reviews || [];
            const velocity = computeVelocity(reviews, totalReviews);

            return {
                place_id: detail.id,
                business_name: detail.displayName?.text || 'Unknown',
                primary_category: detail.primaryType || null,
                secondary_categories: (detail.types || []).filter(t => t !== detail.primaryType),
                formatted_address: detail.formattedAddress || null,
                coordinates: { lat, lng },
                phone: detail.nationalPhoneNumber || null,
                website: detail.websiteUri || null,
                avg_rating: rating,
                total_reviews: totalReviews,
                business_status: detail.businessStatus || null,
                google_maps_url: detail.googleMapsUri || null,
                review_velocity: velocity,
                distance_from_centroid_miles: haversine(centroid.lat, centroid.lng, lat, lng)
            };
        });

        // Sort: rating DESC, then reviews DESC
        rawProfiles.sort((a, b) => {
            if ((b.avg_rating || 0) !== (a.avg_rating || 0)) return (b.avg_rating || 0) - (a.avg_rating || 0);
            return b.total_reviews - a.total_reviews;
        });

        // Assign ranking positions
        const businessProfiles = rawProfiles.map((p, i) => {
            // Cluster detection: any other business within 1 mile?
            const clusterDetected = rawProfiles.some((other, j) => {
                if (i === j) return false;
                return haversine(p.coordinates.lat, p.coordinates.lng, other.coordinates.lat, other.coordinates.lng) <= 1.0;
            });
            return { ...p, ranking_position: i + 1, cluster_detected: clusterDetected };
        });

        executionLog.push({ step: 'review_velocity_compute', status: 'success', attempts: 1, last_error: null, businesses_skipped: 0, validation_corrections: velocityCorrections });

        // ════════════════════════════════════════
        // STEP 5 — Localized signals
        // ════════════════════════════════════════
        const localizedSignals = extractSignals(businessProfiles);
        executionLog.push({ step: 'localized_signals_extract', status: 'success', attempts: 1, last_error: null, businesses_skipped: 0, validation_corrections: [] });

        // ════════════════════════════════════════
        // BUILD FINAL OUTPUT
        // ════════════════════════════════════════
        const output = {
            extraction_metadata: {
                tool_version: 'GBP-FLD-v3.0',
                timestamp_utc: new Date().toISOString(),
                query: {
                    service_category,
                    city,
                    state,
                    county: county || null,
                    country,
                    search_radius_miles,
                    search_radius_meters: radiusMeters,
                    search_centroid: centroid,
                    centroid_source: 'geocoded_city_center'
                },
                duration_ms: Date.now() - startTime
            },
            business_profiles: businessProfiles,
            localized_signals: localizedSignals,
            execution_log: executionLog,
            visualization_simulation: buildVisualizationConfig(businessProfiles, centroid, radiusMeters, search_radius_miles),
            errors
        };

        return res.json(output);

    } catch (err) {
        if (err.aborted) {
            return res.status(502).json({
                error: 'extraction_aborted',
                message: err.message,
                execution_log: executionLog,
                errors
            });
        }
        console.error('Unexpected error:', err.message);
        return res.status(500).json({ error: 'internal_error', message: err.message });
    }
});

// ─── Health check ─────────────────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
    res.json({
        status: 'ok',
        version: 'GBP-FLD-v3.0',
        api_key_set: !!(API_KEY && API_KEY !== 'YOUR_API_KEY_HERE'),
        timestamp: new Date().toISOString()
    });
});

// ─── Validate key endpoint ────────────────────────────────────────────────────
app.get('/api/validate-key', async (req, res) => {
    if (!API_KEY || API_KEY === 'YOUR_API_KEY_HERE') {
        return res.status(400).json({ valid: false, message: 'GOOGLE_MAPS_API_KEY not set in .env' });
    }
    try {
        const resp = await axios.get(GEOCODE_URL, { params: { address: 'New York, NY, US', key: API_KEY } });
        if (resp.data.status === 'OK') {
            return res.json({ valid: true, message: 'API key is valid and Geocoding API is enabled' });
        } else {
            return res.json({ valid: false, message: `API returned: ${resp.data.status} — ${resp.data.error_message || ''}` });
        }
    } catch (err) {
        return res.status(502).json({ valid: false, message: err.message });
    }
});

// ─── Serve index ──────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'gbp_visualizer.html'));
});

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
    console.log(`\n🌍  GBP Fast-Loop Extractor Backend`);
    console.log(`    Running at: http://localhost:${PORT}`);
    console.log(`    API Key:    ${API_KEY ? '✅ Set' : '❌ Not set — add to .env'}`);
    console.log(`    Health:     http://localhost:${PORT}/api/health\n`);
});
