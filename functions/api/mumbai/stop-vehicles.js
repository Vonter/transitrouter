/**
 * Cloudflare Pages Function for Mumbai Stop Vehicles (Phase 2)
 * Fetches vehicle positions for multiple routes at a stop.
 * Endpoint: /api/mumbai/stop-vehicles?routes=A-101,500AC
 *
 * `routes` are public route numbers, matched via the id mapping against the feed's route_id
 * (see mumbai-rt.js). No fallback API exists for this feed.
 */
import { endpointsForRouteId, fetchVehiclePositions, matchesRouteId } from './mumbai-rt.js';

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
      console.error('Mumbai GTFS-RT feed fetch failed:', error);
      return jsonResponse({ vehicles: [] }, 200, { 'Cache-Control': 'public, max-age=15' });
    }

    const vehicles = [];
    for (const routeNumber of routeNumbers) {
      for (const v of allFeedVehicles) {
        if (v.lat == null || v.lng == null) continue;
        if (!matchesRouteId(v, routeNumber)) continue;
        vehicles.push({
          vehicleId: v.vehicleId,
          vehicleNumber: v.vehicleLabel || v.vehicleId,
          lat: v.lat,
          lng: v.lng,
          bearing: v.bearing || null,
          routeNames: [routeNumber],
          ...endpointsForRouteId(v.routeId),
        });
      }
    }

    const cacheHeaders = { 'Cache-Control': 'public, max-age=15' };
    return jsonResponse({ vehicles }, 200, cacheHeaders);
  } catch (error) {
    console.error('Mumbai Stop Vehicles Function Error:', error);
    return jsonResponse(
      { error: 'Failed to fetch vehicle data', message: error.message },
      500,
    );
  }
}
