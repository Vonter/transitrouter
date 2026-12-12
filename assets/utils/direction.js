/**
 * Works out which way a live trip is going, by matching it against the route
 * paths in services.min.json ({ name, [destinationStopId]: [[stopId, ...]] }).
 * A route can have any number of paths, including several to one destination.
 *
 * `getName(stopId)` returns a stop's name, whatever shape the caller's stop
 * data has.
 */
import { routeIdOf, routeKeysByNo } from './routeKey';

const pathCache = new WeakMap();

/** Every path of a route as [{ dest, stops }]. */
export function getPaths(serviceData) {
  if (!serviceData || typeof serviceData !== 'object') return [];
  let paths = pathCache.get(serviceData);
  if (!paths) {
    paths = Object.entries(serviceData)
      .filter(([key, value]) => key !== 'name' && Array.isArray(value))
      .flatMap(([dest, variants]) =>
        variants.map((stops) => ({ dest, stops: stops.map(String) })),
      );
    pathCache.set(serviceData, paths);
  }
  return paths;
}

/** Length of the longest in-order overlap between a path and a trip's stops. */
export function orderedOverlap(path, stops) {
  const row = new Array(stops.length + 1).fill(0);
  for (const stop of path) {
    let diagonal = 0;
    for (let j = 1; j <= stops.length; j++) {
      const above = row[j];
      row[j] =
        stops[j - 1] === stop ? diagonal + 1 : Math.max(above, row[j - 1]);
      diagonal = above;
    }
  }
  return row[stops.length];
}

const unique = (values) => [...new Set(values)];

const NAME_NOISE =
  /\b(bus|stand|stop|station|stn|terminus|terminal|depot|isbt|cbs)\b/g;
const ABBREVIATIONS = {
  rd: 'road',
  sec: 'sector',
  ngr: 'nagar',
  extn: 'extension',
  clg: 'college',
  hosp: 'hospital',
  govt: 'government',
  jn: 'junction',
  jct: 'junction',
};

export function normalizeStopName(name) {
  const words = String(name || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .map((word) => ABBREVIATIONS[word] || word)
    .join(' ');
  // A name made only of noise words ("Bus Stand") keeps them.
  return words.replace(NAME_NOISE, ' ').replace(/\s+/g, ' ').trim() || words;
}

function bigrams(text) {
  const compact = text.replace(/ /g, '');
  const result = new Map();
  for (let i = 0; i < compact.length - 1; i++) {
    const pair = compact.slice(i, i + 2);
    result.set(pair, (result.get(pair) || 0) + 1);
  }
  return result;
}

const digitsOf = (text) => (text.match(/\d+/g) || []).join(',');

function similarity(a, b) {
  // "Sector 7" and "Sector 17" look alike but are different places.
  if (digitsOf(a) !== digitsOf(b)) return 0;
  const x = bigrams(a);
  const y = bigrams(b);
  let shared = 0;
  let total = 0;
  for (const [pair, count] of x) shared += Math.min(count, y.get(pair) || 0);
  for (const count of x.values()) total += count;
  for (const count of y.values()) total += count;
  return total ? (2 * shared) / total : 0;
}

const CLOSE_MATCH = 0.8;
const CLEAR_LEAD = 0.15;

/**
 * The one destination id among `destIds` that `name` refers to, else null.
 * `aliases` maps a feed's spelling to the local stop name.
 */
export function matchDestinationName(name, destIds, getName, aliases = {}) {
  if (!name) return null;
  if (destIds.includes(String(name))) return String(name);
  const wanted = normalizeStopName(aliases[name] || name);
  const scored = destIds.map((id) => {
    const candidate = normalizeStopName(getName(id));
    return {
      id,
      score: candidate === wanted ? 1 : similarity(candidate, wanted),
    };
  });
  const exact = scored.filter((s) => s.score === 1);
  if (exact.length) {
    // Opposite platforms can be separate stop ids sharing one name.
    return exact[0].id;
  }
  scored.sort((a, b) => b.score - a.score);
  const [best, second] = scored;
  if (!best || best.score < CLOSE_MATCH) return null;
  if (
    second &&
    best.score - second.score < CLEAR_LEAD &&
    normalizeStopName(getName(second.id)) !==
      normalizeStopName(getName(best.id))
  )
    return null;
  return best.id;
}

/**
 * Matches one trip to the route's paths.
 *   stops           the trip's stop ids from the feed, in travel order
 *   stopId          the stop being viewed, if any (paths must pass it)
 *   destinationName the feed's own destination name or stop id
 * Returns { dest, paths } — the destination stop id and the paths that stay
 * possible — or null when it can't be told.
 */
export function matchTrip(
  serviceData,
  { stops = [], stopId = null, destinationName = null },
  getName,
  aliases,
) {
  let candidates = getPaths(serviceData);
  if (stopId != null) {
    candidates = candidates.filter((p) => p.stops.includes(String(stopId)));
  }
  if (!candidates.length) return null;

  const resultFor = (paths) => {
    const dests = unique(paths.map((p) => p.dest));
    // Separate stop ids with one name count as the same destination.
    const names = unique(
      dests.map((d) => normalizeStopName(getName(d) || d)),
    );
    return names.length === 1 ? { dest: dests[0], paths } : null;
  };
  const byName = (paths) => {
    const dest = matchDestinationName(
      destinationName,
      unique(paths.map((p) => p.dest)),
      getName,
      aliases,
    );
    if (dest == null) return null;
    const wanted = normalizeStopName(getName(dest) || dest);
    return resultFor(
      paths.filter((p) => normalizeStopName(getName(p.dest) || p.dest) === wanted),
    );
  };

  // Stop ids that none of the route's paths use (id gaps, diversions) say
  // nothing about direction.
  const onRoute = new Set(candidates.flatMap((p) => p.stops));
  const known = stops.map(String).filter((s) => onRoute.has(s));

  if (known.length) {
    const scored = candidates.map((p) => ({
      p,
      score: orderedOverlap(p.stops, known),
    }));
    const best = Math.max(...scored.map((s) => s.score));
    // Two or more known stops must agree on an order, else they prove nothing.
    if (best >= Math.min(2, known.length)) {
      const matched = scored.filter((s) => s.score === best).map((s) => s.p);
      const last = known[known.length - 1];
      const found =
        resultFor(matched) ||
        // Feeds that list a trip through to its end: the final stop decides.
        resultFor(matched.filter((p) => p.stops[p.stops.length - 1] === last)) ||
        byName(matched);
      return found;
    }
  }

  return byName(candidates) || resultFor(candidates);
}

/**
 * Whether a matched trip will call at `target` after `stopId`. The feed's own
 * stop list is proof either way; beyond it, every possible path must agree.
 */
export function tripServesStop(trip, stopId, target) {
  const from = String(stopId);
  const to = String(target);
  const feed = (trip.stops || []).map(String);
  const start = feed.indexOf(from);
  if (feed.indexOf(to, start + 1) > -1) return true;

  const paths = trip.paths || [];
  if (!paths.length) return false;
  const onPaths = new Set(paths.flatMap((p) => p.stops));
  // A complete, fully recognised list that passes the target has skipped it.
  const trustworthy = feed.length > 1 && feed.every((s) => onPaths.has(s));

  return paths.every((p) => {
    const i = p.stops.indexOf(from);
    if (i === -1) return false;
    const j = p.stops.indexOf(to, i + 1);
    if (j === -1) return false;
    return !(
      trustworthy && feed.some((s) => p.stops.indexOf(s, j + 1) > -1)
    );
  });
}

const ARRIVAL_KEYS = ['next', 'next2', 'next3', 'next4', 'next5'];

export const arrivalsOf = (service) =>
  (service.arrivals || ARRIVAL_KEYS.map((k) => service[k])).filter(Boolean);

/**
 * Which of several routes sharing a number a live trip or vehicle belongs to:
 * the ones its stops fit best, narrowed by its destination name. Routes that
 * can't be told apart are all returned.
 */
export function pickRouteKeys(
  keys,
  { stops = [], stopId = null, destinationName = null, routeId = null },
  servicesData,
  getName = (id) => id,
  aliases,
) {
  if (keys.length < 2) return keys;
  // Feeds whose route ids are the static ones settle it outright.
  const sameId = keys.filter(
    (key) => routeId != null && routeIdOf(key) === String(routeId),
  );
  if (sameId.length) return sameId;

  const pathsOf = (key) =>
    getPaths(servicesData[key]).filter(
      (p) => stopId == null || p.stops.includes(String(stopId)),
    );
  let candidates = keys;
  const onRoutes = new Set(
    keys.flatMap((key) => pathsOf(key).flatMap((p) => p.stops)),
  );
  const known = (stops || []).map(String).filter((s) => onRoutes.has(s));
  if (known.length) {
    const scores = keys.map((key) =>
      Math.max(0, ...pathsOf(key).map((p) => orderedOverlap(p.stops, known))),
    );
    const best = Math.max(...scores);
    if (best >= Math.min(2, known.length)) {
      candidates = keys.filter((_, i) => scores[i] === best);
    }
  }
  if (candidates.length < 2 || !destinationName) return candidates;

  const named = candidates.filter(
    (key) =>
      matchDestinationName(
        destinationName,
        unique(pathsOf(key).map((p) => p.dest)),
        getName,
        aliases,
      ) != null,
  );
  return named.length ? named : candidates;
}

/**
 * Live sources name a route by its public number. Re-files such entries of an
 * arrivals response under the route key(s) their trips belong to.
 */
export function assignRouteKeys(
  services,
  { stopId, servicesData, getName, aliases },
) {
  if (!services?.length || !servicesData) return services || [];
  const byNo = routeKeysByNo(servicesData);
  if (!byNo.size) return services;

  return services.flatMap((service) => {
    const no = String(service.no);
    if (servicesData[no] || !byNo.has(no)) return [service];
    const keys = byNo
      .get(no)
      .filter(
        (key) =>
          stopId == null ||
          getPaths(servicesData[key]).some((p) =>
            p.stops.includes(String(stopId)),
          ),
      );
    if (!keys.length) return [service];

    const trips = arrivalsOf(service);
    if (!trips.length) return keys.map((key) => ({ ...service, no: key }));

    const owned = new Map(keys.map((key) => [key, []]));
    trips.forEach((trip) => {
      pickRouteKeys(
        keys,
        {
          stops: trip.upcoming_stops,
          stopId,
          destinationName:
            trip.destination_code || service.destination || null,
        },
        servicesData,
        getName,
        aliases,
      ).forEach((key) => owned.get(key).push(trip));
    });

    return keys
      .filter((key) => owned.get(key).length)
      .map((key) => {
        const mine = owned.get(key);
        const entry = { ...service, no: key };
        ARRIVAL_KEYS.forEach((field, i) => {
          if (field in entry) entry[field] = mine[i] ?? null;
        });
        if (entry.arrivals) entry.arrivals = mine;
        return entry;
      });
  });
}

/**
 * The same for schedule files that still name routes by number alone: entries
 * are filed under the route key(s) serving their destination from `stopId`.
 */
export function assignScheduleKeys(
  scheduleData,
  { stopId, servicesData, getName, aliases },
) {
  const byNo = routeKeysByNo(servicesData);
  if (!scheduleData?.services || !byNo.size) return scheduleData;
  return {
    ...scheduleData,
    services: scheduleData.services.flatMap((entry) => {
      const no = String(entry.no);
      if (servicesData[no] || !byNo.has(no)) return [entry];
      const keys = byNo
        .get(no)
        .filter((key) =>
          getPaths(servicesData[key]).some((p) =>
            p.stops.includes(String(stopId)),
          ),
        );
      if (!keys.length) return [entry];
      return pickRouteKeys(
        keys,
        { stopId, destinationName: entry.destination },
        servicesData,
        getName,
        aliases,
      ).map((key) => ({ ...entry, no: key }));
    }),
  };
}

/**
 * Flattens an arrivals response into trips tagged with their direction:
 *   { ...trip, no, destination, destinationName, paths, stops }
 * `destination` is a local stop id when matched, else null with the feed's own
 * name in `destinationName`. Trips with neither are dropped and counted in
 * `unresolved`.
 */
export function resolveArrivals(
  services,
  { stopId, servicesData, getName, aliases },
) {
  const trips = [];
  let unresolved = 0;
  for (const service of assignRouteKeys(services, {
    stopId,
    servicesData,
    getName,
    aliases,
  })) {
    for (const trip of arrivalsOf(service)) {
      const stops = trip.upcoming_stops || [];
      // Scheduled trips carry stop ids; live ones a name (or an id).
      const feedName = trip.destination_code || service.destination || null;
      const match = matchTrip(
        servicesData?.[service.no],
        { stops, stopId, destinationName: feedName },
        getName,
        aliases,
      );
      const destinationName = match
        ? getName(match.dest) || match.dest
        : feedName && (getName(feedName) || feedName);
      if (!destinationName) {
        unresolved++;
        continue;
      }
      trips.push({
        ...trip,
        no: service.no,
        destination: match?.dest ?? null,
        destinationName,
        paths: match?.paths || [],
        stops,
      });
    }
  }
  return { trips, unresolved };
}

/** Copies an arrivals response, noting on each trip the paths it may follow
 * from `stopId`, for later tripServesStop() checks. */
export function tagArrivals(services, { stopId, servicesData, getName, aliases }) {
  return assignRouteKeys(services, {
    stopId,
    servicesData,
    getName,
    aliases,
  }).map((service) => {
    const tag = (trip) => {
      if (!trip) return trip;
      const stops = trip.upcoming_stops || [];
      const match = matchTrip(
        servicesData?.[service.no],
        {
          stops,
          stopId,
          destinationName: trip.destination_code || service.destination || null,
        },
        getName,
        aliases,
      );
      return {
        ...trip,
        direction: { stopId: String(stopId), stops, paths: match?.paths || [] },
      };
    };
    const tagged = { ...service };
    ARRIVAL_KEYS.forEach((key) => {
      if (tagged[key]) tagged[key] = tag(tagged[key]);
    });
    if (tagged.arrivals) tagged.arrivals = tagged.arrivals.map(tag);
    return tagged;
  });
}

/** Key under which trips of one route and destination are merged. */
export const directionKey = (no, destinationName) =>
  `${no}|${normalizeStopName(destinationName)}`;

/** Drops contradictory stop times from a trip listed in travel order: behind
 * the bus nothing may be later than the stop it is heading to, ahead of it
 * nothing earlier. */
export function consistentStopTimes(stopTimes, nowSec) {
  const ordered = stopTimes.filter((s) => s.arrivalTime != null);
  if (!ordered.length) return { stops: [], last: null, next: null };

  let lastPast = -1;
  ordered.forEach((s, i) => {
    if (s.arrivalTime <= nowSec) lastPast = i;
  });
  const anchor = Math.min(lastPast + 1, ordered.length - 1);
  const anchorTime = ordered[anchor].arrivalTime;

  const behind = [];
  let ceiling = anchorTime;
  for (let i = anchor - 1; i >= 0; i--) {
    if (ordered[i].arrivalTime <= ceiling && ordered[i].arrivalTime <= nowSec) {
      behind.unshift(ordered[i]);
      ceiling = ordered[i].arrivalTime;
    }
  }
  const ahead = [ordered[anchor]];
  let floor = anchorTime;
  for (let i = anchor + 1; i < ordered.length; i++) {
    if (ordered[i].arrivalTime >= floor) {
      ahead.push(ordered[i]);
      floor = ordered[i].arrivalTime;
    }
  }

  const passed = ordered[anchor].arrivalTime <= nowSec;
  return {
    stops: [...behind, ...ahead],
    last: passed ? ordered[anchor] : behind[behind.length - 1] || null,
    next: passed ? null : ordered[anchor],
  };
}
