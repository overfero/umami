import { notFound } from 'next/navigation';
import { isAnalystBrowserCaptureEnabled } from '@/lib/analyst/flags';
import { BrowserBoardCapture } from '@/app/(verifier)/browser-board-capture/BrowserBoardCapture';

export const dynamic = 'force-dynamic';

export default function BrowserBoardCapturePage() {
  if (!isAnalystBrowserCaptureEnabled()) notFound();
  return <BrowserBoardCapture />;
}
