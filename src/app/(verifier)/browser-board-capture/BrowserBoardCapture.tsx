'use client';

import { useEffect, useState } from 'react';
import { VerifierCanvas } from '../verifier-canvas/VerifierCanvas';

export function BrowserBoardCapture() {
  const [payload, setPayload] = useState(null);
  useEffect(() => {
    if (window.parent === window) return;
    const root = document.documentElement;
    const overflow = root.style.overflow;
    root.style.overflow = 'hidden'; // Keep a stable viewport width even for panels below the fold.
    function receive(event: MessageEvent) {
      if (
        event.source !== window.parent ||
        event.origin !== window.location.origin ||
        event.data?.type !== 'umami-board-capture'
      )
        return;
      setPayload(event.data.payload);
    }
    window.addEventListener('message', receive);
    window.parent.postMessage({ type: 'umami-board-capture-ready' }, window.location.origin);
    return () => {
      root.style.overflow = overflow;
      window.removeEventListener('message', receive);
    };
  }, []);
  return payload ? <VerifierCanvas payload={payload} /> : null;
}
