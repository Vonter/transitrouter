/**
 * Cloudflare Pages Function for Chandigarh Tricity (CTU) vehicle lookup
 * Endpoint: /api/tricity/vehicle[?vehicleid=<id or number plate>]
 *
 * Data comes from the reclaim.city GTFS-RT feed only (see chandigarh-tricity-rt.js);
 * there is no fallback source.
 */
import { createVehicleHandler } from '../vehicle.js';
import { fetchGtfsRtFeed } from './chandigarh-tricity-rt.js';

export const onRequest = createVehicleHandler('Tricity', () => fetchGtfsRtFeed());
