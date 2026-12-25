/**
 * visit.ts: the agent visit kind on the web (Human at Address 12.2, AV-3,
 * AV-21; haa-phase3-contract.md, "SDK capture kind `visit`").
 *
 * Pure helpers, so the rules are testable without a DOM: what the step's
 * config means, how a day and a band are named, what the answer sent to
 * `/advance` looks like, and when the run is waiting on a visit that is
 * booked (the third screen, "Booked").
 *
 * The phone number the person types is sent to the server in the answer and
 * nowhere else: it is never logged, and never kept beyond the step.
 */

import { txt, type FlowCopy } from '../flows/copy';
import type { FlowRunView, VisitBand, VisitConfig } from '../flows/types';

/**
 * Capability string for the `visit` kind (haa-phase3-contract.md, renamed
 * from `visit_v1`, which keeps only its Phase 2 meaning: visit monitoring
 * at observation setup, never announced by the web).
 */
export const VISIT_CAPABILITY = 'agent_visit_v1';
/** The visit tool's catalogue id. */
export const VISIT_TOOL_ID = 'residency_agent_visit';
/** The consent purpose a visit needs before it is booked (AV-3). */
export const VISIT_CONSENT_PURPOSE = 'address.agent_visit';
/** The server's own text version and screen id, used when the config leaves them out. */
export const VISIT_TEXT_VERSION = 'visit_consent_v1';
export const VISIT_CONSENT_SCREEN = 'visit.availability';
/** Directions are cut at the server's limit. */
export const VISIT_DIRECTIONS_MAX = 500;

const BANDS: readonly VisitBand[] = ['morning', 'afternoon', 'evening'];

/** The step's config with every default the contract names. */
export interface ResolvedVisitConfig {
  days: string[];
  bands: VisitBand[];
  choice: boolean;
  needsPhone: boolean;
  consent: { textVersion: string; screenId: string };
  workingDays: number;
  description: string | null;
  rebooking: boolean;
}

export function readVisitConfig(raw: VisitConfig | null | undefined): ResolvedVisitConfig {
  const c = raw ?? {};
  const days = (Array.isArray(c.days) ? c.days : []).filter((d): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d));
  const bands = (Array.isArray(c.bands) ? c.bands : []).filter((b): b is VisitBand => (BANDS as readonly string[]).includes(b));
  const wd = c.expect?.working_days;
  const desc = c.expect?.description;
  return {
    days,
    bands: bands.length ? bands : [...BANDS],
    choice: c.choice === true,
    needsPhone: c.needs_phone === true,
    consent: {
      textVersion: typeof c.consent?.text_version === 'string' && c.consent.text_version ? c.consent.text_version : VISIT_TEXT_VERSION,
      screenId: typeof c.consent?.screen_id === 'string' && c.consent.screen_id ? c.consent.screen_id : VISIT_CONSENT_SCREEN,
    },
    workingDays: typeof wd === 'number' && wd > 0 ? Math.round(wd) : 2,
    description: typeof desc === 'string' && desc.trim() ? desc.trim() : null,
    rebooking: c.rebooking === true,
  };
}

/** A Place date as the person reads it, e.g. "Monday 7 December". */
export function dayLabel(date: string, locale?: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return date;
  try {
    return new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(d);
  } catch {
    return date;
  }
}

/** A band's words (12.2: morning 9 to 12, afternoon 12 to 4, evening 4 to 6). */
export function bandLabel(band: VisitBand, copy?: FlowCopy['visit']): string {
  switch (band) {
    case 'morning': return txt(copy?.bandMorning, 'Morning, 9 to 12');
    case 'afternoon': return txt(copy?.bandAfternoon, 'Afternoon, 12 to 4');
    default: return txt(copy?.bandEvening, 'Evening, 4 to 6');
  }
}

/** The server's phone rule (address/visits/schedule.ts normalisePhone), or null when it would refuse it. */
export function normaliseVisitPhone(raw: string): string | null {
  const t = raw.replace(/[\s().-]/g, '');
  return /^\+?\d{7,16}$/.test(t) ? t : null;
}

/** What the availability screen holds. */
export interface VisitDraft {
  days: string[];
  band: VisitBand | '';
  phone: string;
  directions: string;
}

export function emptyVisitDraft(): VisitDraft {
  return { days: [], band: '', phone: '', directions: '' };
}

/** Field errors for the availability screen, keyed by the answer's input names. */
export function validateVisitDraft(d: VisitDraft, cfg: ResolvedVisitConfig, copy?: FlowCopy['visit']): Record<string, string> {
  const out: Record<string, string> = {};
  if (d.days.length === 0) out.visit_days = txt(copy?.pickDay, 'Choose at least one day.');
  if (!d.band) out.visit_band = txt(copy?.pickBand, 'Choose a time of day.');
  if (cfg.needsPhone && !normaliseVisitPhone(d.phone)) out.visit_phone = txt(copy?.badPhone, 'Enter a phone number the agent can call, with only digits and an optional +.');
  return out;
}

/** The answer for a booking (contract: `/advance` inputs). */
export function buildVisitInputs(d: VisitDraft, cfg: ResolvedVisitConfig, consentRecorded: boolean): Record<string, unknown> {
  const days = cfg.days.filter((x) => d.days.includes(x));
  const out: Record<string, unknown> = { visit_days: days, visit_band: d.band };
  if (cfg.choice) out.visit_choice = 'visit';
  const phone = cfg.needsPhone ? normaliseVisitPhone(d.phone) : null;
  if (phone) out.visit_phone = phone;
  const directions = d.directions.trim().slice(0, VISIT_DIRECTIONS_MAX);
  if (directions) out.visit_directions = directions;
  // The consent route is the way (contract). When it could not be written
  // the person still agreed on this screen, so the server records it from
  // the answer instead (channel web), as it does for the form.
  if (!consentRecorded) out.visit_consent = true;
  return out;
}

/** The answer for "Another way" (customer_choice and the rebooking screen). */
export function anotherWayInputs(): Record<string, unknown> {
  return { visit_choice: 'other' };
}

/** What the booked screen says about a visit the run waits on. */
export interface VisitWait {
  status: string;
  /** The visit's id, for "Change or cancel" (`signals.address.visit.id`); null when not sent. */
  visitId: string | null;
  /** The approval a visit needs before it is booked (AV-2). */
  awaitingApproval: boolean;
}

/**
 * The visit the run is waiting on, when it is: the cursor step's latest run
 * is the visit tool, still pending, with the visit's status in its signals.
 * The server then serves the generic waiting screen; the runner shows the
 * booked screen instead (12.2, "Booked").
 */
export function visitWaitFor(view: FlowRunView | null | undefined): VisitWait | null {
  if (!view) return null;
  const stepId = view.flowRun.cursorStepId;
  if (!stepId) return null;
  const runs = view.stepRuns.filter((s) => s.stepId === stepId);
  const last = runs[runs.length - 1] as { toolId?: unknown; verdict?: unknown; signals?: Record<string, unknown> } | undefined;
  if (!last || last.toolId !== VISIT_TOOL_ID || last.verdict !== 'pending') return null;
  const sig = last.signals ?? {};
  const visit = (sig.visit ?? (sig.address as Record<string, unknown> | undefined)?.visit) as { status?: unknown; id?: unknown } | undefined;
  const status = typeof visit?.status === 'string' ? visit.status : null;
  if (!status || ['completed', 'declined', 'failed', 'cancelled'].includes(status)) return null;
  return { status, visitId: typeof visit?.id === 'string' && visit.id ? visit.id : null, awaitingApproval: status === 'awaiting_authorisation' };
}

/** "home" or "shop" from the run's address step, for "When are you usually at your home?"; null when unknown. */
export function placeWordFor(view: FlowRunView | null | undefined): 'home' | 'shop' | null {
  for (const s of [...(view?.stepRuns ?? [])].reverse()) {
    const pt = ((s as { signals?: { address?: { place_type?: unknown } } }).signals?.address?.place_type);
    if (pt === 'home' || pt === 'shop') return pt;
  }
  return null;
}

/**
 * The next `count` working days (Monday to Friday) from tomorrow, local
 * dates, for changing a booked visit's times: the booked view does not carry
 * the offered days, and the server takes 1 to 7 days that are not past.
 */
export function nextWorkingDays(now: Date = new Date(), count = 4): string[] {
  const out: string[] = [];
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  while (out.length < count) {
    d.setDate(d.getDate() + 1);
    const wd = d.getDay();
    if (wd === 0 || wd === 6) continue;
    out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
  }
  return out;
}

/** The customer's view of a visit after a change or cancel (contract section 5). */
export interface CustomerVisit {
  visit_id: string;
  status: string;
  availability?: { days: string[]; band: VisitBand } | null;
  attempt?: number;
  booked_at?: string | null;
  closed_reason?: string | null;
}

/** "Change or cancel" on a booked visit, under the run's token or the claim's address token. */
export interface VisitChangeApi {
  changeVisit(visitId: string, availability: { days: string[]; band: VisitBand }): Promise<CustomerVisit>;
  cancelVisit(visitId: string): Promise<CustomerVisit>;
}
