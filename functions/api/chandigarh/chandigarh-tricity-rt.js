/**
 * Reader for the Chandigarh tricity (CTU) GTFS-RT feed from reclaim.city,
 * using its JSON mapping of the protobuf. Normalizes to the
 * { vehicles, tripUpdates } shape the other cities' *-rt.js readers produce.
 *
 * Feed specifics:
 *  - stop_id and trip_id match data/tricity directly.
 *  - route_id ("r35A") is translated to the public route number ("35A"),
 *    which is how the app keys routes.
 *  - TripUpdates carry no vehicle descriptor; their entity id is
 *    "tu-<vehicle id>".
 *  - Vehicles on depot runs or unpublished directions have no trip.
 *  - If CTU's tracker stops, the last good feed stays up, so old positions
 *    and a stale feed are dropped here.
 */
import ROUTE_MAPPING from './chandigarh-route-mapping.js';

const BASE_URL = 'https://maps.reclaim.city/tricity/rt';
const MAX_AGE_SEC = 15 * 60;

const toNumber = (v) => (v == null ? null : Number(v));

export const resolveRouteNo = (routeId) =>
  routeId ? ROUTE_MAPPING[routeId] || routeId : null;

async function fetchJson(file) {
  const res = await fetch(`${BASE_URL}/${file}`, {
    headers: { Accept: 'application/json', 'User-Agent': 'transitrouter' },
    // The feed is cached upstream for 10s.
    cf: { cacheTtl: 10, cacheEverything: true },
  });
  if (!res.ok) throw new Error(`Tricity GTFS-RT ${file} returned ${res.status}`);
  return res.json();
}

function parseVehicles(feed, minTime) {
  const vehicles = [];
  for (const entity of feed.entity || []) {
    const v = entity.vehicle;
    const pos = v?.position;
    if (!pos || pos.latitude == null || pos.longitude == null) continue;
    const timestamp = toNumber(v.timestamp);
    if (timestamp && timestamp < minTime) continue;
    vehicles.push({
      vehicleId: v.vehicle?.id || entity.id,
      vehicleLabel: v.vehicle?.label ?? null,
      tripId: v.trip?.tripId ?? null,
      routeId: resolveRouteNo(v.trip?.routeId),
      lat: pos.latitude,
      lng: pos.longitude,
      bearing: pos.bearing ?? null,
      timestamp,
      occupancyStatus: null,
      occupancyPercentage: null,
    });
  }
  return vehicles;
}

function parseTripUpdates(feed, vehicles, minTime) {
  if (toNumber(feed.header?.timestamp) < minTime) return [];
  const labelById = new Map(vehicles.map((v) => [v.vehicleId, v.vehicleLabel]));
  const event = (e) =>
    e ? { delay: e.delay ?? null, time: toNumber(e.time) } : null;

  const tripUpdates = [];
  for (const entity of feed.entity || []) {
    const t = entity.tripUpdate;
    if (!t?.stopTimeUpdate?.length) continue;
    const vehicleId = entity.id?.replace(/^tu-/, '') || null;
    tripUpdates.push({
      vehicleId,
      vehicleLabel: labelById.get(vehicleId) ?? null,
      tripId: t.trip?.tripId ?? null,
      routeId: resolveRouteNo(t.trip?.routeId),
      stopTimeUpdates: t.stopTimeUpdate.map((u) => ({
        stopId: u.stopId ?? null,
        arrival: event(u.arrival),
        departure: event(u.departure),
      })),
    });
  }
  return tripUpdates;
}

const minFreshTime = () => Date.now() / 1000 - MAX_AGE_SEC;

/** Returns { vehicles, tripUpdates }; routeId is the public route number. */
export async function fetchGtfsRtFeed() {
  const [vp, tu] = await Promise.all([
    fetchJson('vehicle_positions.json'),
    fetchJson('trip_updates.json'),
  ]);
  const minTime = minFreshTime();
  const vehicles = parseVehicles(vp, minTime);
  return { vehicles, tripUpdates: parseTripUpdates(tu, vehicles, minTime) };
}

export async function fetchVehiclePositions() {
  return parseVehicles(await fetchJson('vehicle_positions.json'), minFreshTime());
}

/** Whether a vehicle belongs to the given public route number. */
export function matchesRouteId(vehicle, routeNo) {
  return !!vehicle.routeId && vehicle.routeId === String(routeNo);
}

/**
 * Builds a vehicle_id -> {lat, lng, bearing} lookup from GTFS-RT vehicle
 * positions, for enriching trips resolved from TripUpdates.
 */
export function buildVehicleLocationLookup(vehicles) {
  const byId = new Map();
  for (const v of vehicles) {
    if (v.lat == null || v.lng == null) continue;
    const loc = { lat: v.lat, lng: v.lng, bearing: v.bearing || null };
    if (v.vehicleId && !byId.has(v.vehicleId)) byId.set(v.vehicleId, loc);
    if (v.vehicleLabel && !byId.has(v.vehicleLabel)) byId.set(v.vehicleLabel, loc);
  }
  return byId;
}
