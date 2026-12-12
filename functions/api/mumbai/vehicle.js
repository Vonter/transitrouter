/**
 * Cloudflare Pages Function for Mumbai GTFS-RT vehicle lookup
 * Endpoint: /api/mumbai/vehicle                              (all active vehicles)
 *           /api/mumbai/vehicle?vehicleid=NMMT-MH-43-BX-0423  (one vehicle's info)
 * See ../vehicle.js for the response shapes.
 *
 * Stop ids are translated as the feed is parsed; route ids are translated to the public route
 * number and local route_id via mumbai-rt.js's id mapping.
 */
import { createVehicleHandler } from '../vehicle.js';
import { fetchGtfsRtFeed, localRouteIdFor, routeNameForId } from './mumbai-rt.js';

export const onRequest = createVehicleHandler('Mumbai', () => fetchGtfsRtFeed(), {
  resolveRouteNo: routeNameForId,
  resolveRouteId: localRouteIdFor,
});
