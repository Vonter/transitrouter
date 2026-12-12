/**
 * Cloudflare Pages Function for Mumbai Live Vehicle Tracking
 * Endpoint: /api/mumbai/vehicles?routetext=A-101
 *           /api/mumbai/vehicles?routeid=<route_id> (a feed route_id
 *           is translated to its public route number, see mumbai-rt.js)
 *
 * The feed's route_id is per-direction; matchesRouteId maps it to the public
 * route number (see mumbai-rt.js). No fallback API exists for this feed.
 *
 * Each vehicle also carries `stops.{lastLocationId,nextLocationId}` —
 * joined from this feed's own TripUpdates by vehicle id — so the plain
 * service page's StopsList (which places a vehicle by looking those up,
 * not from `location` alone) can position it in the stop list, matching
 * what the dedicated /vehicle endpoint already does.
 */
import { occupancyToLoad } from '../vehicle.js';
import { endpointsForRouteId, fetchGtfsRtFeed, localRouteIdFor, matchesRouteId } from './mumbai-rt.js';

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
    const url = new URL(request.url);
    const routeNumber = url.searchParams.get('routetext') || url.searchParams.get('routeid');

    if (!routeNumber) {
      return jsonResponse({ error: 'routetext or routeid parameter is required' }, 400);
    }

    const cacheHeaders = { 'Cache-Control': 'public, max-age=15' };

    let feed = { vehicles: [], tripUpdates: [] };
    try {
      feed = await fetchGtfsRtFeed();
    } catch (error) {
      console.error('Mumbai GTFS-RT feed fetch failed:', error);
      return jsonResponse({ routeText: routeNumber, vehicles: [], source: 'gtfs-rt' }, 200, cacheHeaders);
    }

    const tripUpdateByVehicle = new Map();
    for (const tu of feed.tripUpdates) {
      for (const key of [tu.vehicleId, tu.vehicleLabel]) {
        if (key && !tripUpdateByVehicle.has(key)) tripUpdateByVehicle.set(key, tu);
      }
    }
    const nowSec = Date.now() / 1000;

    const vehicles = feed.vehicles
      .filter((v) => matchesRouteId(v, routeNumber) && v.lat != null && v.lng != null)
      .map((v) => {
        const load = occupancyToLoad(v.occupancyStatus);
        return {
          vehicleId: v.vehicleId,
          vehicleNumber: v.vehicleLabel || v.vehicleId,
          location: { lat: v.lat, lng: v.lng },
          heading: v.bearing || null,
          // The feed's route_id is per direction; the frontend draws the vehicle
          // only in the column that runs from origin to terminus.
          ...endpointsForRouteId(v.routeId),
          // Tells apart routes sharing a number; BEST has no upcoming stops to go by.
          routeId: localRouteIdFor(v.routeId),
          lastRefreshMs: v.timestamp ? v.timestamp * 1000 : null,
          stops: resolveStopPlacement(tripUpdateByVehicle.get(v.vehicleId) || tripUpdateByVehicle.get(v.vehicleLabel), nowSec),
          // In travel order; tells the frontend which direction this vehicle runs.
          upcomingStops:
            (tripUpdateByVehicle.get(v.vehicleId) || tripUpdateByVehicle.get(v.vehicleLabel))
              ?.stopTimeUpdates.map((s) => s.stopId) || [],
          // Only when the feed itself reports occupancy (it doesn't today).
          ...(load && { load }),
        };
      });

    return jsonResponse({ routeText: routeNumber, vehicles, source: 'gtfs-rt' }, 200, cacheHeaders);
  } catch (error) {
    console.error('Mumbai Vehicles API Function Error:', error);
    return jsonResponse(
      { error: 'Failed to fetch vehicle tracking data', message: error.message },
      500,
    );
  }
}

/** Where StopsList.jsx should place this vehicle: after the last stop
 * whose time has passed, else before the next one (mirrors BMTC's
 * matchGtfsRtVehicles — see functions/api/bmtc/vehicles.js). Stop ids are
 * used as-is; no translation needed (see mumbai-rt.js). */
function resolveStopPlacement(tripUpdate, nowSec) {
  const placement = { last: null, current: null, next: null, lastLocationId: null, currentLocationId: null, nextLocationId: null };
  if (!tripUpdate) return placement;

  const timed = tripUpdate.stopTimeUpdates
    .map((stu) => ({ stopId: stu.stopId, time: stu.arrival?.time ?? stu.departure?.time }))
    .filter((s) => s.stopId && s.time != null)
    .sort((a, b) => a.time - b.time);

  let last = null;
  let next = null;
  for (const s of timed) {
    if (s.time <= nowSec) last = s;
    else if (!next) next = s;
  }
  placement.lastLocationId = last?.stopId ?? null;
  placement.nextLocationId = next?.stopId ?? null;
  return placement;
}
