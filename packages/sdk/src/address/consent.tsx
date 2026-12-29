/**
 * consent.tsx: consent per purpose for the address kinds (spec 20.1, PR-1 to PR-4).
 *
 * Each new kind shows its own explanation before anything is collected, and
 * before any browser prompt (PR-3): the grant is recorded only after the
 * person pressed the button on that screen, and names that screen. The panel
 * here is "What's collected and how to stop" (PR-4): every purpose with its
 * state, and a Stop control while it is granted.
 *
 * Recording a consent is best effort from the person's side. The run's own
 * routes do not refuse a capture without the row, so a failed write must not
 * strand them: it is reported to `onError` and the capture carries on.
 */

import { useEffect, useId, useRef, useState } from 'react';
import type { AddressRunClient, CollectedItem, AddressConsentPurpose } from './address-client';
import { txt, type FlowCopy } from '../flows/copy';
import { SecondaryButton, useCopy, useTheme } from '../flows/ui';
import { consentLocale } from './address';

/** Plain words for each purpose, keyed by the server's `copy_key`. */
export function purposeLabel(copyKey: string, copy?: FlowCopy): string {
  // Overridable per key through `copy.help`, e.g. help['consent.check_in'].
  const fromCopy = copy?.help?.[copyKey];
  if (fromCopy && fromCopy.trim()) return fromCopy;
  switch (copyKey) {
    case 'consent.address_claim': return 'Storing and checking the address you gave';
    case 'consent.background_location': return 'Your location in the background, for a few nights';
    case 'consent.physical_activity': return 'Whether your phone is moving';
    case 'consent.door_capture': return 'Photos of the front of your home or shop, and your location as each is taken';
    case 'consent.check_in': return 'Check-ins: your location and a selfie';
    case 'consent.document': return 'Your proof-of-address document';
    case 'consent.agent_visit': return 'Sharing your details with a visiting agent';
    case 'consent.monitoring': return 'Checking again later that you still live there';
    default: return copyKey.replace(/^consent\./, '').replace(/_/g, ' ');
  }
}

/** Record a grant shown on `screenId`. Never throws. */
export async function grantConsent(
  api: Pick<AddressRunClient, 'recordConsent'> | null | undefined,
  purpose: AddressConsentPurpose,
  textVersion: string,
  screenId: string,
): Promise<boolean> {
  if (!api) return false;
  try {
    await api.recordConsent({ purpose, action: 'granted', text_version: textVersion, locale: consentLocale(), screen_id: screenId });
    return true;
  } catch {
    return false;
  }
}

/**
 * "What's collected and how to stop" (PR-4). Opened from a link on each
 * address screen; it loads when opened, never before.
 */
export function WhatsCollected({ api, textVersion, screenId }: {
  api: Pick<AddressRunClient, 'collected' | 'recordConsent'>;
  textVersion: string;
  screenId: string;
}) {
  const t = useTheme();
  const copy = useCopy();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<CollectedItem[] | null>(null);
  const [status, setStatus] = useState('');
  const regionId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setStatus(txt(copy?.consent?.loading, 'Loading…'));
    api.collected().then(
      (rows) => { if (!cancelled) { setItems(rows); setStatus(''); headingRef.current?.focus(); } },
      () => { if (!cancelled) setStatus(txt(copy?.consent?.loadFailed, 'This list could not be loaded. Try again later.')); },
    );
    return () => { cancelled = true; };
  }, [open, api, copy?.consent?.loading, copy?.consent?.loadFailed]);

  const stop = async (item: CollectedItem) => {
    setStatus(txt(copy?.consent?.stopping, 'Stopping…'));
    try {
      await api.recordConsent({ purpose: item.purpose, action: 'withdrawn', text_version: textVersion, locale: consentLocale(), screen_id: screenId });
      setItems((prev) => (prev ?? []).map((i) => (i.purpose === item.purpose ? { ...i, state: 'withdrawn', can_stop: false } : i)));
      setStatus(txt(copy?.consent?.stopped, 'Stopped.'));
    } catch {
      setStatus(txt(copy?.consent?.stopFailed, 'That did not go through. Try again.'));
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOpen((o) => !o)}
        style={{ alignSelf: 'flex-start', background: 'none', border: 'none', padding: '4px 0', cursor: 'pointer', color: t.fg, fontFamily: t.fontBody, fontSize: 14, textDecoration: 'underline' }}
      >
        {txt(copy?.consent?.whatsCollected, "What's collected and how to stop")}
      </button>
      <div id={regionId} hidden={!open} style={{ display: open ? 'flex' : 'none', flexDirection: 'column', gap: 8, border: `1px solid ${t.border}`, borderRadius: t.radius, padding: 12, background: t.card }}>
        <h2 ref={headingRef} tabIndex={-1} style={{ margin: 0, fontSize: 16, color: t.fg, fontFamily: t.fontDisplay, outline: 'none' }}>
          {txt(copy?.consent?.whatsCollected, "What's collected and how to stop")}
        </h2>
        <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {(items ?? []).map((item) => (
            <li key={item.purpose} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontFamily: t.fontBody, fontSize: 14, color: t.fg }}>
              <span>{purposeLabel(item.copy_key, copy)}</span>
              <span style={{ color: t.muted, fontSize: 12 }}>
                {item.state === 'granted' ? txt(copy?.consent?.stateGranted, 'On')
                  : item.state === 'withdrawn' ? txt(copy?.consent?.stateWithdrawn, 'Stopped')
                  : txt(copy?.consent?.stateNotAsked, 'Not asked')}
              </span>
              {item.can_stop && (
                <SecondaryButton onClick={() => void stop(item)}>
                  {`${txt(copy?.consent?.stop, 'Stop')}: ${purposeLabel(item.copy_key, copy)}`}
                </SecondaryButton>
              )}
            </li>
          ))}
        </ul>
        <div role="status" aria-live="polite" style={{ color: t.muted, fontFamily: t.fontBody, fontSize: 13 }}>{status}</div>
      </div>
    </div>
  );
}
