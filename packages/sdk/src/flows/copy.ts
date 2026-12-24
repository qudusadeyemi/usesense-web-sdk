// FlowCopy — the white-label copy/messaging override contract (Phase 2).
//
// Every subject-facing string in the runner can be overridden. Like
// FlowAppearance it is supplied two ways and merged SDK-init > server(branding)
// > built-in default: developers pass `copy` at SDK init, operators configure it
// in the dashboard (delivered in branding.copy, layered org -> flow server-side).
// Everything is optional; an omitted key keeps the built-in hosted-page copy.

import { mergeCaptureCopy, type CaptureCopy } from '../capture/capture-copy';
import type { UploadCopy } from '../upload/copy';

export interface FlowCopy {
  /** Optional welcome/intro shown before the first step (when set). */
  welcome?: { title?: string; body?: string };

  /** Shared button labels. */
  buttons?: {
    continue?: string;
    /** The end screen's button (the run is settled). Default "Done". */
    done?: string;
    cancel?: string;
    tryAgain?: string;
    retake?: string;
    useThisPhoto?: string;
    uploadInstead?: string;
    scan?: string;
    upload?: string;
    submitting?: string;
  };

  /** Titles shown under the loader for each transient state. */
  loading?: { default?: string; verifying?: string; submittingDocument?: string; checkingQuality?: string };

  /** Face capture primer. */
  face?: { title?: string; body?: string; start?: string };

  /**
   * Location capture (the "here now" reading). `title` and `subtitle` head the
   * screen and explain the request before the browser asks; `allow` starts
   * it, `skip` continues without a location, `retry` asks again. The rest is
   * the status line for each state. `{accuracy}` in `foundAccuracy` is the
   * accuracy achieved, in whole metres. `blocked` is shown when the embedding
   * page's permissions policy forbids geolocation.
   *
   * The `frontage` keys are the photo of the building, offered when the step
   * asks for one: `frontageLabel` is the button, `frontageHint` the line
   * under it, and `frontageUploading`, `frontageDone` and `frontageFailed`
   * its own status line. The first, second, fourth and fifth are shared with
   * the iOS and Android SDKs.
   */
  location?: {
    title?: string; subtitle?: string;
    allow?: string; skip?: string; retry?: string;
    acquiring?: string; found?: string; foundAccuracy?: string;
    denied?: string; timeout?: string; unavailable?: string;
    unsupported?: string; insecure?: string; blocked?: string;
    frontageLabel?: string; frontageHint?: string;
    frontageUploading?: string; frontageDone?: string; frontageFailed?: string;
  };

  /**
   * The address capture (Human at Address, `address` kind): typed entry,
   * region pickers, the shop's hours, "Are you there now?" and the confirm
   * screen. The nudge keys are the sanity hints shown under a field; they
   * advise and never block.
   */
  address?: {
    title?: string; subtitle?: string;
    placeTypeQuestion?: string; placeHome?: string; placeShop?: string; placeBoth?: string;
    country?: string; regionSearch?: string; regionLoading?: string; regionUnavailable?: string;
    street?: string; number?: string; area?: string; landmark?: string; directions?: string; directionsHint?: string;
    hoursTitle?: string; hoursHint?: string; openOn?: string; opensAt?: string; closesAt?: string;
    hereNowQuestion?: string; hereNowNo?: string; hereNowYes?: string; hereNowRequired?: string;
    review?: string; confirmTitle?: string; confirmNext?: string; confirmNextHereNow?: string; consent?: string;
    submit?: string; edit?: string; mapOnly?: string;
    nudgeTooFewLetters?: string; nudgeKeyboardRun?: string; nudgeRepeated?: string; nudgeFewVowels?: string;
    nudgePlaceholder?: string; nudgeDigitsOnly?: string; nudgeLandmarkWithoutArea?: string;
  };

  /**
   * The check-in (`check_in` kind and a check-in opened from a link): the
   * explanation, the location reading and the result. `reviewNotice` tells a
   * browser user at the start that a check-in from a browser is reviewed by a
   * person (spec SDK-44); `recorded` is what they see at the end.
   */
  checkIn?: {
    title?: string; subtitle?: string; reviewNotice?: string; start?: string;
    locating?: string; located?: string; noLocation?: string; continueToSelfie?: string;
    recorded?: string; recordedBody?: string; notAtPlace?: string; faceFailed?: string; outOfSlot?: string;
    alreadyCounted?: string; windowEnded?: string; linkInvalid?: string; notACheckIn?: string; opening?: string;
    /** Whose address: `{place}` is "area, region", `{operator}` the operator's name. */
    forPlaceAndOperator?: string; forPlace?: string; forOperator?: string;
    /** Out of a run: the day's check-in sessions are used up (429). */
    rateLimited?: string;
  };

  /**
   * The door photo (`door` kind): the explanation, the camera's framing line,
   * the review of the photos taken.
   */
  door?: {
    title?: string; subtitle?: string; start?: string; framing?: string;
    shutter?: string; takeAnother?: string; retake?: string; usePhotos?: string;
    cameraBlocked?: string; cameraFailed?: string; uploading?: string; uploadFailed?: string;
    accuracy?: string; noLocation?: string; photoCount?: string; photoAlt?: string; skip?: string;
    locationAsk?: string; finishingLocation?: string; opening?: string;
    /**
     * The address vision check (haa-vision-contract.md): retake reasons
     * (door.retake.blur_failed, door.retake.interior, door.retake.shop_front),
     * the try-again line (door.vision_unavailable), and what the check saw on
     * each photo (DR-16). `blurred` is shown only for a photo the check
     * blurred. `{what}` and `{text}` placeholders.
     */
    retakeBlurFailed?: string; retakeInterior?: string; retakeShopFront?: string; visionUnavailable?: string;
    sawTitle?: string; sawThis?: string; sawSignboard?: string; blurred?: string;
    sawDwelling?: string; sawShop?: string; sawGate?: string; sawStreet?: string; sawScreen?: string; sawInterior?: string;
  };

  /**
   * The agent visit screens (`visit` kind, 12.2): availability, what to
   * expect and the booked screen. `{place}` is "home" or "shop",
   * `{days}` the working days. `rebookTitle` and `rebookSubtitle` head the
   * screen offered after a visit that could not be completed.
   */
  visit?: {
    title?: string; subtitle?: string; rebookTitle?: string; rebookSubtitle?: string;
    chooseTitle?: string; chooseVisit?: string; chooseOther?: string;
    days?: string; daysHint?: string; band?: string; bandMorning?: string; bandAfternoon?: string; bandEvening?: string;
    phone?: string; phoneHint?: string; directions?: string; directionsHint?: string;
    pickDay?: string; pickBand?: string; badPhone?: string;
    next?: string; expectTitle?: string; expectWithin?: string; expectId?: string; expectNever?: string; expectFind?: string;
    consent?: string; book?: string; back?: string;
    bookedTitle?: string; bookedBody?: string; bring?: string; arrangingTitle?: string; arrangingBody?: string; checkAgain?: string;
    change?: string; cancel?: string; changeTitle?: string; saveTimes?: string; keep?: string; changed?: string; alreadyBooked?: string;
    cancelTitle?: string; cancelBody?: string; cancelConfirm?: string; cancelledTitle?: string; cancelledBody?: string;
  };

  /**
   * "This is wrong" (Human at Address 15.5): the action on the end screen
   * when an address step went to review or was not accepted, its picker and
   * what the person hears after. Server copy keys: address.dispute.action,
   * .title, .option.<explanation>, .sent, .already_open, .limit. `{operator}`
   * in `limit` is the operator's name.
   */
  dispute?: {
    action?: string; title?: string; subtitle?: string;
    optionILiveThere?: string; optionBillIsMine?: string; optionTravelling?: string; optionTypedWrong?: string; optionOther?: string;
    statement?: string; statementHint?: string; send?: string; pick?: string;
    sent?: string; sentBody?: string; sentNextStep?: string; alreadyOpen?: string; limit?: string; failed?: string;
  };

  /**
   * A prompt link that is not a window check-in (`AddressCheck.open`): a
   * reviewer's request, a dispute update, a monitoring refresh or move
   * question, and re-entering the address.
   */
  link?: {
    chooseTitle?: string; chooseSubtitle?: string; chooseCheckIn?: string; chooseRecapture?: string; chooseDispute?: string;
    answered?: string; answeredBody?: string; recaptureTitle?: string; recaptureSaved?: string; recaptureSavedBody?: string;
    notRequested?: string; recaptureLimit?: string; addressGone?: string;
    nothingNeeded?: string; nothingNeededBody?: string;
    documentTitle?: string; documentSubtitle?: string; documentWhose?: string; documentWhoseUnset?: string; documentConsent?: string;
    documentChoose?: string; documentWrongType?: string; documentTooLarge?: string; documentRetake?: string; documentTooMany?: string;
    documentReceived?: string; documentReceivedBody?: string;
    billHomeTitle?: string; billHomeSubtitle?: string; billHomeAnotherPlace?: string; billHomeLiveThere?: string; billHomeBoth?: string;
  };

  /**
   * "What's collected and how to stop" (spec PR-4). Purpose names are
   * overridden through `help`, keyed by the server's copy key, for example
   * `help['consent.check_in']`.
   */
  consent?: {
    whatsCollected?: string; loading?: string; loadFailed?: string;
    stop?: string; stopping?: string; stopped?: string; stopFailed?: string;
    stateGranted?: string; stateWithdrawn?: string; stateNotAsked?: string;
  };

  /** Document capture surfaces. */
  document?: {
    selectTitle?: string; selectBody?: string;
    primerTitle?: string; primerBody?: string;
    uploadTitle?: string; uploadBody?: string;
    scanTitle?: string; scanBody?: string;
    confirmTitle?: string; confirmBody?: string;
    /** The in-flow retake title after the server refused a document. Default "We couldn't use that document". */
    retakeTitle?: string;
  };

  /** Form + ID-number surfaces. */
  form?: { title?: string };
  idNumber?: { title?: string; body?: string };

  /** Terminal result screens. */
  result?: {
    successTitle?: string; successBody?: string;
    reviewTitle?: string; reviewBody?: string;
    notVerifiedTitle?: string; notVerifiedBody?: string;
    cancelledTitle?: string;
  };

  /** Error copy (provider failure vs unreadable capture vs generic). */
  errors?: {
    generic?: string;
    providerUnavailable?: string;
    documentUnreadable?: string;
    /** Distinct from documentUnreadable: the document was fine, the transfer
     *  was not, so this copy asks for a resend and never for a retake. */
    documentIncomplete?: string;
    /** Body of the screen shown for a step this SDK version cannot show. */
    unsupportedStep?: string;
    /** Shown on a check-in or door step the server refused, which can be tried again. */
    stepRefused?: string;
  };

  /** Privacy / consent disclosures shown to the subject. */
  privacy?: { disclosure?: string; consentTitle?: string; consentBody?: string };

  /** Free-form help text / tooltips keyed by an SDK-defined slot id. */
  help?: Record<string, string>;

  /**
   * Every string on the capture screens (BRAND-v1 section 5): primer,
   * guidance, extra check, upload, result, errors and the leave dialog.
   * `{app}` and `{side}` placeholders. Blank keeps the shipped default.
   */
  capture?: CaptureCopy;

  /**
   * Every upload (UPLOAD-v1): the stage lines, the slow and offline lines,
   * Try again, Retake and the tray's summary. Same keys on iOS and Android.
   * Defaults in UPLOAD_COPY_DEFAULTS. `{item}`, `{n}`, `{sent}`, `{total}`
   * placeholders.
   */
  upload?: UploadCopy;
}

/**
 * Merge a higher-priority copy group over a lower one, treating a BLANK high
 * value as unset — so a cleared/empty override lets the lower (server) value
 * show through instead of clobbering it (which `txt()` would then read as the
 * built-in default, dropping the server's copy).
 */
function mergeGroup<T extends Record<string, string | undefined>>(
  high: T | undefined,
  low: T | undefined,
): T {
  const out: Record<string, string | undefined> = { ...low };
  for (const [k, v] of Object.entries(high ?? {})) {
    if (v == null || (typeof v === 'string' && v.trim().length === 0)) continue;
    out[k] = v;
  }
  return out as T;
}

/** Deep-merge a higher-priority copy map over a lower one (SDK > server). */
export function mergeCopy(high: FlowCopy | undefined, low: FlowCopy | undefined): FlowCopy | undefined {
  if (!high) return low;
  if (!low) return high;
  return {
    welcome: mergeGroup(high.welcome, low.welcome),
    buttons: mergeGroup(high.buttons, low.buttons),
    loading: mergeGroup(high.loading, low.loading),
    face: mergeGroup(high.face, low.face),
    location: mergeGroup(high.location, low.location),
    address: mergeGroup(high.address, low.address),
    checkIn: mergeGroup(high.checkIn, low.checkIn),
    door: mergeGroup(high.door, low.door),
    visit: mergeGroup(high.visit, low.visit),
    dispute: mergeGroup(high.dispute, low.dispute),
    link: mergeGroup(high.link, low.link),
    consent: mergeGroup(high.consent, low.consent),
    document: mergeGroup(high.document, low.document),
    form: mergeGroup(high.form, low.form),
    idNumber: mergeGroup(high.idNumber, low.idNumber),
    result: mergeGroup(high.result, low.result),
    errors: mergeGroup(high.errors, low.errors),
    privacy: mergeGroup(high.privacy, low.privacy),
    help: mergeGroup(high.help, low.help),
    capture: mergeCaptureCopy(high.capture, low.capture),
    upload: mergeGroup(high.upload as Record<string, string | undefined> | undefined, low.upload as Record<string, string | undefined> | undefined) as UploadCopy,
  };
}

/**
 * Read an override or fall back to the built-in default. Components call e.g.
 * `txt(copy?.face?.title, 'Take a selfie')`. Treats empty/blank overrides as
 * unset so a cleared dashboard field never blanks the UI.
 */
export function txt(override: string | undefined, fallback: string): string {
  return override != null && override.trim().length > 0 ? override : fallback;
}
