import { toChildArray } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';

// Comfortably past the longest exit: a sheet that waits for another to slide
// in over it before leaving.
const EXIT_MS = 1000;

// Goes on rendering the last children it was given for a moment after they are
// taken away, so a closing sheet doesn't empty out before it has left.
export default function LingerOnExit({ children }) {
  const lastChildren = useRef(null);
  const [, rerender] = useState(0);
  const present = toChildArray(children).length > 0;
  if (present) lastChildren.current = children;

  useEffect(() => {
    if (present) return;
    const timeout = setTimeout(() => {
      lastChildren.current = null;
      rerender((n) => n + 1);
    }, EXIT_MS);
    return () => clearTimeout(timeout);
  }, [present]);

  return lastChildren.current;
}
