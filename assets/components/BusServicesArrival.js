import { h, Fragment } from 'preact';
import {
  useRef,
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
} from 'preact/hooks';
import { useTranslation } from 'react-i18next';

import Fuse from 'fuse.js';
import getRoute from '../utils/getRoute';
import { setRafInterval, clearRafInterval } from '../utils/rafInterval';
import { timeDisplay, sortServices } from '../utils/bus';
import { getConfigForCity, isDevMode } from '../city-config';
import fetchCache from '../utils/fetchCache';
import {
  filterStaleArrivalsFromService,
  fetchStopRoutes,
} from '../utils/fetchArrivals';
import { scheduleETAByRoute } from '../utils/scheduleArrivals';
import {
  directionKey,
  normalizeStopName,
  assignScheduleKeys,
  resolveArrivals,
  tripServesStop,
} from '../utils/direction';

import ArrivalTimeText from './ArrivalTimeText';
import { routeNo } from '../utils/routeKey';
import { stripRouteHyphens } from '../utils/search';

const COLLAPSED_ROUTE_LIMIT = 10;

export default function BusServicesArrival({
  services,
  id,
  map,
  active,
  showBusesOnMap,
  stopData, // Added to access destination groups
  cityCode, // Optional city override for all-mode stop popovers
  stopsData: stopsDataProp, // Optional stopsData override for all-mode (avoids window._data)
  onLoadingChange, // Callback to notify parent of loading state
  onErrorChange, // Callback to notify parent of error state
  onSourceChange, // Callback to notify parent of the live data source ('api' | 'gtfs-rt' | null)
  cancelRef, // Ref to expose cancel function to parent
  destFilter = '',
  destFilterExact = false,
  onDestFilterChange = () => {},
}) {
  if (!id) return;
  const { t } = useTranslation();
  const [isLoading, setIsLoading] = useState(false);
  const [hasError, setHasError] = useState(false);
  const [liveServices, setLiveServices] = useState([]);
  const [rawSchedule, setScheduleData] = useState(null);
  // True when live arrivals are unavailable; the whole stop falls back to the
  // static schedule (every route shows its next scheduled departure).
  const [staticFallback, setStaticFallback] = useState(false);
  const [servicesIssues, setServicesIssues] = useState([]);
  const [oneServiceHasMultipleDirections, setOneServiceHasMultipleDirections] =
    useState(false);
  const [expandedGroups, setExpandedGroups] = useState(() => new Set());
  useEffect(() => setExpandedGroups(new Set()), [id]);
  const pendingToggleScroll = useRef(null);
  const toggleGroupExpanded = (groupKey, button) => {
    const scroller = button.closest('[overflow-y]');
    if (scroller) {
      pendingToggleScroll.current = {
        scroller,
        button,
        scrollTop: scroller.scrollTop,
        buttonTop: button.getBoundingClientRect().top,
        isCollapsing: expandedGroups.has(groupKey),
      };
    }
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (!next.delete(groupKey)) next.add(groupKey);
      return next;
    });
  };
  // Expanding keeps the panel's scroll position as-is; collapsing keeps the
  // toggle button where it was on screen, so the routes above it stay in view
  // instead of the panel jumping to content far below.
  useLayoutEffect(() => {
    const pending = pendingToggleScroll.current;
    if (!pending) return;
    pendingToggleScroll.current = null;
    const { scroller, button, scrollTop, buttonTop, isCollapsing } = pending;
    scroller.scrollTop =
      isCollapsing && button.isConnected
        ? scroller.scrollTop + button.getBoundingClientRect().top - buttonTop
        : scrollTop;
  }, [expandedGroups]);
  const route = getRoute();
  const isAllMode = route.city === 'all';
  const resolvedCity = cityCode ?? route.city;
  const resolvedCityPrefix = cityCode ? `/${cityCode}` : route.cityPrefix;
  // In all-mode, service links use city-qualified #/all/services/city^service format
  const makeServiceHref = (service) =>
    isAllMode && cityCode
      ? `#/all/services/${cityCode}^${encodeURIComponent(service)}`
      : `#${resolvedCityPrefix}/services/${encodeURIComponent(service)}`;

  const stops = stopsDataProp ?? window._data?.stopsData;
  const getName = (stopId) => stops?.[stopId]?.name;
  const stopNumber = stopData?.number ?? id;

  // This stop's paths per route, in services.min.json's shape.
  const pathsHere = useMemo(() => {
    const result = {};
    Object.entries(stopData?.destinationGroups || {}).forEach(
      ([service, destinations]) => {
        result[service] = Object.fromEntries(
          Object.entries(destinations).map(([dest, { routes }]) => [
            dest,
            routes,
          ]),
        );
      },
    );
    return result;
  }, [stopData]);

  const scheduleData = useMemo(
    () =>
      assignScheduleKeys(rawSchedule, {
        stopId: stopNumber,
        servicesData: pathsHere,
        getName,
        aliases: getConfigForCity(resolvedCity)?.destinationAliases,
      }),
    [rawSchedule, pathsHere, stopNumber, resolvedCity, stops],
  );

  // Recompute scheduled departures at most once per minute.
  //   scheduleOriginETAs — only routes that originate at this stop (live tracking
  //     has no data there until the bus departs), used alongside live arrivals.
  //   scheduleAllETAs — every route passing this stop, used as a full static
  //     fallback when live arrivals are unavailable.
  const etaMinute = Math.floor(Date.now() / 60_000);
  const scheduleOriginETAs = useMemo(
    () => scheduleETAByRoute(scheduleData, { originStopId: id }),
    [scheduleData, id, etaMinute],
  );
  const scheduleAllETAs = useMemo(
    () => scheduleETAByRoute(scheduleData),
    [scheduleData, etaMinute],
  );

  const liveTrips = useMemo(() => {
    const { trips, unresolved } = resolveArrivals(liveServices, {
      stopId: stopNumber,
      servicesData: pathsHere,
      getName,
      aliases: getConfigForCity(resolvedCity)?.destinationAliases,
    });
    if (unresolved) {
      console.debug(
        `${resolvedCity}: ${unresolved} arrivals at ${stopNumber} have no known direction`,
      );
    }
    return trips;
  }, [liveServices, pathsHere, stopNumber, resolvedCity, stops]);

  const soonest = (map, key, ms) => {
    if (!map.has(key) || ms < map.get(key)) map.set(key, ms);
  };
  const liveETAs = useMemo(() => {
    const map = new Map();
    liveTrips.forEach((trip) => {
      soonest(map, directionKey(trip.no, trip.destinationName), trip.duration_ms);
      soonest(map, trip.no, trip.duration_ms);
    });
    return map;
  }, [liveTrips]);

  // Scheduled departures per route and destination. In static fallback (live
  // data unavailable) every route uses them; otherwise only origin-stop routes.
  const scheduleByDirection = useMemo(() => {
    const result = new Map();
    scheduleData?.services?.forEach((s) => {
      if (!staticFallback && String(s.origin) !== String(id)) return;
      const ms = scheduleETAByRoute({ services: [s] }).get(s.no);
      if (ms == null) return;
      const name = getName(s.destination) || s.destination;
      soonest(result, directionKey(s.no, name), ms);
    });
    return result;
  }, [scheduleData, staticFallback, id, stops, etaMinute]);

  // Daily trips through this stop, keyed by route and by route + direction.
  const tripCounts = useMemo(() => {
    const counts = new Map();
    const add = (key, count) => counts.set(key, (counts.get(key) || 0) + count);
    scheduleData?.services?.forEach((s) => {
      const count = s.trip_count ?? s.trips?.length ?? 0;
      add(s.no, count);
      add(directionKey(s.no, getName(s.destination) || s.destination), count);
    });
    return counts;
  }, [scheduleData, stops]);
  const getTripCount = (service, destName) =>
    tripCounts.get(destName ? directionKey(service, destName) : service) ??
    tripCounts.get(service) ??
    0;
  const byFrequencyThenNumber = (a, b) =>
    getTripCount(b.service, b.destName) - getTripCount(a.service, a.destName) ||
    sortServices(a.service, b.service);

  // ETA for a route: live tracking ETA when available, otherwise a schedule ETA.
  // `destName` limits to one direction; without it (stops lacking destination
  // data) any direction counts. `scheduled` flags schedule-based ETAs so they
  // can be styled differently.
  const getServiceETA = (service, destName) => {
    const key = destName ? directionKey(service, destName) : service;
    const live = liveETAs.get(key);
    if (live != null) return { ms: live, scheduled: false };
    const sched = destName
      ? scheduleByDirection.get(key)
      : (staticFallback ? scheduleAllETAs : scheduleOriginETAs).get(service);
    if (sched != null) return { ms: sched, scheduled: true };
    return null;
  };

  // The next bus of `service` that will call at `target` after this stop.
  const getETATowards = (service, target) => {
    const live = liveTrips
      .filter((t) => t.no === service && tripServesStop(t, stopNumber, target))
      .map((t) => t.duration_ms);
    if (live.length) return { ms: Math.min(...live), scheduled: false };
    // The schedule names no path, so every path to a destination must call.
    const scheduled = Object.entries(pathsHere[service] || {})
      .filter(([dest, paths]) =>
        tripServesStop(
          { paths: paths.map((p) => ({ dest, stops: p.map(String) })) },
          stopNumber,
          target,
        ),
      )
      .map(([dest]) =>
        scheduleByDirection.get(directionKey(service, getName(dest) || dest)),
      )
      .filter((ms) => ms != null);
    return scheduled.length
      ? { ms: Math.min(...scheduled), scheduled: true }
      : null;
  };

  // Routes arriving within the city's maxArrivalTime window are shown in the
  // primary set; routes arriving later (or with no known ETA) are split out into
  // a separate second set, so the soon-arriving routes aren't buried among them.
  // A third set holds routes with no ETA at all (no live tracking and no
  // schedule). Each route and direction falls into exactly one bucket.
  const maxArrivalTime = getConfigForCity(resolvedCity)?.maxArrivalTime;
  const arrivalBucket = (service, destName) => {
    const eta = getServiceETA(service, destName);
    if (eta == null) return 'noETA';
    return eta.ms <= maxArrivalTime ? 'withinWindow' : 'beyondWindow';
  };

  // When filter is active, group services by which downstream stop name fuzzy-matches.
  // Each service may appear under multiple matching stop names.
  // Returns null when no filter is active.
  // The Fuse index is built lazily here — only when destFilter is non-empty — so
  // opening a stop popover without typing a filter carries no indexing cost.
  const matchingStopGroups = useMemo(() => {
    if (!destFilter.trim() || !stopData?.destinationGroups) return null;

    const names = new Set();
    services.forEach((service) => {
      const serviceDestGroups = stopData.destinationGroups[service];
      if (!serviceDestGroups) return;
      Object.values(serviceDestGroups).forEach(({ routes }) => {
        routes.forEach((routeStops) => {
          const idx = routeStops.indexOf(stopData.number);
          if (idx === -1) return;
          routeStops.slice(idx + 1).forEach((stopId) => {
            const stopName = (stopsDataProp ?? window._data?.stopsData)?.[stopId]?.name;
            if (stopName) names.add(stopName);
          });
        });
      });
    });

    const fuzzyMatches = destFilterExact
      ? new Set([destFilter.trim()])
      : new Set(
          new Fuse(Array.from(names), { threshold: 0.35 })
            .search(destFilter)
            .map((r) => r.item),
        );
    if (fuzzyMatches.size === 0) return [];

    // stop name -> route -> soonest ETA of a bus calling there
    const stopNameToServices = new Map();

    services.forEach((service) => {
      const serviceDestGroups = stopData.destinationGroups[service];
      if (!serviceDestGroups) return;

      const downstream = new Set(
        liveTrips
          .filter((t) => t.no === service)
          .flatMap((t) => {
            const feed = t.stops.map(String);
            const i = feed.indexOf(String(stopData.number));
            return i > -1 ? feed.slice(i + 1) : [];
          }),
      );
      Object.values(serviceDestGroups).forEach(({ routes }) => {
        routes.forEach((routeStops) => {
          const idx = routeStops.indexOf(stopData.number);
          if (idx === -1) return;
          routeStops.slice(idx + 1).forEach((stopId) => downstream.add(stopId));
        });
      });

      downstream.forEach((stopId) => {
        const stopName = getName(stopId);
        if (!stopName || !fuzzyMatches.has(stopName)) return;
        if (!stopNameToServices.has(stopName)) {
          stopNameToServices.set(stopName, new Map());
        }
        const etas = stopNameToServices.get(stopName);
        const eta = getETATowards(service, stopId);
        const current = etas.get(service);
        const better =
          !current ||
          (eta &&
            (!current.eta ||
              (current.eta.scheduled && !eta.scheduled) ||
              (current.eta.scheduled === eta.scheduled &&
                eta.ms < current.eta.ms)));
        if (better) etas.set(service, { service, eta });
      });
    });

    return Array.from(stopNameToServices.entries())
      .map(([stopName, etas]) => ({
        stopName,
        services: Array.from(etas.values()).sort((a, b) =>
          sortServices(a.service, b.service),
        ),
      }))
      .sort((a, b) => b.services.length - a.services.length);
  }, [
    services,
    destFilter,
    destFilterExact,
    stopData,
    stopsDataProp,
    liveTrips,
    scheduleByDirection,
  ]);

  // One entry per route and destination name served from this stop. Stops
  // without destination data get a single nameless entry per route.
  const directions = useMemo(() => {
    if (!stopData?.destinationGroups) {
      return services.map((service) => ({ service, destId: null, name: null }));
    }
    const result = new Map();
    const addDirection = (service, destId, name, stopCount) => {
      const key = directionKey(service, name);
      if (!result.has(key)) {
        result.set(key, { service, destId, name, stopCount });
      }
    };
    services.forEach((service) => {
      Object.entries(stopData.destinationGroups[service] || {}).forEach(
        ([destId, { stopCount }]) =>
          addDirection(service, destId, getName(destId) || destId, stopCount || 0),
      );
    });
    // Live destinations that match none of this stop's paths.
    liveTrips.forEach((trip) => {
      if (!trip.destination && services.includes(trip.no)) {
        addDirection(trip.no, trip.destinationName, trip.destinationName, 0);
      }
    });
    return Array.from(result.values());
  }, [services, stopData, liveTrips, stopsDataProp]);

  // Routes whose number has a word or hyphen-separated part starting with the
  // filter text ("V-" finds "O EXP V-240MD" but not "JHV-PSS"; "500D" finds
  // "V-500-D"), grouped by destination. Listed after the stop-name matches. An
  // exact filter is a chosen stop name, so it never matches routes.
  const matchingRouteGroups = useMemo(() => {
    const query = destFilter.trim().toLowerCase();
    if (!query || destFilterExact) return [];
    const ignoreHyphens = !query.includes('-');
    const matchesQuery = (service) => {
      const number = routeNo(service).toLowerCase();
      return [...number].some((_, i) => {
        if (i > 0 && !/[\s-]/.test(number[i - 1])) return false;
        const rest = number.slice(i);
        return (
          rest.startsWith(query) ||
          (ignoreHyphens && stripRouteHyphens(rest).startsWith(query))
        );
      });
    };

    const groups = new Map();
    directions.forEach(({ service, destId, name }) => {
      if (!matchesQuery(service)) return;
      const groupKey = name == null ? '' : normalizeStopName(name);
      if (!groups.has(groupKey)) {
        groups.set(groupKey, { id: destId ?? '', name, services: [] });
      }
      groups.get(groupKey).services.push({
        service,
        destName: name ?? undefined,
        eta: getServiceETA(service, name ?? undefined),
      });
    });

    const soonestETA = ({ services: entries }) =>
      Math.min(...entries.map(({ eta }) => eta?.ms ?? Infinity));
    const totalTrips = ({ services: entries }) =>
      entries.reduce((sum, e) => sum + getTripCount(e.service, e.destName), 0);
    return Array.from(groups.values()).sort(
      (a, b) =>
        soonestETA(a) - soonestETA(b) || totalTrips(b) - totalTrips(a),
    );
  }, [
    destFilter,
    destFilterExact,
    directions,
    liveETAs,
    scheduleByDirection,
    scheduleOriginETAs,
    scheduleAllETAs,
    staticFallback,
    tripCounts,
  ]);

  const controllerRef = useRef(null);
  const fetchServices = useCallback(async () => {
    setIsLoading(true);
    setHasError(false);
    onLoadingChange?.(true);
    controllerRef.current = new AbortController();
    const { signal } = controllerRef.current;

    try {
      const cityConfig = getConfigForCity(resolvedCity);
      const stopRoutesApiPath = cityConfig?.stopRoutes?.apiPath;
      const arrivalsApiPath =
        stopRoutesApiPath || cityConfig?.liveArrivals?.apiPath;

      if (!arrivalsApiPath) {
        // No live arrivals for this city: rely entirely on the static schedule.
        setStaticFallback(true);
        setIsLoading(false);
        setHasError(false);
        onErrorChange?.(false);
        onSourceChange?.(null);
        onLoadingChange?.(false);
        return;
      }

      // Phase 1: Fetch routes/ETAs and render immediately
      const routeData = await fetchStopRoutes(arrivalsApiPath, id, signal);

      if (routeData) {
        const { services, source } = routeData;
        setLiveServices(services);
        setStaticFallback(false);
        setIsLoading(false);
        setHasError(false);
        onErrorChange?.(false);
        // A working feed with nothing due right now is a normal, common
        // state for a stop (not every stop has a bus/train due at any given
        // moment) — that's not an error, but it also isn't "live data
        // flowing" either, so the indicator shouldn't claim a source with
        // nothing behind it.
        onSourceChange?.(services.length ? source : null);
        onLoadingChange?.(false);

        // Check for issues (duplicate services, multiple visits)
        const servicesWithIssues = [];
        services.forEach((service) => {
          const { next, next2, next3, next4, next5 } = service;
          const hasMultipleVisits =
            next?.visit_number > 1 ||
            next2?.visit_number > 1 ||
            next3?.visit_number > 1 ||
            next4?.visit_number > 1 ||
            next5?.visit_number > 1;
          if (hasMultipleVisits) {
            servicesWithIssues.push(service.no);
          }
        });
        setServicesIssues(servicesWithIssues);
        setOneServiceHasMultipleDirections(servicesWithIssues.length > 0);
      } else {
        // null means the live fetch failed (an empty-but-valid response comes
        // back as { services: [] }). Fall back to the static schedule, surface
        // the error indicator, and drop any stale live ETAs.
        setLiveServices([]);
        setStaticFallback(true);
        setHasError(true);
        onErrorChange?.(true);
        onSourceChange?.(null);
        setIsLoading(false);
        onLoadingChange?.(false);
      }
    } catch (error) {
      if (error.name !== 'AbortError') {
        console.error('Error fetching arrivals:', error);
        setLiveServices([]);
        setStaticFallback(true);
        setHasError(true);
        onErrorChange?.(true);
        onSourceChange?.(null);
        setIsLoading(false);
        onLoadingChange?.(false);
        return;
      }
    } finally {
      setIsLoading(false);
      onLoadingChange?.(false);
    }
  }, [id, resolvedCity, onLoadingChange, onErrorChange, onSourceChange]);

  // Fetch schedule data to get trip_count for each service
  useEffect(() => {
    if (!id) return;

    const cityConfig = getConfigForCity(resolvedCity);
    const scheduleJSONPath = `https://data.transitrouter.vonter.in/${resolvedCity}/schedule`;

    fetchCache(`${scheduleJSONPath}/${id}.json`, 60 * 60) // Cache for 1 hour
      .then((data) => {
        setScheduleData(data);
      })
      .catch((error) => {
        console.error('Failed to fetch schedule data:', error);
        setScheduleData(null);
      });
  }, [id, resolvedCity]);

  useEffect(() => {
    let intervalID;
    if (active) {
      const sec = isDevMode()
        ? Number(localStorage.getItem('refreshInterval') ?? 60)
        : 60;
      if (sec > 0) intervalID = setRafInterval(fetchServices, sec * 1000);
    }
    return () => {
      clearRafInterval(intervalID);
      controllerRef.current?.abort();
    };
  }, [active, fetchServices]);

  // Expose cancel function via ref
  useEffect(() => {
    if (cancelRef) {
      cancelRef.current = () => {
        if (controllerRef.current) {
          controllerRef.current.abort();
          setIsLoading(false);
          setHasError(false);
          onLoadingChange?.(false);
          onErrorChange?.(false);
          onSourceChange?.(null);
        }
      };
    }
    return () => {
      if (cancelRef) {
        cancelRef.current = null;
      }
    };
  }, [onLoadingChange, onErrorChange, onSourceChange]);

  // Notify parent of error state changes
  useEffect(() => {
    onErrorChange?.(hasError);
  }, [hasError, onErrorChange]);

  const servicesValue = route.value?.split('~') || [];

  // Split routes into three sets — arriving within the maxArrivalTime window,
  // arriving later, and with no ETA at all — then group each set by terminal
  // destination. Only used when no destination filter is active.
  const groupedByDestination = useMemo(() => {
    const emptyBuckets = () => ({
      withinWindow: [],
      beyondWindow: [],
      noETA: [],
    });

    if (!stopData?.destinationGroups) {
      // Fallback to old format if destinationGroups not available
      const buckets = emptyBuckets();
      services.forEach((service) =>
        buckets[arrivalBucket(service)].push({ service }),
      );
      return {
        hasGroups: false,
        withinWindowServices: buckets.withinWindow,
        beyondWindowServices: buckets.beyondWindow,
        noETAServices: buckets.noETA,
      };
    }

    // Build a map of service number to trip_count from schedule data
    const serviceTripCounts = new Map();
    if (scheduleData?.services) {
      scheduleData.services.forEach((serviceData) => {
        serviceTripCounts.set(serviceData.no, serviceData.trip_count || 0);
      });
    }

    const buckets = {
      withinWindow: new Map(),
      beyondWindow: new Map(),
      noETA: new Map(),
    };
    directions.forEach(({ service, destId, name, stopCount }) => {
      const groups = buckets[arrivalBucket(service, name)];
      const groupKey = normalizeStopName(name);
      if (!groups.has(groupKey)) {
        groups.set(groupKey, {
          id: destId,
          name,
          services: [],
          maxStopCount: 0,
          totalTripCount: 0,
        });
      }
      const dest = groups.get(groupKey);
      dest.services.push({ service, destName: name });
      // Track the maximum stop count to this destination
      dest.maxStopCount = Math.max(dest.maxStopCount, stopCount);
      // Add trip_count to total for this destination
      dest.totalTripCount += serviceTripCounts.get(service) || 0;
    });

    // Sort by total trip_count (descending)
    const sorted = (groups) =>
      Array.from(groups.values()).sort(
        (a, b) => b.totalTripCount - a.totalTripCount,
      );

    return {
      hasGroups: true,
      withinWindowDestinations: sorted(buckets.withinWindow),
      beyondWindowDestinations: sorted(buckets.beyondWindow),
      noETADestinations: sorted(buckets.noETA),
    };
  }, [
    services,
    stopData,
    scheduleData,
    directions,
    scheduleByDirection,
    staticFallback,
    maxArrivalTime,
    scheduleOriginETAs,
    scheduleAllETAs,
    stopsDataProp,
  ]);

  // Renders the ETA badge for a route. Schedule-based ETAs (origin stops) are
  // italicised and prefixed with "~" to distinguish them from live ETAs.
  const renderETA = (eta) => {
    if (!eta) return null;
    return (
      <span class={eta.scheduled ? 'scheduled-eta' : ''}>
        {eta.scheduled && '~'}
        <ArrivalTimeText ms={eta.ms} />
      </span>
    );
  };

  // Renders a list of service tags, given { service, eta }. Routes with a live
  // ETA come first (soonest first), then schedule ETAs, then the rest (most
  // frequent first). Lists longer than COLLAPSED_ROUTE_LIMIT show only the soonest routes until
  // the group (identified by groupKey) is expanded.
  const renderServiceTags = (entries, groupKey) => {
    const sortedEntries = [...entries].sort((a, b) => {
      const ea = a.eta,
        eb = b.eta;
      const rank = (e) => (e ? (e.scheduled ? 1 : 0) : 2);
      const ra = rank(ea),
        rb = rank(eb);
      if (ra !== rb) return ra - rb;
      if (ea && eb) return ea.ms - eb.ms;
      return byFrequencyThenNumber(a, b);
    });
    const hiddenCount = sortedEntries.length - COLLAPSED_ROUTE_LIMIT;
    const isExpanded = expandedGroups.has(groupKey);
    const visibleEntries = isExpanded
      ? sortedEntries
      : sortedEntries.slice(0, COLLAPSED_ROUTE_LIMIT);

    return (
      <p
        class={`services-list ${isLoading ? 'loading' : ''}`}
        style={{ marginTop: '4px' }}
      >
        {visibleEntries.map(({ service, eta }) => (
          <>
            <a
              href={makeServiceHref(service)}
              class={`service-tag ${
                route.page === 'service' && servicesValue.includes(service)
                  ? 'current'
                  : ''
              }`}
            >
              {routeNo(service)}
              {renderETA(eta)}
            </a>{' '}
          </>
        ))}
        {hiddenCount > 0 && (
          <button
            type="button"
            class="service-tag-toggle"
            aria-expanded={isExpanded}
            onClick={(e) => toggleGroupExpanded(groupKey, e.currentTarget)}
          >
            {isExpanded ? 'Show less' : `Show ${hiddenCount} more`}
          </button>
        )}
      </p>
    );
  };

  // Helper component to render a destination group (terminal destination header + routes)
  const renderDestinationGroup = (dest, bucket) => (
    <div key={dest.id} class="service-destination-group">
      <p class="service-destination-info">
        <strong>{dest.name}</strong>
      </p>
      {renderServiceTags(
        dest.services.map(({ service, destName }) => ({
          service,
          destName,
          eta: getServiceETA(service, destName),
        })),
        `${bucket}:${dest.id}`,
      )}
    </div>
  );

  // Helper component to render a service list (for fallback when no destination groups)
  const renderServiceList = (
    serviceList,
    compare = (a, b) => sortServices(a.service, b.service),
  ) => (
    <p class={`services-list ${isLoading ? 'loading' : ''}`}>
      {[...serviceList]
        .sort(compare)
        .map(({ service }) => (
        <>
          <a
            href={makeServiceHref(service)}
            class={`service-tag ${
              route.page === 'service' && servicesValue.includes(service)
                ? 'current'
                : ''
            }`}
          >
            {routeNo(service)}
            {servicesIssues.includes(routeNo(service)) && ' ⚠️'}
            {renderETA(getServiceETA(service))}
          </a>{' '}
        </>
      ))}
    </p>
  );

  return (
    <>
      {destFilter.trim() ? (
        // Filter active: routes grouped by the downstream stop name that
        // matched, then routes whose number matched, grouped by destination
        matchingStopGroups?.length > 0 || matchingRouteGroups.length > 0 ? (
          (() => {
            const renderDestGroup = (stopName, services, bucket) => (
              <div class="service-destination-group">
                <p class="service-destination-info">
                  <strong
                    style={{ cursor: 'pointer' }}
                    onClick={() => onDestFilterChange(stopName, true)}
                  >
                    {stopName}
                  </strong>
                </p>
                {renderServiceTags(services, `filter-${bucket}:${stopName}`)}
              </div>
            );
            return (
              <>
                {matchingStopGroups?.length > 0 && (
                  <div class="service-arrival-group">
                    {matchingStopGroups.map(({ stopName, services: svc }) => {
                      const withETA = svc.filter((s) => s.eta);
                      return withETA.length > 0
                        ? renderDestGroup(stopName, withETA, 'withETA')
                        : null;
                    })}
                    {matchingStopGroups.map(({ stopName, services: svc }) => {
                      const withoutETA = svc.filter((s) => !s.eta);
                      return withoutETA.length > 0
                        ? renderDestGroup(stopName, withoutETA, 'withoutETA')
                        : null;
                    })}
                  </div>
                )}
                {matchingRouteGroups.length > 0 && (
                  <div class="service-arrival-group">
                    {matchingRouteGroups.map((group) => (
                      <div key={group.id} class="service-destination-group">
                        {group.name != null && (
                          <p class="service-destination-info">
                            <strong>{group.name}</strong>
                          </p>
                        )}
                        {renderServiceTags(
                          group.services,
                          `filter-route:${group.id}`,
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </>
            );
          })()
        ) : (
          <p class="dest-filter-empty">
            No stops or routes matching "{destFilter}"
          </p>
        )
      ) : (
        // No filter: show existing terminal-destination grouping
        <>
          {groupedByDestination.hasGroups ? (
            <>
              {groupedByDestination.withinWindowDestinations.length > 0 && (
                <div class="service-arrival-group">
                  {groupedByDestination.withinWindowDestinations.map((dest) =>
                    renderDestinationGroup(dest, 'withinWindow'),
                  )}
                </div>
              )}

              {groupedByDestination.beyondWindowDestinations.length > 0 && (
                <div class="service-arrival-group">
                  {groupedByDestination.beyondWindowDestinations.map((dest) =>
                    renderDestinationGroup(dest, 'beyondWindow'),
                  )}
                </div>
              )}

              {groupedByDestination.noETADestinations.length > 0 && (
                <div class="service-arrival-group">
                  {groupedByDestination.noETADestinations.map((dest) =>
                    renderDestinationGroup(dest, 'noETA'),
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              {groupedByDestination.withinWindowServices.length > 0 && (
                <div class="service-arrival-group">
                  {renderServiceList(groupedByDestination.withinWindowServices)}
                </div>
              )}

              {groupedByDestination.beyondWindowServices.length > 0 && (
                <div class="service-arrival-group">
                  {renderServiceList(groupedByDestination.beyondWindowServices)}
                </div>
              )}

              {groupedByDestination.noETAServices.length > 0 && (
                <div class="service-arrival-group">
                  {renderServiceList(
                    groupedByDestination.noETAServices,
                    byFrequencyThenNumber,
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
    </>
  );
}
