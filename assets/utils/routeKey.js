/**
 * Route keys. services.min.json files each routes.txt row under its own key:
 * the public number, or "number@route_id" where several rows share a number
 * (see build_route_keys in data/utils.py). Keys identify routes (data, URLs);
 * only the number is shown and only the number goes to live-data endpoints.
 */
const SEPARATOR = '@';

export function routeNo(key) {
  const text = String(key ?? '');
  const at = text.lastIndexOf(SEPARATOR);
  return at > 0 ? text.slice(0, at) : text;
}

/** The route_id part of a key, or null for a plain number. */
export function routeIdOf(key) {
  const text = String(key ?? '');
  const at = text.lastIndexOf(SEPARATOR);
  return at > 0 ? text.slice(at + 1) : null;
}

/** number -> its keys, for the numbers that several rows share. */
export function routeKeysByNo(servicesData) {
  const result = new Map();
  Object.keys(servicesData || {})
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .forEach((key) => {
      if (routeIdOf(key) === null) return;
      const no = routeNo(key);
      if (!result.has(no)) result.set(no, []);
      result.get(no).push(key);
    });
  return result;
}
