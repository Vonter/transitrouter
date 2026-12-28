import { getConfigForCity } from '../city-config';
import fetchCache from './fetchCache';
import getRoute from './getRoute';

const CACHE_TIME = 24 * 60; // 1 day

// Pages whose URL holds stop IDs. The arrivals page parses as 'home'.
const STOP_PAGES = ['home', 'stop', 'between'];

// A 5-digit stop ID, optionally with a platform ("20623_PF1"), standing alone
// ("/33061", "33061-20558") or prefixed with its city ("blr^33061").
const LEGACY_STOP_ID =
  /(?:([a-z]+)(?:\^|%5E)|[#/~,-])(\d{5}(?:_[\w.]+)?)(?=[/~,-]|$)/gi;

const getLegacyCities = () => {
  const { city, page } = getRoute();
  if (!STOP_PAGES.includes(page)) return [];
  const cities = Array.from(
    location.hash.matchAll(LEGACY_STOP_ID),
    ([, prefixCity]) => prefixCity?.toLowerCase() ?? city,
  );
  return [...new Set(cities)].filter(
    (code) => getConfigForCity(code)?.legacyStopIDs,
  );
};

export const isLegacyStopLink = () => getLegacyCities().length > 0;

/**
 * Rewrites retired stop IDs in the URL to their current ones, in place.
 * @returns {Promise<boolean>} false if the user navigated away meanwhile
 */
export const upgradeLegacyStopLink = async () => {
  const { hash } = location;
  const { city } = getRoute();
  const currentIDs = Object.fromEntries(
    await Promise.all(
      getLegacyCities().map(async (code) => [
        code,
        await fetchCache(
          `/data/${code}/legacy-stops.min.json`,
          CACHE_TIME,
        ).catch(() => ({})),
      ]),
    ),
  );
  if (location.hash !== hash) return false;

  const upgraded = hash.replace(LEGACY_STOP_ID, (match, prefixCity, id) => {
    const currentID = currentIDs[prefixCity?.toLowerCase() ?? city]?.[id];
    if (!currentID) return match;
    return match.slice(0, -id.length) + currentID;
  });
  if (upgraded !== hash) history.replaceState(history.state, '', upgraded);
  return true;
};
