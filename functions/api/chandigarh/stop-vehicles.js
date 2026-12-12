/**
 * Cloudflare Pages Function for Chandigarh Tricity (CTU) Stop Vehicles
 * Endpoint: /api/tricity/stop-vehicles?routes=35A,202
 *
 * Data comes from the reclaim.city GTFS-RT feed only (see chandigarh-tricity-rt.js);
 * there is no fallback source.
 */
import { fetchVehiclePositions, matchesRouteId } from './chandigarh-tricity-rt.js';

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
    const routesParam = new URL(request.url).searchParams.get('routes');

    if (!routesParam) {
      return jsonResponse({ error: 'routes parameter is required' }, 400);
    }

    const routeNumbers = routesParam
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean);

    if (routeNumbers.length === 0) {
      return jsonResponse({ vehicles: [] }, 200);
    }

    let allFeedVehicles = [];
    try {
      allFeedVehicles = await fetchVehiclePositions();
    } catch (error) {
      console.error('Tricity GTFS-RT feed fetch failed:', error);
      return jsonResponse({ vehicles: [] }, 200, { 'Cache-Control': 'public, max-age=15' });
    }

    const vehicles = [];
    for (const routeNo of routeNumbers) {
      for (const v of allFeedVehicles) {
        if (v.lat == null || v.lng == null) continue;
        if (!matchesRouteId(v, routeNo)) continue;
        vehicles.push({
          vehicleId: v.vehicleId,
          vehicleNumber: v.vehicleLabel || v.vehicleId,
          lat: v.lat,
          lng: v.lng,
          bearing: v.bearing || null,
          routeNames: [routeNo],
        });
      }
    }

    const cacheHeaders = { 'Cache-Control': 'public, max-age=15' };
    return jsonResponse({ vehicles }, 200, cacheHeaders);
  } catch (error) {
    console.error('Tricity Stop Vehicles Function Error:', error);
    return jsonResponse(
      { error: 'Failed to fetch vehicle data', message: error.message },
      500,
    );
  }
}
