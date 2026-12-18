// requestTrust.js - two small rules the approval card reads (audit W-03 and W-04).
// Pure functions, so the card and the tests share one answer.

/** How the card names where a request came from.
 *  listed: the origin is on the wallet's exact allowlist.
 *  via: 'message' when the browser stamped the origin on a MessageEvent, 'link' when the
 *  request came in the wallet's own address. Only a stamped, listed origin is the known Covex site. It carries no badge (the Official tag was removed).
 *  A listed origin that came in a link keeps Opened by link, and an unlisted origin keeps Not Covex. */
export function originTrust(origin, via, listed) {
  const viaLink = via === 'link';
  if (listed && !viaLink) {
    return { known: true, listed: true, viaLink: false, className: 'is-known', badge: '', note: '' };
  }
  if (listed && viaLink) {
    return {
      known: false, listed: true, viaLink: true, className: 'is-link', badge: 'Opened by link',
      note: 'This request came in a link, so Covex Wallet cannot confirm that this site sent it. Read every line before you approve.',
    };
  }
  return { known: false, listed: false, viaLink, className: 'is-other', badge: 'Not Covex', note: '' };
}

export const SEAL_ALL = 'The signature commits to every input, output, amount, and fee shown here. Covex attaches the covenant witness. This wallet signs.';
export const SEAL_PARTIAL = 'Some signatures here leave part of the transaction open, as said above. Covex attaches the covenant witness. This wallet signs.';
export const SEAL_MISSING = 'Covex Wallet could not build the plain words review of this request, so it will not sign it. Decline and ask the site to try again.';

/** The closing sentence of a signing card, and whether Approve may stay on. */
export function sealLine(review) {
  if (!review || typeof review !== 'object') return { approve: false, text: SEAL_MISSING };
  return review.sealsAll === true ? { approve: true, text: SEAL_ALL } : { approve: true, text: SEAL_PARTIAL };
}

// Consent belongs to the reviewed account and request. Re-read the active
// wallet when the user confirms, including after a lock or another tab opens.
export function assertReviewedSigner(shown, active) {
  if (!shown?.address || !shown.network || shown.locked || active?.locked ||
      active?.network !== shown.network || active.address !== shown.address) {
    const error = new Error('The active wallet or network changed. Decline this request and review it again with the correct account.');
    error.reviewExpired = true;
    throw error;
  }
}

export function needsScriptReview(review) {
  return !!review?.outputs?.some(output => output.role === 'unknown' || output.role === 'other-script');
}
