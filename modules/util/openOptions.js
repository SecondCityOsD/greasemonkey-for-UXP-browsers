/**
 * @file openOptions.js
 * @overview Opens Greasemonkey's own Preferences window (content/options.xul).
 */

const EXPORTED_SYMBOLS = ["openOptions"];

if (typeof Cu === "undefined") {
  var Cu = Components.utils;
}

Cu.import("resource://gre/modules/Services.jsm");

const OPTIONS_URL = "chrome://greasemonkey/content/options.xul";
const OPTIONS_WINDOW_TYPE = "greasemonkey:options";

/**
 * No "modal": the browser stays usable while Preferences is open.
 */
const OPTIONS_WINDOW_FEATURES = "chrome,dialog,resizable";

/**
 * @param {nsIDOMWindow} aWin - A Preferences window.
 * @returns {boolean} Whether openOptions() opened it (marked by its
 *     argument), rather than someone else: options.js closes such a copy
 *     and calls openOptions() instead.
 */
function isModeless(aWin) {
  let args = aWin.arguments;
  return !!(args && args[0] && args[0].modeless);
}

/**
 * Opens Greasemonkey Preferences, or brings the open window to the front:
 * one window, from the toolbar menu and the Add-ons Manager alike.
 *
 * The Add-ons Manager's own Options command opens add-on options modal
 * (unless browser.preferences.instantApply is on), and options.js has to
 * close that copy and open this one, so the person saw two windows open.
 * about:addons calls this directly for Greasemonkey instead.
 *
 * @returns {boolean} False when there is no browser window to open it
 *     from, so nothing was opened.
 */
function openOptions() {
  let windows = Services.wm.getEnumerator(OPTIONS_WINDOW_TYPE);
  while (windows.hasMoreElements()) {
    let win = windows.getNext();
    if (!win.closed && isModeless(win)) {
      win.focus();
      return true;
    }
  }

  let browserWin = Services.wm.getMostRecentWindow("navigator:browser");
  if (!browserWin) {
    return false;
  }
  browserWin.openDialog(OPTIONS_URL, "", OPTIONS_WINDOW_FEATURES,
      {"modeless": true});
  return true;
}
