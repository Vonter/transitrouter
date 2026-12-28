import { CupertinoPane } from 'cupertino-pane';
import { rafThrottle } from './mapOptimizations';

// Mirrors the BREAKPOINT()/supportsTouch gate in app.js — panes only ever
// run on touch + mobile-width; desktop keeps the CSS floating-card behavior.
export const paneAppliesHere = (supportsTouch, breakpoint) =>
  supportsTouch && !breakpoint();

// Shortest list worth resting at. Half the screen is less than the sheet's
// own header on a short (landscape) viewport, which would otherwise leave a
// sheet with no list in it at all.
const MIN_LIST_HEIGHT = 96;

// app.css resolves env(safe-area-inset-bottom) into this property.
const safeAreaBottom = () =>
  parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue('--safe-bottom'),
  ) || 0;

// Content-aware breaks: half the screen (or shorter, if the content is), and
// a "top" break to drag up to only if the content needs more than that,
// capped just short of fullscreen.
//
// destroy() leaves behind the inline `height` it force-set on the
// `[overflow-y]` region, so measuring without resetting it first reads that
// stale height back as the new content's natural size — permanently wrong,
// since every rebuild inherits it.
//
// At `height: auto` the region is as tall as its content, which clamps its
// scrollTop to 0 — restored afterwards, or every content change in an open
// sheet (a "Show more" toggle, an ETA ticking over) would jump the list back
// to the top.
//
// `tall` opens the sheet to its full height whatever the content — see
// holdPaneTall.
function computeBreaks(el, { tall = false } = {}) {
  const scrollEl = el.querySelector('[overflow-y]');
  const prevHeight = scrollEl?.style.height;
  const prevScrollTop = scrollEl?.scrollTop;
  if (scrollEl) scrollEl.style.height = 'auto';
  const naturalHeight = el.scrollHeight;
  // Everything above the scroll region: handle, header, filter row.
  const chromeHeight = scrollEl
    ? scrollEl.getBoundingClientRect().top - el.getBoundingClientRect().top
    : 0;
  if (scrollEl) {
    scrollEl.style.height = prevHeight || '';
    scrollEl.scrollTop = prevScrollTop;
  }

  const vh = window.innerHeight;
  const maxTop = Math.round(vh * 0.9);
  const contentHeight = tall ? maxTop : naturalHeight;
  const middleHeight = Math.min(
    contentHeight,
    maxTop,
    Math.max(Math.round(vh * 0.5), chromeHeight + MIN_LIST_HEIGHT),
  );
  const topHeight = Math.min(contentHeight, maxTop);

  // "bottom" is a real resting peek (handle+header only) rather than a
  // 0-height dismiss threshold — the footer and scrollable body hide
  // themselves from there (see onBreakChange in app.js and the .pane's own
  // overflow:hidden, which clips the rest of the content out of view once
  // the sheet is this short). Dismissal is dragging *past* this break, or a
  // flick — see installDismissGestures — not merely resting here.
  const handle = el.querySelector('.popover-handle');
  const header = el.querySelector('header');
  const peekHeight =
    (handle?.offsetHeight || 0) + (header?.offsetHeight || 0) + safeAreaBottom();

  return {
    top: { enabled: topHeight > middleHeight + 4, height: topHeight },
    middle: { enabled: true, height: middleHeight },
    bottom: { enabled: true, height: Math.min(peekHeight, middleHeight) },
  };
}

// Search's breaks are fixed proportions of the viewport, not measured from
// content — its list length varies with every keystroke, and unlike
// stop/service/between/location it's never auto-sized: callers drive its
// break explicitly (focus → top, keyboard dismiss → middle, map tap →
// bottom — see app.js), so there's nothing to measure against in the first
// place. "bottom" here is a resting/collapsed state, not a dismiss
// threshold (search has no drag gestures at all) — it is
// meant to always stay at least partly visible (the input bar itself)
// whenever no other popover has taken it over, so its "bottom" is a small
// peek, not fully off-screen the way stop/service/between/location's is.
export function computeSearchBreaks(el) {
  const vh = window.innerHeight;
  // .popover-search's own min-height (see app.css) — showing at least this
  // much keeps the input bar itself on screen and tappable at "bottom".
  const peekHeight = 60 + safeAreaBottom();
  return {
    top: { enabled: true, height: Math.max(0, Math.floor(vh * 0.8)) },
    middle: { enabled: true, height: Math.round(vh * 0.45) },
    bottom: { enabled: true, height: peekHeight },
  };
}

// Height of everything after the scroll region (our `.popover-footer`, with
// the Arrivals/passing-routes button). cupertino's setOverflowHeight()
// assumes nothing follows it, and would push the footer past the pane's own
// clipped height — it takes this back as an offset.
function trailingHeight(scrollEl) {
  let total = 0;
  for (let sib = scrollEl?.nextElementSibling; sib; sib = sib.nextElementSibling) {
    total += sib.offsetHeight;
  }
  return total;
}

// Break *heights* live in settings.breaks; breakpoints.breaks holds the
// derived translateY values instead.
const breakHeight = (pane, name) => pane?.settings?.breaks?.[name]?.height;
// currentBreak() is null while a move is in flight (the library updates it
// only once the transition lands); prevBreakpoint is already the destination.
const restingBreak = (pane) =>
  pane.currentBreak() || pane.breakpoints.prevBreakpoint || 'middle';
const tallestBreak = (pane) =>
  Object.values(pane?.settings?.breaks || {}).reduce(
    (max, b) => (b?.enabled ? Math.max(max, b.height || 0) : max),
    0,
  );

// cupertino sizes the scroll region to the *top* break, assuming content only
// scrolls fully expanded (its `topperOverflow` default, which we turn off so
// lists stay scrollable at every break). At any shorter break that leaves the
// region's last (top - current) pixels below the screen edge: unreachable
// however far you scroll, and not scrollable at all when the content is
// shorter than that inflated height. Size it to the break on screen instead.
//
// `height` defaults to the current break; callers pass the tallest one to
// pre-grow the region for a move that may end taller (see expandOverflow).
function sizeOverflow(pane, el, height) {
  // present()/setBreakpoints() continuations can land after a rapid switch
  // already destroyed this pane (syncMobilePane rebuilds on every content
  // change), leaving overflowEl unset.
  if (!pane?.overflowEl) return;
  const trailing = trailingHeight(el.querySelector('[overflow-y]'));
  // The library call still sizes `.pane` itself — correctly, to the top
  // break, since the sheet's background has to cover the whole drag range.
  pane.setOverflowHeight?.(trailing);
  const visible = height ?? breakHeight(pane, restingBreak(pane));
  if (visible == null) return;
  const { style, offsetTop } = pane.overflowEl;
  style.height = `${Math.max(0, visible - offsetTop - trailing)}px`;
}

// Grow to the tallest break for the duration of a drag or move: going up, the
// area being revealed is already filled; going down, the surplus is clipped
// by `.pane`'s own overflow:hidden.
const expandOverflow = (pane, el) =>
  sizeOverflow(pane, el, tallestBreak(pane) || undefined);

// Resizes a live pane in place — the shared body of both watchers below.
// Skipped when the breaks come back unchanged: live arrivals refresh on a timer
// but rarely change the sheet's height, and re-applying identical breaks still
// costs a 300ms reposition.
//
// setBreakpoints() re-sizes the scroll region to the top break, which clamps
// its scrollTop whenever the content is short of filling that. Sizing to the
// taller of the two breaks the move spans (enough to fill whatever the move
// reveals) and putting the scroll position back keeps the list where the
// reader left it.
function reapplyBreaks(paneRef, el) {
  const pane = paneRef.current;
  if (!pane?.isPanePresented?.()) return;
  const breaks = pane._computeBreaksFn(el, { tall: pane._tall });
  const breaksKey = JSON.stringify(breaks);
  if (breaksKey === pane._breaksKey) return;
  pane._breaksKey = breaksKey;
  // The library rebuilds from this copy on every window resize. It is only
  // written at present() time, so left alone any resize restores the heights
  // the sheet had before its content loaded.
  pane.breakpoints.lockedBreakpoints = breaksKey;

  const fromBreak = restingBreak(pane);
  const fromHeight = breakHeight(pane, fromBreak) || 0;
  const scrollEl = el.querySelector('[overflow-y]');
  const scrollTop = scrollEl?.scrollTop;
  pane.setBreakpoints(breaks).then(() => {
    if (paneRef.current !== pane) return; // superseded/destroyed meanwhile
    const targetBreak = breaks[fromBreak]?.enabled ? fromBreak : 'middle';
    sizeOverflow(pane, el, Math.max(fromHeight, breaks[targetBreak].height));
    if (scrollEl) scrollEl.scrollTop = scrollTop;
    // A pane already resting at a break doesn't follow its own new numbers —
    // its reveal is governed by transform, not height. onTransitionEnd sizes
    // the scroll region once the move lands.
    pane.moveToBreak(targetBreak);
  });
}

// cupertino's keyboard handling has to go. fixBodyKeyboardResize() rewrites the
// document's `<meta name=viewport>` (plus html overflow / body min-height),
// relayouting the whole page — map canvas included — and firing another resize
// that re-enters the same path. destroyResets() calls it on every teardown, so
// it ran on ordinary sheet transitions too. onKeyboardShow/WillHide also move
// the sheet to heights of their own, fighting the breaks app.js drives from
// visualViewport. Nothing opts out (KeyboardEvents is a core class, not one of
// the optional `modules`), so blank the methods per instance.
function disableLibraryKeyboardHandling(pane) {
  const keyboard = pane?.keyboardEvents;
  if (!keyboard) return;
  keyboard.fixBodyKeyboardResize = () => {};
  keyboard.handleKeyboardFromResize = () => false; // false = carry on as a plain resize
  keyboard.onKeyboardShow = () => {};
  keyboard.onKeyboardWillHide = () => {};
}

// destroy() hands the element back still wearing cupertino's styles: display,
// an opacity transition, overflowX, and a forced height on `[overflow-y]`. The
// next present() overwrites them, so they only matter on the way out to desktop
// — where they'd override the floating-card CSS and leave it invisible and
// unanimated.
function releaseToCSS(el) {
  if (!el) return;
  el.style.visibility = '';
  el.style.transition = '';
  el.style.overflowX = '';
  const scrollEl = el.querySelector('[overflow-y]');
  if (scrollEl) {
    scrollEl.style.height = '';
    scrollEl.style.overflowX = '';
    scrollEl.style.overscrollBehavior = '';
  }
}

// Release speed (px/ms, positive = downwards) over the last moments of a drag.
// A finger that stopped before lifting reads as 0.
const FLICK_WINDOW_MS = 100;
const FLICK_VELOCITY = 0.5;
const DISMISS_OVERDRAG = 16;
function releaseVelocity(steps) {
  const now = Date.now();
  const recent = steps.filter(({ time }) => now - time <= FLICK_WINDOW_MS);
  if (recent.length < 2) return 0;
  const first = recent[0];
  const last = recent[recent.length - 1];
  return (last.posY - first.posY) / Math.max(1, now - first.time);
}

// Down-drags dismiss when flicked, or when pulled past the "bottom" peek.
//
// The library's own flick test compares only the last two touchmove steps, in
// pixels, so it depends on the screen's touch sampling rate; and its close
// flags are all-or-nothing — `bottomClose` would destroy the sheet for merely
// resting at the peek, `fastSwipeClose` closes a fully open sheet outright
// instead of stepping it down to "middle". touchEnd calls fastSwipeNext()
// before it reads either flag, which makes this the place to decide them per
// gesture.
function installDismissGestures(pane) {
  const { events, breakpoints, settings } = pane;
  events.swipeNextSensivity = 0; // direction only; speed is judged here
  events.fastSwipeNext = () => {
    const velocity = releaseVelocity(events.steps);
    const y = pane.getPanelTransformY();
    const { top, middle, bottom } = breakpoints.breaks;
    const from = breakpoints.currentBreakpoint;
    const flickedDown = velocity >= FLICK_VELOCITY;
    settings.fastSwipeClose = from !== top || y > middle;
    settings.bottomClose =
      y > bottom + DISMISS_OVERDRAG || (flickedDown && from === bottom);
    return Math.abs(velocity) >= FLICK_VELOCITY;
  };
}

// `paneOptions` (passed through from syncMobilePane's caller) lets a
// popover override the handful of things search needs different from
// stop/service/between/location's defaults — see the search wiring in
// app.js for the one place that does.
function buildPane(el, onDismiss, paneOptions = {}) {
  const {
    // cupertino-pane resolves `dragBy` selectors with a plain, unscoped
    // `document.querySelector` — every popover shares the `.popover-handle`
    // class, so an unqualified selector here would grab whichever popover's
    // handle happens to appear first in the DOM instead of this one's own.
    // Scoping by this element's id keeps each pane wired to its own handle.
    //
    // Includes `header` alongside the handle: the handle bar alone is a
    // small target (~13px tall), and a drag starting a few pixels off it
    // was landing on plain, undraggable content — with no `touch-action`
    // override there, the browser's own default touch handling (page
    // scroll / pull-to-refresh) won racing against cupertino's touchstart
    // listener, instead of the sheet actually grabbing the gesture. cupertino
    // already excludes real form controls (button/input/select/etc — see
    // isFormElement() in its Events class) from starting a drag even when
    // they're inside a dragBy target, so buttons/links in the header stay
    // tappable normally.
    //
    // Pass `dragHandleSelector: null` (or `[]`) to disable drag entirely —
    // search has neither a .popover-handle nor a header worth dragging by.
    dragHandleSelector = el.id
      ? [`#${el.id} .popover-handle`, `#${el.id} header`]
      : ['.popover-handle', 'header'],
    computeBreaksFn = computeBreaks,
    initialBreak = 'middle',
    // Fires with the pane's new resting break name whenever a drag or
    // moveToBreak() settles — lets the caller react to "resting at bottom"
    // (e.g. hide a floating footer that lives outside the pane's own
    // clipped content) without this module knowing anything about that
    // caller-specific UI.
    onBreakChange,
    // Stacking order for this pane's wrapper. Without it the order is DOM
    // insertion order, which reverses between the two directions of a
    // handoff, putting the sheet meant to be underneath on top on the way
    // back.
    zIndex,
  } = paneOptions;
  const dragBySelectors = dragHandleSelector
    ? (Array.isArray(dragHandleSelector) ? dragHandleSelector : [dragHandleSelector])
    : [];

  const breaks = computeBreaksFn(el);

  const pane = new CupertinoPane(el, {
    // Not el.parentElement directly: that's a React-managed DOM node, and
    // cupertino inserts its wrapper as a plain child of whatever
    // parentElement is, entirely outside React's virtual DOM. If that
    // specific parent ever re-renders for an unrelated reason (e.g.
    // between's async route results arriving), React reconciles its own
    // children against a wrapper it has no record of creating and can
    // remove it as collateral damage — document.body is never reconciled
    // by this app's component tree, so it can't be touched by a render.
    // destroy() restores el into *this* same parentElement afterward
    // though, which would leave it under body instead of back in React's
    // tree — returnHome() below corrects that.
    parentElement: document.body,
    backdrop: false,
    showDraggable: false,
    // cupertino's own `.pane` wrapper ships an opaque white background —
    // our content div supplies its own translucent/blurred background, so
    // that opaque layer sits behind it and defeats the blur. Tagged here so
    // app.css can neutralize it (see `.popover-pane-wrapper .pane`).
    cssClass: 'popover-pane-wrapper',
    dragBy: dragBySelectors,
    buttonDestroy: false,
    // cupertino-pane's default only allows the content to scroll once
    // fully expanded to the "top" break — since we start at "middle" and
    // may not even have a "top" break for short content, the list needs to
    // stay scrollable regardless of which break it's resting at.
    topperOverflow: false,
    initialBreak,
    breaks,
    events: {
      onDidDismiss: () => pane._onDismiss?.(),
      // present() builds the wrapper: `rendered` is the first point it
      // exists and the last before the transition, so stacking is settled
      // before anything paints.
      rendered: () => {
        if (zIndex != null && pane.wrapperEl) pane.wrapperEl.style.zIndex = zIndex;
      },
      // A drag can end at any break, so size for the tallest throughout or
      // dragging up reveals a blank strip. Not on onDragStart: that fires for
      // a plain tap too, which ends without the transition that shrinks the
      // region back and would strand the list's last rows off screen.
      onDrag: () => {
        if (pane._dragging) return;
        pane._dragging = true;
        expandOverflow(pane, el);
      },
      // Some drags also end without a transition, so onTransitionEnd alone
      // isn't enough.
      onDragEnd: () => {
        if (!pane._dragging) return;
        pane._dragging = false;
        setTimeout(() => {
          if (pane.rendered && !pane._dragging) sizeOverflow(pane, el);
        }, TRANSITION_TIMEOUT_MS);
      },
      // The library's resize handling lands here having just re-sized the
      // scroll region to the top break.
      buildBreakpointsCompleted: () => {
        if (pane.rendered) sizeOverflow(pane, el);
      },
      // cupertino's own moveToBreak() only updates the bookkeeping
      // currentBreak() reads *after* this same transitionend-driven
      // promise resolves — so reading it synchronously from here (fired
      // from inside that same event, before the promise's continuation
      // runs) sees the *previous* break, one step behind, whenever this
      // was reached via moveToBreak() (a real drag updates that
      // bookkeeping earlier, before its own transition even starts, so
      // it isn't affected — only our own programmatic moves are). Defer
      // to a macrotask so the read happens after any pending microtasks,
      // moveToBreak's continuation included.
      onTransitionEnd: () =>
        setTimeout(() => {
          if (!pane.isPanePresented?.()) return; // this was the dismiss transition
          sizeOverflow(pane, el);
          onBreakChange?.(pane.currentBreak());
        }, 0),
    },
  });
  disableLibraryKeyboardHandling(pane);
  installDismissGestures(pane);
  pane._onDismiss = onDismiss;
  // Stashed so a later resize (see watchMobilePaneResize) can recompute
  // breaks with the same function this pane was actually built with —
  // search uses computeSearchBreaks, everything else computeBreaks.
  pane._computeBreaksFn = computeBreaksFn;
  pane._breaksKey = JSON.stringify(breaks);
  return pane;
}

// The library's transitions last 300ms and resolve off `transitionend`, which
// never arrives if the element is detached or the page is hidden mid-way.
const TRANSITION_TIMEOUT_MS = 350;
const settled = (transition) =>
  Promise.race([
    transition,
    new Promise((resolve) => setTimeout(resolve, TRANSITION_TIMEOUT_MS * 2)),
  ]);

// Each popover's own, React-owned parent, recorded the first time it is seen —
// at any later point it may be inside a pane, or under document.body where the
// library's teardown leaves it.
const homes = new WeakMap();
function registerHome(el) {
  if (homes.has(el)) return;
  homes.set(el, el.parentElement);
  // The library waits for `transitionend` on the pane without checking whose
  // it is, so any fade inside the sheet would cut its slide short.
  el.addEventListener('transitionend', (e) => e.stopPropagation());
}
function returnHome(el) {
  if (el.parentElement === document.body) homes.get(el)?.appendChild(el);
}

// Takes a pane off screen. Safe to call again on one already on its way out:
// without `animate` that finishes it on the spot, listeners included, so the
// element is free for a new pane.
async function retirePane(pane, el, animate) {
  if (animate && pane.rendered) {
    pane._exit = pane._exit || settled(pane.destroy({ animate: true }));
    await pane._exit;
  }
  if (pane.rendered) pane.destroyResets();
  returnHome(el);
}

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

// --- syncMobilePane -----------------------------------------------------
//
// A CupertinoPane instance only ever does its real setup once: measuring
// content, wiring up the scrollable region, and building its breakpoints
// all happen inside present(), but only the *first* time a given instance
// is presented — every call after that takes a fast path that just moves
// to a breakpoint using whatever was computed way back then. Earlier
// versions of this module tried to keep one long-lived pane instance per
// popover and patch its internals back into sync on every reopen and every
// content change (setBreakpoints, setOverflowHeight, moveToBreak,
// ResizeObserver...). That produced a long tail of bugs — stale sizing
// carried over from a previous stop, headers cut off, scrolling that
// stopped working, sheets resting at the wrong breakpoint — because each
// patch covered one symptom without the reused instance ever being
// *actually* fresh the way a first-ever present() is.
//
// So: don't reuse. Every time a popover should be showing, tear down
// whatever pane instance is there (if any) and build a brand new one. This
// is a little more work per open, but it's the one code path that has
// always behaved correctly, and it means there is exactly one place
// (buildPane, above) that determines a pane's initial state — nothing
// downstream can leave it half-updated.
//
// `paneRef` is a plain `useRef(null)` — the ref's `.current` holds the live
// CupertinoPane instance (or null when not shown).
//
// `release` means "pane mode no longer applies" (crossed into desktop width)
// rather than "this popover is closed" — the element goes back under plain CSS
// instead of staying hidden by cupertino's leftovers.
//
// `animate` / `waitFor` hand one sheet over to another (see app.js). Two
// sheets animating at once, one down and one up, reads as a flicker; what
// works is one moving while the other holds still. `animate: false` opts
// this pane out of moving; `waitFor` holds its work back until the promise
// resolves, so the incoming sheet is fully up before this one is taken away.
//
// Returns a promise resolving once this call has settled — that's what the
// paired caller passes as its `waitFor`.
export function syncMobilePane(
  paneRef,
  el,
  shouldShow,
  { onDismiss, paneOptions, release, animate = true, waitFor } = {},
) {
  // Bumped on every call, whether or not it ends up building anything —
  // this is what lets a later call cancel an earlier one's in-flight
  // teardown/rebuild chain below, however far it's gotten.
  const gen = (paneRef._gen || 0) + 1;
  paneRef._gen = gen;
  const superseded = () => paneRef._gen !== gen;

  // An earlier call may still be holding or sliding out its pane; whichever
  // call comes last is responsible for it.
  const outgoing = paneRef.current || paneRef._outgoing || null;
  paneRef.current = null;
  paneRef._outgoing = outgoing;
  paneRef._pendingBreak = null;
  // Our own teardown is never a user dismiss, whether we're closing or just
  // rebuilding for new content — only a library-triggered destroy (a real
  // swipe) should reach the callback.
  if (outgoing) outgoing._onDismiss = null;
  if (el) registerHome(el);

  const run = async () => {
    if (waitFor) {
      await waitFor;
      if (superseded()) return;
    }
    if (outgoing) {
      // Animate only a real close: a rebuild wants the element free now, and a
      // release is handing it to desktop CSS — neither should slide out first.
      await retirePane(outgoing, el, animate && !shouldShow && !release);
      if (superseded()) return;
      paneRef._outgoing = null;
    }
    if (!el) return;
    if (!shouldShow) {
      // Back to app.css, which keeps an idle pane-managed popover hidden.
      el.style.display = '';
      if (release) releaseToCSS(el);
      return;
    }

    // Laid out but not painted, so it can be measured without flashing in
    // normal flow. The CupertinoPane constructor hides it again.
    el.style.display = 'block';
    el.style.visibility = 'hidden';
    // A stop/service/location switch commits its new content-driving state
    // in the same render that flips (or keeps) shouldShow true, but the
    // *children* rendering off that state (BusServicesArrival's own
    // data-dependent render) aren't guaranteed to have painted yet —
    // measuring synchronously here can catch the DOM mid-update, sometimes
    // seeing near-empty content and building a near-zero-height pane.
    // Waiting a couple of frames lets layout settle first.
    await nextFrame();
    await nextFrame();
    if (superseded() || !el.isConnected) return;

    const pane = buildPane(el, onDismiss, paneOptions);
    el.style.visibility = '';
    paneRef.current = pane;
    await settled(pane.present({ animate }));
    if (superseded()) return;
    sizeOverflow(pane, el);
    pane._ready = true;
    if (paneRef._pendingBreak) movePaneToBreak(paneRef, paneRef._pendingBreak);
  };

  // A superseded call settles along with the one that replaced it, so a sheet
  // waiting on it (`waitFor`) is never left on screen for good.
  const waiters = (paneRef._waiters = paneRef._waiters || []);
  const done = new Promise((resolve) => waiters.push(resolve));
  run().then(() => {
    if (!superseded()) waiters.splice(0).forEach((resolve) => resolve());
  });
  return done;
}

// Content can still change *within* a single open — most notably
// BusServicesArrival's live arrivals loading in async, well after this
// pane's initial breaks were computed from whatever had rendered by
// present()-time. Watches for actual DOM mutations (not size — once
// setOverflowHeight() force-sets the scroll region's height, its *size*
// stops changing even though its *content* still is, so a ResizeObserver
// would go silent after the first firing) and rebuilds breakpoints in
// place, without tearing down the pane (no need to — same content
// identity, just more/less of it).
//
// Call this once per popover, e.g. in the same effect that calls
// syncMobilePane, and use the returned cleanup on unmount/dep-change.
export function watchMobilePaneContent(paneRef, el) {
  if (!el || !window.MutationObserver) return () => {};
  const scrollEl = el.querySelector('[overflow-y]') || el;
  const reapply = rafThrottle(() => reapplyBreaks(paneRef, el));
  const observer = new MutationObserver(reapply);
  observer.observe(scrollEl, { childList: true, subtree: true, characterData: true });
  return () => {
    reapply.cancel();
    observer.disconnect();
  };
}

// A window resize/orientation change leaves a presented pane's breakpoints
// exactly as they were computed at build time — cupertino's own internal
// resize handler re-applies those same locked pixel heights rather than
// recomputing them (see ResizeEvents.onWindowResize/buildBreakpoints in the
// library), so a break like "middle: 50vh" silently goes stale the moment
// the viewport's actual height changes. Recompute for real and reapply.
//
// Gated on width, not height: a mobile viewport's height also changes for the
// keyboard and the collapsing URL bar, and re-measuring against those sized the
// sheet for a viewport it isn't living in — it jumped on every scroll and stole
// the breaks app.js drives while the keyboard is up. Orientation flips move the
// width too, and cupertino still re-anchors to the new screen height.
//
// Call this once per popover alongside watchMobilePaneContent, and use the
// returned cleanup the same way.
export function watchMobilePaneResize(paneRef, el) {
  if (!el) return () => {};
  let lastWidth = window.innerWidth;
  const reapply = rafThrottle(() => reapplyBreaks(paneRef, el));
  const handler = () => {
    if (window.innerWidth === lastWidth) return;
    lastWidth = window.innerWidth;
    reapply();
  };
  window.addEventListener('resize', handler);
  return () => {
    reapply.cancel();
    window.removeEventListener('resize', handler);
  };
}

// Small guarded wrapper for the programmatic break transitions search
// drives externally (focus → top, keyboard dismiss → middle, map tap →
// bottom). A move asked for while the pane is still being built or sliding in
// is applied once it lands; one asked for with no pane coming is dropped by
// the next syncMobilePane.
export function movePaneToBreak(paneRef, breakName) {
  const pane = paneRef.current;
  if (!pane?._ready) {
    paneRef._pendingBreak = breakName;
    return;
  }
  if (!pane.rendered || pane.currentBreak() === breakName) return;
  // As on drag start: pre-grow so a move to a taller break reveals content,
  // not a blank strip. onTransitionEnd settles it to the destination.
  expandOverflow(pane, pane.el);
  pane.moveToBreak(breakName);
}

// Keeps the sheet at its full height, whatever its content, while an input
// inside it has the keyboard up: the keyboard covers the lower half of the
// screen, and a content-sized sheet shrinks down behind it as results narrow.
export function holdPaneTall(paneRef, el, tall) {
  const pane = paneRef.current;
  if (!pane?.rendered || !!pane._tall === tall) return;
  pane._tall = tall;
  reapplyBreaks(paneRef, el);
  if (tall) movePaneToBreak(paneRef, 'top');
}

// Restacks a pane that is already on screen.
export function setPaneZIndex(paneRef, zIndex) {
  const wrapper = paneRef.current?.wrapperEl;
  if (wrapper) wrapper.style.zIndex = zIndex;
}
