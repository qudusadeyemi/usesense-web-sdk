/**
 * run-check-in.ts: vanilla wrapper around CheckInApp, the check-in opened
 * from a prompt's link. Mirrors run.ts: mount, resolve on Done, unmount.
 */

import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CheckInApp, type AddressCheckOptions, type AddressCheckResult } from './CheckInApp';
import { takePromptLink } from './address-token';
import { FlowError } from '../flows/types';

/**
 * Run a check-in from a prompt link (the operator's relay of
 * `address.capture_prompt_due`). Reads the one-time exchange code from the
 * link (by default the page's own address, from which it is removed at once),
 * swaps it for a token held in memory only, takes the location reading and
 * the selfie, and submits the check-in. Resolves when the person taps Done on
 * the result, with `{received, messageKey}` only: a browser check-in is
 * reviewed before it counts, so your backend reads the outcome; rejects with a FlowError when the link is invalid or expired
 * (`token_invalid`), on cancel (`cancelled`), or on a transport fault.
 *
 * A check-in from a browser is reviewed by a person before it counts (no web
 * attestation): the screens say so at the start and at the end.
 */
export function openAddressCheck(options: AddressCheckOptions = {}): Promise<AddressCheckResult> {
  // The code leaves the address bar now, synchronously, before anything is
  // mounted or painted.
  const promptLink = takePromptLink(options.link);
  return new Promise<AddressCheckResult>((resolve, reject) => {
    let root: Root | null = null;
    let ownsContainer = false;
    let container = options.container ?? null;
    if (!container) {
      container = document.createElement('div');
      container.setAttribute('data-usesense-check-in', '');
      document.body.appendChild(container);
      ownsContainer = true;
    }
    const cleanup = () => {
      try { root?.unmount(); } catch { /* ignore */ }
      if (ownsContainer && container?.parentNode) container.parentNode.removeChild(container);
    };
    root = createRoot(container);
    root.render(React.createElement(CheckInApp, {
      options,
      promptLink,
      onResult: (r: AddressCheckResult) => { cleanup(); resolve(r); },
      onError: (e: FlowError) => { cleanup(); reject(e); },
    }));
  });
}
