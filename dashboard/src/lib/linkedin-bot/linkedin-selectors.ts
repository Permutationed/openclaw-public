/**
 * Centralized DOM selectors for linkedin.com — mirror of `x/x-selectors.ts`.
 *
 * LinkedIn re-skins regularly. Every Playwright-driven LinkedIn helper
 * (acceptance, replies, dm, post, etc.) should pull selectors from this
 * file so that a re-skin only requires editing one place.
 *
 * Each entry is an array of selector candidates tried in order — gives a
 * small cushion when LinkedIn A/B-tests two layouts simultaneously.
 */

export const LI_URLS = {
  home: "https://www.linkedin.com/feed/",
  login: "https://www.linkedin.com/login",
  feed: "https://www.linkedin.com/feed/",
  messaging: "https://www.linkedin.com/messaging/",
  /**
   * "Sent invitations" manager page. Each pending invite renders as an
   * <li> row containing a profile anchor + a "Withdraw" button. Re-skin
   * volatility here is high — keep the selector candidates conservative
   * and re-run `bun scripts/inspect-linkedin-withdraw.ts` if the row
   * matcher starts missing invites.
   */
  manageSentInvitations:
    "https://www.linkedin.com/mypreferences/d/manage-invitations",
} as const;

/**
 * Escape a value for embedding inside a CSS attribute selector's quoted
 * string. Only `\` and `"` need escaping when wrapped in double quotes.
 *
 * Why: vanity names come from `decodeURIComponent` and can therefore
 * contain quotes / backslashes (BUG-A-10). Without escaping, those values
 * either invalidate the selector or alter what it matches.
 */
function escapeAttrValue(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Build an anchor selector for a profile vanity that matches `/in/<vanity>`
 * but NOT `/in/<vanity>-anything` or `/in/<vanity>more`. The four candidates
 * cover terminal, slash-suffix, query-suffix, and fragment-suffix forms —
 * the only boundary characters LinkedIn ever places after a vanity in the
 * URL — fixing BUG-A-9 substring false-positives like `/in/john` matching
 * `/in/john-smith`.
 */
export function profileAnchorByVanity(vanity: string): string {
  const v = escapeAttrValue(vanity);
  return [
    `a[href$="/in/${v}"]`,
    `a[href*="/in/${v}/"]`,
    `a[href*="/in/${v}?"]`,
    `a[href*="/in/${v}#"]`,
  ].join(", ");
}

export const LI_WITHDRAW_SELECTORS = {
  /**
   * Anchor that points at exactly `/in/<vanity>`. Boundary-anchored to
   * prevent matching sibling pending invites whose vanity starts with the
   * target (BUG-A-9). CSS-escaped to handle decoded vanities containing
   * special characters (BUG-A-10).
   */
  profileAnchorByVanity,
  /** XPath up to the row container; "li[1]" picks the closest enclosing list item. */
  rowAncestorXpath: "xpath=ancestor::li[1]",
  /** Per-row "Withdraw" button candidates (text varies with re-skins). */
  rowWithdrawButton: [
    'button[aria-label*="Withdraw" i]',
    'button:has-text("Withdraw")',
  ],
  /** Confirm dialog "Withdraw" button candidates. */
  confirmWithdrawButton: [
    'div[role="dialog"] button[aria-label*="Withdraw" i]',
    'div[role="dialog"] button:has-text("Withdraw")',
  ],
  /**
   * BUG-A-11 (critical): probe selector for "any pending invite is rendered".
   * Used to confirm the manage-invitations list has hydrated before we trust
   * a zero-count vanity lookup as "already gone".
   */
  invitationListAnchor: 'main a[href*="/in/"]',
  /**
   * BUG-A-11 (critical): probe selector for the empty-state surface
   * ("No pending invitations"). Used as the second resolution branch of
   * the list-settled wait.
   */
  invitationListEmptyState:
    'main :is(h2, h3, p, [role="status"]):has-text("No pending invitations"), main :is(h2, h3, p, [role="status"]):has-text("no pending invitations")',
} as const;

/**
 * LinkedIn DM body limit. Verified empirically — the textarea + Send
 * remain interactive up to roughly 3000 chars; longer messages get
 * truncated by LinkedIn or rejected. We cap client-side to avoid the
 * truncation surprise.
 */
export const LI_DM_TEXT_MAX = 3000;

/**
 * LinkedIn feed post body limit. The official LinkedIn limit is 3000
 * characters for personal posts; we mirror that.
 */
export const LI_POST_TEXT_MAX = 3000;

export const LI_DM_SELECTORS = {
  /**
   * "Message" CTA on a profile top-card.
   *
   * BUG-A-17 (high): every candidate MUST be scoped to `main` (the profile
   * page surface). Earlier revisions ended the candidate list with two
   * page-global selectors (`button[aria-label*="Message" i]` and
   * `a[aria-label*="Message" i]`). On a profile that lacks a visible
   * top-card Message CTA (e.g. not connected, region-restricted layout)
   * the bot would happily click a global "Messages" nav button, navigate
   * to the inbox, and dump the message into whatever conversation
   * happened to be open. Keep all candidates inside `main` so the worst
   * case is a no-CTA failure rather than a wrong-recipient send.
   */
  messageButton: [
    'main a[href*="/messaging/thread/"]',
    'main button[aria-label^="Message"]',
    'main button[aria-label*="Message" i]',
    'main a[aria-label*="Message" i]',
  ],
  /** Conversation pane composer, contenteditable form. */
  composerEditable: [
    'div.msg-form__contenteditable[contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"]',
    'div.msg-form__msg-content-container div[contenteditable="true"]',
  ],
  /** Send button on the conversation pane. */
  sendButton: [
    "button.msg-form__send-button",
    'button[aria-label^="Send" i]',
    'button:has-text("Send")',
  ],
  /**
   * Surfaces that indicate the message landed.
   *
   * BUG-A-18 (high): the previous candidate list accepted any visible
   * `li.msg-s-event-listitem--last` or any "Message sent" live region.
   * Existing messages in a conversation can satisfy the selector before
   * the new message is accepted, so a silent send-click failure would
   * still report ok:true. Callers must instead capture a pre-send marker
   * (count or last-id) and verify a NEW outbound list item containing
   * the submitted text — see `verifyDmSent()` in `dm.ts`.
   *
   * Kept here only as a fallback toast probe; not load-bearing on its
   * own.
   */
  sentConfirmation: [
    'div[aria-live="polite"]:has-text("Message sent")',
  ],
  /** Surfaces that indicate LinkedIn refused the action. */
  rateLimitMarkers: [
    'text=You\'ve reached the limit',
    'text=temporarily restricted',
    'text=Try again later',
  ],
} as const;

export const LI_POST_SELECTORS = {
  /** "Start a post" CTA on the feed. */
  startPostButton: [
    'main button:has-text("Start a post")',
    'button[aria-label^="Start a post" i]',
    "main button.share-box-feed-entry__trigger",
  ],
  /** Compose modal contenteditable. */
  composerEditable: [
    'div.ql-editor[contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"][aria-placeholder*="post" i]',
    'div[data-test-ql-editor-contenteditable="true"]',
  ],
  /** Post / Submit button at the bottom of the modal. */
  postButton: [
    'button.share-actions__primary-action',
    'button:has-text("Post")',
    'button[aria-label="Post"]',
  ],
  /** Toast / surface confirming the post landed. */
  postedToast: [
    'div[aria-live="polite"]:has-text("Post successful")',
    'div[role="alert"]:has-text("posted")',
  ],
} as const;

/**
 * Validate a LinkedIn profile URL: must be a linkedin.com /in/<vanity>
 * style URL.
 */
export function isLinkedInProfileUrl(value: string): boolean {
  if (!value || typeof value !== "string") return false;
  try {
    const u = new URL(value.trim());
    if (!/^([a-z0-9-]+\.)?linkedin\.com$/i.test(u.hostname)) return false;
    return /^\/in\/[a-zA-Z0-9-_%]+\/?$/i.test(u.pathname);
  } catch {
    return false;
  }
}
