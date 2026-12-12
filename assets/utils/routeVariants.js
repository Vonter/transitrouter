// A route can have more stop sequences than one stop list shows. These group
// them into "views" of one sequence, or an outbound and return pair.
import { orderedOverlap } from './direction';

// Opposite sides of a road often have separate stop ids and names.
const SAME_PLACE_METERS = 500;
const ON_LINE_METERS = 100;

const metersBetween = ([lng1, lat1], [lng2, lat2]) => {
  const x = (lng2 - lng1) * Math.cos(((lat1 + lat2) * Math.PI) / 360);
  return Math.hypot(x, lat2 - lat1) * 111320;
};

const nameOf = (stopsData, id) => stopsData[id]?.name || String(id);
const first = (path) => path[0];
const last = (path) => path[path.length - 1];

function samePlace(a, b, stopsData) {
  if (a === b) return true;
  const x = stopsData[a];
  const y = stopsData[b];
  if (!x || !y) return false;
  if (x.parentStopID && x.parentStopID === y.parentStopID) return true;
  if (x.name === y.name) return true;
  return metersBetween(x.coordinates, y.coordinates) <= SAME_PLACE_METERS;
}

const isLoop = (path, stopsData) =>
  samePlace(first(path), last(path), stopsData);

function isSameDirection(a, b, stopsData) {
  if (
    !samePlace(first(a), first(b), stopsData) ||
    !samePlace(last(a), last(b), stopsData)
  )
    return false;
  // Loops start and end together either way round; the stop order decides.
  if (!isLoop(a, stopsData)) return true;
  return orderedOverlap(a, b) > Math.min(a.length, b.length) / 2;
}

const isReturnOf = (a, b, stopsData) =>
  samePlace(first(a), last(b), stopsData) &&
  samePlace(last(a), first(b), stopsData) &&
  !isSameDirection(a, b, stopsData);

/** Pairs each sequence with the return sequence that mirrors it best. */
function groupPaths(paths, stopsData) {
  if (paths.length < 2) return [paths];
  if (paths.length === 2) {
    return isSameDirection(paths[0], paths[1], stopsData)
      ? [[paths[0]], [paths[1]]]
      : [paths];
  }
  const names = paths.map((p) => p.map((id) => nameOf(stopsData, id)));
  const pairs = [];
  paths.forEach((a, i) => {
    paths.forEach((b, j) => {
      if (j <= i || !isReturnOf(a, b, stopsData)) return;
      const mirrored = orderedOverlap(names[i], [...names[j]].reverse());
      pairs.push({ i, j, score: mirrored / Math.max(a.length, b.length) });
    });
  });
  pairs.sort((a, b) => b.score - a.score);

  const used = new Set();
  const groups = [];
  pairs.forEach(({ i, j }) => {
    if (used.has(i) || used.has(j)) return;
    used.add(i).add(j);
    groups.push([paths[i], paths[j]]);
  });
  paths.forEach((p, i) => {
    if (!used.has(i)) groups.push([p]);
  });
  const size = (group) => Math.max(...group.map((p) => p.length));
  return groups.sort((a, b) => size(b) - size(a) || b.length - a.length);
}

function labelViews(groups, stopsData) {
  const bases = groups.map((group) => {
    const path = group.reduce((a, b) => (b.length > a.length ? b : a));
    const from = nameOf(stopsData, first(path));
    const to = nameOf(stopsData, last(path));
    if (from === to) return `${from} ⟲`;
    return `${from} ${group.length > 1 ? '⇄' : '→'} ${to}`;
  });
  const stopNames = groups.map(
    (group) => new Set(group.flat().map((id) => nameOf(stopsData, id))),
  );

  const labels = groups.map((group, i) => {
    const count = group.map((p) => p.length).join('/');
    const twins = bases.flatMap((b, j) =>
      b === bases[i] && j !== i ? [j] : [],
    );
    let detail = '';
    if (twins.length) {
      // Name a stop that sets this view apart from those with the same ends.
      const middle = (list) => list[Math.floor(list.length / 2)];
      const only = [...stopNames[i]].filter((n) =>
        twins.every((j) => !stopNames[j].has(n)),
      );
      const skipped = [...stopNames[twins[0]]].filter(
        (n) => !stopNames[i].has(n),
      );
      if (only.length) detail = ` · via ${middle(only)}`;
      else if (skipped.length) detail = ` · skips ${middle(skipped)}`;
    }
    return `${bases[i]}${detail} · ${count} stops`;
  });

  return labels.map((label, i) =>
    labels.indexOf(label) === labels.lastIndexOf(label)
      ? label
      : `${label} (${labels.slice(0, i + 1).filter((l) => l === label).length})`,
  );
}

const viewsCache = new WeakMap();

/** `[{ paths, label }]` for a route's stop sequences, longest first. */
export function getRouteViews(routes, stopsData) {
  if (!routes?.length) return [];
  const cached = viewsCache.get(routes);
  if (cached) return cached;
  const paths = routes.filter((p) => p?.length);
  const groups = groupPaths(paths, stopsData);
  const labels = groups.length > 1 ? labelViews(groups, stopsData) : [];
  const views = groups.map((group, i) => ({
    paths: group,
    label: labels[i] || '',
  }));
  viewsCache.set(routes, views);
  return views;
}

function metersToSegment(p, a, b) {
  const scale = Math.cos((p[1] * Math.PI) / 180);
  const ax = (a[0] - p[0]) * scale;
  const ay = a[1] - p[1];
  const dx = (b[0] - a[0]) * scale;
  const dy = b[1] - a[1];
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy) * 111320;
}

const isNearLine = (point, line) =>
  line.some(
    (b, i) => i && metersToSegment(point, line[i - 1], b) <= ON_LINE_METERS,
  );

/** The map lines (arrays of [lng, lat]) that follow the given stop sequences.
 * Lines aren't tied to sequences in the data, so they are matched by shape;
 * all of them are returned when any sequence has no convincing match. */
export function linesForPaths(paths, lines, stopsData) {
  if (lines.length < 2) return lines;
  const chosen = new Set();
  for (const path of paths) {
    const points = path.map((id) => stopsData[id]?.coordinates).filter(Boolean);
    if (!points.length) return lines;
    const scored = lines.map((line) => {
      const covered =
        points.filter((p) => isNearLine(p, line)).length / points.length;
      // A longer line covers a short sequence too: prefer matching ends,
      // which also separates the two directions along one road.
      const endGap =
        metersBetween(points[0], line[0]) +
        metersBetween(last(points), last(line));
      return {
        line,
        covered,
        score: covered - Math.min(endGap, 20000) / 20000,
      };
    });
    const best = scored.reduce((a, b) => (b.score > a.score ? b : a));
    if (best.covered < 0.6) return lines;
    chosen.add(best.line);
  }
  return [...chosen];
}
