import { h } from 'preact';
import { useState, useEffect, useMemo, useRef } from 'preact/hooks';
import getRoute from '../utils/getRoute';
import { getConfigForCity } from '../city-config';

import {
  loadCityData,
  loadScheduleData,
  computeDiagramData,
  computeStopsForRoutes,
} from './dataLoader';
import { buildStopPoiMap, renderDiagramSVG } from './DiagramSVG';
import MapPicker from './MapPicker';
import Controls, {
  DEFAULT_COUNT_MAJOR_ROUTES,
  DEFAULT_TARGET_MAJOR_STOPS,
} from './Controls';
import { StopSelector, RouteSelector } from './Selectors';
import EditorOverlay from './EditorOverlay';
import {
  EMPTY_OVERRIDES,
  decodeOverrides,
  encodeOverrides,
  removeStopFromEdits,
  updateMap,
} from './editOverrides';
import { isDepotTripSequence } from './algorithms';
import { getCurrentThemeValues, patchTheme, resetTheme } from './theme.mjs';

// ── URL param helpers ──────────────────────────────────────────────────────────

function readIntParam(name, min, max, fallback) {
  const v = parseInt(new URLSearchParams(location.search).get(name), 10);
  return !isNaN(v) && v >= min && v <= max ? v : fallback;
}

function getStopIdFromUrl() {
  const route = getRoute();
  const hashPath = (route.path || '').replace(/^\/+|\/+$/g, '');
  if (!hashPath) return '';

  // Supports both "#/city/stopId" and "#/stopId".
  const hashParts = hashPath.split('/').filter(Boolean);
  if (hashParts.length > 1) {
    return hashParts[hashParts.length - 1];
  }

  // Also support route-like patterns if provided.
  if (route.value) return String(route.value);
  return hashParts[0] || '';
}

function syncUrlParams(routes, stops, expert, includeDepotTrips) {
  const params = new URLSearchParams(location.search);
  params.set('routes', routes);
  params.set('stops', stops);
  if (expert) params.set('expert', '1');
  else params.delete('expert');
  if (includeDepotTrips) params.set('depot', '1');
  else params.delete('depot');
  history.replaceState(
    null,
    '',
    `${location.pathname}?${params}${location.hash}`,
  );
}

function syncDataParam(encoded) {
  const params = new URLSearchParams(location.search);
  if (encoded) params.set('d', encoded);
  else params.delete('d');
  history.replaceState(
    null,
    '',
    `${location.pathname}?${params}${location.hash}`,
  );
}

// ── Theme editor schema ────────────────────────────────────────────────────────

const THEME_SECTIONS = [
  {
    label: 'Canvas',
    settings: [
      { key: 'SVG_WIDTH', label: 'SVG Width', min: 300, max: 1200 },
      {
        key: 'SVG_ASPECT',
        label: 'Height / Width',
        min: 0.5,
        max: 3,
        step: 0.01,
      },
    ],
  },
  {
    label: 'Header',
    settings: [
      { key: 'HDR1_H', label: 'Header Height', min: 20, max: 200 },
      { key: 'HEADER_LOGO_X', label: 'Logo X', min: 0, max: 100 },
      { key: 'HEADER_LOGO_Y', label: 'Logo Y', min: 0, max: 100 },
      { key: 'HEADER_LOGO_W', label: 'Logo Width', min: 10, max: 120 },
      { key: 'HEADER_LOGO_H', label: 'Logo Height', min: 10, max: 120 },
      { key: 'HEADER_NAME_X', label: 'Name X', min: 10, max: 200 },
      { key: 'HDR_KN_Y', label: 'Kannada Name Y', min: 10, max: 100 },
      { key: 'HDR_KN_SIZE', label: 'Kannada Name Size', min: 10, max: 60 },
      { key: 'HDR_KN_EN_Y', label: 'Kannada EN Sub Y', min: 20, max: 120 },
      { key: 'HDR_KN_EN_SIZE', label: 'Kannada EN Sub Size', min: 6, max: 30 },
      {
        key: 'HDR_KN_TOWARDS_Y',
        label: 'Kannada Towards Y',
        min: 20,
        max: 120,
      },
      {
        key: 'HDR_KN_TOWARDS_SIZE',
        label: 'Kannada Towards Size',
        min: 8,
        max: 50,
      },
      { key: 'HDR_EN_Y', label: 'English Name Y', min: 10, max: 100 },
      { key: 'HDR_EN_SIZE', label: 'English Name Size', min: 10, max: 60 },
      {
        key: 'HDR_EN_TOWARDS_Y',
        label: 'English Towards Y',
        min: 20,
        max: 120,
      },
      {
        key: 'HDR_EN_TOWARDS_SIZE',
        label: 'English Towards Size',
        min: 8,
        max: 50,
      },
    ],
  },
  {
    label: 'Badges',
    settings: [
      { key: 'BADGE_H', label: 'Badge Height', min: 10, max: 80 },
      { key: 'BADGE_GAP_X', label: 'Badge Row Gap', min: 0, max: 30 },
      { key: 'BADGE_TOP_PAD', label: 'Badge Top Pad', min: 0, max: 50 },
      { key: 'BADGE_BOT_PAD', label: 'Badge Bottom Pad', min: 0, max: 50 },
      { key: 'BADGE_PADDING_H', label: 'Badge H Padding', min: 0, max: 40 },
      { key: 'BADGE_ROW_MARGIN', label: 'Badge Row Margin', min: 0, max: 40 },
      { key: 'BADGE_INNER_GAP', label: 'Badge Inner Gap', min: 0, max: 20 },
      { key: 'BADGE_ICON_TEXT_GAP', label: 'Icon→Text Gap', min: 0, max: 20 },
      {
        key: 'BADGE_CHAR_SCALE',
        label: 'Char Width Scale',
        min: 0.3,
        max: 1.5,
        step: 0.05,
      },
      { key: 'BUS_ICON_W', label: 'Bus Icon Width', min: 5, max: 40 },
      { key: 'BUS_ICON_H', label: 'Bus Icon Height', min: 5, max: 40 },
      { key: 'BADGE_FONT_SIZE', label: 'Badge Font Size', min: 8, max: 40 },
    ],
  },
  {
    label: 'Route Diagram',
    settings: [
      { key: 'DIAGRAM_TOP_PAD', label: 'Top Padding', min: 0, max: 150 },
      { key: 'CLUSTER_SPACING', label: 'Track Spacing', min: 12, max: 120 },
      {
        key: 'CLUSTER_LABEL_BAND',
        label: 'Track Label Band',
        min: 24,
        max: 200,
      },
      { key: 'BRANCH_CORNER_R', label: 'Branch Corner R', min: 0, max: 40 },
      {
        key: 'ROUTE_LINE_START_X',
        label: 'Route Line Start X',
        min: 50,
        max: 200,
      },
      {
        key: 'ROUTE_AREA_END_PCT',
        label: 'Route Area End %',
        min: 0.5,
        max: 1.0,
        step: 0.05,
      },
      {
        key: 'ROUTE_LINE_MIN_EXTEND',
        label: 'Line Min Extend',
        min: 0,
        max: 80,
      },
      { key: 'STOP_SPACING_MIN', label: 'Stop Spacing Min', min: 10, max: 100 },
      { key: 'STOP_SPACING_MAX', label: 'Stop Spacing Max', min: 10, max: 100 },
      { key: 'LABEL_AREA_END_X', label: 'Label Area End X', min: 50, max: 200 },
      { key: 'LABEL_GAP', label: 'Label Gap', min: 0, max: 20 },
      { key: 'LABEL_BOX_H', label: 'Label Box Height', min: 6, max: 40 },
      { key: 'LABEL_BOX_RX', label: 'Label Box Radius', min: 0, max: 10 },
      {
        key: 'LABEL_BOX_FONT_SIZE',
        label: 'Label Box Font Size',
        min: 6,
        max: 20,
      },
      {
        key: 'LABEL_BOX_CHAR_W',
        label: 'Label Box Char W',
        min: 3,
        max: 15,
        step: 0.5,
      },
      { key: 'LABEL_BOX_PAD', label: 'Label Box Pad', min: 0, max: 20 },
      { key: 'PILL_W_SMALL', label: 'Pill Width', min: 4, max: 30 },
      { key: 'PILL_OVERHANG', label: 'Pill Overhang', min: 0, max: 20 },
      { key: 'TERMINAL_RADIUS', label: 'Terminal Dot Radius', min: 1, max: 20 },
      { key: 'CURRENT_PILL_W', label: 'Current Pill Width', min: 4, max: 20 },
      { key: 'DIAGRAM_BOTTOM_PAD', label: 'Bottom Padding', min: 0, max: 150 },
    ],
  },
  {
    label: 'Stop Labels',
    settings: [
      { key: 'LABEL_ROT', label: 'Rotation (deg)', min: -90, max: 0 },
      { key: 'LABEL_FONT_SIZE', label: 'Font Size', min: 6, max: 20 },
      {
        key: 'LABEL_CHAR_WIDTH',
        label: 'Char Width',
        min: 2,
        max: 12,
        step: 0.5,
      },
      { key: 'LABEL_ROW_OFFSET', label: 'Row Offset', min: 5, max: 30 },
      { key: 'LABEL_ICON_GAP', label: 'Icon Gap', min: 0, max: 20 },
      { key: 'LABEL_MAX_LINE_CHARS', label: 'Max Line Chars', min: 5, max: 50 },
      { key: 'LABEL_HORIZ_GAP', label: 'Horiz Gap', min: 0, max: 30 },
      {
        key: 'LABEL_LINE_SPACING_EXTRA',
        label: 'Line Spacing Extra',
        min: 0,
        max: 20,
      },
      { key: 'LABEL_STACK_GAP', label: 'Label Stack Gap', min: 0, max: 12 },
      { key: 'LABEL_MAX_ROWS', label: 'Max Label Rows', min: 1, max: 12 },
      { key: 'LABEL_POI_ICON_SIZE', label: 'POI Icon Size', min: 4, max: 20 },
      { key: 'LABEL_POI_ICON_GAP', label: 'POI Icon Gap', min: 0, max: 12 },
    ],
  },
  {
    label: 'Info Panel',
    settings: [
      { key: 'INFO_PANEL_H', label: 'Panel Height', min: 80, max: 400 },
      { key: 'LEGEND_INNER_W', label: 'Legend Width', min: 40, max: 200 },
      { key: 'LEGEND_VERT_PAD', label: 'Legend Vert Pad', min: 0, max: 40 },
      { key: 'LEGEND_ICON_TOP', label: 'Legend Icon Top', min: 0, max: 20 },
      { key: 'LEGEND_ICON_SIZE', label: 'Legend Icon Size', min: 6, max: 30 },
      {
        key: 'LEGEND_ICON_TEXT_GAP',
        label: 'Legend Icon Gap',
        min: 0,
        max: 20,
      },
      {
        key: 'MAP_STOP_ICON_SIZE',
        label: 'Map Stop Icon Size',
        min: 4,
        max: 30,
      },
      { key: 'QR_MAX_SIZE', label: 'QR Max Size', min: 60, max: 300 },
      { key: 'QR_PAD', label: 'QR Padding', min: 0, max: 80 },
    ],
  },
];

const COLOR_KEYS = [
  'primary',
  'header1',
  'header2',
  'accent',
  'youAreHere',
  'orange',
  'white',
  'nearBlack',
  'muted',
  'labelMuted',
  'pillStroke',
  'border',
  'bgLight',
  'mapBg',
];

// ── Route helpers ──────────────────────────────────────────────────────────────

// Routes are addressed by id everywhere in the editor; the renderer needs the
// full objects, taken from the computed diagram where possible and rebuilt from
// city data for routes the user added by hand.
function buildRouteObjects(
  routeIds,
  diagramData,
  servicesData,
  { currentStopId, stopsData, includeDepotTrips = false } = {},
) {
  return routeIds
    .map((id) => {
      const inDiagram = diagramData.routes.find((r) => r.routeId === id);
      if (inDiagram) return inDiagram;
      const routeData = servicesData[id];
      if (!routeData) return null;
      const normId = String(currentStopId || '');
      let selected = null;
      for (const [destId, sequences] of Object.entries(routeData)) {
        if (destId === 'name') continue;
        const stopSequence = sequences.find(
          (seq) =>
            (!currentStopId || seq.some((sid) => String(sid) === normId)) &&
            (includeDepotTrips || !isDepotTripSequence(seq, stopsData)),
        );
        if (stopSequence) {
          selected = { destId, stopSequence };
          break;
        }
      }
      if (!selected) return null;
      const seq = selected.stopSequence.map(String);
      return {
        routeId: id,
        routeName: routeData.name,
        destinationStopId: selected.destId,
        stopSequence: selected.stopSequence,
        seqForGrouping: seq,
        tripCount: 0,
      };
    })
    .filter(Boolean);
}

// Every route that calls at the stop and isn't on the diagram already.
function routesServingStop(
  servicesData,
  stopsData,
  stopId,
  shownRouteIds,
  includeDepotTrips,
) {
  const shown = new Set(shownRouteIds);
  const numericId = parseInt(stopId, 10);
  return Object.keys(servicesData)
    .filter((id) => {
      if (shown.has(id)) return false;
      const routeData = servicesData[id];
      if (!routeData) return false;
      return Object.entries(routeData).some(
        ([key, seqs]) =>
          key !== 'name' &&
          seqs.some(
            (seq) =>
              (seq.includes(stopId) || seq.includes(numericId)) &&
              (includeDepotTrips || !isDepotTripSequence(seq, stopsData)),
          ),
      );
    })
    .map((id) => ({ routeId: id, routeName: servicesData[id]?.name }));
}

// ── Data table ─────────────────────────────────────────────────────────────────

// Contenteditable span that bypasses VDOM to avoid clobbering user edits.
// Supports vertical writing-mode (for rotated stop labels) or normal text.
function EditableText({ value, className, title, onChange }) {
  const ref = useRef(null);
  const isEditing = useRef(false);

  useEffect(() => {
    if (ref.current && !isEditing.current) {
      ref.current.textContent = value;
    }
  });

  return (
    <span
      ref={ref}
      class={className}
      title={title}
      contenteditable="true"
      onFocus={() => {
        isEditing.current = true;
      }}
      onBlur={(e) => {
        isEditing.current = false;
        const newVal = e.currentTarget.textContent.trim();
        if (newVal && newVal !== value) onChange(newVal);
        else if (!newVal) e.currentTarget.textContent = value;
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.currentTarget.blur();
        }
        if (e.key === 'Escape') {
          isEditing.current = false;
          e.currentTarget.textContent = value;
          e.currentTarget.blur();
        }
      }}
      onPaste={(e) => {
        e.preventDefault();
        const text = e.clipboardData.getData('text/plain').replace(/\n/g, ' ');
        const sel = window.getSelection();
        if (sel?.rangeCount) {
          sel.deleteFromDocument();
          sel.getRangeAt(0).insertNode(document.createTextNode(text));
          sel.collapseToEnd();
        }
      }}
    />
  );
}

// Controlled input with local state so the user can type freely; commits on blur.
function RouteNameInput({ routeId, value, onChange }) {
  const [local, setLocal] = useState(value);

  useEffect(() => {
    setLocal(value);
  }, [value]);

  return (
    <input
      type="text"
      class="data-table-route-name-input"
      value={local}
      onInput={(e) => setLocal(e.target.value)}
      onBlur={() => {
        const trimmed = local.trim();
        onChange(trimmed || routeId);
        if (!trimmed) setLocal(routeId);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.target.blur();
        if (e.key === 'Escape') {
          setLocal(value);
          e.target.blur();
        }
      }}
    />
  );
}

function TextOverrideInput({ value, onChange, className = '' }) {
  const [local, setLocal] = useState(value);
  useEffect(() => setLocal(value), [value]);
  return (
    <input
      type="text"
      class={className}
      value={local}
      onInput={(e) => setLocal(e.target.value)}
      onBlur={() => onChange(local.trim())}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') {
          setLocal(value);
          e.currentTarget.blur();
        }
      }}
    />
  );
}

function DataTable({
  diagramData,
  stopsData,
  servicesData,
  currentStopId,
  appliedRoutes,
  appliedStops,
  appliedCells,
  appliedNames,
  appliedRouteNames,
  includeDepotTrips,
  onDataChange,
}) {
  const [tableRoutes, setTableRoutes] = useState(
    () => appliedRoutes || diagramData.routes.map((r) => r.routeId),
  );
  const [tableStops, setTableStops] = useState(
    () => appliedStops || diagramData.orderedStops,
  );
  const [cellOverrides, setCellOverrides] = useState(
    () => appliedCells || new Map(),
  );
  const [nameOverrides, setNameOverrides] = useState(
    () => appliedNames || new Map(),
  );
  const [routeNameOverrides, setRouteNameOverrides] = useState(
    () => appliedRouteNames || new Map(),
  );
  const [showAddStop, setShowAddStop] = useState(false);
  const [showAddRoute, setShowAddRoute] = useState(false);
  const [insertIndex, setInsertIndex] = useState(() =>
    Math.max(1, (appliedStops || diagramData.orderedStops).length - 1),
  );

  useEffect(() => {
    setTableRoutes(appliedRoutes || diagramData.routes.map((r) => r.routeId));
    setTableStops(appliedStops || diagramData.orderedStops);
    setCellOverrides(appliedCells || new Map());
    setNameOverrides(appliedNames || new Map());
    setRouteNameOverrides(appliedRouteNames || new Map());
  }, [
    diagramData,
    appliedRoutes,
    appliedStops,
    appliedCells,
    appliedNames,
    appliedRouteNames,
  ]);

  useEffect(() => {
    setInsertIndex((index) => Math.min(index, tableStops.length));
  }, [tableStops.length]);

  // For each rendered route, build the set of stop IDs it visits (forward journey).
  // Routes added from city data (not in diagramData) use their first sequence.
  const routeStopSets = {};
  for (const routeId of tableRoutes) {
    const inDiagram = diagramData.routes.find((r) => r.routeId === routeId);
    if (inDiagram) {
      routeStopSets[routeId] = new Set(
        (inDiagram.seqForGrouping || inDiagram.stopSequence || []).map(String),
      );
    } else {
      routeStopSets[routeId] = new Set(
        (
          buildRouteObjects([routeId], diagramData, servicesData, {
            currentStopId,
            stopsData,
            includeDepotTrips,
          })[0]?.stopSequence || []
        ).map(String),
      );
    }
  }

  const isCellHit = (routeId, stopId) => {
    const key = `${routeId}:${stopId}`;
    if (cellOverrides.has(key)) return cellOverrides.get(key);
    return routeStopSets[routeId]?.has(stopId) ?? false;
  };

  const toggleCell = (routeId, stopId) => {
    const current = isCellHit(routeId, stopId);
    const original = routeStopSets[routeId]?.has(stopId) ?? false;
    const next = !current;
    setCellOverrides((prev) => {
      const m = new Map(prev);
      const key = `${routeId}:${stopId}`;
      if (next === original) m.delete(key);
      else m.set(key, next);
      return m;
    });
  };

  const removeRoute = (routeId) =>
    setTableRoutes((prev) => prev.filter((id) => id !== routeId));
  const moveRoute = (routeId, offset) =>
    setTableRoutes((prev) => {
      const from = prev.indexOf(routeId);
      const to = from + offset;
      if (from < 0 || to < 0 || to >= prev.length) return prev;
      const next = [...prev];
      [next[from], next[to]] = [next[to], next[from]];
      return next;
    });
  const removeStop = (stopId) =>
    setTableStops((prev) => prev.filter((id) => id !== stopId));

  const addStop = (stopId) => {
    if (!tableStops.includes(stopId)) {
      setTableStops((prev) => {
        const at = Math.max(0, Math.min(insertIndex, prev.length));
        return [...prev.slice(0, at), stopId, ...prev.slice(at)];
      });
      setInsertIndex((i) => i + 1);
    }
    setShowAddStop(false);
  };

  const addRoute = (routeId) => {
    if (tableRoutes.includes(routeId)) {
      setShowAddRoute(false);
      return;
    }

    // Auto-extract relevant stops from the new route
    const rd = servicesData[routeId];
    const currentId = String(currentStopId);
    const newRouteSeq = rd
      ? Object.entries(rd)
          .filter(([key]) => key !== 'name')
          .flatMap(([, seqs]) => seqs)
          .find(
            (seq) =>
              seq.some((sid) => String(sid) === currentId) &&
              (includeDepotTrips || !isDepotTripSequence(seq, stopsData)),
          )
          ?.map(String) || []
      : [];

    // Collect all stops visited by existing table routes
    const existingRouteStops = new Set();
    for (const rid of tableRoutes) {
      const set = routeStopSets[rid];
      if (set) set.forEach((s) => existingRouteStops.add(s));
    }

    const tableStopSet = new Set(tableStops);
    const stopsToAdd = [];

    for (const sid of newRouteSeq) {
      if (tableStopSet.has(sid)) continue;
      // Add stops shared with existing routes
      if (existingRouteStops.has(sid)) stopsToAdd.push(sid);
    }

    // Always add the terminal (last) stop
    const terminal = newRouteSeq[newRouteSeq.length - 1];
    if (
      terminal &&
      !tableStopSet.has(terminal) &&
      !stopsToAdd.includes(terminal)
    ) {
      stopsToAdd.push(terminal);
    }

    setTableRoutes((prev) => [...prev, routeId]);
    if (stopsToAdd.length > 0) {
      setTableStops((prev) => [
        ...prev,
        ...stopsToAdd.filter((s) => !prev.includes(s)),
      ]);
    }
    setShowAddRoute(false);
  };

  const handleApply = () =>
    onDataChange({
      routes: tableRoutes,
      stops: tableStops,
      cellOverrides,
      nameOverrides,
      routeNameOverrides,
    });

  const handleReset = () => {
    setTableRoutes(diagramData.routes.map((r) => r.routeId));
    setTableStops(diagramData.orderedStops);
    setCellOverrides(new Map());
    setNameOverrides(new Map());
    setRouteNameOverrides(new Map());
    onDataChange({
      routes: [],
      stops: [],
      cellOverrides: new Map(),
      nameOverrides: new Map(),
      routeNameOverrides: new Map(),
      reset: true,
    });
  };

  const displayStopName = (stopId) =>
    nameOverrides.get(stopId) ?? (stopsData[stopId]?.[2] || stopId);

  const displayRouteName = (routeId) =>
    routeNameOverrides.get(routeId) ?? routeId;

  const availableRoutes = routesServingStop(
    servicesData,
    stopsData,
    currentStopId,
    tableRoutes,
    includeDepotTrips,
  );

  return (
    <div class="data-table-wrapper">
      <div class="data-table-toolbar">
        <div class="data-table-add-wrapper">
          <button
            class="data-table-add-btn"
            onClick={() => setShowAddRoute((v) => !v)}
            disabled={availableRoutes.length === 0}
          >
            + Add Route
          </button>
          {showAddRoute && (
            <RouteSelector
              routes={availableRoutes}
              onSelect={addRoute}
              onClose={() => setShowAddRoute(false)}
            />
          )}
        </div>
        <div class="data-table-add-wrapper">
          <select
            class="data-table-insert-position"
            value={insertIndex}
            onChange={(e) => setInsertIndex(Number(e.target.value))}
            aria-label="Where to insert the stop"
          >
            {Array.from({ length: tableStops.length + 1 }, (_, index) => {
              const before = tableStops[index - 1];
              const after = tableStops[index];
              const label =
                index === 0
                  ? `Before ${displayStopName(after)}`
                  : index === tableStops.length
                    ? `After ${displayStopName(before)}`
                    : `Between ${displayStopName(before)} / ${displayStopName(after)}`;
              return (
                <option value={index} key={index}>
                  {label}
                </option>
              );
            })}
          </select>
          <button
            class="data-table-add-btn"
            onClick={() => setShowAddStop((v) => !v)}
          >
            + Insert Stop
          </button>
          {showAddStop && (
            <StopSelector
              stopsData={stopsData}
              onSelect={addStop}
              onClose={() => setShowAddStop(false)}
            />
          )}
        </div>
      </div>
      <div class="data-table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th class="data-table-corner" />
              <th class="data-table-route-hdr">Route</th>
              {tableStops.map((stopId) => (
                <th key={stopId} class="data-table-stop-hdr">
                  <button
                    class="data-table-rm"
                    onClick={() => removeStop(stopId)}
                    title={`Remove ${displayStopName(stopId)}`}
                  >
                    ×
                  </button>
                  <EditableText
                    value={displayStopName(stopId)}
                    className="data-table-stop-label"
                    title={`${stopsData[stopId]?.[2] || stopId} (${stopId}) — click to rename`}
                    onChange={(val) =>
                      setNameOverrides((m) => {
                        const n = new Map(m);
                        if (val === (stopsData[stopId]?.[2] || stopId))
                          n.delete(stopId);
                        else n.set(stopId, val);
                        return n;
                      })
                    }
                  />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {tableRoutes.map((routeId, routeIndex) => (
              <tr key={routeId}>
                <td class="data-table-rm-cell">
                  <button
                    class="data-table-rm"
                    onClick={() => removeRoute(routeId)}
                    title={`Remove route ${routeId}`}
                  >
                    ×
                  </button>
                </td>
                <td class="data-table-route-id">
                  <div class="data-table-route-order">
                    <div class="data-table-order-buttons">
                      <button
                        type="button"
                        onClick={() => moveRoute(routeId, -1)}
                        disabled={routeIndex === 0}
                        title="Move route up"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        onClick={() => moveRoute(routeId, 1)}
                        disabled={routeIndex === tableRoutes.length - 1}
                        title="Move route down"
                      >
                        ↓
                      </button>
                    </div>
                    <RouteNameInput
                      routeId={routeId}
                      value={displayRouteName(routeId)}
                      onChange={(val) =>
                        setRouteNameOverrides((m) => {
                          const n = new Map(m);
                          if (val === routeId) n.delete(routeId);
                          else n.set(routeId, val);
                          return n;
                        })
                      }
                    />
                  </div>
                </td>
                {tableStops.map((stopId) => {
                  const hit = isCellHit(routeId, stopId);
                  const original = routeStopSets[routeId]?.has(stopId) ?? false;
                  const forcedOn = hit && !original;
                  const forcedOff = !hit && original;
                  const cls = `data-table-cell${hit ? ' data-table-cell--hit' : ''}${forcedOn ? ' data-table-cell--forced-on' : ''}${forcedOff ? ' data-table-cell--forced-off' : ''}`;
                  return (
                    <td
                      key={stopId}
                      class={cls}
                      onClick={() => toggleCell(routeId, stopId)}
                      title={hit ? 'Click to remove' : 'Click to add'}
                    >
                      {hit ? '●' : forcedOff ? '○' : ''}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div class="data-table-actions">
        <button class="expert-apply-btn" onClick={handleApply}>
          Apply Changes
        </button>
        <button class="expert-reset-btn" onClick={handleReset}>
          Reset
        </button>
      </div>
    </div>
  );
}

// ── Expert panel ───────────────────────────────────────────────────────────────

function ExpertPanel({
  diagramData,
  stopsData,
  servicesData,
  currentStopId,
  appliedRoutes,
  appliedStops,
  appliedCells,
  appliedNames,
  appliedRouteNames,
  includeDepotTrips,
  towardsText,
  onIncludeDepotTripsChange,
  onTowardsTextChange,
  onThemeChange,
  onDataChange,
}) {
  const [vals, setVals] = useState(getCurrentThemeValues);

  const applyNumeric = (key, rawValue) => {
    const value = Number(rawValue);
    if (isNaN(value)) return;
    setVals((prev) => ({ ...prev, [key]: value }));
    patchTheme(key, value);
    onThemeChange();
  };

  const applyColor = (colorKey, value) => {
    setVals((prev) => ({ ...prev, C: { ...prev.C, [colorKey]: value } }));
    patchTheme('C', { [colorKey]: value });
    onThemeChange();
  };

  const applyFont = (key, value) => {
    setVals((prev) => ({ ...prev, [key]: value }));
    patchTheme(key, value);
    onThemeChange();
  };

  const handleReset = () => {
    resetTheme();
    setVals(getCurrentThemeValues());
    onThemeChange();
  };

  return (
    <div class="expert-panel">
      {/* Data override */}
      <div class="expert-data">
        <div class="expert-section-header">
          <span class="expert-section-title">Data Override</span>
        </div>
        <div class="expert-content-controls">
          <label class="expert-text-field">
            <span>Towards text</span>
            <TextOverrideInput
              value={towardsText}
              className="expert-content-input"
              onChange={onTowardsTextChange}
            />
          </label>
          <label class="expert-checkbox-field">
            <input
              type="checkbox"
              checked={includeDepotTrips}
              onChange={(e) =>
                onIncludeDepotTripsChange(e.currentTarget.checked)
              }
            />
            Include trips starting or ending at a depot
          </label>
        </div>
        <DataTable
          diagramData={diagramData}
          stopsData={stopsData}
          servicesData={servicesData}
          currentStopId={currentStopId}
          appliedRoutes={appliedRoutes}
          appliedStops={appliedStops}
          appliedCells={appliedCells}
          appliedNames={appliedNames}
          appliedRouteNames={appliedRouteNames}
          includeDepotTrips={includeDepotTrips}
          onDataChange={onDataChange}
        />
      </div>

      {/* Theme settings */}
      <div class="expert-theme">
        <div class="expert-section-header">
          <span class="expert-section-title">Theme Settings</span>
          <button class="expert-reset-btn" onClick={handleReset}>
            Reset
          </button>
        </div>

        {THEME_SECTIONS.map((section) => (
          <div class="expert-group" key={section.label}>
            <div class="expert-group-label">{section.label}</div>
            {section.settings.map(({ key, label, step, min, max }) => (
              <label class="expert-row" key={key}>
                <span class="expert-row-label">{label}</span>
                <input
                  type="number"
                  class="expert-row-input"
                  value={vals[key]}
                  min={min}
                  max={max}
                  step={step || 1}
                  onChange={(e) =>
                    setVals((prev) => ({ ...prev, [key]: e.target.value }))
                  }
                  onBlur={(e) => applyNumeric(key, e.target.value)}
                />
              </label>
            ))}
          </div>
        ))}

        <div class="expert-group">
          <div class="expert-group-label">Colors</div>
          {COLOR_KEYS.map((colorKey) => (
            <label class="expert-row" key={colorKey}>
              <span class="expert-row-label">{colorKey}</span>
              <input
                type="text"
                class="expert-row-input expert-color-input"
                value={vals.C[colorKey]}
                onChange={(e) =>
                  setVals((prev) => ({
                    ...prev,
                    C: { ...prev.C, [colorKey]: e.target.value },
                  }))
                }
                onBlur={(e) => applyColor(colorKey, e.target.value)}
              />
            </label>
          ))}
        </div>

        <div class="expert-group">
          <div class="expert-group-label">Typography</div>
          {['FONT', 'FONT_KN'].map((key) => (
            <label class="expert-row expert-row--wide" key={key}>
              <span class="expert-row-label">{key}</span>
              <input
                type="text"
                class="expert-row-input"
                value={vals[key]}
                onChange={(e) =>
                  setVals((prev) => ({ ...prev, [key]: e.target.value }))
                }
                onBlur={(e) => applyFont(key, e.target.value)}
              />
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}

// ── Main component ─────────────────────────────────────────────────────────────

export default function BusDiagram() {
  const [city, setCity] = useState(null);
  const [cityData, setCityData] = useState(null);

  const [stopId, setStopId] = useState(null);
  const [diagramData, setDiagramData] = useState(null);

  const [countMajorRoutes, setCountMajorRoutes] = useState(() =>
    readIntParam('routes', 1, 100, DEFAULT_COUNT_MAJOR_ROUTES),
  );
  const [targetMajorStops, setTargetMajorStops] = useState(() =>
    readIntParam('stops', 1, 50, DEFAULT_TARGET_MAJOR_STOPS),
  );
  const countRef = useRef(countMajorRoutes);
  const stopsRef = useRef(targetMajorStops);

  const [expertMode, setExpertMode] = useState(
    () => new URLSearchParams(location.search).get('expert') === '1',
  );
  const [editMode, setEditMode] = useState(false);
  const [includeDepotTrips, setIncludeDepotTrips] = useState(
    () => new URLSearchParams(location.search).get('depot') === '1',
  );
  const [themeRenderKey, setThemeRenderKey] = useState(0);
  const [overrides, setOverrides] = useState(EMPTY_OVERRIDES);
  const {
    routes: routeOverrides,
    stops: stopOverrides,
    cells: cellOverrides,
    names: nameOverrides,
    routeNames: routeNameOverrides,
    offsets: labelOffsets,
    tracks: trackOverrides,
    branches: branchOverrides,
    stopIcons: stopIconOverrides,
    towards: towardsTextOverride,
  } = overrides;
  const [svgRenderKey, setSvgRenderKey] = useState(0);
  const [showStopSelector, setShowStopSelector] = useState(false);
  const [showMapPicker, setShowMapPicker] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const svgNodeRef = useRef(null);
  const svgHostRef = useRef(null);

  useEffect(() => {
    countRef.current = countMajorRoutes;
    stopsRef.current = targetMajorStops;
  }, [countMajorRoutes, targetMajorStops]);

  // ── Override plumbing ────────────────────────────────────────────────────────

  const clearOverrides = () => setOverrides(EMPTY_OVERRIDES);

  // The single commit path for every edit, whoever made it: it stores the new
  // overrides and mirrors the whole set into the shareable `d` URL param.
  const applyOverrides = ({
    routes,
    stops,
    cells,
    names,
    routeNames,
    offsets,
    tracks,
    branches,
    stopIcons,
    towards,
    recomputeStops = false,
  }) => {
    const newRoutes = routes.length > 0 ? routes : null;
    let effectiveStops = stops.length > 0 ? stops : null;
    if (recomputeStops && newRoutes && cityData && stopId) {
      effectiveStops = computeStopsForRoutes(
        buildRouteObjects(newRoutes, diagramData, cityData.servicesData, {
          currentStopId: stopId,
          stopsData: cityData.stopsData,
          includeDepotTrips,
        }),
        stopId,
        cityData.rankingData,
        stopsRef.current,
      );
    }
    const next = {
      routes: newRoutes,
      stops: effectiveStops,
      cells: cells?.size ? cells : null,
      names: names?.size ? names : null,
      routeNames: routeNames?.size ? routeNames : null,
      offsets: offsets?.size ? offsets : null,
      tracks: tracks?.size ? tracks : null,
      branches: branches?.size ? branches : null,
      stopIcons: stopIcons?.size ? stopIcons : null,
      towards: towards ?? null,
    };
    setOverrides(next);
    syncDataParam(encodeOverrides(next));
  };

  // ── Sync URL params ──────────────────────────────────────────────────────────

  useEffect(() => {
    syncUrlParams(
      countMajorRoutes,
      targetMajorStops,
      expertMode,
      includeDepotTrips,
    );
  }, [countMajorRoutes, targetMajorStops, expertMode, includeDepotTrips]);

  // ── Load city data ───────────────────────────────────────────────────────────

  useEffect(() => {
    const currentCity = getRoute().city;
    setCity(currentCity);
    loadCityData(currentCity)
      .then(setCityData)
      .catch((err) => {
        setError(`Error loading data: ${err.message}`);
        setLoading(false);
      });
  }, []);

  // ── Handle stop selection from hash ─────────────────────────────────────────

  useEffect(() => {
    if (!cityData) return;

    const handleHashChange = async () => {
      setLoading(true);
      setError(null);
      setDiagramData(null);

      const resolvedStopId = getStopIdFromUrl();

      if (!resolvedStopId) {
        setShowMapPicker(true);
        setStopId(null);
        clearOverrides();
        syncDataParam(null);
        setLoading(false);
        return;
      }

      setShowMapPicker(false);

      if (!cityData.stopsData[resolvedStopId]) {
        setError(`Stop ${resolvedStopId} not found`);
        setLoading(false);
        return;
      }

      setStopId(resolvedStopId);
      const stopIDSuffix = getConfigForCity(city)?.disableStopID
        ? ''
        : ` (${resolvedStopId})`;
      document.title = `Transit Route Diagram — ${cityData.stopsData[resolvedStopId][2]}${stopIDSuffix}`;

      const scheduleData = await loadScheduleData(city, resolvedStopId);
      const result = computeDiagramData(
        resolvedStopId,
        cityData.servicesData,
        cityData.stopsData,
        cityData.rankingData,
        scheduleData,
        {
          targetMajorStops: stopsRef.current,
          countMajorRoutes: countRef.current,
          includeDepotTrips,
        },
      );

      if (!result) {
        setError(`No routes found for stop ${resolvedStopId}.`);
        setLoading(false);
        return;
      }

      // Read data overrides from URL param
      const dParam = new URLSearchParams(location.search).get('d');
      const urlOverrides = dParam ? decodeOverrides(dParam) : null;

      setDiagramData(result);
      setOverrides(urlOverrides || EMPTY_OVERRIDES);
      setLoading(false);
    };

    window.onhashchange = handleHashChange;
    handleHashChange();
  }, [cityData, includeDepotTrips]);

  // Recompute when controls change
  useEffect(() => {
    if (cityData && stopId) window.onhashchange?.();
  }, [countMajorRoutes, targetMajorStops]);

  // ── Render the D3 SVG whenever diagram data / overrides / theme changes ───────

  useEffect(() => {
    if (!svgHostRef.current || !diagramData || !cityData || !stopId || !city)
      return;
    let cancelled = false;

    const applyCell = (routes) => {
      if (!cellOverrides || cellOverrides.size === 0) return routes;
      return routes.map((route) => {
        const seq = (route.seqForGrouping || route.stopSequence || []).map(
          String,
        );
        const seqSet = new Set(seq);
        let changed = false;
        for (const [key, val] of cellOverrides) {
          const colon = key.indexOf(':');
          if (key.slice(0, colon) !== route.routeId) continue;
          const sid = key.slice(colon + 1);
          if (val && !seqSet.has(sid)) {
            seqSet.add(sid);
            changed = true;
          }
          if (!val && seqSet.has(sid)) {
            seqSet.delete(sid);
            changed = true;
          }
        }
        if (!changed) return route;
        const newSeq = seq.filter((s) => seqSet.has(s));
        for (const s of seqSet) {
          if (!seq.includes(s)) newSeq.push(s);
        }
        return { ...route, seqForGrouping: newSeq, stopSequence: newSeq };
      });
    };

    const baseRoutes =
      routeOverrides && routeOverrides.length > 0
        ? buildRouteObjects(
            routeOverrides,
            diagramData,
            cityData.servicesData,
            {
              currentStopId: stopId,
              stopsData: cityData.stopsData,
              includeDepotTrips,
            },
          )
        : diagramData.routes;
    const cellRoutes = applyCell(
      baseRoutes.length > 0 ? baseRoutes : diagramData.routes,
    );

    // A renamed route keeps its real name for tooltips; `displayId` is what the
    // badges and track chips print.
    const effectiveRoutes =
      routeNameOverrides?.size > 0
        ? cellRoutes.map((route) =>
            routeNameOverrides.has(route.routeId)
              ? { ...route, displayId: routeNameOverrides.get(route.routeId) }
              : route,
          )
        : cellRoutes;

    const effectiveStops =
      stopOverrides && stopOverrides.length > 0
        ? stopOverrides
        : diagramData.orderedStops;

    const effectiveStopsData =
      nameOverrides?.size > 0
        ? {
            ...cityData.stopsData,
            ...Object.fromEntries(
              [...nameOverrides.entries()].map(([id, name]) => {
                const d = cityData.stopsData[id];
                return [
                  id,
                  d ? [d[0], d[1], name, ...d.slice(3)] : [null, null, name],
                ];
              }),
            ),
          }
        : cityData.stopsData;

    renderDiagramSVG(svgHostRef.current, {
      stopId,
      stopsData: effectiveStopsData,
      routes: effectiveRoutes,
      orderedStops: effectiveStops,
      city,
      poisData: cityData?.poisData || [],
      railData: cityData?.railData,
      stopIconOverrides,
      trackOverrides,
      branchOverrides,
      labelOffsets,
      towardsText: towardsTextOverride,
      preserveRouteOrder: Boolean(routeOverrides?.length),
      interactive: true,
    }).then((node) => {
      if (cancelled) return;
      svgNodeRef.current = node;
      setSvgRenderKey((k) => k + 1);
    });

    return () => {
      cancelled = true;
    };
  }, [
    diagramData,
    stopId,
    city,
    cityData,
    themeRenderKey,
    routeOverrides,
    stopOverrides,
    cellOverrides,
    nameOverrides,
    routeNameOverrides,
    labelOffsets,
    trackOverrides,
    branchOverrides,
    stopIconOverrides,
    towardsTextOverride,
    includeDepotTrips,
  ]);

  // ── Handlers ─────────────────────────────────────────────────────────────────

  const handleStopSelect = (selectedStopId) => {
    setShowStopSelector(false);
    window.location.hash = `#/${city}/${selectedStopId}`;
  };

  const handleExportSvg = () => {
    const svg = svgNodeRef.current || svgHostRef.current?.querySelector('svg');
    if (!svg) return;
    const clean = cleanSvgForExport(svg);
    const xml = new XMLSerializer().serializeToString(clean);
    const blob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `stop-diagram-${stopId}.svg`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const cleanSvgForExport = (svg) => {
    // The editor's invisible drag targets have no business in an export.
    const clean = svg.cloneNode(true);
    clean.removeAttribute('class');
    clean.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clean.querySelectorAll('[data-edit-hit]').forEach((el) => el.remove());
    return clean;
  };

  const handleExportPng = async () => {
    const svg = svgNodeRef.current || svgHostRef.current?.querySelector('svg');
    if (!svg) return;
    await document.fonts?.ready;

    const clean = cleanSvgForExport(svg);
    const viewBox = clean.viewBox.baseVal;
    const width = viewBox.width || Number(clean.getAttribute('width'));
    const height = viewBox.height || Number(clean.getAttribute('height'));
    const scale = 2;
    const xml = new XMLSerializer().serializeToString(clean);
    const svgUrl = URL.createObjectURL(
      new Blob([xml], { type: 'image/svg+xml;charset=utf-8' }),
    );

    try {
      const image = new Image();
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = reject;
        image.src = svgUrl;
      });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((resolve) =>
        canvas.toBlob(resolve, 'image/png'),
      );
      if (!blob) return;
      const pngUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = pngUrl;
      a.download = `stop-diagram-${stopId}.png`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(pngUrl);
    } finally {
      URL.revokeObjectURL(svgUrl);
    }
  };

  const handleResetOverrides = () => {
    clearOverrides();
    syncDataParam(null);
    setCountMajorRoutes(DEFAULT_COUNT_MAJOR_ROUTES);
    setTargetMajorStops(DEFAULT_TARGET_MAJOR_STOPS);
    setIncludeDepotTrips(false);
    resetTheme();
    setThemeRenderKey((key) => key + 1);
  };

  // ── What the diagram is showing right now — the editor's starting point ──────

  const shownRouteIds =
    routeOverrides?.length > 0
      ? routeOverrides
      : diagramData?.routes.map((r) => r.routeId) || [];

  const shownRoutes =
    diagramData && cityData
      ? buildRouteObjects(shownRouteIds, diagramData, cityData.servicesData, {
          currentStopId: stopId,
          stopsData: cityData.stopsData,
          includeDepotTrips,
        }).map((route) =>
          routeNameOverrides?.has(route.routeId)
            ? { ...route, displayId: routeNameOverrides.get(route.routeId) }
            : route,
        )
      : [];

  // Scanning every service in the city is not free, so only redo it when the
  // set of routes on the diagram actually changes.
  const addableRoutes = useMemo(
    () =>
      cityData && stopId
        ? routesServingStop(
            cityData.servicesData,
            cityData.stopsData,
            stopId,
            shownRouteIds,
            includeDepotTrips,
          )
        : [],
    [cityData, stopId, includeDepotTrips, shownRouteIds.join(',')],
  );

  const detectedStopIcons = useMemo(
    () =>
      cityData
        ? buildStopPoiMap(cityData.stopsData, cityData.poisData || [])
        : {},
    [cityData],
  );

  const editState = {
    routes: shownRouteIds,
    stops:
      stopOverrides?.length > 0
        ? stopOverrides
        : diagramData?.orderedStops || [],
    cells: cellOverrides || new Map(),
    names: nameOverrides || new Map(),
    routeNames: routeNameOverrides || new Map(),
    offsets: labelOffsets || new Map(),
    tracks: trackOverrides || new Map(),
    branches: branchOverrides || new Map(),
    stopIcons: stopIconOverrides || new Map(),
    towards: towardsTextOverride,
  };
  const defaultTowardsText = (cityData?.stopsData[stopId]?.[3] || '')
    .replace(/^\(|\)$/g, '')
    .trim();
  const effectiveTowardsText = towardsTextOverride ?? defaultTowardsText;

  // ── Loading / error states ────────────────────────────────────────────────────

  if (loading && !diagramData) {
    return (
      <div class="diagram-loading">
        <p class="diagram-loading-text">Loading diagram…</p>
      </div>
    );
  }

  if (showMapPicker && cityData) {
    return (
      <MapPicker
        stopsData={cityData.stopsData}
        onStopSelect={handleStopSelect}
      />
    );
  }

  if (error) {
    return (
      <div class="diagram-error">
        <h2>Error</h2>
        <p>{error}</p>
      </div>
    );
  }

  // ── Main render ───────────────────────────────────────────────────────────────

  return (
    <div class="diagram-page">
      {/* Controls bar — HTML overlay above the SVG */}
      <div class="controls-bar">
        <div class="stop-selector-wrapper">
          <button
            class="stop-change-button"
            onClick={() => setShowStopSelector(!showStopSelector)}
            title="Change stop"
          >
            <span class="stop-tag">{stopId}</span>
            <span class="stop-change-label">
              {cityData?.stopsData[stopId]?.[2]}
            </span>
          </button>
          {showStopSelector && cityData && (
            <StopSelector
              stopsData={cityData.stopsData}
              onSelect={handleStopSelect}
              onClose={() => setShowStopSelector(false)}
            />
          )}
        </div>
        <Controls
          countMajorRoutes={countMajorRoutes}
          targetMajorStops={targetMajorStops}
          onCountMajorRoutesChange={setCountMajorRoutes}
          onTargetMajorStopsChange={setTargetMajorStops}
          onExportSvg={handleExportSvg}
          onExportPng={handleExportPng}
          editMode={editMode}
          onEditModeToggle={() => {
            setEditMode((mode) => {
              if (mode) setExpertMode(false);
              return !mode;
            });
          }}
          onResetOverrides={handleResetOverrides}
        />
      </div>

      {/* SVG host — D3 renders directly into this div, with the in-place
          editor layered on top of it */}
      <div class="diagram-stage">
        <div class="diagram-svg-host" ref={svgHostRef} />
        {editMode && diagramData && cityData && (
          <EditorOverlay
            hostRef={svgHostRef}
            renderKey={svgRenderKey}
            routes={shownRoutes}
            stops={editState.stops}
            stopsData={cityData.stopsData}
            detectedStopIcons={detectedStopIcons}
            stopIconOverrides={stopIconOverrides}
            currentStopId={stopId}
            labelOffsets={labelOffsets}
            branchOverrides={branchOverrides}
            availableRoutes={addableRoutes}
            onRenameTowards={(text) =>
              applyOverrides({
                ...editState,
                towards: text === defaultTowardsText ? null : text,
              })
            }
            onApplyStop={(id, name, iconOverride) => {
              const defaultName = cityData.stopsData[id]?.[2] || id;
              applyOverrides({
                ...editState,
                names: updateMap(editState.names, id, name, name === defaultName),
                stopIcons: updateMap(
                  editState.stopIcons,
                  id,
                  iconOverride,
                  !iconOverride,
                ),
              });
            }}
            onMoveLabel={(id, offset) =>
              applyOverrides({
                ...editState,
                offsets: updateMap(editState.offsets, id, offset),
              })
            }
            onApplyRoute={({
              routeId,
              label,
              trackKey,
              branchOverride,
            }) =>
              applyOverrides({
                ...editState,
                routeNames: updateMap(
                  editState.routeNames,
                  routeId,
                  label,
                  label === routeId,
                ),
                branches: updateMap(
                  editState.branches,
                  trackKey,
                  branchOverride,
                  !branchOverride,
                ),
              })
            }
            onRemoveRoute={(id) => {
              applyOverrides({
                ...editState,
                routes: editState.routes.filter((r) => r !== id),
                tracks: updateMap(editState.tracks, id, null, true),
                branches: updateMap(editState.branches, id, null, true),
                recomputeStops: true,
              });
            }}
            onMoveRouteToTrack={(id, trackKey) =>
              applyOverrides({
                ...editState,
                tracks: updateMap(editState.tracks, id, trackKey),
              })
            }
            onAddRoute={(id) =>
              applyOverrides({
                ...editState,
                routes: [...editState.routes, id],
                recomputeStops: true,
              })
            }
            onAddStop={(id, index) =>
              applyOverrides({
                ...editState,
                stops: [
                  ...editState.stops.slice(0, index),
                  id,
                  ...editState.stops.slice(index),
                ],
              })
            }
            onRemoveStop={(id) =>
              applyOverrides(removeStopFromEdits(editState, id))
            }
          />
        )}
      </div>

      {/* Expert mode stays at the bottom and is available only while editing. */}
      {editMode && diagramData && cityData && (
        <div class="diagram-edit-footer">
          <button
            class={`expert-toggle-button${expertMode ? ' expert-toggle-button--active' : ''}`}
            onClick={() => setExpertMode((mode) => !mode)}
            title={expertMode ? 'Hide expert mode' : 'Show expert mode'}
          >
            Expert Mode
          </button>
        </div>
      )}
      {editMode && expertMode && diagramData && cityData && (
        <ExpertPanel
          key={themeRenderKey}
          diagramData={diagramData}
          stopsData={cityData.stopsData}
          servicesData={cityData.servicesData}
          currentStopId={stopId}
          appliedRoutes={routeOverrides}
          appliedStops={stopOverrides}
          appliedCells={cellOverrides}
          appliedNames={nameOverrides}
          appliedRouteNames={routeNameOverrides}
          includeDepotTrips={includeDepotTrips}
          towardsText={effectiveTowardsText}
          onIncludeDepotTripsChange={setIncludeDepotTrips}
          onTowardsTextChange={(text) =>
            applyOverrides({
              ...editState,
              towards: text === defaultTowardsText ? null : text,
            })
          }
          onThemeChange={() => setThemeRenderKey((k) => k + 1)}
          onDataChange={({
            routes,
            stops,
            cellOverrides: co,
            nameOverrides: no,
            routeNameOverrides: rno,
            reset,
          }) =>
            applyOverrides({
              routes,
              stops,
              cells: co,
              names: no,
              routeNames: rno,
              offsets: reset ? new Map() : editState.offsets,
              tracks: reset ? new Map() : editState.tracks,
              branches: reset ? new Map() : editState.branches,
              stopIcons: reset ? new Map() : editState.stopIcons,
              towards: editState.towards,
              // The table owns its explicit stop ordering, including stops
              // inserted between two existing columns.
              recomputeStops: false,
            })
          }
        />
      )}
    </div>
  );
}
