// This file is concerned with altering the Firefox 4+ AOM window,
// for those sorts of functionality we want that the API does not handle.
// (As opposed to addons4.jsm which is responsible
// for what the API does handle.)
if (typeof Cc === "undefined") {
  var Cc = Components.classes;
}
if (typeof Ci === "undefined") {
  var Ci = Components.interfaces;
}
if (typeof Cu === "undefined") {
  var Cu = Components.utils;
}

Cu.import("chrome://greasemonkey-modules/content/constants.js");

(function private_scope() {
Cu.import("resource://gre/modules/AddonManager.jsm");
Cu.import("resource://gre/modules/Services.jsm");

Cu.import("chrome://greasemonkey-modules/content/addons.js");
Cu.import("chrome://greasemonkey-modules/content/prefManager.js");
Cu.import("chrome://greasemonkey-modules/content/thirdParty/droppedUrls.js");
Cu.import("chrome://greasemonkey-modules/content/util.js");


const SORT_BY = {
  "valueDef": "uiState,name",
  "checkStateReverse": "!",
  "checkStateValueAscending": "2",
  "checkStateValueDescending": "1",
};

const EXECUTION_INDEX_MAX = 9999;

const SCRIPT_DETAIL_VIEW_REGEXP = new RegExp(
    GM_CONSTANTS.scriptViewIDDetailPrefix
    + ".+"
    + encodeURIComponent(GM_CONSTANTS.scriptIDSuffix),
    "");

const FILE_SCRIPT_EXTENSION_REGEXP = new RegExp(
    GM_CONSTANTS.fileScriptExtensionRegexp + "$", ""); 

window.addEventListener("focus", focus, false);
window.addEventListener("load", init, false);
window.addEventListener("unload", unload, false);

// Patch the default createItem() to add our custom property.
var _createItemOrig = createItem;
createItem = function GM_createItem(aObj, aIsInstall, aIsRemote) {
  let item = _createItemOrig(aObj, aIsInstall, aIsRemote);
  if (aObj.type == GM_CONSTANTS.scriptAddonType) {
    // Save a reference to this richlistitem on the Addon object,
    // so we can fix attributes if/when it changes.
    aObj.richlistitem = item;
    setRichlistitemNamespace(aObj);
    setRichlistitemExecutionIndex(aObj);
  }

  return item;
};

// Patch the default onDrop() to make user script installation work.
var _gDragDrop_onDrop_Orig = gDragDrop.onDrop;
gDragDrop.onDrop = function GM_onDrop(aEvent) {
  let urls = droppedUrls(aEvent);

  let droppedNonUserScript = false;
  for (let i = urls.length - 1, url = null; url = urls[i]; i--) {
    if (FILE_SCRIPT_EXTENSION_REGEXP.test(url)) {
      GM_util.showInstallDialog(url);
    } else {
      droppedNonUserScript = true;
    }
  }

  // Pass call through to the original handler,
  // if any non-user-script was part of this drop action.
  if (droppedNonUserScript) {
    _gDragDrop_onDrop_Orig(aEvent);
  }
  else {
    aEvent.preventDefault();
  }
};

/**
 * Rows for newly installed scripts, waiting to be added to the list.
 * gListView.addItem() searches the whole list for the add-on, then puts
 * the row at the top, so the whole list is laid out again; and the
 * install's own "modified" right after built the row a second time.
 * Importing 200 scripts with this page open took three times as long as
 * with it closed.  So new rows wait for a pause in the installs (or
 * PENDING_ROWS_MAX_WAIT_MS at most, so a long import shows progress) and
 * are then added a batch at a time: built once, from the script as it is
 * by then, and put in the list in one go.
 */
var gPendingRows = {
  // New rows went in since the list was last sorted (applySort at the end).
  "added": false,
  "firstQueued": 0,
  "flushing": false,
  // An import from this page is running: its rows wait until it's over
  // (holdScriptRows).
  "held": false,
  // Meanwhile: the rows shown when it began, and those of their scripts
  // that changed (switched on or off elsewhere, say), built again at the end.
  "heldChanged": new Set(),
  "heldRows": new Set(),
  // Rows to build again: the same script with new files (refreshes).
  "refresh": new Set(),
  "scripts": new Set(),
  "timer": null,
};
const PENDING_ROWS_QUIET_MS = 300;
const PENDING_ROWS_MAX_WAIT_MS = 2000;
// A batch of rows, then a pause so clicks and scrolling are answered.
// (Ten at a time paused the browser for up to a quarter of a second.)
const PENDING_ROWS_PER_BATCH = 5;
const PENDING_ROWS_GAP_MS = 50;

/**
 * @param {Script}  aScript
 * @param {boolean} [aRefresh] - Its row is there: build it again.
 */
function queueScriptRow(aScript, aRefresh) {
  (aRefresh ? gPendingRows.refresh : gPendingRows.scripts).add(aScript);
  if (gPendingRows.held || gPendingRows.flushing) {
    // The import's end, or the next batch, takes it.
    return undefined;
  }
  let now = Date.now();
  if (gPendingRows.timer) {
    if (now - gPendingRows.firstQueued >= PENDING_ROWS_MAX_WAIT_MS) {
      return undefined;
    }
    clearTimeout(gPendingRows.timer);
  } else {
    gPendingRows.firstQueued = now;
  }
  gPendingRows.timer = setTimeout(addPendingRows, PENDING_ROWS_QUIET_MS);
}

/**
 * While an import runs, this page leaves it alone, and once it's over it
 * adds the rows of the scripts it doesn't show yet.  With the User Scripts
 * list showing, the page following each of the import's changes (even
 * without adding rows) took the import half again as long, and kept the
 * browser busy three times as long, as with the list closed.  Meanwhile
 * it only notes which of the rows shown change (heldObserver): once the
 * import is over, those are built again, and the rows of scripts removed
 * or replaced meanwhile go.  A script switched on or off elsewhere during
 * an import kept its old row before.
 *
 * @param {boolean} aHold
 */
function holdScriptRows(aHold) {
  let config = GM_util.getService().config;
  if (aHold == gPendingRows.held) {
    return undefined;
  }
  gPendingRows.held = aHold;
  if (aHold) {
    config.removeObserver(observer);
    gPendingRows.heldChanged.clear();
    gPendingRows.heldRows.clear();
    for (let item of gListView._listBox.childNodes) {
      if (item.mAddon) {
        gPendingRows.heldRows.add(item.mAddon.id);
      }
    }
    config.addObserver(heldObserver);
    return undefined;
  }
  config.removeObserver(heldObserver);
  config.addObserver(observer);
  // Addon id -> the script installed under it now.
  let listed = new Map();
  config.scripts.forEach(function (aScript) {
    listed.set(aScript.id + GM_CONSTANTS.scriptIDSuffix, aScript);
  });
  let shown = new Set();
  let gone = [];
  for (let item of gListView._listBox.childNodes) {
    if (item.mAddon) {
      shown.add(item.mAddon.id);
      if (!listed.has(item.mAddon.id)) {
        gone.push(item.mAddon);
      }
    }
  }
  gone.forEach(function (aAddon) {
    gListView.removeItem(aAddon);
  });
  gPendingRows.heldChanged.forEach(function (aScript) {
    if (listed.get(aScript.id + GM_CONSTANTS.scriptIDSuffix) === aScript) {
      gPendingRows.refresh.add(aScript);
    }
  });
  gPendingRows.heldChanged.clear();
  gPendingRows.heldRows.clear();
  config.scripts.forEach(function (aScript) {
    if (!aScript.needsUninstall
        && !shown.has(aScript.id + GM_CONSTANTS.scriptIDSuffix)) {
      gPendingRows.scripts.add(aScript);
    }
  });
  setEmptyWarningVisible();
  if ((gPendingRows.scripts.size || gPendingRows.refresh.size)
      && !gPendingRows.timer) {
    addPendingRows();
  }
}

/**
 * The config's listener while an import holds the list (holdScriptRows):
 * notes the shown rows whose scripts change, a set lookup per change
 * however many the import makes.
 */
var heldObserver = {
  "notifyEvent": function (aScript, aEvent) {
    if (((aEvent == "edit-enabled") || (aEvent == "modified"))
        && gPendingRows.heldRows.has(
            aScript.id + GM_CONSTANTS.scriptIDSuffix)) {
      gPendingRows.heldChanged.add(aScript);
    }
  },
};
// For the Import link (GM_backupImport), outside this scope.
window.GM_holdScriptRows = holdScriptRows;

function addPendingRows() {
  gPendingRows.timer = null;
  if (gPendingRows.held) {
    // holdScriptRows(false) adds them.
    gPendingRows.flushing = false;
    return undefined;
  }
  if (!isScriptView()) {
    // Another list is showing; the User Scripts one is built afresh, new
    // scripts included, when it is shown again.
    gPendingRows.scripts.clear();
    gPendingRows.refresh.clear();
    gPendingRows.flushing = false;
    return undefined;
  }
  let listBox = gListView._listBox;
  // The list may have been built afresh meanwhile (the view shown again).
  let shown = new Map();
  for (let item of listBox.childNodes) {
    if (item.mAddon) {
      shown.set(item.mAddon.id, item);
    }
  }
  let items = [];
  for (let script of gPendingRows.scripts) {
    gPendingRows.scripts.delete(script);
    let addon = ScriptAddonFactoryByScript(script);
    if (!shown.has(addon.id)) {
      shown.set(addon.id, null);
      items.push(createItem(addon));
    }
    if (items.length >= PENDING_ROWS_PER_BATCH) {
      break;
    }
  }
  let rebuilt = new Set();
  for (let script of gPendingRows.refresh) {
    if (items.length + rebuilt.size >= PENDING_ROWS_PER_BATCH) {
      break;
    }
    gPendingRows.refresh.delete(script);
    let id = script.id + GM_CONSTANTS.scriptIDSuffix;
    let oldItem = shown.get(id);
    if (oldItem && !rebuilt.has(id) && !gPendingRows.scripts.has(script)) {
      oldItem.parentNode.replaceChild(
          createItem(ScriptAddonFactoryByScript(script, true)), oldItem);
      rebuilt.add(id);
    }
  }
  if (items.length) {
    // Newest on top, where one row at a time used to put them.
    let batch = document.createDocumentFragment();
    for (let i = items.length - 1; i >= 0; i--) {
      batch.appendChild(items[i]);
    }
    listBox.insertBefore(batch, listBox.firstChild);
    gPendingRows.added = true;
    gListView.showEmptyNotice(false);
    // The new rows need to respect any active live-search filter.
    try {
      if (typeof gmLiveSearchInput == "function") {
        gmLiveSearchInput();
      }
    } catch (e) {}
  }
  setEmptyWarningVisible();
  gPendingRows.flushing =
      (gPendingRows.scripts.size + gPendingRows.refresh.size) > 0;
  if (gPendingRows.flushing) {
    gPendingRows.timer = setTimeout(addPendingRows, PENDING_ROWS_GAP_MS);
  } else if (gPendingRows.added) {
    // All in: put the new rows where the list's sort wants them (by
    // execution order, say), once, not after every batch.
    gPendingRows.added = false;
    applySort();
  }
}

// Set up an "observer" on the config, to keep the displayed items up to date
// with their actual state.
var observer = {
  "notifyEvent": function observer_notifyEvent(aScript, aEvent, aData) {
    let events = {
      "edit-enabled": "edit-enabled",
      "install": "install",
      "modified": "modified",
      "move": "move",
      "uninstall": "uninstall",
    };
    if (!events.hasOwnProperty(aEvent)) {
      // A stored value and the like: nothing here shows it.  Each one used
      // to rebuild the script's add-on and the empty-list notice, which
      // slowed every script's GM_setValue while this page was open.
      return undefined;
    }
    let _eventsAlsoDetail = [
      events["edit-enabled"],
      events["modified"],
    ];
    let type = 0;
    if (isScriptView()) {
      type = 1;
    }
    if (isScriptDetailView(aScript) && _eventsAlsoDetail.includes(aEvent)) {
      type = 2;
    }
    if (type == 0) {
      return undefined;
    }
    if ((type == 1) && gPendingRows.scripts.has(aScript)) {
      // Its row isn't built yet; it will be, from the script as it is then.
      if ((aEvent == events["uninstall"]) && !aData) {
        gPendingRows.scripts.delete(aScript);
        setEmptyWarningVisible();
      }
      return undefined;
    }

    var addon = ScriptAddonFactoryByScript(aScript);

    let item;
    switch (aEvent) {
      case events["edit-enabled"]:
        let callback;

        switch (type) {
          case 1:
            item = gListView.getListItemForID(addon.id);

            break;
          case 2:
            item = gDetailView;

            break;
        }
        if (!item) {
          GM_util.logError(
              GM_CONSTANTS.info.scriptHandler + " - " + '"' + aScript.id + '":'
              + "\n" + '"notifyEvent" - "' + aEvent + '" - item: ' + item,
              true, aScript.fileURL, null);
          break;
        }
        callback = aData ? item.onEnabled : item.onDisabled;
        if (!callback) {
          // This observer triggers in the case of an uninstall undo.
          // But does not need to - and can not - run.
          // Ignore this case.
          break;
        }
        if (type == 2) {
          // The same add-on (isScriptDetailView), so this only refreshes
          // the pane.  An installed add-on is never "remote" (the second
          // argument), as in the platform's own calls: true hid the
          // Automatic Updates row of an edited script once it was toggled.
          item._updateView(addon, false);
        } else {
          item.userDisabled = !aData;
        }
        callback.call(item);

        break;
      case events["install"]:
        queueScriptRow(aScript);

        break;
      case events["move"]:
        // Refresh every richlistitem's executionIndex attribute and
        // re-apply the sort, mirroring what reorderScriptExecution()
        // does after its own config.move() call.  This makes the AOM
        // row order reflect any caller of config.move() — including
        // the per-script Options dialog (scriptPrefs.js) where the
        // user picks a position from the dropdown.  Pre-fix, only the
        // right-click "Execute first/sooner/later/last" path worked,
        // because it manually invoked this same logic; the Options
        // dialog called config.move() but the row order didn't redraw
        // until the user switched tabs.
        AddonManager.getAddonsByTypes(
            [GM_CONSTANTS.scriptAddonType], function (aAddons) {
          for (let i = 0, iLen = aAddons.length; i < iLen; i++) {
            let movedAddon = aAddons[i];
            if (addonExecutesRichlistitem(movedAddon)) {
              setRichlistitemExecutionIndex(movedAddon);
            }
          }
          applySort();
          let richlistbox = document.getElementById("addon-list");
          if (richlistbox && richlistbox.currentItem) {
            richlistbox.ensureElementIsVisible(richlistbox.currentItem);
          }
        });
        break;
      case events["modified"]:
        if (!aData) {
          // Settings changed elsewhere: the Options window's OK, or a
          // local edit that switched Automatic Updates off.  The detail
          // pane re-reads its Automatic Updates radio.
          if (type == 2) {
            gDetailView.onPropertyChanged(["applyBackgroundUpdates"]);
          }
          break;
        }
        if (type == 2) {
          // A new id (renamed in an edit or update): the list replaces
          // the row; the detail pane stays as it is.
          break;
        }
        if (aData == aScript.id) {
          // The same script with new files (an @icon fetched after an
          // import, an update's): its row is built again with the next
          // batch, once however many such changes come in.  Built at
          // once, on top of the batches filling the list after an
          // import, it paused the browser for up to a third of a second.
          queueScriptRow(aScript, true);
          break;
        }
        var oldAddon = ScriptAddonFactoryByScript({
          "id": aData,
        });
        if (!oldAddon) {
          break;
        }
        addon = ScriptAddonFactoryByScript(aScript, true);

        // Use old and new the addon references to update the view.
        item = createItem(addon);
        let oldItem = gListView.getListItemForID(oldAddon.id);
        if (oldItem) {
          oldItem.parentNode.replaceChild(item, oldItem);
        }

        break;
      case events["uninstall"]:
        if (!aData) {
          // In this observer context, "aData" is a boolean,
          // true means the uninstall happened "for update".
          // If it was _not_ for update, remove this item from the UI.
          gListView.removeItem(addon);
        }

        break;
    }

    setEmptyWarningVisible();
  },
};

// \\ // \\ // \\ // \\ // \\ // \\ // \\ // \\ // \\ // \\ // \\ // \\ // \\ //

function addonIsInstalledScript(aAddon) {
  if (!aAddon) {
    return false;
  }
  if (aAddon.type != GM_CONSTANTS.scriptAddonType) {
    return false;
  }
  if (aAddon._script.needsUninstall) {
    return false;
  }

  return true;
};

function isScriptView() {
  return gViewController.currentViewId == GM_CONSTANTS.scriptViewID;
}

/**
 * @param {Script} aScript - A script an event is about.
 * @returns {boolean} Whether the detail pane shows that script.  It shows
 *   one add-on at a time, and updating it for another script switched the
 *   pane to that one (its buttons then acted on it).
 */
function isScriptDetailView(aScript) {
  return !!gDetailView._addon && !!aScript
      && (gDetailView._addon.id == aScript.id + GM_CONSTANTS.scriptIDSuffix);
}

function addonExecutesRichlistitem(aAddon) {
  return !(typeof aAddon.richlistitem == "undefined");
}

function addonExecutesNonFirst(aAddon) {
  if (!aAddon) {
    return false;
  }
  if (aAddon.type != GM_CONSTANTS.scriptAddonType) {
    return false;
  }

  return (aAddon.executionIndex != 0) && addonExecutesRichlistitem(aAddon);
}

function addonExecutesNonLast(aAddon) {
  if (!aAddon) {
    return false;
  }
  if (aAddon.type != GM_CONSTANTS.scriptAddonType) {
    return false;
  }

  return ((GM_util.getService().config.scripts.length - 1)
      != aAddon.executionIndex) && addonExecutesRichlistitem(aAddon);
}

function addonUpdateCanBeAllowed(aAddon) {
  if (!aAddon) {
    return false;
  }
  if (aAddon.type != GM_CONSTANTS.scriptAddonType) {
    return false;
  }

  return aAddon._script.isRemoteUpdateAllowed(false);
}

function addonUpdateCanBeForced(aAddon) {
  if (!aAddon) {
    return false;
  }
  if (aAddon.type != GM_CONSTANTS.scriptAddonType) {
    return false;
  }
  let script = aAddon._script;

  // Can be forced if non-forced isn't allowed, but forced is.
  return !script.isRemoteUpdateAllowed(false)
      && script.isRemoteUpdateAllowed(true);
}

function sortedByExecOrder() {
  return document.getElementById("greasemonkey-sort-bar")
      .getElementsByAttribute("sortBy", "executionIndex")[0]
      .hasAttribute("checkState");
};

function focus() {
  // When the window gains focus, it might be from switching to an editor
  // and back, so scan for updated scripts.
  GM_util.getService().config.updateModifiedScripts();
}

/**
 * Keeps what is typed into one of our text boxes in about:addons in that
 * box.  about:addons moves the focus to its own search box on any "/"
 * typed in its page (gHeader.onKeyPress listens on the whole page), which
 * cut an address typed into Install from URL off after "http:/" (#27).
 * Characters stop here; shortcuts (Ctrl / Alt / Meta), Enter and Escape
 * still pass.
 *
 * @param {KeyboardEvent} aEvent - A keypress on the box.
 */
function keepTypingInBox(aEvent) {
  if (aEvent.charCode && !aEvent.ctrlKey && !aEvent.altKey
      && !aEvent.metaKey) {
    aEvent.stopPropagation();
  }
}

function init() {
  GM_util.getService().config.addObserver(observer);

  ["gm-install-url-input", "gm-live-search"].forEach(function (aId) {
    let box = document.getElementById(aId);
    if (box) {
      box.addEventListener("keypress", keepTypingInBox, false);
    }
  });

  gViewController.commands.cmd_userscript_edit = {
      "isEnabled": addonIsInstalledScript,
      "doCommand": function (aAddon) {
        GM_util.openInEditor(aAddon._script);
      }
    };
  gViewController.commands.cmd_userscript_show = {
      "isEnabled": addonIsInstalledScript,
      "doCommand": function (aAddon) {
        GM_openFolder(aAddon._script.file);
      }
    };
  gViewController.commands.cmd_userscript_remove = {
      "isEnabled": addonIsInstalledScript,
      "doCommand": function (aAddon) {
        // The addon's own uninstall() marks PENDING_UNINSTALL and fires
        // onUninstalling, so the Add-ons Manager shows its "removed —
        // Undo" affordance (cancelUninstall reverts).  The generic
        // cmd_uninstallItem removed immediately; this matches the row
        // Remove button instead.
        aAddon.uninstall();
      }
    };
  // The platform's Options command drives the list row's Options button
  // and the detail pane's (#detail-prefs-btn, through the
  // <command id="cmd_showItemPreferences"> it observes).  Its isEnabled()
  // refuses inactive add-ons, so for a disabled script the row button did
  // nothing and the detail button was hidden (.addon-control[disabled]
  // is display:none).  A disabled script's options are still worth
  // opening, so user scripts get their own rule and our non-modal,
  // de-duplicated window.  Greasemonkey's own Options opens its modeless
  // Preferences directly: the original command opens it modal, and that
  // copy had to close itself and open the modeless one, so two windows
  // showed.  Every other add-on is handed to the original command
  // unchanged.  The AOM looks commands up by name on every use, so
  // replacing the entry is enough.
  let platformShowItemPreferences =
      gViewController.commands.cmd_showItemPreferences;
  gViewController.commands.cmd_showItemPreferences = {
      "isEnabled": function (aAddon) {
        if (aAddon && (aAddon.type == GM_CONSTANTS.scriptAddonType)) {
          return addonIsInstalledScript(aAddon);
        }
        return platformShowItemPreferences.isEnabled(aAddon);
      },
      "doCommand": function (aAddon) {
        if (aAddon && (aAddon.type == GM_CONSTANTS.scriptAddonType)) {
          GM_util.openScriptOptions(aAddon._script);
          return undefined;
        }
        if (aAddon && (aAddon.id == GM_CONSTANTS.addonGUID)
            && GM_util.openOptions()) {
          return undefined;
        }
        return platformShowItemPreferences.doCommand(aAddon);
      }
    };

  gViewController.commands.cmd_userscript_execute_first = {
      "isEnabled": addonExecutesNonFirst,
      "doCommand": function (aAddon) {
        reorderScriptExecution(aAddon, -(EXECUTION_INDEX_MAX));
      }
    };
  gViewController.commands.cmd_userscript_execute_sooner = {
      "isEnabled": addonExecutesNonFirst,
      "doCommand": function (aAddon) {
        reorderScriptExecution(aAddon, -1);
      }
    };
  gViewController.commands.cmd_userscript_execute_later = {
      "isEnabled": addonExecutesNonLast,
      "doCommand": function (aAddon) {
        reorderScriptExecution(aAddon, 1);
      }
    };
  gViewController.commands.cmd_userscript_execute_last = {
      "isEnabled": addonExecutesNonLast,
      "doCommand": function (aAddon) {
        reorderScriptExecution(aAddon, EXECUTION_INDEX_MAX);
      }
    };

  gViewController.commands.cmd_userscript_manualFindItemUpdates = {
      "isEnabled": addonUpdateCanBeAllowed,
      "doCommand": function (aAddon) {
        // If the script has local edits, warn the user that proceeding
        // will overwrite their changes.  Matches Violentmonkey's
        // confirmManualUpdate flow (see Issue #9).
        let script = aAddon._script;
        let hasLocalEdits = script
            && (script._modifiedTime > script._installTime);
        if (hasLocalEdits) {
          let result = confirm(
              GM_CONSTANTS.localeStringBundle.createBundle(
                    GM_CONSTANTS.localeGmAddonsProperties)
                    .GetStringFromName("confirmForceUpdate"));
          if (!result) {
            return;
          }
          // User confirmed: overwrite edits.  forceUpdate=true ensures
          // the enabled/scheme guards don't re-block us if the script is
          // also currently disabled.
          aAddon.forceUpdate = true;
          gViewController.commands.cmd_findItemUpdates.doCommand(aAddon);
          aAddon.forceUpdate = false;
          return;
        }
        // A click: findUpdates() gets UPDATE_WHEN_USER_REQUESTED, so it
        // checks even with Automatic Updates Off.
        gViewController.commands.cmd_findItemUpdates.doCommand(aAddon);
      }
  };

  gViewController.commands.cmd_userscript_forcedFindItemUpdates = {
      "isEnabled": addonUpdateCanBeForced,
      "doCommand": function (aAddon) {
        let result = confirm(
            GM_CONSTANTS.localeStringBundle.createBundle(
                  GM_CONSTANTS.localeGmAddonsProperties)
                  .GetStringFromName("confirmForceUpdate"));
        if (result) {
          aAddon.forceUpdate = true;
          gViewController.commands.cmd_findItemUpdates.doCommand(aAddon);
          aAddon.forceUpdate = false;
        }
      }
  };

  window.addEventListener("ViewChanged", onViewChanged, false);
  // Initialize on load as well as when it changes later.
  onViewChanged();

  document.getElementById("addonitem-popup").addEventListener(
      "popupshowing", onPopupShowing, false);

  document.getElementById("greasemonkey-sort-bar").addEventListener(
      "command", onSortersClicked, false);
  applySort();

  updateRecoverOrphansLink();

  // Apply the about:config UI visibility toggles (Import/Export, search).
  gmApplyManagerPrefs();

  // Wire up the opt-in responsive (two-row-when-narrow) header.  No-op unless
  // extensions.greasemonkey.manager.responsiveHeader.enabled is true.
  gmSetupResponsiveHeader();
};

function getSortBy(aButtons) {
  let sortBy = GM_prefRoot.getValue("sortBy", SORT_BY.valueDef);
  let sortByValue = sortBy.replace(SORT_BY.checkStateReverse, "");
  let sortByCheckStateAscending =
      !(sortBy.substring(0, 1) == SORT_BY.checkStateReverse);

  // Remove checkState from all buttons.
  for (let i = 0, iLen = aButtons.length; i < iLen; i++) {
    let el = aButtons[i];
    el.removeAttribute("checkState");
  }

  let button = null;
  for (let i = 0, iLen = aButtons.length; i < iLen; i++) {
    button = aButtons[i];
    if (button.getAttribute("sortBy") == sortByValue) {
      button.setAttribute("checkState",
      (sortByCheckStateAscending
          ? SORT_BY.checkStateValueAscending
          : SORT_BY.checkStateValueDescending));
      break;
    }
  }

  return button;
}

function setSortBy(aButton) {
  let ascending = SORT_BY.checkStateValueDescending
      != aButton.getAttribute("checkState");

  GM_prefRoot.setValue(
      "sortBy",
      (!ascending ? SORT_BY.checkStateReverse : "")
      + aButton.getAttribute("sortBy"));
}

function onSortersClicked(aEvent) {
  if (aEvent.target.tagName != "button") {
    return undefined;
  }
  let button = aEvent.target;

  let checkState = button.getAttribute("checkState");

  // Remove checkState from all buttons.
  let buttons = document.getElementById("greasemonkey-sort-bar")
      .getElementsByTagName("button");
  for (let i = 0, el = null; el = buttons[i]; i++) {
    el.removeAttribute("checkState");
  }

  // Toggle state of this button.
  if (checkState == SORT_BY.checkStateValueAscending) {
    button.setAttribute("checkState", SORT_BY.checkStateValueDescending);
  } else {
    button.setAttribute("checkState", SORT_BY.checkStateValueAscending);
  }

  setSortBy(button);

  applySort();
};

function applySort() {
  if (gViewController.currentViewId != GM_CONSTANTS.scriptViewID) {
    return undefined;
  }

  // Find checked button.
  let buttons = document.getElementById("greasemonkey-sort-bar")
      .getElementsByTagName("button");
  getSortBy(buttons);
  let button = null;
  for (let i = 0; button = buttons[i]; i++) {
    if (button.hasAttribute("checkState")) {
      break;
    }
  }

  let ascending = SORT_BY.checkStateValueDescending
      != button.getAttribute("checkState");
  let sortBy = button.getAttribute("sortBy").split(",");

  setSortBy(button);

  let list = document.getElementById("addon-list");
  let elements = Array.slice(list.childNodes, 0);
  sortElements(elements, sortBy, ascending);
  while (list.lastChild) {
    list.removeChild(list.lastChild);
  }
  elements.forEach(function (aElm) {
    list.appendChild(aElm);
  });

  // Re-apply the live-search filter so re-ordering doesn't make
  // hidden rows reappear.  No-op if the search box is empty.
  try {
    if (typeof gmLiveSearchInput == "function") gmLiveSearchInput();
  } catch (e) {}
};

function onViewChanged(aEvent) {
  if (gViewController.currentViewId == GM_CONSTANTS.scriptViewID) {
    document.documentElement.classList.add("greasemonkey");
    setEmptyWarningVisible();
    applySort();
    // The User Scripts pane just became visible (and laid out) — re-check
    // whether the responsive header should stack.  No-op when the pref is off.
    gmScheduleHeaderEval();
  } else {
    document.documentElement.classList.remove("greasemonkey");
  }
  updateDetailEditButton();
};

/**
 * Shows / hides the "Edit" button next to the built-in Options button in
 * the Add-ons Manager detail (About) pane.  The button only makes sense
 * for Greasemonkey user scripts (they have an on-disk .user.js file that
 * the user's configured external editor can open), so we hide it for
 * every other add-on type and for non-detail views.
 *
 * Wired to cmd_userscript_edit via the command= attribute on the button
 * itself (see addonsOverlay.xul), so no click handler is needed here —
 * the command dispatcher uses gDetailView._addon as its argument.
 */
function updateDetailEditButton() {
  let btn = document.getElementById("gm-detail-edit-btn");
  if (!btn) { return; }

  let viewId = gViewController.currentViewId;
  let isDetail = viewId
      && (viewId.indexOf(GM_CONSTANTS.scriptViewIDDetailPrefix) == 0);
  if (!isDetail) {
    btn.hidden = true;
    return;
  }

  let addon = null;
  try {
    // gDetailView is the extensions.js view controller for the detail
    // pane.  Its _addon is the add-on currently being shown.
    if (typeof gDetailView != "undefined" && gDetailView) {
      addon = gDetailView._addon || null;
    }
  } catch (e) {
    addon = null;
  }

  btn.hidden = !(addon && (addon.type == GM_CONSTANTS.scriptAddonType));
};

function onPopupShowing(aEvent) {
  // e.g. the restart to gDetailView - aAddon.richlistitem is undefined
  gViewController.updateCommands();

  // Flip the first context-menu item between Enable and Disable based on
  // the right-clicked script's state, pointing it at the matching AOM
  // command.  The add-on comes from the current view, as the Add-ons
  // Manager's own menu takes it: the list, search results or the detail
  // pane (addon-list's selection is stale outside the list).  With none,
  // the item goes back to its default (Disable), and the AOM command's own
  // isEnabled guard still applies.
  let toggle = document.getElementById("gm-context-toggle");
  if (!toggle) {
    return undefined;
  }
  let addon = null;
  try {
    addon = gViewController.currentViewObj.getSelectedAddon();
  } catch (e) {
    // No view yet.
  }
  let disabled = !!addon && !!addon.userDisabled;
  toggle.setAttribute("label",
      toggle.getAttribute(disabled ? "enablelabel" : "disablelabel"));
  toggle.setAttribute("command",
      disabled ? "cmd_enableItem" : "cmd_disableItem");
};

function setEmptyWarningVisible() {
  let emptyWarning = document.getElementById("user-script-list-empty");
  emptyWarning.collapsed = !!GM_util.getService().config.scripts.length;
}

function selectScriptExecOrder() {
  if (sortedByExecOrder()) {
    return undefined;
  }

  let button = document.getElementById("greasemonkey-sort-bar")
      .getElementsByAttribute("sortBy", "executionIndex")[0];
  // Sort the script list by execution order.
  onSortersClicked({
    "target": button,
  });
};

function reorderScriptExecution(aAddon, aMoveBy) {
  selectScriptExecOrder();
  GM_util.getService().config.move(aAddon._script, aMoveBy);
  AddonManager.getAddonsByTypes(
      [GM_CONSTANTS.scriptAddonType], function (aAddons) {
    // Fix all the "executionOrder" attributes.
    for (let i = 0, iLen = aAddons.length; i < iLen; i++) {
      let addon = aAddons[i];
      setRichlistitemExecutionIndex(addon);
    }
    // Re-sort the list, with these fixed attributes.
    applySort();
    // Ensure the selected element is still visible.
    let richlistbox = document.getElementById("addon-list");
    richlistbox.ensureElementIsVisible(richlistbox.currentItem);
  });
};

function setRichlistitemExecutionIndex(aAddon) {
  // String format with leading zeros, so it will sort properly.
  let str = aAddon.executionIndex.toString();
  while (str.length < (EXECUTION_INDEX_MAX.toString().length + 1)) {
    str = "0" + str;
  }
  aAddon.richlistitem.setAttribute("executionIndex", str);
};

function setRichlistitemNamespace(aAddon) {
  aAddon.richlistitem.setAttribute("namespace", aAddon.namespace);
};

function unload() {
  var GM_config = GM_util.getService().config;
  // Since .getAddonsByTypes() is asynchronous,
  // AddonManager gets destroyed by the time the callback runs.
  // Cache this value we need from it.
  var pending_uninstall = AddonManager.PENDING_UNINSTALL;

  AddonManager.getAddonsByTypes(
      [GM_CONSTANTS.scriptAddonType], function (aAddons) {
    let didUninstall = false;
    for (let i = 0, addon = null; addon = aAddons[i]; i++) {
      if (addon.pendingOperations & pending_uninstall) {
        addon.performUninstall();
        didUninstall = true;
      }
    }
    // Guarantee that the config.xml is saved to disk.
    if (didUninstall) {
      GM_config.save(true);
    }
  });

  // Closed during an import from this page: its lighter listener is the
  // one in place (holdScriptRows).
  GM_config.removeObserver(gPendingRows.held ? heldObserver : observer);
};
})();

/**
 * Live-search filter for the Greasemonkey tab in about:addons (3.7.0).
 * Walks #addon-list and toggles `hidden` on every richlistitem whose
 * name / namespace / description / id does NOT contain the query.
 *
 * Lives at module scope because XUL inline `oninput="…"` is evaluated
 * in the document's global, not inside the IIFE above.
 *
 * Independent of the AOM's own top-right "Search all add-ons" box —
 * that one navigates to a different view; ours just filters in place
 * so the user can sort + scope at the same time.
 */
function gmLiveSearchInput() {
  let input = document.getElementById("gm-live-search");
  if (!input) return;
  let q = (input.value || "").toLowerCase().trim();
  let list = document.getElementById("addon-list");
  if (!list) return;

  // childNodes covers both legacy XUL trees and modern DOM-rooted lists.
  let nodes = list.childNodes;
  for (let i = 0; i < nodes.length; i++) {
    let r = nodes[i];
    if (!r || r.localName != "richlistitem") continue;
    if (!q) {
      r.hidden = false;
      continue;
    }
    let hay = ((r.getAttribute("name")        || "") + "\n"
             + (r.getAttribute("namespace")   || "") + "\n"
             + (r.getAttribute("description") || "") + "\n"
             + (r.getAttribute("value")       || "") + "\n"
             + (r.getAttribute("version")     || ""))
        .toLowerCase();
    r.hidden = (hay.indexOf(q) < 0);
  }
}

function GM_openUserscriptsOrg() {
  let chromeWin = GM_util.getBrowserWindow();
  chromeWin.gBrowser.selectedTab = chromeWin.gBrowser.addTab(
      "http://wiki.greasespot.net/User_Script_Hosting");
  /*
  chromeWin.gBrowser.selectedTab = chromeWin.gBrowser.addTab(
      GM_CONSTANTS.dataUserScriptHosting);
  */
}

// ── "New…" split-menu actions ───────────────────────────────────────────────

// Open a script-host site in a new browser tab (GreasyFork / OpenUserJS /
// GitHub Gist).  Same mechanism GM_openUserscriptsOrg uses.
function GM_openSite(aUrl) {
  let chromeWin = GM_util.getBrowserWindow();
  chromeWin.gBrowser.selectedTab = chromeWin.gBrowser.addTab(aUrl);
}

// "Install from URL…" — open the small dismissible panel anchored to the
// New… button.  Clicking outside or Cancel hides it (autohide panel).
function GM_installFromUrlShow() {
  let input = document.getElementById("gm-install-url-input");
  if (input) {
    input.value = "";
  }
  let panel = document.getElementById("gm-install-url-panel");
  if (!panel) {
    return;
  }
  let anchor = document.getElementById("gm-new-menu");
  if (anchor) {
    panel.openPopup(anchor, "after_start", 0, 0, false, false);
  } else {
    panel.openPopup(null, "", 0, 0, false, false);
  }
}

// Install the typed URL through the standard install dialog (the same path
// drag-and-drop uses at GM_onDrop), then close the panel.  An unparseable
// or non-http(s)/file URL is rejected up front with the same localized
// "Invalid URL" message GM uses elsewhere, instead of failing silently.
function GM_installFromUrlGo() {
  let input = document.getElementById("gm-install-url-input");
  let panel = document.getElementById("gm-install-url-panel");
  let url = input ? input.value.trim() : "";
  if (!url) {
    return;
  }
  let valid = false;
  try {
    let uri = Services.io.newURI(url, null, null);
    valid = (uri.scheme == "http" || uri.scheme == "https"
        || uri.scheme == "file");
  } catch (e) {
    valid = false;
  }
  if (!valid) {
    let bundle = GM_CONSTANTS.localeStringBundle.createBundle(
        GM_CONSTANTS.localeGreasemonkeyProperties);
    Services.prompt.alert(null, "Greasemonkey",
        bundle.GetStringFromName("error.invalidUrl").replace("%1", url));
    return;
  }
  if (panel) {
    panel.hidePopup();
  }
  GM_util.showInstallDialog(url);
}

// Open the "New…" dropdown anchored under its text-link.  (We use a
// text-link + JS-opened menupopup instead of a <button type="menu"> so it
// visually matches the neighbouring Export All… / Import… links.)
function GM_newMenuShow(aEvent) {
  let popup = document.getElementById("gm-new-menu-popup");
  let anchor = document.getElementById("gm-new-menu");
  if (popup && anchor) {
    popup.openPopup(anchor, "after_start", 0, 0, false, false);
  }
}

// Honour the about:config UI toggles (manager.importExport.enabled /
// manager.search.enabled): hide the Import/Export links and/or the live-
// search box when turned off.  Read when the User Scripts pane inits;
// changing the pref takes effect on the next about:addons open.
function gmApplyManagerPrefs() {
  try {
    let showIE = GM_prefRoot.getValue("manager.importExport.enabled", true);
    let showSearch = GM_prefRoot.getValue("manager.search.enabled", true);
    let exportLink = document.getElementById("gm-export-all");
    let importLink = document.getElementById("gm-import");
    if (exportLink) { exportLink.hidden = !showIE; }
    if (importLink) { importLink.hidden = !showIE; }
    let searchBox = document.getElementById("gm-live-search");
    if (searchBox) { searchBox.hidden = !showSearch; }
  } catch (e) {
    Components.utils.reportError(
        "Greasemonkey: applying manager UI prefs failed: " + e);
  }
}

// ── Opt-in responsive header (manager.responsiveHeader.enabled) ──────────────
// Default OFF: the sort bar stays the classic single row, exactly as it has
// always been.  When the pref is true we watch the header's width and toggle
// the "gm-sortbar-stacked" class (see addons.css) whenever the single row
// would overflow — so the actions and the search/sort controls wrap onto two
// rows instead of the sort buttons being cropped off the right edge.
//
// We measure the two groups' natural widths directly rather than relying on a
// CSS media-query breakpoint, so the decision is correct in any locale, font
// size, or zoom level, and regardless of the category sidebar's width.

var gmResponsiveHeaderEnabled = false;
var gmHeaderEvalPending = false;

function gmSetupResponsiveHeader() {
  try {
    gmResponsiveHeaderEnabled =
        GM_prefRoot.getValue("manager.responsiveHeader.enabled", false);
  } catch (e) {
    gmResponsiveHeaderEnabled = false;
  }
  if (!gmResponsiveHeaderEnabled) {
    return;
  }
  // Re-evaluate on window resize (this also fires on full-page zoom, which
  // shrinks the CSS-pixel viewport) — and once now.
  window.addEventListener("resize", gmScheduleHeaderEval, false);
  gmScheduleHeaderEval();
}

// Coalesce bursts of resize events into a single evaluation on the next tick.
function gmScheduleHeaderEval() {
  if (!gmResponsiveHeaderEnabled || gmHeaderEvalPending) {
    return;
  }
  gmHeaderEvalPending = true;
  window.setTimeout(gmEvaluateHeader, 0);
}

function gmEvaluateHeader() {
  gmHeaderEvalPending = false;
  if (!gmResponsiveHeaderEnabled) {
    return;
  }
  // The bar only exists / is laid out on the User Scripts pane.
  if (gViewController.currentViewId != GM_CONSTANTS.scriptViewID) {
    return;
  }
  let bar = document.getElementById("greasemonkey-sort-bar");
  let actions = document.getElementById("gm-sortbar-actions");
  let listControls = document.getElementById("gm-sortbar-listcontrols");
  if (!bar || !actions || !listControls) {
    return;
  }
  // Measure the groups' natural widths in the UN-stacked state.  Removing the
  // class and re-adding it within this one synchronous function never paints
  // an intermediate frame, so there is no flicker.
  if (bar.classList.contains("gm-sortbar-stacked")) {
    bar.classList.remove("gm-sortbar-stacked");
  }
  let have = bar.getBoundingClientRect().width;
  if (have < 1) {
    // Not laid out yet (e.g. pane hidden) — leave it single-row.
    return;
  }
  // 24px slack covers the .view-header padding and a minimum inter-group gap,
  // and doubles as hysteresis so the layout doesn't oscillate at the edge.
  let need = actions.getBoundingClientRect().width
      + listControls.getBoundingClientRect().width + 24;
  if (need > have) {
    bar.classList.add("gm-sortbar-stacked");
  }
}

// Lazy scope for the backup module so we don't pay the import cost until
// the user actually clicks Export or Import.
var GM_backup_scope = null;
function GM_backup_get() {
  if (!GM_backup_scope) {
    GM_backup_scope = {};
    Components.utils.import(
        "chrome://greasemonkey-modules/content/backup.js", GM_backup_scope);
  }
  return GM_backup_scope;
}

function GM_backup_defaultFilename() {
  // greasemonkey-YYYY-MM-DD.zip
  let d = new Date();
  let pad = function (n) { return (n < 10 ? "0" : "") + n; };
  return "greasemonkey-"
      + d.getFullYear() + "-"
      + pad(d.getMonth() + 1) + "-"
      + pad(d.getDate()) + ".zip";
}

function GM_backup_stringBundle() {
  return Components.classes[
      "@mozilla.org/intl/stringbundle;1"]
      .getService(Components.interfaces.nsIStringBundleService)
      .createBundle(
          "chrome://greasemonkey/locale/gmAddons.properties");
}

function GM_backupExport() {
  let fp = Components.classes["@mozilla.org/filepicker;1"]
      .createInstance(Components.interfaces.nsIFilePicker);
  fp.init(window,
      GM_backup_stringBundle().GetStringFromName("backup.exportTitle"),
      Components.interfaces.nsIFilePicker.modeSave);
  fp.defaultString = GM_backup_defaultFilename();
  // Without defaultExtension some pickers (GTK notably) save the file
  // extensionless when the user types a bare name — which the import
  // picker's *.zip filter would then hide.
  fp.defaultExtension = "zip";
  fp.appendFilter("ZIP archive", "*.zip");

  // nsIFilePicker's show() is synchronous on Pale Moon/Basilisk.
  let result = fp.show();
  if (result != Components.interfaces.nsIFilePicker.returnOK
      && result != Components.interfaces.nsIFilePicker.returnReplace) {
    return;
  }

  let backup = GM_backup_get();
  backup.GM_BackupExport(fp.file, /* includeValues */ true,
      function (aSuccess, aCount, aErr) {
    let bundle = GM_backup_stringBundle();
    if (aSuccess) {
      let msg = bundle.GetStringFromName("backup.exported")
          .replace("%1", aCount)
          .replace("%2", fp.file.path);
      // Per-script export problems (missing source file, zip entry
      // failures) used to be swallowed here — the user saw a clean
      // success dialog for an incomplete backup.
      if (aErr) {
        msg += "\n\n" + aErr.split("; ").join("\n");
      }
      alert(msg);
    } else {
      let msg = bundle.GetStringFromName("backup.failed")
          .replace("%1", aErr || "");
      alert(msg);
    }
  });
}

function GM_backupImport() {
  let fp = Components.classes["@mozilla.org/filepicker;1"]
      .createInstance(Components.interfaces.nsIFilePicker);
  fp.init(window,
      GM_backup_stringBundle().GetStringFromName("backup.importTitle"),
      Components.interfaces.nsIFilePicker.modeOpen);
  fp.appendFilter("ZIP archive", "*.zip");

  let result = fp.show();
  if (result != Components.interfaces.nsIFilePicker.returnOK) {
    return;
  }

  // PARKED for 3.9: the selective-import dialog (preview + per-script
  // checkboxes + overwrite/values/settings toggles + pre-import safety
  // snapshot) needs more fine-tuning before release.  Re-enable by
  // restoring the openDialog() call below and removing the direct import.
  // The dialog (content/importDialog.{xul,js}) and the backup.js machinery
  // it drives (GM_BackupPreview, the options argument, overwrite, snapshot)
  // all remain in the tree, just unreferenced.
  //
  // window.openDialog(
  //     "chrome://greasemonkey/content/importDialog.xul",
  //     "greasemonkey-import-dialog",
  //     "chrome,dialog,modal,centerscreen,resizable",
  //     { "file": fp.file });

  // 3.9 ships the straight import: install every parsable script (skipping
  // ones already installed), restore their stored values, no snapshot.
  let backup = GM_backup_get();
  // While it runs, the list waits for its new rows, and the Import link
  // gives way to the progress.
  let importLink = document.getElementById("gm-import");
  let progress = document.getElementById("gm-import-progress");
  let showImporting = function (aShow) {
    importLink.hidden = aShow;
    progress.hidden = !aShow;
    progress.value = recoverString("backup.importing", "Importing…");
  };
  GM_holdScriptRows(true);
  showImporting(true);
  backup.GM_BackupImport(fp.file, {
    "onProgress": function (aIndex, aTotal) {
      progress.value = recoverString("backup.importProgress",
          "Importing %1 of %2…", [aIndex + 1, aTotal]);
    },
    "skipSnapshot": true,
  }, function (aSuccess, aResult, aErr) {
    showImporting(false);
    GM_holdScriptRows(false);
    let bundle = GM_backup_stringBundle();
    if (!aSuccess) {
      alert(bundle.GetStringFromName("backup.failed").replace("%1", aErr || ""));
      return;
    }
    let msg = bundle.GetStringFromName("backup.imported")
        .replace("%1", aResult.imported)
        .replace("%2", aResult.skipped);
    if (aResult.fetching) {
      msg += "\n\n" + recoverString("backup.stillFetching",
          "%1 of them are still downloading their @require files and icons,"
          + " and start working as those arrive.", [aResult.fetching]);
    }
    if (aResult.errors && aResult.errors.length) {
      // As many as fit; all of them in the Browser Console (an import of
      // many scripts pushed the alert's OK button off the screen).
      let list = alertProblemList(aResult.errors);
      msg += "\n\n" + list.text;
      if (list.omitted) {
        msg += list.separator + recoverString("recoverOrphans.moreInConsole",
            "…and %1 more: the full list is in the Browser Console.",
            [list.omitted]);
        Services.console.logStringMessage(
            bundle.GetStringFromName("backup.importTitle") + "\n\n" + list.full);
      }
    }
    alert(msg);
  });
}

/**
 * A Recover Orphans string from gmAddons.properties, or aFallback (its
 * English) when this locale doesn't have it yet.  %1, %2... are replaced
 * by aArgs, taken literally.
 *
 * @param {string} aKey
 * @param {string} aFallback
 * @param {Array}  [aArgs]
 * @returns {string}
 */
function recoverString(aKey, aFallback, aArgs) {
  let text = aFallback;
  try {
    text = GM_backup_stringBundle().GetStringFromName(aKey);
  } catch (e) {
    // Not in this locale yet.
  }
  (aArgs || []).forEach(function (aArg, aIndex) {
    text = text.split("%" + (aIndex + 1)).join(String(aArg));
  });
  return text;
}

/**
 * Shows "Recover N orphan(s)..." when a fresh scan of <profile>/gm_scripts/
 * finds orphaned script folders (see GM_recoverOrphans), with the count,
 * and hides it otherwise.  A fresh scan, not the startup one: after a
 * recovery the recovered folders end in ".recovered" and drop out.
 */
function updateRecoverOrphansLink() {
  let recoverLink = document.getElementById("gm-recover-orphans");
  if (!recoverLink) {
    return;
  }
  try {
    let n = GM_util.getService().config.refreshOrphans().length;
    recoverLink.hidden = (n == 0);
    if (n) {
      recoverLink.setAttribute("value", recoverString("recoverOrphans.label",
          "Recover #1 orphan(s)...").replace("#1", n));
      recoverLink.setAttribute("tooltiptext", recoverString(
          "recoverOrphans.tooltip", "Reinstall script directories that "
          + "exist in gm_scripts/ but have no entry in config.xml"));
    }
  } catch (e) {
    // Non-fatal: the User Scripts pane still renders.
    Components.utils.reportError(
        "Greasemonkey: orphan-link update failed: " + e);
  }
}

/** How many orphans the confirmation names before "…and N more". */
const RECOVER_ORPHANS_LISTED = 15;

/**
 * About how many lines of per-script results a summary alert (Recover
 * Orphans, backup import) shows before "…and N more".  The alert can't
 * scroll or be resized: it grows with its text, and with a long list its
 * OK button went below the screen.  Lines, not entries, because a failed
 * download takes three or four.
 */
const ALERT_LIST_LINES = 20;

/** About how many characters fit on one line of the alert (45em wide). */
const ALERT_LINE_CHARS = 80;

/**
 * "Recover N orphan(s)..." in the User Scripts pane.
 *
 * An orphan is a <profile>/gm_scripts/<folder>/ with a *.user.js but no
 * <Script> entry in config.xml (Config._scanOrphans), typically after a
 * downgrade and back, or a config.xml restored without its folders.  The
 * confirmation names every one (#28), then each, in turn:
 *   - is skipped when a script with its @name/@namespace is installed:
 *     installing it would replace that (newer) copy with the orphan's
 *     old code;
 *   - is installed again from its .user.js, with the folder's own
 *     @require / @resource / @icon files (localDependencyCopies), so a
 *     URL that has since died doesn't fail it;
 *   - gets the stored values of its <folder>.db (copyStoredValues);
 *   - is kept: the folder is renamed <folder>.recovered (which the scan
 *     skips), with its .db moved inside.  Nothing is deleted.
 * One that fails to install is left as it was, to try again.  Installs
 * run one after another so their config.xml writes don't race.
 */
function GM_recoverOrphans() {
  let config = GM_util.getService().config;
  let orphans = config.getOrphans();
  let title = recoverString("recoverOrphans.title", "Recover orphaned scripts");
  if (orphans.length == 0) {
    Services.prompt.alert(window, title, recoverString(
        "recoverOrphans.none", "No orphaned scripts to recover."));
    return;
  }

  let scope = {};
  Cu.import("chrome://greasemonkey-modules/content/parseScript.js", scope);
  Cu.import("chrome://greasemonkey-modules/content/remoteScript.js", scope);
  Cu.import("chrome://greasemonkey-modules/content/storageBack.js", scope);

  // Each one is read and parsed first: the confirmation names them.
  let items = orphans.map(function (aOrphan) {
    let item = {
      "error": null,
      "orphan": aOrphan,
      "script": null,
      "source": null,
    };
    try {
      item.source = GM_util.getContents(aOrphan.userJsFile);
      if (item.source) {
        item.script = scope.parse(item.source);
      }
    } catch (e) {
      item.error = e;
    }
    return item;
  });
  let label = function (aItem) {
    let script = aItem.script;
    if (!script || !script.name) {
      return aItem.orphan.basedir;
    }
    return script.localized.name + (script.version ? " " + script.version : "");
  };

  let lines = items.slice(0, RECOVER_ORPHANS_LISTED).map(function (aItem) {
    return recoverString("recoverOrphans.item", "• %1 (folder: %2)",
        [label(aItem), aItem.orphan.basedir]);
  });
  if (items.length > RECOVER_ORPHANS_LISTED) {
    lines.push(recoverString("recoverOrphans.more", "…and %1 more",
        [items.length - RECOVER_ORPHANS_LISTED]));
  }
  if (!Services.prompt.confirm(window, title, recoverString(
      "recoverOrphans.confirm",
      "These scripts have a folder in gm_scripts but aren't installed:"
      + "\n\n%1\n\nRecover them? Each one is installed again from its own "
      + "folder, with its stored values. The original folders are kept, "
      + "renamed <folder>.recovered.",
      [lines.join("\n")]))) {
    return;
  }

  let recovered = 0;
  let skipped = 0;
  let failed = 0;
  let problems = [];

  function finish() {
    let counts = recoverString("recoverOrphans.done",
        "Recovery finished.\n\nRecovered: %1\n"
        + "Already installed, left as they are: %2\nFailed: %3",
        [recovered, skipped, failed]);
    let msg = counts;
    let list = alertProblemList(problems);
    if (list.text) {
      msg += "\n\n" + list.text;
    }
    if (list.omitted) {
      msg += list.separator + recoverString("recoverOrphans.moreInConsole",
          "…and %1 more: the full list is in the Browser Console.",
          [list.omitted]);
      // The whole list, for the entries the alert leaves out.
      Services.console.logStringMessage(
          title + "\n\n" + counts + "\n\n" + list.full);
    }
    if (recovered) {
      msg += "\n\n" + recoverString("recoverOrphans.kept",
          "The original folders are kept in gm_scripts, renamed "
          + "<folder>.recovered.");
    }
    Services.prompt.alert(window, title, msg);
    updateRecoverOrphansLink();
  }

  function next(aIndex) {
    if (aIndex >= items.length) {
      finish();
      return;
    }
    let item = items[aIndex];
    if (!item.source) {
      failed++;
      problems.push(recoverString("recoverOrphans.unreadable",
          "%1: its .user.js can't be read (%2)",
          [item.orphan.basedir, item.error || "empty"]));
      next(aIndex + 1);
      return;
    }
    if (item.script && config.installIsUpdate(item.script)) {
      skipped++;
      problems.push(recoverString("recoverOrphans.alreadyInstalled",
          "%1: already installed", [label(item)]));
      next(aIndex + 1);
      return;
    }
    let copies = {};
    if (item.script) {
      try {
        copies = scope.localDependencyCopies(
            item.script, item.orphan.userJsFile.parent);
      } catch (e) {
        // They download instead.
        Components.utils.reportError("Greasemonkey: looking for the local "
            + "files of " + item.orphan.basedir + " failed: " + e);
      }
    }
    GM_util.installScriptFromSource(item.source, function (aErr, aScript) {
      if (aErr) {
        failed++;
        problems.push(label(item) + ": " + (aErr.message || aErr));
      } else {
        recovered++;
        keepRecoveredOrphan(scope, item.orphan, aScript);
      }
      next(aIndex + 1);
    }, { "dependencies": copies, "reportsFailures": true, "silent": true,
      "skipEditor": true });
  }

  next(0);
}

/**
 * Lays out the per-script lines of a summary alert: Recover Orphans'
 * (issue #28) and the backup import's.
 *
 * - A message can span lines (a failed download gives the address, then
 *   the reason, with a blank line between): blank lines inside one are
 *   dropped, and when any takes more than one line, a blank line separates
 *   every entry, so the last line of one doesn't read as the start of the
 *   next.
 * - The alert can't scroll, so it gets only the entries that fit in about
 *   ALERT_LIST_LINES lines (always at least one); the caller
 *   says how many more there are and logs the full list.
 *
 * @param {string[]} aProblems - One message per script.
 * @returns {{text: string, full: string, omitted: number,
 *     separator: string}} text: the entries for the alert; full: all of
 *   them; omitted: how many text leaves out; separator: what goes between
 *   two entries (and before a "…and N more" line).
 */
function alertProblemList(aProblems) {
  let entries = aProblems.map(function (aProblem) {
    return String(aProblem).replace(/\r\n?/g, "\n")
        .replace(/\n\s*\n/g, "\n").trim();
  });
  // Lines an entry takes, wrapped as the alert wraps it.
  let linesOf = function (aEntry) {
    return aEntry.split("\n").reduce(function (aSum, aLine) {
      return aSum + Math.max(1,
          Math.ceil(aLine.length / ALERT_LINE_CHARS));
    }, 0);
  };
  let multiline = entries.some(function (aEntry) {
    return linesOf(aEntry) > 1;
  });
  let separator = multiline ? "\n\n" : "\n";

  let shown = 0;
  let used = 0;
  while (shown < entries.length) {
    let cost = linesOf(entries[shown]) + ((shown && multiline) ? 1 : 0);
    if (shown && (used + cost > ALERT_LIST_LINES)) {
      break;
    }
    used += cost;
    shown++;
  }

  return {
    "full": entries.join(separator),
    "omitted": entries.length - shown,
    "separator": separator,
    "text": entries.slice(0, shown).join(separator),
  };
}

/**
 * After an orphan is installed again: its stored values go to the new
 * script, and its folder is kept, renamed <folder>.recovered (or
 * <folder>-2.recovered...), with its <folder>.db moved inside.  A failure
 * here is logged: the install itself has succeeded.
 *
 * @param {object}  aScope   - copyStoredValues (storageBack.js).
 * @param {object}  aOrphan  - The Config._scanOrphans entry.
 * @param {Script}  aScript  - The script installed from it.
 */
function keepRecoveredOrphan(aScope, aOrphan, aScript) {
  try {
    if (aScript) {
      aScope.copyStoredValues(aOrphan.basedir, aScript);
    }
  } catch (e) {
    Components.utils.reportError("Greasemonkey: recovering the stored "
        + "values of " + aOrphan.basedir + " failed: " + e);
  }
  try {
    let folder = aOrphan.userJsFile.parent;
    let db = folder.parent.clone();
    db.append(aOrphan.basedir + GM_CONSTANTS.fileScriptDBExtension);
    if (db.exists()) {
      db.moveTo(folder, null);
    }
    let name = aOrphan.basedir + ".recovered";
    let taken = folder.parent.clone();
    taken.append(name);
    for (let n = 2; taken.exists(); n++) {
      name = aOrphan.basedir + "-" + n + ".recovered";
      taken = folder.parent.clone();
      taken.append(name);
    }
    folder.moveTo(null, name);
  } catch (e) {
    Components.utils.reportError("Greasemonkey: keeping the folder of "
        + aOrphan.basedir + " as .recovered failed: " + e);
  }
}
