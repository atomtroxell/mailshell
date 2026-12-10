// src/main/providers/gmail/newest-first.ts
// "Newest message first": shows an open Gmail conversation newest at the top,
// with the Reply / Forward bar under the subject. CSS only; Gmail's DOM is not
// touched.
//
// Accessibility: flex order and column-reverse change only what is drawn, so on
// their own keyboard focus and screen readers would still go oldest first
// (WCAG 1.3.2 and 2.4.3). reading-flow: flex-visual on each reordered container
// makes Chromium (137+) use the visual order for both Tab order and the
// accessibility tree. Every rule that reorders must keep its reading-flow line.
//
// Gmail's conversation column (div.a98.iY) holds, in order: the subject, the
// message list (div.aHU > div[role=list]), the Reply / Forward bar (.btDi4d)
// and a footer. The "N older messages" bar is an item in the list, so it moves
// with the rest. Class names are Gmail's and can change.

import type { WebContents } from 'electron';

const NEWEST_FIRST_CSS = `
/* Conversation column: subject, then Reply / Forward, then the messages */
div.nH.a98.iY { display: flex !important; flex-direction: column !important; reading-flow: flex-visual; }
div.nH.a98.iY > div.nH:has(h2.hP) { order: -2; }
div.nH.a98.iY > div.btDi4d { order: -1; }

/* Message list, newest at the top. The slot after the list (where an inline
   reply opens) is moved above it, so a reply opens under the Reply button. */
div.nH.a98.iY div.aHU { display: flex !important; flex-direction: column-reverse !important; reading-flow: flex-visual; }
div.nH.a98.iY div.aHU > div[role=list] { display: flex !important; flex-direction: column-reverse !important; reading-flow: flex-visual; }
`;
/** Marks the page so the attachment bar lists files newest first too. */
const FLAG_ON = `document.documentElement.dataset.msNewestFirst = '1'`;
const FLAG_OFF = `delete document.documentElement.dataset.msNewestFirst`;

const keys = new Map<number, string>();
const tracked = new WeakSet<WebContents>();

/**
 * Apply or remove the newest-first layout on the given page. Call on every
 * dom-ready (a load drops inserted CSS) and when the setting changes.
 */
export async function applyNewestFirst(contents: WebContents, enabled: boolean): Promise<void> {
  if (!tracked.has(contents)) {
    tracked.add(contents);
    contents.once('destroyed', () => keys.delete(contents.id));
  }
  try {
    const old = keys.get(contents.id);
    if (old) {
      await contents.removeInsertedCSS(old).catch(() => undefined);
      keys.delete(contents.id);
    }
    if (enabled) {
      keys.set(contents.id, await contents.insertCSS(NEWEST_FIRST_CSS));
      // reading-flow needs Chromium 137+. Without it, Tab and screen-reader order stay oldest first.
      if (!(await contents.executeJavaScript(`CSS.supports('reading-flow', 'flex-visual')`))) {
        console.warn('reading-flow is not supported: newest-first order is visual only');
      }
    }
    await contents.executeJavaScript(enabled ? FLAG_ON : FLAG_OFF);
  } catch (error) {
    console.error('Failed to apply newest-first order:', (error as Error).message);
  }
}
