/**
 * Cloudflare Pages Function for Chandigarh Tricity (CTU) Live Arrival Data
 * Endpoint: /api/tricity/arrivals?stationid=c22
 *
 * Data comes from the reclaim.city GTFS-RT feed only (see chandigarh-tricity-rt.js);
 * there is no fallback source.
 */
import { fetchGtfsRtFeed, buildVehicleLocationLookup } from './chandigarh-tricity-rt.js';
import { convertTripUpdatesToServices } from './chandigarh-arrivals.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function jsonResponse(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS, ...extra },
  });
}

export async function onRequest(context) {
  const { request } = context;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (request.method !== 'GET') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  try {
    const stationId = new URL(request.url).searchParams.get('stationid');

    if (!stationId) {
      return jsonResponse({ error: 'stationid parameter is required' }, 400);
    }

    const cacheHeaders = { 'Cache-Control': 'public, max-age=10' };

    let feed = { vehicles: [], tripUpdates: [] };
    try {
      feed = await fetchGtfsRtFeed();
    } catch (error) {
      console.error('Tricity GTFS-RT feed fetch failed:', error);
      return jsonResponse({ services: [], source: 'gtfs-rt' }, 200, cacheHeaders);
    }

    const vehicleLocations = buildVehicleLocationLookup(feed.vehicles);
    const services = convertTripUpdatesToServices(feed.tripUpdates, stationId, vehicleLocations);
    return jsonResponse({ services, source: 'gtfs-rt' }, 200, cacheHeaders);
  } catch (error) {
    console.error('Tricity Arrivals API Function Error:', error);
    return jsonResponse(
      { error: 'Failed to fetch arrival data', message: error.message },
      500,
    );
  }
}
