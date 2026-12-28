import './i18n';

import { mapStyle, C, routeLineGradient } from './utils/theme';
import { getCurrentCity } from './config';
import { getConfigForCity, getApiUrl, isApiDisabled } from './city-config';
import { normalizeName } from './utils/normalizeNames';
import {
  pointDistance,
  closestPointOnSegment,
  findClosestPointOnPolyline,
  cropPolylineFromPoint,
  decodePolylineCached,
} from './utils/geometry';
import { h, render, Fragment } from 'preact';
import {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useMemo,
  useCallback,
} from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import maplibregl from 'maplibre-gl';
import { toGeoJSON } from '@mapbox/polyline';

import Fuse from 'fuse.js';
import { encode } from './utils/specialID';
import fetchCache from './utils/fetchCache';
import { filterStaleArrivalsFromService } from './utils/fetchArrivals';
import {
  assignRouteKeys,
  directionKey,
  getPaths,
  resolveArrivals,
  tripServesStop,
} from './utils/direction';
import { upcomingDepartures } from './utils/scheduleArrivals';
import setIcon from '../utils/setIcon';
import { stopMetrics } from './utils/metricsPage';

import ArrivalTimeText from './components/ArrivalTimeText';
import LiveDataIndicator from './components/LiveDataIndicator.jsx';
import stopImagePath from './images/stop.png';
import stopEndImagePath from './images/stop-end.png';
import busSingleImagePath from './images/bus-single.svg';
import busDoubleImagePath from './images/bus-double.svg';
import busBendyImagePath from './images/bus-bendy.svg';
import busTinyImagePath from './images/bus-tiny-map.png';
import { routeNo } from './utils/routeKey';
import stopLabel from './utils/stopLabel';
import { upgradeLegacyStopLink } from './utils/legacyStopLink';

// Constants
const city = getCurrentCity();
const cityConfig = getConfigForCity(city);
const dataPath = `/data/${city}`;
const DATA_PATHS = {
  stops: `${dataPath}/stops.min.json`,
  routes: `${dataPath}/routes.min.json`,
  services: `${dataPath}/services.min.json`,
  schedule: `https://data.transitrouter.vonter.in/${city}/schedule`,
};

const BUSES = {
  sd: { alt: 'Single deck bus', src: busSingleImagePath, width: 20 },
  dd: { alt: 'Double deck bus', src: busDoubleImagePath, width: 20 },
  bd: { alt: 'Bendy bus', src: busBendyImagePath, width: 26 },
};

const THRESHOLDS = {
  polylineMatch: 0.002, // ~222m
  stopProximity: 0.0045, // ~500m
  busAnimation: 3, // minutes
};

let routesDataCache = null;
let busIdCounter = 1;

// Capture the browser's install prompt as early as possible.
// We defer it so the bookmark button can trigger it later.
let _installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  _installPrompt = e;
});

// Helper to decode polylines with caching
const decodePolyline = (encoded) => decodePolylineCached(encoded, toGeoJSON);

// Service utilities
const getServiceNo = (p) => (p && typeof p === 'object' ? p.serviceNo : p);
const toServiceNoStr = (no) => String(no);

// Use Set for O(1) lookup instead of O(n) array.some()
const getPinnedServiceNumbers = (pinnedServices) =>
  new Set(pinnedServices.map(getServiceNo).filter(Boolean).map(toServiceNoStr));

// Optimized isPinned that accepts pre-computed Set for O(1) lookup
const isPinnedSet = (no, pinnedSet) => pinnedSet.has(toServiceNoStr(no));

// Legacy isPinned for backward compatibility (O(n))
const isPinned = (no, pinnedServices) => {
  const noStr = toServiceNoStr(no);
  return pinnedServices.some((p) => toServiceNoStr(getServiceNo(p)) === noStr);
};

// Map utilities
const clearMapSource = (map, sourceId) => {
  const source = map?.getSource(sourceId);
  if (source) source.setData({ type: 'FeatureCollection', features: [] });
};

const isStopNamed = (names) => [
  'in',
  ['get', 'name'],
  ['literal', Array.from(names)],
];

// Bus matching
const isSameBus = (b1, b2) =>
  b1.feature === b2.feature &&
  b1.type === b2.type &&
  b1.visit_number === b2.visit_number &&
  b1.origin_code === b2.origin_code &&
  b1.destination_code === b2.destination_code;

const isSameBuses = (b1, b2) =>
  b1.map((b) => b._id).join() === b2.map((b) => b._id).join();

// Display thresholds for progressive disclosure
const DISPLAY_LIMITS = {
  maxVisible: 6, // Maximum visible items before "+N more"
};

// Get max arrival time from city config (defaults to 24 hours)
const maxArrivalTime = cityConfig?.maxArrivalTime;

// Components
const Bus = ({
  maxPx,
  index,
  duration_ms,
  type,
  load,
  scheduled,
  _ghost,
  _id,
  maxDuration_ms,
  isFirstFetch,
}) => {
  const busImage = BUSES[type.toLowerCase()];
  const prevPx = useRef();
  const scaleFactor =
    maxDuration_ms && maxDuration_ms > 0
      ? (maxPx - 30) / (maxDuration_ms / 1000 / 60)
      : duration_ms > 0
        ? 10
        : 2.5;
  const px = (duration_ms / 1000 / 60) * scaleFactor;
  const busTooFar = px > maxPx - 30;
  const pxFar = 90 + index * 2;
  const shouldAnimate = !isFirstFetch && prevPx.current !== undefined;

  useEffect(() => {
    prevPx.current = px;
  }, [px]);

  return (
    <span
      id={_id ? `bus-${_id}` : null}
      class={`bus ${_ghost ? 'ghost' : ''}`}
      style={{
        marginLeft: busTooFar ? pxFar + '%' : px.toFixed(1) + 'px',
        transitionDuration: shouldAnimate ? '1s' : '0s',
      }}
    >
      <span class="bus-float">
        <img {...busImage} />
        <br />
        <span
          class={`time time-${load.toLowerCase()}${scheduled ? ' scheduled' : ''}`}
        >
          {scheduled && '~'}
          <ArrivalTimeText ms={duration_ms} />
        </span>
      </span>
    </span>
  );
};

// "+N more" indicator component
const MoreIndicator = ({ count, expanded, onToggle }) => {
  if (count <= 0 && !expanded) return null;

  return (
    <span class="more-indicator" onClick={onToggle}>
      {expanded ? (
        <span class="more-collapse">−</span>
      ) : (
        <span class="more-count">+{count}</span>
      )}
    </span>
  );
};

const BusLane = ({ index, no, buses, maxDuration_ms, isFirstFetch }) => {
  const prevNo = useRef();
  const prevBuses = useRef();
  const busLaneRef = useRef();
  const [busLaneWidth, setBusLaneWidth] = useState(0);
  const [expanded, setExpanded] = useState(false);

  // Filter buses within maxArrivalTime
  const nextBuses = buses.filter(
    (nb) =>
      typeof nb?.duration_ms === 'number' && nb.duration_ms <= maxArrivalTime,
  );

  // Match buses with previous state for smooth transitions
  if (prevNo.current === no && !isSameBuses(prevBuses.current, nextBuses)) {
    nextBuses.forEach((nb) => delete nb._id);
    prevBuses.current
      .filter((b) => !b._ghost)
      .forEach((b, i) => {
        const latestNextBus = nextBuses.find((nb) => {
          if (nb._id || !isSameBus(b, nb)) return false;
          const d = (nb.duration_ms - b.duration_ms) / 1000 / 60;
          return d > -THRESHOLDS.busAnimation && d < THRESHOLDS.busAnimation;
        });
        if (latestNextBus) {
          latestNextBus._id = b._id;
        } else {
          b._ghost = true;
          nextBuses.splice(i, 0, b);
        }
      });
  }

  nextBuses.forEach((nb) => {
    if (!nb._id) nb._id = busIdCounter++;
  });

  useEffect(() => {
    prevNo.current = no;
    // Shallow copy is sufficient since we only need to compare bus properties
    // This is more efficient than structuredClone for simple objects
    prevBuses.current = nextBuses.map((bus) => ({ ...bus }));
  }, [no, nextBuses]);

  useLayoutEffect(() => {
    const el = busLaneRef.current;
    if (!el) return;
    const update = () => {
      const w = el.offsetWidth;
      if (w > 0) setBusLaneWidth(w);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Filter out ghost buses for counting
  const visibleBuses = nextBuses.filter((b) => !b._ghost);
  const totalCount = visibleBuses.length;

  // Determine which buses to show (limit to maxVisible unless expanded)
  const hiddenCount = expanded
    ? 0
    : Math.max(0, totalCount - DISPLAY_LIMITS.maxVisible);
  const displayBuses = expanded
    ? nextBuses
    : nextBuses.slice(0, nextBuses.length - hiddenCount);

  const handleToggleExpand = (e) => {
    e.stopPropagation();
    setExpanded(!expanded);
  };

  return (
    <div
      class={`bus-lane ${expanded ? 'bus-lane-expanded' : ''}`}
      ref={busLaneRef}
    >
      {displayBuses.map((b, i) => (
        <Bus
          key={b._id}
          index={i}
          {...b}
          maxPx={busLaneWidth}
          maxDuration_ms={maxDuration_ms}
          isFirstFetch={isFirstFetch}
        />
      ))}
      {(hiddenCount > 0 || expanded) && (
        <MoreIndicator
          count={hiddenCount}
          expanded={expanded}
          onToggle={handleToggleExpand}
        />
      )}
      {index && <span class="visit-number">{index}</span>}
    </div>
  );
};

// Data conversion
// When `originStopId` is provided, only routes that start at this stop are
// included — used to supplement live results, which have no data at origin
// stops until the bus departs. All trips are flagged `scheduled` so the UI can
// distinguish them from live arrivals.
const convertScheduleToArrival = (
  scheduleData,
  { originStopId = null } = {},
) => {
  if (!scheduleData?.services) return [];

  const now = new Date();
  const createTrip = (duration_ms, origin, destination) => ({
    duration_ms,
    type: 'SD',
    load: 'SEA',
    feature: 'WAB',
    visit_number: 1,
    origin_code: origin,
    destination_code: destination,
    scheduled: true,
  });

  const allUpcomingTrips = [];
  scheduleData.services.forEach((service) => {
    const { no, origin, destination, trips } = service;
    if (originStopId != null && String(origin) !== String(originStopId)) return;
    upcomingDepartures(trips, now).forEach(({ minutes, duration_ms }) => {
      allUpcomingTrips.push({ no, origin, destination, minutes, duration_ms });
    });
  });

  const next50Trips = allUpcomingTrips
    .sort((a, b) => a.duration_ms - b.duration_ms)
    .slice(0, 50);
  const serviceMap = new Map();

  next50Trips.forEach((trip) => {
    const key = `${trip.no}-${trip.destination}`;
    if (!serviceMap.has(key)) {
      serviceMap.set(key, {
        no: trip.no,
        destination: trip.destination,
        trips: [],
      });
    }
    serviceMap.get(key).trips.push(trip);
  });

  return Array.from(serviceMap.values())
    .map((service) => {
      const sortedTrips = service.trips.sort((a, b) => a.minutes - b.minutes);
      // For static schedule mode, show next 10 arrivals
      const tripsToShow = sortedTrips.slice(0, 10);
      const result = {
        no: service.no,
        destination: service.destination,
        frequency: sortedTrips.length,
        arrivals: tripsToShow.map((trip) =>
          createTrip(trip.duration_ms, trip.origin, trip.destination),
        ),
      };
      return result;
    })
    .sort((a, b) => b.frequency - a.frequency);
};

// API functions
const fetchLiveArrivalData = async (stationId, signal) => {
  if (isApiDisabled()) return null;
  try {
    const response = await fetch(
      `${getApiUrl(cityConfig?.liveArrivals?.apiPath)}?stationid=${stationId}`,
      { signal },
    );
    if (!response.ok) {
      console.error(`Live arrival API error for ${city}:`, response.status);
      return null;
    }
    const result = await response.json();
    return result.services?.length > 0 ? result.services : null;
  } catch (error) {
    // Don't log AbortError (user cancellation)
    if (error.name !== 'AbortError') {
      console.error(`Live arrival API error for ${city}:`, error);
    }
    return null;
  }
};

const fetchLiveStopRoutes = async (stationId, signal) => {
  if (isApiDisabled()) return null;
  const apiPath =
    cityConfig?.stopRoutes?.apiPath || cityConfig?.liveArrivals?.apiPath;
  if (!apiPath) return null;
  try {
    const response = await fetch(
      `${getApiUrl(apiPath)}?stationid=${stationId}`,
      { signal },
    );
    if (!response.ok) {
      console.error(`Stop routes API error for ${city}:`, response.status);
      return null;
    }
    const result = await response.json();
    return { services: result.services ?? [], source: result.source || 'api' };
  } catch (error) {
    if (error.name !== 'AbortError') {
      console.error(`Stop routes API error for ${city}:`, error);
    }
    return null;
  }
};

const fetchAndMergeVehicles = async (services, signal) => {
  if (isApiDisabled()) return null;
  const apiPath = cityConfig?.stopVehicles?.apiPath;
  if (!apiPath || !services?.length) return null;

  const serviceNumbers = [
    ...new Set(services.map((s) => routeNo(s.no)).filter(Boolean)),
  ];
  if (serviceNumbers.length === 0) return null;

  try {
    const routes = serviceNumbers.map(encodeURIComponent).join(',');
    const response = await fetch(
      `${getApiUrl(apiPath)}?routes=${routes}`,
      signal ? { signal } : undefined,
    );
    if (!response.ok) return null;
    const data = await response.json();
    if (!data?.vehicles?.length) return null;

    const vehicleLookup = new Map();
    for (const v of data.vehicles) {
      if (typeof v.lat !== 'number' || typeof v.lng !== 'number') continue;
      if (v.lat === 0 && v.lng === 0) continue;
      const loc = { lat: v.lat, lng: v.lng };
      if (v.vehicleId) vehicleLookup.set(String(v.vehicleId), loc);
      if (v.vehicleNumber) vehicleLookup.set(String(v.vehicleNumber), loc);
    }

    if (vehicleLookup.size === 0) return null;

    return services.map((service) => {
      const enrichTrip = (trip) => {
        if (!trip || trip.location) return trip;
        const loc =
          (trip.vehicle_id && vehicleLookup.get(String(trip.vehicle_id))) ||
          (trip.bus_no && vehicleLookup.get(String(trip.bus_no))) ||
          null;
        return loc ? { ...trip, location: loc } : trip;
      };
      return {
        ...service,
        next: enrichTrip(service.next),
        next2: enrichTrip(service.next2),
        next3: enrichTrip(service.next3),
        next4: enrichTrip(service.next4),
        next5: enrichTrip(service.next5),
        ...(service.arrivals
          ? { arrivals: service.arrivals.map(enrichTrip) }
          : {}),
      };
    });
  } catch (error) {
    if (error.name !== 'AbortError') {
      console.error('Error fetching stop vehicles:', error);
    }
    return null;
  }
};

// Route matching and rendering
// Find polylines passing through a stop and match by route name
const findMatchingPolyline = (
  serviceRoutes,
  stopCoords,
  routeName,
  servicesData,
  serviceNo,
  destinationCoords = null,
) => {
  if (!stopCoords || !routeName || !servicesData || !serviceNo) {
    return { bestPolyline: null, bestMatchIndex: -1 };
  }

  // Verify route name matches
  const serviceData = servicesData[serviceNo];
  if (!serviceData || serviceData.name !== routeName) {
    return { bestPolyline: null, bestMatchIndex: -1 };
  }

  const candidates = [];
  const allCandidates = []; // Track all polylines, even if outside threshold

  for (let index = 0; index < serviceRoutes.length; index++) {
    try {
      const geometry = decodePolyline(serviceRoutes[index]);
      if (geometry.type !== 'LineString' || !geometry.coordinates?.length)
        continue;

      const coords = geometry.coordinates;

      // Check if polyline passes through the current stop
      const closest = findClosestPointOnPolyline(stopCoords, coords);

      // Check direction: the destination should appear after the current stop
      // along the polyline (higher segment index = downstream).
      let isCorrectDirection = true;
      if (destinationCoords) {
        const destClosest = findClosestPointOnPolyline(
          destinationCoords,
          coords,
        );
        isCorrectDirection = destClosest.segmentIndex >= closest.segmentIndex;
      }

      const candidate = {
        index,
        geometry,
        distance: closest.distance,
        isCorrectDirection,
      };
      allCandidates.push(candidate);

      if (closest.distance < THRESHOLDS.stopProximity) {
        candidates.push(candidate);
      }
    } catch (e) {
      // Skip invalid polyline
    }
  }

  // Pick the best candidate: prefer correct direction, then smallest distance.
  const pickBest = (pool) => {
    const directional = pool.filter((c) => c.isCorrectDirection);
    const source = directional.length > 0 ? directional : pool;
    return source.reduce((best, current) =>
      current.distance < best.distance ? current : best,
    );
  };

  // Prefer polylines within proximity threshold
  if (candidates.length > 0) {
    const best = pickBest(candidates);
    return { bestPolyline: best.geometry, bestMatchIndex: best.index };
  }

  // Fallback: return closest polyline even if outside threshold
  if (allCandidates.length > 0) {
    const best = pickBest(allCandidates);
    return { bestPolyline: best.geometry, bestMatchIndex: best.index };
  }

  return { bestPolyline: null, bestMatchIndex: -1 };
};

const createRouteFeature = (serviceNo, destination, geometry, index) => ({
  type: 'Feature',
  id: encode(`${serviceNo}-${destination || ''}-${index}`),
  properties: { service: serviceNo, ...(destination && { destination }) },
  geometry,
});

// Create a point feature for a stop on a pinned route
const createStopFeature = (stopCode, coords, name, serviceNo) => ({
  type: 'Feature',
  id: encode(`stop-${serviceNo}-${stopCode}`),
  properties: { code: stopCode, name, service: serviceNo },
  geometry: { type: 'Point', coordinates: coords },
});

const renderPinnedRoutes = async (
  activePinnedServices,
  busStop,
  servicesData,
  stopsData,
) => {
  if (!routesDataCache) {
    routesDataCache = await fetchCache(DATA_PATHS.routes, 24 * 60);
  }

  const features = [];
  const currentStopCode = busStop?.code;
  const stopCoords = busStop ? [busStop.lng, busStop.lat] : null;

  for (const pinned of activePinnedServices) {
    const serviceNo = getServiceNo(pinned);
    const destination = pinned.destination;
    const serviceRoutes = routesDataCache?.[serviceNo];

    if (!Array.isArray(serviceRoutes) || serviceRoutes.length === 0) continue;

    // If destination and stop available, find matching polyline
    if (
      destination &&
      currentStopCode &&
      servicesData &&
      stopsData &&
      stopCoords
    ) {
      const serviceData = servicesData[serviceNo];
      if (!serviceData) {
        // Fallback: render all routes if service not found
        serviceRoutes.forEach((enc, index) => {
          features.push(
            createRouteFeature(serviceNo, null, decodePolyline(enc), index),
          );
        });
        continue;
      }

      // Try to find destination by ID first, then by name
      let destinationCode = destination;
      let destinationData = serviceData[destination];

      // If not found by ID, try to find by name
      if (!destinationData) {
        for (const [code, stopData] of Object.entries(stopsData)) {
          if (stopData?.[2] === destination) {
            destinationCode = code;
            destinationData = serviceData[code];
            break;
          }
        }
      }

      const routeVariations = Array.isArray(destinationData)
        ? destinationData
        : null;

      // Helper function to try route name matching
      const tryRouteNameMatching = () => {
        if (!serviceData.name) return false;

        // Resolve destination coordinates so findMatchingPolyline can prefer
        // the polyline whose shape goes *toward* the destination from this stop.
        const destStopData = destinationCode
          ? stopsData?.[destinationCode]
          : null;
        const destinationCoords = destStopData
          ? [destStopData[0], destStopData[1]]
          : null;

        const { bestPolyline, bestMatchIndex } = findMatchingPolyline(
          serviceRoutes,
          stopCoords,
          serviceData.name,
          servicesData,
          serviceNo,
          destinationCoords,
        );

        if (bestPolyline?.coordinates && bestMatchIndex >= 0) {
          const closest = findClosestPointOnPolyline(
            stopCoords,
            bestPolyline.coordinates,
          );

          if (closest.distance < THRESHOLDS.stopProximity) {
            const croppedCoordinates = cropPolylineFromPoint(
              bestPolyline.coordinates,
              closest.point,
              closest.segmentIndex,
            );

            if (croppedCoordinates.length >= 2) {
              features.push(
                createRouteFeature(
                  serviceNo,
                  destination,
                  {
                    type: 'LineString',
                    coordinates: croppedCoordinates,
                  },
                  bestMatchIndex,
                ),
              );
              return true;
            }
          } else {
            // Stop is too far from polyline, but still render the full polyline
            features.push(
              createRouteFeature(
                serviceNo,
                destination,
                bestPolyline,
                bestMatchIndex,
              ),
            );
            return true;
          }
        }
        return false;
      };

      if (routeVariations) {
        // Static schedule: destination found in servicesData with route variations
        // Use route name matching to find polyline passing through stop
        if (!tryRouteNameMatching()) {
          // No polyline found passing through stop - render all routes
          serviceRoutes.forEach((enc, index) => {
            features.push(
              createRouteFeature(serviceNo, null, decodePolyline(enc), index),
            );
          });
        }
      } else if (serviceData.name) {
        // Destination found but no route variations, or destination not found in servicesData
        // Try route name matching as fallback
        if (!tryRouteNameMatching()) {
          // No polyline found passing through stop - render all routes
          serviceRoutes.forEach((enc, index) => {
            features.push(
              createRouteFeature(serviceNo, null, decodePolyline(enc), index),
            );
          });
        }
      } else {
        // Fallback: render all routes if destination not found and no route name
        serviceRoutes.forEach((enc, index) => {
          features.push(
            createRouteFeature(serviceNo, null, decodePolyline(enc), index),
          );
        });
      }
    } else {
      // No destination/stop - render all routes
      serviceRoutes.forEach((enc, index) => {
        features.push(
          createRouteFeature(serviceNo, null, decodePolyline(enc), index),
        );
      });
    }
  }

  return features;
};

// Extract stop locations for pinned routes
const extractPinnedRouteStops = (
  activePinnedServices,
  busStop,
  servicesData,
  stopsData,
) => {
  const stopFeatures = [];
  const currentStopCode = busStop?.code;
  const addedStops = new Set(); // Avoid duplicate stops

  for (const pinned of activePinnedServices) {
    const serviceNo = getServiceNo(pinned);
    const destination = pinned.destination;
    const serviceData = servicesData?.[serviceNo];

    if (!serviceData) continue;

    // Try to find destination by ID first, then by name
    let destinationCode = destination;
    let destinationData = serviceData[destination];

    // If not found by ID, try to find by name
    if (!destinationData && stopsData) {
      for (const [code, stopData] of Object.entries(stopsData)) {
        if (stopData?.[2] === destination) {
          destinationCode = code;
          destinationData = serviceData[code];
          break;
        }
      }
    }

    // Get the route variations (array of stop code arrays)
    // destinationData is directly an array of route variations, not an object with a 'routes' property
    const routeVariations = Array.isArray(destinationData)
      ? destinationData
      : null;

    if (!routeVariations || !Array.isArray(routeVariations)) continue;

    // Find the route variation that contains the current stop
    let stopSequence = null;
    for (const variation of routeVariations) {
      if (Array.isArray(variation) && variation.includes(currentStopCode)) {
        stopSequence = variation;
        break;
      }
    }

    // If no variation contains current stop, use the first variation
    if (!stopSequence && routeVariations.length > 0) {
      stopSequence = routeVariations[0];
    }

    if (!Array.isArray(stopSequence)) continue;

    // Find the index of current stop and get stops from there onwards
    const currentStopIndex = stopSequence.indexOf(currentStopCode);
    const stopsToRender =
      currentStopIndex >= 0
        ? stopSequence.slice(currentStopIndex + 1) // Skip current stop, render remaining
        : stopSequence;

    // Create features for each stop
    for (const stopCode of stopsToRender) {
      const stopKey = `${serviceNo}-${stopCode}`;
      if (addedStops.has(stopKey)) continue;

      const stopData = stopsData?.[stopCode];
      if (!stopData) continue;

      const [lng, lat, name] = stopData;
      if (typeof lng !== 'number' || typeof lat !== 'number') continue;

      addedStops.add(stopKey);
      stopFeatures.push(
        createStopFeature(stopCode, [lng, lat], name, serviceNo),
      );
    }
  }

  return stopFeatures;
};

// Vehicle extraction
const extractVehicleLocation = (trip) => {
  let location =
    trip.location ||
    (trip.lat !== undefined && trip.lng !== undefined
      ? { lat: trip.lat, lng: trip.lng }
      : null);
  if (!location) return null;

  let lat, lng;
  if (Array.isArray(location)) {
    [lng, lat] = location;
  } else if (typeof location === 'object' && location !== null) {
    ({ lat, lng } = location);
  } else {
    return null;
  }

  if (
    typeof lat !== 'number' ||
    typeof lng !== 'number' ||
    isNaN(lat) ||
    isNaN(lng) ||
    Math.abs(lat) > 90 ||
    Math.abs(lng) > 180 ||
    (lat === 0 && lng === 0)
  ) {
    return null;
  }
  return { lat, lng };
};

const extractVehicles = (services, pinnedServiceNumbers) => {
  const vehicles = [];

  services.forEach((service) => {
    const serviceNoStr = toServiceNoStr(service.no);
    if (!pinnedServiceNumbers.has(serviceNoStr)) return;

    // Support both old format (next through next5) and new format (arrivals array)
    const trips = service.arrivals || [
      service.next,
      service.next2,
      service.next3,
      service.next4,
      service.next5,
    ];
    trips.forEach((trip) => {
      if (!trip) return;
      const location = extractVehicleLocation(trip);
      if (!location) return;

      vehicles.push({
        vehicleId:
          trip.vehicle_id ||
          trip.vehicleId ||
          `vehicle-${serviceNoStr}-${trip.duration_ms}`,
        vehicleNumber:
          trip.bus_no ||
          trip.busNo ||
          trip.vehicleNumber ||
          routeNo(serviceNoStr),
        routeNo: serviceNoStr,
        location,
        heading: trip.heading || null,
      });
    });
  });

  return vehicles.map((vehicle, index) => ({
    type: 'Feature',
    id: vehicle.vehicleId || `vehicle-${index}`,
    properties: {
      vehicleNumber: vehicle.vehicleNumber,
      vehicleId: vehicle.vehicleId,
      routeNo: vehicle.routeNo,
      heading: vehicle.heading,
    },
    geometry: {
      type: 'Point',
      coordinates: [vehicle.location.lng, vehicle.location.lat],
    },
  }));
};

// Browser detection for install instructions
const detectBrowser = () => {
  const ua = navigator.userAgent;
  if (/Firefox/i.test(ua)) return 'firefox';
  if (
    /CriOS/i.test(ua) ||
    (/Chrome/i.test(ua) && !/Edg|SamsungBrowser/i.test(ua))
  )
    return 'chrome';
  if (/Safari/i.test(ua)) return 'safari';
  return 'chrome';
};

// Main component
function ArrivalTimes() {
  const { t, i18n } = useTranslation();
  const [busStop, setBusStop] = useState(null);
  const [stopsData, setStopsData] = useState(null);
  const [fetchServicesStatus, setFetchServicesStatus] = useState(null);
  const [fetchServicesError, setFetchServicesError] = useState(false);
  const [liveSource, setLiveSource] = useState(null);
  const [services, setServices] = useState(null);
  // Origin-only scheduled arrivals, used to supplement live results for routes
  // that start at this stop (live tracking has no data there until departure).
  const [originSchedule, setOriginSchedule] = useState([]);
  const [servicesData, setServicesData] = useState(null);
  const [pinnedServices, setPinnedServices] = useState(() => {
    try {
      const stored = localStorage.getItem(
        'transitrouter.arrival.pinnedServices',
      );
      if (!stored) return [];
      const parsed = JSON.parse(stored);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .map((item) => (typeof item === 'string' ? { serviceNo: item } : item))
        .filter(
          (item) => item?.serviceNo || (typeof item === 'object' && item),
        );
    } catch (e) {
      console.warn('Failed to parse pinned services from localStorage:', e);
      return [];
    }
  });
  const [followedVehicleId, setFollowedVehicleId] = useState(null);
  const [destFilter, setDestFilter] = useState(
    () => new URLSearchParams(window.location.search).get('dest') ?? '',
  );
  const [destFilterExact, setDestFilterExact] = useState(
    () => new URLSearchParams(window.location.search).get('destExact') === '1',
  );
  const [collapsedStops, setCollapsedStops] = useState(() => new Set());
  const [mapLoaded, setMapLoaded] = useState(false);
  const [showInstallSheet, setShowInstallSheet] = useState(false);
  const [installBrowser, setInstallBrowser] = useState(detectBrowser);
  const [isInstalled, setIsInstalled] = useState(
    () =>
      window.navigator.standalone ||
      window.matchMedia('(display-mode: standalone)').matches,
  );

  const toggleStopCollapsed = useCallback((stopName) => {
    setCollapsedStops((collapsed) => {
      const next = new Set(collapsed);
      if (next.has(stopName)) {
        next.delete(stopName);
      } else {
        next.add(stopName);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    setCollapsedStops(new Set());
  }, [destFilter]);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (destFilter) {
      url.searchParams.set('dest', destFilter);
      if (destFilterExact) {
        url.searchParams.set('destExact', '1');
      } else {
        url.searchParams.delete('destExact');
      }
    } else {
      url.searchParams.delete('dest');
      url.searchParams.delete('destExact');
    }
    history.replaceState(null, '', url);
  }, [destFilter, destFilterExact]);

  // Sync destFilter into the uncontrolled input when it changes externally
  // (e.g. clicking a stop match header). Skip when the input is focused so
  // we don't overwrite what the user is currently typing.
  useEffect(() => {
    const input = destFilterInputRef.current;
    if (input && document.activeElement !== input) {
      input.value = destFilter;
    }
  }, [destFilter]);

  // When a stop loads, update the manifest link and page title for per-stop PWA install.
  // This runs whenever the stop or filter changes so the installed app opens to the right view.
  useEffect(() => {
    if (!busStop) return;
    const { code } = busStop;
    const name = stopLabel(busStop);

    document.title = name;
    const appleTitle = document.querySelector(
      'meta[name="apple-mobile-web-app-title"]',
    );
    if (appleTitle) appleTitle.content = name;

    const params = new URLSearchParams({ name, code, city });
    if (destFilter) params.set('dest', destFilter);
    if (destFilterExact) params.set('destExact', '1');

    let manifestLink = document.querySelector('link[rel="manifest"]');
    if (!manifestLink) {
      manifestLink = document.createElement('link');
      manifestLink.rel = 'manifest';
      document.head.appendChild(manifestLink);
    }
    manifestLink.href = `/arrival/manifest.json?${params.toString()}`;
  }, [busStop, destFilter, destFilterExact]);

  // Track when the PWA is installed so we can update the button state.
  useEffect(() => {
    const onInstalled = () => {
      setIsInstalled(true);
      _installPrompt = null;
    };
    window.addEventListener('appinstalled', onInstalled);
    return () => window.removeEventListener('appinstalled', onInstalled);
  }, []);

  const mapContainer = useRef(null);
  const mapRef = useRef(null);
  const isFirstFetchRef = useRef(true);
  const vehicleLocationCache = useRef(new Map());
  const arrivalsTimeoutRef = useRef(null);
  const arrivalsRAFRef = useRef(null);
  const fetchAbortControllerRef = useRef(null);
  const destFilterInputRef = useRef(null);

  // On iOS, the keyboard overlaps content rather than resizing the viewport.
  // Use visualViewport to detect keyboard height and add matching padding-bottom
  // so the sticky header and table rows stay accessible above the keyboard.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      const keyboardHeight = Math.max(
        0,
        window.innerHeight - vv.height - vv.offsetTop,
      );
      document.querySelector('main').style.paddingBottom =
        keyboardHeight > 0 ? `${keyboardHeight}px` : '';
    };
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, []);

  // Load initial data
  useEffect(() => {
    (async () => {
      const [stops, services] = await Promise.all([
        fetchCache(DATA_PATHS.stops, 24 * 60),
        fetchCache(DATA_PATHS.services, 24 * 60),
      ]);
      setServicesData(services);
      setStopsData(stops);

      window.onhashchange = async () => {
        if (!(await upgradeLegacyStopLink())) return;
        let code = location.hash.replace(/^#/, '');
        const cityMatch = code.match(/^\/[A-Za-z]+\/(.+)$/);
        if (cityMatch) code = cityMatch[1];

        // Find stop using normalized name comparison if enabled
        const findStopCode = (searchCode) => {
          if (!searchCode) return null;
          // First try exact match
          if (stops[searchCode]) return searchCode;
          // Try normalized comparison
          const normalizedSearch = normalizeName(searchCode, city);
          for (const stopCode of Object.keys(stops)) {
            if (normalizeName(stopCode, city) === normalizedSearch) {
              return stopCode;
            }
          }
          return null;
        };

        const actualCode = findStopCode(code);
        if (actualCode) {
          const [lng, lat, name, suffix = ''] = stops[actualCode];
          setBusStop({ code: actualCode, name, suffix, lat, lng });
          setIcon(actualCode);
          stopMetrics(city, actualCode, 'arrival');
        } else if (code) {
          alert(t('arrivals.invalidBusStopCode'));
        } else {
          setBusStop(null);
        }
      };
      window.onhashchange();
    })();
  }, [t]);

  // Update document title
  useEffect(() => {
    const cityConfig = getConfigForCity(city);
    const disableStopID = cityConfig?.disableStopID || false;

    const title = busStop?.code
      ? disableStopID
        ? t('arrivals.titleStop', {
            stopNumber: stopLabel(busStop),
            stopName: '',
          }).replace(/[\s:\u2013\u2014-]+$/, '') // Drop the dangling separator when there is no stopName
        : t('arrivals.titleStop', {
            stopNumber: busStop.code,
            stopName: stopLabel(busStop),
          })
      : t('arrivals.title');
    document.title = title;
    document
      .querySelector('[name="apple-mobile-web-app-title"]')
      ?.setAttribute('content', title);
  }, [busStop, i18n.resolvedLanguage, t]);

  // Fetch services with timeout fallback
  const scheduleRetry = (id, delay = 30000) => {
    arrivalsTimeoutRef.current = setTimeout(() => {
      // Skip polling when tab is hidden to save resources
      if (document.hidden) {
        // Reschedule for when tab becomes visible again
        const visibilityHandler = () => {
          if (!document.hidden) {
            document.removeEventListener('visibilitychange', visibilityHandler);
            arrivalsRAFRef.current = requestAnimationFrame(() =>
              fetchServices(id),
            );
          }
        };
        document.addEventListener('visibilitychange', visibilityHandler);
        return;
      }
      arrivalsRAFRef.current = requestAnimationFrame(() => fetchServices(id));
    }, delay);
  };

  const fetchScheduleFallback = (id) => {
    setLiveSource(null);
    return fetchCache(`${DATA_PATHS.schedule}/${id}.json`, 60)
      .then((scheduleData) => {
        const convertedServices = convertScheduleToArrival(scheduleData);
        setFetchServicesStatus(
          convertedServices.length > 0 ? 'static' : 'error',
        );
        setServices(convertedServices.length > 0 ? convertedServices : []);
        // Static mode already renders the full schedule, so no separate supplement.
        setOriginSchedule([]);
        isFirstFetchRef.current = false;
        scheduleRetry(id, 30000);
      })
      .catch((error) => {
        console.error('Fallback schedule fetch failed:', error);
        setFetchServicesStatus('error');
        setServices([]);
        setOriginSchedule([]);
        isFirstFetchRef.current = false;
        scheduleRetry(id, 3000);
      });
  };

  // Supplements live results with scheduled departures for routes originating at
  // this stop. Recomputed each cycle (off the cached schedule) so ETAs stay fresh.
  const loadOriginSchedule = (id) => {
    fetchCache(`${DATA_PATHS.schedule}/${id}.json`, 60)
      .then((scheduleData) => {
        setOriginSchedule(
          convertScheduleToArrival(scheduleData, { originStopId: id }),
        );
      })
      .catch(() => setOriginSchedule([]));
  };

  // Renders a successful live response (possibly with no buses at this stop),
  // then fills in vehicle positions in the background (Phase 2).
  const applyLiveServices = (id, live, signal) => {
    const filtered = live.services
      .map(filterStaleArrivalsFromService)
      .filter((s) => s.next || (s.arrivals && s.arrivals.length > 0));
    setFetchServicesStatus('online');
    setFetchServicesError(false);
    setLiveSource(live.source);
    setServices(filtered);
    loadOriginSchedule(id);
    isFirstFetchRef.current = false;
    scheduleRetry(id);
    if (!filtered.length) return;

    fetchAndMergeVehicles(filtered, signal)
      .then((enriched) => {
        if (enriched) setServices(enriched);
      })
      .catch(() => {});
  };

  const fetchServices = (id) => {
    if (!id || window._PAUSED) return;
    setFetchServicesStatus('loading');
    setFetchServicesError(false);

    // Abort any ongoing fetch
    if (fetchAbortControllerRef.current) {
      fetchAbortControllerRef.current.abort();
    }
    fetchAbortControllerRef.current = new AbortController();
    const { signal } = fetchAbortControllerRef.current;

    if (!cityConfig?.liveArrivals?.enabled) {
      fetchScheduleFallback(id);
      return;
    }

    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('TIMEOUT')), 10000);
    });

    // Phase 1: Fetch routes/ETAs (fast, no vehicle positions)
    const stopRoutesPromise = fetchLiveStopRoutes(id, signal);

    Promise.race([stopRoutesPromise, timeoutPromise])
      .then((live) => {
        if (live === null) {
          console.log('Live API returned no data');
          setFetchServicesError(true);
          fetchScheduleFallback(id);
        } else {
          applyLiveServices(id, live, signal);
        }
      })
      .catch((error) => {
        if (error.name === 'AbortError') {
          setFetchServicesStatus(null);
          setFetchServicesError(false);
          setLiveSource(null);
          return;
        }
        if (error.message === 'TIMEOUT') {
          console.log('Live API timeout, falling back to static schedule');
        } else {
          console.log('Live API error, falling back to static schedule');
        }
        setFetchServicesError(true);
        fetchScheduleFallback(id);

        // Continue waiting for stop routes API in background
        stopRoutesPromise
          .then((live) => {
            if (live === null) return;
            console.log(
              'Stop routes response received, updating with live data',
            );
            applyLiveServices(id, live, signal);
          })
          .catch(() => {});
      });
  };

  useEffect(() => {
    if (busStop) {
      isFirstFetchRef.current = true;
      fetchServices(busStop.code);
    }
    return () => {
      if (arrivalsTimeoutRef.current) clearTimeout(arrivalsTimeoutRef.current);
      if (arrivalsRAFRef.current) cancelAnimationFrame(arrivalsRAFRef.current);
    };
  }, [busStop]);

  // Initialize map
  useEffect(() => {
    if (!busStop || !mapContainer.current || mapRef.current) return;

    const { lat, lng, code } = busStop;
    const supportsTouch =
      'ontouchstart' in window || navigator.maxTouchPoints > 0;
    const map = new maplibregl.Map({
      container: mapContainer.current,
      style: mapStyle,
      center: [lng, lat],
      zoom: 13,
      renderWorldCopies: false,
      boxZoom: false,
      attributionControl: false,
      dragRotate: false,
      touchPitch: false,
      pitchWithRotate: false,
      // Performance optimizations
      maxTileCacheSize: 50, // Smaller cache for arrival page (less map interaction)
      fadeDuration: supportsTouch ? 0 : 300, // Disable fade on touch devices
    });

    mapRef.current = map;
    map.addControl(
      new maplibregl.AttributionControl({ compact: true }),
      'bottom-left',
    );

    map.on('load', () => {
      Promise.all([
        map
          .loadImage(stopImagePath)
          .then((img) => map.addImage('stop', img.data)),
        map
          .loadImage(stopEndImagePath)
          .then((img) => map.addImage('stop-end', img.data)),
        map
          .loadImage(busTinyImagePath)
          .then((img) => map.addImage('bus-tiny', img.data))
          .catch(() => {}),
      ]).then(() => {
        // Stop highlight
        map.addSource('stop-highlight', {
          type: 'geojson',
          data: {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                id: encode(code),
                properties: {
                  number: code,
                  name: busStop.name,
                  suffix: busStop.suffix || null,
                },
                geometry: { type: 'Point', coordinates: [lng, lat] },
              },
            ],
          },
        });

        map.addLayer({
          id: 'stop-highlight-icon',
          type: 'symbol',
          source: 'stop-highlight',
          layout: {
            'icon-image': 'stop-end',
            'icon-size': 0.5,
            'icon-anchor': 'bottom',
            'icon-allow-overlap': true,
            'text-field': [
              'format',
              ['get', 'name'],
              {},
              [
                'case',
                ['!=', ['get', 'suffix'], null],
                ['concat', '\n', ['get', 'suffix']],
                '',
              ],
              { 'font-scale': 0.8 },
            ],
            'text-size': 14,
            'text-anchor': 'left',
            'text-offset': [1, 0],
            'text-font': ['Noto Sans Regular'],
            'text-optional': true,
          },
          paint: {
            'text-color': C.stopRed,
            'text-halo-width': 1,
            'text-halo-color': C.textHalo,
          },
        });

        // Pinned routes
        map.addSource('routes-pinned', {
          type: 'geojson',
          lineMetrics: true,
          data: { type: 'FeatureCollection', features: [] },
        });

        map.addLayer(
          {
            id: 'routes-pinned',
            type: 'line',
            source: 'routes-pinned',
            layout: { 'line-cap': 'round' },
            paint: {
              'line-color': C.routeLine,
              'line-gradient': routeLineGradient,
              'line-opacity': [
                'interpolate',
                ['linear'],
                ['zoom'],
                12,
                0.9,
                16,
                0.4,
              ],
              'line-width': [
                'interpolate',
                ['linear'],
                ['zoom'],
                12,
                2,
                16,
                5,
                22,
                10,
              ],
            },
          },
          'stop-highlight-icon',
        );

        // Route stops (stops along pinned routes)
        map.addSource('route-stops', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] },
        });

        map.addLayer(
          {
            id: 'route-stops',
            type: 'circle',
            source: 'route-stops',
            paint: {
              'circle-radius': [
                'interpolate',
                ['linear'],
                ['zoom'],
                12,
                3,
                16,
                5,
                20,
                8,
              ],
              'circle-color': C.routeLine,
              'circle-stroke-width': [
                'interpolate',
                ['linear'],
                ['zoom'],
                12,
                1,
                16,
                1.5,
              ],
              'circle-stroke-color': C.stopCircleBg,
            },
          },
          'stop-highlight-icon',
        );

        const routeStopLabelLayout = {
          'text-field': ['get', 'name'],
          'text-size': 12,
          'text-font': ['Noto Sans Regular'],
          'text-anchor': 'left',
          'text-offset': [0.8, 0],
          'text-optional': true,
          'text-max-width': 10,
        };
        const routeStopLabelPaint = {
          'text-color': C.text,
          'text-halo-color': C.textHalo,
          'text-halo-width': 1.5,
        };

        // Route stop labels (shown at high zoom levels)
        map.addLayer(
          {
            id: 'route-stops-labels',
            type: 'symbol',
            source: 'route-stops',
            minzoom: 15,
            layout: routeStopLabelLayout,
            paint: routeStopLabelPaint,
          },
          'stop-highlight-icon',
        );

        // Stops matching the search, drawn over the regular route stops and
        // labelled at every zoom level
        map.addLayer(
          {
            id: 'route-stops-matched',
            type: 'circle',
            source: 'route-stops',
            filter: isStopNamed([]),
            paint: {
              'circle-radius': [
                'interpolate',
                ['linear'],
                ['zoom'],
                12,
                5,
                16,
                7,
                20,
                10,
              ],
              'circle-color': C.stopRed,
              'circle-stroke-width': 1.5,
              'circle-stroke-color': C.stopCircleBg,
            },
          },
          'stop-highlight-icon',
        );

        map.addLayer(
          {
            id: 'route-stops-matched-labels',
            type: 'symbol',
            source: 'route-stops',
            filter: isStopNamed([]),
            layout: routeStopLabelLayout,
            paint: routeStopLabelPaint,
          },
          'stop-highlight-icon',
        );

        // Vehicles
        map.addSource('buses-service', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] },
        });

        map.addLayer({
          id: 'buses-service',
          type: 'symbol',
          source: 'buses-service',
          minzoom: 4,
          layout: {
            'icon-image': 'bus-tiny',
            'icon-allow-overlap': true,
            'icon-ignore-placement': true,
            'icon-size': ['step', ['zoom'], 0.5, 14, 0.6, 15, 0.7, 16, 0.8],
            'text-field': ['get', 'vehicleNumber'],
            'text-optional': true,
            'text-size': [
              'interpolate',
              ['linear'],
              ['zoom'],
              12,
              12,
              14,
              14,
              16,
              16,
            ],
            'text-font': ['Noto Sans Regular'],
            'text-variable-anchor': ['left', 'right', 'bottom', 'top'],
            'text-justify': 'auto',
            'text-offset': [0.5, 1],
            'text-padding': 4,
          },
          paint: {
            'text-color': C.text,
            'text-halo-color': C.textHalo,
            'text-halo-width': 2,
          },
        });

        map.on('click', 'buses-service', (e) => {
          const feat = e.features?.[0];
          const vid = feat?.id || feat?.properties?.vehicleId;
          if (vid) {
            setFollowedVehicleId(vid);
            const [lng, lat] = feat.geometry.coordinates;
            map.easeTo({ center: [lng, lat], duration: 600 });
          }
        });

        setMapLoaded(true);
      });
    });

    return () => {
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
      }
      setMapLoaded(false);
    };
  }, [busStop]);

  // Live sources name routes by public number; these are filed by route key.
  const keyedServices = useMemo(
    () =>
      servicesData && stopsData
        ? services &&
          assignRouteKeys(services, {
            stopId: busStop?.code,
            servicesData,
            getName: (id) => stopsData[id]?.[2],
            aliases: cityConfig?.destinationAliases,
          })
        : services,
    [services, servicesData, stopsData, busStop],
  );

  // Render pinned routes and stops
  useEffect(() => {
    const map = mapRef.current;
    const routesSource = map?.getSource('routes-pinned');
    const stopsSource = map?.getSource('route-stops');
    if (!map || !routesSource) return;

    (async () => {
      try {
        const activePinnedServices = (pinnedServices || []).filter((pinned) => {
          const serviceNoStr = toServiceNoStr(getServiceNo(pinned));
          return keyedServices?.some(
            (s) => toServiceNoStr(s.no) === serviceNoStr,
          );
        });

        if (!activePinnedServices.length) {
          clearMapSource(map, 'routes-pinned');
          if (stopsSource) clearMapSource(map, 'route-stops');
          return;
        }

        const features = await renderPinnedRoutes(
          activePinnedServices,
          busStop,
          servicesData,
          stopsData,
        );
        routesSource.setData({ type: 'FeatureCollection', features });

        // Render stops along pinned routes
        if (stopsSource && servicesData && stopsData) {
          const stopFeatures = extractPinnedRouteStops(
            activePinnedServices,
            busStop,
            servicesData,
            stopsData,
          );
          stopsSource.setData({
            type: 'FeatureCollection',
            features: stopFeatures,
          });
        }
      } catch (e) {
        console.error('Failed to render pinned routes', e);
        clearMapSource(map, 'routes-pinned');
        if (stopsSource) clearMapSource(map, 'route-stops');
      }
    })();
  }, [
    pinnedServices,
    keyedServices,
    busStop,
    servicesData,
    stopsData,
    mapLoaded,
  ]);

  // Render vehicles
  useEffect(() => {
    const map = mapRef.current;
    const vehiclesSource = map?.getSource('buses-service');
    if (!map || !vehiclesSource || !keyedServices || !pinnedServices?.length) {
      if (map && vehiclesSource) clearMapSource(map, 'buses-service');
      return;
    }

    const pinnedServiceNumbers = getPinnedServiceNumbers(pinnedServices);
    const features = extractVehicles(keyedServices, pinnedServiceNumbers);
    vehiclesSource.setData({ type: 'FeatureCollection', features });

    // Clean up vehicle cache
    for (const [vehicleId] of vehicleLocationCache.current.entries()) {
      const belongsToPinned = Array.from(pinnedServiceNumbers).some(
        (serviceNo) =>
          vehicleId.includes(serviceNo) ||
          vehicleId.startsWith(`vehicle-${serviceNo}-`),
      );
      if (!belongsToPinned) {
        vehicleLocationCache.current.delete(vehicleId);
      }
    }
  }, [pinnedServices, keyedServices, mapLoaded]);

  // Follow vehicle
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !followedVehicleId || !keyedServices) return;

    let vehicleLocation = null;
    for (const service of keyedServices) {
      // Support both old format (next through next5) and new format (arrivals array)
      const trips = service.arrivals || [
        service.next,
        service.next2,
        service.next3,
        service.next4,
        service.next5,
      ];
      for (const trip of trips) {
        if (!trip?.location) continue;
        const tripVehicleId =
          trip.vehicle_id ||
          trip.vehicleId ||
          `vehicle-${service.no}-${trip.duration_ms}`;
        if (
          tripVehicleId === followedVehicleId ||
          `vehicle-${tripVehicleId}` === followedVehicleId
        ) {
          vehicleLocation = trip.location;
          break;
        }
      }
      if (vehicleLocation) break;
    }

    if (
      vehicleLocation?.lng &&
      typeof vehicleLocation.lng === 'number' &&
      typeof vehicleLocation.lat === 'number'
    ) {
      map.easeTo({
        center: [vehicleLocation.lng, vehicleLocation.lat],
        duration: 800,
      });
    }
  }, [followedVehicleId, keyedServices]);

  // Toggle pin
  const togglePin = (no, destination = null) => {
    if (!destination && keyedServices) {
      const service = keyedServices.find((s) => s.no === no);
      destination =
        service?.destination || service?.next?.destination_code || null;
    }

    const serviceNoStr = toServiceNoStr(no);
    const pinnedIndex = pinnedServices.findIndex(
      (p) => toServiceNoStr(getServiceNo(p)) === serviceNoStr,
    );
    const updatedPinned =
      pinnedIndex >= 0
        ? pinnedServices.filter((_, i) => i !== pinnedIndex)
        : [...pinnedServices, { serviceNo: no, destination }];

    if (pinnedIndex >= 0) {
      for (const [vehicleId] of vehicleLocationCache.current.entries()) {
        if (
          vehicleId.includes(serviceNoStr) ||
          vehicleId.startsWith(`vehicle-${serviceNoStr}-`)
        ) {
          vehicleLocationCache.current.delete(vehicleId);
        }
      }
    }

    setPinnedServices(updatedPinned);
    try {
      localStorage.setItem(
        'transitrouter.arrival.pinnedServices',
        JSON.stringify(updatedPinned),
      );
    } catch (e) {}
  };

  // Pre-compute pinned set for O(1) lookups during sorting
  const pinnedSet = useMemo(
    () => getPinnedServiceNumbers(pinnedServices),
    [pinnedServices],
  );

  // Group services - separated grouping from sorting for better performance
  const { groupedServices, maxDuration_ms } = useMemo(() => {
    if (!services) return { groupedServices: [], maxDuration_ms: 0 };

    const groups = {};
    let maxDuration = 0;
    // Directions that already have live arrivals. Origin-stop schedule entries
    // only fill in what's missing from the live feed, so a direction with a
    // live ETA is never supplemented, while the other direction still can be.
    const liveDirections = new Set();
    const context = {
      stopId: busStop?.code,
      servicesData,
      getName: (id) => stopsData?.[id]?.[2],
      aliases: cityConfig?.destinationAliases,
    };

    const addServices = (list, isOriginSupplement) => {
      // Handles both formats (next through next5, or an arrivals array).
      const { trips, unresolved } = resolveArrivals(list, context);
      if (unresolved) {
        console.debug(
          `${city}: ${unresolved} arrivals at ${busStop?.code} have no known direction`,
        );
      }
      trips.forEach((bus) => {
        const key = directionKey(bus.no, bus.destinationName);
        if (isOriginSupplement && liveDirections.has(key)) return;
        if (!groups[key]) {
          groups[key] = {
            key,
            no: bus.no,
            destination: bus.destination || bus.destinationName,
            destinationNames: [bus.destinationName],
            frequency: 0,
            buses: [],
          };
        }
        groups[key].buses.push(bus);
        groups[key].frequency++;
        if (bus.duration_ms && bus.duration_ms > maxDuration) {
          maxDuration = bus.duration_ms;
        }
        if (!isOriginSupplement) liveDirections.add(key);
      });
    };

    // Directions need the route and stop data to be told apart.
    if (!servicesData || !stopsData) {
      return { groupedServices: [], maxDuration_ms: 0 };
    }
    addServices(services, false);
    addServices(originSchedule, true);

    // Only keep groups that have at least one bus within maxArrivalTime
    const withUpcoming = Object.values(groups).filter((g) =>
      g.buses.some(
        (b) =>
          typeof b?.duration_ms === 'number' && b.duration_ms <= maxArrivalTime,
      ),
    );

    // Use pre-computed Set for O(1) isPinned checks
    const sorted = withUpcoming.sort((a, b) => {
      const aPinned = isPinnedSet(a.no, pinnedSet);
      const bPinned = isPinnedSet(b.no, pinnedSet);
      if (aPinned !== bPinned) return aPinned ? -1 : 1;
      return b.frequency - a.frequency;
    });

    const minDuration = 5 * 60 * 1000; // 5 minutes floor
    return {
      groupedServices: sorted,
      maxDuration_ms: Math.max(maxDuration, minDuration),
    };
  }, [services, originSchedule, pinnedSet, servicesData, stopsData, busStop]);

  // Build a Fuse index over all downstream stop names for this stop, across
  // every path of each listed route.
  // Rebuilt only when the set of routes or stop data changes (not on every filter keystroke).
  const downstreamByRoute = useMemo(() => {
    if (!servicesData || !busStop) return null;
    const result = new Map();
    groupedServices.forEach(({ no, buses }) => {
      const ids = result.get(no) || new Set();
      getPaths(servicesData[no]).forEach(({ stops }) => {
        const i = stops.indexOf(String(busStop.code));
        if (i > -1) stops.slice(i + 1).forEach((id) => ids.add(id));
      });
      // Stops a live trip lists beyond this one (diversions, new routes).
      buses.forEach(({ stops }) => {
        const i = stops.map(String).indexOf(String(busStop.code));
        if (i > -1) stops.slice(i + 1).forEach((id) => ids.add(String(id)));
      });
      result.set(no, ids);
    });
    return result;
  }, [groupedServices, servicesData, busStop]);

  const destFuse = useMemo(() => {
    if (!downstreamByRoute || !stopsData) return null;
    const names = new Set();
    downstreamByRoute.forEach((ids) => {
      ids.forEach((stopId) => {
        const n = stopsData[stopId]?.[2];
        if (n) names.add(n);
      });
    });
    return new Fuse(Array.from(names), { threshold: 0.35 });
  }, [downstreamByRoute, stopsData]);

  const matchedStopNames = useMemo(() => {
    const term = destFilter.trim();
    if (!term || !destFuse) return null;
    return new Set(
      destFilterExact ? [term] : destFuse.search(destFilter).map((r) => r.item),
    );
  }, [destFilter, destFilterExact, destFuse]);

  // Emphasize stops matching the filter among those on the pinned routes
  useEffect(() => {
    const map = mapRef.current;
    if (!map?.getLayer('route-stops-matched')) return;
    const isMatched = isStopNamed(matchedStopNames ?? []);
    map.setFilter('route-stops-labels', ['!', isMatched]);
    map.setFilter('route-stops-matched', isMatched);
    map.setFilter('route-stops-matched-labels', isMatched);
  }, [matchedStopNames, mapLoaded]);

  // When filter is active: one row per route under each matched stop name,
  // holding only the buses that will call there.
  // Returns { matchingStopGroups: [...] } when filter active, or { flatGroups: [...] } otherwise.
  const filteredGroupedServices = useMemo(() => {
    if (!matchedStopNames || !busStop || !stopsData) {
      return { matchingStopGroups: null, flatGroups: groupedServices };
    }

    if (matchedStopNames.size === 0) {
      return { matchingStopGroups: [], flatGroups: null };
    }

    const stopNameToRoutes = new Map();

    groupedServices.forEach((group) => {
      const { no, buses } = group;
      downstreamByRoute.get(no)?.forEach((stopId) => {
        const stopName = stopsData[stopId]?.[2];
        if (!stopName || !matchedStopNames.has(stopName)) return;
        const serving = buses.filter((bus) =>
          tripServesStop(bus, busStop.code, stopId),
        );
        if (!serving.length) return;
        if (!stopNameToRoutes.has(stopName)) {
          stopNameToRoutes.set(stopName, new Map());
        }
        const rows = stopNameToRoutes.get(stopName);
        if (!rows.has(no)) {
          rows.set(no, {
            key: `${no}|to|${stopName}`,
            no,
            destination: group.destination,
            destinationNames: new Set(),
            buses: new Set(),
          });
        }
        const row = rows.get(no);
        serving.forEach((bus) => row.buses.add(bus));
        group.destinationNames.forEach((n) => row.destinationNames.add(n));
      });
    });

    return {
      matchingStopGroups: Array.from(stopNameToRoutes.entries())
        .map(([stopName, rows]) => ({
          stopName,
          groups: Array.from(rows.values(), (row) => ({
            ...row,
            destinationNames: Array.from(row.destinationNames),
            buses: Array.from(row.buses),
          })),
        }))
        .sort((a, b) => b.groups.length - a.groups.length),
      flatGroups: null,
    };
  }, [
    groupedServices,
    downstreamByRoute,
    matchedStopNames,
    stopsData,
    busStop,
  ]);

  if (!busStop) {
    if (stopsData) {
      return (
        <ul class="stops-list">
          {Object.keys(stopsData).map((stop) => (
            <li key={stop}>
              <a href={`#${stop}`}>{stopsData[stop][2]}</a>
            </li>
          ))}
        </ul>
      );
    }
    return null;
  }

  const { code, name } = busStop;

  const handleInstall = () => {
    if (_installPrompt) {
      _installPrompt.prompt();
      _installPrompt.userChoice.then((choice) => {
        if (choice.outcome === 'accepted') setIsInstalled(true);
        _installPrompt = null;
      });
    } else {
      setShowInstallSheet(true);
    }
  };

  return (
    <div>
      <div id="bus-stop-map" ref={mapContainer}></div>
      <h1>
        <div class="stop-heading-row">
          <span class="stop-heading-name">
            {t('arrivals.preHeading')}
            <b id="bus-stop-name">
              {(() => {
                const cityConfig = getConfigForCity(city);
                const disableStopID = cityConfig?.disableStopID || false;

                return (
                  <>
                    {!disableStopID && (
                      <>
                        <span class={`stop-tag ${fetchServicesStatus}`}>
                          {code}
                        </span>{' '}
                      </>
                    )}
                    {name}
                    {busStop.suffix && (
                      <span class="stop-suffix">{busStop.suffix}</span>
                    )}
                  </>
                );
              })()}
            </b>
          </span>
          <span class="stop-heading-controls">
            <LiveDataIndicator
              loading={fetchServicesStatus === 'loading'}
              error={fetchServicesError}
              source={liveSource}
            />
            <button
              class={`bookmark-btn${isInstalled ? ' installed' : ''}`}
              onClick={handleInstall}
              title="Add to Home Screen"
            >
              {isInstalled ? (
                <svg
                  viewBox="0 0 24 24"
                  fill="currentColor"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
                </svg>
              ) : (
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
                </svg>
              )}
            </button>
          </span>
        </div>
        <div class="dest-filter-row">
          <svg
            class="dest-filter-icon"
            viewBox="0 0 20 20"
            fill="currentColor"
            width="16"
            height="16"
            aria-hidden="true"
          >
            <path
              fill-rule="evenodd"
              d="M8 4a4 4 0 100 8 4 4 0 000-8zM2 8a6 6 0 1110.89 3.476l4.817 4.817a1 1 0 01-1.414 1.414l-4.816-4.816A6 6 0 012 8z"
              clip-rule="evenodd"
            />
          </svg>
          <div class="dest-filter-input-wrapper">
            <input
              type="search"
              class="dest-filter"
              placeholder="Search for stop…"
              ref={destFilterInputRef}
              defaultValue={destFilter}
              onInput={(e) => {
                setDestFilter(e.target.value);
                setDestFilterExact(false);
              }}
            />
            {destFilter && (
              <button
                class="dest-filter-clear"
                onClick={() => {
                  setDestFilter('');
                  setDestFilterExact(false);
                }}
                aria-label="Clear search"
              >
                <svg
                  viewBox="0 0 20 20"
                  fill="currentColor"
                  width="16"
                  height="16"
                >
                  <path
                    fill-rule="evenodd"
                    d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z"
                    clip-rule="evenodd"
                  />
                </svg>
              </button>
            )}
          </div>
        </div>
      </h1>
      {showInstallSheet && (
        <div
          class="install-sheet-backdrop"
          onClick={() => setShowInstallSheet(false)}
        >
          <div class="install-sheet" onClick={(e) => e.stopPropagation()}>
            <p class="install-sheet-title">
              Save live tracking for <strong>{name}</strong> to Home Screen
            </p>
            <div class="install-browser-tabs">
              {['chrome', 'safari', 'firefox'].map((b) => (
                <button
                  key={b}
                  class={`install-browser-tab${installBrowser === b ? ' active' : ''}`}
                  onClick={() => setInstallBrowser(b)}
                >
                  {b.charAt(0).toUpperCase() + b.slice(1)}
                </button>
              ))}
            </div>
            {installBrowser === 'safari' && (
              <ol class="install-sheet-steps">
                <li>
                  Tap the <strong>Share</strong> button{' '}
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    width="16"
                    height="16"
                    style="vertical-align: middle"
                  >
                    <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
                    <polyline points="16 6 12 2 8 6" />
                    <line x1="12" y1="2" x2="12" y2="15" />
                  </svg>{' '}
                  at the bottom of the screen
                </li>
                <li>
                  Tap <strong>Add to Home Screen</strong>
                </li>
                <li>
                  Tap <strong>Add</strong>
                </li>
              </ol>
            )}
            {installBrowser === 'chrome' && (
              <ol class="install-sheet-steps">
                <li>
                  Tap the <strong>⋮</strong>
                </li>
                <li>
                  Tap <strong>Add to Home Screen</strong>
                </li>
                <li>
                  Tap <strong>Add</strong>
                </li>
              </ol>
            )}
            {installBrowser === 'firefox' && (
              <ol class="install-sheet-steps">
                <li>
                  Tap the <strong>⋮</strong>
                </li>
                <li>
                  Tap <strong>Install</strong>
                </li>
                <li>
                  Tap <strong>Add</strong>
                </li>
              </ol>
            )}
            <button
              class="install-sheet-close"
              onClick={() => setShowInstallSheet(false)}
            >
              Done
            </button>
          </div>
        </div>
      )}
      <table>
        {services ? (
          (() => {
            const renderGroupRow = (group, nested = false) => {
              const { key, no, destination, destinationNames, buses } = group;
              const pinned = isPinned(no, pinnedServices);
              const rowClass = [pinned && 'pin', nested && 'stop-match-row']
                .filter(Boolean)
                .join(' ');
              const sortedBuses = [...buses].sort(
                (a, b) => a.duration_ms - b.duration_ms,
              );
              const buses1 = sortedBuses.filter((b) => b?.visit_number === 1);
              const buses2 = sortedBuses.filter((b) => b?.visit_number === 2);
              return (
                <Fragment key={key}>
                  <tr
                    class={rowClass}
                    onClick={(e) => {
                      e.preventDefault();
                      togglePin(no, destination);
                    }}
                  >
                    <th>{routeNo(no)}</th>
                    <td
                      class={`bus-lane-cell ${buses2.length ? 'multiple' : ''}`}
                    >
                      {buses2.length ? (
                        <>
                          <BusLane
                            index={1}
                            no={no}
                            buses={buses1}
                            maxDuration_ms={maxDuration_ms}
                            isFirstFetch={isFirstFetchRef.current}
                          />
                          <BusLane
                            index={2}
                            no={no}
                            buses={buses2}
                            maxDuration_ms={maxDuration_ms}
                            isFirstFetch={isFirstFetchRef.current}
                          />
                        </>
                      ) : (
                        <BusLane
                          no={no}
                          buses={sortedBuses}
                          maxDuration_ms={maxDuration_ms}
                          isFirstFetch={isFirstFetchRef.current}
                        />
                      )}
                    </td>
                  </tr>
                  <tr class={rowClass}>
                    <th colspan="2">
                      <span class="destinations">
                        {destinationNames.map((destinationName) => (
                          <small class="destination" key={destinationName}>
                            {destinationName}
                          </small>
                        ))}
                      </span>
                    </th>
                  </tr>
                </Fragment>
              );
            };

            const { matchingStopGroups, flatGroups } = filteredGroupedServices;

            if (matchingStopGroups !== null) {
              const groupHasETA = (group) =>
                group.buses.some(
                  (b) =>
                    typeof b?.duration_ms === 'number' &&
                    b.duration_ms <= maxArrivalTime,
                );

              const stopGroups = matchingStopGroups
                .map(({ stopName, groups }) => ({
                  stopName,
                  groups: groups.filter(groupHasETA),
                }))
                .filter(({ groups }) => groups.length > 0);

              if (stopGroups.length === 0) {
                return (
                  <tbody>
                    <tr>
                      <td class="blank">
                        {fetchServicesError
                          ? `No buses operate from ${name} towards "${destFilter}"`
                          : `No buses arriving at ${name} towards "${destFilter}"`}
                      </td>
                    </tr>
                  </tbody>
                );
              }

              return (
                <tbody class="stop-groups">
                  {stopGroups.map(({ stopName, groups }) => {
                    const collapsed = collapsedStops.has(stopName);
                    return (
                      <Fragment key={stopName}>
                        <tr
                          class={`stop-match-header${collapsed ? ' collapsed' : ''}`}
                        >
                          <th colspan="2">
                            <div class="stop-match-bar">
                              <button
                                type="button"
                                class="stop-match-toggle"
                                aria-expanded={collapsed ? 'false' : 'true'}
                                onClick={() => toggleStopCollapsed(stopName)}
                              >
                                <svg
                                  class="stop-match-chevron"
                                  viewBox="0 0 20 20"
                                  fill="currentColor"
                                  width="14"
                                  height="14"
                                  aria-hidden="true"
                                >
                                  <path
                                    fill-rule="evenodd"
                                    d="M5.293 7.293a1 1 0 011.414 0L10 10.586l3.293-3.293a1 1 0 111.414 1.414l-4 4a1 1 0 01-1.414 0l-4-4a1 1 0 010-1.414z"
                                    clip-rule="evenodd"
                                  />
                                </svg>
                                <span class="stop-match-name">{stopName}</span>
                                <span class="stop-match-count">
                                  {groups.length}
                                </span>
                              </button>
                              {!destFilterExact && (
                                <button
                                  type="button"
                                  class="stop-match-focus"
                                  title={`Show only buses to ${stopName}`}
                                  aria-label={`Show only buses to ${stopName}`}
                                  onClick={() => {
                                    setDestFilter(stopName);
                                    setDestFilterExact(true);
                                  }}
                                >
                                  <svg
                                    viewBox="0 0 20 20"
                                    fill="currentColor"
                                    width="14"
                                    height="14"
                                    aria-hidden="true"
                                  >
                                    <path
                                      fill-rule="evenodd"
                                      d="M7.293 14.707a1 1 0 010-1.414L10.586 10 7.293 6.707a1 1 0 011.414-1.414l4 4a1 1 0 010 1.414l-4 4a1 1 0 01-1.414 0z"
                                      clip-rule="evenodd"
                                    />
                                  </svg>
                                </button>
                              )}
                            </div>
                          </th>
                        </tr>
                        {!collapsed &&
                          groups.map((group) => renderGroupRow(group, true))}
                      </Fragment>
                    );
                  })}
                </tbody>
              );
            }

            return flatGroups.length ? (
              <tbody>{flatGroups.map((group) => renderGroupRow(group))}</tbody>
            ) : (
              <tbody>
                <tr>
                  <td class="blank">No buses arriving soon.</td>
                </tr>
              </tbody>
            );
          })()
        ) : (
          <tbody class="loading">
            <tr>
              <td>Loading&hellip;</td>
            </tr>
          </tbody>
        )}
      </table>
    </div>
  );
}

const $arrivals = document.getElementById('arrivals');
render(<ArrivalTimes />, $arrivals);
